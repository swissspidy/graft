import { canonicalJson } from '../surface/hash.ts';
import { compareOp, getPath, isAnd, isCan, isDataRef, isDaysSince, isEq, isIf, isNot, isOr, isSlotRef, isTargetRef } from './expressions.ts';
import type { Value } from './types.ts';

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

function compare(op: string, a: unknown, b: unknown): boolean {
	const comparable = (typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string');
	if (!comparable) {
		return false;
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

const UNSAFE_STEP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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
				if (UNSAFE_STEP_KEYS.has(key) || !Object.hasOwn(context, key)) {
					return null;
				}
				return context[key] ?? null;
			}
			if (typeof record.$step === 'string') {
				const segments = record.$step.split('.');
				if (segments.length === 0 || segments.some((segment) => segment === '' || UNSAFE_STEP_KEYS.has(segment))) {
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
		return Object.fromEntries(Object.entries(record).map(([key, inner]) => [key, resolveStepInput(inner, stepOutputs, context)]));
	}
	return value;
}

/**
 * Resolves a value (a data source's input) against a context: bindings
 * become their values, `$can` and the logic operators become booleans
 * (only `true` counts as true). Pure.
 */
export function evaluate(value: Value | undefined, ctx: EvalContext): unknown {
	if (value === null || value === undefined || typeof value !== 'object') {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => evaluate(item, ctx));
	}
	if (isDataRef(value)) {
		return getPath(ctx.data, value.$data);
	}
	if (isSlotRef(value)) {
		return getPath(ctx.slot, value.$slot);
	}
	if (isTargetRef(value)) {
		return getPath(ctx.target, value.$target);
	}
	if (isCan(value)) {
		return ctx.can(value.$can, value.on === undefined ? undefined : evaluate(value.on, ctx));
	}
	if (isEq(value)) {
		const [a, b] = value.$eq.map((item) => evaluate(item, ctx));
		return canonicalJson(a ?? null) === canonicalJson(b ?? null);
	}
	const op = compareOp(value);
	if (op) {
		const [a, b] = (value as unknown as Record<string, Value[]>)[op]!.map((item) => evaluate(item, ctx));
		return compare(op, a, b);
	}
	if (isIf(value)) {
		const [condition, then, otherwise] = value.$if;
		return evaluate(evaluate(condition, ctx) === true ? then : otherwise, ctx);
	}
	if (isDaysSince(value)) {
		const date = evaluate(value.$daysSince, ctx);
		const time = typeof date === 'string' ? Date.parse(date) : Number.NaN;
		return Number.isNaN(time) ? null : Math.floor(((ctx.now ?? Date.now()) - time) / DAY);
	}
	if (isAnd(value)) {
		return value.$and.every((item) => evaluate(item, ctx) === true);
	}
	if (isOr(value)) {
		return value.$or.some((item) => evaluate(item, ctx) === true);
	}
	if (isNot(value)) {
		return evaluate(value.$not, ctx) !== true;
	}
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, evaluate(item as Value, ctx)]));
}
