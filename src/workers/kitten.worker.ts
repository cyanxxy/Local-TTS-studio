/**
 * Kitten TTS 2 worker: three sizes (pico, nano, mini), each its own pinned
 * repository with an int8 English graph, voices_en.npz, config.json and
 * vocab.json. One size is open at a time: LOAD opens the preferred voice's
 * size and a GENERATE with a voice of another size switches to it, reporting
 * the download like LOAD. A size runs on WebGPU when it initializes and on
 * WASM otherwise; a WebGPU session that fails to load or warm up falls back
 * to WASM on the bytes already in memory.
 */
import type { InferenceBackend, WorkerInMessage } from "../types";
import { loadEspeakPhonemizer, type EspeakPhonemize } from "../lib/espeakPhonemizer";
import { chunkKittenText, KITTEN_CACHE_NAME, KITTEN_SAMPLE_RATE, KittenRuntime } from "../lib/kittenRuntime";
import {
  KITTEN_MODELS,
  KITTEN_VOICES,
  kittenModel,
  kittenModelFiles,
  parseKittenConfig,
  parseKittenVocabulary,
  parseKittenVoices,
  resolveKittenVoice,
  type KittenModel,
} from "../lib/kittenVoices";
import { castFloat64ToFloat32 } from "../lib/onnxFloat64";
import { PHONEMIZER_MODULE_URL } from "../lib/onnxWasmAssets";
import {
  deletePinnedAssetCache,
  fetchPinnedAsset,
  pinnedAssetSizes,
  prunePinnedAssetCache,
} from "../lib/pinnedModelAssets";
import { configureStyleTtsWasm, createStyleTtsSession, releaseStyleTtsSession } from "../lib/styleTtsRuntime";
import { loadWithBackendFallback } from "./kit/backends";
import type { LoadProgress } from "./kit/progress";
import { startPhonemeWorker, type PhonemeEngine } from "./kit/phonemeWorker";

const LABEL = "Kitten TTS";
const WARM_UP_TEXT = "Hello.";

interface OpenSize {
  model: KittenModel;
  runtime: KittenRuntime;
  backend: InferenceBackend;
}

function sizeBytes(model: KittenModel): Record<string, number> {
  return pinnedAssetSizes(model.manifest, kittenModelFiles(model));
}

/** Downloads, verifies and opens sizes; keeps only the one in use. */
function createSizeHost(phonemize: EspeakPhonemize) {
  let current: OpenSize | null = null;

  async function open(model: KittenModel, progress?: LoadProgress, signal?: AbortSignal): Promise<OpenSize> {
    const fetchFile = (file: string) => fetchPinnedAsset(model.manifest, file, { cacheName: KITTEN_CACHE_NAME, label: LABEL, progress, signal });
    const [modelBuffer, voicesBuffer, configBuffer, vocabBuffer] = await Promise.all(kittenModelFiles(model).map(fetchFile));
    // The decoder's one float64 Cast has no onnxruntime-web kernel; the verified bytes are patched in memory.
    castFloat64ToFloat32(new Uint8Array(modelBuffer));
    parseKittenConfig(configBuffer, model);
    const styles = parseKittenVoices(voicesBuffer, model);
    const vocabulary = parseKittenVocabulary(vocabBuffer);
    const warmUpVoice = model.voices[0].key;

    const { instance: runtime, backend } = await loadWithBackendFallback({
      backends: ["webgpu", "wasm"],
      async load(candidate) {
        const session = await createStyleTtsSession(modelBuffer, candidate);
        try {
          return new KittenRuntime(session, styles, vocabulary, phonemize);
        } catch (error) {
          await releaseStyleTtsSession(session);
          throw error;
        }
      },
      // Warm-up also proves the backend: WebGPU can produce NaN audio for these graphs.
      warmUp: async (instance) => {
        await instance.synthesize(WARM_UP_TEXT, warmUpVoice, 1);
      },
      dispose: (instance) => instance.dispose(),
      failureMessage: `${LABEL} failed to load.`,
    });
    return { model, runtime, backend };
  }

  return {
    /** The size's runtime, opening it (and closing the previous size) when it is not the current one. */
    async use(model: KittenModel, progress?: LoadProgress, signal?: AbortSignal): Promise<OpenSize> {
      if (current?.model.size === model.size) return current;
      const opened = await open(model, progress, signal);
      if (signal?.aborted) {
        await opened.runtime.dispose().catch(() => undefined);
        throw signal.reason;
      }
      const previous = current;
      current = opened;
      await previous?.runtime.dispose().catch(() => undefined);
      return opened;
    },
    isCurrent: (model: KittenModel) => current?.model.size === model.size,
    async dispose(): Promise<void> {
      const previous = current;
      current = null;
      await previous?.runtime.dispose();
    },
  };
}

const engine: PhonemeEngine = {
  label: LABEL,
  expectedBytes: ({ preferredVoice }) => sizeBytes(kittenModel(resolveKittenVoice(preferredVoice ?? "").size)),
  async load(progress, { preferredVoice }) {
    configureStyleTtsWasm();
    const phonemize = await loadEspeakPhonemizer(PHONEMIZER_MODULE_URL);
    const sizes = createSizeHost(phonemize);
    let first: OpenSize;
    try {
      first = await sizes.use(kittenModel(resolveKittenVoice(preferredVoice ?? "").size), progress);
    } catch (error) {
      await sizes.dispose().catch(() => undefined);
      throw error;
    }
    // Drops Kitten 0.8's files and anything else no size still pins.
    void prunePinnedAssetCache(KITTEN_CACHE_NAME, KITTEN_MODELS.map((model) => model.manifest));
    return {
      backend: first.backend,
      voices: KITTEN_VOICES.map((voice) => voice.id),
      sampleRate: KITTEN_SAMPLE_RATE,
      // Planned for the backend READY reports, which the Reader's passage
      // preview also uses, so their offsets always agree. A size opened later
      // on another backend keeps that plan: the WebGPU limit (300 characters)
      // stays within the graphs' token limit on WASM, only slower to first audio.
      planChunks: (text) => chunkKittenText(text, first.backend),
      pendingDownloadBytes(voiceValue) {
        const model = kittenModel(resolveKittenVoice(voiceValue).size);
        return sizes.isCurrent(model) ? {} : sizeBytes(model);
      },
      async synthesize(text, voiceValue, speed, { progress, signal }) {
        const voice = resolveKittenVoice(voiceValue);
        const open = await sizes.use(kittenModel(voice.size), progress, signal);
        return open.runtime.synthesize(text, voice.key, speed);
      },
      dispose: () => sizes.dispose(),
    };
  },
  clearCache: () => deletePinnedAssetCache(KITTEN_CACHE_NAME),
};

const runtime = startPhonemeWorker(engine);
self.onmessage = (event: MessageEvent<WorkerInMessage>) => {
  runtime.handleMessage(event.data);
};
