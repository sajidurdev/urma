import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readActive } from "../distribution/active.js";
import { chooseDataRoot, distributionPaths, installationPath } from "../distribution/paths.js";
import { startSetupRequiredServer } from "../mcp/setup-required.js";

async function isFile(file: string): Promise<boolean> {
  return await stat(file).then((info) => info.isFile(), () => false);
}

// The launcher only accepts the Node executable that setup recorded
async function recordedNode(root: string): Promise<string | undefined> {
  try {
    const paths = distributionPaths(root);
    const selection = await readActive(paths);
    if (!selection) return undefined;
    const receipt = JSON.parse(
      await readFile(path.join(installationPath(paths, selection.active), "receipt.json"), "utf8"),
    ) as { node?: { execPath?: unknown } };
    const node = receipt.node?.execPath;
    return typeof node === "string" && path.isAbsolute(node) && await isFile(node) ? node : undefined;
  } catch {
    // The launcher reports damaged installations itself
    return undefined;
  }
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) =>
    process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(left) === normalize(right);
}

/**
 * Serve a bare `urma` command, as run by `npx -y urma-mcp@latest`
 * Hand over to the installed launcher, or explain that setup is needed
 */
export async function startFromInstallation(): Promise<void> {
  const root = path.resolve(chooseDataRoot());
  const launcher = path.join(root, "launcher-v1.mjs");
  if (!await isFile(launcher) || !await isFile(path.join(root, "ACTIVE.json"))) {
    startSetupRequiredServer();
    return;
  }
  const node = await recordedNode(root);
  if (node === undefined || samePath(node, process.execPath)) {
    await import(pathToFileURL(launcher).href);
    return;
  }
  // npx may run a different Node than setup did, for example under a version manager
  const child = spawn(node, [launcher], { stdio: "inherit", windowsHide: true });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => child.kill(signal));
  }
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      process.exitCode = code ?? 1;
      resolve();
    });
  });
}
