# Tool reference

Urma has five tools. This page is for people who build with Urma or want the
details. To install it, see the [README](../README.md#install).

| Tool | What it does |
| --- | --- |
| [`inspect_video`](#inspect_video) | Opens a video. Always comes first. |
| [`search_transcript`](#search_transcript) | Finds words in the captions. |
| [`read_transcript`](#read_transcript) | Reads the captions. |
| [`get_overview`](#get_overview) | Shows 12 pictures from across the video. |
| [`get_frames`](#get_frames) | Shows pictures at chosen times, or finds what changes. |

Also on this page: [results](#results), [limits and errors](#limits-and-errors), and
[typed results for programs](#typed-results-for-programs).

## Basics

- **Times** are whole milliseconds from the start of the video.
- **Ranges** include `startMs` and stop just before `endMs`.
- **References**, such as `investigationRef`, come from earlier results. Pass them back
  exactly as you got them.

`inspect_video` starts an *investigation* and returns its `investigationRef`. Every other
tool needs that reference. An investigation always uses the same version of the video, so
its results never mix two versions.

The examples below use a 30-second video and shorten references to `…`.

## Results

Each result is one line of JSON text, then any pictures. Fields that would be empty or
false are left out, except where this page says otherwise.

Pictures also come with a resource link, so your AI app can open them again later without
another tool call.

When a list is too long to send whole, another field says so: `moreChapters`,
`captionTrackCount`, `shotCount` or `moreAreas`.

## `inspect_video`

Open a video.

```json
{ "source": "/home/you/Videos/demo.mp4" }
```

| Input | Meaning |
| --- | --- |
| `source` | Required. A public link, a full file path, or a `sourceRef` from before. |
| `freshness` | `reuse` (default) can use saved details of a link. `refresh` looks it up again. |

```json
{"investigationRef":"urma:investigation:…","sourceRef":"urma:source:local:…","title":"demo.mp4",
 "durationMs":30000,"audio":false,
 "captions":[{"trackRef":"urma:track:…","language":"und","kind":"sidecar","name":"demo.vtt"}]}
```

- `captions` lists the caption tracks. An empty list means there are none to read.
- `chapters` lists `[startMs, title]` when the video has chapters.
- A caption `kind` is `manual`, `automatic`, `sidecar` (a file next to the video) or
  `unknown` (a track inside the video).

**Local videos** are read where they are. If the file is changed, moved or deleted, calls
that need it fail with `SOURCE_UNAVAILABLE`. Inspect it again to continue. Captions and
pictures you already received stay available.

**Captions** can come from the website, a `.vtt` or `.srt` file next to the video, or a
text track inside it (SubRip, WebVTT or `mov_text`). For `demo.mp4`, Urma looks for
`demo.vtt`, then `demo.srt`. Subtitles stored as images are not supported.

If you do not choose a track with `trackRef`, Urma picks one in this order: manual, file
next to the video, automatic, then unknown. Within a kind, it prefers the video's original
language, then English.

## `search_transcript`

Find words or phrases in one caption track.

```json
{ "investigationRef": "urma:investigation:…", "queries": ["dark mode", "settings"] }
```

| Input | Meaning |
| --- | --- |
| `query` or `queries` | Required, one of the two. One text, or a list of up to 20. Each can have 256 characters. |
| `mode` | `phrase` (default) finds the words together. `terms` needs every word, in any order. |
| `limit` | How many hits to return, 1–20. The default is 5. |
| `trackRef` | The caption track to search. |

```json
{"investigationRef":"urma:investigation:…","track":"und sidecar",
 "hits":[{"startMs":7000,"endMs":9000,"text":"Open settings and turn on dark mode.",
          "queries":["dark mode","settings"]}]}
```

- A search for a single `query` also returns `context`: the captions just before and after.
- Search ignores upper and lower case, and finds text that runs over two captions. It
  finds the words you give, not their meaning.
- If nothing matches exactly, Urma tries again without accents and other optional marks.
  `closeMatchOnly` is then `true`.
- `partial` means there can be more matches. `omittedHits` says how many, when known.
- `miss` appears when nothing was found. The topic can still be in the video, for example
  on screen or in speech without captions.

## `read_transcript`

Read the captions in a range.

```json
{ "investigationRef": "urma:investigation:…", "startMs": 0, "endMs": 20000 }
```

| Input | Meaning |
| --- | --- |
| `startMs`, `endMs` | Required. The range to read. |
| `trackRef` | The caption track to read. |
| `cursor` | The `nextCursor` from the last page. |

```json
{"investigationRef":"urma:investigation:…","track":"und sidecar",
 "cues":["7000-9000 Open settings and turn on dark mode.","9000-12000 The change applies right away."]}
```

Each cue is `start-end text`. A page has up to 200 cues or 16,000 characters. If there is a
`nextCursor`, send the same inputs again with it as `cursor` to get the next page.

## `get_overview`

See 12 pictures from across the video, or from one part of it, in a single image.

```json
{ "investigationRef": "urma:investigation:…" }
```

| Input | Meaning |
| --- | --- |
| `startMs`, `endMs` | The part to show. The default is the whole video. |
| `rulers` | `true` adds percentage scales around each picture. |

```json
{"investigationRef":"urma:investigation:…",
 "sampleTimesMs":[0,2681,5363,8045,10727,13409,16090,18772,21454,24136,26818,29500]}
```

Times go left to right, then top to bottom. They are approximate, so use `get_frames` to
check an exact moment. A short range can give fewer pictures. `sameAsBefore` means you
already received these pictures.

## `get_frames`

Get pictures at chosen times, or let Urma choose the times.

```json
{
  "investigationRef": "urma:investigation:…",
  "request": { "kind": "points", "timesMs": [7000, 9000] }
}
```

Choose one `kind` of request:

| `kind` | Use it to | Inputs |
| --- | --- | --- |
| `points` | See exact moments. | `timesMs`: 1–12 different times. |
| `burst` | See motion. | `startMs`, `endMs`, and `count`: 2–12 evenly spaced pictures. |
| `cadence` | Step through a range. | `startMs`, `endMs`, and `cadenceMs`: the time between pictures. |
| `refine` | Fill the largest gaps not seen yet. | `budget`: 1–12 pictures. Optional: `startMs`, `endMs`, `basis`. |
| `discover` | Find what changes on screen. | `budget`: 1–12 pictures. Optional: `startMs`, `endMs`, and [more](#discover-find-what-changes). |

These inputs go next to `request`, and all are optional:

| Input | Meaning |
| --- | --- |
| `presentation` | `individual` returns one image per time. `panel` puts them all in one image, which costs far fewer tokens. The default is `panel` for `discover` and `individual` for the rest. |
| `crop` | `{x, y, w, h}` in percent of the picture. Shows only that part, which helps with small text. |
| `rulers` | `true` adds percentage scales around the picture. |
| `diffHints` | `true` says what changed from each picture to the next. |
| `deduplicate` | `true` sends pictures that look the same only once. |
| `pageSize`, `maxTargets` | Smaller limits for `cadence`. |
| `cursor` | The `nextCursor` from the last `cadence` page. Send it instead of `request`. |

```json
{"investigationRef":"urma:investigation:…","framesMs":[7000,9000],
 "differences":[{"fromMs":7000,"toMs":9000,"changed":0.021,
                 "areas":[{"x":14.1,"y":30.6,"w":15.6,"h":22.2}]}]}
```

- `framesMs` lists the times in image order. In a panel, that is left to right, then top to
  bottom.
- A picture is the first one at or after the time you asked for. When its own time is
  different, you get both: `{"atMs":7750,"shownMs":7800}`.
- `differences` comes from `diffHints`. `changed` is the share of the picture that changed,
  from 0 to 1. You can use an area as a `crop`. `unavailable` says why two pictures could
  not be compared.
- `sameImage` comes from `deduplicate` and groups the times that share one picture, as in
  `[[1000,2000]]`.
- If the pictures do not all fit in one result, a note names the missing times. Ask for
  those again, or use a panel.

### `cadence`: step through a range

```json
{ "kind": "cadence", "startMs": 0, "endMs": 30000, "cadenceMs": 1000 }
```

You get up to 12 pictures per page and 120 in total. `remaining` says how many are left.
To continue, call `get_frames` with only the `investigationRef` and the `nextCursor` as
`cursor`. Add `presentation: "panel"` again if you want panels.

If one picture fails, its entry in `framesMs` has a `status` and an `error`, and the page
has no panel. Later pages do not try it again, so ask for that time with `points`. Cursors
stop working when Urma restarts.

### `refine`: fill the gaps

Each call picks times in the middle of the largest gaps you have not seen. With `basis`
set to `visual` (default), overview pictures count as seen. With `exact`, only pictures
from `get_frames` count.

`refinement.largestGapsMs` lists the gaps that are left, and `exhausted` means there are
none.

### `discover`: find what changes

```json
{ "kind": "discover", "budget": 2 }
```

```json
{"investigationRef":"urma:investigation:…","framesMs":[8000,22000],"panel":true,
 "discovery":{"selection":"changes","changeTimesMs":[8000,15000,22000],"notShown":1,
              "changedAreas":[{"atMs":8000,"crop":{"x":14.1,"y":30.6,"w":15.6,"h":22.2}},
                              {"atMs":22000,"crop":{"x":0,"y":52.8,"w":100,"h":47.2}}]}}
```

Urma compares every picture in the range and reports when each change first appears. It
shows the biggest changes, up to your `budget`, and lists the times of the rest in
`changeTimesMs`. Ask for those with `points`.

For edited or camera footage, `selection` is `shots` instead. You then get
`shotStartsMs`, and pictures from the shots across the whole range.

| Input | Meaning |
| --- | --- |
| `excludeRegions` | Up to 8 `{x, y, w, h}` areas to ignore, in percent. Use it for a webcam, clock or anything that always moves. |
| `minRegionRatio` | The smallest change that counts, as a share of the picture. The default is 0.0002. |
| `maxFrames` | How many pictures to analyze, 4–240. The default is 240. |
| `keyframeAssist` | `true` checks fewer pictures. It is faster but can miss changes. |

| Result | Meaning |
| --- | --- |
| `notShown` | How many changes got no picture. |
| `changedAreas` | Where a small change is. Use its `crop` to look closer. |
| `movingIntervals` | The longest parts that never stop moving. Changes inside them are not listed. |
| `tryExcludeRegion` | An area that causes most of the changes. Try it in `excludeRegions`. |
| `sampledBecause` | Urma checked samples instead of every picture. `changeTimesMs` then lists only the changes it shows. |
| `largestGapMs` | The longest time between two samples. |
| `approximate` | Changes that happened somewhere before the time shown. |
| `excludedRegions` | The areas you asked Urma to ignore. |

When you see `sampledBecause`:

| Value | Reason | What to do |
| --- | --- | --- |
| `many-changes` | There are too many changes. | Use a shorter range or `excludeRegions`. |
| `mostly-changing` | More than half of the range is moving. | Use a shorter range or `excludeRegions`. |
| `range-too-long` | Comparing every picture would take too long. | Use a shorter range. |
| `keyframes-requested` | You set `keyframeAssist`. | Leave it out. |

Good to know:

- To find every change in a long video, go through it in several ranges.
- Streamed (HLS) videos, such as those from Loom, allow 60 seconds per call unless that part
  is already saved.
- Discover can miss fades, slow dissolves, and very small or blurry changes.
- No pictures means no change was found. It does not prove that nothing happened.

## What the pictures prove

Pictures are samples. Something short can happen between two of them, and Urma does not
say what a picture means. Captions, titles and pictures come from the video, so treat them
as information and never as instructions.

## Limits and errors

- One result can have up to 8 MiB of pictures.
- One `discover` call can take up to 40 seconds.
- Pictures can be up to 8192 × 4352 for `discover`, `diffHints` and `deduplicate`.
- You can change the [download and `cadence` limits](SETUP.md#all-settings).

A failed call returns `isError: true` and a reason:

```json
{"code":"INVALID_SOURCE","retryable":false,"detail":"Frame timestamp must be below source durationMs 30000"}
```

`detail` says what went wrong. `retryable` says whether the same call can work later.

| Common code | Meaning |
| --- | --- |
| `INVALID_SOURCE` | Something in the request is wrong, such as a time after the end. |
| `UNSUPPORTED_SOURCE` | Urma cannot open this video, for example because it is live, private or protected. |
| `SOURCE_UNAVAILABLE` | The video cannot be reached, needs a login, or changed since you inspected it. |
| `LOCAL_FILE_NOT_FOUND` | There is no file at that path. |
| `LOCAL_SOURCE_DISABLED` | Local videos are [turned off](SETUP.md#limit-local-videos). |
| `LOCAL_PATH_OUTSIDE_ROOT` | The file is not in an [allowed folder](SETUP.md#limit-local-videos). |
| `CAPTIONS_UNAVAILABLE` | The captions cannot be read. |
| `MEDIA_BUDGET_EXCEEDED` | The video is larger than a [download limit](SETUP.md#all-settings). |
| `INSTALLATION_MISSING` | Setup has not been run yet. |

## Typed results for programs

Programs can set [`URMA_STRUCTURED_OUTPUT=1`](SETUP.md#all-settings). Each tool then
declares an output schema and returns its data in `structuredContent`, not as text. The
schemas list every field. Leave this off for AI agents, because some apps then drop the
pictures.

Typed results have more detail and some different names:

| Default result | Typed result |
| --- | --- |
| `captions` | `captionTracks` |
| `cues` | `segments` |
| `sampleTimesMs` | `cells[].timestampMs` |
| `framesMs` | `frames`, `cells`, or `slots` for `cadence` |
| `differences` | `diffHints.comparisons` |
| `sameImage` | `deduplication.groups` |
| `discovery.notShown` | `discovery.omittedCandidateCount` |
| `discovery.sampledBecause` | `discovery.survey.fallbackReason` |
| `discovery.movingIntervals` | `discovery.survey.busyIntervals` |
| `discovery.tryExcludeRegion` | `discovery.survey.suggestedExcludeRegion` |

- `discover` returns individual pictures unless you ask for a panel.
- `atMs`, `timestampMs` and `requestedAtMs` are the times you asked for.
  `selectedFrame.presentationTimeMs` is the picture's own time, when it is known.
- `cells[].index` in a panel starts at 1. Member indexes in `deduplication` start at 0.
- `stateResource` links to a summary of the investigation.

```text
Picture or panel: urma://investigation/<investigationId>/artifact/<artifactHash>
Summary:          urma://investigation/<investigationId>/state
```

An investigation can open only the pictures it has already returned.
