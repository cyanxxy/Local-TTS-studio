import { spawn } from "node:child_process";
import { once } from "node:events";
import electron from "electron";
import { createServer } from "vite";

// Electron owns the session. Listen before launching so a port conflict
// cannot open an unrelated server in a window with the preload bridge.
const server = await createServer();
try {
  await server.listen();
  const env = { ...process.env };
  // Electron-based terminals may pass their own Node mode to child processes.
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [".", ...process.argv.slice(2)], { env, stdio: "inherit" });
  const stop = () => child.kill();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const [code, signal] = await once(child, "exit");
  process.exitCode = code ?? (signal === "SIGTERM" || signal === "SIGINT" ? 0 : 1);
} finally {
  await server.close();
}
