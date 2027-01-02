# UFD functional inventory

Initial inspection at 89bcb41. Status is per operation. A passing simulated DOM test does not verify a native browser dialog. The visual review remains open.

| Area and controls | Status at inspection | Evidence or gap |
| --- | --- | --- |
| Home, route links, limit, search, individual and bulk selection | Functional and tested | Seven-view DOM run, GBIF fox and mushroom queries, HTTP tests |
| GBIF names and disambiguation | Functional and tested | Live species choice and download, test/taxonomy.test.mjs |
| Collection, review, progress, stop | Functional and tested | Verified file hash, API stop between records in test/collection-controls.test.mjs |
| Queue removal before dispatch, refresh and replay buttons | Implemented, unverified | No recorded interactive run for these specific buttons |
| Data connectors | Partial | GBIF test and enable switch verified. Other sources unavailable |
| Non-image type controls | Not implemented | Disabled placeholders |
| Project creation, rename, dataset assignment, manifest export | Functional and tested via API | test/workspace.test.mjs. Browser forms still need verification |
| Dataset browser, private import and native organization | Partial | Folder labels and manifests only. Personal photo helper has no web path |
| History and settings | Partial | Persistence, opt-out, removal and language tested. Full browser replay still pending |
| Sidebar toggle, light and dark themes | Implemented, unverified visually | Script tests cover theme state |
| Annotation, AI connectors, model manager, training | Not implemented | No execution or connection path |
| Blind evaluation, benchmark, comparison, training exports | Not implemented | Architecture only. Manifest download is a separate operation |
| Club UFD | Not implemented | Deferred |

## Collection boundary for this increment

A type descriptor declares ID, labels, accepted extensions and inspection routine. Providers declare supported types and operations. GBIF stays responsible for reviewed eligible image URLs. Local input accepts user-selected bytes only, with explicit authorization for private use. The browser never supplies a server filesystem path. Store bytes under a digest in the private data directory, reference them from dataset manifests and serialize manifest writes with the existing collection queue. Local authorization does not imply a public license. Never execute, render inline, unpack or train on an imported object. Search metadata by dataset, type, format and filename. Serve only verified attachments.

Later batches can add sources independently. Candidate families are iNaturalist for observations, Wikimedia Commons and Openverse for media, GitHub and GitLab for code, Hugging Face for datasets and model artifacts, Zenodo for scientific data, arXiv for papers, OpenStreetMap for geography and licensed 3D catalogs. URL and custom providers must declare permissions, rate limits, rights and network boundaries before activation. AI inference and training connections remain separate.

## Local collection delivery

| Operation | Current status | Evidence |
| --- | --- | --- |
| Eleven data type choices, provider filtering, format selector | Functional and tested | Simulated DOM against the running server, with GBIF limited to images and Local accepting all declared types |
| Select files or a directory through the operating system | Implemented, unverified | Native browser control unavailable. Directory picker is disabled where unsupported |
| Review selection, confirm rights, import, see progress, search and download | Functional and tested | Simulated DOM with two JSON files and one incompatible text file. Real HTTP uploads, disk writes, name filter and exact downloaded bytes verified |
| Datasets, Collection and Connectors integration | Functional and tested | Same DOM scenario reopened a local dataset, checked the batch summary and probed local storage |
| Persistence, deduplication, attachment integrity, disabled source, mixed manifests | Functional and tested | test/local-collection.test.mjs recreates the server and checks file corruption, domain validation and preservation of previous entries |
| Format inspection | Partial | Small fixtures cover all eleven branches. Binary checks cover signatures or headers only. No full media decoding, model evaluation, compatibility claim or large-file stress test |
| Stop local import after current item | Implemented, unverified | Separate from tested GBIF stop. Session progress is transient. Committed files survive restart |
| GBIF after integration | Functional and tested | Live query for bolet returned 12 choices. Bolet de Satan resolved to Rubroboletus satanas and two CC BY results. JPEG preview returned 2,269,982 bytes |
| Other remote sources and AI operations | Not implemented | Deferred. Storage of model files is independent of model registration and execution |

## Remote image delivery

Wikimedia Commons and Openverse now support image queries, source toggles, connection checks, licensing, previews, selection, downloads and provenance. Local and GBIF keep their existing roles. Audio and video remain local imports only. The results below supersede the earlier remote source inventory.

A simulated DOM against the live Node server searched both public services for lighthouse, selected a result, loaded the preview and verified the downloaded SHA-256 against the acquisition. Commons returned a CC BY-SA 4.0 image of 8,770,678 bytes. Openverse returned a CC BY 2.0 image of 163,216 bytes. Native visual review remains open. See test/media.test.mjs for provider errors, rights conflicts and disabled-source behavior.

## GitHub source code

| Operation | Status | Evidence |
| --- | --- | --- |
| Connection check, Code selector routing, public repository lookup | Verified via HTTP API | Live connection check and lookup of sindresorhus/p-limit. GitHub advertises Code only. Browser interaction remains unverified. |
| License review, selection and disk download | Verified via HTTP API | Selected benchmark.js under MIT. Verified 7,741 bytes on disk, SHA-256 ff4678a088f186a55d63ab51f14f02408f5f26480e5493f02385d38b55586647 and the repository revision in the acquisition manifest. |
| Repository keyword search | Implemented | Inspects up to three public repositories and supported files at their root or directly inside src/. |

## Hugging Face

| Operation | Status | Evidence |
| --- | --- | --- |
| Public connection check and repository lookup | Verified via HTTP API | Live model and dataset queries. Safetensors, CSV and SPDX license filters used in the live request. Keyword and license filtering also located public Apache-2.0 model artifacts. Task and architecture filters await individual live verification. |
| Model reference and restart | Verified via HTTP API | Referenced hf-internal-testing/tiny-random-bert at the returned revision. The service refused to download its weights because the license was unknown. Reference survived restart. |
| Select, download and register dataset | Verified via HTTP API | Acquired fka/awesome-chatgpt-prompts/prompts.csv under CC0. Verified all 12,473,638 bytes and upstream SHA-256 after restart, along with acquisition revision and dataset membership. |
| Model download and registration | Verified via HTTP API | Collected llamafactory/tiny-random-Llama-3-lora/adapter_model.safetensors under Apache-2.0. Verified 27,024 bytes, SHA-256 3d847e8176895188580205290135a2b4a013afdadb091a7e5ccf1b08845ee68d and model manager entry after restart. |
| Private access and large download confirmation | Implemented | Private repositories require a scoped read token in UFD_HF_TOKEN. Request tests verify that the token is stripped before CDN access. Private collection, large downloads and native browser interaction remain unverified. |

Model compatibility is inferred conservatively. GGUF is listed for inference, other artifacts and repository references have unknown compatibility. UFD does not assert trainability from tags or file extensions alone. No model or dataset code is executed. The catalog currently lists at most five matching repositories and review is bounded by the result limit. The existing data root and destination subfolder are used for downloads. Confirmation is required at 100 MiB for the whole selection.

## Zenodo

Search by keywords or Zenodo DOI. Available in Documents, Structured data, Text, Source code, Files, Geography and 3D models. Published open files are checked against their declared license, byte count and source checksum. UFD computes SHA-256 and stores DOI, authors, publication date, version and source URL with each acquisition. Archives are stored as opaque files. The preview and download controls do not unpack or execute them.

Verified via the running server and a restart. Collected iris.csv (4,177 bytes, CC BY 4.0), arquivo.pdf (214,015 bytes, CC BY 4.0), and a ZIP deposit (253,440 bytes, MIT). The files matched their published checksums and locally recorded SHA-256 after restart. The browser interface and the remaining extensions await individual live verification.

## Remote audio and video

The Audio selector offers Wikimedia Commons and Openverse. Video offers Wikimedia Commons. Commons also accepts an exact File: title when searching audio or video. Inline players request media through the existing reviewed preview endpoint with range support. A preview is capped at 10 MB and a download at 20 MiB. Supported formats are WAV, FLAC, MP3, Ogg audio and Opus for audio, and WebM, MP4 and Ogg Theora for video, subject to the format exposed by the source and browser playback support.

Verified through the running server. A request for the first 64 bytes of each preview returned HTTP 206 with the expected MIME type. Collected Commons Thunder Sound.flac (7,015,683 bytes, CC BY-SA 4.0), Commons Bounce-ball.webm (39,243 bytes, CC BY-SA 4.0) and Openverse Thunder (143,493 bytes, CC BY 3.0). Confirmed each file SHA-256 and preserved attribution after restarting the server. Commons video keyword search returned a temporary upstream overload, so the video test used the exact file title. Native browser playback remains unverified.

## Dataset Engine V1 membership

Open a dataset to list its effective membership across sources. Filter by type, format, license, source and acquisition status. Select one or more entries to attach, move or remove. The dataset manifest export lists verified digests, rights, and provenance without absolute storage paths. The older acquisition manifest remains a separate record of original collection activity.

Verified through the running server with a private text import and a realistic downloaded CSV fixture. Membership operations survived restart, neither attach nor move created another byte copy, and removal preserved references in other datasets. A corrupted file failed download verification. Cross-origin mutations and unknown destinations were refused. Native browser interaction remains unverified.

## Dataset Engine V1 annotations and partitions

| Operation | Status | Evidence |
| --- | --- | --- |
| Image, text and code annotations | Verified | HTTP fixtures cover image class and identification, text category and metadata, and code language and task. Author, human review status and immutable revisions survive restart. Stale writes and invalid fields are rejected. A simulated DOM saved an annotation through the serving app. |
| Split preparation | Verified | HTTP tests cover automatic, manual and mixed allocation. Seed, ratios and dataset revision reproduce the split. Repeated hashes, normalized text variants, supported small PNG variants, source observations and user groups are grouped before allocation. Conflicting reservations fail. Actual shares can differ from requested shares. |
| Final test lock and local train/validation manifests | Verified | HTTP and simulated DOM tests reject stale and duplicate lock requests. Training export excludes the final test. The blind index survived restart and exposes only opaque IDs. The server holds verified human references in a private map. The dataset engine itself materializes no inputs. Final inference is covered by Blind Evaluation V1 below. |

The split planner supports up to 1,000 acquired files per version. Private-use material requires explicit local-use confirmation. Pending rights, rejected annotations and model weights are excluded. Automatic similarity checks are bounded to UTF-8 text/code up to 64 KiB and supported non-interlaced 8-bit PNGs up to 2 MiB and 1,048,576 pixels. Review other formats and visually close variants manually and assign shared groups before locking. Native browser and isolated evaluation execution remain unverified or unavailable, respectively.

## Training Engine V1

| Operation | Status | Evidence |
| --- | --- | --- |
| Engine and resource discovery | Verified via running API | Reports CPU, available threads and system RAM, Windows GPU names when available, and package versions from the detected Python. PyTorch, Transformers and PEFT are reported as installed, absent or unverified. They have no runnable UFD training adapter in V1. |
| CPU image training and validation | Verified via HTTP and simulated DOM | Trained a linear softmax classifier from scratch on four synthetic PNGs across two classes. A 12-epoch UI run calculated validation loss 0.056069 and accuracy 2/2 on two synthetic images. Final weights were downloadable as JSON with SHA-256 cde8552b8c8ef64e0d75086530d8a92522ed3a4e3ac0beb74f7188b62d11630c. The fixture is a workflow check, not a measurement of suitability for MycoMap. |
| Progress, cancellation, checkpoints and restart | Verified via HTTP | Cancelled a real run after a completed epoch, restarted the server and resumed the existing checkpoint. The resumed artifact digest matched an uninterrupted run with the same settings. History and metrics survived restart. |
| Final test isolation | Verified via HTTP | Corrupting held-out fixture files after locking did not affect training or validation. Test classes and file paths were absent from the engine selection and model artifact. No final evaluation ran. |

The CPU adapter accepts non-interlaced 8-bit PNG images with verified, frozen class annotations in both training and validation. Images must be at least 12×12 pixels, at most 1,048,576 pixels and no more than 2 MiB each. It uses one local worker and bounded memory, epochs and estimated arithmetic work. No pretrained weights are downloaded. Native browser controls and compatibility with other training engines are not yet verified.

## Blind Evaluation V1

| Operation | Status | Evidence |
| --- | --- | --- |
| Launch a final evaluation | Verified via HTTP and simulated DOM | Selected an approved completed CPU model and matching locked dataset. A separate permission-restricted process evaluated two synthetic PNGs. Training still completed when locked test bytes were corrupted. The evaluator rejected the damaged files. Ordinary dataset and local download endpoints denied the sealed records. |
| Report and compare aggregate metrics | Verified | The demo obtained 2/2 and confusion matrix [[1,0],[0,1]]. Per-class precision, recall and F1 were 1.0 on that small fixture. The Wilson 95% interval was 34.2%–100%. Timing is measured around numerical inference in the child process. Absent denominators and unsupported abstention are unavailable. No per-example labels, filenames or predictions appear in evaluation history. |
| Versioning, integrity and restart | Verified | A changed model checksum and changed sealed references were refused. A legacy lock was checked before its first successful evaluation. Two runs using the same locked dataset and protocol shared a comparison ID. Results survived restart. No result was passed to the training engine. |

Supported scope is the UFD CPU PNG classifier and its matching locked split, with verified test references and covered classes. The inference process accepts a fixed numeric model and sanitized RGB vectors only. Downloaded models and third-party runtimes are outside this boundary. Native browser interaction has not been verified. The demo is a workflow check and is not a performance claim for MycoMap.

## Benchmark Engine V1

| Operation | Status | Evidence |
| --- | --- | --- |
| Versioned protocols and judge registry | Verified via HTTP | Deterministic CPU image classification is executable. Document recognition, code, text and reasoning, audio, structured data and other domains are unavailable. Human and model judges are registered as unavailable. |
| Serial comparison batch on one locked dataset | Verified via HTTP and simulated DOM | Trained models with distinct seeds, rates, epoch counts and SHA-256 fingerprints. Both evaluated the same locked two-image synthetic test and scored 2/2. This validates execution and consistency rather than a ranking. Independently tested a different-protocol refusal, a corrupt holdout refusal and a corrupt stored result refusal. |
| Measured performance and conditions | Verified | Recorded accuracy, per-class precision, recall and F1, confusion counts, sample counts, total inference, mean/P50/P95 latency, pass duration and sampled RSS. A CPU observation below timer resolution is unavailable. GPU, VRAM and abstention are unavailable for this adapter. Wilson bounds are estimates. Tests distinguish matched, different and undocumented timing conditions. |
| History, plots, JSON and CSV | Verified | Batch records and reports survived restart. Simulated DOM selected two completed evaluations, rendered accuracy and latency bars and downloaded both aggregate exports. Native browser interaction remains unverified. |

Consulting the same final test repeatedly can indirectly tune model choices. This can compromise independence despite keeping its answers and files isolated. Use a separate development set for iteration.

## Training Engine V2 · PyTorch vision

| Operation | Status | Evidence |
| --- | --- | --- |
| Local environment and devices | Verified on CPU | The isolated Python environment loaded PyTorch 2.16.0+cpu, torchvision 0.29.2+cpu and Safetensors. A native torchvision operation passed. No CUDA runtime or usable device was present. GPU training remains unverified. |
| Explicit pretrained weight acquisition | Verified | Selected the pinned timm/resnet18.tv_in1k Safetensors artifact (46,807,446 bytes, BSD-3-Clause). Verified SHA-256 694f673df6520a3158624e8a89af086f59923ee4cd7436fe5bc3bc71d295ad81. A request missing confirmation or using a wrong size was refused without network access. |
| Real photograph training, persistence and export | Verified | The demo uses 10 photos acquired via Openverse under CC BY 2.0 and CC BY-SA 2.0 with creator and original source preserved. Six train the head, two validate it and two stay in the locked final test. The three-epoch CPU run resumed from its last checkpoint after restart and exported a verified Safetensors head. Validation replay after restart measured 2/2 and loss 0.00010233. A separate test exercised shared decoding for JPEG, PNG and WebP. |
| Image-only partition scale | Verified with bounded fixtures | A 1,001-entry image dataset prepared successfully. All aliases of the same digest stayed in one group with one object on disk. The configured image-only ceiling is 5,000. Mixed datasets retain the 1,000-item cap. A full 5,000-photo training stress test has not been run. |
| Isolated PyTorch final evaluation | Verified on CPU with WSL Bubblewrap | A ResNet-18 head evaluated both locked photographs in the approved restricted process and got 2/2. The sandbox admitted only the runtime, fixed runner, pinned base and neutral pixel input. The result is a workflow check, not a performance claim for MycoMap. The PyTorch protocol is unavailable without a compatible isolated runtime and preprocessing. |
| Versioned ResNet-18 benchmark | Verified | Two CPU heads trained with different seeds, epoch counts and learning rates were evaluated in series with the same locked test and distinct artifact digests. Both scored 2/2. The benchmark rejected these models under the V1 protocol. |

The trained artifact contains only the learned head. Inference also needs the pinned base weights. A hardware backend is listed only for an operation-checked runtime. Existing V1 training, blind evaluation and benchmark protocols remain available.

The dataset, CPU device, curated weights, classes, Safetensors link and benchmark protocol were also inspected through the running app in a simulated DOM. Native browser interaction and GPU training were not verified.

## Training Engine V2.1 · Photographic scale

| Operation | Status | Evidence |
| --- | --- | --- |
| Preflight time, memory and storage | Verified through HTTP and simulated DOM | The Training view sent the chosen model, resolution and classes to the live server and displayed the estimate. Without a matching local run, it identifies the result as a planning range. Scratch size uses the count of float32 feature rows. |
| Photographic throughput and resource use | Verified on TensorFlow Flowers | Prepared 3,661 licensed JPEGs, with 3,658 distinct SHA-256 digests. One epoch fitted 2,929 training photos and measured 366 separate validation photos. Another 366 stayed sealed. The Intel Core i5-2410M used one PyTorch CPU thread and a 32×32 input profile. The HTTP run finished in 804.8 s within the 900 s budget. Worker peak RAM was 440,496,128 bytes and temporary feature writes were 6,748,160 bytes. The harness verified cleanup, the persisted run and artifact SHA-256 111e737013c96d1e75e952400efc1b85483e2ef75b459a0a2ee6b2fac70584fc. |
| Class metrics, directional confusions and validation-only abstention | Verified on the scale run and through automated scoring tests | The validation pass recorded 170/366 correct (46.45%), class support, precision, recall and F1. It classified 44 roses as tulips and zero tulips as roses. No threshold met the 80% selective accuracy target while retaining at least half of validation. The locked test was not evaluated. Automated tests cover correctly counting abstentions in class metrics, rejecting incoherent reports and exporting aggregate CSV. |
| Cancellation, resume, export and replay | Verified on a separate 10-photo CPU fixture | Cancelled after epoch 2, checked the downloaded checkpoint digest, restarted the server and finished epoch 30. A second restart preserved the Safetensors artifact and replayed the validation loss of 0.000612125 and accuracy of 2/2. Horizontal flips took six training photos to 12 feature rows and left validation at two. Final test export returned HTTP 400. Calibration declined the two examples as insufficient. |

The verified scale profile is a throughput test with one epoch and a frozen backbone, using 32-pixel inputs. The run on the default 160-pixel profile was cancelled after the first 16 images because throughput was insufficient for the 15-minute CPU budget. Training at the 12,000-item image planning cap, partial backbone fine-tuning, CUDA and live selective blind inference remain unverified. The training UI therefore exposes head-only fitting. The decoded batch is bounded, while plan metadata remains in memory. Exact digests and provenance group checks are preserved. Automatic image similarity is still limited to supported PNGs. Review JPEG and WebP near variants and assign shared groups before locking. TF Flowers inputs come with [CC BY 2.0 attribution](https://www.tensorflow.org/tutorials/load_data/images). No image files, checkpoints or weights are included in the repository.

## Compute Manager V1

| Operation | Status | Evidence |
| --- | --- | --- |
| Resource discovery and compatibility | Verified via HTTP | Local CPU reported host memory, threads, engine limits and artifact protocol IDs. Rejected an incompatible CUDA device, remote providers and a wall-clock limit above 3,600 s. |
| Training resource selection | Verified in Chrome headless | Selected ResNet-18 and local CPU, set a 120 s limit, requested a resource estimate and dispatched a real one-epoch run from Training. It produced a verified Safetensors artifact. GPU and the remote options were visibly disabled. |
| Local execution and time limit | Verified with PyTorch ResNet-18 | A real CPU worker with a one-second limit stopped and recorded `compute-budget`, with no completed checkpoint or artifact. The estimate endpoint reported the requested budget separately from the estimated duration. |
| Cancellation, resume and history | Verified with 10 photos | A separate run with a 120 s budget stopped after epoch 1, verified the saved checkpoint, and resumed after restart to finish 30 epochs. Another restart preserved allocation, export and validation replay. Replay measured 2/2 on the small validation fixture. Test export returned HTTP 400 and no final evaluation ran. The V1 CPU classifier regression also checks equal artifact hashes through the old and explicit provider APIs. |

Local GPU, private servers and external GPU providers are unavailable in Compute Manager V1. The [provider contract](compute-providers.md) records future authorization, cost, transfer and recovery requirements. This increment adds no remote dispatch or transfer capability.

## AI Connector Manager V1

| Operation | Status | Evidence |
| --- | --- | --- |
| Ollama discovery and availability | Verified on this host for the unavailable state | Chrome headless opened AI Connections, ran the connection test, displayed the unreachable local service and kept inference disabled. The Ollama executable and local listener were absent. |
| Model inspection, generation transport and recovery | Verified against a controlled loopback protocol fixture | Checked model fingerprints, denied remote models and cloud-enabled dispatch, bounded prompt and responses, refused redirects, tested missing models, transport errors, cancellation, single-operation concurrency and restart persistence. No prompt, response body or upstream credential field was stored. No real model inference was performed. |

Future connectors remain unavailable. The Ollama adapter uses a compatible local daemon with cloud features disabled and an already installed compatible model. See the [adapter boundaries](ai-connectors-and-benchmarks.md#ai-connector-manager-v1).

## Training Engine V3 · Local language adapter

| Operation | Status | Evidence |
| --- | --- | --- |
| Runtime and base registration | Verified on CPU | Transformers 4.57.6 and PEFT 0.18.1 ran forward and backward with PyTorch 2.16.0+cpu. The synthetic GPT-2 base was independently pretrained for 36 steps and contained 35,744 parameters. Its tokenizer, config and Safetensors were fingerprinted. No weights were fetched. |
| Locked text training, cancellation and resume | Verified via HTTP and local files | Read four permitted train files and one validation JSONL, covering plain text, code, instruction/response and multiturn messages. Training completed despite deliberately replacing the sealed test object's bytes in the disposable fixture. Ordinary test export was denied. Cancelled after epoch 1, restarted and resumed to epoch 12 with 1,024 trainable LoRA parameters. |
| Measured validation and verified export | Verified | The LoRA parameter fingerprint changed. The final 4,888-byte adapter matched its on-disk and HTTP SHA-256 `42702f74b24f55551f7e8626b1d77352d31e80d6d1f91e73e457327c52b42282`. Validation recorded 2/19 correct next-token predictions and 0/1 exact match on a question presented without its answer. A server restart reloaded the base and adapter and generated a short local continuation. Metrics demonstrate execution on a small synthetic fixture. |
| Browser and portable PEFT reload | Verified | Chrome headless selected the registered base, dataset and local CPU, saw the exact-match result, and ran a live preview. A standalone offline PEFT loader accepted the exported adapter and configuration and produced finite GPT-2 logits. |

The approved training path is CPU-only and limited to small GPT-2 bases. Pinned remote references are provenance for locally available artifacts. QLoRA, TRL, Unsloth and remote training downloads remain unavailable. See the [language training guide](language-training.md).

## Language Blind Evaluation V1

| Operation | Status | Evidence |
| --- | --- | --- |
| Restricted text runtime | Verified on CPU with Ubuntu WSL and Bubblewrap | The probe ran a real GPT-2/PEFT forward pass. It found only the isolated loopback interface and could not open a host-only canary. The measured runs supplied only the approved base files, verified adapter and neutral prompts. |
| Locked test and integrity checks | Verified via HTTP and the automated vault tests | Two adapters trained while the disposable final-test file was corrupted. Ordinary access to the sealed file was refused. Evaluation preflight refused the corrupt test, a wrong model fingerprint and corrupt Safetensors. Vault tests also rejected a changed reference seal and a question containing its answer. |
| Text exact-match benchmark and restart | Verified on two CPU adapters and two synthetic cases | Both adapters scored 0/2. Mean inference latency was 220.1 ms and 103.5 ms, with process peak RSS of 435,290,112 and 435,539,968 bytes. The independently fingerprinted benchmark report survived restart and the JSON and CSV exports contained only aggregates. |
| Browser workflow and unavailable state | Verified | Chrome headless compared the two stored text reports, displayed their measured RSS, exposed the aggregate export controls and launched another real isolated evaluation to completion. A server started without a language sandbox kept text exact match disabled and retained CPU image classification. |

The `text-exact-match/v1` protocol requires a compatible sandbox, small GPT-2 LoRA adapters and locked JSONL questions with short canonical answers. First imports on this host took substantially longer than the measured per-case inference. The tiny synthetic benchmark verifies the workflow. See the [protocol and reproduction steps](language-blind-evaluation.md).

## Compute Manager V2 · Private SSH CPU

| Operation | Status | Evidence |
| --- | --- | --- |
| SSH identity and resources | Verified on a dedicated Ubuntu WSL loopback daemon | The client refused an incorrect host key and accepted the pinned key. UFD discovered four CPU threads, RAM and available storage. A compatible CPU PNG worker ran over the forced command. GPU execution was unavailable. |
| Consent and held-out data | Verified via HTTP, worker tests and remote files | UFD rejected absent consent and an inadequate byte budget. Training completed with intentionally unreadable final-test files in the disposable fixture. Inspection found none of the locked test digests in staged remote inputs. Worker tests refused prohibited partitions, bad sample digests and excess bytes. |
| Network interruption and idempotency | Verified on a real 20-epoch CPU run | Closing the TCP proxy interrupted the local controller. The resumed connection used the same remote attempt ID, retrieved all 20 epochs and verified the model SHA-256. Concurrent and repeated start requests preserved the original terminal checkpoints in the agent regression test. |
| Cancellation, checkpoint recovery and resume | Verified on a real 30-epoch CPU run | A controlled pause after the first saved checkpoint let the test observe authenticated cancellation. The first attempt retained seven epochs. UFD checked the checkpoint download, resumed at epoch eight in a new attempt and verified the final artifact. A worker test refused a checkpoint whose bytes changed. |
| Browser, cleanup and existing protocols | Verified in Chrome headless and through HTTP | Chrome authorized the SSH transfer and completed a one-epoch run. Cleanup removed terminal remote data and retained the locally verified model and its existing CPU Blind Evaluation eligibility. The temporary SSH fixture and client keys were removed, and all three test listeners were closed. |

The first SSH adapter is bounded to a single CPU host, the UFD PNG classifier, and its declared file, byte and time budgets. The real test used a temporary SSH process on the same physical machine and a separate WSL execution environment. Multi-node and multi-GPU execution, external providers and automatic recovery after a remote OS reboot remain unavailable. See the [provider and distributed contracts](compute-providers.md).

## Dataset batch import and quality (UH-UFD-005)

| Operation | Status | Verification |
|---|---|---|
| Private ZIP import and embedded CSV or JSONL manifest | Functional and tested | HTTP upload, strict or partial acceptance, content digest verification, atomic manifest publication and restart recovery |
| Dataset quality report | Functional and tested | HTTP report and fixtures for duplicates, conflicting annotations, imbalanced classes, missing metadata and corrupt contents |
| Local manifest with adjacent files | Functional through the import service | Browser accepts ZIP uploads with an optional embedded manifest |

Declared provenance and licenses remain unverified. Existing annotations and shared byte objects survive repeated imports. Quality reports exclude sealed final test contents by digest.

## Dataset rights and SSH safeguards (UH-UFD-006)

| Operation | Availability |
|---|---|
| Record a human rights decision and inspect aggregate outcomes | Dataset view and persistent API. Historical manifests stay readable |
| Training, validation, locked evaluation, redistribution and publication eligibility | Enforced separately. Blind inference still receives neutral inputs |
| Retention deadlines and deletion marking | Blocks subsequent governed uses. Shared local files and historical records remain available for authorized maintenance |
| SSH transfer and execution | Pinned provider and scoped approval checked before transfers and launch. Linux agent serializes state transitions and recovers abandoned attempts without replay |
| Remote cleanup | Confirmed terminal cleanup or cleanup after permission withdrawal while connected. Local verified checkpoints remain available |
| Publication of models based on external weights | Requires separate verification of the base model's rights |

## Authenticated model provenance (UH-UFD-007)

| Operation | Availability |
|---|---|
| Signed training manifest | Training export records input commitments, code, initial model, settings, actual rights references and verified checkpoint and model hashes |
| Shared rights and training history | Ed25519 ledger with a separately retained trusted head and crash recovery for committed writes |
| Local and SSH provenance | Same signed export. SSH records the observed worker fingerprint and requires it to stay consistent for the retained attempt |
| Legacy history | Preserved. First use pins the existing rights state. Earlier training runs have no retroactive receipt |
| Dataset versions | The training binding is documented for UH-UFD-004 |

See the [provenance and trust storage contract](provenance-integration.md). The training manifest contains no final-test records or answer key.

## Advisory Compute Manager and recipe comparison (009 and 008)

- Training can detect local hardware, inspect declared SSH resources, and estimate requirements per device for training or inference. Inventory distinguishes derived estimates, observed availability and existing executable UFD resources. A dedicated memory label requires separate verified pool evidence for an unconditional estimate. See the [resource planner contract](resource-planner-integration.md).
- Comparison can group authenticated training recipes on validation data, apply scientific or hardware criteria independently and reopen signed reports. Final-test reporting remains descriptive. See the [comparison contract](model-comparison-integration.md).
- UFD-010 consumes the per-device estimate from the corresponding snapshot. UFD-011 orchestrates using that contract. UFD-014 controls transactional reservations, and UFD-015 applies execution and isolation limits. None of these future stages is enabled by these changes.
- UFD-012 and UFD-013 retain the existing [UFD-006 rights contract](rights-integration.md) and [UFD-007 provenance contract](provenance-integration.md), including stable model revisions and verified artifact fingerprints. A benchmark rank supplies neither permission nor promotion.

## Experiment planning

| Operation | Status | Evidence |
| --- | --- | --- |
| Create, review, approve and reopen a signed experiment plan | Functional | Training API fixture with a locked split and CPU model, including wrong revision and fingerprint refusals, current rights and reopening after server restart |
| Estimate on an explicitly selected device | Advisory | B009-X1/X2 with the integrated UFD-009 resource planner, retaining the device, inventory identifier, memory type and uncertainty |
| Interpret a provider observation and propose stopping | Consultative library | Tests for unbound and foreign observations and for validation other than the approved split |

| Prepare a mono-validation campaign and reopen it | Functional, inactive execution | Chrome and API restart checks. No dispatch endpoint, scheduler or reservation |
| Autonomous orchestration | Unavailable | DOT-UFD-007 A–H retained in the integration guide pending shared contracts |

| Consult a saved comparison and analyze historical metrics | Functional | UFD-006 checks retention on consultation and an explicit current analyze-metrics grant for new calculations. Tests cover missing authorization, revocation and preserved signed history. The final test remains descriptive only. |

| DOT-UFD-009 result conservation | Functional access controls | The same rights gate covers the relevant source partitions, pretrained revisions and their descendants for lists, direct reads and artifacts. The deletion plan is advisory and preserves authenticated minimal proof. |
| Fresh benchmark without analysis rights | Individual evaluation only | Fresh and historical comparative calculations require analyze-metrics. The UI shows when a fresh report was withheld. |
| Consult inactive campaign after revocation | Functional | Historical approval, current rights and requalification are displayed independently. No execution route. |
