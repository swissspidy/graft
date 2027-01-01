import { describe, expect, it } from 'vitest';
import {
	canonicalJson,
	evaluateUndoPrecondition,
	resolveUndoCall,
	sha256,
	undoCall,
	undoOf,
	undoProblems,
	validateUndoCall,
	type Capability,
} from '../src/index.ts';
import { evaluateUndoPrecondition as runtimeEvaluateUndoPrecondition, undoOf as runtimeUndoOf } from '../src/runtime.ts';

const readTask: Capability = {
	kind: 'read',
	input: {
		type: 'object',
		required: ['id'],
		additionalProperties: false,
		properties: { id: { type: 'string', minLength: 1 } },
	},
	output: {
		type: 'object',
		properties: {
			id: { type: 'string' },
			status: { type: 'string' },
			meta: { type: 'object' },
		},
	},
	scopes: ['tasks:read'],
};

const writeTask = (scopes: string[], binding?: Record<string, unknown>): Capability => ({
	kind: 'write',
	input: {
		type: 'object',
		required: ['id'],
		additionalProperties: false,
		properties: {
			id: { type: 'string', minLength: 1 },
			status: { type: 'string' },
		},
	},
	output: { type: 'object' },
	scopes,
	...(binding ? { binding } : {}),
});

describe('conflict-aware undo', () => {
	it('preserves backwards-compatible undo without preconditions and omits the precondition key', async () => {
		const complete = writeTask(['tasks:write'], {
			undo: { capability: 'tasks.reopen', input: { id: { input: 'id' } } },
		});
		const caps: Record<string, Capability> = {
			'tasks.complete': complete,
			'tasks.reopen': writeTask(['tasks:write']),
		};

		expect(runtimeUndoOf).toBe(undoOf);
		expect(runtimeEvaluateUndoPrecondition).toBe(evaluateUndoPrecondition);
		expect(undoProblems(caps)).toEqual([]);

		const syncCall = undoCall(complete, { id: 't1' }, { id: 'other', status: 'done' }, caps);
		expect(syncCall).toEqual({ capability: 'tasks.reopen', input: { id: 't1' } });
		expect(Object.hasOwn(syncCall!, 'precondition')).toBe(false);

		const asyncCall = await resolveUndoCall(complete, { id: 't1' }, { id: 'other', status: 'done' }, caps);
		expect(asyncCall).toEqual(syncCall);
		expect(Object.hasOwn(asyncCall!, 'precondition')).toBe(false);
	});

	it('resolves and evaluates equals-mode preconditions and detects conflicts', async () => {
		const complete = writeTask(['tasks:write'], {
			undo: {
				capability: 'tasks.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'tasks.get',
					input: { id: { input: 'id' } },
					pointer: '/status',
					expect: { output: '/status' },
				},
			},
		});
		const caps: Record<string, Capability> = {
			'tasks.complete': complete,
			'tasks.reopen': writeTask(['tasks:write']),
			'tasks.get': readTask,
		};

		expect(undoProblems(caps)).toEqual([]);

		const resolved = undoCall(complete, { id: 't1' }, { id: 't1', status: 'done' }, caps);
		expect(resolved).toEqual({
			capability: 'tasks.reopen',
			input: { id: 't1' },
			precondition: {
				capability: 'tasks.get',
				input: { id: 't1' },
				pointer: '/status',
				mode: 'equals',
				expected: 'done',
			},
		});

		expect(validateUndoCall(complete, resolved!, caps)).toEqual(resolved);

		// Matching current state succeeds.
		const ok = await evaluateUndoPrecondition(resolved!.precondition!, { id: 't1', status: 'done' });
		expect(ok).toEqual({ ok: true, expected: 'done', actual: 'done' });

		// Externally modified state fails with undo-conflict.
		const conflict = await evaluateUndoPrecondition(resolved!.precondition!, { id: 't1', status: 'archived' });
		expect(conflict.ok).toBe(false);
		expect(conflict.code).toBe('undo-conflict');
		expect(conflict.expected).toBe('done');
		expect(conflict.actual).toBe('archived');

		// Missing field at pointer also conflicts cleanly.
		const missing = await evaluateUndoPrecondition(resolved!.precondition!, { id: 't1' });
		expect(missing.ok).toBe(false);
		expect(missing.code).toBe('undo-conflict');
	});

	it('supports hash-mode preconditions asynchronously and fails closed in sync undoCall', async () => {
		const complete = writeTask(['tasks:write'], {
			undo: {
				capability: 'tasks.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'tasks.get',
					input: { id: { input: 'id' } },
					pointer: '/meta',
					expect: { output: '/meta' },
					mode: 'hash',
				},
			},
		});
		const caps: Record<string, Capability> = {
			'tasks.complete': complete,
			'tasks.reopen': writeTask(['tasks:write']),
			'tasks.get': readTask,
		};

		expect(undoProblems(caps)).toEqual([]);

		// Sync undoCall fails closed rather than silently dropping the hash precondition.
		expect(undoCall(complete, { id: 't1' }, { meta: { b: 2, a: 1 } }, caps)).toBeUndefined();

		const resolved = await resolveUndoCall(complete, { id: 't1' }, { meta: { b: 2, a: 1 } }, caps);
		const expectedHash = `sha256:${await sha256(canonicalJson({ a: 1, b: 2 }))}`;
		expect(resolved?.precondition).toEqual({
			capability: 'tasks.get',
			input: { id: 't1' },
			pointer: '/meta',
			mode: 'hash',
			expected: expectedHash,
		});

		// Canonical JSON key ordering matches even when keys arrive in different order.
		expect(await evaluateUndoPrecondition(resolved!.precondition!, { meta: { a: 1, b: 2 } })).toEqual({
			ok: true,
			expected: expectedHash,
			actual: expectedHash,
		});

		// Any mutation triggers undo-conflict.
		const changed = await evaluateUndoPrecondition(resolved!.precondition!, { meta: { a: 1, b: 3 } });
		expect(changed.ok).toBe(false);
		expect(changed.code).toBe('undo-conflict');
	});

	it('supports RFC 6901 pointer escaping (~1, ~0, root "") and rejects unsafe pointer segments', async () => {
		const escaped = await evaluateUndoPrecondition(
			{
				capability: 'tasks.get',
				input: { id: 't1' },
				pointer: '/a~1b/c~0d',
				mode: 'equals',
				expected: 42,
			},
			{ 'a/b': { 'c~d': 42 } },
		);
		expect(escaped.ok).toBe(true);

		const wholeDoc = await evaluateUndoPrecondition(
			{
				capability: 'tasks.get',
				input: { id: 't1' },
				pointer: '',
				mode: 'equals',
				expected: { status: 'done' },
			},
			{ status: 'done' },
		);
		expect(wholeDoc.ok).toBe(true);

		const protoPointer = await evaluateUndoPrecondition(
			{
				capability: 'tasks.get',
				input: { id: 't1' },
				pointer: '/__proto__/polluted',
				mode: 'equals',
				expected: true,
			},
			{},
		);
		expect(protoPointer.ok).toBe(false);
		expect(protoPointer.code).toBe('undo-precondition-failed');

		const invalidPointer = await evaluateUndoPrecondition(
			{
				capability: 'tasks.get',
				input: { id: 't1' },
				pointer: 'no-leading-slash',
				mode: 'equals',
				expected: 'x',
			},
			{ 'no-leading-slash': 'x' },
		);
		expect(invalidPointer.ok).toBe(false);
		expect(invalidPointer.code).toBe('undo-precondition-failed');
	});

	it('validateUndoCall rejects missing, mismatched, or unexpected preconditions', () => {
		const withPre = writeTask(['tasks:write'], {
			undo: {
				capability: 'tasks.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'tasks.get',
					input: { id: { input: 'id' } },
					pointer: '/status',
					expect: { value: 'done' },
				},
			},
		});
		const withoutPre = writeTask(['tasks:write'], {
			undo: { capability: 'tasks.reopen', input: { id: { input: 'id' } } },
		});
		const caps: Record<string, Capability> = {
			'tasks.complete': withPre,
			'tasks.simple': withoutPre,
			'tasks.reopen': writeTask(['tasks:write']),
			'tasks.get': readTask,
		};

		// Missing precondition when declared -> refused.
		expect(validateUndoCall(withPre, { capability: 'tasks.reopen', input: { id: 't1' } }, caps)).toBeUndefined();

		// Wrong capability / pointer / mode / schema-invalid input -> refused.
		expect(
			validateUndoCall(
				withPre,
				{
					capability: 'tasks.reopen',
					input: { id: 't1' },
					precondition: { capability: 'tasks.get', input: { id: 't1' }, pointer: '/other', mode: 'equals', expected: 'done' },
				},
				caps,
			),
		).toBeUndefined();
		expect(
			validateUndoCall(
				withPre,
				{
					capability: 'tasks.reopen',
					input: { id: 't1' },
					precondition: { capability: 'tasks.get', input: { id: '' }, pointer: '/status', mode: 'equals', expected: 'done' },
				},
				caps,
			),
		).toBeUndefined();

		// Unexpected precondition when not declared -> refused.
		expect(
			validateUndoCall(
				withoutPre,
				{
					capability: 'tasks.reopen',
					input: { id: 't1' },
					precondition: { capability: 'tasks.get', input: { id: 't1' }, pointer: '/status', mode: 'equals', expected: 'done' },
				},
				caps,
			),
		).toBeUndefined();
	});

	it('undoProblems enforces all static invariants on reverse writes and preconditions', () => {
		const problems = undoProblems({
			'tasks.get': readTask,
			'tasks.reopen': writeTask(['tasks:write']),
			'tasks.badPreRead': writeTask(['tasks:write'], {
				undo: {
					capability: 'tasks.reopen',
					input: { id: { input: 'id' } },
					precondition: {
						capability: 'tasks.reopen', // write, not read!
						input: { id: { input: 'id' } },
						pointer: 'status', // missing leading '/'
						expect: {}, // ambiguous/empty
						mode: 'regex', // invalid mode
					},
				},
			}),
			'tasks.badPreField': writeTask(['tasks:write'], {
				undo: {
					capability: 'tasks.reopen',
					input: { id: { input: 'unknownInput' } },
					precondition: {
						capability: 'tasks.get',
						input: { bogus: { input: 'missingSrc' } },
						pointer: '/__proto__/x',
						expect: { input: 'alsoMissing' },
					},
				},
			}),
		});

		expect(problems.some((p) => p.includes('not a read capability'))).toBe(true);
		expect(problems.some((p) => p.includes('invalid JSON Pointer'))).toBe(true);
		expect(problems.some((p) => p.includes('must specify expect'))).toBe(true);
		expect(problems.some((p) => p.includes('invalid mode'))).toBe(true);
		expect(problems.some((p) => p.includes('does not take'))).toBe(true);
		expect(problems.some((p) => p.includes('does not declare'))).toBe(true);
	});

	it('hardens undo against recursive prototype keys, invalid RFC 6901 escapes, malformed preconditions, capability swaps, and forged literal expectations', async () => {
		const openWrite = (scopes: string[], binding?: Record<string, unknown>): Capability => ({
			kind: 'write',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes,
			...(binding ? { binding } : {}),
		});
		const openRead: Capability = {
			kind: 'read',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes: ['tasks:read'],
		};
		const withLiteralPre = openWrite(['tasks:write'], {
			undo: {
				capability: 'tasks.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'tasks.get',
					input: { id: { input: 'id' } },
					pointer: '/status',
					expect: { value: 'done' },
				},
			},
		});
		const withMalformedUndo = openWrite(['tasks:write'], {
			undo: {
				capability: 'tasks.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'tasks.get',
					input: { id: { input: 'id' } },
					pointer: 'bad-pointer',
					expect: { value: 'done' },
				},
			},
		});
		const caps: Record<string, Capability> = {
			'tasks.complete': withLiteralPre,
			'tasks.malformed': withMalformedUndo,
			'tasks.reopen': openWrite(['tasks:write']),
			'tasks.delete': openWrite(['tasks:write']),
			'tasks.get': openRead,
		};

		// Top-level and nested __proto__ and extra injected keys on candidate / precondition are rejected.
		const topProto = JSON.parse(
			'{"capability":"tasks.reopen","input":{"id":"t1"},"__proto__":{"polluted":1},"precondition":{"capability":"tasks.get","input":{"id":"t1"},"pointer":"/status","mode":"equals","expected":"done"}}',
		);
		expect(validateUndoCall(withLiteralPre, topProto, caps)).toBeUndefined();

		const nestedInputProto = {
			capability: 'tasks.reopen',
			input: { id: 't1', meta: JSON.parse('{"__proto__":{"polluted":1}}') },
			precondition: { capability: 'tasks.get', input: { id: 't1' }, pointer: '/status', mode: 'equals' as const, expected: 'done' },
		};
		expect(validateUndoCall(withLiteralPre, nestedInputProto, caps)).toBeUndefined();

		const nestedPreInputProto = {
			capability: 'tasks.reopen',
			input: { id: 't1' },
			precondition: {
				capability: 'tasks.get',
				input: { id: 't1', meta: JSON.parse('{"__proto__":{"polluted":1}}') },
				pointer: '/status',
				mode: 'equals' as const,
				expected: 'done',
			},
		};
		expect(validateUndoCall(withLiteralPre, nestedPreInputProto, caps)).toBeUndefined();

		expect(
			validateUndoCall(
				withLiteralPre,
				{
					capability: 'tasks.reopen',
					input: { id: 't1' },
					extraField: 'injected',
					precondition: { capability: 'tasks.get', input: { id: 't1' }, pointer: '/status', mode: 'equals', expected: 'done' },
				} as never,
				caps,
			),
		).toBeUndefined();

		expect(
			validateUndoCall(
				withLiteralPre,
				{
					capability: 'tasks.reopen',
					input: { id: 't1' },
					precondition: {
						capability: 'tasks.get',
						input: { id: 't1' },
						pointer: '/status',
						mode: 'equals',
						expected: 'done',
						extra: 'evil',
					} as never,
				},
				caps,
			),
		).toBeUndefined();

		// Malformed declared.binding.undo fails CLOSED (never treated as having no precondition).
		expect(validateUndoCall(withMalformedUndo, { capability: 'tasks.reopen', input: { id: 't1' } }, caps)).toBeUndefined();

		// Swapping reverse capability when binding.undo declares tasks.reopen is rejected.
		expect(
			validateUndoCall(
				withLiteralPre,
				{
					capability: 'tasks.delete',
					input: { id: 't1' },
					precondition: { capability: 'tasks.get', input: { id: 't1' }, pointer: '/status', mode: 'equals', expected: 'done' },
				},
				caps,
			),
		).toBeUndefined();

		// Forging literal expect.value in equals mode is rejected.
		expect(
			validateUndoCall(
				withLiteralPre,
				{
					capability: 'tasks.reopen',
					input: { id: 't1' },
					precondition: { capability: 'tasks.get', input: { id: 't1' }, pointer: '/status', mode: 'equals', expected: 'FORGED' },
				},
				caps,
			),
		).toBeUndefined();

		// Recursive unsafe keys in expect.value, input, or output are rejected by undoOf/undoProblems/undoCall/resolveUndoCall.
		const evilExpectCap = openWrite(['tasks:write'], {
			undo: {
				capability: 'tasks.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'tasks.get',
					input: { id: { input: 'id' } },
					pointer: '/meta',
					expect: { value: { nested: JSON.parse('{"__proto__":{"polluted":1}}') } },
				},
			},
		});
		expect(undoOf(evilExpectCap)).toBeUndefined();
		expect(undoProblems({ ...caps, 'tasks.evil': evilExpectCap }).length).toBeGreaterThan(0);

		const nestedOutputCap = openWrite(['tasks:write'], {
			undo: {
				capability: 'tasks.reopen',
				input: { id: { input: 'id' }, payload: { output: '/payload' } },
			},
		});
		expect(undoCall(nestedOutputCap, { id: 't1' }, { payload: JSON.parse('{"__proto__":{"polluted":1}}') }, caps)).toBeUndefined();
		expect(await resolveUndoCall(nestedOutputCap, { id: 't1' }, { payload: JSON.parse('{"__proto__":{"polluted":1}}') }, caps)).toBeUndefined();

		// evaluateUndoPrecondition rejects invalid RFC 6901 tilde escapes, unsafe own keys, and malformed expected even when pointer is missing.
		for (const badPtr of ['/~2', '/~', '/foo/bar~a']) {
			const res = await evaluateUndoPrecondition(
				{ capability: 'tasks.get', input: { id: 't1' }, pointer: badPtr, mode: 'equals', expected: 'x' },
				{ '~2': 'x', '~': 'x' },
			);
			expect(res).toMatchObject({ ok: false, code: 'undo-precondition-failed' });
		}

		const protoPre = JSON.parse(
			'{"capability":"tasks.get","input":{"id":"t1"},"pointer":"/status","mode":"equals","expected":"done","__proto__":{"polluted":1}}',
		);
		expect(await evaluateUndoPrecondition(protoPre, { status: 'done' })).toMatchObject({
			ok: false,
			code: 'undo-precondition-failed',
		});

		const missingExpectedOnMissingPointer = await evaluateUndoPrecondition(
			{ capability: 'tasks.get', input: { id: 't1' }, pointer: '/status', mode: 'equals', expected: undefined },
			{ id: 't1' },
		);
		expect(missingExpectedOnMissingPointer).toMatchObject({ ok: false, code: 'undo-precondition-failed' });

		const badHashOnMissingPointer = await evaluateUndoPrecondition(
			{ capability: 'tasks.get', input: { id: 't1' }, pointer: '/status', mode: 'hash', expected: 'not-a-hash' },
			{ id: 't1' },
		);
		expect(badHashOnMissingPointer).toMatchObject({ ok: false, code: 'undo-precondition-failed' });
	});

	it('verifies literal expect.value hashes synchronously in validateUndoCall and matches async Web Crypto sha256 across inputs', async () => {
		const openWrite = (scopes: string[], binding?: Record<string, unknown>): Capability => ({
			kind: 'write',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes,
			...(binding ? { binding } : {}),
		});
		const openRead: Capability = {
			kind: 'read',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes: ['tasks:read'],
		};

		// Test empty string, ASCII, multi-byte UTF-8, block-boundary lengths (55/56/64 bytes), and nested canonical JSON.
		const literalValues: unknown[] = [
			'',
			'done',
			'café 🚀 日本語',
			'a'.repeat(55),
			'a'.repeat(56),
			'a'.repeat(64),
			'a'.repeat(128),
			{ z: [1, true, null, 'ok'], a: { nested: 'value' } },
		];

		for (const literal of literalValues) {
			const cap = openWrite(['tasks:write'], {
				undo: {
					capability: 'tasks.reopen',
					input: { id: { input: 'id' } },
					precondition: {
						capability: 'tasks.get',
						input: { id: { input: 'id' } },
						pointer: '/status',
						expect: { value: literal },
						mode: 'hash',
					},
				},
			});
			const caps: Record<string, Capability> = {
				'tasks.complete': cap,
				'tasks.reopen': openWrite(['tasks:write']),
				'tasks.get': openRead,
			};

			// Legitimate resolveUndoCall output (computed via async Web Crypto sha256) MUST pass validateUndoCall.
			const resolved = await resolveUndoCall(cap, { id: 't1' }, {}, caps);
			expect(resolved).toBeDefined();
			expect(resolved?.precondition?.expected).toBe(`sha256:${await sha256(canonicalJson(literal))}`);
			expect(validateUndoCall(cap, resolved!, caps)).toEqual(resolved);

			// Forged hashes (both valid-looking hash of another value and zero hash) MUST be rejected.
			const forgedHash = `sha256:${await sha256(canonicalJson('FORGED_STATUS'))}`;
			expect(
				validateUndoCall(
					cap,
					{
						...resolved!,
						precondition: { ...resolved!.precondition!, expected: forgedHash },
					},
					caps,
				),
			).toBeUndefined();
			expect(
				validateUndoCall(
					cap,
					{
						...resolved!,
						precondition: { ...resolved!.precondition!, expected: `sha256:${'0'.repeat(64)}` },
					},
					caps,
				),
			).toBeUndefined();
		}
	});

	it('rejects non-JSON primitives (function, Symbol, BigInt, NaN, Infinity, undefined) without false matches or TypeError crashes', async () => {
		const openWrite = (scopes: string[], binding?: Record<string, unknown>): Capability => ({
			kind: 'write',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes,
			...(binding ? { binding } : {}),
		});
		const openRead: Capability = {
			kind: 'read',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes: ['tasks:read'],
		};
		const capEqLit = openWrite(['tasks:write'], {
			undo: {
				capability: 'tasks.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'tasks.get',
					input: { id: { input: 'id' } },
					pointer: '/v',
					expect: { value: 'done' },
				},
			},
		});
		const capDyn = openWrite(['tasks:write'], {
			undo: {
				capability: 'tasks.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'tasks.get',
					input: { id: { input: 'id' } },
					pointer: '/v',
					expect: { output: '/v' },
				},
			},
		});
		const capNoPre = openWrite(['tasks:write'], {
			undo: { capability: 'tasks.reopen', input: { id: { input: 'id' } } },
		});
		const caps: Record<string, Capability> = {
			'tasks.eqLit': capEqLit,
			'tasks.dyn': capDyn,
			'tasks.noPre': capNoPre,
			'tasks.reopen': openWrite(['tasks:write']),
			'tasks.get': openRead,
		};

		// evaluateUndoPrecondition must never falsely return ok:true or throw TypeError on non-JSON primitives.
		expect(
			await evaluateUndoPrecondition(
				{ capability: 'tasks.get', input: { id: 't1' }, pointer: '/v', mode: 'equals', expected: () => {} },
				{ v: Symbol('different') },
			),
		).toMatchObject({ ok: false, code: 'undo-precondition-failed' });

		expect(
			await evaluateUndoPrecondition(
				{ capability: 'tasks.get', input: { id: 't1' }, pointer: '/v', mode: 'equals', expected: Number.NaN },
				{ v: null },
			),
		).toMatchObject({ ok: false, code: 'undo-precondition-failed' });

		expect(
			await evaluateUndoPrecondition(
				{ capability: 'tasks.get', input: { id: 't1' }, pointer: '/v', mode: 'equals', expected: Number.POSITIVE_INFINITY },
				{ v: null },
			),
		).toMatchObject({ ok: false, code: 'undo-precondition-failed' });

		expect(
			await evaluateUndoPrecondition(
				{ capability: 'tasks.get', input: { id: 't1' }, pointer: '/v', mode: 'equals', expected: 1n },
				{ v: 1n },
			),
		).toMatchObject({ ok: false, code: 'undo-precondition-failed' });

		// Valid expected with non-JSON actual value from currentOutput must also fail cleanly.
		for (const badActual of [Symbol('s'), () => {}, 1n, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, { a: 1n }]) {
			expect(
				await evaluateUndoPrecondition(
					{ capability: 'tasks.get', input: { id: 't1' }, pointer: '/v', mode: 'equals', expected: null },
					{ v: badActual },
				),
			).toMatchObject({ ok: false, code: 'undo-precondition-failed' });
		}

		// validateUndoCall must reject non-JSON primitives in expected, input, and precondition.input without throwing.
		for (const badVal of [1n, () => {}, Symbol('x'), Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, { a: Number.NaN }]) {
			expect(
				validateUndoCall(
					capEqLit,
					{
						capability: 'tasks.reopen',
						input: { id: 't1' },
						precondition: { capability: 'tasks.get', input: { id: 't1' }, pointer: '/v', mode: 'equals', expected: badVal },
					},
					caps,
				),
			).toBeUndefined();
			expect(
				validateUndoCall(
					capDyn,
					{
						capability: 'tasks.reopen',
						input: { id: 't1' },
						precondition: { capability: 'tasks.get', input: { id: 't1' }, pointer: '/v', mode: 'equals', expected: badVal },
					},
					caps,
				),
			).toBeUndefined();
			expect(
				validateUndoCall(
					capNoPre,
					{
						capability: 'tasks.reopen',
						input: { id: 't1', bad: badVal },
					},
					caps,
				),
			).toBeUndefined();
		}

		// Explicit precondition: undefined on candidate remains allowed when declared undo has no precondition.
		const explicitUndefinedPre = { capability: 'tasks.reopen', input: { id: 't1' }, precondition: undefined };
		expect(validateUndoCall(capNoPre, explicitUndefinedPre, caps)).toEqual(explicitUndefinedPre);

		// undoOf and undoProblems reject non-JSON expect.value literals.
		for (const badLit of [1n, () => {}, Symbol('lit'), Number.NaN, Number.POSITIVE_INFINITY]) {
			const badCap = openWrite(['tasks:write'], {
				undo: {
					capability: 'tasks.reopen',
					input: { id: { input: 'id' } },
					precondition: {
						capability: 'tasks.get',
						input: { id: { input: 'id' } },
						pointer: '/v',
						expect: { value: badLit },
					},
				},
			});
			expect(undoOf(badCap)).toBeUndefined();
			expect(undoProblems({ ...caps, 'tasks.badLit': badCap }).length).toBeGreaterThan(0);
		}
	});
});
