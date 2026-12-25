import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { isInstalled } from "../../src/cli/start.js";
import { buildMcpServer } from "../../src/mcp/server.js";
import { URMA_VERSION } from "../../src/version.js";

async function connectInMemory(directory: string): Promise<string[]> {
  const app = await openUrma(loadConfig({ ...process.env, URMA_DATA_DIR: directory }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "names", version: "1.0.0" });
  await buildMcpServer(app.evidence, app.store, app.blobs, app.config).connect(serverSide);
  await client.connect(clientSide);
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  await client.close();
  app.close();
  return names;
}

test("a bare start without an installation explains setup through every tool", async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "urma-bare-start-"));
  t.after(async () => await rm(parent, { recursive: true, force: true }));
  const dataDir = path.join(parent, "data");
  const client = new Client({ name: "bare-start", version: "1.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/src/cli/main.js")],
    env: { ...getDefaultEnvironment(), URMA_DATA_DIR: dataDir },
  }));
  try {
    const listed = (await client.listTools()).tools.map((tool) => tool.name);
    // The stand-in must offer the same tools as the real server
    assert.deepEqual(listed, await connectInMemory(path.join(parent, "real")));
    const result = await client.callTool({ name: "inspect_video", arguments: { source: "demo.mp4" } });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /INSTALLATION_MISSING.*urma-mcp@latest setup/u);
    assert.match(client.getInstructions() ?? "", /urma-mcp@latest setup/u);
    // Startup stays offline and creates nothing
    await assert.rejects(access(dataDir));
  } finally {
    await client.close();
  }
});

test("setup only skips the download when this version is installed and healthy", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "urma installed "));
  t.after(async () => await rm(root, { recursive: true, force: true }));
  const launcher = async (version: string, doctor: number) => await writeFile(path.join(root, "launcher-v1.mjs"),
    `if (process.env.URMA_DATA_DIR !== ${JSON.stringify(root)}) process.exit(9);
if (process.argv[2] === "doctor") process.exit(${doctor}); console.log(${JSON.stringify(version)});`);
  assert.equal(await isInstalled(root), false, "nothing installed");
  await launcher(URMA_VERSION, 0);
  assert.equal(await isInstalled(root), true);
  await launcher(URMA_VERSION, 1);
  assert.equal(await isInstalled(root), false, "damaged");
  await launcher("0.0.1", 0);
  assert.equal(await isInstalled(root), false, "another version");
});
