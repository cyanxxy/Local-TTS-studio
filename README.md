<div align="center">

# Open TTS

**A local text-to-speech studio. No account, no API key, no cloud.**

Ten on-device voice engines, voice cloning, and a long-book Reader with audiobook export.

[![Release](https://img.shields.io/github/v/release/cyanxxy/Local-TTS-studio?style=flat-square&color=0071E3&label=Release)](https://github.com/cyanxxy/Local-TTS-studio/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/cyanxxy/Local-TTS-studio/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/cyanxxy/Local-TTS-studio/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache%202.0-1D1D1F?style=flat-square)](./LICENSE)
[![Desktop](https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows-1D1D1F?style=flat-square)](./docs/development.md#requirements)

<img src="./docs/screenshots/reader.png" alt="Open TTS Reader reading Alice's Adventures in Wonderland aloud, highlighting the current sentence and word" width="900">

[Features](#features) · [Models](#models) · [Install](#install) · [Develop](#develop) · [User guide](./docs/user-guide.md) · [Changelog](./CHANGELOG.md)

</div>

## Features

- **Private by design.** Every engine runs on your machine. The network is only used to download pinned model files on first use.
- **Reader.** Import EPUB, PDF, Office, images, text, or a web article and listen with word-level seeking, gapless section changes, bookmarks, highlights, notes, and a sleep timer.
- **Audiobook export.** One MP3 with chapter markers, or a zip of chapter MP3s with a playlist and cover.
- **Studio.** Generation history, three-take variations, multi-speaker dialogue scripts, and creator presets.
- **Voices** <sup>desktop</sup>. One library for every engine's voices, plus instant voice cloning from a short clip and voice design from a text description.
- **Pro export.** WAV, FLAC, and MP3 with loudness targets (including ACX), a true-peak limiter, and SRT/VTT captions.
- **Text control.** Pronunciation dictionaries, number and date normalization, cleanup of citations and Markdown, and exact `[pause 500ms]` tags.

Full details: [User guide](./docs/user-guide.md).

## Models

| Model | Runs on | Highlights |
|---|---|---|
| **Kokoro-82M** | Web · Desktop | Default engine, 28 voices, WebGPU or WASM |
| **Kitten TTS 2** | Web · Desktop | Pico, Nano and Mini (10–88 MB), 25 English voices, WebGPU or WASM |
| **Paradee-8M** | Web · Desktop | 9 MB, starts almost instantly on the CPU |
| **Piper** | Web · Desktop | Eight permissively licensed English voices |
| **Supertonic 2 / 3** | Web / Desktop | 31 languages and expression tags (v3) |
| **Chatterbox Turbo** | Desktop | Zero-shot cloning, `[laugh]` and `[sigh]` tags, WebGPU |
| **Audio8 TTS 0.6B** | Desktop | 44.1 kHz native CPU inference, six voices |
| **Qwen3-TTS 1.7B** | Desktop | Custom voices, cloning, and VoiceDesign (MLX or LibTorch) |
| **NeuTTS Nano / Air** | Desktop | Reference-voice cloning in four languages |

The Electron desktop app is the main product; the web build offers the browser engines only.
Sources, licences, and per-model notes are in the [user guide](./docs/user-guide.md#models).

## Install

### Mac

You need an Apple Silicon Mac (M1 or newer) on macOS 26 or later, about 20 GB of free disk space, and two free tools installed first:

1. **[Xcode](https://apps.apple.com/app/xcode/id497799835)** from the App Store. Open it once so it finishes setting up.
2. **[Homebrew](https://brew.sh)**: follow the one-line install on its home page.

Then paste this into Terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/cyanxxy/Local-TTS-studio/main/scripts/install-macos.sh | bash
```

The installer adds the remaining build tools, builds the latest release on your Mac, and puts **Open TTS** in your Applications folder. The first install takes 15 to 30 minutes. Voice models download the first time you use each one.

- **Check first:** `curl -fsSL https://raw.githubusercontent.com/cyanxxy/Local-TTS-studio/main/scripts/install-macos.sh | bash -s -- --check` lists anything missing without changing your Mac.
- **Update:** run the same install command again.
- **Uninstall:** delete Open TTS from Applications and the `~/Library/Application Support/Open TTS Installer` folder (build files). Your library and models are in `~/Library/Application Support/Open TTS`.

How the installer works, step by step: [Development](./docs/development.md#one-command-macos-install).

### Windows

Run this in PowerShell on a Windows 11 x64 PC:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/cyanxxy/Local-TTS-studio/main/scripts/install-windows.ps1)))
```

The installer adds the Visual Studio C++ build tools and anything else missing (through winget; Windows asks for permission), builds the latest release on your PC, and installs **Open TTS** for your user with Start menu and desktop shortcuts. The first install takes 30 to 60 minutes and about 40 GB of disk. Voice models download the first time you use each one.

- **Check first:** add ` -Check` after the last parenthesis to list anything missing without changing your PC.
- **Update:** run the same command again.
- **Uninstall:** remove Open TTS in Settings > Apps, then delete `%LOCALAPPDATA%\OpenTTS-Installer` and `C:\ott-target\installer` (build files). Your library and models are in `%LOCALAPPDATA%\Open TTS`.
- **Smart App Control:** a local build is unsigned, so it cannot run while Smart App Control is on. The installer checks and stops before building; turn it off in Windows Security > App & browser control.

How the installer works, step by step: [Development](./docs/development.md#one-command-windows-install).

GitHub Releases contain source code only; Open TTS does not publish unsigned downloads.

## Develop

Requires Node.js 24.19 (pinned in `.nvmrc`), npm 11.17+, and, for the desktop app, [rustup](https://rustup.rs/) plus the native build tools listed in [Development](./docs/development.md#requirements), on Apple Silicon macOS or Windows x64.

```bash
npm run setup:desktop   # install dependencies and check native prerequisites
npm run dev:desktop     # launch the desktop app

npm run setup:web       # or: browser-only build
npm run dev:web         # http://localhost:5173/studio
```

`npm run dist:mac` or `npm run dist:win` builds a local, unsigned app package.
See [Development](./docs/development.md) for every script and for signed builds.

## Documentation

| Guide | What's in it |
|---|---|
| [User guide](./docs/user-guide.md) | Features, models, settings, shortcuts, document import |
| [Development](./docs/development.md) | Requirements, scripts, install-script policy, packaging, benchmarks |
| [Architecture](./docs/architecture.md) | Source map, engine registry, adding an engine |
| [Local runtimes](./docs/local-runtimes.md) | Rust bridge, Audio8 worker, Qwen3 setup, troubleshooting |
| [Local persistence](./docs/storage.md) | Reader library, Voice Library, History, caches |
| [Release process](./docs/releasing.md) · [Performance](./docs/performance.md) · [Design system](./docs/design-system.md) | Maintainer references |

## Credits

Open TTS is a shell around other people's research. The models and runtimes are theirs:

| Project | Role in Open TTS |
|---|---|
| [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) by hexgrad | Default model, via the [`onnx-community`](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) export and [`kokoro-js`](https://github.com/hexgrad/kokoro) |
| [Supertonic](https://huggingface.co/Supertone) by Supertone | Supertonic 2 (web) and 3 (desktop) |
| [Kitten TTS 2](https://huggingface.co/KittenML/kitten-tts-2-nano) (Pico, Nano, Mini) by KittenML | Small English models (Apache-2.0) |
| [Paradee-8M](https://huggingface.co/sahilmahendrakar/Paradee-8M-v1.0) by Sahil Mahendrakar | 9 MB voice distilled from Kokoro `af_heart` (Apache-2.0) |
| [Piper](https://github.com/rhasspy/piper) voices by rhasspy | English voices from [`rhasspy/piper-voices`](https://huggingface.co/rhasspy/piper-voices) (MIT); LibriVox and LJ Speech datasets are public domain, and **LibriTTS** by Zen et al. ([OpenSLR 60](https://www.openslr.org/60/)) is [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [Chatterbox Turbo](https://huggingface.co/ResembleAI/chatterbox-turbo-ONNX) by Resemble AI | Zero-shot cloning with expression tags (MIT) |
| [Audio8 TTS](https://huggingface.co/Edge0/Audio8-TTS-Preview-0.6B-ONNX-INT4) by Audio8 (Edge0) | Native ONNX INT4 model, runtime adapted from Audio8's Apache-2.0 reference |
| [NeuTTS](https://github.com/neuphonic/neutts-air) by Neuphonic | Nano and Air voices via the `neutts` Rust crate |
| [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS) by the Qwen team | Desktop voice model (Apache-2.0), with [`mlx-community`](https://huggingface.co/mlx-community) 6-bit conversions on Apple Silicon |
| [`qwen3-tts-rs`](https://github.com/second-state/qwen3_tts_rs) by Michael Yuan (Second State) · [MLX fork](https://github.com/badlogic/qwen3_tts_rs) by Mario Zechner | Rust implementation of Qwen3-TTS and its MLX backend. Open TTS vendors Mario's fork, which adds the quantized MLX layers the 6-bit models need, and patches it ([notes](./rust/vendor/qwen3-tts-rs/OPEN_TTS_VENDOR.md)) |
| [eSpeak NG](https://github.com/espeak-ng/espeak-ng) | Phonemizer (GPL-3.0-or-later) for Kokoro, Kitten, Paradee, and Piper |
| [ONNX Runtime](https://onnxruntime.ai) · [Transformers.js](https://github.com/huggingface/transformers.js) | Browser and Node model execution |
| [MLX](https://github.com/ml-explore/mlx) · [LibTorch](https://pytorch.org) | Native tensor backends for Qwen3-TTS |
| [LiteParse](https://www.llamaindex.ai/liteparse) by LlamaIndex | PDF, Office, and image extraction |

Model weights download from their upstream hosts at pinned revisions and are not redistributed here. Each model has its own licence; check it before reusing the model elsewhere.

## License

[Apache License 2.0](./LICENSE)
