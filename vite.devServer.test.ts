// @vitest-environment node

import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { UserConfig } from "vite";
import viteConfig from "./vite.config";

describe("vite dev server config", () => {
  it("builds only the desktop entry and keeps the benchmark page out of the app", () => {
    const config = viteConfig as UserConfig;
    expect(config.build?.rolldownOptions?.input).toEqual({ desktop: resolve("desktop.html") });
    expect(config.build?.copyPublicDir).toBe(false);
  });

  it("keeps the dev server on the Electron dev port", () => {
    const config = viteConfig as UserConfig;

    expect(config.server?.port).toBe(5173);
    expect(config.server?.strictPort).toBe(true);
    expect(config.server?.watch).toBeUndefined();
  });
});
