import type { GenerationTuningSettings } from "../types";
import type { AudioSignatureTuning } from "../lib/readerDocument";
import type { EngineCapabilities } from "./types";

/**
 * Narrows the Creator tuning to the fields an engine with `capabilities`
 * actually reads. Use the engine’s own language so another selection cannot
 * invalidate its audio.
 */
export function audibleTuning(
  capabilities: EngineCapabilities,
  tuning: GenerationTuningSettings,
  quality: number,
  language?: string,
): AudioSignatureTuning {
  return {
    ...(capabilities.speed
      ? { speed: tuning.speed, sentenceSpeedVariance: tuning.sentenceSpeedVariance }
      : {}),
    ...(capabilities.pauses ? { pauseOverridesSec: tuning.pauseOverridesSec } : {}),
    ...(capabilities.pronunciationLexicon
      ? { pronunciationRules: tuning.pronunciationRules, emphasisStrength: tuning.emphasisStrength }
      : {}),
    // The spoken-text pipeline rewrites the script for every engine, whether or
    // not the engine reads the lexicon itself.
    ...(tuning.speechFingerprint === undefined ? {} : { speechFingerprint: tuning.speechFingerprint }),
    ...(capabilities.quality ? { quality } : {}),
    ...(capabilities.languages && language !== undefined ? { language } : {}),
  };
}
