import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { runChecked } from "../../src/subprocess/runner.js";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-shots-"));
  const app = await openUrma(loadConfig({ URMA_DATA_DIR: path.join(directory, "data"), URMA_LOCAL_ROOTS: directory }));
  t.after(async () => {
    app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, app };
}

/** Concatenated moving or plain shots, each with its own look. */
async function edit(video: string, shots: ReadonlyArray<readonly [source: string, seconds: number]>) {
  const inputs = shots.flatMap(([source, seconds]) => ["-f", "lavfi", "-t", String(seconds), "-i", source]);
  const chains = shots.map((_, index) => `[${index}:v]format=yuv420p,setsar=1[v${index}]`);
  const graph = `${chains.join(";")};${shots.map((_, index) => `[v${index}]`).join("")}concat=n=${shots.length}[v]`;
  await runChecked("ffmpeg", ["-v", "error", "-y", ...inputs, "-filter_complex", graph, "-map", "[v]",
    "-c:v", "libx264", "-g", "250", video], { timeoutMs: 60_000 });
}

const moving = "testsrc2=s=320x180:r=30";
const box = "color=c=0x203860:s=320x180:r=30[bg];color=c=yellow:s=30x30:r=30[fg];[bg][fg]overlay=x='mod(t*90\\,290)':y=70";

test("moving footage is described by its shots, including the opening one", async (t) => {
  const { directory, app } = await fixture(t);
  const video = path.join(directory, "edit.mp4");
  await edit(video, [[moving, 4], ["smptebars=s=320x180:r=30", 0.6], [box, 5], ["testsrc=s=320x180:r=30", 3],
    ["color=c=0x602020:s=320x180:r=30", 2], [moving, 4]]);
  const { investigationRef } = await app.evidence.inspectVideo({ source: video });
  const result = await app.evidence.getFrames({ investigationRef, request: { kind: "discover", budget: 8 } });
  const discovery = result.discovery!;
  assert.equal(discovery.selection, "shots");
  assert.deepEqual(discovery.shots!.startsMs.map(Math.round), [0, 4000, 4600, 9600, 12600, 14600]);
  assert.equal(discovery.omittedCandidateCount, 0);
  assert("frames" in result);
  assert.deepEqual(result.frames.map((frame) => frame.atMs), discovery.shots!.frameTimesMs);
  // Every shot is shown, and the spare frames go to the longest ones.
  assert.equal(result.frames.length, 8);
  for (const [index, start] of discovery.shots!.startsMs.entries()) {
    const end = discovery.shots!.startsMs[index + 1] ?? 18_600;
    assert(result.frames.some((frame) => frame.atMs >= start && frame.atMs < end), `shot at ${start} ms is shown`);
  }
  // With fewer frames than shots, each part of the timeline still gets one.
  const few = await app.evidence.getFrames({ investigationRef, request: { kind: "discover", budget: 3 } });
  assert("frames" in few);
  const times = few.frames.map((frame) => frame.atMs);
  assert.equal(times.length, 3);
  assert(times[0]! < 4_000 && times[1]! >= 4_600 && times[1]! < 9_600 && times[2]! >= 14_600, times.join(","));
  assert.equal(few.discovery!.omittedCandidateCount, 3);
});

test("flashing is not treated as a run of shots", async (t) => {
  const { directory, app } = await fixture(t);
  const video = path.join(directory, "blink.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i",
    "color=c=black:s=320x180:r=30:d=10,drawbox=color=white:t=fill:enable='lt(mod(t\\,0.5)\\,0.25)'",
    "-c:v", "libx264", video], { timeoutMs: 60_000 });
  const { investigationRef } = await app.evidence.inspectVideo({ source: video });
  const result = await app.evidence.getFrames({ investigationRef, request: { kind: "discover", budget: 4 } });
  assert.equal(result.discovery!.selection, "changes");
  assert.equal(result.discovery!.shots, null);
  assert(result.discovery!.changeTimesMs.length > 4, "every change found is listed, not only the returned ones");
});
