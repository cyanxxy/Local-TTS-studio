import { Suspense, useMemo } from "react";
import { useReaderMediaSession } from "../hooks/useReaderMediaSession";
import type { ReaderLookaheadStatus } from "../hooks/useReaderLookahead";
import { getEngine, surfaceEngineVoiceLabel } from "../models/registry";
import { lazyWithRetry } from "../shared/lazyWithRetry";
import { useSynthesisSession } from "../shared/synthesisSessionContext";
import { SurfaceErrorBoundary } from "./SurfaceErrorBoundary";
import { renderSurfaceEngineSettings } from "./surfaceEngineSettings";

// The Reader is a large subtree most sessions never open. It sits inside a
// SurfaceErrorBoundary, so a chunk that fails to load or a page that throws
// costs only the Reader, never Studio's state.
const AdvancedReaderPage = lazyWithRetry(() => import("./AdvancedReaderPage")
  .then((module) => module.AdvancedReaderPage));

function nextPartStatus(status: ReaderLookaheadStatus): "preparing" | "ready" | null {
  if (status === "ready") return "ready";
  return status === "rendering" ? "preparing" : null;
}

interface ReaderSurfaceProps {
  immersive: boolean;
  onImmersiveChange: (immersive: boolean) => void;
}

/** The Reader page, wired to the shared session's library, engines and player. */
export function ReaderSurface({ immersive, onImmersiveChange }: ReaderSurfaceProps) {
  const session = useSynthesisSession();
  const { documents, engines, environment, player, reader, routing } = session;
  const { library, runtime, session: readerSession } = reader;
  const { browserSupport } = environment;
  const { states: browserStates } = engines.browser;
  const { kokoro: kokoroState, supertonic: supertonicState } = browserStates;
  const readerEngine = getEngine(reader.engineId);
  // The session object is rebuilt on every playback tick, so the settings
  // control is memoised on the fields it actually reads. A fresh node each
  // render would defeat ReaderVoiceMenu's memo while the popover is open.
  const { desktopModel } = reader;
  const { navigate } = routing;
  const {
    audio8Voice, changeAudio8Voice, audio8Settings, changeAudio8Sampling, audio8,
    supertonic3Voice, supertonic3Language, changeSupertonic3Voice, changeSupertonic3Language,
    supertonic3Seed, changeSupertonic3Seed, activeModel, chatterbox, changeChatterbox,
    currentModelState, supertonicLanguage, changeSupertonicLanguage,
  } = engines;
  const desktopModelSettings = useMemo(
    () => renderSurfaceEngineSettings(session, desktopModel),
    // `session` itself is excluded on purpose: only the fields below are read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      desktopModel, navigate, audio8Voice, changeAudio8Voice, audio8Settings, changeAudio8Sampling,
      audio8.cacheInfo, audio8.cacheBusy, audio8.cacheStatus, audio8.clearCache,
      supertonic3Voice, supertonic3Language, changeSupertonic3Voice, changeSupertonic3Language,
      supertonic3Seed, changeSupertonic3Seed, activeModel, chatterbox, changeChatterbox,
      currentModelState, supertonicLanguage, changeSupertonicLanguage,
    ],
  );
  useReaderMediaSession({
    active: routing.isReaderPage,
    document: readerSession.document,
    chapter: readerSession.activeChapter,
    section: readerSession.activeSection,
    previousSection: readerSession.previousSection,
    nextSection: readerSession.nextSection,
    player: player.state,
    playSection: readerSession.playSection,
  });

  return (
    <SurfaceErrorBoundary name="The Reader" resetKeys={[routing.activePage]}>
      <Suspense fallback={null}>
        <AdvancedReaderPage
          fullScreen
          text={readerSession.activeSectionText}
          onTextChange={readerSession.changeSectionText}
          onEditStart={readerSession.startSectionEdit}
          onEditEnd={readerSession.endSectionEdit}
          onImportDocument={documents.importDocument}
          onImportFile={documents.importReaderFile}
          onImportUrl={documents.importReaderUrl}
          isImportingDocument={documents.isImporting}
          documents={library.documents}
          activeDocument={readerSession.document}
          activeChapter={readerSession.activeChapter}
          activeSection={readerSession.activeSection}
          previousSection={readerSession.previousSection}
          nextSection={readerSession.nextSection}
          nextPartStatus={nextPartStatus(reader.lookahead.status)}
          audiobook={reader.audiobook}
          onNavigateToOffset={readerSession.navigateToOffset}
          onAutoAdvanceHoldChange={readerSession.setAutoAdvanceHold}
          viewPreferences={reader.viewPreferences}
          onViewPreferencesChange={reader.updateViewPreferences}
          libraryLoading={library.loading}
          libraryError={library.error}
          libraryPersistent={library.persistent}
          onNewDocument={readerSession.newDocument}
          onOpenDocument={readerSession.openDocument}
          onDeleteDocument={readerSession.deleteDocument}
          onUpdateDocumentMetadata={library.updateActiveMetadata}
          onAddBookmark={library.addBookmark}
          onRemoveBookmark={library.removeBookmark}
          onAddNote={library.addNote}
          onUpdateNote={library.updateNote}
          onRemoveNote={library.removeNote}
          onAddHighlight={library.addHighlight}
          onUpdateHighlight={library.updateHighlight}
          onRemoveHighlight={library.removeHighlight}
          activeModel={engines.activeModel}
          onModelChange={reader.changeModel}
          desktopModelOptions={engines.desktopModelOptions.reader}
          // Unit-streaming engines keep extending the segment being generated
          // (the last one), so estimated word timing settles only once the next
          // segment starts or generation ends. Earlier segments are final.
          growingSegmentId={
            readerEngine.capabilities.streamingGranularity === "unit" && runtime.isGenerating
              ? player.state.segments.at(-1)?.id ?? null
              : null
          }
          desktopVoiceLabel={reader.desktopModel
            ? surfaceEngineVoiceLabel(reader.desktopModel, engines.surfaceEngineSettings)
            : undefined}
          desktopModelSettings={desktopModelSettings}
          kokoroState={kokoroState}
          supertonicState={supertonicState}
          modelStates={browserStates}
          visibleModels={browserSupport.supportedModels}
          unavailableModels={engines.unavailableModels}
          kokoroVoices={engines.kokoroVoices}
          voice={engines.voice}
          onVoiceChange={engines.changeVoice}
          quality={engines.quality}
          onQualityChange={engines.changeQuality}
          canGenerate={runtime.canGenerate}
          modelReady={runtime.modelState.ready}
          modelError={runtime.modelState.error}
          loadingProgress={runtime.modelState.downloadProgress}
          generationProgress={runtime.generationProgress}
          isGenerating={runtime.isGenerating}
          onGenerate={reader.generate}
          onRetryLoad={reader.retryLoad}
          onStop={reader.stop}
          stats={runtime.stats}
          isPlaying={player.state.isPlaying}
          clock={player.state.clock}
          totalDuration={player.state.totalDuration}
          playbackRate={player.state.playbackRate}
          onPlaybackRateChange={reader.setPlaybackRate}
          segments={player.state.segments}
          activeSegmentId={player.state.activeSegmentId}
          onTogglePlay={player.togglePlay}
          onSeek={player.state.seek}
          onSkipBackward={player.skipBackward}
          onSkipForward={player.skipForward}
          onDownload={player.downloadAudio}
          isRetaking={readerEngine.capabilities.retake && engines.browser.isRetakingSegment}
          onRetakeSegment={reader.retakeSegment}
          canRetakeSegments={readerEngine.capabilities.retake}
          onJumpToSegment={reader.jumpToSegment}
          generationError={runtime.error}
          immersive={immersive}
          onImmersiveChange={onImmersiveChange}
        />
      </Suspense>
    </SurfaceErrorBoundary>
  );
}
