# Changelog

All notable changes to Open TTS are documented here.

## [Unreleased]

## [1.13.0] - 2026-12-29

### Changed

- Upgraded Electron to 45.8.2. macOS and Windows use Chromium’s default
  WebGPU checks. Idle windows can throttle again between audio sessions.
- Open TTS offers a way to reopen Studio after a renderer crash, a stalled
  window or a desktop bridge startup failure.
- Open TTS now ships only the Electron app. `npm run dev` launches Electron
  and `npm run build` builds the complete desktop app. Use `npm run build:renderer`
  to check and bundle the interface without compiling the native bridge.
- The standalone web app and its setup and preview commands have been removed.
  The Supertonic 2 worker is now limited to the inference benchmark.
- SQLite now handles all Reader writes. The upgrade importer preserves older
  books, annotations, reading progress and the active book.
- Supertonic 3 now shares worker startup, holds and eviction with the other
  renderer engines. Studio and Reader keep separate Supertonic 3 selections.

### Fixed

- Reader saves pending progress when hidden or minimized during playback.
  It also requests a save before Windows sign-out or shutdown.
- Audiobook export waits for a successful download before showing **Saved**.
  Cancelling or interrupting the save keeps cached chapters for a retry.
- A saved Supertonic 2 preset can no longer change speed or report success
  while another engine stays selected. Saved audio remains playable.
- Settings counts Chatterbox downloads in IndexedDB and allows deletion
  when an older file’s size is unavailable. It also lists legacy Supertonic 2
  downloads when present.
- Reader uses Supertonic 3’s passage limits and language when estimating
  playback and highlighting text without explicit offsets.
- Electron now sends a single isolation policy for worker scripts. This fixes
  “Kokoro worker failed” when Chromium rejects duplicate headers.
- A crashed renderer worker restarts on the next request. Studio now shows
  model preparation and errors only for its own selection.

## [1.12.0] - 2026-12-15

### Added

- Settings → Storage (desktop) shows what every downloaded model and the
  Reader's cached audio take on disk, deletes each one, and reveals the models
  folder in Finder / Explorer.
- Settings → Credits lists Qwen3-TTS and the Rust runtime that runs it:
  Mario Zechner's MLX fork of `qwen3-tts-rs`
  (<https://github.com/badlogic/qwen3_tts_rs>), built on Michael Yuan's
  original.

### Changed

- Kitten TTS 2 replaces Kitten TTS Nano 0.8. It comes in three sizes from
  KittenML's Apache-2.0 repositories: Pico (7.2M parameters, 10 MB), Nano
  (17M, 23 MB, the default) and Mini (82M, 88 MB). Each size's int8 English
  graph, voice pack, config and vocab are pinned by revision and SHA-256. The
  voice menu lists the 25 English voices in a section per size, each with its
  upstream description ("Somber historian", "Energetic sports announcer"). A
  size downloads the first time one of its voices is used, and only one size
  is kept in memory. Text goes through eSpeak NG and is rewritten into the
  misaki phonemes the models were trained on, using the same table as Paradee
  (now shared in `src/lib/misakiPhonemes.ts`). Money, times, decimals and
  ranges are spelled out the kokoro-js way, and a four-digit number is said as
  a year only with a year cue ("in 1984", "March 1999", "the 1980s"), so
  "1250 people" stays a quantity. Exact per-word timings are
  kept. A saved Kitten 0.8 voice falls back to Nano · Eleanor, and the 0.8
  files are pruned from the cache. The other languages Kitten TTS 2 supports
  are not offered yet, because the app ships an English-only eSpeak build.
- Audio8's Hugging Face organisation was renamed to Edge0. The model and voice
  pins now name `Edge0/Audio8-TTS-Preview-0.6B-ONNX-INT4` at the same
  revisions, so existing downloads stay valid.

### Fixed

- Qwen3 splits number-heavy text into shorter passages, honors the selected
  token limit and identifies the section that ran out of tokens.
- Interrupted Qwen3 weight downloads can resume, including after Cancel or
  quitting the app, which used to throw the partial file away. Open TTS
  checks the full file against the published SHA-256 digest and retries a bad
  resume from scratch. The checkpoint is now `<file>.resume`: the Xet
  downloader's leftover `.download` file is no longer mistaken for a prefix,
  which cost a second full download. A checkpoint that cannot be claimed, for
  example on a full disk, is deleted instead of failing every later attempt,
  and resuming renames it instead of copying gigabytes.
- Qwen3 speaks a title or heading line as its own sentence ("The Bitter
  Lesson. Rich Sutton.") instead of running "Lesson.The" together, and no
  longer reads two numbered lines such as "Chapter 1" / "2 Background" as
  the decimal "1.2". The bridge now adds the stop.
- Installing a Qwen3 model again after switching profiles mid-download no
  longer shows "Downloading…" while nothing downloads.
- A Reader look-ahead or other new Qwen3 request can no longer take the
  bridge between two sections of a running export or stream, which made the
  next section fail with "A qwen3 generation is already running".
- With NumLock off, Ctrl+Numpad1 / Ctrl+Numpad2 (Ctrl+End / Ctrl+Down) no
  longer switch between Studio and Reader.
- Supertonic 2 uses the cached tokenizer offline. NeuTTS checks cached weights
  before contacting Hugging Face and explains how to request access.
- The Rust bridge uses `serde_json` 1.0.157, which fixes RUSTSEC-2026-0649,
  RUSTSEC-2026-0650 and RUSTSEC-2026-0659.
- Desktop Reader audio was never cached: every save stalled for five minutes
  and failed with "Saving cached Reader audio timed out", because the preload
  transferred each chunk's ArrayBuffer to main's `MessagePortMain`, which
  received it as a null message. Chunks are now cloned.
- The second Audio8 generation in a session crashed the whole desktop app
  (SIGTRAP in ONNX Runtime's `BFCArena::Extend`). Audio8 runs in a worker
  thread of Electron's main process, where malloc is Chromium's PartitionAlloc,
  and PartitionAlloc ends the process instead of failing an allocation it
  refuses. ONNX Runtime's CPU memory arena grew by ever larger contiguous
  regions (256 MiB, 512 MiB, then 1 GiB by the second generation), and is now
  off for every native model. Four generations in a row now complete in the
  app; in plain Node the speed and output were unchanged and memory drops back
  between generations (the speed inside Electron was not compared).
- Kitten never ran on the GPU: the shared StyleTTS runtime imported the default
  `onnxruntime-web` entry, which needs the JSEP WASM build, while the app serves
  the asyncify build, so every WebGPU session failed and Kitten fell back to
  the CPU ("CPU mode"). The Kitten, Paradee and Piper runtimes now import
  `onnxruntime-web/webgpu`, as Supertonic 3 already did. On Apple silicon,
  Kitten TTS 2 Nano generates about 3× faster and Mini about 36% faster, and
  generation no longer blocks the UI thread.
- Kitten TTS 2's decoder accumulates its pitch phase in float64, which
  onnxruntime-web has no kernel for. The worker rewrites that one Cast to
  float32 in memory after the download is verified
  (`src/lib/onnxFloat64.ts`); the measured difference is smaller than the
  model's own run-to-run sampling noise.

## [1.11.0] - 2026-12-04

### Added

- One-command Windows installer, `scripts/install-windows.ps1`, the Windows
  counterpart of `install-macos.sh`: it installs the Visual Studio C++ build
  tools and other missing prerequisites through winget, downloads a private
  Node and a checksum-pinned LibTorch 2.7.0, builds the latest release, and
  installs it per user through the NSIS installer. It stops early when Smart
  App Control would block the unsigned build. Windows CI runs it end to end.
- Desktop builds carry an Open TTS icon instead of the stock Electron one:
  `build/icon.ico` (16–256 px) on the Windows executable, taskbar and
  installer, and `build/icon.icns` on macOS, drawn on Apple's icon grid so
  macOS 26 does not put it inside a grey tile. The 1024 px masters are
  `build/icon-source.png` and `build/icon-macos-source.png`.

### Fixed

- Reader review fixes:
  - **Import.** Chapters imported from HTML, EPUB or a URL no longer start a
    few characters early when lines ended in spaces. URL import keeps plain
    text paragraphs and decodes non-UTF-8 pages by their declared charset.
    Markdown front matter is no longer a chapter, and headings are placed
    exactly. Long Markdown lines no longer freeze the app. EPUB chapters with
    self-closed tags are no longer dropped, and table-of-contents labels come
    from the table of contents. Sections split at Chinese and Japanese
    sentence ends and never inside a surrogate pair.
  - **Library.** A deleted book can no longer come back from a late save, and
    a failed delete no longer leaves the Reader blank. Note edits are saved
    when the drawer closes. Section audio is saved on quit. A corrupt library
    database is moved aside and recreated instead of breaking the Reader, and
    a clock that ran ahead no longer makes later saves silently stale.
  - **Playback.** A cache read error regenerates the section
    instead of stopping continuous listening. The sleep timer now stops on
    time after the computer has slept. The system media controls stay in
    place between sections.
  - **Reading.** Selecting text in the paragraph being read no longer
    collapses. The selection toolbar appears when a drag ends in the margin.
    Auto-follow only pauses for real user scrolling. Arrow keys no longer turn
    the page from the selection toolbar or while text is selected. Escape and
    Enter no longer act mid-IME composition. Sentence stepping no longer
    merges sentences that end in a letter grade ("got an A."). Word
    highlighting is finer for CJK text.
  - **Export.** Markdown export escapes characters that would render as HTML,
    links or images.

- Using a cloned voice without a Qwen3 voice-clone (Base) model only said
  "Install a Qwen3 Base model in Qwen3 model setup first", and setup's
  Download button fetched whichever model the picker showed, usually the
  CustomVoice one already installed. Choosing Studio or Reader on such a voice
  now selects the 0.6B Base model, starts its download and opens the Qwen3
  page with the progress; the Voice Library preview says to do so.
- Choosing such a voice again while its model downloads joins that download
  instead of starting a second one.
- The Windows bridge did not link: `tokenizers`' default `esaxx_fast`
  feature compiles C++ with the static MSVC runtime (`/MT`), which MSVC will
  not link with LibTorch and llama.cpp (`/MD`, LNK2038). The vendored
  `qwen3-tts-rs` now leaves that training-only feature out; CI had only run
  Clippy on Windows, which never links.
- Windows: a console window no longer opens each time a model's bridge starts
  or is probed (`windowsHide`).
- Windows: the bridge now receives `Path`, `windir`, `APPDATA`,
  `LOCALAPPDATA` and the other system variables. The allow-list compared
  names case-sensitively, and Windows reports them as `Path` and `windir`.
- Windows: "Clear cache" no longer fails half-way with EBUSY/EPERM. The
  bridge ran with the cache directory as its working directory, which pins it
  against deletion there, and removals and renames did not retry while
  Defender scanned freshly written weights.
- Windows: a bridge that was sent a shutdown command gets the grace period to
  exit (its stdin is closed, as SIGTERM would ask elsewhere) instead of being
  killed in the same tick; a hung one is still terminated at once.
- Windows packages bundle the Visual C++ runtime (14.40 or newer), beside the
  bridge and beside `Open TTS.exe`. Without it the bridge and
  `onnxruntime-node` failed to load on a clean Windows install. Signed Windows
  builds also sign every DLL and native module, which Smart App Control
  requires.
- Windows: the app sets its AppUserModelID to match the installer's shortcuts,
  a new install keeps its data and models in `%LOCALAPPDATA%` rather than the
  roaming profile, and quitting during a document import waits long enough to
  stop the LibreOffice it started, without lengthening any other quit.
- Windows Qwen3 profiles were labelled "CUDA/CPU", but stock Windows builds
  link the CPU LibTorch; they now read "LibTorch".
- The Reader shortcuts dialog shows Shift, Alt and Ctrl outside macOS instead
  of macOS glyphs, and Ctrl+1/Ctrl+2 switch pages on AZERTY keyboards.
- A Windows checkout with `core.autocrlf=true` no longer converts the
  digest-pinned vendored `qwen3-tts-rs` tree to CRLF.
- `npm run setup:desktop` on Windows checks for the Visual Studio C++ build
  tools, libclang and LibTorch 2.7.0, and CI now builds, packages, installs
  and probes the Windows app instead of only linting the bridge.

## [1.10.2] - 2026-10-27

### Added

- CI now compiles and Clippy-lints the Windows x64 bridge, including its
  LibTorch Qwen3 backend, and checks the Rust dependencies with `cargo-deny`
  (security advisories, licences, and sources, per `rust/deny.toml`).

### Changed

- `rust/` is a Cargo workspace: the model-free bridge code (WebSocket
  transport, protocol, request and streaming policy) is the
  `open-tts-bridge-core` crate, replacing `bridge-policy-tests` and its
  path includes, with one shared `Cargo.lock` and shared lint settings.
- The bridge no longer compiles the vendored `qwen3-tts-rs` HTTP server and
  its MP3, FLAC, and Opus encoders, which drops 30 crates from the build.
  macOS desktop builds no longer need `automake`, `autoconf`, or `libtool`.
- Rust 1.99.1 (was 1.97.1). WebSocket TCP keepalive now uses `socket2`
  instead of an `unsafe` `setsockopt` call and also applies on Windows.
- CI skips the Linux bridge integration test on pull requests that change no
  bridge inputs, which shortens frontend-only runs from about 7 to about 4
  minutes. The Node 26 leg now runs only Vitest and the web build, and the
  Linux bridge build omits debug info.

### Fixed

- Qwen3 on Apple MLX samples again. Top-k sampling took its cutoff from an
  unsorted list, so it usually kept only the single most likely code: every
  run and every seed produced the same audio, and some passages (such as a PDF
  print header) never reached end-of-speech and failed their whole Reader
  section at the frame limit. The cutoff is now the true k-th largest value.
- Qwen3 reads hard-wrapped imports (PDFs) as whole sentences: a line wrap is
  read as a space and an unpunctuated heading or byline line ends with a full
  stop, so passages no longer end mid-sentence. Source offsets are unchanged.
- The Qwen3 bridge hands each text unit to the model single-spaced with no
  surrounding whitespace, as the reference implementation does. A unit that
  kept its trailing line break could run to the frame limit without ever
  ending, which failed the whole Reader section.
- A new generation that starts within 500 ms of the previous one (Reader
  look-ahead, the next audiobook export section) waits out the rest of the
  cooldown instead of failing with "Too many generation requests".
- Qwen3 Voice Clone streaming primes the vocoder with the end of the
  reference clip, as the reference implementation's decoder does, so each
  passage starts in the cloned voice instead of from a cold decoder.
- With Qwen3 Voice Clone, the Reader's passage count matches the units it
  streams instead of counting whole requests.
- While Qwen3 generates, the Reader keeps word highlighting, click-to-seek,
  and sentence steps word-accurate in passages that have finished generating;
  only the passage still being generated waits for its timing to settle.
- When Qwen fails a passage while its model is ready, the Reader says it
  couldn't read the passage instead of saying Qwen needs setup.
- `.gitattributes` no longer routes the vendored `qwen3-tts-rs` tree through
  Git LFS, so a fresh checkout no longer shows
  `mlx-c/examples/arrays.safetensors` as modified.

## [1.10.1] - 2026-10-27

### Fixed

- Qwen3 on the LibTorch backend (Windows x64 builds) generates speech again.
  Every mode stopped with a `BFloat16 != float` error before any audio, because
  the vendored runtime fed bf16 activations into f32 linear layers. LibTorch
  linear layers now cast their input to the weight's dtype; Apple Silicon (MLX)
  is unchanged.
- The vendored `qwen3-tts` CLI now honours `--seed` on MLX and LibTorch
  instead of printing that it ignores it. The app itself already seeded Qwen3
  requests; this only affects the standalone CLI, which Open TTS does not ship.
- The README credits for the Qwen3 runtime now name `second-state/qwen3_tts_rs`
  by Michael Yuan and the MLX fork by Mario Zechner that Open TTS vendors, and
  link the Qwen3-TTS repository instead of the Qwen organisation.

## [1.10.0] - 2026-10-26

### Added

- One-command install on Apple Silicon Macs:
  `curl -fsSL https://raw.githubusercontent.com/cyanxxy/Local-TTS-studio/main/scripts/install-macos.sh | bash`
  installs the missing build tools, builds the latest release, and puts
  Open TTS in Applications. Running it again updates the app. Node and (when
  needed) Rust are kept in the installer's own folder, and `--check` reports
  what is missing without changing anything.

### Changed

- Updated the application to Electron 45.0, React 19.3, Vite 8.3, Vitest 5.0,
  ESLint 10, Transformers.js 4.3, ONNX Runtime 1.30 (Node) and the matching
  1.31 web build, LiteParse 2.17, Electron Builder 26.18, and the latest
  compatible supporting packages. TypeScript stays on 6.0 until
  `typescript-eslint` supports TypeScript 7.
- Replaced `eslint-plugin-react`, which does not support ESLint 10, with
  `eslint-plugin-react-x`; its `no-missing-key` rule keeps the missing-`key`
  check that `react/jsx-key` provided.
- Updated the native Rust bridge to RTen 0.27 (with its `.rten` model format
  enabled for the pinned NeuCodec encoder) and current compatible crates.
  `tch` stays on 0.20 with LibTorch 2.7 for the Windows Qwen build.

### Fixed

- Errors rethrown while parsing bridge messages, downloading models, importing
  documents and URLs, and generating Audio8 or Qwen speech now keep the
  original error as their `cause`, as ESLint 10's `preserve-caught-error`
  requires.
- Release builds of the Rust bridge on macOS 27 (`npm run build:desktop`,
  `npm run lint:rust`): build scripts and proc macros are no longer stripped,
  because stripping them while targeting macOS 26 produced libraries macOS 27
  refused to load. The packaged bridge binary is unchanged.
- Unsigned local macOS packages (`npm run dist:mac`) now launch on Apple
  Silicon. Flipping the Electron fuses invalidated the app's ad-hoc signature,
  so macOS killed it at startup; electron-builder now re-signs it ad hoc
  (`electronFuses.resetAdHocDarwinSignature`).
- The end-to-end bridge test (`electron/rustLocalBridge.test.ts`) now builds
  with the same environment as the Rust scripts, so it targets macOS 26 and
  compiles MLX's Metal kernels on macOS 27 hosts.

### Removed

- The unused Vercel configuration (`vercel.json`, `.vercelignore`, and its
  `.gitignore` entry). The web build is not deployed anywhere; it still builds
  and runs locally with `npm run dev:web`.

## [1.9.1] - 2026-10-12

### Fixed

- Reader: EPUB chapters, HTML files, and web articles whose source wraps
  paragraphs across lines no longer show and speak those wraps as line breaks.
  Only `<br>` and preformatted text break a line. Re-import a book to pick up
  the fix.
- Local Rust bridge builds on macOS 27: the build, test, and lint scripts now
  target the app's minimum macOS (26.0) as CI does, so MLX's Metal kernels
  compile with the new Xcode and locally built packages still run on macOS 26.
  `npm run doctor:desktop` now checks for Xcode's Metal Toolchain.
- Tests: the Qwen model download tests wait for the download button to be
  enabled before clicking it, so they no longer fail on slow CI runners.

### Changed

- Shortened the README to a one-screen overview with a single, freshly
  captured Reader screenshot. Full feature, model, settings, shortcut, and
  import details moved to `docs/user-guide.md`; setup, scripts, and packaging
  moved to `docs/development.md`.

## [1.9.0] - 2026-10-12

### Added

- Voices (desktop): one searchable library of every engine's voices and your
  own, with previews, favorites, saved presets, one-click use in Studio or the
  Reader, and portable `.voice.zip` import and export.
- Instant voice cloning wizard: record from the microphone or choose a WAV,
  trim it on a waveform, get per-engine quality guidance, type the transcript,
  and save the clone for Qwen3 Base, NeuTTS or Chatterbox. Voice Design lets
  you describe a voice, audition three seeded previews, and save the one you
  like (optionally as a Qwen3 Base clone reference).
- Studio Generation History: finished generations are saved with their text,
  engine, voice, seed and audio, and can be replayed, exported, reused,
  favorited, deleted or cleared, with storage use shown.
- Studio Variations: render three seeded (or speed-varied) takes of the script
  or a passage, listen to each and put the chosen one in the timeline.
- Studio Dialogue mode: write speaker-labelled (`Name: line`) scripts, cast an
  engine and voice per speaker, render turn by turn with cancel and per-line
  regenerate, and export audio with VTT or SRT captions.
- New local engines in Studio and the Reader: Kitten TTS Nano 0.8 (eight
  English voices, Apache-2.0), Paradee-8M (one English voice, Apache-2.0) and
  Piper (eight curated English voices, downloaded per voice on first use), each
  with saved settings. A Piper voice browser groups voices by accent with
  quality filter, download size, progress, licence and attribution, and a
  Credits section in Settings lists model licences (including the CC BY 4.0
  attribution for LibriTTS).
- Chatterbox Turbo (desktop, WebGPU only): zero-shot voice cloning from a
  3-10 second WAV clip with no transcript, inline expression tags such as
  `[laugh]`, `[sigh]` and `[whispering]` (unknown bracketed directions are
  never read aloud), and temperature, top-k, top-p, repetition-penalty and seed
  controls. First use downloads about 0.9 GB; files are pinned to a revision
  and verified by SHA-256. Devices without WebGPU keep their saved choice but
  run the default engine instead.
- Seed controls for Audio8 and Supertonic 3 (and a temperature control for
  Audio8), so a take can be reproduced or varied. Leaving them out gives the
  same audio as before.
- Pronunciation dictionaries: named, toggleable lists of alias and IPA rules
  with case, whole-word and language options, importable and exportable as JSON
  or W3C PLS files and testable against a phrase in the Creator Toolkit. Your
  existing pronunciation lines move into a "Quick rules" dictionary.
- Inline pauses: `<break time="1.5s"/>`, `<break time="500ms"/>` and
  `[pause 1.5s]` (or the Pause button under the script) insert real silences of
  up to 10 seconds on every engine and are never read aloud.
- Optional English text normalization reads numbers, dates, times, currency,
  units, percentages, abbreviations, URLs, emails and Roman numerals as words.
  Normalization, dictionaries and pauses apply the same way on every engine,
  including Qwen3 and Audio8, and Reader highlighting and captions stay aligned
  with the text you wrote.
- Script tools: one-click text cleanup (citations, footnote markers, links,
  emoji, Markdown syntax and PDF artifacts) with a preview of every change and
  undo, and a script preflight showing the spoken text, a passage and pause
  map, and a length estimate for the selected engine.
- Export: FLAC (16- and 24-bit); loudness presets for streaming, podcasts,
  broadcast and ACX audiobooks with a true-peak limiter; silence trimming,
  padding, fades and smoother chunk joins; a loudness report (LUFS, loudness
  range, true peak) with an ACX check after every export; caption styles;
  progress and cancel from the export panel or the player's download button;
  and file names that carry the voice and time.
- Reader audiobook export: one MP3 with chapter markers (ID3 `CHAP`/`CTOC`) or
  a zip of numbered chapter MP3s with a playlist and cover, for a chapter or
  the whole book. Already-rendered parts are reused, progress and cancel are
  shown, and a retry keeps finished chapters.
- Reader prepares the next section in the background while the current one
  plays, so turning to it starts without a pause. A chip shows when it is
  ready; **Prepare the next part** in Reading appearance turns it off.
- Reader: OS media keys and Now Playing (book, chapter, cover, play/pause,
  seek, previous/next section), per-book listening profiles that restore a
  book's engine, voice, language, quality and speed, coloured highlights (five
  colours) that are listed in the Notes tab, Markdown or JSON export of a
  book's notes, highlights and bookmarks, EPUB covers in the library,
  previous/next sentence and paragraph controls (<kbd>Shift</kbd>+arrows), and
  keyboard and screen-reader access to the text (Tab to a paragraph, arrows to
  move, <kbd>Enter</kbd> to listen from it, <kbd>Shift</kbd>+<kbd>Enter</kbd>
  to select it).
- Open TTS remembers each surface's desktop model, Supertonic 2 and 3 voice and
  language, and Qwen3 settings (profile, speaker, language, instructions,
  sampling, seed) across launches. Reference clips are never stored.
- The desktop app keeps a bounded, rotating diagnostics log
  (`userData/logs/main.log`, home directory redacted) recording native runtime
  failures, IPC errors, warm-up failures and renderer or GPU process crashes.
- The desktop app can keep a selected Qwen3 model loaded while it stays
  selected (up to 30 idle minutes instead of one) and tells every window when a
  local model is unloaded.
- Browser models (Kokoro, Supertonic 2 and 3) accept a soft `ABORT` that stops
  a generation without closing the worker or reloading the model. Supertonic 3
  accepts an optional seed.
- Pinned, verified model manifests: `scripts/pin-hf-assets.mjs` and
  `scripts/pin-piper-voices.mjs` generate and `--check` them (network
  maintainer tools, not CI); downloads are verified by size and SHA-256 before
  use and before caching.
- `scripts/benchmark-native-runtimes.cjs` reports Audio8 load time, time to
  first audio and real-time factor with the machine it ran on, and
  `npm run eval:inference` now benchmarks Supertonic 3 (`--model supertonic3`,
  or `--model all`) with cold and warm load times (report schema 4).

### Changed

- The Electron desktop app is now the product focus. The web build keeps
  working but is deprioritized and new work lands desktop first.
- Reader "Listen from here", contents and search jumps start at the exact word
  instead of the start of the generated passage containing it.
- Reading progress is stored as a small separate record (written at most every
  5 seconds while playing, and on pause, hide and quit) instead of rewriting
  the whole book.
- Stopping a browser-model generation no longer reloads the model: the worker
  aborts in place and is replaced only if it stops answering. Leaving Studio or
  the Reader stops only the generation of the engine that page was using.
- A Qwen3 model selected in Studio or the Reader stays resident instead of
  being evicted after a minute of idling, and a generation with missing
  streamed audio fails immediately instead of after five seconds.
- Stopping a local generation stops delivering its audio at once, and a
  generation's audio goes only to the window that asked for it.
- Launching Open TTS while it is already running brings the existing window
  forward instead of starting a second copy.
- Caption exports split long passages into readable cues of at most two
  42-character lines and 7 seconds. MP3 export offers bitrates from 64 kbps and
  caps at 160 kbps below 32 kHz, where MP3 cannot go higher.
- Creator Toolkit disables speed, pause and pronunciation controls the selected
  engine ignores, and says why. Creator settings use a new versioned format.
- The Reader previews section boundaries with each browser engine's own
  chunker, and the Wasm/CPU badge is no longer shown for Paradee and Piper,
  which run on the CPU by design.
- Reader cache signatures are version 2 and hash only the inputs the engine
  reads. Audio cached under the old signature is recognized and re-saved when
  its inputs match; otherwise it regenerates once (the first Reader visit after
  upgrading also misses once for users with dictionary rules or toggles).

### Fixed

- The NeuTTS and Qwen3 setup pages no longer replace a finished generation's
  result message with a late "Received audio chunk" status.

- A Reader, setup page or settings dialog that fails to load or render shows a
  retry card in its place instead of replacing the whole app, so Studio's
  script and audio survive. Failed chunk loads are retried once.
- Going to the Reader no longer discards Studio's unsaved audio; it is back,
  paused where it was, when you return to Studio.
- The Reader's sleep timer actually stops playback and auto-continuation: when
  it ends a chapter, the next section turns into view without playing.
  Reader highlights follow text edits, and switching books mid-edit saves the
  draft into the right book.
- The 0.5x playback speed plays at 0.5x instead of 0.75x. Changing the
  Supertonic 2 language in the Reader no longer caches the old language's audio
  under the new one, and changing Qwen3 settings while another engine is active
  no longer clears that engine's audio.
- Local generations no longer fail with "audio delivery timed out" under heavy
  load: the end of each audio stream travels on the same ordered channel as its
  chunks. Pressing Stop right after a local model crash no longer blocks the
  next generation with "already running", and bridge crashes, timeouts and
  startup failures say how the process exited and show its last output.
- On macOS an idle Rust bridge no longer floods Electron with WebSocket pings
  (about 195,000 a second, a full core on each side).
- Supertonic 3 runs on WebGPU again instead of always falling back to WASM
  (about 7x faster, with first audio in roughly 0.3 s on Apple GPUs), and its
  cold downloads no longer fail when Hugging Face serves compressed assets
  without a `Content-Length`.
- Kokoro no longer silently drops the end of long or number-dense passages that
  exceed its 512-token context; they are split at natural boundaries. Kokoro
  loads time out only when they stop making progress, and abandoned loads no
  longer flash the loading state after the model is ready.
- Pronunciation rules no longer change ordinary words that share letters with
  an acronym ("US" no longer rewrites "us"), respect word boundaries in every
  script, and never rewrite another rule's output. Loudness mastering uses a
  true-peak limiter and hits the target on speech with strong peaks instead of
  ending several LU too quiet. WebVTT captions escape `&`, `<` and `>`.
- Reader imports no longer read quoted paragraphs and list items twice or drop
  EPUB paragraphs written as plain divs; EPUB imports skip embedded media, SVG
  and form-control text and find covers more reliably. Desktop PDF imports drop
  running headers, footers and page numbers while keeping lone numbers,
  per-page headings and the title page. The book's language is applied for
  screen-reader pronunciation and hyphenation.
- The Reader no longer rewrites unchanged cached audio on restore or at every
  gap between streamed chunks.

### Performance

- Qwen3 audio reaches the player one decode batch sooner. The bridge no longer
  holds each streamed chunk back to attach the pause between sentences; it sends
  that pause as its own small message instead (an estimated 160–320 ms off the
  first audio of every request; not yet measured on hardware).
- Audio output starts warming up when you press Generate instead of on the
  first chunk, and the start delay is shorter (an estimated 30–40 ms per
  request, more on the first one of a session).
- Web launches start only the selected browser model's worker, and switching
  between Studio and the Reader no longer reloads a model the other surface
  still uses.
- Speech starts sooner: the first chunk of Kokoro and Supertonic generations is
  capped (140/160 characters) and later chunks ramp up to full size. Supertonic
  3 warms WebGPU up before reporting ready and overlaps downloads with session
  creation. The IndexedDB model cache lists and clears entries without reading
  model bodies.
- Qwen3 setup stops re-hashing gigabytes of weights on every check and profile
  switch (digests are remembered while a file provably has not changed and are
  still compared with the pinned manifest every time), and Qwen3 generations
  and warm-ups reuse a recent model folder check.
- The Audio8 sampler uses bounded top-k selection instead of sorting the whole
  vocabulary for every token, with identical draws for the same seed. Download
  progress for Audio8 and Qwen3 is throttled where it is produced.
- The Rust bridge checks for a cancel between audio chunks without blocking
  (about 1 ms saved per chunk and progress update) and sends each audio chunk
  in a single write. The Electron side of the WebSocket bridge no longer
  re-creates timers for every audio frame and line of native output.
- Exports resample with a precomputed polyphase filter (about 10x faster) and
  stream chunk by chunk with far less memory. Heavy-limiting mastering costs
  about 2 seconds per audio minute.
- Changing a control the Reader's engine ignores no longer discards its cached
  sections, only the reading pane re-renders as the spoken word advances, and
  edits rebase bookmarks, notes and chapters with a single scan.

### Security

- The desktop app grants microphone capture, and only microphone capture, to
  its own pages; video, mixed audio/video, other permissions and other origins
  stay denied. macOS builds declare `NSMicrophoneUsageDescription` and the
  audio-input entitlement.
- Voice packages are inspected before they are read (size, entry count, names,
  compression method, expansion ratio, WAV validity and manifest hashes).

### Maintenance

- One stream assembler (`src/lib/localTtsStream.ts`) now orders, cleans and
  pads local-runtime audio for Studio, the Reader and the setup pages, replacing
  three copies.

- A typed engine registry (`src/models`) drives pickers, labels, routes,
  persistence and Reader cache signatures; every engine implements one
  `EngineRuntime` contract with a synthesize stream, held in one keyed map by an
  engine orchestrator. The browser model loader is an N-engine worker pool, and
  `SynthesisApp` is a shell over a shared session with Studio, Reader and
  setup-page surfaces. All React Compiler lint warnings are cleared.
- Browser workers share one worker kit (`src/workers/kit`) for messaging, run
  lock, progress, backend fallback and chunk emission. One pinned-asset manifest
  format and one `phonemizer` asset path serve all browser models.
- The Electron main process is a small composition root over feature modules
  with one trusted-sender IPC helper and a contract test tying main and preload
  to one channel list. The WebSocket bridge client is split into protocol,
  stream-validator, watchdog, process and connection modules, and a parity test
  holds every limit shared with the Rust bridge to the Rust source.
- A native ONNX model framework (`electron/nativeModels`) covers worker
  hosting, single-flight loads, cancellation, the worker client, the revision
  cache and ONNX Runtime set-up; Audio8 and Qwen3 share one verified-download
  pipeline (HTTPS with a Hugging Face host allow-list, size and digest
  verification, `.partial` promotion, stall detection).
- The Rust bridge's `main.rs` and Qwen3 runtime are split into transport,
  protocol, validation, backend and runtime modules; the model-free transport,
  request validation and streaming policy run in `npm run test:rust:policy`.
- Reader, creator, text, export and caption modules are split into focused
  components, hooks and pure helpers, and the 100% coverage gate now includes
  the text, pronunciation, caption and export modules.

### Known gaps

- `electron/rustLocalBridge.test.ts`, the real bridge end-to-end test, could
  not run on the development machine (no Metal toolchain) since the bridge was
  split into modules and its I/O changed. CI runs it on Linux; run it on an
  Apple Silicon Mac before releasing to exercise the MLX path.
- Media keys and Now Playing, the large audiobook save dialog and the
  microphone permission prompt have only been verified by unit tests, not in a
  signed, packaged build.
- Whisper auto-transcription of clone references is not available yet; type the
  transcript yourself.
- Kitten's WebGPU path is unverified in a real browser (it falls back to WASM
  on failure). Chatterbox Turbo is slower than real time on an Apple GPU and
  untested on low-end GPUs.
- `phonemizer` (the eSpeak NG build Kitten, Paradee and Piper phonemize with)
  is not declared in `package.json`; it is only installed because `kokoro-js`
  depends on it. Declare it before relying on that.
- With normalization on and cleanup off, citation markers such as `[1]` are
  read as "[one]".
- A Piper multi-speaker voice (LibriTTS) is chosen by speaker number, not name.

## [1.8.5] - 2026-10-03

### Fixed

- Reader advances only after a section finishes synthesizing. Interrupted and
  legacy cached audio no longer mark unread text as complete.
- Qwen Reader audio caches distinguish sampling seeds and model directories;
  manually selected model folders survive setup refreshes and profile switches.
- Local runtime shutdown cancels queued worker acquisition, and cache clearing
  waits for downloads and inference to stop before deleting model files.
- Switching NeuTTS models releases the previous native backend before loading
  its replacement.
- Packaged macOS builds retain the standard application and editing menus.
- Long Qwen passages prefer whitespace boundaries instead of cutting words.

### Added

- A lightweight Rust policy test command that runs lifecycle, text splitting,
  and sampling checks without native inference toolchains or model downloads.

## [1.8.4] - 2026-09-25

### Added

- Added Reader page tones (paper, sepia, night) that apply to the reading page
  and player dock under either app theme.
- Added a Reader focus layout that hides the app header and page tabs
  (toolbar button or <kbd>F</kbd>), a sleep timer (15, 30, or 60 minutes, or
  the end of the chapter), and a keyboard shortcut list (<kbd>?</kbd>).
- Added a selection toolbar in the Reader: listen from the selected passage,
  bookmark it, or attach a note.
- Library cards now show the current chapter and an estimated listening time
  left.
- Qwen3-TTS accepts an optional seed. Reusing a seed repeats the same take: the bridge reseeds sampling before every passage, on both MLX and LibTorch.
- Qwen3 voice cloning warns when the reference clip is shorter than 3 seconds. The warning appears when you pick the file and again in the generation result.

### Changed

- Rebuilt the interface on Apple's Liquid Glass guidance. Glass is now
  reserved for the controls layer that floats above content (page tabs, the
  Reader's tool capsules, the player dock, popovers and menus), while the
  script editor, the reading page, and settings cards are solid surfaces.
  Controls on glass use fills instead of a second layer of glass, the accent
  is a translucent tint on the one primary action per view, controls give on
  press instead of lifting on hover, corners are concentric, popovers pop open
  from their button, section labels use title case instead of all caps, and
  Reader text fades under the floating player instead of showing through it.
  The system Reduce Transparency and Increase Contrast settings are honoured.
- Reorganized the Reader toolbar: the Library button sits beside the book
  title on the side its drawer opens from, file and URL import share one
  Import popover, and New document lives in the Library only. On wide windows
  the open Library pushes the page aside instead of covering the text.
- Chapters that open with their own title line show it once, as the heading,
  and a plain one-chapter document no longer repeats its title on the page.
- The player now counts speech chunks as "passages", so they are no longer
  confused with Reader pages and chapter parts.
- Generation status appears only in the player dock, which now reports a
  failed generation instead of returning to "Ready to generate". The error
  banner can be dismissed.
- Reader switches are drawn as toggles, and Library Delete buttons stay
  visible on touch screens.
- Reworked the audio player: Play carries the accent while paused, times read
  `m:ss` (or `h:mm:ss`), playback speed is a picker from 0.5× to 2×, Retake
  has its own icon, and Stop appears only while a generation is running. On
  phones the Reader dock's secondary controls collapse into a "More" menu
  instead of sliding under the transport. Benchmark stats stay in Studio.
- Studio audio can be paused while the rest is still generating, and Space no
  longer toggles playback while another control has keyboard focus.
- Reader auto-follow now leaves the page still while the spoken word stays in
  a comfortable band and glides it back when it leaves, instead of snapping
  the page on every new line. The spoken-passage wash no longer pulses, and the
  word marker is a soft tint with an underline instead of a solid block.
- Kokoro passages no longer merge across line breaks, so headings and
  paragraphs get their own pauses and the Creator comma and paragraph pause
  settings now apply to Kokoro. The Reader's passage preview matches the
  generated passages exactly.
- The sentence splitter understands typographic quotes (“ ” ‘ ’ and « »),
  keeps lowercase dialogue tags with their quote ("“Really?” she asked."), and
  no longer ends a sentence at numbered references such as "No. 5" or
  "Fig. 2".
- Word highlight timing allows for the pause after commas and full stops, so
  the marker no longer runs ahead of the voice after each sentence.
- The Qwen "Max tokens" control is now "Max tokens per passage". It is limited to 64-384, the most the bridge ever generates for one passage, and it defaults to 384. Electron's IPC validation uses the same range.
- VoiceDesign's voice description and CustomVoice's style instruction are now kept separately, so switching profiles no longer carries one into the other.

### Fixed

- Fixed Kokoro failing every browser generation with
  `Invalid language identifier: "en-us"`. Bundling `kokoro-js` left its
  embedded espeak-ng phonemizer with no voices, which also made the WebGPU
  warm-up fail and pushed Kokoro into CPU mode. The worker now loads the
  `kokoro-js` browser build as an unbundled asset.
- Fixed Markdown imports showing and speaking `#`, `**`, link, and code syntax.
  Headings become chapters, and a single leading H1 becomes the title.
- Fixed turning a Reader page reloading the browser speech model even when
  nothing was generating. Stopping playback and editing text after listening
  no longer reload it either.
- Fixed PDF and scanned-image imports splitting sentences at every printed
  line; wrapped lines are rejoined (including hyphenated breaks) while
  headings and list items keep their own lines.
- Fixed Reader listening while the window is hidden or in the background: the
  position, word highlight, saved progress, duration, and auto-advance now
  keep updating instead of freezing until the window is shown again. If the
  system suspends audio output mid-playback, the player resumes it, or shows
  itself paused so Play recovers it, instead of silently stalling.
- Dialect speakers (Dylan, Eric) now use their Beijing and Sichuan dialect tokens when the language is Chinese or Auto, matching upstream Qwen.
- Highlighting stays on the right sentence during long Qwen jobs by re-splitting each request the way Electron and Rust trim it.

### Maintenance

- Enforced the existing coverage thresholds in CI, added Node 26 and isolated
  Linux bridge checks, pinned workflow actions, and configured weekly dependency
  update pull requests.

## [1.8.3] - 2026-09-17

### Fixed

- Masked Qwen reserved codec tokens and premature end-of-speech tokens, corrected
  instruction embeddings, and disabled unsupported 0.6B instruction controls.
- Reject oversized Qwen and NeuTTS reference clips instead of silently truncating
  audio while retaining the full reference transcript.
- Reject incomplete Audio8 output when generation or context budgets run out.
- Forward Supertonic 2 language selections through generation, retakes, and Reader
  caching; render Supertonic 3 pauses as actual silence in generated audio.
- Dispose late Kokoro model loads after timeout and release the underlying model.

- Fixed Qwen3 sentence highlighting drifting on long passages: the renderer
  split text into 400-character units while the Rust bridge used 200, so
  streamed `textUnitIndex` values were mapped onto the wrong sentences.
- Fixed Qwen3 CustomVoice with language `Auto` placing raw codec code 0 in the
  prompt instead of the model's no-think prefix, and made an unknown speaker an
  error instead of a silent fallback to speaker id 0.
- Fixed long Chinese, Japanese, and Korean Qwen3 passages failing with a
  generation-limit error: CJK characters now weigh double toward the text-unit
  budget, so a unit's spoken length fits the per-unit token ceiling.
- Fixed Qwen3 voice cloning running sentences together within one request. It
  now streams through the same unit driver as CustomVoice and VoiceDesign,
  with per-sentence metadata and 0.2-second inter-unit gaps.
- Fixed Qwen3 text units splitting inside numbers such as `3.14`, `1,000`, or
  `10:30`.

### Changed

- The Qwen3 "Max tokens" control is now "Max tokens per section" with a 64 to
  384 range that matches what the bridge actually enforces; the previous 4,096
  ceiling was never reachable. Temperature accepts 0 for greedy decoding, and
  top-k no longer accepts 0.
- The Qwen3 sampler applies its repetition penalty on the device instead of
  copying the logits to the host every frame, and reads the penalty from the
  model's `generation_config.json`.
- Qwen3 warm-up forwards the model repository to the Rust bridge so it can
  reject a repository that does not match the requested mode, and a Stop during
  voice-reference encoding is now observed between its two encoding steps.

## [1.8.2] - 2026-08-12

### Changed

- Refreshed the README with current Electron screenshots for Studio, Reader,
  Qwen3-TTS setup, appearance settings, and keyboard shortcuts.
- Improved the Kokoro and Supertonic voice controls with explicit selection
  state, accessible menu semantics, and predictable Escape-key dismissal.
- Changed Creator Toolkit pause controls to 0.01-second increments so every
  shipped preset value can be represented exactly by its slider.

### Fixed

- Fixed Audio8 generation on Node.js 24 runtimes where ONNX Runtime could
  expose an empty native buffer for cached FP16 tensors and fail with
  `not enough space: expected 524288, got 0`.
- Fixed the Reader model picker closing its parent voice panel before a model
  selection could complete.
- Removed duplicate Reader model-load and URL-import errors while preserving
  the Reader's inline recovery controls.

## [1.8.1] - 2026-08-12

### Added

- Added reproducible `setup:web`, `setup:desktop`, and `doctor:desktop`
  commands. The desktop setup validates the supported host, Rust toolchain, and
  native build prerequisites before compiling anything.
- Added fail-closed signed-package configurations for Apple Silicon macOS and
  Windows x64. Official GitHub releases remain source-only until signing and
  notarization credentials are supplied on the target platform.

### Changed

- Updated the application to Electron 43.4, React 19.2, Vite 8.2, Vitest 4.1,
  TypeScript 6.0, Tailwind CSS 4.3, Electron Builder 26.15, and the latest
  compatible supporting packages. Dependency versions are now exact and the
  npm lockfile was regenerated.
- Pinned Node.js 24.19 and Rust 1.97.1 for local development and CI. npm 11.17
  now enforces an explicit install-script allowlist, and Rust changes run
  formatting, Clippy, tests, packaging checks, and the native probe in CI.
- Updated the native Rust bridge to current compatible HTTP, WebSocket,
  hashing, tokenization, and Xet libraries while retaining the reviewed Qwen
  and LibTorch pins that require platform-specific migration work.
- Updated Electron packaging validation for ESM and target-specific native
  files, including ONNX Runtime, LiteParse, Sharp, and the Rust bridge.

### Fixed

- Migrated Electron, Vite, Vitest, TypeScript, and Rust APIs affected by their
  latest breaking changes, including constructor mocks, dependency optimizer
  options, Node module resolution, console messages, HTTP response bodies, and
  digest encoding.
- Preserved deterministic test behavior across newer Web Audio and WebGPU
  implementations and strengthened package, setup, and vendored-source tests.

## [1.8.0] - 2026-08-05

### Added

- Added Audio8 TTS Preview 0.6B ONNX INT4 as a desktop model in Studio and
  Reader. It runs the pinned INT4 graphs on the CPU through `onnxruntime-node`
  in an Electron worker thread — not through the Rust bridge and not in the
  renderer — and returns 44.1 kHz mono audio. Six pre-registered voices are
  offered: Clara, Iris, Arthur, Mia, Ben, and Sophie.
- First use downloads 572 MiB of Audio8 assets into
  `local-model-cache/audio8/<revision>/` inside the per-user app data
  directory: three inference graphs with their external weights, the tokenizer,
  and the runtime manifest. Each file is checked against an exact byte length
  and an upstream digest before it is loaded, and a voice profile is fetched
  the first time that voice is used. The 395 MiB voice-registration encoder is
  deliberately not downloaded, because Open TTS ships pre-registered voices and
  never registers new ones on the device.
- Audio8's model settings now report the cache path and size and can clear it,
  the way the NeuTTS and Qwen3 setup pages already did for their models. Both
  figures cover every Audio8 revision on disk rather than the current one, so a
  later revision bump cannot leave behind half a gigabyte the app never counts
  and no in-app action can reclaim; superseded revisions are also pruned after
  a load succeeds. Clearing stops the inference worker before unlinking,
  because the graphs stay memory-mapped while it runs and Windows fails such an
  unlink outright instead of deferring it the way POSIX does.

### Changed

- `onnxruntime-node` is now a direct dependency pinned to one exact version,
  with an `overrides` entry that holds every other consumer to it.
  Transformers.js and `kokoro-js` each depend on it as well, and
  Transformers.js imports it from a static top-level import, so the previous
  three resolved copies (677 MB in `node_modules`) could load a second native
  ONNX Runtime into the same worker thread. One shared copy is 259 MB, and
  `vite.onnxRuntimeVersion.test.ts` now fails if the lockfile ever resolves
  more than one version again.
- Desktop packaging now ships only the target platform's ONNX Runtime binaries
  instead of all 258 MB of them: 74 MB on macOS arm64 and 61 MB on Windows x64.

## [1.7.5] - 2026-07-30

### Changed

- Reworked the Reader's chapter navigation into a single running head docked to
  the top of the reading pane. The chapter title, contents shortcut, page turns,
  and progress now live in one row instead of being restated in the toolbar
  subtitle, a floating strip, and the page header. Both page turns sit together
  as one segmented control on the left rather than straddling the title.
- Chapter ordinals ("Chapter 12 of 135") moved off screen into the accessible
  label, where they orient screen-reader users without adding noise to an EPUB
  with a large spine.
- Page-turn buttons now name their destination — "Next chapter: …" when the turn
  crosses a chapter boundary, "Next part of this chapter" when it does not — and
  in-chapter position reads as dots rather than "Part 2 of 3".
- The contents shortcut opens the library straight on the Contents tab, and
  continuation sections open with a quiet "… · continued" marker instead of
  repeating the chapter title at full size.
- The Studio ⇄ Reader switch now moves one measured pill between the tabs and
  cross-fades the page beneath it, instead of the active pill blinking from one
  tab to the other and the page cutting over. The tabs also expose
  `aria-current="page"`.
- Reading highlights inverted their emphasis: the spoken sentence is a colourless
  paper wash and the accent now belongs to the word being spoken, so a long
  sentence no longer paints half the page blue.

- Qwen3 CustomVoice and VoiceDesign now stream audio while a sentence is still
  being generated, instead of waiting for the whole sentence to finish. Audio
  starts after a few code frames rather than a full text unit, which is the
  dominant term in how fast playback feels. Voice cloning already worked this
  way; all three modes now share the same generate/decode path, and the 0.2 s
  gap between sentences is preserved by holding each chunk back by one so it
  can ride on the unit's final chunk.
- Stopping a local Qwen3 generation no longer throws away the loaded model. The
  bridge gained a `cancel` command and checks for it on each streamed chunk, so
  a Stop unwinds the request in place and the process stays warm for the next
  generation instead of being killed and reloaded from scratch. A bridge that
  does not acknowledge within 20 seconds is still killed.
- Desktop LiteParse extraction moved out of Electron's main process into a
  bounded one-shot worker. The main process still owns the file dialog and IPC,
  while completion, failure, cancellation, and the five-minute deadline all
  terminate the parser worker.
- Browser Kokoro and Supertonic workers now leave memory after 15 seconds of
  inactivity, Supertonic 3 loads its ONNX files sequentially instead of holding
  every model download at once, and inactive desktop runtime pages unmount
  instead of retaining every model visited during the session.
- Qwen's larger MLX worker now leaves memory after one idle minute. Cancelling a
  browser or Supertonic 3 generation hard-restarts its worker so an opaque
  WebGPU/WASM inference call cannot continue consuming resources after Stop.
- Streamed playback now extends its semantic timeline incrementally rather than
  rebuilding it for every chunk. Reader cache snapshots avoid redundant PCM
  copies, oversized chapters are not pinned in renderer memory, persistence
  transfers its copy through the preload bridge, and local runtime playback no
  longer rescans all preceding chunks for every arriving frame.

### Fixed

- Fixed Reader article imports failing in Electron with
  `ERR_INVALID_IP_ADDRESS: undefined`. The DNS-pinned request lookup now returns
  Node's required address-array shape when automatic family selection asks for
  every resolved address.
- Fixed Qwen Reader playback moving the active-word marker backward while a
  sentence was still streaming. Sentence highlighting remains live during
  generation, while estimated word timing begins only once that sentence's
  duration is stable.
- Fixed Reader auto-follow tracking only the active sentence. The scroll effect
  now follows word-index changes from the playback clock, so the spoken-word
  accent cannot walk off-screen inside a long wrapping sentence.
- Fixed Stop clearing completed Qwen audio. Cancelling an active generation now
  retains chunks already delivered to the player, while Stop on an idle,
  finished job only stops playback sources.
- Fixed the spoken-word marker being unreadable during playback. The word span
  carries its sentence's classes, and the sentence's breathing animation
  outranks any normal declaration, so the animated wash painted over the
  marker's own fill.
- Fixed stalled or failed WebSocket writes being reported as a clean client
  disconnect. The bridge treated every I/O error that way, so a write that hit
  its 30-second timeout exited with no result frame and the real cause was
  replaced by a generic "closed before returning a result".
- Fixed bridge errors that carry no request id — an unparseable request
  envelope, say — being discarded behind an id-mismatch message instead of
  surfacing what actually went wrong.
- Fixed a connect race that could kill the bridge during startup. Each attempt
  had a one-second slice of the connect budget, and an attempt that expired
  mid-handshake closed a connection the bridge had already accepted; since the
  bridge exits after its one owning connection, every later retry then hit a
  dead port. Attempts now use the whole remaining budget.
- Fixed a streamed audio batch that decodes to no samples aborting a voice-clone
  request with "Qwen3 generated empty audio". A batch shorter than the vocoder's
  lookahead legitimately produces nothing; it is buffered state, not a failure.
- Fixed the per-batch streaming decode writing two diagnostic lines to stdout
  for every chunk. With sentence-level streaming that ran hundreds of times per
  request against the bridge's bounded stdout buffer, whose overflow fails the
  request and kills the resident worker.
- A Qwen3 text unit that generates no audio at all is now reported with the
  section number instead of being silently dropped from the output.

### Security

- The bridge now refuses a WebSocket upgrade carrying an `Origin` header.
  WebSocket connections are exempt from CORS, so any page could attempt a
  loopback connection; the path token already made that useless, but Electron
  never sends `Origin`, so rejecting browser-originated upgrades removes the
  attack class outright.
- WebSocket handshakes moved off the accept loop, capped at 8 concurrent. A peer
  that connected and then went silent previously held the listener for its whole
  handshake deadline, and two such connections could outlast a legitimate
  client's connect budget. The first authenticated upgrade now atomically owns
  the process, closes the listener, and causes any simultaneously completed
  orphan upgrades to be dropped immediately.

### Release

- Bumped the application and lockfile version to `1.7.5`.
- A verified release PR merged to `main` now creates its matching version tag
  and publishes a source-only GitHub Release from the checked-in notes. Unsigned
  desktop installers remain local build outputs and are not published.

## [1.7.4] - 2026-07-29

### Fixed

- Fixed auto-follow silently staying engaged after a manual scroll. A jump that
  landed on an unchanged scroll position left the programmatic-scroll flag armed,
  so the next real user scroll was swallowed and the resume pill never appeared.
- Fixed a parked cross-section scroll offset hijacking a later, unrelated section
  change when the Reader was rendered without a navigation handler.
- Fixed the note pill flashing for a frame on every double-click-to-listen.
- Fixed the reading pane rendering an empty panel with no guidance when a section
  has no text; it now offers an inline way into editing.
- Fixed reading-appearance and voice popovers keeping stale geometry when their
  contents changed height after opening.
- Fixed arrow-key page turns firing from toolbar buttons and repeating while an
  arrow key is held, each repeat forcing a full flush, save, and restore cycle.
- Fixed the spoken-word highlight losing contrast in focus mode, and the spoken
  sentence continuing to pulse while playback is paused.
- Fixed the Reader library drawer behaving as a non-modal dialog: it now traps
  Tab, marks itself modal, and closes on click-away behind a scrim layered above
  the player dock.
- Fixed the Contents, Search, Bookmarks, and Notes tabs rendering a blank panel
  when no document is open.
- Fixed a stale delete confirmation persisting across drawer closes and tab
  changes, and bookmarks in one chapter all sharing an identical label.

### Changed

- Reader library drawer tabs are now a real tablist with `aria-selected`, roving
  focus, and arrow, Home, and End navigation.
- Document search now debounces input and folds the document text once per
  document instead of on every keystroke and every playback progress sample, and
  document title and author edits are debounced instead of writing per keystroke.
- Reader library rows re-render individually rather than as a whole list on each
  playback progress sample, and relative "opened" times refresh while the drawer
  is open.
- Removed the chunk-boundary span splitting from the reading pane. The attribute
  it produced was read by nothing at runtime and cost dozens to hundreds of
  identical spans per section.

## [1.7.3] - 2026-07-26

### Added

- Added a desktop Reader library backed by Electron's bundled `node:sqlite`
  engine. A dedicated worker owns the database, with WAL journaling,
  transactional schema initialization, stale-write protection, indexed LRU
  pruning, and bounded chunk streaming for generated PCM.
- Added a first-launch migration that copies documents and the active selection
  from the earlier desktop IndexedDB library without deleting the legacy copy.
- Added full-text Reader search with source-offset-safe Unicode matching, plus
  focused tests for the five-tab library drawer, keyboard focus, and search
  behavior.
- Added main-process, preload, worker, database, IPC, cache-size, desktop
  library, model-option, and sidebar coverage, along with a dedicated Electron
  test TypeScript configuration and a top-level `typecheck` command.
- Added local-persistence documentation covering storage backends, the SQLite
  schema, shutdown behavior, cache limits, and backups.

### Changed

- Reader writes now use monotonic timestamps, track in-flight persistence, and
  flush debounced edits on page teardown or a bounded Electron quit request.
  Expected shutdown rejections are ignored while real worker failures remain
  visible.
- Qwen3 CustomVoice now sends explicit Aiden/English defaults through renderer,
  IPC, and Rust, labels speakers with their native languages, and orders the
  English-native choices first.
- Increased the Qwen3 generation budget from 1,536 to 8,192 tokens across the
  UI, bridge, CLI, worker, and vendored runtime. Budget exhaustion without an
  end-of-speech token is now reported as an error instead of returning
  truncated audio as a successful generation.
- Moved cache-directory sizing into a bounded-concurrency module so large model
  caches do not overwhelm Electron's main process.
- Expanded and reorganized the README and architecture/runtime documentation to
  describe browser and desktop capabilities, storage, model behavior, build
  scripts, and release limitations more clearly.

### Release

- Bumped the application and lockfile version to `1.7.3`.
- Added checked-in release notes support to the desktop release workflow so a
  tagged build can publish the full curated notes instead of only generated
  commit summaries.

[1.13.0]: https://github.com/cyanxxy/Local-TTS-studio/releases/tag/v1.13.0
[1.8.0]: https://github.com/cyanxxy/Local-TTS-studio/releases/tag/v1.8.0
[1.7.5]: https://github.com/cyanxxy/Local-TTS-studio/releases/tag/v1.7.5
[1.7.4]: https://github.com/cyanxxy/Local-TTS-studio/releases/tag/v1.7.4
[1.7.3]: https://github.com/cyanxxy/Local-TTS-studio/releases/tag/v1.7.3
