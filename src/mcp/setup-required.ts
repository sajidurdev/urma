import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type * as z from "zod/v4";
import { URMA_VERSION } from "../version.js";
import { URMA_SERVER_ICONS } from "./logo.js";
import { framesInput, inspectInput, overviewInput, readInput, searchInput } from "./schemas.js";

const SETUP_MESSAGE =
  "Urma needs a one-time setup on this computer. It downloads FFmpeg and yt-dlp (about 200 MB) and adds Urma to the AI apps installed here. If you can run commands, ask the user and then run `npx -y urma-mcp@latest setup`; otherwise ask them to run it in a terminal. Then restart or reconnect this MCP client.";

const TOOLS: ReadonlyArray<readonly [string, z.ZodType]> = [
  ["inspect_video", inspectInput],
  ["search_transcript", searchInput],
  ["read_transcript", readInput],
  ["get_overview", overviewInput],
  ["get_frames", framesInput],
];

/**
 * Stand in for the real server until setup has run
 * Most clients hide stderr, so a tool result is the only way to explain the fix
 * Nothing is downloaded here: startup must stay fast and offline
 */
export function startSetupRequiredServer(): void {
  const handle = serveStdio(() => {
    const server = new McpServer(
      { name: "urma", title: "Urma", version: URMA_VERSION, icons: URMA_SERVER_ICONS },
      { instructions: SETUP_MESSAGE },
    );
    for (const [name, inputSchema] of TOOLS) {
      server.registerTool(name, { description: SETUP_MESSAGE, inputSchema }, async () => ({
        isError: true,
        content: [{
          type: "text",
          text: JSON.stringify({ code: "INSTALLATION_MISSING", retryable: false, detail: SETUP_MESSAGE }),
        }],
      }));
    }
    return server;
  });
  process.stdin.once("end", () => void handle.close());
}
