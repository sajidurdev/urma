# Urma

<div align="center">
  <img src="https://raw.githubusercontent.com/sajidurdev/urma/main/assets/urma-banner.png" alt="Urma" width="100%" />
  <br /><br />
  <strong>Let your AI agent look inside videos.</strong>
  <br /><br />
  <a href="#install">Install</a>&nbsp;&nbsp;
  <a href="#use-it">Use it</a>&nbsp;&nbsp;
  <a href="#local-videos">Local videos</a>&nbsp;&nbsp;
  <a href="#what-works">What works</a>&nbsp;&nbsp;
  <a href="#help">Help</a>
</div>

Urma gives your AI app the captions and pictures from a video, each with its time.
Your AI app reads them and answers your question. It works with public video links
and with videos on your computer.

Urma is an [MCP](https://modelcontextprotocol.io) server that runs on your computer.

## Install

You need [Node.js](https://nodejs.org) 22.16 or later in version 22, or any version
24 or 26.

Run this in a terminal, with your AI app's name at the end:

```sh
npx -y urma-mcp@latest setup codex
```

Use `claude-code`, `claude-desktop`, `codex`, `cursor`, `vscode`, `gemini-cli` or
`windsurf`. For other apps, leave the name out: Urma is installed, and setup lists the
apps it found.

The first time, setup downloads about 200 MB and takes a minute or two. When it is
done, restart your AI app.

Or ask your AI agent to do it:

> Install Urma for yourself with `npx -y urma-mcp@latest setup` and your app's name.

Setup changes only the apps you name. To add another app, run it again with that name.
You can also [connect an app by hand](https://github.com/sajidurdev/urma/blob/main/docs/SETUP.md#connect-an-app-by-hand).

## Use it

Give your AI app a video and ask a question:

> In this video, find where the presenter talks about dark mode. Does the
> screen show it turned on afterward? Give me the times. https://…

For a video on your computer, give its full path instead of a link.

Your AI app picks the right tool by itself:

| Tool | What it does |
| --- | --- |
| `inspect_video` | Opens a video. Always comes first. |
| `search_transcript` | Finds words in the captions. |
| `read_transcript` | Reads the captions. |
| `get_overview` | Shows 12 pictures from across the video. |
| `get_frames` | Shows pictures at chosen times, or finds what changes on screen. |

The [tool reference](https://github.com/sajidurdev/urma/blob/main/docs/TOOLS.md)
explains each one.

## Local videos

Once Urma is installed, your AI app can open any video on your computer that you can
open yourself. There is nothing to set up.

- Your videos are read where they are. They are never copied or changed.
- Only video and audio files are opened. Photos, documents and other files are refused.
- Captions are read from the video, or from a `.vtt` or `.srt` file with the same name
  next to it.

Pictures and captions go to your AI app, which may send them to its AI service.

You can [allow only some folders, or turn local videos off](https://github.com/sajidurdev/urma/blob/main/docs/SETUP.md#limit-local-videos).

## What works

**Computers:** Windows 10 (22H2) or later, macOS, and Linux with glibc, on x64 or
arm64. Urma needs 1 GB of free space.

**AI apps:** any app that can start an MCP server on your computer. To look at
pictures, its AI model must be able to see images. ChatGPT on the web cannot start
local servers, so it cannot use Urma.

**Links:** public pages with one video. Urma is tested with videos from X (Twitter),
Facebook Reels, Instagram Reels, Loom, Streamable and Mux. YouTube and many other sites
can work too, but a site can change and stop working.

**Not supported:**

- Live streams, playlists, and videos that are private, paid, protected or need a login.
- Speech without captions. Urma reads captions that already exist and does not turn
  sound into text.
- Text recognition. Urma sends pictures, and your AI app reads what is in them.

Pictures are samples, so something very short can be missed between them.

## Help

| Problem | What to do |
| --- | --- |
| Your AI app does not show Urma | Restart the app. If that does not help, run setup again with its name. |
| Urma says it needs a one-time setup | Run the setup command, then restart the app. |
| The app cannot start `npx` | [Use full paths](https://github.com/sajidurdev/urma/blob/main/docs/SETUP.md#if-an-app-cannot-start-npx). |
| You want the newest version | Run setup again, then restart the app. |
| Something is broken | Run setup again. It repairs Urma when needed. |

Still stuck? [Check your installation](https://github.com/sajidurdev/urma/blob/main/docs/SETUP.md#check-or-repair)
or [report a bug](https://github.com/sajidurdev/urma/issues/new?template=bug-report.md).

## More

- [Setup and settings](https://github.com/sajidurdev/urma/blob/main/docs/SETUP.md)
- [Tool reference](https://github.com/sajidurdev/urma/blob/main/docs/TOOLS.md)
- [Changelog](https://github.com/sajidurdev/urma/blob/main/CHANGELOG.md)
- [Security](https://github.com/sajidurdev/urma/blob/main/.github/SECURITY.md)
- [Contributing](https://github.com/sajidurdev/urma/blob/main/.github/CONTRIBUTING.md)

## License

[Apache License 2.0](https://github.com/sajidurdev/urma/blob/main/LICENSE). The tools
that setup downloads have their own licenses, kept in the installed `licenses/` folder.
Urma's license gives you no rights to the videos or captions you open with it.
