import { existsSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 1;
const ACTIVE_DOCUMENT_KEY = "active-document-id";
const MAX_DOCUMENT_TEXT_CHARS = 1_500_000;
const MAX_DOCUMENT_JSON_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_AUDIO_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_CACHE_BYTES = 512 * 1024 * 1024;
const MAX_AUDIO_CACHE_ENTRIES = 96;
const MAX_AUDIO_CHUNKS = 16_384;
const MAX_AUDIO_CHUNK_BYTES = 16 * 1024 * 1024;
/** The WAL file is truncated back to this size after a checkpoint. */
const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
/** Free pages returned to the OS per vacuum pass, so one delete cannot stall the worker. */
const INCREMENTAL_VACUUM_PAGES = 8_192;
/** Deleted ids are remembered this long so a late debounced save cannot resurrect them. */
const DELETED_DOCUMENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface ReaderDocumentRecord {
  id: string;
  title: string;
  text: string;
  updatedAt: number;
  lastOpenedAt: number;
  [key: string]: unknown;
}

interface ReaderAudioChunk {
  audio: ArrayBuffer;
  samplingRate: number;
  text: string;
  index: number;
  total: number;
  textStart?: number;
  textEnd?: number;
  pauseAfterSec?: number;
  pauseKind?: "none" | "comma" | "sentence" | "paragraph";
}

interface CachedReaderAudio {
  cacheKey: string;
  documentId: string;
  chapterId: string;
  sectionId: string;
  signature: string;
  chunks: ReaderAudioChunk[];
  byteLength: number;
  currentTime: number;
  playbackRate: number;
  totalDuration: number;
  synthesisComplete?: boolean;
  updatedAt: number;
}

interface DocumentRow {
  record_json: string;
  last_opened_at: number;
  progress_json: string | null;
}

interface SettingRow {
  value: string;
}

interface AudioRow {
  record_json: string;
}

interface AudioChunkRow {
  metadata_json: string;
  audio: Uint8Array;
}

export interface ReaderAudioUsage {
  entries: number;
  bytes: number;
}

interface AudioPruneRow {
  cache_key: string;
  byte_length: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, label: string, maxLength = 2_048): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new TypeError(`${label} must be a non-empty string of at most ${maxLength} characters.`);
  }
  return value;
}

function finiteNumber(value: unknown, label: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
    throw new TypeError(`${label} must be a finite number greater than or equal to ${minimum}.`);
  }
  return value;
}

function optionalFiniteNumber(value: unknown, label: string): number | undefined {
  return value === undefined ? undefined : finiteNumber(value, label);
}

/** A timestamp may lead the clock only by the renderer's monotonic bumps. */
const MAX_PROGRESS_FUTURE_MS = 2_000;

/**
 * A timestamp from the far future would win every later comparison and make
 * each real write look stale, so a clock that ran ahead is pulled back to just
 * ahead of now.
 */
function clampTimestamp(value: number, now = Date.now()): number {
  return Math.min(value, now + MAX_PROGRESS_FUTURE_MS);
}

/** Checks the cheap fields and clamps timestamps; never serialises the record. */
function validateDocument(value: unknown): {
  record: ReaderDocumentRecord;
  snapshotUpdatedAt: number;
  now: number;
} {
  if (!isRecord(value)) throw new TypeError("Reader document must be an object.");
  const source = value as ReaderDocumentRecord;
  requiredString(source.id, "Reader document id", 512);
  requiredString(source.title, "Reader document title", 160);
  if (typeof source.text !== "string" || source.text.length > MAX_DOCUMENT_TEXT_CHARS) {
    throw new TypeError(`Reader document text must be at most ${MAX_DOCUMENT_TEXT_CHARS} characters.`);
  }
  const now = Date.now();
  const updatedAt = clampTimestamp(finiteNumber(source.updatedAt, "Reader document updatedAt"), now);
  finiteNumber(source.lastOpenedAt, "Reader document lastOpenedAt");
  const record: ReaderDocumentRecord = { ...source, updatedAt };
  let progressUpdatedAt = updatedAt;
  if (isRecord(source.progress)) {
    progressUpdatedAt = clampTimestamp(
      finiteNumber(source.progress.updatedAt, "Reader document progress updatedAt"),
      now,
    );
    record.progress = { ...source.progress, updatedAt: progressUpdatedAt };
  }
  return { record, snapshotUpdatedAt: Math.max(updatedAt, progressUpdatedAt), now };
}

function parseDocument(value: unknown): {
  record: ReaderDocumentRecord;
  json: string;
  snapshotUpdatedAt: number;
  now: number;
} {
  const { record, snapshotUpdatedAt, now } = validateDocument(value);
  const json = JSON.stringify(record);
  if (Buffer.byteLength(json, "utf8") > MAX_DOCUMENT_JSON_BYTES) {
    throw new TypeError("Reader document exceeds the SQLite record size limit.");
  }
  return { record, json, snapshotUpdatedAt, now };
}

function toAudioBytes(value: unknown, label: string): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError(`${label} must be binary audio data.`);
}

function parseAudioChunk(value: unknown, order: number): {
  chunk: ReaderAudioChunk;
  bytes: Uint8Array;
  metadataJson: string;
} {
  if (!isRecord(value)) throw new TypeError(`Reader audio chunk ${order} must be an object.`);
  const sourceBytes = toAudioBytes(value.audio, `Reader audio chunk ${order}`);
  if (sourceBytes.byteLength > MAX_AUDIO_CHUNK_BYTES) {
    throw new TypeError(`Reader audio chunk ${order} exceeds the per-chunk SQLite size limit.`);
  }
  const audio = (
    sourceBytes.buffer instanceof ArrayBuffer
    && sourceBytes.byteOffset === 0
    && sourceBytes.byteLength === sourceBytes.buffer.byteLength
  )
    ? sourceBytes.buffer
    : sourceBytes.slice().buffer;
  const bytes = new Uint8Array(audio);
  const pauseKind = value.pauseKind;
  if (
    pauseKind !== undefined
    && pauseKind !== "none"
    && pauseKind !== "comma"
    && pauseKind !== "sentence"
    && pauseKind !== "paragraph"
  ) {
    throw new TypeError(`Reader audio chunk ${order} has an invalid pause kind.`);
  }
  const chunk: ReaderAudioChunk = {
    audio,
    samplingRate: finiteNumber(value.samplingRate, `Reader audio chunk ${order} samplingRate`, 1),
    text: typeof value.text === "string" ? value.text : "",
    index: finiteNumber(value.index, `Reader audio chunk ${order} index`),
    total: finiteNumber(value.total, `Reader audio chunk ${order} total`, 1),
    textStart: optionalFiniteNumber(value.textStart, `Reader audio chunk ${order} textStart`),
    textEnd: optionalFiniteNumber(value.textEnd, `Reader audio chunk ${order} textEnd`),
    pauseAfterSec: optionalFiniteNumber(value.pauseAfterSec, `Reader audio chunk ${order} pauseAfterSec`),
    pauseKind,
  };
  const { audio: _audio, ...metadata } = chunk;
  void _audio;
  return { chunk, bytes, metadataJson: JSON.stringify(metadata) };
}

function parseCachedAudio(value: unknown): {
  audio: CachedReaderAudio;
  chunks: Array<{ chunk: ReaderAudioChunk; bytes: Uint8Array; metadataJson: string }>;
  metadataJson: string;
  now: number;
} {
  if (!isRecord(value)) throw new TypeError("Cached Reader audio must be an object.");
  if (!Array.isArray(value.chunks) || value.chunks.length > MAX_AUDIO_CHUNKS) {
    throw new TypeError(`Cached Reader audio must contain at most ${MAX_AUDIO_CHUNKS} chunks.`);
  }
  const chunks = value.chunks.map(parseAudioChunk);
  const byteLength = chunks.reduce((total, entry) => total + entry.bytes.byteLength, 0);
  if (byteLength > MAX_AUDIO_ENTRY_BYTES) {
    throw new TypeError("Cached Reader audio exceeds the per-entry SQLite size limit.");
  }
  const documentId = requiredString(value.documentId, "Reader audio documentId", 512);
  const sectionId = requiredString(value.sectionId, "Reader audio sectionId", 512);
  const cacheKey = requiredString(value.cacheKey, "Reader audio cacheKey", 2_048);
  if (cacheKey !== JSON.stringify([documentId, sectionId])) {
    throw new TypeError("Reader audio cacheKey does not match its document and section.");
  }
  const now = Date.now();
  const audio: CachedReaderAudio = {
    cacheKey,
    documentId,
    chapterId: requiredString(value.chapterId, "Reader audio chapterId", 512),
    sectionId,
    signature: requiredString(value.signature, "Reader audio signature", 2_048),
    chunks: chunks.map((entry) => entry.chunk),
    byteLength,
    currentTime: finiteNumber(value.currentTime, "Reader audio currentTime"),
    playbackRate: finiteNumber(value.playbackRate, "Reader audio playbackRate", 0.01),
    totalDuration: finiteNumber(value.totalDuration, "Reader audio totalDuration"),
    synthesisComplete: value.synthesisComplete === true,
    updatedAt: clampTimestamp(finiteNumber(value.updatedAt, "Reader audio updatedAt"), now),
  };
  const { chunks: _chunks, ...metadata } = audio;
  void _chunks;
  const metadataJson = JSON.stringify(metadata);
  const metadataBytes = chunks.reduce(
    (total, entry) => total + Buffer.byteLength(entry.metadataJson, "utf8"),
    Buffer.byteLength(metadataJson, "utf8"),
  );
  if (metadataBytes > MAX_AUDIO_METADATA_BYTES) {
    throw new TypeError("Cached Reader audio metadata exceeds the SQLite record size limit.");
  }
  return { audio, chunks, metadataJson, now };
}

function optionalId(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  return requiredString(value, label, 512);
}

/**
 * Keeps only the known progress fields, so the row cannot grow with whatever a
 * caller attaches. A timestamp from the far future would win every later
 * comparison and block real writes, so it is clamped to just ahead of now.
 */
function parseProgress(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError("Reader progress must be an object.");
  return {
    positionSec: finiteNumber(value.positionSec, "Reader progress positionSec"),
    totalDurationSec: finiteNumber(value.totalDurationSec, "Reader progress totalDurationSec"),
    textOffset: finiteNumber(value.textOffset, "Reader progress textOffset"),
    chapterId: optionalId(value.chapterId, "Reader progress chapterId"),
    sectionId: optionalId(value.sectionId, "Reader progress sectionId"),
    percent: finiteNumber(value.percent, "Reader progress percent"),
    updatedAt: clampTimestamp(finiteNumber(value.updatedAt, "Reader progress updatedAt")),
  };
}

/**
 * The progress row is written far more often than the book, so it can be
 * newer than the progress inside the document record. The newer one wins.
 */
function mergeProgress(record: ReaderDocumentRecord, progressJson: string | null): ReaderDocumentRecord {
  if (progressJson === null) return record;
  try {
    const progress = parseProgress(JSON.parse(progressJson));
    const stored = isRecord(record.progress) ? record.progress.updatedAt : undefined;
    if (typeof stored === "number" && stored >= (progress.updatedAt as number)) return record;
    return { ...record, progress };
  } catch {
    return record;
  }
}

function decodeDocument(row: DocumentRow): ReaderDocumentRecord | null {
  try {
    // Stored rows were validated and size-checked on write, so reading only
    // parses them; re-serialising every book on each list would be wasted work.
    return mergeProgress({
      ...validateDocument(JSON.parse(row.record_json)).record,
      lastOpenedAt: row.last_opened_at,
    }, row.progress_json);
  } catch {
    return null;
  }
}

function decodeCachedAudio(audioRow: AudioRow, chunkRows: AudioChunkRow[]): CachedReaderAudio | null {
  try {
    const metadata = JSON.parse(audioRow.record_json) as Omit<CachedReaderAudio, "chunks">;
    const chunks = chunkRows.map((row) => {
      const chunkMetadata = JSON.parse(row.metadata_json) as Omit<ReaderAudioChunk, "audio">;
      return {
        ...chunkMetadata,
        // A typed-array copy is a memcpy and yields an exact-length buffer.
        audio: new Uint8Array(row.audio).buffer,
      };
    });
    return parseCachedAudio({ ...metadata, chunks }).audio;
  } catch {
    return null;
  }
}

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** True for the failures that mean the file itself is damaged, not that it is busy or newer. */
function isCorruptionError(cause: unknown): boolean {
  if (!isRecord(cause) && !(cause instanceof Error)) return false;
  const errcode = (cause as { errcode?: unknown }).errcode;
  if (typeof errcode === "number" && [SQLITE_CORRUPT, SQLITE_NOTADB].includes(errcode & 0xff)) return true;
  const message = cause instanceof Error ? cause.message : String((cause as { message?: unknown }).message);
  return /SQLITE_CORRUPT|SQLITE_NOTADB|not a database|malformed|corrupt/i.test(message);
}

/**
 * Renames an unreadable database, and its WAL and shared-memory files, out of
 * the way so a fresh one can be created. The sidecars go first: a stale WAL left
 * beside a new main file could be replayed into it.
 */
function moveCorruptDatabaseAside(databasePath: string): string {
  const { dir, name, ext } = path.parse(databasePath);
  const target = path.join(dir, `${name}.corrupt-${Date.now()}${ext}`);
  for (const suffix of ["-wal", "-shm"]) {
    if (!existsSync(databasePath + suffix)) continue;
    try {
      renameSync(databasePath + suffix, target + suffix);
    } catch {
      rmSync(databasePath + suffix, { force: true });
    }
  }
  if (existsSync(databasePath)) renameSync(databasePath, target);
  return target;
}

/**
 * Local Reader persistence for Electron.
 *
 * `PRAGMA user_version` records the schema created for this local database.
 */
export class ReaderLibraryDatabase {
  #database!: DatabaseSync;
  #closed = false;

  constructor(databasePath: string) {
    try {
      this.#open(databasePath);
    } catch (cause) {
      if (!isCorruptionError(cause)) throw cause;
      // An unreadable library would otherwise fail every Reader call for good.
      // Keep the damaged file for recovery and start over with an empty one.
      const aside = moveCorruptDatabaseAside(databasePath);
      console.warn(`Reader library database is damaged; moved it to ${aside} and starting a new one.`);
      this.#open(databasePath);
    }
  }

  #open(databasePath: string): void {
    const database = new DatabaseSync(databasePath);
    this.#database = database;
    this.#closed = false;
    try {
      database.exec("PRAGMA foreign_keys = ON");
      database.exec("PRAGMA busy_timeout = 5000");
      // Only takes effect while the database has no tables, so it applies to new
      // libraries; an older one keeps its mode and the vacuum below is a no-op.
      database.exec("PRAGMA auto_vacuum = INCREMENTAL");
      database.exec("PRAGMA journal_mode = WAL");
      database.exec("PRAGMA synchronous = NORMAL");
      database.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES}`);
      this.#initializeSchema();
    } catch (cause) {
      this.#closed = true;
      database.close();
      throw cause;
    }
  }

  #initializeSchema(): void {
    this.#transaction(() => {
      const row = this.#database.prepare("PRAGMA user_version").get() as { user_version: number };
      if (row.user_version > SCHEMA_VERSION) {
        throw new Error(
          `Reader library schema ${row.user_version} is newer than supported schema ${SCHEMA_VERSION}.`,
        );
      }
      // Created on every open rather than behind user_version: older builds
      // that open this database ignore the table, so downgrades keep working.
      this.#database.exec(`
        CREATE TABLE IF NOT EXISTS document_progress (
          document_id TEXT PRIMARY KEY,
          progress_json TEXT NOT NULL,
          updated_at REAL NOT NULL
        ) STRICT;

        -- Ids of deleted books, so a debounced save that lands after the delete
        -- cannot bring the book back. Ids are random, so they are never reused.
        CREATE TABLE IF NOT EXISTS deleted_documents (
          id TEXT PRIMARY KEY,
          deleted_at REAL NOT NULL
        ) STRICT;
        DELETE FROM deleted_documents WHERE deleted_at < ${Date.now() - DELETED_DOCUMENT_RETENTION_MS};
      `);
      if (row.user_version === 0) {
        this.#database.exec(`
          CREATE TABLE documents (
            id TEXT PRIMARY KEY,
            record_json TEXT NOT NULL,
            last_opened_at REAL NOT NULL,
            updated_at REAL NOT NULL
          ) STRICT;
          CREATE INDEX documents_recency_idx
            ON documents(last_opened_at DESC, updated_at DESC);

          CREATE TABLE settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          ) STRICT;

          CREATE TABLE reader_audio (
            cache_key TEXT PRIMARY KEY,
            document_id TEXT NOT NULL,
            section_id TEXT NOT NULL,
            byte_length INTEGER NOT NULL,
            updated_at REAL NOT NULL,
            record_json TEXT NOT NULL
          ) STRICT;
          CREATE INDEX reader_audio_document_idx
            ON reader_audio(document_id);
          CREATE INDEX reader_audio_lru_idx
            ON reader_audio(updated_at ASC);

          CREATE TABLE reader_audio_chunks (
            cache_key TEXT NOT NULL REFERENCES reader_audio(cache_key) ON DELETE CASCADE,
            chunk_order INTEGER NOT NULL,
            metadata_json TEXT NOT NULL,
            audio BLOB NOT NULL,
            PRIMARY KEY (cache_key, chunk_order)
          ) STRICT;

          PRAGMA user_version = 1;
        `);
      }
      // Eviction order. Like document_progress this is added on every open
      // instead of behind user_version, so older builds keep opening the file;
      // rows they write fall back to the default and are evicted first.
      const columns = this.#database.prepare("PRAGMA table_info(reader_audio)").all() as Array<{ name: string }>;
      if (!columns.some((column) => column.name === "last_accessed_at")) {
        this.#database.exec(`
          ALTER TABLE reader_audio ADD COLUMN last_accessed_at REAL NOT NULL DEFAULT 0;
          UPDATE reader_audio SET last_accessed_at = updated_at;
        `);
      }
      this.#database.exec(`
        CREATE INDEX IF NOT EXISTS reader_audio_access_idx
          ON reader_audio(last_accessed_at ASC, updated_at ASC)
      `);
    });
  }

  #transaction<T>(operation: () => T, mode: "DEFERRED" | "IMMEDIATE" = "IMMEDIATE"): T {
    this.#database.exec(`BEGIN ${mode}`);
    try {
      const result = operation();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      // A failed COMMIT may have rolled back already, so the rollback is
      // best-effort: never let it mask the error that broke the transaction.
      try {
        this.#database.exec("ROLLBACK");
      } catch {
        // No transaction is active.
      }
      throw error;
    }
  }

  listDocuments(): ReaderDocumentRecord[] {
    const rows = this.#database.prepare(`
      SELECT d.record_json, d.last_opened_at, p.progress_json
      FROM documents d
      LEFT JOIN document_progress p ON p.document_id = d.id
      ORDER BY d.last_opened_at DESC, d.updated_at DESC
    `).all() as unknown as DocumentRow[];
    return rows
      .map(decodeDocument)
      .filter((record): record is ReaderDocumentRecord => record !== null);
  }

  getDocument(idValue: unknown): ReaderDocumentRecord | null {
    const id = requiredString(idValue, "Reader document id", 512);
    const row = this.#database.prepare(`
      SELECT d.record_json, d.last_opened_at, p.progress_json
      FROM documents d
      LEFT JOIN document_progress p ON p.document_id = d.id
      WHERE d.id = ?
    `).get(id) as DocumentRow | undefined;
    return row ? decodeDocument(row) : null;
  }

  /**
   * Stores a book's reading position on its own. Listening writes this every
   * few seconds, so it must not rewrite the book. Writes for a book that no
   * longer exists are dropped, and an older position never replaces a newer one.
   */
  saveProgress(documentIdValue: unknown, progressValue: unknown): void {
    const id = requiredString(documentIdValue, "Reader document id", 512);
    const progress = parseProgress(progressValue);
    this.#database.prepare(`
      INSERT INTO document_progress(document_id, progress_json, updated_at)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM documents WHERE id = ?)
      ON CONFLICT(document_id) DO UPDATE SET
        progress_json = excluded.progress_json,
        updated_at = excluded.updated_at
      WHERE excluded.updated_at >= document_progress.updated_at
    `).run(id, JSON.stringify(progress), progress.updatedAt as number, id);
  }

  saveDocument(value: unknown): void {
    const { record, json, snapshotUpdatedAt, now } = parseDocument(value);
    // A stored timestamp from before timestamps were clamped could still lead
    // the clock; capping it here, against the same clock reading the write was
    // clamped with, keeps such a row from rejecting every write.
    const cap = now + MAX_PROGRESS_FUTURE_MS;
    const storedProgressUpdatedAt = `COALESCE(
      CASE
        WHEN json_valid(documents.record_json)
        THEN CAST(json_extract(documents.record_json, '$.progress.updatedAt') AS REAL)
      END,
      documents.updated_at
    )`;
    this.#database.prepare(`
      INSERT INTO documents(id, record_json, last_opened_at, updated_at)
      SELECT ?1, ?2, ?3, ?4
      WHERE NOT EXISTS (SELECT 1 FROM deleted_documents WHERE id = ?1)
      ON CONFLICT(id) DO UPDATE SET
        record_json = CASE
          -- Equal timestamps are the same logical snapshot, so the last write
          -- wins, matching saveAudio and the IndexedDB backend the web Reader
          -- uses. Only stale snapshots keep the stored record.
          WHEN excluded.updated_at >= MAX(
            MIN(documents.updated_at, ?5),
            MIN(${storedProgressUpdatedAt}, ?5)
          )
          THEN excluded.record_json
          ELSE documents.record_json
        END,
        last_opened_at = MAX(documents.last_opened_at, excluded.last_opened_at),
        updated_at = MAX(
          MIN(documents.updated_at, ?5),
          MIN(${storedProgressUpdatedAt}, ?5),
          excluded.updated_at
        )
    `).run(record.id, json, record.lastOpenedAt, snapshotUpdatedAt, cap);
  }

  deleteDocument(idValue: unknown): void {
    const id = requiredString(idValue, "Reader document id", 512);
    this.#transaction(() => {
      this.#database.prepare("DELETE FROM reader_audio WHERE document_id = ?").run(id);
      this.#database.prepare("DELETE FROM document_progress WHERE document_id = ?").run(id);
      this.#database.prepare("DELETE FROM documents WHERE id = ?").run(id);
      this.#database.prepare("DELETE FROM settings WHERE key = ? AND value = ?").run(ACTIVE_DOCUMENT_KEY, id);
      const now = Date.now();
      this.#database
        .prepare("INSERT OR REPLACE INTO deleted_documents(id, deleted_at) VALUES (?, ?)")
        .run(id, now);
      this.#database
        .prepare("DELETE FROM deleted_documents WHERE deleted_at < ?")
        .run(now - DELETED_DOCUMENT_RETENTION_MS);
    });
    this.#reclaimFreePages();
  }

  getActiveDocumentId(): string | null {
    const row = this.#database
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(ACTIVE_DOCUMENT_KEY) as SettingRow | undefined;
    return row?.value ?? null;
  }

  /** Ignored for a book that does not exist, so a late call cannot point at a deleted one. */
  setActiveDocumentId(idValue: unknown): void {
    const id = requiredString(idValue, "Active Reader document id", 512);
    this.#database.prepare(`
      INSERT INTO settings(key, value)
      SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM documents WHERE id = ?2)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(ACTIVE_DOCUMENT_KEY, id);
  }

  /** Dropped when the document is gone: a late write must not orphan audio rows. */
  saveAudio(value: unknown): void {
    const parsed = parseCachedAudio(value);
    const pruned = this.#transaction(() => {
      const document = this.#database
        .prepare("SELECT 1 AS present FROM documents WHERE id = ?")
        .get(parsed.audio.documentId);
      if (!document) return 0;
      const existing = this.#database
        .prepare("SELECT updated_at FROM reader_audio WHERE cache_key = ?")
        .get(parsed.audio.cacheKey) as { updated_at: number } | undefined;
      // A final section flush can race an older debounced write. Timestamps are
      // monotonic at the caller, so never let the stale snapshot win the race.
      // Equal timestamps: last write wins, matching the IndexedDB backend.
      if (existing && clampTimestamp(existing.updated_at, parsed.now) > parsed.audio.updatedAt) return 0;
      this.#database.prepare("DELETE FROM reader_audio WHERE cache_key = ?").run(parsed.audio.cacheKey);
      this.#database.prepare(`
        INSERT INTO reader_audio(
          cache_key, document_id, section_id, byte_length, updated_at, record_json, last_accessed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        parsed.audio.cacheKey,
        parsed.audio.documentId,
        parsed.audio.sectionId,
        parsed.audio.byteLength,
        parsed.audio.updatedAt,
        parsed.metadataJson,
        Date.now(),
      );
      const insertChunk = this.#database.prepare(`
        INSERT INTO reader_audio_chunks(cache_key, chunk_order, metadata_json, audio)
        VALUES (?, ?, ?, ?)
      `);
      parsed.chunks.forEach(({ bytes, metadataJson }, order) => {
        insertChunk.run(parsed.audio.cacheKey, order, metadataJson, bytes);
      });
      return this.#pruneAudio(parsed.audio.cacheKey);
    });
    if (pruned > 0) this.#reclaimFreePages();
  }

  getAudio(documentIdValue: unknown, sectionIdValue: unknown): CachedReaderAudio | null {
    const documentId = requiredString(documentIdValue, "Reader audio documentId", 512);
    const sectionId = requiredString(sectionIdValue, "Reader audio sectionId", 512);
    const audio = this.#transaction(() => {
      const audioRow = this.#database.prepare(`
        SELECT record_json
        FROM reader_audio
        WHERE document_id = ? AND section_id = ?
      `).get(documentId, sectionId) as AudioRow | undefined;
      if (!audioRow) return null;
      const cacheKey = JSON.stringify([documentId, sectionId]);
      const chunkRows = this.#database.prepare(`
        SELECT metadata_json, audio
        FROM reader_audio_chunks
        WHERE cache_key = ?
        ORDER BY chunk_order ASC
      `).all(cacheKey) as unknown as AudioChunkRow[];
      return decodeCachedAudio(audioRow, chunkRows);
    }, "DEFERRED");
    if (audio) {
      // Eviction follows use, not writes, and this leaves updated_at alone: that
      // column orders saves, and bumping it would make a newer save look stale.
      try {
        this.#database
          .prepare("UPDATE reader_audio SET last_accessed_at = ? WHERE cache_key = ?")
          .run(Date.now(), audio.cacheKey);
      } catch {
        // A lost recency bump only makes eviction slightly less accurate.
      }
    }
    return audio;
  }

  /**
   * The signature a section's cached audio was saved under, or null without
   * an entry. Reads only the entry's header, never its PCM, so callers can ask
   * whether audio is already cached without streaming it.
   */
  getAudioSignature(documentIdValue: unknown, sectionIdValue: unknown): string | null {
    const documentId = requiredString(documentIdValue, "Reader audio documentId", 512);
    const sectionId = requiredString(sectionIdValue, "Reader audio sectionId", 512);
    const row = this.#database.prepare(`
      SELECT record_json
      FROM reader_audio
      WHERE document_id = ? AND section_id = ?
    `).get(documentId, sectionId) as AudioRow | undefined;
    if (!row) return null;
    try {
      const { signature, synthesisComplete } = JSON.parse(row.record_json) as {
        signature?: unknown;
        synthesisComplete?: unknown;
      };
      // A partial section is not audio worth skipping a render for.
      return typeof signature === "string" && synthesisComplete === true ? signature : null;
    } catch {
      return null;
    }
  }

  deleteAudio(documentIdValue: unknown, sectionIdValue?: unknown): void {
    const documentId = requiredString(documentIdValue, "Reader audio documentId", 512);
    if (sectionIdValue === undefined) {
      this.#database.prepare("DELETE FROM reader_audio WHERE document_id = ?").run(documentId);
    } else {
      const sectionId = requiredString(sectionIdValue, "Reader audio sectionId", 512);
      this.#database
        .prepare("DELETE FROM reader_audio WHERE document_id = ? AND section_id = ?")
        .run(documentId, sectionId);
    }
    this.#reclaimFreePages();
  }

  /** How much Reader audio is cached, for the Settings storage screen. */
  getAudioUsage(): ReaderAudioUsage {
    const row = this.#database.prepare(`
      SELECT COUNT(*) AS entries, COALESCE(SUM(byte_length), 0) AS bytes
      FROM reader_audio
    `).get() as { entries: number; bytes: number };
    return { entries: Number(row.entries), bytes: Number(row.bytes) };
  }

  /**
   * Drops every cached section of every book; the audio is regenerated on
   * demand. Deleted pages stay in the file until a VACUUM, and in WAL mode the
   * VACUUM itself lands in the -wal file, so without both steps clearing would
   * free nothing on disk.
   */
  clearAudio(): void {
    this.#database.prepare("DELETE FROM reader_audio").run();
    this.#database.exec("VACUUM");
    this.#database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** Evicts the least recently used entries and returns how many were removed. */
  #pruneAudio(protectedCacheKey: string): number {
    const entries = this.#database.prepare(`
      SELECT cache_key, byte_length
      FROM reader_audio
      ORDER BY last_accessed_at ASC, updated_at ASC
    `).all() as unknown as AudioPruneRow[];
    let totalBytes = entries.reduce((total, entry) => total + entry.byte_length, 0);
    let totalEntries = entries.length;
    let pruned = 0;
    const deleteAudio = this.#database.prepare("DELETE FROM reader_audio WHERE cache_key = ?");
    for (const entry of entries) {
      if (totalBytes <= MAX_AUDIO_CACHE_BYTES && totalEntries <= MAX_AUDIO_CACHE_ENTRIES) break;
      if (entry.cache_key === protectedCacheKey) continue;
      deleteAudio.run(entry.cache_key);
      totalBytes -= entry.byte_length;
      totalEntries -= 1;
      pruned += 1;
    }
    return pruned;
  }

  /**
   * Hands a bounded number of freed pages back to the file. A no-op for a
   * database created before incremental auto-vacuum; never a full VACUUM, which
   * would rewrite the whole library.
   */
  #reclaimFreePages(): void {
    try {
      this.#database.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`);
    } catch {
      // Reclaiming space is an optimisation; the delete that preceded it stands.
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close();
  }
}
