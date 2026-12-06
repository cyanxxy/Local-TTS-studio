import * as ort from "onnxruntime-web/webgpu";
import { describe, expect, it, vi } from "vitest";
import { phonemizeKeepingPunctuation, type EspeakPhonemize } from "./espeakPhonemizer";
import {
  chunkKittenText,
  englishKittenVocabulary,
  fadeKittenEdges,
  KITTEN_MAX_CHUNK_CHARACTERS,
  kittenMisakiPhonemes,
  KittenRuntime,
  kittenSilentIds,
  kittenSpeechFrames,
  kittenWordTimings,
  tokenizeKittenPhonemes,
} from "./kittenRuntime";
import { KittenStyleTable } from "./kittenVoices";
import { ChunkTooLongError, type StyleTtsSession } from "./styleTtsRuntime";

const FRAME = 600;

/** Entries of the pinned Kitten TTS 2 vocab.json (nano), plus mini's extra U+0289. */
const VOCAB: ReadonlyMap<string, number> = new Map(Object.entries({
  ";": 1, ":": 2, ",": 3, ".": 4, "!": 5, "?": 6, "—": 9, "…": 10, "\"": 11, "(": 12, ")": 13, "“": 14, "”": 15, " ": 16,
  A: 24, I: 25, O: 31, a: 43, b: 44, d: 46, h: 50, i: 51, l: 54, m: 55, s: 61, t: 62, w: 65,
  "ə": 83, "ɜ": 87, "ɹ": 123, "ˈ": 156, "ʕ": 7, "ʉ": 29,
}));

/** Stands in for eSpeak: lower-cased text, which the misaki table leaves alone for these letters. */
const lowerCasePhonemize: EspeakPhonemize = async (text) => [text.toLowerCase()];

function styleTables(): Map<string, KittenStyleTable> {
  // Row r starts with r, so tests can see which row was used.
  const data = new Float32Array(510 * 256);
  for (let row = 0; row < 510; row += 1) data[row * 256] = row;
  return new Map([["eleanor", new KittenStyleTable({ shape: [510, 256], data }, "eleanor")]]);
}

interface FakeOutputs {
  waveform: Float32Array;
  durations?: number[];
}

function fakeSession(outputs: (feeds: Record<string, ort.Tensor>) => FakeOutputs) {
  const disposed: string[] = [];
  const run = vi.fn(async (feeds: Record<string, ort.Tensor>) => {
    const result = outputs(feeds);
    const waveform = new ort.Tensor("float32", result.waveform, [result.waveform.length]);
    vi.spyOn(waveform, "dispose").mockImplementation(() => disposed.push("waveform"));
    const tensors: Record<string, ort.Tensor> = { waveform };
    if (result.durations) {
      const durations = new ort.Tensor("int64", BigInt64Array.from(result.durations, BigInt), [result.durations.length]);
      vi.spyOn(durations, "dispose").mockImplementation(() => disposed.push("durations"));
      tensors.durations = durations;
    }
    return tensors as ort.InferenceSession.ReturnType;
  });
  const session = { run, release: vi.fn(async () => undefined) } as unknown as StyleTtsSession;
  return { session, run, disposed };
}

/** A waveform whose frames are loud (0.5) inside [loudStart, loudEnd) and silent elsewhere. */
function framedWaveform(frameCount: number, loudStart: number, loudEnd: number): Float32Array {
  const samples = new Float32Array(frameCount * FRAME);
  samples.fill(0.5, loudStart * FRAME, loudEnd * FRAME);
  return samples;
}

describe("kittenMisakiPhonemes", () => {
  const espeak: Record<string, string> = { Hello: "həlˈoʊ", world: "wˈɜːld", Bye: "bˈaɪ", well: "wˈɛɫ" };
  const fakeEspeak: EspeakPhonemize = async (text) => [espeak[text] ?? text];

  it("rewrites each run in misaki's alphabet and collapses whitespace around punctuation", async () => {
    const text = "Hello, world!\n\nBye";
    const mapped = kittenMisakiPhonemes(await phonemizeKeepingPunctuation(text, fakeEspeak));

    expect(mapped.phonemes).toBe("həlˈO, wˈɜɹld! bˈI");
    // Every segment still covers its source range and points at its new phonemes.
    expect(mapped.segments.map(({ textStart, textEnd, phonemeStart, phonemeEnd }) => [
      text.slice(textStart, textEnd), mapped.phonemes.slice(phonemeStart, phonemeEnd),
    ])).toEqual([["Hello", "həlˈO"], [", ", ", "], ["world", "wˈɜɹld"], ["!\n\n", "! "], ["Bye", "bˈI"]]);
  });

  it("folds marks eSpeak emits that the vocab has no row for, as upstream's FOLD table does", async () => {
    const mapped = kittenMisakiPhonemes(await phonemizeKeepingPunctuation("well", fakeEspeak));

    expect(mapped.phonemes).toBe("wˈɛl");
  });
});

describe("tokenizeKittenPhonemes", () => {
  it("wraps vocab symbols in [0] … [10, 0], dropping unknown symbols and the edges' whitespace", () => {
    expect(tokenizeKittenPhonemes("  hˈi, wʃ!  ", VOCAB)).toEqual({
      ids: [0, 50, 156, 51, 3, 16, 65, 5, 10, 0],
      phonemeOffsets: [-1, 2, 3, 4, 5, 6, 7, 9, -1, -1],
    });
  });

  it("filters English with the v1 symbol set, as upstream does on every size", () => {
    expect(tokenizeKittenPhonemes("aʉ", englishKittenVocabulary(VOCAB)).ids).toEqual([0, 43, 10, 0]);
    expect(tokenizeKittenPhonemes("aʉ", VOCAB).ids).toEqual([0, 43, 29, 10, 0]);
  });
});

describe("kittenSilentIds", () => {
  it("treats pads, the end marker, punctuation and spaces as silent, and phonemes on low ids as spoken", () => {
    const silent = kittenSilentIds(VOCAB);

    expect([...silent].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(silent.has(7)).toBe(false);
  });
});

describe("kittenSpeechFrames", () => {
  it("derives the samples per frame from the output and rejects durations that do not tile it", () => {
    const ids = [0, 50, 10, 0];
    const silent = kittenSilentIds(VOCAB);

    expect(kittenSpeechFrames(new Float32Array(10 * 300).fill(0.5), ids, [2, 4, 2, 2], silent)).toEqual({ start: 0, end: 10, frameSamples: 300 });
    expect(kittenSpeechFrames(new Float32Array(1001), ids, [2, 4, 2, 2], silent)).toBeNull();
    expect(kittenSpeechFrames(new Float32Array(0), ids, [0, 0, 0, 0], silent)).toBeNull();
  });
});

describe("fadeKittenEdges", () => {
  it("fades about 5 ms in and out, never more than an eighth of the audio", () => {
    const long = fadeKittenEdges(new Float32Array(2400).fill(1));
    expect(long[0]).toBe(0);
    expect(long[119]).toBe(1);
    expect(long[60]).toBeCloseTo(60 / 119);
    expect(long[2399]).toBe(0);
    expect(long[1200]).toBe(1);

    const short = fadeKittenEdges(new Float32Array(16).fill(1));
    expect(Array.from(short)).toEqual([0, 1, ...Array(12).fill(1), 1, 0]);
  });
});

describe("chunkKittenText", () => {
  const text = Array.from({ length: 30 }, (_, index) => `Sentence number ${index} keeps the reader company for a while.`).join(" ");

  it.each([["webgpu", KITTEN_MAX_CHUNK_CHARACTERS], ["wasm", 240], [null, 240]] as const)(
    "keeps %s chunks within %i characters with exact source offsets",
    (backend, limit) => {
      const chunks = chunkKittenText(text, backend);

      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.text.length).toBeLessThanOrEqual(limit);
        expect(text.slice(chunk.start, chunk.end)).toBe(chunk.text);
      }
    },
  );
});

describe("KittenRuntime.synthesize", () => {
  // "Hi Sam" becomes [0, h, i, ␠, s, a, m, …, 0].
  const durations = [30, 2, 2, 1, 2, 2, 2, 4, 3];
  const frameCount = durations.reduce((sum, value) => sum + value, 0);

  it("feeds ids, the token-count style row and the speed, then trims by duration and fades the edges", async () => {
    const { session, run, disposed } = fakeSession(() => ({ waveform: framedWaveform(frameCount, 30, 41), durations }));
    const runtime = new KittenRuntime(session, styleTables(), VOCAB, lowerCasePhonemize);

    const result = await runtime.synthesize("Hi Sam", "eleanor", 1.1);

    const feeds = run.mock.calls[0][0];
    expect(Array.from(feeds.input_ids.data as BigInt64Array, Number)).toEqual([0, 50, 51, 16, 61, 43, 55, 10, 0]);
    expect(feeds.input_ids.dims).toEqual([1, 9]);
    // Style row = len(tokens) - 1 = 8.
    expect(feeds.style.dims).toEqual([1, 256]);
    expect((feeds.style.data as Float32Array)[0]).toBe(8);
    expect((feeds.speed.data as Float32Array)[0]).toBeCloseTo(1.1);
    expect(feeds.speed.dims).toEqual([1]);

    // Speech is frames 30-40. The cut keeps a 3-frame margin before it (27),
    // never past the leading pad's end; after it, the margin (44) wins over the
    // start of the trailing end and pad tokens (41).
    expect(result.audio.length).toBe((44 - 27) * FRAME);
    expect(result.audio.byteOffset).toBe(0);
    expect(result.audio.buffer.byteLength).toBe(result.audio.byteLength);
    expect(result.audio[3 * FRAME]).toBe(0.5);
    expect(result.durations).toEqual(durations);
    expect(result.wordTimings).toEqual([
      { start: 0, end: 2, startSec: 3 / 40, endSec: 7 / 40 },
      { start: 3, end: 6, startSec: 8 / 40, endSec: 14 / 40 },
    ]);
    expect(disposed.sort()).toEqual(["durations", "waveform"]);
  });

  it("never trims past the leading pad or into spoken tokens, even when they are quiet", async () => {
    const { session } = fakeSession(() => ({ waveform: framedWaveform(frameCount, 0, 34), durations }));
    const runtime = new KittenRuntime(session, styleTables(), VOCAB, lowerCasePhonemize);

    const result = await runtime.synthesize("Hi Sam", "eleanor", 1);

    // Loud from frame 0 keeps the start; quiet "Sam" still ends at frame 41.
    expect(result.audio.length).toBe(41 * FRAME);
  });

  it("trims near-silence instead when durations do not line up with the tokens", async () => {
    const waveform = new Float32Array(9000);
    waveform.fill(0.25, 3000, 6000);
    const { session } = fakeSession(() => ({ waveform, durations: [1, 2, 3] }));
    const runtime = new KittenRuntime(session, styleTables(), VOCAB, lowerCasePhonemize);

    const result = await runtime.synthesize("Hi Sam", "eleanor", 1);

    // 3000 loud samples plus a 50 ms margin on each side.
    expect(result.audio.length).toBe(3000 + 2 * 1200);
    expect(result.wordTimings).toBeUndefined();
  });

  it("spells out money, years and decimals per run before eSpeak, keeping word offsets", async () => {
    const phonemize = vi.fn(lowerCasePhonemize);
    const { session } = fakeSession((feeds) => {
      const frames = feeds.input_ids.dims[1] * 2;
      return { waveform: new Float32Array(frames * FRAME).fill(0.5), durations: Array.from({ length: feeds.input_ids.dims[1] }, () => 2) };
    });
    const runtime = new KittenRuntime(session, styleTables(), VOCAB, phonemize);
    const text = "It cost $4.50 in 1984.";

    const result = await runtime.synthesize(text, "eleanor", 1);

    expect(phonemize).toHaveBeenCalledWith("It cost 4 dollars and 50 cents in 19 84", "en-us");
    // eSpeak's words no longer line up one-to-one, so the run is shared out by source word length.
    expect(result.wordTimings?.map(({ start, end }) => text.slice(start, end))).toEqual(["It", "cost", "$4.50", "in", "1984"]);
  });

  it("rejects chunks over the graph's token limit before inference", async () => {
    const { session, run } = fakeSession(() => ({ waveform: new Float32Array(0) }));
    const runtime = new KittenRuntime(session, styleTables(), VOCAB, lowerCasePhonemize);

    // 300 symbols, 299 spaces between them, and three markers.
    const error = await runtime.synthesize("a ".repeat(300), "eleanor", 1).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ChunkTooLongError);
    expect((error as ChunkTooLongError).tokenCount).toBe(602);
    expect(run).not.toHaveBeenCalled();
  });

  it("returns empty audio without inference when nothing would be spoken", async () => {
    const { session, run } = fakeSession(() => ({ waveform: new Float32Array(0) }));
    const runtime = new KittenRuntime(session, styleTables(), VOCAB, lowerCasePhonemize);

    await expect(runtime.synthesize("... !", "eleanor", 1)).resolves.toEqual({ audio: new Float32Array(0), durations: [], wordTimings: [] });
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects non-finite audio and still disposes the outputs", async () => {
    const { session, disposed } = fakeSession(() => ({ waveform: Float32Array.of(0, Number.NaN), durations }));
    const runtime = new KittenRuntime(session, styleTables(), VOCAB, lowerCasePhonemize);

    await expect(runtime.synthesize("Hi Sam", "eleanor", 1)).rejects.toThrow("non-finite waveform");
    expect(disposed.sort()).toEqual(["durations", "waveform"]);
  });

  it("fails clearly when a voice's style pack is missing and releases the session on dispose", async () => {
    const { session } = fakeSession(() => ({ waveform: new Float32Array(0) }));
    const runtime = new KittenRuntime(session, new Map(), VOCAB, lowerCasePhonemize);

    await expect(runtime.synthesize("Hi", "eleanor", 1)).rejects.toThrow("eleanor is not loaded");
    await runtime.dispose();
    expect(session.release).toHaveBeenCalledOnce();
  });
});

describe("kittenWordTimings", () => {
  it("shares a run's exact span by source word length when eSpeak splits words differently", async () => {
    const text = "I have 42,";
    const phonemized = kittenMisakiPhonemes(await phonemizeKeepingPunctuation(text, async (source) => [source.replace("42", "fifty two").toLowerCase()]));
    const tokens = tokenizeKittenPhonemes(phonemized.phonemes, VOCAB);
    const durations = tokens.ids.map(() => 2);

    const timings = kittenWordTimings(text, phonemized, tokens, durations, { start: 0, end: durations.length * 2, frameSamples: FRAME });

    // "i hav fifty twɔ": the run's tokens span frames 2-30 (the first "i" to the last kept symbol).
    expect(timings.map(({ start, end }) => text.slice(start, end))).toEqual(["I", "have", "42"]);
    const first = timings[0].startSec;
    const last = timings[2].endSec;
    expect(first).toBeCloseTo(2 / 40);
    expect(timings[0].endSec).toBeCloseTo(first + (last - first) / 7);
    expect(timings[1].endSec).toBeCloseTo(first + (last - first) * 5 / 7);
  });

  it("clamps timings into the kept speech range", async () => {
    const phonemized = kittenMisakiPhonemes(await phonemizeKeepingPunctuation("ab ad", lowerCasePhonemize));
    const tokens = tokenizeKittenPhonemes(phonemized.phonemes, VOCAB);
    const durations = tokens.ids.map(() => 4);

    const timings = kittenWordTimings("ab ad", phonemized, tokens, durations, { start: 8, end: 20, frameSamples: FRAME });

    expect(timings).toEqual([
      { start: 0, end: 2, startSec: 0, endSec: 4 / 40 },
      { start: 3, end: 5, startSec: 8 / 40, endSec: 12 / 40 },
    ]);
  });
});
