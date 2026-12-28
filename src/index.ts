export { collectCredentialReferences, isCredentialName, checkCredentialUrl } from "./config/credentials.js";
export * as solverResourceFormat from "./domains/harness/solvers/resource-format.js";
export { solverArgumentKind } from "./runtimes/shared/runtime-source.js";
export { bindHarnessSource, fixedHarnessRuntimeIdentity } from "./domains/harness/solvers/runtime-operations.js";
export { resolveRuntimeProject } from "./domains/harness/solvers/git-project.js";
export type {
  HarnessRuntimeRequest, HarnessRuntimeInspection, HarnessRuntimeLock, HarnessRuntimeLockRequest,
  HarnessRuntimeExport, HarnessRuntimeExportRequest, HarnessRuntimeOperations,
} from "./core/contracts/solver-runtime.js";
export { inspectHarnessRuntime, lockHarnessRuntime, exportHarnessRuntime, resolveSolverRuntime, resolveSolverRuntimeFile } from "./application/solver-runtime.js";
export {solverCapabilities,solverNames,normalizeCapabilities} from "./domains/harness/solvers/capabilities.js";
export {resolveSolverResources} from "./domains/harness/solvers/resolve-resources.js";
export { solverResourceRoles, readSkillSnapshot } from "./domains/harness/solvers/resources.js";
export { renderReportSection } from "./plugins/reporters/blocks.js";
export { executionAccess, privateAccess, assertEnvironmentAccess } from "./core/validation/environment-access.js";
export { assertAttemptRecord } from "./core/results/record-validation.js";
export type * from "./core/contracts/hardware.js";
export { nativeArguments } from "./core/validation/native-args.js";
export type { InferenceTargetAdapter } from "./domains/inference-engine/inference-target.js";
export { serviceMetricFiles, type MeasurementSeries } from "./domains/inference-engine/metrics/files.js";
export { serviceDiagnosticSection } from "./domains/inference-engine/metrics/agentx-measurement-files.js";
export { inferenceServiceRoot } from "./runtimes/shared/inference-endpoint.js";
export { checkInferenceService, runPythonProbe } from "./runtimes/agentx/service-probe.js";
export { captureServiceProfile } from "./runtimes/agentx/service-profile.js";
export { serviceProfileMeasurements, collectionEvidence as validateServiceEvidence, parseProfileConfig as parseServiceProfile, type AgentXProfileConfig as ServiceProfileConfig } from "./domains/inference-engine/benchmarks/shared/service-collections.js";
export type * from "./core/contracts/task.js";
export { parseTaskAttachments, parseInputModalities } from "./core/validation/multimodal.js";
export type * from "./core/contracts/result.js";
export type * from "./core/contracts/errors.js";
export { EvaluatorError } from "./core/errors/evaluator-error.js";
export { VerificationError } from "./core/errors/verification-error.js";
export { ERROR_CODES, type ErrorCode, type ErrorDefinition } from "./core/errors/registry.js";
export { classifyError, normalizeFailure, type ErrorContext } from "./core/errors/classify.js";
export { failureDecision } from "./core/policies/error-policy.js";
export type * from "./core/contracts/benchmark.js";
export type * from "./domains/harness/contracts/benchmark.js";
export type * from "./domains/harness/contracts/task.js";
export type * from "./domains/harness/contracts/result.js";
export type { VerifyResult } from "./domains/shared/verdict.js";
export type * from "./core/contracts/experiment-commands.js";
export type * from "./core/contracts/environment.js";
export type * from "./core/contracts/image-cleanup.js";
export type * from "./domains/harness/contracts/solver.js";
export type * from "./core/contracts/metrics.js";
export { resultIndex } from "./core/results/result-index.js";
export { findUnit, planLayout } from "./core/results/layout.js";
export { resultDirectory, unitDirectory, findEvidence } from "./core/artifacts/artifacts.js";
export { measurementDirectory } from "./domains/inference-engine/benchmarks/layout.js";
export type * from "./core/contracts/reporter.js";
export type * from "./core/contracts/run-store.js";
export type * from "./core/contracts/observations.js";
export { OBSERVATION_KIND, OBSERVATION_BYTES, inlineObservationText, isModelRequest, parseObservations } from "./core/artifacts/request-observations.js";
export type * from "./core/contracts/plugin-extension.js";
export type * from "./core/contracts/scheduler.js";
export type * from "./core/contracts/preparation.js";
export { createPreparationRound, runPreparationRound } from "./core/preparation/preparation-round.js";
export type * from "./domains/harness/contracts/verifier.js";
export type * from "./core/contracts/config-transport.js";
export type * from "./domains/harness/contracts/verification-runtime.js";
export type { CliOverrides, ProtocolName, ModelConfig, ReasoningEffort, Selection, ComponentSelection, EffectiveConfig, RuntimeAuth } from "./core/contracts/config.js";
export type { DEFAULT_LOCAL_CONCURRENCY, DEFAULT_METRICS, KNOWN_APIS, KNOWN_PROVIDERS } from "./config/defaults.js";
export type { assertJsonValue, expectNonEmptyString, expectPositiveInteger, expectPositiveNumber, expectRecord, parseSelection, rejectUnknown } from "./core/validation/input.js";
export type { assertServiceBindings, runtimeBinding, runtimeSelection } from "./core/policies/service-bindings.js";
export type { LoadedConfig } from "./config/loaded.js";
export { loadConfig } from "./application/config.js";
export { resolveConfig, parseUserConfig, type UserConfig } from "./config/public-experiment.js";
export { nativeAuthStatus } from "./application/native-auth.js";
export type { NativeAuth } from "./core/contracts/config.js";
export type { GatewayInput } from "./config/model-gateway.js";
export type { ConfigOrigins, ConfigResolution } from "./config/resolve.js";
export type { ServiceInput, BenchmarkSelection, PluginSelection, EnvironmentInput, SchedulerInput } from "./config/user-schema.js";
export { readProfileDirectory } from "./infrastructure/profiles/read.js";
export { parseConfigProfile } from "./config/profile-schema.js";
export type { ConfigProfile, ProfileDefaults, ProfileLayer, ProfileRole, ConfigCatalog } from "./config/profile-schema.js";
export { redactSecrets } from "./config/redact.js";
export { redactDiagnostic, redactEvidence } from "./core/errors/diagnostics.js";
export type { PluginConfigValidator, PluginFactory, PluginFactoryContext, PluginRole, PreparedPlugin, RoleImplementations } from "./core/contracts/plugin.js";
export { bootstrap, type BootstrappedComponents } from "./application/plugins/bootstrap.js";
export type { EvaluatorRegistry } from "./application/plugins/registry.js";
export {
  Evaluator, EvaluatorRunError, type EvaluationResult, type EvaluatorRunOptions,
  type DoctorOptions, type DoctorReport, type InspectOptions, type InspectionReport, type CleanupOptions,
} from "./application/evaluator.js";
export type { ProgressEvent, ProgressListener, LiveProgress } from "./core/progress/progress.js";
export type * from "./core/contracts/activity.js";
export type * from "./core/contracts/components.js";
// Reusable authoring helpers used by independently packaged protocol plugins.
export { assertAtif } from "./core/artifacts/read-atif.js";
export { buildFileManifest } from "./core/artifacts/artifacts.js";
export { fingerprintConfig } from "./core/results/run-manifest.js";
export { assertSourceLock } from "./core/results/source-lock.js";
export { checkedPath, evidencePath } from "./core/artifacts/artifacts.js";
export { DatasetCache } from "./infrastructure/datasets/cache.js";
export { withDatasetActivity } from "./infrastructure/datasets/activity.js";
export { GitBlobCache, gitBlobHash } from "./infrastructure/datasets/sources/github/blob-cache.js";
export { parseGitTree, type GitTreeEntry } from "./infrastructure/datasets/sources/github/tree.js";
export { writeGitFile } from "./infrastructure/datasets/sources/github/files.js";
export { GitLfsCache, parseGitLfsPointer, type GitLfsObject } from "./infrastructure/datasets/sources/git-lfs.js";
export { GitHubLfsSource, type GitHubLfsSourceOptions, type GitHubLfsTransport } from "./infrastructure/datasets/sources/github/lfs.js";
export { DockerImageArchiveLoader, type DockerImageArchive } from "./infrastructure/containers/image-archive.js";
export { readRows } from "./infrastructure/datasets/input-readers/rows.js";
export type { DatasetRecordSource } from "./infrastructure/datasets/record-source.js";
export { DefinedBenchmark } from "./domains/harness/benchmarks/definitions/defined-benchmark.js";
export { planBenchmarkRun } from "./domains/harness/benchmarks/plan-run.js";
export type { BenchmarkDefinition, BenchmarkRecord, DefinedTask, BenchmarkDefinitionContext } from "./domains/harness/benchmarks/definitions/benchmark-definition.js";
export { DockerEnvironment, type DockerEnvironmentOptions } from "./plugins/environments/docker/environment.js";
export { PINNED_NODE_IMAGE, type DockerCommand } from "./infrastructure/containers/runtime-contract.js";
export { runDockerCommand } from "./infrastructure/containers/command.js";
export { runEngine, type EngineInput } from "./application/run-engine.js";
export { rebuildReport, saveReport } from "./application/report/index.js";
export { SimpleAgentSolver, SimpleAgentError } from "./domains/harness/solvers/simpleagent.js";
export {
  HarborBenchmark,
  createHarborSource,
  parseHarborConfig,
  type HarborConfig,
  type HarborTransport,
} from "./domains/harness/benchmarks/protocols/harbor/index.js";
export { validateStateProfile, HarborTaskError, type HarborStateProfile } from "./domains/harness/benchmarks/protocols/harbor/compatibility.js";
export { TransferClient, removeUploadedAttempt, type TransferClientOptions } from "./infrastructure/transfer/client.js";
export { DirectoryReceiver, type AcceptUpload } from "./infrastructure/transfer/receiver.js";
export { startTransferReceiver, type ReceiverServerOptions } from "./infrastructure/transfer/https.js";
export {
  TransferError,
  validateUploadManifest,
  validateReceipt,
  uploadDigest,
  type UploadManifest,
  type UploadReceipt,
} from "./infrastructure/transfer/protocol.js";
export { createDistributedReceiver } from "./plugins/stores/distributed-receiver.js";

export { parseDockerPlatform, resolveDockerPlatform, PlatformCapabilityDetector, type DockerPlatformSelection, type PlatformResolution } from "./infrastructure/containers/platform.js";
export { HarborShellVerifier, parseRewardEvidence } from "./domains/harness/verifiers/shell.js";
export { HarborPythonVerifier, parsePythonVerifierConfig } from "./domains/harness/verifiers/python/index.js";
export { loadGenericHarborTask } from "./domains/harness/benchmarks/protocols/harbor/task.js";

export { identifyNetworkFailure, type NetworkStage, type NetworkEvidence } from "./core/errors/network-failure.js";
export type { NetworkAccess, NetworkDocument, NetworkSettings, NetworkProxy, NetworkLocation, NetworkSnapshot, ImageAcquisition, ImageRequestContext } from "./core/contracts/network.js";
export { resolveRunStatus } from "./core/results/unit-result-resolver.js";
export type { ReportingFactoryContext, FactoryContext, ServiceBinding } from "./core/contracts/plugin.js";
export type { Deployment } from "./config/deployment.js";

export { bindService, bindComponentService } from "./core/contracts/plugin.js";

export { attemptStatus, attemptTimeoutKind, isEvaluationComplete } from "./core/results/evaluation-outcome.js";

export { parseKernelContract, parseKernelAssessment, kernelContractDigest, KERNEL_CHECK_IDS, KERNEL_ENVIRONMENT_FIELDS, KERNEL_TENSOR_DTYPES } from "./domains/operator/benchmarks/kernel/strict.js";
export type { KernelContract, KernelAssessment, KernelCheck, KernelEffectiveProtocol, KernelEnvironment, KernelTensorDtype } from "./domains/operator/benchmarks/kernel/strict.js";

export { parseKernelTimingEvidence, auditKernelTimingSample } from "./domains/operator/benchmarks/kernel/timing.js";
export type { KernelTimingEvidence, KernelTimingSample, KernelTimingRow } from "./domains/operator/benchmarks/kernel/timing.js";

export { TrajectoryWriter } from "./core/artifacts/trajectory.js";

export type { UnitSource, StageContext, StageIdentity, Protocol, ProtocolContext, ProtocolIdentity, EvaluationProtocol, ResultCodec, PreparedUnit } from "./core/contracts/protocol.js";
export type * from "./domains/inference-engine/workload.js";
export type * from "./core/contracts/component.js";
export type * from "./core/contracts/resources.js";
export { operationResources } from "./core/resources/scope.js";
export { componentValue } from "./core/contracts/component.js";
export type { ProtocolInput, ProtocolConfiguration, NormalizedEvaluation } from "./config/profile-schema.js";
export { solverContract, verifierContract } from "./domains/harness/contracts.js";
export { driverContract } from "./domains/inference-engine/contracts.js";
export { inferenceResult, type InferenceResult } from "./domains/inference-engine/result.js";
export { harnessResult, type HarnessResult } from "./domains/harness/result.js";
export type { OperatorBenchmark, PreparedOperatorTask } from "./domains/operator/contracts.js";
export { operatorResult } from "./domains/operator/benchmarks/protocol.js";
export type { DomainDefinition } from "./application/plugins/domain.js";
export type * from "./core/contracts/diagnostics.js";
export {inspectResources as inspectHarnessResources} from './domains/harness/solvers/capabilities.js';
export { exportPortableArtifact, type PortableArtifactReceipt } from "./application/export-portable-artifact.js";
export { openHarnessEvidence, compareHarnessRuns, type HarnessEvidenceOptions, type HarnessEvidence, type HarnessField } from "./domains/harness/evidence/query.js";
export type { StepQuery, EvidencePage, EvidenceRange } from "./domains/harness/evidence/steps.js";
export { EvidenceReadError, type EvidenceIssue } from "./plugins/stores/evidence-reader.js";
export { publicText as publicEvidenceText, publicPrompt as publicEvidencePrompt } from "./domains/harness/evidence/safety.js";
export { projectHarnessEvidence, harnessTraceRecord } from "./domains/harness/evidence/projection.js";
export { analyzeHarnessTools, emptyToolStats, type ToolStats } from "./domains/harness/evidence/tools.js";
export type { HarnessOutcome, VerificationEvidence } from "./domains/harness/evidence/assessment.js";
export type { HarnessDisclosure, HarnessObservations, HarnessPreview, HarnessStage, RuntimeObservation, CompactionEvidence } from "./domains/harness/contracts/observations.js";
export { isHarnessPreview } from "./domains/harness/evidence/validation.js";
export { projectLiveHarness } from "./domains/harness/evidence/live.js";
export { summarizeHarnessResource, type HarnessResourceTarget, type HarnessResourceSample } from "./domains/harness/evidence/resource-summary.js";
export { compareHarnessCases, summarizeHarnessSamples, type HarnessSample, type ComparisonConditions,
  type ControlledChange, type HarnessCondition } from "./domains/harness/evidence/comparison.js";
