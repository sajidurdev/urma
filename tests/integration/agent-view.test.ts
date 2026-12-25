import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { buildMcpServer } from "../../src/mcp/server.js";
import { runChecked } from "../../src/subprocess/runner.js";

type Block = { type: string; text?: string; data?: string };

/**
 * Some clients show a model only `content`, others only `structuredContent` and then drop the
 * images. By default every result must therefore be one text block and its images.
 */
test("by default every result is one small text block followed by its images", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-agent-"));
  const video = path.join(directory, "talk.mp4");
  await runChecked("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i",
    "color=c=gray:s=320x180:r=10:d=12,drawbox=x=40:y=40:w=120:h=60:c=white:t=fill:enable='gte(t,4)'," +
    "drawbox=x=180:y=90:w=90:h=60:c=black:t=fill:enable='gte(t,8)'", "-c:v", "libx264", video], { timeoutMs: 60_000 });
  await writeFile(path.join(directory, "talk.vtt"),
    "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nWelcome to the talk\n\n00:00:05.000 --> 00:00:07.000\nThis is the\nchart\n");
  const app = await openUrma(loadConfig({ URMA_DATA_DIR: path.join(directory, "data"), URMA_LOCAL_ROOTS: directory }));
  const server = buildMcpServer(app.evidence, app.store, app.blobs, app.config);
  const client = new Client({ name: "urma-agent-view-test", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await server.close();
    app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const { tools } = await client.listTools();
  assert(tools.every((tool) => tool.outputSchema === undefined));
  assert(JSON.stringify(tools).length < 12_000, "the tool list stays small in the model's context");

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Block[];
    assert.equal(result.isError, undefined, content[0]?.text);
    assert.equal(result.structuredContent, undefined);
    assert.equal(content[0]?.type, "text");
    assert.equal(content.filter((block) => block.type === "text").length, 1);
    return { view: JSON.parse(content[0]!.text!) as Record<string, any>, text: content[0]!.text!,
      images: content.filter((block) => block.type === "image").length,
      links: content.filter((block) => block.type === "resource_link").length };
  };

  const inspected = await call("inspect_video", { source: video });
  const investigationRef = inspected.view.investigationRef as string;
  assert.match(investigationRef, /^urma:investigation:/u);
  assert.equal(inspected.view.durationMs, 12_000);
  assert.equal(inspected.view.captions.length, 1);
  assert(inspected.text.length < 600);

  const read = await call("read_transcript", { investigationRef, startMs: 0, endMs: 12_000 });
  assert.deepEqual(read.view.cues, ["0-2000 Welcome to the talk", "5000-7000 This is the chart"]);

  const search = await call("search_transcript", { investigationRef, query: "chart" });
  assert.deepEqual(search.view.hits.map((hit: { startMs: number }) => hit.startMs), [5_000]);
  assert.equal(search.view.closeMatchOnly, undefined);

  const overview = await call("get_overview", { investigationRef });
  assert.equal(overview.images, 1);
  assert.equal(overview.view.sampleTimesMs.length, 12);
  assert(overview.text.length < 400);

  // Discovery comes back as one panel, with the time of every change it found.
  const discovery = await call("get_frames", { investigationRef, request: { kind: "discover", budget: 4 } });
  assert.equal(discovery.images, 1);
  assert.equal(discovery.links, 1);
  assert.equal(discovery.view.panel, true);
  assert.deepEqual(discovery.view.discovery.changeTimesMs, [4_000, 8_000]);
  assert.deepEqual(discovery.view.framesMs, [4_000, 8_000]);
  assert(discovery.text.length < 600);

  const points = await call("get_frames", { investigationRef, request: { kind: "points", timesMs: [1_000, 9_000] },
    crop: { x: 0, y: 0, w: 50, h: 100 }, diffHints: true });
  assert.equal(points.images, 2);
  assert.deepEqual(points.view.framesMs, [1_000, 9_000]);
  assert.equal(points.view.crop.w, 50);
  assert.equal(points.view.differences.length, 1);
  assert(points.text.length < 600);

  const cadence = await call("get_frames", { investigationRef,
    request: { kind: "cadence", startMs: 0, endMs: 12_000, cadenceMs: 2_000 }, pageSize: 3, presentation: "panel" });
  assert.equal(cadence.images, 1);
  assert.deepEqual(cadence.view.framesMs, [0, 2_000, 4_000]);
  assert.equal(typeof cadence.view.nextCursor, "string");
  const next = await call("get_frames", { investigationRef, cursor: cadence.view.nextCursor, presentation: "panel" });
  assert.deepEqual(next.view.framesMs, [6_000, 8_000, 10_000]);
});
