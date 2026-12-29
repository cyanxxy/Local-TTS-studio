import { requestResult, transactionDone } from "./indexedDb";
import type { ReaderLibraryBridge } from "../electron";
import { normalizeDocumentRecords, type ReaderDocumentRecord, type ReaderProgress } from "./readerDocument";

const LEGACY_IMPORT_STORAGE_KEY = "open-tts-reader-import-v1";
const PROGRESS_KEY_PREFIX = "progress:";
const imports = new WeakMap<ReaderLibraryBridge, Promise<void>>();

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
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

// Open the existing version without a schema upgrade. Abort creation on a
// new installation so an empty legacy database is never left behind.
function openLegacyLibrary(): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("open-tts-reader-library");
    request.onupgradeneeded = () => {
      request.transaction?.abort();
      resolve(null);
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function readLegacyLibrary() {
  const db = await openLegacyLibrary();
  if (!db) return { records: [], activeId: null };
  try {
    const hasSettings = db.objectStoreNames.contains("settings");
    const tx = db.transaction(hasSettings ? ["documents", "settings"] : ["documents"], "readonly");
    const [records, settings] = await Promise.all([
      requestResult<unknown[]>(tx.objectStore("documents").getAll()),
      hasSettings ? requestResult<Array<{ key: string; value: string }>>(tx.objectStore("settings").getAll()) : [],
      transactionDone(tx),
    ]);
    const values = new Map(settings.map(({ key, value }) => [key, value]));
    return {
      records: records.map((record) => {
        const id = (record as { id?: string } | null)?.id;
        return mergeStoredProgress(record, parseStoredProgress(values.get(PROGRESS_KEY_PREFIX + id)));
      }),
      activeId: values.get("active-document-id"),
    };
  } finally {
    db.close();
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
 * Only documents and progress migrate. The Reader regenerates cached audio.
 */
async function importLegacyReaderDocuments(bridge: ReaderLibraryBridge): Promise<void> {
  const { records, activeId: legacyActiveId } = await readLegacyLibrary();
  const documents = normalizeDocumentRecords(records);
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

// All readers in a window await the same attempt. An interrupted or failed
// copy leaves the marker unset so the next launch tries again.
export function importLegacyReaderLibrary(
  bridge: ReaderLibraryBridge,
): Promise<void> {
  if (typeof indexedDB === "undefined" || hasImportedLegacyReaderLibrary()) return Promise.resolve();
  let pending = imports.get(bridge);
  if (!pending) {
    pending = importLegacyReaderDocuments(bridge).then(markLegacyReaderLibraryImported, () => undefined);
    imports.set(bridge, pending);
  }
  return pending;
}
