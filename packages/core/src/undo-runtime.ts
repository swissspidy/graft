import { UNSAFE_KEYS } from './build/expressions.ts';
import { canonicalJson, sha256 } from './surface/hash.ts';
import type { Capability } from './surface/types.ts';

/**
 * Pure, zero-schema runtime undo contract and conflict-aware precondition
 * evaluator. Exported from `@swissspidy/graft-core/runtime` without pulling
 * `@cfworker/json-schema` or `yaml` into browser bundles.
 */

/** Where one input field of a reverse call or precondition read comes from. */
export type UndoValue = { input: string } | { output: string };

/**
 * Declarative precondition checked before executing an undo reverse write.
 * Runs a read capability on the same surface and compares an extracted field
 * (or canonical SHA-256 hash of the selected value) against the value captured
 * when the original write succeeded.
 */
export interface UndoPrecondition {
	/** Read capability of the same surface used to inspect current record state. */
	capability: string;
	/** Input fields for the read capability, resolved from original input/output. */
	input: Record<string, UndoValue>;
	/** RFC 6901 JSON Pointer into the read capability's output to compare ("" for whole output). */
	pointer: string;
	/**
	 * How to obtain the expected value at write time:
	 * - `{ output: "<pointer>" }`: read from original write's projected output (e.g. `"/status"`).
	 * - `{ input: "<field>" }`: read from original write's input.
	 * - `{ value: <literal> }`: fixed expected JSON value (e.g. `"done"`).
	 */
	expect: UndoValue | { value: unknown };
	/**
	 * Comparison mode: `'equals'` (canonical JSON equality, default) or `'hash'`
	 * (stores only `sha256:<hex>` of canonical JSON at write time).
	 */
	mode?: 'equals' | 'hash';
}

/** How to put back what a write did. */
export interface Undo {
	/** The reverse: a write capability of the same surface. */
	capability: string;
	/** Each input field of the reverse: a field of the original input, or a JSON Pointer into the original's answer. */
	input: Record<string, UndoValue>;
	/** Optional conflict-detection precondition; omitted when unused (preserves existing surface hashes). */
	precondition?: UndoPrecondition;
}

export interface ResolvedUndoPrecondition {
	capability: string;
	input: Record<string, unknown>;
	pointer: string;
	mode: 'equals' | 'hash';
	/** Expected value (when mode === 'equals') or `sha256:<hex>` (when mode === 'hash'). */
	expected: unknown;
}

/** A reverse call, ready to run. */
export interface UndoCall {
	capability: string;
	input: Record<string, unknown>;
	/** Present only when the write's `Undo` declared a `precondition`. */
	precondition?: ResolvedUndoPrecondition;
}

export interface UndoPreconditionResult {
	ok: boolean;
	/** Stable code `'undo-conflict'` when current state no longer matches `precondition.expected` (or `'undo-precondition-failed'` on malformed pointer/precondition). */
	code?: 'undo-conflict' | 'undo-precondition-failed';
	message?: string;
	expected?: unknown;
	actual?: unknown;
}

const SHA256_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ARRAY_INDEX_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const INVALID_TILDE_ESCAPE = /~(?![01])/;
const ALLOWED_UNDO_KEYS = new Set(['capability', 'input', 'precondition']);
const ALLOWED_PRECONDITION_KEYS = new Set(['capability', 'input', 'pointer', 'expect', 'mode']);
const MAX_UNDO_WALK_DEPTH = 64;
const MAX_UNDO_WALK_NODES = 10_000;

export const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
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
};

export function hasUnsafeOwnKeys(obj: object): boolean {
	for (const key of Object.getOwnPropertyNames(obj)) {
		if (UNSAFE_KEYS.has(key)) {
			return true;
		}
	}
	return false;
}

/**
 * Pure, cycle-safe recursive unsafe-key detector inspecting `Object.getOwnPropertyNames`
 * at every depth for `__proto__`, `constructor`, and `prototype`. Also fails closed
 * on cycles, non-plain objects, and excessive depth/node budgets.
 */
export function hasUnsafeKeysRecursive(
	value: unknown,
	maxDepth = MAX_UNDO_WALK_DEPTH,
	maxNodes = MAX_UNDO_WALK_NODES,
): boolean {
	if (value === null || value === undefined || typeof value !== 'object') {
		return false;
	}
	const ancestors = new Set<object>();
	const stack: Array<{ node: object; depth: number; exiting: boolean }> = [{ node: value, depth: 0, exiting: false }];
	let visitedNodes = 0;

	while (stack.length > 0) {
		const frame = stack.pop()!;
		if (frame.exiting) {
			ancestors.delete(frame.node);
			continue;
		}
		const { node, depth } = frame;
		if (depth > maxDepth || ancestors.has(node)) {
			return true;
		}
		const isArray = Array.isArray(node);
		if (!isArray && !isPlainRecord(node)) {
			return true;
		}
		visitedNodes += 1;
		if (visitedNodes > maxNodes) {
			return true;
		}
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
		ancestors.add(node);
		stack.push({ node, depth, exiting: true });
		for (const name of names) {
			if (isArray && name === 'length') {
				continue;
			}
			const child = (node as Record<string, unknown>)[name];
			if (child !== null && child !== undefined && typeof child === 'object') {
				stack.push({ node: child, depth: depth + 1, exiting: false });
			}
		}
	}
	return false;
}

/**
 * Validates that a value is a finite, acyclic, prototype-safe JSON value
 * (only `null`, booleans, strings, finite numbers, dense arrays, and plain
 * records with safe own keys). Rejects `undefined`, functions, symbols,
 * `BigInt`, `NaN`, `±Infinity`, sparse arrays, non-plain objects, cycles,
 * and excessive depth/node budgets.
 */
export function isValidJsonValue(
	value: unknown,
	maxDepth = MAX_UNDO_WALK_DEPTH,
	maxNodes = MAX_UNDO_WALK_NODES,
): boolean {
	if (value === null || typeof value === 'boolean' || typeof value === 'string') {
		return true;
	}
	if (typeof value === 'number') {
		return Number.isFinite(value);
	}
	if (typeof value !== 'object') {
		return false;
	}
	const ancestors = new Set<object>();
	const stack: Array<{ node: object; depth: number; exiting: boolean }> = [{ node: value, depth: 0, exiting: false }];
	let visitedNodes = 0;

	while (stack.length > 0) {
		const frame = stack.pop()!;
		if (frame.exiting) {
			ancestors.delete(frame.node);
			continue;
		}
		const { node, depth } = frame;
		if (depth > maxDepth || ancestors.has(node)) {
			return false;
		}
		const isArray = Array.isArray(node);
		if (!isArray && !isPlainRecord(node)) {
			return false;
		}
		visitedNodes += 1;
		if (visitedNodes > maxNodes) {
			return false;
		}
		const names = Object.getOwnPropertyNames(node);
		visitedNodes += names.length;
		if (visitedNodes > maxNodes) {
			return false;
		}
		for (const name of names) {
			if (UNSAFE_KEYS.has(name)) {
				return false;
			}
		}
		if (isArray) {
			for (let i = 0; i < node.length; i += 1) {
				if (!Object.hasOwn(node, i)) {
					return false;
				}
			}
		}
		ancestors.add(node);
		stack.push({ node, depth, exiting: true });
		for (const name of names) {
			if (isArray && name === 'length') {
				continue;
			}
			const child = (node as Record<string, unknown>)[name];
			if (child === null || typeof child === 'boolean' || typeof child === 'string') {
				continue;
			}
			if (typeof child === 'number') {
				if (!Number.isFinite(child)) {
					return false;
				}
				continue;
			}
			if (typeof child === 'object') {
				stack.push({ node: child, depth: depth + 1, exiting: false });
				continue;
			}
			return false;
		}
	}
	return true;
}

export function isValidPointer(path: unknown): path is string {
	if (typeof path !== 'string') {
		return false;
	}
	if (path === '') {
		return true;
	}
	if (!path.startsWith('/') || INVALID_TILDE_ESCAPE.test(path)) {
		return false;
	}
	const segments = path.slice(1).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
	return segments.every((segment) => !UNSAFE_KEYS.has(segment));
}

export function readPointer(value: unknown, path: string): { found: true; value: unknown } | { found: false; invalid?: boolean } {
	if (!isValidPointer(path)) {
		return { found: false, invalid: true };
	}
	if (path === '') {
		return value === undefined ? { found: false } : { found: true, value };
	}
	const segments = path
		.slice(1)
		.split('/')
		.map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));

	let current: unknown = value;
	for (const segment of segments) {
		if (UNSAFE_KEYS.has(segment)) {
			return { found: false, invalid: true };
		}
		if (Array.isArray(current)) {
			if (!ARRAY_INDEX_PATTERN.test(segment)) {
				return { found: false };
			}
			const index = Number(segment);
			if (index < 0 || index >= current.length || !Object.hasOwn(current, index)) {
				return { found: false };
			}
			current = current[index];
		} else if (isPlainRecord(current)) {
			if (!Object.hasOwn(current, segment)) {
				return { found: false };
			}
			current = current[segment];
		} else {
			return { found: false };
		}
	}
	return current === undefined ? { found: false } : { found: true, value: current };
}

export function isValidUndoValue(value: unknown): value is UndoValue {
	if (!isPlainRecord(value) || hasUnsafeOwnKeys(value)) {
		return false;
	}
	const keys = Object.keys(value);
	if (keys.length !== 1) {
		return false;
	}
	if (keys[0] === 'input') {
		return typeof value.input === 'string' && value.input.length > 0 && !UNSAFE_KEYS.has(value.input);
	}
	if (keys[0] === 'output') {
		return isValidPointer(value.output);
	}
	return false;
}

export function isValidUndoExpect(value: unknown): value is UndoValue | { value: unknown } {
	if (!isPlainRecord(value) || hasUnsafeOwnKeys(value)) {
		return false;
	}
	const keys = Object.keys(value);
	if (keys.length !== 1) {
		return false;
	}
	if (keys[0] === 'value') {
		return isValidJsonValue(value.value);
	}
	return isValidUndoValue(value);
}

function parseUndoInputMap(raw: unknown): Record<string, UndoValue> | undefined {
	if (!isPlainRecord(raw) || hasUnsafeOwnKeys(raw)) {
		return undefined;
	}
	const entries: Record<string, UndoValue> = {};
	for (const [key, val] of Object.entries(raw)) {
		if (UNSAFE_KEYS.has(key) || !isValidUndoValue(val)) {
			return undefined;
		}
		entries[key] = val;
	}
	return entries;
}

function parseUndoPrecondition(raw: unknown): UndoPrecondition | undefined {
	if (!isPlainRecord(raw) || hasUnsafeOwnKeys(raw)) {
		return undefined;
	}
	for (const key of Object.keys(raw)) {
		if (!ALLOWED_PRECONDITION_KEYS.has(key)) {
			return undefined;
		}
	}
	if (typeof raw.capability !== 'string' || raw.capability.length === 0 || UNSAFE_KEYS.has(raw.capability)) {
		return undefined;
	}
	const input = parseUndoInputMap(raw.input);
	if (!input) {
		return undefined;
	}
	if (!isValidPointer(raw.pointer)) {
		return undefined;
	}
	if (!isValidUndoExpect(raw.expect)) {
		return undefined;
	}
	if (raw.mode !== undefined && raw.mode !== 'equals' && raw.mode !== 'hash') {
		return undefined;
	}
	const precondition: UndoPrecondition = {
		capability: raw.capability,
		input,
		pointer: raw.pointer,
		expect: raw.expect,
	};
	if (raw.mode !== undefined) {
		precondition.mode = raw.mode;
	}
	return precondition;
}

/** The undo a capability's binding declares, if any (returns undefined if absent or structurally invalid/unsafe). */
export function undoOf(capability: Capability | undefined): Undo | undefined {
	const raw = (capability?.binding as { undo?: unknown } | undefined)?.undo;
	if (!isPlainRecord(raw) || hasUnsafeKeysRecursive(raw)) {
		return undefined;
	}
	for (const key of Object.keys(raw)) {
		if (!ALLOWED_UNDO_KEYS.has(key)) {
			return undefined;
		}
	}
	if (typeof raw.capability !== 'string' || raw.capability.length === 0 || UNSAFE_KEYS.has(raw.capability)) {
		return undefined;
	}
	const input = parseUndoInputMap(raw.input);
	if (!input) {
		return undefined;
	}
	const undo: Undo = {
		capability: raw.capability,
		input,
	};
	if (raw.precondition !== undefined) {
		const precondition = parseUndoPrecondition(raw.precondition);
		if (!precondition) {
			return undefined;
		}
		undo.precondition = precondition;
	}
	return undo;
}

/**
 * Evaluates a resolved undo precondition against the current output of the
 * precondition's read capability. Returns `{ ok: false, code: 'undo-conflict' }`
 * if the record was modified since the original write.
 */
export async function evaluateUndoPrecondition(
	precondition: ResolvedUndoPrecondition,
	currentOutput: unknown,
): Promise<UndoPreconditionResult> {
	if (
		!isPlainRecord(precondition) ||
		hasUnsafeKeysRecursive(precondition) ||
		!isPlainRecord(precondition.input) ||
		!isValidJsonValue(precondition.input) ||
		(precondition.mode !== 'equals' && precondition.mode !== 'hash') ||
		!isValidPointer(precondition.pointer)
	) {
		return {
			ok: false,
			code: 'undo-precondition-failed',
			message: 'Undo precondition is malformed or uses an invalid JSON Pointer.',
		};
	}

	if (precondition.mode === 'hash') {
		if (typeof precondition.expected !== 'string' || !SHA256_HASH_PATTERN.test(precondition.expected)) {
			return {
				ok: false,
				code: 'undo-precondition-failed',
				message: 'Undo precondition expected hash must match "sha256:<64-hex>".',
			};
		}
	} else if (!isValidJsonValue(precondition.expected)) {
		return {
			ok: false,
			code: 'undo-precondition-failed',
			message: 'Undo precondition expected value must be a valid finite JSON value.',
		};
	}

	const extracted = readPointer(currentOutput, precondition.pointer);
	if (!extracted.found) {
		if (extracted.invalid) {
			return {
				ok: false,
				code: 'undo-precondition-failed',
				message: `Invalid undo precondition pointer "${precondition.pointer}".`,
			};
		}
		return {
			ok: false,
			code: 'undo-conflict',
			message: `Undo refused: expected value at "${precondition.pointer}" is no longer present.`,
			expected: precondition.expected,
			actual: undefined,
		};
	}

	if (!isValidJsonValue(extracted.value)) {
		return {
			ok: false,
			code: 'undo-precondition-failed',
			message: `Undo precondition target at "${precondition.pointer}" contains an unsafe or invalid value.`,
		};
	}

	if (precondition.mode === 'hash') {
		const actualHash = `sha256:${await sha256(canonicalJson(extracted.value))}`;
		if (actualHash !== precondition.expected) {
			return {
				ok: false,
				code: 'undo-conflict',
				message: `Undo refused: value at "${precondition.pointer}" changed since the original write.`,
				expected: precondition.expected,
				actual: actualHash,
			};
		}
		return { ok: true, expected: precondition.expected, actual: actualHash };
	}

	const expectedJson = canonicalJson(precondition.expected);
	const actualJson = canonicalJson(extracted.value);
	if (actualJson !== expectedJson) {
		return {
			ok: false,
			code: 'undo-conflict',
			message: `Undo refused: value at "${precondition.pointer}" changed since the original write.`,
			expected: precondition.expected,
			actual: extracted.value,
		};
	}
	return { ok: true, expected: precondition.expected, actual: extracted.value };
}
