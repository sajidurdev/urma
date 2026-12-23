import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { claudeDesktopSettings, connectCommand, parseChoice } from "../../src/distribution/connect.js";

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
  const connect = async (answer: string, options: { dataRoot?: string; env?: Record<string, string>; before?: string } = {}) => {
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
    child.stdin.end(answer);
    assert.equal(await new Promise((resolve) => child.once("close", resolve)), 0, text);
    return text;
  };
  return { home, write, read, connect };
}

test("Enter connects every app found and keeps their other settings", async (t) => {
  const { write, read, connect } = await user(t);
  await write(".claude.json", JSON.stringify({ theme: "dark", mcpServers: { other: { command: "keep" } } }));
  await write(".cursor/mcp.json", '{\n  // my note\n  "mcpServers": {}\n}\n');
  const codex = '# my note\nmodel = "x"\n\n[mcp_servers.other] # keep\ncommand = "keep"';
  await write(".codex/config.toml", codex);
  const text = await connect("\n");
  assert.match(text, /1\. Claude Code\n {2}2\. Codex\n {2}3\. Cursor\n/u);
  assert.match(text, /Connected Claude Code, Codex, and Cursor\. Restart them/u);
  assert.deepEqual(JSON.parse(await read(".claude.json")), { theme: "dark", mcpServers: { other: { command: "keep" }, urma: ENTRY } });
  assert.match(await read(".cursor/mcp.json"), /\/\/ my note[\s\S]*"urma"/u);
  assert.equal(await read(".codex/config.toml"), `${codex}

[mcp_servers.urma]
command = "npx"
args = ["-y","--prefer-offline","urma-mcp@latest"]
startup_timeout_sec = 60
tool_timeout_sec = 600
`);
  // Running it again finds the entries, so nothing is asked or written twice
  const again = await connect("\n");
  assert.match(again, /Already connected: Claude Code, Codex, and Cursor/u);
  assert.doesNotMatch(again, /Which AI apps/u);
});

test("only the chosen apps change, and a wrong answer is asked again", async (t) => {
  const { write, read, connect } = await user(t);
  await write(".claude.json", "{}");
  await write(".cursor/mcp.json", "{}");
  assert.match(await connect("2\n", { dataRoot: path.join("C:", "My videos", "Urma") }), /Connected Cursor\. Restart it/u);
  assert.equal(await read(".claude.json"), "{}");
  assert.deepEqual(JSON.parse(await read(".cursor/mcp.json")).mcpServers.urma, { ...ENTRY, env: { URMA_DATA_DIR: path.join("C:", "My videos", "Urma") } });
  for (const answer of ["n\n", ""]) assert.match(await connect(answer), /To connect more apps later, run: npx -y urma-mcp@latest connect/u);
  assert.equal(await read(".claude.json"), "{}", "skipping or closing changes nothing");
  assert.deepEqual([parseChoice("", 3), parseChoice(" 3, 1 1", 3), parseChoice("N", 3)], [[0, 1, 2], [2, 0], []]);
  for (const answer of ["4", "0", "1.5", "cursor"]) assert.equal(parseChoice(answer, 3), null);
});

test("with no app found nothing is written, and a damaged settings file is left alone", async (t) => {
  const { home, write, read, connect } = await user(t);
  assert.match(await connect("\n"), /No supported AI app was found/u);
  await assert.rejects(readFile(path.join(home, ".cursor", "mcp.json")));
  await write(".cursor/mcp.json", '{"mcpServers": {');
  assert.match(await connect("\n"), /Could not connect Cursor: .* Urma left the file unchanged/u);
  assert.equal(await read(".cursor/mcp.json"), '{"mcpServers": {');
  await write(".codex/config.toml", "model = ");
  assert.match(await connect("n\n"), /Skipped Codex: its settings file has a mistake/u);
  assert.equal(await read(".codex/config.toml"), "model = ");
});

test("Codex settings that list servers inline are rewritten instead of broken", async (t) => {
  const { write, read, connect } = await user(t);
  await write(".codex/config.toml", 'mcp_servers = { other = { command = "keep" } }\n');
  assert.match(await connect("\n"), /Connected Codex/u);
  const text = await read(".codex/config.toml");
  assert.match(text, /keep/u);
  assert.match(text, /urma-mcp@latest/u);
  assert.match(await connect("\n"), /Already connected: Codex/u, "the file still parses");
});

test("entries go to the file each app really reads", async (t) => {
  const { home, write, read, connect } = await user(t);
  await write("custom/.claude.json", "{}");
  await connect("\n", { env: { CLAUDE_CONFIG_DIR: path.join(home, "custom") } });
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
  await connect("\n", { before: 'Object.defineProperty(process, "platform", { value: "darwin" })' });
  assert.match(await read(".config/zed/settings.json"), /urma-mcp/u);
  assert.equal(connectCommand("/a b"), 'npx -y urma-mcp@latest connect --data-dir "/a b"');
});
