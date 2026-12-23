import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ADD_MCP, connectClients, connectCommand } from "../../src/distribution/connect.js";

test("setup hands client configuration to a pinned add-mcp with paths kept intact", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma connect "));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  const log = path.join(directory, "args.json");
  const npm = path.join(directory, "npm-cli.js");
  await writeFile(npm, `require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));`);
  const dataRoot = path.join(directory, "Urma data");
  assert.equal(await connectClients(dataRoot, { ...process.env, npm_execpath: npm }), true);
  const args = JSON.parse(await readFile(log, "utf8")) as string[];
  assert.deepEqual(args, [
    "exec", "--yes", `--package=${ADD_MCP}`, "--", "add-mcp",
    "npx -y urma-mcp@latest", "--name", "urma", "--global", "--env", `URMA_DATA_DIR=${dataRoot}`,
  ]);
  // add-mcp itself must keep asking: its --yes would write every client it knows
  assert.equal(args.slice(args.indexOf("add-mcp")).some((value) => value === "--yes" || value === "-y"), false);
});

test("without npm there is nothing to run, only a command to show", async () => {
  assert.equal(await connectClients(undefined, {}), false);
  assert.equal(await connectClients(undefined, { npm_execpath: "/usr/lib/pnpm/bin/pnpm.cjs" }), false);
  assert.equal(connectCommand(), `npx -y ${ADD_MCP} "npx -y urma-mcp@latest" --name urma --global`);
});
