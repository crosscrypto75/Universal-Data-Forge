# Universal Data Forge working agreement

Read README.md, docs/architecture.md and docs/roadmap.md before changing behavior. For AI connections or benchmarks, also read docs/ai-connectors-and-benchmarks.md. They supersede the historical pilot scope in missions/ and project-pack.json. UFD runs independently. Work directly in this repository without Universal Harness, sub-agents or external review loops for this phase.

1. Establish architecture and boundaries, then connect backend and frontend, then navigation and usability, then real functional checks. Defer visual polish until priority 7. Preserve the Slate Glass palette and docs/design/forge-glass-reference.png. Use apple-design and apple-liquid-glass at that stage.
2. Deliver a small usable increment at the current priority. Show unavailable modules as disabled. Never invent results, progress, capabilities or metrics.
3. Keep the default installation local, lightweight and open source. No required account, subscription, GPU, external model or online service for local organization. Load optional engines only on demand.
4. Preserve source files, stable IDs, attribution, rights at acquisition and current rights checks, provenance, uncertainty, network guards and deduplication. No community label is scientific ground truth by default. Keep final evaluation data and answer keys out of training and model access.
5. Inspect Git state, preserve unrelated work, run node --test and git diff --check, then validate the changed workflow against a running server. Check the browser when available. Record exact limitations and provide a local URL otherwise. Keep old regression tests meaningful.
6. Make local checkpoints with explicit paths. Inspect the staged diff. Never stage private sources, datasets, model weights, secrets, outputs or manifests by default. After technical validation and checking the outgoing history for secrets, private data and weights, sync the UFD development branch to the official origin. Visual approval is not required for development checkpoints. Never auto-merge into main, tag a release or present development builds as stable.

Close temporary servers after validation and stop test processes once they are no longer needed. Do not accumulate demo instances between missions. Keep at most one permanent demo server unless a technical need is documented. Before closing a mission, check the processes it started and close any that are no longer needed.

Keep data collection and AI execution permissions separate. Preserve native provider authentication boundaries. Never expose answer keys to candidates. Record unavailable metrics as missing and distinguish deterministic, human and model judgments. Keep benchmark exports local and redacted by default.
