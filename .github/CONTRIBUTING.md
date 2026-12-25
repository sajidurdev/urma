# Contributing

Bug fixes, tests, clearer docs and improvements to
[what Urma supports](../README.md#what-works) are welcome. For security problems, use the
[private form](SECURITY.md#report-a-vulnerability).

## Get started

You need:

- Node.js 24, as in [`.node-version`](../.node-version).
- The pnpm version named in [`package.json`](../package.json).
- `ffmpeg` (with `libx264`), `ffprobe` and `yt-dlp` on your `PATH`. To use other copies,
  set `URMA_FFMPEG`, `URMA_FFPROBE` and `URMA_YTDLP`.

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` checks the types and runs all tests. To run one part, use `pnpm test:unit` or
`pnpm test:integration`. If you change the package, CI or release files, also run:

```sh
node scripts/validate-metadata.mjs
node --test scripts/tests/*.test.mjs
```

## How Urma works

![An AI app talks to Urma's MCP server. The evidence service resolves sources, gets media and captions, and saves results. All web traffic goes through the Safe Proxy.](https://raw.githubusercontent.com/sajidurdev/urma/main/assets/urma-architecture.png)

1. `inspect_video` opens a file or link and ties the investigation to that version of the
   video.
2. Other tools use saved results when they can. If not, Urma reads the local file in place,
   or downloads what it needs through the Safe Proxy.
3. Details are saved in SQLite. Pictures and captions are saved as files named by their hash.
4. The result goes back to the AI app, which decides what it means.

## Make a change

- Keep each change small, and follow the code around it.
- Add tests in [`tests/unit`](../tests/unit) or [`tests/integration`](../tests/integration)
  that check what a user would notice, including failures.
- Tool inputs, results, settings and limits are used by other programs. When you change one,
  update its schema, tests and docs together.
- Add what users will notice to the [changelog](../CHANGELOG.md).

### Docs

Use plain words and short sentences. Say "AI app" for the program, and "picture" for what a
person sees. Keep each subject in one place:

| Page | Subject |
| --- | --- |
| [README](../README.md) | Install and use Urma. |
| [Setup and settings](../docs/SETUP.md) | Other ways to connect, settings and repair. |
| [Tool reference](../docs/TOOLS.md) | Tool inputs, results and errors. |
| [Security](SECURITY.md) | What Urma protects and what it does not. |

Try the commands and links you change.

## Rules the code must keep

**Accurate results**

- An investigation always uses one version of a video. Never replace saved content with
  changed content.
- Keep the time that was asked for and the time of the actual picture apart.
- Count only pictures and captions that were returned as seen. Keep crop positions and gaps.
- Panels, rulers, hints and grouping only change how pictures are shown. The original
  pictures, times and gaps must stay available.
- The same request does not mean the same content. Cache keys must include the video's
  version, and the time and crop where they matter.

**Safety**

- Every file, link and tool must go through the existing [checks](SECURITY.md#trust-boundaries).
- An investigation can open only what it has returned. Knowing a hash or finding something
  in the cache gives no access.
- Reading a saved result must never download it again or count it as seen again.
- Everything needs a limit: downloads, analysis, memory, output and running programs.
- Cancelling must stop programs and remove temporary files. Shared work stops only when
  nobody needs it anymore. Failed work is never saved as a success.

**Updates**

- Keep old saved data and cursors working as documented.
- Install new versions next to the old one, test them, then switch in one step. Starting
  Urma must not need the network.

## Pull requests

Explain the problem, what changes, and how you tested it. For a fix, include the steps that
show the problem. Say so if a check failed or could not run.

[CI](workflows/ci.yml) tests every supported Node.js version. Maintainers choose version
numbers and publish with the [release workflow](workflows/release.yml). When you update a
video tool, make sure its download will stay available.

## License

Contributions use the [Apache License 2.0](../LICENSE). Send only work you have the right
to share, and keep other people's license notices.
