import { rename as renameOnce } from "node:fs/promises";
import timers from "node:timers/promises";

const RETRY_DELAYS_MS = [100, 200, 400, 800, 1_500];

/**
 * Windows refuses a rename while another program, such as a virus scanner, has the file
 * or anything in the folder open. That usually passes quickly, so wait and try again.
 */
export async function rename(from: string, to: string): Promise<void> {
  for (const delayMs of process.platform === "win32" ? RETRY_DELAYS_MS : []) {
    try {
      return await renameOnce(from, to);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw error;
    }
    await timers.setTimeout(delayMs);
  }
  await renameOnce(from, to);
}
