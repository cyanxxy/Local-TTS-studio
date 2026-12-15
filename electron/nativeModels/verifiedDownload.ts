/**
 * The verified-download pipeline shared by every pinned desktop model.
 *
 * A file streams from the Hub into a process-unique `.partial` beside its
 * destination, is hashed as it lands, is held to its expected length while it
 * streams, is abandoned when it stalls or its caller cancels, and is renamed
 * into place only once its length and digest match. Nothing unverified ever
 * occupies a destination path, and two app instances downloading the same
 * file can neither unlink nor publish each other's incomplete bytes.
 *
 * Each model keeps its own error wording: failures reach the caller's
 * `describeFailure` as data and only become messages there.
 */

import { randomUUID, type Hash } from "crypto";
import { createWriteStream, promises as fs } from "fs";
import type { IncomingMessage } from "http";
import path from "path";
import { createFileHash, hashOpenFile, isVerifiedFile, type CancellationOptions, type FileDigest } from "./fileDigest";
import type { UrlRequest } from "./hubHttps";

export interface ExpectedFile {
  /** Exact byte length, enforced while the body streams. */
  sizeBytes?: number;
  digest?: FileDigest;
}

export type DownloadFailure =
  | { kind: "status"; statusCode: number | undefined }
  | { kind: "stalled"; idleTimeoutMs: number }
  /** The connection dropped mid-body. */
  | { kind: "aborted" }
  /** The partial file closed before the body finished. */
  | { kind: "truncated" }
  | { kind: "oversize"; receivedBytes: number; expectedBytes: number }
  | { kind: "incomplete"; receivedBytes: number; contentLength: number }
  | { kind: "size"; receivedBytes: number; expectedBytes: number }
  | { kind: "digest" };

export interface VerifiedDownloadOptions extends CancellationOptions {
  url: string;
  destination: string;
  request: UrlRequest;
  expected?: ExpectedFile;
  /** A transfer that produces no bytes for this long is wedged, not slow. */
  idleTimeoutMs: number;
  /** Bytes received so far, and the total when the pin or the server knows it. */
  onBytes?: (receivedBytes: number, totalBytes: number | undefined) => void;
  /** Also hold the body to the server's Content-Length. */
  checkContentLength?: boolean;
  /**
   * Keep an interrupted transfer (a dropped connection, a cancel, an app quit)
   * at `resumeCheckpointPath(destination)` and continue it with a Range request
   * next time. Only when both size and digest are pinned.
   */
  resume?: boolean;
  /** Fixed partial names that older builds wrote, removed before this transfer. */
  legacyPartialPaths?: readonly string[];
  describeFailure: (failure: DownloadFailure) => Error;
}

export interface VerifiedDownloadResult {
  sizeBytes: number;
  /** Hex digest in the pinned algorithm, or SHA-256 when nothing was pinned. */
  digest: string;
}

/** `<target>.<pid>.<uuid>.partial`, as written by `downloadVerifiedFile`. */
const PARTIAL_NAME = /^.+\.(\d+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.partial$/;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes partial files that a crashed or killed app instance left in
 * `directory`. A partial is abandoned only when the process that wrote it is
 * gone: this process's own transfers and those of another running instance are
 * left alone, and a recycled pid errs on the side of keeping the file.
 * Best-effort by construction, because reclaiming disk must never fail a
 * download or a load.
 */
export async function removeAbandonedPartials(directory: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch {
    return;
  }
  await Promise.all(names.map(async (name) => {
    const pid = Number(PARTIAL_NAME.exec(name)?.[1]);
    if (!Number.isSafeInteger(pid) || pid === process.pid || isProcessAlive(pid)) return;
    await fs.rm(path.join(directory, name), { force: true }).catch(() => undefined);
  }));
}

interface StreamTarget {
  response: IncomingMessage;
  offset: number;
  temporaryPath: string;
  hash: Hash;
  totalBytes: number | undefined;
  options: VerifiedDownloadOptions;
}

/** Pipes the body to the partial file, hashing each chunk; resolves with the byte count. */
function streamToPartial({ response, offset, temporaryPath, hash, totalBytes, options }: StreamTarget): Promise<number> {
  const { signal, expected, idleTimeoutMs, onBytes, cancelledError, describeFailure } = options;
  const output = createWriteStream(temporaryPath, { flags: offset ? "a" : "wx" });
  let receivedBytes = offset;
  return new Promise<number>((resolve, reject) => {
    let settled = false;
    let finished = false;
    let failure: Error | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const abandon = () => fail(cancelledError());
    const complete = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      signal?.removeEventListener("abort", abandon);
      if (error) reject(error);
      else resolve(receivedBytes);
    };
    const fail = (error: Error) => {
      if (settled || failure) return;
      failure = error;
      if (idleTimer) clearTimeout(idleTimer);
      response.destroy();
      output.destroy();
    };
    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(describeFailure({ kind: "stalled", idleTimeoutMs })), idleTimeoutMs);
      idleTimer.unref?.();
    };
    response.on("data", (chunk: Buffer) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      receivedBytes += buffer.byteLength;
      const expectedBytes = expected?.sizeBytes;
      if (expectedBytes !== undefined && receivedBytes > expectedBytes) {
        fail(describeFailure({ kind: "oversize", receivedBytes, expectedBytes }));
        return;
      }
      hash.update(buffer);
      armIdleTimer();
      onBytes?.(receivedBytes, totalBytes);
    });
    response.on("aborted", () => fail(describeFailure({ kind: "aborted" })));
    response.on("error", fail);
    output.on("error", fail);
    output.on("finish", () => {
      finished = true;
    });
    // "close" always follows, whether the stream finished or was destroyed,
    // so the file handle is never left open behind a rejection.
    output.on("close", () => {
      complete(failure ?? (finished ? undefined : describeFailure({ kind: "truncated" })));
    });
    armIdleTimer();
    // The HTTPS reader only watches the signal until the headers arrive; from
    // here the response body is ours to tear down.
    signal?.addEventListener("abort", abandon, { once: true });
    if (signal?.aborted) abandon();
    else response.pipe(output);
  });
}

/**
 * Where an interrupted transfer is kept for the next attempt. Deliberately not
 * `${destination}.download`: the Xet downloader writes its own temporary file
 * there and can leave it behind when killed, and that file is not a sequential
 * prefix of the body.
 */
export function resumeCheckpointPath(destination: string): string {
  return `${destination}.resume`;
}

/**
 * Moves our partial back to the checkpoint so a cancel, a quit or a network
 * error keeps what was written. The file holds only bytes the write stream
 * flushed (the stream has closed before any caller gets here), so it is a true
 * prefix of the body; the final digest check still guards a bad one. A file
 * that is empty or already complete is not a checkpoint.
 */
async function saveCheckpoint(temporaryPath: string, checkpoint: string, sizeBytes: number): Promise<void> {
  const partial = await fs.stat(temporaryPath).catch(() => undefined);
  if (partial?.isFile() && partial.size > 0 && partial.size < sizeBytes) {
    await fs.rename(temporaryPath, checkpoint).catch(() => undefined);
  }
}

/**
 * Claims a checkpoint as our own partial and hashes it. Renaming it into our
 * process-unique path avoids a multi-gigabyte copy and means two instances can
 * never append to one file: the loser of the rename starts from zero. The
 * prefix is hashed before connecting, so the response cannot stall while we
 * read it; the final checksum covers prefix and suffix.
 *
 * Any failure other than a cancel (unreadable file, full disk) discards the
 * checkpoint and starts fresh, so one bad checkpoint can never wedge every
 * later attempt. A cancel puts the checkpoint back.
 */
async function preparePrefix(
  checkpoint: string, temporaryPath: string, size: number, options: VerifiedDownloadOptions,
): Promise<{ offset: number; hash: Hash }> {
  const algorithm = options.expected?.digest?.algorithm ?? "sha256";
  const discard = async () => {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    await fs.rm(checkpoint, { force: true }).catch(() => undefined);
    return { offset: 0, hash: createFileHash(algorithm, size) };
  };
  const stat = await fs.lstat(checkpoint).catch(() => undefined);
  if (!stat) return { offset: 0, hash: createFileHash(algorithm, size) };
  if (!stat.isFile() || stat.size <= 0 || stat.size >= size) return discard();
  try {
    await fs.rename(checkpoint, temporaryPath);
  } catch {
    return discard();
  }
  const hash = createFileHash(algorithm, size);
  try {
    const handle = await fs.open(temporaryPath, "r");
    let offset: number;
    try {
      offset = await hashOpenFile(handle, hash, options);
    } finally {
      await handle.close();
    }
    return offset > 0 && offset < size ? { offset, hash } : await discard();
  } catch {
    if (options.signal?.aborted) {
      await fs.rename(temporaryPath, checkpoint).catch(() => fs.rm(temporaryPath, { force: true }).catch(() => undefined));
      throw options.cancelledError();
    }
    return discard();
  }
}

/** Publish a file only after length and checksum verification. */
export async function downloadVerifiedFile(options: VerifiedDownloadOptions): Promise<VerifiedDownloadResult> {
  const { url, destination, request, expected = {}, signal, cancelledError, describeFailure } = options;
  if (signal?.aborted) throw cancelledError();
  const temporaryPath = `${destination}.${process.pid}.${randomUUID()}.partial`;
  const checkpoint = options.resume && expected.digest && expected.sizeBytes ? resumeCheckpointPath(destination) : undefined;
  let hash: Hash | undefined;
  let offset = 0;
  if (checkpoint && expected.sizeBytes) ({ offset, hash } = await preparePrefix(checkpoint, temporaryPath, expected.sizeBytes, options));
  // Keeps whatever prefix this transfer holds for the next attempt, then
  // removes our partial. Nothing to do before the first byte is written.
  const releasePartial = async () => {
    if (checkpoint && expected.sizeBytes) await saveCheckpoint(temporaryPath, checkpoint, expected.sizeBytes);
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
  };
  let response: IncomingMessage;
  try {
    response = offset ? await request(url, signal, offset) : await request(url, signal);
    if (offset && expected.sizeBytes && (response.statusCode !== 206
      || response.headers["content-range"] !== `bytes ${offset}-${expected.sizeBytes - 1}/${expected.sizeBytes}`)) {
      // Some mirrors ignore Range. Use that whole body, or retry once without
      // Range if the mirror returned a malformed or rejected interval.
      if (response.statusCode !== 200) {
        response.destroy();
        response = await request(url, signal);
      }
      offset = 0;
      hash = undefined;
      await fs.rm(temporaryPath, { force: true });
    }
  } catch (error) {
    await releasePartial();
    if (signal?.aborted) throw cancelledError();
    throw error;
  }
  if (signal?.aborted) {
    response.destroy();
    await releasePartial();
    throw cancelledError();
  }
  const statusCode = response.statusCode;
  if (!statusCode || statusCode < 200 || statusCode >= 300) {
    response.resume();
    await releasePartial();
    throw describeFailure({ kind: "status", statusCode });
  }
  const lengthHeader = response.headers["content-length"];
  const contentLength = typeof lengthHeader === "string" ? Number(lengthHeader) : undefined;
  const knownContentLength = contentLength !== undefined && Number.isFinite(contentLength) ? contentLength : undefined;
  try {
    const directory = path.dirname(destination);
    await fs.mkdir(directory, { recursive: true });
    await Promise.all((options.legacyPartialPaths ?? [])
      .filter(legacy => legacy !== checkpoint)
      .map(legacy => fs.rm(legacy, { force: true })));
    await removeAbandonedPartials(directory);
    hash ??= createFileHash(expected.digest?.algorithm ?? "sha256", expected.sizeBytes);
    const receivedBytes = await streamToPartial({
      response,
      offset,
      temporaryPath,
      hash,
      totalBytes: expected.sizeBytes ?? knownContentLength,
      options,
    });
    if (options.checkContentLength && knownContentLength !== undefined && receivedBytes - offset !== knownContentLength) {
      throw describeFailure({ kind: "incomplete", receivedBytes: receivedBytes - offset, contentLength: knownContentLength });
    }
    if (expected.sizeBytes !== undefined && receivedBytes !== expected.sizeBytes) {
      throw describeFailure({ kind: "size", receivedBytes, expectedBytes: expected.sizeBytes });
    }
    const digest = hash.digest("hex");
    if (expected.digest && digest !== expected.digest.value) {
      if (!offset) throw describeFailure({ kind: "digest" });
      // A stale prefix must never poison the next attempt.
      await fs.rm(temporaryPath, { force: true });
      return downloadVerifiedFile({ ...options, resume: false });
    }
    if (signal?.aborted) throw cancelledError();
    try {
      await fs.rename(temporaryPath, destination);
    } catch (error) {
      // Windows will not replace a target another process holds open, which
      // happens when that process published first and mapped it. Accept the
      // winning copy only after independently verifying it, which needs both a
      // pinned length and a pinned digest.
      const { sizeBytes, digest: pinned } = expected;
      if (sizeBytes === undefined || !pinned) throw error;
      if (!await isVerifiedFile(destination, { sizeBytes, digest: pinned }, options)) throw error;
      // The winner stands, so this transfer's identical copy is surplus. Its
      // removal is best-effort: the published file is already verified, and a
      // later sweep reclaims the partial once this process has exited.
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
    if (checkpoint) await fs.rm(checkpoint, { force: true }).catch(() => undefined);
    return { sizeBytes: receivedBytes, digest };
  } catch (error) {
    // Setup that fails before streaming starts (mkdir, a sweep, the hash)
    // would otherwise leave the body unread and its socket open until the
    // reader's idle timeout. After streaming this is a no-op.
    response.destroy();
    // A cancel or an app quit keeps the prefix too; only a digest mismatch
    // (handled above) or an unusable file discards it.
    await releasePartial();
    if (signal?.aborted) throw cancelledError();
    throw error;
  }
}
