import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openUrma } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

test("servers starting together on a fresh data directory all open the database", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-store-startup-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  for (let round = 0; round < 3; round += 1) {
    const database = path.join(directory, `${round}.db`);
    const startAt = String(Date.now() + 1_000);
    const results = await Promise.all(Array.from({ length: 6 }, async () => {
      const child = spawn(process.execPath, [path.resolve("dist/tests/support/open-store.js"), database, startAt], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      await once(child, "close");
      return { code: child.exitCode, stderr };
    }));
    for (const { code, stderr } of results) assert.equal(code, 0, stderr);
  }
});

test("two servers inspecting the same new file at once both succeed with one snapshot", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "urma-shared-inspect-"));
  const fixture = path.resolve("tests/fixtures/sample-video.mp4");
  const config = loadConfig({
    ...process.env,
    URMA_DATA_DIR: path.join(directory, "data"),
    URMA_LOCAL_ROOTS: path.dirname(fixture),
  });
  const apps = [await openUrma(config), await openUrma(config)];
  t.after(async () => {
    for (const app of apps) app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const [first, second] = await Promise.all(
    apps.map(async (app) => await app.evidence.inspectVideo({ source: fixture })),
  );
  assert.equal(first!.sourceRef, second!.sourceRef);
  assert.notEqual(first!.investigationRef, second!.investigationRef);
});
