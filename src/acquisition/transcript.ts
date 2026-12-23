import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { UrmaConfig } from "../config.js";
import { UrmaError } from "../core/errors.js";
import { deterministicRequestKey } from "../core/request-key.js";
import { artifactIdFromSha256, parseTrackRef, sha256 } from "../core/ids.js";
import type { ArtifactId, InvestigationRef, TrackRef } from "../core/ids.js";
import type { TranscriptKind } from "../core/model.js";
import { BlobStore } from "../store/blob-store.js";
import type {
  StoredArtifact,
  StoredSegment,
  StoredTrack,
  UrmaStore,
} from "../store/store.js";
import { YtDlp } from "../subprocess/ytdlp.js";
import { ensureRemoteProxy, type RemoteOperationContext } from "../remote/operation-context.js";
import { collectBinaryVersions } from "../subprocess/versions.js";
import { URMA_VERSION } from "../version.js";
import type { CaptionTrackSummary, ResolvedSource } from "../sources/types.js";
import { parseLocalSnapshot, verifyPinnedLocalVideo } from "../sources/local.js";
import { Ffmpeg } from "../subprocess/ffmpeg.js";
import { startAcquisition } from "./records.js";
import {
  assertRemoteDirectoryWithinBudget,
  withRemoteAcquisitionDirectory,
} from "./remote-budget.js";

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lrm: "", rlm: "",
};

/** One pass, so "&amp;lt;" stays the literal text "&lt;". */
function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,4});/gi, (whole, name: string) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
    const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

function cleanText(value: string): string {
  return decodeEntities(value
    // WebVTT spans, SubRip <font>, and the {\an8}-style overrides many SubRip files carry.
    .replace(/<\/?(?:c|v|i|b|u|s|ruby|rt|lang|font)(?:[.\s][^<>]*)?>/gi, "")
    .replace(/\{\\[^{}]*\}/g, "")
    .replace(/<\d{1,2}:\d{2}(?::\d{2})?\.\d{3}>/g, ""))
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}
function timeMs(value: string): number {
  const pieces = value.replace(",", ".").split(":").map(Number);
  return Math.round(
    pieces.reduce((total, piece) => total * 60 + piece, 0) * 1000,
  );
}

export function parseJson3Captions(
  value: string,
  trackId: string,
): Omit<StoredSegment, "id">[] {
  const document = JSON.parse(value) as {
    events?: Array<Record<string, unknown>>;
  };
  const output: Omit<StoredSegment, "id">[] = [];
  for (const event of document.events ?? []) {
    const startMs = Number(event.tStartMs);
    const durationMs = Number(event.dDurationMs ?? 0);
    const chunks = Array.isArray(event.segs)
      ? (event.segs as Array<Record<string, unknown>>)
      : [];
    const text = cleanText(
      chunks
        .map((chunk) => (typeof chunk.utf8 === "string" ? chunk.utf8 : ""))
        .join(""),
    );
    if (!Number.isFinite(startMs) || !text) continue;
    output.push({
      trackId,
      startMs: Math.max(0, Math.round(startMs)),
      endMs: Math.max(
        Math.round(startMs),
        Math.round(startMs + (Number.isFinite(durationMs) ? durationMs : 0)),
      ),
      text,
      ordinal: output.length,
    });
  }
  return output;
}
/**
 * UTF-16 is announced by a byte-order mark. A file that is mostly not UTF-8 is in some older
 * encoding that cannot be told apart from the bytes, so ask for UTF-8 instead of guessing one.
 */
export function decodeCaptionBytes(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  const text = bytes.toString("utf8");
  const invalid = text.match(/\uFFFD/g)?.length ?? 0;
  if (invalid > 0 && invalid > (text.match(/[^\x00-\x7F\uFFFD]/gu)?.length ?? 0)) {
    throw new UrmaError(
      "CAPTIONS_UNAVAILABLE",
      "This subtitle file is not UTF-8 or UTF-16; save it as UTF-8 and inspect the video again",
    );
  }
  return text;
}
type CaptionCue = Readonly<{ startMs: number; endMs: number; lines: readonly string[] }>;

/** Stored with each track; a change here re-reads cached caption files. */
export const TRANSCRIPT_PARSER = "transcript-parser-v2";
const ROLL_GAP_MS = 1_000;

function carriedLineCount(previous: CaptionCue, cue: CaptionCue): number {
  if (cue.startMs - previous.endMs > ROLL_GAP_MS) return 0;
  for (let count = Math.min(previous.lines.length, cue.lines.length); count > 0; count -= 1) {
    const tail = previous.lines.slice(-count);
    if (tail.every((line, index) => line === cue.lines[index])) return count;
  }
  return 0;
}

/**
 * Rolling captions (YouTube automatic captions, broadcast roll-up) repeat the
 * previous cue's last lines at the top of the next one. Only a track that rolls
 * throughout is rewritten, so a repeated lyric or reply elsewhere is kept.
 */
function withoutRolledLines(cues: readonly CaptionCue[]): readonly CaptionCue[] {
  const carried = cues.map((cue, index) => index === 0 ? 0 : carriedLineCount(cues[index - 1]!, cue));
  const repeating = carried.filter((count) => count > 0).length;
  const scrolling = carried.filter((count, index) => count > 0 && cues[index]!.lines.length > count).length;
  if (scrolling < 2 || repeating * 2 < cues.length - 1) return cues;
  return cues
    .map((cue, index) => ({ ...cue, lines: cue.lines.slice(carried[index]) }))
    .filter((cue) => cue.lines.length > 0);
}

export function parseVttCaptions(
  value: string,
  trackId: string,
): Omit<StoredSegment, "id">[] {
  const blocks = value
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/);
  const cues: CaptionCue[] = [];
  // Lenient about hour digits, the decimal mark and its length, as players are.
  const timing =
    /^\s*(?<start>(?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{1,3})\s+-->\s+(?<end>(?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{1,3})/;
  for (const block of blocks) {
    const lines = block.split("\n");
    // A timing line starts a new cue even without the blank line before it.
    const starts = lines.flatMap((line, index) => timing.test(line) ? [index] : []);
    for (const [position, index] of starts.entries()) {
      const match = lines[index]!.match(timing);
      const body = lines.slice(index + 1, starts[position + 1]);
      // With no blank line between cues, the next SubRip counter is not part of this one.
      if (starts[position + 1] !== undefined && /^\s*\d+\s*$/u.test(body.at(-1) ?? "")) body.pop();
      const text = body.map(cleanText).filter(Boolean);
      if (!match?.groups || text.length === 0) continue;
      cues.push({
        startMs: timeMs(match.groups.start!),
        endMs: timeMs(match.groups.end!),
        lines: text,
      });
    }
  }
  // Reading and neighbouring-cue search go by position, so keep cues in time order.
  return [...withoutRolledLines(cues)].sort((left, right) => left.startMs - right.startMs).map((cue, ordinal) => ({
    trackId,
    startMs: cue.startMs,
    endMs: cue.endMs,
    text: cue.lines.join(" "),
    ordinal,
  }));
}
export function parseSrtCaptions(
  value: string,
  trackId: string,
): Omit<StoredSegment, "id">[] {
  return parseVttCaptions(value, trackId);
}

export function chooseTrack(
  tracks: readonly CaptionTrackSummary[],
  preferredLanguage: string | null = null,
): CaptionTrackSummary | null {
  return (
    [...tracks].sort((a, b) => {
      const preferred = preferredLanguage?.toLowerCase() ?? null;
      const language = (track: CaptionTrackSummary) => {
        const value = track.language.toLowerCase();
        if (preferred && value === preferred) return 0;
        if (preferred && value.split("-")[0] === preferred.split("-")[0]) {
          return 1;
        }
        if (value === "en") return 2;
        if (value.startsWith("en-")) return 3;
        return 4;
      };
      const kind = (track: CaptionTrackSummary) =>
        track.kind === "manual"
          ? 0
          : track.kind === "sidecar"
          ? 1
          : track.kind === "automatic"
          ? 2
          : 3;
      const lexical = a.language < b.language
        ? -1
        : a.language > b.language
        ? 1
        : a.trackRef < b.trackRef
        ? -1
        : a.trackRef > b.trackRef
        ? 1
        : 0;
      const defaultOrder = a.embedded && b.embedded ? Number(b.embedded.default) - Number(a.embedded.default) : 0;
      const streamOrder = a.embedded && b.embedded ? a.embedded.streamIndex - b.embedded.streamIndex : 0;
      return kind(a) - kind(b) || defaultOrder || language(a) - language(b) || streamOrder || lexical;
    })[0] ?? null
  );
}
export function selectTrack(
  source: ResolvedSource,
  requested: string | undefined,
): CaptionTrackSummary {
  if (requested !== undefined) {
    let ref: TrackRef;
    try {
      ref = parseTrackRef(requested);
    } catch (error) {
      throw new UrmaError(
        "INVALID_SOURCE",
        "Caption trackRef is malformed or does not belong to this source revision",
        { cause: error },
      );
    }
    const selected = source.captionTracks.find(
      (track) => track.trackRef === ref,
    );
    if (!selected) {
      throw new UrmaError(
        "INVALID_SOURCE",
        "Caption trackRef is unavailable for this source revision; use a trackRef returned by inspect_video",
      );
    }
    return selected;
  }
  const preferred = typeof source.safeMetadata.originalLanguage === "string"
    ? source.safeMetadata.originalLanguage
    : null;
  const selected = chooseTrack(source.captionTracks, preferred);
  if (!selected) {
    throw new UrmaError(
      "CAPTIONS_UNAVAILABLE",
      "This source has no supported platform, sidecar, or embedded caption track; Urma does not perform speech-to-text",
    );
  }
  return selected;
}
export function transcriptTrackId(trackRef: TrackRef): string {
  return `track:${trackRef.slice("urma:track:".length)}`;
}

function parseCaptions(body: string, extension: string, trackId: string) {
  return extension === ".json3"
    ? parseJson3Captions(body, trackId)
    : extension === ".srt"
    ? parseSrtCaptions(body, trackId)
    : parseVttCaptions(body, trackId);
}

function captionSnapshotConflict(trackRef: TrackRef, reason: string, cause?: unknown): UrmaError {
  return new UrmaError(
    "SOURCE_UNAVAILABLE",
    `Caption track ${trackRef} no longer matches its pinned content; inspect the source with freshness=refresh and use the new investigation`,
    { detail: { refreshRequired: true, reason }, ...(cause === undefined ? {} : { cause }) },
  );
}

export class TranscriptAcquirer {
  constructor(
    readonly config: UrmaConfig,
    readonly store: UrmaStore,
    readonly blobs: BlobStore,
    readonly remoteContext: RemoteOperationContext | null = null,
  ) {}
  async ensure(
    source: ResolvedSource,
    investigationRef: InvestigationRef,
    requestedTrackRef?: string,
    signal?: AbortSignal,
  ): Promise<{
    track: StoredTrack;
    segments: StoredSegment[];
    artifact: StoredArtifact;
    cacheHit: boolean;
  }> {
    const selected = selectTrack(source, requestedTrackRef);
    const trackId = transcriptTrackId(selected.trackRef);
    const cached = this.store
      .listTranscriptTracks(source.sourceRef, source.revision)
      .find((track) => track.id === trackId);
    const artifacts = this.store.listArtifacts(source.sourceRef, source.revision)
      .filter((item) => item.kind === "caption" && item.params.trackId === trackId);
    const storedPin = cached?.metadata.captionArtifactId;
    if (storedPin !== undefined && (typeof storedPin !== "string" || !/^urma:artifact:sha256:[a-f0-9]{64}$/u.test(storedPin))) {
      throw captionSnapshotConflict(selected.trackRef, "caption-binding-invalid");
    }
    const candidates = [...new Set(artifacts.map((item) => item.artifactId))];
    if (storedPin === undefined && candidates.length > 1) {
      throw captionSnapshotConflict(selected.trackRef, "caption-artifacts-conflict");
    }
    const localPin = source.kind === "local" && selected.kind === "sidecar"
      ? parseLocalSnapshot(source.safeMetadata.localSnapshot)?.caption?.artifactId
      : undefined;
    const expectedId = storedPin ?? localPin ?? candidates[0];
    if (cached && expectedId === undefined) {
      throw captionSnapshotConflict(selected.trackRef, "caption-binding-missing");
    }
    if (localPin !== undefined && expectedId !== localPin) {
      throw captionSnapshotConflict(selected.trackRef, "caption-binding-conflict");
    }
    if (cached) {
      const artifact = artifacts.find((item) => item.artifactId === expectedId);
      if (artifact) {
        let legacyBytes: Buffer | undefined;
        let valid = false;
        try {
          if (storedPin === undefined || cached.metadata.parser !== TRANSCRIPT_PARSER) {
            legacyBytes = await this.blobs.read(artifact.artifactId, artifact.blobPath, this.config.limits.resourceBytes);
          } else {
            await this.blobs.verify(artifact.artifactId, artifact.blobPath);
          }
          valid = true;
        } catch (error) {
          if (!(error instanceof UrmaError) || error.code !== "MEDIA_INVALID") throw error;
        }
        if (valid) {
          if (legacyBytes !== undefined) {
            const extension = artifact.mimeType === "application/json" ? ".json3"
              : artifact.mimeType === "application/x-subrip" ? ".srt"
              : artifact.mimeType === "text/vtt" ? ".vtt" : null;
            if (extension === null) throw captionSnapshotConflict(selected.trackRef, "caption-format-invalid");
            let parsed: ReturnType<typeof parseCaptions>;
            try {
              parsed = parseCaptions(decodeCaptionBytes(legacyBytes), extension, trackId);
            } catch (error) {
              throw captionSnapshotConflict(selected.trackRef, "caption-cache-invalid", error);
            }
            this.store.putTranscript({
              ...cached,
              metadata: {
                ...cached.metadata,
                parser: TRANSCRIPT_PARSER,
                segmentCount: parsed.length,
                captionArtifactId: artifact.artifactId,
              },
            }, parsed);
          }
          const acquisition = startAcquisition(this.store, {
            sourceRef: source.sourceRef,
            sourceRevision: source.revision,
            investigationRef,
            operation: "transcript-cache",
            requestKey: `cache:${cached.id}`,
            method: "cache",
            debug: this.config.debug,
          });
          acquisition.succeed({
            networkBytes: 0,
            networkAccountingComplete: true,
            metadata: {
              artifactId: artifact.artifactId,
              trackRef: selected.trackRef,
              providerTrackId: selected.providerTrackId,
              cacheHit: true,
            },
          });
          return {
            track: legacyBytes === undefined
              ? cached
              : this.store.listTranscriptTracks(source.sourceRef, source.revision)
                .find((track) => track.id === trackId)!,
            segments: this.store.listTranscriptSegments(cached.id),
            artifact,
            cacheHit: true,
          };
        }
      }
    }
    if (selected.kind === "unknown" && !selected.embedded) {
      throw new UrmaError(
        "CAPTIONS_UNAVAILABLE",
        "The selected caption track has an unknown origin and cannot be acquired safely; choose a manual, automatic, or sidecar track",
      );
    }
    const local = selected.kind === "sidecar" || selected.embedded !== undefined;
    if (!local) {
      await ensureRemoteProxy(this.remoteContext);
    }
    const requestKey = deterministicRequestKey(
      source.revision,
      "transcript",
      {
        trackRef: selected.trackRef,
        language: selected.language,
        kind: selected.kind,
      },
      "transcript-parser",
    );
    const acquisition = startAcquisition(this.store, {
      sourceRef: source.sourceRef,
      sourceRevision: source.revision,
      investigationRef,
      operation: "acquire-transcript",
      requestKey,
      method: selected.embedded ? "ffmpeg-decode" : local ? "local-file" : "yt-dlp-caption",
      debug: this.config.debug,
    });
    try {
      let body: string;
      let extension: string;
      let bytes: Buffer;
      let inputArtifactId: ArtifactId | undefined;
      if (selected.embedded) {
        const snapshot = source.kind === "local" ? parseLocalSnapshot(source.safeMetadata.localSnapshot) : null;
        if (!snapshot) throw new UrmaError("CAPTIONS_UNAVAILABLE", "Embedded subtitles require a pinned local video; inspect the local file again");
        const video = await verifyPinnedLocalVideo(source.safeMetadata.localSnapshot, this.blobs);
        bytes = await new Ffmpeg(this.config).textSubtitles(video, selected.embedded.streamIndex, signal);
        body = bytes.toString("utf8"); extension = ".vtt"; inputArtifactId = snapshot.video.artifactId;
      } else if (selected.kind === "sidecar") {
        const snapshot = source.kind === "local"
          ? parseLocalSnapshot(source.safeMetadata.localSnapshot)
          : null;
        if (!snapshot?.caption) {
          throw new UrmaError(
            "CAPTIONS_UNAVAILABLE",
            "Local source advertised captions but its pinned sidecar content is unavailable; inspect the source again",
          );
        }
        bytes = await this.blobs.read(
          snapshot.caption.artifactId,
          snapshot.caption.blobPath,
          this.config.limits.resourceBytes,
        );
        body = decodeCaptionBytes(bytes);
        extension = snapshot.caption.extension ??
          `.${selected.formats[0] ?? "vtt"}`.toLowerCase();
      } else {
        const downloaded = await withRemoteAcquisitionDirectory(
          this.config,
          "caption",
          this.config.limits.resourceBytes,
          signal,
          async (temporary, remoteSignal) => {
            const flag = selected.kind === "manual"
              ? "--write-subs"
              : "--write-auto-subs";
            await new YtDlp(this.config, undefined, this.remoteContext).run(
              [
                "--skip-download",
                flag,
                "--sub-langs",
                selected.language,
                "--sub-format",
                selected.formats.length > 0
                  ? `${selected.formats.join("/")}/best`
                  : "json3/vtt/srt/best",
                "--paths",
                temporary,
                "-o",
                "caption.%(ext)s",
                source.canonicalLocator,
              ],
              {
                signal: remoteSignal,
                timeoutMs: this.config.limits.maxRemoteAcquisitionWallMs,
                remote: true,
              },
            );
            await assertRemoteDirectoryWithinBudget(
              temporary,
              this.config.limits.resourceBytes,
              "caption",
            );
            const names = (await readdir(temporary)).filter((item) =>
              /^caption(?:\.[A-Za-z0-9._-]{1,128})?\.(?:json3|vtt|srt)$/u.test(item)
            );
            const preferredNames = selected.formats
              .map((format) => `.${format.toLowerCase()}`)
              .flatMap((suffix) => names.filter((item) => item.toLowerCase().endsWith(suffix)));
            const fallbackNames = names.filter((item) =>
              item.toLowerCase().endsWith(".json3") ||
              item.toLowerCase().endsWith(".vtt") ||
              item.toLowerCase().endsWith(".srt")
            );
            const candidates = preferredNames.length > 0 ? preferredNames : fallbackNames;
            if (candidates.length !== 1) {
              throw new UrmaError(
                "CAPTIONS_UNAVAILABLE",
                candidates.length === 0
                  ? "yt-dlp completed without a JSON3, VTT, or SRT caption artifact; update yt-dlp or choose another captioned source"
                  : "yt-dlp completed with ambiguous caption artifacts for the selected track",
              );
            }
            return {
              bytes: await readFile(path.join(temporary, candidates[0]!)),
              extension: path.extname(candidates[0]!).toLowerCase(),
            };
          },
        );
        bytes = downloaded.bytes;
        body = decodeCaptionBytes(bytes);
        extension = downloaded.extension;
      }
      if (expectedId !== undefined && artifactIdFromSha256(sha256(bytes)) !== expectedId) {
        throw captionSnapshotConflict(selected.trackRef, "caption-content-changed");
      }
      const parsed = parseCaptions(body, extension, trackId);
      if (parsed.length === 0) {
        throw new UrmaError(
          "CAPTIONS_UNAVAILABLE",
          "Caption artifact parsed successfully but contained no textual timestamped segments",
        );
      }
      if (parsed.some((segment) => segment.text.length > 16_000)) {
        throw new UrmaError(
          "OUTPUT_LIMIT_EXCEEDED",
          "Caption artifact contains an individual cue above the 16,000-character safety ceiling; split or repair the caption track before importing it",
        );
      }
      const blob = await this.blobs.put(bytes, () => {
        if (parsed.length === 0) throw new Error("empty captions");
      });
      const acquiredAt = new Date().toISOString();
      const versions = await collectBinaryVersions(
        this.config,
        selected.embedded ? ["ffmpeg"] : local ? [] : ["ytdlp"],
        signal,
      );
      const track: StoredTrack = {
        id: trackId,
        sourceRef: source.sourceRef,
        sourceRevision: source.revision,
        language: selected.language,
        kind: selected.kind as TranscriptKind,
        providerTrackId: selected.providerTrackId,
        acquiredAt,
        metadata: {
          parser: TRANSCRIPT_PARSER,
          segmentCount: parsed.length,
          trackRef: selected.trackRef,
          displayName: selected.displayName,
          captionArtifactId: blob.artifactId,
          ...(selected.embedded ? { embedded: selected.embedded, inputArtifactId } : {}),
        },
      };
      this.store.putTranscript(track, parsed);
      const artifact: StoredArtifact = {
        artifactId: blob.artifactId,
        sourceRef: source.sourceRef,
        sourceRevision: source.revision,
        kind: "caption",
        role: "evidence",
        mimeType: extension === ".json3"
          ? "application/json"
          : extension === ".srt"
          ? "application/x-subrip"
          : "text/vtt",
        sha256: blob.sha256,
        byteSize: blob.byteSize,
        blobPath: blob.relativePath,
        startMs: 0,
        endMs: parsed.at(-1)!.endMs,
        params: {
          trackId,
          trackRef: selected.trackRef,
          language: selected.language,
          kind: selected.kind,
          providerTrackId: selected.providerTrackId,
        },
        producer: {
          version: "transcript-parser",
          urmaVersion: URMA_VERSION,
          ...versions,
          ...(selected.embedded ? { embedded: selected.embedded, inputArtifactId, timeline: "container-origin-relative" } : {}),
        },
        createdAt: acquiredAt,
      };
      this.store.putArtifact(artifact, { requestKey, operation: "transcript" });
      acquisition.succeed({
        networkBytes: local ? 0 : null,
        networkAccountingComplete: local,
        metadata: {
          artifactId: artifact.artifactId,
          trackRef: selected.trackRef,
          providerTrackId: selected.providerTrackId,
          segments: parsed.length,
          ...versions,
        },
      });
      return {
        track,
        segments: this.store.listTranscriptSegments(track.id),
        artifact,
        cacheHit: false,
      };
    } catch (error) {
      acquisition.fail(error);
      throw error;
    }
  }
}
