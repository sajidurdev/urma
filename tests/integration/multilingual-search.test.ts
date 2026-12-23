import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

const time = (seconds: number) => `00:00:${String(seconds).padStart(2, "0")}.000`;

/** A video with one caption track, and the start times in seconds that each search finds. */
async function captioned(t: TestContext, cues: ReadonlyArray<readonly [start: number, text: string]>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-search-"));
  const app = await openUrma(loadConfig({ URMA_DATA_DIR: path.join(directory, "data"), URMA_LOCAL_ROOTS: directory }));
  t.after(async () => {
    app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const video = path.join(directory, "words.mp4");
  await copyFile(path.resolve("tests/fixtures/sample-video.mp4"), video);
  await writeFile(
    path.join(directory, "words.vtt"),
    "WEBVTT\n\n" + cues.map(([start, text]) => `${time(start)} --> ${time(start + 1)}\n${text}\n`).join("\n"),
  );
  const { investigationRef } = await app.evidence.inspectVideo({ source: video });
  const search = (query: string) => app.evidence.searchTranscript({ investigationRef, query });
  const found = async (query: string) => (await search(query)).hits.map((hit) => hit.startMs / 1_000);
  return { search, found };
}

test("one set of rules searches captions in many scripts", async (t) => {
  // Cues are far enough apart that no match can run from one into the next.
  const { search, found } = await captioned(t, [
    [0, "Un café à côté"],
    [3, "Die Straße ist lang"],
    [6, "Η οδοσήμανση άλλαξε"],
    [9, "İstanbul çok güzel"],
    [12, "Новогодняя ёлка"],
    [15, "كَتَبَ الولد الدرس"],
    [18, "שָׁלוֹם לכולם"],
    [21, "আজ আমার জন্মদিন"],
    [24, "অনেক টাকা দান করলেন"],
    [27, "आज मेरा दिन है"],
    [30, "என் வீடு பெரியது"],
    [33, "Trans­former mod‍els"],
    [36, "Kız kardeşim geldi"],
  ]);
  const expected: ReadonlyArray<readonly [query: string, seconds: number[]]> = [
    ["CAFÉ À CÔTÉ", [0]],
    ["cafe a cote", [0]],
    ["STRASSE", [3]],
    // A part of a word ending in sigma, which is written differently at the end of a word.
    ["οδοσ", [6]],
    ["istanbul", [9]],
    ["елка", [12]],
    ["كتب الولد", [15]],
    ["שלום", [18]],
    ["দিন", [21]],
    ["দান", [24]],
    ["दिन", [27]],
    ["வீடு", [30]],
    ["transformer models", [33]],
    ["KARDEŞİM", [36]],
    // Marks and letters that make a different word are never ignored.
    ["দুন", []],
    ["दान", []],
    ["வீடா", []],
    ["kiz", []],
  ];
  for (const [query, seconds] of expected) assert.deepEqual(await found(query), seconds, query);
  assert.doesNotMatch((await search("CAFÉ")).matchSemantics, /no exact match/);
  assert.match((await search("cafe")).matchSemantics, /no exact match/);
});

test("scripts written without spaces match across line breaks and cues", async (t) => {
  const { found } = await captioned(t, [
    [0, "今日はとても天気が\n良いので散歩に"],
    [1, "出かけたいと思います"],
    [10, "วันนี้อากาศดีมากเราจะ\nไปเดินเล่นกัน"],
    [20, "我们今天下午一起\n去公园散步聊天"],
  ]);
  assert.deepEqual(await found("天気が良い"), [0]);
  assert.deepEqual(await found("散歩に出かけ"), [0]);
  assert.deepEqual(await found("มากเราจะไปเดิน"), [10]);
  assert.deepEqual(await found("一起去公园"), [20]);
  assert.deepEqual(await found("ไม่มี"), []);
});
