# Setup and settings

Most people only need the [install command in the README](../README.md#install). This
page is for everything else.

- [Connect an app by hand](#connect-an-app-by-hand)
- [If an app cannot start npx](#if-an-app-cannot-start-npx)
- [Limit local videos](#limit-local-videos)
- [All settings](#all-settings)
- [Where Urma is installed](#where-urma-is-installed)
- [Update](#update)
- [Check or repair](#check-or-repair)
- [Remove Urma](#remove-urma)

## Connect an app by hand

First install Urma without naming an app:

```sh
npx -y urma-mcp@latest setup
```

Then add Urma to your app's MCP settings. Most apps use this JSON:

```json
{
  "mcpServers": {
    "urma": {
      "command": "npx",
      "args": ["-y", "--prefer-offline", "urma-mcp@latest"]
    }
  }
}
```

Codex uses `~/.codex/config.toml`. The longer times cover a slow first start and long
videos:

```toml
[mcp_servers.urma]
command = "npx"
args = ["-y", "--prefer-offline", "urma-mcp@latest"]
startup_timeout_sec = 60
tool_timeout_sec = 600
```

Restart the app when you are done. `--prefer-offline` lets Urma start when npm cannot
be reached.

## If an app cannot start `npx`

Some desktop apps, mostly on macOS, cannot find `npx`. Give them full paths instead:

```json
{
  "mcpServers": {
    "urma": {
      "command": "/full/path/to/node",
      "args": ["/full/path/to/Urma/launcher-v1.mjs"],
      "env": { "URMA_DATA_DIR": "/full/path/to/Urma" }
    }
  }
}
```

- To find Node, run `node -p process.execPath`. Use the same Node that ran setup.
- The `Urma` folder is [where Urma is installed](#where-urma-is-installed).
- On Windows, write each `\` twice, as in `C:\\Users\\you\\AppData\\Local\\Urma`.

Setup can write this entry into a JSON file for you. It keeps everything else in the file:

```sh
npx -y urma-mcp@latest setup --client generic --config "/full/path/to/mcp.json"
```

## Limit local videos

By default, Urma can open any video on your computer. To change that, set
`URMA_LOCAL_ROOTS` in the `env` part of your app's `urma` entry:

| Value | Result |
| --- | --- |
| Not set | Any video on this computer. |
| One or more full folder paths | Only videos in those folders. |
| Empty (`""`) | Local videos are off. |

Separate folders with `;` on Windows and `:` on macOS and Linux:

```json
"env": { "URMA_LOCAL_ROOTS": "C:\\Users\\you\\Videos;D:\\Demos" }
```

```json
"env": { "URMA_LOCAL_ROOTS": "/home/you/Videos:/home/you/Demos" }
```

Restart the app afterward. Caption files must be in an allowed folder too.

## All settings

Put settings in the `env` part of your app's `urma` entry, then restart the app. All of
them are optional.

| Setting | What it does |
| --- | --- |
| `URMA_LOCAL_ROOTS` | [Limits local videos](#limit-local-videos) to some folders. |
| `URMA_DATA_DIR` | The folder [where Urma is installed](#where-urma-is-installed). |
| `URMA_ALLOW_UNC` | `1` allows videos on network paths such as `\\server\videos`. |
| `URMA_FONT` | A font file for the labels on pictures. |
| `URMA_STRUCTURED_OUTPUT` | `1` returns [typed results for programs](TOOLS.md#typed-results-for-programs). Leave it off for AI agents. |
| `URMA_DEBUG` | `1` writes diagnostic messages to stderr. |
| `URMA_DEBUG_FILE` | Also writes them to this file when `URMA_DEBUG` is on. Check the file before you share it. |

These limits control how much Urma downloads and returns. Use whole numbers above 0.

| Limit | Default | Applies to |
| --- | ---: | --- |
| `URMA_MAX_TARGETED_MEDIA_BYTES` | 67108864 (64 MiB) | One downloaded part of a video. |
| `URMA_MAX_NAVIGATION_COPY_BYTES` | 268435456 (256 MiB) | A small copy used for overviews, and checking a video's length. |
| `URMA_MAX_REUSABLE_EVIDENCE_MEDIA_BYTES` | 536870912 (512 MiB) | A full copy used for exact frames. |
| `URMA_MAX_REMOTE_ACQUISITION_WALL_MS` | 180000 (3 minutes) | The time one download can take. |
| `URMA_MAX_FRAME_SCHEDULE_PAGE_TARGETS` | 12 (the most allowed) | Frames on one `cadence` page. |
| `URMA_MAX_FRAME_SCHEDULE_TARGETS` | 120 | Frames in one `cadence` request. |

## Where Urma is installed

| System | Folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\Urma` |
| macOS | `~/Library/Application Support/Urma` |
| Linux | `~/.local/share/urma`, or `$XDG_DATA_HOME/urma` if that is set |

It holds Urma, its video tools, and saved captions and pictures. To use another folder:

```sh
npx -y urma-mcp@latest setup codex --data-dir "/full/path/to/Urma"
```

The folder must be yours and on this computer, not on a network drive. Setup tells the
apps you name about it. For apps you connect by hand, set `URMA_DATA_DIR`.

## Update

Run setup again, then restart your AI app:

```sh
npx -y urma-mcp@latest setup
```

If an update fails, the version you had keeps working. Urma never updates by itself. The
[changelog](../CHANGELOG.md) says what is different in each version.

## Check or repair

Running setup again repairs most problems. To see what is wrong, use `doctor`.

Windows (PowerShell):

```powershell
node "$env:LOCALAPPDATA\Urma\launcher-v1.mjs" doctor
```

macOS:

```sh
node "$HOME/Library/Application Support/Urma/launcher-v1.mjs" doctor
```

Linux:

```sh
node "${XDG_DATA_HOME:-$HOME/.local/share}/urma/launcher-v1.mjs" doctor
```

`doctor` prints a list of checks.

If Urma is in another folder, use that path and set `URMA_DATA_DIR` to the folder first.
If your app's `urma` entry has other settings, set those too.

Replace `doctor` with one of these when you need it:

| Command | What it does |
| --- | --- |
| `--version` | Shows the installed version. |
| `rollback` | Goes back to the version before the last update. |
| `recover` | Restores the saved record of which version to use. |

`rollback` and `recover` only work after you have updated Urma at least once. Restart your
AI app after you use them.

## Remove Urma

1. Delete the `urma` entry from your AI app's MCP settings and restart the app.
2. Delete the folder [where Urma is installed](#where-urma-is-installed).
