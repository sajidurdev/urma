const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;
// Also matches relative references such as "segment.m4s?...&upsig=...". Each query
// is taken once and then tested: a lookahead at every "?" is quadratic on hostile text
const QUERY_PATTERN = /\?[^\s"'<>]*/g;
const SIGNED_KEY_PATTERN = /(?:sig(?:nature)?|token|expire|expires|expires_at|hdnts|auth|authorization|x-amz-[^=]{1,64}|x-goog-[^=]{1,64})=/iu;

export function redactText(value: string): string {
  return value.replace(URL_PATTERN, (raw) => {
    try {
      const parsed = new URL(raw);
      if (
        [
          "youtube.com",
          "www.youtube.com",
          "m.youtube.com",
          "youtu.be",
        ].includes(parsed.hostname.toLowerCase())
      ) {
        return `${parsed.protocol}//${parsed.host}${parsed.pathname}[query-redacted]`;
      }
    } catch {
      /* replace malformed URL-shaped diagnostics wholesale */
    }
    return "[remote-url-redacted]";
  }).replace(
    QUERY_PATTERN,
    (query) => SIGNED_KEY_PATTERN.test(query) ? "[query-redacted]" : query,
  );
}

export function redactModelText(value: string): string {
  return redactText(value)
    .replace(/[A-Za-z]:(?:\\{1,2}|\/)[^\s"'<>]*/g, "[local-path-redacted]")
    .replace(
      /(^|[\s"'(])\/(?:[^\s"'<>]+\/)*[^\s"'<>]*/g,
      (_match: string, prefix: string) => `${prefix}[local-path-redacted]`,
    )
    .replace(/(?:\\\\|\/\/)[^\s"'<>]*/g, "[local-path-redacted]");
}

export function redactArgs(args: readonly string[]): string[] {
  return args.map((argument) => redactText(argument));
}
