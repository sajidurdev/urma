import { existsSync, readdirSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";

export const connectCommand = (dataRoot?: string) =>
  `npx -y urma-mcp@latest connect${dataRoot === undefined ? "" : ` --data-dir "${dataRoot}"`}`;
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

/** Positions chosen from `count` listed apps, or null when the answer makes no sense. */
export function parseChoice(answer: string, count: number): number[] | null {
  const text = answer.trim().toLowerCase();
  if (text === "" || text === "y" || text === "yes" || text === "all") return Array.from({ length: count }, (_, index) => index);
  if (text === "n" || text === "no") return [];
  const numbers = text.split(/[\s,]+/u).filter(Boolean).map(Number);
  return numbers.length > 0 && numbers.every((value) => Number.isInteger(value) && value >= 1 && value <= count)
    ? [...new Set(numbers)].map((value) => value - 1)
    : null;
}

const list = (names: readonly string[]) => new Intl.ListFormat("en").format(names);

/** Ask which of the AI apps on this computer should use Urma, then add it to their settings. */
export async function connectApps(
  dataRoot: string | undefined,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<void> {
  const say = (text: string) => output.write(`${text}\n`);
  const { listInstalledServers, upsertServer } = await loadApps();
  const found = await listInstalledServers({ global: true });
  const connected = found.filter((app) => app.servers.some((server) => server.serverName === "urma"));
  const unreadable = found.filter((app) => app.error !== undefined);
  const open = found.filter((app) => !connected.includes(app) && !unreadable.includes(app));

  say("");
  if (connected.length > 0) say(`Already connected: ${list(connected.map((app) => app.displayName))}`);
  for (const app of unreadable) say(`Skipped ${app.displayName}: its settings file has a mistake in it (${app.configPath})`);
  if (open.length === 0) {
    if (found.length === 0) say("No supported AI app was found on this computer.");
    say(`After you install another AI app, run: ${connectCommand(dataRoot)}`);
    return;
  }
  say("Which AI apps should use Urma?\n");
  for (const [index, app] of open.entries()) say(`  ${index + 1}. ${app.displayName}`);
  say("");

  const prompt = createInterface({ input, output });
  const closed = new Promise<string>((resolve) => prompt.once("close", () => resolve("n")));
  let chosen: number[] | null = null;
  try {
    while (chosen === null) {
      const question = open.length === 1 ? "Press Enter to connect it, or type n to skip: "
        : "Press Enter to connect all of them, type numbers such as 1 2, or type n to skip: ";
      chosen = parseChoice(await Promise.race([prompt.question(question).catch(() => "n"), closed]), open.length);
    }
  } finally {
    prompt.close();
  }
  say("");

  const env = dataRoot === undefined ? undefined : { URMA_DATA_DIR: dataRoot };
  const done: string[] = [];
  for (const app of chosen.map((index) => open[index]!)) {
    try {
      if (app.agentType !== "codex" || !await appendToCodex(app.configPath, env)) {
        const result = upsertServer(app.agentType, "urma", { command: COMMAND, args: ARGS, ...(env === undefined ? {} : { env }) });
        if (!result.success) throw new Error(result.error?.replaceAll("add-mcp", "Urma") ?? "unknown error");
      }
      done.push(app.displayName);
    } catch (error) {
      say(`Could not connect ${app.displayName}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (done.length > 0) say(`Connected ${list(done)}. Restart ${done.length === 1 ? "it" : "them"}, then ask about a video link.`);
  if (done.length < open.length) say(`To connect more apps later, run: ${connectCommand(dataRoot)}`);
}
