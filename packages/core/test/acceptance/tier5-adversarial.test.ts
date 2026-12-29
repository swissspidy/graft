import { describe, expect, it, vi } from 'vitest';
import {
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	BridgeInvokeError,
	bridgeRefs,
	createBridgeFormat,
	createGuardTracker,
	enforceCeilings,
	evaluate,
	fingerprintPublicKey,
	GuardError,
	hashSurface,
	invokeBridge,
	migrateBridge,
	projectToSchema,
	slotPropsUsedBridge,
	staticCheck,
	validateBridge,
	validateBuild,
	validateSurface,
	type BridgeBuild,
	type BridgeMethod,
	type Surface,
	type Value,
} from '../../src/index.ts';
import { generateTestEd25519KeyPair, makeAcceptanceSurface } from './helpers.ts';

function makeBridgeBuild(opts: { surface: Surface; methods: Record<string, BridgeMethod> }): BridgeBuild {
	return {
		graft: 1,
		spec: { id: 't5-spec', hash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' },
		surface: {
			host: opts.surface.host,
			hostVersion: opts.surface.hostVersion,
			hash: opts.surface.hash ?? 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
		},
		mount: { slot: 'page-bridge', title: 'T5 Test', namespace: 't5Test' },
		ui: {
			protocol: BRIDGE_PROTOCOL,
			catalogId: BRIDGE_CATALOG_ID,
			methods: opts.methods,
		},
		events: {},
		data: {},
		checks: [],
		refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'test', strategy: 'handwritten' },
	};
}

function nestNot(depth: number, leaf: Value = true): Value {
	let current: Value = leaf;
	for (let i = 0; i < depth; i++) {
		current = { $not: current };
	}
	return current;
}

describe('[@tier5] Core Adversarial Hardening', () => {
	const bridgeFormat = createBridgeFormat();

	it('T5-CORE-B1: bounds recursion depth in validateBuild, evaluate, and validateBridge without stack overflow', async () => {
		const surface = makeAcceptanceSurface();
		const deepBuild = makeBridgeBuild({
			surface,
			methods: {
				ping: {
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: { type: 'boolean' },
					calls: [],
					return: nestNot(500, true),
				},
			},
		});

		const vb = await validateBuild(deepBuild, surface, { format: bridgeFormat });
		expect(vb.ok).toBe(false);
		expect(vb.diagnostics.map((d) => d.code)).toContain('build-too-deep');

		const cyclic: Record<string, unknown> = { a: 1 };
		cyclic.self = cyclic;
		const vbCyclic = await validateBuild(cyclic, surface, { format: bridgeFormat });
		expect(vbCyclic.ok).toBe(false);
		expect(vbCyclic.diagnostics.map((d) => d.code)).toContain('build-too-deep');

		expect(() =>
			evaluate(nestNot(2000, true), {
				data: {},
				slot: {},
				can: () => false,
			}),
		).toThrow(RangeError);
		expect(() =>
			evaluate(nestNot(200, true), {
				data: {},
				slot: {},
				can: () => false,
			}),
		).toThrow(/maximum depth/i);

		const directDeep = makeBridgeBuild({
			surface,
			methods: {
				ping: {
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: { type: 'boolean' },
					calls: [],
					return: nestNot(200, true),
				},
			},
		});
		const bridgeDiags = validateBridge(directDeep, surface);
		expect(bridgeDiags.map((d) => d.code)).toContain('bridge-expression-too-deep');
	});

	it('T5-CORE-B2: projects contains-admitted array elements when unevaluatedItems is false', async () => {
		const surface = makeAcceptanceSurface();

		const containsOnlySchema = {
			type: 'array',
			contains: {
				type: 'object',
				properties: { id: { type: 'number' } },
				required: ['id'],
			},
			unevaluatedItems: false,
		};
		const buildSingle = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: containsOnlySchema,
					calls: [{ as: 'r', call: 'tabs.list', input: {} }],
					return: { $call: 'r' },
				},
			},
		});

		const projectedSingle = await invokeBridge(buildSingle, 'run', {}, {
			call: async () => [{ id: 1, secret: 'LEAKED' }],
			surface,
		});
		expect(projectedSingle).toEqual([{ id: 1 }]);
		expect('secret' in (projectedSingle as Array<Record<string, unknown>>)[0]!).toBe(false);

		await expect(
			invokeBridge(buildSingle, 'run', {}, {
				call: async () => [{ other: 'nope' }],
				surface,
			}),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });

		const prefixAndContainsSchema = {
			type: 'array',
			prefixItems: [{ type: 'object', properties: { id: { type: 'number' } } }],
			contains: {
				type: 'object',
				properties: { tag: { type: 'string' } },
				required: ['tag'],
			},
			unevaluatedItems: false,
		};
		const buildPrefix = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: prefixAndContainsSchema,
					calls: [{ as: 'r', call: 'tabs.list', input: {} }],
					return: { $call: 'r' },
				},
			},
		});

		const projectedPrefix = await invokeBridge(buildPrefix, 'run', {}, {
			call: async () => [
				{ id: 1, secret: 'DROP_ME' },
				{ tag: 'x', secret: 'LEAKED' },
			],
			surface,
		});
		expect(projectedPrefix).toEqual([{ id: 1 }, { tag: 'x' }]);

		// Multi-contains combined via allOf also strips undeclared properties.
		const multiContainsSchema = {
			type: 'array',
			allOf: [
				{ contains: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } },
				{ contains: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } },
			],
			unevaluatedItems: false,
		};
		expect(
			projectToSchema(multiContainsSchema, [
				{ a: 1, secret: 'x' },
				{ b: 'ok', secret: 'y' },
			]),
		).toEqual([{ a: 1 }, { b: 'ok' }]);
	});

	it('T5-CORE-B3: rejects shared-string memory amplification during invokeBridge projection', async () => {
		const surface = makeAcceptanceSurface();
		const big = 'x'.repeat(65_536);
		const arr500 = Array.from({ length: 500 }, (_, i) => i);
		const build = makeBridgeBuild({
			surface,
			methods: {
				amp: {
					input: {
						type: 'object',
						properties: {
							items: { type: 'array' },
							s: { type: 'string' },
						},
						required: ['items', 's'],
						additionalProperties: false,
					},
					output: { type: 'array' },
					calls: [],
					return: {
						$map: [
							{ $input: 'items' },
							[
								{ $input: 's' },
								{ $input: 's' },
								{ $input: 's' },
								{ $input: 's' },
								{ $input: 's' },
								{ $input: 's' },
								{ $input: 's' },
								{ $input: 's' },
							],
						],
					},
				},
			},
		});

		await expect(invokeBridge(build, 'amp', { items: arr500, s: big }, { call: async () => null, surface })).rejects.toMatchObject({
			code: 'graft_invalid_output',
		});
		await expect(invokeBridge(build, 'amp', { items: arr500, s: big }, { call: async () => null, surface })).rejects.toBeInstanceOf(
			BridgeInvokeError,
		);
	});

	it('T5-CORE-B4: fails closed on invalid enforceCeilings maxOutputBytes, SharedArrayBuffer, oversized strings, and NaN checkGuards limits', async () => {
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, Number.MAX_SAFE_INTEGER + 1]) {
			await expect(enforceCeilings(async () => 'ok', { maxOutputBytes: bad })).rejects.toThrow(RangeError);
		}
		// maxOutputBytes: 0 remains valid and allows empty string / rejects non-empty.
		expect(await enforceCeilings(async () => '', { maxOutputBytes: 0 })).toBe('');
		await expect(enforceCeilings(async () => 'a', { maxOutputBytes: 0 })).rejects.toMatchObject({ code: 'graft_output_too_large' });

		if (typeof SharedArrayBuffer !== 'undefined') {
			const sab = new SharedArrayBuffer(10_000);
			await expect(enforceCeilings(async () => sab, { maxOutputBytes: 1024 })).rejects.toMatchObject({ code: 'graft_output_too_large' });
			expect(await enforceCeilings(async () => sab, { maxOutputBytes: 10_000 })).toBe(sab);
		}

		// Short-circuits oversized strings before calling TextEncoder.encode.
		const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
		try {
			await expect(enforceCeilings(async () => 'a'.repeat(100), { maxOutputBytes: 10 })).rejects.toMatchObject({
				code: 'graft_output_too_large',
			});
			expect(encodeSpy).not.toHaveBeenCalled();
		} finally {
			encodeSpy.mockRestore();
		}

		const tracker = createGuardTracker({ now: () => 10_000 });
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 1.5]) {
			expect(tracker.checkGuards('k-conc', { maxConcurrency: bad })?.code).toBe('graft_concurrency_limit');
			expect(tracker.activeConcurrency('k-conc')).toBe(0);
		}
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
			expect(tracker.checkGuards('k-cd', { cooldownMs: bad })?.code).toBe('graft_cooldown');
		}
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 1.5]) {
			expect(tracker.checkGuards('k-rl-c', { rateLimit: { maxCalls: bad, windowMs: 1000 } })?.code).toBe('graft_rate_limited');
		}
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
			expect(tracker.checkGuards('k-rl-w', { rateLimit: { maxCalls: 1, windowMs: bad } })?.code).toBe('graft_rate_limited');
		}
	});

	it('T5-CORE-B5: strips unsupported maxConcurrency from methodDef.guards in invokeBridge so slots never leak', async () => {
		const surface = makeAcceptanceSurface();
		const tracker = createGuardTracker({ now: () => 1_000 });
		const build = makeBridgeBuild({
			surface,
			methods: {
				leak: {
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: { type: 'boolean' },
					guards: { maxConcurrency: 1 } as never,
					calls: [],
					return: true,
				},
			},
		});

		expect(await invokeBridge(build, 'leak', {}, { call: async () => null, surface, guards: tracker, guardKeyPrefix: 'p' })).toBe(true);
		expect(tracker.activeConcurrency('p:method:leak')).toBe(0);
		expect(await invokeBridge(build, 'leak', {}, { call: async () => null, surface, guards: tracker, guardKeyPrefix: 'p' })).toBe(true);
	});

	it('T5-CORE-B6: validateSurface validates environment.publicKey format and requires safe integers for guards/ceilings', async () => {
		const { hash: _h, ...base } = makeAcceptanceSurface() as Surface;
		const keyPair = await generateTestEd25519KeyPair();

		const validSurface: Surface = {
			...base,
			environment: {
				kind: 'remote',
				publicKey: keyPair.publicKeySpkiBase64,
				ceilings: { timeoutMs: 5_000, maxOutputBytes: 65_536, maxConcurrency: 4 },
			},
		};
		expect((await validateSurface(validSurface)).ok).toBe(true);

		for (const badKey of ['not-a-valid-key', 'AAAA', 'A'.repeat(60)]) {
			const res = await validateSurface({
				...validSurface,
				environment: { ...validSurface.environment!, publicKey: badKey },
			});
			expect(res.ok).toBe(false);
			expect(res.diagnostics.map((d) => d.code)).toContain('surface-invalid-environment');
		}

		const hugeCeiling = await validateSurface({
			...validSurface,
			environment: {
				...validSurface.environment!,
				ceilings: { timeoutMs: 5_000, maxOutputBytes: 1e20, maxConcurrency: 1e20 },
			},
		});
		expect(hugeCeiling.ok).toBe(false);
		expect(hugeCeiling.diagnostics.filter((d) => d.code === 'surface-invalid-environment').length).toBeGreaterThanOrEqual(2);

		const capName = Object.keys(base.capabilities)[0]!;
		const hugeGuard = await validateSurface({
			...base,
			capabilities: {
				...base.capabilities,
				[capName]: {
					...base.capabilities[capName]!,
					guards: { maxOutputBytes: 1e20, maxConcurrency: 1e20, cooldownMs: 1e20 },
				},
			},
		});
		expect(hugeGuard.ok).toBe(false);
		expect(hugeGuard.diagnostics.filter((d) => d.code === 'surface-invalid-guard').length).toBeGreaterThanOrEqual(3);
	});

	it('T5-CORE-B7: hardens direct-API bridgeRefs, slotPropsUsedBridge, migrateBridge, cyclic allOf, malformed schemas, and literal when:true', async () => {
		const surface = makeAcceptanceSurface();
		const nullStepBuild = makeBridgeBuild({
			surface,
			methods: {
				bad: {
					input: { type: 'object' },
					output: { type: 'boolean' },
					calls: [null as never],
					return: true,
				},
			},
		});
		expect(() => bridgeRefs(nullStepBuild)).not.toThrow();
		expect(() => slotPropsUsedBridge(nullStepBuild)).not.toThrow();

		// migrateBridge strips __proto__ keys instead of mutating returned object prototypes.
		const poisonedMethods = JSON.parse(
			'{"__proto__":{"calls":[],"return":true,"input":{},"output":{}},"ok":{"calls":[],"return":{"$can":"old","__proto__":{"polluted":true}},"input":{},"output":{}}}',
		);
		const poisonedBuild = makeBridgeBuild({ surface, methods: {} });
		(poisonedBuild.ui as unknown as { methods: unknown }).methods = poisonedMethods;
		const migrated = migrateBridge(poisonedBuild, { op: 'rename', kind: 'scope', from: 'old', to: 'new' });
		expect(migrated).toBeDefined();
		const migratedMethods = (migrated!.ui as unknown as { methods: Record<string, { return: Record<string, unknown> }> }).methods;
		expect(Object.getPrototypeOf(migratedMethods)).toBe(Object.prototype);
		expect(Object.getPrototypeOf(migratedMethods.ok!.return)).toBe(Object.prototype);
		expect((Object.prototype as { polluted?: unknown }).polluted).toBeUndefined();

		// Cyclic JS allOf fails closed in projectToSchema and invokeBridge.
		const cyclicAllOf: Record<string, unknown> = { type: 'object', properties: { a: { type: 'string' } } };
		cyclicAllOf.allOf = [cyclicAllOf];
		expect(projectToSchema(cyclicAllOf, { a: 'ok', secret: 'drop' })).toEqual({});
		expect(projectToSchema(cyclicAllOf, ['a'])).toEqual([]);
		const cyclicBuild = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { type: 'object' },
					output: cyclicAllOf,
					calls: [],
					return: { a: 'ok' },
				},
			},
		});
		await expect(invokeBridge(cyclicBuild, 'run', {}, { call: async () => null, surface })).rejects.toBeInstanceOf(BridgeInvokeError);

		// Malformed schema in input or output wraps in BridgeInvokeError.
		const bogusInputBuild = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { type: 'bogus' } as never,
					output: { type: 'boolean' },
					calls: [],
					return: true,
				},
			},
		});
		await expect(invokeBridge(bogusInputBuild, 'run', {}, { call: async () => null, surface })).rejects.toBeInstanceOf(BridgeInvokeError);

		// Literal when: true on userActivation capability fails before charging method cooldown.
		const actSurface: Surface = {
			...surface,
			capabilities: {
				...surface.capabilities,
				'act.op': {
					kind: 'write',
					description: 'Activated op',
					scopes: ['tabs:read'],
					input: { type: 'object' },
					output: { type: 'boolean' },
					guards: { userActivation: true },
				},
			},
		};
		const tracker = createGuardTracker({ now: () => 5_000 });
		const whenTrueBuild = makeBridgeBuild({
			surface: actSurface,
			methods: {
				run: {
					input: { type: 'object' },
					output: { type: 'boolean' },
					guards: { cooldownMs: 10_000 },
					calls: [{ as: 'a', call: 'act.op', input: {}, when: true }],
					return: { $call: 'a' },
				},
			},
		});
		await expect(
			invokeBridge(whenTrueBuild, 'run', {}, { call: async () => true, surface: actSurface, guards: tracker, userActivated: false }),
		).rejects.toMatchObject({ code: 'graft_user_activation_required' });
		expect(
			await invokeBridge(whenTrueBuild, 'run', {}, { call: async () => true, surface: actSurface, guards: tracker, userActivated: true }),
		).toBe(true);
	});

	it('T5-CORE-COV: locks down $ref cycle, backwards clock skew, Object.prototype output keys, ceiling hash drift, and subarray/padding fingerprint', async () => {
		const surface = makeAcceptanceSurface();

		// 1. JSON $ref cycle returns BridgeInvokeError cleanly.
		const refCycleBuild = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { $defs: { A: { $ref: '#/$defs/A' } }, $ref: '#/$defs/A' },
					output: { type: 'boolean' },
					calls: [],
					return: true,
				},
			},
		});
		await expect(invokeBridge(refCycleBuild, 'run', {}, { call: async () => null, surface })).rejects.toBeInstanceOf(BridgeInvokeError);

		// 2. Backwards clock skew fails closed for cooldown and rateLimit.
		const tracker = createGuardTracker();
		expect(tracker.checkGuards('skew', { cooldownMs: 1_000, rateLimit: { maxCalls: 1, windowMs: 10_000 } }, { now: 10_000 })).toBeUndefined();
		expect(tracker.checkGuards('skew', { cooldownMs: 1_000 }, { now: 9_500 })?.code).toBe('graft_cooldown');
		expect(tracker.checkGuards('skew', { rateLimit: { maxCalls: 1, windowMs: 10_000 } }, { now: 9_500 })?.code).toBe('graft_rate_limited');

		// 3. Object.prototype property names as declared output properties stay safe.
		const protoPropSchema = {
			type: 'object',
			properties: {
				toString: { type: 'string' },
				hasOwnProperty: { type: 'string' },
			},
			additionalProperties: false,
		};
		const protoBuild = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { type: 'object' },
					output: protoPropSchema,
					calls: [{ as: 'r', call: 'tabs.list', input: {} }],
					return: { $call: 'r' },
				},
			},
		});
		const protoOut = (await invokeBridge(protoBuild, 'run', {}, {
			call: async () => ({ toString: 'custom-str', hasOwnProperty: 'custom-hop', secret: 'drop' }),
			surface,
		})) as Record<string, unknown>;
		expect(Object.hasOwn(protoOut, 'toString')).toBe(true);
		expect(protoOut.toString).toBe('custom-str');
		expect(Object.hasOwn(protoOut, 'secret')).toBe(false);

		// 4. staticCheck returns reverify with empty changes when environment.ceilings mutates, while hashSurface changes.
		const keyPair = await generateTestEd25519KeyPair();
		const { hash: _sh, ...surfaceNoHash } = surface;
		const s1: Surface = {
			...surfaceNoHash,
			environment: {
				kind: 'remote',
				publicKey: keyPair.publicKeySpkiBase64,
				ceilings: { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 2 },
			},
		};
		const s2: Surface = {
			...s1,
			environment: {
				...s1.environment!,
				ceilings: { timeoutMs: 5_000, maxOutputBytes: 8_192, maxConcurrency: 2 },
			},
		};
		expect(await hashSurface(s1)).not.toBe(await hashSurface(s2));
		const build = makeBridgeBuild({ surface: s1, methods: { ping: { input: { type: 'object' }, output: { type: 'boolean' }, calls: [], return: true } } });
		expect(staticCheck(build, s1, s2)).toEqual({ changes: [], start: 'reverify' });

		// 5. fingerprintPublicKey handles non-zero byteOffset subarray and rejects non-canonical base64 padding.
		const rawSpki = Buffer.from(keyPair.publicKeySpkiBase64, 'base64');
		const padded = new Uint8Array(rawSpki.byteLength + 8);
		padded.fill(0xff);
		padded.set(rawSpki, 5);
		const view = padded.subarray(5, 5 + rawSpki.byteLength);
		expect(view.byteOffset).toBe(5);
		expect(await fingerprintPublicKey(view)).toBe(await fingerprintPublicKey(keyPair.publicKeySpkiBase64));

		// Flip a trailing unused padding bit in the final base64 char before '=' (44 bytes -> 60 chars, 1 '=' pad).
		const b64 = keyPair.publicKeySpkiBase64;
		expect(b64.endsWith('=')).toBe(true);
		const lastDataChar = b64[b64.length - 2]!;
		const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
		const mutatedChar = alphabet[alphabet.indexOf(lastDataChar) ^ 1]!;
		const nonCanonical = `${b64.slice(0, -2)}${mutatedChar}=`;
		await expect(fingerprintPublicKey(nonCanonical)).rejects.toThrow(TypeError);

		// Sanity: GuardError is still used for ceiling/guard refusals.
		await expect(enforceCeilings(async () => 'xx', { maxOutputBytes: 1 })).rejects.toBeInstanceOf(GuardError);
	});

	it('T5-CORE-CR: overlapping contains projection, primitive-leaf depth parity, reference-collection depth alignment, and cyclic/DAG expression bounds', async () => {
		const surface = makeAcceptanceSurface();
		const format = createBridgeFormat();

		// T9: Single element satisfying multiple contains clauses with unevaluatedItems: false keeps fields from every matching projection.
		const multiContainsSchema = {
			type: 'array',
			allOf: [
				{
					contains: {
						type: 'object',
						properties: {
							a: { type: 'number' },
							nested: { type: 'object', properties: { x: { type: 'number' } } },
						},
						required: ['a'],
					},
				},
				{
					contains: {
						type: 'object',
						properties: {
							b: { type: 'string' },
							nested: { type: 'object', properties: { y: { type: 'string' } } },
						},
						required: ['b'],
					},
				},
			],
			unevaluatedItems: false,
		};
		const overlappingBuild = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: multiContainsSchema,
					calls: [{ as: 'r', call: 'tabs.list', input: {} }],
					return: { $call: 'r' },
				},
			},
		});
		const overlappingOut = await invokeBridge(overlappingBuild, 'run', {}, {
			call: async () => [{ a: 1, b: 'ok', nested: { x: 10, y: 'hi', secret: 'drop' }, secret: 'drop' }],
			surface,
		});
		expect(overlappingOut).toEqual([{ a: 1, b: 'ok', nested: { x: 10, y: 'hi' } }]);
		// Separate-element matches still work and non-matching elements still fail closed.
		expect(
			await invokeBridge(overlappingBuild, 'run', {}, {
				call: async () => [
					{ a: 1, b: 999, secret: 'drop' },
					{ b: 'ok', secret: 'drop' },
				],
				surface,
			}),
		).toEqual([{ a: 1 }, { b: 'ok' }]);
		await expect(
			invokeBridge(overlappingBuild, 'run', {}, {
				call: async () => [{ a: 1, b: 'ok' }, { c: 'unmatched' }],
				surface,
			}),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });

		// T10: 64 nested $not around primitive `true` passes both validateBridge/validateBuild and evaluate; 65 is rejected.
		const surfaceWithHash: Surface = { ...surface, hash: await hashSurface(surface) };
		const not64 = nestNot(64, true);
		const not65 = nestNot(65, true);
		const build64: BridgeBuild = {
			...makeBridgeBuild({
				surface: surfaceWithHash,
				methods: { run: { input: { type: 'object' }, output: { type: 'boolean' }, calls: [], return: not64 } },
			}),
			mount: { slot: 'page-bridge', namespace: 't5Test' },
		};
		const build65: BridgeBuild = {
			...makeBridgeBuild({
				surface: surfaceWithHash,
				methods: { run: { input: { type: 'object' }, output: { type: 'boolean' }, calls: [], return: not65 } },
			}),
			mount: { slot: 'page-bridge', namespace: 't5Test' },
		};
		expect(validateBridge(build64, surfaceWithHash)).toEqual([]);
		const vb64 = await validateBuild(build64, surfaceWithHash, { format });
		expect(vb64.ok, JSON.stringify(vb64.diagnostics)).toBe(true);
		expect(evaluate(not64, { data: {}, slot: {}, can: () => false })).toBe(true);

		expect(validateBridge(build65, surfaceWithHash).map((d) => d.code)).toContain('bridge-expression-too-deep');
		const vb65 = await validateBuild(build65, surfaceWithHash, { format });
		expect(vb65.ok, JSON.stringify(vb65.diagnostics)).toBe(false);
		expect(vb65.diagnostics.map((d) => d.code)).toContain('bridge-expression-too-deep');
		expect(() => evaluate(not65, { data: {}, slot: {}, can: () => false })).toThrow(RangeError);

		// T11: 33 nested $eq / $coalesce around $can / $slot retain scopes and slot props (no double-counting operand arrays).
		let eqExpr: Value = { $can: 'items:read' };
		for (let i = 0; i < 33; i++) {
			eqExpr = { $eq: [eqExpr, true] };
		}
		const eqBuild = makeBridgeBuild({
			surface,
			methods: { run: { input: { type: 'object' }, output: { type: 'boolean' }, calls: [], return: eqExpr } },
		});
		expect(validateBridge(eqBuild, surface)).toEqual([]);
		expect(bridgeRefs(eqBuild).scopes).toEqual(['items:read']);

		const surfaceWithSlotProp: Surface = {
			...surface,
			slots: {
				...surface.slots,
				'page-bridge': {
					...surface.slots['page-bridge']!,
					provides: { type: 'object', properties: { topic: { type: 'string' } } },
				},
			},
		};
		let coalesceExpr: Value = { $slot: 'topic' };
		for (let i = 0; i < 33; i++) {
			coalesceExpr = { $coalesce: [coalesceExpr, 'fallback'] };
		}
		const coalesceBuild = makeBridgeBuild({
			surface: surfaceWithSlotProp,
			methods: { run: { input: { type: 'object' }, output: { type: 'string' }, calls: [], return: coalesceExpr } },
		});
		expect(validateBridge(coalesceBuild, surfaceWithSlotProp)).toEqual([]);
		expect(slotPropsUsedBridge(coalesceBuild)).toEqual(['topic']);

		// T12: Self-referential binary branching object `{ a: self, b: self }` and shared deep DAG terminate immediately.
		const cyclic: Record<string, unknown> = {};
		cyclic.a = cyclic;
		cyclic.b = cyclic;
		const cyclicBuild = makeBridgeBuild({
			surface,
			methods: { run: { input: { type: 'object' }, output: { type: 'object' }, calls: [], return: cyclic as unknown as Value } },
		});
		const start = Date.now();
		const cyclicDiags = validateBridge(cyclicBuild, surface);
		const cyclicRefs = bridgeRefs(cyclicBuild);
		const cyclicSlots = slotPropsUsedBridge(cyclicBuild);
		expect(Date.now() - start).toBeLessThan(2_000);
		expect(cyclicDiags.map((d) => d.code)).toContain('bridge-expression-cycle');
		expect(cyclicRefs.scopes).toEqual([]);
		expect(cyclicSlots).toEqual([]);

		// Shared diamond DAG of depth 30 (2^30 paths without visit budget) hits budget fast instead of hanging.
		let dag: Record<string, unknown> = { leaf: true };
		for (let i = 0; i < 30; i++) {
			dag = { a: dag, b: dag };
		}
		const dagBuild = makeBridgeBuild({
			surface,
			methods: { run: { input: { type: 'object' }, output: { type: 'object' }, calls: [], return: dag as unknown as Value } },
		});
		const dagStart = Date.now();
		const dagDiags = validateBridge(dagBuild, surface);
		bridgeRefs(dagBuild);
		slotPropsUsedBridge(dagBuild);
		expect(Date.now() - dagStart).toBeLessThan(2_000);
		expect(dagDiags.map((d) => d.code)).toContain('bridge-expression-too-large');
	});
});
