import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LocalTtsAudioChunkEvent,
  LocalTtsGenerateResult,
  LocalTtsQwen3DownloadProgress,
  LocalTtsQwen3Setup,
} from "../electron";
import { Qwen3RuntimeProvider } from "../contexts/Qwen3RuntimeContext";
import { MAX_REFERENCE_CODES_FILE_BYTES } from "../../electron/localTtsLimits";
import { LocalRuntimePage } from "./LocalRuntimePage";
import { PlaybackClock } from "../lib/playbackClock";
import { float32ChunksToWavBytes } from "./localRuntime/utils";
import { getStagedReference, resetStagedReferences, stageReference } from "../lib/voiceLibrary/stagedReference";

const CUSTOM_REPO = "mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-6bit";
const BASE_REPO = "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-6bit";
const VOICE_DESIGN_REPO = "mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-6bit";
const CUSTOM_PATH = "/cache/qwen3/mlx/custom";
const BASE_PATH = "/cache/qwen3/mlx/base";
const VOICE_DESIGN_PATH = "/cache/qwen3/mlx/voice-design";

const audio = vi.hoisted(() => ({
  beginStream: vi.fn(),
  endStream: vi.fn(),
  reset: vi.fn(),
  scheduleChunk: vi.fn().mockResolvedValue(undefined),
  stopAll: vi.fn(),
  togglePlay: vi.fn().mockResolvedValue(undefined),
  skip: vi.fn(),
  download: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../hooks/useAudioPlayer", () => ({
  useAudioPlayer: () => ({
    ...audio,
    activeSegmentId: null,
    clock: new PlaybackClock(),
    getCurrentTime: () => 0,
    isPlaying: false,
    segments: [],
    totalDuration: 0,
    seek: vi.fn(),
    playAll: vi.fn(),
    playSegment: vi.fn(),
    setPlaybackRate: vi.fn(),
    playbackRate: 1,
  }),
}));

const setup: LocalTtsQwen3Setup = {
  provider: "mlx",
  profiles: [
    {
      repo: CUSTOM_REPO,
      revision: "7dc92af14613355896fcab13b268c19ede233139",
      mode: "customVoice",
      parameters: "0.6B",
      provider: "mlx",
      platforms: ["darwin"],
      weightFormat: "mlx-6bit",
      label: "CustomVoice · 0.6B · MLX 6-bit",
      requiredFiles: ["config.json", "model.safetensors"],
      modelDir: CUSTOM_PATH,
      readiness: "verified",
    },
    {
      repo: BASE_REPO,
      revision: "4e44ed4bcee28a0f89a493e07bde16e6dccd43eb",
      mode: "voiceClone",
      parameters: "0.6B",
      provider: "mlx",
      platforms: ["darwin"],
      weightFormat: "mlx-6bit",
      label: "Voice clone · 0.6B · MLX 6-bit",
      requiredFiles: ["config.json", "model.safetensors"],
      modelDir: BASE_PATH,
      readiness: "verified",
    },
    {
      repo: VOICE_DESIGN_REPO,
      revision: "ffc6545dc9cb086950aa46c6cd3db490e6ece3e1",
      mode: "voiceDesign",
      parameters: "1.7B",
      provider: "mlx",
      platforms: ["darwin"],
      weightFormat: "mlx-6bit",
      label: "VoiceDesign · 1.7B · MLX 6-bit",
      requiredFiles: ["config.json", "model.safetensors"],
      modelDir: VOICE_DESIGN_PATH,
      readiness: "verified",
    },
  ],
  recommendedModelRepo: CUSTOM_REPO,
  recommendedModelDir: CUSTOM_PATH,
};

const generated: LocalTtsGenerateResult = {
  audioTransport: "websocket-binary",
  audioChunkCount: 1,
  sampleRate: 24_000,
  modelRepo: CUSTOM_REPO,
  durationSec: 0.1,
  elapsedSec: 0.05,
  device: "metal",
  phaseTimingsSec: { inferenceSec: 0.05 },
};

function props(model: "qwen3" | "neutts" = "qwen3") {
  return {
    model,
    name: model === "qwen3" ? "Qwen3-TTS" : "NeuTTS Nano",
    releaseDate: "2026",
    params: model === "qwen3" ? "0.6B / 1.7B" : "~120M",
    highlights: ["Rust local bridge"],
    links: [],
  };
}

function renderPage(model: "qwen3" | "neutts" = "qwen3") {
  return render(
    <Qwen3RuntimeProvider>
      <LocalRuntimePage {...props(model)} />
    </Qwen3RuntimeProvider>,
  );
}

describe("LocalRuntimePage", () => {
  const probe = vi.fn();
  const generate = vi.fn();
  const cancel = vi.fn();
  const getQwen3Setup = vi.fn();
  const downloadQwen3Model = vi.fn();
  const chooseQwen3ModelDir = vi.fn();
  let audioListener: ((event: LocalTtsAudioChunkEvent) => void) | null = null;
  let downloadProgressListener: ((event: LocalTtsQwen3DownloadProgress) => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    audioListener = null;
    downloadProgressListener = null;
    getQwen3Setup.mockResolvedValue(setup);
    chooseQwen3ModelDir.mockResolvedValue({ path: "/chosen/model", readiness: "structural" });
    downloadQwen3Model.mockResolvedValue({
      modelRepo: CUSTOM_REPO,
      revision: setup.profiles[0].revision,
      modelDir: CUSTOM_PATH,
      downloadedFiles: 2,
      skippedFiles: 0,
      readiness: "verified",
    });
    probe.mockResolvedValue({
      ready: true,
      message: "Native Qwen3-TTS runtime is ready.",
      runtime: "rust",
      package: "qwen3-tts-rs",
      packageVersion: "0.2.2",
      provider: "mlx",
      device: "metal",
      accelerated: true,
      upstreamRevision: "288a716ce38a91c826dd67968c75d1dd4b0f07bc",
      recommendedModelRepo: CUSTOM_REPO,
      recommendedBaseModelRepo: BASE_REPO,
      warnings: [],
    });
    generate.mockImplementation(({ requestId, model }: { requestId: string; model: "qwen3" | "neutts" }) => {
      const samples = new Float32Array([0.1, -0.2]);
      audioListener?.({
        requestId,
        model,
        index: 0,
        total: 1,
        sampleRate: 24_000,
        sampleCount: samples.length,
        silenceAfterSamples: 0,
        audio: samples.buffer,
      });
      return Promise.resolve({ ...generated, modelRepo: model === "qwen3" ? CUSTOM_REPO : "neuphonic/neutts-nano-q4-gguf" });
    });
    window.electron = {
      isElectron: true,
      platform: "darwin",
      arch: "arm64",
      localTts: {
        probe,
        generate,
        warm: vi.fn().mockResolvedValue({ warmed: true }),
        cancel,
        getCacheInfo: vi.fn().mockResolvedValue({ path: "/cache", exists: true, sizeBytes: 1 }),
        clearCache: vi.fn().mockResolvedValue({ path: "/cache", cleared: true }),
        getQwen3Setup,
        downloadQwen3Model,
        chooseQwen3ModelDir,
        subscribeQwen3DownloadProgress: vi.fn((listener) => {
          downloadProgressListener = listener;
          return () => { downloadProgressListener = null; };
        }),
        subscribeProgress: vi.fn(() => () => undefined),
        subscribeAudioChunk: vi.fn((listener) => {
          audioListener = listener;
          return () => { audioListener = null; };
        }),
      },
    };
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:audio") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  });

  afterEach(() => {
    delete window.electron;
    vi.restoreAllMocks();
    // The Qwen3 provider persists its settings; one test's profile must not
    // become the next test's starting profile.
    localStorage.clear();
  });

  it("shows the native provider and immutable runtime revision", async () => {
    renderPage();
    expect(await screen.findByText("Provider: mlx")).toBeInTheDocument();
    expect(screen.getByText("Device: metal (accelerated)")).toBeInTheDocument();
    expect(screen.getByText(/Runtime revision: 288a716/)).toBeInTheDocument();
    expect(screen.getByText(/Revision 7dc92af14613/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Qwen model ready" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Re-download model" })).toHaveLength(1);
    expect(screen.queryByText(/device map|dtype|attention|top-p|api_server|Candle/i)).not.toBeInTheDocument();
  });

  it("starts from a clean page when the model changes", async () => {
    const view = renderPage();
    expect(await screen.findByText("Provider: mlx")).toBeInTheDocument();
    // The next model's probe stays pending, so only a reset can clear the old facts.
    probe.mockReturnValue(new Promise(() => undefined));

    view.rerender(
      <Qwen3RuntimeProvider>
        <LocalRuntimePage {...props("neutts")} />
      </Qwen3RuntimeProvider>,
    );

    expect(screen.queryByText("Provider: mlx")).not.toBeInTheDocument();
    await waitFor(() => expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ model: "neutts" })));
  });

  it("makes a dynamically resolved CPU fallback visible", async () => {
    probe.mockResolvedValueOnce({
      ready: true,
      message: "Native Qwen3-TTS runtime is ready.",
      runtime: "rust",
      package: "qwen3-tts-rs",
      packageVersion: "0.2.2",
      provider: "mlx",
      device: "cpu",
      accelerated: false,
      warnings: ["No supported GPU accelerator was detected; Qwen3 will use its local CPU fallback."],
    });

    renderPage();

    expect(await screen.findByText("Device: cpu (fallback)")).toBeInTheDocument();
    expect(screen.getAllByText(/No supported GPU accelerator was detected/)).toHaveLength(2);
  });

  it("generates from the cross-platform primary-modifier shortcut", async () => {
    renderPage();
    await screen.findByRole("heading", { name: "Qwen model ready" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Generate" })).toBeEnabled());

    fireEvent.keyDown(document, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
  });

  it("keeps one shortcut listener while the page re-renders", async () => {
    const addListener = vi.spyOn(document, "addEventListener");
    const keydownSubscriptions = () => addListener.mock.calls.filter(([type]) => type === "keydown").length;
    renderPage();
    await screen.findByRole("heading", { name: "Qwen model ready" });
    const subscribed = keydownSubscriptions();

    // Every keystroke re-renders the page and hands it a new player object.
    fireEvent.change(screen.getByPlaceholderText("Type or paste text to synthesize…"), {
      target: { value: "A different sentence for the local runtime." },
    });
    fireEvent.change(screen.getByPlaceholderText("Type or paste text to synthesize…"), {
      target: { value: "Another different sentence for the local runtime." },
    });

    expect(keydownSubscriptions()).toBe(subscribed);
    await waitFor(() => expect(screen.getByRole("button", { name: "Generate" })).toBeEnabled());
    fireEvent.keyDown(document, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    addListener.mockRestore();
  });

  it("rejects oversized local-runtime text before IPC generation", async () => {
    renderPage();
    await screen.findByRole("heading", { name: "Qwen model ready" });
    fireEvent.change(screen.getByPlaceholderText("Type or paste text to synthesize…"), {
      target: { value: "x".repeat(6_001) },
    });

    expect(screen.getByText(/at most 6,000 characters per request/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Generate" })).toBeDisabled();
    fireEvent.keyDown(document, { key: "Enter", metaKey: true });
    expect(generate).not.toHaveBeenCalled();
  });

  it("shows clear model download progress and file details", async () => {
    getQwen3Setup.mockResolvedValue({
      ...setup,
      profiles: setup.profiles.map((profile, index) => (
        index === 0 ? { ...profile, readiness: "missing" as const } : profile
      )),
    });
    let finishDownload: ((value: Awaited<ReturnType<typeof downloadQwen3Model>>) => void) | undefined;
    downloadQwen3Model.mockReturnValue(new Promise((resolve) => { finishDownload = resolve; }));

    renderPage();
    const downloadButton = await screen.findByRole("button", { name: "Download Qwen model" });
    // The button renders disabled while the first setup check is running.
    await waitFor(() => expect(downloadButton).toBeEnabled());
    fireEvent.click(downloadButton);
    act(() => {
      downloadProgressListener?.({
        modelRepo: CUSTOM_REPO,
        revision: setup.profiles[0].revision,
        modelDir: CUSTOM_PATH,
        fileName: "model.safetensors",
        fileIndex: 2,
        totalFiles: 6,
        downloadedBytes: 50 * 1024 * 1024,
        totalBytes: 100 * 1024 * 1024,
      });
    });

    expect(screen.getByText("Downloading file 2 of 6")).toBeInTheDocument();
    expect(screen.getByText("model.safetensors")).toBeInTheDocument();
    expect(screen.getByText("50.0 of 100.0 MB")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Qwen model download" })).toHaveAttribute("aria-valuenow", "25");

    await act(async () => {
      finishDownload?.({
        modelRepo: CUSTOM_REPO,
        revision: setup.profiles[0].revision,
        modelDir: CUSTOM_PATH,
        downloadedFiles: 2,
        skippedFiles: 0,
        readiness: "verified",
      });
    });
  });

  it("shows a useful recovery message when model download fails", async () => {
    getQwen3Setup.mockResolvedValue({
      ...setup,
      profiles: setup.profiles.map((profile, index) => (
        index === 0 ? { ...profile, readiness: "missing" as const } : profile
      )),
    });
    downloadQwen3Model.mockRejectedValue(new Error("Network connection was interrupted."));

    renderPage();
    const downloadButton = await screen.findByRole("button", { name: "Download Qwen model" });
    // The button renders disabled while the first setup check is running.
    await waitFor(() => expect(downloadButton).toBeEnabled());
    fireEvent.click(downloadButton);

    expect(await screen.findByText("Model setup failed")).toBeInTheDocument();
    expect(screen.getByText("Network connection was interrupted.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download Qwen model" })).toBeEnabled();
  });

  it("generates CustomVoice with only the new native request fields", async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: /^generate$/i })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Speaker"), { target: { value: "Ryan" } });
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "Italian" } });
    expect(screen.queryByLabelText(/Instruction/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^generate$/i }));
    await waitFor(() => expect(generate).toHaveBeenCalledOnce());
    expect(generate.mock.calls[0][0].payload).toEqual(expect.objectContaining({
      mode: "customVoice",
      modelRepo: CUSTOM_REPO,
      modelPath: CUSTOM_PATH,
      speaker: "Ryan",
      language: "Italian",
      instruct: undefined,
      temperature: 0.9,
      topK: 50,
      maxNewTokens: 384,
    }));
    for (const removed of ["baseModelPath", "deviceMap", "dtype", "attnImplementation", "topP", "seed"]) {
      expect(generate.mock.calls[0][0].payload).not.toHaveProperty(removed);
    }
  });

  it("keeps the final status when generation finishes before the chunk status flushes", async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: /^generate$/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /^generate$/i }));
    await waitFor(() => expect(generate).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("button", { name: /^generate$/i })).toBeEnabled());
    // Let any frame-coalesced chunk status flush; it must not replace the result.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByText(/Received (streaming )?audio chunk/)).not.toBeInTheDocument();
  });

  it("offers per-passage token limits and forwards an optional seed", async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: /^generate$/i })).toBeEnabled());
    const maxTokens = screen.getByLabelText("Max tokens per passage");
    expect(screen.getByText(/In Studio,.*\[pause 300ms\]/)).toBeInTheDocument();
    expect(maxTokens).toHaveAttribute("max", "384");
    fireEvent.change(maxTokens, { target: { value: "4096" } });
    fireEvent.blur(maxTokens);
    expect(maxTokens).toHaveValue(384);
    fireEvent.change(screen.getByLabelText("Seed (optional)"), { target: { value: "1234" } });
    fireEvent.click(screen.getByRole("button", { name: /^generate$/i }));
    await waitFor(() => expect(generate).toHaveBeenCalledOnce());
    expect(generate.mock.calls[0][0].payload).toEqual(expect.objectContaining({
      maxNewTokens: 384,
      seed: 1234,
    }));
  });

  it("names the text field by its visible label (U11)", async () => {
    renderPage();
    expect(await screen.findByRole("textbox", { name: "Text" })).toBeInTheDocument();
  });

  it("lets top-k and max tokens be cleared and retyped (F1)", async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: /^generate$/i })).toBeEnabled());
    for (const [label, typed] of [["Max tokens per passage", "128"], ["Top-k", "40"]] as const) {
      const input = screen.getByLabelText(label) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "" } });
      for (const char of typed) fireEvent.change(input, { target: { value: input.value + char } });
      fireEvent.blur(input);
      expect(input.value).toBe(typed);
    }
  });

  it("requires a VoiceDesign description before generation", async () => {
    renderPage();
    await screen.findByRole("heading", { name: "Qwen model ready" });
    fireEvent.change(screen.getByLabelText("Model size and voice mode"), {
      target: { value: VOICE_DESIGN_REPO },
    });
    await waitFor(() => expect(screen.getByLabelText("Model size and voice mode")).toHaveValue(VOICE_DESIGN_REPO));

    const generateButton = screen.getByRole("button", { name: /^generate$/i });
    expect(generateButton).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Voice description"), { target: { value: "   " } });
    expect(generateButton).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Voice description"), {
      target: { value: "A calm, mature documentary narrator." },
    });
    await waitFor(() => expect(generateButton).toBeEnabled());
    fireEvent.click(generateButton);
    await waitFor(() => expect(generate).toHaveBeenCalledOnce());
    expect(generate.mock.calls[0][0].payload).toEqual(expect.objectContaining({
      mode: "voiceDesign",
      modelRepo: VOICE_DESIGN_REPO,
      modelPath: VOICE_DESIGN_PATH,
      instruct: "A calm, mature documentary narrator.",
    }));
    expect(generate.mock.calls[0][0].payload).not.toHaveProperty("speaker");
  });

  it("generates Base voice cloning with exact transcript and WAV only", async () => {
    renderPage();
    await screen.findByRole("heading", { name: "Qwen model ready" });
    fireEvent.change(screen.getByLabelText("Model size and voice mode"), { target: { value: BASE_REPO } });
    await waitFor(() => expect(screen.getByLabelText("Model size and voice mode")).toHaveValue(BASE_REPO));
    const wav = new File([new Uint8Array([1, 2, 3])], "voice.wav", { type: "audio/wav" });
    const referenceInput = await screen.findByLabelText(/^Reference WAV/i);
    await act(async () => {
      fireEvent.change(referenceInput, { target: { files: [wav] } });
    });
    fireEvent.change(screen.getByLabelText("Exact reference transcript"), { target: { value: "Exact words" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /^generate$/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /^generate$/i }));
    await waitFor(() => expect(generate).toHaveBeenCalledOnce());
    expect(generate.mock.calls[0][0].payload).toEqual(expect.objectContaining({
      mode: "voiceClone",
      modelRepo: BASE_REPO,
      modelPath: BASE_PATH,
      referenceAudioBase64: "AQID",
      referenceText: "Exact words",
    }));
    expect(generate.mock.calls[0][0].payload).not.toHaveProperty("referenceAudioName");
  });

  it("warns about a short voice-clone reference before and after generation", async () => {
    generate.mockImplementation(({ requestId, model }: { requestId: string; model: "qwen3" }) => {
      const samples = new Float32Array([0.1, -0.2]);
      audioListener?.({
        requestId,
        model,
        index: 0,
        total: 1,
        sampleRate: 24_000,
        sampleCount: samples.length,
        silenceAfterSamples: 0,
        audio: samples.buffer,
      });
      return Promise.resolve({
        ...generated,
        modelRepo: BASE_REPO,
        warnings: ["The reference WAV is shorter than 3 seconds.", "Second bridge warning."],
      });
    });
    renderPage();
    await screen.findByRole("heading", { name: "Qwen model ready" });
    fireEvent.change(screen.getByLabelText("Model size and voice mode"), { target: { value: BASE_REPO } });
    await waitFor(() => expect(screen.getByLabelText("Model size and voice mode")).toHaveValue(BASE_REPO));
    const oneSecond = float32ChunksToWavBytes([
      { audio: new Float32Array(24_000).buffer, sampleCount: 24_000, silenceAfterSamples: 0 },
    ], 24_000);
    const wav = new File([oneSecond.slice()], "short.wav", { type: "audio/wav" });
    await act(async () => {
      fireEvent.change(await screen.findByLabelText(/^Reference WAV/i), { target: { files: [wav] } });
    });
    expect(await screen.findByText(/This clip is only 1\.0 s/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Exact reference transcript"), { target: { value: "Hi" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /^generate$/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /^generate$/i }));
    expect(await screen.findByText(/shorter than 3 seconds\. Second bridge warning\./)).toBeInTheDocument();
  });

  it("uses generic choose and revision-verified download APIs", async () => {
    renderPage();
    await screen.findByRole("heading", { name: "Qwen model ready" });
    fireEvent.click(screen.getByText("Use an existing model folder"));
    fireEvent.click(screen.getByRole("button", { name: "Choose folder…" }));
    await waitFor(() => expect(chooseQwen3ModelDir).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("Model directory")).toHaveValue("/chosen/model");
    fireEvent.click(screen.getByRole("button", { name: "Repair model download" }));
    await waitFor(() => expect(downloadQwen3Model).toHaveBeenCalledWith({ modelRepo: CUSTOM_REPO }));
    expect(screen.getByLabelText("Model directory")).toHaveValue(CUSTOM_PATH);
  });

  it("links to access requirements for the selected NeuTTS model and its decoder", async () => {
    probe.mockResolvedValue({ ready: true, message: "NeuTTS ready", runtime: "rust", package: "neutts" });
    renderPage("neutts");
    const select = await screen.findByLabelText("NeuTTS model");
    fireEvent.change(select, { target: { value: "neuphonic/neutts-air-q4-gguf" } });
    expect(screen.getByRole("link", { name: "selected NeuTTS model" })).toHaveAttribute("href", "https://huggingface.co/neuphonic/neutts-air-q4-gguf");
    expect(screen.getByRole("link", { name: "NeuCodec decoder" })).toHaveAttribute("href", "https://huggingface.co/neuphonic/neucodec");
  });

  it("preserves the NeuTTS generation contract", async () => {
    probe.mockResolvedValue({ ready: true, message: "NeuTTS ready", runtime: "rust", package: "neutts" });
    renderPage("neutts");
    const codes = new File([new Uint8Array([1, 2, 3])], "voice.npy");
    const referenceInput = await screen.findByLabelText(/^Reference audio or codes/i);
    await act(async () => {
      fireEvent.change(referenceInput, { target: { files: [codes] } });
    });
    fireEvent.change(screen.getByLabelText("Reference transcript"), { target: { value: "Exact words" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /^generate$/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /^generate$/i }));
    await waitFor(() => expect(generate).toHaveBeenCalledOnce());
    expect(generate.mock.calls[0][0].payload).toEqual(expect.objectContaining({
      referenceCodesBase64: "AQID",
      referenceText: "Exact words",
    }));
  });

  it("generates NeuTTS from a reference the Voice Library staged, then releases it", async () => {
    probe.mockResolvedValue({ ready: true, message: "NeuTTS ready", runtime: "rust", package: "neutts" });
    stageReference({
      voiceId: "v1",
      name: "My voice",
      target: "neutts",
      wavBase64: "AQID",
      transcript: "Library words",
      language: "English",
      durationSec: 5,
      sha256: "d".repeat(64),
    });
    renderPage("neutts");
    await waitFor(() => expect(screen.getByLabelText("Reference transcript")).toHaveValue("Library words"));
    expect(getStagedReference("neutts")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: /^generate$/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /^generate$/i }));
    await waitFor(() => expect(generate).toHaveBeenCalledOnce());
    expect(generate.mock.calls[0][0].payload).toEqual(expect.objectContaining({
      referenceAudioBase64: "AQID",
      referenceText: "Library words",
    }));
    resetStagedReferences();
  });

  it("rejects NeuTTS code files above the 64 KiB renderer limit", async () => {
    probe.mockResolvedValue({ ready: true, message: "NeuTTS ready", runtime: "rust", package: "neutts" });
    renderPage("neutts");
    const codes = new File(
      [new Uint8Array(MAX_REFERENCE_CODES_FILE_BYTES + 1)],
      "oversized.npy",
    );
    const referenceInput = await screen.findByLabelText(/^Reference audio or codes/i);
    await act(async () => {
      fireEvent.change(referenceInput, { target: { files: [codes] } });
    });
    expect(await screen.findByText(/exceeds the 64 KB upload limit/i)).toBeInTheDocument();
  });
});
