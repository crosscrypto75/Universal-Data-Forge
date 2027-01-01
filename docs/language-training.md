# Local language training

Training Engine V3 adds the Transformers and PEFT LoRA adapter for small GPT-2 causal models. It uses the Compute Manager local CPU slot and the same locked dataset reader, run history, checkpoint integrity and cancellation as the vision engines. UFD lists it only after the explicitly configured Python has successfully executed a Transformer forward and backward pass with LoRA. This is a bounded first adapter. QLoRA, TRL, Unsloth and GPU language training are unavailable.

## Configure an approved base

Point `UFD_LANGUAGE_PYTHON` at an absolute Python executable with compatible PyTorch, Transformers, PEFT, Safetensors and Tokenizers. The tested versions were PyTorch 2.16.0+cpu, Transformers 4.57.6 and PEFT 0.18.1. Keep the existing `UFD_TRAINING_PYTHON` for vision.

Use `<data directory>/.ufd-language-bases/` or an absolute directory configured by the operator as `UFD_LANGUAGE_MODELS_DIR`. Create a folder named with a stable lowercase identifier for each locally approved base. It needs `config.json`, `tokenizer.json`, `model.safetensors` and a `ufd-model.json` with `revision`, declared `license` and a `sha256` object keyed by the three file names. The manifest can also carry a `reference` to an exact Hugging Face commit. The reference records provenance and does not authorize a fetch. The adapter checks the supplied fingerprints again at execution and only loads known numeric tensors with the built-in GPT-2 architecture. It accepts up to six million parameters and 24 MiB of base tensors. It has no path that loads pickle, remote code, arbitrary architectures or repository scripts.

The base list reports revision, fingerprints, declared license, formats, CPU support, estimated RAM and observed disk size. The worker starts in a separate, offline-configured Python environment and uses a single CPU thread. The estimated RAM is not a peak measurement. Run admission checks sufficient free host RAM and reserves storage for checkpoints.

## Prepare and train

- Use Datasets to import and lock a version with permitted training, validation and final-test groups. The engine uses only training and validation files. Existing rights checks, content verification, digest/group separation and ordinary final-test access restrictions still apply.
- Plain text and code become causal-language input. Supported JSON and JSONL records contain `text`, `code`, instruction/response pairs, question/answer pairs, prompt/completion pairs, or `messages` with system, user and assistant turns. An instruction may have a supplemental `input`. For structured pairs and conversations, prompt tokens are masked from the loss. Only assistant-side response tokens supervise the example. Training never executes the text or code.
- In Training, choose Transformers · PEFT LoRA, a base, the locked dataset and local CPU. Set epochs, learning rate, batch size, gradient accumulation, context, LoRA rank, alpha, dropout, target modules and the time limit. The initial CPU path accepts up to 256 files of 64 KiB and 2,048 token windows. It processes windows up to 128 tokens. It supports GPT-2 projection targets `c_attn`, `c_proj` and `c_fc`.
- Resume reads the latest verified Safetensors checkpoint after checking the locked dataset, base fingerprints and runtime. The optimizer is deterministic SGD without momentum. A cancelled in-progress epoch is repeated from the latest completed epoch. Export `adapter_model.safetensors` and `adapter_config.json`, and preserve the recorded base separately. Preview accepts a short manually entered prompt and produces at most eight greedy tokens after reloading the adapter. It does not read a dataset.

The dashboard reports validation loss and next-token accuracy. At the last epoch, up to 16 validation question/answer cases also use exact matching on a fixed eight-token generation. The model receives the question only for this check. The reference is used by the scorer. The final test remains sealed. The text exact-match entry in Benchmark Engine is unavailable until a compatible restricted text runner and private reference integration are validated.

## Reproduce without downloading weights

Use the approved Python above to run `demo/language-fixture.py NEW_DATA_DIR`. It pretrains a tiny GPT-2 on synthetic text created for the demo, separate from the specialization fixture. Set `UFD_LANGUAGE_PYTHON` and run `node demo/language-v3.mjs NEW_DATA_DIR 4204` once in the prepared directory. The demo exercises import, lock, CPU training, cancellation, restart, resume, verified export and restart-to-preview. It intentionally modifies and restores only its disposable final-test fixture to verify that training does not read it. No demo weights, datasets or run outputs are part of the repository.
