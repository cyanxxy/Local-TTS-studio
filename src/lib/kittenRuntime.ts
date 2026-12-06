/**
 * Kitten TTS 2 nano / pico / mini (KittenML, Apache-2.0; StyleTTS 2 family)
 * on one onnxruntime-web session per size. Each size was trained on misaki
 * phonemes (kittenml's kittentts2_tiny front end: misaki's lexicon with an
 * eSpeak fallback, then phonemize_v1's FOLD table and the model's vocab.json).
 * The browser has eSpeak but not misaki's lexicon, so the front end here is
 * the one Paradee ships for the same alphabet: eSpeak American English,
 * kokoro-js's fixes and misaki's own eSpeak-to-misaki table, applied to each
 * run of words so word timings keep exact source offsets.
 *
 * Graph I/O (all three sizes): input_ids int64[1, T], style float32[1, 256],
 * speed float32[1] in; waveform float32[N] at 24 kHz and durations int64[T]
 * (frames per input token, 600 samples each) out. Tokens are
 * [0] + phonemes + [10 ("…"), 0], and the style row is chosen by token count.
 */
import * as ort from "onnxruntime-web/webgpu";
import { chunkKittenText, KITTEN_CACHE_NAME, KITTEN_MAX_CHUNK_CHARACTERS } from "./phonemeModels";
import {
  phonemizeKeepingPunctuation,
  spellOutNumbers,
  type EspeakPhonemize,
  type PhonemeSegment,
  type PhonemizedText,
} from "./espeakPhonemizer";
import { americanEspeakToMisaki } from "./misakiPhonemes";
import { KITTEN_STYLE_DIMENSION, type KittenStyleTable } from "./kittenVoices";
import {
  ChunkTooLongError,
  disposeOutputs,
  finiteWaveform,
  idsTensor,
  STYLE_TTS_MAX_INPUT_TOKENS,
  STYLE_TTS_SAMPLE_RATE,
  trimNearSilence,
  type StyleTtsSession,
  type WordTiming,
} from "./styleTtsRuntime";

export { chunkKittenText, KITTEN_CACHE_NAME, KITTEN_MAX_CHUNK_CHARACTERS };
export const KITTEN_SAMPLE_RATE = STYLE_TTS_SAMPLE_RATE;

const PAD_ID = 0;
/** "…", which upstream appends before the closing pad. */
const END_ID = 10;
/**
 * English always filters with the v1 symbol set, even on the v2 mini model
 * (v2 only adds U+0289 on an unused id); upstream's v2 fold_extra then runs
 * on symbols the filter has already removed, so English needs nothing more.
 */
const NON_ENGLISH_SYMBOLS = new Set(["ʉ"]);

/**
 * phonemize_v1.FOLD: marks eSpeak emits that the vocab has no row for, folded
 * onto the nearest symbol it has, as in training. Applied to every run.
 */
const FOLD: ReadonlyArray<readonly [string, string]> = [
  ["̪", ""], ["̩", ""], ["̍", ""], ["̯", ""],
  ["ɭ", "l"], ["ɫ", "l"], ["ɵ", "ø"], ["ε", "ɛ"],
  ["\u0005", ""], ["\u0006", ""], ["\u0007", ""], ["\u0008", ""],
  ["{", ""], ["}", ""], ["[", ""], ["]", ""],
  ["¿", ""], ["¡", ""],
  [" ", " "],
];

function fold(phonemes: string): string {
  let result = phonemes;
  for (const [from, to] of FOLD) if (result.includes(from)) result = result.split(from).join(to);
  return result;
}

/**
 * Rewrite each run's eSpeak phonemes in misaki's alphabet. Punctuation runs
 * keep their marks with any whitespace collapsed to one space, the way misaki
 * separates tokens; their segments still cover their full source range.
 */
export function kittenMisakiPhonemes(phonemized: PhonemizedText): PhonemizedText {
  let phonemes = "";
  const segments: PhonemeSegment[] = [];
  for (const segment of phonemized.segments) {
    const source = phonemized.phonemes.slice(segment.phonemeStart, segment.phonemeEnd);
    const output = segment.punctuation
      ? fold(source).replace(/\s+/g, " ")
      : fold(source.trim() ? americanEspeakToMisaki(source) : source.replace(/\s+/g, " "));
    segments.push({ ...segment, phonemeStart: phonemes.length, phonemeEnd: phonemes.length + output.length });
    phonemes += output;
  }
  return { phonemes, segments };
}

/** vocab.json without the symbols English never uses. */
export function englishKittenVocabulary(vocabulary: ReadonlyMap<string, number>): ReadonlyMap<string, number> {
  return new Map([...vocabulary].filter(([symbol]) => !NON_ENGLISH_SYMBOLS.has(symbol)));
}

export interface KittenTokens {
  ids: number[];
  /** Per id, the index in the phoneme string it came from; -1 for the pads and the end marker. */
  phonemeOffsets: number[];
}

/**
 * kittentts2_tiny `_tokens`: every symbol the vocab has, in order, between a
 * leading pad and [END, pad]. Symbols outside the vocab are dropped, and the
 * string is stripped first, as upstream's phonemize() does.
 */
export function tokenizeKittenPhonemes(phonemes: string, vocabulary: ReadonlyMap<string, number>): KittenTokens {
  const ids = [PAD_ID];
  const phonemeOffsets = [-1];
  const start = phonemes.length - phonemes.trimStart().length;
  const end = phonemes.trimEnd().length;
  let offset = start;
  for (const symbol of phonemes.slice(start, Math.max(start, end))) {
    const id = vocabulary.get(symbol);
    if (id !== undefined) {
      ids.push(id);
      phonemeOffsets.push(offset);
    }
    offset += symbol.length;
  }
  ids.push(END_ID, PAD_ID);
  phonemeOffsets.push(-1, -1);
  return { ids, phonemeOffsets };
}

/** Ids for pads, punctuation and spaces: tokens no phoneme is spoken for. */
export function kittenSilentIds(vocabulary: ReadonlyMap<string, number>): ReadonlySet<number> {
  const silent = new Set([PAD_ID, END_ID]);
  for (const [symbol, id] of vocabulary) if (/^[\s\p{P}]$/u.test(symbol)) silent.add(id);
  return silent;
}

const SILENCE_FLOOR_RMS = 0.005;
const SILENCE_RELATIVE_RMS = 0.05;
const SILENCE_MARGIN_FRAMES = 3;
/** Upstream fades each chunk in and out over about 5 ms (120 samples at 24 kHz). */
const FADE_SAMPLES = 120;

export interface FrameRange {
  start: number;
  end: number;
  /** Samples per duration frame. */
  frameSamples: number;
}

/**
 * Where to cut the waveform. The leading pad lasts a fraction of a second of
 * near-silence and the trailing punctuation/end/pad tokens a few frames, so
 * trim silence (keeping a 75 ms margin) but never past those tokens, which
 * keeps every spoken phoneme. Returns null when durations do not tile the
 * waveform in whole frames.
 */
export function kittenSpeechFrames(
  samples: Float32Array,
  ids: readonly number[],
  durations: readonly number[],
  silentIds: ReadonlySet<number>,
): FrameRange | null {
  const frameCount = durations.reduce((sum, frames) => sum + frames, 0);
  if (frameCount === 0 || samples.length % frameCount !== 0) return null;
  const frameSamples = samples.length / frameCount;

  const rms = new Float32Array(frameCount);
  let peak = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    let energy = 0;
    for (let index = frame * frameSamples; index < (frame + 1) * frameSamples; index += 1) {
      energy += samples[index] * samples[index];
    }
    rms[frame] = Math.sqrt(energy / frameSamples);
    peak = Math.max(peak, rms[frame]);
  }
  const threshold = Math.max(SILENCE_FLOOR_RMS, peak * SILENCE_RELATIVE_RMS);
  let firstLoud = frameCount;
  let lastLoud = -1;
  for (let frame = 0; frame < frameCount; frame += 1) {
    if (rms[frame] < threshold) continue;
    firstLoud = Math.min(firstLoud, frame);
    lastLoud = frame;
  }

  let trailingSilentFrames = 0;
  for (let token = ids.length - 1; token > 0 && silentIds.has(ids[token]); token -= 1) {
    trailingSilentFrames += durations[token];
  }
  const start = Math.min(durations[0], Math.max(0, firstLoud - SILENCE_MARGIN_FRAMES));
  const end = Math.max(frameCount - trailingSilentFrames, Math.min(frameCount, lastLoud + 1 + SILENCE_MARGIN_FRAMES));
  return { start, end: Math.max(start, end), frameSamples };
}

function wordRanges(text: string, offset: number): Array<{ start: number; end: number }> {
  return Array.from(text.matchAll(/\S+/g), (match) => ({
    start: offset + match.index,
    end: offset + match.index + match[0].length,
  }));
}

/**
 * Exact word timings from the duration output. Each phoneme word is matched
 * to its source word when a text run phonemizes to the same number of words;
 * otherwise (numbers, abbreviations, merged function words) the run's exact
 * span is shared out by source word length.
 */
export function kittenWordTimings(
  text: string,
  phonemized: PhonemizedText,
  tokens: KittenTokens,
  durations: readonly number[],
  speech: FrameRange,
): WordTiming[] {
  const tokenStarts: number[] = [];
  let frame = 0;
  for (const value of durations) {
    tokenStarts.push(frame);
    frame += value;
  }
  const toSeconds = (value: number) =>
    (Math.max(speech.start, Math.min(speech.end, value)) - speech.start) * speech.frameSamples / KITTEN_SAMPLE_RATE;

  const timings: WordTiming[] = [];
  let token = 0;
  for (const segment of phonemized.segments) {
    if (segment.punctuation) continue;
    const phonemeWords = wordRanges(phonemized.phonemes.slice(segment.phonemeStart, segment.phonemeEnd), segment.phonemeStart);
    const spans = phonemeWords.map(() => ({ start: Infinity, end: -Infinity }));
    const segmentSpan = { start: Infinity, end: -Infinity };
    for (; token < tokens.ids.length; token += 1) {
      const offset = tokens.phonemeOffsets[token];
      if (offset < 0) continue;
      if (offset >= segment.phonemeEnd) break;
      if (offset < segment.phonemeStart) continue;
      const word = phonemeWords.findIndex((range) => offset >= range.start && offset < range.end);
      if (word < 0) continue;
      const span = spans[word];
      const tokenEnd = tokenStarts[token] + durations[token];
      span.start = Math.min(span.start, tokenStarts[token]);
      span.end = Math.max(span.end, tokenEnd);
      segmentSpan.start = Math.min(segmentSpan.start, tokenStarts[token]);
      segmentSpan.end = Math.max(segmentSpan.end, tokenEnd);
    }
    if (segmentSpan.end < 0) continue;

    const sourceWords = wordRanges(text.slice(segment.textStart, Math.min(segment.textEnd, text.length)), segment.textStart);
    if (sourceWords.length === spans.length && spans.every((span) => span.end >= 0)) {
      sourceWords.forEach((word, index) => timings.push({
        ...word,
        startSec: toSeconds(spans[index].start),
        endSec: toSeconds(spans[index].end),
      }));
      continue;
    }
    const totalLength = sourceWords.reduce((sum, word) => sum + word.end - word.start, 0);
    let consumed = 0;
    for (const word of sourceWords) {
      const startFrame = segmentSpan.start + (segmentSpan.end - segmentSpan.start) * consumed / totalLength;
      consumed += word.end - word.start;
      const endFrame = segmentSpan.start + (segmentSpan.end - segmentSpan.start) * consumed / totalLength;
      timings.push({ ...word, startSec: toSeconds(startFrame), endSec: toSeconds(endFrame) });
    }
  }
  return timings;
}

/** Upstream's ~5 ms linear fade in and out, so cut edges never click. In place. */
export function fadeKittenEdges(samples: Float32Array): Float32Array {
  const length = Math.min(FADE_SAMPLES, Math.floor(samples.length / 8));
  for (let index = 0; index < length; index += 1) {
    const gain = length === 1 ? 0 : index / (length - 1);
    samples[index] *= gain;
    samples[samples.length - 1 - index] *= gain;
  }
  return samples;
}

export interface KittenSynthesis {
  /** Standalone 24 kHz PCM with the leading and trailing silence trimmed and the edges faded. */
  audio: Float32Array;
  /** Frames per input token, pads included. */
  durations: number[];
  /** Word offsets relative to the synthesized text; absent when durations do not tile the waveform. */
  wordTimings?: WordTiming[];
}

export class KittenRuntime {
  readonly sampleRate = KITTEN_SAMPLE_RATE;
  private readonly session: StyleTtsSession;
  private readonly styles: ReadonlyMap<string, KittenStyleTable>;
  private readonly vocabulary: ReadonlyMap<string, number>;
  private readonly silentIds: ReadonlySet<number>;
  private readonly phonemize: EspeakPhonemize;

  constructor(
    session: StyleTtsSession,
    styles: ReadonlyMap<string, KittenStyleTable>,
    vocabulary: ReadonlyMap<string, number>,
    phonemize: EspeakPhonemize,
  ) {
    this.session = session;
    this.styles = styles;
    this.vocabulary = englishKittenVocabulary(vocabulary);
    this.silentIds = kittenSilentIds(this.vocabulary);
    this.phonemize = phonemize;
  }

  /** `voiceKey` is a voices_en.npz entry of this size, such as "eleanor". */
  async synthesize(text: string, voiceKey: string, speed: number): Promise<KittenSynthesis> {
    const styles = this.styles.get(voiceKey);
    if (!styles) throw new Error(`Kitten voice ${voiceKey} is not loaded.`);
    // kokoro-js's number rules (money, decimals, times, ranges): eSpeak alone
    // reads "$4.50" as "dollar four point five zero" and "in 1984" as
    // "nineteen hundred eighty four". Only four-digit numbers with a year cue
    // are said as years; "1250 people" stays a quantity.
    const phonemized = kittenMisakiPhonemes(await phonemizeKeepingPunctuation(text, this.phonemize, {
      prepareRun: (run) => spellOutNumbers(run, { years: "contextual" }),
    }));
    const tokens = tokenizeKittenPhonemes(phonemized.phonemes, this.vocabulary);
    if (tokens.ids.length > STYLE_TTS_MAX_INPUT_TOKENS) throw new ChunkTooLongError(tokens.ids.length);
    if (!tokens.ids.some((id) => !this.silentIds.has(id))) {
      return { audio: new Float32Array(0), durations: [], wordTimings: [] };
    }

    const outputs = await this.session.run({
      input_ids: idsTensor(tokens.ids),
      style: new ort.Tensor("float32", styles.styleFor(tokens.ids.length), [1, KITTEN_STYLE_DIMENSION]),
      speed: new ort.Tensor("float32", Float32Array.of(speed), [1]),
    });
    try {
      const samples = finiteWaveform(outputs.waveform);
      const durationData = outputs.durations?.data;
      const durations = durationData instanceof BigInt64Array ? Array.from(durationData, Number) : [];
      const speech = durations.length === tokens.ids.length
        ? kittenSpeechFrames(samples, tokens.ids, durations, this.silentIds)
        : null;
      if (!speech) return { audio: fadeKittenEdges(trimNearSilence(samples, KITTEN_SAMPLE_RATE)), durations };
      return {
        audio: fadeKittenEdges(samples.slice(speech.start * speech.frameSamples, speech.end * speech.frameSamples)),
        durations,
        wordTimings: kittenWordTimings(text, phonemized, tokens, durations, speech),
      };
    } finally {
      disposeOutputs(outputs);
    }
  }

  async dispose(): Promise<void> {
    await this.session.release();
  }
}
