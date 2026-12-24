import { existsSync, readdirSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentType } from "add-mcp";
import { UrmaError } from "../core/errors.js";

const connectCommand = (app: string, dataRoot?: string) =>
  `npx -y urma-mcp@latest connect ${app}${dataRoot === undefined ? "" : ` --data-dir "${dataRoot}"`}`;
// Without --prefer-offline npx asks npm on every start, so no app could start Urma while npm is unreachable.
// Running setup refreshes the copy npx keeps.
const COMMAND = "npx", ARGS = ["-y", "--prefer-offline", "urma-mcp@latest"];
const SETTINGS = "claude_desktop_config.json";

/**
 * Claude installed from its Windows package keeps a private copy of its settings folder.
 * A file there hides the usual one, so writing the usual one would change nothing.
 */
export function claudeDesktopSettings(usual: string, localAppData: string | undefined): string {
  let packages: string[] = [];
  try {
    packages = localAppData ? readdirSync(path.join(localAppData, "Packages")).filter((name) => /(?:^|\.)Claude_/u.test(name)) : [];
  } catch {
    // No packaged apps
  }
  const folders = packages.map((name) => path.join(localAppData!, "Packages", name, "LocalCache", "Roaming", "Claude"));
  const hidden = folders.find((folder) => existsSync(path.join(folder, SETTINGS)));
  // Creating a private file would hide settings the user already has in the usual one
  if (hidden === undefined && existsSync(usual)) return usual;
  const folder = hidden ?? folders.find((candidate) => existsSync(candidate));
  return folder === undefined ? usual : path.join(folder, SETTINGS);
}

/** add-mcp knows where each app keeps its settings and in what format; these places it gets wrong. */
async function loadApps() {
  const library = await import("add-mcp");
  const { agents } = library;
  const claude = agents["claude-code"], desktop = agents["claude-desktop"], zed = agents.zed;
  if (process.env.CLAUDE_CONFIG_DIR) {
    claude.configPath = path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json");
    claude.detectGlobalInstall = async () => existsSync(process.env.CLAUDE_CONFIG_DIR!);
  }
  if (process.platform === "win32") {
    desktop.configPath = claudeDesktopSettings(desktop.configPath, process.env.LOCALAPPDATA);
    desktop.detectGlobalInstall = async () => existsSync(path.dirname(desktop.configPath));
  }
  if (process.platform === "darwin") zed.configPath = path.join(os.homedir(), ".config", "zed", "settings.json");
  return library;
}

/**
 * Codex: add the entry at the end, so the user's comments stay, with time for a slow first start and long
 * videos. False when the file sets mcp_servers in a way that a table cannot follow.
 */
async function appendToCodex(file: string, env: Record<string, string> | undefined): Promise<boolean> {
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (/^\s*["']?mcp_servers["']?\s*[.=]/mu.test(text)) return false;
  // JSON strings are valid TOML strings
  const lines = [
    "[mcp_servers.urma]",
    `command = ${JSON.stringify(COMMAND)}`,
    `args = ${JSON.stringify(ARGS)}`,
    ...(env === undefined ? [] : [`env = { ${Object.entries(env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(", ")} }`]),
    "startup_timeout_sec = 60",
    "tool_timeout_sec = 600",
  ];
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const gap = text.trim() === "" ? "" : text.endsWith("\n") ? newline : newline + newline;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, gap + lines.join(newline) + newline);
  return true;
}

const list = (names: readonly string[]) => new Intl.ListFormat("en").format(names);

/** Accept an app's id or its usual name: claude-code, "Claude Code", ClaudeCode. */
export async function findApps(names: readonly string[]): Promise<AgentType[]> {
  const { agents, detectGlobalAgents } = await loadApps();
  const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/gu, "");
  const ids = Object.keys(agents) as AgentType[];
  const found = names.map((name) => ids.find((id) => [id, agents[id].displayName].some((known) => plain(known) === plain(name))));
  const unknown = found.indexOf(undefined);
  if (unknown >= 0) {
    const here = await detectGlobalAgents();
    throw new UrmaError("INVALID_SOURCE", `Unknown AI app ${JSON.stringify(names[unknown])}. Use one of: ${(here.length > 0 ? here : ids).join(", ")}`);
  }
  return [...new Set(found as AgentType[])];
}

/** Add Urma to the settings of the named AI apps. With none named, change nothing and say which are here. */
export async function connectApps(names: readonly AgentType[], dataRoot: string | undefined): Promise<void> {
  const say = (text: string) => process.stdout.write(`${text}\n`);
  const { listInstalledServers, upsertServer } = await loadApps();
  const env = dataRoot === undefined ? undefined : { URMA_DATA_DIR: dataRoot };
  const already: string[] = [], added: string[] = [], others: string[] = [];
  for (const app of await listInstalledServers({ global: true, ...(names.length === 0 ? {} : { agents: [...names] }) })) {
    if (app.servers.some((server) => server.serverName === "urma")) {
      already.push(app.displayName);
      continue;
    }
    if (names.length === 0) {
      others.push(app.agentType);
      continue;
    }
    try {
      if (app.error !== undefined) throw new Error(`its settings file has a mistake in it (${app.configPath})`);
      if (app.agentType !== "codex" || !await appendToCodex(app.configPath, env)) {
        const result = upsertServer(app.agentType, "urma", { command: COMMAND, args: ARGS, ...(env === undefined ? {} : { env }) });
        if (!result.success) throw new Error(result.error?.replaceAll("add-mcp", "Urma") ?? "unknown error");
      }
      added.push(app.displayName);
    } catch (error) {
      process.exitCode = 1;
      say(`Could not connect ${app.displayName}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (already.length > 0) say(`Already connected: ${list(already)}`);
  if (added.length > 0) say(`Connected: ${list(added)}`);
  const ready = [...already, ...added];
  if (ready.length > 0) say(`Restart ${list(ready)}, then ask about a video link.`);
  if (others.length > 0) say(`${already.length > 0 ? "Not connected" : "AI apps found"}: ${others.join(", ")}\nTo add Urma to one, name it: ${connectCommand(others[0]!, dataRoot)}`);
  else if (ready.length === 0 && names.length === 0) say(`No AI app was found. After installing one, name it: ${connectCommand("codex", dataRoot)}`);
}
