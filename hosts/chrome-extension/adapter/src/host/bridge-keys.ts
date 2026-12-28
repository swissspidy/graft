/**
 * Zero-dependency key/prototype-pollution helpers shared between the service
 * worker, host offer validation, and the ISOLATED-world content script (keeping
 * `content.js` small and fast at `document_start`).
 */

export const BRIDGE_NAMESPACE_RE = /^[a-z][a-zA-Z0-9]{1,31}$/;

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Whether a key is safe to store on a plain-object map (rejects prototype-chain and `Object.prototype` keys). */
export function isSafeRecordKey(key: string): boolean {
	return typeof key === 'string' && key.length > 0 && !FORBIDDEN_PROTO_KEYS.has(key) && !(key in Object.prototype);
}

const MAX_PROTO_WALK_NODES = 10_000;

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

/**
 * Recursively detects any own `__proto__`, `constructor`, or `prototype` key
 * (enumerable or non-enumerable) in an untrusted value. Cycle- and DAG-safe
 * (`visited`) and fails closed on non-plain objects, excessive depth
 * (`> maxDepth`), or edge/node-visit budget (`> maxNodes`).
 */
export function hasForbiddenProtoKey(value: unknown, maxDepth = 32, maxNodes = MAX_PROTO_WALK_NODES): boolean {
	const visited = new Set<object>();
	const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
	let visitedNodes = 0;
	while (stack.length > 0) {
		const { node, depth } = stack.pop()!;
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
		for (let i = 0; i < names.length; i++) {
			if (FORBIDDEN_PROTO_KEYS.has(names[i]!)) {
				return true;
			}
		}
		for (let i = 0; i < names.length; i++) {
			const child = (node as Record<string, unknown>)[names[i]!];
			if (child !== null && child !== undefined && typeof child === 'object') {
				stack.push({ node: child, depth: depth + 1 });
			}
		}
	}
	return false;
}

const MAX_JSON_WALK_DEPTH = 64;
const MAX_JSON_WALK_NODES = 10_000;

function isJsonPrimitive(value: unknown): boolean {
	return (
		value === null ||
		typeof value === 'boolean' ||
		typeof value === 'string' ||
		(typeof value === 'number' && Number.isFinite(value))
	);
}

/**
 * Validates that a bridge input is a bounded JSON-compatible value graph before
 * IPC serialization or execution: rejects `undefined`, `NaN`, `±Infinity`,
 * `BigInt`, `symbol`, `function`, non-plain objects (`Date`, `Map`, `Set`,
 * `TypedArray`, etc.), sparse array holes, cyclic references, excessive depth
 * (`> maxDepth`), and expanded shared-reference DAGs exceeding `maxNodes`
 * (while still allowing small non-cyclic shared sibling references).
 */
export function containsUndefinedOrCycle(
	value: unknown,
	maxDepth = MAX_JSON_WALK_DEPTH,
	maxNodes = MAX_JSON_WALK_NODES,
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
				} else if (!isJsonPrimitive(prop)) {
					return true;
				}
			}
		}
	}
	return false;
}
