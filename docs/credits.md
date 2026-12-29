# Credits

Open TTS is a shell around other people's research. The models and runtimes are theirs:

| Project | Role in Open TTS |
|---|---|
| [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) by hexgrad | Default model, via the [`onnx-community`](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) export and [`kokoro-js`](https://github.com/hexgrad/kokoro) |
| [Supertonic](https://huggingface.co/Supertone) by Supertone | Supertonic 3 and the Supertonic 2 benchmark |
| [Kitten TTS 2](https://huggingface.co/KittenML/kitten-tts-2-nano) (Pico, Nano, Mini) by KittenML | Small English models (Apache-2.0) |
| [Paradee-8M](https://huggingface.co/sahilmahendrakar/Paradee-8M-v1.0) by Sahil Mahendrakar | 9 MB voice distilled from Kokoro `af_heart` (Apache-2.0) |
| [Piper](https://github.com/rhasspy/piper) voices by rhasspy | English voices from [`rhasspy/piper-voices`](https://huggingface.co/rhasspy/piper-voices) (MIT); LibriVox and LJ Speech datasets are public domain, and **LibriTTS** by Zen et al. ([OpenSLR 60](https://www.openslr.org/60/)) is [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [Chatterbox Turbo](https://huggingface.co/ResembleAI/chatterbox-turbo-ONNX) by Resemble AI | Zero-shot cloning with expression tags (MIT) |
| [Audio8 TTS](https://huggingface.co/Edge0/Audio8-TTS-Preview-0.6B-ONNX-INT4) by Audio8 (Edge0) | Native ONNX INT4 model, runtime adapted from Audio8's Apache-2.0 reference |
| [NeuTTS](https://github.com/neuphonic/neutts-air) by Neuphonic | Nano and Air voices via the `neutts` Rust crate |
| [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS) by the Qwen team | Desktop voice model (Apache-2.0), with [`mlx-community`](https://huggingface.co/mlx-community) 6-bit conversions on Apple Silicon |
| [`qwen3-tts-rs`](https://github.com/second-state/qwen3_tts_rs) by Michael Yuan (Second State) · [MLX fork](https://github.com/badlogic/qwen3_tts_rs) by Mario Zechner | Rust implementation of Qwen3-TTS and its MLX backend. Open TTS vendors Mario's fork, which adds the quantized MLX layers the 6-bit models need, and patches it ([notes](../rust/vendor/qwen3-tts-rs/OPEN_TTS_VENDOR.md)) |
| [eSpeak NG](https://github.com/espeak-ng/espeak-ng) | Phonemizer (GPL-3.0-or-later) for Kokoro, Kitten, Paradee, and Piper in the browser (through the `phonemizer` build), and for NeuTTS in the native bridge (through the `espeak-ng` crate) |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) (GGML) | Native NeuTTS runtime, through the `llama-cpp-4` crate (MIT) |
| [ONNX Runtime](https://onnxruntime.ai) · [Transformers.js](https://github.com/huggingface/transformers.js) | Browser and Node model execution |
| [MLX](https://github.com/ml-explore/mlx) · [LibTorch](https://pytorch.org) | Native tensor backends for Qwen3-TTS |
| [LiteParse](https://www.llamaindex.ai/liteparse) by LlamaIndex | PDF, Office, and image extraction |
| [LAME](https://lame.sourceforge.io) via [`@breezystack/lamejs`](https://github.com/shijinyu/lamejs) | MP3 encoding for exports and audiobooks (LGPL-3.0) |

Model weights download from their upstream hosts at pinned revisions and are not redistributed here. Each model has its own licence; check it before reusing the model elsewhere.
