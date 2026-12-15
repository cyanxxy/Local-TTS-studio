// @vitest-environment node

import { createHash, randomUUID } from "crypto";
import fs from "fs";
import type { IncomingMessage } from "http";
import os from "os";
import path from "path";
import { PassThrough, Readable } from "stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Qwen3Profile } from "./qwen3Profiles";
import {
  adoptLegacyQwen3ModelDir,
  createQwen3ModelDownloadCoordinator,
  createSafeProgressSender,
  downloadHuggingFaceFile,
  downloadQwen3Model,
  IDLE_DOWNLOAD_TIMEOUT_MS,
  inspectQwen3ModelDir,
  isAllowedHuggingFaceDownloadHost,
  isSafeHuggingFaceFileName,
  isStructurallyValidQwen3ModelDir,
  QWEN3_MODEL_MANIFEST,
  requestUrl,
  resolveDownloadDestination,
  type Qwen3ModelDownloadProgress,
  type Qwen3ModelDownloadResult,
  type UrlRequest,
} from "./qwen3ModelDownload";

const REVISION = "1234567890abcdef1234567890abcdef12345678";
const PROFILE: Qwen3Profile = {
  repo: "mlx-community/example",
  revision: REVISION,
  mode: "customVoice",
  parameters: "0.6B",
  provider: "mlx",
  platforms: ["darwin"],
  weightFormat: "mlx-6bit",
  label: "Test profile",
  requiredFiles: ["config.json", "model.safetensors"],
};
const FILES = new Map([
  ["config.json", Buffer.from('{"tts_model_type":"custom_voice"}')],
  ["model.safetensors", Buffer.from("weights")],
]);

function digest(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

function fakeResponse(
  body: string | Buffer,
  { statusCode = 200, headers = {} }: { statusCode?: number; headers?: Record<string, string> } = {},
): IncomingMessage {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf-8");
  const response = Readable.from([buffer]) as unknown as IncomingMessage;
  Object.assign(response, {
    statusCode,
    headers: { "content-length": String(buffer.byteLength), ...headers },
  });
  return response;
}

function fakeHubRequest(seen: string[] = [], files: Map<string, Buffer> = FILES): UrlRequest {
  return (url) => {
    seen.push(url);
    if (url.includes("/api/models/")) {
      const siblings = [...files].map(([rfilename, body]) => ({
        rfilename,
        size: body.byteLength,
        lfs: { size: body.byteLength, oid: digest(body) },
      }));
      return Promise.resolve(fakeResponse(JSON.stringify({ siblings })));
    }
    const marker = `/resolve/${REVISION}/`;
    const fileName = decodeURIComponent(url.split(marker)[1]);
    const body = files.get(fileName);
    if (!body) return Promise.resolve(fakeResponse("missing", { statusCode: 404 }));
    return Promise.resolve(fakeResponse(body));
  };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "open-tts-qwen3-download-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Records which files are opened for hashing; metadata reads do not go through here. */
function spyOnHashedFiles(): () => string[] {
  const open = vi.spyOn(fs.promises, "open");
  return () => open.mock.calls.map(([file]) => path.basename(String(file)));
}

describe("safe progress and Hub URLs", () => {
  it("drops progress safely after the window is destroyed", () => {
    const send = vi.fn();
    const progress = {} as Qwen3ModelDownloadProgress;
    createSafeProgressSender({ isDestroyed: () => false, send }, "channel")(progress);
    expect(send).toHaveBeenCalledWith("channel", progress);
    createSafeProgressSender({ isDestroyed: () => true, send }, "channel")(progress);
    expect(send).toHaveBeenCalledTimes(1);
    expect(() => createSafeProgressSender({
      isDestroyed: () => false,
      send: () => { throw new Error("destroyed"); },
    }, "channel")(progress)).not.toThrow();
  });

  it("rejects traversal and non-HuggingFace network destinations", async () => {
    expect(isSafeHuggingFaceFileName("speech_tokenizer/config.json")).toBe(true);
    expect(isSafeHuggingFaceFileName("../evil")).toBe(false);
    expect(isSafeHuggingFaceFileName("..\\evil")).toBe(false);
    expect(() => resolveDownloadDestination("/tmp/model", "../evil")).toThrow(/escapes/);
    expect(isAllowedHuggingFaceDownloadHost("cdn-lfs.huggingface.co")).toBe(true);
    expect(isAllowedHuggingFaceDownloadHost("169.254.169.254")).toBe(false);
    await expect(requestUrl("http://huggingface.co/model")).rejects.toThrow(/insecure/);
    await expect(requestUrl("https://127.0.0.1/model")).rejects.toThrow(/non-HuggingFace/);
  });

  it("catches an abort that lands while the HTTPS request listener is being registered", async () => {
    let abortedChecks = 0;
    const signal = {
      get aborted() {
        abortedChecks += 1;
        return abortedChecks > 1;
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;

    await expect(requestUrl("https://huggingface.co/model/resolve/main/config.json", signal))
      .rejects.toThrow(/cancelled/i);
    expect(signal.addEventListener).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
  });
});

describe("downloadQwen3Model", () => {
  it("uses Hub lfs.sha256 to reject same-length corrupted weights", async () => {
    const dir = makeTempDir();
    const hub = fakeHubRequest();
    const request: UrlRequest = async url => {
      if (url.includes("/api/")) return fakeResponse(JSON.stringify({
        siblings: [...FILES].map(([rfilename, data]) => ({
          rfilename, size: data.length, lfs: { size: data.length, sha256: digest(data) },
        })),
      }));
      return url.endsWith("model.safetensors") ? fakeResponse("corrupt") : hub(url);
    };
    await expect(downloadQwen3Model(PROFILE, dir, () => {}, request)).rejects.toThrow(/digest mismatch/);
    expect(fs.existsSync(path.join(dir, QWEN3_MODEL_MANIFEST))).toBe(false);
  });

  it("adopts an existing structurally valid legacy cache directory", async () => {
    const root = makeTempDir();
    const legacyDir = path.join(root, "example");
    const revisionDir = path.join(root, `example-${REVISION.slice(0, 12)}`);
    fs.mkdirSync(legacyDir);
    for (const [fileName, body] of FILES) fs.writeFileSync(path.join(legacyDir, fileName), body);

    await expect(adoptLegacyQwen3ModelDir(PROFILE, revisionDir, legacyDir)).resolves.toBe(revisionDir);
    expect(fs.existsSync(legacyDir)).toBe(false);
    await expect(inspectQwen3ModelDir(revisionDir, PROFILE)).resolves.toMatchObject({ readiness: "structural" });
  });

  it("does not adopt an incomplete or wrong-type legacy cache", async () => {
    const root = makeTempDir();
    const legacyDir = path.join(root, "example");
    const revisionDir = path.join(root, `example-${REVISION.slice(0, 12)}`);
    fs.mkdirSync(legacyDir);
    fs.writeFileSync(path.join(legacyDir, "config.json"), '{"tts_model_type":"base"}');

    await expect(adoptLegacyQwen3ModelDir(PROFILE, revisionDir, legacyDir)).resolves.toBe(revisionDir);
    expect(fs.existsSync(legacyDir)).toBe(true);
    expect(fs.existsSync(revisionDir)).toBe(false);
  });

  it("recovers a pre-revision interrupted weight on the next managed download", async () => {
    const root = makeTempDir();
    const legacy = path.join(root, "example");
    const managed = path.join(root, `example-${REVISION.slice(0, 12)}`);
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, "model.safetensors.download"), "wei");
    const hub = fakeHubRequest();
    const starts: Array<number | undefined> = [];
    const result = await downloadQwen3Model(PROFILE, managed, () => {}, async (url, signal, start) => {
      if (!url.endsWith("model.safetensors")) return hub(url, signal);
      starts.push(start);
      return fakeResponse("ghts", { statusCode: 206, headers: { "content-range": "bytes 3-6/7" } });
    });
    expect(result.readiness).toBe("verified");
    expect(starts).toEqual([3]);
    expect(fs.readdirSync(legacy)).toEqual([]);
  });

  it("downloads the pinned revision's files and writes a verified manifest last", async () => {
    const modelDir = makeTempDir();
    const seen: string[] = [];
    const progress: Qwen3ModelDownloadProgress[] = [];
    const result = await downloadQwen3Model(PROFILE, modelDir, (entry) => progress.push(entry), fakeHubRequest(seen));

    expect(result).toMatchObject({
      modelRepo: PROFILE.repo,
      revision: REVISION,
      downloadedFiles: 2,
      skippedFiles: 0,
      readiness: "verified",
    });
    expect(seen[0]).toContain(`/revision/${REVISION}?blobs=true`);
    expect(seen.slice(1).every((url) => url.includes(`/resolve/${REVISION}/`))).toBe(true);
    expect(seen.some((url) => url.includes("resolve/main"))).toBe(false);
    expect(progress.every((entry) => entry.revision === REVISION)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(path.join(modelDir, QWEN3_MODEL_MANIFEST), "utf-8"));
    expect(manifest).toMatchObject({ schemaVersion: 1, repo: PROFILE.repo, revision: REVISION });
    expect(manifest.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "config.json", sizeBytes: FILES.get("config.json")!.byteLength }),
      expect.objectContaining({ path: "model.safetensors", sha256: digest(FILES.get("model.safetensors")!) }),
    ]));
    await expect(inspectQwen3ModelDir(modelDir, PROFILE)).resolves.toEqual({ readiness: "verified" });
  });

  it("falls back to Xet for a safetensors 403 while preserving the pinned revision", async () => {
    const modelDir = makeTempDir();
    const hubRequest = fakeHubRequest();
    const request: UrlRequest = (url) => url.endsWith("/model.safetensors")
      ? Promise.resolve(fakeResponse("", { statusCode: 403 }))
      : hubRequest(url);
    const xetDownloader = vi.fn(async ({ destination }: { destination: string }) => {
      fs.writeFileSync(destination, FILES.get("model.safetensors")!);
      return true;
    });

    await expect(downloadQwen3Model(
      PROFILE,
      modelDir,
      () => {},
      request,
      xetDownloader,
    )).resolves.toMatchObject({ readiness: "verified", downloadedFiles: 2 });
    expect(xetDownloader).toHaveBeenCalledWith(expect.objectContaining({
      modelRepo: PROFILE.repo,
      revision: REVISION,
      fileName: "model.safetensors",
    }));
  });

  it("distinguishes structural model directories from revision-verified ones", async () => {
    const modelDir = makeTempDir();
    for (const [fileName, body] of FILES) fs.writeFileSync(path.join(modelDir, fileName), body);
    await expect(inspectQwen3ModelDir(modelDir, PROFILE)).resolves.toMatchObject({ readiness: "structural" });

    await downloadQwen3Model(PROFILE, modelDir, () => {}, fakeHubRequest());
    fs.writeFileSync(path.join(modelDir, "model.safetensors"), "tampered");
    await expect(inspectQwen3ModelDir(modelDir, PROFILE)).resolves.toMatchObject({ readiness: "structural" });
  });

  it("accepts voice_design model directories for voiceDesign profiles", async () => {
    const modelDir = makeTempDir();
    fs.writeFileSync(path.join(modelDir, "config.json"), '{"tts_model_type":"voice_design"}');
    fs.writeFileSync(path.join(modelDir, "model.safetensors"), "weights");

    await expect(isStructurallyValidQwen3ModelDir(modelDir, {
      ...PROFILE,
      mode: "voiceDesign",
    })).resolves.toBe(true);
  });

  it("downloads generation_config.json when the pinned revision ships it", async () => {
    const modelDir = makeTempDir();
    const generationConfig = Buffer.from('{"top_p":0.9}');
    const files = new Map([...FILES, ["generation_config.json", generationConfig]]);

    const result = await downloadQwen3Model(PROFILE, modelDir, () => {}, fakeHubRequest([], files));
    expect(result).toMatchObject({ downloadedFiles: 3, readiness: "verified" });
    expect(fs.readFileSync(path.join(modelDir, "generation_config.json"))).toEqual(generationConfig);

    const manifest = JSON.parse(fs.readFileSync(path.join(modelDir, QWEN3_MODEL_MANIFEST), "utf-8"));
    expect(manifest.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "generation_config.json", sha256: digest(generationConfig) }),
    ]));

    fs.writeFileSync(path.join(modelDir, "generation_config.json"), '{"top_p":1}');
    await expect(inspectQwen3ModelDir(modelDir, PROFILE)).resolves.toMatchObject({ readiness: "structural" });
  });

  it("stays verified when the pinned revision has no generation_config.json", async () => {
    const modelDir = makeTempDir();
    const result = await downloadQwen3Model(PROFILE, modelDir, () => {}, fakeHubRequest());
    expect(result).toMatchObject({ downloadedFiles: 2, readiness: "verified" });
    expect(fs.existsSync(path.join(modelDir, "generation_config.json"))).toBe(false);
    await expect(inspectQwen3ModelDir(modelDir, PROFILE)).resolves.toEqual({ readiness: "verified" });
  });

  it("removes a leftover generation_config.json the pinned revision does not ship", async () => {
    const modelDir = makeTempDir();
    fs.writeFileSync(path.join(modelDir, "generation_config.json"), '{"stale":true}');

    const result = await downloadQwen3Model(PROFILE, modelDir, () => {}, fakeHubRequest());
    expect(result).toMatchObject({ readiness: "verified" });
    expect(fs.existsSync(path.join(modelDir, "generation_config.json"))).toBe(false);
  });

  it("rejects a custom_voice directory for a voiceDesign profile", async () => {
    const modelDir = makeTempDir();
    for (const [fileName, body] of FILES) fs.writeFileSync(path.join(modelDir, fileName), body);

    await expect(isStructurallyValidQwen3ModelDir(modelDir, {
      ...PROFILE,
      mode: "voiceDesign",
    })).resolves.toBe(false);
  });

  it("rejects a wrong model type and a stale manifest", async () => {
    const modelDir = makeTempDir();
    fs.writeFileSync(path.join(modelDir, "config.json"), '{"tts_model_type":"base"}');
    fs.writeFileSync(path.join(modelDir, "model.safetensors"), "weights");
    await expect(inspectQwen3ModelDir(modelDir, PROFILE)).resolves.toMatchObject({ readiness: "missing" });

    fs.writeFileSync(path.join(modelDir, "config.json"), FILES.get("config.json")!);
    fs.writeFileSync(path.join(modelDir, QWEN3_MODEL_MANIFEST), JSON.stringify({
      schemaVersion: 1,
      repo: PROFILE.repo,
      revision: "stale",
      files: [],
    }));
    await expect(inspectQwen3ModelDir(modelDir, PROFILE)).resolves.toMatchObject({ readiness: "structural" });
  });

  it("skips already valid files but regenerates the authoritative manifest", async () => {
    const modelDir = makeTempDir();
    await downloadQwen3Model(PROFILE, modelDir, () => {}, fakeHubRequest());
    fs.rmSync(path.join(modelDir, QWEN3_MODEL_MANIFEST));
    const second = await downloadQwen3Model(PROFILE, modelDir, () => {}, fakeHubRequest());
    expect(second).toMatchObject({ downloadedFiles: 0, skippedFiles: 2, readiness: "verified" });
  });
});

describe("setup verification cache", () => {
  // Files written by a test are seconds old at most, inside the window in which
  // the digest cache refuses to remember them. Run the clock a minute ahead so
  // these tests observe the cache rather than that rule.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
  });

  it("re-inspects an unchanged verified profile without re-reading its weights", async () => {
    const modelDir = makeTempDir();
    await downloadQwen3Model(PROFILE, modelDir, () => {}, fakeHubRequest());
    const hashed = spyOnHashedFiles();

    await expect(inspectQwen3ModelDir(modelDir, PROFILE)).resolves.toEqual({ readiness: "verified" });
    await expect(inspectQwen3ModelDir(modelDir, PROFILE)).resolves.toEqual({ readiness: "verified" });

    expect(hashed()).toEqual([]);
  });

  it("still catches a same-size edit whose modification time was put back", async () => {
    const modelDir = makeTempDir();
    await downloadQwen3Model(PROFILE, modelDir, () => {}, fakeHubRequest());
    const weights = path.join(modelDir, "model.safetensors");
    const { mtime } = fs.statSync(weights);
    fs.writeFileSync(weights, "WEIGHTS");
    fs.utimesSync(weights, mtime, mtime);
    const hashed = spyOnHashedFiles();

    await expect(inspectQwen3ModelDir(modelDir, PROFILE)).resolves.toEqual({
      readiness: "structural",
      reason: "model.safetensors does not match its manifest digest.",
    });
    expect(hashed()).toEqual(["model.safetensors"]);
  });

  it("decides legacy adoption without hashing any weights", async () => {
    const root = makeTempDir();
    const legacyDir = path.join(root, "example");
    const revisionDir = path.join(root, `example-${REVISION.slice(0, 12)}`);
    await downloadQwen3Model(PROFILE, legacyDir, () => {}, fakeHubRequest());
    const hashed = spyOnHashedFiles();

    await expect(adoptLegacyQwen3ModelDir(PROFILE, revisionDir, legacyDir)).resolves.toBe(revisionDir);
    await expect(adoptLegacyQwen3ModelDir(PROFILE, revisionDir, legacyDir)).resolves.toBe(revisionDir);

    expect(fs.existsSync(legacyDir)).toBe(false);
    expect(hashed()).toEqual([]);
    // Adoption moved the directory, so nothing about it is assumed: the moved
    // files are identical, and inspection proves it rather than trusting a path.
    await expect(inspectQwen3ModelDir(revisionDir, PROFILE)).resolves.toEqual({ readiness: "verified" });
  });

  it("serves the download's skip check from an earlier inspection", async () => {
    const modelDir = makeTempDir();
    await downloadQwen3Model(PROFILE, modelDir, () => {}, fakeHubRequest());
    fs.rmSync(path.join(modelDir, QWEN3_MODEL_MANIFEST));
    const hashed = spyOnHashedFiles();

    await expect(downloadQwen3Model(PROFILE, modelDir, () => {}, fakeHubRequest()))
      .resolves.toMatchObject({ downloadedFiles: 0, skippedFiles: 2, readiness: "verified" });
    expect(hashed()).toEqual([]);
  });
});

describe("download progress", () => {
  function chunkedResponse(chunks: Buffer[], headers: Record<string, string> = {}): IncomingMessage {
    return Object.assign(Readable.from(chunks) as unknown as IncomingMessage, { statusCode: 200, headers });
  }

  it("throttles each file at its source but always reports its first and last update", async () => {
    const chunks = Array.from({ length: 20_000 }, () => Buffer.alloc(8, 2));
    const weights = Buffer.concat(chunks);
    const files = new Map([["config.json", FILES.get("config.json")!], ["model.safetensors", weights]]);
    const hubRequest = fakeHubRequest([], files);
    const progress: Qwen3ModelDownloadProgress[] = [];
    const started = performance.now();

    await downloadQwen3Model(PROFILE, makeTempDir(), (entry) => progress.push(entry), (url) => (
      url.endsWith("/model.safetensors") ? Promise.resolve(chunkedResponse(chunks)) : hubRequest(url)
    ));

    const config = progress.filter((entry) => entry.fileName === "config.json");
    const model = progress.filter((entry) => entry.fileName === "model.safetensors");
    expect(config.map((entry) => entry.downloadedBytes)).toEqual([files.get("config.json")!.byteLength]);
    // At most 200 half-percent steps and one update per elapsed interval, plus
    // the file's first update and the one reaching 100%.
    expect(model.length).toBeLessThanOrEqual(200 + Math.ceil((performance.now() - started) / 100) + 2);
    expect(model.length).toBeLessThan(chunks.length / 20);
    expect(model[0]).toMatchObject({ downloadedBytes: 8, totalBytes: weights.byteLength, fileIndex: 2, totalFiles: 2 });
    expect(model.at(-1)).toMatchObject({ downloadedBytes: weights.byteLength, totalBytes: weights.byteLength });
  });

  it("delivers a file's final byte count even when no total is known", async () => {
    const chunks = Array.from({ length: 5_000 }, () => Buffer.alloc(4, 3));
    const weights = Buffer.concat(chunks);
    const request: UrlRequest = (url) => {
      if (url.includes("/api/models/")) {
        return Promise.resolve(fakeResponse(JSON.stringify({
          siblings: [
            { rfilename: "config.json", size: FILES.get("config.json")!.byteLength },
            // No size and no LFS pointer: nothing pins the length up front.
            { rfilename: "model.safetensors" },
          ],
        })));
      }
      if (url.endsWith("/config.json")) return Promise.resolve(fakeResponse(FILES.get("config.json")!));
      return Promise.resolve(chunkedResponse(chunks));
    };
    const progress: Qwen3ModelDownloadProgress[] = [];

    await downloadQwen3Model(PROFILE, makeTempDir(), (entry) => progress.push(entry), request);

    const model = progress.filter((entry) => entry.fileName === "model.safetensors");
    expect(model.at(-1)).toMatchObject({ downloadedBytes: weights.byteLength });
    expect(model.at(-1)).not.toHaveProperty("totalBytes");
    expect(model.length).toBeLessThan(chunks.length / 20);
  });
});

describe("download stream integrity", () => {
  const url = "https://huggingface.co/x/resolve/revision/model.safetensors";

  it("resumes a dropped pinned weight and verifies the combined bytes", async () => {
    const destination = path.join(makeTempDir(), "model.safetensors");
    const pin = { sizeBytes: 7, sha256: digest(Buffer.from("weights")) };
    const seen: Array<number | undefined> = [];
    const request: UrlRequest = async (_url, _signal, start) => {
      seen.push(start);
      return start === 3
        ? fakeResponse("ghts", { statusCode: 206, headers: { "content-range": "bytes 3-6/7" } })
        : fakeResponse("wei", { headers: { "content-length": "7" } });
    };
    await expect(downloadHuggingFaceFile(url, destination, () => {}, request, pin)).rejects.toThrow(/incomplete/);
    expect(fs.existsSync(destination)).toBe(false);
    await downloadHuggingFaceFile(url, destination, () => {}, request, pin);
    expect(seen).toEqual([undefined, 3]);
    expect(fs.readFileSync(destination, "utf8")).toBe("weights");
    expect(fs.readdirSync(path.dirname(destination))).toEqual(["model.safetensors"]);
  });

  it.each(["wrong prefix", "incorrect range", "ignored range"])("recovers from %s without publishing unverified bytes", async issue => {
    const destination = path.join(makeTempDir(), "model.safetensors");
    fs.writeFileSync(destination + ".resume", issue === "wrong prefix" ? "bad" : "wei");
    const pin = { sizeBytes: 7, sha256: digest(Buffer.from("weights")) };
    const starts: Array<number | undefined> = [];
    const request: UrlRequest = async (_url, _signal, start) => {
      starts.push(start);
      if (start === undefined || issue === "ignored range") return fakeResponse("weights");
      return fakeResponse("ghts", { statusCode: 206, headers: {
        "content-range": issue === "incorrect range" ? "bytes 1-4/7" : "bytes 3-6/7",
      } });
    };
    await downloadHuggingFaceFile(url, destination, () => {}, request, pin);
    expect(starts[0]).toBe(3);
    expect(fs.readFileSync(destination, "utf8")).toBe("weights");
    expect(fs.readdirSync(path.dirname(destination))).toEqual(["model.safetensors"]);
  });

  it("removes temporary files after truncated or digest-mismatched bodies", async () => {
    const destination = path.join(makeTempDir(), "model.safetensors");
    const short: UrlRequest = () => Promise.resolve(fakeResponse("short", {
      headers: { "content-length": "100" },
    }));
    await expect(downloadHuggingFaceFile(url, destination, () => {}, short)).rejects.toThrow(/incomplete/);
    expect(fs.existsSync(`${destination}.download`)).toBe(false);

    await expect(downloadHuggingFaceFile(
      url,
      destination,
      () => {},
      () => Promise.resolve(fakeResponse("body")),
      { sha256: "0".repeat(64) },
    )).rejects.toThrow(/digest mismatch/);
    expect(fs.existsSync(destination)).toBe(false);
    expect(fs.readdirSync(path.dirname(destination))).toEqual([]);
  });

  it("writes through a process-unique partial and leaves another instance's transfer alone", async () => {
    const destination = path.join(makeTempDir(), "model.safetensors");
    // The fixed name older builds used, and a live transfer by another instance.
    fs.writeFileSync(`${destination}.download`, "stale half body");
    const foreign = `${destination}.${process.ppid}.${randomUUID()}.partial`;
    fs.writeFileSync(foreign, "another instance's bytes");
    const body = FILES.get("model.safetensors")!;

    await expect(downloadHuggingFaceFile(url, destination, () => {}, () => Promise.resolve(fakeResponse(body)), {
      sizeBytes: body.byteLength,
      sha256: digest(body),
    })).resolves.toEqual({ downloaded: true, sizeBytes: body.byteLength, sha256: digest(body) });
    expect(fs.readdirSync(path.dirname(destination)).sort())
      .toEqual(["model.safetensors", path.basename(foreign)].sort());
  });

  it("stops a body as soon as it overruns the pinned size", async () => {
    const destination = path.join(makeTempDir(), "model.safetensors");
    const stream = new PassThrough();
    const response = Object.assign(stream, { statusCode: 200, headers: {} }) as unknown as IncomingMessage;
    const pending = downloadHuggingFaceFile(url, destination, () => {}, () => Promise.resolve(response), { sizeBytes: 4 });
    stream.write(Buffer.alloc(16, 1));

    await expect(pending).rejects.toThrow(`Download size mismatch for ${url}: received 16 of 4 bytes.`);
    expect(stream.destroyed).toBe(true);
    expect(fs.readdirSync(path.dirname(destination))).toEqual([]);
  });

  it("fails a stalled response on the inactivity deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const destination = path.join(makeTempDir(), "model.safetensors");
    const stalled = new Readable({ read() {} }) as unknown as IncomingMessage;
    Object.assign(stalled, { statusCode: 200, headers: {} });
    const dataListenerAttached = new Promise<void>((resolve) => {
      const handleNewListener = (eventName: string | symbol) => {
        if (eventName !== "data") return;
        stalled.off("newListener", handleNewListener);
        resolve();
      };
      stalled.on("newListener", handleNewListener);
    });
    const promise = downloadHuggingFaceFile(url, destination, () => {}, () => Promise.resolve(stalled));
    promise.catch(() => undefined);
    await dataListenerAttached;
    expect(stalled.listenerCount("data")).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(IDLE_DOWNLOAD_TIMEOUT_MS + 1);
    await expect(promise).rejects.toThrow(/stalled/);
  });

  it("aborts an in-flight download and removes its temporary file", async () => {
    const destination = path.join(makeTempDir(), "model.safetensors");
    const stalled = new Readable({ read() {} }) as unknown as IncomingMessage;
    Object.assign(stalled, { statusCode: 200, headers: {} });
    const controller = new AbortController();
    const promise = downloadHuggingFaceFile(
      url,
      destination,
      () => {},
      () => Promise.resolve(stalled),
      {},
      controller.signal,
    );

    controller.abort();
    await expect(promise).rejects.toThrow(/cancelled/i);
    expect(fs.existsSync(destination)).toBe(false);
    expect(fs.existsSync(`${destination}.download`)).toBe(false);
  });
});

describe("createQwen3ModelDownloadCoordinator", () => {
  it("deduplicates the same immutable profile and directory", async () => {
    let resolve!: (result: Qwen3ModelDownloadResult) => void;
    const download = vi.fn(() => new Promise<Qwen3ModelDownloadResult>((done) => { resolve = done; }));
    const coordinator = createQwen3ModelDownloadCoordinator(download as never);
    const first = coordinator.download(PROFILE, "/cache/a", () => {});
    const second = coordinator.download(PROFILE, "/cache/a", () => {});
    expect(download).toHaveBeenCalledTimes(1);
    resolve({
      modelRepo: PROFILE.repo,
      revision: PROFILE.revision,
      modelDir: "/cache/a",
      downloadedFiles: 2,
      skippedFiles: 0,
      readiness: "verified",
    });
    await expect(first).resolves.toMatchObject({ readiness: "verified" });
    await expect(second).resolves.toMatchObject({ readiness: "verified" });
  });
});
