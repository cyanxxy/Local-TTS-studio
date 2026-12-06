import { describe, expect, it } from "vitest";
import {
  KITTEN_DEFAULT_VOICE,
  KITTEN_MODELS,
  KITTEN_VOICES,
  kittenModel,
  kittenModelFiles,
  KittenStyleTable,
  parseKittenConfig,
  parseKittenVocabulary,
  parseKittenVoices,
  parseNpz,
  resolveKittenVoice,
  type KittenModel,
} from "./kittenVoices";

interface NpzEntry {
  name: string;
  /** Raw .npy bytes; build them with npy(). */
  data: Uint8Array;
  method?: number;
  flags?: number;
  /** numpy writes ZIP64 placeholders (0xffffffff sizes plus a 20-byte extra) in local headers. */
  zip64Local?: boolean;
}

function npy(shape: number[], values?: ArrayLike<number>, header?: string, version = 1): Uint8Array {
  const count = shape.reduce((product, size) => product * size, 1);
  const headerStart = version === 1 ? 10 : 12;
  let dict = header ?? `{'descr': '<f4', 'fortran_order': False, 'shape': (${shape.join(", ")}${shape.length === 1 ? "," : ""}), }`;
  const unpadded = headerStart + dict.length + 1;
  dict += " ".repeat((64 - (unpadded % 64)) % 64) + "\n";
  const bytes = new Uint8Array(headerStart + dict.length + count * 4);
  bytes.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, version, 0]);
  if (version === 1) new DataView(bytes.buffer).setUint16(8, dict.length, true);
  else new DataView(bytes.buffer).setUint32(8, dict.length, true);
  bytes.set(new TextEncoder().encode(dict), headerStart);
  const view = new DataView(bytes.buffer, headerStart + dict.length);
  for (let index = 0; index < count; index += 1) view.setFloat32(index * 4, values?.[index] ?? index, true);
  return bytes;
}

/** A minimal stored ZIP, laid out the way numpy.savez writes it. */
function zip(entries: NpzEntry[]): ArrayBuffer {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const extraLength = entry.zip64Local ? 20 : 0;
    const local = new Uint8Array(30 + name.length + extraLength + entry.data.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 45, true);
    localView.setUint16(6, entry.flags ?? 0, true);
    localView.setUint16(8, entry.method ?? 0, true);
    localView.setUint32(18, entry.zip64Local ? 0xffffffff : entry.data.length, true);
    localView.setUint32(22, entry.zip64Local ? 0xffffffff : entry.data.length, true);
    localView.setUint16(26, name.length, true);
    localView.setUint16(28, extraLength, true);
    local.set(name, 30);
    local.set(entry.data, 30 + name.length + extraLength);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(8, entry.flags ?? 0, true);
    centralView.setUint16(10, entry.method ?? 0, true);
    centralView.setUint32(20, entry.data.length, true);
    centralView.setUint32(24, entry.data.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint32(42, offset, true);
    central.set(name, 46);

    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const directorySize = centrals.reduce((sum, central) => sum + central.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, directorySize, true);
  endView.setUint32(16, offset, true);
  const archive = new Uint8Array(offset + directorySize + end.length);
  let cursor = 0;
  for (const part of [...locals, ...centrals, end]) {
    archive.set(part, cursor);
    cursor += part.length;
  }
  return archive.buffer;
}

const NANO = kittenModel("nano");

function voicesArchive(model: KittenModel = NANO, rows = 3): ArrayBuffer {
  return zip(model.voices.map((voice, voiceIndex) => ({
    name: `${voice.key}.npy`,
    data: npy([rows, 256], Array.from({ length: rows * 256 }, (_, index) => voiceIndex * 1000 + index)),
    zip64Local: true,
  })));
}

function jsonBuffer(value: unknown): ArrayBuffer {
  return new TextEncoder().encode(JSON.stringify(value)).buffer;
}

/** The parts of a pinned config.json the catalog checks. */
function pinnedConfig(model: KittenModel) {
  return {
    type: "KITTEN2_TINY",
    sample_rate: 24_000,
    phonemizer: model.phonemizer,
    languages: { en: { model_files: { int8: model.modelFile, int4: "x_int4.onnx" }, voices: model.voicesFile } },
    voices: { en: model.voices.map((voice) => ({ key: voice.key, name: voice.name })) },
  };
}

describe("Kitten TTS 2 catalog", () => {
  it("offers the three sizes, smallest first, each with its own pinned repository and English graph", () => {
    expect(KITTEN_MODELS.map((model) => [model.size, model.manifest.repo, model.modelFile, model.phonemizer])).toEqual([
      ["pico", "KittenML/kitten-tts-2-pico", "kitten_tts_2_pico_en.onnx", "v1"],
      ["nano", "KittenML/kitten-tts-2-nano", "kitten_tts_2_nano_en.onnx", "v1"],
      ["mini", "KittenML/kitten-tts-2-mini", "kitten_tts_2_mini.onnx", "v2"],
    ]);
    for (const model of KITTEN_MODELS) {
      expect(Object.keys(model.manifest.files).sort()).toEqual([...kittenModelFiles(model)].sort());
    }
  });

  it("lists each size's English voices with size-qualified ids", () => {
    expect(KITTEN_VOICES).toHaveLength(4 + 10 + 11);
    expect(kittenModel("pico").voices.map((voice) => voice.id)).toEqual(["pico:eleanor", "pico:edith", "pico:otis", "pico:frank"]);
    expect(kittenModel("mini").voices.find((voice) => voice.key === "diana")).toMatchObject({ name: "Diana", gender: "female" });
    expect(new Set(KITTEN_VOICES.map((voice) => voice.id)).size).toBe(KITTEN_VOICES.length);
  });

  it("defaults to Nano's Eleanor and resolves unknown ids, including Kitten 0.8's, to it", () => {
    expect(KITTEN_DEFAULT_VOICE).toBe("nano:eleanor");
    expect(resolveKittenVoice("mini:max")).toMatchObject({ size: "mini", key: "max", name: "Max" });
    expect(resolveKittenVoice("Bella").id).toBe("nano:eleanor");
    expect(resolveKittenVoice("pico:max").id).toBe("nano:eleanor");
    expect(() => kittenModel("huge" as never)).toThrow("Unknown Kitten TTS 2 size huge");
  });
});

describe("parseNpz", () => {
  it("reads numpy's stored ZIP64-style entries using central directory sizes", () => {
    const arrays = parseNpz(zip([
      { name: "a.npy", data: npy([2, 3]), zip64Local: true },
      { name: "b.npy", data: npy([4], [1.5, -2, 0.25, 8]) },
    ]));

    expect(Array.from(arrays.keys())).toEqual(["a", "b"]);
    expect(arrays.get("a")).toEqual({ shape: [2, 3], data: new Float32Array([0, 1, 2, 3, 4, 5]) });
    expect(Array.from(arrays.get("b")!.data)).toEqual([1.5, -2, 0.25, 8]);
    expect(arrays.get("a")!.data.byteOffset).toBe(0);
  });

  it("accepts .npy format versions 2 and 3 and rejects unknown versions", () => {
    expect(parseNpz(zip([{ name: "a.npy", data: npy([2], [3, 4], undefined, 2) }])).get("a")!.data).toEqual(new Float32Array([3, 4]));
    expect(parseNpz(zip([{ name: "a.npy", data: npy([1], [5], undefined, 3) }])).get("a")!.data).toEqual(new Float32Array([5]));
    expect(() => parseNpz(zip([{ name: "a.npy", data: npy([1], [5], undefined, 4) }]))).toThrow("unsupported .npy version 4");
  });

  it.each([
    ["compressed entries", [{ name: "a.npy", data: npy([1]), method: 8 }], "is compressed"],
    ["encrypted entries", [{ name: "a.npy", data: npy([1]), flags: 1 }], "is encrypted"],
    ["non-npy entries", [{ name: "a.txt", data: npy([1]) }], "unexpected entry a.txt"],
    ["nested paths", [{ name: "dir/a.npy", data: npy([1]) }], "unexpected entry dir/a.npy"],
    ["duplicate names", [{ name: "a.npy", data: npy([1]) }, { name: "a.npy", data: npy([1]) }], "duplicate entry"],
    ["float64 arrays", [{ name: "a.npy", data: npy([1], undefined, "{'descr': '<f8', 'fortran_order': False, 'shape': (1,), }") }], "expected little-endian float32"],
    ["Fortran-order arrays", [{ name: "a.npy", data: npy([1], undefined, "{'descr': '<f4', 'fortran_order': True, 'shape': (1,), }") }], "C order"],
    ["missing shapes", [{ name: "a.npy", data: npy([1], undefined, "{'descr': '<f4', 'fortran_order': False, }") }], "has no shape"],
    ["empty shapes", [{ name: "a.npy", data: npy([1], undefined, "{'descr': '<f4', 'fortran_order': False, 'shape': (), }") }], "invalid shape"],
    ["shape/data mismatches", [{ name: "a.npy", data: npy([1], undefined, "{'descr': '<f4', 'fortran_order': False, 'shape': (2,), }") }], "data bytes"],
    ["non-npy payloads", [{ name: "a.npy", data: new Uint8Array(12) }], "is not an .npy array"],
  ] as const)("rejects %s", (_label, entries, message) => {
    expect(() => parseNpz(zip(entries.map((entry) => ({ ...entry }))))).toThrow(message);
  });

  it.each([
    ["claims deflate in the central directory only", 10, 8],
    ["declares a compressed size that differs from the size", 20, 7],
  ])("rejects an entry whose central directory %s", (_label, field, value) => {
    const archive = new Uint8Array(zip([{ name: "a.npy", data: npy([1]) }]));
    const view = new DataView(archive.buffer);
    const directory = view.getUint32(archive.length - 22 + 16, true);
    // The local header still says stored, so only the central directory check can catch this.
    if (field === 10) view.setUint16(directory + field, value, true);
    else view.setUint32(directory + field, value, true);

    expect(() => parseNpz(archive.buffer)).toThrow("a.npy is compressed; expected a stored entry");
  });

  it("rejects truncated archives and missing end records", () => {
    expect(() => parseNpz(new ArrayBuffer(10))).toThrow("truncated");
    expect(() => parseNpz(new ArrayBuffer(64))).toThrow("no end of central directory");
  });

  it("rejects archives whose directory points outside the file", () => {
    const archive = new Uint8Array(zip([{ name: "a.npy", data: npy([1]) }]));
    const view = new DataView(archive.buffer);
    view.setUint32(archive.length - 22 + 16, archive.length, true);

    expect(() => parseNpz(archive.buffer)).toThrow("out of bounds");
  });
});

describe("parseKittenVoices", () => {
  it("builds a style pack per voice of the size and picks rows by token count", () => {
    const tables = parseKittenVoices(voicesArchive(), NANO);
    const eleanor = tables.get("eleanor")!;

    expect(tables.size).toBe(10);
    expect(eleanor.rows).toBe(3);
    // Upstream: row = min(len(tokens) - 1, rows - 1).
    expect(eleanor.styleFor(1)[0]).toBe(0);
    expect(eleanor.styleFor(2)[0]).toBe(256);
    expect(eleanor.styleFor(0)[0]).toBe(0);
    expect(eleanor.styleFor(510)[0]).toBe(512);
    expect(eleanor.styleFor(510)).toHaveLength(256);
    expect(tables.get("martha")!.styleFor(1)[0]).toBe(1000);
  });

  it("returns a copy so a tensor can own the style row", () => {
    const table = parseKittenVoices(voicesArchive(), NANO).get("serena")!;
    const style = table.styleFor(2);
    style[0] = -1;

    expect(table.styleFor(2)[0]).not.toBe(-1);
  });

  it("requires every voice of the size and a 256-wide pack", () => {
    expect(() => parseKittenVoices(zip([{ name: "eleanor.npy", data: npy([3, 256]) }]), NANO)).toThrow("voices_en.npz has no martha voice");
    expect(parseKittenVoices(voicesArchive(kittenModel("pico")), kittenModel("pico")).size).toBe(4);
    expect(() => new KittenStyleTable({ shape: [3, 128], data: new Float32Array(384) }, "x")).toThrow("expected [rows, 256]");
  });
});

describe("parseKittenConfig", () => {
  it.each(KITTEN_MODELS.map((model) => [model.size, model] as const))("accepts the pinned %s config", (_size, model) => {
    expect(() => parseKittenConfig(jsonBuffer(pinnedConfig(model)), model)).not.toThrow();
  });

  it("rejects configs that do not match the catalog", () => {
    const config = pinnedConfig(NANO);
    expect(() => parseKittenConfig(new TextEncoder().encode("{").buffer, NANO)).toThrow("invalid JSON");
    expect(() => parseKittenConfig(jsonBuffer({ ...config, type: "KITTEN_0_8" }), NANO)).toThrow("not a Kitten TTS 2");
    expect(() => parseKittenConfig(jsonBuffer({ ...config, sample_rate: 22_050 }), NANO)).toThrow("unexpected sample rate");
    expect(() => parseKittenConfig(jsonBuffer({ ...config, phonemizer: "v2" }), NANO)).toThrow("phonemizer v2; expected v1");
    expect(() => parseKittenConfig(jsonBuffer(pinnedConfig(kittenModel("pico"))), NANO)).toThrow("different English files");
    expect(() => parseKittenConfig(jsonBuffer({ ...config, voices: { en: config.voices.en.slice(1) } }), NANO))
      .toThrow("different English voices");
    expect(() => parseKittenConfig(jsonBuffer({ ...config, voices: { en: [...config.voices.en].reverse() } }), NANO))
      .toThrow("different English voices");
  });
});

describe("parseKittenVocabulary", () => {
  it("reads single symbols to positive ids", () => {
    expect(parseKittenVocabulary(jsonBuffer({ a: 43, "ˈ": 156, " ": 16 }))).toEqual(new Map([["a", 43], ["ˈ", 156], [" ", 16]]));
  });

  it.each([
    ["invalid JSON", "{", "invalid JSON"],
    ["arrays", "[]", "not an object"],
    ["empty vocabularies", "{}", "is empty"],
    ["multi-symbol keys", JSON.stringify({ ab: 1 }), "invalid entry for \"ab\""],
    ["the pad id", JSON.stringify({ a: 0 }), "invalid entry for \"a\""],
    ["non-integer ids", JSON.stringify({ a: 1.5 }), "invalid entry"],
  ])("rejects %s", (_label, text, message) => {
    expect(() => parseKittenVocabulary(new TextEncoder().encode(text).buffer)).toThrow(message);
  });
});
