# Resource ownership, cleanup and recovery

[中文](resource-lifecycle.md) · [Architecture](architecture.en.md) · [Artifacts](../users/reference/artifacts.md)

An evaluation may use a service that someone else runs and create several containers of its own. The framework decides which operations it can stop and when files are safe to copy. The domain decides how to use those resources and interpret the result.

## Set the time limits

```yaml
run:
  timeoutSeconds: 600
  cleanupTimeoutSeconds: 120
```

The first setting covers work on a unit. Normal profile export uses the remaining execution time and the domain's `exportTimeoutSeconds`. The second limits the total wait for cleanup at the end of an attempt. Two sequential releases taking 33 seconds each fit within the default 120 seconds.

After timeout, cancellation or finalization, all remaining actions share a monotonic deadline. The framework reserves the smaller of one quarter of the allowance and 30 seconds for release. Ray waits at least 90 seconds for cancellation and allows at least 30 seconds beyond cleanup for sealing and transfer. The default is 150 seconds.

## Reuse an environment across stages

```mermaid
sequenceDiagram
  participant A as Attempt
  participant E as Environment
  participant P as Performance
  participant D as Profiling
  A->>E: Create environment
  A->>P: Acquire driver
  P-->>A: Finish load and return observations
  A->>A: Save checkpoint and stable files
  A->>D: Reuse environment with a new session
  D-->>A: Stop capture and confirm
  A->>E: Release environment
  A->>A: Verify and commit files
```

Each `runStage({ id }, fn)` gets a sequence number. The framework closes its resources when it ends. Use `activity(name, fn)` for timing, progress and cancellation within one stage. A solver may make many requests in that stage. Environment requests declare `access` explicitly. Use `executionAccess` for public input and `privateAccess` for private validation. Stage names grant no credentials. Only the authorized runtime slot receives native authentication. The benchmark factory has no access to that instance.

| Where to acquire | Lifetime | Example |
| --- | --- | --- |
| `stage.resources` | One stage | Load generation session |
| `context.resources` | One attempt | Container reused across steps |
| Declared `worker` | One worker | Rebuildable node cache |
| Declared `run` | One run | Temporary inputs reused across concurrency levels |

Declare the key, scope, sharing mode and state of each shared resource. Acquire exclusive leases in declaration order. Deployments that cannot share across attempts reject those declarations. Stateful resources constrain recovery.

## Choose the correct ownership

| Ownership | API | What may be released |
| --- | --- | --- |
| `owned` | `create` and `cleanup` | Only containers, processes, files or jobs created by this evaluation |
| `borrowed` | `acquire` and optional `returnLease` | Return access and preserve the service, device, model, cache or data |
| `operation` | `target`, `control`, `start` and `cleanup` | End only the identified operation while control can be verified |

```mermaid
flowchart LR
  S[Stop writers] --> C{Stopped?}
  C -->|Confirmed| E[Collect evidence]
  C -->|Unknown| Q[Quarantine files]
  E -->|Success or failure| R[Release owned resources]
  Q --> R
  R --> L[Return leases]
```

[Cleanup actions](../../src/core/contracts/resources.ts) can implement `stop`, `confirm`, `collect` and `release` separately. In `resources.plan`, `after` waits for completion and `requires` requires success. For example, workspace export requires confirmation that writing stopped. Container release can proceed even if export failed. Declare independent actions separately so they can proceed concurrently.

Call `evidence.checkpoint` when a stage completes. Use `retain` to add partial results during interruption. Neither can overturn a final timeout or cancellation. Only stable copies can enter the official inventory.

## Control server profiling

```yaml
evaluation:
  collect: all  # Run separate performance and profiling passes.
  profiling:
    preset: full  # Include host metrics alongside device metrics and timelines.
    exclusive: true
    exportTimeoutSeconds: 600  # Allow up to 10 minutes for the profile export.
```

Set `exclusive: true` only when the deployment reserves that window for this evaluation. Ordinary load, read-only monitoring and sampling without global controls need no such authorization. With SSH, acquire control on the service node. For remote control via shared storage, specify a stable `profiling.controlTarget`. All participants must use the same controlled capture root, including clients using different forwarded addresses.

The adapter creates `.arsi-profile.control` exclusively and verifies its owner again before stopping. An explicit start rejection sends no stop request. After a lost start response, a stop is allowed only while control can be verified. An unconfirmed stop leaves the record in place and blocks further load. Have the service owner verify actual state and ownership. Never steal a stale lease or clear the capture root. This mechanism coordinates cooperating clients only.

## Inspect and recover a run

1. Follow `results.jsonl` to `result.json`. Inspect `executionStatus`, `assessment`, `cleanupStatus` and `collection.status` independently. A valid zero differs from an unavailable assessment.
2. Inspect `cleanup.issues` for failed or skipped actions. Unconfirmed cleanup blocks dispatch. Evidence can be missing after successful release. See `files.json` under `missing`.
3. A `cleanup.quarantine` value such as `host/arsi-xxxxxx` identifies the execution node. Under its system temporary directory, open `arsi-xxxxxx/quarantine/arsi-xxxxxx.json` and follow `root` to the workspace. Leaving it in place preserves open handles. The adjacent `resource-state/` contains environment identity digests and ownership. Node retention policies apply. Quarantined files stay out of official downloads and published results.
4. Verify container labels, process creation identity or remote job fingerprints before recovery. Leave unresolved resources alone. For resumable protocols, checks run before recovery. The manifest records `resourceRecoveries` separately from original attempts. Start a fresh run for live service measurements.

## Extend the framework

The [memory example](../../tests/fixtures/memory/plugin.mjs) calls `registerDomain` with `components`, `configuration`, `execution` and `results`. The configuration resolver uses `configCatalog()` to read profiles and explicit configuration tables. The registry keeps execution factories. The example starts a run-scoped listener, borrows an address, opens a write session, retrieves and evaluates. Look under `observations/` and `metrics/quality/recall.json`.

Domains and benchmarks can provide `reporting.sections`, `unitReports` and `diagnostics.requirements`. Metrics can supply report content. Markdown sorts contributions by order and identifier. Offline rebuild loads reporting components without starting the workload. Diagnostics only probe read access. See [adding a domain](add-domain.en.md) and [plugin development](plugins.en.md).

## Access and restart recovery

Supply the same `EnvironmentAccess` during preparation and execution. Both the host and provider check material visibility, workspace and input access, network, installation, mounts, execution user, authentication and outputs. Public environments reject private build contexts. Private validation cannot install an executor or bind its native login. Only trusted host adapters can grant authentication. Local runs under the host account and rejects requests for enforced offline or read-only isolation.

Each execution node keeps private version 1 receipts under `$HOME/.arsi-evaluator/resource-state/<attempt-digest>/`. Receipts identify the attempt, scope, owner, provider, operation and target digest. Ray does not download these files.

1. Inspect the original node and validate attempt identity and directory permissions. An absent receipt alone cannot confirm termination.
2. On Linux, verify boot ID, process group, session and creation time before signalling the process group. Windows uses job objects. AISBench also checks the job fingerprint, restart token and supervisor identity, including immediately before escalation.
3. Confirm writers first, then check the canonical path, owner, inode and creation time of the temporary workspace. Docker can change device numbers across restarts. Use a device number as a fallback only when creation time is unavailable. Preserve unresolved resources. Never reclaim by PID, path prefix or lock age alone.
4. Global profiling requires explicit exclusivity and a matching lease version, target and owner. A controller crash does not transfer control. Have the service owner check the previous controller and recording window before reconciling a stranded lease.

A provider implements `recoverResource(record, signal)` and returns `confirmed`, `unknown` or `unhandled`. Only confirmation retires the receipt. Collection errors are recorded separately from release failures.

## Recovery acknowledgements and node storage

Local recovery checks the run, unit, attempt, provider, resource ID and target digest. After provider confirmation the node renames the receipt to `.confirmed`. It removes that marker only after saving the proof in `resourceRecoveries[].proofs` in the manifest. A restart can finish this sequence safely. Each new receipt needs its own confirmation. An empty directory alone proves nothing.

Ray dispatches recovery separately, even with no pending units. After a raylet restart the same host and private `owners/<attempt-id>.json` must identify the original attempt. If no unique owner responds, dispatch pauses and recovery remains unconfirmed. Rejoin the original worker with its storage and receipts intact. Recovery preserves previous scores. Upgrade coordinator and workers together to dispatch protocol version 6.

When the Docker daemon and worker run in separate containers, mount the same private writable directory at the same absolute path in both. Ray uses `workspaces/` under the node's `outputRoot`. The toolbox sets up the shared path automatically. For other deployments set `EVALUATOR_WORKSPACE_ROOT` outside the published run directory. Before creating a task container, a short-lived probe container reads and returns a random marker through the mount. Failed checks block creation. Unconfirmed writers remain isolated on the worker.
