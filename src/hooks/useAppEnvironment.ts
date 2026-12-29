import { useEffect, useMemo, useState } from "react";
import { BROWSER_ENGINE_IDS, type BrowserEngineId } from "../models/registry";
import { getWebGPUStatus, type WebGPUStatus } from "../lib/webgpu";

export interface AppEnvironment {
  /** Only native engines require the preload bridge. */
  audio8Available: boolean;
  /** `?profile=1` in a dev build: the model loader logs its timings. */
  debugProfiling: boolean;
  supportedModels: readonly BrowserEngineId[];
  /** WebGPU availability, or null until it has been probed. */
  webgpuStatus: WebGPUStatus | null;
}

export function useAppEnvironment(): AppEnvironment {
  const audio8Available = Boolean(window.electron?.audio8);
  const debugProfiling = useMemo(
    () => typeof window !== "undefined"
      && import.meta.env.DEV
      && new URLSearchParams(window.location.search).get("profile") === "1",
    [],
  );
  const [webgpuStatus, setWebgpuStatus] = useState<WebGPUStatus | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    const isMac = window.electron?.platform === "darwin";
    root.classList.toggle("is-mac", isMac);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void getWebGPUStatus().then((status) => {
      if (!cancelled) setWebgpuStatus(status);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return useMemo(() => ({
    audio8Available,
    debugProfiling,
    supportedModels: BROWSER_ENGINE_IDS,
    webgpuStatus,
  }), [debugProfiling, audio8Available, webgpuStatus]);
}
