# Universal Data Forge

Development branch — technical checkpoints only. No stable release.

UFD is an open-source, local-first studio for specialized AI. The V1 goal covers collection, organization, annotation, preparation, training through external engines and independent evaluation. MycoMap is the first use case. The studio will also let users design independent benchmarks for local and proprietary models without a required paid API. Local CPU training and final evaluation are available for the first PNG classifier. The Comparison view runs and compares deterministic benchmarks for this classifier. Additional AI connections and benchmark domains are planned.

See the [target architecture](docs/architecture.md), [AI connectors and Benchmark Engine](docs/ai-connectors-and-benchmarks.md), [delivery roadmap](docs/roadmap.md) and [repository instructions](AGENTS.md).

## Available today

The web app searches GBIF for photographs using French and English common names, scientific binomials and scientific synonyms. The original six MycoMap fungi remain available as a sample. Community identifications remain unverified, and ambiguous or conflicting photo licenses stay pending.

## Wikimedia Commons and Openverse

On Home, choose Images and select Wikimedia Commons or Openverse. Enter keywords such as "lighthouse". The selected public service receives the query. Preview and download requests reach the original image host. No API key is required. This increment supports raster images only. Openverse uses one anonymous page of up to 20 items. Commons fetches up to 50 candidates in batches of five. Filters, duplicate removal and rights checks can reduce the result count. A partial-results warning means a later batch failed.

Only CC0, CC BY or CC BY-SA records with matching license evidence qualify. Regional or ambiguous terms, missing attribution for BY licenses and reported Commons restrictions stay pending. Check each original source page before reuse. UFD records the source, creator and license with the acquisition. Previews are capped at 10 MB and downloads at 20 MiB. A failed preview does not grant rights.

## GitHub source files

Choose Source code and GitHub on Home. Enter a public repository as owner/repository, such as sindresorhus/p-limit, or search repository keywords. Keyword searches inspect up to three repositories. UFD lists supported files at the repository root and directly inside src/, with a 256 KiB limit per file. The search does not require an account. GitHub may limit anonymous requests.

Review the file and the repository license at the selected commit before collection. UFD accepts MIT, ISC, BSD-2-Clause, BSD-3-Clause and Apache-2.0 declarations and rejects contradictory SPDX declarations in the downloaded file. Downloaded UTF-8 source stays on disk and is never executed. The manifest records the repository page, license link, revision, blob ID and file hash.

## Local files and folders

On Home, choose a data type and the Local source. Select a dataset folder, filter by format, pick files or a folder and review the list. Confirm private-use permission and import. The folder picker depends on browser support. A batch accepts up to 500 compatible files of the selected type. Search by filename, extension and dataset. Use Datasets to reopen imported files or export the manifest. File search stays local and is separate from GBIF search history.

Supported inputs include raster images, MP4/WebM video, WAV/FLAC/MP3 audio, UTF-8 text and code, PDF, opaque generic files, OBJ/GLB meshes, JSON/JSONL/CSV/TSV, GeoJSON FeatureCollections and GGUF/Safetensors artifacts. The UI shows size limits. Checks cover extensions and selected signatures or structure, not full decoding or safety certification. Imports never execute code, archives or models. Treat downloaded files as untrusted. Model storage does not provide inference or training.

Private objects are copied into data/.ufd-objects once per SHA-256 digest. Dataset manifests retain the basename, type, metadata, size, rights declaration and digest. No external license is inferred. Folder hierarchy is not reproduced. Back up the entire data directory, including the hidden object store. Review manifests before sharing because filenames can be sensitive. See the [functional inventory](docs/functional-inventory.md).

## Local web application

Run `node src/web-app.mjs` and open http://127.0.0.1:4173/ (or set PORT). Use one server per data directory. Try "Vulpes vulpes" or "photos de Quercus robur". Searches accept up to 50 results and inspect up to five occurrence pages per species. A blank query uses the mushroom sample. Typed searches use the GBIF Backbone Taxonomy dynamically. Try "Bolet de Satan", "Bolet satan", "Boletus satanas" or "Rubroboletus satanas". When GBIF suggests several species or a spelling correction, choose the intended species before loading photographs. Coverage depends on GBIF labels and language tags.

- Home searches and selects eligible images. Collection tracks server-session jobs and shows per-image outcomes. Stop requests take effect between files. Completed files and prior manifest entries are retained. Run the search again to review current rights before restarting a collection.
- The current Connectors view manages data sources only. It enables or disables each implemented provider and can test storage or remote access without replacing reviewed results. The GBIF result only confirms that lookup, not availability of third-party image hosts. The registry in `src/connectors/registry.mjs` associates each source with a search adapter and a client for search, rights assessment and guarded media requests. iNaturalist is unavailable.
- Settings saves defaults. Theme and language changes in the header persist independently. History retains up to 100 successful queries locally with their filters. Disable recording in Settings to omit future queries from this list. Previous entries remain until individually removed. Session jobs and acquisition manifests still record operational details. Replaying a query requests current results and clears the previous selection.
- Datasets map names to local collection folders under `data/`. The first download creates the folder. Exporting a manifest includes provenance and local paths. Renaming a dataset changes its label only. Assign datasets to projects in the Datasets view.
- Preferences, project metadata, dataset associations and history live in `data/ufd-workspace.json`. Each collection retains its existing manifest. Job progress and reviewed selections expire on server restart.

Run `node --test` for the whole suite, including the web application and workspace API.

Run the targeted tests with:

```sh
node --test --test-isolation=none test/photo-record.test.mjs test/pipeline.test.mjs test/download.test.mjs test/personal-import.test.mjs
```

Preview up to 50 records without downloading images:

```sh
node demo/gbif-sample.mjs --limit 50
```

Download eligible images only:

```sh
node demo/gbif-sample.mjs --download --limit 50
```

The demo writes images and its manifest under `data/`, which is ignored by Git. It does not train models or require a paid API key.

## Local image training

In Datasets, assign verified classes to PNG images and lock a split with training and validation examples for each class. Open Training, choose the dataset and classes, set epochs, batch size, learning rate and seed, then start the CPU run. The page shows measured validation loss and accuracy, progress, logs, and downloadable checkpoints and model weights. A cancelled or interrupted run can resume its latest completed epoch. The final test partition stays sealed. See the [functional inventory](docs/functional-inventory.md) for the supported image and resource limits.

With an operator-approved SSH profile, Training can also dispatch the CPU PNG classifier to a private server. The [compute provider guide](docs/compute-providers.md) covers setup, consent, reconnection and cleanup.

## AI Connections

Open AI Connections and test an existing local Ollama daemon. The view lists installed model revisions and reports the capabilities Ollama declares. For a prompt trial, select a compatible model and authorize the local request. Ollama must report that its cloud features are disabled. Settings and trial metadata stay local. See the [connector contract](docs/ai-connectors-and-benchmarks.md#ai-connector-manager-v1).

## Local LoRA training

Training offers a CPU Transformers and PEFT LoRA adapter after its local runtime probe succeeds. Choose a licensed, registered GPT-2 base and a locked text dataset, then fit, resume, export and preview the adapter. The [language training guide](docs/language-training.md) covers supported data, setup and a reproducible small demo.

## Blind evaluation

For image classification, open Blind evaluation and select a completed UFD CPU model and its locked dataset. The test requires human-verified classes supported by that model. UFD keeps the reference key in the trusted evaluator and sends only downsampled pixels and neutral IDs to the restricted inference process. The history displays aggregate classification metrics and groups comparable runs by protocol fingerprint. The test is never used for training or automatic tuning.

LoRA adapters can use the [restricted language evaluation](docs/language-blind-evaluation.md) on compatible locked JSONL cases. The protocol is enabled only after a CPU and isolation probe passes.

## Benchmark comparison

In Comparison, choose the image-classification protocol, a locked dataset and at least two trained CPU models with different artifact hashes. Benchmarks run candidates serially through Blind Evaluation. Use the history to select equivalent results, inspect accuracy, class metrics, confusion, latency and observed resources, and export aggregate JSON or CSV. Repeated consultation of the final test can indirectly influence model selection. Use a separate development set for tuning.

## PyTorch vision adapter

Choose **Local CPU** in the Compute resource field and set a maximum duration per attempt. Training history records the resource and any budget stop. See the [compute provider contract](docs/compute-providers.md) for available resources and the planned private-server and external-provider interfaces.

Configure an approved local Python environment with PyTorch, torchvision, Pillow and Safetensors. UFD uses the Python on the system path or the absolute interpreter path in UFD_TRAINING_PYTHON. Training lists PyTorch ResNet-18 only after a native torchvision operation succeeds. The runtime can probe CUDA, and the Compute Manager currently enables CPU execution. Choose ResNet-18 and confirm the pinned Safetensors download in Training. The classifier fits a head on frozen ImageNet features and exports the head with its base revision and SHA-256, so preserve the matching base cache for offline use.

Blind evaluation requires a separate CPU Python environment with PyTorch, torchvision and Safetensors inside Bubblewrap. On Windows, set UFD_VISION_BLIND_ENV to the absolute, canonical WSL virtual environment path and optionally set UFD_VISION_BLIND_DISTRO to the distro name (Ubuntu by default). On Linux, UFD uses /usr/bin/bwrap. The sandbox capability and local Pillow preprocessing are checked before the ResNet-18 protocol is offered. Without them you can replay validation, while the final test remains sealed. Blind evaluation and benchmarking use a separate ResNet-18 protocol and never compare its results to the V1 linear classifier as equivalent.

## Photographic scale run

The Training view estimates duration, RAM and scratch storage for the selected dataset and settings. These figures are planning estimates. The 160-pixel ResNet-18 profile is the default. The explicit 32-pixel CPU profile has a different evaluation identity and can reduce both time and image detail. Horizontal flips and inverse-frequency loss weights apply only to training. A configured abstention target selects an operating point only from validation scores, when there is enough evidence. A selected cutoff defines a separate blind evaluation protocol and does not calibrate softmax as a probability of correctness.

The reproducible scale fixture uses [TensorFlow Flowers](https://www.tensorflow.org/tutorials/load_data/images) with CC BY 2.0 attributions. After obtaining the official archive and the independently approved pretrained Safetensors, run the two commands below with a new data directory on the same volume as the base file. Set UFD_TRAINING_PYTHON to a compatible interpreter first. The runner uses CPU, one epoch, a 32-pixel input, a wall budget of 15 minutes and a peak worker-RAM target of 1.25 GiB. It leaves the final partition sealed and the local UI available after success.

```text
python -I -B demo/vision-scale-prepare.py FLOWER_ARCHIVE NEW_DATA_DIR PINNED_BASE_FILE
node demo/vision-scale.mjs NEW_DATA_DIR 4201
```
