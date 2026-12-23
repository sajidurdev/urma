import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

// add-mcp knows each client's config format, so Urma keeps no client list of its own
export const ADD_MCP = "add-mcp@2.6.1";
export const SERVER_COMMAND = "npx -y urma-mcp@latest";

function addMcpArguments(dataRoot: string | undefined): string[] {
  return [
    SERVER_COMMAND,
    "--name", "urma",
    "--global",
    ...(dataRoot === undefined ? [] : ["--env", `URMA_DATA_DIR=${dataRoot}`]),
  ];
}

export function connectCommand(dataRoot?: string): string {
  const quoted = addMcpArguments(dataRoot).map((value) => /\s/u.test(value) ? `"${value}"` : value);
  return `npx -y ${ADD_MCP} ${quoted.join(" ")}`;
}

/**
 * Run add-mcp's own client picker through the npm that started setup
 * `--yes` is never passed to add-mcp: with no client detected it writes every one it knows
 * Resolves false when there is no npm to use or add-mcp did not finish
 */
export async function connectClients(
  dataRoot: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const npm = env.npm_execpath;
  if (!npm || path.basename(npm) !== "npm-cli.js") return false;
  const child = spawn(
    process.execPath,
    [npm, "exec", "--yes", `--package=${ADD_MCP}`, "--", "add-mcp", ...addMcpArguments(dataRoot)],
    { cwd: os.homedir(), env, stdio: "inherit" },
  );
  return await new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}
