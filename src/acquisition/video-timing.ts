type Rational = Readonly<{ numerator: bigint; denominator: bigint }>;

const VIDEO_TIMING_CONTRACT_VERSION = 3;
const MAX_NUMERIC_TEXT_LENGTH = 128;

export type VideoPtsCoverage = Readonly<{
  start: Rational;
  end: Rational;
  containerStart: Rational;
  startSeconds: number;
  endSeconds: number;
  containerStartSeconds: number;
  containerStartTime: string;
  startPts: string | null;
  endPts: string | null;
  durationTs: string | null;
  timeBase: string | null;
}>;

function gcd(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a === 0n ? 1n : a;
}

function rational(numerator: bigint, denominator: bigint): Rational | null {
  if (denominator === 0n) return null;
  const sign = denominator < 0n ? -1n : 1n;
  const normalizedNumerator = numerator * sign;
  const normalizedDenominator = denominator * sign;
  const divisor = gcd(normalizedNumerator, normalizedDenominator);
  return {
    numerator: normalizedNumerator / divisor,
    denominator: normalizedDenominator / divisor,
  };
}

function add(left: Rational, right: Rational): Rational {
  return rational(
    left.numerator * right.denominator + right.numerator * left.denominator,
    left.denominator * right.denominator,
  )!;
}

function compare(left: Rational, right: Rational): number {
  const difference = left.numerator * right.denominator -
    right.numerator * left.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function secondsValue(value: Rational): number {
  return Number(value.numerator) / Number(value.denominator);
}

function parseInteger(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? BigInt(value) : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (
    text.length > MAX_NUMERIC_TEXT_LENGTH ||
    !/^-?\d+$/u.test(text)
  ) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

function parseDecimal(value: unknown): Rational | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    value = value.toString();
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.length > MAX_NUMERIC_TEXT_LENGTH) return null;
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/u.exec(
    text,
  );
  if (!match) return null;
  const fraction = match[3] ?? "";
  const exponent = Number(match[4] ?? "0");
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) return null;
  const digits = `${match[2]}${fraction}`;
  let numerator = BigInt(digits);
  let denominator = 10n ** BigInt(fraction.length);
  if (exponent > 0) numerator *= 10n ** BigInt(exponent);
  if (exponent < 0) denominator *= 10n ** BigInt(-exponent);
  if (match[1] === "-") numerator = -numerator;
  return rational(numerator, denominator);
}

function parseTimeBase(
  value: unknown,
): { rational: Rational; text: string } | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.length > MAX_NUMERIC_TEXT_LENGTH) return null;
  const match = /^(-?\d+)\/(\d+)$/u.exec(text);
  if (!match) return null;
  const numerator = parseInteger(match[1]);
  const denominator = parseInteger(match[2]);
  if (
    numerator === null ||
    denominator === null ||
    numerator <= 0n ||
    denominator <= 0n
  ) {
    return null;
  }
  const valueRational = rational(numerator, denominator);
  return valueRational === null ? null : {
    rational: valueRational,
    text: `${valueRational.numerator}/${valueRational.denominator}`,
  };
}

function integerText(value: bigint | null): string | null {
  return value === null ? null : value.toString();
}

function buildCoverage(
  start: Rational,
  end: Rational,
  containerStart: Rational,
  containerStartTime: string,
  values: {
    startPts: bigint | null;
    endPts: bigint | null;
    durationTs: bigint | null;
    timeBase: string | null;
  },
): VideoPtsCoverage | null {
  if (compare(end, start) <= 0) return null;
  const startSeconds = secondsValue(start);
  const endSeconds = secondsValue(end);
  const containerStartSeconds = secondsValue(containerStart);
  if (
    !Number.isFinite(startSeconds) ||
    !Number.isFinite(endSeconds) ||
    !Number.isFinite(containerStartSeconds)
  ) {
    return null;
  }
  return {
    start,
    end,
    containerStart,
    startSeconds,
    endSeconds,
    containerStartSeconds,
    containerStartTime,
    startPts: integerText(values.startPts),
    endPts: integerText(values.endPts),
    durationTs: integerText(values.durationTs),
    timeBase: values.timeBase,
  };
}

/** Matroska's per-track DURATION tag, written as HH:MM:SS.nnnnnnnnn */
function parseClockDuration(tags: unknown): Rational | null {
  if (typeof tags !== "object" || tags === null) return null;
  const value = (tags as Record<string, unknown>).DURATION;
  if (typeof value !== "string") return null;
  const match = /^(\d{1,4}):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?$/u.exec(value.trim());
  if (!match) return null;
  const seconds = BigInt(match[1]!) * 3600n + BigInt(match[2]!) * 60n + BigInt(match[3]!);
  return parseDecimal(`${seconds}.${match[4] ?? "0"}`);
}

/** Parse retained presentation-time coverage from the selected video stream */
export function parseVideoStreamCoverage(
  stream: Readonly<Record<string, unknown>>,
  containerStartTime: unknown,
  containerDuration?: unknown,
): VideoPtsCoverage | null {
  if (typeof containerStartTime !== "string") return null;
  const normalizedContainerStartTime = containerStartTime.trim();
  const containerStart = parseDecimal(normalizedContainerStartTime);
  if (containerStart === null) return null;
  const timeBase = parseTimeBase(stream.time_base);
  const startPts = parseInteger(stream.start_pts);
  const durationTs = parseInteger(stream.duration_ts);
  if (
    timeBase !== null &&
    startPts !== null &&
    durationTs !== null &&
    durationTs > 0n
  ) {
    const start = rational(
      startPts * timeBase.rational.numerator,
      timeBase.rational.denominator,
    );
    const duration = rational(
      durationTs * timeBase.rational.numerator,
      timeBase.rational.denominator,
    );
    if (start !== null && duration !== null) {
      const end = add(start, duration);
      return buildCoverage(
        start,
        end,
        containerStart,
        normalizedContainerStartTime,
        {
          startPts,
          endPts: startPts + durationTs,
          durationTs,
          timeBase: timeBase.text,
        },
      );
    }
  }

  const preciseStart = timeBase !== null && startPts !== null
    ? rational(
      startPts * timeBase.rational.numerator,
      timeBase.rational.denominator,
    )
    : null;
  const preciseDuration =
    timeBase !== null && durationTs !== null && durationTs > 0n
      ? rational(
        durationTs * timeBase.rational.numerator,
        timeBase.rational.denominator,
      )
      : null;
  // Without a presentation origin, the source start is unknown; do not assume zero
  const start = preciseStart ?? parseDecimal(stream.start_time);
  // Matroska and WebM report no per-stream duration: use the track's DURATION tag, then the container's.
  // The presentation origin must still come from the stream itself.
  const duration = preciseDuration ?? parseDecimal(stream.duration) ??
    parseClockDuration(stream.tags) ?? parseDecimal(containerDuration);
  if (
    start === null ||
    duration === null ||
    compare(duration, rational(0n, 1n)!) <= 0
  ) {
    return null;
  }
  return buildCoverage(
    start,
    add(start, duration),
    containerStart,
    normalizedContainerStartTime,
    {
      startPts: null,
      endPts: null,
      durationTs: null,
      timeBase: timeBase?.text ?? null,
    },
  );
}

/** Parse retained PTS-aware producer fields for exact media paths */
export function parseStoredVideoCoverage(
  producer: Readonly<Record<string, unknown>>,
): VideoPtsCoverage | null {
  if (producer.validatedVideoTimingVersion !== VIDEO_TIMING_CONTRACT_VERSION) {
    return null;
  }
  const hasPrecisePtsMetadata = [
    producer.validatedVideoStartPts,
    producer.validatedVideoEndPts,
    producer.validatedVideoDurationTs,
  ].some((value) => value !== null && value !== undefined);
  const startPts = parseInteger(producer.validatedVideoStartPts);
  const endPts = parseInteger(producer.validatedVideoEndPts);
  const durationTs = parseInteger(producer.validatedVideoDurationTs);
  const timeBase = parseTimeBase(producer.validatedVideoTimeBase);
  const containerStartTime = typeof producer.validatedContainerStartTime === "string"
    ? producer.validatedContainerStartTime
    : null;
  const containerStart = parseDecimal(containerStartTime);
  if (containerStart === null || containerStartTime === null) return null;
  const derivedEndPts = endPts ??
    (startPts !== null && durationTs !== null && durationTs > 0n
      ? startPts + durationTs
      : null);
  if (
    startPts !== null &&
    derivedEndPts !== null &&
    derivedEndPts > startPts &&
    timeBase !== null
  ) {
    const start = rational(
      startPts * timeBase.rational.numerator,
      timeBase.rational.denominator,
    );
    const end = rational(
      derivedEndPts * timeBase.rational.numerator,
      timeBase.rational.denominator,
    );
    if (start !== null && end !== null) {
      return buildCoverage(
        start,
        end,
        containerStart,
        containerStartTime,
        {
          startPts,
          endPts: derivedEndPts,
          durationTs: durationTs !== null && durationTs > 0n
            ? durationTs
            : derivedEndPts - startPts,
          timeBase: timeBase.text,
        },
      );
    }
  }

  // Reject malformed precise PTS fields instead of falling back to rounded display times
  if (hasPrecisePtsMetadata) return null;

  const start = parseDecimal(producer.validatedVideoStartTime) ??
    parseDecimal(producer.validatedVideoStart);
  const end = parseDecimal(producer.validatedVideoEndTime) ??
    parseDecimal(producer.validatedVideoEnd);
  if (start === null || end === null) return null;
  return buildCoverage(
    start,
    end,
    containerStart,
    containerStartTime,
    {
      startPts: null,
      endPts: null,
      durationTs: null,
      timeBase: null,
    },
  );
}

export function parseStoredBoundedVideoCoverage(
  producer: Readonly<Record<string, unknown>>,
): VideoPtsCoverage | null {
  if (producer.version !== "bounded-section") return null;
  return parseStoredVideoCoverage(producer);
}

export function serializeVideoPtsCoverage(
  coverage: VideoPtsCoverage,
): Readonly<Record<string, unknown>> {
  return {
    validatedVideoTimingVersion: VIDEO_TIMING_CONTRACT_VERSION,
    validatedVideoStart: coverage.startSeconds,
    validatedVideoEnd: coverage.endSeconds,
    validatedContainerStartTime: coverage.containerStartTime,
    validatedVideoStartTime: coverage.startSeconds.toFixed(9),
    validatedVideoEndTime: coverage.endSeconds.toFixed(9),
    validatedVideoStartPts: coverage.startPts,
    validatedVideoEndPts: coverage.endPts,
    validatedVideoDurationTs: coverage.durationTs,
    validatedVideoTimeBase: coverage.timeBase,
  };
}

/** Check a target against PTS coverage; early-frame allowance requires a source-prefix proof. */
export function isTimestampCovered(
  coverage: VideoPtsCoverage,
  nominalLocalMs: number,
  allowFirstFrameBeforeVideoStart = false,
): boolean {
  if (!Number.isSafeInteger(nominalLocalMs) || nominalLocalMs < 0) return false;
  const target = rational(BigInt(nominalLocalMs), 1_000n)!;
  // Include the first retained presentation timestamp and exclude the end
  return (
    (compare(target, coverage.start) >= 0 || allowFirstFrameBeforeVideoStart) &&
    compare(target, coverage.end) < 0
  );
}

/** Full local inputs use times relative to the container origin, including any video delay. */
export function isInputRelativeTimestampCovered(
  coverage: VideoPtsCoverage,
  inputTimeMs: number,
): boolean {
  if (!Number.isSafeInteger(inputTimeMs) || inputTimeMs < 0) return false;
  const origin = coverage.containerStart;
  const target = rational(
    BigInt(inputTimeMs) * origin.denominator + origin.numerator * 1_000n,
    origin.denominator * 1_000n,
  )!;
  // The full input proves its first frame is available for targets before video starts.
  return compare(target, coverage.end) < 0;
}

/** Map a source-local timestamp to FFmpeg's input-relative seek position */
export function physicalSeekMs(
  coverage: VideoPtsCoverage,
  nominalLocalMs: number,
  allowFirstFrameBeforeVideoStart = false,
): number {
  const target = rational(BigInt(nominalLocalMs), 1_000n)!;
  const delta = rational(
    target.numerator * coverage.containerStart.denominator -
      coverage.containerStart.numerator * target.denominator,
    target.denominator * coverage.containerStart.denominator,
  )!;
  const milliseconds = secondsValue(delta) * 1_000;
  if (!Number.isFinite(milliseconds)) {
    throw new RangeError(
      "Container-origin-aware seek was not finite",
    );
  }
  if (milliseconds < 0) {
    if (
      allowFirstFrameBeforeVideoStart &&
      compare(target, coverage.start) < 0
    ) return 0;
    throw new RangeError(
      "Container-origin-aware seek precedes the media input without selecting its first video frame",
    );
  }
  return milliseconds;
}
