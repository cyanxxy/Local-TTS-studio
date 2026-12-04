// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  windows: [] as Array<{ webContents: { isDestroyed: () => boolean; send: (channel: string, payload: { token: string }) => void } }>,
  workers: [] as Array<{ onExit: (failure: Error | null) => void; close: () => Promise<void>; request: () => Promise<unknown> }>,
}));

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => harness.windows },
}));

vi.mock("../readerLibraryWorkerClient", () => ({
  READER_LIBRARY_WORKER_CLOSE_TIMEOUT_MS: 2_000,
  ReaderLibraryWorkerClient: class {
    readonly close = vi.fn(async () => undefined);
    readonly request = vi.fn(async () => "ok");

    constructor(_workerPath: string, _databasePath: string, readonly onExit: (failure: Error | null) => void) {
      harness.workers.push(this);
    }
  },
}));

import { registerReaderLibraryIpc } from "./registerReaderLibraryIpc";

type Handler = (event: unknown, request: unknown) => unknown;

function setup() {
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Handler>();
  const participant = registerReaderLibraryIpc({
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
    on: (channel: string, listener: Handler) => listeners.set(channel, listener),
    onPort: vi.fn(),
  } as never, { workerPath: "worker.js", databasePath: () => "library.sqlite3" });
  const listDocuments = () => handlers.get("reader-library:list-documents")!({}, undefined);
  return { participant, listDocuments, listeners };
}

describe("registerReaderLibraryIpc", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    harness.workers.length = 0;
    harness.windows.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("restarting a failed worker", () => {
    it("reuses a healthy worker", async () => {
      const { listDocuments } = setup();
      await listDocuments();
      await listDocuments();
      expect(harness.workers).toHaveLength(1);
    });

    it("fails fast with the cached error instead of respawning on every call", async () => {
      const { listDocuments } = setup();
      await listDocuments();
      harness.workers[0].onExit(new Error("file is not a database"));

      expect(() => listDocuments()).toThrow(/unavailable: file is not a database/);
      expect(() => listDocuments()).toThrow(/unavailable/);
      expect(harness.workers).toHaveLength(1);
    });

    it("starts a fresh worker once the delay has passed, doubling it on repeat failures up to a cap", async () => {
      const { listDocuments } = setup();
      await listDocuments();

      let expectedDelay = 5_000;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const worker = harness.workers[harness.workers.length - 1];
        worker.onExit(new Error("boom"));
        vi.advanceTimersByTime(expectedDelay - 1);
        expect(() => listDocuments()).toThrow(/unavailable/);
        vi.advanceTimersByTime(1);
        await listDocuments();
        expect(harness.workers).toHaveLength(attempt + 2);
        expectedDelay = Math.min(expectedDelay * 2, 60_000);
      }
      expect(expectedDelay).toBe(60_000);
    });

    it("starts over after a worker that ran for a while crashes", async () => {
      const { listDocuments } = setup();
      await listDocuments();
      harness.workers[0].onExit(new Error("first"));
      vi.advanceTimersByTime(5_000);
      await listDocuments();
      harness.workers[1].onExit(new Error("second"));
      vi.advanceTimersByTime(10_000);
      await listDocuments();

      vi.advanceTimersByTime(120_000);
      harness.workers[2].onExit(new Error("much later"));
      vi.advanceTimersByTime(5_000);
      await listDocuments();
      expect(harness.workers).toHaveLength(4);
    });

    it("does not delay a restart after a clean close", async () => {
      const { listDocuments } = setup();
      await listDocuments();
      harness.workers[0].onExit(null);
      await listDocuments();
      expect(harness.workers).toHaveLength(2);
    });
  });

  describe("quit flush", () => {
    it("does not leave its timeout pending once every window has answered", async () => {
      const { participant, listDocuments, listeners } = setup();
      await listDocuments();
      harness.windows.push({
        webContents: {
          isDestroyed: () => false,
          send: (_channel, { token }) => {
            listeners.get("reader-library:flush-complete")!({}, { token });
          },
        },
      });

      await participant.beginShutdown();

      expect(vi.getTimerCount()).toBe(0);
      expect(harness.workers[0].close).toHaveBeenCalledTimes(1);
    });

    it("still gives up on a window that never answers", async () => {
      const { participant, listDocuments } = setup();
      await listDocuments();
      harness.windows.push({ webContents: { isDestroyed: () => false, send: () => undefined } });

      const shutdown = participant.beginShutdown();
      await vi.advanceTimersByTimeAsync(1_500);
      await shutdown;

      expect(harness.workers[0].close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
