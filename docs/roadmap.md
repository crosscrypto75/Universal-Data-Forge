# V1 delivery sequence

Each priority is an independently reviewable increment. The target architecture in [architecture.md](architecture.md) describes planned capabilities. See [the README](../README.md) for running features.

| Priority | Scope | Validation milestone |
| --- | --- | --- |
| 1 · Implemented, awaiting visual validation | Home, navigation, settings, source configuration, collection and history | Change views, reload saved preferences, check an enabled source, search beyond fungi, review individual rights, select, download, verify disk bytes and handle failures or interruption. |
| 2 | Projects, native datasets, annotation and automatic organization | Create stable categories, assign a search, import private files, review, deduplicate, balance and version membership without changing originals. Check category renames and project isolation. |
| 3 | Configurable splits, Blind Evaluation and versioned benchmark definitions | Reproduce an allocation, reject cross-set leakage, enforce reservations, prove the runner cannot read answers, compare predictions on identical locked samples. |
| 4 | AI connection manager, model registry and first MycoMap adapter | Reference weights without copying, inspect resources, train and resume a checkpoint using only permitted splits. |
| 5 | Benchmark Engine, comparison and export | Reproduce metrics, critical errors and regressions, export engine-compatible datasets and portable model descriptions with rights checks. |
| 6 | Further AI adapters, data types, collection sources, engines and deployment options | Validate independent adapters, storage roots and private deployments without making remote infrastructure mandatory. |
| 7 | Final Slate Glass implementation | Validate real workflows, both languages, themes, accessibility and responsive navigation against the preserved reference using both Apple skills. |

## Incremental benchmark track

The [AI connector and benchmark design](ai-connectors-and-benchmarks.md) is a target specification. Finish functional review of priority 1 and the dataset prerequisites in priority 2 first. Keep each milestone independently testable. Implement contracts and behavior before navigation refinements. Validate with real executions before final Slate Glass work.

1. **Priority 3** — Create and freeze one user-defined classification protocol against a locked MycoMap evaluation version. Verify reproducible sample order, rejection of overlapping groups and denial of answer-key access. Use controlled predictions to validate deterministic scoring.
2. **Priority 4** — Introduce a separate AI connection manager and one local inference path alongside the first MycoMap training adapter. Discover and test a local engine, list compatible revisions, run offline on a modest machine and reject training through an inference-only connection. Verify that disabling the provider prevents dispatch.
3. **Priority 5** — Run two model revisions on the same locked cases. Verify failures, abstentions, critical errors, missing costs, paired comparisons and regression rules. Validate the redacted portable export against a standalone reader. Introduce blinded human scoring separately.
4. **Priority 6** — Add adapters one at a time for Ollama, llama.cpp, PyTorch, Hugging Face, permitted native CLI sessions, MCP and APIs as needed beyond the first local engine. Test permissions, unsupported controls, unverified lineage, quota errors and denied transfers for each. Add model judging and other task families as separate increments. Check multi-GPU scheduling only on suitable hardware.

Club UFD is deferred. The project and dataset views already offer basic local organization. The first CPU classification path supports dataset preparation, training, isolated final evaluation and deterministic comparison. Additional adapters, judge families and paired regression analysis remain planned.
