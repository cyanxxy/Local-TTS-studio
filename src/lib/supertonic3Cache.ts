/**
 * Cache Storage for Supertonic 3's pinned files, kept out of its runtime module
 * so the app shell can size and clear it without loading onnxruntime-web.
 * "transformers" in the name keeps it inside the app's clear-cache contract.
 */
export const SUPERTONIC3_CACHE_NAME = "transformers-cache-supertonic3-v1";
