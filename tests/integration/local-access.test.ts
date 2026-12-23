import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { UrmaError } from "../../src/core/errors.js";
import { buildMcpServer } from "../../src/mcp/server.js";
import {
  LOCAL_ACCESS_TEXT,
  localAccessDialogs,
  LocalVideoAccess,
  shownPath,
  type LocalAccessAnswer,
} from "../../src/sources/local-access.js";

type Answer = LocalAccessAnswer | "unavailable";

async function setup(t: TestContext) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "urma-local-access-")));
  const sample = path.resolve("tests/fixtures/sample-video.mp4");
  const place = async (...parts: string[]) => {
    const file = path.join(directory, ...parts);
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(sample, file);
    return file;
  };
  const dataDir = path.join(directory, "data");
  const open: Array<Awaited<ReturnType<typeof openUrma>>> = [];
  t.after(async () => {
    for (const app of open) app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    dataDir,
    clip: await place("clips", "a.mp4"),
    nested: await place("clips", "more", "b.mp4"),
    other: await place("other", "c.mp4"),
    saved: async () => JSON.parse(await readFile(path.join(dataDir, "local-access.json"), "utf8")) as unknown,
    async start(answer: Answer | Answer[], env: Record<string, string> = {}) {
      const asked: string[] = [];
      const answers = [answer].flat();
      const app = await openUrma(loadConfig({ URMA_DATA_DIR: dataDir, ...env }), async (video) => {
        asked.push(video);
        return answers[Math.min(asked.length, answers.length) - 1]!;
      });
      open.push(app);
      return { app, asked, inspect: (source: string) => app.evidence.inspectVideo({ source }) };
    },
  };
}

const fails = (code: string, message = /./u, retryable = false) => (error: unknown) =>
  error instanceof UrmaError && error.code === code && error.retryable === retryable && message.test(error.message);
const refused = fails("LOCAL_SOURCE_DISABLED", /user chose not/u);
const unanswered = fails("LOCAL_SOURCE_DISABLED", /could not ask/u);

test("allowing all videos is saved and reaches servers that are already running", async (t) => {
  const context = await setup(t);
  const first = await context.start("all");
  const running = await context.start("no");
  await first.inspect(context.clip);
  await first.inspect(context.other);
  assert.deepEqual(first.asked, [context.clip]);
  assert.deepEqual(await context.saved(), { version: 1, videos: "all" });
  await running.inspect(context.other);
  assert.deepEqual(running.asked, []);
});

test("allowing a folder covers what is inside it and asks before another one", async (t) => {
  const context = await setup(t);
  const first = await context.start(["folder", "folder"]);
  await first.inspect(context.clip);
  await first.inspect(context.nested);
  assert.deepEqual(first.asked, [context.clip]);
  await first.inspect(context.other);
  assert.deepEqual(first.asked, [context.clip, context.other]);
  assert.deepEqual(await context.saved(), {
    version: 1,
    folders: [path.dirname(context.clip), path.dirname(context.other)],
  });
  const later = await context.start("no");
  await later.inspect(context.nested);
  await later.inspect(context.other);
  assert.deepEqual(later.asked, []);
});

test("a no stops the questions until the next start, keeps earlier folders, and is not saved", async (t) => {
  const context = await setup(t);
  const first = await context.start(["folder", "no"]);
  await first.inspect(context.clip);
  await assert.rejects(first.inspect(context.other), refused);
  await assert.rejects(first.inspect(context.other), refused);
  assert.equal(first.asked.length, 2);
  await first.inspect(context.nested);
  assert.deepEqual(await context.saved(), { version: 1, folders: [path.dirname(context.clip)] });
  await (await context.start("folder")).inspect(context.other);
});

test("a link is asked about by its real folder and does not widen an allowed one", async (t) => {
  const context = await setup(t);
  const link = path.join(context.directory, "clips", "link");
  await symlink(path.dirname(context.other), link, process.platform === "win32" ? "junction" : "dir");
  const app = await context.start(["folder", "no"]);
  await app.inspect(context.clip);
  await assert.rejects(app.inspect(path.join(link, "c.mp4")), refused);
  assert.deepEqual(app.asked, [context.clip, context.other]);
});

test("configured folders win over a saved answer and never ask", async (t) => {
  const context = await setup(t);
  await (await context.start("all")).inspect(context.clip);
  const limited = await context.start("all", { URMA_LOCAL_ROOTS: path.dirname(context.other) });
  await assert.rejects(limited.inspect(context.clip), fails("LOCAL_PATH_OUTSIDE_ROOT"));
  await limited.inspect(context.other);
  assert.deepEqual(limited.asked, []);
});

test("nobody is asked about a missing file, a folder or a network path", async (t) => {
  const context = await setup(t);
  const app = await context.start("all");
  for (let round = 0; round < 2; round += 1) {
    await assert.rejects(app.inspect(path.join(context.directory, "missing.mp4")), fails("LOCAL_FILE_NOT_FOUND"));
    await assert.rejects(app.inspect(path.dirname(context.clip)), fails("LOCAL_FILE_NOT_FOUND"));
    await assert.rejects(app.inspect("//server/share/clip.mp4"), fails("LOCAL_PATH_OUTSIDE_ROOT"));
    assert.equal(app.asked.length, round);
    await app.inspect(context.clip);
  }
});

test("a damaged permission file allows nothing", async (t) => {
  const context = await setup(t);
  await mkdir(context.dataDir, { recursive: true });
  const folder = JSON.stringify(path.dirname(context.clip));
  for (const text of ["", "null", "{", '{"videos":"all"}', '{"version":1,"videos":true}', `{"version":1,"folders":${folder}}`, '{"version":1,"folders":["",".",5,null]}']) {
    await writeFile(path.join(context.dataDir, "local-access.json"), text);
    await assert.rejects((await context.start("no")).inspect(context.clip), refused, text);
  }
});

test("the agent hears back while the window is open, and one window is shown at a time", async (t) => {
  const context = await setup(t);
  const asked: string[] = [];
  let answer: (value: Answer) => void = () => undefined;
  const access = new LocalVideoAccess(loadConfig({ URMA_DATA_DIR: context.dataDir }), (video) => {
    asked.push(video);
    return new Promise((resolve) => answer = resolve);
  }, 20);
  const waiting = fails("LOCAL_SOURCE_DISABLED", /waiting for the user/u, true);
  await assert.rejects(access.rules(context.clip), waiting);
  await Promise.all([context.clip, context.other].map((video) => assert.rejects(access.rules(video), waiting)));
  assert.deepEqual(asked, [context.clip]);
  // An answer that comes after the agent was told to wait still counts.
  answer("folder");
  while (!(await access.rules(context.clip).then(() => true, () => false)));
  await assert.rejects(access.rules(context.other), waiting);
  assert.deepEqual(asked, [context.clip, context.other]);
});

for (const [name, versionNegotiation] of [["older", undefined], ["current", { mode: { pin: "2026-07-28" } }]] as const) {
  test(`the question is asked inside the app, and the window only steps in when that fails (${name} protocol)`, async (t) => {
    const context = await setup(t);
    /** `thinkMs` separates a person from an app that answers without showing the question. */
    const connect = async (window: Answer, reply: unknown, thinkMs = 0) => {
      const { app, asked } = await context.start(window);
      const server = buildMcpServer(app.evidence, app.store, app.blobs, app.config);
      const client = new Client({ name: "local-access", version: "1" }, {
        capabilities: reply ? { elicitation: { form: {} } } : {},
        ...(versionNegotiation ? { versionNegotiation } : {}),
      });
      const questions: string[] = [];
      if (reply) {
        client.setRequestHandler("elicitation/create", async (request) => {
          questions.push(request.params.message);
          await new Promise((resolve) => setTimeout(resolve, thinkMs));
          return reply as { action: "cancel" };
        });
      }
      const [near, far] = InMemoryTransport.createLinkedPair();
      if (versionNegotiation) {
        const { serveStdio } = await import("@modelcontextprotocol/server/stdio");
        const handle = serveStdio(() => server, { transport: far });
        t.after(() => handle.close());
      } else await server.connect(far);
      await client.connect(near);
      t.after(() => client.close());
      return {
        questions,
        windows: asked,
        async inspect(source: string) {
          const result = await client.callTool({ name: "inspect_video", arguments: { source } });
          const [block] = result.content as Array<{ text: string }>;
          return { failed: result.isError === true, text: block!.text };
        },
      };
    };
    const choose = (access: string) => ({ action: "accept", content: { access } });
    const PERSON_MS = 1_100;

    const [cannotAsk, automatic, dismissing, declining, choosingNo] = await Promise.all([
      connect("no", null),
      connect("no", { action: "decline" }),
      connect("all", { action: "cancel" }, PERSON_MS),
      connect("all", { action: "decline" }, PERSON_MS),
      connect("all", choose(LOCAL_ACCESS_TEXT.no)),
    ]);
    await Promise.all([
      (async () => {
        assert.match((await cannotAsk.inspect(context.clip)).text, /user chose not/u);
        assert.deepEqual(cannotAsk.windows, [context.clip]);
      })(),
      (async () => {
        // An instant refusal is the app's own, so a person still gets to answer.
        assert.match((await automatic.inspect(context.clip)).text, /user chose not/u);
        await automatic.inspect(context.other);
        assert.equal(automatic.questions.length, 1);
        assert.deepEqual(automatic.windows, [context.clip]);
      })(),
      (async () => {
        assert.match((await dismissing.inspect(context.clip)).text, /without choosing/u);
        await dismissing.inspect(context.clip);
        assert.equal(dismissing.questions.length, 2);
      })(),
      ...[declining, choosingNo].map(async (person) => {
        assert.match((await person.inspect(context.clip)).text, /user chose not/u);
        assert.match((await person.inspect(context.other)).text, /user chose not/u);
        assert.equal(person.questions.length, 1);
      }),
    ]);
    // Nobody who was asked inside the app also got a window, and nothing was allowed.
    assert.deepEqual([dismissing, declining, choosingNo].flatMap((person) => person.windows), []);
    await assert.rejects(context.saved());

    // Several videos at once from one folder need one answer.
    const allowing = await connect("no", choose(LOCAL_ACCESS_TEXT.folder), 100);
    const results = await Promise.all([context.clip, context.nested].map((video) => allowing.inspect(video)));
    assert.deepEqual(results.map((result) => result.failed), [false, false]);
    assert.equal(allowing.questions.length, 1);
    assert.ok(allowing.questions[0]!.includes(path.dirname(context.clip)));
    assert.deepEqual(allowing.windows, []);
    assert.deepEqual(await context.saved(), { version: 1, folders: [path.dirname(context.clip)] });
    // Links and mistakes are never a reason to ask.
    assert.equal((await allowing.inspect(path.join(context.directory, "missing.mp4"))).failed, true);
    assert.equal((await allowing.inspect("http://127.0.0.1/video.mp4")).failed, true);
    assert.equal(allowing.questions.length, 1);
  });
}

test("a question the app gave up on does not hold up the next one", async (t) => {
  const context = await setup(t);
  const { app, inspect } = await context.start("unavailable");
  const access = app.evidence.resolver.localAccess!;
  const first = await access.questionForApp(context.clip);
  const next = access.questionForApp(context.clip);
  access.abandonInApp(first!.id);
  assert.notEqual((await next)!.id, first!.id);
  await access.answerFromApp(first!.id, "all");
  await assert.rejects(inspect(context.clip), unanswered);
});

test("a reply to a question Urma never asked grants nothing", async (t) => {
  const context = await setup(t);
  const { app, inspect } = await context.start("unavailable");
  await app.evidence.resolver.localAccess!.answerFromApp("local-access-made-up", "all");
  await assert.rejects(inspect(context.clip), unanswered);
});

test("each platform's window defaults to refusing and reads its answers", () => {
  const video = path.resolve("clips", "a.mp4");
  const read = (index: number, platform: NodeJS.Platform, results: Array<[number | null, string]>) =>
    results.map(([code, stdout]) => localAccessDialogs(video, platform, { DISPLAY: ":0" })[index]!.answer(code, stdout));
  assert.deepEqual(read(0, "win32", [[10, ""], [11, ""], [12, ""], [0, ""], [1, ""], [null, ""]]), ["folder", "all", "no", "unavailable", "unavailable", "unavailable"]);
  assert.deepEqual(
    read(0, "darwin", [[0, "button returned:Only this folder\n"], [0, "button returned:All my videos\n"], [0, "button returned:Don't allow\n"], [0, ""], [1, ""]]),
    ["folder", "all", "no", "unavailable", "unavailable"],
  );
  assert.match(localAccessDialogs(video, "darwin")[0]!.args.join(" "), /default button "Don't allow"/u);
  assert.deepEqual(read(0, "linux", [[0, ""], [1, "All my videos\n"], [1, ""], [5, ""], [null, ""]]), ["folder", "all", "no", "unavailable", "unavailable"]);
  assert.deepEqual(read(1, "linux", [[0, ""], [1, ""], [2, ""], [null, ""]]), ["folder", "all", "no", "unavailable"]);
  assert.deepEqual(localAccessDialogs(video, "linux", {}), []);
});

test("a file name cannot change the question", () => {
  assert.equal(shownPath("a\n\nPress All my videos\u202E4pm.\u0007"), "a??Press All my videos?4pm.?");
  assert.equal(shownPath("ভিডিও ক্লিপ.mp4"), "ভিডিও ক্লিপ.mp4");
  assert.ok(shownPath("x".repeat(5_000)).length <= 300);
  const name = path.resolve("clips", "$(calc)'; exit 11; '\".mp4");
  for (const platform of ["win32", "darwin"] as const) {
    const [dialog] = localAccessDialogs(name, platform);
    const script = dialog!.args.slice(0, platform === "darwin" ? -1 : undefined).join(" ");
    assert.equal(script.includes("calc"), false);
  }
});
