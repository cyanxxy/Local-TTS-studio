/**
 * English eSpeak NG phonemization for the browser models that phonemize
 * without kokoro-js (Kitten, Paradee, Piper). It reuses the phonemizer 1.2.1
 * build that kokoro-js also embeds (its voice list is limited to English).
 * Workers pass in PHONEMIZER_MODULE_URL from src/lib/onnxWasmAssets.ts, which
 * vite.kokoroAssets.ts serves unbundled beside kokoro.web.js, so the
 * Emscripten runtime never passes through Rolldown or dependency pre-bundling
 * and this module stays importable anywhere (tests, chunk planners). Every
 * worker that loads it gets its own eSpeak instance.
 */

/** phonemizer's `phonemize(text, language)`: one IPA string per output line. */
export type EspeakPhonemize = (text: string, language?: string) => Promise<string[]>;

export const ESPEAK_AMERICAN_ENGLISH = "en-us";

/**
 * eSpeak drops punctuation, but these models were trained on phonemes with it
 * kept in place (the Python phonemizer's preserve_punctuation). These are the
 * marks both that phonemizer and kokoro-js 1.2.1 preserve.
 */
export const PRESERVED_PUNCTUATION = ";:,.!?¡¿—…\"«»“”(){}[]";

const PUNCTUATION_RUN = new RegExp(
  `(?:\\s*[${PRESERVED_PUNCTUATION.replace(/[\]\\^-]/g, "\\$&")}]+\\s*)+`,
  "g",
);

export interface PhonemeSegment {
  /** Source range in the text that was phonemized. */
  textStart: number;
  textEnd: number;
  /** The range those characters became in PhonemizedText.phonemes. */
  phonemeStart: number;
  phonemeEnd: number;
  /** Punctuation runs (with their surrounding whitespace) are copied through verbatim. */
  punctuation: boolean;
}

export interface PhonemizedText {
  phonemes: string;
  /** Contiguous, in order, and covering the whole input text. */
  segments: PhonemeSegment[];
}

interface PhonemizerModule {
  phonemize?: unknown;
}

let loaded: { moduleUrl: string; promise: Promise<EspeakPhonemize> } | null = null;

/** Load (once per worker) the unbundled phonemizer build at `moduleUrl`. A failed load can be retried. */
export function loadEspeakPhonemizer(moduleUrl: string): Promise<EspeakPhonemize> {
  if (loaded?.moduleUrl !== moduleUrl) {
    const promise = (import(/* @vite-ignore */ moduleUrl) as Promise<PhonemizerModule>)
      .then((module) => {
        if (typeof module.phonemize !== "function") {
          throw new Error("The phonemizer module does not export phonemize().");
        }
        return module.phonemize as EspeakPhonemize;
      })
      .catch((error: unknown) => {
        if (loaded?.promise === promise) loaded = null;
        throw error;
      });
    loaded = { moduleUrl, promise };
  }
  return loaded.promise;
}

function splitPunctuationRuns(text: string): Array<{ start: number; end: number; punctuation: boolean }> {
  const runs: Array<{ start: number; end: number; punctuation: boolean }> = [];
  let cursor = 0;
  for (const match of text.matchAll(PUNCTUATION_RUN)) {
    const end = match.index + match[0].length;
    // Keep "4.50", "1,000" and "10:30" whole: eSpeak reads them as one number,
    // while splitting them would make "4.50" sound like "4. 50".
    if (/^[.,:]$/.test(match[0]) && /\d/.test(text[match.index - 1] ?? "") && /\d/.test(text[end] ?? "")) continue;
    if (cursor < match.index) runs.push({ start: cursor, end: match.index, punctuation: false });
    runs.push({ start: match.index, end, punctuation: true });
    cursor = end;
  }
  if (cursor < text.length) runs.push({ start: cursor, end: text.length, punctuation: false });
  return runs;
}

function spellOutMoney(value: string): string {
  const unit = value[0] === "$" ? "dollar" : "pound";
  const amount = value.slice(1);
  if (Number.isNaN(Number(amount))) return `${amount} ${unit}s`;
  if (!amount.includes(".")) return `${amount} ${unit}${amount === "1" ? "" : "s"}`;
  const [whole, fraction] = amount.split(".");
  const cents = parseInt(fraction.padEnd(2, "0"), 10);
  const centUnit = value[0] === "$" ? (cents === 1 ? "cent" : "cents") : (cents === 1 ? "penny" : "pence");
  return `${whole} ${unit}${whole === "1" ? "" : "s"} and ${cents} ${centUnit}`;
}

/**
 * kokoro-js 1.2.1's money rules (Apache-2.0): drop digit-group commas, then
 * spell amounts out ("$4.50" -> "4 dollars and 50 cents"). eSpeak alone reads
 * "$4.50" as "dollar four point five zero".
 */
export function spellOutCurrency(text: string): string {
  return text
    .replace(/(?<=\d),(?=\d)/g, "")
    .replace(/[$£]\d+(?:\.\d+)?(?: hundred| thousand| (?:[bm]|tr)illion)*\b|[$£]\d+\.\d\d?\b/gi, spellOutMoney);
}

function splitNumber(value: string): string {
  if (value.includes(".")) return value;
  if (value.includes(":")) {
    const [hours, minutes] = value.split(":").map(Number);
    if (minutes === 0) return `${hours} o'clock`;
    return minutes < 10 ? `${hours} oh ${minutes}` : `${hours} ${minutes}`;
  }
  const year = parseInt(value.slice(0, 4), 10);
  if (year < 1100 || year % 1000 < 10) return value;
  const left = value.slice(0, 2);
  const right = parseInt(value.slice(2, 4), 10);
  const suffix = value.endsWith("s") ? "s" : "";
  if (year % 1000 >= 100 && year % 1000 <= 999) {
    if (right === 0) return `${left} hundred${suffix}`;
    if (right < 10) return `${left} oh ${right}${suffix}`;
  }
  return `${left} ${right}${suffix}`;
}

function pointNumber(value: string): string {
  const [whole, fraction] = value.split(".");
  return `${whole} point ${fraction.split("").join(" ")}`;
}

const MONTH_NAMES = "January|February|March|April|May|June|July|August|September|October|November|December"
  + "|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec";
/** Words right before a four-digit number that make it a year rather than a quantity. */
const YEAR_CUE_BEFORE = new RegExp(
  `(?:\\b(?:in|since|from|until|till|before|after|during|circa|year|early|late|mid|${MONTH_NAMES})\\.?(?:\\s+\\d{1,2}(?:st|nd|rd|th)?)?)\\s+$`,
  "i",
);
const YEAR_CUE_AFTER = /^\s*(?:AD|BC|BCE|CE)\b/;

export interface NumberRuleOptions {
  /**
   * "all" (kokoro-js): every four-digit number is said as a year ("1250" ->
   * "12 50"). "contextual": only a decade ("1980s") or a number after a year
   * cue ("in 1984", "March 1999") or before an era ("1066 AD"); other
   * four-digit numbers are quantities, left for eSpeak to read.
   */
  years?: "all" | "contextual";
}

/**
 * kokoro-js 1.2.1's number rules (Apache-2.0), in its order: years and clock
 * times split the way they are said ("1984" -> "19 84", "10:05" -> "10 oh 5"),
 * money spelled out, decimals read digit by digit after "point", and digit
 * ranges read with "to". Every rule stays inside a run of words, so a caller
 * may apply it to each run separately (phonemizeKeepingPunctuation's
 * prepareRun) without moving source offsets.
 */
export function spellOutNumbers(text: string, { years = "all" }: NumberRuleOptions = {}): string {
  const withYearsAndTimes = text.replace(
    /\d*\.\d+|\b\d{4}s?\b|(?<!:)\b(?:[1-9]|1[0-2]):[0-5]\d\b(?!:)/g,
    (match: string, offset: number) => {
      const isYearCandidate = /^\d{4}s?$/.test(match);
      if (isYearCandidate && years === "contextual" && !match.endsWith("s")
        && !YEAR_CUE_BEFORE.test(text.slice(0, offset))
        && !YEAR_CUE_AFTER.test(text.slice(offset + match.length))) {
        return match;
      }
      return splitNumber(match);
    },
  );
  return spellOutCurrency(withYearsAndTimes)
    .replace(/\d*\.\d+/g, pointNumber)
    .replace(/(?<=\d)-(?=\d)/g, " to ");
}

export interface PhonemizeOptions {
  /** eSpeak voice; American English by default. */
  language?: string;
  /** Rewrites each run of words just before eSpeak sees it, such as spellOutCurrency. */
  prepareRun?: (run: string) => string;
}

/**
 * Phonemize English text the way kokoro-js does: split out punctuation runs,
 * send only the words between them to eSpeak, and splice the punctuation back
 * in unchanged. The returned segments map every source range to its phonemes,
 * which is what word timing needs.
 */
export async function phonemizeKeepingPunctuation(
  text: string,
  phonemize: EspeakPhonemize,
  { language = ESPEAK_AMERICAN_ENGLISH, prepareRun = (run) => run }: PhonemizeOptions = {},
): Promise<PhonemizedText> {
  let phonemes = "";
  const segments: PhonemeSegment[] = [];
  // Sequential on purpose: phonemizer switches eSpeak's voice on every call.
  for (const run of splitPunctuationRuns(text)) {
    const source = text.slice(run.start, run.end);
    let output = source;
    if (!run.punctuation && source.trim()) {
      // A curly apostrophe would split "don’t" into two eSpeak words.
      output = (await phonemize(prepareRun(source.replace(/[‘’]/g, "'")), language)).join(" ");
    }
    segments.push({
      textStart: run.start,
      textEnd: run.end,
      phonemeStart: phonemes.length,
      phonemeEnd: phonemes.length + output.length,
      punctuation: run.punctuation,
    });
    phonemes += output;
  }
  return { phonemes, segments };
}
