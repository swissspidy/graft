import { evaluate, type EvalContext } from '../build/evaluate.ts';
import { UNSAFE_KEYS } from '../build/expressions.ts';
import type { BridgeRuntime } from '../build/format.ts';
import type { Build } from '../build/types.ts';
import { GuardError } from '../gateway/guards.ts';
import { compileSchema } from '../schema.ts';
import type { JsonSchema } from '../surface/types.ts';
import { BridgeInvokeError, isBridgeBuild, MAX_BRIDGE_CALLS_PER_METHOD } from './types.ts';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: object): boolean {
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		return false;
	}
	if (ArrayBuffer.isView(value)) {
		return false;
	}
	try {
		return Object.prototype.toString.call(value) === '[object Object]';
	} catch {
		return false;
	}
}

function isJsonPrimitive(value: unknown): boolean {
	return (
		value === null ||
		typeof value === 'boolean' ||
		typeof value === 'string' ||
		(typeof value === 'number' && Number.isFinite(value))
	);
}

const MAX_WALK_DEPTH = 64;
const MAX_WALK_NODES = 10_000;

interface WalkState {
	ancestors: Set<object>;
	remaining: number;
	invalid: boolean;
}

/**
 * Recursively detects any own `__proto__`, `constructor`, or `prototype` key
 * (enumerable OR non-enumerable, at any depth) using `Object.getOwnPropertyNames`.
 * Cycle- and DAG-safe (`visited`) and fails closed on non-plain objects,
 * excessive depth (`> maxDepth`), or edge/node-visit budget (`> maxNodes`).
 */
export function containsUnsafeKey(value: unknown, maxDepth = MAX_WALK_DEPTH, maxNodes = MAX_WALK_NODES): boolean {
	const visited = new Set<object>();
	const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
	let visitedNodes = 0;
	while (stack.length > 0) {
		const current = stack.pop()!;
		const { node, depth } = current;
		if (node === null || node === undefined || typeof node !== 'object') {
			continue;
		}
		if (depth > maxDepth) {
			return true;
		}
		if (visited.has(node)) {
			continue;
		}
		if (!Array.isArray(node) && !isPlainObject(node)) {
			return true;
		}
		visitedNodes++;
		if (visitedNodes > maxNodes) {
			return true;
		}
		visited.add(node);
		const names = Object.getOwnPropertyNames(node);
		visitedNodes += names.length;
		if (visitedNodes > maxNodes) {
			return true;
		}
		for (const name of names) {
			if (UNSAFE_KEYS.has(name)) {
				return true;
			}
		}
		for (const name of names) {
			const child = (node as Record<string, unknown>)[name];
			if (child !== null && child !== undefined && typeof child === 'object') {
				stack.push({ node: child, depth: depth + 1 });
			}
		}
	}
	return false;
}

/**
 * Detects non-JSON primitives (`undefined`, `BigInt`, `NaN`, `Infinity`, `symbol`,
 * `function`), non-plain objects (`TypedArray`, boxed `String`/`Number`/`Boolean`,
 * `Date`, `Map`, `Set`, `RegExp`, etc.), sparse array holes, cyclic object/array
 * graphs (active-path ancestor back-edges), excessive nesting depth (`> maxDepth`),
 * and oversized / exponential DAG payloads exceeding the visit budget (`> maxNodes`).
 * Valid small non-cyclic shared sibling references remain allowed.
 * When `allowUndefinedObjectProps` is true, plain-object own properties with value
 * `undefined` are allowed (e.g. raw capability results prior to projection).
 */
function hasInvalidJsonGraph(
	value: unknown,
	allowUndefinedObjectProps = false,
	maxDepth = MAX_WALK_DEPTH,
	maxNodes = MAX_WALK_NODES,
): boolean {
	if (value === null || typeof value !== 'object') {
		return !isJsonPrimitive(value);
	}
	const ancestors = new Set<object>();
	const stack: Array<{ node: object; depth: number; exiting: boolean }> = [{ node: value, depth: 0, exiting: false }];
	let visitedNodes = 1;
	if (visitedNodes > maxNodes) {
		return true;
	}
	while (stack.length > 0) {
		const frame = stack.pop()!;
		if (frame.exiting) {
			ancestors.delete(frame.node);
			continue;
		}
		const { node, depth } = frame;
		if (depth > maxDepth) {
			return true;
		}
		if (ancestors.has(node)) {
			return true;
		}
		const isArray = Array.isArray(node);
		if (!isArray && !isPlainObject(node)) {
			return true;
		}
		ancestors.add(node);
		stack.push({ node, depth, exiting: true });
		if (isArray) {
			if (node.length > maxNodes - visitedNodes) {
				return true;
			}
			visitedNodes += node.length;
			for (let i = node.length - 1; i >= 0; i--) {
				if (!Object.hasOwn(node, i)) {
					return true;
				}
				const item = node[i];
				if (item !== null && typeof item === 'object') {
					stack.push({ node: item, depth: depth + 1, exiting: false });
				} else if (!isJsonPrimitive(item)) {
					return true;
				}
			}
		} else {
			const keys = Object.keys(node);
			if (keys.length > maxNodes - visitedNodes) {
				return true;
			}
			visitedNodes += keys.length;
			for (let i = keys.length - 1; i >= 0; i--) {
				const prop = (node as Record<string, unknown>)[keys[i]!];
				if (prop !== null && typeof prop === 'object') {
					stack.push({ node: prop, depth: depth + 1, exiting: false });
				} else if (!(allowUndefinedObjectProps && prop === undefined) && !isJsonPrimitive(prop)) {
					return true;
				}
			}
		}
	}
	return false;
}

function containsUndefinedOrCycle(value: unknown, maxDepth = MAX_WALK_DEPTH, maxNodes = MAX_WALK_NODES): boolean {
	return hasInvalidJsonGraph(value, false, maxDepth, maxNodes);
}

function stripUnsafeKeysInternal(value: unknown, depth: number, state: WalkState): unknown {
	if (state.remaining <= 0) {
		state.invalid = true;
		return null;
	}
	state.remaining--;
	if (value === null || typeof value !== 'object') {
		if (!isJsonPrimitive(value)) {
			state.invalid = true;
			return null;
		}
		return value;
	}
	const isArray = Array.isArray(value);
	if (depth > MAX_WALK_DEPTH || state.ancestors.has(value) || (!isArray && !isPlainObject(value))) {
		state.invalid = true;
		return null;
	}
	state.ancestors.add(value);
	try {
		if (isArray) {
			const out: unknown[] = [];
			for (let i = 0; i < value.length; i++) {
				if (state.remaining <= 0) {
					state.invalid = true;
					break;
				}
				if (!Object.hasOwn(value, i)) {
					state.invalid = true;
					state.remaining--;
					out.push(undefined);
					continue;
				}
				out.push(stripUnsafeKeysInternal(value[i], depth + 1, state));
			}
			return out;
		}
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			if (state.remaining <= 0) {
				state.invalid = true;
				break;
			}
			const val = (value as Record<string, unknown>)[key];
			if (!UNSAFE_KEYS.has(key) && val !== undefined) {
				out[key] = stripUnsafeKeysInternal(val, depth + 1, state);
			} else {
				state.remaining--;
			}
		}
		return out;
	} finally {
		state.ancestors.delete(value);
	}
}

function projectToSchemaInternal(schema: JsonSchema, value: unknown, depth: number, state: WalkState): unknown {
	if (state.remaining <= 0) {
		state.invalid = true;
		return null;
	}
	if (depth > MAX_WALK_DEPTH) {
		state.invalid = true;
		return null;
	}
	if (schema === false) {
		state.remaining--;
		if (value === null || typeof value !== 'object') {
			if (!isJsonPrimitive(value)) {
				state.invalid = true;
				return null;
			}
			return value;
		}
		state.invalid = true;
		return null;
	}
	if (schema === true || !isPlainRecord(schema)) {
		return stripUnsafeKeysInternal(value, depth, state);
	}
	if (value === null || typeof value !== 'object') {
		state.remaining--;
		if (!isJsonPrimitive(value)) {
			state.invalid = true;
			return null;
		}
		return value;
	}
	const isArray = Array.isArray(value);
	if (!isArray && !isPlainObject(value)) {
		state.remaining--;
		state.invalid = true;
		return null;
	}

	const branches = Array.isArray(schema.anyOf)
		? (schema.anyOf as JsonSchema[])
		: Array.isArray(schema.oneOf)
			? (schema.oneOf as JsonSchema[])
			: undefined;
	if (branches && branches.length > 0) {
		for (const branch of branches) {
			if (state.remaining <= 0) {
				state.invalid = true;
				return null;
			}
			const branchState: WalkState = {
				ancestors: state.ancestors,
				remaining: state.remaining - 1,
				invalid: false,
			};
			const candidate = projectToSchemaInternal(branch, value, depth + 1, branchState);
			state.remaining = branchState.remaining;
			try {
				const check = compileSchema(branch);
				if (check(candidate)) {
					if (branchState.invalid) {
						state.invalid = true;
					}
					return candidate;
				}
			} catch {
				// Try next branch.
			}
		}
		return stripUnsafeKeysInternal(value, depth, state);
	}

	state.remaining--;
	if (state.ancestors.has(value)) {
		state.invalid = true;
		return null;
	}
	state.ancestors.add(value);
	try {
		if (isArray) {
			const prefixItems = Array.isArray(schema.prefixItems) ? (schema.prefixItems as JsonSchema[]) : undefined;
			const itemSchema = schema.items as JsonSchema | undefined;
			const out: unknown[] = [];
			for (let i = 0; i < value.length; i++) {
				if (state.remaining <= 0) {
					state.invalid = true;
					break;
				}
				if (!Object.hasOwn(value, i)) {
					state.invalid = true;
					state.remaining--;
					out.push(undefined);
					continue;
				}
				const element = value[i];
				if (prefixItems && i < prefixItems.length) {
					out.push(projectToSchemaInternal(prefixItems[i]!, element, depth + 1, state));
				} else if (itemSchema !== undefined && itemSchema !== false) {
					out.push(projectToSchemaInternal(itemSchema, element, depth + 1, state));
				} else {
					out.push(stripUnsafeKeysInternal(element, depth + 1, state));
				}
			}
			return out;
		}

		const record = value as Record<string, unknown>;
		const properties = isPlainRecord(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : undefined;
		const additional = schema.additionalProperties as JsonSchema | undefined;

		if (!properties) {
			if (additional === false) {
				return {};
			}
			const out: Record<string, unknown> = {};
			const useSchema = additional !== undefined && additional !== true && isPlainRecord(additional);
			for (const key of Object.keys(record)) {
				if (state.remaining <= 0) {
					state.invalid = true;
					break;
				}
				const propVal = record[key];
				if (!UNSAFE_KEYS.has(key) && propVal !== undefined) {
					out[key] = useSchema
						? projectToSchemaInternal(additional, propVal, depth + 1, state)
						: stripUnsafeKeysInternal(propVal, depth + 1, state);
				} else {
					state.remaining--;
				}
			}
			return out;
		}

		const out: Record<string, unknown> = {};
		for (const key of Object.keys(properties)) {
			if (state.remaining <= 0) {
				state.invalid = true;
				break;
			}
			if (UNSAFE_KEYS.has(key) || !Object.hasOwn(record, key) || !Object.prototype.propertyIsEnumerable.call(record, key)) {
				continue;
			}
			const propVal = record[key];
			if (propVal !== undefined) {
				out[key] = projectToSchemaInternal(properties[key]!, propVal, depth + 1, state);
			} else {
				state.remaining--;
			}
		}

		if (additional === true) {
			for (const key of Object.keys(record)) {
				if (state.remaining <= 0) {
					state.invalid = true;
					break;
				}
				if (!UNSAFE_KEYS.has(key) && !Object.hasOwn(properties, key) && record[key] !== undefined) {
					out[key] = stripUnsafeKeysInternal(record[key], depth + 1, state);
				} else if (!Object.hasOwn(properties, key)) {
					state.remaining--;
				}
			}
		} else if (additional !== undefined && additional !== false && isPlainRecord(additional)) {
			for (const key of Object.keys(record)) {
				if (state.remaining <= 0) {
					state.invalid = true;
					break;
				}
				if (!UNSAFE_KEYS.has(key) && !Object.hasOwn(properties, key) && record[key] !== undefined) {
					out[key] = projectToSchemaInternal(additional, record[key], depth + 1, state);
				} else if (!Object.hasOwn(properties, key)) {
					state.remaining--;
				}
			}
		}

		return out;
	} finally {
		state.ancestors.delete(value);
	}
}

/**
 * Projects a value onto a JSON Schema: drops undeclared object properties
 * (unless `additionalProperties` explicitly permits them) and always strips
 * prototype keys (`__proto__`, `constructor`, `prototype`) recursively.
 * Stops cleanly on cyclic references, excessive depth, or visit-budget exhaustion.
 */
export function projectToSchema(schema: JsonSchema, value: unknown, depth = 0): unknown {
	const state: WalkState = {
		ancestors: new Set<object>(),
		remaining: MAX_WALK_NODES,
		invalid: false,
	};
	return projectToSchemaInternal(schema, value, depth, state);
}

/**
 * Executes one named method of a `graft-bridge/1.0` build with strict security
 * ordering: method/cycle/prototype-key/input validation and method guards run BEFORE
 * any capability call, and outputs are schema-projected and validated.
 */
export async function invokeBridge(build: Build, method: string, input: unknown, runtime: BridgeRuntime): Promise<unknown> {
	if (!isBridgeBuild(build)) {
		throw new BridgeInvokeError('graft_invalid_build', 'Build is not a graft-bridge/1.0 build.');
	}
	if (typeof method !== 'string' || method.length === 0 || UNSAFE_KEYS.has(method)) {
		throw new BridgeInvokeError('graft_invalid_input', 'Invalid bridge method name.');
	}
	if (!isPlainRecord(build.ui.methods) || !Object.hasOwn(build.ui.methods, method)) {
		throw new BridgeInvokeError('graft_unknown_method', `Unknown bridge method "${method}".`);
	}
	const methodDef = build.ui.methods[method]!;

	const expectsObject = isPlainRecord(methodDef.input) && methodDef.input.type === 'object';
	const normalizedInput = input === undefined && expectsObject ? {} : input;
	// Reject undefined, sparse arrays, cyclic graphs, excessive depth, and DAG bombs BEFORE
	// prototype-key scanning, schema validation, guard checking, and any capability call.
	if (normalizedInput === undefined || containsUndefinedOrCycle(normalizedInput)) {
		throw new BridgeInvokeError('graft_invalid_input', `Invalid input for bridge method "${method}".`);
	}

	// Reject prototype keys at any depth BEFORE schema validation (even when additionalProperties: true) and BEFORE any capability call.
	if (containsUnsafeKey(normalizedInput)) {
		throw new BridgeInvokeError('graft_invalid_input', 'Input contains a forbidden prototype property.');
	}

	const validateInput = compileSchema(methodDef.input);
	let inputValid = false;
	try {
		inputValid = validateInput(normalizedInput);
	} catch {
		throw new BridgeInvokeError('graft_invalid_input', `Invalid input for bridge method "${method}".`);
	}
	if (!inputValid) {
		throw new BridgeInvokeError('graft_invalid_input', `Invalid input for bridge method "${method}".`);
	}

	if (!Array.isArray(methodDef.calls) || methodDef.calls.length > MAX_BRIDGE_CALLS_PER_METHOD) {
		throw new BridgeInvokeError('graft_invalid_build', `Method "${method}" exceeds maximum call steps (${MAX_BRIDGE_CALLS_PER_METHOD}).`);
	}

	const activated =
		runtime.userActivated !== false &&
		runtime.userActivation !== false &&
		Boolean(runtime.userActivated || runtime.userActivation);

	// Fail closed BEFORE charging method guards or executing any call steps when
	// either the method or any unconditional call step requires user activation.
	const unconditionalActivatedStep = runtime.surface
		? methodDef.calls.find(
				(step) =>
					step.when === undefined &&
					Object.hasOwn(runtime.surface!.capabilities, step.call) &&
					runtime.surface!.capabilities[step.call]?.guards?.userActivation === true,
			)
		: undefined;
	const requiresActivation = methodDef.guards?.userActivation === true || unconditionalActivatedStep !== undefined;

	if (requiresActivation && !activated) {
		const message =
			methodDef.guards?.userActivation === true
				? `Method "${method}" requires a direct user click or gesture.`
				: `Capability "${unconditionalActivatedStep!.call}" requires a direct user click or gesture.`;
		throw new GuardError('graft_user_activation_required', message);
	}
	if (runtime.guards && methodDef.guards) {
		const key = runtime.guardKeyPrefix ? `${runtime.guardKeyPrefix}:method:${method}` : `method:${method}`;
		const refusal = runtime.guards.checkGuards(key, methodDef.guards, {
			now: runtime.now,
			userActivated: activated,
			preview: runtime.preview,
		});
		if (refusal) {
			throw new GuardError(refusal.code, refusal.message, refusal.retryAfterMs);
		}
	}

	const callResults: Record<string, unknown> = Object.create(null);
	const evalCtx: EvalContext = {
		data: runtime.data ?? {},
		slot: runtime.slot ?? {},
		can: runtime.can ?? (() => false),
		now: runtime.now,
		input: normalizedInput,
		calls: callResults,
	};

	for (const step of methodDef.calls) {
		if (UNSAFE_KEYS.has(step.as)) {
			throw new BridgeInvokeError('graft_invalid_build', `Forbidden step alias "${step.as}".`);
		}
		if (step.when !== undefined && evaluate(step.when, evalCtx) !== true) {
			callResults[step.as] = null;
			continue;
		}
		if (runtime.surface) {
			const declared = Object.hasOwn(runtime.surface.capabilities, step.call) ? runtime.surface.capabilities[step.call] : undefined;
			if (declared?.guards?.userActivation === true && !activated) {
				throw new GuardError('graft_user_activation_required', `Capability "${step.call}" requires a direct user click or gesture.`);
			}
		}
		const stepInput = step.input === undefined ? {} : evaluate(step.input, evalCtx);
		const callResult = await runtime.call(step.call, stepInput, { userActivated: activated });
		if (hasInvalidJsonGraph(callResult, true)) {
			throw new BridgeInvokeError(
				'graft_invalid_output',
				`Capability "${step.call}" returned an invalid value for bridge method "${method}".`,
			);
		}
		callResults[step.as] = callResult;
	}

	const rawReturn = evaluate(methodDef.return, evalCtx);
	const projectionState: WalkState = {
		ancestors: new Set<object>(),
		remaining: MAX_WALK_NODES,
		invalid: false,
	};
	const projected = projectToSchemaInternal(methodDef.output, rawReturn, 0, projectionState);
	if (projectionState.invalid || projected === undefined || containsUndefinedOrCycle(projected)) {
		throw new BridgeInvokeError('graft_invalid_output', `Output of bridge method "${method}" does not match its declared output schema.`);
	}
	if (containsUnsafeKey(projected)) {
		throw new BridgeInvokeError('graft_invalid_output', `Output of bridge method "${method}" contains a forbidden prototype property.`);
	}
	const validateOutput = compileSchema(methodDef.output);
	let outputValid = false;
	try {
		outputValid = validateOutput(projected);
	} catch {
		throw new BridgeInvokeError('graft_invalid_output', `Output of bridge method "${method}" does not match its declared output schema.`);
	}
	if (!outputValid) {
		throw new BridgeInvokeError('graft_invalid_output', `Output of bridge method "${method}" does not match its declared output schema.`);
	}
	return projected;
}
