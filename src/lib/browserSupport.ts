import type { ModelType } from "../types";
import { BROWSER_ENGINE_IDS, engineRequiresWebGPU, getEngine } from "../models/registry";

/**
 * Why a browser model cannot be used on this device, for models that need
 * WebGPU when it is known to be missing. `webgpuAvailable` is null while the
 * check is still running, in which case nothing is ruled out yet.
 */
export function getWebGPUUnavailableModelMessages(
  webgpuAvailable: boolean | null,
): Partial<Record<ModelType, string>> {
  if (webgpuAvailable !== false) return {};
  return Object.fromEntries(
    BROWSER_ENGINE_IDS.filter(engineRequiresWebGPU).map((id) => [
      id,
      `${getEngine(id).label} needs WebGPU, which this device does not provide.`,
    ]),
  );
}
