// @vitest-environment node
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerWindowLifecycle } from "./windowLifecycle";

const prompt = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ dialog: { showMessageBox: prompt } }));

const url = "app://-/desktop/studio";
function setup() {
  const contents = Object.assign(new EventEmitter(), {
    send: vi.fn(), isDestroyed: () => false, isCrashed: () => false,
    forcefullyCrashRenderer: vi.fn(), setBackgroundThrottling: vi.fn(),
  });
  const window = Object.assign(new EventEmitter(), {
    webContents: contents, isDestroyed: () => false, isVisible: () => true,
    close: vi.fn(), loadURL: vi.fn(),
  });
  registerWindowLifecycle(window as unknown as BrowserWindow, url);
  return { window, contents };
}

describe("desktop window lifecycle", () => {
  beforeEach(() => { prompt.mockReset().mockResolvedValue({ response: 0 }); });

  it("requests only position on hide or minimize, plus pending edits on Windows session end", () => {
    const { window, contents } = setup();
    window.emit("hide");
    window.emit("minimize");
    window.emit("query-session-end");
    expect(contents.send.mock.calls).toEqual([
      ["reader-library:checkpoint", "hidden"],
      ["reader-library:checkpoint", "hidden"],
      ["reader-library:checkpoint", "session-end"],
    ]);
    expect(window.close).not.toHaveBeenCalled();
  });

  it("resets throttling on reload but preserves activity on page switches", () => {
    const { contents } = setup();
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    contents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    expect(contents.setBackgroundThrottling).not.toHaveBeenCalled();
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(contents.setBackgroundThrottling).toHaveBeenCalledWith(true);
  });

  it("ignores normal exits and reopens only on request, once per prompt", async () => {
    const { window, contents } = setup();
    contents.emit("render-process-gone", {}, { reason: "clean-exit" });
    expect(prompt).not.toHaveBeenCalled();
    prompt.mockResolvedValue({ response: 1 });
    contents.emit("render-process-gone", {}, { reason: "oom" });
    contents.emit("render-process-gone", {}, { reason: "crashed" });
    await Promise.resolve();
    expect(prompt).toHaveBeenCalledOnce();
    expect(window.loadURL).toHaveBeenCalledExactlyOnceWith(url);
  });

  it("leaves a recovering renderer alone and allows waiting for a hung one", async () => {
    const { window, contents } = setup();
    contents.emit("unresponsive");
    await Promise.resolve();
    prompt.mockResolvedValue({ response: 1 });
    contents.emit("unresponsive");
    contents.emit("responsive");
    await Promise.resolve();
    expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
    expect(window.loadURL).not.toHaveBeenCalled();
    expect(window.close).not.toHaveBeenCalled();
  });

  it("offers a manual response to a preload error without a reload loop", async () => {
    const { window, contents } = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      contents.emit("preload-error", {}, "preload.js", new Error("Missing file"));
      await Promise.resolve();
      expect(log).toHaveBeenCalledWith("Open TTS preload failed", "Missing file");
      expect(window.close).toHaveBeenCalledOnce();
      expect(window.loadURL).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
