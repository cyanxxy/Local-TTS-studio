import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildReaderSections,
  calculateReaderProgress,
  chapterAtOffset,
  createReaderAudioCacheKey,
  createReaderBookmark,
  createReaderDocument,
  createReaderHighlight,
  createReaderNote,
  createReaderOffsetRebaser,
  getCachedReaderAudioByteLength,
  isReaderHighlightColor,
  normalizeReaderDocumentRecord,
  normalizeReaderText,
  readerSectionAtOffset,
  rebaseReaderChapters,
  rebaseReaderHighlights,
  structureTextChapters,
  type CachedReaderAudio,
  type ReaderDocumentInput,
  type ReaderDocumentRecord,
  type ReaderHighlight,
  type ReaderHighlightColor,
  type ReaderHighlightInput,
  type ReaderListeningProfile,
  type ReaderNote,
  type ReaderSection,
  type ReaderTextChangeHint,
} from "../lib/readerDocument";
import {
  deleteCachedReaderAudio,
  deleteReaderDocument,
  getActiveReaderDocumentId,
  getCachedReaderAudio,
  getCachedReaderAudioSignature,
  isReaderLibrarySupported,
  isReaderLibraryShutdownError,
  listReaderDocuments,
  MAX_READER_AUDIO_MEMORY_CACHE_BYTES,
  MAX_READER_AUDIO_MEMORY_CACHE_ENTRIES,
  mergeReaderDocumentEdits,
  saveCachedReaderAudio,
  saveReaderDocument,
  saveReaderProgress,
  setActiveReaderDocumentId,
} from "../lib/readerLibrary";

/**
 * How long reading progress waits before it is written. It is a throttle, not
 * a debounce: a position that keeps moving is still saved this often, and a
 * pause, a hidden window or a quit writes it at once.
 */
export const READER_PROGRESS_SAVE_INTERVAL_MS = 5_000;

interface ProgressUpdate {
  positionSec: number;
  totalDurationSec: number;
  textOffset: number;
}

export interface UpdateActiveTextOptions {
  /** Store the text exactly as given instead of normalizing it. */
  preserveText?: boolean;
  /** Keep the chapter structure until `finalizeActiveTextEdit` (an editor session is open). */
  deferStructure?: boolean;
  /** Where the edit falls, when the caller knows; see `ReaderTextChangeHint`. */
  hint?: ReaderTextChangeHint;
}

function byReadingOrder(a: ReaderHighlight, b: ReaderHighlight): number {
  return a.start - b.start || a.end - b.end;
}

export interface UseReaderLibraryReturn {
  documents: ReaderDocumentRecord[];
  activeDocument: ReaderDocumentRecord | null;
  loading: boolean;
  error: string | null;
  persistent: boolean;
  createDocument: (input: ReaderDocumentInput) => Promise<ReaderDocumentRecord>;
  openDocument: (id: string) => Promise<ReaderDocumentRecord>;
  deleteDocument: (id: string) => Promise<void>;
  updateActiveText: (text: string, options?: UpdateActiveTextOptions) => void;
  finalizeActiveTextEdit: (documentId?: string) => void;
  updateActiveMetadata: (patch: Pick<Partial<ReaderDocumentRecord>, "title" | "author" | "description" | "language">) => void;
  updateProgress: (update: ProgressUpdate) => void;
  /** Remembers how the active book is listened to; see `ReaderListeningProfile`. */
  updateActiveListening: (profile: Omit<ReaderListeningProfile, "updatedAt">) => void;
  /** Writes the active book's reading position now, ahead of the usual throttle. */
  flushProgress: () => void;
  addBookmark: (input: { label: string; textOffset: number; positionSec: number }) => void;
  removeBookmark: (bookmarkId: string) => void;
  addNote: (input: { text: string; quote: string; textOffset: number }) => void;
  updateNote: (noteId: string, text: string) => void;
  removeNote: (noteId: string) => void;
  /** Highlights `[start, end)` of the active document; a range with no words in it is ignored. */
  addHighlight: (input: ReaderHighlightInput) => void;
  updateHighlight: (highlightId: string, patch: { color: ReaderHighlightColor }) => void;
  removeHighlight: (highlightId: string) => void;
  saveAudio: (audio: CachedReaderAudio) => Promise<void>;
  loadAudio: (documentId: string, sectionId: string) => Promise<CachedReaderAudio | null>;
  /** Whether a finished section is already saved under `signature`; reads no PCM from storage. */
  hasAudio: (documentId: string, sectionId: string, signature: string) => Promise<boolean>;
  clearAudio: (documentId: string, sectionId?: string) => Promise<void>;
  /**
   * Runs `handler` whenever the library flushes pending writes (the page is
   * hidden or closed, the Reader unmounts, the desktop shell asks before it
   * quits), so state held outside the library, such as the section audio still
   * waiting on its save timer, goes out with them. A handler issues its writes
   * through this library; the flush then waits for them. Returns the
   * unregister function.
   */
  registerFlushHandler: (handler: () => void) => () => void;
}

function sortDocuments(documents: readonly ReaderDocumentRecord[]): ReaderDocumentRecord[] {
  return [...documents].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt || b.updatedAt - a.updatedAt);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rememberReaderAudio(
  cache: Map<string, CachedReaderAudio>,
  audio: CachedReaderAudio,
): CachedReaderAudio {
  const cacheKey = createReaderAudioCacheKey(audio.documentId, audio.sectionId);
  const normalized = {
    ...audio,
    cacheKey,
    byteLength: getCachedReaderAudioByteLength(audio.chunks),
  };
  cache.delete(cacheKey);

  // An entry larger than the whole memory budget cannot be made compliant by
  // evicting neighbours. Persist it to disk when available, but do not pin a
  // chapter-sized PCM payload in renderer memory.
  if (normalized.byteLength > MAX_READER_AUDIO_MEMORY_CACHE_BYTES) {
    return normalized;
  }

  cache.set(cacheKey, normalized);

  const entries = [...cache.entries()];
  let totalBytes = entries.reduce((total, [, entry]) => total + entry.byteLength, 0);
  let totalEntries = entries.length;
  for (const [entryKey, entry] of entries) {
    if (
      totalBytes <= MAX_READER_AUDIO_MEMORY_CACHE_BYTES
      && totalEntries <= MAX_READER_AUDIO_MEMORY_CACHE_ENTRIES
    ) break;
    if (entryKey === cacheKey) continue;
    cache.delete(entryKey);
    totalBytes -= entry.byteLength;
    totalEntries -= 1;
  }
  return normalized;
}

interface InitializedReaderLibrary {
  documents: ReaderDocumentRecord[];
  activeDocumentId: string | null;
}

function nextReaderDocumentUpdatedAt(document: ReaderDocumentRecord): number {
  return Math.max(
    Date.now(),
    document.updatedAt + 1,
    document.progress.updatedAt + 1,
  );
}

function structurePendingTextDocument(document: ReaderDocumentRecord): ReaderDocumentRecord {
  return normalizeReaderDocumentRecord({
    ...document,
    chapters: document.sourceType === "epub" || document.sourceType === "url"
      ? document.chapters
      : structureTextChapters(document.text, document.title),
    updatedAt: nextReaderDocumentUpdatedAt(document),
  });
}

let persistentInitialization: Promise<InitializedReaderLibrary> | null = null;

function initializePersistentReaderLibrary(seedText: string): Promise<InitializedReaderLibrary> {
  if (persistentInitialization) return persistentInitialization;
  const initialization = (async () => {
    let documents = await listReaderDocuments();
    let activeDocumentId = await getActiveReaderDocumentId();
    if (documents.length === 0) {
      const seed = createReaderDocument({ text: seedText, sourceType: "text" });
      documents = [seed];
      activeDocumentId = seed.id;
      await saveReaderDocument(seed);
      await setActiveReaderDocumentId(seed.id);
    }
    if (!documents.some((document) => document.id === activeDocumentId)) {
      activeDocumentId = documents[0]?.id ?? null;
    }
    return { documents, activeDocumentId };
  })();
  persistentInitialization = initialization;
  void initialization.then(
    () => {
      if (persistentInitialization === initialization) persistentInitialization = null;
    },
    () => {
      if (persistentInitialization === initialization) persistentInitialization = null;
    },
  );
  return initialization;
}

export function useReaderLibrary(seedText: string): UseReaderLibraryReturn {
  const persistent = isReaderLibrarySupported();
  const [documents, setDocuments] = useState<ReaderDocumentRecord[]>([]);
  const [activeDocumentId, setActiveDocumentIdState] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const documentsRef = useRef(documents);
  const activeDocumentIdRef = useRef(activeDocumentId);
  const textSaveTimersRef = useRef(new Map<string, number>());
  const pendingTextStructureIdsRef = useRef(new Set<string>());
  const progressSaveTimersRef = useRef(new Map<string, number>());
  const documentSaveTimersRef = useRef(new Map<string, number>());
  const memoryAudioRef = useRef(new Map<string, CachedReaderAudio>());
  const inFlightSavesRef = useRef(new Set<Promise<void>>());
  // The version of each book this tab last read from or wrote to storage: the
  // base a save merges another tab's edits against.
  const storedBaseRef = useRef(new Map<string, ReaderDocumentRecord>());
  const documentSaveChainsRef = useRef(new Map<string, Promise<void>>());
  // Books being (or already) deleted: a save that was queued before the delete
  // must not write the book back, nor remember it as stored.
  const deletedIdsRef = useRef(new Set<string>());
  const flushHandlersRef = useRef(new Set<() => void>());
  const sectionsRef = useRef(new Map<string, {
    text: string;
    chapters: ReaderDocumentRecord["chapters"];
    sections: ReaderSection[];
  }>());

  const sectionsForDocument = useCallback((document: ReaderDocumentRecord): ReaderSection[] => {
    const cached = sectionsRef.current.get(document.id);
    if (cached?.text === document.text && cached.chapters === document.chapters) return cached.sections;
    const sections = buildReaderSections(document.text, document.chapters);
    sectionsRef.current.set(document.id, { text: document.text, chapters: document.chapters, sections });
    return sections;
  }, []);

  // `documentsRef` and `activeDocumentIdRef` are not synced from state: every
  // `setDocuments` / `setActiveDocumentIdState` call below writes its ref in
  // the same step, so the ref is always at least as new as the state. Copying
  // state back in an effect could only revert a newer direct write.

  const reportError = useCallback((cause: unknown) => {
    if (isReaderLibraryShutdownError(cause)) return;
    setError(errorMessage(cause));
  }, []);

  // A flush has to be able to tell the desktop shell when the writes it issued
  // have actually landed, so every fire-and-forget save stays observable until
  // it settles.
  const trackSave = useCallback((save: Promise<void>): Promise<void> => {
    const tracked = save.catch(reportError).finally(() => {
      inFlightSavesRef.current.delete(tracked);
    });
    inFlightSavesRef.current.add(tracked);
    return tracked;
  }, [reportError]);

  // Saves of one book run one at a time, each against the version the one
  // before stored, so a merge never mistakes this tab's own earlier save for
  // another tab's edit. With none in flight the write is issued at once, which
  // a page-teardown flush relies on.
  const saveDocument = useCallback((document: ReaderDocumentRecord): Promise<void> => {
    const chains = documentSaveChainsRef.current;
    const write = async () => {
      if (deletedIdsRef.current.has(document.id)) return;
      const stored = await saveReaderDocument(document, storedBaseRef.current.get(document.id) ?? null);
      if (deletedIdsRef.current.has(document.id)) return;
      storedBaseRef.current.set(document.id, stored);
      if (stored === document) return;
      // Another tab's edits were merged in. Carry them into this tab's copy,
      // over anything edited here since this save was issued.
      const current = documentsRef.current.find((entry) => entry.id === document.id);
      if (!current) return;
      const next = current === document ? stored : mergeReaderDocumentEdits(document, current, stored);
      const nextDocuments = sortDocuments([
        next,
        ...documentsRef.current.filter((entry) => entry.id !== document.id),
      ]);
      documentsRef.current = nextDocuments;
      setDocuments(nextDocuments);
    };
    const previous = chains.get(document.id);
    const save = previous ? previous.catch(() => undefined).then(write) : write();
    chains.set(document.id, save);
    const release = () => {
      if (chains.get(document.id) === save) chains.delete(document.id);
    };
    save.then(release, release);
    return save;
  }, []);

  const persistDocument = useCallback((document: ReaderDocumentRecord) => {
    if (!persistent) return;
    void trackSave(saveDocument(document));
  }, [persistent, saveDocument, trackSave]);

  // Reading position is the one thing that changes while a book plays, so it
  // is stored as its own small record instead of rewriting the whole book.
  const persistProgress = useCallback((document: ReaderDocumentRecord) => {
    if (!persistent || deletedIdsRef.current.has(document.id)) return;
    void trackSave(saveReaderProgress(document.id, document.progress, document));
  }, [persistent, trackSave]);

  const replaceDocument = useCallback((document: ReaderDocumentRecord, persist = true) => {
    const nextDocuments = sortDocuments([
      document,
      ...documentsRef.current.filter((entry) => entry.id !== document.id),
    ]);
    documentsRef.current = nextDocuments;
    setDocuments(nextDocuments);
    if (persist) persistDocument(document);
  }, [persistDocument]);

  const scheduleDocumentPersist = useCallback((id: string, delay = 500) => {
    const pendingTimer = documentSaveTimersRef.current.get(id);
    if (pendingTimer !== undefined) window.clearTimeout(pendingTimer);
    const timer = window.setTimeout(() => {
      documentSaveTimersRef.current.delete(id);
      const latest = documentsRef.current.find((document) => document.id === id);
      if (latest) persistDocument(latest);
    }, delay);
    documentSaveTimersRef.current.set(id, timer);
  }, [persistDocument]);

  useEffect(() => {
    let cancelled = false;
    const initialize = async () => {
      try {
        let loaded: ReaderDocumentRecord[];
        let activeId: string | null;
        if (persistent) {
          const initialized = await initializePersistentReaderLibrary(seedText);
          loaded = initialized.documents;
          activeId = initialized.activeDocumentId;
          if (!cancelled) storedBaseRef.current = new Map(loaded.map((document) => [document.id, document]));
        } else {
          const seed = createReaderDocument({ text: seedText, sourceType: "text" });
          loaded = [seed];
          activeId = seed.id;
        }
        if (!loaded.some((document) => document.id === activeId)) activeId = loaded[0]?.id ?? null;
        if (!cancelled) {
          setDocuments(sortDocuments(loaded));
          documentsRef.current = sortDocuments(loaded);
          activeDocumentIdRef.current = activeId;
          setActiveDocumentIdState(activeId);
          setError(null);
        }
      } catch (cause) {
        if (!cancelled) {
          const seed = createReaderDocument({ text: seedText, sourceType: "text" });
          setDocuments([seed]);
          documentsRef.current = [seed];
          activeDocumentIdRef.current = seed.id;
          setActiveDocumentIdState(seed.id);
          reportError(cause);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void initialize();
    return () => {
      cancelled = true;
    };
  }, [persistent, reportError, seedText]);

  /**
   * Writes out everything still waiting behind a debounce timer and resolves
   * once those writes have settled. Teardown never lets the timers fire, so
   * this runs on unmount, on `pagehide`, and when the desktop shell asks for a
   * flush before it closes the Reader worker. Draining the timers first makes
   * a second call a no-op, so overlapping teardown paths cannot double-write.
   */
  const flushPendingWrites = useCallback((): Promise<void> => {
    const pendingTextIds = new Set([
      ...pendingTextStructureIdsRef.current,
      ...textSaveTimersRef.current.keys(),
    ]);
    const pendingDocumentIds = new Set(documentSaveTimersRef.current.keys());
    const pendingIds = new Set([
      ...pendingTextIds,
      ...progressSaveTimersRef.current.keys(),
      ...documentSaveTimersRef.current.keys(),
    ]);
    for (const timer of textSaveTimersRef.current.values()) window.clearTimeout(timer);
    for (const timer of progressSaveTimersRef.current.values()) window.clearTimeout(timer);
    for (const timer of documentSaveTimersRef.current.values()) window.clearTimeout(timer);
    textSaveTimersRef.current.clear();
    pendingTextStructureIdsRef.current.clear();
    progressSaveTimersRef.current.clear();
    documentSaveTimersRef.current.clear();

    // Before the in-flight set is read below, so what they write is awaited.
    for (const handler of [...flushHandlersRef.current]) {
      try {
        handler();
      } catch (cause) {
        reportError(cause);
      }
    }

    if (!persistent) return Promise.resolve();
    for (const id of pendingIds) {
      const latest = documentsRef.current.find((document) => document.id === id);
      if (!latest) continue;
      if (!pendingTextIds.has(id) && !pendingDocumentIds.has(id)) {
        persistProgress(latest);
        continue;
      }
      const flushed = pendingTextIds.has(id) ? structurePendingTextDocument(latest) : latest;
      void trackSave(saveDocument(flushed));
    }
    // Autosaves started before the flush are just as unsaved as the debounced
    // ones, so wait on the whole in-flight set rather than only what this call
    // issued.
    return Promise.allSettled([...inFlightSavesRef.current]).then(() => undefined);
  }, [persistProgress, persistent, reportError, saveDocument, trackSave]);

  const registerFlushHandler = useCallback((handler: () => void) => {
    flushHandlersRef.current.add(handler);
    return () => {
      flushHandlersRef.current.delete(handler);
    };
  }, []);

  useEffect(() => {
    // React unmount is not part of closing a window or a browser tab, so the
    // flush has to hang off the page teardown event as well. Fire-and-forget:
    // the requests are dispatched before the page goes away, and on desktop
    // main completes them without the renderer.
    const flushOnPageHide = () => {
      void flushPendingWrites();
    };
    window.addEventListener("pagehide", flushOnPageHide);
    return () => {
      window.removeEventListener("pagehide", flushOnPageHide);
      void flushPendingWrites();
    };
  }, [flushPendingWrites]);

  useEffect(() => {
    // Quitting the desktop app blocks the window teardown, so `pagehide` never
    // runs; main asks for the flush instead and waits for this promise.
    const bridge = typeof window !== "undefined" ? window.electron?.readerLibrary : undefined;
    if (!bridge?.subscribeFlushRequests) return;
    return bridge.subscribeFlushRequests(() => flushPendingWrites());
  }, [flushPendingWrites]);

  const activeDocument = useMemo(
    () => documents.find((document) => document.id === activeDocumentId) ?? null,
    [activeDocumentId, documents],
  );

  const createDocument = useCallback(async (input: ReaderDocumentInput) => {
    const document = createReaderDocument(input);
    replaceDocument(document, false);
    activeDocumentIdRef.current = document.id;
    setActiveDocumentIdState(document.id);
    if (persistent) {
      await saveDocument(document);
      await setActiveReaderDocumentId(document.id);
    }
    return document;
  }, [persistent, replaceDocument, saveDocument]);

  const openDocument = useCallback(async (id: string) => {
    const existing = documentsRef.current.find((document) => document.id === id);
    if (!existing) throw new Error("The selected document no longer exists.");
    const opened = { ...existing, lastOpenedAt: Date.now() };
    replaceDocument(opened, false);
    activeDocumentIdRef.current = id;
    setActiveDocumentIdState(id);
    if (persistent) {
      await saveDocument(opened);
      await setActiveReaderDocumentId(id);
    }
    return opened;
  }, [persistent, replaceDocument, saveDocument]);

  const deleteDocument = useCallback(async (id: string) => {
    const removed = documentsRef.current.find((document) => document.id === id) ?? null;
    const wasActive = activeDocumentIdRef.current === id;
    // From here nothing may write this book again: a save queued behind an
    // earlier one, a debounce timer, a progress or audio write.
    deletedIdsRef.current.add(id);
    for (const timers of [textSaveTimersRef, progressSaveTimersRef, documentSaveTimersRef]) {
      const timer = timers.current.get(id);
      if (timer !== undefined) window.clearTimeout(timer);
      timers.current.delete(id);
    }
    pendingTextStructureIdsRef.current.delete(id);
    for (const [cacheKey, audio] of memoryAudioRef.current) {
      if (audio.documentId === id) memoryAudioRef.current.delete(cacheKey);
    }
    sectionsRef.current.delete(id);

    // The state moves first, and the switch to another book with it: the
    // Reader never keeps showing a book that is going away, and it cannot be
    // left blank by a storage failure further down.
    const remaining = sortDocuments(documentsRef.current.filter((document) => document.id !== id));
    let replacement = wasActive ? remaining[0] ?? null : null;
    let placeholder: ReaderDocumentRecord | null = null;
    if (wasActive && !replacement) {
      placeholder = createReaderDocument({ text: "Start a new document here.", sourceType: "text" });
      replacement = placeholder;
    }
    const nextDocuments = placeholder ? [placeholder] : remaining;
    documentsRef.current = nextDocuments;
    setDocuments(nextDocuments);
    if (replacement) {
      activeDocumentIdRef.current = replacement.id;
      setActiveDocumentIdState(replacement.id);
    }
    if (!persistent) return;

    try {
      // Writes already under way land first, so the delete is what is left.
      await Promise.allSettled([...inFlightSavesRef.current]);
      await deleteReaderDocument(id);
    } catch (cause) {
      // Still in storage, so still in the library: bring it back, and the
      // book that was open with it unless the listener has moved on.
      deletedIdsRef.current.delete(id);
      if (removed && !documentsRef.current.some((document) => document.id === id)) {
        const restored = sortDocuments([
          removed,
          ...documentsRef.current.filter((document) => document.id !== placeholder?.id),
        ]);
        documentsRef.current = restored;
        setDocuments(restored);
        if (replacement && activeDocumentIdRef.current === replacement.id) {
          activeDocumentIdRef.current = id;
          setActiveDocumentIdState(id);
        }
        // Whatever its timers still held was dropped above.
        persistDocument(removed);
      }
      throw cause;
    }
    storedBaseRef.current.delete(id);
    if (placeholder) await saveDocument(placeholder);
    if (replacement) await setActiveReaderDocumentId(replacement.id);
  }, [persistDocument, persistent, saveDocument]);

  const finalizeActiveTextEdit = useCallback((documentId?: string) => {
    const id = documentId ?? activeDocumentIdRef.current;
    if (!id || !pendingTextStructureIdsRef.current.has(id)) return;
    const timer = textSaveTimersRef.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    textSaveTimersRef.current.delete(id);
    pendingTextStructureIdsRef.current.delete(id);
    const latest = documentsRef.current.find((document) => document.id === id);
    if (latest) replaceDocument(structurePendingTextDocument(latest));
  }, [replaceDocument]);

  const updateActiveText = useCallback((
    text: string,
    { preserveText = false, deferStructure = false, hint }: UpdateActiveTextOptions = {},
  ) => {
    const id = activeDocumentIdRef.current;
    if (!id) return;
    const current = documentsRef.current.find((document) => document.id === id);
    const nextText = preserveText ? text : normalizeReaderText(text);
    if (!current || current.text === nextText) return;
    const now = nextReaderDocumentUpdatedAt(current);
    // One scan finds the edit; the chapter rebase below reuses it.
    const rebaseOffset = createReaderOffsetRebaser(current.text, nextText, hint);
    const next = {
      ...current,
      text: nextText,
      // The editor owns a frozen section range until it exits. Even a
      // best-effort chapter rebase can collapse or redirect that range when a
      // draft adds headings at both ends, so keep the complete structure
      // untouched for the whole deferred session.
      chapters: deferStructure
        ? current.chapters
        : rebaseReaderChapters(current.text, nextText, current.chapters, current.title),
      progress: {
        ...current.progress,
        textOffset: rebaseOffset(current.progress.textOffset),
        percent: calculateReaderProgress(nextText.length, rebaseOffset(current.progress.textOffset), 0, 0),
        updatedAt: now,
      },
      bookmarks: current.bookmarks.map((bookmark) => ({
        ...bookmark,
        textOffset: rebaseOffset(bookmark.textOffset),
      })),
      notes: current.notes.map((note) => ({
        ...note,
        textOffset: rebaseOffset(note.textOffset),
      })),
      ...(current.highlights
        ? { highlights: rebaseReaderHighlights(current.text, nextText, current.highlights, hint) }
        : {}),
      updatedAt: now,
    };
    replaceDocument(next, false);
    pendingTextStructureIdsRef.current.add(id);
    const pendingTimer = textSaveTimersRef.current.get(id);
    if (pendingTimer !== undefined) window.clearTimeout(pendingTimer);
    textSaveTimersRef.current.delete(id);
    if (deferStructure) {
      scheduleDocumentPersist(id, 1_000);
      return;
    }
    const timer = window.setTimeout(() => {
      finalizeActiveTextEdit(id);
    }, 300);
    textSaveTimersRef.current.set(id, timer);
  }, [finalizeActiveTextEdit, replaceDocument, scheduleDocumentPersist]);

  const updateActiveMetadata = useCallback((patch: Pick<Partial<ReaderDocumentRecord>, "title" | "author" | "description" | "language">) => {
    const current = documentsRef.current.find((document) => document.id === activeDocumentIdRef.current);
    if (!current) return;
    replaceDocument({ ...current, ...patch, updatedAt: nextReaderDocumentUpdatedAt(current) }, false);
    scheduleDocumentPersist(current.id);
  }, [replaceDocument, scheduleDocumentPersist]);

  const updateActiveListening = useCallback((profile: Omit<ReaderListeningProfile, "updatedAt">) => {
    const current = documentsRef.current.find((document) => document.id === activeDocumentIdRef.current);
    if (!current) return;
    const previous = current.listening;
    if (
      previous
      && previous.engine === profile.engine
      && previous.voice === profile.voice
      && previous.language === profile.language
      && previous.quality === profile.quality
      && previous.playbackRate === profile.playbackRate
    ) return;
    const updatedAt = nextReaderDocumentUpdatedAt(current);
    replaceDocument({ ...current, listening: { ...profile, updatedAt }, updatedAt }, false);
    scheduleDocumentPersist(current.id);
  }, [replaceDocument, scheduleDocumentPersist]);

  const updateProgress = useCallback((update: ProgressUpdate) => {
    const id = activeDocumentIdRef.current;
    if (!id) return;
    const current = documentsRef.current.find((document) => document.id === id);
    if (!current) return;
    const textOffset = Math.max(0, Math.min(current.text.length, update.textOffset));
    const chapter = chapterAtOffset(current.chapters, textOffset);
    const section = readerSectionAtOffset(sectionsForDocument(current), textOffset);
    const updatedAt = nextReaderDocumentUpdatedAt(current);
    const next = {
      ...current,
      progress: {
        positionSec: Math.max(0, update.positionSec),
        totalDurationSec: Math.max(0, update.totalDurationSec),
        textOffset,
        chapterId: chapter?.id ?? null,
        sectionId: section?.id ?? null,
        percent: calculateReaderProgress(
          current.text.length,
          textOffset,
          update.positionSec,
          update.totalDurationSec,
        ),
        updatedAt,
      },
    };
    replaceDocument(next, false);
    // The first unsaved position starts the clock; later ones ride along.
    if (progressSaveTimersRef.current.has(id)) return;
    const timer = window.setTimeout(() => {
      progressSaveTimersRef.current.delete(id);
      const latest = documentsRef.current.find((document) => document.id === id);
      if (latest) persistProgress(latest);
    }, READER_PROGRESS_SAVE_INTERVAL_MS);
    progressSaveTimersRef.current.set(id, timer);
  }, [persistProgress, replaceDocument, sectionsForDocument]);

  const flushProgress = useCallback(() => {
    const id = activeDocumentIdRef.current;
    if (!id) return;
    const timer = progressSaveTimersRef.current.get(id);
    if (timer === undefined) return;
    window.clearTimeout(timer);
    progressSaveTimersRef.current.delete(id);
    const latest = documentsRef.current.find((document) => document.id === id);
    if (latest) persistProgress(latest);
  }, [persistProgress]);

  useEffect(() => {
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") flushProgress();
    };
    document.addEventListener("visibilitychange", flushWhenHidden);
    return () => document.removeEventListener("visibilitychange", flushWhenHidden);
  }, [flushProgress]);

  const addBookmark = useCallback((input: { label: string; textOffset: number; positionSec: number }) => {
    const current = documentsRef.current.find((document) => document.id === activeDocumentIdRef.current);
    if (!current) return;
    const chapter = chapterAtOffset(current.chapters, input.textOffset);
    const section = readerSectionAtOffset(sectionsForDocument(current), input.textOffset);
    const bookmark = createReaderBookmark({
      label: input.label.trim() || chapter?.title || `Bookmark ${current.bookmarks.length + 1}`,
      textOffset: input.textOffset,
      chapterId: chapter?.id ?? null,
      sectionId: section?.id ?? null,
      positionSec: input.positionSec,
    });
    replaceDocument({
      ...current,
      bookmarks: [...current.bookmarks, bookmark],
      updatedAt: nextReaderDocumentUpdatedAt(current),
    });
  }, [replaceDocument, sectionsForDocument]);

  const removeBookmark = useCallback((bookmarkId: string) => {
    const current = documentsRef.current.find((document) => document.id === activeDocumentIdRef.current);
    if (!current) return;
    replaceDocument({
      ...current,
      bookmarks: current.bookmarks.filter((bookmark) => bookmark.id !== bookmarkId),
      updatedAt: nextReaderDocumentUpdatedAt(current),
    });
  }, [replaceDocument]);

  const addNote = useCallback((input: { text: string; quote: string; textOffset: number }) => {
    const current = documentsRef.current.find((document) => document.id === activeDocumentIdRef.current);
    if (!current || !input.text.trim()) return;
    const chapter = chapterAtOffset(current.chapters, input.textOffset);
    const section = readerSectionAtOffset(sectionsForDocument(current), input.textOffset);
    const note = createReaderNote({
      text: input.text.trim(),
      quote: input.quote.trim().slice(0, 500),
      textOffset: input.textOffset,
      chapterId: chapter?.id ?? null,
      sectionId: section?.id ?? null,
    });
    replaceDocument({
      ...current,
      notes: [...current.notes, note],
      updatedAt: nextReaderDocumentUpdatedAt(current),
    });
  }, [replaceDocument, sectionsForDocument]);

  const updateNote = useCallback((noteId: string, text: string) => {
    const current = documentsRef.current.find((document) => document.id === activeDocumentIdRef.current);
    if (!current) return;
    const updatedAt = nextReaderDocumentUpdatedAt(current);
    const notes: ReaderNote[] = current.notes.map((note) => note.id === noteId
      ? { ...note, text, updatedAt }
      : note);
    replaceDocument({ ...current, notes, updatedAt }, false);
    scheduleDocumentPersist(current.id);
  }, [replaceDocument, scheduleDocumentPersist]);

  const removeNote = useCallback((noteId: string) => {
    const current = documentsRef.current.find((document) => document.id === activeDocumentIdRef.current);
    if (!current) return;
    replaceDocument({
      ...current,
      notes: current.notes.filter((note) => note.id !== noteId),
      updatedAt: nextReaderDocumentUpdatedAt(current),
    });
  }, [replaceDocument]);

  const addHighlight = useCallback((input: ReaderHighlightInput) => {
    const current = documentsRef.current.find((document) => document.id === activeDocumentIdRef.current);
    if (!current) return;
    const highlight = createReaderHighlight(current.text, input);
    if (!highlight) return;
    replaceDocument({
      ...current,
      highlights: [...(current.highlights ?? []), highlight].sort(byReadingOrder),
      updatedAt: nextReaderDocumentUpdatedAt(current),
    });
  }, [replaceDocument]);

  const updateHighlight = useCallback((highlightId: string, patch: { color: ReaderHighlightColor }) => {
    const current = documentsRef.current.find((document) => document.id === activeDocumentIdRef.current);
    if (!current?.highlights || !isReaderHighlightColor(patch.color)) return;
    const target = current.highlights.find((highlight) => highlight.id === highlightId);
    if (!target || target.color === patch.color) return;
    const updatedAt = nextReaderDocumentUpdatedAt(current);
    replaceDocument({
      ...current,
      highlights: current.highlights.map((highlight) => highlight === target
        ? { ...highlight, color: patch.color, updatedAt }
        : highlight),
      updatedAt,
    });
  }, [replaceDocument]);

  const removeHighlight = useCallback((highlightId: string) => {
    const current = documentsRef.current.find((document) => document.id === activeDocumentIdRef.current);
    if (!current?.highlights?.some((highlight) => highlight.id === highlightId)) return;
    replaceDocument({
      ...current,
      highlights: current.highlights.filter((highlight) => highlight.id !== highlightId),
      updatedAt: nextReaderDocumentUpdatedAt(current),
    });
  }, [replaceDocument]);

  // Audio saves are awaited by a flush like any other write, but still reject
  // to their caller, which knows what to retry.
  const saveAudio = useCallback(async (audio: CachedReaderAudio) => {
    if (deletedIdsRef.current.has(audio.documentId)) return;
    const normalized = rememberReaderAudio(memoryAudioRef.current, audio);
    if (!persistent) return;
    const save = saveCachedReaderAudio(normalized);
    const settled: Promise<void> = save.then(() => undefined, () => undefined).finally(() => {
      inFlightSavesRef.current.delete(settled);
    });
    inFlightSavesRef.current.add(settled);
    await save;
  }, [persistent]);

  const loadAudio = useCallback(async (documentId: string, sectionId: string) => {
    const cacheKey = createReaderAudioCacheKey(documentId, sectionId);
    const memory = memoryAudioRef.current.get(cacheKey);
    if (memory) return rememberReaderAudio(memoryAudioRef.current, memory);
    if (!persistent) return null;
    const audio = await getCachedReaderAudio(documentId, sectionId);
    return audio ? rememberReaderAudio(memoryAudioRef.current, audio) : null;
  }, [persistent]);

  const hasAudio = useCallback(async (documentId: string, sectionId: string, signature: string) => {
    const memory = memoryAudioRef.current.get(createReaderAudioCacheKey(documentId, sectionId));
    if (memory) return memory.synthesisComplete === true && memory.signature === signature;
    if (!persistent) return false;
    return (await getCachedReaderAudioSignature(documentId, sectionId)) === signature;
  }, [persistent]);

  const clearAudio = useCallback(async (documentId: string, sectionId?: string) => {
    if (sectionId) {
      memoryAudioRef.current.delete(createReaderAudioCacheKey(documentId, sectionId));
    } else {
      for (const [cacheKey, audio] of memoryAudioRef.current) {
        if (audio.documentId === documentId) memoryAudioRef.current.delete(cacheKey);
      }
    }
    if (persistent) await deleteCachedReaderAudio(documentId, sectionId);
  }, [persistent]);

  return useMemo(() => ({
    documents,
    activeDocument,
    loading,
    error,
    persistent,
    createDocument,
    openDocument,
    deleteDocument,
    updateActiveText,
    finalizeActiveTextEdit,
    updateActiveMetadata,
    updateProgress,
    updateActiveListening,
    flushProgress,
    addBookmark,
    removeBookmark,
    addNote,
    updateNote,
    removeNote,
    addHighlight,
    updateHighlight,
    removeHighlight,
    saveAudio,
    loadAudio,
    hasAudio,
    clearAudio,
    registerFlushHandler,
  }), [
    activeDocument,
    addBookmark,
    addHighlight,
    addNote,
    clearAudio,
    createDocument,
    deleteDocument,
    documents,
    error,
    finalizeActiveTextEdit,
    hasAudio,
    loadAudio,
    loading,
    openDocument,
    persistent,
    registerFlushHandler,
    removeBookmark,
    removeHighlight,
    removeNote,
    saveAudio,
    updateActiveMetadata,
    updateActiveText,
    updateHighlight,
    updateNote,
    updateProgress,
    updateActiveListening,
    flushProgress,
  ]);
}
