/**
 * The browser-safe subset of the core used by renderers: expression
 * evaluation, without JSON Schema validation.
 */
export { createCan, evaluate, isAction, MAX_EVAL_ARRAY_LENGTH, MAX_EVAL_STEPS, resolveStepInput, type Action, type ActionStep, type EvalBudget, type EvalContext } from './build/evaluate.ts';
export {
	getPath,
	hasUnsafePath,
	isBinding,
	isBucket,
	isCallRef,
	isCan,
	isClamp,
	isCoalesce,
	isCount,
	isFilter,
	isInputRef,
	isItemRef,
	isMap,
	isOmit,
	isPick,
	isTruncate,
	UNSAFE_KEYS,
	walkValue,
} from './build/expressions.ts';
export { type BridgeRuntime, type BuildFormat, type UiFormat } from './build/format.ts';
export {
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	BridgeInvokeError,
	isBridgeBuild,
	MAX_BRIDGE_CALLS_PER_METHOD,
	type BridgeBuild,
	type BridgeBuildUi,
	type BridgeCallStep,
	type BridgeMethod,
	type BridgeMethodGuards,
} from './bridge/types.ts';
export { removeRow, rowKey } from './build/rows.ts';
export type { Build, DataSource, EventBinding, EventStep, Value } from './build/types.ts';
export type {
	Capability,
	CapabilityGuards,
	CapabilityRateLimit,
	EnvironmentCeilings,
	EnvironmentIsolation,
	EnvironmentKind,
	SurfaceEnvironment,
} from './surface/types.ts';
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
export { describeCheck, type CheckDescribers } from './verifier/describe.ts';
export { describeWhen, intervalSeconds, triggerLimit, type TriggerRun } from './build/triggers.ts';
