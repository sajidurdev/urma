# Distribution

How Urma reaches users, and drafts for the listings a maintainer submits by
hand. Directory requirements were checked on 2026-11-30 and can change.

## What publishes itself

The [release workflow](../.github/workflows/release.yml) is the only way to
publish. A `stable` run publishes to npm, creates the tag and GitHub release,
then publishes `server.json` to the official MCP Registry as
`io.github.sajidurdev/urma`. The registry step uses GitHub OIDC, needs no
secret, and does nothing if that version is already listed.

The plugin marketplace is this repository: `.claude-plugin/marketplace.json`
and `plugins/urma/`. It is live once those files are on the default branch.

## Release order

The README, plugin, and install buttons all run `npx -y urma-mcp@latest`, which
works as a server command from 0.4.0. Run the `stable` release as soon as the
change is merged. Until npm has 0.4.0, those instructions fail.

Before submitting any listing below, check:

1. <https://registry.modelcontextprotocol.io/v0/servers?search=sajidurdev>
   lists `io.github.sajidurdev/urma`.
2. In a clean Claude Code, `/plugin marketplace add sajidurdev/urma`, then
   `/plugin install urma@urma`, and `/mcp` shows the server connected.

Keep `plugins/urma/.claude-plugin/plugin.json` at the package version.
`node --test scripts/tests/*.test.mjs` fails when they differ.

## GitHub topics

Add under the repository's **About** settings:

`mcp`, `mcp-server`, `model-context-protocol`, `claude`, `claude-code`,
`codex`, `ai-agents`, `video`, `transcript`, `yt-dlp`

## Shared listing text

**Name:** Urma

**Tagline:** Let your AI agent look inside videos.

**One line:** Inspect public and local videos with captions, transcript search,
and timestamped frames.

**Description:**

> Urma is a local MCP server for video inspection. Give your agent a public
> video URL or a local file and it can search existing captions, read the
> surrounding context, browse a visual overview, and pull frames at specific
> timestamps to check what was on screen. It runs on your machine and keeps its
> cache on your filesystem. It does not transcribe audio, and sampled frames are
> not continuous coverage.

**Install:** `npx -y urma-mcp@latest setup`

**Server command:** `npx -y urma-mcp@latest`

**Tools:** `inspect_video`, `search_transcript`, `read_transcript`,
`get_overview`, `get_frames`

**Requirements:** Node.js 22.16+, 24, or 26; Windows, macOS, or glibc Linux on
x64 or arm64; about 1 GiB free.

**License:** Apache-2.0

**Repository:** <https://github.com/sajidurdev/urma>

## Glama

Do this first: the awesome-mcp-servers list requires a Glama listing.

Use **Add Server** on <https://glama.ai/mcp/servers> with the repository URL and
the shared text. Glama's current add and claim steps could not be confirmed from
its public pages.

## punkpeye/awesome-mcp-servers

- Section: **Multimedia Process**, in alphabetical order.
- The pull request must link to the Glama listing.

Title: `Add sajidurdev/urma`

Entry:

```markdown
- [sajidurdev/urma](https://github.com/sajidurdev/urma) [![sajidurdev/urma MCP server](https://glama.ai/mcp/servers/sajidurdev/urma/badges/score.svg)](https://glama.ai/mcp/servers/sajidurdev/urma) 📇 🏠 🍎 🪟 🐧 - Inspect public and local videos with captions, transcript search, and timestamped frames.
```

Body:

> Adds Urma, a local stdio MCP server for video inspection: caption search and
> timestamped frames from public URLs and local files. Apache-2.0, TypeScript,
> runs on macOS, Windows, and Linux.
>
> Glama listing: https://glama.ai/mcp/servers/sajidurdev/urma

Check that the Glama URLs resolve before opening the pull request.

## mcp.so

Submit at <https://mcp.so/submit>: type **MCP Server**, the repository URL, and
name **Urma**. A paid listing is offered; free submissions are reviewed first.

## Anthropic plugin directory

Submit at <https://claude.ai/directory/manage> (**Submit new** → **Plugin
bundle**). Pull requests to `anthropics/claude-plugins-official` are not
monitored. Submission needs a paid Claude plan, a connected GitHub account, and
a public repository.

- Repository: `sajidurdev/urma`
- Plugin path: `plugins/urma`
- Listing text: the shared description, plus "Includes a skill that guides
  Claude from overview to caption search to targeted frames."
- Data handling: the server runs locally and sends nothing to the maintainer.
  It fetches the video URLs the user supplies and can open local videos, which the
  user can limit to chosen folders. Claude receives the captions and
  frames it requests. `setup` downloads FFmpeg and yt-dlp from their upstream
  releases.

Run `claude plugin validate ./plugins/urma` first.

## Smithery

Not ready to draft a submission: Smithery says it is now part of Arcade, and its
current rules for local stdio servers could not be confirmed. Check
<https://smithery.ai> before spending time on it.

## PulseMCP

Closed: <https://www.pulsemcp.com/submit> says it is not accepting new servers
and points publishers to the official MCP Registry, which the release workflow
already covers.
