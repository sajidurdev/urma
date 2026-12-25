type ModelRecord = Record<string, unknown>;

function record(value: unknown): ModelRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as ModelRecord
    : null;
}

function without(value: ModelRecord, fields: readonly string[]): ModelRecord {
  const result = { ...value };
  for (const field of fields) delete result[field];
  return result;
}

function identityFrom(
  output: ModelRecord,
): { investigationRef: string; stateResource: string } {
  const summary = record(output.stateSummary);
  const investigationRef = typeof output.investigationRef === "string"
    ? output.investigationRef
    : typeof summary?.investigationRef === "string"
    ? summary.investigationRef
    : null;
  const stateResource = typeof output.stateResource === "string"
    ? output.stateResource
    : typeof summary?.stateResource === "string"
    ? summary.stateResource
    : null;
  if (investigationRef === null || stateResource === null) {
    throw new Error(
      "Validated evidence output omitted investigation identity or state resource",
    );
  }
  return { investigationRef, stateResource };
}

function compactCanonical(value: ModelRecord): ModelRecord {
  return without(value, ["mimeType", "byteSize", "cacheHit"]);
}

function compactSearch(output: ModelRecord): void {
  if (typeof output.query !== "string" || !Array.isArray(output.hits)) return;
  output.hits = output.hits.map((hit) => {
    const value = record(hit);
    if (value === null || !Array.isArray(value.context)) return hit;
    let matchingCueRemoved = false;
    return {
      ...value,
      context: value.context.filter((entry) => {
        const context = record(entry);
        const isMatchingCue = context !== null &&
          context.startMs === value.startMs &&
          context.endMs === value.endMs &&
          context.text === value.text;
        if (isMatchingCue && !matchingCueRemoved) {
          matchingCueRemoved = true;
          return false;
        }
        return true;
      }),
    };
  });
}

function compactOverview(output: ModelRecord): void {
  delete output.requestedCount;
  delete output.interval;
  delete output.cacheHit;
  const artifact = record(output.artifact);
  if (artifact !== null) {
    output.artifact = without(artifact, ["mimeType", "byteSize"]);
  }
  if (Array.isArray(output.cells)) {
    output.cells = output.cells.map((cell) => {
      const value = record(cell);
      return value === null ? cell : without(value, ["artifactId", "resource"]);
    });
  }
  const sampling = record(output.sampling);
  if (sampling !== null) {
    output.sampling = without(sampling, [
      "requestedCount",
      "adjacentSpacingMs",
      "resolutionMs",
    ]);
  }
}

function compactFrameFields(output: ModelRecord): void {
  if (Array.isArray(output.frames)) {
    output.frames = output.frames.map((frame) => {
      const value = record(frame);
      return value === null ? frame : compactCanonical(value);
    });
  }
  if (Array.isArray(output.cells)) {
    output.cells = output.cells.map((cell) => {
      const value = record(cell);
      return value === null ? cell : compactCanonical(value);
    });
  }
  const panel = record(output.panel);
  if (panel !== null) {
    output.panel = without(panel, ["mimeType", "byteSize", "cacheHit"]);
  }
}

function compactSchedule(output: ModelRecord): void {
  const schedule = record(output.schedule);
  if (schedule !== null) {
    output.schedule = without(schedule, ["policyVersion"]);
  }
  if (Array.isArray(output.slots)) {
    output.slots = output.slots.map((slot) => {
      const value = record(slot);
      if (value === null) return slot;
      const compact = without(value, ["timing"]);
      return compact.status === "success"
        ? compactCanonical(compact)
        : compact;
    });
  }
  if (Array.isArray(output.cells)) {
    output.cells = output.cells.map((cell) => {
      const value = record(cell);
      return value === null ? cell : compactCanonical(value);
    });
  }
  const panel = record(output.panel);
  if (panel !== null) {
    output.panel = without(panel, ["mimeType", "byteSize", "cacheHit"]);
  }
}

/** Select public MCP fields from a validated service result. */
export function projectMcpOutput(raw: ModelRecord): ModelRecord {
  const identity = identityFrom(raw);
  const output = without(raw, ["stateSummary"]);
  Object.assign(output, identity);

  if (typeof output.query === "string") {
    compactSearch(output);
  } else if (output.role === "locator") {
    compactOverview(output);
  } else if (output.kind === "scheduled_exact_points") {
    compactSchedule(output);
  } else if (Array.isArray(output.frames) || Array.isArray(output.cells)) {
    compactFrameFields(output);
  }
  return output;
}

const tenth = (value: unknown) => Math.round(Number(value) * 10) / 10;
const thousandth = (value: unknown) => Math.round(Number(value) * 1_000) / 1_000;

/** Drops fields that say nothing: absent, null, false and empty lists. */
function clean(value: ModelRecord): ModelRecord {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) =>
    entry !== undefined && entry !== null && entry !== false && !(Array.isArray(entry) && entry.length === 0)));
}
const records = (value: unknown): ModelRecord[] =>
  Array.isArray(value) ? value.map((entry) => record(entry) ?? {}) : [];
const boxOf = (value: unknown) => {
  const box = record(value);
  return box === null ? undefined : { x: tenth(box.x), y: tenth(box.y), w: tenth(box.w), h: tenth(box.h) };
};
/** A caption cue on one line: "start-end text", in milliseconds. */
const cue = (value: ModelRecord) => `${String(value.startMs)}-${String(value.endMs)} ${String(value.text).replace(/\s+/gu, " ")}`;

/** The requested time, with the decoded frame's own time only where it differs. */
function frameTime(frame: ModelRecord): unknown {
  const atMs = Number(frame.atMs ?? frame.requestedAtMs ?? frame.timestampMs);
  const shownMs = Math.round(Number(record(frame.selectedFrame)?.presentationTimeMs ?? atMs));
  return shownMs === atMs ? atMs : { atMs, shownMs };
}

function inspectView(output: ModelRecord): ModelRecord {
  const source = record(output.source) ?? {};
  const captionTracks = records(output.captionTracks);
  return {
    investigationRef: output.investigationRef,
    sourceRef: output.sourceRef,
    title: source.title,
    durationMs: source.durationMs,
    audio: record(output.capabilities)?.audio === true,
    ...clean({
      chapters: records(source.chapters).map((chapter) => [chapter.startMs, chapter.title]),
      moreChapters: source.chaptersPartial,
      captionTrackCount: output.captionTracksPartial === true ? output.captionTrackCount : undefined,
    }),
    // Listed even when empty, so it is clear there are no captions to read.
    captions: captionTracks.map((track) => clean({ trackRef: track.trackRef, language: track.language,
      kind: track.kind, name: track.displayName })),
  };
}

function searchView(output: ModelRecord): ModelRecord {
  const track = record(output.track) ?? {};
  return {
    investigationRef: output.investigationRef,
    track: `${String(track.language)} ${String(track.kind)}`,
    hits: records(output.hits).map((hit) => clean({ startMs: hit.startMs, endMs: hit.endMs, text: hit.text,
      context: records(hit.context).map(cue), queries: hit.matchedQueries })),
    ...clean({
      closeMatchOnly: String(output.matchSemantics).includes("ignored"),
      partial: output.partial,
      omittedHits: output.omittedHits === 0 ? undefined : output.omittedHits,
      miss: output.missMeaning,
    }),
  };
}

function readView(output: ModelRecord): ModelRecord {
  const track = record(output.track) ?? {};
  return {
    investigationRef: output.investigationRef,
    track: `${String(track.language)} ${String(track.kind)}`,
    cues: records(output.segments).map(cue),
    ...clean({ partial: output.partial, nextCursor: output.nextCursor }),
  };
}

function overviewView(output: ModelRecord): ModelRecord {
  const relation = record(record(output.sampling)?.sampleReuse)?.relation;
  return {
    investigationRef: output.investigationRef,
    // In reading order across the image; samples only, not every change.
    sampleTimesMs: records(output.cells).map((cell) => cell.timestampMs),
    ...clean({ sameAsBefore: relation === "same-samples", rulers: output.rulers }),
  };
}

function discoveryView(discovery: ModelRecord): ModelRecord {
  const survey = record(discovery.survey) ?? {};
  const shots = record(discovery.shots);
  const starts = Array.isArray(shots?.startsMs) ? shots.startsMs.map((time) => Math.round(Number(time))) : [];
  return clean({
    selection: discovery.selection,
    changeTimesMs: discovery.changeTimesMs,
    shotStartsMs: starts,
    shotCount: shots !== null && Number(shots.count) > starts.length ? shots.count : undefined,
    notShown: discovery.omittedCandidateCount === 0 ? undefined : discovery.omittedCandidateCount,
    // Where only part of the frame changed, the crop that shows it.
    changedAreas: records(discovery.candidates).flatMap((candidate) => {
      const crop = boxOf(record(candidate.largestRegion)?.suggestedCrop);
      return crop !== undefined && crop.w * crop.h < 5_000 ? [{ atMs: candidate.requestedAtMs, crop }] : [];
    }),
    approximate: records(discovery.candidates).filter((candidate) => candidate.exactFrame === false)
      .map((candidate) => candidate.requestedAtMs),
    sampledBecause: shots === null ? survey.fallbackReason : undefined,
    largestGapMs: survey.largestGapMs === null ? undefined : Math.round(Number(survey.largestGapMs)),
    movingIntervals: records(survey.busyIntervals).map((entry) =>
      [Math.round(Number(entry.startMs)), Math.round(Number(entry.endMs))]),
    tryExcludeRegion: boxOf(survey.suggestedExcludeRegion),
    excludedRegions: discovery.excludedRegions,
  });
}

function framesView(output: ModelRecord): ModelRecord {
  const slots = records(output.slots);
  const cells = records(output.cells);
  const frames = records(output.frames);
  const panel = record(output.panel);
  const first = frames[0] ?? cells.find((cell) => cell.crop !== undefined) ?? slots.find((slot) => slot.crop !== undefined);
  const hints = record(output.diffHints);
  const groups = records(record(output.deduplication)?.groups);
  const refinement = record(output.refinement);
  const discovery = record(output.discovery);
  const shown = output.kind === "scheduled_exact_points"
    ? slots.map((slot) => slot.status === "success" ? frameTime(slot)
      : clean({ atMs: slot.requestedAtMs, status: slot.status, error: record(slot.error)?.code }))
    : (cells.length ? cells : frames).map(frameTime);
  return {
    investigationRef: output.investigationRef,
    // In image order: one per image, or left to right and top to bottom in a panel.
    framesMs: shown,
    ...clean({
      panel: panel === null ? undefined : true,
      crop: boxOf(record(first?.crop)?.requested ?? first?.crop),
      nextCursor: output.nextCursor,
      remaining: output.remainingTargetCount === 0 ? undefined : output.remainingTargetCount,
      discovery: discovery === null ? undefined : discoveryView(discovery),
      differences: records(hints?.comparisons).map((comparison) => {
        const delta = record(comparison.delta);
        return clean({ fromMs: comparison.fromRequestedAtMs, toMs: comparison.toRequestedAtMs,
          unavailable: comparison.reason,
          changed: delta === null ? undefined : thousandth(delta.changedPixelRatio),
          areas: records(delta?.regions).map((region) => boxOf(region.suggestedCrop ?? region)),
          moreAreas: delta === null || delta.omittedRegionCount === 0 ? undefined : delta.omittedRegionCount });
      }),
      sameImage: groups.map((group) => records(group.members).map((member) => member.requestedAtMs))
        .filter((times) => times.length > 1),
      refinement: refinement === null ? undefined : clean({ exhausted: refinement.exhausted,
        largestGapsMs: records(record(refinement.remainingGaps)?.largestGaps).map((gap) => [gap.startMs, gap.endMs]) }),
    }),
  };
}

/**
 * What an agent reads. Some clients show the model only `content` and others only
 * `structuredContent`, dropping the images, so each result is one small JSON text block that says
 * what the images and next steps need, followed by the images.
 */
export function agentView(output: ModelRecord): ModelRecord {
  if (Array.isArray(output.captionTracks)) return inspectView(output);
  if (Array.isArray(output.hits)) return searchView(output);
  if (Array.isArray(output.segments)) return readView(output);
  if (output.role === "locator") return overviewView(output);
  return framesView(output);
}
