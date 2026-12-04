import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ReaderParagraph } from "./ReaderParagraph";
import type { OverlayPart, TextBlock } from "./readerTextLayout";

const TEXT = "alpha beta gamma";
const block = { start: 0, end: TEXT.length, blankLineBefore: false } as TextBlock;
const parts = [{ start: 0, text: TEXT, isActive: false, highlight: undefined }] as unknown as OverlayPart[];

function paragraph(wordStart: number, wordEnd: number) {
  return <ReaderParagraph block={block} parts={parts} wordStart={wordStart} wordEnd={wordEnd} />;
}

function selectText(node: Node, start: number, end: number) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
  });
}

afterEach(() => {
  window.getSelection()?.removeAllRanges();
});

describe("ReaderParagraph", () => {
  it("moves the spoken-word marker as the word advances", () => {
    const { container, rerender } = render(paragraph(0, 5));
    expect(container.querySelector("[data-reader-active-word]")?.textContent).toBe("alpha");

    rerender(paragraph(6, 10));
    expect(container.querySelector("[data-reader-active-word]")?.textContent).toBe("beta");
  });

  it("keeps its text nodes, and so the user's selection, while the word advances", () => {
    const { container, rerender } = render(paragraph(0, 5));
    const tail = container.querySelector("[data-reader-active-word]")?.nextSibling?.firstChild as Text;
    expect(tail.data).toBe(" beta gamma");
    selectText(tail, 1, 5);

    rerender(paragraph(6, 10));

    const selection = window.getSelection();
    expect(selection?.toString()).toBe("beta");
    expect(tail.isConnected).toBe(true);
    expect(container.querySelector("[data-reader-active-word]")?.textContent).toBe("alpha");
  });

  it("follows the spoken word again once the selection is gone", () => {
    const { container, rerender } = render(paragraph(0, 5));
    const tail = container.querySelector("[data-reader-active-word]")?.nextSibling?.firstChild as Text;
    selectText(tail, 1, 5);
    rerender(paragraph(6, 10));

    act(() => {
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });

    expect(container.querySelector("[data-reader-active-word]")?.textContent).toBe("beta");
  });
});
