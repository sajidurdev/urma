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

const timesMs = [0, 120, 500, 920, 960, 1400, 2200, 2600];
async function fixture(t: test.TestContext, offset = 0, rotation = 0, sar = "1/1") {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-visual-discovery-"));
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
  const config = loadConfig({ URMA_DATA_DIR: path.join(directory, "data"), URMA_LOCAL_ROOTS: directory });
  const app = await openUrma(config);
  const server = buildMcpServer(app.evidence, app.store, app.blobs, app.config);
  const client = new Client({ name: "visual-discovery-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); app.close(); await rm(directory, { recursive: true, force: true }); });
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
  assert.deepEqual(response.discovery.presentationTimesMs, timesMs);
  assert.equal(response.discovery.fineFrameCount, 8);
  assert.equal(response.discovery.semanticInterpretation, false);
  assert.equal(response.discovery.provenance.selectedFramePtsAvailable, true);
  assert.equal(response.discovery.sourceRef, inspection.sourceRef);
  assert.equal(response.discovery.sourceRevision, inspection.source.snapshotRevision);
  assert.equal(response.discovery.scanSamplingGaps.timestampBasis, "decoded-presentation-floor-ms");
  assert.equal(response.samplingGaps.timestampBasis, "requested");
  assert.equal(app.evidence.state(inspection.investigationRef).evidence.exactVisualPoints.length, 2, "scan-only RGB frames are not presented observations");
  const again = structured(await client.callTool({ name: "get_frames", arguments: { ...args, deduplicate: true } }));
  assert.deepEqual(again.discovery, response.discovery);
  assert.deepEqual(again.frames.map((frame) => [frame.atMs, frame.artifactId]), response.frames.map((frame) => [frame.atMs, frame.artifactId]));
  const assisted = structured(await client.callTool({ name: "get_frames", arguments: {
    ...args, request: { ...args.request, keyframeAssist: true },
  } }));
  assert.equal(assisted.discovery.keyframeAssisted, true);
  assert.deepEqual(assisted.discovery.candidates.map((candidate) => candidate.requestedAtMs), [920, 2200]);
  assert(assisted.discovery.fineFrameCount > assisted.discovery.coarsePresentationTimesMs.length);
  const limited = structured(await client.callTool({ name: "get_frames", arguments: {
    ...args, request: { kind: "discover", budget: 1, maxFrames: 4, maxScanMs: 2000 },
  } }));
  assert(limited.discovery.decodedAnalysisFrames <= 4);
  assert.equal(limited.discovery.frameLimitReached, true);
  assert.equal(limited.discovery.rangeLimited, true);
  assert.deepEqual(limited.frames.map((frame) => frame.atMs), []);
  t.diagnostic(`Known large-transition recall: ${response.frames.length}/2 with ${response.discovery.decodedAnalysisFrames} RGB frames; ${limited.frames.length}/2 with ${limited.discovery.decodedAnalysisFrames} RGB frames under the four-frame cap`);
  assert.equal(limited.discovery.scanWindows?.length, 2);
  assert(limited.discovery.unobservedIntervals?.some((gap) => gap.endMs - gap.startMs > 1000));
  assert(limited.discovery.presentationTimesMs.at(-1)! > 2000);
  const scoped = structured(await client.callTool({ name: "get_frames", arguments: {
    ...args, request: { kind: "discover", startMs: 500, endMs: 2400, budget: 2, maxFrames: 24 },
  } }));
  assert.deepEqual(scoped.frames.map((frame) => frame.atMs), [920, 2200]);
});

test("JPEG selection retains fractional VFR PTS without rounding to request milliseconds", async (t) => {
  const { app, directory } = await fixture(t);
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

test("bounded discovery reaches a brief tail transition across a minute-long GOP", async (t) => {
  const { app, directory } = await fixture(t);
  const video = path.join(directory, "minute.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=gray:s=128x72:r=30:d=60,drawbox=color=blue:t=fill:enable='between(t,59.7,59.8)'",
    "-c:v", "libx264", "-crf", "0", "-g", "9999", "-sc_threshold", "0", "-bf", "0", "-y", video], { timeoutMs: 30_000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  const request = { kind: "discover" as const, budget: 4, maxFrames: 120 };
  const result = await app.evidence.discovery.get(source, inspection.investigationRef, request);
  assert(result.decodedAnalysisFrames <= 120);
  assert(result.presentationTimesMs.at(-1)! > 59_800, "tail must receive a share of the frame budget");
  assert(result.candidates.some((candidate) => candidate.observedPresentationTimeMs >= 59_700));
  assert(result.presentationTimesMs.some((time) => !Number.isInteger(time)), "retain fractional VFR/CFR PTS precision");
  assert(result.scanWindows.reduce((sum, window) => sum + window.endMs - window.startMs, 0) <= result.maxScanMs + 1e-8);
  const measured = [0, ...result.presentationTimesMs, source.durationMs];
  assert.deepEqual(result.unobservedIntervals, measured.slice(0, -1).flatMap((startMs, index) =>
    measured[index + 1]! > startMs ? [{ startMs, endMs: measured[index + 1]! }] : []));
  assert.equal(app.evidence.state(inspection.investigationRef).evidence.exactVisualPoints.length, 0);
  assert.deepEqual(await app.evidence.discovery.get(source, inspection.investigationRef, request), result);
});

test("discovery never invents a transition across disjoint sampled windows", async (t) => {
  const { app, directory } = await fixture(t);
  const video = path.join(directory, "unscanned-transition.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=gray:s=128x72:r=30:d=10,drawbox=color=blue:t=fill:enable='gte(t,5)'",
    "-c:v", "libx264", "-g", "999", "-sc_threshold", "0", "-bf", "0", "-y", video], { timeoutMs: 30000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  const result = await app.evidence.discovery.get(source, inspection.investigationRef,
    { kind: "discover", budget: 2, maxFrames: 4, maxScanMs: 1000 });
  assert.equal(result.scanWindows.length, 2);
  assert.equal(result.candidateCount, 0);
  assert(result.unobservedIntervals.some((gap) => gap.startMs < 5000 && gap.endMs > 5000));
  assert(result.presentationTimesMs.at(-1)! > 9900);
});

test("a low average VFR rate does not exhaust a dense scoped scan at its start", async (t) => {
  const { app, directory } = await fixture(t);
  const video = path.join(directory, "dense-then-hold.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=gray:s=128x72:r=30:d=2.034,drawbox=color=blue:t=fill:enable='between(t,1.8,1.9)'",
    "-frames:v", "61", "-vf", "settb=1/90000,setpts='if(lt(N,60),N*3000,1710000)'", "-fps_mode", "vfr",
    "-enc_time_base", "1/90000", "-c:v", "libx264", "-g", "999", "-sc_threshold", "0", "-bf", "0",
    "-video_track_timescale", "90000", "-y", video], { timeoutMs: 30000 });
  const inspection = await app.evidence.inspectVideo({ source: video });
  const source = (await app.evidence.resolver.resolve(video)).source;
  const result = await app.evidence.discovery.get(source, inspection.investigationRef,
    { kind: "discover", budget: 4, startMs: 0, endMs: 2000, maxFrames: 10 });
  assert(result.decodedAnalysisFrames <= 10);
  assert(result.presentationTimesMs.at(-1)! >= 1960);
  assert(result.candidates.some((candidate) => candidate.requestedAtMs === 1933));
});

test("shared decoding preserves native PTS, scene scores and RGB bytes for each window", async (t) => {
  const { app, video } = await fixture(t, 7);
  const ffmpeg = new Ffmpeg(app.config);
  const dimensions = { width: 128, height: 72, aspectRatioError: 0 };
  const options = { scene: true, sceneThreshold: 10, timeoutMs: 5000 };
  const windows = [
    { startMs: 100, endMs: 600, maxFrames: 2 },
    { startMs: 600, endMs: 800, maxFrames: 1 }, // No decoded frame in this interval.
    { startMs: 900, endMs: 2500, maxFrames: 4 },
  ];
  const shared = await ffmpeg.rgbFrames(video, dimensions, { ...options, seekMs: 100, endMs: 2500, maxFrames: 7, windows });
  const independent = [];
  for (const window of windows) {
    independent.push(...await ffmpeg.rgbFrames(video, dimensions,
      { ...options, seekMs: window.startMs, endMs: window.endMs, maxFrames: window.maxFrames }));
  }
  assert.deepEqual(shared.map((frame) => frame.presentationTimeMs), [120, 500, 920, 960, 1400, 2200]);
  assert.deepEqual(shared, independent);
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
  const { app, directory } = await fixture(t);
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
  assert.equal(output.discovery.decodedAnalysisFrames, 8);
  assert.deepEqual(output.discovery.presentationTimesMs, [0, 8000, 8010, 8020, 8030, 8040, 8050, 8060]);
  assert.deepEqual(output.frames?.map((frame) => frame.atMs), [8020, 8050]);
  assert.equal(output.discovery.frameLimitReached, false);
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
    { kind: "discover", budget: 1, maxScanMs: 30001 }, { kind: "discover", budget: 1, minChangedRatio: 0 }]) {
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
  assert.deepEqual(result.presentationTimesMs, timesMs.map((time) => time + 8000));
  assert.equal(result.provenance.transportArtifactId, blob.artifactId);
  assert.equal(result.sourceRef, sourceRef); assert.equal(result.sourceRevision, revision);
  assert.equal(app.evidence.state(investigationRef).evidence.exactVisualPoints.length, 0);
  const limited = await app.evidence.discovery.get(source, investigationRef,
    { kind: "discover", startMs: 8000, endMs: 10601, budget: 2, maxFrames: 4, maxScanMs: 2000 });
  assert.equal(limited.scanWindows.length, 2);
  assert(limited.decodedAnalysisFrames <= 4 && limited.presentationTimesMs.at(-1)! >= 10200);
  assert.equal(limited.candidateCount, 0, "different colors across remote scan gaps are not confirmed transitions");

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
    { kind: "discover", startMs: 8000, endMs: 10601, budget: 2, maxFrames: 4, maxScanMs: 500 }), /Validated cached section must be reused/u);
  assert.equal(app.evidence.state(failedRef).evidence.exactVisualPoints.length, 0);
});

test("keyframe scouting preserves the fine interval and never returns an unconfirmed coarse transition", async (t) => {
  const { app, client, directory, video } = await fixture(t);
  const keyed = path.join(directory, "keyed.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-i", video, "-c:v", "libx264", "-crf", "0", "-bf", "0",
    "-force_key_frames", "0,1.4,2.2", "-fps_mode", "vfr", "-y", keyed], { timeoutMs: 30_000 });
  const inspected = await app.evidence.inspectVideo({ source: keyed });
  const result = structured(await client.callTool({ name: "get_frames", arguments: {
    investigationRef: inspected.investigationRef,
    request: { kind: "discover", budget: 4, maxFrames: 24, keyframeAssist: true },
  } }));
  assert(result.discovery.coarsePresentationTimesMs.length >= 2);
  assert(result.discovery.fineFrameCount >= 2);
  assert.equal(result.discovery.rangeLimited, false);
  assert(result.discovery.candidates.length > 0);
  for (const candidate of result.discovery.candidates) {
    assert(result.discovery.presentationTimesMs.includes(candidate.observedPresentationTimeMs));
    assert(result.discovery.presentationTimesMs.includes(candidate.comparedFromPresentationTimeMs));
  }
});
