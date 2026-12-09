/**
 * Iron Reasoning: local-first, model-agnostic reasoning substrate.
 *
 * Barrel exports. The IJ source repository is not present in this folder;
 * these are scaffold contracts and safe skeletal implementations, not a
 * functional IJ integration. See docs/adr/0001 for the discovery blocker.
 */

// Configuration
export {
  DEFAULT_FEATURE_FLAGS,
  resolveFeatureFlags,
  requireFlag,
  isFeatureFlagName,
} from "./config/feature-flags.js";
export type { FeatureFlags, FeatureFlagName, FlagOverride } from "./config/feature-flags.js";

// Domain: money
export {
  money,
  addMoney,
  subtractMoney,
  balancesEqual,
  isZeroMoney,
  isNegativeMoney,
  isMoneyString,
  assertMoneyString,
  MONEY_SCALE,
} from "./domain/money.js";
export type { Money, MoneyString } from "./domain/money.js";

// Domain: reasoning units
export { isBoundedLoop } from "./domain/reasoning-unit.js";
export type {
  ReasoningUnit,
  ReasoningUnitBase,
  BoundedLoopUnit,
  ReasoningUnitKind,
  UnitRunStatus,
  UnitRunOutcome,
} from "./domain/reasoning-unit.js";

// Domain: graphs
export type {
  ReasoningGraph,
  GraphMetadata,
  GraphLifecycle,
  VerificationContract,
  VerificationCheck,
} from "./domain/graph.js";

// Domain: evidence
export type { EvidenceReference, EvidenceBinding, EvidenceKind } from "./domain/evidence.js";

// Domain: limits
export { GLOBAL_LIMIT_BOUNDS, validateLimitsWithinBounds } from "./domain/limits.js";
export type { ExecutionLimits, LimitName } from "./domain/limits.js";

// Domain: capabilities
export { CAPABILITY_NAMES, isCapabilityName } from "./domain/capability.js";
export type { CapabilityName, CapabilityInput, CapabilityOutput } from "./domain/capability.js";

// Domain: persisted artifact types and adapters (schemas are authoritative;
// these shapes are distinct from the runtime shapes above on purpose)
export type {
  PersistedPortType,
  PersistedPort,
  PersistedUnitLimits,
  PersistedUnitVerification,
  PersistedReasoningUnit,
  PersistedStaticBinding,
  PersistedEvidenceBinding,
  PersistedGraphNode,
  PersistedEdgeKind,
  PersistedGraphEdge,
  PersistedGraphLimits,
  PersistedPermission,
  PersistedGraphVerification,
  PersistedGraphLifecycle,
  PersistedGraph,
  PersistedEvidenceKind,
  PersistedEvidenceReference,
  PersistedBudgetSnapshot,
  PersistedLedgerRecord,
  PersistedEvalOp,
  PersistedEvalCheck,
  PersistedEvalCase,
} from "./domain/persisted.js";
export {
  PersistedShapeError,
  persistedEvidenceToRuntime,
  persistedLedgerRecordToRuntime,
  persistedEvalCheckToMetric,
  persistedEvalCaseToMetrics,
  persistedGraphToCompileInput,
} from "./domain/persist-adapter.js";

// Artifacts: semantic validation and content hashes
export { validateArtifacts, loadGraphDirectory } from "./artifacts/semantic-validator.js";
export type {
  GraphBundle,
  SemanticIssue,
  SemanticValidationOptions,
} from "./artifacts/semantic-validator.js";
export {
  canonicalJson,
  artifactContentHash,
  verifyArtifactContentHash,
} from "./artifacts/hashes.js";
export type { ContentHashVerification } from "./artifacts/hashes.js";

// Schema loader (compiles into dist and ships with the package)
export {
  createSchemaValidator,
  SCHEMA_NAMES,
  schemaPath,
  schemaDir,
  loadSchemaJson,
} from "./schema/loader.js";
export type { SchemaName, ValidateResult } from "./schema/loader.js";
export { createValidator } from "./schema/validator.js";
export type { SchemaValidator } from "./schema/validator.js";

// Compiler
export { compileGraph, CompileError } from "./compiler/index.js";
export type {
  CompileInput,
  CompiledGraph,
  CompiledNode,
  CompileErrorCode,
  BoundedLoop as CompilerBoundedLoop,
  GraphNodeDef as CompilerNodeDef,
  GraphEdgeDef as CompilerEdgeDef,
  GraphLimits as CompilerGraphLimits,
  CapabilityName as CompilerCapabilityName,
} from "./compiler/index.js";

// Registry
export { Registry, RegistryConflictError, contentHash } from "./registry/registry.js";
export type { RegistryEntry } from "./registry/registry.js";

// Routing
export {
  EgressViolationError,
  CloudEgressDisabledError,
  NoAvailableRouteError,
  ProfileValidationError,
  isLocalEndpoint,
  checkEgress,
  ModelProfileRegistry,
  ModelRouter,
} from "./routing/index.js";
export type { EgressPolicy, RouteTarget, ModelProfile, RouteRequest } from "./routing/index.js";

// Verifier
export {
  verifyEvidencePresence,
  verifyDecimalInvariant,
  normalizeDecimal,
  DeterministicVerifier,
  GlobalVerifier,
} from "./verify/index.js";
export type {
  VerificationKind,
  VerifiableUnit,
  VerificationIssue,
  VerificationResult,
  Verifier,
  AsyncVerifier,
  VerificationInput,
  ModelReviewer,
} from "./verify/index.js";

// Optimizer
export { ProtectedStore, defaultOptimizerPolicy, Optimizer } from "./optimizer/index.js";
export type {
  PromotionDecision,
  PromotionCandidate,
  OwnerApproval,
  Proposal,
  ExperimentResult,
  OptimizerPolicy,
  Evaluator,
} from "./optimizer/index.js";

// Policy
export { FailClosedPolicy, denyAllPolicy } from "./policy/index.js";
export type { PolicyDecision, PolicyRule, Policy } from "./policy/index.js";

// Runtime (scheduler, checkpoints, capability dispatch)
export {
  Scheduler,
  StopToken,
  topoOrder,
  FALLBACK_CAPABILITY,
  defaultSchedulerPolicy,
  CapabilityRegistry,
  defaultCapabilityRegistry,
  InMemoryCheckpointStore,
  assertMoney,
  moneyAdd,
  moneySubtract,
  assertMoneyInvariant,
} from "./runtime/index.js";
export type {
  RuntimeNode,
  RuntimeGraph,
  RunBudget,
  EvidenceBinder,
  EmergencyStop,
  OrdinaryIJFallback,
  RunResult,
  RunStatus,
  SchedulerOptions,
  Checkpoint,
  CheckpointStore,
  Capability,
  Money as RuntimeMoney,
} from "./runtime/index.js";
export { compiledGraphToRuntimeGraph, CompiledGraphError } from "./runtime/compiled-graph.js";
export type { CompiledRuntimeGraph, CompiledSlotEdge } from "./runtime/compiled-graph.js";

// Ledger
export { Ledger, LedgerAppendOnlyError } from "./ledger/ledger.js";
export type { LedgerRecord, LedgerPersistence } from "./ledger/ledger.js";

// Evaluation harness
export { evaluateMetric } from "./eval/index.js";
export type {
  MetricKind,
  Metric,
  Arm,
  ArmKind,
  EvalCase,
  MetricResult,
  EvalCaseResult,
  EvalRunner,
} from "./eval/index.js";

// Distillation and retrieval
export { sanitize, defaultSanitizationRules, ExtractiveDistiller } from "./distill/index.js";
export type {
  SensitiveCategory,
  SanitizationRule,
  SanitizedText,
  DistillationInput,
  DistillationOutput,
  Distiller,
} from "./distill/index.js";
export { LexicalRetriever } from "./retrieval/index.js";
export type {
  RetrievedDocument,
  RetrievalQuery,
  ScoredDocument,
  Retriever,
  SemanticRetriever,
} from "./retrieval/index.js";
