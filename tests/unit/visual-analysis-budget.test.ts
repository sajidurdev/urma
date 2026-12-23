import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { VisualAnalyzer } from "../../src/acquisition/visual-analysis.js";
import { loadConfig } from "../../src/config.js";
import { BlobStore } from "../../src/store/blob-store.js";
import { Ffmpeg } from "../../src/subprocess/ffmpeg.js";
import { runChecked } from "../../src/subprocess/runner.js";

test("visual jobs reject excess concurrency and release their slots after cancellation or errors", async () => {
  const analyzer = new VisualAnalyzer(loadConfig({}), new BlobStore("unused-visual-budget-test"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const a = analyzer.withBudget(undefined, async () => await gate);
  const b = analyzer.withBudget(undefined, async () => await gate);
  await assert.rejects(analyzer.withBudget(undefined, async () => {}), /two simultaneous/u);
  release(); await Promise.all([a, b]);
  const controller = new AbortController();
  const cancelled = analyzer.withBudget(controller.signal, async (budget) => {
    await new Promise<void>((resolve) => budget.signal.addEventListener("abort", () => resolve(), { once: true }));
    budget.remainingMs();
  });
  controller.abort();
  await assert.rejects(cancelled, /cancelled/u);
  await assert.rejects(analyzer.withBudget(undefined, async () => { throw new Error("decode failure"); }), /decode failure/u);
  assert.equal(await analyzer.withBudget(undefined, async () => 42), 42);
  assert.equal((await analyzer.hints([])).decodedFrames, 0);
});

test("RGB decoding enforces frame/byte/thread limits and rejects malformed or unproven timestamp data", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-rgb-budget-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = path.join(directory, "input.jpg"); await writeFile(file, "fixture input");
  let mode: "ok" | "partial" | "missing-pts" = "ok";
  let calls = 0;
  const ffmpeg = new Ffmpeg(loadConfig({}), null, async (executable, args, options) => {
    calls++;
    assert.equal(options?.maxStdoutBytes, 4 * 64 * 36 * 3);
    assert.equal(options?.timeoutMs, 2000);
    assert(args.includes("-max_pixels"));
    assert.equal(args[args.indexOf("-max_alloc") + 1], String(128 * 1024 * 1024));
    assert.equal(args[args.indexOf("-max_pixels") + 1], String(8192 * 4352));
    assert(args.includes("-copyts") && args.includes("-start_at_zero"));
    assert(!args.includes("-skip_frame"), "fine decoding never relies on keyframes");
    assert.equal(args[args.indexOf("-vf") + 1], "scale=64:36:flags=area,setsar=1,format=rgb24,showinfo");
    return { executable, args, code: 0, wallMs: 1,
      stdout: Buffer.alloc(64 * 36 * 3 - (mode === "partial" ? 1 : 0)),
      stderr: Buffer.from(mode === "missing-pts" ? "" : "    title : [Parsed_showinfo_4] config in time_base: 1/10\n    title : [Parsed_showinfo_4] n: 0 pts: 0 pts_time:0 fmt:rgb24 sar:1/1 s:64x36 i:P iskey:1\n    title : [Parsed_metadata_3] lavfi.scd.score=99.000\n[Parsed_showinfo_4] config in time_base: 1/1000, frame_rate: 10/1\n[Parsed_metadata_3] lavfi.scd.score=11.000\n[Parsed_showinfo_4] n: 0 pts: 920 pts_time:0.92 fmt:rgb24 sar:1/1 s:64x36 i:P iskey:0 type:P\n"),
    };
  });
  const dimensions = { width: 64, height: 36, aspectRatioError: 0 };
  const options = { seekMs: 0, endMs: 2000, maxFrames: 4, timeoutMs: 2000 };
  const result = await ffmpeg.rgbFrames(file, dimensions, options);
  assert.equal(result[0]?.presentationTimeMs, 920);
  mode = "partial"; await assert.rejects(ffmpeg.rgbFrames(file, dimensions, options), /RGB output/u);
  mode = "missing-pts"; await assert.rejects(ffmpeg.rgbFrames(file, dimensions, options), /RGB output/u);
  await assert.rejects(ffmpeg.rgbFrames(file, dimensions, { ...options, maxFrames: 241 }), /1-240/u);
  await assert.rejects(ffmpeg.rgbFrames(file, dimensions, { ...options, strideMs: 0 }), /positive stride/u);
  await assert.rejects(ffmpeg.rgbFrames(file, dimensions, { ...options, strideMs: Number.NaN }), /positive stride/u);
  assert.equal(calls, 3, "malformed budgets cannot start a decoder");
});

test("change analysis classifies still and change frames and merges a frame both branches selected", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-rgb-changes-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = path.join(directory, "input.mp4"); await writeFile(file, "fixture input");
  const frame = (value: number) => Buffer.alloc(8 * 4 * 3, value);
  let graph = "";
  let samplePts: number[] = [];
  let output = { frames: [frame(1), frame(1), frame(2), frame(2), frame(3)], pts: [0, 66667, 1000000, 1000000, 2000000] };
  const ffmpeg = new Ffmpeg(loadConfig({}), null, async (executable, args) => {
    graph = args[args.indexOf("-filter_complex") + 1]!;
    const lines = [
      "[Parsed_showinfo_9 @ 0x1] config in time_base: 1/1000000, frame_rate: 0/1",
      ...[["freeze_start", 0], ["freeze_end", 1], ["freeze_start", 1], ["freeze_end", 2]]
        .map(([key, value]) => `[freezedetect@detect @ 0x2] lavfi.freezedetect.${key}: ${value}`),
      ...[1000000, 2000000].map((pts) => `[metadata@changes @ 0x4] frame:1    pts:${pts}   pts_time:${pts / 1e6}`),
      ...samplePts.map((pts) => `[metadata@samples @ 0x3] frame:1    pts:${pts}   pts_time:${pts / 1e6}`),
      ...output.pts.map((pts, n) =>
        `[Parsed_showinfo_9 @ 0x1] n:${String(n).padStart(4)} pts:${pts} pts_time:${pts / 1e6} fmt:rgb24 sar:1/1 s:8x4 i:P iskey:0`),
    ];
    return { executable, args, code: 0, wallMs: 1, stdout: Buffer.concat(output.frames), stderr: Buffer.from(lines.join("\n") + "\n") };
  });
  const dimensions = { width: 8, height: 4, aspectRatioError: 0 };
  const options = { seekMs: 0, endMs: 3000, maxFrames: 8, timeoutMs: 2000, noise: .0005, minStillMs: 1,
    masks: [{ x: 6, y: 0, width: 2, height: 4 }] };
  const result = await ffmpeg.rgbChanges(file, dimensions, options);
  assert.match(graph, /drawbox=x=6:y=0:w=2:h=4:color=black:t=fill,freezedetect@detect=n=0\.0005:d=0\.001000000,split=3\[/u,
    "masks apply before the single detector");
  assert.deepEqual(result.frames.map((entry) => [entry.presentationTimeMs, entry.kind]),
    [[0, "first"], [66.667, "still"], [1000, "change"], [2000, "change"]]);
  assert.deepEqual(result.stills, [{ startMs: 0, endMs: 1000 }, { startMs: 1000, endMs: 2000 }]);
  assert.equal(result.complete, true);
  const capped = await ffmpeg.rgbChanges(file, dimensions, { ...options, maxFrames: 5 });
  assert.equal(capped.complete, false, "reaching the frame cap means later changes were not analyzed");
  assert.equal(result.changesCapped, false);
  const branchCapped = await ffmpeg.rgbChanges(file, dimensions, { ...options, branchCap: 2 });
  assert.match(graph, /freeze_start,select='lt\(selected_n\\,2\)'\[still\]/u, "still frames are capped per branch");
  assert.match(graph, /freeze_end,select='lt\(selected_n\\,2\)',metadata=mode=add:key=urma\.change:value=1\[change\]/u,
    "change frames are capped per branch");
  assert.equal(branchCapped.complete, true, "branch caps leave the pass running to the end of the range");
  assert.equal(branchCapped.changesCapped, true, "reaching the change cap means later changes went unlocalized");
  await assert.rejects(ffmpeg.rgbChanges(file, dimensions, { ...options, branchCap: 0 }), /Change analysis requires/u);
  samplePts = [66667];
  const sampled = await ffmpeg.rgbChanges(file, dimensions, { ...options, sampleStrideMs: 500 });
  assert.match(graph, /split=4\[.*\[sample_in\]select='isnan\(prev_selected_t\)\+gte\(t-prev_selected_t\\,0\.500000000\)',metadata=mode=add:key=urma\.sample:value=1\[sample\]/u);
  assert.match(graph, /interleave=n=4,metadata@changes=mode=print:key=urma\.change,metadata@samples=mode=print:key=urma\.sample,showinfo/u);
  assert.deepEqual(sampled.frames.map((entry) => [entry.presentationTimeMs, entry.kind, entry.sampled]),
    [[0, "first", false], [66.667, "sample", true], [1000, "change", false], [2000, "change", false]]);
  samplePts = [];
  output = { frames: [frame(1), frame(2), frame(9)], pts: [0, 1000000, 1000000] };
  await assert.rejects(ffmpeg.rgbChanges(file, dimensions, options), /timestamps/u, "one timestamp cannot carry two different images");
  for (const invalid of [{ noise: 0 }, { minStillMs: 0 }, { maxFrames: 1 }, { masks: [{ x: 7, y: 0, width: 2, height: 1 }] }]) {
    await assert.rejects(ffmpeg.rgbChanges(file, dimensions, { ...options, ...invalid }), /Change analysis requires/u);
  }
});

test("still bounds are read from both FFmpeg label styles and take the emitted frame's exact time", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-rgb-labels-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = path.join(directory, "input.mp4"); await writeFile(file, "fixture input");
  const pts = [0, 123466667];
  // FFmpeg 6.1 names the detector by filter and logs six significant digits; newer releases do neither.
  for (const [label, logged] of [["freezedetect", "123.467"], ["freezedetect@detect", "123.466667"]]) {
    const ffmpeg = new Ffmpeg(loadConfig({}), null, async (executable, args) => ({
      executable, args, code: 0, wallMs: 1, stdout: Buffer.concat([Buffer.alloc(96, 1), Buffer.alloc(96, 2)]),
      stderr: Buffer.from([
        "[Parsed_showinfo_9 @ 0x1] config in time_base: 1/1000000, frame_rate: 0/1",
        `[${label} @ 0x2] lavfi.freezedetect.freeze_start: 0`,
        `[${label} @ 0x2] lavfi.freezedetect.freeze_end: ${logged}`,
        `[${label} @ 0x2] lavfi.freezedetect.freeze_start: ${logged}`,
        `[metadata@changes @ 0x4] frame:1    pts:${pts[1]} pts_time:${logged}`,
        ...pts.map((value, n) => `[Parsed_showinfo_9 @ 0x1] n:   ${n} pts:${value} pts_time:${value / 1e6} fmt:rgb24 sar:1/1 s:8x4 i:P iskey:0`),
      ].join("\n") + "\n"),
    }));
    const result = await ffmpeg.rgbChanges(file, { width: 8, height: 4, aspectRatioError: 0 },
      { seekMs: 0, endMs: 130000, maxFrames: 8, timeoutMs: 2000, noise: .0005, minStillMs: 100 });
    assert.deepEqual(result.frames.map((frame) => frame.kind), ["first", "change"], label);
    assert.deepEqual(result.stills, [{ startMs: 0, endMs: 123466.667 }, { startMs: 123466.667, endMs: null }], label);
  }
});

test("analysis deadlines stop work and release the shared grouping/hints job slot", async () => {
  const config = loadConfig({});
  const analyzer = new VisualAnalyzer({ ...config, limits: { ...config.limits, mediaTimeoutMs: 10 } }, new BlobStore("unused-visual-deadline-test"));
  await assert.rejects(analyzer.withBudget(undefined, async (budget) => {
    await new Promise<void>((resolve) => {
      const keepAlive = setTimeout(resolve, 1000);
      budget.signal.addEventListener("abort", () => { clearTimeout(keepAlive); resolve(); }, { once: true });
    });
    budget.remainingMs();
  }), /exceeded its 10 ms deadline/u);
  assert.equal(await analyzer.withBudget(undefined, async () => 42), 42);
});

test("the native decoder rejects input images above the analysis pixel budget", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-rgb-pixel-cap-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = path.join(directory, "large.jpg");
  await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=9000x4000",
    "-frames:v", "1", "-y", file], { timeoutMs: 30_000 });
  await assert.rejects(new Ffmpeg(loadConfig({})).rgbFrames(file,
    { width: 144, height: 144, aspectRatioError: 0 }, { seekMs: 0, endMs: 1000, maxFrames: 1, timeoutMs: 2000 }), /35651584/u);
});

test("subtitle decoding validates stream indices and uses bounded descriptor-only input", async () => {
  const config = loadConfig({}); let calls = 0;
  const ffmpeg = new Ffmpeg(config, null, async (executable, args, options) => {
    calls++;
    assert.equal(args[args.indexOf("-map") + 1], "0:2");
    assert.equal(args[args.indexOf("-protocol_whitelist") + 1], "fd");
    assert.equal(args[args.indexOf("-c:s") + 1], "webvtt");
    assert(args.includes("-copyts") && args.includes("-start_at_zero"));
    assert(args.includes("-vn") && args.includes("-an") && args.includes("-dn"));
    assert.equal(options?.maxStdoutBytes, config.limits.resourceBytes);
    assert.equal(options?.timeoutMs, 15_000);
    assert.equal(options?.inputFile, "pinned-video.mkv");
    return { executable, args, code: 0, wallMs: 1, stdout: Buffer.from("WEBVTT\n"), stderr: Buffer.alloc(0) };
  });
  for (const index of [-1, .5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(ffmpeg.textSubtitles("pinned-video.mkv", index), /stream index/u);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(ffmpeg.textSubtitles("pinned-video.mkv", 2, controller.signal), /cancelled/u);
  assert.equal(calls, 0);
  assert.equal((await ffmpeg.textSubtitles("pinned-video.mkv", 2)).toString(), "WEBVTT\n");
});

test("JPEG extraction reports rational decoded PTS and leaves unreliable timing unavailable", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-jpeg-pts-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const output = path.join(directory, "frame.jpg");
  let stderr = "";
  const ffmpeg = new Ffmpeg(loadConfig({}), null, async (executable, args, options) => {
    assert(args.includes("-copyts") && args.includes("-start_at_zero"));
    assert.equal(args[args.indexOf("-fps_mode") + 1], "passthrough");
    assert.equal(args[args.indexOf("-map") + 1], "0:V:0", "every extraction reads the stream inspection measured, never cover art");
    assert.equal(options?.inputFile, "pinned.mp4");
    await writeFile(output, Buffer.from([255, 216, 255, 217]));
    return { executable, args, code: 0, wallMs: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr) };
  });
  for (const records of ["", "    title: [Parsed_showinfo_0] config in time_base: 1/1\n    title: [Parsed_showinfo_0] n: 0 pts: 5 pts_time:5",
    "[Parsed_showinfo_0] config in time_base: 0/1\n[Parsed_showinfo_0] n: 0 pts: 5 pts_time:5",
    "[Parsed_showinfo_0] config in time_base: 1/1\n[Parsed_showinfo_0] n: 0 pts: 9007199254740992 pts_time:9007199254740992"]) {
    stderr = records;
    let called = false;
    await ffmpeg.extractJpeg("pinned.mp4", 0, output, undefined, undefined, () => { called = true; });
    assert.equal(called, false, "unproven decoded timing cannot become selected-frame identity");
  }
  stderr = "[Parsed_showinfo_0] config in time_base: 1001/30000\n[Parsed_showinfo_0] n: 0 pts: 1 pts_time:0.0334";
  let selected: { pts: string; timeBase: string; presentationTimeMs: number } | undefined;
  await ffmpeg.extractJpeg("pinned.mp4", 0, output, undefined, undefined, (value) => { selected = value; });
  assert.equal(selected?.pts, "1"); assert.equal(selected?.timeBase, "1001/30000");
  assert(Math.abs(selected!.presentationTimeMs - 1001 / 30) < 1e-10, "retain rational precision rather than rounded pts_time text");
});

test("full-resolution verification keeps strict hash, geometry, and output bounds", async () => {
  let valid = false, calls = 0;
  const ffmpeg = new Ffmpeg(loadConfig({}), null, async (executable, args, options) => {
    calls++;
    assert.equal(options?.maxStdoutBytes, 1024);
    assert.equal(args[args.indexOf("-max_pixels") + 1], String(8192 * 4352));
    assert.equal(args[args.indexOf("-threads") + 1], "1");
    assert(!args[args.indexOf("-vf") + 1]!.includes("scale"));
    return { executable, args, code: 0, wallMs: 1,
      stdout: Buffer.from(`SHA256=${"a".repeat(64)}\n`),
      stderr: Buffer.from(valid ? "[Parsed_showinfo_1] n: 0 pts: 0 pts_time:0 fmt:rgb24 cl:unspecified sar:1/1 s:1920x1080 i:P" : "metadata s:1920x1080") };
  });
  await assert.rejects(ffmpeg.fullResolutionRgbIdentity("pinned.jpg", 0), /timeout/u);
  assert.equal(calls, 0);
  await assert.rejects(ffmpeg.fullResolutionRgbIdentity("pinned.jpg", 1000), /native geometry/u);
  valid = true;
  assert.deepEqual(await ffmpeg.fullResolutionRgbIdentity("pinned.jpg", 1000), { width: 1920, height: 1080, sampleAspectRatio: "1/1", sha256: "a".repeat(64) });
});
