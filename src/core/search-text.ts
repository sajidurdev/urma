/**
 * How caption text and queries are compared. Every rule comes from Unicode or from the track
 * itself, so no language is listed or treated specially.
 */

const sameLetter = new Intl.Collator("und", { usage: "search", sensitivity: "base" });
const caseFolds = new Map<string, string>();

/**
 * Case folding one character at a time, so the result never depends on its place in a word.
 * Upper then lower also joins spellings such as "ß" and "ss", but only where collation agrees
 * that they are the same letters.
 */
function foldCase(character: string): string {
  let folded = caseFolds.get(character);
  if (folded === undefined) {
    const lower = character.toLowerCase();
    const wider = lower.toUpperCase().toLowerCase();
    folded = wider !== lower && sameLetter.compare(wider, lower) === 0 ? wider : lower;
    caseFolds.set(character, folded);
  }
  return folded;
}

/** Exact matching: compatibility forms, case and invisible format characters do not count. */
export function exactText(value: string): string {
  return Array.from(value.normalize("NFKC"), foldCase)
    .join("")
    // Joiners, soft hyphens and direction marks are invisible; they must not split a word.
    .replace(/\p{Cf}/gu, "")
    // Combining marks stay: in many scripts they are the vowels.
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Returns a function that also drops marks Unicode collation calls optional for that letter,
 * such as accents or vowel points, and keeps the ones that change the letter, such as vowel
 * signs written as marks.
 */
export function looseText(locale: string): (value: string) => string {
  let collator: Intl.Collator;
  const options = { usage: "search", sensitivity: "base" } as const;
  try {
    collator = new Intl.Collator(locale, options);
  } catch {
    collator = new Intl.Collator("und", options);
  }
  const optional = new Map<string, boolean>();
  const isOptional = (letter: string, mark: string) => {
    const pair = letter + mark;
    let value = optional.get(pair);
    if (value === undefined) {
      value = collator.compare(pair.normalize("NFC"), letter) === 0;
      optional.set(pair, value);
    }
    return value;
  };
  return (value) =>
    exactText(value)
      .normalize("NFD")
      .replace(/(\P{M})(\p{M}+)/gu, (_, letter: string, marks: string) =>
        letter + [...marks].filter((mark) => !isOptional(letter, mark)).join(""))
      .normalize("NFC");
}

/** True when a track's own text shows that its script is written without spaces between words. */
export function writtenWithoutSpaces(texts: Iterable<string>): boolean {
  let letters = 0;
  let spaces = 0;
  for (const text of texts) {
    letters += text.match(/\p{L}/gu)?.length ?? 0;
    spaces += text.match(/\s+/gu)?.length ?? 0;
    if (letters >= 4_000) break;
  }
  // Spaced scripts have a space every few letters; unspaced ones only at line breaks or phrases.
  return letters >= 20 && spaces < letters * 0.1;
}
