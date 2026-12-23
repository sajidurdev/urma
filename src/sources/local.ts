import { createHash } from "node:crypto";
import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { UrmaConfig } from "../config.js";
import { normalizeError, UrmaError } from "../core/errors.js";
import {
  artifactHashFromId,
  localSourceRef,
  parseArtifactId,
  sha256,
  stableJson,
  type ArtifactId,
  type SourceRef,
} from "../core/ids.js";
import type { ResolvedSource } from "./types.js";
import type { BlobStore, BlobWrite } from "../store/blob-store.js";
import type { UrmaStore } from "../store/store.js";

function isUnc(value: string): boolean {
  return value.startsWith("\\\\") || value.startsWith("//");
}
function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

export type LocalIdentity = Readonly<{
  sourceRef: SourceRef;
  canonicalPath: string;
  revision: string;
  size: number;
  mtimeMs: number;
}>;
export type LocalBundleIdentity =
  & LocalIdentity
  & Readonly<{
    captionSidecar: string | null;
    captionSize: number | null;
    captionMtimeMs: number | null;
  }>;

export type LocalPinnedBlob = Readonly<{
  artifactId: ArtifactId;
  sha256: string;
  byteSize: number;
  blobPath: string;
  extension: string | null;
}>;

/** Tells one version of a video file from another without reading all of it. */
export type LocalVideoIdentity = Readonly<{
  size: number;
  mtimeNs: string;
  /** SHA-256 of blocks spread evenly over the file, or of the whole file when it is small. */
  sample: string;
}>;

export type LocalSnapshot = Readonly<{
  version: "local-snapshot-v2";
  video: LocalVideoIdentity;
  caption: LocalPinnedBlob | null;
}>;

export type PinnedLocalBundle = Readonly<{
  identity: LocalBundleIdentity;
  video: LocalVideoIdentity;
  caption: BlobWrite | null;
}>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extensionForCaption(value: string): ".vtt" | ".srt" | null {
  const extension = path.extname(value).toLowerCase();
  return extension === ".vtt" || extension === ".srt" ? extension : null;
}

function localPinnedBlob(
  blob: BlobWrite,
  extension: string | null,
): LocalPinnedBlob {
  return {
    artifactId: blob.artifactId,
    sha256: blob.sha256,
    byteSize: blob.byteSize,
    blobPath: blob.relativePath,
    extension,
  };
}

export function localSnapshotForBundle(
  bundle: PinnedLocalBundle,
): LocalSnapshot {
  return {
    version: "local-snapshot-v2",
    video: bundle.video,
    caption: bundle.caption === null
      ? null
      : localPinnedBlob(
        bundle.caption,
        extensionForCaption(bundle.identity.captionSidecar ?? ""),
      ),
  };
}

function parsePinnedBlob(value: unknown): LocalPinnedBlob | null | undefined {
  if (value === null) return null;
  if (!record(value)) return undefined;
  if (
    typeof value.artifactId !== "string" ||
    !/^urma:artifact:sha256:[0-9a-f]{64}$/u.test(value.artifactId) ||
    typeof value.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(value.sha256) ||
    typeof value.byteSize !== "number" ||
    !Number.isSafeInteger(value.byteSize) ||
    value.byteSize < 1 ||
    typeof value.blobPath !== "string" ||
    value.blobPath.length < 1 ||
    value.blobPath.length > 1024 ||
    value.blobPath.includes("\0") ||
    path.isAbsolute(value.blobPath)
  ) return undefined;
  let artifactId: ArtifactId;
  try {
    artifactId = parseArtifactId(value.artifactId);
  } catch {
    return undefined;
  }
  if (artifactHashFromId(artifactId) !== value.sha256) return undefined;
  const extension = value.extension === null
    ? null
    : typeof value.extension === "string" &&
        (value.extension === ".vtt" || value.extension === ".srt")
    ? value.extension
    : undefined;
  if (extension === undefined) return undefined;
  return {
    artifactId,
    sha256: value.sha256,
    byteSize: value.byteSize,
    blobPath: value.blobPath,
    extension,
  };
}

export function parseLocalSnapshot(value: unknown): LocalSnapshot | null {
  if (!record(value) || value.version !== "local-snapshot-v2" || !record(value.video)) return null;
  const { size, mtimeNs, sample } = value.video;
  const caption = parsePinnedBlob(value.caption);
  if (
    typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
    typeof mtimeNs !== "string" || !/^-?\d{1,20}$/u.test(mtimeNs) ||
    typeof sample !== "string" || !/^[0-9a-f]{64}$/u.test(sample) ||
    caption === undefined
  ) return null;
  return { version: "local-snapshot-v2", video: { size, mtimeNs, sample }, caption };
}

/** Earlier versions kept a private copy of every local video. Never fails the caller. */
export async function removeOldVideoCopies(
  store: Pick<UrmaStore, "listLocalVideoCopies">,
  blobs: Pick<BlobStore, "removeCopies">,
): Promise<void> {
  try {
    await blobs.removeCopies(store.listLocalVideoCopies());
  } catch {
    // Cleanup is best effort; the next start tries again.
  }
}

const SAMPLE_BLOCKS = 16;
const SAMPLE_BLOCK_BYTES = 64 * 1024;
/** Identities already sampled in this process, valid while every file time stays the same. */
const sampled = new Map<string, Readonly<{ stamp: string; identity: LocalVideoIdentity }>>();

function changedLocalVideo(reason: string, message: string, cause?: unknown): UrmaError {
  return new UrmaError("SOURCE_UNAVAILABLE", message, {
    detail: { reason },
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * Size and modified time change with almost every edit; the sampled content also catches a
 * replacement that kept both. The change time alone is not used as a difference, because
 * cloud storage and backup tools alter it without touching the content.
 */
export async function identifyLocalVideo(file: string): Promise<LocalVideoIdentity> {
  const stampOf = (info: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
    `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  const known = sampled.get(file);
  if (known && known.stamp === stampOf(await stat(file, { bigint: true }))) return known.identity;
  const handle = await open(file, "r");
  try {
    const before = await handle.stat({ bigint: true });
    const size = Number(before.size);
    const hash = createHash("sha256");
    const block = Buffer.alloc(SAMPLE_BLOCK_BYTES);
    const last = Math.max(0, size - SAMPLE_BLOCK_BYTES);
    // Blocks overlap or touch in a file up to a mebibyte, so all of it is read.
    for (let index = 0; index < SAMPLE_BLOCKS; index += 1) {
      const { bytesRead } = await handle.read(block, 0, block.length, Math.floor(last * index / (SAMPLE_BLOCKS - 1)));
      hash.update(block.subarray(0, bytesRead));
    }
    const after = await handle.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs) {
      throw changedLocalVideo(
        "local-file-changing",
        "The local video is still being written; inspect it again when it is finished",
      );
    }
    const identity = { size, mtimeNs: String(before.mtimeNs), sample: hash.digest("hex") };
    sampled.set(file, { stamp: stampOf(after), identity });
    return identity;
  } finally {
    await handle.close();
  }
}

function sameVideo(left: LocalVideoIdentity, right: LocalVideoIdentity): boolean {
  return left.size === right.size && left.mtimeNs === right.mtimeNs && left.sample === right.sample;
}

/** Record the video's identity and keep the small caption file, so both stay tied to one version. */
export async function pinLocalBundle(
  identity: LocalBundleIdentity,
  blobs: Pick<BlobStore, "putFile">,
): Promise<PinnedLocalBundle> {
  const video = await identifyLocalVideo(identity.canonicalPath);
  const caption = identity.captionSidecar === null
    ? null
    : await blobs.putFile(identity.captionSidecar);
  return { identity, video, caption };
}

async function checkIdentity(file: string, expected: LocalVideoIdentity): Promise<string> {
  let observed: LocalVideoIdentity;
  try {
    observed = await identifyLocalVideo(file);
  } catch (error) {
    if (error instanceof UrmaError) throw error;
    throw changedLocalVideo(
      "local-file-unavailable",
      "The local video can no longer be read; check that it was not moved or deleted, then inspect the source again",
      error,
    );
  }
  if (!sameVideo(observed, expected)) {
    throw changedLocalVideo(
      "local-file-changed",
      "The local video changed after it was inspected; inspect the source again and use the new investigation",
    );
  }
  return file;
}

/** The original video, if it is still allowed and still the version that was inspected. */
export async function checkLocalVideo(
  source: Pick<ResolvedSource, "canonicalLocator" | "safeMetadata">,
  config: LocalPathRules,
): Promise<string> {
  const snapshot = parseLocalSnapshot(source.safeMetadata.localSnapshot);
  if (!snapshot) {
    throw changedLocalVideo(
      "local-snapshot-missing",
      "The local investigation does not say which version of the video it used; inspect the source again",
    );
  }
  let file: string;
  try {
    // Allowed folders may have changed since the video was inspected.
    file = (await resolveLocalPath(source.canonicalLocator, config)).canonicalPath;
  } catch (error) {
    if (!(error instanceof UrmaError) || error.code !== "LOCAL_FILE_NOT_FOUND") throw error;
    throw changedLocalVideo(
      "local-file-unavailable",
      "The local video was moved or deleted after it was inspected; find it and inspect the source again",
      error,
    );
  }
  return await checkIdentity(file, snapshot.video);
}

/** Nothing read while the file changed may be used, so the check runs again after the read. */
async function readChecked<T>(check: () => Promise<string>, read: (file: string) => Promise<T>): Promise<T> {
  const file = await check();
  let result: T;
  try {
    result = await read(file);
  } catch (error) {
    if (normalizeError(error).code !== "CANCELLED") await check();
    throw error;
  }
  await check();
  return result;
}

export async function readLocalVideo<T>(
  source: Pick<ResolvedSource, "canonicalLocator" | "safeMetadata">,
  config: LocalPathRules,
  read: (file: string) => Promise<T>,
): Promise<T> {
  return await readChecked(() => checkLocalVideo(source, config), read);
}

/** Like readLocalVideo, for a file whose snapshot is not saved yet. */
export async function readPinnedVideo<T>(
  bundle: PinnedLocalBundle,
  read: (file: string) => Promise<T>,
): Promise<T> {
  return await readChecked(() => checkIdentity(bundle.identity.canonicalPath, bundle.video), read);
}

/** Derive a local revision from the video's identity and the sidecar content */
export function localSnapshotRevision(bundle: PinnedLocalBundle): string {
  const caption = bundle.caption === null
    ? null
    : {
      pathDigest: bundle.identity.captionSidecar === null
        ? null
        : sha256(bundle.identity.captionSidecar),
      sha256: bundle.caption.sha256,
      byteSize: bundle.caption.byteSize,
      extension: extensionForCaption(bundle.identity.captionSidecar ?? ""),
    };
  return `local:v4:${sha256(stableJson({
    version: 4,
    video: bundle.video,
    caption,
  }))}`;
}

type LocalPathRules = Pick<UrmaConfig, "localRoots" | "allowUnc" | "anyLocalFolder">;

/** Chosen folders always win. */
function anyFolderAllowed(config: LocalPathRules): boolean {
  return config.anyLocalFolder === true && config.localRoots.length === 0;
}

export async function resolveLocalPath(
  input: string,
  config: LocalPathRules,
): Promise<LocalIdentity> {
  const anyFolder = anyFolderAllowed(config);
  if (config.localRoots.length === 0 && !anyFolder) {
    throw new UrmaError(
      "LOCAL_SOURCE_DISABLED",
      "Local videos are turned off because URMA_LOCAL_ROOTS is empty. The user can list the folders to allow, or remove the setting, and restart Urma",
    );
  }
  if (isUnc(input) && !config.allowUnc) {
    throw new UrmaError(
      "LOCAL_PATH_OUTSIDE_ROOT",
      "UNC/network source paths are disabled; use a video on this computer",
    );
  }
  const requested = path.resolve(input);
  const canonical = await realpath(requested).catch((error) => {
    throw new UrmaError(
      "LOCAL_FILE_NOT_FOUND",
      "Local source does not exist or cannot be opened; verify the full path and try again",
      { cause: error },
    );
  });
  if (isUnc(canonical) && !config.allowUnc) {
    throw new UrmaError(
      "LOCAL_PATH_OUTSIDE_ROOT",
      "Resolved local source is a UNC/network path, which is disabled by default",
    );
  }
  const roots = await Promise.all(
    config.localRoots.map(async (root) => {
      const value = await realpath(root).catch((error) => {
        throw new UrmaError(
          "LOCAL_PATH_OUTSIDE_ROOT",
          "A configured local root cannot be resolved; fix URMA_LOCAL_ROOTS and restart Urma",
          { cause: error },
        );
      });
      const info = await stat(value);
      if (!info.isDirectory()) {
        throw new UrmaError(
          "LOCAL_PATH_OUTSIDE_ROOT",
          "A configured URMA_LOCAL_ROOTS entry is not a directory; fix the configuration and restart Urma",
        );
      }
      return value;
    }),
  );
  const comparable = process.platform === "win32"
    ? canonical.toLowerCase()
    : canonical;
  if (
    !anyFolder && !roots.some((root) =>
      within(
        process.platform === "win32" ? root.toLowerCase() : root,
        comparable,
      )
    )
  ) {
    throw new UrmaError(
      "LOCAL_PATH_OUTSIDE_ROOT",
      "Local source resolves outside every configured URMA_LOCAL_ROOTS directory",
    );
  }
  const info = await stat(canonical);
  if (!info.isFile()) {
    throw new UrmaError(
      "LOCAL_FILE_NOT_FOUND",
      "Local source is not a regular file; choose a video file",
    );
  }
  const revision = `local:${
    sha256(`${canonical}|${info.size}|${info.mtimeMs}`)
  }`;
  return {
    sourceRef: localSourceRef(
      process.platform === "win32" ? canonical.toLowerCase() : canonical,
    ),
    canonicalPath: canonical,
    revision,
    size: info.size,
    mtimeMs: info.mtimeMs,
  };
}

export async function resolveLocalBundle(
  input: string,
  config: LocalPathRules,
): Promise<LocalBundleIdentity> {
  const video = await resolveLocalPath(input, config);
  const parsed = path.parse(video.canonicalPath);
  let caption: LocalIdentity | null = null;
  for (const extension of [".vtt", ".srt"]) {
    const candidate = path.join(parsed.dir, `${parsed.name}${extension}`);
    const exists = await lstat(candidate)
      .then(() => true)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
    if (!exists) continue;
    // Nobody chose this file, so a link must not lead from it to somewhere else.
    if (
      anyFolderAllowed(config) &&
      !within(parsed.dir, await realpath(candidate).catch(() => parsed.root))
    ) continue;
    caption = await resolveLocalPath(candidate, config);
    break;
  }
  const revision = `local:${
    sha256(
      `${video.canonicalPath}|${video.size}|${video.mtimeMs}|${
        caption?.canonicalPath ?? "no-caption"
      }|${caption?.size ?? 0}|${caption?.mtimeMs ?? 0}`,
    )
  }`;
  return {
    ...video,
    revision,
    captionSidecar: caption?.canonicalPath ?? null,
    captionSize: caption?.size ?? null,
    captionMtimeMs: caption?.mtimeMs ?? null,
  };
}
