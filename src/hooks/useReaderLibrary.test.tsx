import { StrictMode, type PropsWithChildren } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearReaderLibraryForTests,
  listReaderDocuments,
  MAX_READER_AUDIO_MEMORY_CACHE_BYTES,
} from "../lib/readerLibrary";
import {
  buildReaderSections,
  createReaderAudioCacheKey,
  createReaderDocument,
  type CachedReaderAudio,
} from "../lib/readerDocument";
import { useReaderLibrary } from "./useReaderLibrary";

function StrictModeWrapper({ children }: PropsWithChildren) {
  return <StrictMode>{children}</StrictMode>;
}

// A desktop bridge whose writes always fail, so the hook's persist path can be
// driven to a specific rejection without touching IndexedDB.
function installFailingDesktopBridge(cause: Error) {
  const seed = createReaderDocument({ id: "desktop-book", text: "A stored desktop book.", now: 100 });
  const saveDocument = vi.fn(async () => {
    throw cause;
  });
  window.electron = {
    isElectron: true,
    readerLibrary: {
      listDocuments: vi.fn(async () => [seed]),
      getDocument: vi.fn(async () => seed),
      saveDocument,
      deleteDocument: vi.fn(async () => undefined),
      getActiveDocumentId: vi.fn(async () => seed.id),
      setActiveDocumentId: vi.fn(async () => undefined),
      saveAudio: vi.fn(async () => undefined),
      getAudio: vi.fn(async () => null),
      deleteAudio: vi.fn(async () => undefined),
    },
  };
  return saveDocument;
}

// A desktop bridge whose writes are held open, so a flush can be observed
// separately from the write it is waiting on.
function installProgressDesktopBridge() {
  const seed = createReaderDocument({ id: "desktop-book", text: "A stored desktop book.", now: 100 });
  const saveDocument = vi.fn<(document: unknown) => Promise<void>>(async () => undefined);
  const saveProgress = vi.fn<(documentId: string, progress: unknown) => Promise<void>>(async () => undefined);
  window.electron = {
    isElectron: true,
    readerLibrary: {
      listDocuments: vi.fn(async () => [seed]),
      getDocument: vi.fn(async () => seed),
      saveDocument,
      saveProgress,
      deleteDocument: vi.fn(async () => undefined),
      getActiveDocumentId: vi.fn(async () => seed.id),
      setActiveDocumentId: vi.fn(async () => undefined),
      saveAudio: vi.fn(async () => undefined),
      getAudio: vi.fn(async () => null),
      deleteAudio: vi.fn(async () => undefined),
    },
  };
  return { saveDocument, saveProgress };
}

function installDeferredDesktopBridge() {
  const seed = createReaderDocument({ id: "desktop-book", text: "A stored desktop book.", now: 100 });
  const pendingSaves: Array<() => void> = [];
  const saveDocument = vi.fn<(document: unknown) => Promise<void>>(
    () => new Promise<void>((resolve) => { pendingSaves.push(resolve); }),
  );
  let flushListener: (() => Promise<void> | void) | null = null;
  window.electron = {
    isElectron: true,
    readerLibrary: {
      listDocuments: vi.fn(async () => [seed]),
      getDocument: vi.fn(async () => seed),
      saveDocument,
      deleteDocument: vi.fn(async () => undefined),
      getActiveDocumentId: vi.fn(async () => seed.id),
      setActiveDocumentId: vi.fn(async () => undefined),
      saveAudio: vi.fn(async () => undefined),
      getAudio: vi.fn(async () => null),
      deleteAudio: vi.fn(async () => undefined),
      subscribeFlushRequests: (listener) => {
        flushListener = listener;
        return () => {
          if (flushListener === listener) flushListener = null;
        };
      },
    },
  };
  return {
    saveDocument,
    requestFlush: () => Promise.resolve(flushListener?.()),
    releaseSaves: () => {
      while (pendingSaves.length > 0) pendingSaves.pop()!();
    },
  };
}

// A desktop bridge with two books, whose writes and deletes can be held or
// failed and are logged in the order they reach storage.
function installTwoBookBridge() {
  const first = createReaderDocument({ id: "book-a", text: "The first book.", now: 200 });
  const second = createReaderDocument({ id: "book-b", text: "The second book.", now: 100 });
  const log: string[] = [];
  const held: Array<() => void> = [];
  const control = { holdDocumentSaves: false, holdAudioSaves: false, deleteError: null as Error | null };
  const hold = () => new Promise<void>((resolve) => { held.push(resolve); });
  let flushListener: (() => Promise<void> | void) | null = null;
  const deleteDocument = vi.fn(async (id: string) => {
    log.push(`delete:${id}`);
    if (control.deleteError) throw control.deleteError;
  });
  const setActiveDocumentId = vi.fn(async () => undefined);
  const saveAudio = vi.fn(async () => {
    log.push("audio");
    if (control.holdAudioSaves) await hold();
  });
  window.electron = {
    isElectron: true,
    readerLibrary: {
      listDocuments: vi.fn(async () => [first, second]),
      getDocument: vi.fn(async () => first),
      saveDocument: vi.fn(async (document: unknown) => {
        log.push(`save:${(document as { id: string }).id}`);
        if (control.holdDocumentSaves) await hold();
      }),
      deleteDocument,
      getActiveDocumentId: vi.fn(async () => first.id),
      setActiveDocumentId,
      saveAudio,
      getAudio: vi.fn(async () => null),
      deleteAudio: vi.fn(async () => undefined),
      subscribeFlushRequests: (listener) => {
        flushListener = listener;
        return () => {
          if (flushListener === listener) flushListener = null;
        };
      },
    },
  };
  return {
    control,
    log,
    deleteDocument,
    setActiveDocumentId,
    saveAudio,
    requestFlush: () => Promise.resolve(flushListener?.()),
    release: () => {
      while (held.length > 0) held.pop()!();
    },
  };
}

function bookAudio(documentId: string): CachedReaderAudio {
  const audio = new Float32Array([0.25]).buffer;
  return {
    cacheKey: createReaderAudioCacheKey(documentId, "s0"),
    documentId,
    chapterId: "chapter-1",
    sectionId: "s0",
    signature: "s0",
    chunks: [{ audio, samplingRate: 24_000, text: "s0", index: 0, total: 1 }],
    byteLength: audio.byteLength,
    currentTime: 0,
    playbackRate: 1,
    synthesisComplete: true,
    totalDuration: 1,
    updatedAt: 1,
  };
}

describe("useReaderLibrary", () => {
  beforeEach(async () => {
    delete window.electron;
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    await clearReaderLibraryForTests();
  });

  it("creates only one seed document across the Strict Mode effect replay", async () => {
    const { result } = renderHook(
      () => useReaderLibrary("A single local seed document."),
      { wrapper: StrictModeWrapper },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.documents).toHaveLength(1);
    await waitFor(async () => expect(await listReaderDocuments()).toHaveLength(1));
  });

  it("keeps its identity across renders until its state changes", async () => {
    const { result, rerender } = renderHook(() => useReaderLibrary("A library that settles."));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const settled = result.current;

    rerender();
    expect(result.current).toBe(settled);

    act(() => result.current.updateActiveMetadata({ title: "Renamed" }));
    expect(result.current).not.toBe(settled);
    expect(result.current.activeDocument?.title).toBe("Renamed");
    expect(result.current.updateProgress).toBe(settled.updateProgress);
    expect(result.current.saveAudio).toBe(settled.saveAudio);
  });

  it("does not let a delayed progress write overwrite a newer text save", async () => {
    const { result } = renderHook(() => useReaderLibrary("Original reader text."));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const id = result.current.activeDocument?.id;

    vi.useFakeTimers();
    act(() => {
      result.current.updateProgress({ positionSec: 2, totalDurationSec: 10, textOffset: 4 });
      result.current.updateActiveText("Newest reader text survives the progress flush.");
      vi.advanceTimersByTime(600);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useRealTimers();

    await waitFor(async () => {
      const stored = (await listReaderDocuments()).find((document) => document.id === id);
      expect(stored?.text).toBe("Newest reader text survives the progress flush.");
    });
  });

  it("uses strictly increasing snapshot versions when the clock does not advance", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { result } = renderHook(() => useReaderLibrary("Reader version ordering."));
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      result.current.updateProgress({ positionSec: 1, totalDurationSec: 5, textOffset: 2 });
    });
    const progressVersion = result.current.activeDocument!.progress.updatedAt;
    act(() => {
      result.current.updateActiveMetadata({ title: "Versioned title" });
    });

    expect(progressVersion).toBeGreaterThan(1_000);
    expect(result.current.activeDocument!.updatedAt).toBeGreaterThan(progressVersion);
    now.mockRestore();
  });

  it("normalizes edited text before deriving sections or storing it", async () => {
    const { result } = renderHook(() => useReaderLibrary("Original reader text."));
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      result.current.updateActiveText("Opening   \n\n\n\n\nTail   ");
    });

    expect(result.current.activeDocument?.text).toBe("Opening\n\n\nTail");
    const document = result.current.activeDocument!;
    const sections = buildReaderSections(document.text, document.chapters);
    expect(sections.map((section) => document.text.slice(section.start, section.end)).join(""))
      .toBe(document.text);
  });

  it("preserves exact document bytes and defers re-structuring during an edit session", async () => {
    const seed = "CHAPTER ONE\nOpening.\n\nCHAPTER TWO\nEnding.";
    const { result } = renderHook(() => useReaderLibrary(seed));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const originalChapterIds = result.current.activeDocument!.chapters.map((chapter) => chapter.id);
    const edited = `  ${seed}\n\nCHAPTER THREE\nA new ending.\n\n\n\n  `;

    vi.useFakeTimers();
    act(() => {
      result.current.updateActiveText(edited, { preserveText: true, deferStructure: true });
      vi.advanceTimersByTime(1_500);
    });

    expect(result.current.activeDocument?.text).toBe(edited);
    expect(result.current.activeDocument?.chapters.map((chapter) => chapter.id)).toEqual(originalChapterIds);

    act(() => result.current.finalizeActiveTextEdit());
    expect(result.current.activeDocument?.text).toBe(edited);
    expect(result.current.activeDocument?.chapters).toHaveLength(3);
    vi.useRealTimers();
  });

  it("keeps note whitespace while typing and trims only the committed blur value", async () => {
    const { result } = renderHook(() => useReaderLibrary("A passage for notes."));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.addNote({ text: "Draft", quote: "passage", textOffset: 2 }));
    const noteId = result.current.activeDocument!.notes[0].id;

    act(() => result.current.updateNote(noteId, "great "));
    expect(result.current.activeDocument?.notes[0].text).toBe("great ");

    act(() => result.current.updateNote(noteId, "great ".trim()));
    expect(result.current.activeDocument?.notes[0].text).toBe("great");
  });

  it("adds, recolours and removes highlights and stores each change", async () => {
    const { result } = renderHook(() => useReaderLibrary("First words. Second words. Third words."));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const id = result.current.activeDocument!.id;
    const stored = async () => (await listReaderDocuments()).find((document) => document.id === id);

    act(() => result.current.addHighlight({ start: 26, end: 40, color: "yellow" }));
    // A drag that catches the space before the words is trimmed to them.
    act(() => result.current.addHighlight({ start: 12, end: 26, color: "green" }));
    // A range of whitespace highlights nothing.
    act(() => result.current.addHighlight({ start: 12, end: 13, color: "blue" }));
    const highlights = result.current.activeDocument!.highlights!;
    expect(highlights.map(({ quote, color }) => ({ quote, color }))).toEqual([
      { quote: "Second words.", color: "green" },
      { quote: "Third words.", color: "yellow" },
    ]);
    await waitFor(async () => expect((await stored())?.highlights).toHaveLength(2));

    const [second, third] = highlights;
    act(() => result.current.updateHighlight(second.id, { color: "pink" }));
    expect(result.current.activeDocument!.highlights![0]).toMatchObject({ id: second.id, color: "pink" });
    expect(result.current.activeDocument!.highlights![0].updatedAt).toBeGreaterThan(second.updatedAt);
    await waitFor(async () => expect((await stored())?.highlights?.[0].color).toBe("pink"));

    const beforeInvalid = result.current.activeDocument;
    act(() => result.current.updateHighlight(third.id, { color: "magenta" as never }));
    act(() => result.current.removeHighlight("missing"));
    expect(result.current.activeDocument).toBe(beforeInvalid);

    act(() => result.current.removeHighlight(second.id));
    expect(result.current.activeDocument!.highlights!.map((highlight) => highlight.id)).toEqual([third.id]);
    await waitFor(async () => expect((await stored())?.highlights?.map((highlight) => highlight.id))
      .toEqual([third.id]));
  });

  it("keeps another tab's annotations when this tab saves its stale copy of the book", async () => {
    const seed = "Seed text for two tabs. It has two sentences.";
    const tabA = renderHook(() => useReaderLibrary(seed));
    await waitFor(() => expect(tabA.result.current.loading).toBe(false));
    const tabB = renderHook(() => useReaderLibrary(seed));
    await waitFor(() => expect(tabB.result.current.loading).toBe(false));
    const id = tabA.result.current.activeDocument!.id;
    expect(tabB.result.current.activeDocument?.id).toBe(id);
    const stored = async () => (await listReaderDocuments()).find((document) => document.id === id)!;

    act(() => tabA.result.current.addBookmark({ label: "Tab A mark", textOffset: 5, positionSec: 0 }));
    await waitFor(async () => expect((await stored()).bookmarks).toHaveLength(1));
    // Tab B never saw the bookmark, and its note saves the whole book.
    act(() => tabB.result.current.addNote({ text: "Tab B note", quote: "Seed", textOffset: 0 }));
    await waitFor(async () => expect((await stored()).notes).toHaveLength(1));
    expect((await stored()).bookmarks.map((bookmark) => bookmark.label)).toEqual(["Tab A mark"]);
    // Tab B's copy picks up what it merged.
    expect(tabB.result.current.activeDocument!.bookmarks.map((bookmark) => bookmark.label)).toEqual(["Tab A mark"]);

    // A deletion in one tab is not undone by the other tab's next save.
    const [bookmark] = tabA.result.current.activeDocument!.bookmarks;
    act(() => tabA.result.current.removeBookmark(bookmark.id));
    await waitFor(async () => expect((await stored()).bookmarks).toHaveLength(0));
    act(() => tabB.result.current.addNote({ text: "Second note", quote: "two", textOffset: 30 }));
    await waitFor(async () => expect((await stored()).notes).toHaveLength(2));
    expect((await stored()).bookmarks).toEqual([]);

    // And tab A's next save keeps both of tab B's notes.
    act(() => tabA.result.current.addHighlight({ start: 0, end: 4, color: "yellow" }));
    await waitFor(async () => expect((await stored()).highlights).toHaveLength(1));
    expect((await stored()).notes.map((note) => note.text)).toEqual(["Tab B note", "Second note"]);
    tabA.unmount();
    tabB.unmount();
  });

  it("moves highlights with their words when the text is edited", async () => {
    const seed = "Keep this phrase. Drop these words. Keep that phrase.";
    const { result } = renderHook(() => useReaderLibrary(seed));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.addHighlight({ start: 0, end: 17, color: "yellow" }));
    act(() => result.current.addHighlight({ start: 18, end: 35, color: "blue" }));
    act(() => result.current.addHighlight({ start: 36, end: seed.length, color: "green" }));

    // The section editor knows the span it replaced; the hint narrows the scan to it.
    const edited = "Keep this phrase. Keep that phrase.";
    act(() => result.current.updateActiveText(edited, {
      preserveText: true,
      deferStructure: true,
      hint: { start: 18, previousEnd: 36, nextEnd: 18 },
    }));

    const highlights = result.current.activeDocument!.highlights!;
    expect(highlights.map(({ quote, color }) => ({ quote, color }))).toEqual([
      { quote: "Keep this phrase.", color: "yellow" },
      { quote: "Keep that phrase.", color: "green" },
    ]);
    for (const highlight of highlights) {
      expect(edited.slice(highlight.start, highlight.end)).toBe(highlight.quote);
    }
  });

  it("ignores an edit hint that does not describe the edit", async () => {
    const seed = "Alpha passage here. Beta passage here.";
    const { result } = renderHook(() => useReaderLibrary(seed));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.addHighlight({ start: 20, end: seed.length, color: "yellow" }));
    act(() => result.current.addBookmark({ label: "Beta", textOffset: 20, positionSec: 0 }));

    const edited = `Intro. ${seed}`;
    act(() => result.current.updateActiveText(edited, {
      preserveText: true,
      hint: { start: 30, previousEnd: 31, nextEnd: 31 },
    }));

    const document = result.current.activeDocument!;
    expect(edited.slice(document.highlights![0].start, document.highlights![0].end)).toBe("Beta passage here.");
    expect(document.bookmarks[0].textOffset).toBe(27);
  });

  it("flushes pending text and progress when the hook unmounts", async () => {
    const { result, unmount } = renderHook(() => useReaderLibrary("Original reader text."));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const id = result.current.activeDocument!.id;

    act(() => {
      result.current.updateActiveText("Flushed reader text.   ");
      result.current.updateProgress({ positionSec: 3, totalDurationSec: 12, textOffset: 7 });
    });
    unmount();

    await waitFor(async () => {
      const stored = (await listReaderDocuments()).find((document) => document.id === id);
      expect(stored?.text).toBe("Flushed reader text.");
      expect(stored?.progress.positionSec).toBe(3);
      expect(stored?.progress.textOffset).toBe(7);
    });
  });

  it("remembers a book's listening profile with the book and ignores an unchanged one", async () => {
    const { result } = renderHook(() => useReaderLibrary("Original reader text."));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const profile = { engine: "kokoro", voice: "af_nova", playbackRate: 1.25 };

    act(() => result.current.updateActiveListening(profile));
    const saved = result.current.activeDocument!;
    expect(saved.listening).toMatchObject(profile);
    expect(saved.updatedAt).toBeGreaterThan(saved.createdAt - 1);

    act(() => result.current.updateActiveListening(profile));
    expect(result.current.activeDocument).toBe(saved);

    await waitFor(async () => {
      const stored = (await listReaderDocuments()).find((document) => document.id === saved.id);
      expect(stored?.listening).toMatchObject(profile);
    }, { timeout: 2_000 });
  });

  describe("progress persistence", () => {
    it("throttles a moving position into small progress writes and never rewrites the book", async () => {
      const { saveDocument, saveProgress } = installProgressDesktopBridge();
      const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
      await waitFor(() => expect(result.current.loading).toBe(false));
      saveDocument.mockClear();

      vi.useFakeTimers();
      try {
        for (let step = 1; step <= 10; step += 1) {
          act(() => {
            result.current.updateProgress({ positionSec: step, totalDurationSec: 60, textOffset: step });
            vi.advanceTimersByTime(750);
          });
        }
        // 7.5 s in: one write fired at the 5 s mark with the position it had then.
        expect(saveProgress).toHaveBeenCalledTimes(1);
        expect(saveProgress.mock.calls[0][1]).toMatchObject({ positionSec: 7 });
        act(() => { vi.advanceTimersByTime(5_000); });
        expect(saveProgress).toHaveBeenCalledTimes(2);
        expect(saveProgress.mock.calls[1][1]).toMatchObject({ positionSec: 10 });
        expect(saveDocument).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("writes the position at once on flushProgress and when the page is hidden", async () => {
      const { saveProgress } = installProgressDesktopBridge();
      const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
      await waitFor(() => expect(result.current.loading).toBe(false));

      vi.useFakeTimers();
      try {
        act(() => result.current.updateProgress({ positionSec: 3, totalDurationSec: 9, textOffset: 2 }));
        expect(saveProgress).not.toHaveBeenCalled();
        act(() => result.current.flushProgress());
        expect(saveProgress).toHaveBeenCalledTimes(1);

        act(() => result.current.updateProgress({ positionSec: 4, totalDurationSec: 9, textOffset: 3 }));
        const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        visibility.mockRestore();
        expect(saveProgress).toHaveBeenCalledTimes(2);
        expect(saveProgress.mock.calls[1][1]).toMatchObject({ positionSec: 4 });
      } finally {
        vi.useRealTimers();
      }
    });

    it("flushes a pending position through the progress record on page hide", async () => {
      const { saveDocument, saveProgress } = installProgressDesktopBridge();
      const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
      await waitFor(() => expect(result.current.loading).toBe(false));
      saveDocument.mockClear();
      act(() => result.current.updateProgress({ positionSec: 8, totalDurationSec: 9, textOffset: 5 }));
      act(() => { window.dispatchEvent(new Event("pagehide")); });
      expect(saveProgress).toHaveBeenCalledTimes(1);
      expect(saveDocument).not.toHaveBeenCalled();
    });
  });

  it("flushes pending writes when the page is hidden without unmounting", async () => {
    const { saveDocument, releaseSaves } = installDeferredDesktopBridge();
    const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
    await waitFor(() => expect(result.current.loading).toBe(false));

    // Frozen debounce timers: only the page teardown can produce a write here,
    // which is what closing a tab or a desktop window does to them.
    vi.useFakeTimers();
    try {
      act(() => {
        result.current.updateActiveText("Hidden page reader text.   ");
        result.current.updateProgress({ positionSec: 5, totalDurationSec: 20, textOffset: 9 });
      });
      expect(saveDocument).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });

      expect(saveDocument).toHaveBeenCalledTimes(1);
      expect(saveDocument.mock.calls[0][0]).toMatchObject({
        text: "Hidden page reader text.",
        progress: expect.objectContaining({ positionSec: 5, textOffset: 9 }),
      });
    } finally {
      vi.useRealTimers();
      releaseSaves();
    }
  });

  it("does not repeat a hidden page's flush when the hook later unmounts", async () => {
    const { saveDocument, releaseSaves } = installDeferredDesktopBridge();
    const { result, unmount } = renderHook(() => useReaderLibrary("Ignored seed text."));
    await waitFor(() => expect(result.current.loading).toBe(false));

    vi.useFakeTimers();
    try {
      act(() => result.current.updateProgress({ positionSec: 4, totalDurationSec: 16, textOffset: 6 }));
      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });
      expect(saveDocument).toHaveBeenCalledTimes(1);

      // The unmount flush shares the drained timers, so it finds nothing left.
      unmount();
      expect(saveDocument).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      releaseSaves();
    }
  });

  it("answers a desktop flush request only once the flushed write has landed", async () => {
    const { saveDocument, requestFlush, releaseSaves } = installDeferredDesktopBridge();
    const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => result.current.updateActiveMetadata({ title: "Quit-time title" }));
    const acknowledged = vi.fn();
    void requestFlush().then(acknowledged);

    // The 500 ms metadata debounce is cut short by the flush, not waited out.
    await waitFor(() => expect(saveDocument).toHaveBeenCalledTimes(1));
    expect(saveDocument.mock.calls[0][0]).toMatchObject({ title: "Quit-time title" });
    expect(acknowledged).not.toHaveBeenCalled();

    releaseSaves();
    await waitFor(() => expect(acknowledged).toHaveBeenCalledTimes(1));
  });

  it("debounces metadata writes instead of storing the whole book per keystroke", async () => {
    const { result } = renderHook(() => useReaderLibrary("Original reader text."));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const id = result.current.activeDocument!.id;
    const originalTitle = result.current.activeDocument!.title;

    act(() => result.current.updateActiveMetadata({ title: "A" }));
    act(() => result.current.updateActiveMetadata({ title: "A much better title" }));
    await new Promise((resolve) => window.setTimeout(resolve, 100));
    expect((await listReaderDocuments()).find((document) => document.id === id)?.title).toBe(originalTitle);

    await waitFor(async () => {
      expect((await listReaderDocuments()).find((document) => document.id === id)?.title)
        .toBe("A much better title");
    });
  });

  it("selects and persists a replacement when the active document is deleted", async () => {
    const { result } = renderHook(() => useReaderLibrary("Original reader text."));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const originalId = result.current.activeDocument!.id;
    let createdId = "";
    await act(async () => {
      createdId = (await result.current.createDocument({ text: "Second reader document." })).id;
    });

    await act(async () => result.current.deleteDocument(createdId));

    expect(result.current.activeDocument?.id).toBe(originalId);
    expect(result.current.documents.map((document) => document.id)).toEqual([originalId]);
  });

  describe("deleting a book", () => {
    it("switches to another book at once, and persists the switch once the delete lands", async () => {
      const bridge = installTwoBookBridge();
      const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.activeDocument?.id).toBe("book-a");

      await act(async () => result.current.deleteDocument("book-a"));

      expect(result.current.documents.map((document) => document.id)).toEqual(["book-b"]);
      expect(result.current.activeDocument?.id).toBe("book-b");
      expect(bridge.setActiveDocumentId).toHaveBeenCalledWith("book-b");
    });

    it("brings the book back, and the Reader with it, when storage refuses the delete", async () => {
      const bridge = installTwoBookBridge();
      bridge.control.deleteError = new Error("disk full");
      const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
      await waitFor(() => expect(result.current.loading).toBe(false));

      let failure: unknown = null;
      await act(async () => {
        await result.current.deleteDocument("book-a").catch((cause: unknown) => { failure = cause; });
      });

      expect(failure).toEqual(new Error("disk full"));
      expect(result.current.documents.map((document) => document.id).sort()).toEqual(["book-a", "book-b"]);
      expect(result.current.activeDocument?.id).toBe("book-a");
      expect(bridge.setActiveDocumentId).not.toHaveBeenCalled();
    });

    it("never leaves the Reader blank while the delete is still running", async () => {
      const bridge = installTwoBookBridge();
      bridge.control.holdDocumentSaves = true;
      const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
      await waitFor(() => expect(result.current.loading).toBe(false));
      act(() => result.current.addBookmark({ label: "x", textOffset: 0, positionSec: 0 }));

      let deletion: Promise<void> = Promise.resolve();
      act(() => { deletion = result.current.deleteDocument("book-a"); });
      expect(result.current.activeDocument?.id).toBe("book-b");
      expect(bridge.deleteDocument).not.toHaveBeenCalled();

      bridge.release();
      await act(async () => deletion);
      expect(bridge.deleteDocument).toHaveBeenCalledWith("book-a");
    });

    it("does not let a save queued behind an earlier one write the book back after the delete", async () => {
      const bridge = installTwoBookBridge();
      bridge.control.holdDocumentSaves = true;
      const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
      await waitFor(() => expect(result.current.loading).toBe(false));
      // The first save is under way, the second waits behind it.
      act(() => {
        result.current.addBookmark({ label: "one", textOffset: 0, positionSec: 0 });
        result.current.addBookmark({ label: "two", textOffset: 1, positionSec: 0 });
      });
      expect(bridge.log.filter((entry) => entry === "save:book-a")).toHaveLength(1);

      let deletion: Promise<void> = Promise.resolve();
      act(() => { deletion = result.current.deleteDocument("book-a"); });
      bridge.release();
      await act(async () => deletion);
      await act(async () => { bridge.release(); await Promise.resolve(); });

      expect(bridge.log.filter((entry) => entry.endsWith("book-a"))).toEqual(["save:book-a", "delete:book-a"]);
    });

    it("drops audio saved for a book after it was deleted", async () => {
      const bridge = installTwoBookBridge();
      const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
      await waitFor(() => expect(result.current.loading).toBe(false));
      await act(async () => result.current.deleteDocument("book-a"));

      await act(async () => result.current.saveAudio(bookAudio("book-a")));

      expect(bridge.saveAudio).not.toHaveBeenCalled();
      expect(await result.current.loadAudio("book-a", "s0")).toBeNull();
    });
  });

  describe("flushing Reader audio", () => {
    it("runs registered flush handlers on a desktop flush request and waits for the audio they save", async () => {
      const bridge = installTwoBookBridge();
      bridge.control.holdAudioSaves = true;
      const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
      await waitFor(() => expect(result.current.loading).toBe(false));
      const handler = vi.fn(() => { void result.current.saveAudio(bookAudio("book-b")); });
      result.current.registerFlushHandler(handler);

      const acknowledged = vi.fn();
      void bridge.requestFlush().then(acknowledged);
      await waitFor(() => expect(bridge.saveAudio).toHaveBeenCalledTimes(1));
      expect(handler).toHaveBeenCalledTimes(1);
      await act(async () => { await Promise.resolve(); });
      expect(acknowledged).not.toHaveBeenCalled();

      bridge.release();
      await waitFor(() => expect(acknowledged).toHaveBeenCalledTimes(1));
    });

    it("runs handlers when the page is hidden, and not once they are unregistered", async () => {
      installTwoBookBridge();
      const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
      await waitFor(() => expect(result.current.loading).toBe(false));
      const handler = vi.fn();
      const unregister = result.current.registerFlushHandler(handler);

      act(() => { window.dispatchEvent(new Event("pagehide")); });
      expect(handler).toHaveBeenCalledTimes(1);

      unregister();
      act(() => { window.dispatchEvent(new Event("pagehide")); });
      expect(handler).toHaveBeenCalledTimes(1);
    });
  });

  it("evicts memory audio by last use instead of original write time", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const { result } = renderHook(() => useReaderLibrary("Memory-only reader."));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const makeAudio = (sectionId: string): CachedReaderAudio => {
      const audio = new Float32Array([Number(sectionId.slice(1))]).buffer;
      return {
        cacheKey: createReaderAudioCacheKey("memory-doc", sectionId),
        documentId: "memory-doc",
        chapterId: "chapter-1",
        sectionId,
        signature: sectionId,
        chunks: [{ audio, samplingRate: 24_000, text: sectionId, index: 0, total: 1 }],
        byteLength: audio.byteLength,
        currentTime: 0,
        playbackRate: 1,
        totalDuration: 1,
        updatedAt: Number(sectionId.slice(1)),
      };
    };

    for (let index = 0; index < 12; index += 1) {
      await result.current.saveAudio(makeAudio(`s${index}`));
    }
    expect(await result.current.loadAudio("memory-doc", "s0")).not.toBeNull();
    await result.current.saveAudio(makeAudio("s12"));

    expect(await result.current.loadAudio("memory-doc", "s1")).toBeNull();
    expect(await result.current.loadAudio("memory-doc", "s0")).not.toBeNull();
  });

  it("does not retain an audio entry larger than the renderer memory budget", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const { result } = renderHook(() => useReaderLibrary("Memory-only reader."));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const oversizedAudio = {
      byteLength: MAX_READER_AUDIO_MEMORY_CACHE_BYTES + 1,
    } as ArrayBuffer;
    const audio: CachedReaderAudio = {
      cacheKey: createReaderAudioCacheKey("memory-doc", "oversized"),
      documentId: "memory-doc",
      chapterId: "chapter-1",
      sectionId: "oversized",
      signature: "oversized",
      chunks: [{
        audio: oversizedAudio,
        samplingRate: 24_000,
        text: "Oversized",
        index: 0,
        total: 1,
      }],
      byteLength: oversizedAudio.byteLength,
      currentTime: 0,
      playbackRate: 1,
      totalDuration: 1,
      updatedAt: 1,
    };

    await result.current.saveAudio(audio);

    expect(await result.current.loadAudio("memory-doc", "oversized")).toBeNull();
  });

  // Both shutdown assertions run this exact sequence, so the "stays null" case
  // is only meaningful because the "Database is locked." case below proves the
  // same wait is long enough for a rejection to reach the error state.
  const autosaveRejection = async (cause: Error) => {
    const saveDocument = installFailingDesktopBridge(cause);
    const { result } = renderHook(() => useReaderLibrary("Ignored seed text."));
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => result.current.addBookmark({ label: "Autosave", textOffset: 2, positionSec: 1 }));

    await waitFor(() => expect(saveDocument).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    return result;
  };

  it("still reports an autosave failure that is not a shutdown", async () => {
    const result = await autosaveRejection(new Error("Database is locked."));
    expect(result.current.error).toBe("Database is locked.");
  });

  it("stays silent when an autosave loses the race with the quit-time worker shutdown", async () => {
    // The document channels arrive re-wrapped by ipcRenderer.invoke.
    const result = await autosaveRejection(new Error(
      "Error invoking remote method 'reader-library:save-document': Error: Reader library is shutting down.",
    ));
    expect(result.current.error).toBeNull();
  });

  it("stays silent when the worker client rejects an autosave during shutdown", async () => {
    const result = await autosaveRejection(new Error("Reader library worker is shutting down."));
    expect(result.current.error).toBeNull();
  });
});
