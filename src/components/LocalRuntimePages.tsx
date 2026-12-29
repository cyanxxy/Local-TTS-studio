import { Suspense } from "react";
import { ENGINES } from "../models/registry";
import { isSetupPage } from "../lib/appRouting";
import { lazyWithRetry } from "../shared/lazyWithRetry";
import { useSynthesisSession } from "../shared/synthesisSessionContext";
import { SurfaceErrorBoundary } from "./SurfaceErrorBoundary";

// Each per-model setup page is a large subtree most sessions never open.
const LocalRuntimePage = lazyWithRetry(() => import("./LocalRuntimePage")
  .then((module) => module.LocalRuntimePage));

/** The setup page of the desktop model the route names, mounted only while it is routed. */
export function LocalRuntimePages() {
  const { routing, studio } = useSynthesisSession();
  const page = routing.activePage;
  if (!isSetupPage(page)) return null;

  // Switching engines must release the previous page's model and audio buffers.
  const config = ENGINES[page].setupPage;
  return (
    <section key={page} data-testid={`local-runtime-panel-${page}`}>
      <SurfaceErrorBoundary name={`The ${config.name} page`} resetKeys={[page]}>
        <Suspense fallback={null}>
          <LocalRuntimePage
            active
            model={page}
            name={config.name}
            releaseDate={config.releaseDate}
            params={config.params}
            highlights={config.highlights}
            links={config.links}
            initialText={studio.text}
          />
        </Suspense>
      </SurfaceErrorBoundary>
    </section>
  );
}
