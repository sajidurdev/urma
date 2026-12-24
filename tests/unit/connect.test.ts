import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { claudeDesktopSettings } from "../../src/distribution/connect.js";

const ENTRY = { command: "npx", args: ["-y", "--prefer-offline", "urma-mcp@latest"] };

/** A made-up user folder, so no real app settings are read or written. */
async function user(t: test.TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), "urma connect "));
  t.after(async () => await rm(home, { recursive: true, force: true }));
  const write = async (file: string, text: string) => {
    await mkdir(path.dirname(path.join(home, file)), { recursive: true });
    await writeFile(path.join(home, file), text);
  };
  const read = async (file: string) => await readFile(path.join(home, file), "utf8");
  const connect = async (names: string[], options: { dataRoot?: string; env?: Record<string, string>; before?: string; exit?: number } = {}) => {
    const module = pathToFileURL(path.resolve("dist/src/distribution/connect.js")).href;
    const script = `${options.before ?? ""};import(${JSON.stringify(module)}).then((m) => m.findApps(${JSON.stringify(names)}).then((apps) => m.connectApps(apps, ${JSON.stringify(options.dataRoot)})))`;
    const child = spawn(process.execPath, ["-e", script], {
      cwd: home,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
        APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local"), ...options.env,
      },
    });
    let text = "";
    child.stdout.on("data", (chunk) => { text += String(chunk); });
    child.stderr.on("data", (chunk) => { text += String(chunk); });
    child.stdin.end();
    assert.equal(await new Promise((resolve) => child.once("close", resolve)), options.exit ?? 0, text);
    return text;
  };
  return { home, write, read, connect };
}

test("named apps are connected and keep their other settings", async (t) => {
  const { write, read, connect } = await user(t);
  await write(".claude.json", JSON.stringify({ theme: "dark", mcpServers: { other: { command: "keep" } } }));
  await write(".cursor/mcp.json", '{\n  // my note\n  "mcpServers": {}\n}\n');
  const codex = '# my note\nmodel = "x"\n\n[mcp_servers.other] # keep\ncommand = "keep"';
  await write(".codex/config.toml", codex);
  // An id or the usual name, in any case
  const text = await connect(["claude-code", "Codex", "cursor", "CODEX"]);
  assert.equal(text, "Connected: Claude Code, Codex, and Cursor\nRestart Claude Code, Codex, and Cursor, then ask about a video link.\n");
  assert.deepEqual(JSON.parse(await read(".claude.json")), { theme: "dark", mcpServers: { other: { command: "keep" }, urma: ENTRY } });
  assert.match(await read(".cursor/mcp.json"), /\/\/ my note[\s\S]*"urma"/u);
  assert.equal(await read(".codex/config.toml"), `${codex}

[mcp_servers.urma]
command = "npx"
args = ["-y","--prefer-offline","urma-mcp@latest"]
startup_timeout_sec = 60
tool_timeout_sec = 600
`);
  // Running it again finds the entries, so nothing is written twice
  const before = await read(".codex/config.toml");
  assert.match(await connect(["codex"]), /^Already connected: Codex\nRestart Codex/u);
  assert.equal(await read(".codex/config.toml"), before);
});

test("apps that were not named are never changed", async (t) => {
  const { write, read, connect } = await user(t);
  await write(".claude.json", "{}");
  await write(".cursor/mcp.json", "{}");
  assert.equal(await connect([]), "AI apps found: claude-code, cursor\nTo add Urma to one, name it: npx -y urma-mcp@latest connect claude-code\n");
  assert.equal(await read(".claude.json") + await read(".cursor/mcp.json"), "{}{}");
  assert.equal(await connect(["cursor"]), "Connected: Cursor\nRestart Cursor, then ask about a video link.\n");
  assert.equal(await read(".claude.json"), "{}");
  assert.match(await connect([], { dataRoot: "/a b" }), /Already connected: Cursor\n[^\n]+\nNot connected: claude-code\n.* connect claude-code --data-dir "\/a b"\n$/u);
  assert.match(await connect(["cursr"], { exit: 1 }), /Unknown AI app "cursr"\. Use one of: claude-code, cursor/u);
});

test("an entry the user already has is never changed", async (t) => {
  const { write, read, connect } = await user(t);
  const own = JSON.stringify({ mcpServers: { urma: { command: "node", args: ["mine.mjs"] } } });
  await write(".cursor/mcp.json", own);
  await write(".claude.json", "{}");
  const dataRoot = path.join("C:", "My videos", "Urma");
  assert.equal(await connect(["cursor", "claude-code"], { dataRoot }), "Already connected: Cursor\nConnected: Claude Code\nRestart Cursor and Claude Code, then ask about a video link.\n");
  assert.equal(await read(".cursor/mcp.json"), own);
  assert.deepEqual(JSON.parse(await read(".claude.json")).mcpServers.urma, { ...ENTRY, env: { URMA_DATA_DIR: dataRoot } });
});

test("with no app found nothing is written, and a damaged settings file is left alone", async (t) => {
  const { home, write, read, connect } = await user(t);
  assert.match(await connect([]), /No AI app was found\. After installing one, name it: npx -y urma-mcp@latest connect/u);
  await assert.rejects(readFile(path.join(home, ".cursor", "mcp.json")));
  await write(".cursor/mcp.json", '{"mcpServers": {');
  assert.match(await connect(["cursor"], { exit: 1 }), /Could not connect Cursor: .* Urma left the file unchanged/u);
  assert.equal(await read(".cursor/mcp.json"), '{"mcpServers": {');
  await write(".codex/config.toml", "model = ");
  assert.match(await connect(["codex"], { exit: 1 }), /Could not connect Codex: its settings file has a mistake/u);
  assert.equal(await read(".codex/config.toml"), "model = ");
});

test("Codex settings that list servers inline are rewritten instead of broken", async (t) => {
  const { write, read, connect } = await user(t);
  await write(".codex/config.toml", 'mcp_servers = { other = { command = "keep" } }\n');
  assert.match(await connect(["codex"]), /Connected: Codex/u);
  const text = await read(".codex/config.toml");
  assert.match(text, /keep/u);
  assert.match(text, /urma-mcp@latest/u);
  assert.match(await connect(["codex"]), /Already connected: Codex/u, "the file still parses");
});

test("entries go to the file each app really reads", async (t) => {
  const { home, write, read, connect } = await user(t);
  await write("custom/.claude.json", "{}");
  await connect(["claude-code"], { env: { CLAUDE_CONFIG_DIR: path.join(home, "custom") } });
  assert.match(await read("custom/.claude.json"), /urma-mcp/u);

  const usual = path.join(home, "Roaming", "Claude", "claude_desktop_config.json");
  const local = path.join(home, "Local"), hidden = "Local/Packages/AnthropicPBC.Claude_abc/LocalCache/Roaming/Claude";
  assert.equal(claudeDesktopSettings(usual, local), usual, "no Windows package");
  await write(`${hidden}/other.txt`, "");
  assert.equal(claudeDesktopSettings(usual, local), path.join(home, hidden, "claude_desktop_config.json"));
  await write("Roaming/Claude/claude_desktop_config.json", "{}");
  assert.equal(claudeDesktopSettings(usual, local), usual, "a new private file would hide these settings");
  await write(`${hidden}/claude_desktop_config.json`, "{}");
  assert.equal(claudeDesktopSettings(usual, local), path.join(home, hidden, "claude_desktop_config.json"));

  await mkdir(path.join(home, "Library", "Application Support", "Zed"), { recursive: true });
  await connect(["zed"], { before: 'Object.defineProperty(process, "platform", { value: "darwin" })' });
  assert.match(await read(".config/zed/settings.json"), /urma-mcp/u);
});
