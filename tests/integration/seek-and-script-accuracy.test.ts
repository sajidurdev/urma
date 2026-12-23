import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { runChecked } from "../../src/subprocess/runner.js";

const WIDTH = 240, HEIGHT = 64, FPS = 30;
/** Every frame carries its own number as twelve black or white stripes. */
const numbered = `nullsrc=s=${WIDTH}x${HEIGHT}:r=${FPS}:d=12,format=gray,` +
  "geq=lum='if(mod(floor(N/pow(2\\,floor(X/20)))\\,2)\\,235\\,16)',format=yuv420p";

async function frameNumber(jpeg: string, raw: string): Promise<number> {
  await runChecked("ffmpeg", ["-v", "error", "-y", "-i", jpeg, "-f", "rawvideo", "-pix_fmt", "gray", raw], { timeoutMs: 30_000 });
  const pixels = await (await import("node:fs/promises")).readFile(raw);
  let value = 0;
  for (let bit = 0; bit < 12; bit += 1) {
    if (pixels[(HEIGHT / 2) * WIDTH + 10 + 20 * bit]! > 128) value |= 1 << bit;
  }
  return value;
}

async function setup(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-accuracy-"));
  const app = await openUrma(loadConfig({ URMA_DATA_DIR: path.join(directory, "data"), URMA_LOCAL_ROOTS: directory }));
  t.after(async () => {
    app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, app };
}

// These containers can start decoding after a requested time; each has keyframes five seconds apart.
for (const [name, args] of [
  ["sparse.ts", ["-c:v", "libx264", "-g", "150"]],
  ["sparse.flv", ["-c:v", "libx264", "-g", "150"]],
  ["sparse.avi", ["-c:v", "mpeg4", "-g", "150", "-bf", "2", "-q:v", "3"]],
] as const) {
  test(`${name}: every requested time returns the frame at that time`, async (t) => {
    const { directory, app } = await setup(t);
    const video = path.join(directory, name);
    await runChecked("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", numbered, ...args, video], { timeoutMs: 60_000 });
    const inspected = await app.evidence.inspectVideo({ source: video });
    const result = await app.evidence.getFrames({
      investigationRef: inspected.investigationRef,
      request: { kind: "points", timesMs: [0, 500, 1_001, 3_010, 7_500, 11_000] },
    });
    assert("frames" in result);
    for (const frame of result.frames) {
      const artifact = app.store.getArtifact(frame.artifactId)!;
      const shown = await frameNumber(path.join(app.config.dataDir, "blobs", artifact.blobPath), path.join(directory, "frame.raw"));
      // The first frame at or after the request, allowing for a container that starts one or two frames late.
      const reportedMs = frame.selectedFrame!.presentationTimeMs;
      assert.ok(reportedMs >= frame.atMs - 0.5 && reportedMs - frame.atMs < 100, `${frame.atMs} ms returned ${reportedMs} ms`);
      assert.ok(Math.abs(shown - (reportedMs * FPS) / 1000) <= 2, `${frame.atMs} ms shows frame ${shown}`);
    }
  });
}

async function jpegSize(file: string): Promise<string> {
  const probe = await runChecked("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], { timeoutMs: 30_000 });
  return probe.stdout.toString("utf8").trim();
}

test("anamorphic video frames come out in their displayed shape", async (t) => {
  const { directory, app } = await setup(t);
  const video = path.join(directory, "anamorphic.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=320x240:d=1:r=10", "-vf", "setsar=4/3",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", video], { timeoutMs: 60_000 });
  const inspected = await app.evidence.inspectVideo({ source: video });
  const result = await app.evidence.getFrames({ investigationRef: inspected.investigationRef, request: { kind: "points", timesMs: [500] } });
  assert("frames" in result);
  const artifact = app.store.getArtifact(result.frames[0]!.artifactId)!;
  assert.equal(await jpegSize(path.join(app.config.dataDir, "blobs", artifact.blobPath)), "427,240");
});

test("cover art is not mistaken for the video", async (t) => {
  const { directory, app } = await setup(t);
  const cover = path.join(directory, "cover.jpg");
  const song = path.join(directory, "song.m4a");
  await runChecked("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", cover], { timeoutMs: 30_000 });
  await runChecked("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=d=2", "-i", cover, "-map", "0:a", "-map", "1:v",
    "-c:a", "aac", "-c:v", "mjpeg", "-disposition:v", "attached_pic", song], { timeoutMs: 60_000 });
  const inspected = await app.evidence.inspectVideo({ source: song });
  for (const call of [
    () => app.evidence.getFrames({ investigationRef: inspected.investigationRef, request: { kind: "points", timesMs: [500] } }),
    () => app.evidence.getOverview({ investigationRef: inspected.investigationRef }),
  ]) await assert.rejects(call(), /no video stream/);
});

test("HDR frames are mapped to ordinary colours instead of coming out grey", async (t) => {
  const { directory, app } = await setup(t);
  const video = path.join(directory, "hlg.mkv");
  // A pure red picture encoded the way HDR phone video is: BT.2020 with the HLG curve.
  await runChecked("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=1:r=10", "-vf",
    "format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv,zscale=t=linear:npl=100," +
    "format=gbrpf32le,zscale=p=bt2020:t=arib-std-b67:m=bt2020nc:r=tv:npl=100,format=yuv420p10le", "-c:v", "ffv1", video],
  { timeoutMs: 60_000 });
  const inspected = await app.evidence.inspectVideo({ source: video });
  const result = await app.evidence.getFrames({ investigationRef: inspected.investigationRef, request: { kind: "points", timesMs: [500] } });
  assert("frames" in result);
  const artifact = app.store.getArtifact(result.frames[0]!.artifactId)!;
  const raw = path.join(directory, "rgb.raw");
  await runChecked("ffmpeg", ["-v", "error", "-y", "-i", path.join(app.config.dataDir, "blobs", artifact.blobPath),
    "-f", "rawvideo", "-pix_fmt", "rgb24", raw], { timeoutMs: 30_000 });
  const [red, green, blue] = await (await import("node:fs/promises")).readFile(raw);
  assert.ok(red! > 180 && green! < 40 && blue! < 40, `rgb(${red},${green},${blue})`);
});
