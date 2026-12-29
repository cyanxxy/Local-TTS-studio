import { useMemo } from "react";
import { getVoiceLibraryStore, type VoiceLibraryStore } from "../lib/voiceLibrary/store";
import type { NewVoice, VoicePatch, VoiceRecord } from "../lib/voiceLibrary/types";
import { useStoreSnapshot } from "./useStoreSnapshot";

export interface UseVoiceLibraryReturn {
  voices: VoiceRecord[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  createVoice: (input: NewVoice) => Promise<VoiceRecord>;
  /** Save several voices atomically; see VoiceLibraryStore.createVoices. */
  createVoices: (inputs: readonly NewVoice[]) => Promise<VoiceRecord[]>;
  updateVoice: (id: string, patch: VoicePatch) => Promise<VoiceRecord>;
  setFavorite: (id: string, favorite: boolean) => Promise<VoiceRecord>;
  deleteVoice: (id: string) => Promise<void>;
  importVoice: (bytes: Uint8Array) => Promise<VoiceRecord>;
  exportVoice: (id: string) => Promise<{ fileName: string; bytes: Uint8Array }>;
  store: VoiceLibraryStore;
}

const EMPTY_VOICES: VoiceRecord[] = [];

function listVoices(store: VoiceLibraryStore): Promise<VoiceRecord[]> {
  return store.listVoices();
}

/**
 * Live view of the Voice Library. The list reloads after every change made
 * through any store instance (including other tabs), and mutations reject
 * with user-presentable messages instead of setting `error`, so a form can
 * show them next to the field that caused them.
 */
export function useVoiceLibrary(store: VoiceLibraryStore = getVoiceLibraryStore()): UseVoiceLibraryReturn {
  const { data: voices, loading, error, refresh } = useStoreSnapshot(store, listVoices, EMPTY_VOICES);

  return useMemo(() => ({
    voices,
    loading,
    error,
    refresh,
    createVoice: (input) => store.createVoice(input),
    createVoices: (inputs) => store.createVoices(inputs),
    updateVoice: (id, patch) => store.updateVoice(id, patch),
    setFavorite: (id, favorite) => store.setFavorite(id, favorite),
    deleteVoice: (id) => store.deleteVoice(id),
    importVoice: (bytes) => store.importVoice(bytes),
    exportVoice: (id) => store.exportVoice(id),
    store,
  }), [error, loading, refresh, store, voices]);
}
