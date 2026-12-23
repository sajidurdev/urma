/** Ready-to-paste client setup, so nobody assembles paths by hand. */
export function clientInstructions(node: string, launcher: string, dataRoot: string): string {
  const json = JSON.stringify(
    { mcpServers: { urma: { command: node, args: [launcher], env: { URMA_DATA_DIR: dataRoot } } } },
    null,
    2,
  );
  // Double quotes work in POSIX shells, cmd and PowerShell; the default macOS folder has a space.
  const quote = (value: string) => `"${value}"`;
  const server = `${quote(node)} ${quote(launcher)}`;
  const env = quote(`URMA_DATA_DIR=${dataRoot}`);
  return [
    "",
    "Connect a client with one of these, then restart it.",
    "",
    "Claude Code:",
    `  claude mcp add --env ${env} --transport stdio urma -- ${server}`,
    "Codex (for long videos also set tool_timeout_sec = 600 under [mcp_servers.urma]):",
    `  codex mcp add urma --env ${env} -- ${server}`,
    "Claude Desktop, Cursor and other JSON configs:",
    json,
    "",
  ].join("\n");
}
