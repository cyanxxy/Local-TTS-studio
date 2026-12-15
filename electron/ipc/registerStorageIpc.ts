import { promises as fs } from "fs";
import path from "path";
import { shell } from "electron";
import type { TrustedIpc } from "./trusted";

export interface StorageIpcOptions {
  userDataPath: () => string;
}

/** Every desktop model (bridge, native and Audio8) downloads under this folder. */
export function getModelCacheRoot(userDataPath: string): string {
  return path.join(userDataPath, "local-model-cache");
}

/**
 * Registers the Settings storage screen's "Reveal in Finder". The folder is
 * fixed here rather than sent by the renderer, so the channel cannot be used
 * to open an arbitrary path.
 */
export function registerStorageIpc(ipc: TrustedIpc, { userDataPath }: StorageIpcOptions): void {
  ipc.handle("app:reveal-model-cache", async () => {
    const folder = getModelCacheRoot(userDataPath());
    // Before the first download the folder does not exist yet, and openPath
    // would fail on it; an empty folder is the honest answer.
    await fs.mkdir(folder, { recursive: true });
    const failure = await shell.openPath(folder);
    if (failure) throw new Error(failure);
    return { path: folder };
  });
}
