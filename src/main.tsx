import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { SynthesisApp } from "./shared/SynthesisApp";

const root = document.getElementById("root")!;
if (window.electron?.isElectron) {
  createRoot(root).render(
    <StrictMode>
      <AppErrorBoundary>
        <SynthesisApp />
      </AppErrorBoundary>
    </StrictMode>,
  );
} else {
  root.textContent = "The Electron bridge is unavailable. Open or restart Open TTS from the desktop app.";
}
