import { describe, expect, it, vi } from "vitest";
import { estimateWordRanges as estimateReaderWordRanges } from "../readerDocument";
import { estimateWordRanges } from "./wordTiming";

describe("estimateWordRanges", () => {
  it("spreads words over the span with source offsets", () => {
    const ranges = estimateWordRanges("Hi there", 10, 1, 2);
    expect(ranges.map((range) => [range.word, range.start, range.end])).toEqual([
      ["Hi", 10, 12],
      ["there", 13, 18],
    ]);
    expect(ranges[0].startSec).toBe(1);
    expect(ranges[0].endSec).toBeCloseTo(1 + 2 / 7);
    expect(ranges[1].startSec).toBe(ranges[0].endSec);
    expect(ranges[1].endSec).toBe(2);
  });

  it("gives words before a full stop or a comma extra time", () => {
    const [stop] = estimateWordRanges("ab. cd", 0, 0, 10);
    const [comma] = estimateWordRanges("ab, cd", 0, 0, 10);
    const [plain] = estimateWordRanges("ab cd", 0, 0, 10);
    expect(stop.endSec).toBeCloseTo(10 * (8 / 10));
    expect(comma.endSec).toBeCloseTo(10 * (5 / 7));
    expect(plain.endSec).toBeCloseTo(5);
    const [quoted] = estimateWordRanges("“Stop!” he said", 0, 0, 9);
    expect(quoted.endSec).toBeCloseTo(9 * (10 / 16));
  });

  it("weighs punctuation-only tokens as one letter", () => {
    const ranges = estimateWordRanges("a • b", 0, 0, 3);
    expect(ranges.map((range) => range.word)).toEqual(["a", "•", "b"]);
    expect(ranges[1].endSec - ranges[1].startSec).toBeCloseTo(1);
  });

  it("returns nothing for empty text or an empty span", () => {
    expect(estimateWordRanges("   ", 0, 0, 1)).toEqual([]);
    expect(estimateWordRanges("word", 0, 2, 2)).toEqual([]);
  });

  it("matches the Reader's estimator", () => {
    for (const text of ["One, two. Three!", "“Quoted,” she said… then left.", "数字 和 文字。", "a — b"]) {
      expect(estimateWordRanges(text, 5, 1, 4)).toEqual(estimateReaderWordRanges(text, 5, 1, 4));
    }
  });
});

describe("estimateWordRanges CJK", () => {
  it("splits an unspaced CJK clause into several words with exact source offsets", () => {
    const text = "我喜欢吃苹果。";
    const ranges = estimateWordRanges(text, 3, 0, 7);
    expect(ranges.length).toBeGreaterThan(2);
    expect(ranges.map((range) => range.word).join("")).toBe(text);
    for (const range of ranges) expect(text.slice(range.start - 3, range.end - 3)).toBe(range.word);
    expect(ranges.at(-1)!.word.endsWith("。")).toBe(true);
    expect(ranges.at(-1)!.endSec).toBe(7);
  });

  it("splits Japanese kana and kanji runs and keeps Latin words whole", () => {
    const ranges = estimateWordRanges("これはtestです。", 0, 0, 4);
    expect(ranges.length).toBeGreaterThan(2);
    expect(ranges.some((range) => range.word === "test")).toBe(true);
  });

  it("falls back to one word per character without Intl.Segmenter", async () => {
    vi.resetModules();
    vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
    try {
      const { estimateWordRanges: estimateWithoutSegmenter } = await import("./wordTiming");
      const ranges = estimateWithoutSegmenter("我喜欢苹果。 ok", 0, 0, 6);
      expect(ranges.map((range) => range.word)).toEqual(["我", "喜", "欢", "苹", "果。", "ok"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("attaches leading punctuation to the first word of a CJK token", () => {
    const text = "「『我喜欢」";
    const ranges = estimateWordRanges(text, 0, 0, 4);
    expect(ranges[0].word.startsWith("「『")).toBe(true);
    expect(ranges[0].start).toBe(0);
    expect(ranges.map((range) => range.word).join("")).toBe(text);
  });

  it("keeps a CJK token with no word-like segment as one word", () => {
    const ranges = estimateWordRanges("a ⺀", 0, 0, 2);
    expect(ranges.map((range) => [range.word, range.start])).toEqual([["a", 0], ["⺀", 2]]);
  });

  it("falls back when Intl.Segmenter throws and groups Latin letters inside a CJK token", async () => {
    vi.resetModules();
    const throwingSegmenter = function Segmenter() {
      throw new RangeError("unsupported");
    };
    vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: throwingSegmenter } }));
    try {
      const { estimateWordRanges: estimateWithBrokenSegmenter } = await import("./wordTiming");
      const ranges = estimateWithBrokenSegmenter("我abc果", 0, 0, 3);
      expect(ranges.map((range) => [range.word, range.start])).toEqual([["我", 0], ["abc", 1], ["果", 4]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
