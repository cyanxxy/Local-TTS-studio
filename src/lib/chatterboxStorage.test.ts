import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import { CHATTERBOX_DEFAULT_VOICE } from "./chatterboxModel";

vi.mock("@huggingface/transformers", () => ({ env: { cacheKey: "transformers-cache" } }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

const modelUrl = "https://huggingface.co/ResembleAI/chatterbox-turbo-ONNX/resolve/rev/onnx/language_model_q4.onnx";

it("counts actual IndexedDB bytes without reading model bodies while native Cache Storage is available", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("caches", { has: async () => false, open: async () => ({}), delete: async () => true, keys: async () => [] });
  const { getTransformersModelCache } = await import("./transformersCache");
  const { getModelCacheBytes, clearModelCacheForModel } = await import("./modelCache");
  const store = await getTransformersModelCache();
  await store!.put(modelUrl, new Response(new Uint8Array(4096)));
  await store!.put("https://example.com/other", new Response("untouched"));
  const get = vi.spyOn(IDBObjectStore.prototype, "get");
  expect(await getModelCacheBytes("chatterbox")).toBe(4096);
  expect(get.mock.contexts.every((table) => (table as IDBObjectStore).name === "entry-sizes")).toBe(true);
  await store!.put(modelUrl, new Response("updated"));
  expect(await getModelCacheBytes("chatterbox")).toBe(7);
  expect((await clearModelCacheForModel("chatterbox")).deletedEntries).toBe(1);
  expect(await getModelCacheBytes("chatterbox")).toBe(0);
  expect(await (await store!.match("https://example.com/other"))!.text()).toBe("untouched");
});

it.each([true, false])("preserves version 1 assets and distinguishes pinned sizes from unknown sizes (pinned %s)", async (pinned) => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("caches", undefined);
  const voice = CHATTERBOX_DEFAULT_VOICE;
  const url = pinned ? `https://huggingface.co/${voice.modelId}/resolve/${voice.revision}/${voice.file}` : modelUrl;
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("local-tts-model-cache-v1", 1);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore("cache-entries", { keyPath: "id" });
      store.createIndex("cacheName", "cacheName");
      store.put({ id: "transformers-cache::" + url, cacheName: "transformers-cache", url, body: new ArrayBuffer(16) });
    };
    open.onsuccess = () => { open.result.close(); resolve(); };
  });
  const { getModelCacheBytes, clearModelCacheForModel } = await import("./modelCache");
  expect(await getModelCacheBytes("chatterbox")).toBe(pinned ? voice.integrity.byteLength : null);
  expect((await clearModelCacheForModel("chatterbox")).deletedEntries).toBe(1);
  expect(await getModelCacheBytes("chatterbox")).toBe(0);
});

it("counts each backend once when native and IndexedDB assets coexist", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const files = new Map([
    [modelUrl, "native"],
    ["https://example.com/other", "unrelated"],
  ]);
  const native = {
    keys: async () => [...files.keys()].map((url) => new Request(url)),
    match: async (req: Request) => new Response(files.get(req.url)),
    delete: async (req: Request) => files.delete(req.url),
  };
  vi.stubGlobal("caches", {
    open: async () => native,
    keys: async () => ["transformers-cache"],
    has: async () => true,
    delete: async () => true,
  });
  const { getTransformersModelCache } = await import("./transformersCache");
  const { getModelCacheBytes, clearModelCacheForModel } = await import("./modelCache");
  const store = await getTransformersModelCache();
  await store!.put(modelUrl, new Response("db"));
  expect(await getModelCacheBytes("chatterbox")).toBe(8);
  expect((await clearModelCacheForModel("chatterbox")).deletedEntries).toBe(2);
  expect(await getModelCacheBytes("chatterbox")).toBe(0);
  expect(files.size).toBe(1);
});

it("measures and clears shared and dedicated caches when IndexedDB supplies global caches", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("caches", undefined);
  const { getTransformersModelCache } = await import("./transformersCache");
  const { getModelCacheBytes, clearModelCacheForModel, getModelCacheKeys } = await import("./modelCache");
  const shared = await getTransformersModelCache();
  await shared!.put(modelUrl, new Response("model"));
  const kitten = await caches.open("transformers-cache-kitten-v1");
  await kitten.put("https://example.com/kitten", new Response("kitten"));
  const voices = await caches.open("kokoro-voices");
  await voices.put("https://example.com/voice", new Response("test"));
  expect(await getModelCacheBytes("chatterbox")).toBe(5);
  expect(await getModelCacheBytes("kitten")).toBe(6);
  expect(await getModelCacheBytes("kokoro")).toBe(4);
  expect(await getModelCacheKeys()).toHaveLength(3);
  for (const id of ["kitten", "chatterbox", "kokoro"] as const) {
    await clearModelCacheForModel(id);
    expect(await getModelCacheBytes(id)).toBe(0);
  }
  expect(await getModelCacheKeys()).toEqual([]);
});
