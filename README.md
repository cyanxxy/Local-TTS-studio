<div align="center">

# Open TTS

**A desktop text-to-speech studio for macOS and Windows.**

Generate speech, clone a voice or turn a book into an audiobook. All nine engines run on your computer. No account or API key required.

[![Release](https://img.shields.io/github/v/release/cyanxxy/Local-TTS-studio?style=flat-square&color=0071E3&label=Release)](https://github.com/cyanxxy/Local-TTS-studio/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/cyanxxy/Local-TTS-studio/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/cyanxxy/Local-TTS-studio/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache%202.0-1D1D1F?style=flat-square)](./LICENSE)
[![Desktop](https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows-1D1D1F?style=flat-square)](./docs/development.md#requirements)

<img src="./docs/screenshots/reader.png" alt="Open TTS Reader reading Alice's Adventures in Wonderland aloud, highlighting the current sentence and word" width="900">

[Install](#install) · [First clip](#generate-your-first-clip) · [Models](#models) · [User guide](./docs/user-guide.md) · [Develop](#develop) · [Changelog](./CHANGELOG.md)

</div>

## What’s new in 1.13.0

Open TTS now runs exclusively as a desktop app. Studio, Reader and Voices share one Electron window. This release fixes a Kokoro startup failure, saves Reader progress when you minimize the window and confirms audiobook exports after the file finishes saving.

**Upgrading from an earlier desktop version?** Open TTS imports older Reader books, annotations and progress from the same desktop profile into SQLite. Reader regenerates legacy cached audio as needed. Data from a separate browser profile stays in that browser.

See the [1.13.0 release notes](./docs/releases/v1.13.0.md) for model changes and upgrade details.

## What you can do

- **Studio** — Write a script, cast a dialogue or compare three takes. Use pronunciation dictionaries, number and date normalization, and pause tags such as `[pause 500ms]`. Export WAV, FLAC or MP3 with loudness controls and SRT or VTT captions.
- **Reader** — Import a book, document, scanned page or article URL. Double-click a word to start listening there. Keep bookmarks, highlights and notes. Export a single MP3 with chapter markers or a ZIP with chapter files, a playlist and cover art.
- **Voices** — Browse built-in voices, save presets, clone a voice from a short recording or design one from a description.

Open TTS synthesizes speech locally, without telemetry or automatic update checks. The app uses the network to download models, retrieve articles you request and fetch OCR data for scanned pages. Once the model and voice you need are cached, you can generate speech offline. [How Open TTS stores your data](./docs/storage.md)

## Install

The installers build the [latest tagged release](https://github.com/cyanxxy/Local-TTS-studio/releases/latest) on your computer. The resulting app is unsigned. Allow extra disk space for the models you choose. To work on the current checkout, follow [Develop](#develop).

[Prefer to have a coding agent install it?](#let-your-agent-install-it)

### macOS

Apple Silicon (M1 or newer), macOS 26+, about 20 GB free. Install [Xcode](https://apps.apple.com/app/xcode/id497799835) and [Homebrew](https://brew.sh), then open Xcode once. Run the installer in Terminal.

```bash
curl -fsSL https://raw.githubusercontent.com/cyanxxy/Local-TTS-studio/main/scripts/install-macos.sh | bash
```

The build usually takes 15–30 minutes. The installer uses `/Applications` when writable and `~/Applications` otherwise. To check prerequisites first, replace `| bash` with `| bash -s -- --check`.

### Windows

Windows 11 x64, about 40 GB free. Run the installer in PowerShell.

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/cyanxxy/Local-TTS-studio/main/scripts/install-windows.ps1)))
```

The installer uses winget for missing build tools and may request administrator permission. It installs Open TTS for your user with Start menu and desktop shortcuts. Allow 30–60 minutes. Append `-Check` after the closing parenthesis to check prerequisites first. The installer stops if Smart App Control is enforcing its policy against unsigned apps.

**Updates and removal.** Run the same command again to update. The [macOS](./docs/development.md#one-command-macos-install) and [Windows](./docs/development.md#one-command-windows-install) guides list the files and tools each installer creates and how to uninstall them.

## Let your agent install it

Paste this request into your coding agent.

```text
Install Open TTS from https://github.com/cyanxxy/Local-TTS-studio.
Use the README instructions for my operating system. Run the installer in
check mode first and tell me what is missing before changing anything.
Read the output even if the command reports success. Leave passwords,
administrator prompts and security settings to me. Follow the build in
install.log, then open the app when it finishes.
```

## Generate your first clip

1. Open **Studio** and leave **Kokoro** selected. Wait for the first model download to finish.
2. Choose a voice, keep the sample script or paste your own, then select **Generate**.
3. Listen in the player and choose **Download audio** to save a file. You can replay earlier takes from **Generation History**.

For books, use **Reader → Import document**. Office files require LibreOffice, images require ImageMagick and some PDFs require Ghostscript. See [supported formats](./docs/user-guide.md#document-import).

### Listening and saving

You can minimize Open TTS while it reads. Reader saves your position every five seconds during playback and asks for an immediate save when you pause, hide or minimize the window. On Windows, Reader also tries to save pending edits and progress before sign-out or shutdown.

When you export an audiobook, wait for **Saved** before closing the app. If you cancel the save dialog or the write fails, retry with the same book and voice settings. Open TTS can reuse finished chapters held in memory until you switch books or quit. For large books, older chapters may need to render again.

If the window stops responding, choose **Wait** to give it more time. **Reopen Studio** restarts the interface and stops current playback and generation. Unsaved changes may be lost.

## Models

| Engine | When to use it |
|---|---|
| **Kokoro-82M** | Start with the default engine and its 28 voices. |
| **Kitten TTS 2** | Choose among 25 English voices across three model sizes, from 10 to 88 MB. |
| **Paradee-8M** | Try a single English voice with a 9 MB download and CPU inference. |
| **Piper** | Choose from eight English voices, downloaded individually and run on the CPU. |
| **Supertonic 3** | Generate speech in 31 languages with expression tags. |
| **Chatterbox Turbo** | Clone a voice without a transcript and add tags such as `[laugh]` or `[sigh]`. Requires WebGPU. |
| **Audio8 TTS 0.6B** | Generate 44.1 kHz audio on the CPU with English and Chinese voices. |
| **Qwen3-TTS 0.6B / 1.7B** | Use CustomVoice, clone from a recording and transcript, or design a voice with the 1.7B VoiceDesign profile. |
| **NeuTTS Nano / Air** | Clone a reference voice with a transcript. Nano supports English, German, French and Spanish. Air supports English. |

Show the NeuTTS and Qwen3 setup pages in **Settings → Optional models**. You can also select Qwen3 in Studio or Reader and open **Model setup** to download a profile. Manage cached audio and model downloads in **Settings → Storage**.

See the [model guide](./docs/user-guide.md#models) for sources, voices and hardware requirements.

## Develop

This checkout uses [Electron 45.8.2](https://releases.electronjs.org/release/v45.8.2). `npm run dev` starts Vite, opens the desktop window and stops Vite when you quit. The renderer requires the Electron preload bridge.

Use Node.js 24.19.0 and npm 11.17.0, the versions pinned in [`.nvmrc`](./.nvmrc) and [`package.json`](./package.json). Install [rustup](https://rustup.rs/) and the [native prerequisites](./docs/development.md#requirements) for your platform, including Xcode’s Metal Toolchain on macOS or LibTorch on Windows.

```bash
npm run doctor:desktop  # Check prerequisites without installing anything
npm run setup:desktop   # Check prerequisites and install locked dependencies
npm run dev             # Build the native bridge and launch Electron
```

| Command | Result |
|---|---|
| `npm run build` | Build the renderer, Electron main process, preload and Rust binaries. |
| `npm run build:renderer` | Type-check and bundle the renderer without compiling Rust. |
| `npm run lint` · `npm run typecheck` | Check code style and TypeScript across the project. |
| `npm test` | Run Vitest, including the native bridge integration suite, then the Rust tests. |
| `npm run dist:mac` · `npm run dist:win` | Build local packages in `release/` on the corresponding platform. |

### How the desktop app works

- [Electron main](./electron/main.ts) creates the window, manages file access and starts the [SQLite worker](./electron/readerLibraryWorker.ts) and native processes. The [preload bridge](./electron/preload.ts) exposes those operations to the renderer.
- [Window lifecycle events](./electron/windowLifecycle.ts) trigger Reader saves and offer recovery after a renderer crash or preload failure. Electron can throttle the window when idle. Playback, generation and audio exports keep it active in the background.
- On macOS and Windows, Chromium checks GPU compatibility before enabling WebGPU. Engines with a CPU fallback can run without WebGPU.
- [The React entry](./src/main.tsx) mounts Studio, Reader and Voices. The [engine registry](./src/models/registry.ts) describes the models. The [orchestrator](./src/hooks/useEngineOrchestrator.ts) selects the engine for Studio and Reader.
- Kokoro, Kitten, Paradee, Piper, Chatterbox and Supertonic 3 share a [worker pool](./src/hooks/useModelLoader.ts). Each engine has its own [worker](./src/hooks/browserWorkers.ts). [Audio8](./electron/audio8NativeWorker.ts) uses a native Node worker. Qwen3 and NeuTTS use the [Rust bridge](./rust/local-tts-bridge/src/main.rs).

Supertonic 2 remains available in the [benchmark](./docs/performance.md) for historical comparisons. The app ships Supertonic 3. Older recordings remain playable. To generate new speech from an older script, select a Supertonic 3 voice. You can remove leftover Supertonic 2 model files in **Settings → Storage**.

### Guides

| Guide | Covers |
|---|---|
| [User guide](./docs/user-guide.md) | Features, models, settings, shortcuts |
| [Development](./docs/development.md) | Scripts, installers, packaging, benchmarks |
| [Architecture](./docs/architecture.md) | Source map, engine registry, adding an engine |
| [Local runtimes](./docs/local-runtimes.md) | Rust bridge, Audio8, Qwen3, troubleshooting |
| [Storage](./docs/storage.md) | Reader library, voices, history, caches |
| [Releasing](./docs/releasing.md) · [Performance](./docs/performance.md) · [Design system](./docs/design-system.md) | Maintainer references |

## Credits

Open TTS builds on the work of the model authors and runtime maintainers. The [credits](./docs/credits.md) list their projects, licences and dataset attributions, including LibriTTS. Model weights download from upstream sources at pinned revisions and carry their own licences.

## License

[Apache License 2.0](./LICENSE)
