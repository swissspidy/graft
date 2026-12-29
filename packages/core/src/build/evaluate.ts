import {
	compareOp,
	getPath,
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
} from './expressions.ts';
import type { Value } from './types.ts';

/** Maximum number of array elements processed by `$filter`, `$map`, `$count`, and array `$pick`/`$omit`. */
export const MAX_EVAL_ARRAY_LENGTH = 500;

/** Maximum total recursive evaluation steps and loop iterations per top-level evaluation or invocation. */
export const MAX_EVAL_STEPS = 10_000;

const MAX_EVAL_DEPTH = 64;

/** Shared mutable step counter threaded through recursive `evaluate()` calls. */
export interface EvalBudget {
	steps: number;
	limit: number;
}

export interface EvalContext {
	/** Loaded data sources by name; a source that is still loading is absent. */
	data: Record<string, unknown>;
	/** Props the slot provides. */
	slot: Record<string, unknown>;
	/** Host-specific permission check, on an object (e.g. a post) or none. */
	can(scope: string, on: unknown): boolean;
	/** The time `$daysSince` counts to, in ms since the epoch. Default: now. */
	now?: number;
	/** A trigger's current target, which `$target` reads. */
	target?: unknown;
	/** A bridge method's validated input, which `$input` reads. */
	input?: unknown;
	/** Outputs of earlier bridge call steps by alias, which `$call` reads. */
	calls?: Record<string, unknown>;
	/** Current array element inside `$filter` or `$map`, which `$item` reads. */
	item?: unknown;
	/** Optional shared step budget charged across all evaluations in one invocation. */
	budget?: EvalBudget;
}

/**
 * Builds a `$can` checker from a map of usable scopes (granted and permitted
 * for the viewer) and optional per-scope object flags (`on.can[flag]`).
 */
export function createCan(usable: Record<string, boolean>, objectChecks: Record<string, string> = {}) {
	return (scope: string, on?: unknown): boolean => {
		if (!Object.hasOwn(usable, scope) || usable[scope] !== true) {
			return false;
		}
		const key = Object.hasOwn(objectChecks, scope) ? objectChecks[scope] : undefined;
		if (key && typeof on === 'object' && on !== null) {
			const can = (on as { can?: Record<string, unknown> }).can;
			if (can && Object.hasOwn(can, key)) {
				return can[key] === true;
			}
		}
		return true;
	};
}

const DAY = 24 * 60 * 60 * 1000;

function compare(op: string, a: unknown, b: unknown, budget: EvalBudget): boolean {
	const comparable = (typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string');
	if (!comparable) {
		return false;
	}
	if (typeof a === 'string' && typeof b === 'string') {
		const minLen = Math.min(a.length, b.length);
		if (minLen > 64) {
			chargeEvalSteps(budget, Math.floor(minLen / 64));
		}
	}
	const [x, y] = [a as number | string, b as number | string];
	switch (op) {
		case '$gt':
			return x > y;
		case '$gte':
			return x >= y;
		case '$lt':
			return x < y;
		default:
			return x <= y;
	}
}

/** One resolved step inside a multi-step Action. */
export interface ActionStep {
	as?: string;
	capability: string;
	input: unknown;
	store?: string;
}

/** A capability call (or bounded step sequence) with its input resolved, ready to invoke. */
export interface Action {
	$action: true;
	capability: string;
	input: unknown;
	/** Optional absolute JSON Pointer in local UI state where a single-call output is stored. */
	store?: string;
	/** Optional bounded sequence of steps (1..5); when present, runs sequentially instead of `capability`. */
	steps?: ActionStep[];
	/** Resolved event context for multi-step actions, substituted in one pass alongside `$step`. */
	context?: Record<string, unknown>;
	then: string[];
	notice?: string;
	/** The row the action was resolved for, used by remove-row. */
	row?: unknown;
}

export function isAction(value: unknown): value is Action {
	return typeof value === 'object' && value !== null && (value as { $action?: unknown }).$action === true;
}

/**
 * Replaces `{"$context": key}` (when `context` is provided) and
 * `{"$step": "<as>.<path>"}` (or `{"$step": "<as>"}`) in a step's input in a
 * single non-recursive pass so values pulled from runtime context or earlier
 * steps are returned verbatim and never re-interpreted as references. Blocks
 * prototype keys and reads own properties only.
 */
export function resolveStepInput(
	value: unknown,
	stepOutputs: Record<string, unknown>,
	context?: Record<string, unknown>,
): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => resolveStepInput(item, stepOutputs, context));
	}
	if (typeof value === 'object' && value !== null) {
		const record = value as Record<string, unknown>;
		const keys = Object.keys(record);
		if (keys.length === 1) {
			if (context !== undefined && typeof record.$context === 'string') {
				const key = record.$context;
				if (UNSAFE_KEYS.has(key) || !Object.hasOwn(context, key)) {
					return null;
				}
				return context[key] ?? null;
			}
			if (typeof record.$step === 'string') {
				const segments = record.$step.split('.');
				if (segments.length === 0 || segments.some((segment) => segment === '' || UNSAFE_KEYS.has(segment))) {
					return null;
				}
				let current: unknown = stepOutputs;
				for (const segment of segments) {
					if (current === null || current === undefined || typeof current !== 'object') {
						return null;
					}
					if (Array.isArray(current)) {
						if (!/^\d+$/.test(segment)) {
							return null;
						}
						const idx = Number(segment);
						current = idx >= 0 && idx < current.length ? current[idx] : undefined;
					} else {
						current = Object.hasOwn(current, segment) ? (current as Record<string, unknown>)[segment] : undefined;
					}
				}
				return current ?? null;
			}
		}
		return Object.fromEntries(
			Object.entries(record)
				.filter(([key]) => !UNSAFE_KEYS.has(key))
				.map(([key, inner]) => [key, resolveStepInput(inner, stepOutputs, context)]),
		);
	}
	return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertBoundedArray(list: unknown[], op: string): void {
	if (list.length > MAX_EVAL_ARRAY_LENGTH) {
		throw new RangeError(`${op} array length ${list.length} exceeds limit of ${MAX_EVAL_ARRAY_LENGTH}.`);
	}
}

const MAX_EQ_DEPTH = 64;

function normalizeJsonValue(value: unknown): unknown {
	if (typeof value === 'number') {
		return Number.isFinite(value) ? value : null;
	}
	if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
		return null;
	}
	return value;
}

function isOmittedObjectProp(value: unknown): boolean {
	return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function equalJsonValues(a: unknown, b: unknown, budget: EvalBudget, depth = 0): boolean {
	chargeEvalSteps(budget);
	const na = normalizeJsonValue(a);
	const nb = normalizeJsonValue(b);
	if (typeof na === 'string' && typeof nb === 'string' && na.length === nb.length && na.length > 64) {
		chargeEvalSteps(budget, Math.floor(na.length / 64));
	}
	if (na === nb) {
		return true;
	}
	if (na === null || nb === null || typeof na !== 'object' || typeof nb !== 'object') {
		return false;
	}
	if (depth >= MAX_EQ_DEPTH) {
		throw new RangeError(`Expression equality exceeded the maximum nesting depth of ${MAX_EQ_DEPTH}.`);
	}
	const aIsArray = Array.isArray(na);
	const bIsArray = Array.isArray(nb);
	if (aIsArray !== bIsArray) {
		return false;
	}
	if (aIsArray) {
		const arrA = na as unknown[];
		const arrB = nb as unknown[];
		if (arrA.length !== arrB.length) {
			return false;
		}
		for (let i = 0; i < arrA.length; i++) {
			if (!equalJsonValues(arrA[i], arrB[i], budget, depth + 1)) {
				return false;
			}
		}
		return true;
	}
	const objA = na as Record<string, unknown>;
	const objB = nb as Record<string, unknown>;
	const keysA = Object.keys(objA);
	const keysB = Object.keys(objB);
	chargeEvalSteps(budget, keysA.length + keysB.length);
	let definedA = 0;
	for (const key of keysA) {
		if (!isOmittedObjectProp(objA[key])) {
			definedA++;
		}
	}
	let definedB = 0;
	for (const key of keysB) {
		if (!isOmittedObjectProp(objB[key])) {
			definedB++;
		}
	}
	if (definedA !== definedB) {
		return false;
	}
	for (const key of keysA) {
		const valA = objA[key];
		if (isOmittedObjectProp(valA)) {
			continue;
		}
		if (!Object.hasOwn(objB, key) || !Object.prototype.propertyIsEnumerable.call(objB, key)) {
			return false;
		}
		const valB = objB[key];
		if (isOmittedObjectProp(valB)) {
			return false;
		}
		if (!equalJsonValues(valA, valB, budget, depth + 1)) {
			return false;
		}
	}
	return true;
}

function pickRecord(record: Record<string, unknown>, keys: string[], budget: EvalBudget): Record<string, unknown> {
	chargeEvalSteps(budget, keys.length);
	const out: Record<string, unknown> = {};
	for (const key of keys) {
		if (!UNSAFE_KEYS.has(key) && Object.hasOwn(record, key) && Object.prototype.propertyIsEnumerable.call(record, key)) {
			out[key] = record[key];
		}
	}
	return out;
}

function omitRecord(record: Record<string, unknown>, keys: ReadonlySet<string>, budget: EvalBudget): Record<string, unknown> {
	const recordKeys = Object.keys(record);
	chargeEvalSteps(budget, recordKeys.length);
	const out: Record<string, unknown> = {};
	for (const key of recordKeys) {
		if (!UNSAFE_KEYS.has(key) && !keys.has(key)) {
			out[key] = record[key];
		}
	}
	return out;
}

function chargeEvalSteps(budget: EvalBudget, count = 1): void {
	budget.steps += count;
	if (budget.steps > budget.limit) {
		throw new RangeError(`Expression evaluation exceeded the limit of ${budget.limit} steps.`);
	}
}

function readPath(root: unknown, path: string, budget: EvalBudget): unknown {
	if (path.length > 64) {
		chargeEvalSteps(budget, Math.ceil(path.length / 64));
	}
	return getPath(root, path);
}

/**
 * Resolves a value (a data source's input or bridge expression) against a
 * context: bindings become their values, `$can` and the logic operators become
 * booleans (only `true` counts as true), and pure projection/redaction/
 * quantization operators transform bounded values. Pure.
 */
export function evaluate(value: Value | undefined, ctx: EvalContext): unknown {
	const budget: EvalBudget = ctx.budget ?? { steps: 0, limit: MAX_EVAL_STEPS };
	const scopedCtx: EvalContext = ctx.budget ? ctx : { ...ctx, budget };
	return evaluateInternal(value, scopedCtx, budget, 0);
}

function evaluateInternal(value: Value | undefined, ctx: EvalContext, budget: EvalBudget, depth: number): unknown {
	if (depth > MAX_EVAL_DEPTH) {
		throw new RangeError(`Expression evaluation exceeded the maximum depth of ${MAX_EVAL_DEPTH}.`);
	}
	chargeEvalSteps(budget);
	if (value === null || value === undefined || typeof value !== 'object') {
		return value;
	}
	const nextDepth = depth + 1;
	if (Array.isArray(value)) {
		if (value.length > budget.limit - budget.steps) {
			chargeEvalSteps(budget, value.length);
		}
		return value.map((item) => evaluateInternal(item, ctx, budget, nextDepth));
	}
	const objKeys = Object.keys(value);
	if (!objKeys.some((key) => key.startsWith('$'))) {
		if (objKeys.length - UNSAFE_KEYS.size > budget.limit - budget.steps) {
			chargeEvalSteps(budget, objKeys.length);
		}
		const result: Record<string, unknown> = {};
		for (const key of objKeys) {
			if (!UNSAFE_KEYS.has(key)) {
				result[key] = evaluateInternal((value as Record<string, Value>)[key], ctx, budget, nextDepth);
			}
		}
		return result;
	}
	if (isDataRef(value)) {
		return readPath(ctx.data, value.$data, budget);
	}
	if (isSlotRef(value)) {
		return readPath(ctx.slot, value.$slot, budget);
	}
	if (isTargetRef(value)) {
		return readPath(ctx.target, value.$target, budget);
	}
	if (isInputRef(value)) {
		return readPath(ctx.input, value.$input, budget);
	}
	if (isCallRef(value)) {
		return readPath(ctx.calls, value.$call, budget);
	}
	if (isItemRef(value)) {
		return readPath(ctx.item, value.$item, budget);
	}
	if (isCan(value)) {
		return ctx.can(value.$can, value.on === undefined ? undefined : evaluateInternal(value.on, ctx, budget, nextDepth));
	}
	if (isEq(value)) {
		const [a, b] = value.$eq.map((item) => evaluateInternal(item, ctx, budget, nextDepth));
		return equalJsonValues(a ?? null, b ?? null, budget);
	}
	const op = compareOp(value);
	if (op) {
		const [a, b] = (value as unknown as Record<string, Value[]>)[op]!.map((item) => evaluateInternal(item, ctx, budget, nextDepth));
		return compare(op, a, b, budget);
	}
	if (isIf(value)) {
		const [condition, then, otherwise] = value.$if;
		return evaluateInternal(evaluateInternal(condition, ctx, budget, nextDepth) === true ? then : otherwise, ctx, budget, nextDepth);
	}
	if (isDaysSince(value)) {
		const date = evaluateInternal(value.$daysSince, ctx, budget, nextDepth);
		if (typeof date === 'string' && date.length > 64) {
			chargeEvalSteps(budget, Math.floor(date.length / 64));
		}
		const time = typeof date === 'string' ? Date.parse(date) : Number.NaN;
		return Number.isNaN(time) ? null : Math.floor(((ctx.now ?? Date.now()) - time) / DAY);
	}
	if (isAnd(value)) {
		return value.$and.every((item) => evaluateInternal(item, ctx, budget, nextDepth) === true);
	}
	if (isOr(value)) {
		return value.$or.some((item) => evaluateInternal(item, ctx, budget, nextDepth) === true);
	}
	if (isNot(value)) {
		return evaluateInternal(value.$not, ctx, budget, nextDepth) !== true;
	}
	if (isPick(value)) {
		const [targetExpr, keys] = value.$pick;
		if (keys.length > budget.limit - budget.steps) {
			chargeEvalSteps(budget, keys.length);
		}
		const target = evaluateInternal(targetExpr, ctx, budget, nextDepth);
		if (Array.isArray(target)) {
			assertBoundedArray(target, '$pick');
			chargeEvalSteps(budget, target.length);
			let pickedRecord = false;
			const out = target.map((entry) => {
				if (isPlainRecord(entry)) {
					pickedRecord = true;
					return pickRecord(entry, keys, budget);
				}
				return null;
			});
			if (!pickedRecord) {
				chargeEvalSteps(budget, keys.length);
			}
			return out;
		}
		if (isPlainRecord(target)) {
			return pickRecord(target, keys, budget);
		}
		chargeEvalSteps(budget, keys.length);
		return null;
	}
	if (isOmit(value)) {
		const [targetExpr, keys] = value.$omit;
		chargeEvalSteps(budget, keys.length);
		const target = evaluateInternal(targetExpr, ctx, budget, nextDepth);
		if (Array.isArray(target)) {
			assertBoundedArray(target, '$omit');
			chargeEvalSteps(budget, target.length);
			if (target.length === 0) {
				return [];
			}
			let drop: Set<string> | undefined;
			return target.map((entry) => {
				if (!isPlainRecord(entry)) {
					return null;
				}
				drop ??= new Set(keys);
				return omitRecord(entry, drop, budget);
			});
		}
		if (!isPlainRecord(target)) {
			return null;
		}
		return omitRecord(target, new Set(keys), budget);
	}
	if (isFilter(value)) {
		const [listExpr, predExpr] = value.$filter;
		const list = evaluateInternal(listExpr, ctx, budget, nextDepth);
		if (!Array.isArray(list)) {
			return [];
		}
		assertBoundedArray(list, '$filter');
		const out: unknown[] = [];
		for (const item of list) {
			chargeEvalSteps(budget);
			if (evaluateInternal(predExpr, { ...ctx, item, budget }, budget, nextDepth) === true) {
				out.push(item);
			}
		}
		return out;
	}
	if (isMap(value)) {
		const [listExpr, tplExpr] = value.$map;
		const list = evaluateInternal(listExpr, ctx, budget, nextDepth);
		if (!Array.isArray(list)) {
			return [];
		}
		assertBoundedArray(list, '$map');
		const out: unknown[] = [];
		for (const item of list) {
			chargeEvalSteps(budget);
			out.push(evaluateInternal(tplExpr, { ...ctx, item, budget }, budget, nextDepth));
		}
		return out;
	}
	if (isCount(value)) {
		const list = evaluateInternal(value.$count, ctx, budget, nextDepth);
		if (!Array.isArray(list)) {
			return 0;
		}
		assertBoundedArray(list, '$count');
		return list.length;
	}
	if (isBucket(value)) {
		const [expr, thresholds, labels] = value.$bucket;
		chargeEvalSteps(
			budget,
			labels.length === thresholds.length + 1 ? thresholds.length : Math.max(thresholds.length, labels.length),
		);
		if (thresholds.length === 0 || labels.length !== thresholds.length + 1) {
			return null;
		}
		for (let i = 0; i < thresholds.length; i++) {
			const t = thresholds[i]!;
			if (!Number.isFinite(t) || (i > 0 && t <= thresholds[i - 1]!)) {
				return null;
			}
		}
		const n = evaluateInternal(expr, ctx, budget, nextDepth);
		if (typeof n !== 'number' || !Number.isFinite(n)) {
			return null;
		}
		for (let i = 0; i < thresholds.length; i++) {
			if (n < thresholds[i]!) {
				return labels[i]!;
			}
		}
		return labels[thresholds.length]!;
	}
	if (isClamp(value)) {
		const [expr, min, max] = value.$clamp;
		const n = evaluateInternal(expr, ctx, budget, nextDepth);
		if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isFinite(min) || !Number.isFinite(max) || min > max) {
			return null;
		}
		return Math.min(max, Math.max(min, n));
	}
	if (isTruncate(value)) {
		const [expr, max] = value.$truncate;
		const text = evaluateInternal(expr, ctx, budget, nextDepth);
		if (typeof text !== 'string' || !Number.isFinite(max) || max < 0) {
			return null;
		}
		const limit = Math.floor(max);
		if (text.length <= limit) {
			return text;
		}
		let count = 0;
		let utf16End = 0;
		while (utf16End < text.length && count < limit) {
			const cp = text.codePointAt(utf16End)!;
			utf16End += cp > 0xffff ? 2 : 1;
			count++;
			if ((count & 63) === 0) {
				chargeEvalSteps(budget);
			}
		}
		return utf16End < text.length ? text.slice(0, utf16End) : text;
	}
	if (isCoalesce(value)) {
		for (const candidate of value.$coalesce) {
			const resolved = evaluateInternal(candidate, ctx, budget, nextDepth);
			if (resolved !== null && resolved !== undefined) {
				return resolved;
			}
		}
		return null;
	}
	const unknownOp = objKeys.find((key) => key.startsWith('$'))!;
	throw new Error(`Unknown or malformed expression operator "${unknownOp}".`);
}
