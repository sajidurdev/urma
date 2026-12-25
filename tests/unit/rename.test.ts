import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import timers from "node:timers/promises";
import { rename } from "../../src/distribution/rename.js";

async function folder(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "urma-rename-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const from = path.join(root, "staging"), to = path.join(root, "installed");
  await mkdir(from);
  await writeFile(path.join(from, "file.txt"), "content");
  return { from, to };
}

test("a rename succeeds once another program lets go of a file in the folder", async (t) => {
  const { from, to } = await folder(t);
  const held = await open(path.join(from, "file.txt"), "r");
  const renamed = rename(from, to);
  await timers.setTimeout(250);
  // Only Windows refuses the rename while the file is open
  if (process.platform === "win32") await assert.rejects(stat(to), { code: "ENOENT" });
  await held.close();
  await renamed;
  assert.equal(await readFile(path.join(to, "file.txt"), "utf8"), "content");
});

test("a rename that stays blocked fails and leaves the folder in place", { skip: process.platform !== "win32" }, async (t) => {
  const { from, to } = await folder(t);
  const held = await open(path.join(from, "file.txt"), "r");
  try {
    await assert.rejects(rename(from, to), { code: "EPERM" });
    assert.equal(await readFile(path.join(from, "file.txt"), "utf8"), "content");
  } finally {
    await held.close();
  }
});

test("a rename that cannot work fails at once", async (t) => {
  const { from, to } = await folder(t);
  const started = performance.now();
  await assert.rejects(rename(`${from}-missing`, to), { code: "ENOENT" });
  assert.ok(performance.now() - started < 1_500);
});
