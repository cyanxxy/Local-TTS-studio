import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createRoot } from "react-dom/client";

vi.mock("./shared/SynthesisApp", () => ({ SynthesisApp: () => <main>Studio mounted</main> }));
vi.mock("react-dom/client", async (original) => {
  const actual = await original<typeof import("react-dom/client")>();
  return { ...actual, createRoot: vi.fn(actual.createRoot) };
});

afterEach(() => {
  const root = vi.mocked(createRoot).mock.results.at(-1)?.value;
  if (root) act(() => root.unmount());
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
  document.body.replaceChildren();
});

it("explains a missing preload without mounting the app", async () => {
  vi.stubGlobal("electron", undefined);
  document.body.innerHTML = '<div id="root"></div>';
  await import("./main");
  expect(document.body).toHaveTextContent("The Electron bridge is unavailable");
  expect(createRoot).not.toHaveBeenCalled();
});

it("mounts the renderer with a live Electron preload", async () => {
  vi.stubGlobal("electron", { isElectron: true });
  document.body.innerHTML = '<div id="root"></div>';
  await act(async () => { await import("./main"); });
  expect(document.body).toHaveTextContent("Studio mounted");
});
