import { chunkKittenText } from "../lib/phonemeModels";
import {
  KITTEN_DEFAULT_VOICE,
  KITTEN_MODELS,
  KITTEN_VOICES,
  kittenModel,
  kittenModelFiles,
  resolveKittenVoice,
  type KittenModel,
} from "../lib/kittenVoices";
import { asRecord, pickAllowed } from "./settings";
import { audibleTuning } from "./signature";
import type { EngineCapabilities, EngineDescriptor, EngineVoice } from "./types";

export interface KittenSettings {
  /** One of the `KITTEN_VOICES` ids (`<size>:<voice>`); `parseSettings` guarantees it. */
  voice: string;
}

const KITTEN_PARAMS = "7–82M";
const KITTEN_VOICE_IDS = KITTEN_VOICES.map((voice) => voice.id);

/** Bytes a size's first use downloads: its English graph, voices, config and vocab. */
export function kittenDownloadBytes(model: KittenModel): number {
  const files: Readonly<Record<string, { readonly byteLength: number }>> = model.manifest.files;
  return kittenModelFiles(model).reduce((total, file) => total + (files[file]?.byteLength ?? 0), 0);
}

/** Bytes a cold load of the default voice downloads. */
export const KITTEN_DOWNLOAD_BYTES = kittenDownloadBytes(kittenModel(resolveKittenVoice(KITTEN_DEFAULT_VOICE).size));

const capabilities: EngineCapabilities = {
  speed: true,
  pauses: true,
  pronunciationLexicon: true,
  quality: null,
  languages: ["en"],
  voiceCloning: null,
  voiceDesign: false,
  instruct: false,
  seed: false,
  expressionTags: [],
  retake: true,
  streamingGranularity: "chunk",
};

function sizeLabel(model: KittenModel): string {
  return model.name.replace(/^Kitten TTS 2 /, "");
}

function kittenVoiceLabel(id: string): string {
  const voice = resolveKittenVoice(id);
  return `${voice.name} · ${sizeLabel(kittenModel(voice.size))}`;
}

function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

function voiceEntries(): EngineVoice[] {
  return KITTEN_MODELS.flatMap((model) => model.voices.map((voice) => ({
    id: voice.id,
    label: voice.name,
    group: `${sizeLabel(model)} · ${model.params} · ${formatMegabytes(kittenDownloadBytes(model))}`,
    // "English · <description> · <gender>": the voice library reads the language
    // from the first segment and the gender from the last.
    detail: `English · ${voice.description} · ${voice.gender === "female" ? "Female" : "Male"}`,
  })));
}

export const kittenEngine = {
  id: "kitten",
  label: "Kitten TTS 2",
  params: KITTEN_PARAMS,
  runtime: "browser-worker",
  targets: ["web", "desktop"],
  picker: "browser",
  capabilities,
  credits: KITTEN_MODELS.map((model, index) => ({
    name: model.name,
    author: "KittenML",
    license: "Apache-2.0",
    licenseUrl: "https://www.apache.org/licenses/LICENSE-2.0",
    sourceUrl: `https://huggingface.co/${model.manifest.repo}`,
    ...(index === 0 ? { note: "Text is phonemized with eSpeak NG (GPL-3.0-or-later)." } : {}),
  })),
  defaultSettings: { voice: KITTEN_DEFAULT_VOICE },
  // Kitten 0.8's voices ("Bella", ...) are gone; a saved one falls back to the default.
  parseSettings: (raw) => ({ voice: pickAllowed(asRecord(raw).voice, KITTEN_VOICE_IDS, KITTEN_DEFAULT_VOICE) }),
  voices: voiceEntries,
  voiceLabel: (settings) => kittenVoiceLabel(settings.voice),
  detail: (settings) => `${kittenModel(resolveKittenVoice(settings.voice).size).params} · ${kittenVoiceLabel(settings.voice)}`,
  signatureParts: ({ settings, tuning, quality }) => ({
    // The size is part of the id, so each size's audio has its own signature.
    voice: settings.voice,
    tuning: audibleTuning(capabilities, tuning, quality),
    legacy: { voice: settings.voice, quality, tuning },
  }),
  // kitten.worker.ts plans chunks for the backend it resolved at load.
  previewChunks: (text, { backend }) => (text.trim() ? chunkKittenText(text, backend) : []),
} as const satisfies EngineDescriptor<KittenSettings>;
