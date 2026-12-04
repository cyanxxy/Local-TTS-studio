import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

/** Auto-follow leaves the page alone while the spoken word sits in this band. */
const FOLLOW_BAND_TOP = 0.12;
const FOLLOW_BAND_BOTTOM = 0.62;
/** How long scroll events after our own scroll are not treated as the user's. */
const INSTANT_SCROLL_GRACE_MS = 120;
const SMOOTH_SCROLL_GRACE_MS = 800;
/**
 * A scroll event counts as the user's only when it follows one of their
 * inputs this closely. Reflows (a resize, a text-size change) and our own
 * jumps scroll the pane too, and must not pause auto-follow.
 */
const USER_SCROLL_INTENT_MS = 1000;
/** Keys that scroll a focused pane, as opposed to the arrows that turn pages. */
const SCROLL_KEYS: ReadonlySet<string> = new Set([
  "PageUp",
  "PageDown",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  " ",
]);

function prefersReducedMotion(): boolean {
  if (document.documentElement.dataset.motion === "reduced") return true;
  return typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface UseReaderAutoFollowOptions {
  /**
   * Identifies what the pane shows (document, section and text). A pause the
   * user caused by scrolling belongs to that view and lapses when it changes.
   */
  scope: string;
  documentId: string | null;
  sectionId: string | null;
  /** Document offset of the active section, or null without one. */
  sectionStart: number | null;
  editing: boolean;
  isPlaying: boolean;
  hasAudio: boolean;
  scrollerRef: RefObject<HTMLDivElement | null>;
  articleRef: RefObject<HTMLElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}

export interface ReaderAutoFollow {
  /** The user scrolled away during playback and auto-follow is holding still. */
  followPaused: boolean;
  /** The reading pane's scroll handler. */
  handleScroll: () => void;
  /** Hands control back to auto-follow and recentres the spoken word. */
  resume: () => void;
  /** Hands control back to auto-follow without scrolling, e.g. before a jump. */
  release: () => void;
  /** Glides the spoken word back into view when it has left the comfortable band. */
  scrollMarkerIntoView: (recenter?: boolean) => void;
  /** Scrolls a section-local text offset into the upper third of the pane. */
  scrollToLocalOffset: (localOffset: number) => void;
  /** Scrolls to a document offset once the section holding it has rendered. */
  scrollAfterSectionChange: (documentOffset: number) => void;
}

/**
 * Auto-follow hands control back the moment the user scrolls during playback,
 * and stays paused until they resume it deliberately (pill, jump, or replay).
 * "The user scrolls" is read from their input (wheel, touch, the scrollbar,
 * scrolling keys) rather than inferred from `scroll` events alone, which
 * reflows and our own scrolls fire too. Our own scrolls open a short grace
 * window in which only input newer than the scroll counts: a smooth scroll
 * fires many `scroll` events, and the user's wheel right after one must still win.
 */
export function useReaderAutoFollow({
  scope,
  documentId,
  sectionId,
  sectionStart,
  editing,
  isPlaying,
  hasAudio,
  scrollerRef,
  articleRef,
  textareaRef,
}: UseReaderAutoFollowOptions): ReaderAutoFollow {
  const [followState, setFollowState] = useState({
    pausedScope: null as string | null,
    wasPlaying: isPlaying,
  });
  if (followState.wasPlaying !== isPlaying) {
    // Playback starting again re-enables auto-follow wherever it was started
    // from — the dock, Space, auto-continue or a streamed chunk. Adjusting
    // during render keeps the "Resume auto-follow" pill from painting for a
    // frame while audio is already playing.
    setFollowState({
      pausedScope: isPlaying ? null : followState.pausedScope,
      wasPlaying: isPlaying,
    });
  }
  const followPaused = followState.pausedScope !== null && followState.pausedScope === scope;
  const programmaticScrollUntilRef = useRef(0);
  const programmaticScrollStartedAtRef = useRef(Number.NEGATIVE_INFINITY);
  const userIntentAtRef = useRef(Number.NEGATIVE_INFINITY);
  // Cross-section jumps land after the new section's text renders; this holds
  // the document offset to scroll to once that happens.
  const pendingScrollOffsetRef = useRef<number | null>(null);

  const handleScroll = useCallback(() => {
    if (!isPlaying || !hasAudio) return;
    const now = performance.now();
    const intentAt = userIntentAtRef.current;
    if (now - intentAt > USER_SCROLL_INTENT_MS) return;
    // Input from before our own scroll began does not own that scroll's events.
    if (now < programmaticScrollUntilRef.current && intentAt < programmaticScrollStartedAtRef.current) return;
    setFollowState((current) => (
      current.pausedScope === scope ? current : { ...current, pausedScope: scope }
    ));
  }, [hasAudio, isPlaying, scope]);

  const startProgrammaticScroll = useCallback((graceMs: number) => {
    const now = performance.now();
    programmaticScrollStartedAtRef.current = now;
    programmaticScrollUntilRef.current = now + graceMs;
  }, []);

  const release = useCallback(() => {
    setFollowState((current) => (
      current.pausedScope === null ? current : { ...current, pausedScope: null }
    ));
  }, []);

  const scrollMarkerIntoView = useCallback((recenter = false) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const marker = scroller.querySelector<HTMLElement>(".reader-word-highlight-active")
      ?? scroller.querySelector<HTMLElement>(".reader-chunk-highlight-active");
    if (!marker) return;

    const height = scroller.clientHeight;
    const markerTop = marker.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    // The page holds still while the spoken word stays in a comfortable band;
    // re-pinning it on every new line made the text lurch every few seconds.
    if (!recenter && markerTop >= height * FOLLOW_BAND_TOP && markerTop <= height * FOLLOW_BAND_BOTTOM) return;

    // When it leaves the band, glide it back to the upper third, book-style.
    const lead = Math.max(32, height * 0.28);
    const nextTop = Math.max(0, scroller.scrollTop + markerTop - lead);
    if (Math.abs(scroller.scrollTop - nextTop) < 1) return;
    const smooth = !recenter && !prefersReducedMotion() && typeof scroller.scrollTo === "function";
    startProgrammaticScroll(smooth ? SMOOTH_SCROLL_GRACE_MS : INSTANT_SCROLL_GRACE_MS);
    if (smooth) scroller.scrollTo({ top: nextTop, behavior: "smooth" });
    else scroller.scrollTop = nextTop;
  }, [scrollerRef, startProgrammaticScroll]);

  const resume = useCallback(() => {
    release();
    scrollMarkerIntoView(true);
  }, [release, scrollMarkerIntoView]);

  const scrollToLocalOffset = useCallback((localOffset: number) => {
    const scroller = scrollerRef.current;
    const root = articleRef.current;
    if (!scroller || !root) return;
    const paragraphs = [...root.querySelectorAll<HTMLElement>("[data-block-start]")];
    if (paragraphs.length === 0) return;
    let paragraph = paragraphs[0];
    for (const element of paragraphs) {
      if (Number(element.dataset.blockStart) > localOffset) break;
      paragraph = element;
    }

    let remaining = Math.max(0, localOffset - Number(paragraph.dataset.blockStart));
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode() as Text | null;
    while (node && remaining > node.length) {
      remaining -= node.length;
      node = walker.nextNode() as Text | null;
    }
    const range = document.createRange();
    if (node) {
      range.setStart(node, Math.min(node.length, remaining));
    } else {
      range.selectNodeContents(paragraph);
    }
    range.collapse(true);
    const rangeRect = typeof range.getBoundingClientRect === "function"
      ? range.getBoundingClientRect()
      : null;
    const anchorRect = rangeRect && (rangeRect.height > 0 || rangeRect.top !== 0)
      ? rangeRect
      : paragraph.getBoundingClientRect();
    const lead = Math.max(32, scroller.clientHeight * 0.28);
    const nextTop = Math.max(
      0,
      scroller.scrollTop + anchorRect.top - scroller.getBoundingClientRect().top - lead,
    );
    if (Math.abs(scroller.scrollTop - nextTop) < 1) return;
    startProgrammaticScroll(INSTANT_SCROLL_GRACE_MS);
    scroller.scrollTop = nextTop;
  }, [articleRef, scrollerRef, startProgrammaticScroll]);

  const scrollAfterSectionChange = useCallback((documentOffset: number) => {
    pendingScrollOffsetRef.current = documentOffset;
  }, []);

  // A new section (or the editor closing) starts at the top, unless a jump
  // parked a destination for the section that just rendered.
  const showSection = useEffectEvent(() => {
    if (editing) return;
    // A grace window opened just before this section change has nothing left to cover.
    programmaticScrollUntilRef.current = 0;
    // Whatever the user did before the section changed does not own the reset
    // scroll below.
    userIntentAtRef.current = Number.NEGATIVE_INFINITY;
    const pending = pendingScrollOffsetRef.current;
    pendingScrollOffsetRef.current = null;
    if (pending !== null && sectionStart !== null && pending >= sectionStart) {
      scrollToLocalOffset(pending - sectionStart);
      return;
    }
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
    if (textareaRef.current) textareaRef.current.scrollTop = 0;
  });
  useLayoutEffect(() => {
    showSection();
  }, [documentId, sectionId, editing]);

  // The inputs that scroll the pane. Listening here (not in the pane) keeps
  // the decision beside the scroll handler that consumes it.
  useEffect(() => {
    if (editing) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const markIntent = () => {
      userIntentAtRef.current = performance.now();
    };
    const markKeyIntent = (event: KeyboardEvent) => {
      if (SCROLL_KEYS.has(event.key)) markIntent();
    };
    const passive = { passive: true } as const;
    scroller.addEventListener("wheel", markIntent, passive);
    scroller.addEventListener("touchstart", markIntent, passive);
    scroller.addEventListener("touchmove", markIntent, passive);
    // Also lands on the scrollbar, which belongs to the scroller itself.
    scroller.addEventListener("pointerdown", markIntent, passive);
    scroller.addEventListener("keydown", markKeyIntent);
    return () => {
      scroller.removeEventListener("wheel", markIntent);
      scroller.removeEventListener("touchstart", markIntent);
      scroller.removeEventListener("touchmove", markIntent);
      scroller.removeEventListener("pointerdown", markIntent);
      scroller.removeEventListener("keydown", markKeyIntent);
    };
  }, [editing, scrollerRef]);

  return {
    followPaused,
    handleScroll,
    resume,
    release,
    scrollMarkerIntoView,
    scrollToLocalOffset,
    scrollAfterSectionChange,
  };
}
