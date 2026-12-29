import { useCallback, useEffect, useRef, useState } from "react";
import {
  getPagePath,
  getPageFromPath,
  PAGE_TABS,
  type AppPage,
} from "../lib/appRouting";

interface UseAppRoutingReturn {
  activePage: AppPage;
  availableTabs: Array<{ key: AppPage; label: string }>;
  isReaderPage: boolean;
  isStudioPage: boolean;
  navigateToPage: (page: AppPage) => void;
}

/**
 * `onHistoryLeave` runs when the browser's Back or Forward is about to take the
 * app off `from`, before the new page renders. The app's own navigation goes
 * through its handler, which does the same work first; history navigation
 * arrives here instead, and the page being left still needs to save what it
 * holds while it is still on screen.
 */
export function useAppRouting(
  onHistoryLeave?: (from: AppPage, to: AppPage) => void,
): UseAppRoutingReturn {
  const [activePage, setActivePage] = useState(() => getPageFromPath(window.location.pathname));
  const activePageRef = useRef(activePage);
  const onHistoryLeaveRef = useRef(onHistoryLeave);
  useEffect(() => {
    activePageRef.current = activePage;
    onHistoryLeaveRef.current = onHistoryLeave;
  });

  useEffect(() => {
    const syncFromPath = (event?: PopStateEvent) => {
      const nextPage = getPageFromPath(window.location.pathname);
      const canonicalPath = getPagePath(nextPage);
      if (window.location.pathname !== canonicalPath) {
        window.history.replaceState(
          null,
          "",
          `${canonicalPath}${window.location.search}${window.location.hash}`,
        );
      }

      const previousPage = activePageRef.current;
      if (event && nextPage !== previousPage) onHistoryLeaveRef.current?.(previousPage, nextPage);
      activePageRef.current = nextPage;
      setActivePage(nextPage);
    };

    syncFromPath();
    window.addEventListener("popstate", syncFromPath);
    return () => window.removeEventListener("popstate", syncFromPath);
  }, []);

  const navigateToPage = useCallback((page: AppPage) => {
    const nextPath = getPagePath(page);
    if (window.location.pathname !== nextPath) {
      window.history.pushState(null, "", `${nextPath}${window.location.search}${window.location.hash}`);
    }
    activePageRef.current = page;
    setActivePage(page);
  }, []);

  return {
    activePage,
    availableTabs: PAGE_TABS,
    isReaderPage: activePage === "reader",
    isStudioPage: activePage === "studio",
    navigateToPage,
  };
}
