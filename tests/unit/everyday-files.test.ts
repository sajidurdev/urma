import test from "node:test";
import assert from "node:assert/strict";
import { parseVideoStreamCoverage } from "../../src/acquisition/video-timing.js";
import { decodeCaptionBytes, parseSrtCaptions } from "../../src/acquisition/transcript.js";

test("Matroska and WebM streams without a duration use the track tag, then the container", () => {
  const stream = { time_base: "1/1000", start_pts: 0, tags: { DURATION: "00:00:04.000000000" } };
  assert.equal(parseVideoStreamCoverage(stream, "0.000000", "4.500000")?.endSeconds, 4);
  assert.equal(parseVideoStreamCoverage({ time_base: "1/1000", start_pts: 0 }, "0.000000", "6.000000")?.endSeconds, 6);
  // The origin still has to come from the stream: nothing to anchor to means no coverage.
  assert.equal(parseVideoStreamCoverage({ time_base: "1/1000" }, "0.000000", "6.000000"), null);
});

test("UTF-16 subtitle files decode by their byte-order mark", () => {
  const text = "1\n00:00:00,000 --> 00:00:01,000\nহ্যালো\n";
  const little = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  const big = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]);
  assert.equal(decodeCaptionBytes(little), text);
  assert.equal(decodeCaptionBytes(big), text);
  assert.equal(decodeCaptionBytes(Buffer.from(text, "utf8")), text);
});

test("subtitle styling and HTML entities are not part of the words", () => {
  const srt = '1\n00:00:01,000 --> 00:00:02,000\n<font color="#ffff00">{\\an8}It&#39;s &quot;here&quot; &amp;lt; x < y > z</font>\n';
  assert.deepEqual(parseSrtCaptions(srt, "t").map((cue) => cue.text), ['It\'s "here" &lt; x < y > z']);
});

test("loosely written SubRip timings, missing blank lines and old line endings still parse", () => {
  const srt = "1\r0:00:01,000 --> 0:00:02,500\rfirst\r2\r00:03,0 --> 00:04,00\rsecond\r";
  assert.deepEqual(
    parseSrtCaptions(srt, "t").map((cue) => [cue.startMs, cue.endMs, cue.text]),
    [[1_000, 2_500, "first"], [3_000, 4_000, "second"]],
  );
});

test("a file in an older encoding is refused, and one bad byte leaves UTF-8 alone", () => {
  // Nothing in the bytes says which older encoding it is, whatever the language.
  for (const legacy of [Buffer.from("Caf\u00e9 d\u00e9j\u00e0", "latin1"), Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])]) {
    assert.throws(() => decodeCaptionBytes(legacy), /save it as UTF-8/);
  }
  const mostlyUtf8 = Buffer.concat([Buffer.from("\u09b9\u09cd\u09af\u09be\u09b2\u09cb ", "utf8"), Buffer.from([0xe9])]);
  assert.equal(decodeCaptionBytes(mostlyUtf8), "\u09b9\u09cd\u09af\u09be\u09b2\u09cb \ufffd");
});
