# Resource planner: integration contract

Module `src/resource-planner/`, entry point `index.mjs`. Node built-ins only and no import of other
UFD modules. It advises; it never selects, reserves, configures or starts anything.

## API

| Function | Purpose |
| --- | --- |
| `discover(providers, { timeoutMs })` | run providers, merge, report each as `ok`, `unavailable`, `timeout` or `failed` |
| `defaultProviders({ storagePath, platform, engineStatus })` | local providers for this platform |
| `fromRemoteInventory(raw)` | strict conversion of the SSH compute agent's inventory, all `declared` |
| `mergeInventory([{ source, level, observation }])` | merge observations of one host |
| `estimateResources(workload)` | memory and storage ranges with assumptions and missing inputs |
| `planResources({ inventory, workload, safetyMargin })` | verdicts per device, multi-device strategies, recommendations |
| `deviceEstimate(plan, deviceId)` | verdict and reservation figures of one device, for admission |

A provider is `{ id, level, collect() }`. Levels are `declared`, `detected`, `verified`; an
observation cannot claim more than its provider's level. Errors are `PlannerError` with `code`:
`invalid-inventory`, `invalid-workload`, `command-not-allowed`, `tool-unavailable`,
`unreadable-output`.

## Observation

Groups `host`, `cpu`, `memory`, `storage`, `software`, `accelerators[]`, `links[]`; see
`validate.mjs` for the allow-list. An inventory stores each value as `{ value, level, source }` and
each runtime or precision as `name: level`. An accelerator's `reportedBytes` is informative and
never used as capacity. `stableId` is a truncated hash of a hardware identifier: remove it before
publishing a report.

## Workload

Required `mode` (`inference`, `full-training`, `lora`, `qlora`, `head-training`), `parameters`,
`weightPrecision`. Optional: `modality`, `trainableParameters`, `computePrecision`, `optimizer`,
`hiddenSize`, `layers`, `heads`, `batchSize`, `gradientAccumulation`, `contextLength`, `imageSize`,
`patchSize`, `activationBytesPerSample`, `gradientCheckpointing`, `loraRank`,
`loraTargetsPerLayer`, `checkpointsKept`, `saveOptimizer`, `datasetBytes`, `scratchBytes`.

## Verdicts

Per device: `compatible-by-estimate`, `compatible-with-conditions` (read `conditions`), `unknown`,
`insufficient` (the lower bound already exceeds a total capacity or free storage). The plan's verdict
is the best device's (`verdictScope: 'best-device'`). Multi-device strategies are at best conditional,
or `not-applicable`; a common shortage (storage, host memory) makes them `insufficient`, and an
accelerator whose memory type is unknown is never counted as a private memory (`unknown` when two
private memories cannot be established).

Each assessment has `memory`: `host` (CPU), `dedicated`, `shared` or `unknown`.

## Admission (roles)

The planner estimates and recommends; the resource controller (UFD-014) reserves; the sandbox manager
(UFD-015) applies the physical limits available. The planner is not a second allocation authority.

An experiment planner must take its figures from `deviceEstimate(plan, deviceId)`, never from
`plan.verdict` or `plan.estimate`. It returns `{ verdict, device, memory, ramBytes, vramBytes,
storageBytes, seconds: null, cost: null }`, with the safety margin applied:

| memory | ramBytes | vramBytes |
| --- | --- | --- |
| `host`, `shared` | max(device need, host need) | 0 |
| `dedicated` | host need | device need |
| `unknown` | max(device need, host need) | device need |

The verdict, headroom and risk of an assessment are computed on these same figures
(`requiredBytes` of the CPU or a shared memory covers the host need too).

An unknown device id gives `unknown` with null figures. An incomplete estimate gives null figures, and
an unknown dataset size a null `storageBytes`. A memory type that sources contradict is `unknown`;
`shared` and `unified` name the same memory and do not contradict each other. The UFD-010 adapter
`estimateFromResourcePlan` does not call it yet: that change belongs to UFD-010.

## Recommendations

Each change carries `verdictAfter`, `targets` (`[{target, verdictAfter, requiredUpperBytesAfter,
ramBytesAfter, vramBytesAfter, savedRamBytes, savedVramBytes}]`, the figures of `deviceEstimate`) and
`requiredUpperBytesAfter` for `requiredUpperTarget`. A saving can be zero, or negative; figures are
null when the estimate is incomplete. Only `savedRamBytes` and `savedVramBytes` announce a saving.

## Capacities

Free space above the total, within one observation or after the merge, is dropped (unknown) and
listed in `conflicts` with `reason: 'available-exceeds-total'`.

## Estimation assumptions

- Weights: parameters × bytes per precision, +5%; quantized weights up to +30%.
- Gradients: fp32 for adapters and heads, compute precision for full training.
- Optimizer per trainable parameter: SGD 0, momentum 4, Adam/AdamW 8 bytes.
- LoRA: `2 × rank × hidden × layers × targets` (4 targets) unless trainable parameters are given.
- Activations (transformer shape): training 6 to 16 × tokens × hidden × layers, plus attention
  matrices in the upper bound; inference 1 to 4 ×. Checkpointing keeps 25% to 60%. A measured
  `activationBytesPerSample` replaces this (±30%).
- Runtime overhead 256 MiB to 1.5 GiB on the device; host adds weights and up to 1 GiB of buffers.
- Checkpoints: 3 by default, plus one during atomic replacement.
- Safety margin 15% on the upper bound.

These are planning heuristics. None was calibrated against measurements on this project.

## Compute Manager wiring

Training exposes the advisory panel through `GET /api/compute/inventory` and `POST /api/compute/plan`. Local inventory is refreshed after 30 seconds. SSH uses the existing authenticated provider probe and its observations remain declared. On restart the inventory is measured again. A planned GPU is not marked usable unless the execution manager exposes it.

The existing ResNet-18 forecast in `training-service.mjs` uses measured history and remains the
reference for that adapter.

## Memory pool evidence

A dedicated label is descriptive. An unconditional estimate based on separate capacity requires verified, different `memory.poolId` and accelerator `poolId` observations in the same inventory from a common verifying source. Missing evidence produces `memory-pool-separation-unverified`. An identical verified pool is treated as shared. Sources without matching stable device identifiers stay separate. Conflict attribution uses the inventory-scoped device ID and field, even when labels repeat. The estimate and device ID must come from the same snapshot.
