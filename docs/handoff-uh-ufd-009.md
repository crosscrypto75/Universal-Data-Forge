# Handoff UH-UFD-009: hardware discovery and resource planner

Branch `mission/uh-ufd-009-hardware-resource-planner`, from `44040cf`. New files only. Not pushed,
merged or rebased. Contract and assumptions: [resource-planner-integration.md](resource-planner-integration.md).
Local inventory: [hardware-inventory-uh-ufd-009.json](hardware-inventory-uh-ufd-009.json).

## Audit of `44040cf`

Existing: one local CPU compute resource, CPU/RAM and Windows GPU names, Python package versions, a
PyTorch probe that runs an operation per CUDA device, `nvidia-smi` in the SSH agent, and a resource
forecast for the ResNet-18 adapter only. Reused: `engineRegistry().status()` (demo and provider) and
the SSH inventory format. Missing: multi-source inventory, general estimates, multi-device analysis.

## Codex's branch

`mission/uh-ufd-003-web-ui` was at `bcfb7b7`, ahead of `44040cf`, when this started. Its changes
touch no file added here. Its agent's `discover()` returns the same fields as at `44040cf`.

## Results

Windows 10, Node 24.14.0. Baseline before any change: 106 tests, 106 passed, 0 skipped.
Final: 123 tests, 123 passed, 0 skipped (106 existing + 17 new).

## Synthetic tests versus real validation

Real, on one machine (`node demo/hardware-inventory.mjs --frameworks`): Node system information,
Windows CIM, `nvidia-smi` (GeForce GT 540M, 1 GiB, driver 388.57), unavailability of `rocm-smi` and
`xpu-smi`. The machine has an Intel i5-2410M and HD Graphics 3000. No PyTorch device was found, so
nothing there is `verified`.

Synthetic only: Linux `/proc`, macOS, AMD and Intel tool parsers (written from their expected JSON
layout, never run against the tools), remote inventories, PyTorch CUDA devices, every multi-GPU case.

No estimate was checked against a real training or inference.

## Known limits

- No NPU or TPU discovery; they can only be declared.
- Interconnect topology and bandwidth are not discovered, only accepted when declared.
- Windows reports no usable GPU memory without a vendor tool, so such GPUs stay `unknown`.
- Identical cards described by two tools are paired by order.
- A local CPU verdict assumes PyTorch; without it the plan says `framework-not-detected`.
- Estimates suit transformer shapes. Convolutional models need a measured activation size.
- Inventories are snapshots: free memory and storage change.
- Commands use fixed install locations; a tool installed elsewhere is reported `unavailable`.
  The Windows location is derived from `SystemRoot` and `ProgramFiles`, trusted as host settings.
- On this slow host the Windows query exceeded 8 s when run with other probes; the limit is 20 s.

## For review

- Check the estimation heuristics before showing them to users.
- UFD-005 to UFD-008 are not dependencies. UFD-007 and 008 hardware fields could be filled from an
  inventory at integration.

## Corrections (CLAUDE-UFD-COR-001)

Commits `106e138`, `436ceda`. Dot findings B009-01 to 04 corrected. B009-X1 and X2 are corrected on
the planner side only (`deviceEstimate`): the UFD-010 adapter still shows both until it calls it.
Contract changes are in `resource-planner-integration.md`. Tests: `node --test` 132 passed, 0 failed.
Regressions: `test/resource-planner-corrections.test.mjs`.

Third cycle (authorised exceptionally): commit `039c125`. Announced savings are computed on the
reserved figures, `shared` and `unified` agree, contradictions follow renamed devices. Its
counter-review confirmed no defect in these. Tests after it: 135 passed, 0 failed.

B009-X1 and B009-X2 are **not closed** until the UFD-010 adapter uses `deviceEstimate` (planned for
COR-002, not started).

Residual limits:

- Not reproduced, read only: `memory.unified: true` with a device declared `dedicated` is not reported
  as a contradiction; a model name that prefixes another followed by a dot could share its conflict.
- One reviewer run during the second cycle reported 131/132, test not captured. Not seen again in
  later runs; logs of the latest are kept outside the repository.
- Shared-memory reservation takes the larger need, assuming no simultaneous host staging copy.
- No estimate was calibrated against a measurement; no GPU was used.
