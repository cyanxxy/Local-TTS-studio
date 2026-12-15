use anyhow::{Result, bail};

pub const LANGUAGES: &[&str] = &[
    "auto",
    "chinese",
    "english",
    "japanese",
    "korean",
    "german",
    "french",
    "russian",
    "portuguese",
    "spanish",
    "italian",
];

pub const SPEAKERS: &[&str] = &[
    "Vivian", "Serena", "Uncle_Fu", "Dylan", "Eric", "Ryan", "Aiden", "Ono_Anna", "Sohee",
];
pub const DEFAULT_CUSTOM_VOICE_SPEAKER: &str = "Aiden";
pub const DEFAULT_CUSTOM_VOICE_LANGUAGE: &str = "English";
// Every request is generated one bounded text unit at a time, so the budget a
// caller can set is a per-unit budget. At 12.5 codec frames/second this allows
// about 31 seconds for each unit while preventing a single unit's KV cache from
// exhausting unified RAM. Mirrored by `QWEN3_MAX_NEW_TOKENS` in
// `src/contexts/Qwen3RuntimeContext.tsx` and the IPC bounds in
// `electron/localTtsIpc.ts`.
pub const MAX_TEXT_UNIT_GENERATION_TOKENS: i64 = 384;
pub const MAX_GENERATION_TOKENS: i64 = MAX_TEXT_UNIT_GENERATION_TOKENS;
pub const MIN_GENERATION_TOKENS: i64 = 64;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GenerationControls {
    pub temperature: f64,
    pub top_k: i64,
    pub max_new_tokens: i64,
    /// Reseeds sampling before every text unit, so each unit (and a repeat of
    /// the same request) starts from the same random state. `None` samples
    /// nondeterministically.
    pub seed: Option<u64>,
}

impl GenerationControls {
    /// Temperature 0 selects greedy decoding; top-k is always at least 1 so a
    /// request can never silently fall back to unrestricted sampling.
    pub fn new(temperature: f64, top_k: i64, max_new_tokens: i64) -> Self {
        Self {
            temperature: temperature.clamp(0.0, 2.0),
            top_k: top_k.clamp(1, 1_000),
            max_new_tokens: max_new_tokens.clamp(MIN_GENERATION_TOKENS, MAX_GENERATION_TOKENS),
            seed: None,
        }
    }

    pub fn with_seed(self, seed: Option<u64>) -> Self {
        Self { seed, ..self }
    }
}

impl Default for GenerationControls {
    fn default() -> Self {
        Self::new(0.9, 50, MAX_GENERATION_TOKENS)
    }
}

pub fn normalize_language(language: &str) -> Result<String> {
    let normalized = language.trim().to_lowercase();
    if LANGUAGES.contains(&normalized.as_str()) {
        Ok(normalized)
    } else {
        bail!("Unsupported Qwen3 language: {language}")
    }
}

pub fn normalize_speaker(speaker: &str) -> Result<String> {
    let display_name = speaker.trim();
    if SPEAKERS.contains(&display_name) {
        Ok(display_name.to_lowercase())
    } else {
        bail!("Unsupported Qwen3 speaker: {speaker}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generation_controls_are_bounded() {
        let controls = GenerationControls::new(99.0, 50_000, 99_999);
        assert_eq!(controls.temperature, 2.0);
        assert_eq!(controls.top_k, 1_000);
        assert_eq!(controls.max_new_tokens, MAX_GENERATION_TOKENS);

        let controls = GenerationControls::new(-1.0, 0, 1);
        assert_eq!(controls.temperature, 0.0);
        assert_eq!(controls.top_k, 1);
        assert_eq!(controls.max_new_tokens, MIN_GENERATION_TOKENS);
    }

    #[test]
    fn a_seed_survives_the_per_unit_budget() {
        let controls = GenerationControls::new(0.9, 50, 3_000).with_seed(Some(7));
        assert_eq!(controls.seed, Some(7));
        assert_eq!(GenerationControls::default().seed, None);
    }

    #[test]
    fn generation_controls_default_to_the_per_unit_budget() {
        assert_eq!(
            GenerationControls::default().max_new_tokens,
            MAX_GENERATION_TOKENS
        );
        assert_eq!(MAX_GENERATION_TOKENS, MAX_TEXT_UNIT_GENERATION_TOKENS);
    }

    #[test]
    fn all_languages_plus_auto_are_normalized() {
        for language in [
            "Auto",
            "Chinese",
            "English",
            "Japanese",
            "Korean",
            "German",
            "French",
            "Russian",
            "Portuguese",
            "Spanish",
            "Italian",
        ] {
            assert_eq!(
                normalize_language(language).unwrap(),
                language.to_lowercase()
            );
        }
        assert!(normalize_language("Klingon").is_err());
    }

    #[test]
    fn speakers_validate_as_display_names_and_resolve_lowercase_ids() {
        assert!(SPEAKERS.contains(&DEFAULT_CUSTOM_VOICE_SPEAKER));
        assert_eq!(
            normalize_language(DEFAULT_CUSTOM_VOICE_LANGUAGE).unwrap(),
            "english"
        );
        assert_eq!(normalize_speaker("Uncle_Fu").unwrap(), "uncle_fu");
        assert_eq!(normalize_speaker("Ono_Anna").unwrap(), "ono_anna");
        assert!(normalize_speaker("unknown").is_err());
    }
}
