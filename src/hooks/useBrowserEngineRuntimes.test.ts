import { useModelLoader } from "./useModelLoader";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackClock } from "../lib/playbackClock";
import type { SynthesisChunk } from "../shared/engineRuntime";
import type { WorkerInMessage, WorkerOutMessage } from "../types";
import type { AudioSegment, UseAudioPlayerReturn } from "./useAudioPlayer";
import { useBrowserEngineRuntimes } from "./useBrowserEngineRuntimes";

// Whether a cloned Chatterbox voice reaches the worker is up to the test.
const referenceSync = vi.hoisted(() => ({ failure: null as Error | null }));
vi.mock("../lib/chatterboxClips", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/chatterboxClips")>(),
  ensureChatterboxReference: async () => {
    if (referenceSync.failure) throw referenceSync.failure;
  },
}));

class LoadingWorker extends EventTarget {
  static instances: LoadingWorker[] = [];
  posted: WorkerInMessage[] = [];
  terminate = vi.fn();
  onmessage: ((event: MessageEvent<WorkerOutMessage>) => void) | null = null;
  readonly url: string;

  constructor(url: URL) {
    super();
    this.url = String(url);
    LoadingWorker.instances.push(this);
  }

  postMessage(message: WorkerInMessage) {
    this.posted.push(message);
    if (message.type === "LOAD") {
      queueMicrotask(() => this.emit({ type: "READY", voices: ["af_heart", "af_bella"], backend: "webgpu" }));
    }
  }

  emit(message: WorkerOutMessage) {
    const event = new MessageEvent("message", { data: message });
    this.onmessage?.(event);
    this.dispatchEvent(event);
  }

  get generations() {
    return this.posted.filter((message) => message.type === "GENERATE");
  }
}

const SEGMENT: AudioSegment = { id: "seg-1", text: "Retake me please.", startSec: 0, endSec: 1, index: 1, total: 1 };

function createPlayer() {
  return {
    scheduleChunk: vi.fn(async () => undefined),
    beginStream: vi.fn(),
    endStream: vi.fn(),
    reset: vi.fn(),
    stopAll: vi.fn(),
    replaceSegment: vi.fn(),
    segments: [SEGMENT],
    clock: new PlaybackClock(),
  } as unknown as UseAudioPlayerReturn;
}

const SUPPORT = ["kokoro", "kitten"] as const;

function renderRuntimes(savedKokoroVoice = "af_heart") {
  const player = createPlayer();
  const setShowPlayer = vi.fn();
  const view = renderHook(() => useBrowserEngineRuntimes({
    activeModel: "kokoro",
    loader: useModelLoader("kokoro"),
    supportedModels: SUPPORT,
    text: "Enough text for the surface to speak.",
    savedVoices: { kokoro: savedKokoroVoice, kitten: "Bella", paradee: "heart", piper: "en_US-kristin-medium", chatterbox: "chatterbox-default" },
    generationSettings: { speed: 1, quality: 5 },
    player,
    setShowPlayer,
  }));
  return { ...view, player, setShowPlayer };
}

const kokoroWorker = () => LoadingWorker.instances.find((worker) => worker.url.includes("/kokoro.worker"));

describe("useBrowserEngineRuntimes", () => {
  beforeEach(() => {
    referenceSync.failure = null;
    LoadingWorker.instances = [];
    vi.stubGlobal("Worker", LoadingWorker);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("drives the surface through the active engine only, and leaves the other idle", async () => {
    const { result, player } = renderRuntimes();
    await waitFor(() => expect(result.current.runtimes.kokoro.canGenerate).toBe(true));
    const { kitten } = result.current.runtimes;

    expect(kitten).toMatchObject({ id: "kitten", canGenerate: false, isGenerating: false, error: null });
    act(() => {
      kitten.handleGenerate();
      kitten.cancelActiveGeneration();
      kitten.resetGeneratedAudio();
    });
    expect(player.reset).not.toHaveBeenCalled();
    expect(kokoroWorker()?.generations).toHaveLength(0);

    act(() => result.current.runtimes.kokoro.handleGenerate());
    expect(player.beginStream).toHaveBeenCalledOnce();
    expect(kokoroWorker()?.generations).toHaveLength(1);
    expect(result.current.runtimes.kokoro.isGenerating).toBe(true);
  });

  it("speaks a voice the loaded model actually has", async () => {
    const { result } = renderRuntimes("af_retired");
    expect(result.current.voicesInUse.kokoro).toBe("af_retired");

    await waitFor(() => expect(result.current.voices.kokoro).toEqual(["af_heart", "af_bella"]));
    expect(result.current.voicesInUse).toMatchObject({ kokoro: "af_heart", kitten: "Bella" });
  });

  it("refuses to start a generation, and holds a retake, while a request renders on the same worker", async () => {
    const { result, player } = renderRuntimes();
    await waitFor(() => expect(result.current.runtimes.kokoro.canGenerate).toBe(true));
    const chunks: SynthesisChunk[] = [];
    const request = (async () => {
      for await (const chunk of result.current.runtimes.kokoro.synthesize({
        text: "A preview of the voice.",
        settings: { voice: "af_bella" },
        tuning: { speed: 1, quality: 5 },
      })) chunks.push(chunk);
    })();
    await waitFor(() => expect(kokoroWorker()?.generations).toHaveLength(1));
    expect(result.current.runtimes.kokoro.canGenerate).toBe(false);

    act(() => {
      result.current.runtimes.kokoro.handleGenerate();
      result.current.handleRetakeSegment(SEGMENT.id);
    });
    expect(kokoroWorker()?.generations).toHaveLength(1);
    expect(player.beginStream).not.toHaveBeenCalled();

    const [generation] = kokoroWorker()!.generations as Array<Extract<WorkerInMessage, { type: "GENERATE" }>>;
    expect(generation).toMatchObject({ text: "A preview of the voice.", voice: "af_bella" });
    act(() => {
      kokoroWorker()!.emit({ type: "AUDIO_CHUNK", generationId: generation.generationId, audio: new Float32Array(4), samplingRate: 24_000, text: "A preview of the voice.", index: 1, total: 1 });
      kokoroWorker()!.emit({ type: "GENERATION_COMPLETE", generationId: generation.generationId });
    });
    await request;
    expect(chunks).toHaveLength(1);

    // The retake asked for meanwhile runs once the request has finished.
    await waitFor(() => expect(kokoroWorker()?.generations).toHaveLength(2));
    expect(kokoroWorker()!.generations[1]).toMatchObject({ text: SEGMENT.text });
    expect(result.current.isRetakingSegment).toBe(true);
    expect(player.beginStream).not.toHaveBeenCalled();
  });

  it("runs a retake asked for right after a look-ahead render is preempted", async () => {
    const { result } = renderRuntimes();
    await waitFor(() => expect(result.current.runtimes.kokoro.canGenerate).toBe(true));
    const lookahead = new AbortController();
    const request = (async () => {
      try {
        for await (const chunk of result.current.runtimes.kokoro.synthesize({
          text: "The next section.",
          settings: { voice: "af_heart" },
          tuning: { speed: 1, quality: 5 },
          signal: lookahead.signal,
        })) void chunk;
      } catch {
        // Aborted: the look-ahead yielded.
      }
    })();
    await waitFor(() => expect(kokoroWorker()?.generations).toHaveLength(1));

    // What the Reader's Retake does: preempt the look-ahead, then retake.
    act(() => {
      lookahead.abort(new DOMException("The look-ahead yielded to the engine.", "AbortError"));
      result.current.handleRetakeSegment(SEGMENT.id);
    });
    await request;

    await waitFor(() => expect(kokoroWorker()?.generations).toHaveLength(2));
    expect(kokoroWorker()!.generations[1]).toMatchObject({ text: SEGMENT.text });
    expect(result.current.isRetakingSegment).toBe(true);
  });

  it("drops a retake still waiting for the worker when the surface stops", async () => {
    const { result } = renderRuntimes();
    await waitFor(() => expect(result.current.runtimes.kokoro.canGenerate).toBe(true));
    const preview = new AbortController();
    const request = (async () => {
      try {
        for await (const chunk of result.current.runtimes.kokoro.synthesize({
          text: "A preview of the voice.",
          settings: { voice: "af_heart" },
          tuning: { speed: 1, quality: 5 },
          signal: preview.signal,
        })) void chunk;
      } catch {
        // Aborted below.
      }
    })();
    await waitFor(() => expect(kokoroWorker()?.generations).toHaveLength(1));

    act(() => result.current.handleRetakeSegment(SEGMENT.id));
    act(() => result.current.runtimes.kokoro.handleStop());
    act(() => preview.abort());
    await request;
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));

    expect(kokoroWorker()?.generations).toHaveLength(1);
    expect(result.current.isRetakingSegment).toBe(false);
  });

  it("uses the voice from a background Kitten request", async () => {
    const { result } = renderRuntimes();
    const request = (async () => {
      for await (const chunk of result.current.runtimes.kitten.synthesize({
        text: "Hello everyone.",
        settings: { voice: "nano:eleanor" },
        tuning: { speed: 1, quality: 5, language: "en" },
      })) void chunk;
    })();
    const kittenWorker = () => LoadingWorker.instances.find((worker) => worker.url.includes("/kitten.worker"));
    await waitFor(() => expect(kittenWorker()?.generations).toHaveLength(1));

    const [generation] = kittenWorker()!.generations as Array<Extract<WorkerInMessage, { type: "GENERATE" }>>;
    expect(generation).toMatchObject({ voice: "nano:eleanor" });
    act(() => kittenWorker()!.emit({ type: "GENERATION_COMPLETE", generationId: generation.generationId }));
    await request;
  });

  it("clears a cloned voice's failure once it reaches the worker after all", async () => {
    referenceSync.failure = new Error("This cloned voice is no longer loaded.");
    const { result, rerender } = renderHook(({ referenceId }: { referenceId: string }) => useBrowserEngineRuntimes({
      activeModel: "chatterbox",
      loader: useModelLoader("chatterbox"),
      supportedModels: ["kokoro", "chatterbox"],
      text: "Enough text for the surface to speak.",
      savedVoices: { kokoro: "af_heart", kitten: "Bella", paradee: "heart", piper: "en_US-kristin-medium", chatterbox: referenceId },
      generationSettings: { speed: 1, quality: 5 },
      engineFields: { referenceId },
      player: createPlayer(),
      setShowPlayer: vi.fn(),
    }), { initialProps: { referenceId: "clip~mine" } });
    await waitFor(() => expect(result.current.runtimes.chatterbox.error).toBe("This cloned voice is no longer loaded."));

    // The clip is chosen again (another voice, then this one) and loads.
    referenceSync.failure = null;
    rerender({ referenceId: "clip~other" });
    rerender({ referenceId: "clip~mine" });

    await waitFor(() => expect(result.current.runtimes.chatterbox.canGenerate).toBe(true));
    expect(result.current.runtimes.chatterbox.error).toBeNull();
  });
});
