import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { UrmaConfig } from "../config.js";
import { UrmaError } from "../core/errors.js";
import {
  artifactHashFromId,
  localSourceRef,
  parseArtifactId,
  sha256,
  stableJson,
  type ArtifactId,
  type SourceRef,
} from "../core/ids.js";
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

export type LocalSnapshot = Readonly<{
  version: "local-snapshot-v1";
  video: LocalPinnedBlob;
  caption: LocalPinnedBlob | null;
}>;

export type PinnedLocalBundle = Readonly<{
  identity: LocalBundleIdentity;
  video: BlobWrite;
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
    version: "local-snapshot-v1",
    video: localPinnedBlob(bundle.video, null),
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
  if (!record(value) || value.version !== "local-snapshot-v1") return null;
  const video = parsePinnedBlob(value.video);
  const caption = parsePinnedBlob(value.caption);
  if (video === null || video === undefined || caption === undefined) return null;
  if (video.extension !== null) return null;
  return { version: "local-snapshot-v1", video, caption };
}

/** Drop local video copies nobody has needed lately. Never fails the caller. */
export async function pruneLocalVideoCopies(
  store: Pick<UrmaStore, "listLocalVideoCopies">,
  blobs: Pick<BlobStore, "pruneCopies">,
  maxBytes: number,
  keep?: string,
): Promise<void> {
  try {
    await blobs.pruneCopies(store.listLocalVideoCopies(), maxBytes, keep);
  } catch {
    // Cleanup is best effort; the next start tries again.
  }
}

/** Pin the admitted local bundle as immutable, content-addressed blobs */
export async function pinLocalBundle(
  identity: LocalBundleIdentity,
  blobs: Pick<BlobStore, "putFile"> & Partial<Pick<BlobStore, "touch">>,
): Promise<PinnedLocalBundle> {
  const video = await blobs.putFile(identity.canonicalPath);
  // A copy's mtime is its last use; cleanup goes by it.
  await blobs.touch?.(video.absolutePath);
  const caption = identity.captionSidecar === null
    ? null
    : await blobs.putFile(identity.captionSidecar);
  return { identity, video, caption };
}

/** Resolve the retained local video blob or fail closed */
export async function verifyPinnedLocalVideo(
  value: unknown,
  blobs: Pick<BlobStore, "verify"> & Partial<Pick<BlobStore, "touch">>,
): Promise<string> {
  const snapshot = parseLocalSnapshot(value);
  if (!snapshot) {
    throw new UrmaError(
      "SOURCE_UNAVAILABLE",
      "The local investigation has no valid pinned video snapshot; inspect the source again",
      { detail: { reason: "local-snapshot-missing" } },
    );
  }
  try {
    const file = await blobs.verify(snapshot.video.artifactId, snapshot.video.blobPath);
    await blobs.touch?.(file);
    return file;
  } catch (error) {
    throw new UrmaError(
      "SOURCE_UNAVAILABLE",
      "The pinned local video snapshot is unavailable; inspect the source again",
      { detail: { reason: "local-snapshot-blob-unavailable" }, cause: error },
    );
  }
}

/** Derive a local revision from video and sidecar content */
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
  return `local:v3:${sha256(stableJson({
    version: 3,
    video: { sha256: bundle.video.sha256, byteSize: bundle.video.byteSize },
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
