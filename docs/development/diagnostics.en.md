# Plugin Error Handling

> English | [中文](./diagnostics.md)

[Development documentation](README.en.md) · [Error code reference](../users/reference/errors.md)

## Integrating Plugins

New plugins should throw explicit error types rather than rely on string diagnostics:

```typescript
import { EvaluatorError } from "arsi-evaluator";

throw new EvaluatorError(
  "VERIFY_RESULT_INVALID",
  "Verifier reward must be a finite number",
  { component: "custom-benchmark", operation: "read-reward" },
  { cause: originalError },
);
```

The package root exports `ErrorCode`, `ERROR_CODES`, `EvaluatorError`, `classifyError`, `normalizeFailure`, and `failureDecision`. Policies are recomputed from the registry, ignoring plugin-supplied retryable/action. `Failure` requires the full version 1 structure; validation rejects short forms, unregistered codes, inconsistent policies, unknown metadata, and arbitrary authentication fields. Storage, retry and remote import all require the same complete error record.

An attempt uses `schemaVersion: 4` in `result.json`. Error metadata in `errors[]` has its own version 1. `warnings[]` only stores phase, code and message. Check `executionStatus` for execution and `assessment` for usability. Protocols can preserve partial evidence through `context.evidence.retain`. See the [result guide](../users/reference/results.md).

Exception and warning `code` fields accept only `ErrorCode`. For errors requiring distinct handling, declare them in `ERROR_CODES` before updating throw sites and consumers. Avoid private framework codes or alias conversion tables. Harbor and other plugins directly use standard codes such as `TASK_DATA_INVALID` and `BENCHMARK_UNSUPPORTED`.

Keep OS errno, external SDK exception names, HTTP statuses, and process exit codes in `cause` or `details`; adapters classify them in operation context. Do not send SDK exception names as Pi/Ray protocol `code`. Owned protocols reject unregistered codes; old framework codes are no longer converted, so new plugins cannot depend on them for policy.

## Read-only service checks

A domain or benchmark can return the following from `diagnostics.requirements`. The host merges identical declarations. Two targets for the same name are an error. Use a public readiness endpoint with no credentials, query or fragment. The probe sends a HEAD request without following redirects. It never starts or stops collection.

```ts
return { endpoints: [{ name: "memory", url: "https://memory.example.org/ready" }] };
```
