<div align="center">

# Open TTS

**A local text-to-speech studio. No account, no API key, no cloud.**

Ten on-device voice engines, voice cloning, and a Reader that turns whole books into audiobooks.

[![Release](https://img.shields.io/github/v/release/cyanxxy/Local-TTS-studio?style=flat-square&color=0071E3&label=Release)](https://github.com/cyanxxy/Local-TTS-studio/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/cyanxxy/Local-TTS-studio/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/cyanxxy/Local-TTS-studio/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache%202.0-1D1D1F?style=flat-square)](./LICENSE)
[![Desktop](https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows-1D1D1F?style=flat-square)](./docs/development.md#requirements)

<img src="./docs/screenshots/reader.png" alt="Open TTS Reader reading Alice's Adventures in Wonderland aloud, highlighting the current sentence and word" width="900">

[Install](#install) · [Let your agent install it](#let-your-agent-install-it) · [Models](#models) · [User guide](./docs/user-guide.md) · [Changelog](./CHANGELOG.md)

</div>

## Why Open TTS

| | |
|---|---|
| **Private** | Every engine runs on your machine, with no account, telemetry or update checks. The network is used only for pinned model downloads, web pages you import, and a one-time OCR data download for scanned pages. |
| **Reader** | Import EPUB, PDF, Word, PowerPoint, OpenDocument, scanned images or a web page. Double-click any word to listen from there, and keep bookmarks, highlights and notes. |
| **Audiobooks** | Export one MP3 with chapter markers, or a zip of chapter MP3s with a playlist and the book's cover. |
| **Voices** | One library for every engine's voices and your own. Clone a voice from a short clip and design one from a text description. |
| **Studio** | Generation history, three-take variations, multi-speaker dialogue, and WAV, FLAC or MP3 export with loudness targets (ACX included), a true-peak limiter and SRT/VTT captions. |
| **Text control** | Pronunciation dictionaries, English number and date normalization, and exact pause tags such as `[pause 500ms]`. |

PDF, Office and image import, cloning and voice design are in the desktop app. Office files need LibreOffice and images need ImageMagick ([requirements](./docs/development.md#requirements)).

## Install

The installer builds the latest release on your computer, so there is no app binary to download. The result is unsigned, but a local build opens without Gatekeeper or SmartScreen warnings. Voice models download the first time you use each one.

### macOS

Apple Silicon (M1 or newer), macOS 26+, about 20 GB free. Install [Xcode](https://apps.apple.com/app/xcode/id497799835) (open it once) and [Homebrew](https://brew.sh) first, then run:

```bash
curl -fsSL https://raw.githubusercontent.com/cyanxxy/Local-TTS-studio/main/scripts/install-macos.sh | bash
```

Open TTS lands in Applications (`~/Applications` if you are not an administrator) after 15 to 30 minutes. Add `-s -- --check` after `bash` to list what's missing without installing anything.

### Windows

Windows 11 x64, about 40 GB free. In PowerShell:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/cyanxxy/Local-TTS-studio/main/scripts/install-windows.ps1)))
```

The installer adds the Visual Studio C++ tools and anything else missing through winget (Windows asks for administrator permission), then installs Open TTS for your user with Start menu and desktop shortcuts in 30 to 60 minutes. Add ` -Check` after the closing parenthesis for a dry run. Smart App Control must be off, because a local build is unsigned; the installer stops if it is on.

**Update** by running the same command again. Uninstall steps and what each installer does: [macOS](./docs/development.md#one-command-macos-install) · [Windows](./docs/development.md#one-command-windows-install).

## Let your agent install it

Using Claude Code, Codex or another coding agent? Paste this:

```text
Install Open TTS on this computer from https://github.com/cyanxxy/Local-TTS-studio.
Follow the Install section of its README for my operating system. Run the
installer's check mode first and tell me what is missing before changing anything;
read its output, since it exits successfully even when something is missing.
Leave anything that needs my password, an App Store sign-in or a Windows security
setting to me. The full install takes up to an hour: run it in the background,
follow its install.log, then open the app.
```

The agent can run the installer and its check mode. Some steps stay with you: installing and opening Xcode, installing Homebrew, any `sudo` command the check asks for (such as accepting the Xcode license), Windows administrator prompts, and turning off Smart App Control.

## Models

| Model | Runs on | Highlights |
|---|---|---|
| **Kokoro-82M** | Web · Desktop | Default engine, 28 voices |
| **Kitten TTS 2** | Web · Desktop | Pico, Nano and Mini (10–88 MB), 25 English voices, WebGPU or WASM |
| **Paradee-8M** | Web · Desktop | 9 MB, starts almost instantly |
| **Piper** | Web · Desktop | Eight permissively licensed English voices |
| **Supertonic 2 / 3** | Web (v2) · Desktop (v3) | v3: 31 languages and expression tags; v2: 5 languages |
| **Chatterbox Turbo** | Desktop | Zero-shot cloning, `[laugh]` and `[sigh]` tags |
| **Audio8 TTS 0.6B** | Desktop | 44.1 kHz native CPU inference |
| **Qwen3-TTS 0.6B / 1.7B** | Desktop | Custom voices, cloning and VoiceDesign (1.7B) |
| **NeuTTS Nano / Air** | Desktop | Reference-voice cloning in four languages |

The desktop app is the main product; the web build runs only the five engines marked Web. Sources: [user guide](./docs/user-guide.md#models). Licences: [credits](./docs/credits.md).

## Develop

Node.js 24.19 (pinned in `.nvmrc`; 22.22.2+, 24.15+ and 26 are supported), npm 11.17+, and for desktop [rustup](https://rustup.rs/) plus the [native build tools](./docs/development.md#requirements).

```bash
npm run setup:desktop   # install dependencies, check native prerequisites
npm run dev:desktop     # launch the desktop app
```

| Guide | Covers |
|---|---|
| [User guide](./docs/user-guide.md) | Features, models, settings, shortcuts |
| [Development](./docs/development.md) | Scripts, installers, packaging, benchmarks |
| [Architecture](./docs/architecture.md) | Source map, engine registry, adding an engine |
| [Local runtimes](./docs/local-runtimes.md) | Rust bridge, Audio8, Qwen3, troubleshooting |
| [Storage](./docs/storage.md) | Reader library, voices, history, caches |
| [Releasing](./docs/releasing.md) · [Performance](./docs/performance.md) · [Design system](./docs/design-system.md) | Maintainer references |

## Credits

Open TTS is a shell around other people's research. The models and runtimes are theirs: Kokoro (hexgrad), Supertonic (Supertone), Kitten TTS (KittenML), Paradee (Sahil Mahendrakar), Piper (rhasspy), Chatterbox (Resemble AI), Audio8, NeuTTS (Neuphonic), Qwen3-TTS (Qwen team) and `qwen3-tts-rs` (Second State, Mario Zechner), with eSpeak NG, llama.cpp, ONNX Runtime, Transformers.js, MLX, LibTorch, LiteParse and LAME (MP3 encoding).

Model weights download from their upstream hosts at pinned revisions and are not redistributed here; each has its own licence. Links, licences and dataset attributions (including LibriTTS, CC BY 4.0) are in [Credits](./docs/credits.md).

## License

[Apache License 2.0](./LICENSE)
