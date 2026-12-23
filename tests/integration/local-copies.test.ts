import assert from "node:assert/strict";
import { copyFile, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

const DAY_MS = 24 * 60 * 60_000;
const sample = path.resolve("tests/fixtures/sample-video.mp4");
const rolling = `WEBVTT

00:00:00.000 --> 00:00:01.000
we are going

00:00:01.000 --> 00:00:02.000
we are going
to talk about

00:00:02.000 --> 00:00:03.000
to talk about
dark mode
`;

async function setup(t: TestContext, env: Record<string, string> = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-copies-"));
  const video = path.join(directory, "video.mp4");
  await copyFile(sample, video);
  const config = loadConfig({
    URMA_DATA_DIR: path.join(directory, "data"),
    URMA_LOCAL_ROOTS: directory,
    ...env,
  });
  let app = await openUrma(config);
  t.after(async () => {
    app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    video,
    app: () => app,
    async restart() {
      app.close();
      app = await openUrma(config);
    },
  };
}

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

async function copyOf(app: Awaited<ReturnType<typeof openUrma>>, video: string): Promise<string | null> {
  const size = (await stat(video)).size;
  for (const file of await files(path.join(app.config.dataDir, "blobs"))) {
    if ((await stat(file)).size === size) return file;
  }
  return null;
}

async function age(file: string, ms: number): Promise<void> {
  const then = new Date(Date.now() - ms);
  await utimes(file, then, then);
}

test("an idle video copy is removed and inspecting again restores it", async (t) => {
  const fixture = await setup(t);
  const inspected = await fixture.app().evidence.inspectVideo({ source: fixture.video });
  const copy = await copyOf(fixture.app(), fixture.video);
  assert.ok(copy);

  await age(copy, 6 * DAY_MS);
  await fixture.restart();
  assert.ok(await copyOf(fixture.app(), fixture.video), "six idle days keeps the copy");

  await age(copy, 8 * DAY_MS);
  await fixture.restart();
  assert.equal(await copyOf(fixture.app(), fixture.video), null);
  assert.ok((await stat(fixture.video)).isFile(), "the original is never removed");

  const frame = { investigationRef: inspected.investigationRef, request: { kind: "points" as const, timesMs: [1_000] } };
  await assert.rejects(fixture.app().evidence.getFrames(frame), /inspect the source again/);
  await fixture.app().evidence.inspectVideo({ source: fixture.video });
  assert.ok(await copyOf(fixture.app(), fixture.video));
  await fixture.app().evidence.getFrames(frame);
});

test("copies beyond the size limit go longest unused first, never one just used", async (t) => {
  const fixture = await setup(t, { URMA_MAX_LOCAL_COPY_BYTES: "1" });
  await fixture.app().evidence.inspectVideo({ source: fixture.video });
  const first = await copyOf(fixture.app(), fixture.video);
  assert.ok(first);
  await fixture.restart();
  assert.ok(await copyOf(fixture.app(), fixture.video), "used within the hour");
  await age(first, 2 * 60 * 60_000);
  await fixture.restart();
  assert.equal(await copyOf(fixture.app(), fixture.video), null);
});

test("a file that cannot be read as video leaves no copy behind", async (t) => {
  const fixture = await setup(t);
  const broken = path.join(fixture.directory, "broken.mp4");
  await writeFile(broken, "not a video");
  await assert.rejects(fixture.app().evidence.inspectVideo({ source: broken }));
  assert.equal(await copyOf(fixture.app(), broken), null);
});

test("cached captions from an older parser are read again, and search spans cue boundaries", async (t) => {
  const fixture = await setup(t);
  await writeFile(path.join(fixture.directory, "video.vtt"), rolling);
  const inspected = await fixture.app().evidence.inspectVideo({ source: fixture.video });
  const search = () => fixture.app().evidence.searchTranscript({
    investigationRef: inspected.investigationRef,
    query: "going to talk",
  });
  const first = await search();
  assert.deepEqual(first.hits.map((hit) => [hit.startMs, hit.endMs, hit.text]), [[0, 2_000, "we are going to talk about"]]);

  // Make the stored track look like one written before rolled lines were removed.
  const database = new DatabaseSync(path.join(fixture.app().config.dataDir, "urma.db"));
  database.exec("UPDATE transcript_segments SET text='stale ' || text");
  database.exec("UPDATE transcript_tracks SET metadata_json=json_set(metadata_json,'$.parser','transcript-parser')");
  database.close();
  const again = await search();
  assert.deepEqual(again.hits, first.hits);

  const batch = await fixture.app().evidence.searchTranscript({
    investigationRef: inspected.investigationRef,
    queries: ["talk about", "about dark"],
  });
  assert.deepEqual(batch.hits.map((hit) => hit.text), ["to talk about\ndark mode"]);
});

test("inspecting a video also cleans up during a running session", async (t) => {
  const fixture = await setup(t);
  await fixture.app().evidence.inspectVideo({ source: fixture.video });
  const first = await copyOf(fixture.app(), fixture.video);
  assert.ok(first);
  await age(first, 8 * DAY_MS);
  const other = path.join(fixture.directory, "other.mp4");
  await writeFile(other, Buffer.concat([await readFile(fixture.video), Buffer.alloc(8)]));
  await fixture.app().evidence.inspectVideo({ source: other });
  await assert.rejects(stat(first));
  assert.ok(await copyOf(fixture.app(), other));
});

test("a copy damaged after it was checked is noticed, and inspecting again repairs it", async (t) => {
  const fixture = await setup(t);
  const inspected = await fixture.app().evidence.inspectVideo({ source: fixture.video });
  const at = (ms: number) => ({ investigationRef: inspected.investigationRef, request: { kind: "points" as const, timesMs: [ms] } });
  await fixture.app().evidence.getFrames(at(500));
  const copy = await copyOf(fixture.app(), fixture.video);
  assert.ok(copy);
  const before = await stat(copy);
  await writeFile(copy, Buffer.alloc(before.size, 1));
  // Putting the old times back must not make the damaged file look unchanged.
  await utimes(copy, before.atime, before.mtime);
  await assert.rejects(fixture.app().evidence.getFrames(at(1_500)), /inspect the source again/);
  await fixture.app().evidence.inspectVideo({ source: fixture.video });
  await fixture.app().evidence.getFrames(at(1_500));
});
