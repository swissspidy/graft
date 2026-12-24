/**
 * The browser-safe subset of the core used by renderers: expression
 * evaluation, without JSON Schema validation.
 */
export { createCan, evaluate, isAction, type Action, type EvalContext } from './build/evaluate.ts';
export { getPath, isBinding, isCan, walkValue } from './build/expressions.ts';
export { removeRow, rowKey } from './build/rows.ts';
export type { Build, DataSource, Value } from './build/types.ts';
export { describeCheck, type CheckDescribers } from './verifier/describe.ts';
export { describeWhen, intervalSeconds, triggerLimit, type TriggerRun } from './build/triggers.ts';
