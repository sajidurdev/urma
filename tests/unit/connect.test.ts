import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { claudeDesktopSettings, connectCommand } from "../../src/distribution/connect.js";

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
  const connect = async (options: { dataRoot?: string; env?: Record<string, string>; before?: string } = {}) => {
    const module = pathToFileURL(path.resolve("dist/src/distribution/connect.js")).href;
    const script = `${options.before ?? ""};import(${JSON.stringify(module)}).then((m) => m.connectApps(${JSON.stringify(options.dataRoot)}))`;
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
    assert.equal(await new Promise((resolve) => child.once("close", resolve)), 0, text);
    return text;
  };
  return { home, write, read, connect };
}

test("every app found is connected and keeps its other settings", async (t) => {
  const { write, read, connect } = await user(t);
  await write(".claude.json", JSON.stringify({ theme: "dark", mcpServers: { other: { command: "keep" } } }));
  await write(".cursor/mcp.json", '{\n  // my note\n  "mcpServers": {}\n}\n');
  const codex = '# my note\nmodel = "x"\n\n[mcp_servers.other] # keep\ncommand = "keep"';
  await write(".codex/config.toml", codex);
  const text = await connect();
  assert.equal(text, "Connected: Claude Code, Codex, and Cursor\nRestart them, then ask about a video link.\n");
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
  assert.equal(await connect(), "Already connected: Claude Code, Codex, and Cursor\n");
  assert.equal(await read(".codex/config.toml"), before);
});

test("an entry the user already has is never changed", async (t) => {
  const { write, read, connect } = await user(t);
  const own = JSON.stringify({ mcpServers: { urma: { command: "node", args: ["mine.mjs"] } } });
  await write(".cursor/mcp.json", own);
  await write(".claude.json", "{}");
  const dataRoot = path.join("C:", "My videos", "Urma");
  assert.equal(await connect({ dataRoot }), "Already connected: Cursor\nConnected: Claude Code\nRestart it, then ask about a video link.\n");
  assert.equal(await read(".cursor/mcp.json"), own);
  assert.deepEqual(JSON.parse(await read(".claude.json")).mcpServers.urma, { ...ENTRY, env: { URMA_DATA_DIR: dataRoot } });
});

test("with no app found nothing is written, and a damaged settings file is left alone", async (t) => {
  const { home, write, read, connect } = await user(t);
  assert.match(await connect(), /No AI app was connected\. After installing one, run: npx -y urma-mcp@latest connect/u);
  await assert.rejects(readFile(path.join(home, ".cursor", "mcp.json")));
  await write(".cursor/mcp.json", '{"mcpServers": {');
  assert.match(await connect(), /Could not connect Cursor: .* Urma left the file unchanged/u);
  assert.equal(await read(".cursor/mcp.json"), '{"mcpServers": {');
  await write(".codex/config.toml", "model = ");
  assert.match(await connect(), /Could not connect Codex: its settings file has a mistake/u);
  assert.equal(await read(".codex/config.toml"), "model = ");
});

test("Codex settings that list servers inline are rewritten instead of broken", async (t) => {
  const { write, read, connect } = await user(t);
  await write(".codex/config.toml", 'mcp_servers = { other = { command = "keep" } }\n');
  assert.match(await connect(), /Connected: Codex/u);
  const text = await read(".codex/config.toml");
  assert.match(text, /keep/u);
  assert.match(text, /urma-mcp@latest/u);
  assert.match(await connect(), /Already connected: Codex/u, "the file still parses");
});

test("entries go to the file each app really reads", async (t) => {
  const { home, write, read, connect } = await user(t);
  await write("custom/.claude.json", "{}");
  await connect({ env: { CLAUDE_CONFIG_DIR: path.join(home, "custom") } });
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
  await connect({ before: 'Object.defineProperty(process, "platform", { value: "darwin" })' });
  assert.match(await read(".config/zed/settings.json"), /urma-mcp/u);
  assert.equal(connectCommand("/a b"), 'npx -y urma-mcp@latest connect --data-dir "/a b"');
});
