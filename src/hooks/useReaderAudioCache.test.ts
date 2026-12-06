import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAudioSignature,
  buildLegacyAudioSignature,
  buildReaderSections,
  createReaderAudioCacheKey,
  createReaderDocument,
  type CachedReaderAudio,
  type CachedReaderAudioChunk,
} from "../lib/readerDocument";
import type { AudioSegment as ReaderSegment } from "../lib/audioTimeline";
import {
  READER_AUDIO_SAVE_DELAY_MS,
  READER_STREAMING_SAVE_INTERVAL_MS,
  useReaderAudioCache,
} from "./useReaderAudioCache";

const document = createReaderDocument({
  id: "cache-book",
  text: "A paragraph long enough to fill several sections. ".repeat(900),
});
const sections = buildReaderSections(document.text, document.chapters);
const legacy = { voice: "af_heart", quality: 5, tuning: { speed: 1.1, quality: 5 } };
const parts = { voice: "af_heart", tuning: {}, legacy };
const legacySignatureFor = (index: number) => buildLegacyAudioSignature({
  text: document.text.slice(sections[index].start, sections[index].end),
  model: "kokoro",
  ...legacy,
});
const signatureFor = (index: number) => buildAudioSignature({
  text: document.text.slice(sections[index].start, sections[index].end),
  model: "kokoro",
  ...parts,
});

const chunk: CachedReaderAudioChunk = {
  audio: new Float32Array([0.1, -0.1]).buffer,
  samplingRate: 24_000,
  text: "spoken",
  index: 0,
  total: 1,
};

function cachedAudio(overrides: Partial<CachedReaderAudio> = {}): CachedReaderAudio {
  return {
    cacheKey: createReaderAudioCacheKey(document.id, sections[0].id),
    documentId: document.id,
    chapterId: sections[0].chapterId,
    sectionId: sections[0].id,
    signature: signatureFor(0),
    chunks: [chunk],
    byteLength: chunk.audio.byteLength,
    currentTime: 3,
    playbackRate: 1.25,
    totalDuration: 8,
    synthesisComplete: true,
    updatedAt: 1,
    ...overrides,
  };
}

const flushHandlers: Array<() => void> = [];

function setup(overrides: {
  active?: boolean;
  signatureParts?: typeof parts | null;
  loaded?: CachedReaderAudio | null;
  loadError?: Error;
  segments?: ReaderSegment[];
  keepMismatchedAudio?: boolean;
  /** Holds the lookup until it settles. */
  lookup?: Promise<void>;
  restoreError?: Error;
  clearError?: Error;
} = {}) {
  const library = {
    loadAudio: vi.fn(async () => {
      await overrides.lookup;
      if (overrides.loadError) throw overrides.loadError;
      return overrides.loaded ?? null;
    }),
    saveAudio: vi.fn<(audio: CachedReaderAudio) => Promise<void>>(async () => undefined),
    clearAudio: vi.fn(async () => {
      if (overrides.clearError) throw overrides.clearError;
    }),
    registerFlushHandler: vi.fn((handler: () => void) => {
      flushHandlers.push(handler);
      return () => {
        flushHandlers.splice(flushHandlers.indexOf(handler), 1);
      };
    }),
  };
  let contentEpoch = 1;
  const player = {
    getAudioCacheSnapshot: vi.fn(() => [chunk]),
    getContentEpoch: vi.fn(() => contentEpoch),
    getCurrentTime: vi.fn(() => 2.5),
    getPlaybackSnapshot: vi.fn(() => ({ playbackRate: 1.5, totalDuration: 9, synthesisComplete: false })),
    isSynthesisComplete: false,
    restoreAudioCache: vi.fn(() => {
      if (overrides.restoreError) throw overrides.restoreError;
      contentEpoch += 1;
    }),
    segments: overrides.segments ?? [],
    togglePlay: vi.fn(async () => undefined),
  };
  const callbacks = {
    retireAllAudio: vi.fn(),
    generate: vi.fn(),
    setShowPlayer: vi.fn(),
    onSectionEnter: vi.fn(),
    reportError: vi.fn(),
  };
  const view = renderHook((props: {
    signatureParts: typeof parts | null;
    segments: ReaderSegment[];
    complete?: boolean;
    document?: typeof document;
    sectionIndex?: number;
  }) => (
    useReaderAudioCache({
      active: overrides.active ?? true,
      document: props.document ?? document,
      section: sections[props.sectionIndex ?? 0],
      sectionText: document.text.slice(sections[props.sectionIndex ?? 0].start, sections[props.sectionIndex ?? 0].end),
      engineId: "kokoro",
      signatureParts: props.signatureParts,
      keepMismatchedAudio: overrides.keepMismatchedAudio,
      library,
      player: { ...player, segments: props.segments, isSynthesisComplete: props.complete ?? false },
      ...callbacks,
    })
  ), {
    initialProps: {
      signatureParts: overrides.signatureParts === undefined ? parts : overrides.signatureParts,
      segments: player.segments,
    } as {
      signatureParts: typeof parts | null;
      segments: ReaderSegment[];
      complete?: boolean;
      document?: typeof document;
      sectionIndex?: number;
    },
  });
  return { ...view, library, player, callbacks, replacePlayerAudio: () => { contentEpoch += 1; } };
}

const segment = (id: string): ReaderSegment => ({
  id, text: id, startSec: 0, endSec: 1, index: 1, total: 1,
});

describe("useReaderAudioCache", () => {
  beforeEach(() => {
    vi.useRealTimers();
    flushHandlers.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("restores a section's matching saved audio at its saved position when entered", async () => {
    const { library, player, callbacks } = setup({ loaded: cachedAudio() });

    await waitFor(() => expect(player.restoreAudioCache).toHaveBeenCalledTimes(1));
    expect(library.loadAudio).toHaveBeenCalledWith(document.id, sections[0].id);
    // Retired and cleared of stale errors before the lookup.
    expect(callbacks.retireAllAudio).toHaveBeenCalledTimes(1);
    expect(callbacks.onSectionEnter).toHaveBeenCalledTimes(1);
    expect(player.restoreAudioCache).toHaveBeenCalledWith([chunk], {
      currentTime: 0,
      playbackRate: 1.25,
      synthesisComplete: true,
    });
    expect(callbacks.setShowPlayer).toHaveBeenCalledWith(true);
    expect(library.clearAudio).not.toHaveBeenCalled();
  });

  it("discards audio saved under another signature and generates when asked to continue", async () => {
    // The signature is unknown at first, so the continuation is set before the section is entered for real.
    const { rerender, library, player, callbacks, result } = setup({
      signatureParts: null,
      loaded: cachedAudio({ signature: "stale" }),
    });
    act(() => result.current.setContinuation({ sectionId: sections[0].id, autoPlay: true, autoGenerate: true }));
    rerender({ signatureParts: parts, segments: [] });

    await waitFor(() => expect(callbacks.generate).toHaveBeenCalledTimes(1));
    expect(library.clearAudio).toHaveBeenCalledWith(document.id, sections[0].id);
    expect(player.restoreAudioCache).not.toHaveBeenCalled();
  });

  it("reuses audio cached under the version 1 signature and re-saves it under the current one", async () => {
    const saved = cachedAudio({ signature: legacySignatureFor(0), updatedAt: 5 });
    const { library, player } = setup({ loaded: saved });

    await waitFor(() => expect(player.restoreAudioCache).toHaveBeenCalledTimes(1));
    expect(library.clearAudio).not.toHaveBeenCalled();
    expect(library.saveAudio).toHaveBeenCalledTimes(1);
    expect(library.saveAudio.mock.calls[0][0]).toMatchObject({
      cacheKey: saved.cacheKey,
      chunks: saved.chunks,
      signature: signatureFor(0),
    });
    expect(library.saveAudio.mock.calls[0][0].updatedAt).toBeGreaterThan(5);
  });

  it("does not reuse version 1 audio once the speech pipeline rewrites the script", async () => {
    const piped = { ...parts, tuning: { speechFingerprint: "normalize" } } as unknown as typeof parts;
    const { library, player } = setup({ signatureParts: piped, loaded: cachedAudio({ signature: legacySignatureFor(0) }) });

    await waitFor(() => expect(library.clearAudio).toHaveBeenCalledTimes(1));
    expect(player.restoreAudioCache).not.toHaveBeenCalled();
    expect(library.saveAudio).not.toHaveBeenCalled();
  });

  it("still discards version 1 audio whose settings differ", async () => {
    const other = buildLegacyAudioSignature({
      text: document.text.slice(sections[0].start, sections[0].end),
      model: "kokoro",
      ...legacy,
      tuning: { speed: 1.4, quality: 5 },
    });
    const { library, player } = setup({ loaded: cachedAudio({ signature: other }) });

    await waitFor(() => expect(library.clearAudio).toHaveBeenCalledTimes(1));
    expect(player.restoreAudioCache).not.toHaveBeenCalled();
    expect(library.saveAudio).not.toHaveBeenCalled();
  });

  it("keeps audio saved under another signature while the book's remembered voice is pending", async () => {
    const other = cachedAudio({ signature: "the-books-own-voice" });
    const kept = setup({ loaded: other, keepMismatchedAudio: true });
    await waitFor(() => expect(kept.library.loadAudio).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(kept.library.clearAudio).not.toHaveBeenCalled();
    expect(kept.player.restoreAudioCache).not.toHaveBeenCalled();

    const discarded = setup({ loaded: other });
    await waitFor(() => expect(discarded.library.clearAudio).toHaveBeenCalled());
  });

  it("generates an unsaved section when the navigation asked to continue", async () => {
    const { rerender, library, callbacks, result } = setup({ signatureParts: null });
    // Signature unknown: nothing is looked up or discarded on a guess.
    expect(library.loadAudio).not.toHaveBeenCalled();
    act(() => result.current.setContinuation({ sectionId: sections[0].id, autoPlay: true, autoGenerate: true }));
    rerender({ signatureParts: parts, segments: [] });

    await waitFor(() => expect(callbacks.generate).toHaveBeenCalledTimes(1));
    expect(library.loadAudio).toHaveBeenCalledTimes(1);
    expect(library.clearAudio).not.toHaveBeenCalled();
  });

  it("plays restored audio when the navigation asked to continue, from the requested position", async () => {
    const { rerender, player, result } = setup({ signatureParts: null, loaded: cachedAudio() });
    act(() => {
      result.current.requestRestore(sections[0].id, 5);
      result.current.setContinuation({ sectionId: sections[0].id, autoPlay: true, autoGenerate: false });
    });
    rerender({ signatureParts: parts, segments: [] });

    await waitFor(() => expect(player.togglePlay).toHaveBeenCalledTimes(1));
    expect(player.restoreAudioCache).toHaveBeenCalledWith([chunk], expect.objectContaining({ currentTime: 5 }));
  });

  it("looks nothing up while the Reader is not on screen", async () => {
    const { library, callbacks } = setup({ active: false, loaded: cachedAudio() });
    await Promise.resolve();
    expect(library.loadAudio).not.toHaveBeenCalled();
    expect(callbacks.retireAllAudio).not.toHaveBeenCalled();
  });

  it("reports a failed lookup", async () => {
    const { callbacks, result } = setup({ loadError: new Error("disk gone") });
    await waitFor(() => expect(callbacks.reportError).toHaveBeenCalledWith(new Error("disk gone")));
    expect(result.current.isRestorePending()).toBe(false);
  });

  it("flushes the player's audio under the section's signature with increasing timestamps", () => {
    const { result, library, player } = setup();
    act(() => result.current.flush());
    // More audio streamed in between the two flushes.
    const more = { ...chunk, audio: new Float32Array([0.2]).buffer, index: 1 };
    player.getAudioCacheSnapshot.mockReturnValue([chunk, more]);
    act(() => result.current.flush());

    expect(library.saveAudio).toHaveBeenCalledTimes(2);
    const [first, second] = library.saveAudio.mock.calls.map(([audio]) => audio as CachedReaderAudio);
    expect(first).toMatchObject({
      cacheKey: createReaderAudioCacheKey(document.id, sections[0].id),
      documentId: document.id,
      sectionId: sections[0].id,
      chapterId: sections[0].chapterId,
      signature: signatureFor(0),
      currentTime: 2.5,
      playbackRate: 1.5,
      totalDuration: 9,
      synthesisComplete: false,
      byteLength: chunk.audio.byteLength,
    });
    expect(second.updatedAt).toBeGreaterThan(first.updatedAt);
  });

  it("saves nothing without audio or without a known signature", () => {
    const empty = setup();
    empty.player.getAudioCacheSnapshot.mockReturnValue([]);
    act(() => empty.result.current.flush());
    expect(empty.library.saveAudio).not.toHaveBeenCalled();

    const unknown = setup({ signatureParts: null });
    act(() => unknown.result.current.flush());
    expect(unknown.library.saveAudio).not.toHaveBeenCalled();
  });

  it("reports a save that fails", async () => {
    const { result, library, callbacks } = setup();
    library.saveAudio.mockRejectedValue(new Error("quota"));
    act(() => result.current.flush());
    await waitFor(() => expect(callbacks.reportError).toHaveBeenCalledWith(new Error("quota")));
  });

  it("saves a finished section once it stops changing", () => {
    vi.useFakeTimers();
    const { rerender, library, player } = setup({ segments: [segment("a")] });
    player.getPlaybackSnapshot.mockReturnValue({ playbackRate: 1, totalDuration: 9, synthesisComplete: true });
    const finished = (segments: ReaderSegment[]) => ({ signatureParts: parts, segments, complete: true });
    rerender(finished([segment("a")]));
    act(() => vi.advanceTimersByTime(READER_AUDIO_SAVE_DELAY_MS - 1));
    // A new segment restarts the quiet period.
    rerender(finished([segment("a"), segment("b")]));
    act(() => vi.advanceTimersByTime(READER_AUDIO_SAVE_DELAY_MS - 1));
    expect(library.saveAudio).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(library.saveAudio).toHaveBeenCalledTimes(1);
  });

  it("saves a streaming section at most once per interval however many chunk gaps there are", () => {
    vi.useFakeTimers();
    const { rerender, library, player } = setup({ segments: [segment("a")] });
    // The first partial save lands after the quiet period.
    act(() => vi.advanceTimersByTime(READER_AUDIO_SAVE_DELAY_MS));
    expect(library.saveAudio).toHaveBeenCalledTimes(1);

    // Chunks keep arriving with gaps longer than the quiet period.
    for (let count = 2; count <= 12; count += 1) {
      player.getAudioCacheSnapshot.mockReturnValue(
        Array.from({ length: count }, (_, index) => ({ ...chunk, audio: new Float32Array([index]).buffer, index })),
      );
      rerender({ signatureParts: parts, segments: Array.from({ length: count }, (_, i) => segment(`s${i}`)) });
      act(() => vi.advanceTimersByTime(READER_AUDIO_SAVE_DELAY_MS * 2));
    }
    expect(library.saveAudio).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(READER_STREAMING_SAVE_INTERVAL_MS));
    expect(library.saveAudio).toHaveBeenCalledTimes(2);
  });

  it("does not rewrite audio that a restore just put in the player", async () => {
    vi.useFakeTimers();
    const saved = cachedAudio();
    const { library, player, rerender, result } = setup({ loaded: saved });
    player.getAudioCacheSnapshot.mockReturnValue(saved.chunks);
    player.getPlaybackSnapshot.mockReturnValue({ playbackRate: 1.25, totalDuration: 8, synthesisComplete: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(player.restoreAudioCache).toHaveBeenCalledTimes(1);

    // Restoring publishes segments, which used to schedule a full rewrite.
    rerender({ signatureParts: parts, segments: [segment("a")], complete: true });
    act(() => vi.advanceTimersByTime(READER_AUDIO_SAVE_DELAY_MS * 3));
    act(() => result.current.flush());
    expect(library.saveAudio).not.toHaveBeenCalled();

    // Anything streamed or retaken since is a change and is saved.
    player.getAudioCacheSnapshot.mockReturnValue([{ ...saved.chunks[0], audio: new Float32Array([0.5, 0.5]).buffer }]);
    act(() => result.current.flush());
    expect(library.saveAudio).toHaveBeenCalledTimes(1);
  });

  it("saves again after a write fails and skips an unchanged repeat after one lands", async () => {
    const { result, library } = setup();
    library.saveAudio.mockRejectedValueOnce(new Error("quota"));
    act(() => result.current.flush());
    await waitFor(() => expect(library.saveAudio).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.flush());
    expect(library.saveAudio).toHaveBeenCalledTimes(2);
    act(() => result.current.flush());
    expect(library.saveAudio).toHaveBeenCalledTimes(2);
  });

  it("cancels the pending save when it flushes", () => {
    vi.useFakeTimers();
    const { result, library } = setup({ segments: [segment("a")] });
    act(() => result.current.flush());
    act(() => vi.advanceTimersByTime(READER_AUDIO_SAVE_DELAY_MS * 2));
    expect(library.saveAudio).toHaveBeenCalledTimes(1);
  });

  it("forgets an edited section's audio once per edit", () => {
    const { result, library } = setup();
    act(() => {
      result.current.discardForEdit(document.id, sections[0].id);
      result.current.discardForEdit(document.id, sections[0].id);
    });
    expect(library.clearAudio).toHaveBeenCalledTimes(1);

    // Saving fresh audio ends the edit, so the next edit forgets it again.
    act(() => result.current.flush());
    act(() => result.current.discardForEdit(document.id, sections[0].id));
    expect(library.clearAudio).toHaveBeenCalledTimes(2);
  });

  it("is pending only while a section's lookup runs", async () => {
    const { result } = setup({ loaded: cachedAudio() });
    expect(result.current.isRestorePending()).toBe(true);
    await waitFor(() => expect(result.current.isRestorePending()).toBe(false));
  });

  it("generates a section again when continuous listening enters audio saved before it finished", async () => {
    const { rerender, player, callbacks, result } = setup({ signatureParts: null, loaded: cachedAudio({ synthesisComplete: false }) });
    act(() => result.current.setContinuation({ sectionId: sections[0].id, autoPlay: true, autoGenerate: true }));
    rerender({ signatureParts: parts, segments: [] });

    await waitFor(() => expect(callbacks.generate).toHaveBeenCalledTimes(1));
    // Restored first, so the partial audio is there if the engine cannot generate now.
    expect(player.restoreAudioCache).toHaveBeenCalledWith([chunk], expect.objectContaining({ synthesisComplete: false }));
    expect(player.togglePlay).not.toHaveBeenCalled();
  });

  it("restores audio saved before it finished as partial, and says so until the player's audio changes", async () => {
    const { player, callbacks, result, replacePlayerAudio } = setup({ loaded: cachedAudio({ synthesisComplete: false }) });
    await waitFor(() => expect(player.restoreAudioCache).toHaveBeenCalledTimes(1));
    expect(callbacks.generate).not.toHaveBeenCalled();
    expect(result.current.isPartialAudio()).toBe(true);

    // A generation empties the player first.
    replacePlayerAudio();
    expect(result.current.isPartialAudio()).toBe(false);

    const finished = setup({ loaded: cachedAudio() });
    await waitFor(() => expect(finished.player.restoreAudioCache).toHaveBeenCalledTimes(1));
    expect(finished.result.current.isPartialAudio()).toBe(false);
  });

  it("treats a failed lookup as a miss, so a navigation that asked to continue still generates", async () => {
    const { rerender, callbacks, library, result } = setup({ signatureParts: null, loadError: new Error("disk gone") });
    act(() => result.current.setContinuation({ sectionId: sections[0].id, autoPlay: true, autoGenerate: true }));
    rerender({ signatureParts: parts, segments: [] });

    await waitFor(() => expect(callbacks.generate).toHaveBeenCalledTimes(1));
    expect(callbacks.reportError).toHaveBeenCalledWith(new Error("disk gone"));
    // A lookup that failed says nothing about what is stored.
    expect(library.clearAudio).not.toHaveBeenCalled();
    expect(result.current.isRestorePending()).toBe(false);
  });

  it("neither reports nor continues a lookup that lost the race with quitting", async () => {
    const { rerender, callbacks, result } = setup({
      signatureParts: null,
      loadError: new Error("Reader library worker is shutting down."),
    });
    act(() => result.current.setContinuation({ sectionId: sections[0].id, autoPlay: true, autoGenerate: true }));
    rerender({ signatureParts: parts, segments: [] });

    await waitFor(() => expect(result.current.isRestorePending()).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(callbacks.reportError).not.toHaveBeenCalled();
    expect(callbacks.generate).not.toHaveBeenCalled();
  });

  it("generates when the player refuses the saved audio, instead of stopping on the error", async () => {
    const { rerender, callbacks, result } = setup({
      signatureParts: null,
      loaded: cachedAudio(),
      restoreError: new Error("bad pcm"),
    });
    act(() => result.current.setContinuation({ sectionId: sections[0].id, autoPlay: true, autoGenerate: true }));
    rerender({ signatureParts: parts, segments: [] });

    await waitFor(() => expect(callbacks.generate).toHaveBeenCalledTimes(1));
    expect(callbacks.reportError).toHaveBeenCalledWith(new Error("bad pcm"));
  });

  it("reports a failed discard of stale audio, unless it only lost the race with quitting", async () => {
    const stale = cachedAudio({ signature: "another signature" });
    const failing = setup({ loaded: stale, clearError: new Error("locked") });
    await waitFor(() => expect(failing.callbacks.reportError).toHaveBeenCalledWith(new Error("locked")));

    const quitting = setup({ loaded: stale, clearError: new Error("Reader library is shutting down.") });
    await waitFor(() => expect(quitting.library.clearAudio).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(quitting.callbacks.reportError).not.toHaveBeenCalled();

    const edited = setup({ clearError: new Error("locked") });
    act(() => edited.result.current.discardForEdit(document.id, sections[0].id));
    await waitFor(() => expect(edited.callbacks.reportError).toHaveBeenCalledWith(new Error("locked")));
  });

  it("does not carry one book's navigation into another book with the same section ids", async () => {
    const other = createReaderDocument({ id: "other-cache-book", text: document.text });
    const { rerender, player, callbacks, result } = setup({ signatureParts: null, loaded: cachedAudio() });
    act(() => {
      result.current.requestRestore(sections[0].id, 5);
      result.current.setContinuation({ sectionId: sections[0].id, autoPlay: true, autoGenerate: true });
    });
    rerender({ signatureParts: parts, segments: [], document: other });

    await waitFor(() => expect(player.restoreAudioCache).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Neither the position nor the autoplay was asked for in this book.
    expect(player.restoreAudioCache).toHaveBeenCalledWith([chunk], expect.objectContaining({ currentTime: 0 }));
    expect(player.togglePlay).not.toHaveBeenCalled();
    expect(callbacks.generate).not.toHaveBeenCalled();
  });

  it("keeps a newer entry's intent when an older, cancelled lookup of the same section finishes", async () => {
    let finishLookup = () => undefined as void;
    const lookup = new Promise<void>((resolve) => { finishLookup = resolve; });
    const { rerender, player, result } = setup({ loaded: cachedAudio(), lookup });
    // Left for the next section, then turned back to this one at once.
    rerender({ signatureParts: parts, segments: [], sectionIndex: 1 });
    act(() => {
      result.current.setContinuation({ sectionId: sections[0].id, autoPlay: true, autoGenerate: false });
    });
    rerender({ signatureParts: parts, segments: [], sectionIndex: 0 });

    await act(async () => { finishLookup(); });
    await waitFor(() => expect(player.togglePlay).toHaveBeenCalledTimes(1));
  });

  it("saves the section's audio when the library flushes, but not while the Reader is off screen or a lookup runs", async () => {
    const active = setup();
    await waitFor(() => expect(active.library.loadAudio).toHaveBeenCalled());
    await waitFor(() => expect(active.result.current.isRestorePending()).toBe(false));
    expect(flushHandlers).toHaveLength(1);
    flushHandlers[0]();
    expect(active.library.saveAudio).toHaveBeenCalledTimes(1);
    active.unmount();
    expect(flushHandlers).toHaveLength(0);

    flushHandlers.length = 0;
    const inactive = setup({ active: false });
    flushHandlers[0]();
    expect(inactive.library.saveAudio).not.toHaveBeenCalled();

    flushHandlers.length = 0;
    let finishLookup = () => undefined as void;
    const lookup = new Promise<void>((resolve) => { finishLookup = resolve; });
    const pending = setup({ lookup });
    await waitFor(() => expect(pending.result.current.isRestorePending()).toBe(true));
    flushHandlers[0]();
    expect(pending.library.saveAudio).not.toHaveBeenCalled();
    await act(async () => { finishLookup(); });
  });

  it("does not restore saved audio into a generation asked for while the lookup ran", async () => {
    let finishLookup = () => undefined as void;
    const lookup = new Promise<void>((resolve) => { finishLookup = resolve; });
    const { player, result, callbacks } = setup({ loaded: cachedAudio(), lookup });
    await waitFor(() => expect(result.current.isRestorePending()).toBe(true));

    act(() => result.current.abandonRestore());
    expect(result.current.isRestorePending()).toBe(false);
    await act(async () => { finishLookup(); });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(player.restoreAudioCache).not.toHaveBeenCalled();
    expect(callbacks.setShowPlayer).not.toHaveBeenCalled();
  });
});
