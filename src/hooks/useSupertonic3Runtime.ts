import type { UseModelLoaderReturn } from "./useModelLoader";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { MIN_TEXT_LENGTH } from "../constants";
import type { EngineRuntime, SynthesisRequest } from "../shared/engineRuntime";
import type { GenerationTuningSettings } from "../types";
import type { UseAudioPlayerReturn } from "./useAudioPlayer";
import { useSynthesisQueue } from "./useSynthesisQueue";
import { useTTS } from "./useTTS";
import { streamWorkerGeneration, workerGenerateRequest } from "./workerGeneration";

interface Options {
  /** The visible surface runs Supertonic 3: its worker starts and its model loads. */
  active: boolean;
  loader: UseModelLoaderReturn;
  text: string;
  voice: string;
  language: string;
  /** Sampling seed for the surface generation, or null for a fresh one each time. */
  seed?: number | null;
  generationSettings: GenerationTuningSettings;
  player: UseAudioPlayerReturn;
  setShowPlayer: (show: boolean) => void;
}

/** The GENERATE field that fixes the sampling seed, when there is one. */
function seedFields(seed: number | null | undefined): Readonly<Record<string, unknown>> | undefined {
  return seed == null ? undefined : { seed };
}

export function useSupertonic3Runtime({
  active,
  loader,
  text,
  voice,
  language,
  seed,
  generationSettings,
  player,
  setShowPlayer,
}: Options): EngineRuntime<"supertonic3"> {
  const { acquireWorker, getWorker: getPooledWorker, hardRestartModel } = loader;
  const modelState = loader.states.supertonic3;
  const streamStartedRef = useRef(false);
  const synthesisSeqRef = useRef(0);
  // Depend on the player's stable functions, not on the object, which changes
  // identity with every player state update while audio streams.
  const { beginStream, endStream, reset: resetPlayer, scheduleChunk, stopAll } = player;
  const onAudioChunk = useCallback((chunk: Parameters<UseAudioPlayerReturn["scheduleChunk"]>[0]) => {
    void scheduleChunk(chunk);
  }, [scheduleChunk]);
  const onComplete = useCallback(() => endStream({ completed: true }), [endStream]);
  const getWorker = useCallback(() => getPooledWorker("supertonic3"), [getPooledWorker]);
  const tts = useTTS({ getWorker, onAudioChunk, onComplete });
  const cancelTts = tts.cancel;
  const abortTts = tts.abort;
  const generateTts = tts.generate;
  const { queue, busy: synthesisBusy, holdForeground } = useSynthesisQueue(tts.isGenerating);

  useEffect(() => {
    if (!active) {
      if (!tts.isGenerating) streamStartedRef.current = false;
      return;
    }
    if (!tts.isGenerating && streamStartedRef.current) {
      streamStartedRef.current = false;
      endStream();
    }
  }, [active, endStream, tts.isGenerating]);

  const canGenerate = modelState.ready
    && !tts.isGenerating
    && !synthesisBusy
    && text.trim().length >= MIN_TEXT_LENGTH;
  const handleGenerate = useCallback(() => {
    if (!canGenerate) return;
    holdForeground();
    resetPlayer();
    beginStream();
    streamStartedRef.current = true;
    setShowPlayer(true);
    generateTts(text, "supertonic3", voice, { ...generationSettings, language }, seedFields(seed));
  }, [
    beginStream,
    canGenerate,
    generateTts,
    generationSettings,
    holdForeground,
    language,
    resetPlayer,
    seed,
    setShowPlayer,
    text,
    voice,
  ]);
  // A worker that does not answer a soft abort is replaced, unless it
  // already was. Stopping otherwise keeps the model loaded. The replacement
  // starts whenever the surface or a synthesize hold still needs a worker.
  const replaceUnresponsiveWorker = useCallback((worker: Worker) => {
    if (getWorker() !== worker) return;
    cancelTts();
    streamStartedRef.current = false;
    hardRestartModel("supertonic3");
  }, [cancelTts, getWorker, hardRestartModel]);
  const abortGeneration = useCallback(() => {
    abortTts(replaceUnresponsiveWorker);
  }, [abortTts, replaceUnresponsiveWorker]);
  const handleStop = useCallback(() => {
    if (tts.isGenerating) abortGeneration();
    stopAll();
  }, [abortGeneration, stopAll, tts.isGenerating]);
  const cancelActiveGeneration = useCallback(() => {
    if (tts.isGenerating) abortGeneration();
  }, [abortGeneration, tts.isGenerating]);
  const resetGeneratedAudio = useCallback(() => {
    streamStartedRef.current = false;
    cancelActiveGeneration();
    resetPlayer();
    setShowPlayer(false);
  }, [cancelActiveGeneration, resetPlayer, setShowPlayer]);
  const retryLoad = useCallback(() => hardRestartModel("supertonic3"), [hardRestartModel]);

  const synthesize = useCallback((request: SynthesisRequest<"supertonic3">) => queue.enqueue((signal) => (
    (async function* () {
      const hold = await acquireWorker("supertonic3", signal);
      try {
        synthesisSeqRef.current += 1;
        yield* streamWorkerGeneration({
          worker: hold.worker,
          generationId: `supertonic3-synthesize-${synthesisSeqRef.current}`,
          request: workerGenerateRequest(request.text, request.settings.voice, {
            ...request.tuning,
            language: request.settings.language,
          }, seedFields(request.seed ?? request.settings.seed)),
          signal,
          lifetime: hold.lifetime,
          // The hold is released as the request unwinds.
          onUnresponsive: () => replaceUnresponsiveWorker(hold.worker),
          failureMessage: "Supertonic 3 worker failed.",
          stoppedMessage: "Supertonic 3 stopped before the request finished.",
        });
      } finally {
        hold.release();
      }
    })()
  ), request.signal), [acquireWorker, queue, replaceUnresponsiveWorker]);

  return useMemo(() => ({
    id: "supertonic3",
    modelState,
    canGenerate,
    isGenerating: tts.isGenerating,
    generationProgress: tts.generationProgress,
    stats: tts.stats,
    error: tts.error,
    handleGenerate,
    handleStop,
    cancelActiveGeneration,
    resetGeneratedAudio,
    retryLoad,
    synthesize,
  }), [
    cancelActiveGeneration,
    canGenerate,
    handleGenerate,
    handleStop,
    resetGeneratedAudio,
    retryLoad,
    synthesize,
    tts.error,
    tts.generationProgress,
    tts.isGenerating,
    tts.stats,
    modelState,
  ]);
}
