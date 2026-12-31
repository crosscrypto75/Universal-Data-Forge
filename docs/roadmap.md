# V1 delivery sequence

Each priority is an independently reviewable increment. The target architecture in [architecture.md](architecture.md) describes planned capabilities. See [the README](../README.md) for running features.

| Priority | Scope | Validation milestone |
| --- | --- | --- |
| 1 · Active | Home, navigation, settings, source configuration, collection and history | Change views, reload saved preferences, check an enabled source, search beyond fungi, review individual rights, select, download, verify disk bytes and handle failures or interruption. |
| 2 | Projects, native datasets, annotation and automatic organization | Create stable categories, assign a search, import private files, review, deduplicate, balance and version membership without changing originals. Check category renames and project isolation. |
| 3 | Configurable splits and Blind Evaluation | Reproduce an allocation, reject cross-set leakage, enforce reservations, prove the runner cannot read answers, compare predictions on identical locked samples. |
| 4 | Model manager and first MycoMap training adapter | Reference weights without copying, inspect resources, train and resume a checkpoint using only permitted splits. |
| 5 | Comparison and export | Reproduce metrics, critical errors and regressions, export engine-compatible datasets and portable model descriptions with rights checks. |
| 6 | More data types, connectors, engines and deployment options | Validate independent adapters, storage roots and private deployments without making remote infrastructure mandatory. |
| 7 | Final Slate Glass implementation | Validate real workflows, both languages, themes, accessibility and responsive navigation against the preserved reference using both Apple skills. |

Club UFD is deferred. The project and dataset views already offer basic local organization. Full dataset management, training, isolated evaluation and model comparison are not yet shipped.
