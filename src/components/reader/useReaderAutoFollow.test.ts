import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useReaderAutoFollow } from "./useReaderAutoFollow";

interface Props {
  scope: string;
  sectionId: string | null;
  sectionStart: number | null;
  isPlaying: boolean;
  hasAudio: boolean;
  editing: boolean;
}

function rect(top: number): DOMRect {
  return { x: 0, y: top, top, bottom: top, left: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) };
}

function setup(initial: Partial<Props> = {}) {
  const scroller = document.createElement("div");
  const article = document.createElement("article");
  const textarea = document.createElement("textarea");
  scroller.append(article);
  document.body.append(scroller, textarea);
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
  const refs = {
    scrollerRef: { current: scroller },
    articleRef: { current: article },
    textareaRef: { current: textarea },
  };
  const view = renderHook((props: Props) => useReaderAutoFollow({
    ...props,
    documentId: "book",
    ...refs,
  }), {
    initialProps: {
      scope: "view-1",
      sectionId: "section-1",
      sectionStart: 0,
      isPlaying: true,
      hasAudio: true,
      editing: false,
      ...initial,
    },
  });
  return { ...view, scroller, article, textarea };
}

/** The user's input arrives first, then the scroll event it causes. */
function userScroll(
  result: { current: { handleScroll: () => void } },
  scroller: HTMLElement,
  input: Event = new Event("wheel", { bubbles: true }),
) {
  act(() => {
    scroller.dispatchEvent(input);
    result.current.handleScroll();
  });
}

describe("useReaderAutoFollow", () => {
  beforeEach(() => {
    vi.spyOn(performance, "now").mockReturnValue(10_000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("pauses when the user scrolls during playback, for the current view only", () => {
    const { result, rerender, scroller } = setup();
    expect(result.current.followPaused).toBe(false);

    userScroll(result, scroller);
    expect(result.current.followPaused).toBe(true);

    rerender({ scope: "view-2", sectionId: "section-2", sectionStart: 100, isPlaying: true, hasAudio: true, editing: false });
    expect(result.current.followPaused).toBe(false);
  });

  it("does not pause for scrolls without playing audio", () => {
    const paused = setup({ isPlaying: false });
    userScroll(paused.result, paused.scroller);
    expect(paused.result.current.followPaused).toBe(false);
    paused.unmount();

    const silent = setup({ hasAudio: false });
    userScroll(silent.result, silent.scroller);
    expect(silent.result.current.followPaused).toBe(false);
  });

  it("hands control back when playback starts again", () => {
    const { result, rerender, scroller } = setup();
    userScroll(result, scroller);

    const base = { scope: "view-1", sectionId: "section-1", sectionStart: 0, hasAudio: true, editing: false };
    rerender({ ...base, isPlaying: false });
    expect(result.current.followPaused).toBe(true);
    rerender({ ...base, isPlaying: true });
    expect(result.current.followPaused).toBe(false);
  });

  it("releases and resumes on request", () => {
    const { result, scroller, article } = setup();
    const marker = document.createElement("span");
    marker.className = "reader-word-highlight-active";
    article.append(marker);
    vi.spyOn(marker, "getBoundingClientRect").mockReturnValue(rect(150));
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0));

    userScroll(result, scroller);
    act(() => result.current.release());
    expect(result.current.followPaused).toBe(false);

    userScroll(result, scroller);
    act(() => result.current.resume());
    expect(result.current.followPaused).toBe(false);
    // Recentring puts the word in the upper third: 150 - 0.28 * 200.
    expect(scroller.scrollTop).toBe(94);
  });

  it("leaves the page still while the spoken word sits in the comfortable band", () => {
    const { result, scroller, article } = setup();
    const marker = document.createElement("span");
    marker.className = "reader-chunk-highlight-active";
    article.append(marker);
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0));
    const markerRect = vi.spyOn(marker, "getBoundingClientRect").mockReturnValue(rect(60));

    act(() => result.current.scrollMarkerIntoView());
    expect(scroller.scrollTop).toBe(0);

    markerRect.mockReturnValue(rect(190));
    act(() => result.current.scrollMarkerIntoView());
    expect(scroller.scrollTop).toBe(134);
  });

  it("does not mistake its own scrolling for the user's", () => {
    const { result, scroller, article } = setup();
    const marker = document.createElement("span");
    marker.className = "reader-word-highlight-active";
    article.append(marker);
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0));
    vi.spyOn(marker, "getBoundingClientRect").mockReturnValue(rect(190));

    act(() => result.current.scrollMarkerIntoView());
    act(() => result.current.handleScroll());

    expect(result.current.followPaused).toBe(false);
  });

  it("lets the user's wheel right after an auto-scroll pause follow", () => {
    const { result, scroller, article } = setup();
    const marker = document.createElement("span");
    marker.className = "reader-word-highlight-active";
    article.append(marker);
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0));
    vi.spyOn(marker, "getBoundingClientRect").mockReturnValue(rect(190));
    const now = vi.mocked(performance.now);

    act(() => result.current.scrollMarkerIntoView());
    // Inside the grace window, but newer than the auto-scroll: the user's.
    now.mockReturnValue(10_050);
    userScroll(result, scroller);

    expect(result.current.followPaused).toBe(true);
  });

  it("ignores scroll events that follow no user input, such as reflows", () => {
    const { result } = setup();

    act(() => result.current.handleScroll());

    expect(result.current.followPaused).toBe(false);
  });

  it("forgets input that is more than a moment old", () => {
    const { result, scroller } = setup();
    act(() => {
      scroller.dispatchEvent(new Event("wheel", { bubbles: true }));
    });

    vi.mocked(performance.now).mockReturnValue(12_500);
    act(() => result.current.handleScroll());

    expect(result.current.followPaused).toBe(false);
  });

  it("reads touch, pointer and scrolling keys as intent, but not page-turning arrows", () => {
    for (const input of [
      new Event("touchmove", { bubbles: true }),
      new Event("pointerdown", { bubbles: true }),
      new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }),
      new KeyboardEvent("keydown", { key: " ", bubbles: true }),
    ]) {
      const view = setup();
      userScroll(view.result, view.scroller, input);
      expect(view.result.current.followPaused).toBe(true);
      view.unmount();
    }

    const turn = setup();
    userScroll(turn.result, turn.scroller, new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(turn.result.current.followPaused).toBe(false);
  });

  it("does not take the reset to the top for a user scroll", () => {
    const { result, rerender, scroller } = setup();
    act(() => {
      scroller.dispatchEvent(new Event("wheel", { bubbles: true }));
    });

    rerender({ scope: "view-2", sectionId: "section-2", sectionStart: 100, isPlaying: true, hasAudio: true, editing: false });
    act(() => result.current.handleScroll());

    expect(result.current.followPaused).toBe(false);
  });

  it("starts a new section at the top unless a jump parked a destination", () => {
    const { result, rerender, scroller, article, textarea } = setup();
    const paragraph = document.createElement("p");
    paragraph.dataset.blockStart = "0";
    paragraph.textContent = "Destination paragraph.";
    article.append(paragraph);
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0));
    vi.spyOn(paragraph, "getBoundingClientRect").mockReturnValue(rect(400));

    scroller.scrollTop = 300;
    textarea.scrollTop = 50;
    rerender({ scope: "view-2", sectionId: "section-2", sectionStart: 100, isPlaying: true, hasAudio: true, editing: false });
    expect(scroller.scrollTop).toBe(0);
    expect(textarea.scrollTop).toBe(0);

    act(() => result.current.scrollAfterSectionChange(205));
    rerender({ scope: "view-3", sectionId: "section-3", sectionStart: 200, isPlaying: true, hasAudio: true, editing: false });
    expect(scroller.scrollTop).toBe(344);
  });

  it("keeps the editor's scroll position while editing", () => {
    const { rerender, scroller } = setup();
    scroller.scrollTop = 120;

    rerender({ scope: "view-1", sectionId: "section-2", sectionStart: 0, isPlaying: true, hasAudio: true, editing: true });

    expect(scroller.scrollTop).toBe(120);
  });
});
