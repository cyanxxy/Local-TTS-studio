import {
  createReaderAudioCacheKey,
  createReaderOffsetRebaser,
  getCachedReaderAudioByteLength,
  normalizeReaderDocumentRecord,
  rebaseReaderChapters,
  type CachedReaderAudio,
  type CachedReaderAudioChunk,
  type ReaderDocumentRecord,
  type ReaderProgress,
} from "./readerDocument";

const DB_NAME = "open-tts-reader-library";
const DB_VERSION = 3;
const DOCUMENTS_STORE = "documents";
const LEGACY_AUDIO_STORE = "audio";
const CHAPTER_AUDIO_STORE = "chapter-audio";
const CHAPTER_AUDIO_META_STORE = "chapter-audio-meta";
const SETTINGS_STORE = "settings";
const ACTIVE_DOCUMENT_KEY = "active-document-id";
const PROGRESS_KEY_PREFIX = "progress:";
const LEGACY_IMPORT_STORAGE_KEY = "open-tts-reader-import-v1";
export const MAX_READER_AUDIO_CACHE_BYTES = 512 * 1024 * 1024;
const MAX_READER_AUDIO_CACHE_ENTRIES = 96;
export const MAX_READER_AUDIO_MEMORY_CACHE_BYTES = 192 * 1024 * 1024;
export const MAX_READER_AUDIO_MEMORY_CACHE_ENTRIES = 12;
const READER_PAUSE_KINDS: readonly unknown[] = ["none", "comma", "sentence", "paragraph"];

interface ReaderSettingRecord {
  key: string;
  value: string;
}

interface ReaderAudioMetadata {
  cacheKey: string;
  /** Absent on entries saved before the signature was kept here. */
  signature?: string;
  synthesisComplete?: boolean;
  documentId: string;
  chapterId: string;
  sectionId: string;
  byteLength: number;
  updatedAt: number;
}

type DesktopReaderLibraryBridge = NonNullable<NonNullable<Window["electron"]>["readerLibrary"]>;

let legacyReaderImport: Promise<void> | null = null;

function getDesktopReaderLibraryBridge(): DesktopReaderLibraryBridge | null {
  return typeof window !== "undefined" ? window.electron?.readerLibrary ?? null : null;
}

function isIndexedDbSupported(): boolean {
  return typeof indexedDB !== "undefined";
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed."));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction was aborted."));
  });
}

export function isReaderLibrarySupported(): boolean {
  return getDesktopReaderLibraryBridge() !== null || isIndexedDbSupported();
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

export async function openReaderLibrary(): Promise<IDBDatabase> {
  if (!isIndexedDbSupported()) {
    throw new Error("This browser does not provide IndexedDB, so the document library cannot persist.");
  }

  const request = indexedDB.open(DB_NAME, DB_VERSION);
  request.onupgradeneeded = () => {
    const database = request.result;
    if (database.objectStoreNames.contains(LEGACY_AUDIO_STORE)) {
      database.deleteObjectStore(LEGACY_AUDIO_STORE);
    }
    if (!database.objectStoreNames.contains(DOCUMENTS_STORE)) {
      const documents = database.createObjectStore(DOCUMENTS_STORE, { keyPath: "id" });
      documents.createIndex("lastOpenedAt", "lastOpenedAt");
      documents.createIndex("updatedAt", "updatedAt");
    }
    if (!database.objectStoreNames.contains(CHAPTER_AUDIO_STORE)) {
      const audio = database.createObjectStore(CHAPTER_AUDIO_STORE, { keyPath: "cacheKey" });
      audio.createIndex("documentId", "documentId");
      audio.createIndex("updatedAt", "updatedAt");
    }
    if (!database.objectStoreNames.contains(CHAPTER_AUDIO_META_STORE)) {
      const metadata = database.createObjectStore(CHAPTER_AUDIO_META_STORE, { keyPath: "cacheKey" });
      metadata.createIndex("documentId", "documentId");
      metadata.createIndex("updatedAt", "updatedAt");
    }
    if (!database.objectStoreNames.contains(SETTINGS_STORE)) {
      database.createObjectStore(SETTINGS_STORE, { keyPath: "key" });
    }
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      if (settled) {
        database.close();
        return;
      }
      settled = true;
      resolve(database);
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      reject(request.error ?? new Error("Failed to open the Reader library."));
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(new Error("Reader library upgrade is blocked by another open tab. Close the other tab and try again."));
    };
  });
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openReaderLibrary();
  try {
    const transaction = database.transaction(storeName, mode);
    const result = await requestResult(operation(transaction.objectStore(storeName)));
    await transactionDone(transaction);
    return result;
  } finally {
    database.close();
  }
}

function normalizeDocumentRecords(records: readonly unknown[]): ReaderDocumentRecord[] {
  const documents: ReaderDocumentRecord[] = [];
  for (const record of records) {
    if (
      !record
      || typeof record !== "object"
      || typeof (record as Partial<ReaderDocumentRecord>).id !== "string"
      || typeof (record as Partial<ReaderDocumentRecord>).title !== "string"
      || typeof (record as Partial<ReaderDocumentRecord>).text !== "string"
    ) continue;
    try {
      documents.push(normalizeReaderDocumentRecord(record as ReaderDocumentRecord));
    } catch {
      // A single damaged persistent value must not hide every healthy book.
    }
  }
  return documents.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt || b.updatedAt - a.updatedAt);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  // PCM rehydrated from IndexedDB or the desktop bridge is deserialized in
  // another realm, where `instanceof` no longer recognizes a real buffer.
  return value instanceof ArrayBuffer
    || Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

function isCachedReaderAudioChunk(value: unknown): value is CachedReaderAudioChunk {
  if (!value || typeof value !== "object") return false;
  const chunk = value as Record<string, unknown>;
  return isArrayBuffer(chunk.audio)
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

function parseStoredProgress(value: string | undefined): ReaderProgress | null {
  if (!value) return null;
  try {
    const progress = JSON.parse(value) as Partial<ReaderProgress> | null;
    return progress
      && isFiniteNumber(progress.updatedAt)
      && isFiniteNumber(progress.positionSec)
      && isFiniteNumber(progress.totalDurationSec)
      && isFiniteNumber(progress.textOffset)
      && isFiniteNumber(progress.percent)
      ? progress as ReaderProgress
      : null;
  } catch {
    return null;
  }
}

/** The progress row is written far more often than the book, so the newer one wins. */
function mergeStoredProgress(record: unknown, stored: ReaderProgress | null): unknown {
  if (!stored || !record || typeof record !== "object") return record;
  const current = (record as Partial<ReaderDocumentRecord>).progress;
  if (current && isFiniteNumber(current.updatedAt) && current.updatedAt >= stored.updatedAt) return record;
  return { ...record, progress: stored };
}

async function listIndexedDbReaderDocuments(): Promise<ReaderDocumentRecord[]> {
  const database = await openReaderLibrary();
  try {
    const transaction = database.transaction([DOCUMENTS_STORE, SETTINGS_STORE], "readonly");
    const [records, settings] = await Promise.all([
      requestResult(transaction.objectStore(DOCUMENTS_STORE).getAll()) as Promise<unknown[]>,
      requestResult(transaction.objectStore(SETTINGS_STORE).getAll()) as Promise<ReaderSettingRecord[]>,
    ]);
    await transactionDone(transaction);
    const progress = new Map(settings
      .filter((setting) => setting.key.startsWith(PROGRESS_KEY_PREFIX))
      .map((setting) => [setting.key.slice(PROGRESS_KEY_PREFIX.length), parseStoredProgress(setting.value)]));
    return normalizeDocumentRecords(records.map((record) => mergeStoredProgress(
      record,
      progress.get((record as { id?: string } | null)?.id ?? "") ?? null,
    )));
  } finally {
    database.close();
  }
}

async function getIndexedDbReaderDocument(id: string): Promise<ReaderDocumentRecord | null> {
  const database = await openReaderLibrary();
  let result: unknown;
  let stored: ReaderProgress | null;
  try {
    const transaction = database.transaction([DOCUMENTS_STORE, SETTINGS_STORE], "readonly");
    const [record, setting] = await Promise.all([
      requestResult(transaction.objectStore(DOCUMENTS_STORE).get(id)) as Promise<unknown>,
      requestResult(transaction.objectStore(SETTINGS_STORE).get(`${PROGRESS_KEY_PREFIX}${id}`)) as Promise<ReaderSettingRecord | undefined>,
    ]);
    await transactionDone(transaction);
    result = record;
    stored = parseStoredProgress(setting?.value);
  } finally {
    database.close();
  }
  if (!result || typeof result !== "object") return null;
  try {
    return normalizeReaderDocumentRecord(mergeStoredProgress(result, stored) as ReaderDocumentRecord);
  } catch {
    return null;
  }
}

async function saveIndexedDbReaderProgress(documentId: string, progress: ReaderProgress): Promise<void> {
  const database = await openReaderLibrary();
  try {
    const transaction = database.transaction([DOCUMENTS_STORE, SETTINGS_STORE], "readwrite");
    const exists = await requestResult(transaction.objectStore(DOCUMENTS_STORE).count(documentId)) > 0;
    const settings = transaction.objectStore(SETTINGS_STORE);
    const key = `${PROGRESS_KEY_PREFIX}${documentId}`;
    const existing = parseStoredProgress(
      (await requestResult(settings.get(key)) as ReaderSettingRecord | undefined)?.value,
    );
    // A deleted book must not leave a progress row behind, and a late write
    // must not roll a newer position back.
    if (exists && (!existing || existing.updatedAt <= progress.updatedAt)) {
      settings.put({ key, value: JSON.stringify(progress) });
    }
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

function sameStoredValue(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Merges one list of id-keyed annotations. An item changed on one side only
 * takes that side's version, an item either side added is kept, and an item
 * either side deleted stays deleted.
 */
function mergeAnnotations<T extends { id: string }>(
  base: readonly T[],
  local: readonly T[],
  remote: readonly T[],
): T[] {
  const baseById = new Map(base.map((item) => [item.id, item]));
  const localById = new Map(local.map((item) => [item.id, item]));
  const remoteIds = new Set(remote.map((item) => item.id));
  const merged: T[] = [];
  for (const remoteItem of remote) {
    const localItem = localById.get(remoteItem.id);
    const baseItem = baseById.get(remoteItem.id);
    if (!localItem) {
      // Deleted here, or added there.
      if (!baseItem) merged.push(remoteItem);
      continue;
    }
    merged.push(baseItem && sameStoredValue(localItem, baseItem) ? remoteItem : localItem);
  }
  for (const localItem of local) {
    // Added here; one that is in the base but not there was deleted there.
    if (!remoteIds.has(localItem.id) && !baseById.has(localItem.id)) merged.push(localItem);
  }
  return merged;
}

/**
 * Three-way merge of a book edited in two places since `base`, the version
 * both started from: each tab of the web app keeps its own copy, and a save
 * that wrote the whole stale copy would drop what the other tab added (a
 * bookmark lost to a note). Annotations merge by id; any other field takes the
 * side that changed it, this side on a conflict. The text and its chapters
 * travel together, since chapters are offsets into that exact text. Reading
 * progress takes the newer position.
 */
export function mergeReaderDocumentEdits(
  base: ReaderDocumentRecord,
  local: ReaderDocumentRecord,
  remote: ReaderDocumentRecord,
): ReaderDocumentRecord {
  const merged: Record<string, unknown> = { ...remote };
  const localRecord = local as unknown as Record<string, unknown>;
  const baseRecord = base as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    if (
      key === "text"
      || key === "chapters"
      || key === "progress"
      || key === "bookmarks"
      || key === "notes"
      || key === "highlights"
      || key === "updatedAt"
      || key === "lastOpenedAt"
    ) continue;
    if (sameStoredValue(localRecord[key], baseRecord[key])) continue;
    if (key in local) merged[key] = localRecord[key];
    else delete merged[key];
  }
  // The text is whichever side edited it (this side on a conflict). Offsets
  // stored by a side whose text differs are moved onto it, or a bookmark would
  // point at the wrong words after the other tab's edit.
  const text = local.text !== base.text ? local.text : remote.text;
  merged.text = text;
  const rebaserFor = (from: string) => (from === text ? null : createReaderOffsetRebaser(from, text));
  const rebaseLocal = rebaserFor(local.text);
  const rebaseRemote = rebaserFor(remote.text);
  const rebaseBase = rebaserFor(base.text);
  const moveOffsets = <T extends { id: string }>(
    items: readonly T[],
    rebase: ((offset: number) => number) | null,
    keys: readonly (keyof T)[],
  ): T[] => (rebase
    ? items.map((item) => {
      const moved = { ...item };
      for (const key of keys) moved[key] = rebase(item[key] as number) as T[keyof T];
      return moved;
    })
    : [...items]);

  // Chapters are offsets into a text too. A side owns them when it edited the
  // text or the chapters themselves, so a chapters-only edit is kept.
  const chaptersOf = (side: ReaderDocumentRecord) => (
    side.text === text ? side.chapters : rebaseReaderChapters(side.text, text, side.chapters, side.title)
  );
  const localOwnsChapters = local.text !== base.text || !sameStoredValue(local.chapters, base.chapters);
  merged.chapters = chaptersOf(localOwnsChapters ? local : remote);

  const newerProgress = local.progress.updatedAt >= remote.progress.updatedAt ? local : remote;
  const progressRebase = newerProgress === local ? rebaseLocal : rebaseRemote;
  merged.progress = progressRebase
    ? { ...newerProgress.progress, textOffset: progressRebase(newerProgress.progress.textOffset) }
    : newerProgress.progress;
  merged.bookmarks = mergeAnnotations(
    moveOffsets(base.bookmarks, rebaseBase, ["textOffset"]),
    moveOffsets(local.bookmarks, rebaseLocal, ["textOffset"]),
    moveOffsets(remote.bookmarks, rebaseRemote, ["textOffset"]),
  );
  merged.notes = mergeAnnotations(
    moveOffsets(base.notes, rebaseBase, ["textOffset"]),
    moveOffsets(local.notes, rebaseLocal, ["textOffset"]),
    moveOffsets(remote.notes, rebaseRemote, ["textOffset"]),
  );
  if (local.highlights || remote.highlights) {
    merged.highlights = mergeAnnotations(
      moveOffsets(base.highlights ?? [], rebaseBase, ["start", "end"]),
      moveOffsets(local.highlights ?? [], rebaseLocal, ["start", "end"]),
      moveOffsets(remote.highlights ?? [], rebaseRemote, ["start", "end"]),
    ).sort((a, b) => a.start - b.start || a.end - b.end);
  }
  merged.lastOpenedAt = Math.max(local.lastOpenedAt, remote.lastOpenedAt);
  // Newer than both, so a tab still holding `remote` as its base sees that
  // the book changed again and merges in turn.
  merged.updatedAt = Math.max(local.updatedAt, remote.updatedAt + 1);
  return merged as unknown as ReaderDocumentRecord;
}

async function saveIndexedDbReaderDocument(
  document: ReaderDocumentRecord,
  base: ReaderDocumentRecord | null,
): Promise<ReaderDocumentRecord> {
  const database = await openReaderLibrary();
  try {
    const transaction = database.transaction(DOCUMENTS_STORE, "readwrite");
    const store = transaction.objectStore(DOCUMENTS_STORE);
    let saved = document;
    if (base) {
      // Read and write in one transaction, so no other tab's save can land
      // between the check and the write.
      const [stored] = normalizeDocumentRecords([await requestResult(store.get(document.id))]);
      if (stored && stored.updatedAt !== base.updatedAt) {
        saved = mergeReaderDocumentEdits(base, document, stored);
      }
    }
    store.put(saved);
    await transactionDone(transaction);
    return saved;
  } finally {
    database.close();
  }
}

async function deleteIndexedDbReaderDocument(id: string): Promise<void> {
  const database = await openReaderLibrary();
  try {
    const transaction = database.transaction([
      DOCUMENTS_STORE,
      CHAPTER_AUDIO_STORE,
      CHAPTER_AUDIO_META_STORE,
      SETTINGS_STORE,
    ], "readwrite");
    transaction.objectStore(DOCUMENTS_STORE).delete(id);
    const metadataStore = transaction.objectStore(CHAPTER_AUDIO_META_STORE);
    const metadata = await requestResult(metadataStore.index("documentId").getAll(id)) as ReaderAudioMetadata[];
    for (const entry of metadata) {
      transaction.objectStore(CHAPTER_AUDIO_STORE).delete(entry.cacheKey);
      metadataStore.delete(entry.cacheKey);
    }
    const settingStore = transaction.objectStore(SETTINGS_STORE);
    settingStore.delete(`${PROGRESS_KEY_PREFIX}${id}`);
    const active = await requestResult(settingStore.get(ACTIVE_DOCUMENT_KEY)) as ReaderSettingRecord | undefined;
    if (active?.value === id) settingStore.delete(ACTIVE_DOCUMENT_KEY);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

async function getIndexedDbActiveReaderDocumentId(): Promise<string | null> {
  const record = await withStore(SETTINGS_STORE, "readonly", (store) => store.get(ACTIVE_DOCUMENT_KEY)) as ReaderSettingRecord | undefined;
  return record?.value ?? null;
}

async function setIndexedDbActiveReaderDocumentId(id: string): Promise<void> {
  await withStore(SETTINGS_STORE, "readwrite", (store) => store.put({ key: ACTIVE_DOCUMENT_KEY, value: id }));
}

function isQuotaExceededError(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && (cause as { name?: unknown }).name === "QuotaExceededError";
}

async function saveIndexedDbCachedReaderAudio(audio: CachedReaderAudio): Promise<void> {
  const cacheKey = createReaderAudioCacheKey(audio.documentId, audio.sectionId);
  const byteLength = getCachedReaderAudioByteLength(audio.chunks);
  const normalized: CachedReaderAudio = { ...audio, cacheKey, byteLength };
  try {
    await writeIndexedDbCachedReaderAudio(normalized);
  } catch (cause) {
    // The size and entry limits only prune after a save succeeds, so a full
    // origin would otherwise fail every save from here on. Make room by
    // evicting the oldest sections, then try once more.
    if (!isQuotaExceededError(cause) || !await evictOldestCachedReaderAudio(cacheKey, byteLength)) throw cause;
    await writeIndexedDbCachedReaderAudio(normalized);
  }
  await pruneCachedReaderAudio(cacheKey);
}

async function writeIndexedDbCachedReaderAudio(normalized: CachedReaderAudio): Promise<void> {
  const { cacheKey, byteLength } = normalized;
  const database = await openReaderLibrary();
  try {
    const transaction = database.transaction([CHAPTER_AUDIO_STORE, CHAPTER_AUDIO_META_STORE], "readwrite");
    const audioStore = transaction.objectStore(CHAPTER_AUDIO_STORE);
    // The timestamp lives in the metadata store, so the race check never reads
    // the stored PCM back just to compare it.
    const existing = await requestResult(
      transaction.objectStore(CHAPTER_AUDIO_META_STORE).get(cacheKey),
    ) as ReaderAudioMetadata | undefined;
    // A final section flush can race an older debounced write. Timestamps are
    // monotonic at the caller, so never let the stale snapshot win the race.
    if (!existing || existing.updatedAt <= normalized.updatedAt) {
      audioStore.put(normalized);
      transaction.objectStore(CHAPTER_AUDIO_META_STORE).put({
        cacheKey,
        signature: normalized.signature,
        synthesisComplete: normalized.synthesisComplete === true,
        documentId: normalized.documentId,
        chapterId: normalized.chapterId,
        sectionId: normalized.sectionId,
        byteLength,
        updatedAt: normalized.updatedAt,
      } satisfies ReaderAudioMetadata);
    }
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

/**
 * Deletes the least recently written sections other than `protectedCacheKey`
 * until they add up to `neededBytes`, or at least one. Resolves whether
 * anything was deleted.
 */
async function evictOldestCachedReaderAudio(protectedCacheKey: string, neededBytes: number): Promise<boolean> {
  const database = await openReaderLibrary();
  try {
    const transaction = database.transaction([CHAPTER_AUDIO_STORE, CHAPTER_AUDIO_META_STORE], "readwrite");
    const audioStore = transaction.objectStore(CHAPTER_AUDIO_STORE);
    const metadataStore = transaction.objectStore(CHAPTER_AUDIO_META_STORE);
    const entries = await requestResult(metadataStore.getAll()) as ReaderAudioMetadata[];
    entries.sort((a, b) => a.updatedAt - b.updatedAt);
    let freedBytes = 0;
    let evicted = 0;
    for (const entry of entries) {
      if (evicted > 0 && freedBytes >= neededBytes) break;
      if (entry.cacheKey === protectedCacheKey) continue;
      audioStore.delete(entry.cacheKey);
      metadataStore.delete(entry.cacheKey);
      freedBytes += entry.byteLength;
      evicted += 1;
    }
    await transactionDone(transaction);
    return evicted > 0;
  } finally {
    database.close();
  }
}

async function getIndexedDbCachedReaderAudio(
  documentId: string,
  sectionId: string,
): Promise<CachedReaderAudio | null> {
  const cacheKey = createReaderAudioCacheKey(documentId, sectionId);
  const result = await withStore(CHAPTER_AUDIO_STORE, "readonly", (store) => store.get(cacheKey)) as unknown;
  return normalizeCachedReaderAudio(result);
}

async function deleteIndexedDbCachedReaderAudio(documentId: string, sectionId?: string): Promise<void> {
  const database = await openReaderLibrary();
  try {
    const transaction = database.transaction([CHAPTER_AUDIO_STORE, CHAPTER_AUDIO_META_STORE], "readwrite");
    const audioStore = transaction.objectStore(CHAPTER_AUDIO_STORE);
    const metadataStore = transaction.objectStore(CHAPTER_AUDIO_META_STORE);
    if (sectionId) {
      const cacheKey = createReaderAudioCacheKey(documentId, sectionId);
      audioStore.delete(cacheKey);
      metadataStore.delete(cacheKey);
    } else {
      const metadata = await requestResult(metadataStore.index("documentId").getAll(documentId)) as ReaderAudioMetadata[];
      for (const entry of metadata) {
        audioStore.delete(entry.cacheKey);
        metadataStore.delete(entry.cacheKey);
      }
    }
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

function hasImportedLegacyReaderLibrary(): boolean {
  try {
    return localStorage.getItem(LEGACY_IMPORT_STORAGE_KEY) !== null;
  } catch {
    // A blocked marker only costs a repeated import, and every write below is
    // an upsert, so treat unreadable storage as "not imported yet".
    return false;
  }
}

function markLegacyReaderLibraryImported(): void {
  try {
    localStorage.setItem(LEGACY_IMPORT_STORAGE_KEY, new Date().toISOString());
  } catch {
    // See hasImportedLegacyReaderLibrary — a lost marker is not a lost library.
  }
}

/**
 * Desktop builds before the SQLite Reader library kept every book in the
 * renderer's IndexedDB. The renderer origin is unchanged, so that database is
 * still the one this build opens: copy the books into SQLite on the first
 * desktop read or an upgrading user launches into what looks like an erased
 * library. The IndexedDB copy is left untouched so downgrading still works.
 *
 * Cached audio is deliberately not carried over. It is regenerable, reaches
 * MAX_READER_AUDIO_CACHE_BYTES, and streaming that much PCM across the bridge
 * would stall the first launch behind a cache the Reader refills on demand.
 */
async function importLegacyReaderDocuments(bridge: DesktopReaderLibraryBridge): Promise<void> {
  const documents = await listIndexedDbReaderDocuments();
  const imported = new Set<string>();
  const failures: unknown[] = [];
  for (const document of documents) {
    // One book the bridge refuses must not strand the books queued behind it,
    // otherwise every later launch would abort at the same record.
    try {
      await bridge.saveDocument(document);
      imported.add(document.id);
    } catch (cause) {
      failures.push(cause);
    }
  }

  const legacyActiveId = imported.size > 0 ? await getIndexedDbActiveReaderDocumentId() : null;
  // SQLite wins when it already points somewhere: a book opened since the
  // upgrade is a better guess than the pre-upgrade selection.
  if (legacyActiveId && imported.has(legacyActiveId) && !await bridge.getActiveDocumentId()) {
    await bridge.setActiveDocumentId(legacyActiveId);
  }

  if (failures.length > 0) {
    throw new Error(`Failed to import ${failures.length} Reader document(s) from IndexedDB.`, {
      cause: failures[0],
    });
  }
}

function importLegacyReaderLibrary(bridge: DesktopReaderLibraryBridge): Promise<void> {
  // The latch is never cleared, so a failure retries on the next launch rather
  // than on every library refresh, and concurrent readers share one attempt.
  if (!legacyReaderImport) {
    legacyReaderImport = !isIndexedDbSupported() || hasImportedLegacyReaderLibrary()
      ? Promise.resolve()
      : importLegacyReaderDocuments(bridge).then(markLegacyReaderLibraryImported, () => {
        // A blocked or unreadable legacy database must not fail the load, and
        // the unset marker leaves the next launch free to try again.
      });
  }
  return legacyReaderImport;
}

export async function listReaderDocuments(): Promise<ReaderDocumentRecord[]> {
  const bridge = getDesktopReaderLibraryBridge();
  if (!bridge) return listIndexedDbReaderDocuments();
  // Awaited before the read so imported books are visible on the first launch,
  // ahead of the caller's "empty library, seed a starter document" branch.
  await importLegacyReaderLibrary(bridge);
  return normalizeDocumentRecords(await bridge.listDocuments());
}

export async function getReaderDocument(id: string): Promise<ReaderDocumentRecord | null> {
  const bridge = getDesktopReaderLibraryBridge();
  if (!bridge) return getIndexedDbReaderDocument(id);
  const record = await bridge.getDocument(id);
  return normalizeDocumentRecords(record ? [record] : [])[0] ?? null;
}

/**
 * Saves a book and resolves with the version stored. Given `base`, the stored
 * version the caller's copy was edited from, a web save first merges in what
 * another tab wrote since (see `mergeReaderDocumentEdits`), so the stored
 * version can differ from `document`. The desktop app has one Reader window
 * and writes `document` as given.
 */
export async function saveReaderDocument(
  document: ReaderDocumentRecord,
  base: ReaderDocumentRecord | null = null,
): Promise<ReaderDocumentRecord> {
  const bridge = getDesktopReaderLibraryBridge();
  if (!bridge) return saveIndexedDbReaderDocument(document, base);
  await bridge.saveDocument(document);
  return document;
}

/**
 * Stores a book's reading position on its own, so listening does not rewrite
 * the book. `fallbackDocument` is saved whole when the desktop bridge predates
 * the progress channel.
 */
export async function saveReaderProgress(
  documentId: string,
  progress: ReaderProgress,
  fallbackDocument?: ReaderDocumentRecord,
): Promise<void> {
  const bridge = getDesktopReaderLibraryBridge();
  if (!bridge) return saveIndexedDbReaderProgress(documentId, progress);
  if (bridge.saveProgress) {
    await bridge.saveProgress(documentId, progress);
    return;
  }
  if (fallbackDocument) await bridge.saveDocument(fallbackDocument);
}

export async function deleteReaderDocument(id: string): Promise<void> {
  const bridge = getDesktopReaderLibraryBridge();
  if (!bridge) return deleteIndexedDbReaderDocument(id);
  await bridge.deleteDocument(id);
}

export async function getActiveReaderDocumentId(): Promise<string | null> {
  const bridge = getDesktopReaderLibraryBridge();
  if (!bridge) return getIndexedDbActiveReaderDocumentId();
  return bridge.getActiveDocumentId();
}

export async function setActiveReaderDocumentId(id: string): Promise<void> {
  const bridge = getDesktopReaderLibraryBridge();
  if (!bridge) return setIndexedDbActiveReaderDocumentId(id);
  await bridge.setActiveDocumentId(id);
}

export async function saveCachedReaderAudio(audio: CachedReaderAudio): Promise<void> {
  const bridge = getDesktopReaderLibraryBridge();
  if (!bridge) return saveIndexedDbCachedReaderAudio(audio);
  const cacheKey = createReaderAudioCacheKey(audio.documentId, audio.sectionId);
  await bridge.saveAudio({
    ...audio,
    cacheKey,
    byteLength: getCachedReaderAudioByteLength(audio.chunks),
  });
}

export async function getCachedReaderAudio(
  documentId: string,
  sectionId: string,
): Promise<CachedReaderAudio | null> {
  const bridge = getDesktopReaderLibraryBridge();
  if (!bridge) return getIndexedDbCachedReaderAudio(documentId, sectionId);
  return normalizeCachedReaderAudio(await bridge.getAudio(documentId, sectionId));
}

/**
 * The signature a section's complete cached audio was saved under, or null
 * when there is none, without loading the audio. An entry that predates the
 * metadata signature is read in full once.
 */
export async function getCachedReaderAudioSignature(
  documentId: string,
  sectionId: string,
): Promise<string | null> {
  const bridge = getDesktopReaderLibraryBridge();
  if (bridge) {
    if (bridge.getAudioSignature) return bridge.getAudioSignature(documentId, sectionId);
    const audio = normalizeCachedReaderAudio(await bridge.getAudio(documentId, sectionId));
    return audio?.synthesisComplete === true ? audio.signature : null;
  }
  const cacheKey = createReaderAudioCacheKey(documentId, sectionId);
  const metadata = await withStore(
    CHAPTER_AUDIO_META_STORE,
    "readonly",
    (store) => store.get(cacheKey),
  ) as ReaderAudioMetadata | undefined;
  if (!metadata) return null;
  if (metadata.signature !== undefined) return metadata.synthesisComplete === true ? metadata.signature : null;
  const audio = await getIndexedDbCachedReaderAudio(documentId, sectionId);
  return audio?.synthesisComplete === true ? audio.signature : null;
}

export async function deleteCachedReaderAudio(documentId: string, sectionId?: string): Promise<void> {
  const bridge = getDesktopReaderLibraryBridge();
  if (!bridge) return deleteIndexedDbCachedReaderAudio(documentId, sectionId);
  await bridge.deleteAudio(documentId, sectionId);
}

async function pruneCachedReaderAudio(protectedCacheKey: string): Promise<void> {
  const database = await openReaderLibrary();
  try {
    const transaction = database.transaction([CHAPTER_AUDIO_STORE, CHAPTER_AUDIO_META_STORE], "readwrite");
    const audioStore = transaction.objectStore(CHAPTER_AUDIO_STORE);
    const metadataStore = transaction.objectStore(CHAPTER_AUDIO_META_STORE);
    const entries = await requestResult(metadataStore.getAll()) as ReaderAudioMetadata[];
    entries.sort((a, b) => a.updatedAt - b.updatedAt);
    let totalBytes = entries.reduce((total, entry) => total + entry.byteLength, 0);
    let totalEntries = entries.length;
    for (const entry of entries) {
      if (
        (totalBytes <= MAX_READER_AUDIO_CACHE_BYTES && totalEntries <= MAX_READER_AUDIO_CACHE_ENTRIES)
        || entry.cacheKey === protectedCacheKey
      ) continue;
      audioStore.delete(entry.cacheKey);
      metadataStore.delete(entry.cacheKey);
      totalBytes -= entry.byteLength;
      totalEntries -= 1;
    }
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function clearReaderLibraryForTests(): Promise<void> {
  // The legacy import runs once per renderer, so its latch and marker are part
  // of the persistent state a test needs reset alongside the database itself.
  legacyReaderImport = null;
  try {
    localStorage.removeItem(LEGACY_IMPORT_STORAGE_KEY);
  } catch { /* localStorage unavailable */ }
  if (!isIndexedDbSupported()) return;
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("Failed to clear Reader library."));
    request.onblocked = () => reject(new Error("Reader library deletion was blocked."));
  });
}
