/**
 * The one word-timing estimator shared by Reader highlighting and caption
 * export. No engine reports word alignment, so word times are interpolated
 * inside each chunk's exact sample-accurate span.
 */

export interface EstimatedWordRange {
  word: string;
  /** Source offsets of the word (`textStart` plus its index in the chunk). */
  start: number;
  end: number;
  startSec: number;
  endSec: number;
}

/** Extra letter-equivalents of time for the pause that follows a word. */
function trailingPauseWeight(word: string): number {
  if (/[.!?…。？！]["'”’)\]」』）]*$/u.test(word)) return 6;
  if (/[,;:—–，；：、]["'”’)\]」』）]*$/u.test(word)) return 3;
  return 0;
}

// Han and kana text has no spaces, so one `\S+` token can be a whole clause.
// Hangul is space-delimited but still segmented, in case a run has no spaces.
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_SINGLE_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

interface TokenSegment {
  text: string;
  index: number;
  isWordLike: boolean;
}

let cachedSegmenter: Intl.Segmenter | null | undefined;

function wordSegmenter(): Intl.Segmenter | null {
  if (cachedSegmenter === undefined) {
    try {
      cachedSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;
    } catch {
      cachedSegmenter = null;
    }
  }
  return cachedSegmenter;
}

/** Without `Intl.Segmenter`: each Han or kana character is a word, other letters group. */
function fallbackSegments(token: string): TokenSegment[] {
  const segments: TokenSegment[] = [];
  let index = 0;
  for (const char of token) {
    const isCjk = CJK_SINGLE_CHAR.test(char);
    const isWordLike = isCjk || /[\p{L}\p{N}]/u.test(char);
    const last = segments.at(-1);
    if (!isCjk && isWordLike && last?.isWordLike && !CJK_SINGLE_CHAR.test(last.text.slice(-1))) {
      last.text += char;
    } else {
      segments.push({ text: char, index, isWordLike });
    }
    index += char.length;
  }
  return segments;
}

/**
 * Splits a space-delimited token into the words inside it. Punctuation trails
 * the word before it, or leads the first word, so a clause-ending "。" keeps
 * its pause weight on the final word.
 */
function splitToken(token: string, tokenStart: number): Array<{ text: string; index: number }> {
  if (!CJK_CHAR.test(token)) return [{ text: token, index: tokenStart }];
  const segmenter = wordSegmenter();
  const segments: TokenSegment[] = segmenter
    ? Array.from(segmenter.segment(token), (part) => ({
      text: part.segment,
      index: part.index,
      isWordLike: part.isWordLike === true,
    }))
    : fallbackSegments(token);

  const words: Array<{ text: string; index: number }> = [];
  // Punctuation before the first word of the token.
  let leadingText = "";
  let leadingIndex = 0;
  for (const segment of segments) {
    const last = words.at(-1);
    if (!segment.isWordLike) {
      if (last) last.text += segment.text;
      else {
        if (!leadingText) leadingIndex = segment.index;
        leadingText += segment.text;
      }
      continue;
    }
    words.push(leadingText
      ? { text: leadingText + segment.text, index: leadingIndex }
      : { text: segment.text, index: segment.index });
    leadingText = "";
  }
  if (leadingText) words.push({ text: leadingText, index: leadingIndex });
  return words.map((word) => ({ text: word.text, index: tokenStart + word.index }));
}

export function estimateWordRanges(
  text: string,
  textStart: number,
  startSec: number,
  endSec: number,
): EstimatedWordRange[] {
  const matches = [...text.matchAll(/\S+/g)].flatMap((match) => splitToken(match[0], match.index));
  if (matches.length === 0 || endSec <= startSec) return [];

  // Speech time tracks letters, plus the pause a voice takes after a comma or
  // a full stop. Without the pause weight the marker ran ahead of the voice
  // after every sentence break inside a multi-sentence passage.
  const weights = matches.map((match) => (
    Math.max(1, match.text.replace(/[^\p{L}\p{N}]/gu, "").length) + trailingPauseWeight(match.text)
  ));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const duration = endSec - startSec;
  let cursorSec = startSec;

  return matches.map((match, index) => {
    const word = match.text;
    const relativeStart = match.index;
    const isLast = index === matches.length - 1;
    const range = {
      word,
      start: textStart + relativeStart,
      end: textStart + relativeStart + word.length,
      startSec: cursorSec,
      endSec: isLast ? endSec : cursorSec + duration * (weights[index] / totalWeight),
    };
    cursorSec = range.endSec;
    return range;
  });
}
