# Model registry and lifecycle (UH-UFD-012)

`src/model-registry/` keeps durable records of models and their revisions, and the decisions taken on
them. It stores no weights, trains and runs nothing, deploys nothing, and no existing UFD file was
changed. Nothing in UFD calls it yet.

## Initial audit (at `04db967`)

| Found | Consequence |
| --- | --- |
| No model registry (only planned in the roadmap) | New module |
| Catalogues of language bases and vision weights, training run records | Sources to reference, not a registry |
| UFD-007 `verifyArtifacts`, signed ledger, `verifyEnvelope` | Reused unchanged |
| UFD-006 refuses models: `not-a-data-subject`; no `inference` or `modify` use | **Arbitration needed**, see below |
| UFD-004 not implemented (only a training input binding) | Nothing of it is implemented here |
| UFD-008 to 011 not integrated | Contracts only |

## Modules

`registry.mjs` (operations, gates, consistency), `schema.mjs` (declared data), `machines.mjs` (states),
`qualification.mjs` (policy applied to evidence), `store.mjs` (`memoryStore`, `fileStore`), `ports.mjs`
(bridges to UFD), `core.mjs`.

Imports: Node built-ins and `provenance/` (canonical form, path rules, integrity check, envelope check).

## Data

- **Family**, **model** (logical), **revision**. A revision's id is the digest of its model, version
  label, declared data, artifacts and parents; none of these can be edited.
- `declared`: `origin{type, reference, campaignId, experimentId, runId}`, `architecture`, `framework`,
  `softwareVersion`, `format`, `modalities`, `tasks`, `capabilities`, `limitations`, `hardware`,
  `training`, `license`, `provenanceRef`, `benchmarkRefs`, `dataSources[{id,version,digest}]`,
  `description`. Absent stays absent; unknown fields and secrets are refused.
- Artifact: `{role, root, path, sha256?, size?, format?}`; `root` is a name the host maps to a directory.
- Parents: `{revisionId, relation}`, several allowed; they must already exist, so no cycle can form.
- Three kinds of information stay apart: **declared** (above), **measured** (results fetched from the
  benchmark port), **verified** (integrity, provenance, rights, answered by ports).

## Public operations

`addFamily`, `addModel`, `register`, `verify`, `addEvidence`, `definePolicy`, `qualify`, `recommend`,
`approve`, `defineChannel`, `promote`, `rollback`, `resolve`, `deprecate`, `archive`, `restore`,
`revoke`, `orphans`, `show`, `diff`, `search`, `history`, `channel`, `health`.

`search(filter, {limit, after})` filters by name, family, model, architecture, framework, format, task,
modality, version, state, origin, license, campaign, parent, qualifiedUnder, channel. Order: model
name, model id, registration order.

## Ports (all supplied by the host)

```
authority  authorize(action, actor) -> true ; isPerson(actor) -> true
storage    inspect(revision) -> [{root, path, sha256, status}]
provenance check(revision, {parents}) -> {status, reference?, verifiedParents?}
rights     decide({revision, use}) -> {outcome, reference?}
benchmarks fetch(reference) -> result with artifactSha256 ; isSealed?(digest)
anchor     latest() -> head ; record(head)
```

A missing rights or provenance port means `unknown` / `absent`, which blocks qualification.

Provided: `localStorage`, `ufdProvenance`, `modelRights`, `ufdDataRights`, `ledgerAnchor`,
`fromTrainingRun`, `fromCampaign`, `criteriaFromManifest`, `constraintsFromInventory`.

## States

```
unverified -> registered -> qualifying -> qualified -> approved
                                       \-> rejected
any standing state -> deprecated | archived | revoked ; archived -> unverified | revoked
revoked -> nothing
```

Going to `unverified`, `rejected`, `deprecated`, `archived` or `revoked` voids earlier approvals.
Promotion is not a state: a channel (for example development, candidate, staging, production) names one
revision, so a revision may serve several.

## Qualification

A policy version is immutable and pins protocol, dataset version and evaluation set digest. Criteria:
`{metric, unit?, min?, max?, maxRegression?, direction?, hardwareBound?, mandatory?, tasks?}`.
Outcomes: `satisfied`, `not-satisfied`, `not-measured`, `not-applicable`.

- A mandatory criterion not satisfied or not measured rejects; so does a policy with nothing required
  applying to the model.
- Every comparable result must pass, and must carry each mandatory measure in its unit (`missing-measurement`
  otherwise). Results of other conditions or other files are listed as refused. An attached result which
  cannot be read blocks (`evidence-unavailable`), on the candidate and on the baseline.
- Final-test and sealed-set results are never used.
- A regression bound needs a comparable baseline; without one it is not measured. With `hardwareBound`, each
  measure is compared with the baseline of the same known machine; an unpaired one is not measured.
- Integrity of every artifact, at least one weight digest, provenance (unless the policy says otherwise)
  and each required use are also conditions.

## Approval, promotion, rollback

`approve` needs a person, a passed qualification, and the digest of what was examined (files, provenance,
rights, results, baseline, policy). `recommend` records an opinion and changes nothing.

`promote` and `rollback` need a person and the `expected` current revision, then check again: no
revocation (own, ancestor, or same file digests), approved under the channel's policy, integrity,
provenance, rights, results, identical digest, hardware limits. Rollback only returns to a revision
already promoted in that channel. `resolve` re-runs the same checks: **use it, not `channel`, before
using a model.** History is never removed.

## Persistence and concurrency

One JSON document with a checksum, written by temporary file and rename, under a process lock; one
machine only; 64 MiB at most, then `store-full`. Each operation is one transaction. A decision is
refused if the revision or channel changed while it was being checked.

On every read: hash-chained journal, revision ids against contents, lineage order, approvals,
revocations and channel targets against the journal, and the anchored head.

The checksum and chain are **not signatures**. Without an anchor, someone who can write the file can
rewrite it consistently. `ledgerAnchor` records each head in the UFD-007 ledger; the host must pass the
**same ledger instance** as the rest of the server. A failed anchoring is reported by `health()` and does
not undo the change.

`health().anchored` is true only if the anchor is known to hold the present head: a new instance says false
until it has read, and stays so while the head is not anchored. `anchoring()` gives `unconfigured`,
`unknown`, `pending` or `anchored`; `reanchor` anchors again and records it. Both tell what **this instance**
last saw: after another instance writes, read (any operation) before relying on them.

A machine is known only if its `hardware` names an `id`, `machine`, `cpu` or `gpu`. `revoke` which cannot write (full, locked or failing store) throws, and the revocation still applies **in
that instance only**, until the process ends: the host must stop what uses the model and retry.

`show().standing` keeps apart `revokedDirectly`, `blockedByAncestors` and `reviewRequired`. None authorises
a use: only `resolve` does, at the time. A descendant is never reactivated.

## What "verified" means

- Integrity: the listed files have the listed size and SHA-256 at that moment. Links and junctions
  are refused. Content is streamed, never parsed or executed.
- Provenance (`ufdProvenance`): signature by the trusted key, ledger history still a prefix, and every
  weight digest named in the signed graph. **Not** that the lineage is complete or the data unchanged.
- Rights: what the port answered.

Rights and files are checked just before a decision is written, not atomically with it.

## Limits

- A derived model registered without declaring its parent escapes ancestor revocation.
- A benchmark result proves nothing about a file unless the host binds them (`artifactSha256`);
  UFD-008 results carry no file digest.
- Whoever attaches evidence may omit an unfavourable result.
- Channel constraints cover RAM and VRAM only. Latency and memory are criteria only when measured.
- Revocation stops new use through the registry; it stops no deployed system.
- Emergency revocation also requires a person.
- Lineage of formats and execution support are not checked. No load or large-registry test.

## Arbitration needed

1. **Model rights.** UFD-006 decides on data and refuses models. Choose: extend UFD-006 with model
   subjects and `inference`/`modify` uses, or add a separate authority for model licences. Until then
   `modelRights` has no `model` source and **nothing can be qualified on real UFD data**.
2. **Revocation of derivatives.** They are blocked, not marked revoked. Confirm this policy.

## Prepared, not implemented

Local and remote deployment, serving, monitoring, drift detection, periodic re-evaluation, retraining,
quantisation, hardware optimisation and distribution. A future system reads `resolve()`; re-evaluation
adds evidence and calls `qualify`; transformations register a new revision with a parent.
