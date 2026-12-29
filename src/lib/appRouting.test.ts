import { describe, expect, it } from "vitest";
import { SETUP_PAGE_ENGINE_IDS } from "../models/registry";
import { getPageFromPath, getPagePath, isSetupPage, PAGE_TABS } from "./appRouting";

describe("appRouting", () => {
  it("gives every tab a canonical Electron route", () => {
    expect(PAGE_TABS.map((tab) => tab.key)).toEqual(["studio", "reader", "voices", ...SETUP_PAGE_ENGINE_IDS]);
    expect(PAGE_TABS.map((tab) => tab.label)).toEqual(["Studio", "Reader", "Voices", "NeuTTS Nano", "Qwen3-TTS"]);
    for (const { key } of PAGE_TABS) {
      expect(getPagePath(key)).toBe(`/desktop/${key}`);
      expect(getPageFromPath(getPagePath(key))).toBe(key);
      expect(getPageFromPath(`/Desktop/${key.toUpperCase()}//`)).toBe(key);
      expect(isSetupPage(key)).toBe(SETUP_PAGE_ENGINE_IDS.some((id) => id === key));
    }
  });

  it.each(["/", "/desktop", "/reader", "/voices", "/desktop/retired", "/desktop/reader/extra"])(
    "falls back to Studio for %s",
    (path) => expect(getPageFromPath(path)).toBe("studio"),
  );
});
