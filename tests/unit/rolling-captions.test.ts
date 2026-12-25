import test from "node:test";
import assert from "node:assert/strict";
import { parseSrtCaptions, parseVttCaptions } from "../../src/acquisition/transcript.js";

const texts = (cues: readonly { text: string }[]) => cues.map((cue) => cue.text);
const vtt = (cues: readonly (readonly [string, string, string])[]) =>
  "WEBVTT\n\n" + cues.map(([start, end, text]) => `00:00:${start} --> 00:00:${end}\n${text}\n`).join("\n");

test("YouTube-style rolling captions keep each line once, at the time it is first spoken", () => {
  const cues = parseVttCaptions(vtt([
    ["00.160", "02.390", " \nso<00:00:00.320><c> today</c>"],
    ["02.390", "02.400", "so today\n "],
    ["02.400", "04.790", "so today\nwe<00:00:02.560><c> talk</c>"],
    ["04.790", "04.800", "we talk\n "],
    ["04.800", "07.190", "we talk\nwe<00:00:05.000><c> talk</c>"],
    ["07.190", "07.200", "we talk\n "],
  ]), "track:test");
  // The third line repeats the second because it was said twice.
  assert.deepEqual(texts(cues), ["so today", "we talk", "we talk"]);
  assert.deepEqual(cues.map((cue) => [cue.startMs, cue.ordinal]), [[160, 0], [2400, 1], [4800, 2]]);
});

test("roll-up SRT files lose the carried lines", () => {
  const srt = "1\n00:00:00,000 --> 00:00:01,000\none\n\n2\n00:00:01,000 --> 00:00:02,000\none\ntwo\n\n" +
    "3\n00:00:02,000 --> 00:00:03,000\ntwo\nthree\n";
  assert.deepEqual(texts(parseSrtCaptions(srt, "track:test")), ["one", "two", "three"]);
});

test("ordinary tracks keep repeated words", () => {
  const repeated = vtt([
    ["00.000", "01.000", "[Music]"],
    ["01.000", "02.000", "[Music]"],
    ["02.000", "03.000", "[Music]"],
    ["03.000", "04.000", "[Music]"],
  ]);
  assert.equal(parseVttCaptions(repeated, "track:test").length, 4);
  const chorus = vtt([
    ["00.000", "01.000", "the first verse\nsing it"],
    ["01.000", "02.000", "sing it\nonce more"],
    ["02.000", "03.000", "a different line"],
    ["03.000", "04.000", "and another"],
    ["04.000", "05.000", "and the last"],
    ["05.000", "06.000", "goodbye"],
  ]);
  assert.deepEqual(
    texts(parseVttCaptions(chorus, "track:test")).slice(0, 2),
    ["the first verse sing it", "sing it once more"],
  );
});

test("a timing line ends the cue before it, even without a blank line", () => {
  const joined = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nfirst\n00:00:01.000 --> 00:00:02.000 align:start\nsecond\n";
  assert.deepEqual(texts(parseVttCaptions(joined, "track:test")), ["first", "second"]);
});
