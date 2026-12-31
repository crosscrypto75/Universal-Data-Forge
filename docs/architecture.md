# Universal Data Forge V1 architecture

## Product boundary

UFD is an open-source, local-first studio for specialized AI. It connects acquisition, curation, annotation, training through external engines and independent evaluation. MycoMap is the first consumer. Biological categories are examples, never a constraint on the core. UFD will also benchmark local and proprietary models against user-defined tasks. Universal Harness may read exported model descriptions and benchmark summaries later. No Harness runtime, cloud tenancy or paid AI is required.

## Running implementation

The browser in src/web/ talks to the loopback Node server in src/web-app.mjs. src/workspace.mjs serializes metadata updates with atomic replacement. One process owns the data root. The workspace holds preferences, source switches, projects, dataset labels and history. Collection manifests are authoritative for acquired files. Job progress, license assessments and reviewed searches are process-local. A restart requires a fresh review.

The registry in src/connectors/registry.mjs resolves a query and supplies a source client. GBIF searches exact species across kingdoms. Only supported raster previews and individually eligible media pass through the guarded network client. A search binds a result to its provider and reviewed rights. The server accepts selected IDs, never a client-provided download URL. The collection pipeline owns progress, recovery, manifests and content hashes. Keep local network restrictions, redirect checks, size bounds and conflicting-license rejection in every adapter.

## Target records and storage (planned)

- Assign immutable IDs independently of labels and locations. Use project and dataset UUIDs, category IDs unique within each dataset, source-scoped observation IDs, immutable dataset version IDs and model/run IDs. Migrate folder references explicitly, retaining existing paths and manifests. Never silently reinterpret or renumber data.
- A collection intent binds project, dataset, category and source query. Reuse an existing category by its stable mapping, or create one manually or from a confirmed source taxon. MycoMap example within one dataset uses 0001 Boletus edulis, 0002 Imleria badia, 0003 Craterellus tubaeformis and 0004 Lactarius deliciosus. Renaming never changes membership.
- Keep original bytes immutable. Reference local files or a content store by verified SHA-256. Separate source occurrences, creator, license and acquisition snapshot from current permissions, category mapping and annotation revisions. Record annotator, evidence, uncertainty, verification status and date. Equal bytes can have different rights. Exclude an incorrect item by unlinking its membership and retain the original. Never copy weights or source bytes just to rename or regroup.
- Native dataset tools cover local imports, previews, selection, annotation review, exact and near-duplicate clusters, class statistics, balancing and reproducible versioned exports. Freeze membership, annotation revisions, source hashes and license decisions before splitting. Recheck distribution rights before export.

## Split and blind evaluation boundary (planned, mandatory)

Default train, validation and final test shares are 80/10/10. Accept configurable shares summing to 100. Automatic mode uses a seeded, class-aware allocation. Manual mode requires assignments. Mixed mode fixes user reservations first, including selected final-test photos. Group connected components of matching hashes, perceptual matches, observation and specimen identities before allocation. Resolve ambiguous links through review. Reject conflicting reservations or impossible constraints rather than splitting a group. Report actual shares, class counts and coverage. Persist dataset version, algorithm and thresholds, seed, assignments, group evidence and digest in an immutable split manifest.

Training adapters receive only training and validation materializations. Lock the final set before any comparison. Recheck lineage and overlap across versions and model runs. Reject unknown or contaminated training lineage for independent claims. Never use final results to tune, select checkpoints or train. Retire a disclosed test set before any follow-up tuning.

A trusted evaluator shuffles once per locked set, creates opaque IDs and strips paths, revealing metadata and embedded tags by decoding and re-encoding supported inputs. Reject unsupported formats. Keep the mapping and answer key in private storage outside inference. The isolated runner receives only sanitized inputs and the model via read-only mounts or a narrow stream, with no reference storage, host filesystem, credentials, network or workspace API access. Fail closed without isolation. Filenames alone are insufficient. Compare returned predictions by opaque ID in the evaluator. Run every model on identical inputs. Reject missing, unknown or repeated IDs. Include lookalikes, ambiguity, unusual and out-of-distribution cases. Separate expert-confirmed truth from community suggestions. Report critical edible/toxic confusions separately for MycoMap.

## AI connections and Benchmark Engine (planned)

Keep collection providers separate from AI connections. A model revision can be available through several connections with different rights, capabilities and reasoning settings. Only an explicit training capability can unlock training. A benchmark references an immutable evaluation split, model revisions and a fixed protocol. The trusted evaluator owns the answer key and runs after predictions are frozen. Blind evaluation enforces isolation. The Benchmark Engine coordinates tasks, budgets, scoring and comparison.

Start with local execution. A remote transport broker must sit outside the isolated candidate process and enforce dataset-specific disclosure permissions. Unknown training lineage prevents verified independence claims. The [AI connector and benchmark design](ai-connectors-and-benchmarks.md) specifies adapter boundaries, evidence requirements, scoring methods and the proposed portable JSON result contract.

## Models, execution and reporting (planned)

Track local references, imports and optional Hugging Face acquisitions by revision, digest, format, license, location and capabilities. Discover CPU, RAM, GPU and available storage before loading an engine. An adapter describes capabilities, validates a plan, starts a run, emits measured progress, metrics and resource usage, checkpoints and resumes compatible runs. Plans bind model revision, dataset split, engine version, method, parameters, device, destination and checkpoint. First target an external image recognition engine for MycoMap. Other candidates include PyTorch, Transformers, PEFT/LoRA, Unsloth and TRL. Local or remote servers are opt-in. Never execute arbitrary model code by default.

Record model and dataset versions, protocol, accuracy overall and per category, precision, recall, F1, confusion matrix, critical errors, latency, resource use, confidence calibration and abstentions. Compare like-for-like runs and flag regressions. Export a versioned, engine-neutral model description with domain, skills, measured performance and protocol, hardware, format, inference engine, limitations, license and version. Exclude secrets, private paths, raw examples and keys. External consumers require no integration into UFD.

Start with local disk roots. Add configurable volume mappings, private self-hosting and Docker later. Require authentication, access isolation and explicit transfer consent before any remote exposure. Club UFD stays optional and disabled. No implicit uploads.
