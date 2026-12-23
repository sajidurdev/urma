#!/usr/bin/env node
import { stat } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../config.js";
import { normalizeError, UrmaError } from "../core/errors.js";
import { connectApps, connectCommand } from "../distribution/connect.js";
import { setup } from "../distribution/installer.js";
import { chooseDataRoot, defaultDataRoot } from "../distribution/paths.js";
import { startStdioServer } from "../mcp/stdio.js";
import { URMA_VERSION } from "../version.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { startFromInstallation } from "./start.js";

async function main() {
  const args = process.argv.slice(2);
  const hasPersistentRuntime = Boolean(
    process.env.URMA_RUNTIME_ROOT_V1?.trim() &&
      process.env.URMA_RUNTIME_GENERATION_V1?.trim(),
  );
  if (args.length === 0) {
    if (hasPersistentRuntime) await startStdioServer();
    else await startFromInstallation();
    return;
  }
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
    process.stdout.write(`${URMA_VERSION}\n`);
    return;
  }
  // Scripts and agents cannot answer the app picker
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (args[0] === "connect" && (args.length === 1 || (args.length === 3 && args[1] === "--data-dir"))) {
    const root = path.resolve(args[2] ?? chooseDataRoot());
    if (interactive) await connectApps(root === defaultDataRoot() ? undefined : root);
    else {
      process.stderr.write(`Run this in a terminal to choose your AI apps: ${connectCommand(args[2])}\n`);
      process.exitCode = 2;
    }
    return;
  }
  if (args[0] === "setup") {
    let dataRoot: string | undefined;
    let client: "generic" | undefined;
    let clientConfig: string | undefined;
    for (let index = 1; index < args.length; index += 1) {
      const argument = args[index];
      if (argument === "--data-dir" && args[index + 1] !== undefined) {
        dataRoot = args[index + 1];
        index += 1;
      } else if (argument === "--client" && args[index + 1] === "generic") {
        client = "generic";
        index += 1;
      } else if (argument === "--config" && args[index + 1] !== undefined) {
        clientConfig = args[index + 1];
        index += 1;
      } else {
        throw new UrmaError("INVALID_SOURCE", `Unknown setup option ${JSON.stringify(argument)}`);
      }
    }
    if (clientConfig !== undefined && client === undefined) {
      throw new UrmaError("INVALID_SOURCE", "--config requires --client generic");
    }
    // Updates should not ask about apps again
    const firstInstall = await stat(path.join(path.resolve(dataRoot ?? chooseDataRoot()), "ACTIVE.json"))
      .then(() => false, () => true);
    const result = await setup({
      onDownload: (tool, bytes) => process.stderr.write(`downloading ${tool} (${Math.round(bytes / 1_000_000)} MB)...\n`),
      ...(dataRoot === undefined ? {} : { dataRoot }),
      ...(client === undefined ? {} : { client }),
      ...(clientConfig === undefined ? {} : { clientConfig }),
    });
    const root = path.dirname(result.launcherPath);
    const customRoot = root === defaultDataRoot() ? undefined : root;
    if (interactive && client === undefined) {
      process.stdout.write(`\nUrma ${URMA_VERSION} is installed in ${root}\n`);
      if (firstInstall) await connectApps(customRoot);
      else process.stdout.write(`Restart your AI apps to use it. To connect another app, run: ${connectCommand(customRoot)}\n`);
      return;
    }
    process.stdout.write(
      `runtime installation: ${result.runtimeInstallation} (${result.target}, ${result.installId})\n` +
      `launcher: ${result.launcherPath}\n` +
      `node executable: ${result.nodeExecutable}\n` +
      `host registration: ${result.hostRegistration.status} — ${result.hostRegistration.detail}\n`,
    );
    // The generic path writes only the file it was given
    if (client === undefined) process.stdout.write(`To connect an AI app, run this in a terminal: ${connectCommand(customRoot)}\n`);
    return;
  }
  if (args.length === 1 && args[0] === "doctor") {
    if (!hasPersistentRuntime) {
      throw new UrmaError(
        "INSTALLATION_MISSING",
        "No persisted Urma generation is selected; run setup before doctor",
      );
    }
    const report = await runDoctor(loadConfig());
    process.stderr.write(`${formatDoctorReport(report)}\n`);
    process.exitCode = report.ok ? 0 : 1;
    return;
  }
  process.stderr.write("Usage: urma [setup [--data-dir PATH] [--client generic --config PATH] | connect [--data-dir PATH] | doctor | --version | -v]\n");
  process.exitCode = 2;
}
try {
  await main();
} catch (error) {
  const normalized = normalizeError(error);
  process.stderr.write(`Urma ${normalized.code}: ${normalized.message}\n`);
  process.exitCode = 1;
}
