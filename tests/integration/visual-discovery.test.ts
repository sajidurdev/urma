import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { buildMcpServer } from "../../src/mcp/server.js";
import { type DiscoveryResult } from "../../src/acquisition/discovery.js";
import type { VisualAnalyzer } from "../../src/acquisition/visual-analysis.js";
import { runChecked } from "../../src/subprocess/runner.js";
import { parseInvestigationRef } from "../../src/core/ids.js";
import { createInvestigationRef, remoteSourceRef, youtubeRemoteIdentity } from "../../src/core/ids.js";
import { parseVideoStreamCoverage, serializeVideoPtsCoverage } from "../../src/acquisition/video-timing.js";
import { Ffprobe } from "../../src/subprocess/ffprobe.js";
import type { ResolvedSource } from "../../src/sources/types.js";
import { putTestSource } from "../support/source-fixture.js";
import { exactFrameRequestKey } from "../../src/acquisition/frames.js";
import { Ffmpeg } from "../../src/subprocess/ffmpeg.js";
import { UrmaError } from "../../src/core/errors.js";

const timesMs = [0, 120, 500, 920, 960, 1400, 2200, 2600];
/** An app and an empty folder, for tests that make their own video. */
async function workspace(t: test.TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-visual-discovery-"));
  const app = await openUrma(loadConfig({ URMA_STRUCTURED_OUTPUT: "1", URMA_DATA_DIR: path.join(directory, "data"), URMA_LOCAL_ROOTS: directory }));
  t.after(async () => { app.close(); await rm(directory, { recursive: true, force: true }); });
  return { app, directory };
}
async function fixture(t: test.TestContext, offset = 0, rotation = 0, sar = "1/1") {
  const { app, directory } = await workspace(t);
  const input = path.join(directory, "input.rgb"), base = path.join(directory, "base.mp4");
  const rgb = timesMs.map((_, index) => {
    const image = Buffer.alloc(128 * 72 * 3);
    const color = index < 3 ? [70, 70, 70] : index < 6 ? [20, 20, 220] : [20, 220, 20];
    for (let pixel = 0; pixel < image.length; pixel += 3) image.set(color, pixel);
    if (index === 4) for (const [x, y] of [[8, 8], [100, 52]]) for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      image.set([255, 255, 255], (((y! + dy) * 128) + x! + dx) * 3);
    }
    return image;
  });
  await writeFile(input, Buffer.concat(rgb));
  const pts = timesMs.reduceRight((rest, time, index) => `if(eq(N,${index}),${time},${rest})`, "0");
  await runChecked("ffmpeg", ["-v", "error", "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", "128x72",
    "-framerate", "1000", "-i", input, "-vf", `settb=1/1000,setpts='${pts}',setsar=${sar}`,
    "-fps_mode", "vfr", "-c:v", "libx264", "-crf", "0", "-g", "999", "-sc_threshold", "0", "-bf", "0",
    "-pix_fmt", "yuv420p", "-video_track_timescale", "1000", "-y", base], { timeoutMs: 30_000 });
  const video = path.join(directory, "fixture.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-display_rotation:v:0", String(rotation), "-i", base,
    "-c", "copy", "-output_ts_offset", String(offset), "-y", video], { timeoutMs: 30_000 });
  const server = buildMcpServer(app.evidence, app.store, app.blobs, app.config);
  const client = new Client({ name: "visual-discovery-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  const inspection = await app.evidence.inspectVideo({ source: video });
  return { app, client, inspection, directory, video };
}
type Hints = Awaited<ReturnType<VisualAnalyzer["hints"]>>;
type Output = { discovery: DiscoveryResult; diffHints: Hints; frames: { atMs: number; artifactId: string }[];
  samplingGaps: { timestampBasis: string }; investigationRef: string };
function structured(result: CallToolResult): Output {
  assert(!result.isError, JSON.stringify(result.content));
  assert(result.structuredContent);
  return result.structuredContent as unknown as Output;
}

for (const offset of [0, 7]) test(`non-keyframe transitions retain VFR timing with source origin ${offset}s`, async (t) => {
  const { app, client, inspection, video } = await fixture(t, offset);
  const keyframes = await runChecked("ffprobe", ["-v", "error", "-select_streams", "v:0", "-skip_frame", "nokey",
    "-show_entries", "frame=pts_time", "-of", "json", video], { timeoutMs: 30_000 });
  assert.equal((JSON.parse(keyframes.stdout.toString()) as { frames: unknown[] }).frames.length, 1, "long-GOP fixture has only one keyframe");
  const args = { investigationRef: inspection.investigationRef, request: { kind: "discover", budget: 2, maxFrames: 24 } };
  const response = structured(await client.callTool({ name: "get_frames", arguments: args }));
  assert.deepEqual(response.frames.map((frame) => frame.atMs), [920, 2200]);
  assert.equal(response.discovery.survey.mode, "every-frame");
  assert(response.discovery.survey.busyMs! < 100, "only the 40 ms between the change and the dotted frame is too short to be still");
  assert(response.discovery.decodedAnalysisFrames <= 18, "the every-frame pass stays within three quarters of maxFrames");
  assert(response.discovery.candidates.every((candidate) => candidate.exactFrame &&
    candidate.comparedFromPresentationTimeMs < candidate.observedPresentationTimeMs));
  assert.equal(response.discovery.semanticInterpretation, false);
  assert.equal(response.discovery.provenance.selectedFramePtsAvailable, true);
  assert.equal(response.samplingGaps.timestampBasis, "requested");
  assert.equal(app.evidence.state(inspection.investigationRef).evidence.exactVisualPoints.length, 2, "scan-only RGB frames are not presented observations");
  const again = structured(await client.callTool({ name: "get_frames", arguments: { ...args, deduplicate: true } }));
  assert.deepEqual(again.discovery, response.discovery);
  assert.deepEqual(again.frames.map((frame) => [frame.atMs, frame.artifactId]), response.frames.map((frame) => [frame.atMs, frame.artifactId]));
  const assisted = structured(await client.callTool({ name: "get_frames", arguments: {
    ...args, request: { ...args.request, keyframeAssist: true },
  } }));
  // A single keyframe cannot reveal a change, so the survey falls back to decoded samples.
  assert.equal(assisted.discovery.survey.mode, "decoded-stride");
  assert.deepEqual(assisted.discovery.candidates.map((candidate) => candidate.requestedAtMs), [920, 2200]);
  assert(assisted.discovery.candidates.every((candidate) => candidate.exactFrame));
  const limited = structured(await client.callTool({ name: "get_frames", arguments: {
    ...args, request: { kind: "discover", budget: 1, maxFrames: 4 },
  } }));
  assert(limited.discovery.decodedAnalysisFrames <= 4);
  assert.equal(limited.discovery.survey.mode, "decoded-stride");
  assert.equal(limited.discovery.survey.fallbackReason, "many-changes");
  assert(limited.discovery.survey.largestGapMs! > 1000);
  t.diagnostic(`Known large-transition recall: ${response.frames.length}/2 with ${response.discovery.decodedAnalysisFrames} RGB frames; ${limited.frames.length}/2 with ${limited.discovery.decodedAnalysisFrames} RGB frames under the four-frame cap`);
  // Under the cap a change may stay unrefined, but it keeps the interval it was observed across.
  for (const candidate of limited.discovery.candidates) {
    assert(candidate.comparedFromPresentationTimeMs < candidate.observedPresentationTimeMs);
    assert(candidate.exactFrame || candidate.observedPresentationTimeMs - candidate.comparedFromPresentationTimeMs > 40);
  }
  const scoped = structured(await client.callTool({ name: "get_frames", arguments: {
    ...args, request: { kind: "discover", startMs: 500, endMs: 2400, budget: 2, maxFrames: 24 },
  } }));
  assert.deepEqual(scoped.frames.map((frame) => frame.atMs), [920, 2200]);
});

test("JPEG selection retains fractional VFR PTS without rounding to request milliseconds", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "fractional.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=128x72:r=30:d=0.134",
    "-frames:v", "4", "-vf", "settb=1/90000,setpts='if(eq(N,0),0,if(eq(N,1),3003,if(eq(N,2),10010,45045)))'",
    "-fps_mode", "vfr", "-enc_time_base", "1/90000", "-c:v", "libx264", "-g", "999", "-bf", "0",
    "-video_track_timescale", "90000", "-y", video], { timeoutMs: 30000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  const frames = await app.evidence.frames.get(source, inspection.investigationRef, [34, 112]);
  for (const [index, pts] of [10010, 45045].entries()) {
    const selected = frames[index]!.artifact.producer.selectedFrame as { pts: string; timeBase: string; presentationTimeMs: number };
    assert.equal(selected.pts, String(pts)); assert.equal(selected.timeBase, "1/90000");
    assert(Math.abs(selected.presentationTimeMs - pts / 90) < 1e-9);
  }
});

test("legacy cached JPEGs remain usable without inventing selected-frame timing", async (t) => {
  const { app, video, inspection } = await fixture(t);
  const source = (await app.evidence.resolver.resolve(video)).source;
  const [frame] = await app.evidence.frames.get(source, inspection.investigationRef, [501]);
  const producer = { ...frame!.artifact.producer }; delete producer.selectedFrame;
  app.store.putArtifact({ ...frame!.artifact, producer }, { requestKey: exactFrameRequestKey(source, 501), operation: "frame" });
  t.mock.method(Ffmpeg.prototype, "extractJpeg", async () => { throw new Error("Legacy canonical bytes must stay cached"); });
  const result = await app.evidence.getFrames({ investigationRef: inspection.investigationRef, request: { kind: "points", timesMs: [501] } });
  assert.equal(result.frames![0]!.selectedFrame, undefined);
  assert.equal(result.frames![0]!.artifactId, frame!.artifact.artifactId);
});

test("whole-range discovery localizes every persistent change in a minute-long recording", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "walkthrough.mp4");
  // Dialog, sidebar, full theme switch and a toast covering about 2.6% of the frame.
  const events = "drawbox=x=96:y=50:w=128:h=80:c=0xE0E0E0:t=fill:enable='between(t,12,23.99)'," +
    "drawbox=x=0:y=0:w=48:h=180:c=0x3060A0:t=fill:enable='gte(t,30)'," +
    "drawbox=x=0:y=0:w=320:h=180:c=0xF4F4F4:t=fill:enable='between(t,40,47.99)'," +
    "drawbox=x=224:y=12:w=80:h=20:c=0x30A050:t=fill:enable='between(t,52,53.99)'";
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=0x202830:s=320x180:r=30:d=60,${events}`,
    "-c:v", "libx264", "-g", "300", "-pix_fmt", "yuv420p", "-y", video], { timeoutMs: 30_000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  const request = { kind: "discover" as const, budget: 8 };
  const result = await app.evidence.discovery.get(source, inspection.investigationRef, request);
  const expected = [12000, 24000, 30000, 40000, 48000, 52000, 54000];
  assert.deepEqual(result.candidates.map((candidate) => candidate.requestedAtMs), expected, JSON.stringify(result.survey));
  assert(result.candidates.every((candidate) => candidate.exactFrame), "each change is pinned between adjacent decoded frames");
  assert.equal(result.survey.mode, "every-frame");
  assert.equal(result.survey.busyMs, 0);
  assert(result.decodedAnalysisFrames <= 20 + 60, "one pass emits the frames around each change plus its 60 samples");
  t.diagnostic(`Whole-range recall ${result.candidates.length}/7 with ${result.decodedAnalysisFrames} RGB frames`);
  const toast = result.candidates.find((candidate) => candidate.requestedAtMs === 52000)!;
  assert(toast.changedPixelRatio < .08, "the toast qualifies by its connected region, not the whole-frame ratio");
  assert(toast.largestRegion && toast.largestRegion.x >= 65 && toast.largestRegion.y <= 10);
  const coarse = await app.evidence.discovery.get(source, inspection.investigationRef, { ...request, minRegionRatio: .1 });
  assert(!coarse.candidates.some((candidate) => candidate.requestedAtMs === 52000 || candidate.requestedAtMs === 54000));
  assert.equal(app.evidence.state(inspection.investigationRef).evidence.exactVisualPoints.length, 0);
  assert.deepEqual(await app.evidence.discovery.get(source, inspection.investigationRef, request), result);
});

test("changes late in a long recording keep their exact frame times", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "late.mp4");
  // Past 100 s, FFmpeg 6.1 logs still-period times to the millisecond only.
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=0x202830:s=320x180:r=30:d=130,drawbox=x=96:y=50:w=128:h=80:c=0xE0E0E0:t=fill:enable='gte(t,101.2345)'," +
    "drawbox=x=224:y=12:w=80:h=20:c=0x30A050:t=fill:enable='gte(t,123.4567)'",
    "-c:v", "libx264", "-g", "900", "-pix_fmt", "yuv420p", "-y", video], { timeoutMs: 60_000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const result = await app.evidence.getFrames({ investigationRef: inspection.investigationRef,
    request: { kind: "discover", budget: 2 } });
  const discovery = result.discovery!;
  assert.equal(discovery.survey.mode, "every-frame");
  assert.deepEqual(discovery.survey.busyIntervals, []);
  assert.deepEqual(discovery.candidates.map((candidate) => [candidate.requestedAtMs, candidate.exactFrame]),
    [[101266, true], [123466, true]]);
  // Frames 3038 and 3704 at 30 fps, to the microsecond.
  assert.deepEqual(discovery.candidates.map((candidate) => Math.round(candidate.observedPresentationTimeMs * 1000)),
    [101266667, 123466667]);
});

test("excluded regions mask a moving overlay from analysis without altering returned frames", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "webcam.mp4");
  // A 'webcam' whose whole area keeps changing (bottom-right, ~3.5% of the frame) over a static UI with a dialog and a toast.
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=0x202830:s=320x180:r=30:d=20,drawbox=x=96:y=50:w=128:h=80:c=0xE0E0E0:t=fill:enable='gte(t,6)'," +
    "drawbox=x=224:y=12:w=80:h=20:c=0x30A050:t=fill:enable='between(t,13,14.99)'",
    "-f", "lavfi", "-i", "color=c=0xC04040:s=60x34:r=30:d=20,hue=H=2*PI*t*1.3", "-filter_complex", "[0:v][1:v]overlay=x=255:y=141",
    "-c:v", "libx264", "-g", "60", "-pix_fmt", "yuv420p", "-y", video], { timeoutMs: 30_000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const webcam = { x: 79, y: 77, w: 21, h: 23 };
  const inWebcam = (region: { x: number; y: number } | null) => region !== null && region.x >= webcam.x - 2 && region.y >= webcam.y - 2;
  const noisy = await app.evidence.getFrames({ investigationRef: inspection.investigationRef,
    request: { kind: "discover", budget: 8 } });
  assert(noisy.discovery!.candidates.some((candidate) => inWebcam(candidate.largestRegion)), "the overlay alone qualifies without exclusion");
  const masked = await app.evidence.getFrames({ investigationRef: inspection.investigationRef,
    request: { kind: "discover", budget: 8, excludeRegions: [webcam] } });
  assert.deepEqual(masked.discovery!.excludedRegions, [webcam]);
  assert.deepEqual(masked.discovery!.candidates.map((candidate) => [candidate.requestedAtMs, candidate.exactFrame]),
    [[6000, true], [13000, true], [15000, true]]);
  assert(!masked.discovery!.candidates.some((candidate) => inWebcam(candidate.largestRegion)));
  // Canonical frames are unmasked: the overlay is still visible in what the agent sees.
  const source = (await app.evidence.resolver.resolve(video)).source;
  const [frame] = await app.evidence.frames.get(source, inspection.investigationRef, [6000]);
  const rgb = await new Ffmpeg(app.config).rgbFrames(app.blobs.pathForHash(frame!.artifact.sha256),
    { width: 256, height: 144, aspectRatioError: 0 }, { seekMs: 0, endMs: 1000, maxFrames: 1, timeoutMs: 5000 });
  const pixel = (x: number, y: number) => [...rgb[0]!.rgb.subarray((y * 256 + x) * 3, (y * 256 + x) * 3 + 3)];
  assert.notDeepEqual(pixel(228, 127), pixel(8, 136), "overlay pixels differ from the background in the returned JPEG");
  const rejected = await app.evidence.getFrames({ investigationRef: inspection.investigationRef,
    request: { kind: "discover", budget: 1, excludeRegions: [{ x: 90, y: 0, w: 20, h: 10 }] } }).catch((error: Error) => error);
  assert(rejected instanceof Error && /x\+w and y\+h <= 100/u.test(rejected.message));
});

test("every frame is compared, so a brief change that reverts is found; sampled surveys report the gap instead", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "minute.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=gray:s=128x72:r=30:d=60,drawbox=color=blue:t=fill:enable='between(t,59.7,59.8)'",
    "-c:v", "libx264", "-crf", "0", "-g", "9999", "-sc_threshold", "0", "-bf", "0", "-y", video], { timeoutMs: 30_000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  const wide = await app.evidence.discovery.get(source, inspection.investigationRef, { kind: "discover", budget: 4 });
  assert.equal(wide.survey.mode, "every-frame");
  assert.deepEqual(wide.candidates.map((candidate) => [Math.round(candidate.observedPresentationTimeMs), candidate.exactFrame]),
    [[59733, true], [59833, true]]);
  // A single keyframe forces a decoded sample survey, which can only state where it did not look.
  const sampled = await app.evidence.discovery.get(source, inspection.investigationRef, { kind: "discover", budget: 4, keyframeAssist: true });
  assert.equal(sampled.survey.mode, "decoded-stride");
  assert.equal(sampled.candidates.length, 0);
  assert(sampled.survey.largestGapMs! >= 400, "the survey reports the gap a reverting change could hide in");
});

test("a change between survey samples is refined to adjacent frames or keeps its observed interval", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "unscanned-transition.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=gray:s=128x72:r=30:d=10,drawbox=color=blue:t=fill:enable='gte(t,5)'",
    "-c:v", "libx264", "-g", "999", "-sc_threshold", "0", "-bf", "0", "-y", video], { timeoutMs: 30000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  const capped = await app.evidence.discovery.get(source, inspection.investigationRef,
    { kind: "discover", budget: 2, maxFrames: 4 });
  assert(capped.decodedAnalysisFrames <= 4);
  assert.equal(capped.candidates.length, 1);
  const [interval] = capped.candidates;
  assert.equal(interval!.exactFrame, false);
  assert(interval!.comparedFromPresentationTimeMs < 5000 && interval!.observedPresentationTimeMs >= 5000);
  const refined = await app.evidence.discovery.get(source, inspection.investigationRef,
    { kind: "discover", budget: 2, maxFrames: 24 });
  assert.deepEqual(refined.candidates.map((candidate) => [candidate.requestedAtMs, candidate.exactFrame]), [[5000, true]]);
});

test("an animation whose frames repeat (30 fps at 60 fps) is one busy span, not a flood of changes", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "repeated.mp4");
  // A box moves for 3 s at 30 fps, then UI changes hold; fps=60 repeats every frame once, as uploads do.
  // overlay re-evaluates its position every frame; drawbox positions are fixed at startup.
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=0x202830:s=320x180:r=30:d=20," +
    "drawbox=x=96:y=60:w=128:h=80:c=0xD0D0D0:t=fill:enable='between(t,8,15.99)'," +
    "drawbox=x=224:y=12:w=80:h=20:c=0x30A050:t=fill:enable='between(t,12,13.99)'",
    "-f", "lavfi", "-i", "color=c=0xE0E0E0:s=40x40:r=30:d=20",
    "-filter_complex", "[0:v][1:v]overlay=x='20+mod(t*120\\,240)':y=20:enable='between(t,3,5.99)',fps=60",
    "-c:v", "libx264", "-g", "120", "-pix_fmt", "yuv420p", "-y", video], { timeoutMs: 30_000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  const result = await app.evidence.discovery.get(source, inspection.investigationRef, { kind: "discover", budget: 8 });
  assert.equal(result.survey.mode, "every-frame", JSON.stringify(result.survey));
  const exact = result.candidates.filter((candidate) => candidate.exactFrame).map((candidate) => candidate.requestedAtMs);
  for (const time of [3000, 8000, 12000, 14000, 16000]) assert(exact.includes(time), `${time} in ${exact}`);
  assert(result.survey.busyIntervals!.some((interval) => interval.startMs <= 3100 && interval.endMs >= 5900), "the animation is one busy span");
  assert(result.survey.flaggedIntervals < 12);
});

test("sampled fallbacks reuse the every-frame pass's samples instead of decoding the range again", async (t) => {
  const { app, directory } = await workspace(t);
  const moving = path.join(directory, "moving.mp4"), toggling = path.join(directory, "toggling.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=10",
    "-c:v", "libx264", "-g", "60", "-pix_fmt", "yuv420p", "-y", moving], { timeoutMs: 30_000 });
  // A box toggles every 150 ms: each state holds long enough to be still, so changes exceed the branch cap.
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=0x202830:s=320x180:r=30:d=20,drawbox=x=96:y=60:w=128:h=80:c=0xE0E0E0:t=fill:enable='lt(mod(t\\,0.3)\\,0.15)'",
    "-c:v", "libx264", "-g", "60", "-pix_fmt", "yuv420p", "-y", toggling], { timeoutMs: 30_000 });
  const surveys: number[] = [];
  const original = Ffmpeg.prototype.rgbFrames;
  t.mock.method(Ffmpeg.prototype, "rgbFrames", function (this: Ffmpeg, ...args: Parameters<Ffmpeg["rgbFrames"]>) {
    if (args[2].strideMs !== undefined && args[2].afterMs === undefined) surveys.push(args[2].maxFrames);
    return original.apply(this, args);
  });
  for (const [video, reason] of [[moving, "mostly-changing"], [toggling, "many-changes"]] as const) {
    const inspection = await app.evidence.inspectVideo({ source: video });
    const source = (await app.evidence.resolver.resolve(video)).source;
    const result = await app.evidence.discovery.get(source, inspection.investigationRef, { kind: "discover", budget: 4 });
    assert.equal(result.survey.fallbackReason, reason, JSON.stringify(result.survey));
    assert.equal(result.survey.mode, "decoded-stride");
    assert(result.survey.samples! >= 50, "the pass sampled the whole range");
    assert(result.decodedAnalysisFrames <= 240);
  }
  assert.deepEqual(surveys, [], "no second survey decode ran");
});

test("an every-frame pass that exceeds its time cap falls back to a keyframe survey instead of failing", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "slow.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=gray:s=128x72:r=30:d=10,drawbox=color=blue:t=fill:enable='gte(t,5)'",
    "-c:v", "libx264", "-g", "30", "-sc_threshold", "0", "-bf", "0", "-y", video], { timeoutMs: 30000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  let cap = 0;
  t.mock.method(Ffmpeg.prototype, "rgbChanges", async (_media: string, _dimensions: unknown, options: { timeoutMs: number }) => {
    cap = options.timeoutMs;
    throw new UrmaError("MEDIA_ACQUISITION_TIMEOUT", "ffmpeg exceeded its timeout");
  });
  const result = await app.evidence.discovery.get(source, inspection.investigationRef, { kind: "discover", budget: 2 });
  assert(cap > 0 && cap <= 30_000, "the pass keeps time back for the fallback");
  assert.equal(result.survey.mode, "keyframes");
  assert.equal(result.survey.fallbackReason, "range-too-long");
  assert.deepEqual(result.candidates.map((candidate) => [candidate.requestedAtMs, candidate.exactFrame]), [[5000, true]]);
});

test("a range too long to decode is sampled evenly, and only confirmed changes get a time", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "long.mp4");
  // The whole picture flips eight times in the first four seconds; later only a box changes, every four.
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=0x303030:s=128x72:r=30:d=24,drawbox=c=0xE0E0E0:t=fill:enable='lt(t,4)*lt(mod(t,1),0.5)'," +
      "drawbox=x=40:y=20:w=40:h=30:c=0x2040E0:t=fill:enable='gte(t,4)*lt(mod(t,8),4)'",
    "-c:v", "libx264", "-g", "15", "-sc_threshold", "0", "-bf", "0", "-y", video], { timeoutMs: 30_000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  t.mock.method(Ffmpeg.prototype, "rgbChanges", async () => {
    throw new UrmaError("MEDIA_ACQUISITION_TIMEOUT", "ffmpeg exceeded its timeout");
  });
  const result = await app.evidence.discovery.get(source, inspection.investigationRef, { kind: "discover", budget: 6 });
  assert.equal(result.survey.fallbackReason, "range-too-long");
  const times = result.candidates.map((candidate) => candidate.requestedAtMs);
  for (const time of [8_000, 12_000, 16_000, 20_000]) assert(times.includes(time), `${time} is shown: ${times}`);
  assert.deepEqual(result.changeTimesMs, times, "a sample time is not reported as the time of a change");
  assert(result.candidateCount > times.length, "the other changes are still counted");
});

test("a pass that cannot finish in time is not started", async (t) => {
  const { app, inspection, video } = await fixture(t);
  const source = (await app.evidence.resolver.resolve(video)).source;
  const inspect = Ffprobe.prototype.inspect;
  t.mock.method(Ffprobe.prototype, "inspect", async function (this: Ffprobe, ...args: Parameters<Ffprobe["inspect"]>) {
    const probe = await inspect.apply(this, args);
    return { ...probe, streams: (probe.streams as Record<string, unknown>[]).map((stream) => ({ ...stream, r_frame_rate: "9000000000/1" })) };
  });
  const passes = t.mock.method(Ffmpeg.prototype, "rgbChanges");
  const result = await app.evidence.discovery.get(source, inspection.investigationRef, { kind: "discover", budget: 2 });
  assert.equal(passes.mock.callCount(), 1, "only a short piece was timed");
  assert.equal(result.survey.fallbackReason, "range-too-long");
});

test("clips joined with different colour settings are scanned as one video", async (t) => {
  const { app, directory } = await workspace(t);
  const clip = async (name: string, color: string, matrix: string) => {
    await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=${color}:s=128x72:r=30:d=2`,
      "-vf", `setparams=colorspace=${matrix}:range=tv`, "-c:v", "libx264", "-g", "15", "-pix_fmt", "yuv420p", "-y", path.join(directory, name)], { timeoutMs: 30_000 });
    return `file '${name}'`;
  };
  const list = path.join(directory, "list.txt"), video = path.join(directory, "joined.mp4");
  await writeFile(list, [await clip("a.mp4", "gray", "bt709"), await clip("b.mp4", "blue", "smpte170m"), await clip("c.mp4", "green", "bt709")].join("\n"));
  await runChecked("ffmpeg", ["-v", "error", "-f", "concat", "-i", list, "-c", "copy", "-y", video], { timeoutMs: 30_000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  for (const keyframeAssist of [false, true]) {
    const result = await app.evidence.discovery.get(source, inspection.investigationRef, { kind: "discover", budget: 4, keyframeAssist });
    assert.deepEqual(result.changeTimesMs, [2_000, 4_000], `keyframeAssist ${keyframeAssist}`);
  }
});

test("near the analysis deadline, refinement stops and changes keep their observed intervals", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "deadline.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=gray:s=128x72:r=30:d=10,drawbox=color=blue:t=fill:enable='gte(t,5)'",
    "-c:v", "libx264", "-g", "999", "-sc_threshold", "0", "-bf", "0", "-y", video], { timeoutMs: 30000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  const analyzer = app.evidence.discovery.analyzer;
  const original = analyzer.withBudget.bind(analyzer);
  // Report 2.5 s left for the whole job: the survey still runs, refinement does not start.
  t.mock.method(analyzer, "withBudget", (signal: AbortSignal | undefined, worker: Parameters<typeof analyzer.withBudget>[1]) =>
    original(signal, (budget) => worker({ signal: budget.signal, remainingMs: () => Math.min(2500, budget.remainingMs()) })));
  // Request a sampled survey: the every-frame pass needs no refinement at all.
  const result = await app.evidence.discovery.get(source, inspection.investigationRef, { kind: "discover", budget: 2, keyframeAssist: true });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]!.exactFrame, false);
  assert.equal(result.decodedAnalysisFrames, 1 + result.survey.samples!, "only the keyframe and sample surveys decoded");
});

test("a dense VFR burst before a long hold is compared frame by frame", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "dense-then-hold.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=gray:s=128x72:r=30:d=2.034,drawbox=color=blue:t=fill:enable='between(t,1.8,1.9)'",
    "-frames:v", "61", "-vf", "settb=1/90000,setpts='if(lt(N,60),N*3000,1710000)'", "-fps_mode", "vfr",
    "-enc_time_base", "1/90000", "-c:v", "libx264", "-g", "999", "-sc_threshold", "0", "-bf", "0",
    "-video_track_timescale", "90000", "-y", video], { timeoutMs: 30000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  const result = await app.evidence.discovery.get(source, inspection.investigationRef,
    { kind: "discover", budget: 4, startMs: 0, endMs: 2000 });
  assert.equal(result.survey.mode, "every-frame");
  assert.deepEqual(result.candidates.map((candidate) => [candidate.requestedAtMs, candidate.exactFrame]), [[1800, true], [1933, true]]);
});

test("strided decoding keeps the native PTS and RGB bytes of each selected frame", async (t) => {
  const { app, video } = await fixture(t, 7);
  const ffmpeg = new Ffmpeg(app.config);
  const dimensions = { width: 128, height: 72, aspectRatioError: 0 };
  const options = { scene: true, sceneThreshold: 10, timeoutMs: 5000 };
  const strided = await ffmpeg.rgbFrames(video, dimensions, { ...options, seekMs: 100, endMs: 2500, maxFrames: 8, strideMs: 400 });
  assert.deepEqual(strided.map((frame) => frame.presentationTimeMs), [120, 920, 1400, 2200]);
  for (const frame of strided) {
    const [single] = await ffmpeg.rgbFrames(video, dimensions,
      { ...options, seekMs: frame.presentationTimeMs, endMs: frame.presentationTimeMs + 1, maxFrames: 1 });
    assert.equal(single!.presentationTimeMs, frame.presentationTimeMs);
    assert(single!.rgb.equals(frame.rgb));
  }
});

for (const offset of [0, 7]) test(`JPEG selection reports decoded VFR identity independently of requests, origin ${offset}s`, async (t) => {
  const { app, video, inspection } = await fixture(t, offset);
  const source = (await app.evidence.resolver.resolve(video)).source;
  const frames = await app.evidence.frames.get(source, inspection.investigationRef, [501, 601, 961, 0, 121]);
  assert.deepEqual(frames.map((frame) => frame.atMs), [501, 601, 961, 0, 121]);
  const selections = frames.map((frame) => frame.artifact.producer.selectedFrame as { presentationTimeMs: number; pts: string; timeBase: string } | undefined);
  assert.deepEqual(selections.map((selected) => selected?.presentationTimeMs), [920, 920, 1400, 0, 500]);
  assert(selections.every((selected) => selected && /^\d+$/u.test(selected.pts) && /^\d+\/\d+$/u.test(selected.timeBase)));
  assert.equal(frames[0]!.artifact.artifactId, frames[1]!.artifact.artifactId, "equal pixels retain distinct selection provenance per request");
  assert.equal(frames[3]!.artifact.artifactId, frames[4]!.artifact.artifactId, "repeated pixels can have different decoded PTS");
  const cached = await app.evidence.frames.get(source, inspection.investigationRef, [961, 501]);
  assert.deepEqual(cached.map((frame) => frame.artifact.producer.selectedFrame), [selections[2], selections[0]]);
});

test("unusual aspect ratio delta boxes map through a crop to displayed source coordinates", async (t) => {
  const { app, directory } = await workspace(t);
  const video = path.join(directory, "ultrawide.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=black:s=3440x1440:r=1:d=2,drawbox=x=2580:y=360:w=860:h=360:color=white:t=fill:enable='gte(t,1)'",
    "-c:v", "libx264", "-crf", "0", "-y", video], { timeoutMs: 30000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  for (const crop of [undefined, { x: 50, y: 0, w: 50, h: 100 }]) {
    const result = await app.evidence.getFrames({ investigationRef: inspection.investigationRef,
      request: { kind: "points", timesMs: [0, 1000] }, diffHints: true, ...(crop ? { crop } : {}) });
    const delta = result.diffHints!.comparisons[0]!.delta!;
    assert(delta.analysis.aspectRatioError <= .01);
    if (!crop) assert.deepEqual([delta.analysis.width, delta.analysis.height], [256, 108]);
    const region = delta.regions[0]!;
    const blockW = 400 / delta.analysis.width * (crop?.w ?? 100) / 100;
    const blockH = 400 / delta.analysis.height * (crop?.h ?? 100) / 100;
    assert(Math.abs(region.x - 75) <= blockW && Math.abs(region.y - 25) <= blockH, JSON.stringify(region));
    assert(Math.abs(region.w - 25) <= 2 * blockW && Math.abs(region.h - 25) <= 2 * blockH, JSON.stringify(region));
    assert(region.suggestedCrop!.x <= 75 && region.suggestedCrop!.y <= 25);
    assert(region.suggestedCrop!.x + region.suggestedCrop!.w >= 100 - 1e-9);
  }
});

test("diff hints retain scattered tiny UI events, reuse canonical RGB data, and map crop boxes to source coordinates", async (t) => {
  const { app, client, inspection } = await fixture(t);
  const args = { investigationRef: inspection.investigationRef, request: { kind: "points", timesMs: [920, 960] }, diffHints: true };
  const result = structured(await client.callTool({ name: "get_frames", arguments: args }));
  assert.equal(result.diffHints.comparisons.length, 1);
  const comparison = result.diffHints.comparisons[0]!;
  assert.equal(comparison.status, "analyzed");
  assert.equal(comparison.coordinateSpace, "individual-displayed-source");
  assert.equal(comparison.delta?.regions.length, 2, JSON.stringify(comparison.delta));
  assert(comparison.delta!.changedPixelRatio > 0 && comparison.delta!.changedPixelRatio < .01);
  t.diagnostic(`Tiny UI fixture: 8 source pixels (${(8 / (128 * 72) * 100).toFixed(3)}%); canonical JPEG analysis marks ${(comparison.delta!.changedPixelRatio * 100).toFixed(3)}% across ${comparison.delta!.regions.length} regions`);
  assert.equal(comparison.delta!.analysis.width, 128);
  assert.equal(comparison.delta!.analysis.height, 72);
  assert.equal(result.diffHints.decodedFrames, 2);
  const repeat = structured(await client.callTool({ name: "get_frames", arguments: args }));
  assert.equal(repeat.diffHints.decodedFrames, 0);
  assert.equal(repeat.diffHints.cacheHits, 2);
  assert.deepEqual(repeat.diffHints.comparisons, result.diffHints.comparisons);
  const cropped = structured(await client.callTool({ name: "get_frames", arguments: {
    ...args, crop: { x: 50, y: 0, w: 50, h: 100 }, presentation: "panel", rulers: true,
  } }));
  assert.equal(cropped.diffHints.comparisons[0]?.delta?.regions.length, 1);
  assert(cropped.diffHints.comparisons[0]!.delta!.regions[0]!.x >= 50);
  const region = cropped.diffHints.comparisons[0]!.delta!.regions[0]!;
  assert(region.suggestedCrop && region.suggestedCrop.x >= 50);
  assert(region.suggestedCrop.x <= region.x && region.suggestedCrop.y <= region.y);
  assert(region.suggestedCrop.w >= region.w && region.suggestedCrop.h >= region.h);
  assert.equal(app.evidence.state(inspection.investigationRef).evidence.exactVisualPoints.length, 6);
});

test("long static VFR holds do not produce synthetic scan frames or consume the fine-frame budget", async (t) => {
  const { app, directory, video } = await fixture(t);
  const held = path.join(directory, "static-hold.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-i", video, "-vf", "settb=1/1000,setpts='if(eq(N,0),0,8000+(N-1)*10)'",
    "-fps_mode", "passthrough", "-c:v", "libx264", "-crf", "0", "-g", "999", "-bf", "0", "-enc_time_base:v", "1/1000", "-video_track_timescale", "1000", "-y", held], { timeoutMs: 30_000 });
  const inspected = await app.evidence.inspectVideo({ source: held });
  const output = await app.evidence.getFrames({ investigationRef: inspected.investigationRef,
    request: { kind: "discover", budget: 2, maxFrames: 24 } });
  assert(output.discovery);
  assert.equal(output.discovery.survey.mode, "every-frame");
  assert(output.discovery.decodedAnalysisFrames <= 18, "the every-frame pass stays within three quarters of maxFrames");
  // The second change follows the first by 30 ms, below the 100 ms a state must hold to count as still:
  // it lies in a reported busy span instead of being localized separately.
  assert.deepEqual(output.frames?.map((frame) => frame.atMs), [8020]);
  assert(output.discovery.candidates.every((candidate) => candidate.exactFrame));
  assert(output.discovery.survey.busyIntervals!.some((interval) => interval.startMs <= 8020 && interval.endMs > 8050));
});

test("portrait/SAR discovery uses displayed aspect ratio and only returns discrete evidence", async (t) => {
  const { client, inspection } = await fixture(t, 7, 90, "3/2");
  const result = structured(await client.callTool({ name: "get_frames", arguments: {
    investigationRef: inspection.investigationRef, request: { kind: "discover", budget: 2, maxFrames: 24 }, diffHints: true,
  } }));
  const { width, height, aspectRatioError } = result.discovery.analysis;
  assert.equal(width % 4, 0); assert.equal(height % 4, 0);
  assert(width < height && width <= 256 && height <= 144);
  assert(aspectRatioError <= .05);
  assert.deepEqual(result.frames.map((frame) => frame.atMs), [920, 2200]);
  assert.equal(result.diffHints.continuousObservation, false);
});

test("no-transition scans do not add observations and malformed budgets are rejected", async (t) => {
  const { app, client, inspection } = await fixture(t);
  const result = structured(await client.callTool({ name: "get_frames", arguments: {
    investigationRef: inspection.investigationRef, request: { kind: "discover", startMs: 0, endMs: 500, budget: 2, maxFrames: 24 },
  } }));
  assert.deepEqual(result.frames, []);
  assert.equal(app.evidence.state(inspection.investigationRef).evidence.exactVisualPoints.length, 0);
  for (const request of [{ kind: "discover", budget: 0 }, { kind: "discover", budget: 1, maxFrames: 241 },
    { kind: "discover", budget: 1, minRegionRatio: 0 }, { kind: "discover", budget: 1, maxFrames: 3 }]) {
    const rejected = await client.callTool({ name: "get_frames", arguments: { investigationRef: inspection.investigationRef, request } });
    assert.equal(rejected.isError, true);
  }
  assert.equal(parseInvestigationRef(result.investigationRef), inspection.investigationRef);
});

test("cached remote sections map container-relative scan PTS back to source time without a new acquisition", async (t) => {
  const { app, video } = await fixture(t, 7);
  const local = (await app.evidence.resolver.resolve(video)).source;
  const identity = youtubeRemoteIdentity("yP0axVHdP-U"), sourceRef = remoteSourceRef(identity);
  const revision = "remote-discovery-fixture";
  const source: ResolvedSource = { ...local, sourceRef, kind: "remote", identity, revision,
    snapshotRef: { sourceRef, revision }, durationMs: 12000, canonicalKey: "yP0axVHdP-U", safeMetadata: {},
    formats: [{ id: "hls", ext: "mp4", protocol: "m3u8_native", width: 128, height: 72, fps: null,
      videoCodec: "h264", audioCodec: "none", estimatedBytes: null, rows: null, columns: null }],
  };
  putTestSource(app.store, { sourceRef, kind: "remote", canonicalKey: "yP0axVHdP-U", revision,
    title: "Remote section", durationMs: 12000, metadata: {} });
  const investigationRef = createInvestigationRef(), now = new Date(0).toISOString();
  app.store.createInvestigation({ investigationRef, sourceRef, sourceRevision: revision, durationMs: 12000, createdAt: now, updatedAt: now });
  const probe = await new Ffprobe(app.config).inspect(video);
  const coverage = parseVideoStreamCoverage((probe.streams as Record<string, unknown>[])[0]!, (probe.format as Record<string, unknown>).start_time);
  assert(coverage);
  const blob = await app.blobs.putFile(video);
  app.store.putArtifact({ artifactId: blob.artifactId, sourceRef, sourceRevision: revision,
    kind: "media_section", role: "transport", mimeType: "video/mp4", sha256: blob.sha256,
    byteSize: blob.byteSize, blobPath: blob.relativePath, startMs: 1000, endMs: 12000,
    params: {}, producer: { version: "bounded-section", ...serializeVideoPtsCoverage(coverage) }, createdAt: now });
  t.mock.method(app.evidence.frames.media, "section", async () => { throw new Error("Validated cached section must be reused"); });
  const result = await app.evidence.discovery.get(source, investigationRef,
    { kind: "discover", startMs: 8000, endMs: 10601, budget: 2, maxFrames: 24 });
  assert.deepEqual(result.candidates.map((candidate) => candidate.requestedAtMs), [8920, 10200]);
  assert(result.candidates.every((candidate) => candidate.exactFrame));
  assert.equal(result.survey.mode, "every-frame");
  assert.deepEqual(result.provenance.transportArtifactIds, [blob.artifactId]);
  assert.equal(app.evidence.state(investigationRef).evidence.exactVisualPoints.length, 0);
  const limited = await app.evidence.discovery.get(source, investigationRef,
    { kind: "discover", startMs: 8000, endMs: 10601, budget: 2, maxFrames: 4 });
  assert(limited.decodedAnalysisFrames <= 4);
  for (const candidate of limited.candidates) {
    assert(candidate.observedPresentationTimeMs > 8000 && candidate.observedPresentationTimeMs < 10601);
    assert(candidate.comparedFromPresentationTimeMs < candidate.observedPresentationTimeMs);
  }

  const failedSource = { ...source, revision: "remote-discovery-failure", snapshotRef: { sourceRef, revision: "remote-discovery-failure" } };
  putTestSource(app.store, { sourceRef, kind: "remote", canonicalKey: "yP0axVHdP-U", revision: failedSource.revision,
    title: "Partial cached remote section", durationMs: 12000, metadata: {} });
  const failedRef = createInvestigationRef();
  app.store.createInvestigation({ investigationRef: failedRef, sourceRef, sourceRevision: failedSource.revision, durationMs: 12000, createdAt: now, updatedAt: now });
  app.store.putArtifact({ artifactId: blob.artifactId, sourceRef, sourceRevision: failedSource.revision,
    kind: "media_section", role: "transport", mimeType: "video/mp4", sha256: blob.sha256,
    byteSize: blob.byteSize, blobPath: blob.relativePath, startMs: 1000, endMs: 9000,
    params: {}, producer: { version: "bounded-section", ...serializeVideoPtsCoverage(coverage) }, createdAt: now });
  t.mock.method(app.evidence.frames.media, "reusableEvidence", async () => { throw new Error("A remote window failure must not escalate to a full download"); });
  await assert.rejects(app.evidence.discovery.get(failedSource, failedRef,
    { kind: "discover", startMs: 8000, endMs: 10601, budget: 2, maxFrames: 4 }), /Validated cached section must be reused/u);
  assert.equal(app.evidence.state(failedRef).evidence.exactVisualPoints.length, 0);

  // A long uncached streamed range is refused before any download, with how to split it.
  const longSource = { ...source, revision: "remote-discovery-long", snapshotRef: { sourceRef, revision: "remote-discovery-long" }, durationMs: 600_000 };
  putTestSource(app.store, { sourceRef, kind: "remote", canonicalKey: "yP0axVHdP-U", revision: longSource.revision,
    title: "Long stream", durationMs: 600_000, metadata: {} });
  const longRef = createInvestigationRef();
  app.store.createInvestigation({ investigationRef: longRef, sourceRef, sourceRevision: longSource.revision, durationMs: 600_000, createdAt: now, updatedAt: now });
  let downloads = 0;
  t.mock.method(app.evidence.frames.media, "section", async () => { downloads++; throw new Error("must not download"); });
  await assert.rejects(app.evidence.discovery.get(longSource, longRef, { kind: "discover", budget: 2 }),
    /streamed \(HLS\) source covers at most 60 s per call; split 0-600000 ms/u);
  assert.equal(downloads, 0);
});

test("a keyframe survey refines changes between keyframes down to adjacent decoded frames", async (t) => {
  const { app, client, directory, video } = await fixture(t);
  const keyed = path.join(directory, "keyed.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-i", video, "-c:v", "libx264", "-crf", "0", "-bf", "0",
    "-force_key_frames", "0,1.4,2.2", "-fps_mode", "vfr", "-y", keyed], { timeoutMs: 30_000 });
  const inspected = await app.evidence.inspectVideo({ source: keyed });
  const result = structured(await client.callTool({ name: "get_frames", arguments: {
    investigationRef: inspected.investigationRef,
    request: { kind: "discover", budget: 4, maxFrames: 24, keyframeAssist: true },
  } }));
  assert.equal(result.discovery.survey.mode, "keyframes");
  assert.equal(result.discovery.survey.samples, 3);
  assert.deepEqual(result.discovery.candidates.map((candidate) => [candidate.requestedAtMs, candidate.exactFrame]),
    [[920, true], [2200, true]]);
});
