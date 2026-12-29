import type { WorkerEngineId } from "../models/registry";

/**
 * Each engine in the renderer pool needs a worker factory.
 *
 * Each factory spells out `new Worker(new URL(<literal>, import.meta.url))`:
 * that exact form is what Vite recognises to bundle the worker.
 */
export const BROWSER_WORKER_FACTORIES: { readonly [Id in WorkerEngineId]: () => Worker } = {
  supertonic3: () => new Worker(new URL("../workers/supertonic3.worker.ts", import.meta.url), { type: "module" }),
  kokoro: () => new Worker(new URL("../workers/kokoro.worker.ts", import.meta.url), { type: "module" }),
  kitten: () => new Worker(new URL("../workers/kitten.worker.ts", import.meta.url), { type: "module" }),
  paradee: () => new Worker(new URL("../workers/paradee.worker.ts", import.meta.url), { type: "module" }),
  chatterbox: () => new Worker(new URL("../workers/chatterbox.worker.ts", import.meta.url), { type: "module" }),
  piper: () => new Worker(new URL("../workers/piper.worker.ts", import.meta.url), { type: "module" }),
};
