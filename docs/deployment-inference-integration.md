# Model deployment and inference (UH-UFD-013)

`src/deployment-inference/` loads, serves, supervises and stops models. It decides nothing about what a model is
(UFD-012), whether it may be used (UFD-006) or where it came from (UFD-007); it asks, and refuses without an answer.

## Audit of what existed (base 04db967)

| Found | Use made of it |
| --- | --- |
| `blind-inference.mjs`: CPU kernel for `ufd-cpu-png` in a Node `--permission` child | reused unchanged as the one real engine |
| `png-sampling.mjs` | reused for preprocessing (`rgb-12x12-nearest`) |
| `provenance` artifact verification | reused before every load and sweep |
| `compute-providers.mjs` | one training job at a time; no shared reservation |
| LoRA preview in `training-service.mjs`, Bubblewrap language and vision evaluators | not reused: bound to training runs or to evaluation; no adapter here |
| `web-app.mjs` routes | unchanged; no HTTP API added |

No deployment manager, instance lifecycle, router, request queue or inference reservation existed.

## Contracts

- `createDeploymentManager({ store, engines, registry, rights, provenance, artifacts, resources, access })`
- `registry`: `describe(revisionId, channel)` → `{ revisionId, modelId, approval, restrictions, declared, artifacts }`,
  and `resolve(modelId, channel)`. `ufdRegistryPort(registry)` adapts UFD-012.
- `rights.decide({ revisionId, use: 'inference', model })` → `{ outcome, reference }`. Default: unknown.
- `provenance.check(model)` → `{ status, reference }`. Default: absent. `ufdProvenance` of UFD-012 fits as it is.
- `access.authorize(client, permission)`: `use`, `inspect`, `administer`, `load`, `stop`, `policy`. The host
  authenticates the client; this module trusts the identifier it is given.
- `resources`: `reserve({ leaseId, owner, ramBytes, device, vramBytes, identity })`, `release(leaseId, owner)`, atomic,
  and `confirm(<same request>)`: read only, `true` only while exactly that request is held. **Required.**
- `minimumIsolation`: a level, or a function giving the present one. Default `restricted-process`.
- Engine: `capabilities`, `estimate`, `supports`, `load(id, files)`, `status` (`loaded`/`absent`/`unknown`), `health`,
  `unload`, `prepare(item)`, `infer(id, prepared, { signal, parameters })`.

Applications use `discover`, `submit` → `{ requestId, done }`, `status`, `result`, `cancel`. A future local HTTP API
would map these one to one.

## Stop, reservation and reconciliation

- **Isolation.** The level required is the strictest of the host minimum and the deployment. An unknown level
  or guarantee refuses. Checked at creation, load, before offering, at acceptance and at each sweep.
- **Identity of a lease** (`identity`): request (instance), generation, owner, engine, engine version,
  architecture, model, revision and artifact fingerprint. Same key and same request: replay. Same key,
  other request: `lease-conflict`. A released key is closed (`lease-closed`).
- **Lost grant answer:** the instance is `unknown` and keeps its lease until the engine reports nothing loaded.
- **Stop** reaches the engine even if the store cannot be written; the call then throws, the durable record is
  stale, the lease is kept, and this process refuses the instance. `sweep()` completes it once writes work.
- **Deadline** (`stopTimeoutMs`): every engine and release call is bounded. Silence gives `unknown`, never
  `stopped`. `drain` decides `unknown` once a request has outlived its own timeout.
- **Release order:** `lease.releasing` receipt (evidence of absence), then the authority, then the closing record.
  A restart completes an interrupted release from the receipt.
- **Engine identity:** an instance is only asked about through an engine of the same id, `version` and
  `provider` (optional engine property).
- `resolveUnknown` is refused while the engine reports the model loaded, and for a model held in the memory of
  another process which is still running (`not-owner`).
- **Serving** needs a confirmed reservation at acceptance, before and after the engine call, and before `ready`.
  No answer refuses; an explicit `false` also makes `sweep` take the instance down. This is a check, not a fence:
  capacity lost between the check and the use only discards the result.
- A doubt raised by another manager is never lifted automatically: stop the instance and order it again.

## Contract expected from UFD-014 and UFD-015

- 014, sole reservation authority: atomic `reserve` with the full `identity`; replay only of an identical
  request; `release` idempotent, closing the key even if nothing was held (durably, fenced by generation: the
  reference authority keeps the last 10 000 keys only); a way to read what a key holds to reconcile; one budget
  for training and inference (UFD-011 still has its own accounting).
- 015: the attested isolation level behind `capabilities.isolation` and `minimumIsolation`; a bounded stop with
  identifiable proof of termination, distinct from a stop request, which is what `status` `absent` stands for
  here. Physical isolation is **not** qualified by this module.

## Engines

| Engine | Runs | State |
| --- | --- | --- |
| `ufd-cpu-png` | image classification, UFD's own linear CPU models, PNG | real, tested |
| `simulated` | nothing | tests |
| ONNX Runtime, PyTorch, llama.cpp, vLLM, TensorFlow, remote workers, GPU | nothing | only the contract above |

Formats a registry can record are not formats this module can run. Selection: declared format, framework and
version, required isolation, stated engine (the only candidate), then engine id. No substitution.

## Instance states

requested → validating → (waiting) → loading → ready ⇄ busy → draining → stopping → stopped, with `failed`,
`blocked` and `unknown`. The table is in `machines.mjs`. `blocked` never returns to `ready`. `unknown` keeps its
reservation until the engine reports the model absent, or a person states evidence (`resolveUnknown`).

## Authorisation

Verdicts: `authorized`, `revoked` (direct), `ancestor-blocked`, `awaiting-reevaluation`, `denied`, `unavailable`.
Checked at deployment creation, before loading, before offering, at acceptance, before execution, after execution,
when a result is read again, and at each `sweep()` / `notifyRevocation()`.

On a loss: the deployment is suspended, waiting requests are cancelled, running ones are aborted (`onRevocation:
abort`, default) or drained (`drain`; their results are still discarded), the instance is stopped, and capacity is
released once the engine confirms. Only a person's new `start` that passes every check lifts the suspension.

**Residual window.** The module has no timer: the host calls `sweep()` periodically and on revocation events. An
idle loaded model stays in memory until that call. A new request is checked itself. A running inference ends at its
abort, or finishes and is discarded if the loss is seen after it. A revocation after that last check is not seen.
The checks and the write that follows them are not one transaction.

## Integrity

Containment, links and digests are checked by UFD-007; the bytes hashed again at load are the bytes handed to the
engine, which gets no path. Nothing from a model is executed or deserialised other than JSON numbers.
TOCTOU: a directory swapped between the two reads can only change which file is read, not get other bytes
accepted. Files changed after loading do not change the loaded copy; the next sweep reports them and blocks.

## Isolation: what `restricted-process` is and is not

Inference runs in a child with an empty environment, Node's permission model (no file, child or worker access) and
a context without host objects. It is **not** an OS sandbox: network is not denied by the operating system, CPU is
not limited, and only the JavaScript heap is capped. The parent holds the model bytes. `sandbox` is not offered by
any engine, so a deployment requiring it is refused.

## Resources

The estimate for `ufd-cpu-png` is 128 MiB per concurrent request (one run sampled about 47 MiB); it is not
enforced, and the parent's own memory is not counted. Unknown capacity or need refuses. `budgetResourceAuthority`
controls only the budget the host gives it. **UFD-011 does not use it**: until training and inference share one
authority, the inference budget must be set aside from training by hand. Give it a `fileStore` in any persistent
setup, or leases are forgotten at restart while instance records remain.

Eviction: only an idle `ready` instance of a deployment marked `evictable` with a lower priority, lowest first.

## Requests, routing, replacement

Bounded queue per instance, limit per client, priorities (no ageing: low priority can starve), timeout,
cancellation reported as `cancel-requested` until the engine returns. Batches are one client's; requests are never
merged. Targets: instance, deployment, route or revision; the answer names the revision used. A fallback must be
configured with the `policy` permission, is authorised on its own, is traced, and is not used when the primary is
refused. `replace` checks and loads the new revision before moving the route; without room for both it refuses,
unless `stopFirst` is given, which interrupts service.

## Privacy, telemetry, persistence

Inputs and results stay in memory (last 200 answers), never in the store or events; engine error messages are
dropped, only codes leave. The store keeps configuration, states, client ids and events (last 2000).
Metrics are in memory: counts, load time, mean and maximum inference time, sampled peak memory for the real engine,
queue length. No CPU use, GPU, throughput rate, restart count or drift detection.

One checksummed file, 16 MiB, never written larger than it can be read. Deployments and instances are never
pruned: a full store refuses writes, including state changes. After restart `recover()` starts nothing; an
in-memory model of a dead process is released, everything else stays `unknown`.
