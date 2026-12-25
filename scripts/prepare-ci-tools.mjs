// Put the media tools the tests need in one folder and add it to PATH. CI caches the folder between runs.
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { getReleaseManifest, validateReleaseManifest } from "../src/distribution/manifest.ts";

const [folder] = process.argv.slice(2);
if (process.platform !== "linux" || process.arch !== "x64" || !process.env.GITHUB_PATH || !folder) {
  throw new Error("prepare-ci-tools requires an Ubuntu x64 Actions runner with GITHUB_PATH, and a folder for the tools");
}
const manifest = getReleaseManifest("linux-x64-glibc");
validateReleaseManifest(manifest);
const { ffmpeg, ytdlp } = manifest;
if (ytdlp.archiveFormat !== "zip") throw new Error("CI yt-dlp preparation requires the manifest's standalone ZIP distribution");

// The build users get cannot encode H.264, which the test videos need. The GPL variant of the same build can.
// Update its size and hash together with the manifest.
const encodingFfmpeg = {
  url: ffmpeg.url.replace("-lgpl.tar.xz", "-gpl.tar.xz"),
  archiveBytes: 157360624,
  archiveSha256: "67929be39bbb696f41d3295686597a439aeac902f61d82be660ccc1453c1fdfb",
};
if (encodingFfmpeg.url === ffmpeg.url) throw new Error("The manifest's Linux FFmpeg is no longer the LGPL build this script replaces");

const directory = path.resolve(folder);
const complete = path.join(directory, "complete");

function download({ url, archiveBytes, archiveSha256 }) {
  const archive = path.join(directory, path.basename(new URL(url).pathname));
  execFileSync("curl", ["--fail", "--silent", "--show-error", "--location", "--retry", "3", "--retry-all-errors", "--connect-timeout", "20", "--max-time", "120", "--output", archive, url], { stdio: "inherit" });
  if (statSync(archive).size !== archiveBytes || createHash("sha256").update(readFileSync(archive)).digest("hex") !== archiveSha256) {
    throw new Error(`${path.basename(archive)} does not match its pinned size and SHA-256`);
  }
  return archive;
}

if (!existsSync(complete)) {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  const media = download(encodingFfmpeg);
  execFileSync("tar", ["-xJf", media, "-C", directory, "--strip-components=2", "--wildcards", "*/bin/ffmpeg", "*/bin/ffprobe"], { stdio: "inherit" });
  const downloader = download(ytdlp);
  execFileSync("unzip", ["-q", downloader, "-d", directory], { stdio: "inherit" });
  for (const file of ytdlp.expectedFiles) {
    if (!statSync(path.join(directory, file)).isFile()) throw new Error(`yt-dlp archive is missing ${file}`);
  }
  renameSync(path.join(directory, ytdlp.executable), path.join(directory, "yt-dlp"));
  chmodSync(path.join(directory, "yt-dlp"), 0o755);
  rmSync(media);
  rmSync(downloader);
  writeFileSync(complete, "");
}

const version = (tool, flag) => execFileSync(path.join(directory, tool), [flag], { encoding: "utf8" }).split("\n", 1)[0].trim();
for (const tool of ["ffmpeg", "ffprobe"]) {
  if (!version(tool, "-version").includes(ffmpeg.upstreamVersion)) throw new Error(`${tool} is not ${ffmpeg.upstreamVersion}: ${version(tool, "-version")}`);
}
if (version("yt-dlp", "--version") !== ytdlp.upstreamVersion) throw new Error(`yt-dlp ${version("yt-dlp", "--version")} does not match manifest ${ytdlp.upstreamVersion}`);
appendFileSync(process.env.GITHUB_PATH, `${directory}\n`);
console.log(`Prepared FFmpeg ${ffmpeg.upstreamVersion} and yt-dlp ${ytdlp.upstreamVersion}`);
