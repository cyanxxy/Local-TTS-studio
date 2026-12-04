import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadTextFile } from "./readerDownload";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("downloadTextFile", () => {
  it("keeps the blob URL alive after the click so the browser can read it", () => {
    vi.useFakeTimers();
    const create = vi.fn(() => "blob:test");
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    downloadTextFile({ fileName: "notes.md", mimeType: "text/markdown", content: "hi" });
    vi.advanceTimersByTime(1_000);
    expect(revoke).not.toHaveBeenCalled();
    expect(document.querySelector("a[download]")).toBeNull();
    vi.advanceTimersByTime(30_000);
    expect(revoke).toHaveBeenCalledWith("blob:test");
  });
});
