import { BROWSER_MODEL_IDLE_EVICT_MS } from "./useModelLoader";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addChatterboxClipFromWav, getChatterboxClips, removeChatterboxClip } from "../lib/chatterboxClips";
import { PlaybackClock } from "../lib/playbackClock";
import { encodeWavPcm16 } from "../lib/wavCodec";
import { BROWSER_ENGINE_IDS, type BrowserEngineId } from "../models/registry";
import type { EngineRuntime, SynthesisChunk } from "../shared/engineRuntime";
import type { SpeechPipelineChoices } from "../shared/speechPipelineRuntime";
import { createPronunciationDictionary } from "../lib/pronunciation/dictionary";
import type { WorkerInMessage, WorkerOutMessage } from "../types";
import type { UseAudioPlayerReturn } from "./useAudioPlayer";
import type { ChatterboxWorkerInMessage } from "../lib/chatterboxProtocol";
import { useEngineOrchestrator, type OrchestratedEngineSettings } from "./useEngineOrchestrator";

// Kitten, Paradee and Piper run through the real browser worker pool, surface
// generation path and synthesize queue behind the real orchestrator. Only the
// module workers (scripted below) and the desktop/native runtimes are faked.

vi.mock("./useAudio8Runtime", () => ({ useAudio8Runtime: () => ({ id: "audio8", cancelActiveGeneration: vi.fn(), resetGeneratedAudio: vi.fn() }) }));
vi.mock("./useQwen3LocalRuntime", () => ({ useQwen3LocalRuntime: () => ({ id: "qwen3", cancelActiveGeneration: vi.fn(), resetGeneratedAudio: vi.fn() }) }));
vi.mock("../contexts/Qwen3RuntimeContext", () => ({
  useQwen3Runtime: () => ({ available: false, profile: { mode: "customVoice" }, speaker: "Aiden" }),
}));

const PLAIN_SPEECH: SpeechPipelineChoices = { dictionaries: [], normalize: false, cleanup: false };
const TEXT = "A sentence long enough for every engine to speak aloud.";
const TUNING = { speed: 1.1, quality: 5 };
const SUPPORT = BROWSER_ENGINE_IDS;

const NEW_ENGINES = ["kitten", "paradee", "piper"] as const satisfies readonly BrowserEngineId[];
type NewEngine = (typeof NEW_ENGINES)[number];

/** The voice each engine is set to speak, and what its worker reports at LOAD. */
const SETUP: Record<NewEngine, { voice: string; samplingRate: number; reported: string[]; backend: "wasm" | "webgpu" }> = {
  kitten: { voice: "mini:diana", samplingRate: 24_000, reported: ["nano:eleanor", "mini:diana"], backend: "webgpu" },
  paradee: { voice: "heart", samplingRate: 24_000, reported: ["heart"], backend: "wasm" },
  piper: { voice: "en_US-libritts-high#12", samplingRate: 22_050, reported: ["en_US-libritts-high"], backend: "wasm" },
};

const ENGINE_SETTINGS: OrchestratedEngineSettings = {
  kokoro: { voice: "af_heart" },
  kitten: { voice: SETUP.kitten.voice },
  paradee: { voice: SETUP.paradee.voice },
  piper: { voice: SETUP.piper.voice },
  chatterbox: { voice: "chatterbox-default", temperature: 0.8, seed: null },
  audio8: { voice: "clara", seed: null, temperature: null },
  supertonic3: { voice: "M1", language: "en", seed: null },
};

class ScriptedWorker extends EventTarget {
  static instances: ScriptedWorker[] = [];
  /** How Chatterbox answers SET_REFERENCE: accept it, fail it, or stay silent. */
  static referenceReply: "accept" | "fail" | "silent" = "accept";
  posted: Array<WorkerInMessage | ChatterboxWorkerInMessage> = [];
  terminate = vi.fn();
  onmessage: ((event: MessageEvent<WorkerOutMessage>) => void) | null = null;
  readonly engine: string;

  constructor(url: URL | string) {
    super();
    this.engine = /\/(\w+)\.worker/.exec(String(url))?.[1] ?? "unknown";
    ScriptedWorker.instances.push(this);
  }

  postMessage(message: WorkerInMessage | ChatterboxWorkerInMessage) {
    this.posted.push(message);
    if (message.type === "LOAD") {
      const setup = SETUP[this.engine as NewEngine];
      queueMicrotask(() => this.emit({
        type: "READY",
        voices: setup?.reported ?? ["af_heart"],
        backend: setup?.backend ?? "wasm",
      }));
    } else if (message.type === "SET_REFERENCE" && ScriptedWorker.referenceReply !== "silent") {
      const { referenceId } = message as unknown as { referenceId: string };
      queueMicrotask(() => this.emit((ScriptedWorker.referenceReply === "accept"
        ? { type: "REFERENCE_READY", referenceId, digest: "d", durationSec: 5 }
        : { type: "ERROR", scope: "reference", referenceId, message: "The reference clip is silent." }) as never));
    } else if (message.type === "ABORT") {
      const { generationId } = message;
      queueMicrotask(() => this.emit({ type: "ABORTED", generationId }));
    }
  }

  emit(message: WorkerOutMessage) {
    const event = new MessageEvent("message", { data: message });
    this.onmessage?.(event);
    this.dispatchEvent(event);
  }

  get loads() {
    return this.posted.filter((message) => message.type === "LOAD");
  }

  get generations() {
    return this.posted.filter((message) => message.type === "GENERATE");
  }

  /** Answers the newest GENERATE with one passage of audio, then completes it. */
  finishLatest(samplingRate: number) {
    const generationId = this.generations.at(-1)?.generationId;
    this.emit({
      type: "AUDIO_CHUNK",
      generationId,
      audio: new Float32Array(16),
      samplingRate,
      text: TEXT,
      index: 1,
      total: 1,
      textStart: 0,
      textEnd: TEXT.length,
    });
    this.emit({ type: "GENERATION_COMPLETE", generationId });
  }
}

function createPlayer() {
  return {
    scheduleChunk: vi.fn(async () => undefined),
    beginStream: vi.fn(),
    endStream: vi.fn(),
    reset: vi.fn(),
    stopAll: vi.fn(),
    replaceSegment: vi.fn(),
    segments: [],
    clock: new PlaybackClock(),
  } as unknown as UseAudioPlayerReturn;
}

function renderOrchestrator(
  model: BrowserEngineId,
  engineSettings: OrchestratedEngineSettings = ENGINE_SETTINGS,
  support: readonly BrowserEngineId[] = SUPPORT,
  speech: SpeechPipelineChoices = PLAIN_SPEECH,
  text = TEXT,
) {
  const player = createPlayer();
  const setShowPlayer = vi.fn();
  const view = renderHook(({ supportedModels }: { supportedModels: readonly BrowserEngineId[] }) => useEngineOrchestrator({
    surface: "studio",
    audio8Available: false,
    supportedModels,
    debugProfiling: false,
    initialState: { model, desktopModels: { studio: null, reader: null } },
    text,
    speech,
    engineSettings,
    generationSettings: TUNING,
    player,
    setShowPlayer,
    beforeReaderAudioChange: vi.fn(),
    onEngineChange: vi.fn(),
  }), { initialProps: { supportedModels: support } });
  const worker = (engine: string) => ScriptedWorker.instances.filter((instance) => instance.engine === engine).at(-1);
  return { ...view, player, setShowPlayer, worker };
}

async function collect(iterable: AsyncIterable<SynthesisChunk>) {
  const chunks: SynthesisChunk[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

describe("Kitten, Paradee and Piper through the engine orchestrator", () => {
  beforeEach(() => {
    ScriptedWorker.instances = [];
    ScriptedWorker.referenceReply = "accept";
    vi.stubGlobal("Worker", ScriptedWorker);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const clip of getChatterboxClips()) removeChatterboxClip(clip.id);
  });

  describe.each(NEW_ENGINES)("%s", (engine) => {
    const { voice, samplingRate, reported, backend } = SETUP[engine];

    it("loads its worker with its saved voice and reports the voices the model has", async () => {
      const { result, worker } = renderOrchestrator(engine);

      await waitFor(() => expect(result.current.runtimes[engine].modelState.ready).toBe(true));

      expect(worker(engine)?.loads).toHaveLength(1);
      // Piper downloads the voice, and Kitten the size, it will speak first; the others have one model to fetch.
      expect(worker(engine)?.loads[0]).toMatchObject(engine === "piper" || engine === "kitten" ? { preferredVoice: voice } : {});
      expect(result.current.runtimes[engine].modelState.backend).toBe(backend);
      expect(result.current.browser.voices[engine]).toEqual(reported);
      expect(result.current.surfaceEngineSettings[engine]).toEqual({ voice });
      expect(ScriptedWorker.instances.filter((instance) => instance.engine !== engine)).toHaveLength(0);
    });

    it("generates the surface's audio into the shared player with its voice and the Creator tuning", async () => {
      const { result, player, setShowPlayer, worker } = renderOrchestrator(engine);
      await waitFor(() => expect(result.current.runtimes[engine].canGenerate).toBe(true));

      act(() => result.current.runtimes[engine].handleGenerate());

      expect(player.beginStream).toHaveBeenCalledOnce();
      expect(setShowPlayer).toHaveBeenCalledWith(true);
      await waitFor(() => expect(worker(engine)?.generations).toHaveLength(1));
      expect(worker(engine)?.generations[0]).toMatchObject({ text: TEXT, voice, speed: 1.1 });
      expect(result.current.runtimes[engine].isGenerating).toBe(true);

      act(() => worker(engine)?.finishLatest(samplingRate));

      await waitFor(() => expect(result.current.runtimes[engine].isGenerating).toBe(false));
      expect(player.scheduleChunk).toHaveBeenCalledWith(expect.objectContaining({
        samplingRate,
        text: TEXT,
        textStart: 0,
        textEnd: TEXT.length,
      }));
      expect(player.endStream).toHaveBeenCalledWith({ completed: true });
      expect(result.current.runtimes[engine].error).toBeNull();
    });

    it("synthesizes a request with the request's own voice, leaving the player alone", async () => {
      const { result, player, worker } = renderOrchestrator(engine);
      await waitFor(() => expect(result.current.runtimes[engine].modelState.ready).toBe(true));
      const runtime = result.current.runtimes[engine] as EngineRuntime<NewEngine>;
      const otherVoice = engine === "kitten" ? "Leo" : engine === "piper" ? "en_GB-cori-high" : "heart";
      vi.mocked(player.beginStream).mockClear();

      const pending = collect(runtime.synthesize({ text: TEXT, settings: { voice: otherVoice }, tuning: TUNING }));
      await waitFor(() => expect(worker(engine)?.generations).toHaveLength(1));
      expect(worker(engine)?.generations[0]).toMatchObject({ text: TEXT, voice: otherVoice, speed: 1.1 });
      act(() => worker(engine)?.finishLatest(samplingRate));

      const chunks = await pending;
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toMatchObject({ samplingRate, text: TEXT, index: 1, total: 1 });
      expect(player.beginStream).not.toHaveBeenCalled();
      expect(player.scheduleChunk).not.toHaveBeenCalled();
    });

    it("becomes the surface's engine when the picker selects it", async () => {
      const { result, worker } = renderOrchestrator("kokoro");
      await waitFor(() => expect(result.current.runtimes.kokoro.modelState.ready).toBe(true));
      expect(worker(engine)).toBeUndefined();

      act(() => result.current.selectBrowserModel("studio", engine));

      expect(result.current.activeModel).toBe(engine);
      expect(result.current.engineIds.studio).toBe(engine);
      await waitFor(() => expect(result.current.runtimes[engine].modelState.ready).toBe(true));
      expect(worker(engine)?.loads).toHaveLength(1);
    });
  });

  describe.each(NEW_ENGINES)("%s through the spoken-text pipeline", (engine) => {
    const { samplingRate } = SETUP[engine];
    const SOURCE = 'GIF files are small.<break time="1s"/>The end.';
    const speech: SpeechPipelineChoices = {
      dictionaries: [createPronunciationDictionary({ name: "Quick", rules: [{ type: "alias", from: "GIF", to: "jif" }] })],
      normalize: false,
      cleanup: false,
    };

    it("applies the dictionary once and turns a break into exact silence for a synthesize request", async () => {
      const { result, worker } = renderOrchestrator(engine, ENGINE_SETTINGS, SUPPORT, speech);
      await waitFor(() => expect(result.current.runtimes[engine].modelState.ready).toBe(true));
      const runtime = result.current.runtimes[engine] as EngineRuntime<NewEngine>;

      const pending = collect(runtime.synthesize({
        text: SOURCE,
        settings: { voice: SETUP[engine].voice },
        // A dictionary the caller passed along must not be applied a second time by the engine.
        tuning: { ...TUNING, pronunciationRules: [{ from: "jif", to: "gif" }] },
      }));
      await waitFor(() => expect(worker(engine)?.generations).toHaveLength(1));
      const request = worker(engine)?.generations[0] as { text: string; pronunciationRules?: unknown[] };
      expect(request.text).toBe("jif files are small.\n\nThe end.");
      expect(request.pronunciationRules ?? []).toEqual([]);

      const generationId = worker(engine)?.generations[0].generationId;
      act(() => {
        worker(engine)?.emit({
          type: "AUDIO_CHUNK",
          generationId,
          audio: new Float32Array(samplingRate),
          samplingRate,
          text: "jif files are small.",
          index: 1,
          total: 2,
          textStart: 0,
          textEnd: 20,
          pauseAfterSec: 0.44,
        });
        worker(engine)?.emit({
          type: "AUDIO_CHUNK",
          generationId,
          audio: new Float32Array(10),
          samplingRate,
          text: "The end.",
          index: 2,
          total: 2,
          textStart: 22,
          textEnd: 30,
        });
        worker(engine)?.emit({ type: "GENERATION_COMPLETE", generationId });
      });

      const chunks = await pending;
      expect(chunks).toHaveLength(2);
      expect(chunks[0]).toMatchObject({ text: "GIF files are small.", textStart: 0, textEnd: 20, pauseAfterSec: 1 });
      // The engine's 0.44 s of trailing silence is replaced by exactly one second.
      expect(chunks[0].audio).toHaveLength(samplingRate - Math.round(0.44 * samplingRate) + samplingRate);
      expect(chunks[1]).toMatchObject({ text: "The end." });
    });

    it("speaks the spoken form of the script on the surface and reports chunks against the written one", async () => {
      const { result, player, worker } = renderOrchestrator(engine, ENGINE_SETTINGS, SUPPORT, speech, SOURCE);
      await waitFor(() => expect(result.current.runtimes[engine].canGenerate).toBe(true));

      act(() => result.current.runtimes[engine].handleGenerate());

      await waitFor(() => expect(worker(engine)?.generations).toHaveLength(1));
      expect(worker(engine)?.generations[0]).toMatchObject({ text: "jif files are small.\n\nThe end." });
      const generationId = worker(engine)?.generations[0].generationId;
      act(() => worker(engine)?.emit({
        type: "AUDIO_CHUNK",
        generationId,
        audio: new Float32Array(samplingRate),
        samplingRate,
        text: "jif files are small.",
        index: 1,
        total: 1,
        textStart: 0,
        textEnd: 20,
        pauseAfterSec: 0.44,
      }));

      await waitFor(() => expect(player.scheduleChunk).toHaveBeenCalled());
      expect(player.scheduleChunk).toHaveBeenCalledWith(expect.objectContaining({
        text: "GIF files are small.",
        pauseAfterSec: 1,
      }));
    });
  });

  it("downloads a Piper voice the user switches to, and shows that download on the model", async () => {
    const { result, worker } = renderOrchestrator("piper");
    await waitFor(() => expect(result.current.runtimes.piper.modelState.ready).toBe(true));

    act(() => worker("piper")?.emit({ type: "LOAD_PROGRESS", percent: 40 }));
    expect(result.current.runtimes.piper.modelState).toMatchObject({ ready: true, loading: true, downloadProgress: 40, backend: "wasm" });

    act(() => worker("piper")?.emit({ type: "LOAD_PROGRESS", percent: 100 }));
    expect(result.current.runtimes.piper.modelState).toMatchObject({ ready: true, loading: false, downloadProgress: 100, backend: "wasm" });
  });

  it("shares the pool while retaining independent Studio and Reader selections", async () => {
    const player = createPlayer();
    const settings = { ...ENGINE_SETTINGS, supertonic3: { voice: "F2", language: "ja", seed: 7 } };
    const { result, rerender } = renderHook(({ surface }: { surface: "studio" | "reader" }) => useEngineOrchestrator({
      surface,
      audio8Available: false,
      supportedModels: SUPPORT,
      debugProfiling: false,
      initialState: { model: "kokoro", desktopModels: { studio: null, reader: "supertonic3" } },
      text: TEXT,
      speech: PLAIN_SPEECH,
      engineSettings: settings,
      generationSettings: TUNING,
      player,
      setShowPlayer: vi.fn(),
      beforeReaderAudioChange: vi.fn(),
      onEngineChange: vi.fn(),
    }), { initialProps: { surface: "studio" as "studio" | "reader" } });
    await waitFor(() => expect(result.current.runtimes.kokoro.canGenerate).toBe(true));
    expect(ScriptedWorker.instances.map((w) => w.engine)).toEqual(["kokoro"]);
    rerender({ surface: "reader" });
    await waitFor(() => expect(result.current.runtimes.supertonic3.canGenerate).toBe(true));
    const [kokoro, supertonic3] = ScriptedWorker.instances;
    act(() => result.current.runtimes.supertonic3.handleGenerate());
    expect(supertonic3.generations[0]).toMatchObject({ voice: "F2", language: "ja", seed: 7 });
    act(() => supertonic3.finishLatest(44_100));
    rerender({ surface: "studio" });
    expect(result.current.engineIds).toEqual({ studio: "kokoro", reader: "supertonic3" });
    vi.useFakeTimers();
    try {
      await act(async () => { vi.advanceTimersByTime(BROWSER_MODEL_IDLE_EVICT_MS * 2); });
      for (const worker of [kokoro, supertonic3]) {
        expect(worker.loads).toHaveLength(1);
        expect(worker.terminate).not.toHaveBeenCalled();
      }
      act(() => result.current.selectBrowserModel("reader", "kokoro"));
      await act(async () => { vi.advanceTimersByTime(BROWSER_MODEL_IDLE_EVICT_MS); });
      expect(supertonic3.terminate).toHaveBeenCalledOnce();
      expect(kokoro.terminate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a chosen engine the device cannot run", () => {
    const WITHOUT_CHATTERBOX = SUPPORT.filter((model) => model !== "chatterbox");

    it("runs the default engine instead, starts no worker for the chosen one, and keeps the choice", async () => {
      const { result, rerender, worker } = renderOrchestrator("chatterbox", ENGINE_SETTINGS, WITHOUT_CHATTERBOX);

      expect(result.current.activeModel).toBe("kokoro");
      expect(result.current.chosenModel).toBe("chatterbox");
      expect(result.current.engineIds).toEqual({ studio: "kokoro", reader: "kokoro" });
      await waitFor(() => expect(result.current.runtimes.kokoro.modelState.ready).toBe(true));
      expect(worker("chatterbox")).toBeUndefined();

      // Once the device turns out to support it, the saved choice is what runs.
      rerender({ supportedModels: SUPPORT });
      expect(result.current.activeModel).toBe("chatterbox");
      await waitFor(() => expect(result.current.runtimes.chatterbox.modelState.ready).toBe(true));
      expect(worker("chatterbox")?.loads).toHaveLength(1);
    });

    it("does not select it when the picker asks for it", () => {
      const { result, worker } = renderOrchestrator("kokoro", ENGINE_SETTINGS, WITHOUT_CHATTERBOX);

      act(() => result.current.selectBrowserModel("studio", "chatterbox"));

      expect(result.current.chosenModel).toBe("kokoro");
      expect(worker("chatterbox")).toBeUndefined();
    });
  });

  describe("chatterbox", () => {
    const withChatterbox = (chatterbox: OrchestratedEngineSettings["chatterbox"]): OrchestratedEngineSettings => ({
      ...ENGINE_SETTINGS,
      chatterbox,
    });

    async function loadClip() {
      const samples = new Float32Array(5 * 24_000);
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = 0.3 * (0.6 + (0.4 * Math.sin(i / 4000))) * Math.sin(i / 12);
      }
      const bytes = encodeWavPcm16(samples, 24_000);
      return addChatterboxClipFromWav(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, "Narrator.wav");
    }

    it("generates with the default voice, its temperature and its seed, sending no clip", async () => {
      const { result, worker } = renderOrchestrator("chatterbox", withChatterbox({ voice: "chatterbox-default", temperature: 0.5, seed: 7 }));
      await waitFor(() => expect(result.current.runtimes.chatterbox.canGenerate).toBe(true));

      act(() => result.current.runtimes.chatterbox.handleGenerate());

      await waitFor(() => expect(worker("chatterbox")?.generations).toHaveLength(1));
      expect(worker("chatterbox")?.generations[0]).toMatchObject({
        text: TEXT,
        referenceId: "chatterbox-default",
        temperature: 0.5,
        seed: 7,
      });
      expect(worker("chatterbox")?.posted.some((message) => message.type === "SET_REFERENCE")).toBe(false);
    });

    it("sends a cloned voice to the worker first and only then lets the surface generate", async () => {
      const clip = await loadClip();
      ScriptedWorker.referenceReply = "silent";
      const { result, worker } = renderOrchestrator("chatterbox", withChatterbox({ voice: clip.id, temperature: 0.8, seed: null }));
      await waitFor(() => expect(result.current.runtimes.chatterbox.modelState.ready).toBe(true));
      await waitFor(() => expect(worker("chatterbox")?.posted.some((message) => message.type === "SET_REFERENCE")).toBe(true));
      expect(result.current.runtimes.chatterbox.canGenerate).toBe(false);

      act(() => worker("chatterbox")?.emit({ type: "REFERENCE_READY", referenceId: clip.id, digest: "d", durationSec: 5 } as never));
      await waitFor(() => expect(result.current.runtimes.chatterbox.canGenerate).toBe(true));
      act(() => result.current.runtimes.chatterbox.handleGenerate());

      await waitFor(() => expect(worker("chatterbox")?.generations).toHaveLength(1));
      const types = worker("chatterbox")?.posted.map((message) => message.type);
      expect(types?.indexOf("SET_REFERENCE")).toBeLessThan(types?.indexOf("GENERATE") ?? -1);
      expect(worker("chatterbox")?.generations[0]).toMatchObject({ referenceId: clip.id });
      expect(worker("chatterbox")?.generations[0]).not.toHaveProperty("seed");
    });

    it("reports a clip the worker rejects and keeps the surface from generating", async () => {
      const clip = await loadClip();
      ScriptedWorker.referenceReply = "fail";
      const { result } = renderOrchestrator("chatterbox", withChatterbox({ voice: clip.id, temperature: 0.8, seed: null }));

      await waitFor(() => expect(result.current.runtimes.chatterbox.error).toBe("The reference clip is silent."));
      expect(result.current.runtimes.chatterbox.canGenerate).toBe(false);
    });

    it("reports a chosen clip that is no longer loaded", async () => {
      const { result } = renderOrchestrator("chatterbox", withChatterbox({ voice: "abc~Gone", temperature: 0.8, seed: null }));

      await waitFor(() => expect(result.current.runtimes.chatterbox.error).toContain("no longer loaded"));
      expect(result.current.runtimes.chatterbox.canGenerate).toBe(false);
    });

    it("synthesizes a request with its own clip and lets a seed override the settings", async () => {
      const clip = await loadClip();
      const { result, worker } = renderOrchestrator("kokoro");
      await waitFor(() => expect(result.current.runtimes.kokoro.modelState.ready).toBe(true));

      const pending = collect(result.current.runtimes.chatterbox.synthesize({
        text: TEXT,
        settings: { voice: clip.id, temperature: 1.1, seed: 3 },
        tuning: TUNING,
        seed: 99,
      }));
      await waitFor(() => expect(worker("chatterbox")?.generations).toHaveLength(1));
      expect(worker("chatterbox")?.generations[0]).toMatchObject({ referenceId: clip.id, temperature: 1.1, seed: 99 });
      act(() => worker("chatterbox")?.finishLatest(24_000));

      expect(await pending).toHaveLength(1);
      expect(worker("chatterbox")?.posted.filter((message) => message.type === "SET_REFERENCE")).toHaveLength(1);
    });
  });
});
