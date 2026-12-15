import { Worker } from "node:worker_threads";
import type { MessagePortMain } from "electron";

type ReaderLibraryOperation =
  | "listDocuments"
  | "getDocument"
  | "saveDocument"
  | "saveProgress"
  | "deleteDocument"
  | "getActiveDocumentId"
  | "setActiveDocumentId"
  | "getAudioSignature"
  | "deleteAudio"
  | "getAudioUsage"
  | "clearAudio";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (cause: Error) => void;
  timer: NodeJS.Timeout;
}

interface SaveAudioStream {
  kind: "save";
  port: MessagePortMain;
  chunkCount: number;
  nextOrder: number;
  totalBytes: number;
}

interface GetAudioStream {
  kind: "get";
  port: MessagePortMain;
  nextOrder: number;
}

type AudioStream = SaveAudioStream | GetAudioStream;

const MAX_AUDIO_CHUNKS = 16_384;
const MAX_AUDIO_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_ENTRY_BYTES = 256 * 1024 * 1024;

/** At most this many audio saves stream into the worker at once; more are refused. */
export const READER_LIBRARY_MAX_CONCURRENT_SAVES = 4;

/**
 * How long a document request may wait for the worker's answer. A worker that
 * stays silent this long is wedged, so it is terminated rather than waited on.
 */
export const READER_LIBRARY_REQUEST_TIMEOUT_MS = 60_000;

export interface ReaderLibraryWorkerClientOptions {
  requestTimeoutMs?: number;
}

/** How long `close()` waits for the worker to finish its writes and exit before terminating it. */
export const READER_LIBRARY_WORKER_CLOSE_TIMEOUT_MS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function portMessageData(eventOrData: unknown): unknown {
  return isRecord(eventOrData) && "data" in eventOrData
    ? eventOrData.data
    : eventOrData;
}

export class ReaderLibraryWorkerClient {
  readonly #worker: Worker;
  readonly #pendingRequests = new Map<string, PendingRequest>();
  readonly #audioStreams = new Map<string, AudioStream>();
  readonly #exitPromise: Promise<void>;
  readonly #requestTimeoutMs: number;
  readonly #onExit: (failure: Error | null) => void;
  #resolveExit: (() => void) | null = null;
  #sequence = 0;
  #closing = false;
  #exited = false;
  #failed = false;
  #gone = false;

  /**
   * `onExit` runs once, as soon as the worker can no longer be used: with the
   * reason when it crashed or stopped answering, and with null after a close.
   * It can run before the worker's "exit" event, so the owner can start a fresh
   * worker without waiting for it.
   */
  constructor(
    workerPath: string,
    databasePath: string,
    onExit: (failure: Error | null) => void,
    options: ReaderLibraryWorkerClientOptions = {},
  ) {
    this.#onExit = onExit;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? READER_LIBRARY_REQUEST_TIMEOUT_MS;
    this.#worker = new Worker(workerPath, {
      workerData: { databasePath },
    });
    this.#exitPromise = new Promise((resolve) => {
      this.#resolveExit = resolve;
    });
    this.#worker.on("message", (message: unknown) => this.#handleWorkerMessage(message));
    this.#worker.on("error", (cause) => {
      // "exit" trails "error" by at least a turn, so nothing may be posted in
      // between and the owner must not keep handing this worker out.
      this.#failed = true;
      const error = toError(cause);
      this.#failAll(error);
      this.#markGone(error);
    });
    this.#worker.on("exit", (code) => {
      this.#exited = true;
      this.#resolveExit?.();
      this.#resolveExit = null;
      if (!this.#closing) {
        const error = new Error(`Reader library worker exited with code ${code}.`);
        this.#failAll(error);
        this.#markGone(error);
        return;
      }
      this.#markGone(null);
    });
  }

  request(operation: ReaderLibraryOperation, args: unknown[] = []): Promise<unknown> {
    const unavailable = this.#unavailableError();
    if (unavailable) return Promise.reject(unavailable);
    const requestId = this.#nextRequestId();
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => this.#handleRequestTimeout(requestId), this.#requestTimeoutMs);
      this.#pendingRequests.set(requestId, { resolve, reject, timer });
    });
    try {
      this.#worker.postMessage({ type: "request", requestId, operation, args });
    } catch (cause) {
      this.#settleRequest(requestId)?.reject(toError(cause));
    }
    return result;
  }

  saveAudio(port: MessagePortMain, metadata: unknown, chunkCountValue: unknown): void {
    const unavailable = this.#unavailableError();
    if (unavailable) {
      this.#rejectPort(port, unavailable.message);
      return;
    }
    // A number only: Number() would turn null, "", true and [] into valid counts.
    const chunkCount = chunkCountValue;
    if (
      !isRecord(metadata)
      || typeof chunkCount !== "number"
      || !Number.isSafeInteger(chunkCount)
      || chunkCount < 0
      || chunkCount > MAX_AUDIO_CHUNKS
    ) {
      this.#rejectPort(port, "Invalid Reader audio stream request.");
      return;
    }
    let activeSaves = 0;
    for (const stream of this.#audioStreams.values()) {
      if (stream.kind === "save") activeSaves += 1;
    }
    if (activeSaves >= READER_LIBRARY_MAX_CONCURRENT_SAVES) {
      this.#rejectPort(port, "Too many Reader audio saves are in progress.");
      return;
    }
    const requestId = this.#nextRequestId();
    const stream: SaveAudioStream = {
      kind: "save",
      port,
      chunkCount,
      nextOrder: 0,
      totalBytes: 0,
    };
    this.#audioStreams.set(requestId, stream);
    port.on("message", (event) => this.#handleSavePortMessage(requestId, portMessageData(event)));
    port.once("close", () => this.#cancelStream(requestId));
    port.start();
    this.#postToWorker({
      type: "save-audio-start",
      requestId,
      metadata,
      chunkCount,
    });
  }

  getAudio(port: MessagePortMain, documentId: unknown, sectionId: unknown): void {
    const unavailable = this.#unavailableError();
    if (unavailable) {
      this.#rejectPort(port, unavailable.message);
      return;
    }
    const requestId = this.#nextRequestId();
    const stream: GetAudioStream = {
      kind: "get",
      port,
      nextOrder: 0,
    };
    this.#audioStreams.set(requestId, stream);
    port.on("message", (event) => this.#handleGetPortMessage(requestId, portMessageData(event)));
    port.once("close", () => this.#cancelStream(requestId));
    port.start();
    this.#postToWorker({
      type: "get-audio-start",
      requestId,
      documentId,
      sectionId,
    });
  }

  async close(): Promise<void> {
    if (this.#exited) return;
    if (!this.#closing) {
      this.#closing = true;
      // Stream cancels have to reach the worker before it closes its port on shutdown.
      this.#failAll(new Error("Reader library worker is shutting down."));
      this.#postToWorker({ type: "shutdown" });
    }
    let timeout: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      this.#exitPromise.then(() => false),
      new Promise<true>((resolve) => {
        timeout = setTimeout(() => resolve(true), READER_LIBRARY_WORKER_CLOSE_TIMEOUT_MS);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    if (timedOut && !this.#exited) await this.#worker.terminate();
  }

  // Null while the worker can still answer. Only a deliberate close reports the
  // wording `src/lib/readerLibrary.ts` silences at quit time — a crash has to stay
  // loud, so it gets a message that predicate does not match.
  #unavailableError(): Error | null {
    if (this.#closing) return new Error("Reader library worker is shutting down.");
    if (this.#exited || this.#failed) return new Error("Reader library worker is unavailable.");
    return null;
  }

  #nextRequestId(): string {
    this.#sequence += 1;
    return `reader-library-${process.pid}-${this.#sequence}`;
  }

  #markGone(failure: Error | null): void {
    if (this.#gone) return;
    this.#gone = true;
    this.#onExit(failure);
  }

  // A worker that is exiting can refuse a post; that must not escape as an
  // uncaught exception from a port or worker event handler.
  #postToWorker(message: unknown): void {
    try {
      this.#worker.postMessage(message);
    } catch {
      // The worker is gone; its exit handling fails whatever is still pending.
    }
  }

  #settleRequest(requestId: string): PendingRequest | undefined {
    const request = this.#pendingRequests.get(requestId);
    if (!request) return undefined;
    clearTimeout(request.timer);
    this.#pendingRequests.delete(requestId);
    return request;
  }

  #handleRequestTimeout(requestId: string): void {
    const request = this.#settleRequest(requestId);
    if (!request) return;
    const error = new Error("Reader library worker stopped responding.");
    request.reject(error);
    // A worker that answers nothing cannot be trusted with what is queued behind
    // it, so drop it and let the next call start a fresh one.
    this.#failed = true;
    this.#failAll(error);
    this.#markGone(error);
    this.#worker.terminate().catch(() => undefined);
  }

  #handleSavePortMessage(requestId: string, value: unknown): void {
    const stream = this.#audioStreams.get(requestId);
    if (!stream || stream.kind !== "save" || !isRecord(value)) return;
    if (value.type === "cancel") {
      this.#cancelStream(requestId);
      return;
    }
    if (value.type === "end") {
      if (stream.nextOrder !== stream.chunkCount) {
        this.#failStream(requestId, "Reader audio stream ended before every chunk arrived.");
        return;
      }
      this.#postToWorker({ type: "save-audio-end", requestId });
      return;
    }
    if (
      value.type !== "chunk"
      || value.order !== stream.nextOrder
      || !isRecord(value.chunk)
      || !(value.chunk.audio instanceof ArrayBuffer)
      || value.chunk.audio.byteLength > MAX_AUDIO_CHUNK_BYTES
    ) {
      this.#failStream(requestId, "Reader audio chunk is invalid or out of order.");
      return;
    }
    const audio = value.chunk.audio;
    if (stream.totalBytes + audio.byteLength > MAX_AUDIO_ENTRY_BYTES) {
      this.#failStream(requestId, "Cached Reader audio exceeds the stream size limit.");
      return;
    }
    stream.totalBytes += audio.byteLength;
    stream.nextOrder += 1;
    try {
      this.#worker.postMessage(
        {
          type: "save-audio-chunk",
          requestId,
          order: value.order,
          chunk: value.chunk,
        },
        [audio],
      );
    } catch {
      this.#failStream(requestId, "Reader library worker is unavailable.");
    }
  }

  #handleGetPortMessage(requestId: string, value: unknown): void {
    const stream = this.#audioStreams.get(requestId);
    if (!stream || stream.kind !== "get" || !isRecord(value)) return;
    if (value.type === "cancel") {
      this.#cancelStream(requestId);
      return;
    }
    if (value.type !== "next" || value.order !== stream.nextOrder) {
      this.#failStream(requestId, "Reader audio chunk request is out of order.");
      return;
    }
    stream.nextOrder += 1;
    this.#postToWorker({
      type: "get-audio-next",
      requestId,
      order: value.order,
    });
  }

  #handleWorkerMessage(value: unknown): void {
    if (!isRecord(value)) return;
    const requestId = typeof value.requestId === "string" ? value.requestId : "";
    if (value.type === "result") {
      const request = this.#settleRequest(requestId);
      if (request) {
        if (value.ok === true) request.resolve(value.value);
        else request.reject(new Error(typeof value.error === "string" ? value.error : "Reader library request failed."));
        return;
      }
      if (value.ok !== true) {
        this.#failStream(
          requestId,
          typeof value.error === "string" ? value.error : "Reader library stream failed.",
        );
      }
      return;
    }

    const stream = this.#audioStreams.get(requestId);
    if (!stream) return;
    if (value.type === "save-audio-ready" && stream.kind === "save") {
      this.#postToPort(stream.port, { type: "ready" });
      return;
    }
    if (value.type === "save-audio-chunk-accepted" && stream.kind === "save") {
      this.#postToPort(stream.port, { type: "accepted", order: value.order });
      return;
    }
    if (value.type === "save-audio-result" && stream.kind === "save") {
      this.#postToPort(stream.port, { type: "result", ok: true });
      this.#finishStream(requestId);
      return;
    }
    if (value.type === "get-audio-header" && stream.kind === "get") {
      this.#postToPort(stream.port, {
        type: "header",
        audio: value.audio,
        chunkCount: value.chunkCount,
      });
      if (value.audio === null || value.chunkCount === 0) this.#finishStream(requestId);
      return;
    }
    if (value.type === "get-audio-chunk" && stream.kind === "get") {
      // An Electron transfer list holds ports only, so PCM is copied on this hop;
      // handing it an ArrayBuffer throws and strands the renderer's stream.
      this.#postToPort(stream.port, {
        type: "chunk",
        order: value.order,
        chunk: value.chunk,
        done: value.done,
      });
      if (value.done === true) this.#finishStream(requestId);
    }
  }

  #postToPort(port: MessagePortMain, message: unknown): void {
    try {
      port.postMessage(message);
    } catch {
      // A renderer that closed its end is told through the port's "close" event.
    }
  }

  #closePort(port: MessagePortMain): void {
    try {
      port.close();
    } catch {
      // Already closed.
    }
  }

  #finishStream(requestId: string): void {
    const stream = this.#audioStreams.get(requestId);
    if (!stream) return;
    this.#audioStreams.delete(requestId);
    this.#closePort(stream.port);
  }

  #cancelStream(requestId: string): void {
    const stream = this.#audioStreams.get(requestId);
    if (!stream) return;
    this.#audioStreams.delete(requestId);
    this.#postToWorker({
      type: stream.kind === "save" ? "save-audio-cancel" : "get-audio-cancel",
      requestId,
    });
  }

  #failStream(requestId: string, message: string): void {
    const stream = this.#audioStreams.get(requestId);
    if (!stream) return;
    this.#audioStreams.delete(requestId);
    this.#postToPort(stream.port, { type: "result", ok: false, error: message });
    this.#closePort(stream.port);
    this.#postToWorker({
      type: stream.kind === "save" ? "save-audio-cancel" : "get-audio-cancel",
      requestId,
    });
  }

  #rejectPort(port: MessagePortMain, message: string): void {
    this.#postToPort(port, { type: "result", ok: false, error: message });
    this.#closePort(port);
  }

  #failAll(cause: unknown): void {
    const error = toError(cause);
    for (const requestId of [...this.#pendingRequests.keys()]) {
      this.#settleRequest(requestId)?.reject(error);
    }
    for (const requestId of [...this.#audioStreams.keys()]) {
      this.#failStream(requestId, error.message);
    }
    this.#audioStreams.clear();
  }
}
