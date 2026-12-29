import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useBackgroundActivity } from "./useBackgroundActivity";

it("keeps overlapping playback and generation active until the last activity settles", () => {
  vi.useFakeTimers();
  const original = window.electron;
  const setAudioActive = vi.fn();
  window.electron = { isElectron: true, setAudioActive };
  try {
    const a = renderHook(() => useBackgroundActivity(true));
    const b = renderHook((busy) => useBackgroundActivity(busy), { initialProps: true });
    a.unmount();
    vi.advanceTimersByTime(5000);
    expect(setAudioActive.mock.calls).toEqual([[true]]);
    b.rerender(false);
    vi.advanceTimersByTime(1500);
    b.rerender(true);
    vi.advanceTimersByTime(3000);
    expect(setAudioActive).not.toHaveBeenCalledWith(false);
    b.unmount();
    vi.advanceTimersByTime(3000);
    expect(setAudioActive).toHaveBeenLastCalledWith(false);
  } finally {
    window.electron = original;
    vi.useRealTimers();
  }
});
