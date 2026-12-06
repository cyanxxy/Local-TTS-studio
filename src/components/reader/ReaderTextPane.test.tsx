import { act, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackClock } from "../../lib/playbackClock";
import { ReaderTextPane } from "./ReaderTextPane";
import { splitTextBlocks } from "./readerTextLayout";

const TEXT = "First paragraph of the section.\n\nSecond paragraph, longer than the first.";

function renderPane(onSelectPassage = vi.fn()) {
  const articleRef = createRef<HTMLElement>();
  render(
    <ReaderTextPane
      readingTextId="reading"
      fullScreen={false}
      fontSize={18}
      lineHeight={1.6}
      focusMode={false}
      text={TEXT}
      blocks={splitTextBlocks(TEXT)}
      activeRange={null}
      highlights={[]}
      sectionStart={0}
      chapterHeading={null}
      headingBlockStart={null}
      clock={new PlaybackClock()}
      activeSegment={null}
      growingSegmentId={null}
      isPlaying={false}
      editing={false}
      draft=""
      onDraftChange={vi.fn()}
      onDraftCommit={vi.fn()}
      onEditorSeek={vi.fn()}
      onStartEditing={vi.fn()}
      scrollerRef={createRef<HTMLDivElement>()}
      articleRef={articleRef}
      textareaRef={createRef<HTMLTextAreaElement>()}
      followPaused={false}
      onScroll={vi.fn()}
      onResumeFollow={vi.fn()}
      scrollMarkerIntoView={vi.fn()}
      selectedPassage={null}
      onSelectPassage={onSelectPassage}
      onListenFrom={vi.fn()}
      onNotePassage={vi.fn()}
    />,
  );
  return { onSelectPassage, article: articleRef.current as HTMLElement };
}

function selectWords(article: HTMLElement) {
  const text = article.querySelector("p")?.firstChild?.firstChild as Text;
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 5);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
}

describe("ReaderTextPane selection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    window.getSelection()?.removeAllRanges();
  });

  it("opens the toolbar for a drag-select released in the margins outside the article", () => {
    const { onSelectPassage, article } = renderPane();
    const scroller = screen.getByRole("document");

    act(() => {
      article.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    selectWords(article);
    // The selection settles on selectionchange, but the pointer is still down.
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(300);
    });
    expect(onSelectPassage).not.toHaveBeenCalled();

    act(() => {
      scroller.dispatchEvent(new Event("pointerup", { bubbles: true }));
      vi.advanceTimersByTime(10);
    });

    expect(onSelectPassage).toHaveBeenCalledWith({ quote: "First", textOffset: 0, endOffset: 5 });
  });

  it("leaves a release inside the article to its own mouseup handling", () => {
    const { onSelectPassage, article } = renderPane();

    act(() => {
      article.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    selectWords(article);
    act(() => {
      article.querySelector("p")?.dispatchEvent(new Event("pointerup", { bubbles: true }));
      vi.advanceTimersByTime(10);
    });

    expect(onSelectPassage).not.toHaveBeenCalled();
  });
});
