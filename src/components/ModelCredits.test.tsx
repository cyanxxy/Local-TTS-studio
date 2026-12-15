import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PIPER_VOICES } from "../lib/piperVoices";
import { ModelCredits } from "./ModelCredits";

describe("ModelCredits", () => {
  it("credits Kitten TTS 2, Paradee and Piper with their licences and sources", () => {
    render(<ModelCredits idPrefix="credits" />);

    const kitten = screen.getByRole("region", { name: "Kitten TTS 2" });
    for (const size of ["Pico", "Nano", "Mini"]) {
      expect(within(kitten).getByRole("link", { name: new RegExp(`Kitten TTS 2 ${size}`) }))
        .toHaveAttribute("href", `https://huggingface.co/KittenML/kitten-tts-2-${size.toLowerCase()}`);
    }
    expect(kitten).toHaveTextContent("by KittenML");
    expect(kitten).toHaveTextContent("Apache-2.0");
    expect(kitten).toHaveTextContent("eSpeak NG");

    const paradee = screen.getByRole("region", { name: "Paradee" });
    expect(within(paradee).getByRole("link", { name: /Paradee-8M v1\.0/ })).toHaveAttribute("href", expect.stringContaining("Paradee-8M"));
    expect(paradee).toHaveTextContent("Apache-2.0");
    expect(paradee).toHaveTextContent("Distilled from Kokoro-82M");
  });

  it("credits every Piper voice's dataset and carries the CC BY 4.0 attribution for LibriTTS", () => {
    render(<ModelCredits idPrefix="credits" />);

    const piper = screen.getByRole("region", { name: "Piper" });
    for (const voice of PIPER_VOICES) expect(piper, voice.id).toHaveTextContent(voice.name);
    expect(within(piper).getByRole("link", { name: "CC-BY-4.0" })).toHaveAttribute(
      "href",
      "https://creativecommons.org/licenses/by/4.0/",
    );
    expect(piper).toHaveTextContent("by Heiga Zen, Viet Dang");
    expect(piper).toHaveTextContent("trained from scratch on the train-clean-360 subset");
    expect(piper).toHaveTextContent("so it is derived from it");
  });

  it("credits Chatterbox Turbo and says voice clips stay on the device", () => {
    render(<ModelCredits idPrefix="credits" />);

    const chatterbox = screen.getByRole("region", { name: "Chatterbox Turbo" });
    expect(chatterbox).toHaveTextContent("by Resemble AI");
    expect(chatterbox).toHaveTextContent("MIT");
    expect(chatterbox).toHaveTextContent("never uploaded");
  });

  it("credits Qwen3-TTS and Mario Zechner's qwen3-tts-rs MLX fork", () => {
    render(<ModelCredits idPrefix="credits" />);

    const qwen3 = screen.getByRole("region", { name: "Qwen3-TTS" });
    expect(within(qwen3).getByRole("link", { name: /qwen3-tts-rs \(MLX fork\)/ })).toHaveAttribute(
      "href",
      "https://github.com/badlogic/qwen3_tts_rs",
    );
    expect(qwen3).toHaveTextContent("by Mario Zechner");
    expect(qwen3).toHaveTextContent("Michael Yuan");
    expect(within(qwen3).getByRole("link", { name: /Qwen3-TTS 12Hz/ })).toHaveAttribute("href", "https://github.com/QwenLM/Qwen3-TTS");
    expect(within(qwen3).getByRole("link", { name: /tch-rs and LibTorch/ })).toHaveAttribute(
      "href",
      "https://github.com/LaurentMazare/tch-rs",
    );
  });
});
