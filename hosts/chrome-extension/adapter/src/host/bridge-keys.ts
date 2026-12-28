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
