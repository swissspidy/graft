/**
 * The browser-safe subset of the core used by renderers: expression
 * evaluation, without JSON Schema validation.
 */
export { createCan, evaluate, isAction, resolveStepInput, type Action, type ActionStep, type EvalContext } from './build/evaluate.ts';
export { getPath, isBinding, isCan, walkValue } from './build/expressions.ts';
export { removeRow, rowKey } from './build/rows.ts';
export type { Build, DataSource, EventBinding, EventStep, Value } from './build/types.ts';
export type { Capability, CapabilityGuards, CapabilityRateLimit } from './surface/types.ts';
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
export { describeCheck, type CheckDescribers } from './verifier/describe.ts';
export { describeWhen, intervalSeconds, triggerLimit, type TriggerRun } from './build/triggers.ts';
