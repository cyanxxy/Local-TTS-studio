// @vitest-environment node

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spellOutCurrency, spellOutNumbers } from "./espeakPhonemizer";

const PHONEMIZER_BUILD_URL = pathToFileURL(resolve("node_modules/phonemizer/dist/phonemizer.js")).href;

/** A fresh module instance, so each test starts with no phonemizer loaded. */
async function importPhonemizer() {
  vi.resetModules();
  return import("./espeakPhonemizer");
}

afterEach(() => {
  vi.resetModules();
});

describe("phonemizeKeepingPunctuation", () => {
  it("phonemizes only the words and splices punctuation back in with exact source ranges", async () => {
    const { phonemizeKeepingPunctuation } = await importPhonemizer();
    const phonemize = vi.fn(async (text: string) => [`<${text}>`]);

    const result = await phonemizeKeepingPunctuation("Hello, big world! Bye", phonemize);

    expect(phonemize.mock.calls).toEqual([["Hello", "en-us"], ["big world", "en-us"], ["Bye", "en-us"]]);
    expect(result.phonemes).toBe("<Hello>, <big world>! <Bye>");
    expect(result.segments).toEqual([
      { textStart: 0, textEnd: 5, phonemeStart: 0, phonemeEnd: 7, punctuation: false },
      { textStart: 5, textEnd: 7, phonemeStart: 7, phonemeEnd: 9, punctuation: true },
      { textStart: 7, textEnd: 16, phonemeStart: 9, phonemeEnd: 20, punctuation: false },
      { textStart: 16, textEnd: 18, phonemeStart: 20, phonemeEnd: 22, punctuation: true },
      { textStart: 18, textEnd: 21, phonemeStart: 22, phonemeEnd: 27, punctuation: false },
    ]);
  });

  it("joins multi-line eSpeak output, keeps every preserved mark and normalizes curly apostrophes", async () => {
    const { phonemizeKeepingPunctuation, PRESERVED_PUNCTUATION } = await importPhonemizer();
    const phonemize = vi.fn(async (text: string) => text.split(" "));

    const result = await phonemizeKeepingPunctuation(`(don’t stop) [a-b] ${PRESERVED_PUNCTUATION}`, phonemize, { language: "en" });

    expect(phonemize.mock.calls).toEqual([["don't stop", "en"], ["a-b", "en"]]);
    expect(result.phonemes).toBe(`(don't stop) [a-b] ${PRESERVED_PUNCTUATION}`);
    expect(result.segments.map((segment) => segment.punctuation)).toEqual([true, false, true, false, true]);
  });

  it("keeps decimal, thousands and time separators inside their numbers", async () => {
    const { phonemizeKeepingPunctuation } = await importPhonemizer();
    const phonemize = vi.fn(async (text: string) => [text]);

    await phonemizeKeepingPunctuation("Pay $4.50, 1,000 or 10:30. Then 7. 8", phonemize);

    expect(phonemize.mock.calls.map(([text]) => text)).toEqual(["Pay $4.50", "1,000 or 10:30", "Then 7", "8"]);
  });

  it("rewrites each run of words with prepareRun just before eSpeak", async () => {
    const { phonemizeKeepingPunctuation } = await importPhonemizer();
    const phonemize = vi.fn(async (text: string) => [text]);

    const result = await phonemizeKeepingPunctuation("Pay $4.50, now.", phonemize, { prepareRun: (run) => run.toUpperCase() });

    expect(phonemize.mock.calls).toEqual([["PAY $4.50", "en-us"], ["NOW", "en-us"]]);
    expect(result.phonemes).toBe("PAY $4.50, NOW.");
  });

  it("passes whitespace-only text through without calling eSpeak", async () => {
    const { phonemizeKeepingPunctuation } = await importPhonemizer();
    const phonemize = vi.fn(async () => ["unused"]);

    await expect(phonemizeKeepingPunctuation("   ", phonemize)).resolves.toEqual({
      phonemes: "   ",
      segments: [{ textStart: 0, textEnd: 3, phonemeStart: 0, phonemeEnd: 3, punctuation: false }],
    });
    await expect(phonemizeKeepingPunctuation("", phonemize)).resolves.toEqual({ phonemes: "", segments: [] });
    expect(phonemize).not.toHaveBeenCalled();
  });
});

describe("loadEspeakPhonemizer", () => {
  it("loads the real unbundled phonemizer build once and produces American English IPA", async () => {
    const { loadEspeakPhonemizer, phonemizeKeepingPunctuation } = await importPhonemizer();

    const phonemize = await loadEspeakPhonemizer(PHONEMIZER_BUILD_URL);
    expect(await loadEspeakPhonemizer(PHONEMIZER_BUILD_URL)).toBe(phonemize);
    const result = await phonemizeKeepingPunctuation("Hello, world!", phonemize);

    expect(result.phonemes).toBe("həlˈoʊ, wˈɜːld!");
  });

  it("rejects a module without phonemize() and lets a later call retry", async () => {
    const { loadEspeakPhonemizer } = await importPhonemizer();
    const brokenUrl = "data:text/javascript,export const other = 1;";

    await expect(loadEspeakPhonemizer(brokenUrl)).rejects.toThrow("does not export phonemize()");
    await expect(loadEspeakPhonemizer(brokenUrl)).rejects.toThrow("does not export phonemize()");
    await expect(loadEspeakPhonemizer(PHONEMIZER_BUILD_URL)).resolves.toBeTypeOf("function");
  });
});

describe("spellOutCurrency", () => {
  it.each([
    ["Pay $4.50 now", "Pay 4 dollars and 50 cents now"],
    ["$1 or $1.01", "1 dollar or 1 dollar and 1 cent"],
    ["£2.5 and £3", "2 pounds and 50 pence and 3 pounds"],
    ["$1,000,000 or $3 million", "1000000 dollars or 3 million dollars"],
    ["4.50 and 1,000 stay numbers", "4.50 and 1000 stay numbers"],
  ])("spells %s as kokoro-js does", (text, expected) => {
    expect(spellOutCurrency(text)).toBe(expected);
  });
});

describe("spellOutNumbers", () => {
  it.each([
    ["In 1984 it cost $4.50", "In 19 84 it cost 4 dollars and 50 cents"],
    ["1250 people came", "12 50 people came"],
    ["at 10:05, pages 3-7, pi 3.14", "at 10 oh 5, pages 3 to 7, pi 3 point 1 4"],
  ])("applies kokoro-js's rules to every four-digit number by default: %s", (text, expected) => {
    expect(spellOutNumbers(text)).toBe(expected);
  });

  it.each([
    ["There were 1250 people", "There were 1250 people"],
    ["It took 1500 metres", "It took 1500 metres"],
    ["Born in 1984 and back since 2003", "Born in 19 84 and back since 2003"],
    ["March 14 1999 and May 2001", "March 14 19 99 and May 2001"],
    ["the 1980s and 1215 AD", "the 19 80s and 12 15 AD"],
    ["In 1900 we met", "In 19 hundred we met"],
  ])("splits only years with a cue in contextual mode: %s", (text, expected) => {
    expect(spellOutNumbers(text, { years: "contextual" })).toBe(expected);
  });
});
