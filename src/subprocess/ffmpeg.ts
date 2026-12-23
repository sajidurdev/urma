import { availableParallelism } from "node:os";
import path from "node:path";
import { readFile, rm, stat, open } from "node:fs/promises";
import type { UrmaConfig } from "../config.js";
import { UrmaError } from "../core/errors.js";
import { frameCropGeometry, validateFrameCrop, type FrameCrop, type FrameCropGeometry } from "../core/frame-crop.js";
import type { RemoteOperationContext } from "../remote/operation-context.js";
import { runChecked, type ProcessResult, type RunOptions } from "./runner.js";
import { mediaInputKind, subprocessMediaInput } from "./remote-media.js";
import { Ffprobe } from "./ffprobe.js";
import { verifyRuntimeTool } from "../distribution/integrity.js";
import type { AnalysisDimensions } from "../core/visual-delta.js";
import { primaryVideoStream } from "../core/video-stream.js";

export type RgbFrame = Readonly<{ rgb: Buffer; presentationTimeMs: number; keyframe: boolean }>;
export type AnalysisMask = Readonly<{ x: number; y: number; width: number; height: number }>;

function validMasks(masks: readonly AnalysisMask[] | undefined, width: number, height: number): boolean {
  return (masks ?? []).every((mask) => [mask.x, mask.y, mask.width, mask.height].every(Number.isSafeInteger) &&
    mask.x >= 0 && mask.y >= 0 && mask.width >= 1 && mask.height >= 1 && mask.x + mask.width <= width && mask.y + mask.height <= height);
}

/** Scale to the analysis grid, then paint excluded pixels one constant color so they never register change. */
function analysisScale(width: number, height: number, masks: readonly AnalysisMask[] | undefined): string {
  return `scale=${width}:${height}:flags=area,setsar=1,format=rgb24` +
    (masks ?? []).map((mask) => `,drawbox=x=${mask.x}:y=${mask.y}:w=${mask.width}:h=${mask.height}:color=black:t=fill`).join("");
}

/** Pair raw RGB24 output with showinfo PTS records; every emitted frame must have a measured timestamp. */
function parseRgbFrames(stdout: Buffer, stderr: string, width: number, height: number, maxFrames: number, mergeRepeats = false): RgbFrame[] {
  const frameBytes = width * height * 3;
  const count = stdout.length / frameBytes;
  const timebases = [...stderr.matchAll(/^\[Parsed_showinfo_[^\]]+\] config in time_base:\s*(\d+)\/(\d+)/gmu)];
  const records = [...stderr.matchAll(/^\[Parsed_showinfo_[^\]]+\].*?\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:[^\r\n]*?\bs:(\d+)x(\d+).*?\biskey:(\d+)/gmu)];
  const numerator = Number(timebases[0]?.[1]), denominator = Number(timebases[0]?.[2]);
  if (!Number.isInteger(count) || count > maxFrames || count > records.length ||
    (count > 0 && ![numerator, denominator].every((value) => Number.isSafeInteger(value) && value > 0))) {
    throw new UrmaError("MEDIA_INVALID", "RGB output did not match its frame geometry or measured timestamp records");
  }
  const frames: RgbFrame[] = [];
  for (let index = 0; index < count; index++) {
    const record = records[index]!;
    const pts = Number(record[2]);
    const presentationTimeMs = pts * numerator * 1000 / denominator;
    // A frame selected by two interleaved branches is emitted twice with one timestamp.
    if (mergeRepeats && presentationTimeMs === frames.at(-1)?.presentationTimeMs &&
      stdout.subarray(index * frameBytes, (index + 1) * frameBytes).equals(frames.at(-1)!.rgb)) continue;
    if (Number(record[1]) !== index || !Number.isSafeInteger(pts) || Number(record[3]) !== width || Number(record[4]) !== height ||
      !Number.isFinite(presentationTimeMs) || Math.abs(presentationTimeMs) > Number.MAX_SAFE_INTEGER ||
      presentationTimeMs <= (frames.at(-1)?.presentationTimeMs ?? -Infinity)) {
      throw new UrmaError("MEDIA_INVALID", "RGB frame timestamps or display geometry changed during analysis");
    }
    frames.push({ rgb: stdout.subarray(index * frameBytes, (index + 1) * frameBytes), presentationTimeMs, keyframe: record[5] === "1" });
  }
  return frames;
}
/** Stretch anamorphic frames to the shape they are shown in; a no-op for square pixels. */
const SQUARE_PIXELS = "setsar='if(gt(sar,0),sar,1)':max=2147483647,scale=w='if(lte(iw*max(sar,1),32768)*lte(ih*max(1/sar,1),32768)*lte(iw*ih*max(sar,1/sar),67108864),max(1,round(iw*max(sar,1))),nan)':h='max(1,round(ih*max(1/sar,1)))',setsar=1";
/** Largest decoded picture and allocation: 8K, so cinema 4K and 5K or 6K screen recordings decode. */
const MAX_DECODE_PIXELS = String(8192 * 4352);
/**
 * A shot cut is a frame whose scene score is at least 0.1 (FFmpeg's scdet default) and three times
 * the recent average, so that steady or shaking camera motion does not count as cutting.
 */
const CUT_SELECT = "st(1,gt(scene,0.1)*gt(scene,3*ld(0)));st(0,0.75*ld(0)+0.25*scene);ld(1)";
const MAX_LOGGED_CUTS = 2_000;
/**
 * Joined clips can change size or colour settings partway. FFmpeg would rebuild the filters there and
 * restart their frame counts and history; the scale filter that every analysis starts with adapts instead.
 */
const KEEP_FILTERS = ["-reinit_filter", "0"];
/** Decoding is most of the work of a scan. Half the processor at most, since two scans can run at once. */
const SCAN_THREADS = String(Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))));
/** Longest single scan; discovery's own deadline is not longer. */
export const MAX_SCAN_MS = 40_000;
const MAX_DECODE_ALLOCATION = String(128 * 1024 * 1024);
/** PQ and HLG pictures look grey and flat unless mapped down to the range a JPEG holds. */
function toneMap(transfer: string): string {
  return `setparams=color_primaries=bt2020:color_trc=${transfer}:colorspace=bt2020nc,zscale=t=linear:npl=100,` +
    "format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,";
}
/** Probed once per file state; keyed by path, size and modification time. */
const hdrTransfers = new Map<string, Promise<string | null>>();
/** Whether each FFmpeg binary has the filters tone mapping needs. */
const toneMapSupport = new Map<string, Promise<boolean>>();
export type SelectedFrameTimestamp = Readonly<{ pts: string; timeBase: string; presentationTimeMs: number }>;

/** How far before the end a target may fall and still be served by the final frame. */
const LAST_FRAME_WINDOW_MS = 1000;

/** MPEG-TS packets are 188 bytes, each starting with the sync byte 0x47. */
/**
 * MP4/MOV and Matroska/WebM carry an index FFmpeg seeks by exactly. MPEG-TS, MPEG-PS, FLV, AVI and
 * others can start decoding after the requested time, which silently returns a later frame.
 */
async function hasReliableSeek(media: string): Promise<boolean> {
  if (mediaInputKind(media) === "remote") return true;
  const handle = await open(media, "r").catch(() => null);
  if (!handle) return true;
  try {
    const head = Buffer.alloc(8);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (bytesRead < head.length) return true;
    return head.readUInt32BE(0) === 0x1a45dfa3 ||
      /^(?:ftyp|moov|mdat|wide|free|skip|pnot)$/u.test(head.toString("latin1", 4, 8));
  } finally {
    await handle.close();
  }
}

/** How far ahead of the target to try seeking, before falling back to decoding from the start. */
const SEEK_PREROLL_MS = [1_000, 10_000, 60_000];
const seekSeconds = (ms: number) => (ms / 1000).toFixed(9);
/** Input arguments for a target time; `trim` means frames before it still have to be dropped. */
type SeekPlan = Readonly<{ args: string[]; trim: boolean }>;

async function hasContent(file: string): Promise<boolean> {
  try {
    const info = await stat(file);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

export class Ffmpeg {
  constructor(
    readonly config: UrmaConfig,
    readonly remoteContext: RemoteOperationContext | null = null,
    readonly runner: (
      executable: string,
      args: readonly string[],
      options?: RunOptions,
    ) => Promise<ProcessResult> = runChecked,
  ) {}
  async version(signal?: AbortSignal): Promise<string> {
    await verifyRuntimeTool(this.config, "ffmpeg");
    const result = await this.runner(this.config.ffmpeg, ["-version"], {
      timeoutMs: 10_000,
      maxStdoutBytes: 256 * 1024,
      maxStderrBytes: 256 * 1024,
      signal,
      debug: this.config.debug,
      label: "ffmpeg",
      diagnosticRole: "binary-version",
    });
    return result.stdout.toString("utf8").split(/\r?\n/, 1)[0] ?? "unknown";
  }
  /**
   * Start decoding no later than `atMs`. Where seeking cannot be trusted, keep a seek point only
   * after checking that it really begins on a keyframe at or before the target.
   */
  private canToneMap(signal: AbortSignal | undefined): Promise<boolean> {
    let support = toneMapSupport.get(this.config.ffmpeg);
    if (!support) {
      support = this.runner(this.config.ffmpeg, ["-hide_banner", "-filters"], {
        timeoutMs: 10_000,
        maxStdoutBytes: 512 * 1024,
        maxStderrBytes: 64 * 1024,
        signal,
        debug: this.config.debug,
        label: "ffmpeg",
        diagnosticRole: "binary-version",
      }).then((result) => {
        const filters = result.stdout.toString("utf8");
        return / zscale /u.test(filters) && / tonemap /u.test(filters);
      });
      toneMapSupport.set(this.config.ffmpeg, support);
    }
    return support.catch(() => {
      toneMapSupport.delete(this.config.ffmpeg);
      return false;
    });
  }

  private async hdrFilter(media: string, signal: AbortSignal | undefined): Promise<string> {
    if (mediaInputKind(media) === "remote") return "";
    const info = await stat(media).catch(() => null);
    if (!info?.isFile()) return "";
    const key = `${media}\0${info.size}\0${info.mtimeMs}`;
    let transfer = hdrTransfers.get(key);
    if (!transfer) {
      transfer = new Ffprobe(this.config).inspect(media, signal).then((probe) => {
        const streams = Array.isArray(probe.streams) ? probe.streams as Record<string, unknown>[] : [];
        const value = primaryVideoStream(streams)?.color_transfer;
        return value === "smpte2084" || value === "arib-std-b67" ? value : null;
      });
      hdrTransfers.set(key, transfer);
    }
    try {
      const value = await transfer;
      // A build without these filters still returns the frame, just unmapped.
      return value !== null && await this.canToneMap(signal) ? toneMap(value) : "";
    } catch {
      // Unreadable media fails properly in the decode that follows.
      hdrTransfers.delete(key);
      return "";
    }
  }

  private async seekPlan(
    media: string,
    mediaInput: Awaited<ReturnType<typeof subprocessMediaInput>>,
    atMs: number,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<SeekPlan> {
    if (await hasReliableSeek(media)) return { args: ["-ss", seekSeconds(atMs)], trim: false };
    for (const preroll of SEEK_PREROLL_MS) {
      if (atMs <= preroll) break;
      const args = ["-noaccurate_seek", "-ss", seekSeconds(atMs - preroll)];
      const probe = await this.runner(
        this.config.ffmpeg,
        [
          ...mediaInput.args, "-v", "info", "-copyts", "-start_at_zero", ...args, "-i", mediaInput.input,
          "-map", "0:V:0", "-vf", "showinfo", "-frames:v", "1", "-an", "-sn", "-dn", "-f", "null", "-",
        ],
        {
          timeoutMs,
          maxStdoutBytes: 1024,
          maxStderrBytes: this.config.limits.subprocessStderrBytes,
          signal,
          inputFile: mediaInput.inputFile,
          debug: this.config.debug,
          label: "ffmpeg",
          diagnosticRole: "ffmpeg-exact-frame",
        },
      );
      const stderr = probe.stderr.toString("utf8");
      const timebase = /^\[Parsed_showinfo_[^\]]+\] config in time_base:\s*(\d+)\/(\d+)/mu.exec(stderr);
      const first = /^\[Parsed_showinfo_[^\]]+\].*?\bn:\s*0\s+pts:\s*(-?\d+)\s+pts_time:[^\r\n]*?\biskey:1/mu.exec(stderr);
      if (timebase && first && Number(first[1]) * Number(timebase[1]) * 1000 / Number(timebase[2]) <= atMs) {
        return { args, trim: true };
      }
    }
    return { args: [], trim: true };
  }

  async extractJpeg(
    media: string,
    atMs: number,
    output: string,
    signal?: AbortSignal,
    crop?: FrameCrop,
    onSelectedFrame?: (selected: SelectedFrameTimestamp) => void,
  ): Promise<FrameCropGeometry | void> {
    if (crop) crop = validateFrameCrop(crop);
    await verifyRuntimeTool(this.config, "ffmpeg");
    await rm(output, { force: true });
    const mediaInput = await subprocessMediaInput(media, this.remoteContext);
    const hdr = await this.hdrFilter(media, signal);
    // untilEnd keeps overwriting the output with each later frame, so the file ends up holding the last one.
    const run = async (seekMs: number, untilEnd: boolean) => {
      const seek = await this.seekPlan(media, mediaInput, seekMs, signal, this.config.limits.mediaTimeoutMs);
      // select rather than trim: trim rounds the bound to the stream's time base and can keep an earlier frame.
      const trim = seek.trim ? `select='gte(t\\,${seekSeconds(seekMs - 0.001)})',` : "";
      return await this.runner(
      this.config.ffmpeg,
      [
        ...mediaInput.args,
        "-v",
        "info", "-copyts", "-start_at_zero",
        ...seek.args,
        "-i",
        mediaInput.input,
        "-map", "0:V:0",
        ...(crop ? [
          "-vf",
          // Autorotation precedes this graph. Correct SAR before interpreting percentages.
          `${trim}${hdr}${SQUARE_PIXELS},showinfo,format=yuv444p,` +
          `crop=w='max(1,min(iw,ceil(iw*${crop.x + crop.w}/100))-min(iw-1,floor(iw*${crop.x}/100)))':` +
          `h='max(1,min(ih,ceil(ih*${crop.y + crop.h}/100))-min(ih-1,floor(ih*${crop.y}/100)))':` +
          `x='min(iw-1,floor(iw*${crop.x}/100))':y='min(ih-1,floor(ih*${crop.y}/100))':exact=1`,
        ] : ["-vf", `${trim}${hdr}${SQUARE_PIXELS},showinfo`]),
        ...(untilEnd ? ["-update", "1"] : ["-frames:v", "1"]),
        "-fps_mode", "passthrough",
        "-pix_fmt",
        crop ? "yuvj444p" : "yuvj420p",
        "-q:v",
        "2",
        "-y",
        output,
      ],
      {
        timeoutMs: this.config.limits.mediaTimeoutMs,
        maxStdoutBytes: 512 * 1024,
        maxStderrBytes: this.config.limits.subprocessStderrBytes,
        signal,
        inputFile: mediaInput.inputFile,
        debug: this.config.debug,
        label: "ffmpeg",
        diagnosticRole: "ffmpeg-exact-frame",
      },
    );
    };
    let result = await run(atMs, false);
    let fromEnd = false;
    if (!(await hasContent(output))) {
      // No frame starts at or after the target: it falls inside the final frame, which is what is on screen then.
      result = await run(Math.max(0, atMs - LAST_FRAME_WINDOW_MS), true);
      fromEnd = true;
    }
    // Parse anchored decoder records, never pts_time's rounded text or input metadata.
    const stderr = result.stderr.toString("utf8");
    const timebase = /^\[Parsed_showinfo_[^\]]+\] config in time_base:\s*(\d+)\/(\d+)/mu.exec(stderr);
    const records = [...stderr.matchAll(/^\[Parsed_showinfo_[^\]]+\].*?\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/gmu)];
    const chosen = fromEnd ? records.at(-1) : records.find((record) => record[1] === "0");
    let presentationTimeMs: number | undefined;
    if (timebase && chosen) {
      const pts = Number(chosen[2]), numerator = Number(timebase[1]), denominator = Number(timebase[2]);
      const value = pts * numerator * 1000 / denominator;
      if ([pts, numerator, denominator].every(Number.isSafeInteger) && numerator > 0 && denominator > 0 &&
        Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) presentationTimeMs = value;
    }
    // The fallback only stands for the target if its frame started shortly before it.
    if (fromEnd && !(presentationTimeMs !== undefined && presentationTimeMs <= atMs && atMs - presentationTimeMs <= LAST_FRAME_WINDOW_MS)) {
      await rm(output, { force: true });
    } else if (timebase && chosen && presentationTimeMs !== undefined) {
      onSelectedFrame?.({ pts: chosen[2]!, timeBase: `${Number(timebase[1])}/${Number(timebase[2])}`, presentationTimeMs });
    }
    try {
      const info = await stat(output);
      if (!info.isFile() || info.size < 1) throw new Error("empty output");
    } catch (error) {
      if (error instanceof UrmaError) throw error;
      throw new UrmaError(
        "FRAME_EXTRACTION_FAILED",
        "ffmpeg completed without producing a JPEG frame; verify that the requested timestamp is present in the media",
        { retryable: true, cause: error },
      );
    }
    if (crop) {
      const size = /^\[Parsed_showinfo_[^\]]+\].*?\bn:\s*0\b.*?\bs:(\d+)x(\d+)\b/mu.exec(stderr);
      if (!size) {
        throw new UrmaError("MEDIA_INVALID", "Crop extraction omitted displayed-source geometry; retry from validated source media");
      }
      return frameCropGeometry(crop, Number(size[1]), Number(size[2]));
    }
  }
  /**
   * One decode pass that serves several nearby targets, instead of one seek and keyframe preroll each.
   * Selects, per target, the same frame extractJpeg would (the first at or after it) with the same JPEG
   * settings. `targetsMs` must be ascending. Returns a file per target that was served; the caller
   * falls back to extractJpeg for the rest.
   */
  async extractJpegWindow(
    media: string,
    targetsMs: readonly number[],
    directory: string,
    signal?: AbortSignal,
  ): Promise<Map<number, { file: string; selected: SelectedFrameTimestamp }>> {
    // Where seeking is unreliable each target has to be checked on its own, by the per-frame path.
    if (!await hasReliableSeek(media)) return new Map();
    await verifyRuntimeTool(this.config, "ffmpeg");
    const mediaInput = await subprocessMediaInput(media, this.remoteContext);
    // A microsecond of slack keeps a frame whose timestamp equals the target after float conversion.
    const bounds = targetsMs.map((value) => (value / 1000 - 1e-6).toFixed(9));
    const select = bounds.map((bound) => `gte(t,${bound})*(isnan(prev_selected_t)+lt(prev_selected_t,${bound}))`).join("+");
    const result = await this.runner(
      this.config.ffmpeg,
      [
        ...mediaInput.args,
        "-v", "info", "-copyts", "-start_at_zero",
        "-ss", (targetsMs[0]! / 1000).toFixed(9),
        "-to", ((targetsMs.at(-1)! + 1000) / 1000).toFixed(9),
        "-i", mediaInput.input,
        "-map", "0:V:0",
        "-vf", `select='${select}',${await this.hdrFilter(media, signal)}${SQUARE_PIXELS},showinfo`,
        "-frames:v", String(targetsMs.length),
        "-fps_mode", "passthrough",
        "-pix_fmt", "yuvj420p",
        "-q:v", "2",
        "-y", path.join(directory, "frame-%d.jpg"),
      ],
      {
        timeoutMs: this.config.limits.mediaTimeoutMs,
        maxStdoutBytes: 512 * 1024,
        maxStderrBytes: this.config.limits.subprocessStderrBytes,
        signal,
        inputFile: mediaInput.inputFile,
        debug: this.config.debug,
        label: "ffmpeg",
        diagnosticRole: "ffmpeg-exact-frame",
      },
    );
    const stderr = result.stderr.toString("utf8");
    const timebase = /^\[Parsed_showinfo_[^\]]+\] config in time_base:\s*(\d+)\/(\d+)/mu.exec(stderr);
    const records = [...stderr.matchAll(/^\[Parsed_showinfo_[^\]]+\].*?\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/gmu)];
    const served = new Map<number, { file: string; selected: SelectedFrameTimestamp }>();
    if (!timebase) return served;
    const numerator = Number(timebase[1]), denominator = Number(timebase[2]);
    const frames = records.map((record) => ({
      file: path.join(directory, `frame-${Number(record[1]) + 1}.jpg`),
      pts: record[2]!,
      presentationTimeMs: Number(record[2]) * numerator * 1000 / denominator,
    }));
    for (const target of targetsMs) {
      const frame = frames.find((item) => item.presentationTimeMs >= target - 1e-3);
      if (!frame || frame.presentationTimeMs < 0 || !Number.isSafeInteger(Number(frame.pts)) || !await hasContent(frame.file)) continue;
      served.set(target, { file: frame.file, selected: { pts: frame.pts, timeBase: `${numerator}/${denominator}`, presentationTimeMs: frame.presentationTimeMs } });
    }
    return served;
  }
  /**
   * One sequential pass that compares every decoded frame with the start of its still period.
   * Emits RGB only for the first frame, one frame inside each still period, and each frame that
   * ends a still period. Stills come from freezedetect: a period with every frame within `noise`
   * mean absolute difference of its first frame, lasting at least `minStillMs`.
   */
  async rgbChanges(
    media: string,
    dimensions: AnalysisDimensions,
    options: Readonly<{ seekMs: number; endMs: number; maxFrames: number; timeoutMs: number; noise: number; minStillMs: number;
      sampleStrideMs?: number; branchCap?: number; cuts?: boolean; masks?: readonly AnalysisMask[] }>,
    signal?: AbortSignal,
  ): Promise<{ frames: (RgbFrame & { kind: "first" | "still" | "change" | "sample"; sampled: boolean })[]; stills: { startMs: number; endMs: number | null }[];
    cuts: number[]; emitted: number; complete: boolean; changesCapped: boolean }> {
    const { width, height } = dimensions;
    if (!Number.isSafeInteger(options.maxFrames) || options.maxFrames < 2 || options.maxFrames > 240 ||
      ![width, height].every((value) => Number.isSafeInteger(value) && value >= 4 && value % 4 === 0) || width > 256 || height > 144 ||
      !Number.isFinite(options.seekMs) || options.seekMs < 0 || !Number.isFinite(options.endMs) || options.endMs <= options.seekMs ||
      !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > MAX_SCAN_MS ||
      !(options.noise > 0 && options.noise < 1) || !(options.minStillMs > 0) || !validMasks(options.masks, width, height) ||
      (options.sampleStrideMs !== undefined && !(options.sampleStrideMs > 0)) ||
      (options.branchCap !== undefined && !(Number.isSafeInteger(options.branchCap) && options.branchCap >= 1))) {
      throw new UrmaError("INVALID_SOURCE", "Change analysis requires a 4px grid within 256x144, 2-240 frames, ordered finite seek bounds, noise in (0,1), a positive still duration and a 1-40000 ms timeout");
    }
    await verifyRuntimeTool(this.config, "ffmpeg");
    const mediaInput = await subprocessMediaInput(media, this.remoteContext);
    const frameBytes = width * height * 3;
    const seconds = (ms: number) => (ms / 1000).toFixed(9);
    const sampling = options.sampleStrideMs !== undefined;
    const branchCap = options.branchCap === undefined ? "" : `,select='lt(selected_n\\,${options.branchCap})'`;
    const branches = sampling ? 4 : 3;
    // Shot cuts are only logged, never emitted, so they take nothing from the frame budget.
    const cutting = options.cuts === true;
    // One detector before the split: every branch sees the same still-period metadata and it logs once.
    const seek: SeekPlan = options.seekMs > 0
      ? await this.seekPlan(media, mediaInput, options.seekMs, signal, options.timeoutMs)
      : { args: [], trim: false };
    const trimStart = seek.trim ? `start=${seconds(options.seekMs)}:` : "";
    const graph = [
      `[0:V:0]trim=${trimStart}end=${seconds(options.endMs)},${analysisScale(width, height, options.masks)},` +
        `freezedetect@detect=n=${options.noise}:d=${seconds(options.minStillMs)},` +
        `split=${branches + (cutting ? 1 : 0)}[first_in][still_in][change_in]${sampling ? "[sample_in]" : ""}${cutting ? "[cut_in]" : ""}`,
      "[first_in]trim=end_frame=1[first]",
      // Branch caps bound still and change frames while the pass, and its samples, still cover the range.
      `[still_in]metadata=mode=select:key=lavfi.freezedetect.freeze_start${branchCap}[still]`,
      `[change_in]metadata=mode=select:key=lavfi.freezedetect.freeze_end${branchCap},metadata=mode=add:key=urma.change:value=1[change]`,
      ...(sampling ? [`[sample_in]select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,${seconds(options.sampleStrideMs!)})',` +
        "metadata=mode=add:key=urma.sample:value=1[sample]"] : []),
      ...(cutting ? [`[cut_in]settb=1/1000000,select='${CUT_SELECT}',select='lt(selected_n\\,${MAX_LOGGED_CUTS})',` +
        "metadata@cuts=mode=print,nullsink"] : []),
      // Interleave orders the selections by timestamp into one microsecond-timebase stream; the
      // print filters log the exact PTS of change and sample frames.
      `[first][still][change]${sampling ? "[sample]" : ""}interleave=n=${branches},metadata@changes=mode=print:key=urma.change,` +
        `${sampling ? "metadata@samples=mode=print:key=urma.sample," : ""}showinfo[out]`,
    ].join(";");
    const result = await this.runner(this.config.ffmpeg, [
      ...mediaInput.args, "-v", "info", "-copyts", "-start_at_zero",
      "-max_alloc", MAX_DECODE_ALLOCATION,
      "-threads", SCAN_THREADS, "-filter_threads", "1", "-max_pixels", MAX_DECODE_PIXELS,
      ...KEEP_FILTERS, ...seek.args,
      "-i", mediaInput.input,
      "-filter_complex_threads", "1", "-filter_complex", graph, "-map", "[out]",
      "-an", "-sn", "-dn",
      "-frames:v", String(options.maxFrames), "-fps_mode", "passthrough",
      "-threads", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ], {
      timeoutMs: options.timeoutMs, signal, inputFile: mediaInput.inputFile,
      maxStdoutBytes: frameBytes * options.maxFrames,
      // Still-period events keep logging after the branch caps; at most one per 100 ms of video.
      maxStderrBytes: this.config.limits.subprocessStderrBytes,
      debug: this.config.debug, label: "ffmpeg", diagnosticRole: "ffmpeg-visual-analysis",
    });
    const stderr = result.stderr.toString("utf8");
    const frames = parseRgbFrames(result.stdout, stderr, width, height, options.maxFrames, true);
    const emitted = result.stdout.length / frameBytes;
    // FFmpeg 6.1 logs this filter as "freezedetect", newer releases by its instance name.
    const events = [...stderr.matchAll(/^\[freezedetect(?:@detect)? @ [^\]]+\] lavfi\.freezedetect\.(freeze_start|freeze_end): (\d+(?:\.\d+)?)\s*$/gmu)];
    // A print filter logs "frame:N pts:P" for each marked frame, in the interleaved microsecond timebase.
    const marked = (records: RegExp) => {
      const pts = new Set([...stderr.matchAll(records)].map((match) => Number(match[1])));
      return (frame: RgbFrame) => pts.has(Math.round(frame.presentationTimeMs * 1000));
    };
    const changed = marked(/^\[metadata@changes @ [^\]]+\] frame:\s*\d+\s+pts:\s*(\d+)\s/gmu);
    const sampled = marked(/^\[metadata@samples @ [^\]]+\] frame:\s*\d+\s+pts:\s*(\d+)\s/gmu);
    const classified = frames.map((frame, index) => ({ ...frame, sampled: sampled(frame),
      kind: index === 0 ? "first" as const : changed(frame) ? "change" as const
        : sampled(frame) ? "sample" as const : "still" as const }));
    // FFmpeg 6.1 logs still bounds with six significant digits, so use the emitted frame's exact PTS.
    const anchors = classified.filter((frame) => frame.kind === "first" || frame.kind === "change")
      .map((frame) => frame.presentationTimeMs);
    const exact = (ms: number) => {
      const rounding = ms > 0 ? 0.5 * 10 ** (Math.floor(Math.log10(ms / 1000)) - 5) * 1000 : 0;
      return anchors.find((anchor) => Math.abs(anchor - ms) <= rounding + 0.0015) ?? ms;
    };
    const stills: { startMs: number; endMs: number | null }[] = [];
    for (const [, kind, value] of events) {
      const ms = exact(Number(value) * 1000);
      if (kind === "freeze_start") stills.push({ startMs: ms, endMs: null });
      else if (stills.at(-1)?.endMs === null) stills.at(-1)!.endMs = ms;
      else throw new UrmaError("MEDIA_INVALID", "Still-period records ended a period that never started");
    }
    const cuts = [...stderr.matchAll(/^\[metadata@cuts @ [^\]]+\] frame:\s*\d+\s+pts:\s*(\d+)\s/gmu)].map((match) => Number(match[1]) / 1000);
    return {
      frames: classified, stills, cuts, emitted, complete: emitted < options.maxFrames,
      changesCapped: options.branchCap !== undefined &&
        classified.filter((frame) => frame.kind === "change").length >= options.branchCap,
    };
  }

  /** Bounded RGB24 output, with PTS retained relative to this input's container origin. */
  async rgbFrames(
    media: string,
    dimensions: AnalysisDimensions,
    options: Readonly<{ seekMs: number; endMs: number; maxFrames: number; keyframes?: boolean;
      /** Start at the keyframe the container's index gives for seekMs, whatever its exact time. */
      nearestKeyframe?: boolean; timeoutMs: number; strideMs?: number; afterMs?: number; masks?: readonly AnalysisMask[] }>,
    signal?: AbortSignal,
  ): Promise<RgbFrame[]> {
    const { width, height } = dimensions;
    if (!Number.isSafeInteger(options.maxFrames) || options.maxFrames < 1 || options.maxFrames > 240 ||
      ![width, height].every((value) => Number.isSafeInteger(value) && value >= 4 && value % 4 === 0) || width > 256 || height > 144 ||
      !Number.isFinite(options.seekMs) || options.seekMs < 0 || !Number.isFinite(options.endMs) || options.endMs <= options.seekMs ||
      !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > MAX_SCAN_MS ||
      (options.strideMs !== undefined && (!Number.isFinite(options.strideMs) || options.strideMs <= 0)) ||
      (options.afterMs !== undefined && (!Number.isFinite(options.afterMs) || options.afterMs >= options.endMs)) ||
      !validMasks(options.masks, width, height)) {
      throw new UrmaError("INVALID_SOURCE", "RGB analysis requires a 4px grid within 256x144, 1-240 frames, ordered finite seek bounds, a positive stride and a 1-40000 ms timeout");
    }
    await verifyRuntimeTool(this.config, "ffmpeg");
    const mediaInput = await subprocessMediaInput(media, this.remoteContext);
    const seconds = (ms: number) => (ms / 1000).toFixed(9);
    // Selecting before scaling keeps skipped frames out of the scaler. Seeking alone cannot
    // exclude a frame within timestamp rounding of the seek point, so afterMs is an explicit bound.
    const terms = [
      ...(options.afterMs === undefined ? [] : [`gt(t\\,${seconds(options.afterMs)})`]),
      ...(options.strideMs === undefined ? [] : [`(isnan(prev_selected_t)+gte(t-prev_selected_t\\,${seconds(options.strideMs)}))`]),
    ];
    const seek: SeekPlan = options.nearestKeyframe
      ? { args: ["-noaccurate_seek", "-ss", seekSeconds(options.seekMs)], trim: false }
      : options.seekMs > 0
      ? await this.seekPlan(media, mediaInput, options.seekMs, signal, options.timeoutMs)
      : { args: [], trim: false };
    const select = (seek.trim ? `trim=start=${seconds(options.seekMs)},` : "") +
      (terms.length === 0 ? "" : `select='${terms.join("*")}',`);
    const result = await this.runner(this.config.ffmpeg, [
      ...mediaInput.args, "-v", "info", "-copyts", "-start_at_zero",
      "-max_alloc", MAX_DECODE_ALLOCATION,
      "-threads", options.nearestKeyframe ? "1" : SCAN_THREADS, "-filter_threads", "1", "-max_pixels", MAX_DECODE_PIXELS,
      ...(options.keyframes || options.nearestKeyframe ? ["-skip_frame", "nokey"] : []),
      ...KEEP_FILTERS, ...seek.args,
      "-i", mediaInput.input,
      "-map", "0:V:0", "-to", seconds(options.endMs), "-vf",
      `${select}${analysisScale(width, height, options.masks)},showinfo`,
      "-an", "-sn", "-dn",
      "-frames:v", String(options.maxFrames), "-fps_mode", "passthrough",
      "-threads", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ], {
      timeoutMs: options.timeoutMs, signal, inputFile: mediaInput.inputFile,
      maxStdoutBytes: width * height * 3 * options.maxFrames,
      maxStderrBytes: Math.min(this.config.limits.subprocessStderrBytes, 512 * 1024),
      debug: this.config.debug, label: "ffmpeg", diagnosticRole: "ffmpeg-visual-analysis",
    });
    return parseRgbFrames(result.stdout, result.stderr.toString("utf8"), width, height, options.maxFrames);
  }

  async textSubtitles(media: string, streamIndex: number, signal?: AbortSignal): Promise<Buffer> {
    if (!Number.isSafeInteger(streamIndex) || streamIndex < 0) throw new UrmaError("INVALID_SOURCE", "Embedded subtitle stream index must be a nonnegative safe integer");
    if (signal?.aborted) throw new UrmaError("CANCELLED", "Embedded subtitle extraction was cancelled");
    await verifyRuntimeTool(this.config, "ffmpeg");
    const input = await subprocessMediaInput(media, null);
    const result = await this.runner(this.config.ffmpeg, [
      ...input.args, "-v", "error", "-copyts", "-start_at_zero", "-max_alloc", MAX_DECODE_ALLOCATION, "-threads", "1",
      "-i", input.input, "-map", `0:${streamIndex}`, "-an", "-vn", "-dn", "-c:s", "webvtt", "-f", "webvtt", "pipe:1",
    ], { signal, inputFile: input.inputFile, timeoutMs: Math.min(15_000, this.config.limits.mediaTimeoutMs),
      maxStdoutBytes: this.config.limits.resourceBytes, maxStderrBytes: this.config.limits.subprocessStderrBytes,
      debug: this.config.debug, label: "ffmpeg", diagnosticRole: "ffmpeg-embedded-subtitles" });
    return result.stdout;
  }

  /** Strict identity of every decoded RGB pixel; no scaling or tolerance. */
  async fullResolutionRgbIdentity(media: string, timeoutMs: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000) {
      throw new UrmaError("INVALID_SOURCE", "Full-resolution verification requires a 1-15000 ms timeout");
    }
    await verifyRuntimeTool(this.config, "ffmpeg");
    const input = await subprocessMediaInput(media, this.remoteContext);
    const result = await this.runner(this.config.ffmpeg, [
      ...input.args, "-v", "info", "-max_alloc", MAX_DECODE_ALLOCATION, "-threads", "1", "-filter_threads", "1", "-max_pixels", MAX_DECODE_PIXELS,
      "-i", input.input, "-map", "0:V:0", "-an", "-sn", "-dn", "-vf", "format=rgb24,showinfo", "-frames:v", "1",
      "-threads", "1", "-f", "hash", "-hash", "sha256", "pipe:1",
    ], { signal, timeoutMs, inputFile: input.inputFile, maxStdoutBytes: 1024,
      maxStderrBytes: Math.min(this.config.limits.subprocessStderrBytes, 64 * 1024),
      debug: this.config.debug, label: "ffmpeg", diagnosticRole: "ffmpeg-full-resolution-identity" });
    const hash = /^SHA256=([a-f0-9]{64})\s*$/u.exec(result.stdout.toString("utf8"));
    const size = /^\[Parsed_showinfo_[^\]]+\].*?\bn:\s*0\b.*?\bfmt:rgb24\b.*?\bsar:(\d+)\/(\d+)\s+s:(\d+)x(\d+)\b/mu.exec(result.stderr.toString("utf8"));
    const width = Number(size?.[3]), height = Number(size?.[4]);
    if (!hash || ![width, height].every((value) => Number.isSafeInteger(value) && value > 0) || width * height > 8388608 ||
      !Number.isSafeInteger(Number(size?.[1])) || !Number.isSafeInteger(Number(size?.[2])) || Number(size?.[2]) < 1) {
      throw new UrmaError("MEDIA_INVALID", "Full-resolution RGB verification omitted its hash or valid native geometry");
    }
    return { width, height, sampleAspectRatio: `${size![1]}/${size![2]}`, sha256: hash[1]! };
  }

  async cropJpeg(
    image: string,
    crop: { width: number; height: number; x: number; y: number },
    output: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await verifyRuntimeTool(this.config, "ffmpeg");
    const mediaInput = await subprocessMediaInput(image, this.remoteContext);
    await this.runner(
      this.config.ffmpeg,
      [
        ...mediaInput.args,
        "-v",
        "error",
        "-i",
        mediaInput.input,
        "-vf",
        `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`,
        "-frames:v",
        "1",
        "-pix_fmt",
        "yuvj420p",
        "-q:v",
        "2",
        "-y",
        output,
      ],
      {
        timeoutMs: this.config.limits.mediaTimeoutMs,
        maxStdoutBytes: 512 * 1024,
        maxStderrBytes: this.config.limits.subprocessStderrBytes,
        signal,
        inputFile: mediaInput.inputFile,
        debug: this.config.debug,
        label: "ffmpeg",
        diagnosticRole: "ffmpeg-panel",
      },
    );
  }
  async validateJpeg(file: string): Promise<void> {
    let bytes: Buffer;
    try {
      bytes = await readFile(file);
    } catch (error) {
      if (
        error instanceof Error && "code" in error && error.code === "ENOENT"
      ) {
        throw new UrmaError(
          "FRAME_EXTRACTION_FAILED",
          "Expected JPEG output was not produced by ffmpeg; verify that the requested timestamp is present in the media",
          { retryable: true, cause: error },
        );
      }
      throw error;
    }
    if (
      bytes.length < 4 ||
      bytes[0] !== 0xff ||
      bytes[1] !== 0xd8 ||
      bytes.at(-2) !== 0xff ||
      bytes.at(-1) !== 0xd9
    ) {
      throw new UrmaError(
        "MEDIA_INVALID",
        `Extracted JPEG failed marker validation; retry acquisition from source media`,
      );
    }
  }
}
