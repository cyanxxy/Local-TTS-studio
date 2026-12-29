import { Suspense, useMemo, useState } from "react";
import { Qwen3RuntimeProvider } from "../contexts/Qwen3RuntimeContext";
import { AppFooter } from "../components/AppFooter";
import { AppHeader } from "../components/AppHeader";
import { ErrorBanner } from "../components/ErrorBanner";
import { LocalRuntimePages } from "../components/LocalRuntimePages";
import { ReaderSurface } from "../components/ReaderSurface";
import { StudioSurface } from "../components/StudioSurface";
import { SurfaceErrorBoundary } from "../components/SurfaceErrorBoundary";
import { getEngine } from "../models/registry";
import { lazyWithRetry } from "./lazyWithRetry";
import { SynthesisSessionProvider } from "./SynthesisSessionProvider";
import { useSynthesisShell } from "./synthesisSessionContext";

// Load the Voice Library, cloning and design tools on first visit.
const VoicesRoute = lazyWithRetry(() => import("../components/voices/VoicesRoute")
  .then((module) => module.VoicesRoute));

// The app settings dialog is only mounted once the user asks for it. It sits
// inside a SurfaceErrorBoundary, so a failed chunk costs only the dialog.
const AppSettingsDialog = lazyWithRetry(() => import("../components/AppSettingsDialog")
  .then((module) => module.AppSettingsDialog));

function SynthesisShell() {
  // The shell's own slice of the session, so the header and footer do not
  // re-render with every keystroke, model-state tick and streamed chunk.
  const { appSettings, chrome, environment, preferences, routing, studioDesktopModel } = useSynthesisShell();
  const { supportedModels, audio8Available } = environment;
  const { activePage, isReaderPage, isStudioPage } = routing;
  const isVoicesPage = activePage === "voices";
  // Reader focus layout: hides the app header and page tabs for reading.
  const [readerImmersive, setReaderImmersive] = useState(false);
  const onSurface = isStudioPage || isReaderPage;
  const { showWasmBadge, webgpuModeNote, showSingleThreadedNote } = chrome;
  const cpuMode = useMemo(
    () => (showWasmBadge ? { note: webgpuModeNote, singleThreaded: showSingleThreadedNote } : null),
    [showSingleThreadedNote, showWasmBadge, webgpuModeNote],
  );
  const runtimeBadges = useMemo(() => (
    isStudioPage
      ? [
          ...supportedModels.map((model) => getEngine(model).label),
          getEngine("supertonic3").label,
          "WebGPU · CPU",
          ...(audio8Available ? ["Audio8 · Native CPU"] : []),
        ]
      : null
  ), [supportedModels, audio8Available, isStudioPage]);

  return (
    <div className="min-h-screen font-sans text-text-primary">
      <div className={`app-page ${isReaderPage ? "w-full px-3 py-3 sm:px-4 sm:py-4 md:px-6 md:py-6" : "w-full px-4 py-6 sm:px-6 sm:py-8 md:px-8 md:py-6 lg:py-10"}`}>

        <AppHeader
          immersive={isReaderPage && readerImmersive}
          compact={isReaderPage}
          subtitle={studioDesktopModel === "audio8"
            ? "Audio8 ONNX INT4 synthesis runs locally after its one-time model download."
            : "Text to speech, entirely on your device."}
          cpuMode={cpuMode}
          onOpenSettings={appSettings.onOpen}
          tabs={routing.tabs}
          activePage={activePage}
          onNavigate={routing.navigate}
        />

        <ErrorBanner error={onSurface ? chrome.visibleError : null} />

        {/* The page's own content; the header, notices and footer stay outside. */}
        <main>
          {/* Studio and Reader swap in place. Keying the wrapper on the page
              replays the fade; the animation is opacity-only so the Reader's
              fixed player dock keeps the viewport as its containing block. */}
          <div key={activePage} className="animate-page-swap">
            {isStudioPage && <StudioSurface />}
            {isReaderPage && <ReaderSurface immersive={readerImmersive} onImmersiveChange={setReaderImmersive} />}
          </div>

          {isVoicesPage && (
            <SurfaceErrorBoundary name="The Voice Library" resetKeys={[activePage]}>
              <Suspense fallback={null}>
                <VoicesRoute />
              </Suspense>
            </SurfaceErrorBoundary>
          )}

          <LocalRuntimePages />
        </main>

        {!isReaderPage && (
          <AppFooter
            runtimeBadges={runtimeBadges}
            note={(isStudioPage ? chrome.activeModelSupportMessage : null)
              ?? "More local models as compatible runtimes land."}
          />
        )}

      </div>
      {appSettings.open && (
        <SurfaceErrorBoundary
          name="Settings"
          resetKeys={[]}
          onDismiss={appSettings.onClose}
          className="fixed inset-x-4 bottom-4 z-50 sm:left-auto sm:w-[420px]"
        >
          <Suspense fallback={null}>
            <AppSettingsDialog
              open={appSettings.open}
              preferences={preferences.value}
              onChange={preferences.update}
              onReset={preferences.reset}
              onClose={appSettings.onClose}
            />
          </Suspense>
        </SurfaceErrorBoundary>
      )}
    </div>
  );
}

export function SynthesisApp() {
  return (
    <Qwen3RuntimeProvider>
      <SynthesisSessionProvider>
        <SynthesisShell />
      </SynthesisSessionProvider>
    </Qwen3RuntimeProvider>
  );
}
