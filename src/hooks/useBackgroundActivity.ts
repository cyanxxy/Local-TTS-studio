import { useEffect } from "react";

// The shared player and native model page can be mounted at the same time.
// Bridge short gaps between Reader sections without throttling the next render.
let active = 0;
let idleTimer: number | undefined;

export function useBackgroundActivity(busy: boolean): void {
  useEffect(() => {
    const desktop = window.electron;
    if (!busy || !desktop?.setAudioActive) return;
    window.clearTimeout(idleTimer);
    if (++active === 1) desktop.setAudioActive(true);
    return () => {
      if (--active !== 0) return;
      idleTimer = window.setTimeout(() => desktop.setAudioActive?.(false), 3000);
    };
  }, [busy]);
}
