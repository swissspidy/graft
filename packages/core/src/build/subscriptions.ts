import type { SubscriptionMode } from '../surface/types.ts';
import { UNSAFE_KEYS } from './expressions.ts';
import type { DataSource, SubscriptionPatchOp } from './types.ts';

/**
 * Pure, browser-safe runtime subscription types and patch application helpers.
 * Exported from both `@swissspidy/graft-core` and `@swissspidy/graft-core/runtime`
 * with zero JSON Schema or YAML dependencies.
 */

export const SUBSCRIPTION_MODES = ['snapshot', 'patch', 'invalidate'] as const;
export const MAX_SUBSCRIPTION_PATCH_OPS = 256;

export interface SubscriptionSnapshotEvent {
	type: 'snapshot';
	data: unknown;
	seq?: number;
}

export interface SubscriptionPatchEvent {
	type: 'patch';
	ops: SubscriptionPatchOp[];
	seq?: number;
}

export interface SubscriptionInvalidateEvent {
	type: 'invalidate';
	reason?: string;
	seq?: number;
}

export type SubscriptionEvent =
	| SubscriptionSnapshotEvent
	| SubscriptionPatchEvent
	| SubscriptionInvalidateEvent;

export type SubscriptionRevocationReason =
	| 'safe_mode'
	| 'grant_revoked'
	| 'audience_changed'
	| 'drift'
	| 'host_closed';

export interface SubscriptionRevocation {
	code: 'graft_safe_mode' | 'graft_not_granted' | 'graft_not_allowed' | 'graft_drift' | 'graft_subscription_revoked';
	reason: SubscriptionRevocationReason;
	message: string;
}

export type SubscriptionUpdate =
	| SubscriptionEvent
	| { type: 'revoked'; code?: string; reason?: SubscriptionRevocationReason; message?: string };

export type Unsubscribe = () => void;

export interface LiveGateway {
	call(capability: string, input: unknown): Promise<unknown>;
	subscribe?(
		capability: string,
		input: unknown,
		onUpdate: (update: SubscriptionUpdate) => void,
		options?: { mode?: SubscriptionMode },
	): Unsubscribe | Promise<Unsubscribe>;
}

const ARRAY_INDEX_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const INVALID_TILDE_ESCAPE = /~(?![01])/;
const ALLOWED_ADD_REPLACE_OP_KEYS = new Set(['op', 'path', 'value']);
const ALLOWED_REMOVE_OP_KEYS = new Set(['op', 'path']);
const MAX_VALUE_DEPTH = 64;
const MAX_VALUE_NODES = 10_000;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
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

const isJsonPrimitive = (value: unknown): boolean =>
	value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));

/** Returns true when a data source opts into live updates (`live: true` or `live: { ... }`). */
export function isLiveDataSource(source: DataSource | undefined): boolean {
	return source?.live === true || (typeof source?.live === 'object' && source.live !== null);
}

/** Returns the preferred subscription mode of a live data source, when explicitly specified. */
export function dataSourceSubscriptionMode(source: DataSource | undefined): SubscriptionMode | undefined {
	if (typeof source?.live === 'object' && source.live !== null) {
		return source.live.mode;
	}
	return undefined;
}

/**
 * Validates that a value is a finite, acyclic, prototype-safe JSON graph
 * (no cycles, no NaN/Infinity/undefined/functions/symbols/BigInt, no sparse
 * arrays, no non-plain objects, no unsafe own keys, bounded depth and nodes)
 * and returns a fresh deep clone.
 */
export function validateAndCloneJson(value: unknown): { ok: true; value: unknown } | { ok: false; message: string } {
	let visitedNodes = 0;
	const ancestors = new Set<object>();

	const walk = (node: unknown, depth: number): { ok: true; value: unknown } | { ok: false; message: string } => {
		if (depth > MAX_VALUE_DEPTH) {
			return { ok: false, message: 'Value exceeds maximum nesting depth.' };
		}
		if (node === null || typeof node !== 'object') {
			if (!isJsonPrimitive(node)) {
				return { ok: false, message: 'Value must contain only finite JSON primitives, arrays, and plain objects.' };
			}
			return { ok: true, value: node };
		}
		if (ancestors.has(node)) {
			return { ok: false, message: 'Value contains a cyclic reference.' };
		}
		visitedNodes += 1;
		if (visitedNodes > MAX_VALUE_NODES) {
			return { ok: false, message: 'Value exceeds maximum node budget.' };
		}

		const isArray = Array.isArray(node);
		if (!isArray && !isPlainObject(node)) {
			return { ok: false, message: 'Value must contain only plain objects and arrays.' };
		}

		const ownNames = Object.getOwnPropertyNames(node);
		for (const name of ownNames) {
			if (UNSAFE_KEYS.has(name)) {
				return { ok: false, message: `Value contains unsafe key "${name}".` };
			}
		}

		ancestors.add(node);
		try {
			if (isArray) {
				const out: unknown[] = [];
				for (let i = 0; i < node.length; i += 1) {
					if (!Object.hasOwn(node, i)) {
						return { ok: false, message: 'Value contains a sparse array.' };
					}
					const cloned = walk(node[i], depth + 1);
					if (!cloned.ok) {
						return cloned;
					}
					out.push(cloned.value);
				}
				return { ok: true, value: out };
			}
			const out: Record<string, unknown> = {};
			for (const key of Object.keys(node)) {
				if (UNSAFE_KEYS.has(key)) {
					return { ok: false, message: `Value contains unsafe key "${key}".` };
				}
				const cloned = walk(node[key], depth + 1);
				if (!cloned.ok) {
					return cloned;
				}
				out[key] = cloned.value;
			}
			return { ok: true, value: out };
		} finally {
			ancestors.delete(node);
		}
	};

	return walk(value, 0);
}

function decodePointerSegments(path: string): { ok: true; segments: string[] } | { ok: false; message: string } {
	if (path === '') {
		return { ok: true, segments: [] };
	}
	if (!path.startsWith('/')) {
		return { ok: false, message: `Invalid JSON Pointer "${path}": must be "" or start with "/".` };
	}
	const rawParts = path.slice(1).split('/');
	const segments: string[] = [];
	for (const part of rawParts) {
		if (INVALID_TILDE_ESCAPE.test(part)) {
			return { ok: false, message: `Invalid RFC 6901 escape sequence in JSON Pointer "${path}".` };
		}
		const decoded = part.replace(/~1/g, '/').replace(/~0/g, '~');
		if (UNSAFE_KEYS.has(decoded)) {
			return { ok: false, message: `Unsafe JSON Pointer segment "${decoded}" is forbidden.` };
		}
		segments.push(decoded);
	}
	return { ok: true, segments };
}

/**
 * Pure, immutable, prototype-safe RFC 6901/6902 subset (`add`, `replace`,
 * `remove`) patch applicator returning both the patched document and freshly
 * cloned, sanitized ops. Invokes optional `onStep` after each operation so the
 * subscription gateway can inspect intermediate states for undeclared fields.
 */
export function applySubscriptionPatchDetailed(
	current: unknown,
	ops: readonly SubscriptionPatchOp[],
	onStep?: (stepDoc: unknown, sanitizedOp: SubscriptionPatchOp, index: number) => void,
): { ok: true; value: unknown; sanitizedOps: SubscriptionPatchOp[] } | { ok: false; message: string } {
	if (!Array.isArray(ops) || ops.length === 0) {
		return { ok: false, message: 'Patch ops must be a non-empty array.' };
	}
	if (ops.length > MAX_SUBSCRIPTION_PATCH_OPS) {
		return { ok: false, message: `Patch exceeds maximum of ${MAX_SUBSCRIPTION_PATCH_OPS} operations.` };
	}

	let doc: unknown;
	if (current === undefined) {
		const first = ops[0] as unknown;
		if (!isPlainObject(first) || (first.op !== 'add' && first.op !== 'replace') || first.path !== '') {
			return { ok: false, message: 'Cannot apply patch to undefined state without a root replacement.' };
		}
		doc = undefined;
	} else {
		const clonedCurrent = validateAndCloneJson(current);
		if (!clonedCurrent.ok) {
			return { ok: false, message: `Current document cannot be patched safely: ${clonedCurrent.message}` };
		}
		doc = clonedCurrent.value;
	}

	const sanitizedOps: SubscriptionPatchOp[] = [];

	for (let i = 0; i < ops.length; i += 1) {
		const rawOp = ops[i] as unknown;
		if (!isPlainObject(rawOp)) {
			return { ok: false, message: `Patch op at index ${i} must be an object.` };
		}
		const ownKeys = Object.getOwnPropertyNames(rawOp);
		for (const ownKey of ownKeys) {
			if (UNSAFE_KEYS.has(ownKey)) {
				return { ok: false, message: `Patch op at index ${i} contains unsafe key "${ownKey}".` };
			}
		}

		const opKind = rawOp.op;
		const path = rawOp.path;
		if (opKind !== 'add' && opKind !== 'replace' && opKind !== 'remove') {
			return { ok: false, message: `Unsupported patch operation "${String(opKind)}" at index ${i}.` };
		}
		const allowedKeys = opKind === 'remove' ? ALLOWED_REMOVE_OP_KEYS : ALLOWED_ADD_REPLACE_OP_KEYS;
		for (const ownKey of ownKeys) {
			if (!allowedKeys.has(ownKey)) {
				return { ok: false, message: `Patch "${opKind}" op at index ${i} contains disallowed property "${ownKey}".` };
			}
		}
		if (typeof path !== 'string') {
			return { ok: false, message: `Patch op at index ${i} must have a string path.` };
		}

		let clonedValueForDoc: unknown;
		let sanitizedOp: SubscriptionPatchOp;
		if (opKind === 'add' || opKind === 'replace') {
			if (!Object.hasOwn(rawOp, 'value')) {
				return { ok: false, message: `Patch "${opKind}" op at index ${i} requires a value.` };
			}
			const validatedForDoc = validateAndCloneJson(rawOp.value);
			if (!validatedForDoc.ok) {
				return { ok: false, message: `Invalid value in patch op at index ${i}: ${validatedForDoc.message}` };
			}
			const validatedForOp = validateAndCloneJson(validatedForDoc.value);
			if (!validatedForOp.ok) {
				return { ok: false, message: `Invalid value in patch op at index ${i}: ${validatedForOp.message}` };
			}
			clonedValueForDoc = validatedForDoc.value;
			sanitizedOp = { op: opKind, path, value: validatedForOp.value };
		} else {
			sanitizedOp = { op: 'remove', path };
		}

		const decoded = decodePointerSegments(path);
		if (!decoded.ok) {
			return decoded;
		}
		const { segments } = decoded;

		if (segments.length === 0) {
			if (opKind === 'remove') {
				return { ok: false, message: 'Cannot remove the root document.' };
			}
			doc = clonedValueForDoc;
			sanitizedOps.push(sanitizedOp);
			onStep?.(doc, sanitizedOp, i);
			continue;
		}

		let parent: unknown = doc;
		for (let s = 0; s < segments.length - 1; s += 1) {
			const segment = segments[s]!;
			if (Array.isArray(parent)) {
				if (!ARRAY_INDEX_PATTERN.test(segment)) {
					return { ok: false, message: `Invalid array index "${segment}" in patch path "${path}".` };
				}
				const idx = Number(segment);
				if (idx < 0 || idx >= parent.length) {
					return { ok: false, message: `Array index ${idx} out of bounds in patch path "${path}".` };
				}
				parent = parent[idx];
			} else if (isPlainObject(parent)) {
				if (!Object.hasOwn(parent, segment)) {
					return { ok: false, message: `Missing parent property "${segment}" in patch path "${path}".` };
				}
				parent = parent[segment];
			} else {
				return { ok: false, message: `Cannot traverse non-container at "${segment}" in patch path "${path}".` };
			}
		}

		const targetKey = segments[segments.length - 1]!;
		if (Array.isArray(parent)) {
			if (opKind === 'add') {
				if (targetKey === '-') {
					parent.push(clonedValueForDoc);
				} else {
					if (!ARRAY_INDEX_PATTERN.test(targetKey)) {
						return { ok: false, message: `Invalid array index "${targetKey}" in patch path "${path}".` };
					}
					const idx = Number(targetKey);
					if (idx < 0 || idx > parent.length) {
						return { ok: false, message: `Array index ${idx} out of bounds for add in patch path "${path}".` };
					}
					parent.splice(idx, 0, clonedValueForDoc);
				}
			} else {
				if (!ARRAY_INDEX_PATTERN.test(targetKey)) {
					return { ok: false, message: `Invalid array index "${targetKey}" in patch path "${path}".` };
				}
				const idx = Number(targetKey);
				if (idx < 0 || idx >= parent.length) {
					return { ok: false, message: `Array index ${idx} out of bounds in patch path "${path}".` };
				}
				if (opKind === 'replace') {
					parent[idx] = clonedValueForDoc;
				} else {
					parent.splice(idx, 1);
				}
			}
		} else if (isPlainObject(parent)) {
			if (opKind === 'add') {
				parent[targetKey] = clonedValueForDoc;
			} else if (opKind === 'replace') {
				if (!Object.hasOwn(parent, targetKey)) {
					return { ok: false, message: `Cannot replace missing property "${targetKey}" in patch path "${path}".` };
				}
				parent[targetKey] = clonedValueForDoc;
			} else {
				if (!Object.hasOwn(parent, targetKey)) {
					return { ok: false, message: `Cannot remove missing property "${targetKey}" in patch path "${path}".` };
				}
				delete parent[targetKey];
			}
		} else {
			return { ok: false, message: `Cannot apply "${opKind}" to non-container target in patch path "${path}".` };
		}

		sanitizedOps.push(sanitizedOp);
		onStep?.(doc, sanitizedOp, i);
	}

	const finalChecked = validateAndCloneJson(doc);
	if (!finalChecked.ok) {
		return { ok: false, message: `Patched document exceeds safety bounds: ${finalChecked.message}` };
	}

	return { ok: true, value: finalChecked.value, sanitizedOps };
}

/**
 * Pure, immutable, prototype-safe RFC 6901/6902 subset (`add`, `replace`,
 * `remove`) patch applicator for reactive subscription updates.
 * Never mutates `current` or `ops`; fails closed on any error.
 */
export function applySubscriptionPatch(
	current: unknown,
	ops: readonly SubscriptionPatchOp[],
): { ok: true; value: unknown } | { ok: false; message: string } {
	const result = applySubscriptionPatchDetailed(current, ops);
	return result.ok ? { ok: true, value: result.value } : result;
}
