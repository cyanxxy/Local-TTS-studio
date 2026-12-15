import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerInMessage, WorkerOutMessage } from "../types";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

interface MockTensorLike {
  dims: number[];
}

type MockPipelineInstance = ReturnType<typeof vi.fn> & {
  dispose: ReturnType<typeof vi.fn>;
  model: { config: { style_dim: number } };
};

interface LoadWorkerModuleOptions {
  allowRemoteModels?: boolean;
  canInitializeWebGPU?: boolean;
  chunkTexts?: string[];
  fetchMode?: "valid" | "invalid";
  pipelineProgressEvents?: unknown[];
  pipelineInstances?: MockPipelineInstance[];
  rechunkTexts?: string[];
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

function createRawAudio(length: number = 8, samplingRate: number = 44_100) {
  return {
    audio: new Float32Array(length).fill(0.2),
    sampling_rate: samplingRate,
  };
}

function createPipelineInstance(
  responses: Array<unknown>,
  calls: Array<{ text: string | string[]; options: Record<string, unknown> }>,
): MockPipelineInstance {
  const instance = vi.fn(async (text: string | string[], options: Record<string, unknown>) => {
    calls.push({ text, options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as MockPipelineInstance;

  instance.dispose = vi.fn(async () => undefined);
  instance.model = { config: { style_dim: 128 } };
  return instance;
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function loadWorkerModule({
  allowRemoteModels = true,
  canInitializeWebGPU = false,
  chunkTexts = ["First sentence.", "Second sentence.", "Third sentence."],
  fetchMode = "valid",
  pipelineProgressEvents = [
    {},
    { file: "model.onnx", status: "progress", loaded: 5, total: 10 },
    { file: "model.onnx", status: "done" },
  ],
  pipelineInstances,
  rechunkTexts = [],
}: LoadWorkerModuleOptions = {}) {
  vi.resetModules();

  const postedMessages: WorkerOutMessage[] = [];
  const workerGlobal = {
    close: vi.fn(),
    postMessage: vi.fn((message: WorkerOutMessage) => {
      postedMessages.push(message);
    }),
    onmessage: null as ((event: MessageEvent<WorkerInMessage>) => void) | null,
  };

  vi.stubGlobal("self", workerGlobal);
  const fetchModeRef = { current: fetchMode };
  vi.stubGlobal("fetch", vi.fn(async () => {
    const payload = fetchModeRef.current === "valid"
      ? new Float32Array(128).buffer
      : new Uint8Array([1, 2]).buffer;
    return new Response(payload, {
      status: 200,
      headers: {
        "content-length": String(payload.byteLength),
      },
    });
  }));

  class MockTensor {
    type: string;
    data: Float32Array;
    dims: number[];

    constructor(type: string, data: Float32Array, dims: number[]) {
      this.type = type;
      this.data = data;
      this.dims = dims;
    }
  }

  const pipelineCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
  const pipelineQueue = pipelineInstances ?? [
    createPipelineInstance([createRawAudio()], pipelineCalls),
  ];

  const createPipeline = vi.fn(async (_task: string, _modelId: string, options?: { progress_callback?: (info: unknown) => void }) => {
    for (const event of pipelineProgressEvents) {
      options?.progress_callback?.(event);
    }
    const next = pipelineQueue.shift();
    if (!next) {
      throw new Error("No pipeline instance queued for test.");
    }
    return next;
  });

  vi.doMock("@huggingface/transformers", () => ({
    env: {
      allowRemoteModels,
      remoteHost: "https://huggingface.co",
      remotePathTemplate: "/{model}/resolve/{revision}/",
      backends: {
        onnx: {
          webgpu: {},
          wasm: {},
        },
      },
    },
    pipeline: createPipeline,
    TextToAudioPipeline: class {},
    Tensor: MockTensor,
  }));

  vi.doMock("../lib/transformersCache", () => ({
    initializeTransformersCache: vi.fn(async () => null),
    getTransformersModelCache: vi.fn(async () => null),
  }));

  vi.doMock("../lib/webgpu", () => ({
    canInitializeWebGPU: vi.fn(async () => canInitializeWebGPU),
  }));

  vi.doMock("../lib/onnxRuntime", () => ({
    configureTransformersOnnxRuntime: vi.fn(() => undefined),
  }));

  vi.doMock("../lib/chunking", () => ({
    chunkForSupertonicDetailed: vi.fn(() => chunkTexts.map((text, index) => ({
      text,
      start: index * 20,
      end: index * 20 + text.length,
      pauseAfterSec: 0,
      pauseKind: "sentence",
    }))),
    rechunkChunkForRetry: vi.fn(() => rechunkTexts.map((text, index) => ({
      text,
      start: index * 10,
      end: index * 10 + text.length,
      pauseAfterSec: 0,
      pauseKind: "sentence",
    }))),
  }));

  vi.doMock("../lib/textTuning", () => ({
    resolvePauseSeconds: vi.fn((_pauseKind: string, fallbackPause: number) => fallbackPause),
    resolveSentenceSpeed: vi.fn((speed: number) => speed),
    tuneChunkText: vi.fn((text: string) => text),
  }));

  await import("./supertonic.worker");

  function dispatch(message: WorkerInMessage): void {
    workerGlobal.onmessage?.({ data: message } as MessageEvent<WorkerInMessage>);
  }

  return {
    createPipeline,
    dispatch,
    fetchModeRef,
    flushPromises,
    pipelineCalls,
    postedMessages,
    workerGlobal,
  };
}

describe("supertonic.worker", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses Transformers.js v4 aggregate progress events for byte-weighted load progress", async () => {
    const instance = createPipelineInstance([createRawAudio()], []);
    const { dispatch, postedMessages } = await loadWorkerModule({
      pipelineProgressEvents: [
        { status: "progress_total", progress: 25, loaded: 25, total: 100, files: {} },
        { status: "progress_total", progress: 75, loaded: 75, total: 100, files: {} },
      ],
      pipelineInstances: [instance],
    });

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY")).toBe(true);
    });

    expect(postedMessages).toEqual(expect.arrayContaining([
      { type: "LOAD_PROGRESS", percent: 21 },
      { type: "LOAD_PROGRESS", percent: 63 },
    ]));
  });

  it("uses the downloaded revision for tokenizer probes that default to main", async () => {
    const { dispatch, postedMessages } = await loadWorkerModule();
    dispatch({ type: "LOAD" });
    await vi.waitFor(() => expect(postedMessages.some(message => message.type === "READY")).toBe(true));
    const { env } = await import("@huggingface/transformers");
    const { SUPERTONIC_MODEL_ID, SUPERTONIC_MODEL_REVISION } = await import("../constants");
    const { buildTransformersRemoteFileUrl } = await import("../lib/supertonicRuntime");
    const resolve = (revision: string) => buildTransformersRemoteFileUrl({
      remoteHost: env.remoteHost, remotePathTemplate: env.remotePathTemplate,
      modelId: SUPERTONIC_MODEL_ID, filename: "tokenizer_config.json", revision,
    });
    expect(resolve("main")).toBe(`https://huggingface.co/${SUPERTONIC_MODEL_ID}/resolve/${SUPERTONIC_MODEL_REVISION}/tokenizer_config.json`);
    expect(resolve("main")).toBe(resolve(SUPERTONIC_MODEL_REVISION));
  });

  it("keeps the load progress milestones for per-file download events", async () => {
    const { dispatch, postedMessages } = await loadWorkerModule();

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY")).toBe(true);
    });

    // Downloads fill 0-84; voice preload, warm-up, and READY take the rest.
    expect(postedMessages.filter((message) => message.type === "LOAD_PROGRESS")).toEqual([
      { type: "LOAD_PROGRESS", percent: 0 },
      { type: "LOAD_PROGRESS", percent: 42 },
      { type: "LOAD_PROGRESS", percent: 84 },
      { type: "LOAD_PROGRESS", percent: 84 },
      { type: "LOAD_PROGRESS", percent: 92 },
      { type: "LOAD_PROGRESS", percent: 99 },
    ]);
  });

  it("suppresses stale generation output after cancel", async () => {
    const deferred = createDeferred<ReturnType<typeof createRawAudio>>();
    const pipelineCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const generationInstance = createPipelineInstance([createRawAudio(), deferred.promise], pipelineCalls);

    const { dispatch, postedMessages, workerGlobal } = await loadWorkerModule({
      chunkTexts: ["Only sentence."],
      pipelineInstances: [generationInstance],
    });

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY")).toBe(true);
    });

    dispatch({
      type: "GENERATE",
      text: "Only sentence.",
      voice: "Female",
      speed: 1,
      quality: 5,
    });
    dispatch({ type: "CANCEL" });
    expect(postedMessages).toContainEqual({ type: "CANCELLED" });
    expect(workerGlobal.close).toHaveBeenCalledOnce();

    deferred.resolve(createRawAudio());
    await flushPromises();

    const generationMessages = postedMessages.filter((message) => (
      message.type === "AUDIO_CHUNK" || message.type === "GENERATION_COMPLETE"
    ));
    expect(generationMessages).toHaveLength(0);
  });

  it("disposes the previous pipeline on force reload", async () => {
    const initialCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const reloadCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const firstInstance = createPipelineInstance([createRawAudio()], initialCalls);
    const secondInstance = createPipelineInstance([createRawAudio()], reloadCalls);

    const { dispatch, postedMessages } = await loadWorkerModule({
      chunkTexts: ["Only sentence."],
      pipelineInstances: [firstInstance, secondInstance],
    });

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY")).toBe(true);
    });

    dispatch({ type: "LOAD", forceReload: true });
    await vi.waitFor(() => {
      expect(postedMessages.filter((message) => message.type === "READY")).toHaveLength(2);
    });

    expect(firstInstance.dispose).toHaveBeenCalledTimes(1);
    expect(secondInstance.dispose).not.toHaveBeenCalled();
  });

  it("disposes a newly created pipeline if load fails after creation", async () => {
    const pipelineCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const failingInstance = createPipelineInstance([createRawAudio()], pipelineCalls);

    const { dispatch, postedMessages } = await loadWorkerModule({
      chunkTexts: ["Only sentence."],
      fetchMode: "invalid",
      pipelineInstances: [failingInstance],
    });

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "ERROR")).toBe(true);
    });

    expect(failingInstance.dispose).toHaveBeenCalledTimes(1);
  });

  it("falls back to wasm when WebGPU warmup inference fails", async () => {
    const webgpuCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const wasmCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const webgpuInstance = createPipelineInstance([new Error("webgpu warmup failed")], webgpuCalls);
    const wasmInstance = createPipelineInstance([createRawAudio()], wasmCalls);

    const { dispatch, postedMessages } = await loadWorkerModule({
      canInitializeWebGPU: true,
      pipelineInstances: [webgpuInstance, wasmInstance],
    });

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY" && message.backend === "wasm")).toBe(true);
    });

    expect(webgpuInstance.dispose).toHaveBeenCalledTimes(1);
    expect(wasmInstance.dispose).not.toHaveBeenCalled();
    expect(webgpuCalls[0]?.text).toBe("<en>Hello</en>");
    expect(wasmCalls[0]?.text).toBe("<en>Hello</en>");
    expect(postedMessages.some((message) => message.type === "ERROR")).toBe(false);
  });

  it("sends batch-safe speaker embeddings once batching becomes active", async () => {
    const pipelineCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const batchingInstance = createPipelineInstance([
      createRawAudio(),
      createRawAudio(),
      [createRawAudio(), createRawAudio()],
    ], pipelineCalls);

    const { dispatch, postedMessages } = await loadWorkerModule({
      chunkTexts: ["First sentence.", "Second sentence.", "Third sentence."],
      pipelineInstances: [batchingInstance],
    });

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY")).toBe(true);
    });

    dispatch({
      type: "GENERATE",
      text: "First sentence. Second sentence. Third sentence.",
      voice: "Female",
      speed: 1,
      quality: 5,
    });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "GENERATION_COMPLETE")).toBe(true);
    });

    expect(Array.isArray(pipelineCalls[2]?.text)).toBe(true);
    const speakerEmbeddings = pipelineCalls[2]?.options.speaker_embeddings as MockTensorLike;
    expect(speakerEmbeddings.dims).toEqual([1, 128]);
  });

  it("reuses a loaded model, lazy-loads voices, and rejects unknown voices", async () => {
    const pipelineCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const instance = createPipelineInstance([createRawAudio()], pipelineCalls);
    const { dispatch, postedMessages } = await loadWorkerModule({
      pipelineInstances: [instance],
    });

    dispatch({ type: "LOAD", preferredVoice: "Male", debugProfiling: true });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY")).toBe(true);
    });

    dispatch({ type: "LOAD", preferredVoice: "Male 2" });
    await vi.waitFor(() => {
      expect(postedMessages.filter((message) => message.type === "READY")).toHaveLength(2);
    });

    dispatch({
      type: "GENERATE",
      text: "Bad voice.",
      voice: "Unknown",
      speed: 1,
      quality: 5,
    });

    await vi.waitFor(() => expect(postedMessages.at(-1)).toMatchObject({
      type: "ERROR",
      message: "Unknown voice: Unknown",
      scope: "generate",
    }));
  });

  it("falls back to whole text when chunking returns no chunks", async () => {
    const pipelineCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const instance = createPipelineInstance([createRawAudio(), createRawAudio()], pipelineCalls);
    const { dispatch, postedMessages } = await loadWorkerModule({
      chunkTexts: [],
      pipelineInstances: [instance],
    });

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY")).toBe(true);
    });

    dispatch({
      type: "GENERATE",
      text: "Fallback text.",
      voice: "Female",
      speed: 1,
      quality: 5,
      pauseOverridesSec: { none: 0.2 },
    });

    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "GENERATION_COMPLETE")).toBe(true);
    });
    expect(postedMessages.find((message) => message.type === "AUDIO_CHUNK")).toMatchObject({
      text: "Fallback text.",
      pauseAfterSec: 0,
    });
  });

  it("falls back from a failed batch to single chunk generation", async () => {
    const pipelineCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const instance = createPipelineInstance([
      createRawAudio(),
      createRawAudio(),
      createRawAudio(),
      createRawAudio(),
      createRawAudio(),
    ], pipelineCalls);
    const { dispatch, postedMessages } = await loadWorkerModule({
      chunkTexts: ["First.", "Second.", "Third."],
      pipelineInstances: [instance],
    });

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY")).toBe(true);
    });

    dispatch({
      type: "GENERATE",
      text: "First. Second. Third.",
      voice: "Female",
      speed: 1,
      quality: 5,
    });

    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "GENERATION_COMPLETE")).toBe(true);
    });

    expect(Array.isArray(pipelineCalls[2]?.text)).toBe(true);
    expect(postedMessages.filter((message) => message.type === "AUDIO_CHUNK")).toHaveLength(3);
  });

  it("reports skipped chunk and empty-output generation failures", async () => {
    const failingCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const failingInstance = createPipelineInstance([createRawAudio(), new Error("chunk failed")], failingCalls);
    const failing = await loadWorkerModule({
      chunkTexts: ["Only chunk."],
      pipelineInstances: [failingInstance],
    });

    failing.dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(failing.postedMessages.some((message) => message.type === "READY")).toBe(true);
    });
    failing.dispatch({
      type: "GENERATE",
      text: "Only chunk.",
      voice: "Female",
      speed: 1,
      quality: 5,
    });
    await vi.waitFor(() => expect(failing.postedMessages.at(-1)).toMatchObject({
      type: "ERROR",
      message: expect.stringContaining("Generation completed with skipped segments"),
      scope: "generate",
    }));

    const emptyInstance = createPipelineInstance([createRawAudio()], []);
    const empty = await loadWorkerModule({
      chunkTexts: ["   "],
      pipelineInstances: [emptyInstance],
    });
    empty.dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(empty.postedMessages.some((message) => message.type === "READY")).toBe(true);
    });
    empty.dispatch({
      type: "GENERATE",
      text: "   ",
      voice: "Female",
      speed: 1,
      quality: 5,
    });
    await vi.waitFor(() => expect(empty.postedMessages.at(-1)).toMatchObject({
      type: "ERROR",
      message: "Model returned no audio chunks.",
      scope: "generate",
    }));
  });

  it("keeps the resident pipeline alive when a hot-reload voice preload fails", async () => {
    const pipelineCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const instance = createPipelineInstance([createRawAudio(), createRawAudio()], pipelineCalls);
    const { dispatch, fetchModeRef, postedMessages } = await loadWorkerModule({
      chunkTexts: ["Only sentence."],
      pipelineInstances: [instance],
    });

    dispatch({ type: "LOAD", preferredVoice: "Male" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY")).toBe(true);
    });

    fetchModeRef.current = "invalid";
    dispatch({ type: "LOAD", preferredVoice: "Male 2" });
    await vi.waitFor(() => {
      expect(postedMessages.filter((message) => message.type === "READY")).toHaveLength(2);
    });

    expect(instance.dispose).not.toHaveBeenCalled();
    expect(postedMessages.some((message) => message.type === "ERROR")).toBe(false);

    fetchModeRef.current = "valid";
    dispatch({
      type: "GENERATE",
      text: "Only sentence.",
      voice: "Female",
      speed: 1,
      quality: 5,
    });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "GENERATION_COMPLETE")).toBe(true);
    });
  });

  it("does not re-emit already emitted batch items when a later batch item fails", async () => {
    const pipelineCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const instance = createPipelineInstance([
      createRawAudio(), // warmup
      createRawAudio(), // single: "First."
      [createRawAudio(), createRawAudio(0)], // batch: "Second." valid, "Third." empty audio
      createRawAudio(), // single retry: "Third."
    ], pipelineCalls);
    const { dispatch, postedMessages } = await loadWorkerModule({
      chunkTexts: ["First.", "Second.", "Third."],
      pipelineInstances: [instance],
    });

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "READY")).toBe(true);
    });

    dispatch({
      type: "GENERATE",
      text: "First. Second. Third.",
      voice: "Female",
      speed: 1,
      quality: 5,
    });
    await vi.waitFor(() => {
      expect(postedMessages.some((message) => message.type === "GENERATION_COMPLETE")).toBe(true);
    });

    const audioChunks = postedMessages.filter((message): message is Extract<WorkerOutMessage, { type: "AUDIO_CHUNK" }> => (
      message.type === "AUDIO_CHUNK"
    ));
    expect(audioChunks.map((chunk) => chunk.text)).toEqual(["First.", "Second.", "Third."]);
  });

  it("reports disabled remote downloads during voice preload", async () => {
    const instance = createPipelineInstance([createRawAudio()], []);
    const { dispatch, postedMessages } = await loadWorkerModule({
      allowRemoteModels: false,
      pipelineInstances: [instance],
    });

    dispatch({ type: "LOAD" });
    await vi.waitFor(() => expect(postedMessages.at(-1)).toMatchObject({
      type: "ERROR",
      message: expect.stringContaining("Remote model downloads are disabled"),
      scope: "load",
    }));
  });
});

describe("Supertonic 2 language conditioning", () => {
  it.each(["ko", "es", "pt", "fr"])("passes %s language tags to inference", async (language) => {
    const calls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const instance = createPipelineInstance([createRawAudio(), createRawAudio()], calls);
    const { dispatch, postedMessages } = await loadWorkerModule({ chunkTexts: ["Bonjour."], pipelineInstances: [instance] });
    dispatch({ type: "LOAD" });
    await vi.waitFor(() => expect(postedMessages.some((message) => message.type === "READY")).toBe(true));
    dispatch({ type: "GENERATE", text: "Bonjour.", voice: "Female", speed: 1, quality: 5, language });
    await vi.waitFor(() => expect(postedMessages.some((message) => message.type === "GENERATION_COMPLETE")).toBe(true));
    expect(calls.at(-1)?.text).toBe(`<${language}>Bonjour.</${language}>`);
  });
});

describe("Supertonic 2 soft abort", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function generationEvents(messages: WorkerOutMessage[]): Array<[string, string | undefined]> {
    return messages.map((message) => [message.type, "generationId" in message ? message.generationId : undefined]);
  }

  it("stops after the in-flight inference and keeps the pipeline loaded for the next generation", async () => {
    const pending = createDeferred<ReturnType<typeof createRawAudio>>();
    const calls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const instance = createPipelineInstance([createRawAudio(), pending.promise, createRawAudio(), createRawAudio()], calls);
    const { createPipeline, dispatch, postedMessages, workerGlobal } = await loadWorkerModule({
      chunkTexts: ["First sentence.", "Second sentence."],
      pipelineInstances: [instance],
    });
    dispatch({ type: "LOAD" });
    await vi.waitFor(() => expect(postedMessages.some((message) => message.type === "READY")).toBe(true));
    const afterLoad = postedMessages.length;

    dispatch({ type: "GENERATE", generationId: "a", text: "First sentence. Second sentence.", voice: "Female", speed: 1, quality: 5 });
    // The warm-up, then the first chunk of "a".
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    dispatch({ type: "ABORT", generationId: "a" });
    dispatch({ type: "GENERATE", generationId: "b", text: "First sentence. Second sentence.", voice: "Female", speed: 1, quality: 5 });
    await flushPromises();
    // "b" waits for the aborted inference instead of running beside it.
    expect(calls).toHaveLength(2);

    pending.resolve(createRawAudio());
    await vi.waitFor(() => expect(postedMessages.at(-1)).toEqual({ type: "GENERATION_COMPLETE", generationId: "b" }));

    // "a" never emitted its first chunk nor ran its second.
    expect(generationEvents(postedMessages.slice(afterLoad))).toEqual([
      ["ABORTED", "a"],
      ["AUDIO_CHUNK", "b"],
      ["AUDIO_CHUNK", "b"],
      ["GENERATION_COMPLETE", "b"],
    ]);
    expect(calls).toHaveLength(4);
    expect(createPipeline).toHaveBeenCalledOnce();
    expect(instance.dispose).not.toHaveBeenCalled();
    expect(workerGlobal.close).not.toHaveBeenCalled();
  });

  it("ignores an ABORT for a generation that already finished", async () => {
    const pending = createDeferred<ReturnType<typeof createRawAudio>>();
    const calls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const instance = createPipelineInstance([createRawAudio(), createRawAudio(), pending.promise], calls);
    const { dispatch, postedMessages } = await loadWorkerModule({
      chunkTexts: ["Only sentence."],
      pipelineInstances: [instance],
    });
    dispatch({ type: "LOAD" });
    await vi.waitFor(() => expect(postedMessages.some((message) => message.type === "READY")).toBe(true));

    dispatch({ type: "GENERATE", generationId: "a", text: "Only sentence.", voice: "Female", speed: 1, quality: 5 });
    await vi.waitFor(() => expect(postedMessages.at(-1)).toEqual({ type: "GENERATION_COMPLETE", generationId: "a" }));
    const afterA = postedMessages.length;

    dispatch({ type: "GENERATE", generationId: "b", text: "Only sentence.", voice: "Female", speed: 1, quality: 5 });
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    dispatch({ type: "ABORT", generationId: "a" });
    await flushPromises();
    pending.resolve(createRawAudio());
    await vi.waitFor(() => expect(postedMessages.at(-1)).toEqual({ type: "GENERATION_COMPLETE", generationId: "b" }));

    expect(generationEvents(postedMessages.slice(afterA))).toEqual([
      ["ABORTED", "a"],
      ["AUDIO_CHUNK", "b"],
      ["GENERATION_COMPLETE", "b"],
    ]);
  });

  it("waits for the running inference before a forced reload disposes the pipeline", async () => {
    const pending = createDeferred<ReturnType<typeof createRawAudio>>();
    const firstCalls: Array<{ text: string | string[]; options: Record<string, unknown> }> = [];
    const first = createPipelineInstance([createRawAudio(), pending.promise], firstCalls);
    const second = createPipelineInstance([createRawAudio()], []);
    const { createPipeline, dispatch, postedMessages } = await loadWorkerModule({
      chunkTexts: ["Only sentence."],
      pipelineInstances: [first, second],
    });
    dispatch({ type: "LOAD" });
    await vi.waitFor(() => expect(postedMessages.some((message) => message.type === "READY")).toBe(true));

    dispatch({ type: "GENERATE", generationId: "a", text: "Only sentence.", voice: "Female", speed: 1, quality: 5 });
    await vi.waitFor(() => expect(firstCalls).toHaveLength(2));
    dispatch({ type: "LOAD", forceReload: true });
    await flushPromises();
    expect(first.dispose).not.toHaveBeenCalled();
    expect(createPipeline).toHaveBeenCalledOnce();

    pending.resolve(createRawAudio());
    await vi.waitFor(() => expect(postedMessages.filter((message) => message.type === "READY")).toHaveLength(2));
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(createPipeline).toHaveBeenCalledTimes(2);
    expect(postedMessages.some((message) => message.type === "AUDIO_CHUNK")).toBe(false);
    expect(postedMessages.some((message) => message.type === "ERROR")).toBe(false);
  });
});
