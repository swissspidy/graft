export { hasErrors, type Diagnostic, type Severity, type SpecLocation } from './diagnostics.ts';
export { type BridgeRuntime, type BuildCompiler, type BuildFormat, type UiCompiler, type UiFormat } from './build/format.ts';
export { compileSchema, type SchemaError, type Validator } from './schema.ts';
export { parseSpec, type ParsedSpec } from './spec/parse.ts';
export { validateSpec, type SpecValidation, type ValidateSpecOptions } from './spec/validate.ts';
export { checkManifestAgainstSurface } from './spec/surface.ts';
export { deriveCriterionId } from './spec/criteria.ts';
export { specCriterion, specKey } from './spec/location.ts';
export type { Criterion, Section, Spec, SpecManifest, SpecTrigger } from './spec/types.ts';
export {
	createBundle,
	forkBundle,
	hasUpstreamChanged,
	validateBundleProvenance,
	type BundleForkSource,
	type BundleProvenance,
	type CreateBundleOptions,
	type CustomizationBundle,
} from './bundle.ts';
export { validateSurface, type SurfaceValidation } from './surface/validate.ts';
export { canonicalJson, hashSurface, sha256 } from './surface/hash.ts';
export type {
	Capability,
	CapabilityGuards,
	CapabilityRateLimit,
	CapabilitySubscription,
	EnvironmentCeilings,
	EnvironmentIsolation,
	EnvironmentKind,
	JsonSchema,
	Migration,
	Scope,
	Slot,
	SubscriptionMode,
	Surface,
	SurfaceEnvironment,
	SurfaceTriggers,
	TriggerEvent,
} from './surface/types.ts';
export { hashSpec, normalizeSpecSource } from './spec/hash.ts';
export type {
	AndExpr,
	Binding,
	BucketExpr,
	Build,
	BuildUi,
	CallRef,
	CanExpr,
	Check,
	CheckStep,
	ClampExpr,
	CoalesceExpr,
	CompareExpr,
	CompareOp,
	Computed,
	CountExpr,
	DataRef,
	DataSource,
	DataSourceSubscription,
	DaysSinceExpr,
	EqExpr,
	EventBinding,
	EventStep,
	Expression,
	FilterExpr,
	IfExpr,
	InputRef,
	ItemRef,
	Logic,
	MapExpr,
	NotExpr,
	OmitExpr,
	OrExpr,
	PickExpr,
	PushCheckStep,
	Refs,
	Schedule,
	SlotRef,
	SubscriptionPatchOp,
	TargetRef,
	Trigger,
	TriggerRefs,
	TruncateExpr,
	Value,
} from './build/types.ts';
export {
	compareOp,
	getPath,
	hasUnsafePath,
	isAnd,
	isBinding,
	isBucket,
	isCallRef,
	isCan,
	isClamp,
	isCoalesce,
	isCompare,
	isCount,
	isDataRef,
	isDaysSince,
	isDynamic,
	isEq,
	isExpression,
	isFilter,
	isIf,
	isInputRef,
	isItemRef,
	isMap,
	isNot,
	isOmit,
	isOr,
	isPick,
	isSlotRef,
	isTargetRef,
	isTruncate,
	UNSAFE_KEYS,
	walkValue,
} from './build/expressions.ts';
export {
	describeWhen,
	intervalSeconds,
	runTrigger,
	targetKey,
	triggerCallRefusal,
	triggerCapabilities,
	triggerLimit,
	triggerRefs,
	triggerScopes,
	type RunTarget,
	type RunTriggerOptions,
	type TriggerCall,
	type TriggerRun,
} from './build/triggers.ts';
export { createCan, evaluate, isAction, MAX_EVAL_ARRAY_LENGTH, MAX_EVAL_STEPS, resolveStepInput, type Action, type ActionStep, type EvalBudget, type EvalContext } from './build/evaluate.ts';
export {
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	BridgeInvokeError,
	isBridgeBuild,
	MAX_BRIDGE_CALLS_PER_METHOD,
	type BridgeBuild,
	type BridgeBuildUi,
	type BridgeCallStep,
	type BridgeFormatOptions,
	type BridgeMethod,
	type BridgeMethodGuards,
} from './bridge/types.ts';
export { bridgeRefs, migrateBridge, slotPropsUsedBridge, validateBridge } from './bridge/validate.ts';
export { containsUnsafeKey, invokeBridge, projectToSchema } from './bridge/invoke.ts';
export { bridgeCompiler } from './bridge/compiler.ts';
export { bridgeFormat, createBridgeFormat } from './bridge/format.ts';
export {
	createGuardTracker,
	enforceCeilings,
	GUARD_REFUSAL_CODES,
	GuardError,
	MAX_TIMEOUT_MS,
	type CeilingOptions,
	type GuardCheckOptions,
	type GuardRefusal,
	type GuardRefusalCode,
	type GuardSnapshot,
	type GuardTracker,
	type GuardTrackerOptions,
	type PersistedGuardEntry,
} from './gateway/guards.ts';
export {
	buildChallengePayload,
	fingerprintPublicKey,
	signChallenge,
	verifyChallengeSignature,
	type ChallengePayloadInput,
} from './environment/identity.ts';
export {
	BOUNDARY_SCHEMA,
	checkBoundaryAdmission,
	validateBoundaryReport,
	type BoundaryAdmissionOptions,
	type BoundaryLevel,
	type BoundaryReport,
	type BoundaryValidation,
	type ProbeCheck,
	type RequiredBoundaryLevel,
} from './environment/boundary.ts';
export {
	MAX_VOICEBOX_FILES,
	MAX_VOICEBOX_TOTAL_BYTES,
	validateVoiceboxBundle,
	VOICEBOX_SCHEMA,
	type VoiceboxBundle,
	type VoiceboxFileEntry,
	type VoiceboxValidation,
} from './environment/voicebox.ts';
export { extractRefs } from './build/refs.ts';
export { validateBuild, type BuildValidation, type ValidateBuildOptions } from './build/validate.ts';
export { nextSpecState, specEvents, specLifecycle, type SpecEvent, type SpecState } from './lifecycle/spec.ts';
export { removeRow, rowKey } from './build/rows.ts';
export { FixtureError, SandboxCallError, type ArrangedFixtures, type FireOptions, type Sandbox } from './verifier/sandbox.ts';
export {
	allActions,
	createSnapshotEmitter,
	type Snapshot,
	type SnapshotAction,
	type SnapshotEmitter,
	type SnapshotCell,
	type SnapshotRow,
	type SnapshotInput,
	type SnapshotTable,
} from './verifier/snapshot.ts';
export { expectationProblem, matchesRecord, verificationProblem, verifyBuild, type CheckResult, type InvokeRecord, type Verification, type VerifyOptions } from './verifier/run.ts';
export { auditChecks, isVacuousCheck, type AuditChecksOptions } from './verifier/strength.ts';
export {
	diffInvocations,
	diffSnapshots,
	diffVerifications,
	formatUpgradeDrift,
	type CheckDrift,
	type SnapshotChange,
	type SnapshotChangeKind,
	type UpgradeDrift,
} from './verifier/diff.ts';
export { buildHash, compileSpec, COMPILER_VERSION } from './compiler/compile.ts';
export {
	describeSurfaceForDraft,
	draftSpec,
	type ClarifyingQuestion,
	type DraftAnswer,
	type DraftContext,
	type DraftSpecOptions,
	type DraftSpecResult,
} from './compiler/draft.ts';
export {
	extractSpec,
	type ExtractSpecOptions,
	type ExtractSpecResult,
	type StateContract,
	type SurfaceGap,
} from './compiler/extract.ts';
export { modelAnswers } from './compiler/answers.ts';
export { assembleChecks, assembleUnverifiable } from './compiler/assemble.ts';
export { checksOutputSchema, usableCapabilities } from './compiler/schemas.ts';
export { describeSpec, describeSurface } from './compiler/prompt.ts';
export type {
	CompileAttempt,
	CompileEvent,
	CompileOptions,
	CompileResult,
	HostGuide,
	ModelClient,
	ModelPurpose,
	ModelRequest,
	ModelResponse,
} from './compiler/types.ts';
export { compatibleSchema, staticCheck, slotPropsUsed, type LadderStart, type RefChange, type RefKind, type StaticCheck } from './upgrade/static-check.ts';
export { applyMigrations } from './upgrade/migrate.ts';
export { reanchor, reanchorCandidates } from './upgrade/reanchor.ts';
export { describeChange, UPGRADE_LADDER, upgradeBuild, type UpgradeOptions, type UpgradeOutcome, type UpgradeResult, type UpgradeStep } from './upgrade/ladder.ts';
export { formatCanaryReport, OUTCOMES, runCanary, type CanaryEntry, type CanaryOptions, type CanaryReport, type CorpusEntry } from './upgrade/canary.ts';
export { describeCheck, type CheckDescribers } from './verifier/describe.ts';
export {
	formatDiscoveryGuide,
	type DiscoveryAbility,
	type DiscoveryDocument,
	type DiscoveryEndpoint,
	type DiscoveryPolicy,
	type DiscoverySurface,
	type DiscoveryUser,
} from './discovery.ts';
// Workstream 1: health, optimistic concurrency, conflict-aware undo
export {
	formatHealthReport,
	scrubHealthLocation,
	type CustomizationHealth,
	type HealthCheckAuditSummary,
	type HealthDriftEvent,
	type HealthReason,
	type HealthReport,
	type HealthTriggerFailure,
} from './health.ts';
export {
	checkOptimisticConcurrency,
	type OptimisticConcurrencyCurrent,
	type OptimisticConcurrencyExpected,
	type OptimisticConcurrencyResult,
} from './lifecycle/concurrency.ts';
export {
	evaluateUndoPrecondition,
	resolveUndoCall,
	undoCall,
	undoOf,
	undoProblems,
	validateUndoCall,
	type ResolvedUndoPrecondition,
	type Undo,
	type UndoCall,
	type UndoPrecondition,
	type UndoPreconditionResult,
	type UndoValue,
} from './undo.ts';
// Workstream 2: reactive read subscriptions
export {
	applySubscriptionPatch,
	dataSourceSubscriptionMode,
	isLiveDataSource,
	MAX_SUBSCRIPTION_PATCH_OPS,
	SUBSCRIPTION_MODES,
	type LiveGateway,
	type SubscriptionEvent,
	type SubscriptionInvalidateEvent,
	type SubscriptionPatchEvent,
	type SubscriptionRevocation,
	type SubscriptionRevocationReason,
	type SubscriptionSnapshotEvent,
	type SubscriptionUpdate,
	type Unsubscribe,
} from './build/subscriptions.ts';
export {
	createSubscriptionGateway,
	processSubscriptionEvent,
	SUBSCRIPTION_REFUSAL_CODES,
	SubscriptionError,
	type SubscriptionCallbacks,
	type SubscriptionGateway,
	type SubscriptionGatewayOptions,
	type SubscriptionPolicyState,
	type SubscriptionRefusalCode,
	type SubscriptionTransport,
} from './gateway/subscriptions.ts';
