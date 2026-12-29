import type { DownloadItem, Event, WebContents } from "electron";
import type { TrustedIpc } from "./trusted";

/** Keep book-sized bytes in the renderer. Only the URL and outcome cross IPC. */
export function registerAudiobookIpc(ipc: TrustedIpc): void {
  const active = new Set<WebContents>();
  ipc.handle("audiobook:save", (event, url) => {
    const { sender, senderFrame } = event;
    if (!senderFrame || senderFrame !== sender.mainFrame) throw new Error("Invalid export frame.");
    const { protocol, host } = new URL(senderFrame.url);
    const origin = protocol + "//" + host;
    if (typeof url !== "string" || !url.startsWith("blob:" + origin + "/") || url.length > 200) {
      throw new Error("Invalid audiobook URL.");
    }
    if (active.has(sender)) throw new Error("An audiobook save is already in progress.");
    active.add(sender);
    const session = sender.session;
    return new Promise<string>((resolve, reject) => {
      let download: DownloadItem | undefined;
      const finish = (state: string) => {
        clearTimeout(timer);
        session.off("will-download", onDownload);
        sender.off("destroyed", abandon);
        sender.off("render-process-gone", abandon);
        sender.off("did-navigate", abandon);
        download?.off("done", done);
        active.delete(sender);
        resolve(state);
      };
      const abandon = () => finish("interrupted");
      const done = (_event: Event, state: string) => finish(state);
      const onDownload = (_event: Event, item: DownloadItem, source: WebContents) => {
        if (source !== sender || item.getURL() !== url || item.getInitiatorOrigin() !== origin) return;
        clearTimeout(timer);
        session.off("will-download", onDownload);
        download = item;
        item.once("done", done);
      };
      // Only bound the initial handoff. A user can leave the save dialog open.
      const timer = setTimeout(abandon, 15_000);
      session.on("will-download", onDownload);
      sender.once("destroyed", abandon);
      sender.once("render-process-gone", abandon);
      sender.once("did-navigate", abandon);
      try {
        senderFrame.send("audiobook:start-download", url);
      } catch (error) {
        reject(error);
        abandon();
      }
    });
  });
}
