# Changelog

What changed in each version of `urma-mcp`. Versions before 0.4.0 are on
[GitHub Releases](https://github.com/sajidurdev/urma/releases).

## 0.4.0

Easier to install, better at finding what changes in a video, and much smaller
replies for your agent.

### Before you update

- **Local videos now work without any setup.** Your AI app can ask Urma to open any
  video on your computer. If you already set `URMA_LOCAL_ROOTS`, only those folders are
  allowed, as before. Set it to an empty value to turn local videos off.
- **Replies are now short text with images.** Programs that read `structuredContent`
  need `URMA_STRUCTURED_OUTPUT=1`.
- **`get_frames` discover works differently.** It no longer accepts `maxScanMs`,
  `sceneThreshold` or `minChangedRatio`, and its result has a new shape. Use
  `minRegionRatio` and `excludeRegions` instead. `maxFrames` is now 240 by default.
- **Inspect local videos again.** Urma no longer keeps its own copies of them, and
  removes the old ones, so investigations of local videos from 0.3.1 cannot be continued.
- `setup` prints shorter messages. Scripts should not read paths from them.

### Install

- One command installs Urma and connects your AI app:
  `npx -y urma-mcp@latest setup codex`. Only the apps you name are changed, and an
  existing Urma entry is left as it is.
- If an app starts Urma before setup, Urma's tools explain what to run instead of failing.
- Urma can start when npm cannot be reached.
- Running setup again skips the download when Urma is healthy, and repairs it when it
  is not. Old versions and unfinished downloads are cleaned up.
- Several apps can start Urma at the same time.
- On Windows, setup waits and tries again when another program, such as a virus
  scanner, briefly blocks a file.

### Finding what changes

- Discover compares every frame, so it reports the first frame of a change, even a
  brief one.
- Edited videos are listed shot by shot, with a picture from across the whole range.
- Very long ranges are sampled evenly when there is no time to read every frame.
- The times of changes that did not get a picture are listed too.
- `excludeRegions` ignores parts of the screen that always move, such as a webcam.

### Frames

- Frames are now at the right time in TS, M2TS, FLV, AVI, MPEG, MKV and WebM files.
- HDR videos have normal colors, and stretched videos have the right shape.
- Several frames close together are read in one go, which is faster.
- Clips joined from different sizes or colors no longer fail.
- Labels in overviews are below the pictures, not on top of them.
- When images do not all fit in one reply, the missing ones are named.

### Captions

- Search finds phrases that run over two captions. If there is no exact match, it tries
  again without accents and other optional marks, in any language.
- Rolling captions, such as YouTube's automatic ones, no longer repeat each line.
- More subtitle files can be read, including UTF-16 and loosely written SRT files.

### Local videos

- Videos are read where they are, so large files open right away and take no extra
  space. Urma checks that the file has not changed before and after reading it.
- Photos, documents and other files that are not video or audio are refused.

### Other fixes

- Frames now load from Loom videos whose links need a signed address.
- The server keeps running when a connection to a video site is reset.
- Signed addresses are hidden in more error messages.
- A frame with a missing piece of video now fails instead of leaving a gap.
- A time range outside the video now gets a clear reason.
- When a video is private, for paying members or needs a login, the error says which, and
  what to do next. Paid videos that were missed before are now recognized.

### Known limits

- Discover can miss fades and slow dissolves.
- A video that moves, cuts once and then stays still may return no pictures.
- For streamed (HLS) videos, such as those from Loom, one discover call covers at most
  60 seconds unless that part is already saved.
