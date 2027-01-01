import { UNSAFE_KEYS } from '@swissspidy/graft-core/runtime';

const MAX_INPUT_DEPTH = 64;
const MAX_INPUT_NODES = 10_000;

export type InputValidationResult =
	| { ok: true; value: unknown }
	| { ok: false; message: string };

function isPlainObject(value: object): value is Record<string, unknown> {
	try {
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) {
			return false;
		}
		if (ArrayBuffer.isView(value)) {
			return false;
		}
		return Object.prototype.toString.call(value) === '[object Object]';
	} catch {
		return false;
	}
}

/**
 * Validates raw capability input BEFORE stripping `undefined` properties:
 * - normalizes omitted top-level `undefined` to `{}`
 * - rejects cyclic references and excessive depth/node budgets
 * - rejects non-finite numbers (`NaN`, `Infinity`), `bigint`, `symbol`, and `function`
 * - rejects non-plain objects (`Date`, `Map`, `Set`, `RegExp`, typed arrays, class instances)
 * - checks ALL own property names via `Object.getOwnPropertyNames()` (catching
 *   non-enumerable `__proto__`/`constructor`/`prototype` and own `__proto__: undefined`)
 * - produces a fresh, sanitized plain JSON clone with `undefined` object keys stripped.
 */
export function validateAndSanitizeInput(rawInput: unknown): InputValidationResult {
	if (rawInput === undefined) {
		return { ok: true, value: {} };
	}

	const ancestors = new WeakSet<object>();
	let visitedNodes = 0;

	const walk = (node: unknown, depth: number): InputValidationResult => {
		if (depth > MAX_INPUT_DEPTH) {
			return { ok: false, message: 'Input exceeds maximum nesting depth.' };
		}

		if (node === null || typeof node === 'string' || typeof node === 'boolean') {
			return { ok: true, value: node };
		}
		if (typeof node === 'number') {
			if (!Number.isFinite(node)) {
				return { ok: false, message: 'Input contains a non-finite number.' };
			}
			return { ok: true, value: node };
		}
		if (typeof node === 'bigint' || typeof node === 'symbol' || typeof node === 'function') {
			return { ok: false, message: `Input contains unsupported value of type "${typeof node}".` };
		}
		if (node === undefined) {
			return { ok: true, value: undefined };
		}

		// node is a non-null object
		const obj = node as object;
		if (ancestors.has(obj)) {
			return { ok: false, message: 'Input contains a cyclic object reference.' };
		}
		visitedNodes += 1;
		if (visitedNodes > MAX_INPUT_NODES) {
			return { ok: false, message: 'Input exceeds maximum size budget.' };
		}

		let isArray: boolean;
		try {
			isArray = Array.isArray(obj);
		} catch {
			return { ok: false, message: 'Input could not be inspected safely.' };
		}
		if (!isArray && !isPlainObject(obj)) {
			return { ok: false, message: 'Input must contain only plain JSON objects and arrays.' };
		}

		let ownNames: string[];
		try {
			ownNames = Object.getOwnPropertyNames(obj);
		} catch {
			return { ok: false, message: 'Input could not be inspected safely.' };
		}

		for (const key of ownNames) {
			if (UNSAFE_KEYS.has(key)) {
				return { ok: false, message: `Input contains an unsafe property name "${key}".` };
			}
		}

		ancestors.add(obj);
		try {
			if (isArray) {
				let len: number;
				try {
					len = (obj as unknown[]).length;
				} catch {
					return { ok: false, message: 'Input could not be inspected safely.' };
				}
				if (!Number.isSafeInteger(len) || len < 0) {
					return { ok: false, message: 'Input could not be inspected safely.' };
				}
				const out: unknown[] = [];
				for (let i = 0; i < len; i += 1) {
					let hasIndex: boolean;
					try {
						hasIndex = Object.hasOwn(obj, i);
					} catch {
						return { ok: false, message: 'Input could not be inspected safely.' };
					}
					if (!hasIndex) {
						return { ok: false, message: 'Input contains a sparse array.' };
					}
					let elem: unknown;
					try {
						elem = (obj as unknown[])[i];
					} catch {
						return { ok: false, message: 'Input array element threw while reading.' };
					}
					if (elem === undefined) {
						out.push(null);
						continue;
					}
					const checked = walk(elem, depth + 1);
					if (!checked.ok) {
						return checked;
					}
					out.push(checked.value);
				}
				return { ok: true, value: out };
			}

			const record = obj as Record<string, unknown>;
			const out: Record<string, unknown> = {};
			for (const key of ownNames) {
				let desc: PropertyDescriptor | undefined;
				try {
					desc = Object.getOwnPropertyDescriptor(record, key);
				} catch {
					return { ok: false, message: 'Input could not be inspected safely.' };
				}
				if (!desc) {
					continue;
				}
				let propVal: unknown;
				try {
					propVal = record[key];
				} catch {
					return { ok: false, message: `Input property "${key}" threw while reading.` };
				}
				if (propVal === undefined) {
					continue;
				}
				const checked = walk(propVal, depth + 1);
				if (!checked.ok) {
					return checked;
				}
				if (desc.enumerable) {
					out[key] = checked.value;
				}
			}
			return { ok: true, value: out };
		} finally {
			ancestors.delete(obj);
		}
	};

	return walk(rawInput, 0);
}
