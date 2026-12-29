import {
	compareOp,
	hasUnsafePath,
	isAnd,
	isBucket,
	isCallRef,
	isCan,
	isClamp,
	isCoalesce,
	isCount,
	isDataRef,
	isDaysSince,
	isEq,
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
} from '../build/expressions.ts';
import type { Build, Refs, Value } from '../build/types.ts';
import { checkAgainstSchema } from '../build/validate.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { compileSchema } from '../schema.ts';
import type { Spec } from '../spec/types.ts';
import type { JsonSchema, Migration, Surface } from '../surface/types.ts';
import {
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	isBridgeBuild,
	MAX_BRIDGE_CALLS_PER_METHOD,
	type BridgeBuild,
	type BridgeCallStep,
	type BridgeMethod,
} from './types.ts';

const METHOD_NAME_RE = /^[a-z][a-zA-Z0-9_]{0,63}$/;
const ALIAS_NAME_RE = /^[a-z][a-zA-Z0-9_]{0,31}$/;
const BRIDGE_UI_KEYS = new Set(['protocol', 'catalogId', 'methods']);
const BRIDGE_METHOD_KEYS = new Set(['description', 'input', 'output', 'guards', 'calls', 'return']);
const BRIDGE_STEP_KEYS = new Set(['as', 'call', 'input', 'when']);
const MAX_BRIDGE_EXPR_DEPTH = 64;
const MAX_BRIDGE_EXPR_VISITS = 50_000;

interface ExprWalkState {
	active: Set<object>;
	remaining: number;
	aborted: boolean;
}

function createExprWalkState(): ExprWalkState {
	return { active: new Set<object>(), remaining: MAX_BRIDGE_EXPR_VISITS, aborted: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pointerKey(key: string): string {
	return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

function isJsonSchema(value: unknown): value is JsonSchema {
	return typeof value === 'boolean' || isRecord(value);
}

interface ExprCheckContext {
	surface: Surface;
	slotProps: string[];
	seenAliases: ReadonlySet<string>;
	diagnostics: Diagnostic[];
	walk: ExprWalkState;
}

function validateBridgeExpression(value: unknown, path: string, ctx: ExprCheckContext, inLoop: boolean, depth = 0): void {
	if (ctx.walk.aborted) {
		return;
	}
	if (depth > MAX_BRIDGE_EXPR_DEPTH) {
		ctx.diagnostics.push({
			severity: 'error',
			code: 'bridge-expression-too-deep',
			path,
			message: `Bridge expression exceeds maximum nesting depth of ${MAX_BRIDGE_EXPR_DEPTH}.`,
		});
		ctx.walk.aborted = true;
		return;
	}
	if (--ctx.walk.remaining < 0) {
		ctx.diagnostics.push({
			severity: 'error',
			code: 'bridge-expression-too-large',
			path,
			message: `Bridge expression exceeds maximum traversal budget of ${MAX_BRIDGE_EXPR_VISITS} visits.`,
		});
		ctx.walk.aborted = true;
		return;
	}
	if (value === null || value === undefined || typeof value !== 'object') {
		return;
	}
	if (ctx.walk.active.has(value)) {
		ctx.diagnostics.push({
			severity: 'error',
			code: 'bridge-expression-cycle',
			path,
			message: 'Bridge expression contains a cyclic reference.',
		});
		ctx.walk.aborted = true;
		return;
	}
	ctx.walk.active.add(value);
	try {
		validateBridgeExpressionObject(value, path, ctx, inLoop, depth);
	} finally {
		ctx.walk.active.delete(value);
	}
}

function validateBridgeExpressionObject(value: object, path: string, ctx: ExprCheckContext, inLoop: boolean, depth: number): void {
	const nextDepth = depth + 1;
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) {
			validateBridgeExpression(value[index], `${path}/${index}`, ctx, inLoop, nextDepth);
			if (ctx.walk.aborted) {
				return;
			}
		}
		return;
	}
	const record = value as Record<string, unknown>;
	const error = (code: string, at: string, message: string) => ctx.diagnostics.push({ severity: 'error', code, path: at, message });

	// Reject any own prototype keys directly on object literals (including JSON.parse('{"__proto__":...}')).
	const ownNames = Object.getOwnPropertyNames(record);
	for (const key of ownNames) {
		if (UNSAFE_KEYS.has(key)) {
			error('bridge-unsafe-key', `${path}/${pointerKey(key)}`, `Prototype property "${key}" is forbidden in bridge expressions.`);
		}
	}

	if (isInputRef(record)) {
		if (hasUnsafePath(record.$input)) {
			error('bridge-unsafe-key', path, `Path "${record.$input}" contains a forbidden prototype property.`);
		}
		return;
	}
	if (isCallRef(record)) {
		if (hasUnsafePath(record.$call)) {
			error('bridge-unsafe-key', path, `Path "${record.$call}" contains a forbidden prototype property.`);
			return;
		}
		const alias = record.$call.split('.')[0] ?? '';
		if (!ctx.seenAliases.has(alias)) {
			error('bridge-unknown-call-ref', path, `"$call" references "${alias}", which is not defined by an earlier call step.`);
		}
		return;
	}
	if (isItemRef(record)) {
		if (!inLoop) {
			error('bridge-item-outside-loop', path, '"$item" is only valid inside "$filter" or "$map".');
		}
		if (hasUnsafePath(record.$item)) {
			error('bridge-unsafe-key', path, `Path "${record.$item}" contains a forbidden prototype property.`);
		}
		return;
	}
	if (isSlotRef(record)) {
		if (hasUnsafePath(record.$slot)) {
			error('bridge-unsafe-key', path, `Path "${record.$slot}" contains a forbidden prototype property.`);
			return;
		}
		const root = record.$slot.split('.')[0] ?? '';
		if (!ctx.slotProps.includes(root)) {
			error('build-unknown-slot-prop', path, `Slot does not provide "${record.$slot}".`);
		}
		return;
	}
	if (isDataRef(record)) {
		error('bridge-data-unsupported', path, 'Bridge builds do not support "$data" sources; use "$call" steps instead.');
		return;
	}
	if (isTargetRef(record)) {
		error('build-target-outside-trigger', path, '"$target" is only valid inside triggers.');
		return;
	}
	if (isCan(record)) {
		if (!Object.hasOwn(ctx.surface.scopes, record.$can)) {
			error('build-unknown-scope', path, `Unknown scope "${record.$can}".`);
		}
		if (record.on !== undefined) {
			validateBridgeExpression(record.on, `${path}/on`, ctx, inLoop, nextDepth);
		}
		return;
	}
	if (isEq(record)) {
		validateBridgeExpression(record.$eq[0], `${path}/$eq/0`, ctx, inLoop, nextDepth);
		validateBridgeExpression(record.$eq[1], `${path}/$eq/1`, ctx, inLoop, nextDepth);
		return;
	}
	if (isAnd(record)) {
		for (let i = 0; i < record.$and.length; i++) {
			validateBridgeExpression(record.$and[i], `${path}/$and/${i}`, ctx, inLoop, nextDepth);
			if (ctx.walk.aborted) {
				return;
			}
		}
		return;
	}
	if (isOr(record)) {
		for (let i = 0; i < record.$or.length; i++) {
			validateBridgeExpression(record.$or[i], `${path}/$or/${i}`, ctx, inLoop, nextDepth);
			if (ctx.walk.aborted) {
				return;
			}
		}
		return;
	}
	if (isNot(record)) {
		validateBridgeExpression(record.$not, `${path}/$not`, ctx, inLoop, nextDepth);
		return;
	}
	const cmp = compareOp(record);
	if (cmp) {
		const args = (record as Record<string, Value[]>)[cmp]!;
		validateBridgeExpression(args[0], `${path}/${cmp}/0`, ctx, inLoop, nextDepth);
		validateBridgeExpression(args[1], `${path}/${cmp}/1`, ctx, inLoop, nextDepth);
		return;
	}
	if (isIf(record)) {
		validateBridgeExpression(record.$if[0], `${path}/$if/0`, ctx, inLoop, nextDepth);
		validateBridgeExpression(record.$if[1], `${path}/$if/1`, ctx, inLoop, nextDepth);
		validateBridgeExpression(record.$if[2], `${path}/$if/2`, ctx, inLoop, nextDepth);
		return;
	}
	if (isDaysSince(record)) {
		validateBridgeExpression(record.$daysSince, `${path}/$daysSince`, ctx, inLoop, nextDepth);
		return;
	}
	if (isPick(record)) {
		validateBridgeExpression(record.$pick[0], `${path}/$pick/0`, ctx, inLoop, nextDepth);
		record.$pick[1].forEach((key, i) => {
			if (UNSAFE_KEYS.has(key)) {
				error('bridge-unsafe-key', `${path}/$pick/1/${i}`, `Prototype property "${key}" is forbidden in "$pick".`);
			}
		});
		return;
	}
	if (isOmit(record)) {
		validateBridgeExpression(record.$omit[0], `${path}/$omit/0`, ctx, inLoop, nextDepth);
		record.$omit[1].forEach((key, i) => {
			if (UNSAFE_KEYS.has(key)) {
				error('bridge-unsafe-key', `${path}/$omit/1/${i}`, `Prototype property "${key}" is forbidden in "$omit".`);
			}
		});
		return;
	}
	if (isFilter(record)) {
		validateBridgeExpression(record.$filter[0], `${path}/$filter/0`, ctx, inLoop, nextDepth);
		validateBridgeExpression(record.$filter[1], `${path}/$filter/1`, ctx, true, nextDepth);
		return;
	}
	if (isMap(record)) {
		validateBridgeExpression(record.$map[0], `${path}/$map/0`, ctx, inLoop, nextDepth);
		validateBridgeExpression(record.$map[1], `${path}/$map/1`, ctx, true, nextDepth);
		return;
	}
	if (isCount(record)) {
		validateBridgeExpression(record.$count, `${path}/$count`, ctx, inLoop, nextDepth);
		return;
	}
	if (isBucket(record)) {
		const [expr, thresholds, labels] = record.$bucket;
		validateBridgeExpression(expr, `${path}/$bucket/0`, ctx, inLoop, nextDepth);
		if (labels.length !== thresholds.length + 1) {
			error('bridge-invalid-operator', `${path}/$bucket`, `"$bucket" must have exactly thresholds.length + 1 labels (got ${labels.length} for ${thresholds.length} thresholds).`);
		}
		for (let i = 0; i < thresholds.length; i++) {
			const t = thresholds[i]!;
			if (!Number.isFinite(t)) {
				error('bridge-invalid-operator', `${path}/$bucket/1/${i}`, '"$bucket" thresholds must be finite numbers.');
			} else if (i > 0 && t <= thresholds[i - 1]!) {
				error('bridge-invalid-operator', `${path}/$bucket/1/${i}`, '"$bucket" thresholds must be strictly ascending.');
			}
		}
		return;
	}
	if (isClamp(record)) {
		const [expr, min, max] = record.$clamp;
		validateBridgeExpression(expr, `${path}/$clamp/0`, ctx, inLoop, nextDepth);
		if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
			error('bridge-invalid-operator', `${path}/$clamp`, `"$clamp" requires finite min <= max (got ${min}, ${max}).`);
		}
		return;
	}
	if (isTruncate(record)) {
		const [expr, max] = record.$truncate;
		validateBridgeExpression(expr, `${path}/$truncate/0`, ctx, inLoop, nextDepth);
		if (!Number.isInteger(max) || max < 0) {
			error('bridge-invalid-operator', `${path}/$truncate/1`, `"$truncate" max length must be a non-negative integer (got ${max}).`);
		}
		return;
	}
	if (isCoalesce(record)) {
		for (let i = 0; i < record.$coalesce.length; i++) {
			validateBridgeExpression(record.$coalesce[i], `${path}/$coalesce/${i}`, ctx, inLoop, nextDepth);
			if (ctx.walk.aborted) {
				return;
			}
		}
		return;
	}

	const unknownOp = ownNames.find((key) => key.startsWith('$'));
	if (unknownOp !== undefined) {
		error('bridge-unknown-operator', path, `Unknown or malformed expression operator "${unknownOp}".`);
		return;
	}

	for (const [key, item] of Object.entries(record)) {
		if (!UNSAFE_KEYS.has(key)) {
			validateBridgeExpression(item, `${path}/${pointerKey(key)}`, ctx, inLoop, nextDepth);
			if (ctx.walk.aborted) {
				return;
			}
		}
	}
}

/** Validates a `graft-bridge/1.0` build against its surface (and optional spec). */
export function validateBridge(build: Build, surface: Surface, _spec?: Spec): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const walk = createExprWalkState();
	const error = (code: string, path: string, message: string) => diagnostics.push({ severity: 'error', code, path, message });

	if (!isBridgeBuild(build)) {
		error('bridge-invalid-ui', '/ui', `Expected protocol "${BRIDGE_PROTOCOL}" and catalogId "${BRIDGE_CATALOG_ID}".`);
		return diagnostics;
	}

	for (const key of Object.getOwnPropertyNames(build.ui)) {
		if (!BRIDGE_UI_KEYS.has(key)) {
			error('bridge-invalid-ui', `/ui/${pointerKey(key)}`, `Unexpected property "${key}" on graft-bridge/1.0 ui.`);
		}
	}

	if (Object.keys(build.events).length > 0) {
		error('bridge-events-unsupported', '/events', 'Bridge builds do not support UI events; "events" must be empty.');
	}
	if (Object.keys(build.data).length > 0) {
		error('bridge-data-unsupported', '/data', 'Bridge builds do not support top-level "data" sources; use method "calls" instead.');
	}
	if (build.triggers && Object.keys(build.triggers).length > 0) {
		error('bridge-triggers-unsupported', '/triggers', 'Bridge builds do not support triggers.');
	}

	const methods = (build.ui as unknown as { methods?: unknown }).methods;
	if (!isRecord(methods)) {
		error('bridge-no-methods', '/ui/methods', 'Bridge builds must declare a non-empty "methods" object.');
		return diagnostics;
	}
	const methodNames = Object.getOwnPropertyNames(methods);
	if (methodNames.length === 0) {
		error('bridge-no-methods', '/ui/methods', 'Bridge builds must declare at least one method.');
		return diagnostics;
	}

	const slot = Object.hasOwn(surface.slots, build.mount.slot) ? surface.slots[build.mount.slot] : undefined;
	const slotProps = slot && typeof slot.provides === 'object' ? Object.keys((slot.provides.properties as object | undefined) ?? {}) : [];

	for (const methodName of methodNames) {
		const methodPath = `/ui/methods/${pointerKey(methodName)}`;
		if (UNSAFE_KEYS.has(methodName)) {
			error('bridge-unsafe-key', methodPath, `Method name "${methodName}" is a forbidden prototype property.`);
			continue;
		}
		if (!METHOD_NAME_RE.test(methodName)) {
			error('bridge-invalid-method-name', methodPath, `Invalid method name "${methodName}".`);
			continue;
		}
		const method = methods[methodName];
		if (!isRecord(method)) {
			error('bridge-invalid-method', methodPath, `Method "${methodName}" must be an object.`);
			continue;
		}
		for (const key of Object.getOwnPropertyNames(method)) {
			if (!BRIDGE_METHOD_KEYS.has(key)) {
				error('bridge-invalid-method', `${methodPath}/${pointerKey(key)}`, `Unexpected property "${key}" on bridge method "${methodName}".`);
			}
		}

		if (!isJsonSchema(method.input)) {
			error('bridge-invalid-schema', `${methodPath}/input`, `Method "${methodName}" must declare a valid JSON Schema for "input".`);
		} else {
			try {
				compileSchema(method.input);
			} catch (err) {
				error('bridge-invalid-schema', `${methodPath}/input`, `Method "${methodName}" has an invalid "input" schema: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		if (!isJsonSchema(method.output)) {
			error('bridge-invalid-schema', `${methodPath}/output`, `Method "${methodName}" must declare a valid JSON Schema for "output".`);
		} else {
			try {
				compileSchema(method.output);
			} catch (err) {
				error('bridge-invalid-schema', `${methodPath}/output`, `Method "${methodName}" has an invalid "output" schema: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		// Guards shape check (defense in depth when validateBridge is called directly).
		const guards = method.guards;
		if (guards !== undefined) {
			if (!isRecord(guards)) {
				error('bridge-invalid-guards', `${methodPath}/guards`, `Method "${methodName}" guards must be an object.`);
			} else {
				for (const gKey of Object.getOwnPropertyNames(guards)) {
					if (gKey !== 'cooldownMs' && gKey !== 'rateLimit' && gKey !== 'userActivation') {
						error('bridge-invalid-guards', `${methodPath}/guards/${pointerKey(gKey)}`, `Unexpected guard "${gKey}" on bridge method "${methodName}".`);
					}
				}
				if (guards.cooldownMs !== undefined && (!Number.isInteger(guards.cooldownMs) || (guards.cooldownMs as number) < 0)) {
					error('bridge-invalid-guards', `${methodPath}/guards/cooldownMs`, '"cooldownMs" must be a non-negative integer.');
				}
				if (guards.userActivation !== undefined && typeof guards.userActivation !== 'boolean') {
					error('bridge-invalid-guards', `${methodPath}/guards/userActivation`, '"userActivation" must be a boolean.');
				}
				if (guards.rateLimit !== undefined) {
					const rl = guards.rateLimit;
					if (
						!isRecord(rl) ||
						!Number.isInteger(rl.maxCalls) ||
						(rl.maxCalls as number) < 1 ||
						!Number.isInteger(rl.windowMs) ||
						(rl.windowMs as number) < 1
					) {
						error('bridge-invalid-guards', `${methodPath}/guards/rateLimit`, '"rateLimit" requires positive integers "maxCalls" and "windowMs".');
					}
				}
			}
		}

		const calls = method.calls;
		const seenAliases = new Set<string>();
		let anyCapabilityNeedsActivation = false;
		if (!Array.isArray(calls)) {
			error('bridge-invalid-method', `${methodPath}/calls`, `Method "${methodName}" must declare a "calls" array.`);
		} else {
			if (calls.length > MAX_BRIDGE_CALLS_PER_METHOD) {
				error('bridge-too-many-calls', `${methodPath}/calls`, `Method "${methodName}" declares ${calls.length} calls; at most ${MAX_BRIDGE_CALLS_PER_METHOD} are allowed.`);
			}
			calls.forEach((rawStep, stepIndex) => {
				const stepPath = `${methodPath}/calls/${stepIndex}`;
				if (!isRecord(rawStep)) {
					error('bridge-invalid-call', stepPath, 'Each call step must be an object.');
					return;
				}
				for (const key of Object.getOwnPropertyNames(rawStep)) {
					if (!BRIDGE_STEP_KEYS.has(key)) {
						error('bridge-invalid-call', `${stepPath}/${pointerKey(key)}`, `Unexpected property "${key}" on bridge call step.`);
					}
				}
				const alias = rawStep.as;
				const capName = rawStep.call;
				if (typeof alias !== 'string' || !ALIAS_NAME_RE.test(alias)) {
					error('bridge-invalid-alias', `${stepPath}/as`, `Invalid call step alias "${String(alias)}".`);
				} else if (UNSAFE_KEYS.has(alias)) {
					error('bridge-unsafe-key', `${stepPath}/as`, `Call step alias "${alias}" is a forbidden prototype property.`);
				} else if (seenAliases.has(alias)) {
					error('bridge-duplicate-alias', `${stepPath}/as`, `Duplicate call step alias "${alias}" in method "${methodName}".`);
				}

				const capability = typeof capName === 'string' && Object.hasOwn(surface.capabilities, capName) ? surface.capabilities[capName] : undefined;
				if (typeof capName !== 'string' || !capability) {
					error('build-unknown-capability', `${stepPath}/call`, `Unknown capability "${String(capName)}".`);
				} else if (capability.guards?.userActivation === true) {
					anyCapabilityNeedsActivation = true;
				}

				const exprCtx: ExprCheckContext = { surface, slotProps, seenAliases, diagnostics, walk };
				if (rawStep.when !== undefined) {
					walk.aborted = false;
					validateBridgeExpression(rawStep.when, `${stepPath}/when`, exprCtx, false);
				}
				let skipInputSchema = false;
				if (rawStep.input !== undefined) {
					const beforeInputDiags = diagnostics.length;
					walk.aborted = false;
					validateBridgeExpression(rawStep.input, `${stepPath}/input`, exprCtx, false);
					skipInputSchema =
						walk.aborted ||
						diagnostics
							.slice(beforeInputDiags)
							.some((d) => d.code === 'bridge-unknown-operator' || d.code === 'bridge-unsafe-key');
				}
				if (capability && !skipInputSchema) {
					checkAgainstSchema(
						capability.input,
						rawStep.input ?? null,
						`${stepPath}/input`,
						`Input for "${capName}"`,
						diagnostics,
						rawStep.input === undefined,
					);
				}
				if (typeof alias === 'string' && ALIAS_NAME_RE.test(alias) && !UNSAFE_KEYS.has(alias)) {
					seenAliases.add(alias);
				}
			});
		}

		if (isRecord(guards) && guards.userActivation === false && anyCapabilityNeedsActivation) {
			error(
				'bridge-guard-weakening',
				`${methodPath}/guards/userActivation`,
				`Method "${methodName}" cannot set "userActivation": false because one of its called capabilities requires user activation.`,
			);
		}

		if (!Object.hasOwn(method, 'return')) {
			error('bridge-invalid-method', `${methodPath}/return`, `Method "${methodName}" must declare a "return" expression.`);
		} else {
			walk.aborted = false;
			validateBridgeExpression(method.return, `${methodPath}/return`, { surface, slotProps, seenAliases, diagnostics, walk }, false);
		}
	}

	return diagnostics;
}

function collectExpressions(
	value: unknown,
	visit: (node: Record<string, unknown>) => void,
	state: ExprWalkState,
	depth = 0,
): void {
	if (state.aborted) {
		return;
	}
	if (depth > MAX_BRIDGE_EXPR_DEPTH || --state.remaining < 0) {
		state.aborted = true;
		return;
	}
	if (value === null || value === undefined || typeof value !== 'object') {
		return;
	}
	if (state.active.has(value)) {
		state.aborted = true;
		return;
	}
	state.active.add(value);
	try {
		const nextDepth = depth + 1;
		if (Array.isArray(value)) {
			for (let i = 0; i < value.length; i++) {
				collectExpressions(value[i], visit, state, nextDepth);
				if (state.aborted) {
					return;
				}
			}
			return;
		}
		const record = value as Record<string, unknown>;
		visit(record);
		if (state.aborted) {
			return;
		}
		// Mirror validateBridgeExpression depth counting so operator operand arrays
		// are not counted as an extra nesting level.
		if (isInputRef(record) || isCallRef(record) || isItemRef(record) || isSlotRef(record) || isDataRef(record) || isTargetRef(record)) {
			return;
		}
		if (isCan(record)) {
			if (record.on !== undefined) {
				collectExpressions(record.on, visit, state, nextDepth);
			}
			return;
		}
		if (isEq(record)) {
			collectExpressions(record.$eq[0], visit, state, nextDepth);
			collectExpressions(record.$eq[1], visit, state, nextDepth);
			return;
		}
		if (isAnd(record)) {
			for (let i = 0; i < record.$and.length; i++) {
				collectExpressions(record.$and[i], visit, state, nextDepth);
				if (state.aborted) {
					return;
				}
			}
			return;
		}
		if (isOr(record)) {
			for (let i = 0; i < record.$or.length; i++) {
				collectExpressions(record.$or[i], visit, state, nextDepth);
				if (state.aborted) {
					return;
				}
			}
			return;
		}
		if (isNot(record)) {
			collectExpressions(record.$not, visit, state, nextDepth);
			return;
		}
		const cmp = compareOp(record);
		if (cmp) {
			const args = (record as Record<string, Value[]>)[cmp]!;
			collectExpressions(args[0], visit, state, nextDepth);
			collectExpressions(args[1], visit, state, nextDepth);
			return;
		}
		if (isIf(record)) {
			collectExpressions(record.$if[0], visit, state, nextDepth);
			collectExpressions(record.$if[1], visit, state, nextDepth);
			collectExpressions(record.$if[2], visit, state, nextDepth);
			return;
		}
		if (isDaysSince(record)) {
			collectExpressions(record.$daysSince, visit, state, nextDepth);
			return;
		}
		if (isPick(record)) {
			collectExpressions(record.$pick[0], visit, state, nextDepth);
			return;
		}
		if (isOmit(record)) {
			collectExpressions(record.$omit[0], visit, state, nextDepth);
			return;
		}
		if (isFilter(record)) {
			collectExpressions(record.$filter[0], visit, state, nextDepth);
			collectExpressions(record.$filter[1], visit, state, nextDepth);
			return;
		}
		if (isMap(record)) {
			collectExpressions(record.$map[0], visit, state, nextDepth);
			collectExpressions(record.$map[1], visit, state, nextDepth);
			return;
		}
		if (isCount(record)) {
			collectExpressions(record.$count, visit, state, nextDepth);
			return;
		}
		if (isBucket(record)) {
			collectExpressions(record.$bucket[0], visit, state, nextDepth);
			return;
		}
		if (isClamp(record)) {
			collectExpressions(record.$clamp[0], visit, state, nextDepth);
			return;
		}
		if (isTruncate(record)) {
			collectExpressions(record.$truncate[0], visit, state, nextDepth);
			return;
		}
		if (isCoalesce(record)) {
			for (let i = 0; i < record.$coalesce.length; i++) {
				collectExpressions(record.$coalesce[i], visit, state, nextDepth);
				if (state.aborted) {
					return;
				}
			}
			return;
		}
		for (const item of Object.values(record)) {
			collectExpressions(item, visit, state, nextDepth);
			if (state.aborted) {
				return;
			}
		}
	} finally {
		state.active.delete(value);
	}
}

/** Extracts capabilities and `$can` scopes referenced by a `graft-bridge/1.0` build. */
export function bridgeRefs(build: Build): Pick<Refs, 'capabilities' | 'scopes' | 'catalog'> {
	const capabilities = new Set<string>();
	const scopes = new Set<string>();
	if (!isBridgeBuild(build) || !isRecord(build.ui.methods)) {
		return { capabilities: [], scopes: [], catalog: {} };
	}
	const walk = createExprWalkState();
	const collect = (value: unknown) => {
		walk.aborted = false;
		collectExpressions(
			value,
			(node) => {
				if (isCan(node)) {
					scopes.add(node.$can);
				}
			},
			walk,
		);
	};
	for (const method of Object.values(build.ui.methods)) {
		if (!isRecord(method)) {
			continue;
		}
		if (Array.isArray(method.calls)) {
			for (const step of method.calls) {
				if (!isRecord(step)) {
					continue;
				}
				if (typeof step.call === 'string') {
					capabilities.add(step.call);
				}
				collect(step.when);
				collect(step.input);
			}
		}
		collect(method.return);
	}
	return {
		capabilities: [...capabilities].sort(),
		scopes: [...scopes].sort(),
		catalog: {},
	};
}

/** Returns sorted unique slot prop root names referenced via `$slot` in a bridge build. */
export function slotPropsUsedBridge(build: Build): string[] {
	const props = new Set<string>();
	if (!isBridgeBuild(build) || !isRecord(build.ui.methods)) {
		return [];
	}
	const walk = createExprWalkState();
	const collect = (value: unknown) => {
		walk.aborted = false;
		collectExpressions(
			value,
			(node) => {
				if (isSlotRef(node)) {
					props.add(node.$slot.split('.')[0] ?? '');
				}
			},
			walk,
		);
	};
	for (const method of Object.values(build.ui.methods)) {
		if (!isRecord(method)) {
			continue;
		}
		for (const step of Array.isArray(method.calls) ? method.calls : []) {
			if (!isRecord(step)) {
				continue;
			}
			collect(step.when);
			collect(step.input);
		}
		collect(method.return);
	}
	props.delete('');
	return [...props].sort();
}

function rewriteScopeInValue(value: Value | undefined, from: string, to: string): Value | undefined {
	if (value === null || value === undefined || typeof value !== 'object') {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => rewriteScopeInValue(item, from, to) as Value);
	}
	if (isCan(value)) {
		const next: Record<string, unknown> = { $can: value.$can === from ? to : value.$can };
		if (value.on !== undefined) {
			next.on = rewriteScopeInValue(value.on, from, to);
		}
		return next as unknown as Value;
	}
	const out: Record<string, Value> = {};
	for (const [k, v] of Object.entries(value)) {
		if (UNSAFE_KEYS.has(k)) {
			continue;
		}
		out[k] = rewriteScopeInValue(v as Value, from, to) as Value;
	}
	return out;
}

/** Applies a capability or scope rename migration to a `graft-bridge/1.0` build. */
export function migrateBridge(build: Build, migration: Migration): Build | undefined {
	if (!isBridgeBuild(build)) {
		return undefined;
	}
	if (migration.op !== 'rename') {
		return undefined;
	}
	if (!isRecord(build.ui.methods)) {
		return undefined;
	}
	if (migration.kind === 'capability') {
		let changed = false;
		const nextMethods: Record<string, BridgeMethod> = {};
		for (const [name, method] of Object.entries(build.ui.methods)) {
			if (UNSAFE_KEYS.has(name)) {
				continue;
			}
			const nextCalls: BridgeCallStep[] = method.calls.map((step) => {
				if (step.call === migration.from) {
					changed = true;
					return { ...step, call: migration.to };
				}
				return step;
			});
			nextMethods[name] = { ...method, calls: nextCalls };
		}
		return changed ? ({ ...build, ui: { ...build.ui, methods: nextMethods } } as BridgeBuild) : build;
	}
	if (migration.kind === 'scope') {
		const nextMethods: Record<string, BridgeMethod> = {};
		for (const [name, method] of Object.entries(build.ui.methods)) {
			if (UNSAFE_KEYS.has(name)) {
				continue;
			}
			nextMethods[name] = {
				...method,
				calls: method.calls.map((step) => ({
					...step,
					...(step.when !== undefined ? { when: rewriteScopeInValue(step.when, migration.from, migration.to) } : {}),
					...(step.input !== undefined ? { input: rewriteScopeInValue(step.input, migration.from, migration.to) } : {}),
				})),
				return: rewriteScopeInValue(method.return, migration.from, migration.to) as Value,
			};
		}
		return { ...build, ui: { ...build.ui, methods: nextMethods } } as BridgeBuild;
	}
	if (migration.kind === 'slot') {
		return build;
	}
	return undefined;
}
