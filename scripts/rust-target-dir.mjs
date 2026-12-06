import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A target directory outside the checkout, whose path contains a space that
 * the vendored `mp3lame-sys` build script cannot handle. On Windows it sits at
 * the drive root rather than under `%TEMP%`: llama.cpp's CMake tree nests deep
 * enough below the target directory to cross the 260-character MAX_PATH limit
 * that MSVC and CMake still observe when it starts under a long user profile.
 */
export function resolveRustTargetDir(rootDir, platform = process.platform) {
  if (process.env.CARGO_TARGET_DIR) {
    return path.resolve(process.env.CARGO_TARGET_DIR);
  }

  const workspaceKey = createHash("sha256")
    .update(path.resolve(rootDir))
    .digest("hex")
    .slice(0, 12);
  if (platform === "win32") {
    return path.win32.join(path.win32.parse(os.tmpdir()).root, "ott-target", workspaceKey);
  }
  return path.join(os.tmpdir(), "open-tts-rust-target", workspaceKey);
}

/**
 * Environment for cargo commands. On macOS it defaults the deployment target to
 * the app's `minimumSystemVersion`, as CI does: without it, a build on a newer
 * macOS targets that release, so the bridge would not run on the oldest
 * supported one, and the Metal compiler defaults to a newer language version
 * (macOS 27: Metal 4.1) whose address-space rules the pinned MLX kernels
 * predate.
 *
 * On Windows it lets bindgen parse the MSVC headers with an older libclang.
 * Each MSVC STL release asserts a minimum Clang (STL1000: 14.52 wants Clang 22)
 * and fails the llama.cpp bindings when the LLVM on the machine is older. The
 * bindings only need declarations, so the version check is skipped.
 */
export const BINDGEN_STL_MISMATCH_ARG = "-D_ALLOW_COMPILER_AND_STL_VERSION_MISMATCH";

export function rustBuildEnv(rootDir) {
  const env = { ...process.env, CARGO_TARGET_DIR: resolveRustTargetDir(rootDir) };
  if (process.platform === "darwin" && !env.MACOSX_DEPLOYMENT_TARGET) {
    const packageJson = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    env.MACOSX_DEPLOYMENT_TARGET = packageJson.build.mac.minimumSystemVersion;
  }
  if (process.platform === "win32") {
    const extraArgs = env.BINDGEN_EXTRA_CLANG_ARGS ?? "";
    if (!extraArgs.includes(BINDGEN_STL_MISMATCH_ARG)) {
      env.BINDGEN_EXTRA_CLANG_ARGS = `${extraArgs} ${BINDGEN_STL_MISMATCH_ARG}`.trim();
    }
  }
  return env;
}
