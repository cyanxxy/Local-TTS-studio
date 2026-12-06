// @vitest-environment node

import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReaderLibraryDatabase } from "./readerLibraryDatabase";

interface TestDocument {
  id: string;
  title: string;
  text: string;
  updatedAt: number;
  lastOpenedAt: number;
}

function createDocument(id: string, now: number): TestDocument {
  return {
    id,
    title: `Document ${id}`,
    text: `Text for ${id}`,
    updatedAt: now,
    lastOpenedAt: now,
  };
}

function createAudio(documentId: string, sectionId: string, updatedAt: number) {
  const samples = new Float32Array([updatedAt / 10, -0.25]);
  return {
    cacheKey: JSON.stringify([documentId, sectionId]),
    documentId,
    chapterId: "chapter-1",
    sectionId,
    signature: `signature-${updatedAt}`,
    chunks: [{
      audio: samples.buffer,
      samplingRate: 24_000,
      text: "Spoken text.",
      index: 0,
      total: 1,
      textStart: 0,
      textEnd: 12,
      pauseAfterSec: 0.2,
      pauseKind: "sentence" as const,
    }],
    byteLength: samples.byteLength,
    currentTime: 0.5,
    playbackRate: 1.25,
    totalDuration: 1,
    updatedAt,
  };
}

describe("ReaderLibraryDatabase", () => {
  let directory: string;
  let database: ReaderLibraryDatabase;
  const databasePath = () => path.join(directory, "reader-library.sqlite3");

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "open-tts-reader-library-"));
    database = new ReaderLibraryDatabase(path.join(directory, "reader-library.sqlite3"));
  });

  afterEach(async () => {
    database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("persists sorted documents and active state", () => {
    database.saveDocument(createDocument("older", 100));
    database.saveDocument(createDocument("newer", 200));
    database.setActiveDocumentId("older");

    expect(database.listDocuments().map((document) => document.id)).toEqual(["newer", "older"]);
    expect(database.getDocument("older")?.text).toBe("Text for older");
    expect(database.getActiveDocumentId()).toBe("older");
  });

  it("does not let stale document writes overwrite a newer snapshot", () => {
    database.saveDocument({ ...createDocument("ordered", 200), text: "Newest text" });
    database.saveDocument({ ...createDocument("ordered", 100), text: "Stale text" });

    expect(database.getDocument("ordered")?.text).toBe("Newest text");
  });

  it("lets an equal-timestamp document write win, matching the IndexedDB backend", () => {
    database.saveDocument({ ...createDocument("ordered", 200), text: "First text" });
    database.saveDocument({ ...createDocument("ordered", 200), text: "Equal-timestamp text" });

    expect(database.getDocument("ordered")?.text).toBe("Equal-timestamp text");
  });

  it("orders whole-document snapshots by progress updates and merges open recency", () => {
    const document = createDocument("progress", 100);
    database.saveDocument({
      ...document,
      progress: { textOffset: 20, updatedAt: 300 },
    });
    database.close();
    const raw = new DatabaseSync(path.join(directory, "reader-library.sqlite3"));
    raw.prepare("UPDATE documents SET updated_at = ? WHERE id = ?").run(100, document.id);
    raw.close();
    database = new ReaderLibraryDatabase(path.join(directory, "reader-library.sqlite3"));
    database.saveDocument({
      ...document,
      lastOpenedAt: 400,
      progress: { textOffset: 5, updatedAt: 200 },
    });

    expect(database.getDocument("progress")).toMatchObject({
      lastOpenedAt: 400,
      progress: { textOffset: 20, updatedAt: 300 },
    });
  });

  describe("audio signatures", () => {
    it("reads the signature of complete cached audio without its PCM", () => {
      database.saveDocument(createDocument("doc", 100));
      database.saveAudio({ ...createAudio("doc", "section-1", 100), synthesisComplete: true });
      database.saveAudio(createAudio("doc", "section-2", 100));

      expect(database.getAudioSignature("doc", "section-1")).toBe("signature-100");
      // A partial section, or none at all, has nothing worth skipping a render for.
      expect(database.getAudioSignature("doc", "section-2")).toBeNull();
      expect(database.getAudioSignature("doc", "missing")).toBeNull();
    });
  });

  describe("reading progress", () => {
    const progress = (updatedAt: number, textOffset = 10) => ({
      positionSec: 4,
      totalDurationSec: 60,
      textOffset,
      chapterId: null,
      sectionId: null,
      percent: 0.1,
      updatedAt,
    });

    it("stores a position without rewriting the book and merges it on read", () => {
      database.saveDocument({ ...createDocument("book", 100), progress: progress(100, 1) });
      const recordBefore = JSON.stringify(database.getDocument("book"));
      database.saveProgress("book", progress(500, 42));

      expect(database.getDocument("book")?.progress).toMatchObject({ textOffset: 42, updatedAt: 500 });
      expect(database.listDocuments()[0]?.progress).toMatchObject({ textOffset: 42 });
      expect(JSON.parse(recordBefore).progress.textOffset).toBe(1);
      const raw = new DatabaseSync(path.join(directory, "reader-library.sqlite3"));
      const row = raw.prepare("SELECT record_json FROM documents WHERE id = ?").get("book") as { record_json: string };
      raw.close();
      expect(JSON.parse(row.record_json).progress.textOffset).toBe(1);
    });

    it("lets a newer progress inside the document record win over an older row", () => {
      database.saveDocument({ ...createDocument("book", 100), progress: progress(100, 1) });
      database.saveProgress("book", progress(200, 20));
      database.saveDocument({ ...createDocument("book", 300), progress: progress(300, 77) });

      expect(database.getDocument("book")?.progress).toMatchObject({ textOffset: 77, updatedAt: 300 });
    });

    it("keeps the newer row when an older progress arrives late", () => {
      database.saveDocument(createDocument("book", 100));
      database.saveProgress("book", progress(400, 40));
      database.saveProgress("book", progress(300, 30));

      expect(database.getDocument("book")?.progress).toMatchObject({ textOffset: 40 });
    });

    it("drops progress for a missing book and removes it with the book", () => {
      database.saveProgress("ghost", progress(100));
      database.saveDocument(createDocument("book", 100));
      database.saveProgress("book", progress(200));
      database.deleteDocument("book");

      const raw = new DatabaseSync(path.join(directory, "reader-library.sqlite3"));
      expect(raw.prepare("SELECT COUNT(*) AS count FROM document_progress").get()).toEqual({ count: 0 });
      raw.close();
      expect(database.getDocument("book")).toBeNull();
    });

    it("stores only the known fields and bounds ids", () => {
      database.saveDocument(createDocument("book", 100));
      database.saveProgress("book", { ...progress(500), extra: "x".repeat(100_000) });
      const raw = new DatabaseSync(path.join(directory, "reader-library.sqlite3"));
      const row = raw.prepare("SELECT progress_json FROM document_progress").get() as { progress_json: string };
      raw.close();
      expect(Object.keys(JSON.parse(row.progress_json)).sort()).toEqual(
        ["chapterId", "percent", "positionSec", "sectionId", "textOffset", "totalDurationSec", "updatedAt"],
      );
      expect(() => database.saveProgress("book", { ...progress(600), sectionId: "s".repeat(600) })).toThrow(TypeError);
    });

    it("does not let a future-dated row block later writes", () => {
      database.saveDocument(createDocument("book", 100));
      database.saveProgress("book", progress(Date.now() + 10 * 365 * 24 * 3600 * 1000, 90));
      database.saveProgress("book", progress(Date.now() + 5000, 91));
      expect(database.getDocument("book")?.progress).toMatchObject({ textOffset: 91 });
    });

    it("rejects malformed progress", () => {
      database.saveDocument(createDocument("book", 100));
      expect(() => database.saveProgress("book", { updatedAt: "x" })).toThrow(TypeError);
    });

    it("leaves the schema version alone so older builds can still open the database", () => {
      database.saveProgress("book", progress(1));
      database.close();
      const raw = new DatabaseSync(path.join(directory, "reader-library.sqlite3"));
      expect(raw.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
      raw.close();
      database = new ReaderLibraryDatabase(path.join(directory, "reader-library.sqlite3"));
    });
  });

  it("closes its connection when schema initialization fails", () => {
    const newerPath = path.join(directory, "newer.sqlite3");
    const newer = new DatabaseSync(newerPath);
    newer.exec("PRAGMA user_version = 3");
    newer.close();

    expect(() => new ReaderLibraryDatabase(newerPath)).toThrow(/newer than supported/i);

    const reopened = new DatabaseSync(newerPath);
    expect(reopened.prepare("PRAGMA user_version").get()).toEqual({ user_version: 3 });
    reopened.close();
  });

  it("can replace a damaged stored JSON record with a newer snapshot", () => {
    const databasePath = path.join(directory, "reader-library.sqlite3");
    database.saveDocument(createDocument("repairable", 100));
    database.close();
    const raw = new DatabaseSync(databasePath);
    raw.prepare("UPDATE documents SET record_json = ? WHERE id = ?").run("{", "repairable");
    raw.close();
    database = new ReaderLibraryDatabase(databasePath);

    database.saveDocument({ ...createDocument("repairable", 200), text: "Repaired text" });

    expect(database.getDocument("repairable")?.text).toBe("Repaired text");
  });

  it("round-trips binary audio, rejects stale cache writes, and cascades document deletion", () => {
    database.saveDocument(createDocument("audio-doc", 100));
    database.saveAudio(createAudio("audio-doc", "section-1", 200));
    database.saveAudio(createAudio("audio-doc", "section-1", 100));

    const restored = database.getAudio("audio-doc", "section-1");
    expect(restored?.signature).toBe("signature-200");
    expect(restored?.chunks[0].audio.byteLength).toBe(8);
    expect(restored?.playbackRate).toBe(1.25);
    expect([...new Float32Array(restored!.chunks[0].audio)]).toEqual([
      expect.closeTo(20),
      expect.closeTo(-0.25),
    ]);

    database.deleteDocument("audio-doc");
    expect(database.getDocument("audio-doc")).toBeNull();
    expect(database.getAudio("audio-doc", "section-1")).toBeNull();
    expect(database.getActiveDocumentId()).toBeNull();
  });

  it("lets an equal-timestamp audio write win, matching the IndexedDB backend", () => {
    database.saveDocument(createDocument("audio-doc", 100));
    database.saveAudio(createAudio("audio-doc", "section-1", 200));
    database.saveAudio({
      ...createAudio("audio-doc", "section-1", 200),
      signature: "equal-timestamp-latest",
    });

    expect(database.getAudio("audio-doc", "section-1")?.signature).toBe("equal-timestamp-latest");
  });

  it("preserves explicit synthesis completion without assuming legacy audio is complete", () => {
    database.saveDocument(createDocument("completion-doc", 100));
    database.saveAudio(createAudio("completion-doc", "legacy", 100));
    database.saveAudio({ ...createAudio("completion-doc", "partial", 100), synthesisComplete: false });
    database.saveAudio({ ...createAudio("completion-doc", "finished", 100), synthesisComplete: true });
    expect(database.getAudio("completion-doc", "legacy")?.synthesisComplete).toBe(false);
    expect(database.getAudio("completion-doc", "partial")?.synthesisComplete).toBe(false);
    expect(database.getAudio("completion-doc", "finished")?.synthesisComplete).toBe(true);
  });

  it("reports the original failure when a transaction cannot roll back", async () => {
    class RollbackFailureDatabase {
      exec(sql: string): void {
        if (sql === "ROLLBACK") throw new Error("cannot rollback - no transaction is active");
      }

      prepare(sql: string) {
        if (sql.includes("user_version")) {
          return { get: () => ({ user_version: 1 }), run: () => undefined, all: () => [] };
        }
        if (sql.includes("table_info")) {
          return { get: () => undefined, run: () => undefined, all: () => [] };
        }
        const fail = () => {
          throw new Error("disk I/O error");
        };
        return { get: fail, run: fail, all: fail };
      }

      close(): void {}
    }

    vi.resetModules();
    vi.doMock("node:sqlite", () => ({ DatabaseSync: RollbackFailureDatabase }));
    try {
      const { ReaderLibraryDatabase: IsolatedDatabase } = await import("./readerLibraryDatabase");
      const isolated = new IsolatedDatabase(path.join(directory, "unused.sqlite3"));

      expect(() => isolated.saveAudio(createAudio("audio-doc", "section-1", 200))).toThrow(/disk I\/O error/);
    } finally {
      vi.doUnmock("node:sqlite");
      vi.resetModules();
    }
  });

  it("prunes the least-recently-written audio at the shared entry limit", () => {
    database.saveDocument(createDocument("quota-doc", 100));
    for (let index = 0; index < 97; index += 1) {
      database.saveAudio(createAudio("quota-doc", `section-${index}`, index));
    }

    expect(database.getAudio("quota-doc", "section-0")).toBeNull();
    expect(database.getAudio("quota-doc", "section-96")?.signature).toBe("signature-96");
  });

  describe("deleted documents", () => {
    it("ignores a late save for a deleted book but still accepts new books", () => {
      database.saveDocument(createDocument("gone", 100));
      database.deleteDocument("gone");
      database.saveDocument({ ...createDocument("gone", 200), text: "Late debounced save" });
      database.saveDocument(createDocument("fresh", 300));

      expect(database.getDocument("gone")).toBeNull();
      expect(database.getDocument("fresh")?.text).toBe("Text for fresh");
    });

    it("drops audio and active-document writes for a book that does not exist", () => {
      database.saveDocument(createDocument("gone", 100));
      database.deleteDocument("gone");
      database.saveAudio(createAudio("gone", "section-1", 200));
      database.saveAudio(createAudio("never-saved", "section-1", 200));
      database.setActiveDocumentId("gone");

      expect(database.getAudio("gone", "section-1")).toBeNull();
      expect(database.getAudio("never-saved", "section-1")).toBeNull();
      expect(database.getActiveDocumentId()).toBeNull();
    });

    it("forgets deleted ids after the retention window", () => {
      database.saveDocument(createDocument("old", 100));
      database.deleteDocument("old");
      database.close();
      const raw = new DatabaseSync(databasePath());
      raw.prepare("UPDATE deleted_documents SET deleted_at = ?").run(Date.now() - 31 * 24 * 3600 * 1000);
      raw.close();
      database = new ReaderLibraryDatabase(databasePath());

      database.saveDocument(createDocument("old", 200));
      expect(database.getDocument("old")).not.toBeNull();
    });

    it("keeps the schema version, so older builds can still open the file", () => {
      database.deleteDocument("anything");
      database.close();
      const raw = new DatabaseSync(databasePath());
      expect(raw.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
      raw.close();
      database = new ReaderLibraryDatabase(databasePath());
    });
  });

  describe("future-dated timestamps", () => {
    const future = () => Date.now() + 10 * 365 * 24 * 3600 * 1000;

    it("clamps a document and its progress so later saves are not stale", () => {
      database.saveDocument({
        ...createDocument("ahead", future()),
        text: "From a fast clock",
        progress: { textOffset: 1, updatedAt: future() },
      });
      database.saveDocument({ ...createDocument("ahead", Date.now() + 3_000), text: "Real write" });

      expect(database.getDocument("ahead")?.text).toBe("Real write");
    });

    it("recovers a row stored with a future timestamp before clamping existed", () => {
      database.saveDocument(createDocument("poisoned", 100));
      database.close();
      const raw = new DatabaseSync(databasePath());
      raw.prepare("UPDATE documents SET updated_at = ?, record_json = json_set(record_json, '$.updatedAt', ?)")
        .run(future(), future());
      raw.close();
      database = new ReaderLibraryDatabase(databasePath());

      database.saveDocument({ ...createDocument("poisoned", Date.now() + 3_000), text: "Recovered" });

      expect(database.getDocument("poisoned")?.text).toBe("Recovered");
    });

    it("clamps audio so a later cache write is not dropped as stale", () => {
      database.saveDocument(createDocument("doc", 100));
      const start = Date.now();
      const now = vi.spyOn(Date, "now");
      try {
        now.mockReturnValue(start);
        database.saveAudio(createAudio("doc", "section-1", future()));
        now.mockReturnValue(start + 5_000);
        database.saveAudio({ ...createAudio("doc", "section-1", start + 5_000), signature: "real-write" });
      } finally {
        now.mockRestore();
      }

      expect(database.getAudio("doc", "section-1")?.signature).toBe("real-write");
    });
  });

  describe("damaged database files", () => {
    it("moves an unreadable file aside and starts a fresh library", async () => {
      database.close();
      const damaged = databasePath();
      await writeFile(damaged, Buffer.alloc(4096, 0x41));
      await writeFile(`${damaged}-wal`, Buffer.alloc(64, 1));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      database = new ReaderLibraryDatabase(damaged);
      database.saveDocument(createDocument("after", 100));

      expect(database.getDocument("after")?.id).toBe("after");
      const names = await readdir(directory);
      const aside = names.find((name) => /^reader-library\.corrupt-\d+\.sqlite3$/.test(name));
      expect(aside).toBeDefined();
      expect((await readFile(path.join(directory, aside!))).byteLength).toBe(4096);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });

    it("leaves a healthy file alone when it only fails on a newer schema", () => {
      const newerPath = path.join(directory, "newer.sqlite3");
      const newer = new DatabaseSync(newerPath);
      newer.exec("PRAGMA user_version = 3");
      newer.close();

      expect(() => new ReaderLibraryDatabase(newerPath)).toThrow(/newer than supported/i);
      expect(new DatabaseSync(newerPath).prepare("PRAGMA user_version").get()).toEqual({ user_version: 3 });
    });
  });

  describe("file size", () => {
    it("creates new libraries with incremental auto-vacuum and reclaims deleted audio", () => {
      const databasePath = path.join(directory, "reader-library.sqlite3");
      database.saveDocument(createDocument("big", 100));
      const samples = new Float32Array(512 * 1024);
      database.saveAudio({
        ...createAudio("big", "section-1", 200),
        chunks: [{ ...createAudio("big", "section-1", 200).chunks[0], audio: samples.buffer }],
        byteLength: samples.byteLength,
      });
      database.deleteDocument("big");

      const raw = new DatabaseSync(databasePath);
      expect(raw.prepare("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
      expect(raw.prepare("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 });
      raw.close();
    });
  });

  describe("audio eviction", () => {
    it("evicts by last access and leaves the staleness timestamp alone", () => {
      let tick = 1_000_000;
      const now = vi.spyOn(Date, "now").mockImplementation(() => tick++);
      try {
        database.saveDocument(createDocument("lru-doc", 100));
        for (let index = 0; index < 96; index += 1) {
          database.saveAudio(createAudio("lru-doc", `section-${index}`, index + 1));
        }
        // The oldest write is the one read most recently, so it must survive.
        expect(database.getAudio("lru-doc", "section-0")).not.toBeNull();
        database.saveAudio(createAudio("lru-doc", "section-96", 97));

        expect(database.getAudio("lru-doc", "section-0")?.signature).toBe("signature-1");
        expect(database.getAudio("lru-doc", "section-1")).toBeNull();

        const raw = new DatabaseSync(path.join(directory, "reader-library.sqlite3"));
        expect(raw.prepare("SELECT updated_at FROM reader_audio WHERE section_id = 'section-0'").get())
          .toEqual({ updated_at: 1 });
        raw.close();
      } finally {
        now.mockRestore();
      }
    });
  });

  it("lists documents without re-serialising them", () => {
    database.saveDocument(createDocument("one", 100));
    database.saveDocument(createDocument("two", 200));
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      expect(database.listDocuments().map((document) => document.id)).toEqual(["two", "one"]);
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });

  it("validates renderer-controlled document and audio payloads", () => {
    expect(() => database.saveDocument({ id: "missing-fields" })).toThrow(/title/i);
    expect(() => database.getDocument("")).toThrow(/non-empty string/i);
    expect(() => database.saveAudio({
      ...createAudio("doc", "section", 1),
      chunks: [{ audio: "not binary" }],
    })).toThrow(/binary audio data/i);
  });
});
