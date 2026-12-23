import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { UrmaConfig } from "../config.js";
import { UrmaError } from "../core/errors.js";
import { isUnc, within, type LocalPathRules } from "./local.js";

export type LocalAccessAnswer = "folder" | "all" | "no";
/** "unavailable": this computer cannot show the window, or it closed without an answer. */
export type AskLocalAccess = (video: string) => Promise<LocalAccessAnswer | "unavailable">;
type Allowed = Readonly<{ all: boolean; folders: readonly string[] }>;
type InAppQuestion = Readonly<{ video: string; askedAt: number; closed: Promise<true>; close: () => void }>;

/** Shorter than the 60 seconds some clients allow a tool, so the agent hears back in time. */
const REPLY_WITHIN_MS = 40_000;
const WINDOW_OPEN_MS = 10 * 60_000;
/** Nobody reads and refuses a question this fast: the app answered without showing it. */
const FASTEST_PERSON_MS = 1_000;

export const LOCAL_ACCESS_TEXT = {
  question: "Allow AI apps to open videos on this computer?",
  explanation:
    "Pictures and captions from videos you allow go to the AI app you are using. " +
    "Urma remembers what you allow, for every app that uses Urma.",
  folder: "Only this folder",
  all: "All my videos",
  no: "Don't allow",
} as const;

/** File names are shown to a person who is deciding, so they must not be able to rearrange the question. */
export function shownPath(value: string): string {
  const clean = value.replace(/[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "?");
  return clean.length <= 300 ? clean : `${clean.slice(0, 150)} … ${clean.slice(-147)}`;
}

/** The same question as one piece of text, for windows and apps that cannot lay it out. */
export function localAccessMessage(video: string): string {
  return `${LOCAL_ACCESS_TEXT.question}\n\nVideo: ${shownPath(path.basename(video))}\n` +
    `Folder: ${shownPath(path.dirname(video))} (and folders inside it)\n\n${LOCAL_ACCESS_TEXT.explanation}`;
}

type Dialog = Readonly<{
  command: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  answer: (code: number | null, stdout: string) => LocalAccessAnswer | "unavailable";
}>;

// Not activated, so a key press meant for another program cannot answer it.
const WINDOW = `
<Window xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'
  Title='Urma' Width='460' SizeToContent='Height' ResizeMode='NoResize' WindowStartupLocation='CenterScreen'
  Topmost='True' ShowActivated='False' FontFamily='Segoe UI' FontSize='14'>
  <StackPanel Margin='24'>
    <TextBlock Name='Question' FontSize='18' FontWeight='SemiBold' TextWrapping='Wrap'/>
    <TextBlock Margin='0,14,0,2' Text='An AI app wants to open:'/>
    <TextBlock Name='Video' FontWeight='SemiBold' TextWrapping='Wrap'/>
    <TextBlock Name='Explanation' Margin='0,14,0,18' TextWrapping='Wrap'/>
    <Button Name='OnlyFolder' Padding='12,8' Margin='0,0,0,8'>
      <StackPanel>
        <TextBlock Name='FolderLabel' HorizontalAlignment='Center'/>
        <TextBlock Name='Folder' FontSize='12' TextWrapping='Wrap' TextAlignment='Center'/>
      </StackPanel>
    </Button>
    <Button Name='AllVideos' Padding='12,8' Margin='0,0,0,8'/>
    <Button Name='No' Padding='12,8' IsDefault='True' IsCancel='True'/>
  </StackPanel>
</Window>`;
const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName PresentationFramework
  # With graphics card drawing, this window can come up empty.
  [Windows.Media.RenderOptions]::ProcessRenderMode = 'SoftwareOnly'
  $window = [Windows.Markup.XamlReader]::Parse(${quoted(WINDOW)})
  $window.FindName('Question').Text = ${quoted(LOCAL_ACCESS_TEXT.question)}
  $window.FindName('Explanation').Text = ${quoted(LOCAL_ACCESS_TEXT.explanation)}
  $window.FindName('Video').Text = $env:URMA_ASK_VIDEO
  $window.FindName('FolderLabel').Text = ${quoted(LOCAL_ACCESS_TEXT.folder)}
  $window.FindName('Folder').Text = $env:URMA_ASK_FOLDER + ' (and folders inside it)'
  $window.FindName('AllVideos').Content = ${quoted(LOCAL_ACCESS_TEXT.all)}
  $window.FindName('No').Content = ${quoted(LOCAL_ACCESS_TEXT.no)}
  [Windows.Automation.AutomationProperties]::SetName($window.FindName('OnlyFolder'), ${quoted(`${LOCAL_ACCESS_TEXT.folder}: `)} + $env:URMA_ASK_FOLDER)
  try { $window.Icon = [Windows.Media.Imaging.BitmapFrame]::Create([Uri]$env:URMA_ASK_ICON) } catch { }
  $script:answer = 12
  $window.FindName('OnlyFolder').Add_Click({ $script:answer = 10; $window.Close() })
  $window.FindName('AllVideos').Add_Click({ $script:answer = 11; $window.Close() })
  [void]$window.ShowDialog()
} catch { exit 1 }
exit $script:answer`;

/** Paths travel as separate values, never inside a script. */
export function localAccessDialogs(
  video: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Dialog[] {
  const { folder, all, no } = LOCAL_ACCESS_TEXT;
  if (platform === "win32") {
    return [{
      command: path.join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT],
      env: {
        URMA_ASK_VIDEO: shownPath(path.basename(video)),
        URMA_ASK_FOLDER: shownPath(path.dirname(video)),
        URMA_ASK_ICON: fileURLToPath(new URL("../../../assets/urma-logo.png", import.meta.url)),
      },
      answer: (code) => code === 10 ? "folder" : code === 11 ? "all" : code === 12 ? "no" : "unavailable",
    }];
  }
  if (platform === "darwin") {
    const script = `display dialog (item 1 of argv) with title "Urma" buttons {"${no}", "${folder}", "${all}"} default button "${no}"`;
    return [{
      command: "/usr/bin/osascript",
      args: ["-e", "on run argv", "-e", script, "-e", "end run", localAccessMessage(video)],
      answer: (code, stdout) => {
        const button = code === 0 ? /button returned:(.*)/u.exec(stdout)?.[1]?.trim() : undefined;
        return button === folder ? "folder" : button === all ? "all" : button === no ? "no" : "unavailable";
      },
    }];
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return [];
  // zenity reads backslash escapes in its text.
  const text = localAccessMessage(video.replaceAll("\\", "?"));
  return [
    {
      command: "zenity",
      args: ["--question", "--default-cancel", "--no-markup", "--title=Urma", `--ok-label=${folder}`, `--cancel-label=${no}`, `--extra-button=${all}`, `--text=${text}`],
      answer: (code, stdout) => code === 0 ? "folder" : code !== 1 ? "unavailable" : stdout.trim() === all ? "all" : "no",
    },
    {
      command: "kdialog",
      args: ["--title", "Urma", "--yes-label", folder, "--no-label", all, "--cancel-label", no, "--yesnocancel", text],
      answer: (code) => code === 0 ? "folder" : code === 1 ? "all" : code === 2 ? "no" : "unavailable",
    },
  ];
}

async function show(dialog: Dialog): Promise<LocalAccessAnswer | "unavailable"> {
  return await new Promise((resolve) => {
    const child = spawn(dialog.command, dialog.args, {
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, ...dialog.env },
      windowsHide: true,
      timeout: WINDOW_OPEN_MS,
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => stdout = (stdout + chunk.toString("utf8")).slice(0, 1_000));
    // A window left behind by a closed app would record an answer nobody is waiting for.
    const close = () => void child.kill();
    process.once("exit", close);
    const finish = (answer: LocalAccessAnswer | "unavailable") => {
      process.off("exit", close);
      resolve(answer);
    };
    child.once("error", () => finish("unavailable"));
    child.once("close", (code) => finish(dialog.answer(code, stdout)));
  });
}

export async function askOnScreen(video: string): Promise<LocalAccessAnswer | "unavailable"> {
  for (const dialog of localAccessDialogs(video)) {
    const answer = await show(dialog);
    if (answer !== "unavailable") return answer;
  }
  return "unavailable";
}

/**
 * Which videos on this computer Urma may open when URMA_LOCAL_ROOTS is not set.
 * Only the user answers; nothing an agent sends counts as permission. What they allow
 * is saved for every client. A no lasts until this server restarts, so changing one's
 * mind never needs a command.
 */
export class LocalVideoAccess {
  readonly #file: string;
  readonly #inApp = new Map<string, InAppQuestion>();
  #openInApp: InAppQuestion | null = null;
  #appAnswersAlone = false;
  #allowed: Allowed = { all: false, folders: [] };
  #refused = false;
  #window: Promise<LocalAccessAnswer | "unavailable"> | null = null;

  constructor(
    readonly config: Pick<UrmaConfig, "dataDir" | "localRoots" | "allowUnc">,
    readonly ask: AskLocalAccess = askOnScreen,
    readonly replyWithinMs = REPLY_WITHIN_MS,
  ) {
    this.#file = path.join(config.dataDir, "local-access.json");
  }

  /** The rules for opening this video, once the user allows it. */
  async rules(input: string): Promise<LocalPathRules> {
    const { localRoots, allowUnc } = this.config;
    // Configured folders are a stricter choice and always win.
    if (localRoots.length > 0) return { localRoots, allowUnc };
    const video = await this.#existing(input);
    const deadline = Date.now() + this.replyWithinMs;
    for (;;) {
      const allowed = await this.#read();
      if (allowed.all) return { localRoots, allowUnc, anyFolder: true };
      const folder = folderFor(allowed, video);
      if (folder !== undefined) return { localRoots: [folder], allowUnc };
      if (this.#refused) {
        throw new UrmaError(
          "LOCAL_SOURCE_DISABLED",
          "The user chose not to let Urma open this video. Do not work around this. If they change their mind, they can restart this app and will be asked again",
        );
      }
      // One window at a time; a request for another folder waits its turn.
      this.#window ??= this.#askOnScreen(video);
      const answer = await withinMs(this.#window, deadline - Date.now());
      if (answer === null) {
        throw new UrmaError(
          "LOCAL_SOURCE_DISABLED",
          "Urma is waiting for the user to answer in the Urma window on their screen. Tell them, then try again",
          { retryable: true },
        );
      }
      if (answer === "unavailable") {
        throw new UrmaError(
          "LOCAL_SOURCE_DISABLED",
          "Urma could not ask the user for permission, so this video stays closed. The user can set URMA_LOCAL_ROOTS to the folder they want to allow and restart this app",
        );
      }
    }
  }

  /**
   * The question to ask inside the user's app before opening this video, or null when
   * there is nothing to ask there. The reply names only the id.
   */
  async questionForApp(input: string): Promise<Readonly<{ id: string; message: string }> | null> {
    if (this.config.localRoots.length > 0) return null;
    const video = await this.#existing(input).catch(() => null);
    if (video === null) return null;
    for (;;) {
      const allowed = await this.#read();
      if (allowed.all || folderFor(allowed, video) !== undefined) return null;
      if (this.#refused || this.#appAnswersAlone || this.#window) return null;
      // One question at a time; its answer may cover this video too.
      if (!this.#openInApp || await withinMs(this.#openInApp.closed, this.replyWithinMs) === null) break;
    }
    const id = `local-access-${randomUUID()}`;
    let close: () => void = () => undefined;
    const closed = new Promise<true>((resolve) => close = () => resolve(true));
    this.#openInApp = { video, askedAt: Date.now(), closed, close };
    this.#inApp.set(id, this.#openInApp);
    return { id, message: localAccessMessage(video) };
  }

  /** The app gave up on the call, for example at its time limit, so nobody can answer any more. */
  abandonInApp(id: string): void {
    const question = this.#inApp.get(id);
    this.#inApp.delete(id);
    if (this.#openInApp === question) this.#openInApp = null;
    question?.close();
  }

  /** Without a choice, "declined" and "dismissed" say how the question was closed. */
  async answerFromApp(id: string, answer: LocalAccessAnswer | "declined" | "dismissed"): Promise<void> {
    const question = this.#inApp.get(id);
    if (!question) return;
    const seen = Date.now() - question.askedAt >= FASTEST_PERSON_MS;
    try {
      if (answer === "folder" || answer === "all" || answer === "no") await this.#record(question.video, answer);
      // Some apps refuse for the user when set to never ask; Urma's own window asks instead.
      else if (!seen) this.#appAnswersAlone = true;
      else if (answer === "declined") await this.#record(question.video, "no");
      else {
        throw new UrmaError(
          "LOCAL_SOURCE_DISABLED",
          "The user closed Urma's question without choosing. Ask them whether Urma may open this video, and try again only if they agree",
          { retryable: true },
        );
      }
    } finally {
      this.abandonInApp(id);
    }
  }

  /** Do not interrupt anyone about a path that cannot be opened anyway. */
  async #existing(input: string): Promise<string> {
    const network = (value: string) => {
      if (isUnc(value) && !this.config.allowUnc) {
        throw new UrmaError("LOCAL_PATH_OUTSIDE_ROOT", "Network paths are disabled; use a video on this computer");
      }
    };
    network(input);
    // The real location, so a link cannot make the question name a different folder.
    const video = await realpath(path.resolve(input)).catch(() => null);
    if (video === null || !await stat(video).then((info) => info.isFile(), () => false)) {
      throw new UrmaError("LOCAL_FILE_NOT_FOUND", "There is no file at this path; verify the full path and try again");
    }
    network(video);
    return video;
  }

  async #askOnScreen(video: string): Promise<LocalAccessAnswer | "unavailable"> {
    try {
      const answer = await this.ask(video).catch(() => "unavailable" as const);
      if (answer !== "unavailable") await this.#record(video, answer);
      return answer;
    } finally {
      this.#window = null;
    }
  }

  async #record(video: string, answer: LocalAccessAnswer): Promise<void> {
    if (answer === "no") {
      this.#refused = true;
      return;
    }
    const before = await this.#read();
    this.#allowed = answer === "all"
      ? { all: true, folders: [] }
      : { all: before.all, folders: [...new Set([...before.folders, path.dirname(video)])] };
    // If it cannot be saved, it still holds until this server stops.
    await this.#save(this.#allowed).catch(() => undefined);
  }

  /** Read each time, so an answer given in one app reaches the others without a restart. */
  async #read(): Promise<Allowed> {
    const saved = await readLocalAccess(this.config.dataDir);
    return {
      all: saved.all || this.#allowed.all,
      folders: [...new Set([...saved.folders, ...this.#allowed.folders])],
    };
  }

  async #save(allowed: Allowed): Promise<void> {
    await mkdir(this.config.dataDir, { recursive: true });
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    const content = allowed.all ? { version: 1, videos: "all" } : { version: 1, folders: allowed.folders };
    try {
      await writeFile(temporary, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, this.#file);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

function folderFor(allowed: Allowed, video: string): string | undefined {
  return allowed.folders.find((folder) => within(folder, video));
}

async function withinMs<T>(work: Promise<T>, milliseconds: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  return await Promise.race([
    work,
    new Promise<null>((resolve) => timer = setTimeout(resolve, Math.max(0, milliseconds), null)),
  ]).finally(() => clearTimeout(timer));
}

/** Anything unreadable or unexpected allows nothing. */
export async function readLocalAccess(dataDir: string): Promise<Allowed> {
  try {
    const saved = JSON.parse(await readFile(path.join(dataDir, "local-access.json"), "utf8")) as
      { version?: unknown; videos?: unknown; folders?: unknown } | null;
    if (saved?.version !== 1) return { all: false, folders: [] };
    const folders = Array.isArray(saved.folders) ? saved.folders : [];
    return {
      all: saved.videos === "all",
      folders: folders.filter((folder): folder is string => typeof folder === "string" && path.isAbsolute(folder)),
    };
  } catch {
    return { all: false, folders: [] };
  }
}
