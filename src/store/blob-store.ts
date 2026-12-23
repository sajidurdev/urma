import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import {
  artifactHashFromId,
  type ArtifactId,
  artifactIdFromSha256,
  sha256,
} from "../core/ids.js";
import { UrmaError } from "../core/errors.js";

export type BlobWrite = Readonly<{
  artifactId: ArtifactId;
  sha256: string;
  byteSize: number;
  relativePath: string;
  absolutePath: string;
}>;

/** Inspecting a local file again recreates its copy, so idle copies need not be kept. */
const COPY_IDLE_MS = 7 * 24 * 60 * 60_000;
/** Another Urma process may still be decoding a copy used this recently. */
const COPY_BUSY_MS = 60 * 60_000;
/** A temporary file this old was left by an interrupted copy. */
const TEMP_STALE_MS = 24 * 60 * 60_000;

/** Changes whenever a file's content can have changed; null when it is not a readable file. */
async function fingerprint(file: string): Promise<string | null> {
  const info = await stat(file, { bigint: true }).catch(() => null);
  return info?.isFile() ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : null;
}

export class BlobStore {
  readonly #root: string;
  readonly #temp: string;
  /** Blobs whose hash was already checked, and files already copied, in this process. */
  readonly #verified = new Map<string, string>();
  readonly #copied = new Map<string, Readonly<{ source: string; blob: BlobWrite }>>();

  constructor(root: string) {
    this.#root = path.resolve(root);
    this.#temp = path.join(this.#root, ".tmp");
  }
  async initialize(): Promise<void> {
    await mkdir(this.#temp, { recursive: true });
  }
  pathForHash(hash: string): string {
    return path.join(this.#root, hash.slice(0, 2), hash.slice(2, 4), hash);
  }
  relativePathForHash(hash: string): string {
    return path.join(hash.slice(0, 2), hash.slice(2, 4), hash);
  }

  async put(
    bytes: Uint8Array,
    validate: (temporaryPath: string) => Promise<void> | void = () => {},
  ): Promise<BlobWrite> {
    await this.initialize();
    const temporary = path.join(this.#temp, `${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: "wx" });
      await validate(temporary);
      const hash = sha256(bytes);
      return await this.#promote(temporary, hash, bytes.byteLength);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (error instanceof UrmaError) throw error;
      throw new UrmaError(
        "CACHE_WRITE_FAILED",
        "Validated artifact could not be committed to the Urma blob cache; check data-directory permissions and free space",
        { cause: error },
      );
    }
  }

  /**
   * Copies a file in under the hash of the bytes copied. An unchanged file that was copied
   * before is not read again, which matters for videos of several gigabytes.
   */
  async putFile(
    sourcePath: string,
    validate: (temporaryPath: string) => Promise<void> | void = () => {},
  ): Promise<BlobWrite> {
    await this.initialize();
    const source = await fingerprint(sourcePath);
    const known = this.#copied.get(sourcePath);
    if (known && known.source === source && await this.#unchanged(known.blob.absolutePath)) {
      await validate(known.blob.absolutePath);
      return known.blob;
    }
    const temporary = path.join(this.#temp, `${randomUUID()}.tmp`);
    try {
      const hash = createHash("sha256");
      let byteSize = 0;
      await pipeline(
        createReadStream(sourcePath),
        new Transform({
          transform(chunk: Buffer, _encoding, done) {
            hash.update(chunk);
            byteSize += chunk.length;
            done(null, chunk);
          },
        }),
        createWriteStream(temporary, { flags: "wx" }),
      );
      await validate(temporary);
      const blob = await this.#promote(temporary, hash.digest("hex"), byteSize);
      const written = await fingerprint(blob.absolutePath);
      if (written !== null) this.#verified.set(blob.absolutePath, written);
      if (source !== null) this.#copied.set(sourcePath, { source, blob });
      return blob;
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (error instanceof UrmaError) throw error;
      throw new UrmaError(
        "CACHE_WRITE_FAILED",
        "Validated file artifact could not be committed to the Urma blob cache; check data-directory permissions and free space",
        { cause: error },
      );
    }
  }

  async #unchanged(file: string): Promise<boolean> {
    const known = this.#verified.get(file);
    return known !== undefined && known === await fingerprint(file);
  }

  /** Records a use of a blob for pruneCopies, without forgetting that it was verified. */
  async touch(file: string): Promise<void> {
    const trusted = await this.#unchanged(file);
    const now = new Date();
    await utimes(file, now, now).catch(() => undefined);
    const after = trusted ? await fingerprint(file) : null;
    if (after !== null) this.#verified.set(file, after);
  }

  async #hashFile(file: string): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) {
      hash.update(chunk as Buffer);
    }
    return hash.digest("hex");
  }
  async #promote(
    temporary: string,
    hash: string,
    byteSize: number,
  ): Promise<BlobWrite> {
    const finalPath = this.pathForHash(hash);
    await mkdir(path.dirname(finalPath), { recursive: true });
    try {
      await rename(temporary, finalPath);
    } catch (error) {
      const existing = await stat(finalPath).catch(() => null);
      if (!existing?.isFile()) throw error;
      if ((await this.#hashFile(finalPath)) === hash) {
        await rm(temporary, { force: true });
      } else await this.#replaceCorrupt(temporary, finalPath, hash, error);
    }
    return {
      artifactId: artifactIdFromSha256(hash),
      sha256: hash,
      byteSize,
      relativePath: this.relativePathForHash(hash),
      absolutePath: finalPath,
    };
  }

  async #replaceCorrupt(
    temporary: string,
    finalPath: string,
    hash: string,
    cause: unknown,
  ): Promise<void> {
    const quarantine = `${finalPath}.corrupt-${randomUUID()}`;
    try {
      await rename(finalPath, quarantine);
      try {
        await rename(temporary, finalPath);
      } catch (error) {
        const winner = await stat(finalPath).catch(() => null);
        if (!winner?.isFile() || (await this.#hashFile(finalPath)) !== hash) {
          throw error;
        }
        await rm(temporary, { force: true });
      }
    } catch (error) {
      const winner = await stat(finalPath).catch(() => null);
      if (winner?.isFile() && (await this.#hashFile(finalPath)) === hash) {
        await rm(temporary, { force: true });
      } else {
        throw new UrmaError(
          "CACHE_WRITE_FAILED",
          `Corrupt blob at content hash ${hash} could not be atomically replaced; check data-directory permissions and retry`,
          { cause: error ?? cause },
        );
      }
    } finally {
      await rm(quarantine, { force: true }).catch(() => undefined);
    }
  }

  async verify(artifactId: ArtifactId, relativePath: string): Promise<string> {
    const hash = artifactHashFromId(artifactId);
    const expected = this.pathForHash(hash);
    const resolved = path.resolve(this.#root, relativePath);
    if (resolved !== expected) {
      throw new UrmaError(
        "MEDIA_INVALID",
        `Artifact ${artifactId} has an invalid blob location; reacquire the artifact`,
      );
    }
    if (await this.#unchanged(resolved)) return resolved;
    const before = await fingerprint(resolved);
    const info = await stat(resolved).catch(() => null);
    if (
      !info?.isFile() ||
      info.size < 1 ||
      (await this.#hashFile(resolved)) !== hash
    ) {
      this.#verified.delete(resolved);
      throw new UrmaError(
        "MEDIA_INVALID",
        `Artifact ${artifactId} is missing or failed SHA-256 validation; reacquire it`,
      );
    }
    if (before !== null) this.#verified.set(resolved, before);
    return resolved;
  }

  async read(
    artifactId: ArtifactId,
    relativePath: string,
    maxBytes: number,
  ): Promise<Buffer> {
    const hash = artifactHashFromId(artifactId);
    const expected = this.pathForHash(hash);
    const resolved = path.resolve(this.#root, relativePath);
    if (resolved !== expected) {
      throw new UrmaError(
        "MEDIA_INVALID",
        `Artifact ${artifactId} has an invalid blob location; reacquire the artifact`,
      );
    }
    const info = await stat(resolved).catch(() => null);
    if (!info?.isFile() || info.size < 1 || info.size > maxBytes) {
      throw new UrmaError(
        "MEDIA_INVALID",
        `Artifact ${artifactId} is missing, empty, or exceeds the ${maxBytes}-byte resource limit; reacquire it`,
      );
    }
    const bytes = await readFile(resolved);
    if (createHash("sha256").update(bytes).digest("hex") !== hash) {
      throw new UrmaError(
        "MEDIA_INVALID",
        `Artifact ${artifactId} failed SHA-256 validation; reacquire it`,
      );
    }
    return bytes;
  }

  /**
   * Removes whole-file copies that have been idle too long, then the longest
   * idle ones until the rest fit in `maxBytes`. A file's mtime is its last use.
   */
  async pruneCopies(
    relativePaths: readonly string[],
    maxBytes: number,
    keep?: string,
    now = Date.now(),
  ): Promise<void> {
    const copies: Array<{ file: string; size: number; usedMs: number; kept: boolean }> = [];
    for (const relative of relativePaths) {
      const file = path.resolve(this.#root, relative);
      // The path comes from the database; never follow one out of the store.
      if (!file.startsWith(this.#root + path.sep)) continue;
      const info = await stat(file).catch(() => null);
      if (info?.isFile()) {
        copies.push({ file, size: info.size, usedMs: info.mtimeMs, kept: relative === keep });
      }
    }
    copies.sort((left, right) => left.usedMs - right.usedMs);
    let total = copies.reduce((sum, copy) => sum + copy.size, 0);
    for (const copy of copies) {
      const idleMs = now - copy.usedMs;
      if (copy.kept || idleMs < COPY_BUSY_MS) continue;
      if (idleMs < COPY_IDLE_MS && total <= maxBytes) continue;
      await rm(copy.file, { force: true }).then(() => {
        total -= copy.size;
      }, () => undefined);
    }
    for (const name of await readdir(this.#temp).catch(() => [])) {
      const file = path.join(this.#temp, name);
      const info = await stat(file).catch(() => null);
      if (info?.isFile() && now - info.mtimeMs > TEMP_STALE_MS) {
        await rm(file, { force: true }).catch(() => undefined);
      }
    }
  }

  /** Removes one blob that nothing refers to. */
  async remove(relativePath: string): Promise<void> {
    const file = path.resolve(this.#root, relativePath);
    if (!file.startsWith(this.#root + path.sep)) return;
    await rm(file, { force: true }).catch(() => undefined);
  }

  async cleanTemps(): Promise<number> {
    await this.initialize();
    const names = await readdir(this.#temp);
    await Promise.all(
      names.map((name) =>
        rm(path.join(this.#temp, name), { force: true, recursive: false })
      ),
    );
    return names.length;
  }
}
