/**
 * Deterministic number grounding (sportsclawConfig.groundingCheck).
 *
 * The generative checker asks a model whether the draft matches the data; a
 * small local model can wave an invented score through, and it costs a model
 * call. This check needs no model: every number of two or more digits in the
 * answer must appear in the turn's evidence (tool results, host context, the
 * question, caller history, today's date). Numbers written as words ("thirty
 * eight") count like digits. A number said of a full name the looked-up data
 * never contains is unsupported too (numbersOfUnnamedPeople). It stays narrow:
 * one-word names, teams and prose are left to the generative checker, because
 * "Lakers" in an answer is not wrong when the tool said "LAL". A scoreline
 * ("126-119") must also have its two numbers together in one source
 * (unsupportedScorelines), and its margin counts as supported.
 */

const UNITS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const TEENS = ["ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const ORDINAL_UNITS = "first|second|third|fourth|fifth|sixth|seventh|eighth|ninth";
const TENS_WORDS = new RegExp(`\\b(${TENS.join("|")})(?![\\s-]+(?:${ORDINAL_UNITS})\\b)(?:[\\s-]+(${UNITS.join("|")}))?\\b`, "gi");
const TEEN_WORDS = new RegExp(`\\b(${TEENS.join("|")})\\b`, "gi");
/** Number words that are not numbers in sports prose: an even chance, a football team's line-up. */
const IDIOMS = /\b(?:fifty[\s-]fifty|starting eleven)\b/gi;

/**
 * Number words from ten to ninety-nine as digits ("thirty eight" -> "38"), so a model that spells its
 * numbers is checked like one that writes digits. One to nine stay words (one-digit numbers are not
 * checked), and so do ordinals ("twenty-first", "thirteenth") and the idioms above.
 */
function spelledAsDigits(text: string): string {
  return text
    .replace(IDIOMS, "idiom")
    .replace(TENS_WORDS, (_m, tens: string, unit?: string) =>
      String((TENS.indexOf(tens.toLowerCase()) + 2) * 10 + (unit ? UNITS.indexOf(unit.toLowerCase()) + 1 : 0)))
    .replace(TEEN_WORDS, (_m, teen: string) => String(10 + TEENS.indexOf(teen.toLowerCase())));
}

/** Thousands separators removed, so "1,234" and "1234" are the same token; number words become digits. */
function normalize(text: string): string {
  return spelledAsDigits(text.replace(/(\d),(?=\d{3}(?!\d))/g, "$1"));
}

/** Every number in the text: whole tokens, so "99" is not found inside "401909921". */
function numbersIn(text: string): Set<string> {
  return new Set(normalize(text).match(/\d+(?:\.\d+)?/g) ?? []);
}

/** Adds a percent the way an answer writes it: whole (rounded and cut) and to one decimal. */
function addPercent(known: Set<string>, pct: number): void {
  known.add(String(Math.round(pct)));
  known.add(String(Math.floor(pct)));
  known.add(String(Number(pct.toFixed(1))));
}

/**
 * Forms an answer writes a data value in without inventing it:
 * - a decimal rounded to 0, 1 or 2 places (35.857 is said "35.9" or "36");
 * - a price or probability written as a fraction (0.42, 0.425) said as a percent or in cents
 *   ("42%", "42.5¢", rounded "43%");
 * - the implied chance of American odds in the sources (-150 is 60%, +150 is 40%);
 * - two neighbouring chances with the margin taken out (0.545 and 0.498 are 52.3% and 47.7%).
 */
function derivedForms(known: Set<string>, sourceText: string): void {
  for (const token of [...known]) {
    if (!token.includes(".")) continue;
    const value = Number(token);
    for (const places of [0, 1, 2]) known.add(String(Number(value.toFixed(places))));
    if (/^0\.\d{1,3}$/.test(token)) addPercent(known, value * 100);
  }
  const fromOdds: number[] = [];
  for (const m of sourceText.matchAll(/(?<![\w.])([+-]?)(\d{3,5})(?:\.0+)?(?![\d.])/g)) {
    const odds = Number(m[2]);
    // A bare number is odds only next to an "american" or "odds" key; a signed one always.
    if (odds < 100 || (!m[1] && !/(?:american|odds|moneyline)"?\s*:\s*"?$/i.test(sourceText.slice(Math.max(0, (m.index ?? 0) - 16), m.index)))) continue;
    const chance = m[1] === "-" ? odds / (odds + 100) : 100 / (odds + 100);
    addPercent(known, chance * 100);
    fromOdds.push(chance);
  }
  // Two sides' chances with the bookmaker's margin taken out (each over the pair's total), from
  // fractions or odds that stand next to each other in the data, as a game's two sides do.
  const fractions = [...sourceText.matchAll(/(?<![\d.])0?\.\d{2,}(?![\d.])/g)].map((m) => Number(m[0])).filter((p) => p > 0 && p < 1);
  for (const list of [fractions, fromOdds]) {
    for (let i = 0; i + 1 < list.length; i++) {
      const [p, q] = [list[i], list[i + 1]];
      addPercent(known, (p / (p + q)) * 100);
      addPercent(known, (q / (p + q)) * 100);
    }
  }
}

/** A scoreline written in prose, "109-91", "65 - 84" or "126–119": two numbers joined by a dash. */
const SCORELINE = /(?<![\d.:\/–—-])(\d{1,3})\s?[-–—]\s?(\d{1,3})(?![\d:\/%–—-]|\.\d)/g;
/** How far apart, in characters of one source, a scoreline's two numbers may stand and still be one result. */
const SCORELINE_WINDOW = 1_500;

/**
 * The scorelines of a normalized text whose two numbers both have two or more digits. One-digit sides
 * ("2-1", a "20-5" record) are everywhere in the data, so their pairing proves nothing.
 */
function scorelinesIn(text: string): Array<{ line: string; a: string; b: string }> {
  return [...text.matchAll(SCORELINE)]
    .filter((m) => m[1].length >= 2 && m[2].length >= 2)
    .map((m) => ({ line: `${m[1]}-${m[2]}`, a: m[1], b: m[2] }));
}

/** Where a whole number token stands in a text. */
function positionsOf(text: string, token: string): number[] {
  const out: number[] = [];
  const re = new RegExp(`(?<![\\d.])${token.replace(".", "\\.")}(?![\\d]|\\.\\d)`, "g");
  for (const m of text.matchAll(re)) out.push(m.index ?? 0);
  return out;
}

/** True when one source has both numbers of a scoreline close together, as one game's result is written. */
function scorelineInSources(a: string, b: string, normalizedSources: readonly string[]): boolean {
  return normalizedSources.some((src) => {
    const as = positionsOf(src, a);
    if (as.length === 0) return false;
    const bs = a === b ? as : positionsOf(src, b);
    return as.some((x) => bs.some((y) => (a !== b || x !== y) && Math.abs(x - y) <= SCORELINE_WINDOW));
  });
}

/**
 * Scorelines in `answer` whose two numbers each appear somewhere in the sources, but never together.
 *
 * unsupportedNumbers asks only whether each number exists, so an invented "126-119" passes when
 * a long schedule happens to hold a 126 in one game and a 119 in another. A real result has its
 * two scores side by side in one record. Scorelines with a number no source holds are left to
 * unsupportedNumbers, which already reports that number.
 */
export function unsupportedScorelines(answer: string, sources: readonly string[]): string[] {
  const known = numbersIn(sources.join("\n"));
  const normalizedSources = sources.map(normalize);
  const out: string[] = [];
  for (const { line, a, b } of scorelinesIn(normalize(answer))) {
    if (!known.has(a) || !known.has(b) || out.includes(line)) continue;
    if (!scorelineInSources(a, b, normalizedSources)) out.push(line);
  }
  return out;
}

/** A clock time, "2:31" or "2:31:07", not part of a longer run of digits and colons. */
const CLOCK = /(?<![\d:])\d{1,2}:\d{2}(?::\d{2})?(?![\d:])/g;

/**
 * Numbers in `answer` that no source contains. One-digit integers, ordinals
 * ("4th") and list markers ("12." at a line start) are not checked. A number
 * the answer spelled is reported in digits ("twelve" -> "12").
 *
 * `times` are times of day the model was told (see timeSources). They support
 * only that same clock time written in the answer ("It is 2:31 PM"), never a
 * bare number: the minute is not evidence for a score.
 */
export function unsupportedNumbers(answer: string, sources: readonly string[], times: readonly string[] = []): string[] {
  const sourceText = sources.join("\n");
  const known = numbersIn(sourceText);
  derivedForms(known, sourceText);
  const text = normalize(answer);
  // The margin of a scoreline the answer writes from known numbers ("Up 19 (MEM 65 - 84 SAS)") is arithmetic, not a new fact.
  const margins = new Set(scorelinesIn(text)
    .filter(({ a, b }) => known.has(a) && known.has(b))
    .map(({ a, b }) => String(Math.abs(Number(a) - Number(b)))));
  const told = times.flatMap((t) => t.match(CLOCK) ?? []);
  const toldSpans = [...text.matchAll(CLOCK)]
    .filter((m) => told.some((t) => t === m[0] || t.startsWith(m[0] + ":")))
    .map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length]);
  const out: string[] = [];
  for (const { token, at } of checkedNumbers(text)) {
    if (toldSpans.some(([from, to]) => at >= from && at < to)) continue; // the time of day, as told
    if (!known.has(token) && !margins.has(token) && !out.includes(token)) out.push(token);
  }
  return out;
}

/** The numbers of a normalized text that are checked at all: see unsupportedNumbers for what is skipped. */
function* checkedNumbers(text: string): Generator<{ token: string; at: number }> {
  for (const m of text.matchAll(/\d+(?:\.\d+)?/g)) {
    const token = m[0];
    const at = m.index ?? 0;
    const before = text[at - 1] ?? "";
    const after = text.slice(at + token.length, at + token.length + 3);
    if (/\p{L}/u.test(before)) continue; // part of an identifier, e.g. "Q4", "mp3", "H100"
    if (/^(st|nd|rd|th)\b/i.test(after)) continue; // an ordinal, e.g. "4th"
    if (!token.includes(".") && token.length < 2) continue;
    const lineStart = !text.slice(0, at).split("\n").at(-1)!.trim();
    if (lineStart && /^[.)]\s/.test(after)) continue;
    yield { token, at };
  }
}

/** Two or more capitalized words in a row: how a person or a full team name is written. */
const FULL_NAME = /\p{Lu}[\p{L}'’-]*\.?(?:\s+\p{Lu}[\p{L}'’-]*\.?)+/gu;
/** Capitalized words that open a sentence or a date rather than name someone. */
const NOT_A_NAME = new Set([
  "the", "a", "an", "and", "but", "or", "so", "yes", "no", "on", "in", "at", "by", "for", "from", "with", "after", "before",
  "here", "there", "he", "she", "they", "it", "this", "that", "these", "those", "his", "her", "their",
]);
const CALENDAR = new Set([
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
]);

/**
 * Numbers the answer says of someone the data never names.
 *
 * unsupportedNumbers asks only whether a number exists somewhere in the evidence, so a model that
 * invents "Jalen Brunson scored 32 points" passes when 32 is some quarter's score. This asks the
 * other half: in a sentence that carries a number and a full name (two or more capitalized words),
 * the name's last word must appear in `data`. `data` is what was looked up — tool results and host
 * data — not the question: asking about a player is not evidence about him. One-word names are not
 * judged ("Lakers" is fine when the tool said "LAL"), and with no data nothing is.
 */
export function numbersOfUnnamedPeople(answer: string, data: readonly string[]): string[] {
  if (data.length === 0) return [];
  const haystack = data.join("\n").toLowerCase();
  const inData = (word: string): boolean =>
    new RegExp(`(?<![\\p{L}\\d])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\d])`, "u").test(haystack);
  const out: string[] = [];
  for (const sentence of normalize(answer).split(/(?<=[.!?])\s+|\n+/)) {
    const unnamed = [...sentence.matchAll(FULL_NAME)].some((m) => {
      const words = m[0].split(/\s+/).map((w) => w.replace(/\.$/, "").toLowerCase());
      if (words.some((w) => CALENDAR.has(w))) return false;
      while (words.length > 0 && NOT_A_NAME.has(words[0])) words.shift();
      return words.length >= 2 && !inData(words[words.length - 1]);
    });
    if (!unnamed) continue;
    for (const { token } of checkedNumbers(sentence)) if (!out.includes(token)) out.push(token);
  }
  return out;
}

/** The local date as the model was told it, so "today" and the year are supported. No time of day: see timeSources. */
export function dateSources(timeZone: string, now = new Date()): string[] {
  return [
    now.toLocaleDateString("en-US", { timeZone }),
    now.toLocaleDateString("en-US", { timeZone, weekday: "long", year: "numeric", month: "long", day: "numeric" }),
    now.toLocaleDateString("en-CA", { timeZone }),
  ];
}

/** The local time of day as the model was told it, and in 24-hour form, for unsupportedNumbers' `times`. */
export function timeSources(timeZone: string, now = new Date()): string[] {
  return [now.toLocaleTimeString("en-US", { timeZone }), now.toLocaleTimeString("en-GB", { timeZone })];
}
