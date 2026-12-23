import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { UrmaError } from "../../src/core/errors.js";
import { localAccessDialogs, LocalVideoAccess, type LocalAccessAnswer } from "../../src/sources/local-access.js";

async function setup(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-local-access-"));
  const video = path.join(directory, "videos", "clip.mp4");
  await mkdir(path.dirname(video));
  await copyFile(path.resolve("tests/fixtures/sample-video.mp4"), video);
  const dataDir = path.join(directory, "data");
  const open: Array<Awaited<ReturnType<typeof openUrma>>> = [];
  t.after(async () => {
    for (const app of open) app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    video,
    dataDir,
    async start(answer: LocalAccessAnswer, env: Record<string, string> = {}) {
      let asked = 0;
      const app = await openUrma(loadConfig({ URMA_DATA_DIR: dataDir, ...env }), async () => {
        asked += 1;
        return answer;
      });
      open.push(app);
      return { inspect: (source: string) => app.evidence.inspectVideo({ source }), asked: () => asked };
    },
  };
}

const disabled = (message: RegExp, retryable = false) => (error: unknown) =>
  error instanceof UrmaError && error.code === "LOCAL_SOURCE_DISABLED" &&
  error.retryable === retryable && message.test(error.message);

test("one yes opens any local video, in every later server, without asking again", async (t) => {
  const context = await setup(t);
  const first = await context.start("yes");
  const waiting = await context.start("no");
  await first.inspect(context.video);
  await first.inspect(context.video);
  assert.equal(first.asked(), 1);
  assert.deepEqual(JSON.parse(await readFile(path.join(context.dataDir, "local-access.json"), "utf8")), { version: 1, localVideos: "allowed" });
  // Another app that was already running needs neither a restart nor its own question.
  await waiting.inspect(context.video);
  assert.equal(waiting.asked(), 0);
});

test("a no is respected until the next start and is not saved", async (t) => {
  const context = await setup(t);
  const first = await context.start("no");
  await assert.rejects(first.inspect(context.video), disabled(/user chose not/u));
  await assert.rejects(first.inspect(context.video), disabled(/user chose not/u));
  assert.equal(first.asked(), 1);
  await assert.rejects(readFile(path.join(context.dataDir, "local-access.json")));
  await (await context.start("yes")).inspect(context.video);
});

test("without a screen local videos stay off", async (t) => {
  const context = await setup(t);
  await assert.rejects((await context.start("unavailable")).inspect(context.video), disabled(/URMA_LOCAL_ROOTS/u));
});

test("configured folders still win over a saved yes and never ask", async (t) => {
  const context = await setup(t);
  await (await context.start("yes")).inspect(context.video);
  const other = path.join(context.directory, "other");
  await mkdir(other);
  const limited = await context.start("yes", { URMA_LOCAL_ROOTS: other });
  await assert.rejects(limited.inspect(context.video), (error: unknown) =>
    error instanceof UrmaError && error.code === "LOCAL_PATH_OUTSIDE_ROOT");
  assert.equal(limited.asked(), 0);
});

test("nobody is asked about a missing file or a network path, even after a yes", async (t) => {
  const context = await setup(t);
  const app = await context.start("yes");
  const code = (expected: string) => (error: unknown) => error instanceof UrmaError && error.code === expected;
  await assert.rejects(app.inspect(path.join(context.directory, "missing.mp4")), code("LOCAL_FILE_NOT_FOUND"));
  await assert.rejects(app.inspect("//server/share/clip.mp4"), code("LOCAL_PATH_OUTSIDE_ROOT"));
  assert.equal(app.asked(), 0);
  await app.inspect(context.video);
  await assert.rejects(app.inspect("//server/share/clip.mp4"), code("LOCAL_PATH_OUTSIDE_ROOT"));
});

test("a damaged permission file does not count as a yes", async (t) => {
  const context = await setup(t);
  await mkdir(context.dataDir, { recursive: true });
  for (const text of ["", "null", "{", '{"localVideos":"allowed"}', '{"version":1,"localVideos":"no"}']) {
    await writeFile(path.join(context.dataDir, "local-access.json"), text);
    const app = await context.start("no");
    await assert.rejects(app.inspect(context.video), disabled(/user chose not/u), text);
  }
});

test("the agent hears back while the window is open, and one window serves every request", async (t) => {
  const context = await setup(t);
  let asked = 0;
  let answer: (value: LocalAccessAnswer) => void = () => undefined;
  const access = new LocalVideoAccess(loadConfig({ URMA_DATA_DIR: context.dataDir }), () => {
    asked += 1;
    return new Promise((resolve) => answer = resolve);
  }, 20);
  const pending = disabled(/waiting for the user/u, true);
  await Promise.all([
    assert.rejects(access.require(context.video), pending),
    assert.rejects(access.require(context.video), pending),
  ]);
  await assert.rejects(access.require(context.video), pending);
  answer("yes");
  await new Promise((resolve) => setTimeout(resolve, 50));
  await access.require(context.video);
  assert.equal(asked, 1);
});

test("each platform's window defaults to No and reads its answers", () => {
  const [windows] = localAccessDialogs("win32", { SystemRoot: "C:\\Windows" });
  assert.deepEqual([6, 7, 0, null].map((code) => windows!.answer(code, "")), ["yes", "no", "unavailable", "unavailable"]);
  const [mac] = localAccessDialogs("darwin", {});
  assert.match(mac!.args.join(" "), /default button "No"/u);
  assert.equal(mac!.answer(0, "button returned:Yes\n"), "yes");
  assert.equal(mac!.answer(0, "button returned:No\n"), "no");
  assert.equal(mac!.answer(1, ""), "unavailable");
  const linux = localAccessDialogs("linux", { DISPLAY: ":0" });
  assert.deepEqual(linux.map((dialog) => dialog.command), ["zenity", "kdialog"]);
  assert.deepEqual([0, 1, null].map((code) => linux[0]!.answer(code, "")), ["yes", "no", "unavailable"]);
  assert.deepEqual(localAccessDialogs("linux", {}), []);
});
