/**
 * Kitten TTS 2 (KittenML, Apache-2.0) sizes and voices: the catalog the app
 * offers, a strict reader for the pinned voices_en.npz style packs, and
 * checks that the pinned config.json and vocab.json agree with that catalog.
 *
 * Each size is its own repository: pico and nano ship one graph per language,
 * mini one graph for every language. The app ships an English-only eSpeak
 * phonemizer, so only each size's English graph and voices are offered.
 */
import type { PinnedAssetManifest } from "./pinnedModelFetch";
import { KITTEN_MINI_ASSETS } from "../workers/manifests/kittenMini";
import { KITTEN_NANO_ASSETS } from "../workers/manifests/kittenNano";
import { KITTEN_PICO_ASSETS } from "../workers/manifests/kittenPico";

export type KittenSize = "pico" | "nano" | "mini";

export interface KittenVoice {
  /** The id the app sends and READY lists: `<size>:<key>`, such as "nano:eleanor". */
  id: string;
  size: KittenSize;
  /** The voices_en.npz entry and config.json voice key. */
  key: string;
  name: string;
  /** Upstream's description, such as "Somber historian". */
  description: string;
  gender: "female" | "male";
}

export interface KittenModel {
  size: KittenSize;
  /** "Kitten TTS 2 Nano"; config.json's `name`. */
  name: string;
  params: string;
  manifest: PinnedAssetManifest;
  /** The int8 English graph (upstream's default weights). */
  modelFile: string;
  voicesFile: string;
  configFile: string;
  vocabFile: string;
  /** config.json's phonemizer: v2 (mini) also folds a few symbols after filtering. */
  phonemizer: "v1" | "v2";
  voices: readonly KittenVoice[];
}

type VoiceRow = readonly [key: string, name: string, description: string, gender: KittenVoice["gender"]];

function catalog(size: KittenSize, rows: readonly VoiceRow[]): KittenVoice[] {
  return rows.map(([key, name, description, gender]) => ({ id: `${size}:${key}`, size, key, name, description, gender }));
}

/** config.json `voices.en` order for each size; upstream's descriptions without the gender suffix. */
const PICO_VOICES: readonly VoiceRow[] = [
  ["eleanor", "Eleanor", "Somber historian", "female"],
  ["edith", "Edith", "Elderly grandmother, soft", "female"],
  ["otis", "Otis", "Rumbling blues musician", "male"],
  ["frank", "Frank", "Grizzled war veteran, gravelly", "male"],
];
const NANO_VOICES: readonly VoiceRow[] = [
  ["eleanor", "Eleanor", "Somber historian", "female"],
  ["martha", "Martha", "Weathered radio journalist", "female"],
  ["serena", "Serena", "Gentle yoga instructor", "female"],
  ["iris", "Iris", "Hushed museum guide", "female"],
  ["grace", "Grace", "Soothing nurse", "female"],
  ["edith", "Edith", "Elderly grandmother, soft", "female"],
  ["otis", "Otis", "Rumbling blues musician", "male"],
  ["vincent", "Vincent", "Hushed museum guide", "male"],
  ["max", "Max", "Energetic sports announcer", "male"],
  ["danny", "Danny", "Cheerful podcast host", "male"],
];
const MINI_VOICES: readonly VoiceRow[] = [
  ["eleanor", "Eleanor", "Somber historian", "female"],
  ["martha", "Martha", "Weathered radio journalist", "female"],
  ["serena", "Serena", "Gentle yoga instructor", "female"],
  ["iris", "Iris", "Hushed museum guide", "female"],
  ["grace", "Grace", "Soothing nurse", "female"],
  ["edith", "Edith", "Elderly grandmother, soft", "female"],
  ["diana", "Diana", "Stern military officer", "female"],
  ["otis", "Otis", "Rumbling blues musician", "male"],
  ["vincent", "Vincent", "Hushed museum guide", "male"],
  ["max", "Max", "Energetic sports announcer", "male"],
  ["danny", "Danny", "Cheerful podcast host", "male"],
];

const COMMON_FILES = { voicesFile: "voices_en.npz", configFile: "config.json", vocabFile: "vocab.json" } as const;

/** Smallest first: the order the voice picker groups them in. */
export const KITTEN_MODELS: readonly KittenModel[] = [
  {
    size: "pico", name: "Kitten TTS 2 Pico", params: "7.2M", manifest: KITTEN_PICO_ASSETS,
    modelFile: "kitten_tts_2_pico_en.onnx", ...COMMON_FILES, phonemizer: "v1", voices: catalog("pico", PICO_VOICES),
  },
  {
    size: "nano", name: "Kitten TTS 2 Nano", params: "17M", manifest: KITTEN_NANO_ASSETS,
    modelFile: "kitten_tts_2_nano_en.onnx", ...COMMON_FILES, phonemizer: "v1", voices: catalog("nano", NANO_VOICES),
  },
  {
    size: "mini", name: "Kitten TTS 2 Mini", params: "82M", manifest: KITTEN_MINI_ASSETS,
    modelFile: "kitten_tts_2_mini.onnx", ...COMMON_FILES, phonemizer: "v2", voices: catalog("mini", MINI_VOICES),
  },
];

export const KITTEN_VOICES: readonly KittenVoice[] = KITTEN_MODELS.flatMap((model) => model.voices);
export const KITTEN_DEFAULT_VOICE = "nano:eleanor";
export const KITTEN_STYLE_DIMENSION = 256;

export function kittenModel(size: KittenSize): KittenModel {
  const model = KITTEN_MODELS.find((entry) => entry.size === size);
  if (!model) throw new Error(`Unknown Kitten TTS 2 size ${size}.`);
  return model;
}

export function kittenModelFiles(model: KittenModel): string[] {
  return [model.modelFile, model.voicesFile, model.configFile, model.vocabFile];
}

/** Resolve a voice id; anything unknown (including Kitten 0.8's "Bella") falls back to the default voice. */
export function resolveKittenVoice(voice: string): KittenVoice {
  return KITTEN_VOICES.find((entry) => entry.id === voice)
    ?? KITTEN_VOICES.find((entry) => entry.id === KITTEN_DEFAULT_VOICE)!;
}

export interface NpyFloat32Array {
  shape: number[];
  data: Float32Array;
}

const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP_CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const ZIP_LOCAL_FILE_HEADER = 0x04034b50;
const ZIP_UINT32_SENTINEL = 0xffffffff;
const ZIP_UINT16_SENTINEL = 0xffff;
const ZIP_MAX_COMMENT_LENGTH = 0xffff;
const NPY_MAGIC = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]; // "\x93NUMPY"

function npzError(message: string): Error {
  return new Error(`Invalid voices.npz: ${message}`);
}

function findEndOfCentralDirectory(view: DataView): number {
  const lowest = Math.max(0, view.byteLength - 22 - ZIP_MAX_COMMENT_LENGTH);
  for (let offset = view.byteLength - 22; offset >= lowest; offset -= 1) {
    if (view.getUint32(offset, true) === ZIP_END_OF_CENTRAL_DIRECTORY) return offset;
  }
  throw npzError("no end of central directory record.");
}

function parseNpy(bytes: Uint8Array, name: string): NpyFloat32Array {
  if (bytes.byteLength < 10 || NPY_MAGIC.some((value, index) => bytes[index] !== value)) {
    throw npzError(`${name} is not an .npy array.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const major = bytes[6];
  if (major < 1 || major > 3) throw npzError(`${name} uses unsupported .npy version ${major}.`);
  const headerStart = major === 1 ? 10 : 12;
  if (bytes.byteLength < headerStart) throw npzError(`${name} is truncated.`);
  const headerLength = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
  const dataStart = headerStart + headerLength;
  if (dataStart > bytes.byteLength) throw npzError(`${name} has a truncated header.`);

  const header = new TextDecoder(major === 3 ? "utf-8" : "latin1").decode(bytes.subarray(headerStart, dataStart));
  const descr = /'descr':\s*'([^']*)'/.exec(header)?.[1];
  const fortranOrder = /'fortran_order':\s*(True|False)/.exec(header)?.[1];
  const shapeText = /'shape':\s*\(([^)]*)\)/.exec(header)?.[1];
  if (descr !== "<f4") throw npzError(`${name} has dtype ${descr ?? "unknown"}; expected little-endian float32.`);
  if (fortranOrder !== "False") throw npzError(`${name} must be stored in C order.`);
  if (shapeText === undefined) throw npzError(`${name} has no shape.`);
  const shape = shapeText.split(",").map((part) => part.trim()).filter(Boolean).map(Number);
  if (shape.length === 0 || shape.some((size) => !Number.isSafeInteger(size) || size < 1)) {
    throw npzError(`${name} has an invalid shape (${shapeText}).`);
  }

  const elementCount = shape.reduce((product, size) => product * size, 1);
  if (bytes.byteLength - dataStart !== elementCount * 4) {
    throw npzError(`${name} holds ${bytes.byteLength - dataStart} data bytes; its shape needs ${elementCount * 4}.`);
  }
  // Decode explicitly as little-endian; this also copies out of the archive
  // into an aligned buffer the tables own.
  const data = new Float32Array(elementCount);
  for (let index = 0; index < elementCount; index += 1) {
    data[index] = view.getFloat32(dataStart + index * 4, true);
  }
  return { shape, data };
}

/**
 * Read every array from an .npz archive. Only what numpy.savez writes is
 * accepted: stored (uncompressed), unencrypted, single-disk entries named
 * *.npy holding C-order little-endian float32. The archive's bytes are
 * SHA-256 verified before they get here, so the per-entry CRC is not rechecked.
 */
export function parseNpz(buffer: ArrayBuffer): Map<string, NpyFloat32Array> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes.byteLength < 22) throw npzError("the archive is truncated.");
  const end = findEndOfCentralDirectory(view);
  const entryCount = view.getUint16(end + 10, true);
  const directorySize = view.getUint32(end + 12, true);
  const directoryOffset = view.getUint32(end + 16, true);
  if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0 || view.getUint16(end + 8, true) !== entryCount) {
    throw npzError("multi-disk archives are not supported.");
  }
  if (entryCount === ZIP_UINT16_SENTINEL || directoryOffset === ZIP_UINT32_SENTINEL || directorySize === ZIP_UINT32_SENTINEL) {
    throw npzError("ZIP64 archives are not supported.");
  }
  if (directoryOffset + directorySize > end) throw npzError("the central directory is out of bounds.");

  const arrays = new Map<string, NpyFloat32Array>();
  let cursor = directoryOffset;
  for (let entry = 0; entry < entryCount; entry += 1) {
    if (cursor + 46 > end || view.getUint32(cursor, true) !== ZIP_CENTRAL_DIRECTORY_ENTRY) {
      throw npzError("a central directory entry is malformed.");
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const size = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    if (cursor + 46 + nameLength > end) throw npzError("an entry name is out of bounds.");
    const name = new TextDecoder().decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    cursor += 46 + nameLength + extraLength + commentLength;

    if (flags & 0x1) throw npzError(`${name} is encrypted.`);
    if (method !== 0 || compressedSize !== size) throw npzError(`${name} is compressed; expected a stored entry.`);
    if (size === ZIP_UINT32_SENTINEL || localOffset === ZIP_UINT32_SENTINEL) {
      throw npzError(`${name} needs ZIP64 sizes, which are not supported.`);
    }
    if (!name.endsWith(".npy") || name.includes("/")) throw npzError(`unexpected entry ${name}.`);
    const key = name.slice(0, -".npy".length);
    if (arrays.has(key)) throw npzError(`duplicate entry ${name}.`);

    if (localOffset + 30 > directoryOffset || view.getUint32(localOffset, true) !== ZIP_LOCAL_FILE_HEADER) {
      throw npzError(`${name} has no local file header.`);
    }
    if (view.getUint16(localOffset + 8, true) !== 0) throw npzError(`${name} is compressed; expected a stored entry.`);
    // numpy writes ZIP64 placeholders in the local header, so its sizes come
    // from the central directory; only the name and extra lengths are read here.
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    if (dataStart + size > directoryOffset) throw npzError(`${name} is out of bounds.`);
    arrays.set(key, parseNpy(bytes.subarray(dataStart, dataStart + size), name));
  }
  if (cursor !== directoryOffset + directorySize) throw npzError("the central directory size does not match its entries.");
  return arrays;
}

/** One voice's [rows, 256] style pack. Kitten TTS 2 picks the row from the chunk's token count. */
export class KittenStyleTable {
  readonly rows: number;
  private readonly data: Float32Array;

  constructor(array: NpyFloat32Array, name: string) {
    if (array.shape.length !== 2 || array.shape[1] !== KITTEN_STYLE_DIMENSION) {
      throw new Error(`Kitten voice ${name} has shape [${array.shape.join(", ")}]; expected [rows, ${KITTEN_STYLE_DIMENSION}].`);
    }
    this.rows = array.shape[0];
    this.data = array.data;
  }

  /**
   * Upstream: style row = min(len(tokens) - 1, rows - 1), where the tokens
   * include both pads and the end marker. Returns a copy a tensor may own.
   */
  styleFor(tokenCount: number): Float32Array {
    const row = Math.max(0, Math.min(Math.floor(tokenCount) - 1, this.rows - 1));
    return this.data.slice(row * KITTEN_STYLE_DIMENSION, (row + 1) * KITTEN_STYLE_DIMENSION);
  }
}

/** Build the style packs for every voice of `model`; a missing voice is an error. */
export function parseKittenVoices(buffer: ArrayBuffer, model: KittenModel): Map<string, KittenStyleTable> {
  const arrays = parseNpz(buffer);
  const tables = new Map<string, KittenStyleTable>();
  for (const voice of model.voices) {
    const array = arrays.get(voice.key);
    if (!array) throw new Error(`${model.voicesFile} has no ${voice.key} voice.`);
    tables.set(voice.key, new KittenStyleTable(array, voice.key));
  }
  return tables;
}

function parseJson(buffer: ArrayBuffer, label: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(buffer));
  } catch {
    throw new Error(`Kitten ${label} is invalid JSON.`);
  }
}

/**
 * Check config.json against the catalog: the model type, sample rate,
 * phonemizer, the English graph file and the English voice keys in order.
 * The pinned digest already fixes the file; this guards the catalog against
 * a repin that changed what the files mean.
 */
export function parseKittenConfig(buffer: ArrayBuffer, model: KittenModel): void {
  const config = parseJson(buffer, "config.json") as {
    type?: unknown;
    sample_rate?: unknown;
    phonemizer?: unknown;
    languages?: { en?: { model_files?: { int8?: unknown }; voices?: unknown } };
    voices?: { en?: unknown };
  } | null;
  if (config?.type !== "KITTEN2_TINY") throw new Error("Kitten config.json is not a Kitten TTS 2 nano, pico or mini model.");
  if (config.sample_rate !== 24_000) throw new Error("Kitten config.json has an unexpected sample rate.");
  if (config.phonemizer !== model.phonemizer) throw new Error(`Kitten config.json uses phonemizer ${String(config.phonemizer)}; expected ${model.phonemizer}.`);
  const english = config.languages?.en;
  if (english?.model_files?.int8 !== model.modelFile || english.voices !== model.voicesFile) {
    throw new Error("Kitten config.json names different English files.");
  }
  const voices = config.voices?.en;
  const keys = Array.isArray(voices) ? voices.map((voice) => (voice as { key?: unknown } | null)?.key) : null;
  if (!keys || keys.length !== model.voices.length || model.voices.some((voice, index) => keys[index] !== voice.key)) {
    throw new Error("Kitten config.json lists different English voices.");
  }
}

/** Parse vocab.json: single phoneme symbols to embedding ids (0 is the pad and is never listed). */
export function parseKittenVocabulary(buffer: ArrayBuffer): ReadonlyMap<string, number> {
  const vocab = parseJson(buffer, "vocab.json");
  if (!vocab || typeof vocab !== "object" || Array.isArray(vocab)) throw new Error("Kitten vocab.json is not an object.");
  const entries = Object.entries(vocab);
  if (entries.length === 0) throw new Error("Kitten vocab.json is empty.");
  for (const [symbol, id] of entries) {
    if (Array.from(symbol).length !== 1 || !Number.isSafeInteger(id) || (id as number) < 1) {
      throw new Error(`Kitten vocab.json has an invalid entry for ${JSON.stringify(symbol)}.`);
    }
  }
  return new Map(entries as Array<[string, number]>);
}
