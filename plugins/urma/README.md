# Urma plugin for Claude Code

Adds the [Urma](https://github.com/sajidurdev/urma) MCP server and a skill for
inspecting videos with captions, transcript search, and timestamped frames.

```text
/plugin marketplace add sajidurdev/urma
/plugin install urma@urma
```

Urma needs a one-time setup that downloads FFmpeg and yt-dlp:

```sh
npx -y urma-mcp@latest setup --no-register
```

Then reconnect the server with `/mcp`. Requirements and configuration are in
the [main README](https://github.com/sajidurdev/urma#quick-start).
