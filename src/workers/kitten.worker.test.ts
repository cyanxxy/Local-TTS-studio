// @vitest-environment node

import { createHash } from "node:crypto";
import type * as Ort from "onnxruntime-web/webgpu";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EspeakPhonemize } from "../lib/espeakPhonemizer";
import type * as KittenVoices from "../lib/kittenVoices";
import { pinnedAssetUrl } from "../lib/pinnedModelAssets";
import type { PinnedAssetManifest } from "../lib/pinnedModelFetch";
import type { StyleTtsOutMessage } from "../lib/styleTtsRuntime";
import { kittenEngine } from "../models/kitten";
import type { InferenceBackend, WorkerInMessage } from "../types";

function pinnedFile(content: string, path: string) {
  const bytes = new TextEncoder().encode(content);
  return { path, content, byteLength: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
}

type Size = "pico" | "nano" | "mini";
const GRAPHS: Record<Size, string> = { pico: "kitten_tts_2_pico_en.onnx", nano: "kitten_tts_2_nano_en.onnx", mini: "kitten_tts_2_mini.onnx" };

function sizeFiles(size: Size) {
  return {
    graph: pinnedFile(`${size} graph bytes`, GRAPHS[size]),
    voices: pinnedFile(`${size} voices`, "voices_en.npz"),
    config: pinnedFile(`{"${size}":true}`, "config.json"),
    vocab: pinnedFile(`{"vocab":"${size}"}`, "vocab.json"),
  };
}
const FILES: Record<Size, ReturnType<typeof sizeFiles>> = { pico: sizeFiles("pico"), nano: sizeFiles("nano"), mini: sizeFiles("mini") };
const MANIFESTS = Object.fromEntries((Object.keys(FILES) as Size[]).map((size) => [size, {
  repo: `test/kitten-tts-2-${size}`,
  revision: "0123456789abcdef0123456789abcdef01234567",
  files: Object.fromEntries(Object.values(FILES[size]).map((file) => [file.path, { byteLength: file.byteLength, sha256: file.sha256 }])),
} satisfies PinnedAssetManifest])) as Record<Size, PinnedAssetManifest>;
const fileUrl = (size: Size, file: { path: string }) => pinnedAssetUrl(MANIFESTS[size], file.path);
const sizeUrls = (size: Size) => Object.values(FILES[size]).map((file) => fileUrl(size, file));

/** The pinned vocab's punctuation and space ids, every lower-case letter, and the misaki letters the fake eSpeak's text turns into. */
const VOCAB = new Map<string, number>([
  ...Array.from(";:,.!?", (symbol, index) => [symbol, index + 1] as const),
  ["—", 9], ["…", 10], ["\"", 11], ["(", 12], [")", 13], ["“", 14], ["”", 15], [" ", 16],
  ["A", 24], ["I", 25], ["O", 31], ["W", 39], ["Y", 41], ["ɔ", 76], ["ɹ", 123],
  ...Array.from("abcdefghijklmnopqrstuvwxyz", (symbol, index) => [symbol, 43 + index] as const),
]);

const PREVIEW_TEXT = [
  "Chapter One",
  "",
  "The first paragraph has a few sentences. It keeps going, with a comma here; and a clause there.",
  "",
  "A second paragraph follows after a blank line, long enough that every chunker has to make a decision about where to cut it into passages for synthesis. And a third sentence closes it out.",
].join("\n");

/** Lower-cased letters are valid Kitten symbols after the misaki table, so this stands in for eSpeak. */
const phonemize: EspeakPhonemize = async (text) => [text.toLowerCase()];

interface SessionPlan {
  /** Per backend: what the warm-up and later runs produce. */
  waveform?: (frameCount: number) => Float32Array;
  createError?: Error;
}

interface Setup {
  webgpu?: boolean;
  plans?: Partial<Record<InferenceBackend, SessionPlan>>;
  /** Overrides the bytes served for a file URL. */
  serve?: Record<string, string>;
  caches?: unknown;
}

async function startWorker({ webgpu = false, plans = {}, serve = {}, caches }: Setup = {}) {
  vi.resetModules();
  const messages: StyleTtsOutMessage[] = [];
  const scope = {
    onmessage: null as ((event: MessageEvent<WorkerInMessage>) => void) | null,
    postMessage: vi.fn((message: StyleTtsOutMessage) => messages.push(message)),
    close: vi.fn(),
  };
  vi.stubGlobal("self", scope);
  vi.stubGlobal("caches", caches);
  const contentByUrl = new Map((Object.keys(FILES) as Size[]).flatMap((size) => Object.values(FILES[size]).map((file) => [fileUrl(size, file), file.content] as const)));
  const fetchMock = vi.fn(async (url: string) => new Response(serve[url] ?? contentByUrl.get(url) ?? "", { status: contentByUrl.has(url) ? 200 : 404 }));
  vi.stubGlobal("fetch", fetchMock);

  const sessions: Array<{ backend: InferenceBackend; model: string; run: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }> = [];
  const ortEnv = { wasm: {} as Record<string, unknown> };
  vi.doMock("onnxruntime-web/webgpu", async (importOriginal) => {
    const actual = await importOriginal<typeof Ort>();
    const create = vi.fn(async (model: Uint8Array, options: Ort.InferenceSession.SessionOptions) => {
      const backend = options.executionProviders?.[0] as InferenceBackend;
      const plan = plans[backend] ?? {};
      if (plan.createError) throw plan.createError;
      const run = vi.fn(async (feeds: Record<string, Ort.Tensor>) => {
        const tokenCount = feeds.input_ids.dims[1];
        const durations = Array.from({ length: tokenCount }, () => 2);
        const samples = plan.waveform?.(tokenCount * 2) ?? new Float32Array(tokenCount * 2 * 600).fill(0.5);
        return {
          waveform: new actual.Tensor("float32", samples, [samples.length]),
          durations: new actual.Tensor("int64", BigInt64Array.from(durations, BigInt), [tokenCount]),
        };
      });
      const session = { backend, model: new TextDecoder().decode(model), run, release: vi.fn(async () => undefined) };
      sessions.push(session);
      return session;
    });
    return { ...actual, env: ortEnv, InferenceSession: { create } };
  });
  const loadEspeakPhonemizer = vi.fn(async () => phonemize);
  vi.doMock("../lib/espeakPhonemizer", async (importOriginal) => ({
    ...await importOriginal<typeof import("../lib/espeakPhonemizer")>(),
    loadEspeakPhonemizer,
  }));
  vi.doMock("../lib/onnxWasmAssets", () => ({
    TRANSFORMERS_ONNX_WASM_ASSETS: { asyncify: { mjs: "/ort.mjs", wasm: "/ort.wasm" } },
    PHONEMIZER_MODULE_URL: "/assets/phonemizer.js",
  }));
  vi.doMock("../lib/webgpu", () => ({ canInitializeWebGPU: async () => webgpu }));
  // The fake graphs are not protobuf; the rewrite has its own tests.
  const castFloat64ToFloat32 = vi.fn((bytes: Uint8Array) => (bytes.length > 0 ? 1 : 0));
  vi.doMock("../lib/onnxFloat64", () => ({ castFloat64ToFloat32 }));
  vi.doMock("./manifests/kittenPico", () => ({ KITTEN_PICO_ASSETS: MANIFESTS.pico }));
  vi.doMock("./manifests/kittenNano", () => ({ KITTEN_NANO_ASSETS: MANIFESTS.nano }));
  vi.doMock("./manifests/kittenMini", () => ({ KITTEN_MINI_ASSETS: MANIFESTS.mini }));
  // Real npz/config/vocab parsing has its own tests; here the worker only has to hand them the verified bytes.
  const parsed = { voices: [] as string[], config: [] as string[], vocab: [] as string[] };
  vi.doMock("../lib/kittenVoices", async (importOriginal) => {
    const actual = await importOriginal<typeof KittenVoices>();
    const data = new Float32Array(510 * 256);
    return {
      ...actual,
      parseKittenVoices: (buffer: ArrayBuffer, model: KittenVoices.KittenModel) => {
        parsed.voices.push(new TextDecoder().decode(buffer));
        return new Map(model.voices.map((voice) => [voice.key, new actual.KittenStyleTable({ shape: [510, 256], data }, voice.key)]));
      },
      parseKittenConfig: (buffer: ArrayBuffer) => {
        parsed.config.push(new TextDecoder().decode(buffer));
      },
      parseKittenVocabulary: (buffer: ArrayBuffer) => {
        parsed.vocab.push(new TextDecoder().decode(buffer));
        return VOCAB;
      },
    };
  });

  await import("./kitten.worker");
  return {
    messages,
    scope,
    sessions,
    ortEnv,
    fetchMock,
    parsed,
    loadEspeakPhonemizer,
    castFloat64ToFloat32,
    send: (message: WorkerInMessage) => scope.onmessage?.({ data: message } as MessageEvent<WorkerInMessage>),
    ofType: <T extends StyleTtsOutMessage["type"]>(type: T) =>
      messages.filter((message) => message.type === type) as Array<Extract<StyleTtsOutMessage, { type: T }>>,
  };
}

type Worker = Awaited<ReturnType<typeof startWorker>>;

async function settledLoad(worker: Worker, preferredVoice?: string) {
  worker.send({ type: "LOAD", preferredVoice });
  await vi.waitFor(() => expect(worker.ofType("READY").length + worker.ofType("ERROR").length).toBe(1));
}

function fetchedUrls(worker: Worker): string[] {
  return worker.fetchMock.mock.calls.map(([url]) => url);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("kitten.worker", () => {
  it("loads the default size's int8 graph on WASM with verified files, warms up and lists every size's voices", async () => {
    const worker = await startWorker();

    await settledLoad(worker);

    expect(worker.ofType("READY")).toEqual([{
      type: "READY",
      voices: kittenEngine.voices().map((voice) => voice.id),
      backend: "wasm",
    }]);
    expect(worker.ofType("READY")[0].voices).toHaveLength(25);
    expect(fetchedUrls(worker).sort()).toEqual(sizeUrls("nano").sort());
    expect(worker.parsed).toEqual({ voices: ["nano voices"], config: ["{\"nano\":true}"], vocab: ["{\"vocab\":\"nano\"}"] });
    expect(worker.loadEspeakPhonemizer).toHaveBeenCalledWith("/assets/phonemizer.js");
    // The float64 Cast is rewritten on the verified graph bytes before a session sees them.
    expect(worker.castFloat64ToFloat32).toHaveBeenCalledOnce();
    expect(new TextDecoder().decode(worker.castFloat64ToFloat32.mock.calls[0][0])).toBe("nano graph bytes");
    expect(worker.sessions.map(({ backend, model }) => ({ backend, model }))).toEqual([{ backend: "wasm", model: "nano graph bytes" }]);
    // The warm-up proved the session before READY.
    expect(worker.sessions[0].run).toHaveBeenCalledOnce();
    expect(worker.ortEnv.wasm).toEqual({ wasmPaths: { mjs: "/ort.mjs", wasm: "/ort.wasm" }, numThreads: 1 });
    const percents = worker.ofType("LOAD_PROGRESS").map((message) => message.percent);
    expect(percents[0]).toBe(0);
    expect(percents.at(-1)).toBe(100);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
  });

  it("loads only the preferred voice's size", async () => {
    const worker = await startWorker();

    await settledLoad(worker, "pico:frank");

    expect(fetchedUrls(worker).sort()).toEqual(sizeUrls("pico").sort());
    expect(worker.sessions.map(({ model }) => model)).toEqual(["pico graph bytes"]);
  });

  it("generates 24 kHz chunks with exact offsets and word timings", async () => {
    const worker = await startWorker();
    await settledLoad(worker);
    const text = "Hello there. How are you?";

    worker.send({ type: "GENERATE", generationId: "g1", text, voice: "nano:otis", speed: 1, quality: 5 });
    await vi.waitFor(() => expect(worker.ofType("GENERATION_COMPLETE")).toEqual([{ type: "GENERATION_COMPLETE", generationId: "g1" }]));

    const chunks = worker.ofType("AUDIO_CHUNK");
    expect(chunks.length).toBeGreaterThan(0);
    for (const chunk of chunks) {
      expect(chunk.generationId).toBe("g1");
      expect(chunk.samplingRate).toBe(24_000);
      expect(text.slice(chunk.textStart, chunk.textEnd)).toBe(chunk.text);
      expect(chunk.audio.length).toBeGreaterThan(0);
    }
    const words = chunks.flatMap((chunk) => chunk.wordTimings ?? []).map((timing) => text.slice(timing.start, timing.end));
    expect(words).toEqual(["Hello", "there", "How", "are", "you"]);
  });

  it("downloads and switches to another size when a voice of it is asked for, closing the previous size", async () => {
    const worker = await startWorker();
    await settledLoad(worker);
    const loadMessages = worker.ofType("LOAD_PROGRESS").length;

    worker.send({ type: "GENERATE", generationId: "g1", text: "Hello there.", voice: "mini:diana", speed: 1, quality: 5 });
    await vi.waitFor(() => expect(worker.ofType("GENERATION_COMPLETE")).toHaveLength(1));

    expect(fetchedUrls(worker).slice(4).sort()).toEqual(sizeUrls("mini").sort());
    expect(worker.sessions.map(({ model }) => model)).toEqual(["nano graph bytes", "mini graph bytes"]);
    expect(worker.sessions[0].release).toHaveBeenCalledOnce();
    expect(worker.sessions[1].run).toHaveBeenCalledTimes(2);
    const percents = worker.ofType("LOAD_PROGRESS").slice(loadMessages).map((message) => message.percent);
    expect(percents.length).toBeGreaterThan(0);
    expect(percents.at(-1)).toBe(100);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));

    // A voice of the open size reuses it.
    worker.send({ type: "GENERATE", generationId: "g2", text: "Again.", voice: "mini:max", speed: 1, quality: 5 });
    await vi.waitFor(() => expect(worker.ofType("GENERATION_COMPLETE")).toHaveLength(2));
    expect(worker.sessions).toHaveLength(2);
    expect(worker.fetchMock).toHaveBeenCalledTimes(8);
  });

  it.each([false, true])("emits the passages the Kitten engine previews for the Reader (WebGPU: %s)", async (webgpu) => {
    const worker = await startWorker({ webgpu });
    await settledLoad(worker);
    const backend = worker.ofType("READY")[0].backend!;

    worker.send({ type: "GENERATE", generationId: "g1", text: PREVIEW_TEXT, voice: "nano:eleanor", speed: 1, quality: 5 });
    await vi.waitFor(() => expect(worker.ofType("GENERATION_COMPLETE")).toHaveLength(1));

    const preview = kittenEngine.previewChunks(PREVIEW_TEXT, { settings: kittenEngine.defaultSettings, backend, quality: 5 });
    expect(preview.length).toBeGreaterThan(1);
    expect(worker.ofType("AUDIO_CHUNK").map(({ text, textStart, textEnd }) => ({ text, start: textStart, end: textEnd })))
      .toEqual(preview.map(({ text, start, end }) => ({ text, start, end })));
  });

  it("runs on WebGPU when it initializes and plans longer chunks there", async () => {
    const worker = await startWorker({ webgpu: true });
    await settledLoad(worker);
    const sentence = "This sentence is long enough that two of them together run past the planner's limit for WASM, which stops at two hundred and forty.";
    const text = Array.from({ length: 6 }, () => sentence).join(" ");

    worker.send({ type: "GENERATE", generationId: "g1", text, voice: "nano:eleanor", speed: 1, quality: 5 });
    await vi.waitFor(() => expect(worker.ofType("GENERATION_COMPLETE")).toHaveLength(1));

    expect(worker.ofType("READY")[0].backend).toBe("webgpu");
    expect(worker.sessions.map(({ backend, model }) => ({ backend, model }))).toEqual([{ backend: "webgpu", model: "nano graph bytes" }]);
    expect(Math.max(...worker.ofType("AUDIO_CHUNK").map((chunk) => chunk.text.length))).toBeGreaterThan(240);
  });

  it("falls back to WASM on the downloaded bytes when WebGPU warm-up yields NaN audio", async () => {
    const worker = await startWorker({
      webgpu: true,
      plans: { webgpu: { waveform: (frames) => new Float32Array(frames * 600).fill(Number.NaN) } },
    });

    await settledLoad(worker);

    expect(worker.ofType("READY")[0].backend).toBe("wasm");
    expect(worker.sessions.map(({ backend, model }) => ({ backend, model }))).toEqual([
      { backend: "webgpu", model: "nano graph bytes" },
      { backend: "wasm", model: "nano graph bytes" },
    ]);
    expect(worker.sessions[0].release).toHaveBeenCalledOnce();
    expect(worker.sessions[1].release).not.toHaveBeenCalled();
    expect(worker.fetchMock).toHaveBeenCalledTimes(4);
  });

  it("reports the last backend error when every backend fails", async () => {
    const worker = await startWorker({
      webgpu: true,
      plans: { webgpu: { createError: new Error("no adapter") }, wasm: { createError: new Error("out of memory") } },
    });

    await settledLoad(worker);

    expect(worker.ofType("ERROR")).toEqual([{ type: "ERROR", scope: "load", message: "out of memory" }]);
  });

  it("refuses files that fail digest verification before creating a session", async () => {
    const worker = await startWorker({ serve: { [fileUrl("nano", FILES.nano.voices)]: "nano VOICES" } });

    await settledLoad(worker);

    expect(worker.ofType("ERROR")).toEqual([{
      type: "ERROR",
      scope: "load",
      message: "Kitten TTS voices_en.npz failed integrity verification.",
    }]);
    expect(worker.sessions).toHaveLength(0);
    expect(worker.parsed.voices).toHaveLength(0);
  });

  it("clears its cache on a forced reload", async () => {
    const storage = { open: vi.fn(async () => { throw new Error("blocked"); }), delete: vi.fn(async () => true) };
    const worker = await startWorker({ caches: storage });
    await settledLoad(worker);

    worker.send({ type: "LOAD", forceReload: true });
    await vi.waitFor(() => expect(worker.ofType("READY")).toHaveLength(2));

    expect(storage.delete).toHaveBeenCalledWith("transformers-cache-kitten-v1");
    expect(worker.sessions[0].release).toHaveBeenCalledOnce();
  });

  it("closes on CANCEL", async () => {
    const worker = await startWorker();
    await settledLoad(worker);

    worker.send({ type: "CANCEL" });

    expect(worker.ofType("CANCELLED")).toHaveLength(1);
    expect(worker.scope.close).toHaveBeenCalledOnce();
  });
});
