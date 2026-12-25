# Tool reference

Urma v0.4.0 exposes five MCP tools. Start with `inspect_video`, then use its
`investigationRef` for captions and images. [Installation and configuration](../README.md#quick-start)
are in the README.

- [`inspect_video`](#inspect_video)
- [`search_transcript`](#search_transcript)
- [`read_transcript`](#read_transcript)
- [`get_overview`](#get_overview)
- [`get_frames`](#get_frames)
- [Resources and evidence semantics](#resources-and-evidence-semantics)
- [Limits and errors](#limits-and-errors)

## Shared conventions

Times are nonnegative integer milliseconds from the start of the source.
Ranges are half-open: `[startMs, endMs)` includes the start and excludes the end.
The start must precede the end, which cannot exceed the video duration. Point
requests must be earlier than the duration. Local frames and captions share
the container-relative timeline, even when media timestamps start above zero.

Treat source, investigation, track, artifact, and cursor values as opaque.
Replace the example references with values returned by your calls; the time
examples assume a video at least 30 seconds long. `investigationRef` is required
for every tool after inspection. Cursors accept up to 1,024 characters.

## What results look like

Each result is one compact JSON text block, followed by any images. Every
client shows both to its model, which is not true of `structuredContent`: some
clients then drop the images. Times are milliseconds. For example, a discovery
returns:

```json
{"investigationRef":"urma:investigation:…","framesMs":[45000,312333],"panel":true,
 "discovery":{"selection":"changes","changeTimesMs":[14000,23000,45000,312333],"notShown":2}}
```

`framesMs` is in image order. Transcript cues are `start-end text` strings.
Fields that would be empty or false are left out. `discover` returns one panel
unless `presentation` asks for individual frames.

Programs that need typed results can set `URMA_STRUCTURED_OUTPUT=1`. Results
then use `structuredContent` with output schemas, keep the fields described
below, link every panel cell, and default to individual frames.

## `inspect_video`

Open a public URL, a local file, or a returned `sourceRef`:

```json
{ "source": "/absolute/path/to/demo.mp4" }
```

- `source` (required): URL, local path, or `sourceRef`; 1–4,096 characters.
  Absolute paths are recommended; relative paths resolve from the server's working directory.
- `freshness`: `reuse` (default) or `refresh`.

Returns `sourceRef`, `investigationRef`, metadata, validated duration,
capabilities, caption tracks, cache information, and `stateResource`.
See [supported sources](../README.md#supported-sources-and-limitations).

Each inspection creates an investigation pinned to a snapshot. Later calls
keep that snapshot even if another inspection refreshes the source. For a known
remote URL or `sourceRef`, `reuse` opens the latest saved snapshot; `refresh`
resolves it again. A direct local path is always checked again.
A local `sourceRef` with `reuse` reopens its saved snapshot without rereading the path.

A local video is read in place, not copied. Urma checks its size, modified time, and
sampled content before and after every read. If the file was changed, moved, or deleted,
calls that need it fail with `SOURCE_UNAVAILABLE`; inspect it again and use the new
investigation. Captions and frames already returned stay available.
Frames can be requested immediately; captions and overviews are optional.

### Caption tracks

Captions come from the platform, local `.vtt`/`.srt` files, or supported embedded
SubRip, WebVTT, and `mov_text` tracks. Urma parses JSON3, WebVTT, and SRT; it does
not transcribe audio, translate, merge tracks, or correct automatic captions.

Both caption tools accept an optional `trackRef` from inspection. Without one,
selection prefers manual captions, sidecars, automatic captions, then unknown
tracks; within each kind, it prefers the original language, then English,
then stable lexical order. Embedded tracks prefer the container default,
then language, then stream index. A sidecar takes priority over embedded tracks.

Embedded tracks have `kind: "unknown"` and `embedded` metadata containing
`streamIndex`, `codec`, and `default`. Unknown tracks without a known origin
cannot be acquired. Embedded extraction keeps source-timeline cue times and
omits styling. Empty or unusable tracks fail with `CAPTIONS_UNAVAILABLE`, and
bitmap subtitles are unsupported. Refresh older local snapshots to discover
embedded tracks; existing investigations keep their original track lists.

Caption bytes are pinned on first successful acquisition for a snapshot.
Cache repair must reproduce those bytes. Changed downloads or inconsistent
cached captions fail with `SOURCE_UNAVAILABLE`; inspect with `freshness: "refresh"`
and use the new investigation. A first remote caption download is not guaranteed
to match the provider's content at inspection time.

## `search_transcript`

Find literal text in one caption track:

```json
{
  "investigationRef": "urma:investigation:0123456789abcdef0123456789abcdef",
  "query": "dark mode"
}
```

- Provide exactly one of `query` (string) or `queries` (1–20 strings). Each
  string must contain non-whitespace text and be at most 256 characters.
- `trackRef`: optional caption track.
- `mode`: `phrase` (default) or `terms`.
- `limit`: 1–20 hits, default 5. For a batch, applies per query before merging.

Matching uses Unicode NFKC normalization, ignores case, and treats separators as
spaces. `phrase` finds a normalized substring; `terms` requires every normalized
term as a substring. Both look within one cue, and across two adjacent cues when a
match runs over the boundary; such a hit covers both. There is no semantic
ranking.

A query with no exact match is tried again ignoring the marks Unicode collation
treats as optional in the track's language, such as accents or vowel points.
Marks that change a letter, such as vowel signs, still count. In tracks written
without spaces between words, spaces and line breaks are ignored.

Rolling captions, such as YouTube automatic captions saved as VTT or SRT, repeat
each line in several cues. Urma keeps each line once.

Single-query hits contain cue text, timestamps, and up to one adjacent cue on
each side. Batch queries are matched separately, then overlapping spans are
merged in timestamp order with `matchedQueries`. A batch returns at most 20
merged hits and 16,000 caption characters. For example:

```json
{
  "investigationRef": "urma:investigation:0123456789abcdef0123456789abcdef",
  "queries": ["dark mode", "settings"],
  "limit": 10
}
```

Search scans at most 10,000 segments per query and can stop at its 200-candidate
limit. `candidateHitCount` counts observed candidates; `candidateCountComplete`
says whether that count is complete. `omittedHits` is exact only when complete,
otherwise `null`. `partial: true` means scanning or result limits omitted potential
matches. `partial: false` means every match under the selected track's rules
was returned. No hits do not rule out uncaptioned speech or visual events.

## `read_transcript`

Read captions overlapping a range:

```json
{
  "investigationRef": "urma:investigation:0123456789abcdef0123456789abcdef",
  "startMs": 10000,
  "endMs": 20000
}
```

- `startMs`, `endMs` (required): range to read.
- `trackRef`: optional caption track.
- `cursor`: returned `nextCursor` for the same investigation, range, and track.

Returns `requestedRange`, `returnedRange`, the selected `track`, and timestamped
`segments`. Cues retain their full timestamps, so `returnedRange` can extend
outside the requested range. Pages contain at most 200 segments or 16,000 caption
characters. When `partial` is true and `nextCursor` is present, repeat the same
arguments with that cursor, including any selected `trackRef`:

```json
{
  "investigationRef": "urma:investigation:0123456789abcdef0123456789abcdef",
  "startMs": 10000,
  "endMs": 20000,
  "cursor": "<nextCursor>"
}
```

## `get_overview`

Browse a visual overview of the video or a range:

```json
{
  "investigationRef": "urma:investigation:0123456789abcdef0123456789abcdef",
  "startMs": 10000,
  "endMs": 30000
}
```

- `startMs`: default `0`.
- `endMs`: default video duration; omit both bounds for the whole video.
- `rulers`: default `false`; add percentage axes outside each image.

Requests 12 distributed sample points; short intervals can yield fewer distinct
samples. Returns a panel resource, `cells` with sample times and provenance,
`requestedInterval`, and `observedCoverage` with sample times and spacing.
Overview times are nominal. Use them to locate moments for frame requests.
`observedCoverage` is `sample-points-only`, with `continuous: false`.

`sampling.sampleReuse.relation` is `not-scoped` for a whole-video overview or
`no-prior-overview` when no comparable overview has been returned. Otherwise,
`same-samples` means the samples match, `different-subset` means another subset
of the same underlying samples, and `new-decoded-samples` means newly decoded samples.
`reusedUnderlyingSamples` concerns the actual samples; reusing downloaded media
alone does not mean an overview returned the same images.

## `get_frames`

Retrieve selected images, or ask Urma to choose candidate times:

```json
{
  "investigationRef": "urma:investigation:0123456789abcdef0123456789abcdef",
  "request": { "kind": "points", "timesMs": [10000, 11000] },
  "presentation": "panel"
}
```

For a new call, provide `request` with one of these `kind` values:

| Kind | Parameters and behavior |
| --- | --- |
| `points` | `timesMs`: 1–12 unique timestamps; preserves request order. |
| `burst` | `startMs`, `endMs`, `count`: 2–12 evenly spaced samples in time order. |
| `cadence` | `startMs`, `endMs`, positive integer `cadenceMs`; paged fixed intervals. |
| `refine` | Required `budget`: 1–12; optional bounds default to the whole video; `basis`: `visual` (default) or `exact`. |
| `discover` | Required `budget`: 1–12; optional bounds default to the whole video; [discovery options](#discovery) below. |

Optional top-level arguments:

- `presentation`: `individual` (default) or `panel`.
- `crop`: `{x, y, w, h}` percentages of the individual displayed source frame.
- `rulers`, `diffHints`, `deduplicate`: booleans, each defaulting to `false`.
- `pageSize`: cadence targets per page, 1–12 and no larger than the server limit.
- `maxTargets`: positive integer cadence schedule limit, bounded by the server limit.
- `cursor`: cadence continuation; use instead of `request`.

Urma selects the first decodable presentation frame at or after the requested
time. `atMs`, `timestampMs`, and `requestedAtMs` are requested times, not measured
decoder timestamps. Different requests can select the same frame, including in
variable-frame-rate videos. New extractions include `selectedFrame` when FFmpeg
provides reliable decoded timing: `presentationTimeMs` is the selected frame's
source time (possibly fractional), while `pts` and `timeBase` retain the decoder
timestamp relative to the transport input's container origin. `timeline: "source"`
describes `presentationTimeMs`. Equal JPEG hashes can still have different PTS.
Older cached frames or missing timestamp records omit `selectedFrame`; requested
times never substitute for measured timing. Cadence service timing is `measured`
when available and `unavailable` otherwise.
Acquisition can need a reusable video copy; selected
HLS sources support targeted sections. Neither path guarantees fixed latency.

Individual results contain frame resources. Panels are derived JPEGs with labels
and links to unannotated canonical frames. Explicit panels preserve request order
and require every requested frame to succeed.

### Cadence and continuation

Targets are `startMs + i * cadenceMs`, for zero-based `i`, while earlier than
`endMs`. The server defaults to 12 targets per page and 120 per schedule, and
checks the total before acquiring frames. Smaller caller limits are allowed.
Changing page size does not resample the remaining schedule.

```json
{
  "investigationRef": "urma:investigation:0123456789abcdef0123456789abcdef",
  "request": { "kind": "cadence", "startMs": 0, "endMs": 30000, "cadenceMs": 1000 },
  "pageSize": 12
}
```

Each page includes schedule indexes, slots, counts, `scheduleComplete`, and
`nextCursor`. Slot statuses are `success`, `error` (with `code`, `retryable`,
`detail`), or `unfinished` (work not completed in that page). Only an all-success
page gets a panel. Continuation advances past successes and terminal errors,
then resumes at the first unfinished slot. It does not retry error slots, even
when `retryable` is true. To retry failed timestamps, use a new explicit point
request after checking the error details.
To continue, replace `<nextCursor>` with the returned value:

```json
{
  "investigationRef": "urma:investigation:0123456789abcdef0123456789abcdef",
  "cursor": "<nextCursor>"
}
```

Omit `request`; repeat `presentation: "panel"` if wanted. Cursors bind the
investigation, snapshot, and schedule to the running process. After a server
restart, begin again with the original cadence request.

### Refinement

`refine` repeatedly splits the largest remaining gap at its midpoint, rounded
down, breaking ties by earlier start. `exact` uses all returned exact-frame
observations, including frames retrieved through refinement or discovery.
`visual` additionally includes overview points. Cached or unreturned work does
not count. Selection compares timestamps across all crop scopes: changing the
crop does not make an observed time eligible again. Crop provenance remains in
state; use explicit point requests to resample a time or inspect another crop.
Selections are returned in selection order, without reusing observed timestamps.
Concurrent calls in one server reserve distinct times; failures release them.
Refinement advances history and is not idempotent.

`refinement` reports `selectedTimesMs`, `basis`, `budget`, `exhausted`, and
`policy: "largest-gap-midpoint-v1"`.
`exhausted` means every integer millisecond in the range is already observed
under the chosen basis.
Its `remainingGaps` reflects investigation history after the call, with
`scope: "investigation"`, the requested `interval`, and up to five `largestGaps`.
`timestampBasis` is `nominal-and-requested` for `visual` or `requested` for `exact`.
Fewer frames,
or an empty `frames` array with no panel, can mean the range is exhausted or
remaining timestamps are reserved by another call. Distinct request times do
not establish distinct scenes.

### Discovery

`discover` finds visual changes in the requested range and returns frames for up
to `budget` of them. It analyzes the full displayed frame; `crop` affects the
returned images, not the analysis.

| Option | Default | Accepted values |
| --- | ---: | --- |
| `minRegionRatio` | 0.0002 | Above 0, at most 1. Smallest connected changed region that counts, as a fraction of the frame. |
| `excludeRegions` | none | Up to 8 `{x, y, w, h}` rectangles, in `crop` coordinates, to ignore. |
| `maxFrames` | 240 | 4–240 analysis frames. |
| `keyframeAssist` | `false` | Boolean. Sample keyframes instead of comparing every frame. |

The 0.3.x options `maxScanMs`, `sceneThreshold`, and `minChangedRatio` are rejected.

By default, Urma compares every frame with the first frame of the current still
period: a state that holds for at least 100 ms within the `survey.stillNoise`
tolerance. Moving content, such as animation, video playback, or scrolling, has
no still period. It is reported in `survey.busyIntervals` (the five longest) and
`survey.busyMs`, and changes inside it are not localized. Discover a narrower
range or request frames there. Very small or low-quality changes can be missed,
and very low-quality encodes can report changes that are only compression noise.

`survey.fallbackReason` is set when Urma samples the range instead:

| `fallbackReason` | Cause | What to try |
| --- | --- | --- |
| `many-changes` | More changes than `maxFrames` can cover. | Narrow the range or add `excludeRegions`. |
| `mostly-changing` | More than half of the range is moving. | Narrow the range or add `excludeRegions`. |
| `range-too-long` | Comparing every frame would take too long, so keyframes spread over the range are sampled. | Narrow the range. |
| `keyframes-requested` | `keyframeAssist` was set. | Omit it. |

A sampled survey can miss a change that appears and reverts between samples.
Its candidates are the largest change in each equal part of the range, so the frames
cover all of it. `changeTimesMs` then lists only those candidates; one with
`exactFrame: false` changed somewhere between two samples.
`survey.largestGapMs` is the longest span without a sample.

How long a range can be depends on the computer, the resolution, and the content;
a scan takes up to 40 seconds. On a 12-thread desktop, 20 minutes of 1080p at 30
frames per second took about 20 seconds. For every change in a longer video, scan
it in consecutive ranges.

Otherwise candidates are ranked by how much of the frame changed. They are returned in
time order. `candidateCount` and `omittedCandidateCount` show what the budget left
out. When every frame was compared, `changeTimesMs` lists the time of every change
found, so any of them can be requested with `points`.

#### Edited and camera footage

Moving content has no still states to compare. When the every-frame pass finds
two or more cuts in it, spaced at least a second apart on average, `selection`
is `shots` instead of `changes`. `shots.startsMs` lists where each shot begins,
including the first (up to 500 of `shots.count`), and the returned frames are
at `shots.frameTimesMs`: the middle of each shot. With more shots than the budget,
each equal part of the range shows its longest shot. With frames to spare, long
shots get more than one, so their progress shows. `candidates` is empty. A cut
is a large jump from the frame before, three times the recent average, so camera
motion does not count. Fades and dissolves may not be found.

Each candidate reports:

- `observedPresentationTimeMs`: the first analyzed frame showing the change.
- `comparedFromPresentationTimeMs`: the earlier frame it was compared with.
- `exactFrame`: `true` means the change first appears at the observed frame;
  `false` means it happened somewhere between the two times.
- `changedPixelRatio` and `largestRegion`, with a padded `suggestedCrop`. Request
  `diffHints` for every region.

`decodedAnalysisFrames` counts the analysis frames used. Returned JPEGs follow
ordinary frame selection and can include `selectedFrame`;
`provenance.selectedFramePtsAvailable` is true only when all of them do.

Use `excludeRegions` for areas that change constantly, such as a webcam overlay,
clock, or game HUD. The result lists them in `excludedRegions`. Returned images
are not masked, but changes inside an excluded region cannot be found. If most changes touch one small area,
`survey.suggestedExcludeRegion` proposes it; Urma never excludes it on its own.

Streamed (HLS) sources cover at most 60 seconds per call unless the range is
already cached. A longer range fails with `INVALID_SOURCE` before downloading.

Analysis frames are not presented evidence. An empty `frames` array means no
candidate was found, not that nothing happened.

### Crops, rulers, change hints, and grouping

Crops use displayed-source percentages after rotation and sample-aspect-ratio
correction: `x`, `y` are nonnegative, `w`, `h` are positive, and `x+w`, `y+h`
cannot exceed 100. Extra fields and nonfinite values are rejected. Crops operate
before preview scaling; bounds round outward and remain inside the displayed
frame, limited to 32,768 pixels per side and 64 megapixels. Remote resolution
is the selected evidence rendition, which can be below the provider's maximum.

The same crop applies to all targets. Cadence continuations can omit it or repeat
it unchanged; a different crop needs a new schedule. Results retain requested
percentages, source dimensions, integer pixel bounds, and crop provenance.
Rulers sit outside image content and label source coordinates, including crops;
canonical frame resources remain unannotated. Individual ruler previews are
1,360 × 832 pixels; ruler panels are at most 1,600 × 876 pixels.

`diffHints` compares adjacent successful frames in request order, including
reverse-time requests; cadence comparisons stay within the current page. It
returns up to 16 regions in full-frame percentage coordinates, each with a padded
`suggestedCrop`, and reports what was omitted. A pixel counts as changed when any
RGB channel differs by at least 12. `changedPixelRatio` is relative to the whole
analyzed area (`sourceCrop`), and `density` to the region's box. Frames that
cannot be compared return an unavailable result with a reason. Encoding and
scaling can enlarge, merge, or miss changes.

`deduplicate` groups near-identical images for presentation only. Every
observation, timestamp, frame resource, crop, and sampling gap remains. Frames
group only when each matches every other member. Small images may differ by a
uniform offset of at most two levels per color channel; larger images must match
exactly, which is reported as `fullResolutionVerification`. Local differences
keep frames separate. A uniform brightness shift can still matter, so
a group does not mean the frames are semantically equal.

`deduplication` reports counts and groups with representative and member
indexes, requested times, resource links, and panel mappings. Member indexes are
zero-based request positions, while panel `cells[].index` is one-based. Cadence
indexes remain schedule indexes; `panelIndex` is a one-based tile index, or
`null` without a panel. Group metadata can outweigh the image savings.

## Resources and evidence semantics

Every tool returns `stateResource`. Artifact and state resource URI forms are:

```text
Artifact: urma://investigation/<investigationId>/artifact/<artifactHash>
State:    urma://investigation/<investigationId>/state
```

Artifacts are readable only after being returned to that investigation. A cache
hit or guessed hash does not grant access. Reads return validated saved bytes;
missing or corrupt content fails instead of triggering reacquisition. Reopening
resources adds no observations. State records the source/snapshot, calls,
network usage, cache summaries, returned captions/images, and sampling gaps.

`samplingGaps` lists up to five largest gaps, considering interval edges, in
decreasing duration with earlier ties first. Only samples returned in the
response count. Overview times are `nominal`; frame times are `requested`.
Explicit points use the whole-video interval; bursts use their requested range;
cadence pages use the full schedule but only that page's successful slots.
A page with no successes leaves the whole schedule interval as a gap.
Refinement additionally reports investigation-wide gaps. Discovery reports its
analysis coverage separately in `discovery.survey`.
None of these reports establishes continuous visual coverage.

## Limits and errors

[Configurable acquisition and schedule limits](../README.md#acquisition-limits)
bound media work. Inline image responses are limited to 8 MiB and resource reads
to 32 MiB; oversized state resources fail rather than returning truncated JSON.
Discovery has a 40-second deadline, and embedded captions and other visual
analysis 15 seconds, or the smaller media timeout. Long inputs can still require substantial decoding or demuxing.

Visual analysis runs at most two jobs at a time and accepts input frames up to
35,651,584 pixels (8192 × 4352). An analysis error or cancellation before presentation records
no new observations. These limits do not cap total process memory.

Tool execution failures return `isError: true` with a JSON text object containing
`code`, `retryable`, and `detail`. Cadence pages can return mixed slot outcomes.
Common codes include `LOCAL_SOURCE_DISABLED`, `LOCAL_PATH_OUTSIDE_ROOT`,
`CAPTIONS_UNAVAILABLE`, `SOURCE_UNAVAILABLE`, and `OUTPUT_LIMIT_EXCEEDED`.
Read the detail and retryability before retrying. For installation or connection
problems, see [troubleshooting](../README.md#updates-and-troubleshooting).
