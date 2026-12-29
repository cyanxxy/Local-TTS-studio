import { vi } from "vitest";
import type { ReaderLibraryBridge as DesktopBridge } from "../electron";
import type { ReaderDocumentRecord } from "./readerDocument";

export function installDesktopBridge(overrides: Partial<DesktopBridge> = {}): DesktopBridge {
  const documents = new Map<string, ReaderDocumentRecord>();
  let activeDocumentId: string | null = null;
  const bridge: DesktopBridge = {
    listDocuments: vi.fn(async () => [...documents.values()]),
    saveProgress: vi.fn(async (id, progress) => {
      const current = documents.get(id);
      if (current) documents.set(id, { ...current, progress: progress as ReaderDocumentRecord["progress"] });
    }),
    getAudioSignature: vi.fn(async () => null),
    clearAudio: vi.fn(async () => undefined),
    getAudioUsage: vi.fn(async () => ({ bytes: 0, entries: 0 })),
    subscribeFlushRequests: () => () => undefined,
    saveDocument: vi.fn(async (document) => {
      const record = document as ReaderDocumentRecord;
      documents.set(record.id, record);
    }),
    deleteDocument: vi.fn(async (id) => {
      documents.delete(id);
    }),
    getActiveDocumentId: vi.fn(async () => activeDocumentId),
    setActiveDocumentId: vi.fn(async (id) => {
      activeDocumentId = id;
    }),
    saveAudio: vi.fn(async () => undefined),
    getAudio: vi.fn(async () => null),
    deleteAudio: vi.fn(async () => undefined),
    ...overrides,
  };
  window.electron = { isElectron: true, readerLibrary: bridge };
  return bridge;
}
