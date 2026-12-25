import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, open, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../../src/config.js";
import {
  identifyLocalVideo,
  localSnapshotForBundle,
  localSnapshotRevision,
  parseLocalSnapshot,
  pinLocalBundle,
  resolveLocalBundle,
} from "../../src/sources/local.js";
import { BlobStore } from "../../src/store/blob-store.js";

test("local snapshot revisions distinguish same-size replacements and pin sidecar absence", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-local-snapshot-"));
  const root = path.join(directory, "root");
  await mkdir(root);
  const video = path.join(root, "video.mp4");
  await writeFile(video, Buffer.alloc(128, 0x41));
  const blobs = new BlobStore(path.join(directory, "data", "blobs"));
  await blobs.initialize();
  const config = loadConfig({
    URMA_DATA_DIR: path.join(directory, "data"),
    URMA_LOCAL_ROOTS: root,
  });
  t.after(() => rm(directory, { recursive: true, force: true }));

  const firstBundle = await resolveLocalBundle(video, config);
  const firstPinned = await pinLocalBundle(firstBundle, blobs);
  const firstRevision = localSnapshotRevision(firstPinned);
  const firstSnapshot = localSnapshotForBundle(firstPinned);
  const before = await stat(video);

  await writeFile(video, Buffer.alloc(128, 0x42));
  await utimes(video, before.atime, before.mtime);
  const after = await stat(video);
  assert.equal(after.size, before.size);
  assert.equal(Math.round(after.mtimeMs), Math.round(before.mtimeMs));

  const secondBundle = await resolveLocalBundle(video, config);
  const secondPinned = await pinLocalBundle(secondBundle, blobs);
  assert.notEqual(localSnapshotRevision(secondPinned), firstRevision);
  assert.equal(parseLocalSnapshot(firstSnapshot)?.caption, null);

  await writeFile(path.join(root, "video.vtt"), "WEBVTT\n");
  const withCaption = await pinLocalBundle(
    await resolveLocalBundle(video, config),
    blobs,
  );
  assert(parseLocalSnapshot(localSnapshotForBundle(withCaption))?.caption);
});

test("a large video is told apart by time or sampled content, not by harmless attribute changes", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-local-identity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const video = path.join(directory, "video.mp4");
  await writeFile(video, Buffer.alloc(8 * 1024 * 1024, 0x41));
  // File times move in steps of up to 16 ms, so an edit right after creation could keep the same time.
  const earlier = new Date(Date.now() - 60_000);
  await utimes(video, earlier, earlier);
  const first = await identifyLocalVideo(video);
  const { atime, mtime } = await stat(video);

  // Backup and cloud tools change attributes, which moves the change time only.
  await chmod(video, 0o444);
  await chmod(video, 0o644);
  assert.deepEqual(await identifyLocalVideo(video), first);

  const write = async (position: number) => {
    const handle = await open(video, "r+");
    await handle.write(Buffer.from("edited"), 0, 6, position);
    await handle.close();
  };
  await write(100_000); // between two sampled blocks: the modified time shows it
  const between = await identifyLocalVideo(video);
  assert.equal(between.sample, first.sample);
  assert.notEqual(between.mtimeNs, first.mtimeNs);

  await write(0); // inside a sampled block, with the old modified time put back
  await utimes(video, atime, mtime);
  assert.notEqual((await identifyLocalVideo(video)).sample, first.sample);
});
