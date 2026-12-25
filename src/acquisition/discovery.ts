import { setImmediate } from "node:timers/promises";
import { primaryVideoStream } from "../core/video-stream.js";
import type { UrmaConfig } from "../config.js";
import { assertInterval } from "../core/coverage.js";
import { UrmaError } from "../core/errors.js";
import { frameCropGeometry, validateFrameCrop, type FrameCrop } from "../core/frame-crop.js";
import type { InvestigationRef } from "../core/ids.js";
import { analyzeVisualDelta, type VisualDelta } from "../core/visual-delta.js";
import { checkLocalVideo, readLocalVideo } from "../sources/local.js";
import type { ResolvedSource } from "../sources/types.js";
import type { UrmaStore } from "../store/store.js";
import { Ffmpeg, MAX_SCAN_MS, type RgbFrame } from "../subprocess/ffmpeg.js";
import { Ffprobe } from "../subprocess/ffprobe.js";
import { collectBinaryVersions } from "../subprocess/versions.js";
import { FrameAcquirer, mediaForGlobalTimestamp } from "./frames.js";
import { chooseFrameTransport } from "./transport-policy.js";
import { parseStoredVideoCoverage } from "./video-timing.js";
import { probedAnalysisDimensions, VisualAnalyzer } from "./visual-analysis.js";

export const DISCOVERY_VERSION = "visual-transition-v5";
export type DiscoveryRequest = Readonly<{
  kind: "discover"; startMs?: number | undefined; endMs?: number | undefined;
  budget: number; maxFrames?: number | undefined; minRegionRatio?: number | undefined;
  keyframeAssist?: boolean | undefined; excludeRegions?: readonly FrameCrop[] | undefined;
}>;
export const MAX_EXCLUDED_REGIONS = 8;
/**
 * Decode speed depends on the content and the computer: on one thread, real YouTube 1080p60 h264 ran
 * at about 1.4e9 px/s and synthetic static screens at about 4.7e9 px/s. Ranges with more source pixels
 * than PROBE_ABOVE_PIXELS are timed on a TIMED_PIXELS piece first, so a hopeless pass is not started.
 */
const PROBE_ABOVE_PIXELS = 20_000_000_000, TIMED_PIXELS = 2_000_000_000;
/** One piece only suggests the speed of the rest, so a pass is skipped only when clearly too slow. */
const PROBE_MARGIN = 1.2;
/** Leaves room for returning the frames within a client's usual 60 s tool limit. */
const DISCOVERY_DEADLINE_MS = MAX_SCAN_MS;
/** Keyframes read at once when jumping through a range that is too long to decode. */
const JUMP_JOBS = 4;
/** Longest range discovery downloads from a streamed source in one call. */
export const MAX_STREAMED_RANGE_MS = 60_000;
/** Time kept back from the every-frame pass so a sampled survey can still run if it times out. */
const FALLBACK_RESERVE_MS = 10_000;
/**
 * Mean absolute difference (0-1) a frame may have from the start of its still period and still count
 * as unchanged. Measured: ignores a moving mouse cursor and CRF 23 keyframe re-encoding; detects a
 * 20x20 px control change in 1280x720.
 */
export const STILL_NOISE = 0.0005;
/**
 * A state must hold this long to count as still. Shorter holds belong to continuous change: uploads
 * that repeat each frame of an animation (30 fps content at 60 fps) otherwise produce one change per
 * frame. Measured on a real 60 fps screen recording: 611 changes at 1 ms, 39 at 100 ms.
 */
const MIN_STILL_MS = 100;
/** Share of maxFrames the every-frame pass spends on evenly spaced samples for moving content. */
const SAMPLE_SHARE = 4;
/** Interior samples per refinement step: at least this many, up to MAX_REFINE_POINTS when budget allows. */
const MIN_REFINE_POINTS = 2, MAX_REFINE_POINTS = 16;
/** Stop starting refinement decodes this close to the analysis deadline and keep observed intervals. */
const REFINE_RESERVE_MS = 3_000;
/** Cuts closer together than this are one cut, such as a flash. */
const MIN_SHOT_MS = 400;
/**
 * Moving content counts as edited shots from two cuts on, spaced at least this far apart on average.
 * One large jump can be a dialog opening, and several a second are flashing.
 */
const MIN_CUTS = 2, MIN_MEAN_SHOT_MS = 1_000;
/** Most shot starts listed in one result; each costs a few bytes. */
const MAX_REPORTED_SHOTS = 500;
type Transition = Readonly<{ before: RgbFrame; after: RgbFrame; exactFrame: boolean; delta: VisualDelta }>;
type FallbackReason = "many-changes" | "mostly-changing" | "range-too-long" | "keyframes-requested";
type Survey = Readonly<{
  mode: "every-frame" | "decoded-stride" | "keyframes"; stillNoise: number | null;
  samples: number | null; strideMs: number | null; largestGapMs: number | null;
  busyIntervals: readonly { startMs: number; endMs: number }[] | null; busyMs: number | null;
  flaggedIntervals: number; fallbackReason: FallbackReason | null; suggestedExcludeRegion: FrameCrop | null;
}>;

function frameRate(value: unknown): number {
  const ratio = typeof value === "string" ? /^(\d+)\/(\d+)$/u.exec(value) : null;
  const rate = ratio ? Number(ratio[1]) / Number(ratio[2]) : 0;
  return Number.isFinite(rate) && rate > 0 ? rate : 0;
}

export class DiscoveryAcquirer {
  constructor(readonly config: UrmaConfig, readonly store: UrmaStore,
    readonly frames: FrameAcquirer, readonly analyzer: VisualAnalyzer) {}

  async get(source: ResolvedSource, ref: InvestigationRef, request: DiscoveryRequest, signal?: AbortSignal) {
    const startMs = request.startMs ?? 0, endMs = request.endMs ?? source.durationMs;
    const maxFrames = request.maxFrames ?? 240;
    const minRegionRatio = request.minRegionRatio ?? .0002;
    try { assertInterval(startMs, endMs, source.durationMs); }
    catch (cause) { throw new UrmaError("INVALID_SOURCE", "Discovery requires a non-empty range within the source duration", { cause }); }
    if (!Number.isSafeInteger(request.budget) || request.budget < 1 || request.budget > 12 ||
      !Number.isSafeInteger(maxFrames) || maxFrames < 4 || maxFrames > 240 ||
      !Number.isFinite(minRegionRatio) || minRegionRatio <= 0 || minRegionRatio > 1 ||
      (request.keyframeAssist !== undefined && typeof request.keyframeAssist !== "boolean") ||
      (request.excludeRegions !== undefined && (!Array.isArray(request.excludeRegions) || request.excludeRegions.length > MAX_EXCLUDED_REGIONS))) {
      throw new UrmaError("INVALID_SOURCE", "Discovery requires budget 1-12, maxFrames 4-240, minRegionRatio (0,1] and at most 8 excludeRegions");
    }
    const excludedRegions = (request.excludeRegions ?? []).map(validateFrameCrop);
    let mediaPath: string, seekMs: number, sourceOffsetMs: number;
    const transportArtifactIds = new Set<string>();
    let availableEndMs = endMs;
    if (source.kind === "local") {
      mediaPath = await checkLocalVideo(source, this.config);
      const timing = source.safeMetadata.videoTiming;
      const coverage = typeof timing === "object" && timing !== null
        ? parseStoredVideoCoverage(timing as Record<string, unknown>) : null;
      if (!coverage) throw new UrmaError("MEDIA_INVALID", "Discovery requires retained local video timing; refresh the source snapshot");
      seekMs = startMs;
      sourceOffsetMs = 0;
    } else {
      let selected: ReturnType<typeof mediaForGlobalTimestamp> = null;
      const initialEndMs = endMs;
      const cached = this.store.listArtifacts(source.sourceRef, source.revision).filter((artifact) =>
        (artifact.kind === "media_section" || artifact.kind === "evidence_media") && artifact.endMs !== null && artifact.endMs >= initialEndMs);
      for (const artifact of cached) {
        try {
          const file = await this.analyzer.blobs.verify(artifact.artifactId, artifact.blobPath);
          selected = mediaForGlobalTimestamp(artifact, file, startMs, true);
        } catch { continue; }
        if (selected) break;
      }
      if (!selected) {
        const streamed = chooseFrameTransport(source).primary === "hls-bounded-section";
        // Every frame of the range is decoded, so a streamed source must download all of it; one
        // section is bounded by URMA_MAX_TARGETED_MEDIA_BYTES. Refuse before downloading anything.
        if (streamed && endMs - startMs > MAX_STREAMED_RANGE_MS) {
          throw new UrmaError("INVALID_SOURCE", `Discovery on a streamed (HLS) source covers at most ${MAX_STREAMED_RANGE_MS / 1000} s per call; split ${startMs}-${endMs} ms into ranges of at most ${MAX_STREAMED_RANGE_MS} ms`);
        }
        const acquired = streamed
          ? await this.frames.media.section(source, ref, startMs, initialEndMs, signal)
          : await this.frames.media.reusableEvidence(source, ref, signal);
        selected = mediaForGlobalTimestamp(acquired.artifact, acquired.path, startMs, acquired.cacheHit);
      }
      if (!selected?.coverage || !selected.parent) throw new UrmaError("TARGETED_MEDIA_UNAVAILABLE", "Discovery media does not provide validated timing for the requested scan");
      mediaPath = selected.path; seekMs = selected.seekMs;
      sourceOffsetMs = selected.parent.startMs! + selected.coverage.containerStartSeconds * 1000;
      transportArtifactIds.add(selected.parent.artifactId);
      availableEndMs = selected.parent.endMs!;
    }
    const survey = () => this.analyzer.withBudget(signal, async (budget) => {
      const probe = await new Ffprobe(this.config).inspect(mediaPath, budget.signal);
      const dimensions = probedAnalysisDimensions(probe);
      // Excluded regions are masked in analysis frames only; returned JPEGs stay unaltered.
      const masks = excludedRegions.map((region) => frameCropGeometry(region, dimensions.width, dimensions.height).pixels);
      const stream = primaryVideoStream(probe.streams as Record<string, unknown>[])!;
      const fps = Math.max(frameRate(stream.avg_frame_rate), frameRate(stream.r_frame_rate)) || 30;
      const spanMs = endMs - startMs;
      const versions = await collectBinaryVersions(this.config, ["ffmpeg"], budget.signal);
      const ffmpeg = new Ffmpeg(this.config);
      let decoded = 0;
      // Map a source-time range onto the transport file that holds it.
      const locate = async (scanStart: number, scanEnd: number) => {
        if (source.kind === "remote" && scanEnd > availableEndMs) {
          const acquired = await this.frames.media.section(source, ref, Math.floor(scanStart), Math.ceil(scanEnd), budget.signal);
          const selected = mediaForGlobalTimestamp(acquired.artifact, acquired.path, Math.floor(scanStart), acquired.cacheHit);
          if (!selected?.coverage || !selected.parent) throw new UrmaError("TARGETED_MEDIA_UNAVAILABLE", "Discovery scan lacks validated source timing");
          transportArtifactIds.add(selected.parent.artifactId);
          return { input: selected.path, inputSeek: selected.seekMs + scanStart - Math.floor(scanStart),
            offset: selected.parent.startMs! + selected.coverage.containerStartSeconds * 1000 };
        }
        return { input: mediaPath, inputSeek: seekMs + scanStart - startMs, offset: sourceOffsetMs };
      };
      const inRange = <T extends RgbFrame>(frames: readonly T[], offset: number, lower: (time: number) => boolean, scanEnd: number): T[] =>
        frames.map((frame) => ({ ...frame, presentationTimeMs: frame.presentationTimeMs + offset }))
          .filter((frame) => lower(frame.presentationTimeMs) && frame.presentationTimeMs < scanEnd);
      const scan = async (scanStart: number, scanEnd: number, count: number,
        options: Readonly<{ strideMs?: number; keyframes?: boolean; afterMs?: number }> = {}) => {
        const { input, inputSeek, offset } = await locate(scanStart, scanEnd);
        const { afterMs, ...decode } = options;
        // afterMs is an exclusive source-time bound; 0.5 µs keeps a frame exactly on it out despite decimal rounding.
        const result = await ffmpeg.rgbFrames(input, dimensions, {
          seekMs: inputSeek, endMs: inputSeek + scanEnd - scanStart, maxFrames: count,
          timeoutMs: budget.remainingMs(), ...decode, ...(masks.length ? { masks } : {}),
          ...(afterMs === undefined ? {} : { afterMs: inputSeek + afterMs - scanStart + 5e-4 }),
        }, budget.signal);
        decoded += result.length;
        return { emitted: result.length, frames: inRange(result, offset,
          (time) => afterMs === undefined ? time >= scanStart : time > afterMs, scanEnd) };
      };
      // Reads one keyframe near each of `count` even points, so the cost does not grow with the range.
      const jump = async (count: number): Promise<RgbFrame[]> => {
        const found = new Map<number, RgbFrame>();
        let next = 0;
        const worker = async () => {
          for (let index = next++; index < count; index = next++) {
            const [frame] = await ffmpeg.rgbFrames(mediaPath, dimensions, { seekMs: startMs + spanMs * index / count, endMs,
              maxFrames: 1, nearestKeyframe: true, timeoutMs: budget.remainingMs(), ...(masks.length ? { masks } : {}) }, budget.signal);
            if (frame && frame.presentationTimeMs >= startMs && frame.presentationTimeMs < endMs) found.set(frame.presentationTimeMs, frame);
          }
        };
        const settled = await Promise.allSettled(Array.from({ length: JUMP_JOBS }, worker));
        const failed = settled.find((outcome) => outcome.status === "rejected");
        if (failed) throw failed.reason;
        decoded += found.size;
        return [...found.values()].sort((a, b) => a.presentationTimeMs - b.presentationTimeMs);
      };
      const compare = (before: RgbFrame, after: RgbFrame, exactFrame: boolean): Transition =>
        ({ before, after, exactFrame, delta: analyzeVisualDelta(before.rgb, after.rgb, dimensions) });
      const qualifies = (transition: Transition) => (transition.delta.regions[0]?.changedPixelRatio ?? 0) >= minRegionRatio;
      const byRank = (a: Transition, b: Transition) => b.delta.changedPixelRatio - a.delta.changedPixelRatio ||
        a.after.presentationTimeMs - b.after.presentationTimeMs;
      const links = async (chain: readonly RgbFrame[], exact: (index: number) => boolean) => {
        const found: Transition[] = [];
        for (let index = 1; index < chain.length; index++) {
          budget.remainingMs();
          const transition = compare(chain[index - 1]!, chain[index]!, exact(index));
          if (qualifies(transition)) found.push(transition);
          await setImmediate();
        }
        return found;
      };

      let survey: Survey;
      let flagged: Transition[] = [];
      let fallbackReason: FallbackReason | null = request.keyframeAssist ? "keyframes-requested" : null;
      let suggestedExcludeRegion: FrameCrop | null = null;
      // Set when moving content is described by its camera cuts instead of by sampled differences.
      let shotStartsMs: number[] | null = null;
      const pixels = spanMs / 1000 * fps * Number(stream.width) * Number(stream.height);

      // Every-frame pass: one sequential decode compares each frame with the start of its still
      // period, so a change is found at the first frame that shows it, however brief.
      const passTimeoutMs = () => budget.remainingMs() - FALLBACK_RESERVE_MS;
      if (passTimeoutMs() < 1_000) fallbackReason ??= "range-too-long";
      let pass: Awaited<ReturnType<Ffmpeg["rgbChanges"]>> | null = null;
      let passOffset = 0;
      let passSampleFrames: RgbFrame[] | null = null;
      // The same pass also samples the range evenly, so moving content needs no second decode;
      // a quarter of the budget stays free for refinement.
      const passSamples = Math.max(2, Math.floor(maxFrames / SAMPLE_SHARE));
      const passStrideMs = spanMs / passSamples;
      if (fallbackReason === null) {
        const cap = Math.max(2, maxFrames - passSamples);
        // Still and change frames share what remains after samples, the first frame and a refinement reserve.
        const branchCap = Math.max(1, Math.floor((maxFrames - 2 * passSamples - 2) / 2));
        const { input, inputSeek, offset } = await locate(startMs, endMs);
        passOffset = offset;
        const compareFrames = (fromMs: number, toMs: number, branchCap: number) => ffmpeg.rgbChanges(input, dimensions, {
          seekMs: inputSeek + fromMs, endMs: inputSeek + toMs, maxFrames: cap, timeoutMs: passTimeoutMs(),
          noise: STILL_NOISE, minStillMs: MIN_STILL_MS, sampleStrideMs: passStrideMs, branchCap, cuts: true, ...(masks.length ? { masks } : {}),
        }, budget.signal);
        try {
          if (pixels > PROBE_ABOVE_PIXELS) {
            const share = TIMED_PIXELS / pixels;
            const started = performance.now();
            decoded += (await compareFrames(spanMs * (0.5 - share / 2), spanMs * (0.5 + share / 2), 1)).emitted;
            if ((performance.now() - started) / share > PROBE_MARGIN * passTimeoutMs()) fallbackReason = "range-too-long";
          }
          if (fallbackReason === null) pass = await compareFrames(0, spanMs, branchCap);
        } catch (error) {
          // Only this pass's own time cap falls back; cancellation and the job deadline still fail the call.
          if (!(error instanceof UrmaError && error.code === "MEDIA_ACQUISITION_TIMEOUT") || budget.signal.aborted) throw error;
          budget.remainingMs();
          fallbackReason = "range-too-long";
        }
      }
      if (pass !== null) {
        const offset = passOffset;
        decoded += pass.emitted;
        const frames = inRange(pass.frames, offset, (time) => time >= startMs, endMs);
        // Each change is compared with a frame of the still period it ended, then becomes the reference
        // for what follows until the next still period is confirmed.
        const changes: Transition[] = [];
        let reference: RgbFrame | null = null;
        for (const frame of frames) {
          if (frame.kind === "change" && reference) changes.push(compare(reference, frame, true));
          reference = frame;
          await setImmediate();
        }
        const stills = pass.stills.map((still) => ({ startMs: still.startMs + offset, endMs: still.endMs === null ? null : still.endMs + offset }));
        const busy = busyIntervals(stills, frames[0]?.presentationTimeMs ?? startMs, endMs);
        const busyMs = busy.reduce((sum, interval) => sum + interval.endMs - interval.startMs, 0);
        if (!pass.complete || pass.changesCapped) {
          fallbackReason = "many-changes";
          suggestedExcludeRegion = persistentRegion(changes);
          // A capped pass still decoded the whole range, so its samples cover it.
          if (pass.complete) passSampleFrames = frames.filter((frame) => frame.sampled);
        } else if (busyMs > spanMs / 2) {
          fallbackReason = "mostly-changing";
          suggestedExcludeRegion = persistentRegion(changes);
          passSampleFrames = frames.filter((frame) => frame.sampled);
        } else {
          flagged = changes.filter(qualifies).sort(byRank);
          survey = { mode: "every-frame", stillNoise: STILL_NOISE, samples: null, strideMs: null, largestGapMs: null,
            busyIntervals: longest(busy), busyMs, flaggedIntervals: flagged.length, fallbackReason: null,
            suggestedExcludeRegion: persistentRegion(flagged) };
        }
        // Moving content has no still states to compare, but its cuts were logged for every frame.
        const cuts = fallbackReason !== null && pass.complete
          ? separateCuts(pass.cuts.map((time) => time + offset), startMs, endMs) : [];
        if (cuts.length >= MIN_CUTS && spanMs / (cuts.length + 1) >= MIN_MEAN_SHOT_MS) {
          shotStartsMs = [startMs, ...cuts];
          survey = { mode: "every-frame", stillNoise: STILL_NOISE, samples: null, strideMs: null, largestGapMs: null,
            busyIntervals: longest(busy), busyMs, flaggedIntervals: cuts.length, fallbackReason, suggestedExcludeRegion };
        }
      }

      // Sampled fallback: survey the range at even intervals, then refine each difference.
      if (fallbackReason !== null && shotStartsMs === null) {
        const budgetLeft = maxFrames - decoded;
        const surveyFrames = Math.max(2, Math.floor(budgetLeft / 2));
        let strideMs = spanMs / surveyFrames;
        let mode: "decoded-stride" | "keyframes" = fallbackReason === "range-too-long" || fallbackReason === "keyframes-requested"
          ? "keyframes" : "decoded-stride";
        let samples: RgbFrame[];
        if (passSampleFrames !== null) {
          // The completed every-frame pass already sampled the whole range.
          samples = passSampleFrames;
          strideMs = passStrideMs;
        } else {
          samples = fallbackReason === "range-too-long" && source.kind === "local"
            ? await jump(surveyFrames)
            : (await scan(startMs, endMs, Math.min(surveyFrames, maxFrames - decoded), { strideMs, keyframes: mode === "keyframes" })).frames;
          // Fewer than two keyframes cannot reveal a change; decode the range instead.
          if (mode === "keyframes" && samples.length < 2 && maxFrames - decoded >= 2) {
            mode = "decoded-stride";
            samples = (await scan(startMs, endMs, Math.min(surveyFrames, maxFrames - decoded), { strideMs })).frames;
          }
        }
        const edges = [startMs, ...samples.map((frame) => frame.presentationTimeMs), endMs];
        flagged = (await links(samples, () => false)).sort(byRank);
        survey = { mode, stillNoise: null, samples: samples.length, strideMs,
          largestGapMs: edges.slice(1).reduce((largest, time, index) => Math.max(largest, time - edges[index]!), 0),
          busyIntervals: null, busyMs: null, flaggedIntervals: flagged.length, fallbackReason, suggestedExcludeRegion };
      }

      // Refine: decode between differing samples until the change sits between adjacent decoded frames.
      // An unrefined transition keeps the interval it was observed across; it is never moved to a guessed frame.
      // Each decode costs a process start plus keyframe preroll, so spend the remaining
      // frames on fewer, wider steps: about two rounds per pending change.
      const refine = async (transition: Transition, pending: number): Promise<Transition[]> => {
        const remaining = maxFrames - decoded;
        if (transition.exactFrame || remaining < 1 || budget.remainingMs() < REFINE_RESERVE_MS) return [transition];
        const from = transition.before.presentationTimeMs, to = transition.after.presentationTimeMs;
        const share = Math.floor(remaining / (2 * pending));
        const points = Math.min(remaining, Math.max(MIN_REFINE_POINTS, Math.min(MAX_REFINE_POINTS, share)));
        const stride = (to - from) / (points + 1);
        // Few expected frames: decode all of them. Otherwise split the interval into equal parts.
        let dense = (to - from) / 1000 * fps - 1 <= points;
        let interior = await scan(from, to, points, dense ? { afterMs: from } : { afterMs: from + stride * .999, strideMs: stride });
        if (!dense && interior.frames.length === 0) {
          dense = true;
          interior = await scan(from, to, points, { afterMs: from });
        }
        // A full decode found no frame strictly between the two: they are adjacent.
        if (interior.frames.length === 0) return [{ ...transition, exactFrame: true }];
        const complete = dense && interior.emitted < points;
        const chain = [transition.before, ...interior.frames, transition.after];
        const found = await links(chain, (index) => dense && (index < chain.length - 1 || complete));
        // A change spread across the interval (a fade or scroll) keeps its observed interval.
        if (found.length === 0) return [transition];
        // Follow only the dominant change: in continuously changing content every part qualifies,
        // and following each would spend the whole budget on one interval.
        return await refine(found.sort(byRank)[0]!, pending);
      };
      // Samples of a long or busy range differ almost everywhere, and the largest differences can sit
      // close together. Take the largest from each part so the frames cover the whole range.
      const selected = survey!.samples === null ? flagged.slice(0, request.budget)
        : spreadOut(flagged, startMs, endMs, request.budget);
      const refined: Transition[] = [];
      for (const [index, transition] of selected.entries()) refined.push(...await refine(transition, selected.length - index));
      const seen = new Set<number>();
      const unique = refined.sort(byRank).filter((transition) => {
        const key = Math.floor(transition.after.presentationTimeMs);
        return seen.has(key) ? false : (seen.add(key), true);
      });
      const kept = unique.slice(0, request.budget).sort((a, b) => a.after.presentationTimeMs - b.after.presentationTimeMs);
      const shots = shotStartsMs === null ? null : {
        count: shotStartsMs.length,
        startsMs: shotStartsMs.slice(0, MAX_REPORTED_SHOTS),
        frameTimesMs: shotFrameTimes(shotStartsMs, endMs, request.budget),
      };
      const candidateCount = shots ? shots.count : flagged.length - selected.length + unique.length;
      const shown = shots ? new Set(shots.frameTimesMs.map((time) => shots.startsMs.findLastIndex((start) => start <= time))).size : kept.length;
      const result = {
        policy: DISCOVERY_VERSION,
        semanticInterpretation: false as const, continuousObservation: false as const,
        coordinateSpace: "individual-displayed-source" as const,
        interval: { startMs, endMs }, analysis: dimensions,
        minRegionRatio, excludedRegions,
        budget: request.budget, maxFrames, decodedAnalysisFrames: decoded,
        survey: survey!,
        candidateCount, omittedCandidateCount: Math.max(0, candidateCount - shown),
        selection: shots ? "shots" as const : "changes" as const,
        shots,
        // Every change found, not only the ones returned as frames, so none is hidden by the budget.
        // Between samples only the refined changes have a known time; the rest are counted, not timed.
        changeTimesMs: shots ? [] : [...new Set((survey!.samples === null ? flagged : unique).map((transition) => Math.floor(transition.after.presentationTimeMs)))].sort((a, b) => a - b),
        candidates: kept.map((transition) => {
          const region = transition.delta.regions[0];
          return {
            requestedAtMs: Math.floor(transition.after.presentationTimeMs),
            observedPresentationTimeMs: transition.after.presentationTimeMs,
            comparedFromPresentationTimeMs: transition.before.presentationTimeMs,
            exactFrame: transition.exactFrame,
            changedPixelRatio: transition.delta.changedPixelRatio,
            largestRegion: region ? { x: region.x, y: region.y, w: region.w, h: region.h,
              changedPixelRatio: region.changedPixelRatio, suggestedCrop: region.suggestedCrop! } : null,
          };
        }),
        provenance: { method: "ffmpeg-rgb24-freezedetect" as const, transportArtifactIds: [...transportArtifactIds],
          ffmpegVersion: versions.ffmpegVersion, timeline: "container-origin-relative" as const,
          selectedFramePtsAvailable: false as boolean },
      };
      if (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024) throw new UrmaError("OUTPUT_LIMIT_EXCEEDED", "Discovery hints exceed the 128 KiB analysis payload budget; lower the candidate budget");
      return result;
    }, DISCOVERY_DEADLINE_MS);
    return source.kind === "local" ? await readLocalVideo(source, this.config, survey) : await survey();
  }
}

function longest(busy: readonly { startMs: number; endMs: number }[]) {
  return [...busy].sort((a, b) => (b.endMs - b.startMs) - (a.endMs - a.startMs) || a.startMs - b.startMs).slice(0, 5);
}

/** The first item of each of `count` equal parts of the range, then the first of what is left. */
function spreadOut(ranked: readonly Transition[], startMs: number, endMs: number, count: number): Transition[] {
  const parts = new Set<number>();
  const first = ranked.filter(({ after }) => {
    const part = Math.min(count - 1, Math.floor((after.presentationTimeMs - startMs) / (endMs - startMs) * count));
    return parts.has(part) ? false : (parts.add(part), true);
  });
  return [...first, ...ranked.filter((item) => !first.includes(item))].slice(0, count);
}

/** Cut times inside the range, without the first decoded frame and without bursts. */
function separateCuts(times: readonly number[], startMs: number, endMs: number): number[] {
  const cuts: number[] = [];
  for (const time of times) {
    if (time - (cuts.at(-1) ?? startMs) >= MIN_SHOT_MS && time < endMs) cuts.push(time);
  }
  return cuts;
}

/**
 * Times to show for a list of shots. With more shots than frames, the range is split into equal parts
 * and each shows its longest shot, so the whole timeline is covered. With frames to spare, long shots
 * get more than one, which shows how they progress.
 */
function shotFrameTimes(starts: readonly number[], endMs: number, budget: number): number[] {
  const shots = starts.map((startMs, index) => ({ startMs, lengthMs: (starts[index + 1] ?? endMs) - startMs, frames: 0 }));
  const longestFirst = [...shots].sort((a, b) => b.lengthMs - a.lengthMs || a.startMs - b.startMs);
  let left = budget;
  if (shots.length > budget) {
    const partMs = (endMs - starts[0]!) / budget;
    for (let part = 0; part < budget; part++) {
      const shot = longestFirst.find((item) =>
        Math.min(budget - 1, Math.floor((item.startMs + item.lengthMs / 2 - starts[0]!) / partMs)) === part);
      if (shot) { shot.frames = 1; left--; }
    }
    for (const shot of longestFirst) if (left > 0 && shot.frames === 0) { shot.frames = 1; left--; }
  } else {
    for (const shot of shots) shot.frames = 1;
    left -= shots.length;
    while (left > 0) {
      let widest: (typeof shots)[number] | undefined;
      for (const shot of shots) {
        const spacing = shot.lengthMs / (shot.frames + 1);
        if (spacing >= MIN_SHOT_MS && (!widest || spacing > widest.lengthMs / (widest.frames + 1))) widest = shot;
      }
      if (!widest) break;
      widest.frames++;
      left--;
    }
  }
  return shots.flatMap((shot) => Array.from({ length: shot.frames }, (_, index) =>
    Math.floor(shot.startMs + (index + 0.5) * shot.lengthMs / shot.frames)));
}

/** Spans not covered by a still period: changes there were continuous and are not localized. */
function busyIntervals(stills: readonly { startMs: number; endMs: number | null }[], firstMs: number, endMs: number) {
  const busy: { startMs: number; endMs: number }[] = [];
  let cursor = firstMs;
  for (const still of stills) {
    // Timestamps are logged to the microsecond; ignore sub-millisecond rounding between periods.
    if (still.startMs - cursor > 1) busy.push({ startMs: cursor, endMs: still.startMs });
    cursor = still.endMs ?? endMs;
  }
  if (endMs - cursor > 1) busy.push({ startMs: cursor, endMs });
  return busy;
}

/**
 * A small area that most change events touch, such as a webcam overlay or clock, as a hint the
 * caller may pass back in excludeRegions. Nothing is excluded automatically.
 */
function persistentRegion(changes: readonly Transition[]): FrameCrop | null {
  const columns = 16, rows = 9;
  if (changes.length < 8) return null;
  const counts = new Uint16Array(columns * rows);
  for (const change of changes) {
    for (const region of change.delta.regions) {
      const left = Math.floor(region.x / 100 * columns), right = Math.min(columns, Math.ceil((region.x + region.w) / 100 * columns));
      const top = Math.floor(region.y / 100 * rows), bottom = Math.min(rows, Math.ceil((region.y + region.h) / 100 * rows));
      for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) counts[y * columns + x]!++;
    }
  }
  let left = columns, right = 0, top = rows, bottom = 0;
  counts.forEach((count, cell) => {
    if (count < changes.length * .6) return;
    const x = cell % columns, y = Math.floor(cell / columns);
    left = Math.min(left, x); right = Math.max(right, x + 1); top = Math.min(top, y); bottom = Math.max(bottom, y + 1);
  });
  if (right <= left) return null;
  // Grow the hint to the full padded extent of every change region touching those cells.
  const core = { x0: left / columns * 100, y0: top / rows * 100, x1: right / columns * 100, y1: bottom / rows * 100 };
  let x0 = core.x0, y0 = core.y0, x1 = core.x1, y1 = core.y1;
  for (const change of changes) for (const region of change.delta.regions) {
    const box = region.suggestedCrop ?? region;
    if (box.x < core.x1 && box.x + box.w > core.x0 && box.y < core.y1 && box.y + box.h > core.y0) {
      x0 = Math.min(x0, box.x); y0 = Math.min(y0, box.y); x1 = Math.max(x1, box.x + box.w); y1 = Math.max(y1, box.y + box.h);
    }
  }
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(100, x1); y1 = Math.min(100, y1);
  if ((x1 - x0) * (y1 - y0) > 2500) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export type DiscoveryResult = Awaited<ReturnType<DiscoveryAcquirer["get"]>>;
