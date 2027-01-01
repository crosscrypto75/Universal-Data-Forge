# Compute provider contract

The compute registry describes where approved work runs. The training registry describes how to train. Dataset access, checkpoint lineage, and approval of a model for Blind Evaluation stay with their current services. The Training view lists resources that match the selected engine. A CPU or GPU reported by a runtime probe still needs an enabled compute adapter before UFD can dispatch to it.

## Local implementation

`GET /api/compute/providers` returns versioned providers and resources, observed host memory and threads, runnable engines with their limits, and protocols their artifacts may qualify for. Blind evaluation checks its own runtime, lineage and locked split independently. CPU is the enabled local resource. Local GPU and external GPU options remain unavailable.

The existing start and estimate endpoints accept an optional `compute` object with `providerId`, `resourceId` and `maxWallSeconds`. Older requests default to local compute on the requested device and still pass compatibility checks. The one local execution slot is shared by both training engines and validation replay. The 1–3600 second budget is a wall-clock limit per worker attempt. It starts before the worker dispatch, excludes preflight and may be followed by worker shutdown and state persistence. When the deadline expires, UFD requests cancellation, retains completed checkpoints and records the reason. Resume uses the saved provider, version, device and limit. Local dispatch has no provider invoice. Electricity and equipment cost are outside the estimate.

## Private SSH server

Install the UFD source on a trusted, dedicated SSH account on Linux with Node 24, util-linux flock and a private job root on a local filesystem. Update the remote UFD source to the current ufd-ssh-cpu-png/v2 agent with source fingerprint support before submitting new jobs. The provenance report records the worker-reported code fingerprint and the coordinator's signed dispatch receipt. Authorize a dedicated key with a forced command that runs the fixed agent, for example `/opt/node/bin/node /opt/ufd/src/ssh-compute-agent.mjs rpc /srv/ufd/jobs`. Set OpenSSH `DisableForwarding yes`, disable PTY and password authentication, and restrict the authorized key. Use a root reserved for this one UFD installation. The SSH service account must be able to write the job root. [OpenSSH forced commands and restrictions](https://man.openbsd.org/sshd.8)

Point `UFD_SSH_PROFILE` at an absolute path to a private operator-managed JSON file with `host`, `port`, `user`, `identityFile` and `knownHostsFile`. Set the two file paths to absolute paths and provision the server's host public key through a trusted channel. UFD checks the host key strictly and disables credential forwarding, agent selection and interactive prompts. The browser receives only an opaque binding, capabilities and measured hardware. [OpenSSH host-key verification](https://man.openbsd.org/ssh_config.5#StrictHostKeyChecking)

The first SSH adapter runs the existing UFD PNG classifier on a single CPU host. It observes CPU, threads, RAM and storage. NVIDIA VRAM is reported when the fixed hardware command succeeds. GPU execution is unavailable. Costs are unknown. This adapter allows one active remote worker, up to 256 PNGs, 64 MiB of authorized input and a wall-clock limit of 1–3,600 s per attempt. The worker enforces its deadline on the server. These are bounds for this adapter. They do not set limits for other computing providers or future engines.

In Training, choose a dataset assigned to a real project, lock its partitions, select the SSH CPU resource and authorize the data transfer and budget. Consent is pinned to the provider binding, project, locked split fingerprint, byte cap and expiry. The source lineage is stored on the run as a locked split identifier and fingerprint. A future immutable dataset version may supply the same binding. The transfer contains only verified bytes for selected training and validation examples plus numeric class indices. UFD and the agent both verify the file hashes. Neither test files nor answer keys are in the transfer. A sample's PNG bytes appear temporarily on the server, so use a trusted server with appropriate storage and retention.

Each attempt has a durable ID. The agent serializes creation, deposits, byte accounting, launch, cancellation and cleanup with a kernel lock. A worker holds a separate execution lock. The agent recovers a dead active attempt as a terminal failure and never replays that attempt. A legacy lease from protocol v1 requires operator verification if a prior job has no confirmed terminal state. Cleanup leaves a small receipt that prevents a delayed request from recreating the attempt.

The client rechecks the scoped transfer approval and the dataset rights before every deposit, including retries and the launch request. A lost acknowledgement leaves the local run interrupted. Reconnect to observe the original attempt and retrieve existing checkpoints. Confirmed cancellation preserves verified checkpoints for a separately authorized resume. While UFD is connected, expiry or withdrawal requests cancellation and cleanup after available checkpoints are verified locally. The server stops training at the earlier of the wall budget and the transfer expiry. A host that loses contact may retain staged bytes until UFD reconnects or an operator removes them. Explicit terminal cleanup remains available. Verified local artifacts remain available.

The SSH operator and the remote OS are inside the trust boundary. Host-key pinning authenticates the connection. Artifact fingerprints establish byte integrity against the reported checkpoint. The server can still observe submitted examples and falsify reported computations. The protocol relies on trusted server administration and provides no independent proof of execution.

For a reproducible check against a dedicated loopback SSH fixture, set `UFD_SSH_PROFILE` and run `node demo/ssh-compute.mjs`. It cuts its own TCP proxy, reconnects to the original remote attempt, validates the exported artifact and requests cleanup. The demo uses only synthetic files and a temporary application data directory.

## Provider and distributed contracts

The requirements below apply when adding private clusters, RunPod, Vast.ai, Bittensor or other providers. External GPU providers remain unavailable.

| Operation | Required contract |
| --- | --- |
| Authorize and discover | Resolve a local credential reference inside the adapter. Test scope, capability and account identity. Return stable resource IDs, supported engine/runtime versions, capacity, region and availability with observation timestamps. Keep credential values out of browser responses, job records and logs. |
| Quote and cap | Return a time-limited quote with currency, estimated compute, storage and transfer charges, billing increments and maximum liability. Record user-approved limits. Reject expired quotes and refuse dispatch if the provider cannot enforce the authorized ceiling. Record actual charges separately from estimates. |
| Approve and stage | Bind explicit permission to the provider, project, dataset version, allowed files, purpose, byte cap and expiration. Recheck rights and SHA-256 against a manifest generated by UFD. Permit only approved training and validation inputs. Keep final-test files, answer keys, unrelated files and host paths out of every transfer. |
| Submit and follow | Submit an approved engine and immutable input manifest with a stable idempotency key, authorized allocation and budget. Store provider job ID and normalized events. Reconcile lost replies before retrying and report unverifiable status as unknown. |
| Cancel and resume | Treat cancellation as pending until the provider confirms it. Resume only from a verified checkpoint with compatible engine, dataset, resource/runtime and a current budget authorization. Report which operations the provider actually supports. |
| Retrieve and verify | Download only expected artifacts within declared size bounds. Verify hashes and lineage before publishing them locally. Use approved non-executable formats. Preserve provenance, retain the last verified checkpoint on failure and enforce an explicit retention/deletion policy for remote copies. |

An adapter requires a real end-to-end test of authorization, budget enforcement, transfer refusal, cancellation and integrity before becoming selectable. Local operation does not require accounts or connectivity.

| Distributed capability | Required adapter evidence |
| --- | --- |
| Topology and allocation | Describe verified hosts, accelerators, per-device VRAM, locality, interconnect and scheduler allocations. Keep same-host links, low-latency clusters and internet-distributed resources distinct. Publish eligibility and cost evidence per resource. |
| Launcher and elastic execution | Declare supported PyTorch Distributed, DDP, FSDP, DeepSpeed/ZeRO or Accelerate versions. Schedule world size, ranks and rendezvous within the verified allocation. Provide scoped setup, failure reporting, cancellation and explicit elastic-restart semantics. |
| Sharded data and checkpoints | Stream approved train and validation shards from immutable manifests. Pin dataset version, ordering and process rank. Publish checkpoint shards with per-file digests, topology and a completion marker. Reassemble or reshard only when the adapter has a verified restore path. |
| Scale and accounting | Negotiate batch, model, accelerator and transfer budgets against the scheduler and worker evidence. No shared contract fixes a global GPU count, model size or dataset size. Job cost ceilings, versioned leases and retention policies are provider-specific. |

No multi-GPU, multi-node or paid connector is enabled in this release.
