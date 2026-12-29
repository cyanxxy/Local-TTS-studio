// @vitest-environment node
import { EventEmitter } from "node:events";
import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import { registerAudiobookIpc } from "./registerAudiobookIpc";
import type { TrustedIpc } from "./trusted";

function setup() {
  const session = new EventEmitter();
  const senderFrame = { url: "app://-/desktop/reader", send: vi.fn() };
  const sender = Object.assign(new EventEmitter(), { session, mainFrame: senderFrame });
  const url = "blob:app://-/123";
  let handle!: Parameters<TrustedIpc["handle"]>[1];
  registerAudiobookIpc({ handle: (_channel, listener) => { handle = listener; }, on: vi.fn(), onPort: vi.fn() });
  const save = (link = url) => handle({ senderFrame, sender } as unknown as IpcMainInvokeEvent, link);
  const item = Object.assign(new EventEmitter(), {
    getURL: () => url, getInitiatorOrigin: () => "app://-",
  });
  return { session, senderFrame, sender, save, item, url };
}

describe("audiobook download tracking", () => {
  it.each(["completed", "interrupted", "cancelled"])("reports %s only for the matching download", async (state) => {
    const { session, senderFrame, sender, save, item, url } = setup();
    const result = save();
    expect(senderFrame.send).toHaveBeenCalledWith("audiobook:start-download", url);
    expect(() => save()).toThrow("already in progress");
    session.emit("will-download", {}, item, {});
    session.emit("will-download", {}, { getURL: () => "blob:app://-/other" }, sender);
    session.emit("will-download", {}, { getURL: () => url, getInitiatorOrigin: () => "null" }, sender);
    expect(item.listenerCount("done")).toBe(0);
    session.emit("will-download", {}, item, sender);
    expect(session.listenerCount("will-download")).toBe(0);
    item.emit("done", {}, state);
    await expect(result).resolves.toBe(state);
    expect(sender.eventNames()).toEqual([]);
  });

  it("rejects foreign URLs and releases pending saves on navigation or timeout", async () => {
    vi.useFakeTimers();
    try {
      const { session, sender, save } = setup();
      expect(() => save("blob:https://example.com/123")).toThrow("Invalid audiobook URL");
      const first = save();
      sender.emit("did-navigate");
      await expect(first).resolves.toBe("interrupted");
      const retry = save();
      vi.runAllTimers();
      await expect(retry).resolves.toBe("interrupted");
      expect(session.eventNames()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
