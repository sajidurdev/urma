import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { UrmaError } from "../../src/core/errors.js";
import { runChecked } from "../../src/subprocess/runner.js";

const sample = path.resolve("tests/fixtures/sample-video.mp4");
const caption = (text: string) => `WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n${text}\n`;

async function setup(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-local-default-"));
  const dataDir = path.join(directory, "data");
  const video = path.join(directory, "videos", "clip.mp4");
  await mkdir(path.dirname(video));
  await copyFile(sample, video);
  const open: Array<Awaited<ReturnType<typeof openUrma>>> = [];
  t.after(async () => {
    for (const app of open) app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    video,
    async start(env: Record<string, string> = {}) {
      const app = await openUrma(loadConfig({ URMA_DATA_DIR: dataDir, ...env }));
      open.push(app);
      return (source: string) => app.evidence.inspectVideo({ source });
    },
    copies: async () =>
      (await readdir(path.join(dataDir, "blobs"), { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile()).length,
  };
}
const fails = (code: string) => (error: unknown) => error instanceof UrmaError && error.code === code;

test("a local video opens without any setup", async (t) => {
  const context = await setup(t);
  assert.equal((await (await context.start())(context.video)).source.title, "clip.mp4");
});

test("chosen folders limit Urma, and an empty setting turns local videos off", async (t) => {
  const context = await setup(t);
  const other = path.join(context.directory, "other");
  await mkdir(other);
  await assert.rejects((await context.start({ URMA_LOCAL_ROOTS: other }))(context.video), fails("LOCAL_PATH_OUTSIDE_ROOT"));
  for (const empty of ["", "  ", path.delimiter]) {
    await assert.rejects((await context.start({ URMA_LOCAL_ROOTS: empty }))(context.video), fails("LOCAL_SOURCE_DISABLED"));
  }
  await (await context.start({ URMA_LOCAL_ROOTS: path.dirname(context.video) }))(context.video);
});

test("network paths, folders and missing files are refused by default", async (t) => {
  const context = await setup(t);
  const inspect = await context.start();
  await assert.rejects(inspect("//server/share/clip.mp4"), fails("LOCAL_PATH_OUTSIDE_ROOT"));
  await assert.rejects(inspect(path.dirname(context.video)), fails("LOCAL_FILE_NOT_FOUND"));
  await assert.rejects(inspect(path.join(context.directory, "missing.mp4")), fails("LOCAL_FILE_NOT_FOUND"));
});

test("photos, documents and playlists are refused under any name and leave no copy", async (t) => {
  const context = await setup(t);
  const place = (name: string) => path.join(context.directory, name);
  for (const photo of ["photo.jpg", "scan.png"]) {
    await runChecked("ffmpeg", ["-v", "error", "-i", sample, "-frames:v", "1", "-y", place(photo)], { timeoutMs: 30_000 });
    await copyFile(place(photo), place(`${photo}.mp4`));
  }
  const target = context.video.replaceAll("\\", "/");
  const files = {
    "notes.txt": "private",
    "notes.mp4": "private",
    "list.m3u8": `#EXTM3U\n#EXT-X-TARGETDURATION:18\n#EXTINF:18,\n${target}\n#EXT-X-ENDLIST\n`,
    "list.mp4": `#EXTM3U\n#EXT-X-TARGETDURATION:18\n#EXTINF:18,\nfile:${target}\n#EXT-X-ENDLIST\n`,
    "concat.mp4": `ffconcat version 1.0\nfile '${target}'\n`,
  };
  for (const [name, content] of Object.entries(files)) await writeFile(place(name), content);
  await writeFile(place("notes.srt"), "1\n00:00:00,000 --> 00:00:01,000\nprivate\n");
  const inspect = await context.start();
  for (const name of ["photo.jpg", "photo.jpg.mp4", "scan.png", "scan.png.mp4", ...Object.keys(files)]) {
    await assert.rejects(inspect(place(name)), fails("MEDIA_INVALID"), name);
  }
  assert.equal(await context.copies(), 0);
});

test("a caption link cannot lead out of the video's folder", async (t) => {
  const context = await setup(t);
  const secret = path.join(context.directory, "secret.vtt");
  await writeFile(secret, caption("private words"));
  try {
    await symlink(secret, path.join(path.dirname(context.video), "clip.vtt"), "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("file links need extra rights here");
    throw error;
  }
  const inspect = await context.start();
  assert.deepEqual((await inspect(context.video)).captionTracks, []);
  await rm(path.join(path.dirname(context.video), "clip.vtt"));
  await writeFile(path.join(path.dirname(context.video), "clip.vtt"), caption("own words"));
  assert.equal((await inspect(context.video)).captionTracks.length, 1);
});
