import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { UrmaConfig } from "../config.js";
import { UrmaError } from "../core/errors.js";

/** "unavailable": this computer cannot show a window, or it closed without an answer. */
export type LocalAccessAnswer = "yes" | "no" | "unavailable";
export type AskLocalAccess = () => Promise<LocalAccessAnswer>;

/** Shorter than the 60 seconds some clients allow a tool, so the agent hears back in time. */
const REPLY_WITHIN_MS = 40_000;
const WINDOW_OPEN_MS = 10 * 60_000;
const QUESTION =
  "An AI app wants to open a video on this computer. Let Urma open your videos? " +
  "Pictures and captions from them go to the AI app you are using. " +
  "Yes covers every AI app that uses Urma, and you will not be asked again.";

type Dialog = Readonly<{ command: string; args: readonly string[]; answer: (code: number | null, stdout: string) => LocalAccessAnswer }>;

/** The question is fixed text: nothing an agent or a file name says ever reaches these commands. */
export function localAccessDialogs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Dialog[] {
  if (platform === "win32") {
    // Yes/No, question mark, No as the default button, above other windows. 6 is Yes and 7 is No.
    const script = `exit (New-Object -ComObject WScript.Shell).Popup('${QUESTION}', 0, 'Urma', ${4 + 32 + 256 + 4096})`;
    return [{
      command: path.join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
      answer: (code) => code === 6 ? "yes" : code === 7 ? "no" : "unavailable",
    }];
  }
  if (platform === "darwin") {
    return [{
      command: "/usr/bin/osascript",
      args: ["-e", `display dialog "${QUESTION}" with title "Urma" buttons {"No", "Yes"} default button "No"`],
      answer: (code, stdout) =>
        code !== 0 ? "unavailable" : /button returned:Yes/u.test(stdout) ? "yes" : "no",
    }];
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return [];
  const answer = (code: number | null) => code === 0 ? "yes" as const : code === 1 ? "no" as const : "unavailable" as const;
  return [
    { command: "zenity", args: ["--question", "--default-cancel", "--no-markup", "--title=Urma", "--ok-label=Yes", "--cancel-label=No", `--text=${QUESTION}`], answer },
    { command: "kdialog", args: ["--title", "Urma", "--yesno", QUESTION], answer },
  ];
}

async function show(dialog: Dialog): Promise<LocalAccessAnswer> {
  return await new Promise((resolve) => {
    const child = spawn(dialog.command, dialog.args, {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: WINDOW_OPEN_MS,
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => stdout += chunk.toString("utf8").slice(0, 1_000));
    // A window left behind by a closed app would record an answer nobody is waiting for.
    const close = () => void child.kill();
    process.once("exit", close);
    const finish = (answer: LocalAccessAnswer) => {
      process.off("exit", close);
      resolve(answer);
    };
    child.once("error", () => finish("unavailable"));
    child.once("close", (code) => finish(dialog.answer(code, stdout)));
  });
}

export async function askOnScreen(): Promise<LocalAccessAnswer> {
  for (const dialog of localAccessDialogs()) {
    const answer = await show(dialog);
    if (answer !== "unavailable") return answer;
  }
  return "unavailable";
}

/**
 * Whether Urma may open videos on this computer when no folders are configured.
 * A yes is saved for every client. A no lasts until this server restarts, so changing
 * one's mind never needs a command.
 */
export class LocalVideoAccess {
  readonly #file: string;
  #answer: "yes" | "no" | null = null;
  #asking: Promise<LocalAccessAnswer> | null = null;

  constructor(
    readonly config: Pick<UrmaConfig, "dataDir" | "localRoots" | "allowUnc">,
    readonly ask: AskLocalAccess = askOnScreen,
    readonly replyWithinMs = REPLY_WITHIN_MS,
  ) {
    this.#file = path.join(config.dataDir, "local-access.json");
  }

  /** Returns only when the video may be opened. */
  async require(input: string): Promise<void> {
    // Configured folders are a stricter choice and always win.
    if (this.config.localRoots.length > 0) return;
    if (await isLocalAccessSaved(this.config.dataDir)) return;
    let answer: LocalAccessAnswer | null = this.#answer;
    if (answer === null) {
      // Do not interrupt anyone about a path that cannot be opened anyway.
      if (/^[\\/]{2}/u.test(input) && !this.config.allowUnc) {
        throw new UrmaError("LOCAL_PATH_OUTSIDE_ROOT", "Network paths are disabled; use a video on this computer");
      }
      if (!await stat(path.resolve(input)).then((info) => info.isFile(), () => false)) {
        throw new UrmaError("LOCAL_FILE_NOT_FOUND", "There is no file at this path; verify the full path and try again");
      }
      this.#asking ??= this.#askOnce();
      let timer: NodeJS.Timeout | undefined;
      answer = await Promise.race([
        this.#asking,
        new Promise<null>((resolve) => timer = setTimeout(resolve, this.replyWithinMs, null)),
      ]).finally(() => clearTimeout(timer));
    }
    if (answer === "yes") return;
    if (answer === null) {
      throw new UrmaError(
        "LOCAL_SOURCE_DISABLED",
        "Urma is waiting for the user to answer Yes or No in the Urma window on their screen. Tell them, then try again",
        { retryable: true },
      );
    }
    if (answer === "no") {
      throw new UrmaError(
        "LOCAL_SOURCE_DISABLED",
        "The user chose not to let Urma open videos on this computer. Do not work around this. If they change their mind, they can restart this app and will be asked again",
      );
    }
    throw new UrmaError(
      "LOCAL_SOURCE_DISABLED",
      "Urma could not ask the user on screen, so local videos stay off; set URMA_LOCAL_ROOTS to the allowed folders and restart Urma",
    );
  }

  async #askOnce(): Promise<LocalAccessAnswer> {
    const answer = await this.ask().catch(() => "unavailable" as const);
    if (answer === "yes") await this.#save().catch(() => undefined);
    // Without an answer, the next request asks again.
    if (answer !== "unavailable") this.#answer = answer;
    this.#asking = null;
    return answer;
  }

  async #save(): Promise<void> {
    await mkdir(this.config.dataDir, { recursive: true });
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ version: 1, localVideos: "allowed" })}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, this.#file);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

/** Read each time, so a yes given in one app reaches the others without a restart. */
export async function isLocalAccessSaved(dataDir: string): Promise<boolean> {
  try {
    const saved = JSON.parse(await readFile(path.join(dataDir, "local-access.json"), "utf8")) as { version?: unknown; localVideos?: unknown } | null;
    return saved?.version === 1 && saved.localVideos === "allowed";
  } catch {
    return false;
  }
}
