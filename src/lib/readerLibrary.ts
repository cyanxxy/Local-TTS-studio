import { isArrayBufferLike } from "./indexedDb";
import type { ReaderLibraryBridge } from "../electron";
import { importLegacyReaderLibrary } from "./legacyReaderImport";
import {
  createReaderAudioCacheKey,
  getCachedReaderAudioByteLength,
  normalizeDocumentRecords,
  type CachedReaderAudio,
  type CachedReaderAudioChunk,
  type ReaderDocumentRecord,
  type ReaderProgress,
} from "./readerDocument";

export const MAX_READER_AUDIO_MEMORY_CACHE_BYTES = 192 * 1024 * 1024;
export const MAX_READER_AUDIO_MEMORY_CACHE_ENTRIES = 12;
const READER_PAUSE_KINDS: readonly unknown[] = ["none", "comma", "sentence", "paragraph"];

export const READER_LIBRARY_UNAVAILABLE = "Reader storage is unavailable. Changes won’t be saved. Restart Open TTS to reconnect.";

export function isReaderLibrarySupported(): boolean {
  return Boolean(window.electron?.readerLibrary);
}

function library(): ReaderLibraryBridge {
  const bridge = window.electron?.readerLibrary;
  if (!bridge) throw new Error(READER_LIBRARY_UNAVAILABLE);
  return bridge;
}

// The only signal a shutdown rejection carries is its text. `ipcMain.handle`
// rejections reach the renderer re-wrapped as
// `Error invoking remote method '<channel>': Error: <message>`, and the audio
// stream ports carry the bare string, so neither transport preserves a
// structured code and this has to stay a message match. Both producers live in
// the main process — keep this in sync with:
//   - electron/readerLibraryWorkerClient.ts ("Reader library worker is shutting down.")
//   - electron/main.ts                      ("Reader library is shutting down.")
const READER_LIBRARY_SHUTDOWN_MESSAGE = /Reader library (?:worker )?is shutting down\./;

function readerLibraryErrorText(cause: unknown): string {
  if (typeof cause === "string") return cause;
  // A rejection crosses a realm boundary on the way here, where `instanceof
  // Error` no longer recognizes a real error, so read `message` structurally.
  if (typeof cause !== "object" || cause === null) return "";
  const { message } = cause as { message?: unknown };
  return typeof message === "string" ? message : "";
}

/**
 * Quitting holds the window open for a couple of seconds while the desktop
 * Reader worker drains, and every call still in flight rejects during that
 * window. Those writes are moot once the app is closing, so callers drop the
 * rejection instead of flashing an error the user has no way to act on.
 *
 * A crashed worker reports a different message — `Reader library worker exited
 * with code N.` for the work it was holding when it died, `Reader library
 * worker is unavailable.` for work handed to it afterwards, or the underlying
 * failure verbatim — so a real fault still reaches the user.
 */
export function isReaderLibraryShutdownError(cause: unknown): boolean {
  return READER_LIBRARY_SHUTDOWN_MESSAGE.test(readerLibraryErrorText(cause));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function isCachedReaderAudioChunk(value: unknown): value is CachedReaderAudioChunk {
  if (!value || typeof value !== "object") return false;
  const chunk = value as Record<string, unknown>;
  return isArrayBufferLike(chunk.audio)
    && isFiniteNumber(chunk.samplingRate)
    && typeof chunk.text === "string"
    && isFiniteNumber(chunk.index)
    && isFiniteNumber(chunk.total)
    && isOptionalFiniteNumber(chunk.textStart)
    && isOptionalFiniteNumber(chunk.textEnd)
    && isOptionalFiniteNumber(chunk.pauseAfterSec)
    && (chunk.pauseKind === undefined || READER_PAUSE_KINDS.includes(chunk.pauseKind));
}

/**
 * Cached audio is rehydrated across a process or database boundary before it
 * reaches the player, so a truncated or half-assembled payload must degrade to
 * a cache miss the caller can re-synthesize instead of reaching playback.
 * Values are validated, never repaired: callers already recompute `cacheKey`
 * and `byteLength`, so a stale-but-typed value here is harmless while a silent
 * fixup would hide real corruption.
 */
function normalizeCachedReaderAudio(value: unknown): CachedReaderAudio | null {
  if (!value || typeof value !== "object") return null;
  const audio = value as Record<string, unknown>;
  if (
    typeof audio.cacheKey !== "string"
    || typeof audio.documentId !== "string"
    || typeof audio.chapterId !== "string"
    || typeof audio.sectionId !== "string"
    || typeof audio.signature !== "string"
    || !isFiniteNumber(audio.byteLength)
    || !isFiniteNumber(audio.currentTime)
    || !isFiniteNumber(audio.playbackRate)
    || !isFiniteNumber(audio.totalDuration)
    || !isFiniteNumber(audio.updatedAt)
    || !Array.isArray(audio.chunks)
    || !audio.chunks.every(isCachedReaderAudioChunk)
  ) return null;
  return value as CachedReaderAudio;
}

export async function listReaderDocuments(): Promise<ReaderDocumentRecord[]> {
  const bridge = library();
  await importLegacyReaderLibrary(bridge);
  return normalizeDocumentRecords(await bridge.listDocuments());
}

export async function saveReaderDocument(document: ReaderDocumentRecord): Promise<void> {
  await library().saveDocument(document);
}

export async function saveReaderProgress(documentId: string, progress: ReaderProgress): Promise<void> {
  await library().saveProgress(documentId, progress);
}

export async function deleteReaderDocument(id: string): Promise<void> {
  await library().deleteDocument(id);
}

export async function getActiveReaderDocumentId(): Promise<string | null> {
  return library().getActiveDocumentId();
}

export async function setActiveReaderDocumentId(id: string): Promise<void> {
  await library().setActiveDocumentId(id);
}

export async function saveCachedReaderAudio(audio: CachedReaderAudio): Promise<void> {
  await library().saveAudio({
    ...audio,
    cacheKey: createReaderAudioCacheKey(audio.documentId, audio.sectionId),
    byteLength: getCachedReaderAudioByteLength(audio.chunks),
  });
}

export async function getCachedReaderAudio(documentId: string, sectionId: string): Promise<CachedReaderAudio | null> {
  return normalizeCachedReaderAudio(await library().getAudio(documentId, sectionId));
}

export async function getCachedReaderAudioSignature(documentId: string, sectionId: string): Promise<string | null> {
  return library().getAudioSignature(documentId, sectionId);
}

export async function deleteCachedReaderAudio(documentId: string, sectionId?: string): Promise<void> {
  await library().deleteAudio(documentId, sectionId);
}
