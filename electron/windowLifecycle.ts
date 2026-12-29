import { dialog, type BrowserWindow } from "electron";

/** Native hide events still fire when playback keeps the page visible to Chromium. */
export function registerWindowLifecycle(win: BrowserWindow, studioUrl: string): void {
  const contents = win.webContents;
  const alive = () => !win.isDestroyed() && !contents.isDestroyed();
  const checkpoint = (reason: "hidden" | "session-end") => {
    if (alive() && !contents.isCrashed()) contents.send("reader-library:checkpoint", reason);
  };
  win.on("hide", () => checkpoint("hidden"));
  win.on("minimize", () => checkpoint("hidden"));
  // Windows may cancel the shutdown. Never stop workers or delay the OS here.
  win.on("query-session-end", () => checkpoint("session-end"));

  let prompting = false;
  let hung = false;
  let crashed = false;
  let reopening = false;
  const recover = async (reason: "hang" | "crash" | "preload") => {
    if (prompting || !alive()) return;
    prompting = true;
    try {
      if (!win.isVisible()) win.show();
      const { response } = await dialog.showMessageBox(win, {
        type: "warning",
        message: reason === "hang" ? "Open TTS isn’t responding."
          : reason === "crash" ? "The Open TTS window stopped unexpectedly."
          : "The desktop bridge couldn’t start.",
        detail: "Reopening Studio stops playback and generation. Unsaved changes may be lost.",
        buttons: [reason === "hang" ? "Wait" : "Close window", "Reopen Studio"],
        defaultId: reason === "hang" ? 0 : 1,
        cancelId: 0,
      });
      if (!alive()) return;
      if (response !== 1) {
        if (reason !== "hang") win.close();
        return;
      }
      if (reason === "hang" && !hung && !crashed) return;
      reopening = true;
      if (hung && !crashed) contents.forcefullyCrashRenderer();
      await win.loadURL(studioUrl);
    } catch (error) {
      if (alive()) console.error("Could not recover the Open TTS window", error);
    } finally {
      reopening = false;
      prompting = false;
      if (reason === "hang" && crashed && alive()) void recover("crash");
    }
  };

  contents.on("did-start-navigation", (navigation) => {
    if (navigation.isMainFrame && !navigation.isSameDocument) {
      contents.setBackgroundThrottling(true);
      hung = false;
      crashed = false;
    }
  });
  contents.on("unresponsive", () => {
    hung = true;
    void recover("hang");
  });
  contents.on("responsive", () => { hung = false; });
  contents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || reopening) return;
    crashed = true;
    void recover("crash");
  });
  contents.on("preload-error", (_event, _path, error) => {
    console.error("Open TTS preload failed", error.message);
    void recover("preload");
  });
}
