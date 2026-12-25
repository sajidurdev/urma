import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { UrmaError } from "../../src/core/errors.js";
import type { InvestigationRef } from "../../src/core/ids.js";
import { Ffmpeg } from "../../src/subprocess/ffmpeg.js";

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

async function setup(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-copies-"));
  const video = path.join(directory, "video.mp4");
  await copyFile(sample, video);
  const config = loadConfig({
    URMA_DATA_DIR: path.join(directory, "data"),
    URMA_LOCAL_ROOTS: directory,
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
    async restart(env: Record<string, string> = {}) {
      app.close();
      app = await openUrma(Object.keys(env).length === 0 ? config : loadConfig({ URMA_DATA_DIR: config.dataDir, ...env }));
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

const failsWith = (reason: string) => (error: unknown) =>
  error instanceof UrmaError && error.code === "SOURCE_UNAVAILABLE" && error.detail.reason === reason;
const points = (investigationRef: InvestigationRef, ms: number) =>
  ({ investigationRef, request: { kind: "points" as const, timesMs: [ms] } });

test("a local video is read in place: nothing is copied and the original is untouched", async (t) => {
  const fixture = await setup(t);
  const before = await stat(fixture.video);
  const { investigationRef } = await fixture.app().evidence.inspectVideo({ source: fixture.video });
  await fixture.app().evidence.getFrames(points(investigationRef, 1_000));
  await fixture.app().evidence.getOverview({ investigationRef });
  assert.equal(await copyOf(fixture.app(), fixture.video), null);
  const after = await stat(fixture.video);
  assert.deepEqual([after.size, after.mtimeMs, after.mode], [before.size, before.mtimeMs, before.mode]);
});

test("a moved video says so, and works again when it is back", async (t) => {
  const fixture = await setup(t);
  const { investigationRef } = await fixture.app().evidence.inspectVideo({ source: fixture.video });
  await rename(fixture.video, `${fixture.video}.away`);
  await assert.rejects(fixture.app().evidence.getFrames(points(investigationRef, 1_000)), failsWith("local-file-unavailable"));
  await rename(`${fixture.video}.away`, fixture.video);
  await fixture.restart();
  await fixture.app().evidence.getFrames(points(investigationRef, 1_000));
});

test("a video edited while it is being read leaves no frame, overview or scan behind", async (t) => {
  const fixture = await setup(t);
  const other = path.join(fixture.directory, "other.mp4");
  await writeFile(other, Buffer.alloc(4_096, 1));
  const cases = [
    ["extractJpeg", { kind: "points", timesMs: [1_000] }],
    ["extractJpeg", "overview"],
    ["extractJpegWindow", { kind: "points", timesMs: [1_000, 1_200] }],
    ["rgbChanges", { kind: "discover", budget: 2 }],
  ] as const;
  for (const [method, request] of cases) {
    await copyFile(sample, fixture.video);
    const inspected = await fixture.app().evidence.inspectVideo({ source: fixture.video });
    const { investigationRef } = inspected;
    const saved = () => fixture.app().store.listArtifacts(inspected.sourceRef, inspected.source.snapshotRevision).length;
    const before = saved();
    const original = Ffmpeg.prototype[method] as (...args: unknown[]) => Promise<unknown>;
    const mock = t.mock.method(Ffmpeg.prototype, method, async function (this: Ffmpeg, ...args: unknown[]) {
      const result = await original.apply(this, args);
      await copyFile(other, fixture.video);
      return result;
    } as never);
    const { evidence } = fixture.app();
    await assert.rejects(
      request === "overview"
        ? evidence.getOverview({ investigationRef })
        : evidence.getFrames({ investigationRef, request }),
      failsWith("local-file-changed"),
      method,
    );
    assert.equal(mock.mock.callCount() > 0, true, method);
    mock.mock.restore();
    assert.equal(saved(), before, method);
  }
});

test("limiting folders later also stops videos that were opened before", async (t) => {
  const fixture = await setup(t);
  const { investigationRef } = await fixture.app().evidence.inspectVideo({ source: fixture.video });
  const allowed = path.join(fixture.directory, "allowed");
  await mkdir(allowed);
  await fixture.restart({ URMA_LOCAL_ROOTS: allowed });
  await assert.rejects(fixture.app().evidence.getFrames(points(investigationRef, 1_000)),
    (error: unknown) => error instanceof UrmaError && error.code === "LOCAL_PATH_OUTSIDE_ROOT");
});

test("copies kept by earlier versions are removed, and their investigations ask to inspect again", async (t) => {
  const fixture = await setup(t);
  const inspected = await fixture.app().evidence.inspectVideo({ source: fixture.video });
  const { blobs, config } = fixture.app();
  const copy = await blobs.putFile(fixture.video);
  const database = new DatabaseSync(path.join(config.dataDir, "urma.db"));
  const old = { version: "local-snapshot-v1", caption: null, video: { artifactId: copy.artifactId, sha256: copy.sha256,
    byteSize: copy.byteSize, blobPath: copy.relativePath, extension: null } };
  database.prepare("UPDATE source_snapshots SET descriptor_json=json_set(descriptor_json,'$.safeMetadata.localSnapshot',json(?))").run(JSON.stringify(old));
  database.close();

  await fixture.restart();
  assert.ok(await copyOf(fixture.app(), fixture.video), "an older Urma may still be using a recent copy");
  await age(copy.absolutePath, 2 * 60 * 60_000);
  await fixture.restart();
  assert.equal(await copyOf(fixture.app(), fixture.video), null);
  assert.ok((await stat(fixture.video)).isFile(), "the original is never removed");
  await assert.rejects(fixture.app().evidence.getFrames(points(inspected.investigationRef, 1_000)), failsWith("local-snapshot-missing"));
});

test("a file that is not a video leaves nothing behind, but captions another video uses stay", async (t) => {
  const fixture = await setup(t);
  await writeFile(path.join(fixture.directory, "video.vtt"), rolling);
  const { investigationRef } = await fixture.app().evidence.inspectVideo({ source: fixture.video });
  await writeFile(path.join(fixture.directory, "broken.mp4"), "not a video");
  await writeFile(path.join(fixture.directory, "broken.vtt"), rolling);
  await assert.rejects(fixture.app().evidence.inspectVideo({ source: path.join(fixture.directory, "broken.mp4") }));
  const found = await fixture.app().evidence.searchTranscript({ investigationRef, query: "dark mode" });
  assert.equal(found.hits.length, 1);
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
