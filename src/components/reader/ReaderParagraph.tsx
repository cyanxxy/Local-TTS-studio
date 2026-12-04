import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { READER_HIGHLIGHT_SWATCHES } from "./readerHighlightColors";
import { sameOverlayParts, type OverlayPart, type TextBlock } from "./readerTextLayout";

interface ReaderParagraphProps {
  block: TextBlock;
  parts: OverlayPart[];
  /** Absolute offsets of the spoken word, or -1 when it is not in this block. */
  wordStart: number;
  wordEnd: number;
  /** The chapter's own title line, drawn as the chapter heading. */
  heading?: boolean;
  /** This paragraph is the reading pane's one tab stop; the rest focus by script. */
  tabStop?: boolean;
  /** Id of the hint describing the paragraph's keyboard actions. */
  describedBy?: string;
}

// A still wash: a breathing highlight kept moving in the corner of the eye
// for the whole of every passage.
function overlayPartClassName(isActive: boolean): string | undefined {
  return isActive ? "reader-chunk-highlight reader-chunk-highlight-active" : undefined;
}

/**
 * The pane rebuilds every paragraph's parts when the spoken passage moves, so
 * they are compared by what they draw: only the paragraphs the passage left
 * or entered re-render.
 */
function sameParagraph(previous: ReaderParagraphProps, next: ReaderParagraphProps): boolean {
  return previous.block.start === next.block.start
    && previous.block.end === next.block.end
    && previous.block.blankLineBefore === next.block.blankLineBefore
    && previous.wordStart === next.wordStart
    && previous.wordEnd === next.wordEnd
    && previous.heading === next.heading
    && previous.tabStop === next.tabStop
    && previous.describedBy === next.describedBy
    && sameOverlayParts(previous.parts, next.parts);
}

/**
 * The spoken word's offsets, held still while the reader has text selected in
 * this paragraph. The word marker splits the paragraph's text into spans, and
 * moving it to the next word rewrites those text nodes, which collapses the
 * user's native selection. So the split stays where the selection was made
 * until the selection is gone (and playback has moved on in the meantime).
 */
function useWordFrozenBySelection(
  paragraphRef: RefObject<HTMLParagraphElement | null>,
  wordStart: number,
  wordEnd: number,
): { start: number; end: number } {
  const [frozen, setFrozen] = useState<{ start: number; end: number } | null>(null);
  const latest = useRef({ start: wordStart, end: wordEnd });
  useLayoutEffect(() => {
    latest.current = { start: wordStart, end: wordEnd };
  });
  // Only the paragraph being read has a split to protect, plus one that is
  // already frozen and must notice when the selection goes away.
  const watching = wordStart >= 0 || frozen !== null;
  useEffect(() => {
    if (!watching) return;
    const sync = () => {
      const paragraph = paragraphRef.current;
      const selection = window.getSelection();
      const held = Boolean(
        paragraph
        && selection
        && selection.rangeCount > 0
        && !selection.isCollapsed
        && selection.getRangeAt(0).intersectsNode(paragraph),
      );
      setFrozen((current) => {
        if (!held) return null;
        return current ?? { ...latest.current };
      });
    };
    document.addEventListener("selectionchange", sync);
    sync();
    return () => document.removeEventListener("selectionchange", sync);
  }, [paragraphRef, watching]);
  return frozen ?? { start: wordStart, end: wordEnd };
}

/**
 * One paragraph of the reading pane. Memoised on its own parts plus the word
 * offsets, so a word advancing re-renders only the paragraph containing it —
 * the rest of a chapter's spans stay untouched between sections.
 */
export const ReaderParagraph = memo(function ReaderParagraph({
  block,
  parts,
  wordStart,
  wordEnd,
  heading = false,
  tabStop = false,
  describedBy,
}: ReaderParagraphProps) {
  const paragraphRef = useRef<HTMLParagraphElement>(null);
  const { start: shownWordStart, end: shownWordEnd } = useWordFrozenBySelection(paragraphRef, wordStart, wordEnd);
  const layoutClassName = heading
    ? "reader-chapter-heading"
    : block.blankLineBefore ? "reader-paragraph-spaced" : "";
  return (
    <p
      ref={paragraphRef}
      data-block-start={block.start}
      role={heading ? "heading" : undefined}
      aria-level={heading ? 3 : undefined}
      tabIndex={tabStop ? 0 : -1}
      aria-describedby={describedBy}
      className={`${layoutClassName} rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent/50`}
    >
      {parts.map((part) => {
        const className = overlayPartClassName(part.isActive);
        // A highlight's wash outranks the spoken passage's, so the colour holds
        // while the passage is read; the word marker keeps its own look.
        const highlight = part.highlight;
        const style = highlight ? READER_HIGHLIGHT_SWATCHES[highlight].wash : undefined;
        const partEnd = part.start + part.text.length;
        const overlaps = shownWordStart >= 0 && shownWordStart < partEnd && shownWordEnd > part.start;

        if (!overlaps) {
          return (
            <span key={`part-${part.start}`} className={className} style={style} data-highlight={highlight}>
              {part.text}
            </span>
          );
        }

        // Split around the spoken word rather than re-deriving every span in the
        // section from scratch. Auto-follow looks for the
        // reader-word-highlight-active element, so it must stay in the DOM.
        const localStart = Math.max(0, shownWordStart - part.start);
        const localEnd = Math.min(part.text.length, shownWordEnd - part.start);
        const before = part.text.slice(0, localStart);
        const word = part.text.slice(localStart, localEnd);
        const after = part.text.slice(localEnd);
        const wordClassName = className
          ? `${className} reader-word-highlight-active`
          : "reader-word-highlight-active";

        return [
          before && (
            <span key={`part-${part.start}`} className={className} style={style} data-highlight={highlight}>
              {before}
            </span>
          ),
          word && (
            <span
              key={`word-${part.start}`}
              className={wordClassName}
              data-reader-active-word="true"
              data-highlight={highlight}
            >
              {word}
            </span>
          ),
          after && (
            <span key={`tail-${part.start}`} className={className} style={style} data-highlight={highlight}>
              {after}
            </span>
          ),
        ];
      })}
    </p>
  );
}, sameParagraph);
