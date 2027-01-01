import { UNSAFE_KEYS } from './build/expressions.ts';
import { compileSchema } from './schema.ts';
import { canonicalJson, sha256 } from './surface/hash.ts';
import type { Capability } from './surface/types.ts';
import {
	evaluateUndoPrecondition,
	hasUnsafeKeysRecursive,
	hasUnsafeOwnKeys,
	isPlainRecord,
	isValidJsonValue,
	isValidPointer,
	isValidUndoExpect,
	isValidUndoValue,
	readPointer,
	undoOf,
	type ResolvedUndoPrecondition,
	type Undo,
	type UndoCall,
	type UndoPrecondition,
	type UndoPreconditionResult,
	type UndoValue,
} from './undo-runtime.ts';

export {
	evaluateUndoPrecondition,
	undoOf,
	type ResolvedUndoPrecondition,
	type Undo,
	type UndoCall,
	type UndoPrecondition,
	type UndoPreconditionResult,
	type UndoValue,
};

const SHA256_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ALLOWED_UNDO_KEYS = new Set(['capability', 'input', 'precondition']);
const ALLOWED_PRECONDITION_KEYS = new Set(['capability', 'input', 'pointer', 'expect', 'mode']);
const ALLOWED_UNDO_CALL_KEYS = new Set(['capability', 'input', 'precondition']);
const ALLOWED_RESOLVED_PRECONDITION_KEYS = new Set(['capability', 'input', 'pointer', 'mode', 'expected']);

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const utf8Encoder = new TextEncoder();

function rotr(value: number, bits: number): number {
	return (value >>> bits) | (value << (32 - bits));
}

/**
 * Pure, dependency-free synchronous FIPS 180-4 SHA-256 returning lowercase
 * 64-character hex. Internal helper used by synchronous `validateUndoCall()`
 * to verify literal `expect: { value }` hash preconditions without async I/O.
 */
function sha256Sync(text: string): string {
	const bytes = utf8Encoder.encode(text);
	const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
	const padded = new Uint8Array(paddedLength);
	padded.set(bytes);
	padded[bytes.length] = 0x80;

	const view = new DataView(padded.buffer);
	view.setUint32(paddedLength - 8, Math.floor(bytes.length / 0x20000000), false);
	view.setUint32(paddedLength - 4, (bytes.length << 3) >>> 0, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;

	const w = new Uint32Array(64);
	for (let offset = 0; offset < paddedLength; offset += 64) {
		for (let i = 0; i < 16; i += 1) {
			w[i] = view.getUint32(offset + i * 4, false);
		}
		for (let i = 16; i < 64; i += 1) {
			const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
			const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
		}

		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;

		for (let i = 0; i < 64; i += 1) {
			const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
			const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;

			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}

		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}

	return [h0, h1, h2, h3, h4, h5, h6, h7].map((word) => word.toString(16).padStart(8, '0')).join('');
}

function resolveUndoInputs(
	mapping: Record<string, UndoValue>,
	input: unknown,
	output: unknown,
): Record<string, unknown> | undefined {
	const fields: Record<string, unknown> = {};
	for (const [name, from] of Object.entries(mapping)) {
		if (UNSAFE_KEYS.has(name)) {
			return undefined;
		}
		let value: unknown;
		if ('input' in from) {
			value = isPlainRecord(input) && !UNSAFE_KEYS.has(from.input) && Object.hasOwn(input, from.input) ? input[from.input] : undefined;
		} else {
			const extracted = readPointer(output, from.output);
			value = extracted.found ? extracted.value : undefined;
		}
		if (!isValidJsonValue(value)) {
			return undefined;
		}
		fields[name] = value;
	}
	return fields;
}

function resolveExpectedValue(
	expect: UndoValue | { value: unknown },
	input: unknown,
	output: unknown,
): { ok: true; value: unknown } | { ok: false } {
	if ('value' in expect) {
		return isValidJsonValue(expect.value) ? { ok: true, value: expect.value } : { ok: false };
	}
	if ('input' in expect) {
		if (!isPlainRecord(input) || UNSAFE_KEYS.has(expect.input) || !Object.hasOwn(input, expect.input)) {
			return { ok: false };
		}
		const val = input[expect.input];
		return isValidJsonValue(val) ? { ok: true, value: val } : { ok: false };
	}
	const extracted = readPointer(output, expect.output);
	return extracted.found && isValidJsonValue(extracted.value) ? { ok: true, value: extracted.value } : { ok: false };
}

function resolveBaseReverse(
	undo: Undo,
	input: unknown,
	output: unknown,
	capabilities?: Record<string, Capability>,
): { capability: string; input: Record<string, unknown> } | undefined {
	const fields = resolveUndoInputs(undo.input, input, output);
	if (!fields) {
		return undefined;
	}
	const reverse = capabilities && Object.hasOwn(capabilities, undo.capability) ? capabilities[undo.capability] : undefined;
	if (capabilities && (!reverse || reverse.kind !== 'write' || !compileSchema(reverse.input as object | boolean)(fields))) {
		return undefined;
	}
	return { capability: undo.capability, input: fields };
}

function resolvePreconditionInputsAndRawExpected(
	precondition: UndoPrecondition,
	input: unknown,
	output: unknown,
	capabilities?: Record<string, Capability>,
): { input: Record<string, unknown>; expectedValue: unknown } | undefined {
	const preFields = resolveUndoInputs(precondition.input, input, output);
	if (!preFields) {
		return undefined;
	}
	if (capabilities) {
		const readCap = Object.hasOwn(capabilities, precondition.capability) ? capabilities[precondition.capability] : undefined;
		if (!readCap || readCap.kind !== 'read' || !compileSchema(readCap.input as object | boolean)(preFields)) {
			return undefined;
		}
	}
	const expected = resolveExpectedValue(precondition.expect, input, output);
	if (!expected.ok) {
		return undefined;
	}
	return { input: preFields, expectedValue: expected.value };
}

/**
 * Synchronous resolution of an undo reverse call from a write's input and
 * projected answer. Resolves `precondition` when `mode` is absent or `'equals'`;
 * fails closed (`undefined`) when `mode === 'hash'` (use `resolveUndoCall()` for
 * async SHA-256 hash preconditions).
 */
export function undoCall(
	capability: Capability | undefined,
	input: unknown,
	output: unknown,
	capabilities?: Record<string, Capability>,
): UndoCall | undefined {
	const undo = undoOf(capability);
	if (!undo) {
		return undefined;
	}
	const base = resolveBaseReverse(undo, input, output, capabilities);
	if (!base) {
		return undefined;
	}
	if (!undo.precondition) {
		return base;
	}
	if (undo.precondition.mode === 'hash') {
		return undefined;
	}
	const resolved = resolvePreconditionInputsAndRawExpected(undo.precondition, input, output, capabilities);
	if (!resolved) {
		return undefined;
	}
	return {
		...base,
		precondition: {
			capability: undo.precondition.capability,
			input: resolved.input,
			pointer: undo.precondition.pointer,
			mode: 'equals',
			expected: snapshotExpectedValue(resolved.expectedValue),
		},
	};
}

function snapshotExpectedValue(value: unknown): unknown {
	if (value === null || typeof value !== 'object') {
		return value;
	}
	return JSON.parse(canonicalJson(value)) as unknown;
}

/**
 * Async resolution of an undo reverse call, supporting both `mode: 'equals'`
 * (default) and `mode: 'hash'` (SHA-256 of canonical JSON via Web Crypto).
 * Omits `precondition` when the capability declares no precondition.
 */
export async function resolveUndoCall(
	capability: Capability | undefined,
	input: unknown,
	output: unknown,
	capabilities?: Record<string, Capability>,
): Promise<UndoCall | undefined> {
	const undo = undoOf(capability);
	if (!undo) {
		return undefined;
	}
	const base = resolveBaseReverse(undo, input, output, capabilities);
	if (!base) {
		return undefined;
	}
	if (!undo.precondition) {
		return base;
	}
	const resolved = resolvePreconditionInputsAndRawExpected(undo.precondition, input, output, capabilities);
	if (!resolved) {
		return undefined;
	}
	const mode = undo.precondition.mode ?? 'equals';
	const expected =
		mode === 'hash'
			? `sha256:${await sha256(canonicalJson(resolved.expectedValue))}`
			: snapshotExpectedValue(resolved.expectedValue);
	return {
		...base,
		precondition: {
			capability: undo.precondition.capability,
			input: resolved.input,
			pointer: undo.precondition.pointer,
			mode,
			expected,
		},
	};
}

/**
 * Validates a runtime-supplied reverse call against the same write/scope/schema
 * and precondition invariants as static `undoCall`.
 */
export function validateUndoCall(
	declared: Capability | undefined,
	candidate: UndoCall,
	capabilities?: Record<string, Capability>,
): UndoCall | undefined {
	if (
		!declared ||
		declared.kind !== 'write' ||
		!capabilities ||
		!isPlainRecord(candidate) ||
		hasUnsafeKeysRecursive(candidate) ||
		typeof candidate.capability !== 'string' ||
		UNSAFE_KEYS.has(candidate.capability) ||
		!Object.hasOwn(capabilities, candidate.capability) ||
		!isPlainRecord(candidate.input) ||
		!isValidJsonValue(candidate.input)
	) {
		return undefined;
	}
	for (const key of Object.keys(candidate)) {
		if (!ALLOWED_UNDO_CALL_KEYS.has(key)) {
			return undefined;
		}
	}

	const rawDeclaredUndo = (declared.binding as Record<string, unknown> | undefined)?.undo;
	const declaredUndo = undoOf(declared);
	if (rawDeclaredUndo !== undefined && !declaredUndo) {
		return undefined;
	}
	if (declaredUndo && candidate.capability !== declaredUndo.capability) {
		return undefined;
	}

	const reverse = capabilities[candidate.capability];
	if (!reverse || reverse.kind !== 'write') {
		return undefined;
	}
	if (!reverse.scopes.every((scope) => declared.scopes.includes(scope))) {
		return undefined;
	}
	if (!compileSchema(reverse.input as object | boolean)(candidate.input)) {
		return undefined;
	}

	if (declaredUndo?.precondition) {
		const candPre = candidate.precondition;
		if (!isPlainRecord(candPre) || hasUnsafeKeysRecursive(candPre)) {
			return undefined;
		}
		for (const key of Object.keys(candPre)) {
			if (!ALLOWED_RESOLVED_PRECONDITION_KEYS.has(key)) {
				return undefined;
			}
		}
		const expectedMode = declaredUndo.precondition.mode ?? 'equals';
		if (
			candPre.capability !== declaredUndo.precondition.capability ||
			candPre.pointer !== declaredUndo.precondition.pointer ||
			candPre.mode !== expectedMode ||
			!isPlainRecord(candPre.input) ||
			!isValidJsonValue(candPre.input) ||
			UNSAFE_KEYS.has(candPre.capability) ||
			!Object.hasOwn(capabilities, candPre.capability)
		) {
			return undefined;
		}
		const readCap = capabilities[candPre.capability];
		if (!readCap || readCap.kind !== 'read') {
			return undefined;
		}
		if (!compileSchema(readCap.input as object | boolean)(candPre.input)) {
			return undefined;
		}
		if (expectedMode === 'hash') {
			if (typeof candPre.expected !== 'string' || !SHA256_HASH_PATTERN.test(candPre.expected)) {
				return undefined;
			}
			if ('value' in declaredUndo.precondition.expect) {
				if (!isValidJsonValue(declaredUndo.precondition.expect.value)) {
					return undefined;
				}
				const expectedHash = `sha256:${sha256Sync(canonicalJson(declaredUndo.precondition.expect.value))}`;
				if (candPre.expected !== expectedHash) {
					return undefined;
				}
			}
		} else {
			if (!isValidJsonValue(candPre.expected)) {
				return undefined;
			}
			if (
				'value' in declaredUndo.precondition.expect &&
				canonicalJson(candPre.expected) !== canonicalJson(declaredUndo.precondition.expect.value)
			) {
				return undefined;
			}
		}
	} else if (candidate.precondition !== undefined) {
		return undefined;
	}

	return candidate;
}

/**
 * Static validation of undo declarations across a surface's capabilities:
 * unknown or non-write reverses, wider scopes, unknown fields, unsafe keys,
 * and precondition invariants.
 */
export function undoProblems(capabilities: Record<string, Capability>): string[] {
	const problems: string[] = [];
	for (const [name, capability] of Object.entries(capabilities)) {
		const raw = (capability.binding as { undo?: unknown } | undefined)?.undo;
		if (raw === undefined) {
			continue;
		}
		if (!isPlainRecord(raw) || hasUnsafeKeysRecursive(raw)) {
			problems.push(`The undo of "${name}" is malformed or contains an unsafe key.`);
			continue;
		}
		for (const key of Object.keys(raw)) {
			if (!ALLOWED_UNDO_KEYS.has(key)) {
				problems.push(`The undo of "${name}" has unknown field "${key}".`);
			}
		}
		if (typeof raw.capability !== 'string' || raw.capability.length === 0 || UNSAFE_KEYS.has(raw.capability)) {
			problems.push(`The undo of "${name}" must name a valid reverse capability.`);
			continue;
		}
		if (!isPlainRecord(raw.input) || hasUnsafeOwnKeys(raw.input)) {
			problems.push(`The undo of "${name}" must declare an object input mapping with safe keys.`);
			continue;
		}

		const originalProps = isPlainRecord(capability.input) && isPlainRecord(capability.input.properties) ? capability.input.properties : undefined;
		const reverse = Object.hasOwn(capabilities, raw.capability) ? capabilities[raw.capability] : undefined;
		if (capability.kind !== 'write') {
			problems.push(`"${name}" is not a write, so it has nothing to undo.`);
		}
		if (!reverse || reverse.kind !== 'write') {
			problems.push(`The undo of "${name}" names "${raw.capability}", which is not a write capability.`);
		} else {
			const wider = reverse.scopes.filter((scope) => !capability.scopes.includes(scope));
			if (wider.length > 0) {
				problems.push(`The undo of "${name}" needs ${wider.join(', ')}, which "${name}" does not.`);
			}
			const reverseProps = isPlainRecord(reverse.input) && isPlainRecord(reverse.input.properties) ? reverse.input.properties : {};
			for (const [field, source] of Object.entries(raw.input)) {
				if (UNSAFE_KEYS.has(field)) {
					problems.push(`The undo of "${name}" uses unsafe input field "${field}".`);
					continue;
				}
				if (!Object.hasOwn(reverseProps, field)) {
					problems.push(`The undo of "${name}" sets "${field}", which "${raw.capability}" does not take.`);
				}
				if (!isValidUndoValue(source)) {
					problems.push(`The undo of "${name}" has an invalid mapping for field "${field}".`);
					continue;
				}
				if ('input' in source && originalProps && !Object.hasOwn(originalProps, source.input)) {
					problems.push(`The undo of "${name}" reads input field "${source.input}", which "${name}" does not declare.`);
				}
			}
		}

		if (raw.precondition !== undefined) {
			const pre = raw.precondition;
			if (!isPlainRecord(pre) || hasUnsafeOwnKeys(pre)) {
				problems.push(`The undo precondition of "${name}" is malformed or contains an unsafe key.`);
				continue;
			}
			for (const key of Object.keys(pre)) {
				if (!ALLOWED_PRECONDITION_KEYS.has(key)) {
					problems.push(`The undo precondition of "${name}" has unknown field "${key}".`);
				}
			}
			const preCapName = typeof pre.capability === 'string' ? pre.capability : '';
			const readCap = preCapName && !UNSAFE_KEYS.has(preCapName) && Object.hasOwn(capabilities, preCapName) ? capabilities[preCapName] : undefined;
			if (!readCap || readCap.kind !== 'read') {
				problems.push(`The undo precondition of "${name}" names "${preCapName}", which is not a read capability.`);
			} else if (!isPlainRecord(pre.input) || hasUnsafeOwnKeys(pre.input)) {
				problems.push(`The undo precondition of "${name}" must declare an object input mapping with safe keys.`);
			} else {
				const readProps = isPlainRecord(readCap.input) && isPlainRecord(readCap.input.properties) ? readCap.input.properties : {};
				for (const [field, source] of Object.entries(pre.input)) {
					if (UNSAFE_KEYS.has(field)) {
						problems.push(`The undo precondition of "${name}" uses unsafe input field "${field}".`);
						continue;
					}
					if (!Object.hasOwn(readProps, field)) {
						problems.push(`The undo precondition of "${name}" sets "${field}", which "${preCapName}" does not take.`);
					}
					if (!isValidUndoValue(source)) {
						problems.push(`The undo precondition of "${name}" has an invalid mapping for field "${field}".`);
						continue;
					}
					if ('input' in source && originalProps && !Object.hasOwn(originalProps, source.input)) {
						problems.push(`The undo precondition of "${name}" reads input field "${source.input}", which "${name}" does not declare.`);
					}
				}
			}
			if (!isValidPointer(pre.pointer)) {
				problems.push(`The undo precondition of "${name}" has an invalid JSON Pointer.`);
			}
			if (!isValidUndoExpect(pre.expect)) {
				problems.push(`The undo precondition of "${name}" must specify expect as { input }, { output }, or { value }.`);
			} else if ('input' in pre.expect && originalProps && !Object.hasOwn(originalProps, pre.expect.input)) {
				problems.push(`The undo precondition of "${name}" expects input field "${pre.expect.input}", which "${name}" does not declare.`);
			}
			if (pre.mode !== undefined && pre.mode !== 'equals' && pre.mode !== 'hash') {
				problems.push(`The undo precondition of "${name}" has invalid mode "${String(pre.mode)}" (expected "equals" or "hash").`);
			}
		}
	}
	return problems;
}
