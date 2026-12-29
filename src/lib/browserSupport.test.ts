import { describe, expect, it } from "vitest";
import { BROWSER_ENGINE_IDS } from "../models/registry";
import { getWebGPUUnavailableModelMessages } from "./browserSupport";

describe("renderer model support", () => {
  it("offers the Electron worker models with Kokoro as the fallback", () => {
    expect(BROWSER_ENGINE_IDS).toEqual(["kokoro", "kitten", "paradee", "piper", "chatterbox"]);
  });

  it("rules out models that need WebGPU only once WebGPU is known to be missing", () => {
    expect(getWebGPUUnavailableModelMessages(null)).toEqual({});
    expect(getWebGPUUnavailableModelMessages(true)).toEqual({});
    expect(getWebGPUUnavailableModelMessages(false)).toEqual({
      chatterbox: "Chatterbox Turbo needs WebGPU, which this device does not provide.",
    });
  });
});
