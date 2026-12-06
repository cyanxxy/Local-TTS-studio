import { describe, expect, it } from "vitest";
import { KITTEN_MINI_ASSETS } from "./kittenMini";
import { KITTEN_NANO_ASSETS } from "./kittenNano";
import { KITTEN_PICO_ASSETS } from "./kittenPico";

describe("Kitten TTS 2 asset manifests", () => {
  it.each([
    ["pico", KITTEN_PICO_ASSETS, "kitten_tts_2_pico_en.onnx"],
    ["nano", KITTEN_NANO_ASSETS, "kitten_tts_2_nano_en.onnx"],
    ["mini", KITTEN_MINI_ASSETS, "kitten_tts_2_mini.onnx"],
  ] as const)("pins a full commit of kitten-tts-2-%s under Apache-2.0", (size, manifest, graph) => {
    expect(manifest.repo).toBe(`KittenML/kitten-tts-2-${size}`);
    expect(manifest.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(manifest.license).toBe("apache-2.0");
    // Only the int8 English graph: the int4 graphs, other languages and PyTorch weights stay out.
    expect(Object.keys(manifest.files).sort()).toEqual(["config.json", graph, "vocab.json", "voices_en.npz"].sort());
    expect(manifest.files[graph as keyof typeof manifest.files]).toHaveProperty("sha256");
  });
});
