import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildReaderSections,
  createReaderAudioCacheKey,
  createReaderDocument,
  type CachedReaderAudio,
  type ReaderDocumentRecord,
} from "./readerDocument";
import {
  clearReaderLibraryForTests,
  deleteReaderDocument,
  getActiveReaderDocumentId,
  getCachedReaderAudio,
  getCachedReaderAudioSignature,
  getReaderDocument,
  listReaderDocuments,
  mergeReaderDocumentEdits,
  saveReaderProgress,
  openReaderLibrary,
  saveCachedReaderAudio,
  saveReaderDocument,
  setActiveReaderDocumentId,
} from "./readerLibrary";

async function seedVersionOneDatabase(document: ReaderDocumentRecord): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("open-tts-reader-library", 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      const documents = database.createObjectStore("documents", { keyPath: "id" });
      documents.createIndex("lastOpenedAt", "lastOpenedAt");
      documents.createIndex("updatedAt", "updatedAt");
      database.createObjectStore("audio", { keyPath: "documentId" });
      database.createObjectStore("settings", { keyPath: "key" });
    };
    request.onerror = () => reject(request.error ?? new Error("Failed to create v1 Reader database."));
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction(["documents", "audio"], "readwrite");
      transaction.objectStore("documents").put(document);
      transaction.objectStore("audio").put({
        documentId: document.id,
        chunks: [new Uint8Array(1024).buffer],
        updatedAt: 100,
      });
      transaction.onerror = () => reject(transaction.error ?? new Error("Failed to seed v1 Reader database."));
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
    };
  });
}

async function putRawDocument(record: unknown): Promise<void> {
  const database = await openReaderLibrary();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction("documents", "readwrite");
    transaction.objectStore("documents").put(record);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Failed to write raw document."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Raw document write was aborted."));
  });
  database.close();
}

async function putRawCachedAudio(record: unknown): Promise<void> {
  const database = await openReaderLibrary();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction("chapter-audio", "readwrite");
    transaction.objectStore("chapter-audio").put(record);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Failed to write raw cached audio."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Raw cached audio write was aborted."));
  });
  database.close();
}

async function openBlockingVersionTwoDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("open-tts-reader-library", 2);
    request.onupgradeneeded = () => {
      const database = request.result;
      const documents = database.createObjectStore("documents", { keyPath: "id" });
      documents.createIndex("lastOpenedAt", "lastOpenedAt");
      documents.createIndex("updatedAt", "updatedAt");
      database.createObjectStore("audio", { keyPath: "documentId" });
      const audio = database.createObjectStore("chapter-audio", { keyPath: "cacheKey" });
      audio.createIndex("documentId", "documentId");
      audio.createIndex("updatedAt", "updatedAt");
      const metadata = database.createObjectStore("chapter-audio-meta", { keyPath: "cacheKey" });
      metadata.createIndex("documentId", "documentId");
      metadata.createIndex("updatedAt", "updatedAt");
      database.createObjectStore("settings", { keyPath: "key" });
    };
    request.onerror = () => reject(request.error ?? new Error("Failed to open blocking v2 database."));
    request.onsuccess = () => resolve(request.result);
  });
}

describe("readerLibrary", () => {
  beforeEach(async () => {
    delete window.electron;
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    await clearReaderLibraryForTests();
  });

  it("stores and sorts independent document records by recency", async () => {
    const older = createReaderDocument({ id: "older", text: "Older text", now: 100 });
    const newer = createReaderDocument({ id: "newer", text: "Newer text", now: 200 });
    await saveReaderDocument(older);
    await saveReaderDocument(newer);
    expect((await listReaderDocuments()).map((document) => document.id)).toEqual(["newer", "older"]);
    expect((await getReaderDocument("older"))?.text).toBe("Older text");
  });

  it("merges a save made from a stale base with what another tab stored since", async () => {
    const base = createReaderDocument({ id: "shared", text: "One. Two.", now: 100 });
    await saveReaderDocument(base);
    const bookmark = { id: "b1", label: "Mark", textOffset: 0, chapterId: null, sectionId: null, positionSec: 0, createdAt: 110 };
    const fromTabA = { ...base, title: "Tab A title", bookmarks: [bookmark], updatedAt: 110 };
    expect(await saveReaderDocument(fromTabA, base)).toBe(fromTabA);

    const note = { id: "n1", text: "Note", quote: "Two", textOffset: 5, chapterId: null, sectionId: null, createdAt: 120, updatedAt: 120 };
    const fromTabB = { ...base, title: "Tab B title", author: "Tab B author", notes: [note], updatedAt: 120 };
    const saved = await saveReaderDocument(fromTabB, base);

    const stored = (await getReaderDocument("shared"))!;
    // Both changed the title: the save being made wins it.
    expect(stored).toMatchObject({ title: "Tab B title", author: "Tab B author", updatedAt: saved.updatedAt });
    expect(stored.bookmarks.map(({ id }) => id)).toEqual(["b1"]);
    expect(stored.notes.map(({ id }) => id)).toEqual(["n1"]);
    // Newer than what it merged with, so tab A, still based on its own save,
    // merges in turn.
    expect(saved.updatedAt).toBeGreaterThan(fromTabA.updatedAt);
  });

  it("keeps deletions and one-sided changes when merging tab edits", () => {
    const bookmark = { id: "b1", label: "Mark", textOffset: 0, chapterId: null, sectionId: null, positionSec: 0, createdAt: 1 };
    const base = { ...createReaderDocument({ id: "shared", text: "One. Two.", now: 100 }), bookmarks: [bookmark] };
    // Removed here; the other tab edited the text and moved on.
    const local = { ...base, bookmarks: [], updatedAt: 200 };
    const remote = { ...base, text: "One. Two. Three.", updatedAt: 150 };

    const merged = mergeReaderDocumentEdits(base, local, remote);
    expect(merged.bookmarks).toEqual([]);
    expect(merged.text).toBe("One. Two. Three.");
    expect(merged.updatedAt).toBe(200);
  });

  it("persists the active document independently", async () => {
    await setActiveReaderDocumentId("doc-2");
    expect(await getActiveReaderDocumentId()).toBe("doc-2");
  });

  it("upgrades a v1 library without rewriting or losing the book", async () => {
    const original = createReaderDocument({
      id: "legacy-v1",
      title: "Preserved book",
      text: "Legacy book text. ".repeat(900),
      now: 100,
    });
    const legacy = {
      ...original,
      progress: {
        positionSec: 4,
        totalDurationSec: 20,
        textOffset: 9_000,
        chapterId: original.chapters[0].id,
        percent: 50,
        updatedAt: 150,
      },
    } as unknown as ReaderDocumentRecord;
    await seedVersionOneDatabase(legacy);

    const database = await openReaderLibrary();
    expect([...database.objectStoreNames]).toEqual(expect.arrayContaining([
      "documents",
      "chapter-audio",
      "chapter-audio-meta",
      "settings",
    ]));
    expect(database.objectStoreNames.contains("audio")).toBe(false);
    database.close();

    const [migrated] = await listReaderDocuments();
    expect(migrated.id).toBe(original.id);
    expect(migrated.title).toBe("Preserved book");
    expect(migrated.text).toBe(original.text);
    expect(migrated.progress.sectionId).toBeTruthy();
  });

  it("round-trips cached PCM audio and deletes it with the document", async () => {
    const document = createReaderDocument({ id: "audio-doc", text: "Audio text" });
    await saveReaderDocument(document);
    const section = buildReaderSections(document.text, document.chapters)[0];
    const cache: CachedReaderAudio = {
      cacheKey: createReaderAudioCacheKey(document.id, section.id),
      documentId: document.id,
      chapterId: section.chapterId,
      sectionId: section.id,
      signature: "signature",
      chunks: [{
        audio: new Float32Array([0.1, -0.2]).buffer,
        samplingRate: 24_000,
        text: "Audio text",
        index: 0,
        total: 1,
      }],
      byteLength: 8,
      currentTime: 0.5,
      playbackRate: 1.25,
      totalDuration: 1,
      updatedAt: 300,
    };
    await saveCachedReaderAudio(cache);
    const restored = await getCachedReaderAudio(document.id, section.id);
    expect(restored?.playbackRate).toBe(1.25);
    expect(restored).not.toBeNull();
    expect([...new Float32Array(restored!.chunks[0].audio)]).toEqual([
      expect.closeTo(0.1),
      expect.closeTo(-0.2),
    ]);
    await deleteReaderDocument(document.id);
    expect(await getReaderDocument(document.id)).toBeNull();
    expect(await getCachedReaderAudio(document.id, section.id)).toBeNull();
  });

  it("keeps independently generated sections for the same book", async () => {
    const text = `${"First chapter paragraph. ".repeat(500)}\n\n${"Later paragraph. ".repeat(500)}`;
    const document = createReaderDocument({ id: "sectioned-audio", text });
    const sections = buildReaderSections(document.text, document.chapters);
    expect(sections.length).toBeGreaterThan(1);

    for (const [index, section] of sections.slice(0, 2).entries()) {
      const audio = new Float32Array([index + 0.1]).buffer;
      await saveCachedReaderAudio({
        cacheKey: createReaderAudioCacheKey(document.id, section.id),
        documentId: document.id,
        chapterId: section.chapterId,
        sectionId: section.id,
        signature: `signature-${index}`,
        chunks: [{ audio, samplingRate: 24_000, text: "section", index: 0, total: 1 }],
        byteLength: audio.byteLength,
        currentTime: 0,
        playbackRate: 1,
        totalDuration: 1,
        updatedAt: 300 + index,
      });
    }

    expect((await getCachedReaderAudio(document.id, sections[0].id))?.signature).toBe("signature-0");
    expect((await getCachedReaderAudio(document.id, sections[1].id))?.signature).toBe("signature-1");
  });

  it("does not let an older debounced audio snapshot replace a final flush", async () => {
    const document = createReaderDocument({ id: "ordered-audio", text: "Ordered audio." });
    const section = buildReaderSections(document.text, document.chapters)[0];
    const makeCache = (signature: string, updatedAt: number): CachedReaderAudio => ({
      cacheKey: createReaderAudioCacheKey(document.id, section.id),
      documentId: document.id,
      chapterId: section.chapterId,
      sectionId: section.id,
      signature,
      chunks: [{
        audio: new Float32Array([updatedAt]).buffer,
        samplingRate: 24_000,
        text: document.text,
        index: 0,
        total: 1,
      }],
      byteLength: 4,
      currentTime: 0,
      playbackRate: 1,
      totalDuration: 1,
      updatedAt,
    });

    await saveCachedReaderAudio(makeCache("final", 200));
    await saveCachedReaderAudio(makeCache("stale", 100));

    expect((await getCachedReaderAudio(document.id, section.id))?.signature).toBe("final");
  });

  describe("reading progress", () => {
    const progress = (updatedAt: number, textOffset: number) => ({
      positionSec: 2,
      totalDurationSec: 10,
      textOffset,
      chapterId: null,
      sectionId: null,
      percent: 0.2,
      updatedAt,
    });

    it("stores progress apart from the book and merges the newer one on read", async () => {
      const document = createReaderDocument({ id: "book", text: "Some text to read.", now: 100 });
      await saveReaderDocument(document);
      await saveReaderProgress("book", progress(500, 7));

      expect((await getReaderDocument("book"))?.progress).toMatchObject({ textOffset: 7, updatedAt: 500 });
      expect((await listReaderDocuments())[0]?.progress).toMatchObject({ textOffset: 7 });

      const database = await openReaderLibrary();
      const stored = await new Promise<ReaderDocumentRecord>((resolve) => {
        const request = database.transaction("documents").objectStore("documents").get("book");
        request.onsuccess = () => resolve(request.result as ReaderDocumentRecord);
      });
      database.close();
      expect(stored.progress.textOffset).toBe(document.progress.textOffset);
    });

    it("lets a newer whole-book save win and ignores late or orphaned progress", async () => {
      const document = createReaderDocument({ id: "book", text: "Some text to read.", now: 100 });
      await saveReaderDocument(document);
      await saveReaderProgress("book", progress(500, 7));
      await saveReaderProgress("book", progress(400, 3));
      expect((await getReaderDocument("book"))?.progress.textOffset).toBe(7);

      await saveReaderDocument({ ...document, progress: { ...document.progress, textOffset: 9, updatedAt: 900 } });
      expect((await getReaderDocument("book"))?.progress.textOffset).toBe(9);

      await saveReaderProgress("ghost", progress(500, 1));
      await deleteReaderDocument("book");
      expect(await getReaderDocument("book")).toBeNull();
      await saveReaderDocument({ ...document, progress: { ...document.progress, textOffset: 1, updatedAt: 1 } });
      expect((await getReaderDocument("book"))?.progress.textOffset).toBe(1);
    });
  });

  it("checks a write's timestamp in the metadata store without reading the stored PCM", async () => {
    const document = createReaderDocument({ id: "no-read", text: "No read before write." });
    const section = buildReaderSections(document.text, document.chapters)[0];
    const cache = (updatedAt: number): CachedReaderAudio => ({
      cacheKey: createReaderAudioCacheKey(document.id, section.id),
      documentId: document.id,
      chapterId: section.chapterId,
      sectionId: section.id,
      signature: "sig",
      chunks: [{ audio: new Float32Array([1, 2, 3]).buffer, samplingRate: 24_000, text: "t", index: 0, total: 1 }],
      byteLength: 12,
      currentTime: 0,
      playbackRate: 1,
      totalDuration: 1,
      updatedAt,
    });
    await saveCachedReaderAudio(cache(100));

    const get = vi.spyOn(IDBObjectStore.prototype, "get");
    await saveCachedReaderAudio(cache(200));
    await saveCachedReaderAudio(cache(150));
    const stores = get.mock.contexts.map((store) => (store as { name: string }).name);
    get.mockRestore();

    expect(stores).toContain("chapter-audio-meta");
    expect(stores).not.toContain("chapter-audio");
    expect((await getCachedReaderAudio(document.id, section.id))?.updatedAt).toBe(200);
  });

  it("reads a complete section's signature from the metadata, and nothing for a partial one", async () => {
    const document = createReaderDocument({ id: "signatures", text: "Signature lookups." });
    const [section] = buildReaderSections(document.text, document.chapters);
    const cache = (synthesisComplete: boolean): CachedReaderAudio => ({
      cacheKey: createReaderAudioCacheKey(document.id, section.id),
      documentId: document.id,
      chapterId: section.chapterId,
      sectionId: section.id,
      signature: "the-signature",
      chunks: [{ audio: new Float32Array([1]).buffer, samplingRate: 24_000, text: "t", index: 0, total: 1 }],
      byteLength: 4,
      currentTime: 0,
      playbackRate: 1,
      totalDuration: 1,
      synthesisComplete,
      updatedAt: 10,
    });
    expect(await getCachedReaderAudioSignature(document.id, section.id)).toBeNull();

    await saveCachedReaderAudio(cache(false));
    expect(await getCachedReaderAudioSignature(document.id, section.id)).toBeNull();

    await saveCachedReaderAudio({ ...cache(true), updatedAt: 20 });
    const get = vi.spyOn(IDBObjectStore.prototype, "get");
    expect(await getCachedReaderAudioSignature(document.id, section.id)).toBe("the-signature");
    const stores = get.mock.contexts.map((store) => (store as { name: string }).name);
    get.mockRestore();
    expect(stores).toEqual(["chapter-audio-meta"]);
  });

  it("skips a corrupt document record without hiding healthy books", async () => {
    const healthy = createReaderDocument({ id: "healthy", text: "Healthy book text." });
    await saveReaderDocument(healthy);
    await putRawDocument({ id: "corrupt", title: "Broken", text: null });

    expect((await listReaderDocuments()).map((document) => document.id)).toEqual(["healthy"]);
    expect(await getReaderDocument("corrupt")).toBeNull();
  });

  it("skips a corrupt persisted audio entry instead of playing it back", async () => {
    await putRawCachedAudio({
      cacheKey: createReaderAudioCacheKey("corrupt-audio", "section-1"),
      documentId: "corrupt-audio",
      chapterId: "chapter-1",
      sectionId: "section-1",
      signature: "signature",
      chunks: [{ audio: "not-a-buffer", samplingRate: 24_000, text: "section", index: 0, total: 1 }],
      byteLength: 4,
      currentTime: 0,
      playbackRate: 1,
      totalDuration: 1,
      updatedAt: 500,
    });

    expect(await getCachedReaderAudio("corrupt-audio", "section-1")).toBeNull();
  });

  it("rejects a blocked upgrade instead of leaving Reader loading forever", async () => {
    const blocker = await openBlockingVersionTwoDatabase();
    await expect(openReaderLibrary()).rejects.toThrow(/blocked by another open tab/i);
    blocker.close();
  });

  it("prunes the least-recently-written persistent audio entry at the entry limit", async () => {
    const document = createReaderDocument({ id: "quota-audio", text: "Quota test." });
    for (let index = 0; index < 97; index += 1) {
      const audio = new Float32Array([index]).buffer;
      await saveCachedReaderAudio({
        cacheKey: createReaderAudioCacheKey(document.id, `section-${index}`),
        documentId: document.id,
        chapterId: "chapter-1",
        sectionId: `section-${index}`,
        signature: `signature-${index}`,
        chunks: [{ audio, samplingRate: 24_000, text: "section", index: 0, total: 1 }],
        byteLength: audio.byteLength,
        currentTime: 0,
        playbackRate: 1,
        totalDuration: 1,
        updatedAt: index,
      });
    }

    expect(await getCachedReaderAudio(document.id, "section-0")).toBeNull();
    expect((await getCachedReaderAudio(document.id, "section-96"))?.signature).toBe("signature-96");
  });

  describe("when storage is full", () => {
    const sectionAudio = (index: number, samples = 4): CachedReaderAudio => {
      const audio = new Float32Array(samples).buffer;
      return {
        cacheKey: createReaderAudioCacheKey("full-disk", `section-${index}`),
        documentId: "full-disk",
        chapterId: "chapter-1",
        sectionId: `section-${index}`,
        signature: `signature-${index}`,
        chunks: [{ audio, samplingRate: 24_000, text: "section", index: 0, total: 1 }],
        byteLength: audio.byteLength,
        currentTime: 0,
        playbackRate: 1,
        totalDuration: 1,
        updatedAt: index,
      };
    };
    // The audio store refuses `failures` writes the way a full origin does.
    const refuseAudioWrites = (failures: number) => {
      const put = IDBObjectStore.prototype.put;
      let remaining = failures;
      return vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
        if (this.name === "chapter-audio" && remaining > 0) {
          remaining -= 1;
          throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        }
        return put.apply(this, args);
      });
    };

    it("evicts the oldest cached sections and saves once more", async () => {
      for (const index of [1, 2, 3]) await saveCachedReaderAudio(sectionAudio(index));
      const put = refuseAudioWrites(1);
      try {
        await saveCachedReaderAudio(sectionAudio(4));
      } finally {
        put.mockRestore();
      }

      // Room for one section of the same size: only the oldest one goes.
      expect(await getCachedReaderAudio("full-disk", "section-1")).toBeNull();
      expect(await getCachedReaderAudio("full-disk", "section-2")).not.toBeNull();
      expect(await getCachedReaderAudio("full-disk", "section-3")).not.toBeNull();
      expect((await getCachedReaderAudio("full-disk", "section-4"))?.signature).toBe("signature-4");
    });

    it("gives up after one retry", async () => {
      for (const index of [1, 2]) await saveCachedReaderAudio(sectionAudio(index));
      const put = refuseAudioWrites(2);
      try {
        await expect(saveCachedReaderAudio(sectionAudio(3, 16))).rejects.toMatchObject({ name: "QuotaExceededError" });
      } finally {
        put.mockRestore();
      }
      expect(await getCachedReaderAudio("full-disk", "section-3")).toBeNull();
    });
  });
});

describe("mergeReaderDocumentEdits across text edits", () => {
  const bookmarkAt = (id: string, textOffset: number) => (
    { id, label: id, textOffset, chapterId: null, sectionId: null, positionSec: 0, createdAt: 1 }
  );

  it("moves the other tab's bookmark when this tab edited the text", () => {
    const base = createReaderDocument({ id: "m", text: "One. Two. Three.", now: 100 });
    const local = { ...base, text: `Intro line. ${base.text}`, chapters: base.chapters.map((c) => ({ ...c, end: c.end + 12 })), updatedAt: 200 };
    const remote = { ...base, bookmarks: [bookmarkAt("b", base.text.indexOf("Three"))], updatedAt: 150 };
    const merged = mergeReaderDocumentEdits(base, local, remote);
    expect(merged.text).toBe(local.text);
    expect(merged.text.slice(merged.bookmarks[0].textOffset)).toBe("Three.");
  });

  it("moves this tab's bookmark when the other tab edited the text", () => {
    const base = createReaderDocument({ id: "m", text: "One. Two. Three.", now: 100 });
    const local = { ...base, bookmarks: [bookmarkAt("b", base.text.indexOf("Three"))], updatedAt: 200 };
    const remote = { ...base, text: `Intro line. ${base.text}`, updatedAt: 150 };
    const merged = mergeReaderDocumentEdits(base, local, remote);
    expect(merged.text).toBe(remote.text);
    expect(merged.text.slice(merged.bookmarks[0].textOffset)).toBe("Three.");
  });

  it("keeps a chapters-only edit made on the other tab", () => {
    const base = createReaderDocument({ id: "m", text: "One. Two. Three.", now: 100 });
    const renamed = base.chapters.map((chapter) => ({ ...chapter, title: "Renamed" }));
    const merged = mergeReaderDocumentEdits(base, { ...base, title: "Local", updatedAt: 200 }, { ...base, chapters: renamed, updatedAt: 150 });
    expect(merged.chapters.map((chapter) => chapter.title)).toEqual(["Renamed"]);
  });
});
