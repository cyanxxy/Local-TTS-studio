import { useCallback, useEffect, useState } from "react";
import { FolderOpen, RefreshCw, Trash2 } from "lucide-react";
import { clearModelCacheForModel, getModelCacheBytes } from "../lib/modelCache";
import { WORKER_ENGINE_IDS, ENGINE_REGISTRY, getEngine, type RustBridgeEngineId } from "../models/registry";
import { formatBytes } from "./localRuntime/utils";

interface StorageItem {
  id: string;
  label: string;
  detail: string;
  /** Null while it is being measured or could not be. */
  bytes: number | null;
  clear: () => Promise<unknown>;
}

const RUST_BRIDGE_ENGINE_IDS = ENGINE_REGISTRY
  .filter((engine) => engine.runtime === "rust-bridge")
  .map((engine) => engine.id as RustBridgeEngineId);

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Every place the desktop app keeps downloads and cached audio, with what each one takes. */
function storageItems(): Array<Omit<StorageItem, "bytes"> & { measure: () => Promise<number | null> }> {
  const electron = window.electron;
  const items: Array<Omit<StorageItem, "bytes"> & { measure: () => Promise<number | null> }> = [];

  const localTts = electron?.localTts;
  if (localTts) {
    for (const model of RUST_BRIDGE_ENGINE_IDS) {
      items.push({
        id: model,
        label: getEngine(model).label,
        detail: "Downloaded model files",
        measure: async () => (await localTts.getCacheInfo({ model })).sizeBytes,
        clear: () => localTts.clearCache({ model }),
      });
    }
  }

  const audio8 = electron?.audio8;
  if (audio8) {
    items.push({
      id: "audio8",
      label: getEngine("audio8").label,
      detail: "Downloaded model files",
      measure: async () => (await audio8.getCacheInfo()).sizeBytes,
      clear: () => audio8.clearCache(),
    });
  }

  for (const model of WORKER_ENGINE_IDS) {
    items.push({
      id: model,
      label: getEngine(model).label,
      detail: "Downloaded model files",
      measure: () => getModelCacheBytes(model),
      clear: () => clearModelCacheForModel(model),
    });
  }

  // Older profiles may still have the retired engine's downloads.
  items.push({
    id: "supertonic",
    label: "Supertonic 2 (legacy)",
    detail: "Older model files",
    measure: () => getModelCacheBytes("supertonic"),
    clear: () => clearModelCacheForModel("supertonic"),
  });

  const readerLibrary = electron?.readerLibrary;
  if (readerLibrary) {
    const { getAudioUsage, clearAudio } = readerLibrary;
    items.push({
      id: "reader-audio",
      label: "Reader audio",
      detail: "Narration saved so books replay without regenerating",
      measure: async () => (await getAudioUsage()).bytes,
      clear: () => clearAudio(),
    });
  }

  return items;
}

type StorageSource = ReturnType<typeof storageItems>[number];

/** Each source's size in bytes, or null where it could not be measured. */
async function measureSources(sources: readonly StorageSource[]): Promise<Record<string, number | null>> {
  const measured = await Promise.all(sources.map(async (source) => {
    try {
      return [source.id, await source.measure()] as const;
    } catch {
      return [source.id, null] as const;
    }
  }));
  return Object.fromEntries(measured);
}

/**
 * The Settings storage screen: what each model download and the Reader's audio
 * cache take on disk, with a delete for each. A deleted model downloads again
 * the next time it is used; deleted Reader audio is regenerated on playback.
 */
export function StorageSettings() {
  const [sources] = useState(storageItems);
  const [sizes, setSizes] = useState<Record<string, number | null>>({});
  // Starts true: the first measurement runs on mount.
  const [measuring, setMeasuring] = useState(true);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const applySizes = useCallback((measured: Record<string, number | null>) => {
    setSizes((current) => ({ ...current, ...measured }));
    setMeasuring(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void measureSources(sources).then((measured) => {
      if (!cancelled) applySizes(measured);
    });
    return () => {
      cancelled = true;
    };
  }, [applySizes, sources]);

  const measure = async (only?: string) => {
    setMeasuring(true);
    applySizes(await measureSources(sources.filter((source) => only === undefined || source.id === only)));
  };

  const remove = async (source: StorageSource) => {
    setConfirming(null);
    setBusy(source.id);
    setError(null);
    try {
      await source.clear();
    } catch (cause) {
      setError(`Could not delete ${source.label}: ${errorMessage(cause)}`);
    } finally {
      await measure(source.id);
      setBusy(null);
    }
  };

  const reveal = async () => {
    setError(null);
    try {
      await window.electron?.storage?.revealModelCache();
    } catch (cause) {
      setError(`Could not open the models folder: ${errorMessage(cause)}`);
    }
  };

  const partial = sources.some((source) => sizes[source.id] === null);
  const total = sources.reduce((sum, source) => sum + (sizes[source.id] ?? 0), 0);
  const canReveal = Boolean(window.electron?.storage);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm text-text-muted">Total on this device</p>
          <p className="font-display text-2xl font-semibold text-text-primary" aria-live="polite">
            {measuring ? "Measuring…" : partial ? "At least " + formatBytes(total) : formatBytes(total)}
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => void measure()}
            disabled={measuring}
            className="flex items-center gap-2 rounded-xl border border-border bg-panel/45 px-3 py-2 text-sm font-medium text-text-secondary transition-colors hover:bg-panel/70 disabled:opacity-60"
          >
            <RefreshCw size={14} className={measuring ? "animate-spin" : ""} /> Refresh
          </button>
          {canReveal && (
            <button
              type="button"
              onClick={() => void reveal()}
              className="flex items-center gap-2 rounded-xl border border-border bg-panel/45 px-3 py-2 text-sm font-medium text-text-secondary transition-colors hover:bg-panel/70"
            >
              <FolderOpen size={14} /> {window.electron?.platform === "darwin" ? "Reveal in Finder" : window.electron?.platform === "win32" ? "Show in Explorer" : "Open folder"}
            </button>
          )}
        </div>
      </div>

      {error && <p role="alert" className="text-sm text-danger">{error}</p>}

      <ul className="divide-y divide-border/70">
        {sources.map((source) => {
          const bytes = sizes[source.id];
          const empty = bytes === 0;
          if (source.id === "supertonic" && (bytes === undefined || empty)) return null;
          const working = busy === source.id;
          return (
            <li key={source.id} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <p className="text-base font-semibold text-text-primary">{source.label}</p>
                <p className="text-sm text-text-muted">
                  {bytes === undefined
                    ? "Measuring…"
                    : bytes === null
                      ? "Size unavailable"
                      : empty
                        ? "Nothing stored"
                        : `${formatBytes(bytes)} · ${source.detail}`}
                </p>
              </div>
              {confirming === source.id ? (
                <div className="flex shrink-0 gap-1">
                  <button
                    type="button"
                    onClick={() => setConfirming(null)}
                    className="rounded-lg px-3 py-1.5 text-sm font-medium text-text-muted hover:bg-text-primary/[0.07]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void remove(source)}
                    className="rounded-lg bg-danger px-3 py-1.5 text-sm font-semibold text-white"
                  >
                    Delete
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  aria-label={`Delete ${source.label}`}
                  onClick={() => setConfirming(source.id)}
                  disabled={busy !== null || bytes === undefined || empty}
                  className="flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium text-text-muted transition-colors hover:bg-text-primary/[0.07] hover:text-danger disabled:pointer-events-none disabled:opacity-40"
                >
                  <Trash2 size={13} /> {working ? "Deleting…" : "Delete"}
                </button>
              )}
            </li>
          );
        })}
      </ul>

      <p className="max-w-xl text-xs leading-5 text-text-muted">
        A deleted model downloads again the next time you use it. Deleted Reader audio is regenerated when you play
        that section. A Qwen3 folder you picked yourself is not counted or deleted here.
      </p>
    </div>
  );
}
