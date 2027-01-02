# AI connectors and Benchmark Engine

**Target design for further adapters.** The active [CPU benchmark](../README.md#benchmark-comparison) covers deterministic image classification and local aggregate comparison. Follow the [delivery sequence](roadmap.md). The first benchmark must run locally without a paid account, a hosted service or a model-based judge.

## AI Connector Manager V1

The registry distinguishes provider, versioned adapter, named connection and model digest. A connection owns endpoint, permissions and billing metadata. Engine compatibility, observed resource usage and scoring remain separate. The first adapter implements test, discovery, inspection and one text generation request. MCP stays unavailable and will advertise specific permitted operations if implemented.

Ollama connects directly to 127.0.0.1 on a configurable port. UFD reads version, model manifests and allowlisted model metadata. Reported modalities and features remain declarations. A generation attempt requires a current discovered digest, text completion capability, verified cloud-disabled status and a locally listed model no larger than 1 GiB. An older Ollama daemon lacking the cloud status endpoint can still be inspected. It cannot receive prompts. The adapter never pulls weights, runs tools, invokes CLI logins or reads authentication files. See [Ollama local-only settings](https://docs.ollama.com/faq).

Each generation needs per-request consent and uses one prompt up to 4 KiB, one active operation, 1,024 context tokens, 128 output tokens, a 60-second request deadline and immediate unload requested from Ollama. UFD cancels the HTTP request on demand. Its local history keeps at most 40 model fingerprints, outcomes and measured durations. Prompts and response bodies stay out of the history and settings. An in-flight attempt found on restart is presented as interrupted.

## Separate acquisition, execution and scoring

The collection registry owns source queries, media rights and provenance. A separate AI registry owns explicitly configured model providers and runtime capabilities. Enabling a source gives it no access to models. Enabling an AI connection gives it no access to collections, answers or private paths. Both managers can share navigation and status conventions.

An AI adapter describes its supported operations. Discovery, connection testing, model listing, inference, training and artifact management are separate capabilities. An adapter may implement a subset. The engine submits a bounded request and receives a prediction or a typed failure, effective parameters and available usage evidence. Only a trusted evaluator scores results. Adapters never receive the answer key.

| Planned adapter | Intended role | Boundary |
| --- | --- | --- |
| Codex, Claude Code and other CLIs | Invoke an installed agent using its supported interface | Use a provider-permitted native login without requiring an API key. Never copy session data or expose the user's home directory to the candidate. |
| MCP | Discover compatible inference, tool or evaluation operations | Bind explicit server and operation permissions to each role. An evaluator tool is never available to a candidate. |
| API | Access an approved local server or proprietary endpoint | Keep authorization in a transport layer. Record the requested and returned model revision when available. |
| Ollama and llama.cpp | Discover local models and run inference, including quantized artifacts | Record the artifact digest, quantization and effective device settings when observable. |
| PyTorch | Run local inference or training through an optional worker | Load only for a selected job. Check memory and device requirements first. |
| Hugging Face | Reference, import or fetch a licensed revision | Reuse existing weights. A catalog entry alone does not establish training or inference support. |

### Manager and model registry

The manager lets the user add a connection, detect local executables and engines, configure MCP or API endpoints, test connectivity, list available models, select supported reasoning levels and disable a provider. Discovery reads installation metadata without running arbitrary binaries or loading weights. A test discloses network use and any billable operation before execution. Show the last check time, redacted errors, observed availability, quotas and reset windows when exposed. Distinguish disabled, untested, unreachable, authentication required and unsupported. A successful connection test establishes only the tested operation.

Keep connection ID, adapter type and version, provider, endpoint reference, enabled state and credential reference separate from the model record. Use native authentication only where permitted. Do not scrape tokens or pass credential values through configuration exports, prompts, logs or result files. Disabling a connection blocks new work and queued dispatches.

A model record has a stable local ID, provider model ID, revision or artifact digest, connection references, skills and domains, modalities (text, image, audio, video or extensions), license, limitations and evaluation references. Record CPU, RAM, GPU count and per-device VRAM requirements separately from observed hardware. Track prices, currencies, quota scope, source and observation time if available. Resolve inference and training eligibility per revision and connection. Show inference-only, trainable or unknown explicitly. Training requires a supported engine, rights and access to the necessary artifacts. Hide unsupported reasoning controls and reject unsupported parameters before dispatch.

Start with one worker on modest hardware. Load engines lazily, support a CPU path where feasible, and bound concurrency by measured resources. Record device allocation for multi-GPU runs. Avoid a daemon or new database requirement for the first local adapter.

## User-defined benchmark protocol

1. Choose a task family, skill, versioned evaluation dataset and permitted modalities. Define instructions, response format, permitted tools, time and attempt budgets, success rules, critical errors, abstention policy and scoring criteria. Set weights and aggregation before viewing outputs.
2. Freeze an immutable benchmark revision with a digest of the protocol, split, sample order, seed, preprocessing, tool fixtures, rubric, scoring code and judge configuration. Keep references and expected outputs in the private evaluator store. Editing a frozen definition creates a new revision.
3. Select compatible model revisions. Preflight permissions, data rights, isolation, training overlap, runtime support, hardware and costs. Reject an unsupported configuration explicitly. Do not silently drop samples, substitute a model or change reasoning effort.
4. Execute the same sanitized samples in the same order with fresh contexts. Record run ID, adapter and model versions, effective reasoning and sampling settings, tool grants, environment, hardware, attempts, timestamps and outcome per opaque sample ID. Retain failures and timeouts. Never retry using the reference answer.
5. Freeze predictions before scoring. Join by opaque ID inside the evaluator and reject unknown, missing or duplicate IDs. Record explicit failure outcomes for failed tasks. Keep results append-only by run and protocol revision. A rescore gets its own scorer revision and references the original predictions.

| Task family | Example evaluation |
| --- | --- |
| Recognition and classification | Score class predictions, abstentions and expert-defined critical confusions for MycoMap. |
| Reasoning | Check verifiable answers and separately review a rubric for explanation quality. |
| Programming | Run hidden tests in a separate isolated grader after submission. |
| Graphic design and usability | Apply a blinded human rubric and record individual ratings. |
| Extraction | Compare normalized fields using versioned matching rules. |
| Professional skills | Use domain-specific cases and expert review with an explicit uncertainty policy. |
| Tool use | Replay identical permitted tool fixtures and check calls and resulting state. |
| Instruction following | Evaluate declared constraints individually and record violations. |

### Privacy and independence

Apply the [locked split and blind evaluation rules](architecture.md#split-and-blind-evaluation-boundary-planned-mandatory). The test set is disjoint from training, tuning and demonstrations. Compare hashes, similarity groups and observation or specimen lineage across versions. Reserve a separate development benchmark for iterative tuning. Prior training data for proprietary models can be unknown. Mark such runs as unverified for training independence, even when the answers were withheld. Exclude them from claims of independently verified performance.

The isolated local runner has no general network or workspace access. An optional broker outside it may transmit only authorized sanitized inputs to a named provider. Require explicit permission covering dataset, provider, purpose and transmission, plus compatible rights and retention terms. A locally installed CLI can still send data remotely. Never expose the answer store, reference tools, ambient credentials or shared conversation history. If a CLI or MCP service cannot restrict tools, files or sessions, refuse blind mode. If remote handling cannot satisfy the required isolation, refuse that run. Never silently fall back to a cloud adapter.

### Scoring and comparisons

Keep deterministic checks (code version), human review (rubric, pseudonymous reviewer and adjudication) and model judging (judge revision, prompt digest and parameters) separate. Label each score with its method. A judge operates after inference with a separate permission boundary. Sending any protected reference to a third party requires its own authorization. Do not use a model judge as a substitute for verified scientific labels.

- Report quality, accuracy, precision, recall, F1, per-class support, confusion matrix, critical errors, instruction compliance, uncertainty and coverage where applicable. Specify averaging, denominators, treatment of invalid responses and abstentions. Report critical edible/toxic errors separately. Keep unverified community labels out of the verified reference set.
- Record wall time, attempts, input and output tokens, peak RAM and per-device VRAM where measurable. Distinguish local client measurements from provider execution. Record cost per successful task only when cost coverage is complete, currency consistent and successes positive. Include failed attempts in total spend. Never interpret a missing price or native subscription as zero cost.
- Store unavailable values as null with a reason. Preserve measured zero. Record units, provenance, sample counts and uncertainty. Separate estimates from observed charges. Never infer hidden reasoning tokens or remote GPU usage.
- Compare on matched cases, protocol, rubric, tool access and budgets. Flag changed conditions, missing metrics and unknown provider revisions. Exclude incompatible pairs from automatic regression decisions. Keep hardware-sensitive comparisons separate when machines differ. Detect regressions between versions using predeclared thresholds, metric direction, paired cases and critical-error changes. Preserve historical runs even when a provider alias changes. Replayability of the protocol cannot guarantee identical proprietary outputs.

## Proposed portable result format

Use one UTF-8 JSON object per model run. The proposed schema identifier is `ufd.benchmark-result/v1`. This is a draft interchange contract, not an available exporter.

| Field | Required meaning |
| --- | --- |
| schema, runId, completedAt, status | Schema identifier, immutable run identity, UTC completion time and outcome |
| model | Stable ID, provider, revision, connection type, capabilities, limitations and inference engine |
| domain, skills | Profession and task competencies evaluated |
| benchmark | ID, revision, protocol digest, opaque split version, scoring method and scorer revision |
| conditions | Adapter version, effective settings, tools, budgets, device profile and resource requirements |
| assurance | Blind isolation status, training independence, reference reliability and comparability warnings |
| metrics | Entries with metric ID, value or null, unit, source, denominator or sample count, scope and missing reason |
| reliability | Attempts, successes, failures, timeouts, critical errors and abstentions with relevant denominators |

Export only an allowlisted summary by explicit action. Omit endpoint secrets, local paths, private examples, prompts, answers, raw predictions and identifying sample IDs. A future consumer can filter by profession, skill, assurance and resource fit, then compare measured performance, reliability, cost and latency. Missing evidence cannot satisfy a hard requirement. No automatic transfer or dependency on Universal Harness.

Before implementing a CLI adapter, check whether a permitted existing adapter can be reused behind the same contract. Extract shared code only in a separately authorized change after checking licensing, isolation and dependency boundaries. Keep compatibility through portable files and contract tests even if no library is shared.

## Historical benchmark rights

A new comparison, an export recomputed from prior evaluations, or a new descriptive analysis of a locked final test requires an explicit current analyze-metrics grant from UFD-006. The permission is distinct from training, validation, evaluation, inference and publication. The authority checks the recorded dataset inputs against the current rights ledger before the benchmark computes a new analysis. A signed training or analysis record is only evidence of the decision recorded at that time.

Saved comparisons remain authenticated and can be consulted while the underlying evidence is eligible for retention. The comparison view shows the original analysis decision when recorded and the current analysis decision separately. When the relevant evidence can no longer be authenticated or retained, UFD refuses access to the report. This check leaves the signed history untouched. Missing proof for a legacy analysis is shown as unrecorded. A legacy batch without a saved aggregate requires current authorization to compute a new one.

### DOT-UFD-009 retention and fresh results

Evaluation may create an individual result on the locked test when evaluation and retention are authorized. Automatic aggregation of freshly completed runs, later comparison and recalculated exports also require analyze-metrics. A fresh batch with missing analysis permission keeps its authorized individual results and records that no comparative report was produced. Final-test analysis remains descriptive.

UFD-006 checks retention before result access, including run lists, direct identifiers and artifact downloads. An evaluation or benchmark depends on both the locked test and the authenticated training and validation inputs of each evaluated model. An external base is checked independently by exact model identifier, revision and SHA-256. The local operator can record an evidenced retain grant for a verified base in Training. This does not grant training, analysis, inference, promotion or publication rights. An applicable denial remains in force after a new grant. No external prohibition can be lifted by an operator attestation.

Sources, raw metrics, recalculated metrics, reports and model artifacts can require separate disposition review. A retention denial blocks access and new reuse. It does not erase bytes. The rights pane exposes the existing UFD-006 deletion planner for source obligations and relevant model and artifact descendants, including shared content checks. Physical deletion is pending manual review for sources and exports, stored metrics and reports, and model artifacts. The plan does not inventory exported copies or claim to remove training influence. The signed journal stays intact. A denied run may return only the authenticated proof reference and run identifier through the provenance route. Resume, publication and artifact export remain gated.
