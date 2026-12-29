import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  getWebGPUStatus: vi.fn(),
}));

vi.mock("../lib/webgpu", () => ({ getWebGPUStatus: mock.getWebGPUStatus }));

import { useAppEnvironment } from "./useAppEnvironment";

function setElectron(value: unknown) {
  Object.defineProperty(window, "electron", { value, configurable: true, writable: true });
}

describe("useAppEnvironment", () => {
  beforeEach(() => {
    mock.getWebGPUStatus.mockResolvedValue({ available: true, message: null });
    setElectron(undefined);
  });
  afterEach(() => {
    setElectron(undefined);
    document.documentElement.classList.remove("is-mac");
    vi.clearAllMocks();
  });

  it("checks the preload bridge without changing the renderer model list", () => {
    const { result, rerender } = renderHook(() => useAppEnvironment());
    expect(result.current.audio8Available).toBe(false);
    const models = result.current.supportedModels;
    expect(models).not.toContain("supertonic");

    setElectron({ isElectron: true, audio8: {}, platform: "darwin" });
    rerender();
    expect(result.current.audio8Available).toBe(true);
    expect(result.current.supportedModels).toBe(models);
  });

  it("marks the document for the Electron shell", () => {
    setElectron({ isElectron: true, audio8: {}, platform: "darwin" });
    renderHook(() => useAppEnvironment());
    expect(document.documentElement.classList.contains("is-mac")).toBe(true);
  });

  it("probes WebGPU on mount", async () => {
    const { result } = renderHook(() => useAppEnvironment());
    expect(result.current.webgpuStatus).toBeNull();
    await waitFor(() => expect(result.current.webgpuStatus).toEqual({ available: true, message: null }));
  });

  it("ignores a probe that finishes after the app is gone", async () => {
    let resolve!: (status: unknown) => void;
    mock.getWebGPUStatus.mockReturnValue(new Promise((r) => { resolve = r; }));
    const { result, unmount } = renderHook(() => useAppEnvironment());
    unmount();
    resolve({ available: false, message: "late" });
    await Promise.resolve();
    expect(result.current.webgpuStatus).toBeNull();
  });

  it("profiles model loads only for ?profile=1 in a development build", () => {
    expect(renderHook(() => useAppEnvironment()).result.current.debugProfiling).toBe(false);
    window.history.replaceState(null, "", "/?profile=1");
    try {
      expect(renderHook(() => useAppEnvironment()).result.current.debugProfiling).toBe(import.meta.env.DEV);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });
});
