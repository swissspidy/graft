import { describe, expect, it, vi } from 'vitest';
import {
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	BridgeInvokeError,
	bridgeRefs,
	createBridgeFormat,
	createGuardTracker,
	createSubscriptionGateway,
	enforceCeilings,
	evaluate,
	extractRefs,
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
	type SubscriptionEvent,
	type SubscriptionRevocation,
	type Surface,
	type Value,
} from '../../src/index.ts';
import { format as acmeFormat, pageBuild, surface as acmeSurface } from '../fixtures/acme.ts';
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

	it('T5-CORE-W5: step.input cycle/DAG guard, compatible multi-contains merge, itemForbidden precedence, and merge budget charging', async () => {
		const surface = makeAcceptanceSurface();

		// F1: Cyclic and depth-30 diamond-DAG step.input must not crash or hang inside checkAgainstSchema -> replaceBindings.
		const cycInput: Record<string, unknown> = {};
		cycInput.a = cycInput;
		const cycInputBuild = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { type: 'object' },
					output: { type: 'null' },
					calls: [{ as: 'r', call: 'tabs.list', input: cycInput as unknown as Value }],
					return: null,
				},
			},
		});
		const cycStart = Date.now();
		const cycInputDiags = validateBridge(cycInputBuild, surface);
		expect(Date.now() - cycStart).toBeLessThan(2_000);
		expect(cycInputDiags.map((d) => d.code)).toContain('bridge-expression-cycle');

		let dagInput: Record<string, unknown> = { leaf: true };
		for (let i = 0; i < 30; i++) {
			dagInput = { a: dagInput, b: dagInput };
		}
		const dagInputBuild = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { type: 'object' },
					output: { type: 'null' },
					calls: [{ as: 'r', call: 'tabs.list', input: dagInput as unknown as Value }],
					return: null,
				},
			},
		});
		const dagInputStart = Date.now();
		const dagInputDiags = validateBridge(dagInputBuild, surface);
		expect(Date.now() - dagInputStart).toBeLessThan(2_000);
		expect(dagInputDiags.map((d) => d.code)).toContain('bridge-expression-too-large');

		// Unwalked subtrees under unknown operators or unsafe keys must also not recurse in checkAgainstSchema.
		const bogusOpBuild = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { type: 'object' },
					output: { type: 'null' },
					calls: [{ as: 'r', call: 'tabs.list', input: { $bogus: cycInput } as unknown as Value }],
					return: null,
				},
			},
		});
		expect(validateBridge(bogusOpBuild, surface).map((d) => d.code)).toContain('bridge-unknown-operator');

		const unsafeKeyBuild = makeBridgeBuild({
			surface,
			methods: {
				run: {
					input: { type: 'object' },
					output: { type: 'null' },
					calls: [{ as: 'r', call: 'tabs.list', input: { constructor: cycInput } as unknown as Value }],
					return: null,
				},
			},
		});
		expect(validateBridge(unsafeKeyBuild, surface).map((d) => d.code)).toContain('bridge-unsafe-key');

		// F2: Mutually incompatible multi-contains clauses (additionalProperties: false and not: { required })
		// must not merge secret_a alongside b in either projectToSchema or invokeBridge.
		const cs1AddProps = {
			type: 'object',
			properties: { secret_a: { type: 'string' } },
			required: ['secret_a'],
			additionalProperties: false,
		};
		const cs1NotB = {
			type: 'object',
			properties: { secret_a: { type: 'string' } },
			required: ['secret_a'],
			not: { required: ['b'] },
		};
		const cs2Open = {
			type: 'object',
			properties: { b: { type: 'string' } },
			required: ['b'],
		};
		const f2Input = [{ secret_a: 'LEAK', b: 'ok' }, { secret_a: 'public' }];
		for (const cs1 of [cs1AddProps, cs1NotB]) {
			const schemaFirst = { type: 'array', allOf: [{ contains: cs1 }, { contains: cs2Open }], unevaluatedItems: false };
			expect(projectToSchema(schemaFirst, f2Input)).toEqual([{ secret_a: 'LEAK' }, { secret_a: 'public' }]);
			const buildFirst = makeBridgeBuild({
				surface,
				methods: {
					run: {
						input: { type: 'object' },
						output: schemaFirst,
						calls: [{ as: 'r', call: 'tabs.list', input: {} }],
						return: { $call: 'r' },
					},
				},
			});
			await expect(
				invokeBridge(buildFirst, 'run', {}, { call: async () => f2Input, surface }),
			).rejects.toMatchObject({ code: 'graft_invalid_output' });

			const schemaSecond = { type: 'array', allOf: [{ contains: cs2Open }, { contains: cs1 }], unevaluatedItems: false };
			expect(projectToSchema(schemaSecond, f2Input)).toEqual([{ b: 'ok' }, { secret_a: 'public' }]);
			const buildSecond = makeBridgeBuild({
				surface,
				methods: {
					run: {
						input: { type: 'object' },
						output: schemaSecond,
						calls: [{ as: 'r', call: 'tabs.list', input: {} }],
						return: { $call: 'r' },
					},
				},
			});
			await expect(
				invokeBridge(buildSecond, 'run', {}, { call: async () => f2Input, surface }),
			).resolves.toEqual([{ b: 'ok' }, { secret_a: 'public' }]);
		}

		// Standard compatible overlapping contains still merges matching fields and drops undeclared secrets.
		const compatSchema = {
			type: 'array',
			allOf: [
				{ contains: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } },
				{ contains: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } },
			],
			unevaluatedItems: false,
		};
		expect(projectToSchema(compatSchema, [{ a: 1, b: 'ok', secret: 'x' }])).toEqual([{ a: 1, b: 'ok' }]);

		// F3 / B1: items: false fails closed to [] even when combined with unevaluatedItems: false and multiple contains clauses.
		expect(
			projectToSchema(
				{
					type: 'array',
					items: false,
					unevaluatedItems: false,
					allOf: [
						{ contains: { type: 'object', properties: { a: { type: 'string' } } } },
						{ contains: { type: 'object', properties: { b: { type: 'string' } } } },
					],
				},
				[{ a: 'secret', b: 'leak' }],
			),
		).toEqual([]);
		expect(
			projectToSchema(
				{
					type: 'array',
					items: false,
					unevaluatedItems: false,
					allOf: [{ contains: true }, { contains: true }],
				},
				[{ secret: 'TOP_SECRET' }],
			),
		).toEqual([]);
		expect(
			projectToSchema(
				{
					type: 'array',
					prefixItems: [{ type: 'object', properties: { p: { type: 'string' } } }],
					items: false,
					unevaluatedItems: false,
					allOf: [
						{ contains: { type: 'object', properties: { p: { type: 'string' } } } },
						{ contains: { type: 'object', properties: { b: { type: 'string' } } } },
					],
				},
				[{ p: 'ok' }, { b: 'overflow' }],
			),
		).toEqual([]);

		// C1: Repeated base-key copies inside mergeProjectedValues charge the shared walk budget and fail closed.
		const wideProps: Record<string, { type: 'number' }> = {};
		const wideItem: Record<string, number> = {};
		for (let i = 0; i < 400; i++) {
			wideProps[`k${i}`] = { type: 'number' };
			wideItem[`k${i}`] = i;
		}
		const wideAllOf: Array<{ contains: { type: 'object'; properties: Record<string, { type: 'number' }> } }> = [
			{ contains: { type: 'object', properties: wideProps } },
		];
		for (let k = 0; k < 25; k++) {
			wideAllOf.push({ contains: { type: 'object', properties: { [`k${k}`]: { type: 'number' } } } });
		}
		expect(projectToSchema({ type: 'array', allOf: wideAllOf.slice(0, 3), unevaluatedItems: false }, [wideItem])).toEqual([wideItem]);
		expect(projectToSchema({ type: 'array', allOf: wideAllOf, unevaluatedItems: false }, [wideItem])).toEqual([]);
	});

	it('T5-CORE-SUB: enforces reactive subscription security boundaries, projection/drift, prototype-pollution defense, and live revocation', async () => {
		const subSurface: Surface = {
			...structuredClone(acmeSurface),
			capabilities: {
				...structuredClone(acmeSurface.capabilities),
				'items.list': {
					kind: 'read',
					input: { type: 'object', properties: { status: { type: 'string' } }, additionalProperties: false },
					output: {
						type: 'object',
						properties: {
							items: {
								type: 'array',
								items: {
									type: 'object',
									properties: { id: { type: 'integer' }, title: { type: 'string' } },
									required: ['id', 'title'],
									additionalProperties: false,
								},
							},
						},
						required: ['items'],
						additionalProperties: false,
					},
					scopes: ['items:read'],
					subscription: { modes: ['snapshot', 'patch', 'invalidate'] },
				},
				'items.static': {
					kind: 'read',
					input: { type: 'object' },
					output: { type: 'object' },
					scopes: ['items:read'],
				},
			},
		};
		subSurface.hash = await hashSurface(subSurface);

		// 1. Capability in refs.capabilities (non-live data source) but NOT live in build.data is refused even if build.refs.subscriptions is forged.
		const forgedBuild = await pageBuild();
		forgedBuild.data.open = { call: 'items.list', input: { status: 'open' } };
		forgedBuild.data.staticRead = { call: 'items.static', input: {}, live: true };
		forgedBuild.refs = {
			...extractRefs(forgedBuild, subSurface, acmeFormat),
			subscriptions: ['items.list', 'items.static'],
		};
		const forgedGateway = createSubscriptionGateway({
			build: forgedBuild,
			surface: subSurface,
			format: acmeFormat,
			audience: ['manager'],
			policy: { grant: ['items:read'], viewerRoles: ['manager'] },
			transport: () => () => {},
		});
		await expect(
			forgedGateway.subscribe('items.list', { status: 'open' }, { onEvent: () => {} }),
		).rejects.toMatchObject({ code: 'graft_subscription_not_in_build' });
		await expect(
			forgedGateway.subscribe('items.static', {}, { onEvent: () => {} }),
		).rejects.toMatchObject({ code: 'graft_not_subscribable' });

		// 2. Live build: enforce audience mismatch and ungranted scope.
		const liveBuild = await pageBuild();
		liveBuild.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
		liveBuild.refs = extractRefs(liveBuild, subSurface, acmeFormat);

		const wrongAudience = createSubscriptionGateway({
			build: liveBuild,
			surface: subSurface,
			format: acmeFormat,
			audience: ['manager'],
			policy: { grant: ['items:read'], viewerRoles: ['guest'] },
			transport: () => () => {},
		});
		await expect(
			wrongAudience.subscribe('items.list', { status: 'open' }, { onEvent: () => {} }),
		).rejects.toMatchObject({ code: 'graft_not_allowed' });

		const ungranted = createSubscriptionGateway({
			build: liveBuild,
			surface: subSurface,
			format: acmeFormat,
			audience: ['manager'],
			policy: { grant: [], viewerRoles: ['manager'] },
			transport: () => () => {},
		});
		await expect(
			ungranted.subscribe('items.list', { status: 'open' }, { onEvent: () => {} }),
		).rejects.toMatchObject({ code: 'graft_not_granted' });

		// 3. Projection, drift detection, prototype-pollution defense, and live revocation (grant narrow + safe mode).
		const pushFns: Array<(event: SubscriptionEvent) => void> = [];
		const cleanups: Array<ReturnType<typeof vi.fn>> = [];
		const driftCalls: Array<{ capability: string; details: string[] }> = [];
		const received: SubscriptionEvent[] = [];
		const errors: string[] = [];
		const revocations: SubscriptionRevocation[] = [];

		const gw = createSubscriptionGateway({
			build: liveBuild,
			surface: subSurface,
			format: acmeFormat,
			audience: ['manager'],
			policy: { grant: ['items:read'], viewerRoles: ['manager'], safeMode: false },
			transport: (_cap, _input, push) => {
				pushFns.push(push);
				const cleanup = vi.fn();
				cleanups.push(cleanup);
				return cleanup;
			},
			onDrift: (capability, details) => driftCalls.push({ capability, details }),
		});

		await gw.subscribe(
			'items.list',
			{ status: 'open' },
			{
				onEvent: (event) => received.push(event),
				onError: (err) => errors.push(err.code),
				onRevoke: (rev) => revocations.push(rev),
			},
			{ initialData: { items: [{ id: 1, title: 'Initial' }] } },
		);

		// Snapshot strips undeclared secret field.
		pushFns[0]!({ type: 'snapshot', data: { items: [{ id: 1, title: 'Clean', secret: 'LEAK' }], extra: 'DROP' } });
		expect(received.at(-1)).toEqual({ type: 'snapshot', data: { items: [{ id: 1, title: 'Clean' }] } });

		// Patch with undeclared property is projected cleanly (downgraded to projected snapshot) and never leaks secret.
		pushFns[0]!({
			type: 'patch',
			ops: [{ op: 'add', path: '/items/-', value: { id: 2, title: 'Added', secret: 'LEAK2' } }],
		});
		expect(received.at(-1)).toEqual({
			type: 'snapshot',
			data: {
				items: [
					{ id: 1, title: 'Clean' },
					{ id: 2, title: 'Added' },
				],
			},
		});

		// Schema drift & prototype pollution patch are blocked and reported to onDrift.
		pushFns[0]!({ type: 'snapshot', data: { items: 'wrong' } });
		pushFns[0]!({ type: 'patch', ops: [{ op: 'add', path: '/__proto__/polluted', value: 'yes' }] });
		pushFns[0]!({ type: 'patch', ops: [{ op: 'add', path: '/constructor', value: {} }] });
		expect(errors).toEqual(['graft_drift', 'graft_drift', 'graft_drift']);
		expect(driftCalls).toHaveLength(3);
		expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

		// Narrowing grant revokes active subscription immediately, calls transport cleanup, and drops later pushes.
		gw.updatePolicy({ grant: [] });
		expect(cleanups[0]).toHaveBeenCalledTimes(1);
		expect(revocations).toEqual([
			expect.objectContaining({ code: 'graft_not_granted', reason: 'grant_revoked' }),
		]);
		expect(gw.activeCount()).toBe(0);
		const countBefore = received.length;
		pushFns[0]!({ type: 'snapshot', data: { items: [{ id: 9, title: 'After Revoke' }] } });
		expect(received).toHaveLength(countBefore);

		// Re-grant, subscribe again, then flip Safe Mode on -> immediate teardown & dropped pushes.
		gw.updatePolicy({ grant: ['items:read'] });
		await gw.subscribe(
			'items.list',
			{ status: 'open' },
			{
				onEvent: (event) => received.push(event),
				onRevoke: (rev) => revocations.push(rev),
			},
		);
		expect(gw.activeCount()).toBe(1);
		gw.updatePolicy({ safeMode: true });
		expect(cleanups[1]).toHaveBeenCalledTimes(1);
		expect(revocations.at(-1)).toMatchObject({ code: 'graft_safe_mode', reason: 'safe_mode' });
		expect(gw.activeCount()).toBe(0);
		pushFns[1]!({ type: 'snapshot', data: { items: [{ id: 10, title: 'After Safe Mode' }] } });
		expect(received).toHaveLength(countBefore);
	});
});
