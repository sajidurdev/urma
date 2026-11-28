import { setImmediate } from "node:timers/promises";
import type { UrmaConfig } from "../config.js";
import { assertInterval, summarizeSamplingGaps } from "../core/coverage.js";
import { UrmaError } from "../core/errors.js";
import type { InvestigationRef } from "../core/ids.js";
import { analyzeVisualDelta, type VisualDelta } from "../core/visual-delta.js";
import { verifyPinnedLocalVideo } from "../sources/local.js";
import type { ResolvedSource } from "../sources/types.js";
import type { UrmaStore } from "../store/store.js";
import { Ffmpeg, type RgbScanWindow } from "../subprocess/ffmpeg.js";
import { Ffprobe } from "../subprocess/ffprobe.js";
import { collectBinaryVersions } from "../subprocess/versions.js";
import { FrameAcquirer, mediaForGlobalTimestamp } from "./frames.js";
import { chooseFrameTransport } from "./transport-policy.js";
import { parseStoredVideoCoverage } from "./video-timing.js";
import { probedAnalysisDimensions, VisualAnalyzer } from "./visual-analysis.js";

export const DISCOVERY_VERSION = "visual-transition-v1";
export type DiscoveryRequest = Readonly<{
  kind: "discover"; startMs?: number | undefined; endMs?: number | undefined;
  budget: number; maxFrames?: number | undefined; maxScanMs?: number | undefined;
  sceneThreshold?: number | undefined; minChangedRatio?: number | undefined;
  keyframeAssist?: boolean | undefined;
}>;
type Candidate = Readonly<{
  requestedAtMs: number; observedPresentationTimeMs: number; comparedFromPresentationTimeMs: number;
  sceneScore: number; delta: VisualDelta;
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
    const maxFrames = request.maxFrames ?? 120, maxScanMs = request.maxScanMs ?? 30_000;
    const sceneThreshold = request.sceneThreshold ?? 10, minChangedRatio = request.minChangedRatio ?? .08;
    try { assertInterval(startMs, endMs, source.durationMs); }
    catch (cause) { throw new UrmaError("INVALID_SOURCE", "Discovery requires a non-empty range within the source duration", { cause }); }
    if (!Number.isSafeInteger(request.budget) || request.budget < 1 || request.budget > 12 ||
      !Number.isSafeInteger(maxFrames) || maxFrames < 4 || maxFrames > 240 ||
      !Number.isSafeInteger(maxScanMs) || maxScanMs < 1 || maxScanMs > 30_000 ||
      !Number.isFinite(sceneThreshold) || sceneThreshold <= 0 || sceneThreshold > 100 ||
      !Number.isFinite(minChangedRatio) || minChangedRatio <= 0 || minChangedRatio > 1 ||
      (request.keyframeAssist !== undefined && typeof request.keyframeAssist !== "boolean")) {
      throw new UrmaError("INVALID_SOURCE", "Discovery requires budget 1-12, maxFrames 4-240, maxScanMs 1-30000, sceneThreshold (0,100] and minChangedRatio (0,1]");
    }
    let mediaPath: string, seekMs: number, sourceOffsetMs: number;
    let transportArtifactId: string | null = null;
    const transportArtifactIds = new Set<string>();
    let availableEndMs = endMs;
    if (source.kind === "local") {
      mediaPath = await verifyPinnedLocalVideo(source.safeMetadata.localSnapshot, this.analyzer.blobs);
      const timing = source.safeMetadata.videoTiming;
      const coverage = typeof timing === "object" && timing !== null
        ? parseStoredVideoCoverage(timing as Record<string, unknown>) : null;
      if (!coverage) throw new UrmaError("MEDIA_INVALID", "Discovery requires retained local video timing; refresh the source snapshot");
      seekMs = startMs;
      sourceOffsetMs = 0;
    } else {
      let selected: ReturnType<typeof mediaForGlobalTimestamp> = null;
      const initialEndMs = Math.min(endMs, startMs + maxScanMs);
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
        const acquired = chooseFrameTransport(source).primary === "hls-bounded-section"
          ? await this.frames.media.section(source, ref, startMs, initialEndMs, signal)
          : await this.frames.media.reusableEvidence(source, ref, signal);
        selected = mediaForGlobalTimestamp(acquired.artifact, acquired.path, startMs, acquired.cacheHit);
      }
      if (!selected?.coverage || !selected.parent) throw new UrmaError("TARGETED_MEDIA_UNAVAILABLE", "Discovery media does not provide validated timing for the requested scan");
      mediaPath = selected.path; seekMs = selected.seekMs;
      sourceOffsetMs = selected.parent.startMs! + selected.coverage.containerStartSeconds * 1000;
      transportArtifactId = selected.parent.artifactId;
      transportArtifactIds.add(transportArtifactId);
      availableEndMs = selected.parent.endMs!;
    }
    return await this.analyzer.withBudget(signal, async (budget) => {
      const probe = await new Ffprobe(this.config).inspect(mediaPath, budget.signal);
      const dimensions = probedAnalysisDimensions(probe);
      const stream = (probe.streams as Record<string, unknown>[]).find((item) => item.codec_type === "video")!;
      const fps = frameRate(stream.avg_frame_rate) || 30;
      const nominalFps = frameRate(stream.r_frame_rate);
      const spanMs = endMs - startMs;
      const expectedFrames = spanMs / 1000 * fps;
      const totalFrames = Number(stream.nb_frames);
      const wholeStreamFits = Number.isSafeInteger(totalFrames) && totalFrames > 0 && totalFrames <= maxFrames;
      // Average rate can hide a dense VFR section. If one window would fit only
      // at the average rate, reserve half its frames for a separate tail window.
      const denseSectionPossible = spanMs > 1 && spanMs <= maxScanMs && expectedFrames <= maxFrames &&
        !wholeStreamFits && spanMs / 1000 * nominalFps > maxFrames;
      const windowCount = denseSectionPossible ? 2 : spanMs <= maxScanMs && (wholeStreamFits || expectedFrames <= maxFrames)
        ? 1 : Math.min(spanMs, 8, Math.floor(maxFrames / 2), Math.max(2, Math.ceil(expectedFrames / maxFrames), Math.ceil(spanMs / maxScanMs)));
      const windowFrames = Math.floor(maxFrames / windowCount);
      const windowMs = Math.min(spanMs / windowCount, maxScanMs / windowCount, windowFrames / (denseSectionPossible ? nominalFps : fps) * 1000);
      const windowStarts = Array.from({ length: windowCount }, (_, index) => {
        if (windowCount === 1) return startMs;
        return index === windowCount - 1 ? endMs - windowMs
          : startMs + Math.floor((spanMs - windowMs) * index / (windowCount - 1));
      });
      const windows: RgbScanWindow[] = windowStarts.map((windowStart, index) => {
        return { startMs: windowStart, endMs: index === windowCount - 1 ? endMs : Math.min(windowStarts[index + 1]!, windowStart + windowMs),
          maxFrames: windowFrames + (index < maxFrames % windowCount ? 1 : 0) };
      });
      const versions = await collectBinaryVersions(this.config, ["ffmpeg"], budget.signal);
      const ffmpeg = new Ffmpeg(this.config);
      // Sequential decoding amortizes process startups and keyframe preroll on
      // modest clips. Keep seeks for larger workloads and acquired sections.
      const decodedPixelsEstimate = spanMs / 1000 * Math.max(fps, nominalFps) * Number(stream.width) * Number(stream.height);
      const shared = source.kind === "local" && !request.keyframeAssist && windowCount > 1 && spanMs <= 60_000 &&
        decodedPixelsEstimate <= 450_000_000
        ? await ffmpeg.rgbFrames(mediaPath, dimensions, { seekMs, endMs, maxFrames, scene: true, sceneThreshold,
          windows, timeoutMs: budget.remainingMs() }, budget.signal)
        : null;
      const scan = async (scanStart: number, scanEnd: number, count: number, keyframes: boolean) => {
        let input = mediaPath, inputSeek = seekMs + scanStart - startMs, offset = sourceOffsetMs;
        if (source.kind === "remote" && scanEnd > availableEndMs) {
          const acquired = await this.frames.media.section(source, ref, Math.floor(scanStart), Math.ceil(scanEnd), budget.signal);
          const selected = mediaForGlobalTimestamp(acquired.artifact, acquired.path, Math.floor(scanStart), acquired.cacheHit);
          if (!selected?.coverage || !selected.parent) throw new UrmaError("TARGETED_MEDIA_UNAVAILABLE", "Discovery window lacks validated source timing");
          input = selected.path; inputSeek = selected.seekMs + scanStart - Math.floor(scanStart);
          offset = selected.parent.startMs! + selected.coverage.containerStartSeconds * 1000;
          transportArtifactIds.add(selected.parent.artifactId);
        }
        const result = await ffmpeg.rgbFrames(input, dimensions, {
          seekMs: inputSeek, endMs: inputSeek + scanEnd - scanStart,
          maxFrames: count, keyframes, scene: true, sceneThreshold, timeoutMs: budget.remainingMs(),
        }, budget.signal);
        return { emittedCount: result.length, frames: result.map((frame) => ({ ...frame, presentationTimeMs: frame.presentationTimeMs + offset }))
          .filter((frame) => frame.presentationTimeMs >= scanStart && frame.presentationTimeMs < scanEnd) };
      };
      const coarseTimesMs: number[] = [];
      let coarseFrameCount = 0;
      // Keyframe scouting is advisory; it must not consume all fine coverage or narrow the requested range.
      const fine: Awaited<ReturnType<typeof scan>>["frames"] = [];
      const scanWindows = [];
      let emittedCount = 0, frameLimitReached = false;
      const candidates: Candidate[] = [];
      const seen = new Set<number>();
      const rank = (candidate: Candidate) => Math.max(candidate.sceneScore / 100, candidate.delta.changedPixelRatio);
      let candidateCount = 0;
      for (const window of windows) {
        let coarseCount = 0;
        if (request.keyframeAssist && window.maxFrames >= 4) {
          const coarseResult = await scan(window.startMs, window.endMs, Math.min(Math.floor(24 / windowCount), Math.floor(window.maxFrames / 4)), true);
          coarseCount = coarseResult.emittedCount;
          coarseFrameCount += coarseCount;
          coarseTimesMs.push(...coarseResult.frames.map((frame) => frame.presentationTimeMs));
        }
        const count = window.maxFrames - coarseCount;
        const sharedFrames = shared?.filter((frame) => frame.presentationTimeMs >= window.startMs && frame.presentationTimeMs < window.endMs);
        const result = sharedFrames ? { emittedCount: sharedFrames.length, frames: sharedFrames }
          : await scan(window.startMs, window.endMs, count, false);
        emittedCount += result.emittedCount;
        frameLimitReached ||= result.emittedCount >= count;
        const observed = result.frames;
        fine.push(...observed);
        scanWindows.push({ startMs: window.startMs, endMs: window.endMs, maxFrames: count,
          emittedFrames: result.emittedCount, presentationTimesMs: observed.map((frame) => frame.presentationTimeMs) });
        for (let index = 1; index < observed.length; index++) {
          budget.remainingMs();
          const before = observed[index - 1]!, after = observed[index]!;
          if (after.presentationTimeMs <= before.presentationTimeMs) throw new UrmaError("MEDIA_INVALID", "Discovery requires strictly increasing video presentation timestamps");
          const delta = analyzeVisualDelta(before.rgb, after.rgb, dimensions);
          const requestedAtMs = Math.floor(after.presentationTimeMs);
          if ((after.sceneScore >= sceneThreshold || delta.changedPixelRatio >= minChangedRatio) && !seen.has(requestedAtMs)) {
            seen.add(requestedAtMs); candidateCount++;
            candidates.push({ requestedAtMs, observedPresentationTimeMs: after.presentationTimeMs,
              comparedFromPresentationTimeMs: before.presentationTimeMs, sceneScore: after.sceneScore, delta });
            candidates.sort((a, b) => rank(b) - rank(a) || a.observedPresentationTimeMs - b.observedPresentationTimeMs);
            if (candidates.length > request.budget) candidates.pop();
          }
          await setImmediate();
        }
      }
      candidates.sort((a, b) => a.requestedAtMs - b.requestedAtMs);
      const presentationTimesMs = fine.map((frame) => frame.presentationTimeMs);
      const gapSummary = summarizeSamplingGaps(startMs, endMs, presentationTimesMs.map(Math.floor), "requested");
      const boundaries = [startMs, ...presentationTimesMs, endMs];
      const unobservedIntervals = boundaries.slice(0, -1).flatMap((start, index) =>
        boundaries[index + 1]! > start ? [{ startMs: start, endMs: boundaries[index + 1]! }] : []);
      const result = {
        policy: DISCOVERY_VERSION, sourceRef: source.sourceRef, sourceRevision: source.revision,
        semanticInterpretation: false as const, continuousObservation: false as const,
        coordinateSpace: "individual-displayed-source" as const,
        interval: { startMs, endMs }, scanInterval: { startMs, endMs }, scanWindows, unobservedIntervals,
        analysis: dimensions, budget: request.budget, maxFrames, maxScanMs,
        decodedAnalysisFrames: coarseFrameCount + emittedCount, fineFrameCount: fine.length,
        keyframeAssisted: request.keyframeAssist === true, coarsePresentationTimesMs: coarseTimesMs,
        presentationTimesMs, candidateCount, omittedCandidateCount: candidateCount - candidates.length,
        candidates, frameLimitReached,
        rangeLimited: windowCount > 1 || frameLimitReached,
        scanSamplingGaps: { ...gapSummary, timestampBasis: "decoded-presentation-floor-ms" as const },
        provenance: { method: "ffmpeg-rgb24-scdet" as const, transportArtifactId, transportArtifactIds: [...transportArtifactIds], ffmpegVersion: versions.ffmpegVersion,
          timeline: "container-origin-relative" as const, ffmpegSceneThreshold: sceneThreshold,
          minChangedRatio, decoderThreads: 1 as const, maxInputPixels: 8388608,
          maxWallMs: Math.min(15_000, this.config.limits.mediaTimeoutMs),
          selectedFramePtsAvailable: false as boolean },
      };
      if (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024) throw new UrmaError("OUTPUT_LIMIT_EXCEEDED", "Discovery hints exceed the 128 KiB analysis payload budget; lower the candidate budget");
      return result;
    });
  }
}

export type DiscoveryResult = Awaited<ReturnType<DiscoveryAcquirer["get"]>>;
