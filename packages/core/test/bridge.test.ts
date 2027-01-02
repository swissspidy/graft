import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
	applyMigrations,
	auditChecks,
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	bridgeCompiler,
	bridgeFormat,
	BridgeInvokeError,
	compileSchema,
	compileSpec,
	containsUnsafeKey,
	createBridgeFormat,
	createGuardTracker,
	describeCheck,
	diffVerifications,
	evaluate,
	extractRefs,
	getPath,
	GuardError,
	hashSpec,
	hashSurface,
	isBridgeBuild,
	isVacuousCheck,
	MAX_EVAL_ARRAY_LENGTH,
	MAX_EVAL_STEPS,
	migrateBridge,
	projectToSchema,
	SandboxCallError,
	slotPropsUsedBridge,
	UNSAFE_KEYS,
	validateBuild,
	validateSpec,
	verifyBuild,
	type BridgeBuild,
	type Build,
	type BuildFormat,
	type Check,
	type EvalContext,
	type JsonSchema,
	type ModelClient,
	type Sandbox,
	type Surface,
	type UiFormat,
	type Value,
} from '../src/index.ts';
import * as runtimeExports from '../src/runtime.ts';

const baseCtx: EvalContext = {
	data: {},
	slot: { topic: 'security' },
	can: (scope) => scope === 'items:read',
	input: { text: 'hello', nested: { flag: true } },
	calls: {
		list: {
			items: [
				{ id: 1, title: 'Alpha', active: true, url: 'https://secret.example/a?token=1', age: 20 },
				{ id: 2, title: 'Beta', active: false, url: 'https://secret.example/b?token=2', age: 120 },
				{ id: 3, title: 'Gamma 🚀🌍✨', active: true, url: 'https://secret.example/c?token=3', age: 400 },
			],
		},
	},
};

const testSurfaceBase: Surface = {
	graft: 1,
	host: 'chrome',
	hostVersion: '121',
	slots: {
		'page-bridge': {
			kind: 'owned',
			title: 'Page bridge',
			anchor: 'page bridge',
			options: {
				type: 'object',
				properties: {
					title: { type: 'string', minLength: 1 },
					namespace: { type: 'string', pattern: '^[a-z][a-zA-Z0-9]{1,31}$' },
				},
				required: ['title', 'namespace'],
				additionalProperties: false,
			},
			provides: { type: 'object', properties: { topic: { type: 'string' } }, additionalProperties: false },
		},
	},
	capabilities: {
		'tabs.list': {
			kind: 'read',
			description: 'List open tabs',
			scopes: ['tabs:read'],
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: {
				type: 'object',
				properties: {
					tabs: {
						type: 'array',
						items: {
							type: 'object',
							properties: {
								id: { type: 'integer' },
								title: { type: 'string' },
								url: { type: 'string' },
								active: { type: 'boolean' },
							},
						},
					},
				},
				required: ['tabs'],
			},
		},
		'ai.classify': {
			kind: 'read',
			description: 'Bounded AI classify',
			scopes: ['ai:read'],
			guards: { userActivation: true, cooldownMs: 1_500 },
			input: {
				type: 'object',
				properties: { text: { type: 'string', minLength: 1 } },
				required: ['text'],
				additionalProperties: false,
			},
			output: {
				type: 'object',
				properties: { label: { type: 'string' }, reason: { type: 'string' } },
				required: ['label', 'reason'],
			},
		},
	},
	scopes: {
		'tabs:read': { title: 'Read tabs' },
		'ai:read': { title: 'Run bounded AI' },
	},
};

const specSource = `---
graft: 1
id: sample-bridge
host: chrome
mount:
  slot: page-bridge
  title: Sample bridge
  namespace: sampleBridge
permissions:
  - tabs:read
  - ai:read
---

# Sample bridge

Exposes quantized tab presence and user-activated classification.

## Acceptance criteria

- Presence returns bucketed count without raw URLs {#presence-safe}
- Classify requires user activation {#classify-gated}
`;

async function makeValidBridgeBuild(surface: Surface): Promise<{ build: BridgeBuild; spec: NonNullable<ReturnType<typeof validateSpec>['spec']>; specHash: string }> {
	const hashed: Surface = { ...surface, hash: await hashSurface(surface) };
	const spec = validateSpec(specSource, { surface: hashed }).spec!;
	const specHash = await hashSpec(specSource);
	const build: BridgeBuild = {
		graft: 1,
		spec: { id: spec.manifest.id, hash: specHash },
		surface: { host: hashed.host, hostVersion: hashed.hostVersion, hash: hashed.hash! },
		mount: { slot: 'page-bridge', title: 'Sample bridge', namespace: 'sampleBridge' },
		ui: {
			protocol: BRIDGE_PROTOCOL,
			catalogId: BRIDGE_CATALOG_ID,
			methods: {
				presence: {
					description: 'Returns quantized presence without raw URLs.',
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: {
						type: 'object',
						properties: {
							activeCount: { type: 'integer' },
							bucket: { type: 'string' },
							titles: { type: 'array', items: { type: 'string' } },
						},
						required: ['activeCount', 'bucket', 'titles'],
						additionalProperties: false,
					},
					guards: { cooldownMs: 1_500 },
					calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
					return: {
						activeCount: { $clamp: [{ $count: { $filter: [{ $call: 'tabs.tabs' }, { $eq: [{ $item: 'active' }, true] }] } }, 0, 50] },
						bucket: { $bucket: [{ $count: { $call: 'tabs.tabs' } }, [1, 4, 10], ['none', '1-3', '4-9', '10+']] },
						titles: { $map: [{ $call: 'tabs.tabs' }, { $truncate: [{ $item: 'title' }, 20] }] },
					},
				},
				classify: {
					description: 'Classifies text with user activation.',
					input: {
						type: 'object',
						properties: { text: { type: 'string', minLength: 1 } },
						required: ['text'],
						additionalProperties: true,
					},
					output: {
						type: 'object',
						properties: { label: { type: 'string' } },
						required: ['label'],
						additionalProperties: false,
					},
					guards: { userActivation: true },
					calls: [{ as: 'res', call: 'ai.classify', input: { text: { $input: 'text' } } }],
					return: { label: { $call: 'res.label' }, leakedExtra: 'stripped-by-projection' },
				},
			},
		},
		events: {},
		data: {},
		checks: [
			{
				criterion: 'presence-safe',
				steps: [{ invoke: 'presence', input: {} }],
				expect: [
					{ returnedMatches: { activeCount: 1, bucket: '1-3' } },
					{ returnedExcludesKeys: ['url', 'id'] },
				],
			},
			{
				criterion: 'classify-gated',
				steps: [{ invoke: 'classify', input: { text: 'hello' }, userActivation: false }],
				expect: [{ invokeRefused: 'classify', code: 'graft_user_activation_required' }],
			},
		],
		refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'test' },
	};
	build.refs = extractRefs(build, hashed, bridgeFormat);
	return { build, spec, specHash };
}

describe('BuildFormat & bridge exports', () => {
	it('preserves UiFormat alias and exports runtime-safe symbols', () => {
		const fmt: BuildFormat = bridgeFormat;
		const compat: UiFormat = fmt;
		expect(compat.name).toBe('Graft Bridge');
		expect(createBridgeFormat('chrome').host).toBe('chrome');
		expect(createBridgeFormat({ host: 'chrome', name: 'Chrome Bridge' }).name).toBe('Chrome Bridge');
		expect(runtimeExports.BRIDGE_PROTOCOL).toBe(BRIDGE_PROTOCOL);
		expect(runtimeExports.MAX_EVAL_ARRAY_LENGTH).toBe(500);
		expect(runtimeExports.UNSAFE_KEYS).toBe(UNSAFE_KEYS);
	});
});

describe('12 pure projection/redaction/quantization operators', () => {
	it('evaluates all 12 operators accurately', () => {
		expect(evaluate({ $input: 'text' }, baseCtx)).toBe('hello');
		expect(evaluate({ $input: 'nested.flag' }, baseCtx)).toBe(true);
		expect(evaluate({ $call: 'list.items.0.title' }, baseCtx)).toBe('Alpha');

		// $pick and $omit on objects and arrays of objects
		expect(evaluate({ $pick: [{ $call: 'list.items.0' }, ['title', 'active']] }, baseCtx)).toEqual({ title: 'Alpha', active: true });
		expect(evaluate({ $omit: [{ $call: 'list.items.0' }, ['url', 'id', 'age']] }, baseCtx)).toEqual({ title: 'Alpha', active: true });
		expect(evaluate({ $pick: [{ $call: 'list.items' }, ['title']] }, baseCtx)).toEqual([
			{ title: 'Alpha' },
			{ title: 'Beta' },
			{ title: 'Gamma 🚀🌍✨' },
		]);
		expect(evaluate({ $omit: [{ $call: 'list.items' }, ['url', 'id', 'age', 'active']] }, baseCtx)).toEqual([
			{ title: 'Alpha' },
			{ title: 'Beta' },
			{ title: 'Gamma 🚀🌍✨' },
		]);

		// $filter + $eq + $item + $count + $map
		const active = evaluate({ $filter: [{ $call: 'list.items' }, { $eq: [{ $item: 'active' }, true] }] }, baseCtx);
		expect(Array.isArray(active) && active.length).toBe(2);
		expect(evaluate({ $count: { $filter: [{ $call: 'list.items' }, { $eq: [{ $item: 'active' }, true] }] } }, baseCtx)).toBe(2);
		expect(evaluate({ $map: [{ $call: 'list.items' }, { $item: 'title' }] }, baseCtx)).toEqual(['Alpha', 'Beta', 'Gamma 🚀🌍✨']);

		// $bucket (half-open ascending)
		expect(evaluate({ $bucket: [0, [1, 4, 10], ['none', '1-3', '4-9', '10+']] }, baseCtx)).toBe('none');
		expect(evaluate({ $bucket: [1, [1, 4, 10], ['none', '1-3', '4-9', '10+']] }, baseCtx)).toBe('1-3');
		expect(evaluate({ $bucket: [3.99, [1, 4, 10], ['none', '1-3', '4-9', '10+']] }, baseCtx)).toBe('1-3');
		expect(evaluate({ $bucket: [4, [1, 4, 10], ['none', '1-3', '4-9', '10+']] }, baseCtx)).toBe('4-9');
		expect(evaluate({ $bucket: [10, [1, 4, 10], ['none', '1-3', '4-9', '10+']] }, baseCtx)).toBe('10+');

		// $clamp
		expect(evaluate({ $clamp: [-5, 0, 10] }, baseCtx)).toBe(0);
		expect(evaluate({ $clamp: [7, 0, 10] }, baseCtx)).toBe(7);
		expect(evaluate({ $clamp: [99, 0, 10] }, baseCtx)).toBe(10);

		// $truncate (Unicode code points — never splits surrogate pairs)
		expect(evaluate({ $truncate: ['Gamma 🚀🌍✨', 8] }, baseCtx)).toBe('Gamma 🚀🌍');
		expect(evaluate({ $truncate: ['short', 20] }, baseCtx)).toBe('short');

		// $coalesce
		expect(evaluate({ $coalesce: [{ $input: 'missing' }, null, 'fallback', 'later'] }, baseCtx)).toBe('fallback');
		expect(evaluate({ $coalesce: [null, { $input: 'missing' }] }, baseCtx)).toBeNull();
	});

	it('enforces the 500-item array cap (500 passes, 501 throws RangeError)', () => {
		const ok500 = Array.from({ length: MAX_EVAL_ARRAY_LENGTH }, (_, i) => ({ n: i }));
		const bad501 = Array.from({ length: MAX_EVAL_ARRAY_LENGTH + 1 }, (_, i) => ({ n: i }));
		const ctx500: EvalContext = { ...baseCtx, calls: { arr: ok500 } };
		const ctx501: EvalContext = { ...baseCtx, calls: { arr: bad501 } };

		expect(evaluate({ $count: { $call: 'arr' } }, ctx500)).toBe(500);
		expect((evaluate({ $filter: [{ $call: 'arr' }, { $gte: [{ $item: 'n' }, 0] }] }, ctx500) as unknown[]).length).toBe(500);
		expect((evaluate({ $map: [{ $call: 'arr' }, { $item: 'n' }] }, ctx500) as unknown[]).length).toBe(500);
		expect((evaluate({ $pick: [{ $call: 'arr' }, ['n']] }, ctx500) as unknown[]).length).toBe(500);
		expect((evaluate({ $omit: [{ $call: 'arr' }, ['x']] }, ctx500) as unknown[]).length).toBe(500);

		expect(() => evaluate({ $count: { $call: 'arr' } }, ctx501)).toThrow(RangeError);
		expect(() => evaluate({ $filter: [{ $call: 'arr' }, { $gte: [{ $item: 'n' }, 0] }] }, ctx501)).toThrow(RangeError);
		expect(() => evaluate({ $map: [{ $call: 'arr' }, { $item: 'n' }] }, ctx501)).toThrow(RangeError);
		expect(() => evaluate({ $pick: [{ $call: 'arr' }, ['n']] }, ctx501)).toThrow(RangeError);
		expect(() => evaluate({ $omit: [{ $call: 'arr' }, ['x']] }, ctx501)).toThrow(RangeError);
	});

	it('blocks prototype keys and unknown $-operators in evaluate()', () => {
		const poisoned = JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","safe":1}') as Record<string, unknown>;
		const ctx: EvalContext = { ...baseCtx, input: poisoned };

		expect(evaluate({ $input: '__proto__' }, ctx)).toBeUndefined();
		expect(evaluate({ $input: 'constructor' }, ctx)).toBeUndefined();
		expect(evaluate({ $input: 'prototype' }, ctx)).toBeUndefined();
		expect(evaluate({ $input: 'safe' }, ctx)).toBe(1);

		const picked = evaluate({ $pick: [{ $input: '' }, ['__proto__', 'constructor', 'prototype', 'safe']] }, ctx) as Record<string, unknown>;
		expect(picked).toEqual({ safe: 1 });
		expect(Object.hasOwn(picked, '__proto__')).toBe(false);
		expect(Object.hasOwn(picked, 'constructor')).toBe(false);

		const omitted = evaluate({ $omit: [{ $input: '' }, ['other']] }, ctx) as Record<string, unknown>;
		expect(omitted).toEqual({ safe: 1 });
		expect(Object.hasOwn(omitted, '__proto__')).toBe(false);

		expect(() => evaluate({ $eval: '1 + 1' } as never, ctx)).toThrow(/Unknown or malformed expression operator/);
		expect(() => evaluate({ $fn: 'x => x' } as never, ctx)).toThrow(/Unknown or malformed expression operator/);
		expect(() => evaluate({ $js: 'alert(1)' } as never, ctx)).toThrow(/Unknown or malformed expression operator/);
		expect(() => evaluate({ $eval: '1', $data: 'a' } as never, ctx)).toThrow(/Unknown or malformed expression operator/);
	});
});

describe('graft-bridge/1.0 validation, invocation & migration', () => {
	it('validates a well-formed bridge build and rejects invalid/unsafe constructs', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build, spec, specHash } = await makeValidBridgeBuild(surface);
		expect(isBridgeBuild(build)).toBe(true);

		const valid = await validateBuild(build, surface, { format: bridgeFormat, spec: { spec, hash: specHash } });
		expect(valid.ok).toBe(true);

		// Reject $eval, $fn, $js via schema/static validation
		for (const badOp of ['$eval', '$fn', '$js'] as const) {
			const bad = structuredClone(build);
			bad.ui.methods.presence!.return = { [badOp]: '1+1' } as never;
			const res = await validateBuild(bad, surface, { format: bridgeFormat });
			expect(res.ok).toBe(false);
		}

		// Reject prototype keys in $input and $pick statically
		const protoInput = structuredClone(build);
		protoInput.ui.methods.presence!.return = { activeCount: { $input: 'a.__proto__' }, bucket: 'none', titles: [] };
		const protoInputRes = await validateBuild(protoInput, surface, { format: bridgeFormat });
		expect(protoInputRes.ok).toBe(false);
		expect(protoInputRes.diagnostics.some((d) => d.code === 'bridge-unsafe-key')).toBe(true);

		const protoPick = structuredClone(build);
		protoPick.ui.methods.presence!.return = { $pick: [{ $call: 'tabs' }, ['__proto__']] };
		const protoPickRes = await validateBuild(protoPick, surface, { format: bridgeFormat });
		expect(protoPickRes.ok).toBe(false);
		expect(protoPickRes.diagnostics.some((d) => d.code === 'bridge-unsafe-key')).toBe(true);

		// Reject weakening userActivation: false when capability requires userActivation: true
		const weakGuard = structuredClone(build);
		weakGuard.ui.methods.classify!.guards = { userActivation: false };
		const weakRes = await validateBuild(weakGuard, surface, { format: bridgeFormat });
		expect(weakRes.ok).toBe(false);
		expect(weakRes.diagnostics.some((d) => d.code === 'bridge-guard-weakening')).toBe(true);

		// Reject > 5 calls
		const tooMany = structuredClone(build);
		tooMany.ui.methods.presence!.calls = Array.from({ length: 6 }, (_, i) => ({ as: `t${i}`, call: 'tabs.list', input: {} }));
		const tooManyRes = await validateBuild(tooMany, surface, { format: bridgeFormat });
		expect(tooManyRes.ok).toBe(false);

		// Reject forward $call ref and $item outside loop
		const forward = structuredClone(build);
		forward.ui.methods.presence!.calls = [{ as: 'tabs', call: 'tabs.list', when: { $call: 'tabs.ok' }, input: {} }];
		const forwardRes = await validateBuild(forward, surface, { format: bridgeFormat });
		expect(forwardRes.ok).toBe(false);
		expect(forwardRes.diagnostics.some((d) => d.code === 'bridge-unknown-call-ref')).toBe(true);

		const itemOutside = structuredClone(build);
		itemOutside.ui.methods.presence!.return = { activeCount: { $item: 'title' }, bucket: 'none', titles: [] };
		const itemRes = await validateBuild(itemOutside, surface, { format: bridgeFormat });
		expect(itemRes.ok).toBe(false);
		expect(itemRes.diagnostics.some((d) => d.code === 'bridge-item-outside-loop')).toBe(true);
	});

	it('blocks prototype-key runtime inputs (even with additionalProperties: true) before any capability call', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);
		const callSpy = vi.fn(async () => ({ label: 'action', reason: 'ok' }));
		const guards = createGuardTracker();

		// Enumerable own __proto__ (from JSON.parse) on a method with additionalProperties: true
		const poisoned = JSON.parse('{"text":"ok","__proto__":{"polluted":true}}') as unknown;
		expect(containsUnsafeKey(poisoned)).toBe(true);
		await expect(
			bridgeFormat.invoke!(build, 'classify', poisoned, { call: callSpy, surface, guards, userActivated: true }),
		).rejects.toMatchObject({ code: 'graft_invalid_input' });
		expect(callSpy).toHaveBeenCalledTimes(0);

		// Non-enumerable own constructor key nested in input
		const nested: Record<string, unknown> = { text: 'ok', extra: {} };
		Object.defineProperty(nested.extra as object, 'constructor', { value: 'evil', enumerable: false });
		await expect(
			bridgeFormat.invoke!(build, 'classify', nested, { call: callSpy, surface, guards, userActivated: true }),
		).rejects.toMatchObject({ code: 'graft_invalid_input' });
		expect(callSpy).toHaveBeenCalledTimes(0);

		// Prototype-key method name
		await expect(
			bridgeFormat.invoke!(build, '__proto__', {}, { call: callSpy, surface, guards, userActivated: true }),
		).rejects.toMatchObject({ code: 'graft_invalid_input' });
		expect(callSpy).toHaveBeenCalledTimes(0);

		// Legitimate activated call succeeds and projects output (stripping undeclared leakedExtra)
		const out = await bridgeFormat.invoke!(build, 'classify', { text: 'ship it' }, { call: callSpy, surface, guards, userActivated: true });
		expect(out).toEqual({ label: 'action' });
		expect(callSpy).toHaveBeenCalledTimes(1);
	});

	it('projects output strictly and supports migrations & slotPropsUsed', async () => {
		expect(
			projectToSchema(
				{ type: 'object', properties: { keep: { type: 'string' } }, additionalProperties: false },
				JSON.parse('{"keep":"yes","drop":"secret","__proto__":{"x":1}}'),
			),
		).toEqual({ keep: 'yes' });

		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);
		build.ui.methods.presence!.return = { activeCount: 1, bucket: '1-3', titles: [{ $slot: 'topic' }] };
		expect(slotPropsUsedBridge(build)).toEqual(['topic']);

		const migrated = migrateBridge(build, { op: 'rename', kind: 'capability', from: 'tabs.list', to: 'tabs.query' }) as BridgeBuild;
		expect(migrated.ui.methods.presence!.calls[0]!.call).toBe('tabs.query');
	});

	it('does not burn cooldown or run preceding steps on unactivated call when method omits guards.userActivation', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build, spec } = await makeValidBridgeBuild(surface);
		build.ui.methods.twoStepClassify = {
			description: 'Reads tabs then unconditionally classifies without repeating guards.userActivation.',
			input: {
				type: 'object',
				properties: { text: { type: 'string', minLength: 1 } },
				required: ['text'],
				additionalProperties: false,
			},
			output: {
				type: 'object',
				properties: { label: { type: 'string' }, tabCount: { type: 'integer' } },
				required: ['label', 'tabCount'],
				additionalProperties: false,
			},
			guards: { cooldownMs: 10_000 },
			calls: [
				{ as: 'tabs', call: 'tabs.list', input: {} },
				{ as: 'res', call: 'ai.classify', input: { text: { $input: 'text' } } },
			],
			return: {
				label: { $call: 'res.label' },
				tabCount: { $count: { $call: 'tabs.tabs' } },
			},
		};
		build.refs = extractRefs(build, surface, bridgeFormat);

		const executed: string[] = [];
		const callSpy = vi.fn(async (cap: string) => {
			executed.push(cap);
			if (cap === 'tabs.list') {
				return { tabs: [{ id: 1, title: 'One', url: 'https://a.example', active: true }] };
			}
			return { label: 'action', reason: 'ok' };
		});
		const guards = createGuardTracker();

		// Unactivated call must fail closed BEFORE Step 0 runs and BEFORE cooldown is charged.
		await expect(
			bridgeFormat.invoke!(build, 'twoStepClassify', { text: 'ship it' }, {
				call: callSpy,
				surface,
				guards,
				guardKeyPrefix: 'burnTest',
				userActivated: false,
				now: 5_000_000,
			}),
		).rejects.toMatchObject({ code: 'graft_user_activation_required' });
		expect(executed).toEqual([]);
		expect(guards.exportState()).toEqual({});

		// Immediate follow-up with userActivated: true succeeds (zero cooldown burned).
		const ok = await bridgeFormat.invoke!(build, 'twoStepClassify', { text: 'ship it' }, {
			call: callSpy,
			surface,
			guards,
			guardKeyPrefix: 'burnTest',
			userActivated: true,
			now: 5_000_010,
		});
		expect(ok).toEqual({ label: 'action', tabCount: 1 });
		expect(executed).toEqual(['tabs.list', 'ai.classify']);

		// Also verify inside verifyBuild() 2-step check (unactivated then activated at same tick).
		build.checks = [
			build.checks[0]!,
			{
				criterion: 'classify-gated',
				steps: [
					{ invoke: 'twoStepClassify', input: { text: 'ship it' }, userActivation: false },
					{ invoke: 'twoStepClassify', input: { text: 'ship it' }, userActivation: true },
				],
				expect: [
					{ invokeRefused: 'twoStepClassify', code: 'graft_user_activation_required' },
					{ returnedMatches: { label: 'action', tabCount: 1 } },
				],
			},
		];
		const verified = await verifyBuild({
			build,
			spec,
			surface,
			sandbox: {
				async reset() {},
				async seed() {
					return { users: { you: [] } };
				},
				async scopes(_viewer, permissions) {
					return Object.fromEntries(permissions.map((p) => [p, true]));
				},
				async slotInstances() {
					return [{}];
				},
				async call(_viewer, cap) {
					if (cap === 'tabs.list') {
						return { tabs: [{ id: 1, title: 'One', url: 'https://a.example', active: true }] };
					}
					return { label: 'action', reason: 'ok' };
				},
				async assert() {
					return { ok: true, actual: null };
				},
			},
			format: bridgeFormat,
			createCan: () => () => true,
		});
		expect(verified.passed).toBe(true);
	});

	it('handles undefined safely in invokeBridge inputs/outputs and stripUnsafeKeys without untyped schema crashes', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);
		build.ui.methods.stringIn = {
			input: { type: 'string', minLength: 1 },
			output: { type: 'object', properties: { echoed: { type: 'string' } }, required: ['echoed'], additionalProperties: false },
			calls: [],
			return: { echoed: { $input: '' } },
		};
		build.ui.methods.undefReturn = {
			input: { type: 'object', properties: { opt: { type: 'string' } }, additionalProperties: false },
			output: { type: 'string' },
			calls: [],
			return: { $input: 'opt' },
		};
		build.ui.methods.undefArrayReturn = {
			input: { type: 'object', properties: { opt: { type: 'string' } }, additionalProperties: false },
			output: { type: 'array', items: { type: 'string' } },
			calls: [],
			return: [{ $input: 'opt' }],
		};
		build.ui.methods.openOutput = {
			input: { type: 'object', properties: { opt: { type: 'string' } }, additionalProperties: false },
			output: { type: 'object', additionalProperties: true },
			calls: [],
			return: { present: 'yes', missing: { $input: 'opt' } },
		};

		const callSpy = vi.fn(async () => ({ label: 'action', reason: 'ok' }));
		const guards = createGuardTracker();

		// 1. { text: undefined } -> BridgeInvokeError('graft_invalid_input'), 0 calls
		const err1 = await bridgeFormat
			.invoke!(build, 'classify', { text: undefined }, { call: callSpy, surface, guards, userActivated: true })
			.catch((e: unknown) => e);
		expect(err1).toBeInstanceOf(BridgeInvokeError);
		expect((err1 as BridgeInvokeError).code).toBe('graft_invalid_input');
		expect(callSpy).toHaveBeenCalledTimes(0);

		// 2. undefined with { type: 'string' } schema -> BridgeInvokeError('graft_invalid_input')
		const err2 = await bridgeFormat
			.invoke!(build, 'stringIn', undefined, { call: callSpy, surface, guards, userActivated: true })
			.catch((e: unknown) => e);
		expect(err2).toBeInstanceOf(BridgeInvokeError);
		expect((err2 as BridgeInvokeError).code).toBe('graft_invalid_input');

		// 3. return: { $input: 'opt' } evaluating to undefined -> BridgeInvokeError('graft_invalid_output')
		const err3 = await bridgeFormat
			.invoke!(build, 'undefReturn', {}, { call: callSpy, surface, guards, userActivated: true })
			.catch((e: unknown) => e);
		expect(err3).toBeInstanceOf(BridgeInvokeError);
		expect((err3 as BridgeInvokeError).code).toBe('graft_invalid_output');

		// 4. return: [{ $input: 'opt' }] evaluating to [undefined] -> BridgeInvokeError('graft_invalid_output')
		const err4 = await bridgeFormat
			.invoke!(build, 'undefArrayReturn', {}, { call: callSpy, surface, guards, userActivated: true })
			.catch((e: unknown) => e);
		expect(err4).toBeInstanceOf(BridgeInvokeError);
		expect((err4 as BridgeInvokeError).code).toBe('graft_invalid_output');

		// 5. stripUnsafeKeys omits undefined object properties on additionalProperties: true output
		const openOut = await bridgeFormat.invoke!(build, 'openOutput', {}, { call: callSpy, surface, guards, userActivated: true });
		expect(openOut).toEqual({ present: 'yes' });
		expect(Object.hasOwn(openOut as object, 'missing')).toBe(false);
	});

	it('rejects UNSAFE_KEYS method names in bridgeCompiler().assemble() without mutating prototypes', () => {
		const compiler = bridgeCompiler();
		const validEntry = {
			name: 'legit',
			description: 'Legit method',
			input_json: '{"type":"object","properties":{},"additionalProperties":false}',
			output_json: '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"],"additionalProperties":false}',
			guards_json: '',
			calls_json: '[]',
			return_json: '{"ok":true}',
		};
		for (const badName of ['__proto__', 'constructor', 'prototype'] as const) {
			const result = compiler.assemble(
				{ methods: [{ ...validEntry, name: badName }, validEntry] },
				testSurfaceBase,
			);
			expect(result.problems.length).toBeGreaterThan(0);
			expect(result.problems.join(' ')).toContain(badName);
			expect(result.value).toBeUndefined();
		}
		expect(Object.getPrototypeOf({})).toBe(Object.prototype);
	});

	it('accepts boolean expressions ($eq/$and/$or/$not/$can) in bridge call step capability inputs', async () => {
		const boolCapSurfaceBase: Surface = {
			...testSurfaceBase,
			capabilities: {
				...testSurfaceBase.capabilities,
				'tabs.list': {
					...testSurfaceBase.capabilities['tabs.list']!,
					input: {
						type: 'object',
						properties: { pinned: { type: 'boolean' } },
						additionalProperties: false,
					},
				},
			},
		};
		const surface: Surface = { ...boolCapSurfaceBase, hash: await hashSurface(boolCapSurfaceBase) };
		const { build, spec, specHash } = await makeValidBridgeBuild(surface);
		build.ui.methods.listByMode = {
			description: 'Filters tabs by pinned mode using $eq.',
			input: {
				type: 'object',
				properties: { mode: { type: 'string', enum: ['pinned', 'all'] } },
				required: ['mode'],
				additionalProperties: false,
			},
			output: {
				type: 'object',
				properties: { count: { type: 'integer' } },
				required: ['count'],
				additionalProperties: false,
			},
			calls: [
				{
					as: 'tabs',
					call: 'tabs.list',
					input: { pinned: { $eq: [{ $input: 'mode' }, 'pinned'] } },
				},
			],
			return: { count: { $count: { $call: 'tabs.tabs' } } },
		};
		build.refs = extractRefs(build, surface, bridgeFormat);

		const validation = await validateBuild(build, surface, { format: bridgeFormat, spec: { spec, hash: specHash } });
		expect(validation.ok).toBe(true);

		const seenInputs: unknown[] = [];
		const callSpy = vi.fn(async (_cap: string, inp: unknown) => {
			seenInputs.push(inp);
			return { tabs: [{ id: 1, title: 'Pinned', url: 'https://a.example', active: true }] };
		});
		const out1 = await bridgeFormat.invoke!(build, 'listByMode', { mode: 'pinned' }, { call: callSpy, surface, userActivated: false });
		const out2 = await bridgeFormat.invoke!(build, 'listByMode', { mode: 'all' }, { call: callSpy, surface, userActivated: false });
		expect(out1).toEqual({ count: 1 });
		expect(out2).toEqual({ count: 1 });
		expect(seenInputs).toEqual([{ pinned: true }, { pinned: false }]);
	});

	it('rejects cyclic inputs, cyclic outputs, and exponential binary DAG bombs while preserving valid shared sibling references', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);
		build.ui.methods.eqOpen = {
			description: 'Compares open object input with $eq.',
			input: { type: 'object', additionalProperties: true },
			output: { type: 'object', properties: { matched: { type: 'boolean' } }, required: ['matched'], additionalProperties: false },
			guards: { cooldownMs: 10_000 },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: { matched: { $eq: [{ $input: '' }, { x: 1 }] } },
		};
		build.ui.methods.echoOpen = {
			description: 'Echoes open object input.',
			input: { type: 'object', additionalProperties: true },
			output: { type: 'object', additionalProperties: true },
			guards: { cooldownMs: 10_000 },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: { $input: '' },
		};
		build.ui.methods.echoArray = {
			description: 'Echoes array input.',
			input: { type: 'array' },
			output: { type: 'array' },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: { $input: '' },
		};
		build.ui.methods.capOutOpen = {
			description: 'Returns raw capability output under open schema.',
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: { type: 'object', additionalProperties: true },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: { $call: 'tabs' },
		};
		build.ui.methods.capOutAny = {
			description: 'Returns raw capability output under boolean true schema.',
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: true,
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: { $call: 'tabs' },
		};

		const callSpy = vi.fn(async () => ({ tabs: [] }));
		const guards = createGuardTracker();

		// 1. Single-branch object cycle into $eq -> graft_invalid_input, 0 calls, 0 guard burn
		const singleCycle: Record<string, unknown> = { x: 1 };
		singleCycle.self = singleCycle;
		const singleErr = await bridgeFormat
			.invoke!(build, 'eqOpen', singleCycle, {
				call: callSpy,
				surface,
				guards,
				guardKeyPrefix: 'cycleTest',
				userActivated: true,
				now: 1_000_000,
			})
			.catch((e: unknown) => e);
		expect(singleErr).toBeInstanceOf(BridgeInvokeError);
		expect((singleErr as BridgeInvokeError).code).toBe('graft_invalid_input');
		expect(callSpy).toHaveBeenCalledTimes(0);
		expect(guards.exportState()).toEqual({});

		// 2. Self-referential array cycle -> graft_invalid_input, 0 calls
		const arrayCycle: unknown[] = [1];
		arrayCycle.push(arrayCycle);
		const arrErr = await bridgeFormat
			.invoke!(build, 'echoArray', arrayCycle, { call: callSpy, surface, guards, userActivated: true })
			.catch((e: unknown) => e);
		expect(arrErr).toBeInstanceOf(BridgeInvokeError);
		expect((arrErr as BridgeInvokeError).code).toBe('graft_invalid_input');
		expect(callSpy).toHaveBeenCalledTimes(0);

		// 3. Two-branch cycle into invokeBridge AND direct projectToSchema -> rapid finish, no hang
		const twoBranch: Record<string, unknown> = {};
		twoBranch.a = twoBranch;
		twoBranch.b = twoBranch;
		const tTwoStart = performance.now();
		const twoErr = await bridgeFormat
			.invoke!(build, 'echoOpen', twoBranch, {
				call: callSpy,
				surface,
				guards,
				guardKeyPrefix: 'cycleTest',
				userActivated: true,
				now: 1_000_000,
			})
			.catch((e: unknown) => e);
		expect(twoErr).toBeInstanceOf(BridgeInvokeError);
		expect((twoErr as BridgeInvokeError).code).toBe('graft_invalid_input');
		expect(callSpy).toHaveBeenCalledTimes(0);
		expect(guards.exportState()).toEqual({});

		const projectedCycle = projectToSchema({ type: 'object', additionalProperties: true }, twoBranch);
		expect(projectedCycle).toEqual({ a: null, b: null });
		expect(JSON.stringify(projectedCycle)).toBe('{"a":null,"b":null}');
		expect(performance.now() - tTwoStart).toBeLessThan(200);

		// 4. Cyclic capability output -> BridgeInvokeError('graft_invalid_output') even for output: true / open object
		const cyclicCapCall = vi.fn(async () => twoBranch);
		for (const methodName of ['capOutOpen', 'capOutAny'] as const) {
			const capErr = await bridgeFormat
				.invoke!(build, methodName, {}, { call: cyclicCapCall, surface, userActivated: true })
				.catch((e: unknown) => e);
			expect(capErr).toBeInstanceOf(BridgeInvokeError);
			expect((capErr as BridgeInvokeError).code).toBe('graft_invalid_output');
		}

		// 5. Non-cyclic exponential binary DAG bomb (depth 25) into invokeBridge AND direct projectToSchema
		let dagBomb: Record<string, unknown> = { leaf: 1 };
		for (let i = 0; i < 25; i++) {
			dagBomb = { a: dagBomb, b: dagBomb };
		}
		const tDagStart = performance.now();
		const dagErr = await bridgeFormat
			.invoke!(build, 'echoOpen', dagBomb, {
				call: callSpy,
				surface,
				guards,
				guardKeyPrefix: 'cycleTest',
				userActivated: true,
				now: 1_000_000,
			})
			.catch((e: unknown) => e);
		expect(dagErr).toBeInstanceOf(BridgeInvokeError);
		expect((dagErr as BridgeInvokeError).code).toBe('graft_invalid_input');
		expect(callSpy).toHaveBeenCalledTimes(0);
		expect(guards.exportState()).toEqual({});

		const projectedDag = projectToSchema({ type: 'object', additionalProperties: true }, dagBomb);
		expect(typeof JSON.stringify(projectedDag)).toBe('string');
		expect(performance.now() - tDagStart).toBeLessThan(200);

		// Capability returning a DAG bomb also rejects cleanly with graft_invalid_output
		const dagCapErr = await bridgeFormat
			.invoke!(build, 'capOutAny', {}, { call: vi.fn(async () => dagBomb), surface, userActivated: true })
			.catch((e: unknown) => e);
		expect(dagCapErr).toBeInstanceOf(BridgeInvokeError);
		expect((dagCapErr as BridgeInvokeError).code).toBe('graft_invalid_output');

		// containsUnsafeKey stays fast and cycle/DAG/sparse-array safe when called independently
		expect(containsUnsafeKey(twoBranch)).toBe(false);
		expect(containsUnsafeKey(dagBomb)).toBe(false);
		expect(containsUnsafeKey(new Array(100_000_000))).toBe(false);

		// 6. Valid small non-cyclic shared sibling references STILL SUCCEED (and zero prior guard burn)
		const shared = { k: 1 };
		const sharedObjOut = await bridgeFormat.invoke!(
			build,
			'echoOpen',
			{ left: shared, right: shared },
			{
				call: callSpy,
				surface,
				guards,
				guardKeyPrefix: 'cycleTest',
				userActivated: true,
				now: 1_000_010,
			},
		);
		expect(sharedObjOut).toEqual({ left: { k: 1 }, right: { k: 1 } });
		expect(callSpy).toHaveBeenCalledTimes(1);

		const sharedArrOut = await bridgeFormat.invoke!(
			build,
			'echoArray',
			[shared, shared],
			{ call: callSpy, surface, userActivated: true },
		);
		expect(sharedArrOut).toEqual([{ k: 1 }, { k: 1 }]);
	});

	it('rejects non-plain objects, non-JSON primitives, quadratic edge-push bombs, non-enumerable hidden graphs, and invalid capability outputs', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);
		build.ui.methods.strictEmpty = {
			description: 'Accepts only an empty plain object.',
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: { type: 'object', properties: {}, additionalProperties: false },
			guards: { cooldownMs: 10_000 },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: {},
		};
		build.ui.methods.strictNum = {
			description: 'Echoes a strict number property.',
			input: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false },
			output: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false },
			guards: { cooldownMs: 10_000 },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: { n: { $input: 'n' } },
		};
		build.ui.methods.openEq = {
			description: 'Runs $eq on open input.',
			input: { type: 'object', additionalProperties: true },
			output: { type: 'object', properties: { matched: { type: 'boolean' } }, required: ['matched'], additionalProperties: false },
			guards: { cooldownMs: 10_000 },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: { matched: { $eq: [{ $input: '' }, { x: 1 }] } },
		};
		build.ui.methods.anyEcho = {
			description: 'Echoes any JSON value.',
			input: true,
			output: true,
			guards: { cooldownMs: 10_000 },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: { $input: '' },
		};
		build.ui.methods.eqHidden = {
			description: 'Compares hidden input property via $eq.',
			input: { type: 'object', additionalProperties: true },
			output: { type: 'object', properties: { matched: { type: 'boolean' }, picked: { type: 'object', additionalProperties: true } }, required: ['matched', 'picked'], additionalProperties: false },
			calls: [],
			return: {
				matched: { $eq: [{ $input: 'hidden' }, {}] },
				picked: { $pick: [{ $input: '' }, ['hidden', 'visible']] },
			},
		};
		build.ui.methods.capIntoEq = {
			description: 'Feeds capability output into $eq and returns open object.',
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: { type: 'object', additionalProperties: true },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: { matched: { $eq: [{ $call: 'tabs' }, { ok: true }] }, raw: { $call: 'tabs' } },
		};

		const callSpy = vi.fn(async () => ({ tabs: [] }));
		const guards = createGuardTracker();

		// 1. Non-plain objects: Uint8Array(10M), boxed String(5M), Date -> O(1) rejection (< 100ms), 0 calls, 0 guard burn
		const bigBytes = new Uint8Array(10_000_000);
		// eslint-disable-next-line no-new-wrappers
		const bigBoxedStr = new String('a'.repeat(5_000_000));
		const nowDate = new Date();
		const tNonPlainStart = performance.now();

		for (const payload of [bigBytes, bigBoxedStr, nowDate] as const) {
			expect(containsUnsafeKey(payload)).toBe(true);
			expect(projectToSchema({ type: 'object', additionalProperties: true }, payload)).toBeNull();
			expect(projectToSchema(true, payload)).toBeNull();
			const err = await bridgeFormat
				.invoke!(build, 'openEq', payload, {
					call: callSpy,
					surface,
					guards,
					guardKeyPrefix: 'hardening',
					userActivated: true,
					now: 2_000_000,
				})
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(BridgeInvokeError);
			expect((err as BridgeInvokeError).code).toBe('graft_invalid_input');
		}
		const strictDateErr = await bridgeFormat
			.invoke!(build, 'strictEmpty', nowDate, {
				call: callSpy,
				surface,
				guards,
				guardKeyPrefix: 'hardening',
				userActivated: true,
				now: 2_000_000,
			})
			.catch((e: unknown) => e);
		expect(strictDateErr).toBeInstanceOf(BridgeInvokeError);
		expect((strictDateErr as BridgeInvokeError).code).toBe('graft_invalid_input');
		expect(performance.now() - tNonPlainStart).toBeLessThan(100);
		expect(callSpy).toHaveBeenCalledTimes(0);
		expect(guards.exportState()).toEqual({});

		// 2. Non-JSON primitives: BigInt, NaN, Infinity, -Infinity, Symbol, Function -> upfront rejection, 0 calls, 0 guard burn
		const badOpenInputs: unknown[] = [
			{ x: 1n },
			{ n: Number.NaN },
			{ n: Number.POSITIVE_INFINITY },
			{ n: Number.NEGATIVE_INFINITY },
			{ s: Symbol('x') },
			{ f: () => 1 },
		];
		for (const bad of badOpenInputs) {
			const err = await bridgeFormat
				.invoke!(build, 'openEq', bad, {
					call: callSpy,
					surface,
					guards,
					guardKeyPrefix: 'hardening',
					userActivated: true,
					now: 2_000_000,
				})
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(BridgeInvokeError);
			expect((err as BridgeInvokeError).code).toBe('graft_invalid_input');
		}
		for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			const err = await bridgeFormat
				.invoke!(build, 'strictNum', { n: badNum }, {
					call: callSpy,
					surface,
					guards,
					guardKeyPrefix: 'hardening',
					userActivated: true,
					now: 2_000_000,
				})
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(BridgeInvokeError);
			expect((err as BridgeInvokeError).code).toBe('graft_invalid_input');
		}
		for (const badAny of [1n, Number.NaN, Number.POSITIVE_INFINITY, Symbol('x'), () => 1]) {
			const err = await bridgeFormat
				.invoke!(build, 'anyEcho', badAny, {
					call: callSpy,
					surface,
					guards,
					guardKeyPrefix: 'hardening',
					userActivated: true,
					now: 2_000_000,
				})
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(BridgeInvokeError);
			expect((err as BridgeInvokeError).code).toBe('graft_invalid_input');
		}
		expect(callSpy).toHaveBeenCalledTimes(0);
		expect(guards.exportState()).toEqual({});

		// Capability returning BigInt, NaN, Infinity, Date, or cyclic object into $eq -> clean BridgeInvokeError('graft_invalid_output')
		const cyclicOut: Record<string, unknown> = { ok: true };
		cyclicOut.self = cyclicOut;
		for (const badCapResult of [{ x: 1n }, { n: Number.NaN }, { n: Number.POSITIVE_INFINITY }, new Date(), cyclicOut] as const) {
			const err = await bridgeFormat
				.invoke!(build, 'capIntoEq', {}, { call: vi.fn(async () => badCapResult), surface, userActivated: true })
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(BridgeInvokeError);
			expect((err as BridgeInvokeError).code).toBe('graft_invalid_output');
		}

		// 3. Quadratic edge-push bomb (500 distinct rows x 4900 shared-leaf refs) into containsUnsafeKey -> fails closed in < 50ms
		const sharedLeaf = {};
		const quadArr = Array.from({ length: 500 }, () => new Array<object>(4_900).fill(sharedLeaf));
		const quadObj: Record<string, Record<string, object>> = {};
		for (let r = 0; r < 5; r++) {
			const row: Record<string, object> = {};
			for (let c = 0; c < 4_900; c++) {
				row[`k${c}`] = sharedLeaf;
			}
			quadObj[`r${r}`] = row;
		}
		const tQuadStart = performance.now();
		expect(containsUnsafeKey(quadArr)).toBe(true);
		expect(containsUnsafeKey(quadObj)).toBe(true);
		expect(performance.now() - tQuadStart).toBeLessThan(250);

		// 4. Non-enumerable own property carrying a cycle or depth-25 DAG bomb is ignored by getPath() and $eq / $pick
		let hiddenDag: Record<string, unknown> = { leaf: 1 };
		for (let i = 0; i < 25; i++) {
			hiddenDag = { a: hiddenDag, b: hiddenDag };
		}
		const objWithHiddenCycle: Record<string, unknown> = { visible: 'ok' };
		Object.defineProperty(objWithHiddenCycle, 'hidden', { value: cyclicOut, enumerable: false });
		const objWithHiddenDag: Record<string, unknown> = { visible: 'ok' };
		Object.defineProperty(objWithHiddenDag, 'hidden', { value: hiddenDag, enumerable: false });

		expect(getPath(objWithHiddenCycle, 'hidden')).toBeUndefined();
		expect(getPath(objWithHiddenDag, 'hidden')).toBeUndefined();
		const tHiddenStart = performance.now();
		const hiddenCycleRes = await bridgeFormat.invoke!(build, 'eqHidden', objWithHiddenCycle, { call: callSpy, surface, userActivated: true });
		const hiddenDagRes = await bridgeFormat.invoke!(build, 'eqHidden', objWithHiddenDag, { call: callSpy, surface, userActivated: true });
		expect(hiddenCycleRes).toEqual({ matched: false, picked: { visible: 'ok' } });
		expect(hiddenDagRes).toEqual({ matched: false, picked: { visible: 'ok' } });
		expect(performance.now() - tHiddenStart).toBeLessThan(50);

		// 5. Valid open capability output with { keep: 1, missing: undefined }, valid finite numbers, and valid shared siblings STILL SUCCEED
		const openCapOut = await bridgeFormat.invoke!(
			build,
			'capIntoEq',
			{},
			{ call: vi.fn(async () => ({ keep: 1, missing: undefined })), surface, userActivated: true },
		);
		expect(openCapOut).toEqual({ matched: false, raw: { keep: 1 } });
		expect(Object.hasOwn((openCapOut as { raw: object }).raw, 'missing')).toBe(false);

		for (const [idx, validNum] of [0, -0, 42.5].entries()) {
			const numOut = await bridgeFormat.invoke!(
				build,
				'strictNum',
				{ n: validNum },
				{ call: callSpy, surface, guards, guardKeyPrefix: `numOk${idx}`, userActivated: true, now: 2_000_010 },
			);
			expect(numOut).toEqual({ n: validNum });
		}
		const shared = { k: 9 };
		const validOpen = await bridgeFormat.invoke!(
			build,
			'anyEcho',
			{ left: shared, right: shared },
			{ call: callSpy, surface, guards, guardKeyPrefix: 'hardening', userActivated: true, now: 2_000_010 },
		);
		expect(validOpen).toEqual({ left: { k: 9 }, right: { k: 9 } });
	});
});

describe('Verifier invoke steps, expectations, describeCheck, and compileSpec', () => {
	function makeMockSandbox(): Sandbox {
		return {
			async reset() {},
			async seed() {
				return { users: { you: [] } };
			},
			async scopes(_viewer, permissions) {
				return Object.fromEntries(permissions.map((p) => [p, true]));
			},
			async slotInstances() {
				return [{}];
			},
			async call(_viewer, capability) {
				if (capability === 'tabs.list') {
					return {
						tabs: [
							{ id: 1, title: 'FocusNote', url: 'https://focusnote.example/?secret=1', active: true },
							{ id: 2, title: 'Notes', url: 'https://focusnote.example/notes', active: false },
						],
					};
				}
				if (capability === 'ai.classify') {
					return { label: 'action', reason: 'follow up' };
				}
				throw new BridgeInvokeError('graft_unknown', `Unexpected ${capability}`);
			},
			async assert() {
				return { ok: true, actual: null };
			},
		};
	}

	it('verifies invoke steps, returnedMatches, recursive returnedExcludesKeys, and invokeRefused (including cooldown)', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build, spec } = await makeValidBridgeBuild(surface);
		const sandbox = makeMockSandbox();

		const pass = await verifyBuild({
			build,
			spec,
			surface,
			sandbox,
			format: bridgeFormat,
			createCan: () => () => true,
		});
		expect(pass.passed).toBe(true);

		// Add a 2-step cooldown refusal check on presence
		const withCooldown = structuredClone(build);
		withCooldown.checks.push({
			criterion: 'presence-safe',
			steps: [
				{ invoke: 'presence', input: {} },
				{ invoke: 'presence', input: {} },
			],
			expect: [{ invokeRefused: 'presence', code: 'graft_cooldown' }],
		});
		const cooldownPass = await verifyBuild({
			build: withCooldown,
			spec,
			surface,
			sandbox,
			format: bridgeFormat,
			createCan: () => () => true,
		});
		expect(cooldownPass.passed).toBe(true);

		// Verify returnedExcludesKeys fails when a forbidden key appears inside a nested array object
		const leaking = structuredClone(build);
		leaking.ui.methods.presence!.output = {
			type: 'object',
			properties: {
				activeCount: { type: 'integer' },
				bucket: { type: 'string' },
				titles: { type: 'array', items: { type: 'object', properties: { url: { type: 'string' } } } },
			},
			required: ['activeCount', 'bucket', 'titles'],
		};
		leaking.ui.methods.presence!.return = {
			activeCount: 1,
			bucket: '1-3',
			titles: { $map: [{ $call: 'tabs.tabs' }, { url: { $item: 'url' } }] },
		};
		const leakFail = await verifyBuild({
			build: leaking,
			spec,
			surface,
			sandbox,
			format: bridgeFormat,
			createCan: () => () => true,
		});
		expect(leakFail.passed).toBe(false);
		expect(leakFail.results[0]!.failures.join(' ')).toMatch(/exclude keys.*"url"/i);
	});

	it('describes invoke steps and expectations in plain English', () => {
		const text = describeCheck({
			criterion: 'c1',
			steps: [{ invoke: 'classify', input: { text: 'hi' }, userActivation: true }],
			expect: [
				{ returnedMatches: { label: 'action' } },
				{ returnedExcludesKeys: ['url'] },
				{ invokeRefused: 'classify', code: 'graft_user_activation_required' },
			],
		});
		expect(text).toContain('invokes "classify"');
		expect(text).toContain('with user activation');
		expect(text).toContain('excludes keys "url"');
		expect(text).toContain('graft_user_activation_required');
	});

	it('compiles a bridge spec end-to-end via compileSpec and bridgeFormat.compiler', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build, spec, specHash } = await makeValidBridgeBuild(surface);
		const sandbox = makeMockSandbox();

		const model: ModelClient = {
			async generate(request) {
				if (request.purpose === 'checks') {
					return {
						model: 'scripted',
						output: {
							checks: build.checks.map((c) => ({
								criterion: c.criterion,
								fixtures_json: JSON.stringify(c.fixtures ?? {}),
								view_as: '',
								advance_days: 0,
								steps_json: JSON.stringify(c.steps ?? []),
								expect_json: JSON.stringify(c.expect),
							})),
							unverifiable: [],
						},
					};
				}
				return {
					model: 'scripted',
					output: bridgeFormat.compiler!.answer!(build),
				};
			},
		};

		const compiled = await compileSpec({
			spec,
			specHash,
			surface,
			model,
			host: { fixtures: 'none', assertions: 'none', implicitUsers: ['you'] },
			format: bridgeFormat,
			verify: (candidate: Build) =>
				verifyBuild({ build: candidate, spec, surface, sandbox, format: bridgeFormat, createCan: () => () => true }),
		});
		expect(compiled.ok).toBe(true);
		expect(compiled.build?.ui.protocol).toBe(BRIDGE_PROTOCOL);
		expect(compiled.verification?.passed).toBe(true);
		expect(compiled.checkAudit).toBeUndefined();
		expect(GuardError).toBeDefined();
	});

	it('audits graft-bridge/1.0 checks accurately: accepts genuine checks, flags vacuous ones, and distinguishes host-state assertions', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build, spec } = await makeValidBridgeBuild(surface);

		// Genuine bridge checks (returned, returnedMatches, returnedExcludesKeys, invokeRefused, host-state) are non-vacuous.
		expect(auditChecks(spec, build.checks, { surface, build })).toEqual([]);
		expect(isVacuousCheck({ criterion: 'c', steps: [{ invoke: 'presence', input: {} }], expect: [{ returned: { ok: true } }] })).toBe(false);
		expect(isVacuousCheck({ criterion: 'c', steps: [{ invoke: 'presence', input: {} }], expect: [{ returnedMatches: { bucket: '1-3' } }] })).toBe(false);
		expect(isVacuousCheck({ criterion: 'c', steps: [{ invoke: 'presence', input: {} }], expect: [{ returnedExcludesKeys: ['url'] }] })).toBe(false);
		expect(
			isVacuousCheck({
				criterion: 'c',
				steps: [{ invoke: 'classify', input: { text: 'hi' }, userActivation: false }],
				expect: [{ invokeRefused: 'classify', code: 'graft_user_activation_required' }],
			}),
		).toBe(false);
		expect(isVacuousCheck({ criterion: 'c', steps: [{ invoke: 'save', input: {} }], expect: [{ store: { key: 'a', value: 1 } }] })).toBe(false);
		expect(isVacuousCheck({ criterion: 'c', steps: [{ invoke: 'save', input: {} }], expect: [{ called: ['tabs.list'] }] })).toBe(false);

		// Truly vacuous bridge checks (invoke step with empty or trivial expectations) are flagged.
		expect(isVacuousCheck({ criterion: 'c', steps: [{ invoke: 'presence', input: {} }], expect: [] })).toBe(true);
		expect(isVacuousCheck({ criterion: 'c', steps: [{ invoke: 'presence', input: {} }], expect: [{ returnedMatches: {} }] })).toBe(true);
		expect(isVacuousCheck({ criterion: 'c', steps: [{ invoke: 'presence', input: {} }], expect: [{ returnedExcludesKeys: [] }] })).toBe(true);
		expect(isVacuousCheck({ criterion: 'c', steps: [{ invoke: 'presence', input: {} }], expect: [{ rows: [] }] })).toBe(true);

		const allVacuous: Check[] = [
			{ criterion: 'presence-safe', steps: [{ invoke: 'presence', input: {} }], expect: [{ returnedMatches: {} }] },
			{ criterion: 'classify-gated', steps: [{ invoke: 'classify', input: { text: 'hi' } }], expect: [] },
		];
		const suiteAudit = auditChecks(spec, allVacuous, { surface, build });
		expect(suiteAudit.find((d) => d.code === 'checks-suite-vacuous')?.severity).toBe('error');
		expect(suiteAudit.some((d) => d.code === 'check-vacuous')).toBe(false);

		const oneVacuous: Check[] = [
			build.checks[0]!,
			{ criterion: 'classify-gated', steps: [{ invoke: 'classify', input: { text: 'hi' } }], expect: [{ returnedMatches: {} }] },
		];
		expect(auditChecks(spec, oneVacuous, { surface, build }).map((d) => d.code)).toEqual(['check-vacuous']);

		// Bridge return expectations are not mistaken for host-state assertions on write-capable specs.
		const writeSurface: Surface = {
			...surface,
			capabilities: {
				...surface.capabilities,
				'storage.set': {
					kind: 'write',
					description: 'Save value',
					scopes: ['state:write'],
					input: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
				},
			},
			scopes: { ...surface.scopes, 'state:write': { title: 'Write state' } },
		};
		const writeSpec = {
			...spec,
			manifest: { ...spec.manifest, permissions: ['tabs:read', 'state:write'] },
		};
		const returnOnlyWriteChecks: Check[] = [
			{ criterion: 'presence-safe', steps: [{ invoke: 'save', input: { key: 'k' } }], expect: [{ returned: { ok: true } }] },
		];
		expect(auditChecks(writeSpec, returnOnlyWriteChecks, { surface: writeSurface }).map((d) => d.code)).toEqual([
			'check-write-state-unverified',
		]);
		const withHostState: Check[] = [
			{
				criterion: 'presence-safe',
				steps: [{ invoke: 'save', input: { key: 'k' } }],
				expect: [{ returned: { ok: true } }, { storage: { key: 'k', value: 'v' } }],
			},
		];
		expect(auditChecks(writeSpec, withHostState, { surface: writeSurface })).toEqual([]);
	});

	it('verifies graft-bridge/1.0 builds cleanly with captureSnapshots: true and supports diffVerifications', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build, spec } = await makeValidBridgeBuild(surface);

		const withSlot = await verifyBuild({
			build,
			spec,
			surface,
			sandbox: makeMockSandbox(),
			format: bridgeFormat,
			createCan: () => () => true,
			captureSnapshots: true,
		});
		expect(withSlot.passed).toBe(true);
		expect(withSlot.results).toHaveLength(build.checks.length);
		for (const res of withSlot.results) {
			expect(res.snapshots).toEqual([]);
		}

		const noSlotsSandbox: Sandbox = {
			...makeMockSandbox(),
			async slotInstances() {
				return [];
			},
		};
		const withoutSlot = await verifyBuild({
			build,
			spec,
			surface,
			sandbox: noSlotsSandbox,
			format: bridgeFormat,
			createCan: () => () => true,
			captureSnapshots: true,
		});
		expect(withoutSlot.passed).toBe(true);
		for (const res of withoutSlot.results) {
			expect(res.snapshots).toEqual([]);
		}

		const drift = diffVerifications(withSlot, withoutSlot);
		expect(drift).toEqual({
			compared: build.checks.length,
			checks: [],
			hasDrift: false,
			summary: [],
		});
	});

	it('handles malformed non-object and non-array check.steps in isVacuousCheck and auditChecks without throwing', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build, spec } = await makeValidBridgeBuild(surface);

		const malformedStepsCases: unknown[] = [
			['invoke presence'],
			[null],
			[42],
			[['nested']],
			'invoke presence',
			null,
			{ invoke: 'presence' },
			123,
		];

		for (const malformedSteps of malformedStepsCases) {
			const nonVacuousCheck = {
				criterion: 'presence-safe',
				steps: malformedSteps,
				expect: [{ returnedMatches: { bucket: '1-3' } }],
			} as unknown as Check;
			expect(() => isVacuousCheck(nonVacuousCheck)).not.toThrow();
			expect(isVacuousCheck(nonVacuousCheck)).toBe(false);
			expect(auditChecks(spec, [nonVacuousCheck], { surface, build })).toEqual([]);

			const vacuousCheck = {
				criterion: 'presence-safe',
				steps: malformedSteps,
				expect: [],
			} as unknown as Check;
			expect(() => isVacuousCheck(vacuousCheck)).not.toThrow();
			expect(isVacuousCheck(vacuousCheck)).toBe(true);
			expect(auditChecks(spec, [vacuousCheck], { surface, build }).map((d) => d.code)).toEqual(['checks-suite-vacuous']);

			const mixedSuite: Check[] = [build.checks[1]!, vacuousCheck];
			expect(auditChecks(spec, mixedSuite, { surface, build }).map((d) => d.code)).toEqual(['check-vacuous']);
		}
	});

	it('recovers via Phase 1 retry in compileSpec when the model emits malformed steps_json before a valid bridge check', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build, spec, specHash } = await makeValidBridgeBuild(surface);
		const sandbox = makeMockSandbox();

		let checkAttempts = 0;
		const checkPrompts: string[] = [];
		const model: ModelClient = {
			async generate(request) {
				if (request.purpose === 'checks') {
					checkAttempts += 1;
					checkPrompts.push(request.prompt);
					if (checkAttempts === 1) {
						return {
							model: 'scripted',
							output: {
								checks: build.checks.map((c, index) => ({
									criterion: c.criterion,
									fixtures_json: JSON.stringify(c.fixtures ?? {}),
									view_as: '',
									advance_days: 0,
									steps_json: index === 0 ? '["invoke presence"]' : JSON.stringify(c.steps ?? []),
									expect_json: JSON.stringify(c.expect),
								})),
								unverifiable: [],
							},
						};
					}
					return {
						model: 'scripted',
						output: {
							checks: build.checks.map((c) => ({
								criterion: c.criterion,
								fixtures_json: JSON.stringify(c.fixtures ?? {}),
								view_as: '',
								advance_days: 0,
								steps_json: JSON.stringify(c.steps ?? []),
								expect_json: JSON.stringify(c.expect),
							})),
							unverifiable: [],
						},
					};
				}
				return {
					model: 'scripted',
					output: bridgeFormat.compiler!.answer!(build),
				};
			},
		};

		const compiled = await compileSpec({
			spec,
			specHash,
			surface,
			model,
			host: { fixtures: 'none', assertions: 'none', implicitUsers: ['you'] },
			format: bridgeFormat,
			verify: (candidate: Build) =>
				verifyBuild({ build: candidate, spec, surface, sandbox, format: bridgeFormat, createCan: () => () => true }),
		});

		expect(compiled.ok).toBe(true);
		expect(checkAttempts).toBe(2);
		expect(compiled.attempts[0]?.phase).toBe('checks');
		expect(compiled.attempts[0]?.problems.length).toBeGreaterThan(0);
		expect(compiled.attempts[1]?.phase).toBe('checks');
		expect(compiled.attempts[1]?.problems).toEqual([]);
		expect(checkPrompts[1]).toContain(compiled.attempts[0]!.problems[0]!);
		expect(compiled.build?.ui.protocol).toBe(BRIDGE_PROTOCOL);
		expect(compiled.verification?.passed).toBe(true);
		expect(compiled.checkAudit).toBeUndefined();
	});

	it('applies sibling constraints with anyOf/oneOf, keeps omitted additionalProperties closed by default, and projects through allOf', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const makeMethodBuild = async (outputSchema: Record<string, unknown>): Promise<BridgeBuild> => {
			const localSpecSource = `---
graft: 1
id: projection-test
host: chrome
mount:
  slot: page-bridge
  title: Projection test
  namespace: projTest
permissions:
  - tabs:read
---

# Projection test

## Acceptance criteria

- Projects output cleanly {#proj}
`;
			const specHash = await hashSpec(localSpecSource);
			const b: BridgeBuild = {
				graft: 1,
				spec: { id: 'projection-test', hash: specHash },
				surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'page-bridge', title: 'Projection test', namespace: 'projTest' },
				ui: {
					protocol: BRIDGE_PROTOCOL,
					catalogId: BRIDGE_CATALOG_ID,
					methods: {
						read: {
							input: { type: 'object', properties: {}, additionalProperties: false },
							output: outputSchema,
							calls: [{ as: 'res', call: 'tabs.list', input: {} }],
							return: { $call: 'res' },
						},
					},
				},
				events: {},
				data: {},
				checks: [{ criterion: 'proj', steps: [{ invoke: 'read', input: {} }], expect: [{ returnedExcludesKeys: ['url'] }] }],
				refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'test' },
			};
			b.refs = extractRefs(b, surface, bridgeFormat);
			return b;
		};
		const runtime = {
			call: async () => ({ keep: 'yes', url: 'private' }),
			surface,
			userActivated: true,
		};

		// 1. anyOf with sibling properties (additionalProperties omitted) strips undeclared url
		const anyOfOmittedSchema = {
			type: 'object',
			properties: { keep: { type: 'string' } },
			required: ['keep'],
			anyOf: [{ required: ['keep'] }],
		};
		expect(projectToSchema(anyOfOmittedSchema, { keep: 'yes', url: 'private' })).toEqual({ keep: 'yes' });
		const anyOfOmittedBuild = await makeMethodBuild(anyOfOmittedSchema);
		expect((await validateBuild(anyOfOmittedBuild, surface, { format: bridgeFormat })).ok).toBe(true);
		expect(await bridgeFormat.invoke!(anyOfOmittedBuild, 'read', {}, runtime)).toEqual({ keep: 'yes' });

		// 2. anyOf with sibling properties and additionalProperties: false redacts url instead of refusing
		const anyOfClosedSchema = {
			...anyOfOmittedSchema,
			additionalProperties: false,
		};
		expect(projectToSchema(anyOfClosedSchema, { keep: 'yes', url: 'private' })).toEqual({ keep: 'yes' });
		const anyOfClosedBuild = await makeMethodBuild(anyOfClosedSchema);
		expect(await bridgeFormat.invoke!(anyOfClosedBuild, 'read', {}, runtime)).toEqual({ keep: 'yes' });

		// 3. oneOf with enclosing sibling properties combines both and strips undeclared url
		const oneOfSiblingSchema = {
			type: 'object',
			properties: { keep: { type: 'string' } },
			required: ['keep'],
			oneOf: [
				{ properties: { extraA: { type: 'string' } }, required: ['extraA'] },
				{ properties: { extraB: { type: 'number' } }, required: ['extraB'] },
			],
		};
		expect(projectToSchema(oneOfSiblingSchema, { keep: 'yes', extraB: 7, url: 'private' })).toEqual({ keep: 'yes', extraB: 7 });

		// 4. Omitted additionalProperties without properties is closed by default (matches properties: {})
		const bareObjectSchema = { type: 'object' };
		expect(projectToSchema(bareObjectSchema, { keep: 'yes', url: 'private' })).toEqual({});
		const bareObjectBuild = await makeMethodBuild(bareObjectSchema);
		expect(await bridgeFormat.invoke!(bareObjectBuild, 'read', {}, runtime)).toEqual({});

		// Explicit additionalProperties: true still preserves safe fields
		const openObjectSchema = { type: 'object', additionalProperties: true };
		expect(projectToSchema(openObjectSchema, { keep: 'yes', url: 'private' })).toEqual({ keep: 'yes', url: 'private' });
		// Explicit additionalProperties schema projects nested fields
		const typedAdditionalSchema = {
			type: 'object',
			additionalProperties: { type: 'object', properties: { ok: { type: 'boolean' } } },
		};
		expect(projectToSchema(typedAdditionalSchema, { item: { ok: true, secret: 'drop' } })).toEqual({ item: { ok: true } });

		// 5. allOf subschema properties and additionalProperties: false are applied during projection
		const allOfSchema = {
			allOf: [
				{
					type: 'object',
					properties: { keep: { type: 'string' } },
					required: ['keep'],
					additionalProperties: false,
				},
			],
		};
		expect(projectToSchema(allOfSchema, { keep: 'yes', url: 'private' })).toEqual({ keep: 'yes' });
		const allOfBuild = await makeMethodBuild(allOfSchema);
		expect((await validateBuild(allOfBuild, surface, { format: bridgeFormat })).ok).toBe(true);
		expect(await bridgeFormat.invoke!(allOfBuild, 'read', {}, runtime)).toEqual({ keep: 'yes' });
	});

	it('preserves the build and earlier migrations when core handles a slot rename', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);

		// Unrelated slot rename paired with a capability rename must keep the build and capability rename intact
		const migrated = applyMigrations(
			build,
			[
				{ op: 'rename', kind: 'capability', from: 'tabs.list', to: 'tabs.fetch' },
				{ op: 'rename', kind: 'slot', from: 'other-slot', to: 'other-slot-v2' },
			],
			bridgeFormat,
		) as BridgeBuild | undefined;
		expect(migrated).toBeDefined();
		expect(migrated!.mount.slot).toBe('page-bridge');
		expect(migrated!.ui.methods.presence!.calls[0]!.call).toBe('tabs.fetch');

		// Matching slot rename also succeeds and keeps core's updated mount.slot
		const movedSlot = applyMigrations(
			build,
			[{ op: 'rename', kind: 'slot', from: 'page-bridge', to: 'page-bridge-v2' }],
			bridgeFormat,
		) as BridgeBuild | undefined;
		expect(movedSlot).toBeDefined();
		expect(movedSlot!.mount.slot).toBe('page-bridge-v2');
	});

	it('enforces one shared evaluation step budget across nested $map/$count while keeping single 500-item pipelines passing', async () => {
		const twenty = Array.from({ length: 20 }, (_, i) => ({ id: i }));
		// 3-level nested $count/$map over 20 items = 20^3 = 8,000 leaf evaluations (> MAX_EVAL_STEPS = 10,000)
		const nestedBomb = {
			$count: {
				$map: [
					{ $input: 'items' },
					{
						$count: {
							$map: [
								{ $input: 'items' },
								{
									$count: {
										$map: [{ $input: 'items' }, 1],
									},
								},
							],
						},
					},
				],
			},
		};
		const tStart = performance.now();
		expect(() => evaluate(nestedBomb, { ...baseCtx, input: { items: twenty } })).toThrow(RangeError);
		expect(performance.now() - tStart).toBeLessThan(100);
		expect(MAX_EVAL_STEPS).toBe(10_000);

		// Same bomb inside invokeBridge refuses rapidly with RangeError
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);
		build.ui.methods.bomb = {
			input: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', additionalProperties: true } } }, required: ['items'], additionalProperties: false },
			output: { type: 'integer' },
			calls: [],
			return: nestedBomb,
		};
		await expect(bridgeFormat.invoke!(build, 'bomb', { items: twenty }, { call: async () => null, surface, userActivated: true })).rejects.toThrow(RangeError);

		// Single 500-item pipeline still passes cleanly within the shared budget
		const fiveHundred = Array.from({ length: MAX_EVAL_ARRAY_LENGTH }, (_, i) => ({ n: i, title: `Item ${i}` }));
		const mapped = evaluate(
			{
				count: { $count: { $call: 'arr' } },
				filtered: { $count: { $filter: [{ $call: 'arr' }, { $gte: [{ $item: 'n' }, 250] }] } },
				titles: { $map: [{ $call: 'arr' }, { $truncate: [{ $item: 'title' }, 20] }] },
			},
			{ ...baseCtx, calls: { arr: fiveHundred } },
		) as { count: number; filtered: number; titles: string[] };
		expect(mapped.count).toBe(500);
		expect(mapped.filtered).toBe(250);
		expect(mapped.titles).toHaveLength(500);
	});

	it('allows $item inside data-source $map/$filter loops while still rejecting $item outside loops and $input/$call outside bridge methods', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const a2uiLikeFormat: BuildFormat = {
			name: 'StubUI',
			host: surface.host,
			handles: (b) => Boolean(b && typeof b === 'object' && (b as Build).ui?.protocol === 'stub/1.0'),
			validate: () => [],
			refs: () => ({ capabilities: [], scopes: [], catalog: {} }),
			snapshot: () => ({ texts: [], tables: [], actions: [] }),
			migrate: (b) => b,
			slotPropsUsed: () => [],
		};
		const makeUiBuild = (dataInput: Record<string, unknown>): Build => {
			const b: Build = {
				graft: 1,
				spec: { id: 'ui-loop', hash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' },
				surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'page-bridge', title: 'UI', namespace: 'uiLoop' },
				ui: { protocol: 'stub/1.0', catalogId: 'stub:ui' },
				events: {},
				data: {
					tabs: {
						call: 'tabs.list',
						input: dataInput as Build['data'][string]['input'],
					},
				},
				checks: [],
				refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'test' },
			};
			b.refs = extractRefs(b, surface, a2uiLikeFormat);
			return b;
		};

		// Valid $item inside $map and $filter in a data-source input
		const validLoopBuild = makeUiBuild({
			ids: { $map: [[{ id: 1 }, { id: 2 }], { $item: 'id' }] },
			filtered: { $filter: [[{ id: 1 }, { id: 2 }], { $eq: [{ $item: 'id' }, 1] }] },
		});
		const validRes = await validateBuild(validLoopBuild, surface, { format: a2uiLikeFormat });
		expect(validRes.diagnostics.some((d) => d.code === 'build-bridge-expr-outside-bridge')).toBe(false);

		// $item outside a loop in a data-source input is rejected
		const outsideItemBuild = makeUiBuild({ bad: { $item: 'id' } });
		const outsideRes = await validateBuild(outsideItemBuild, surface, { format: a2uiLikeFormat });
		expect(outsideRes.diagnostics.some((d) => d.code === 'build-bridge-expr-outside-bridge')).toBe(true);

		// $item inside the list argument (index 0) of $map (outside loop body) is rejected
		const listArgItemBuild = makeUiBuild({ bad: { $map: [{ $item: 'id' }, 1] } });
		const listArgRes = await validateBuild(listArgItemBuild, surface, { format: a2uiLikeFormat });
		expect(listArgRes.diagnostics.some((d) => d.code === 'build-bridge-expr-outside-bridge')).toBe(true);

		// $input and $call inside a data-source loop are STILL rejected
		const inputInLoopBuild = makeUiBuild({ bad: { $map: [[{ id: 1 }], { $input: 'x' }] } });
		const inputRes = await validateBuild(inputInLoopBuild, surface, { format: a2uiLikeFormat });
		expect(inputRes.diagnostics.some((d) => d.code === 'build-bridge-expr-outside-bridge')).toBe(true);
	});

	it('exempts only refusals matching invokeRefused method and code in verifyBuild', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build, spec } = await makeValidBridgeBuild(surface);
		const secondCheck = build.checks[1]!;
		build.checks = [
			{
				criterion: 'presence-safe',
				steps: [
					{ invoke: 'presence', input: {} },
					{ invoke: 'presence', input: {} },
				],
				expect: [{ invokeRefused: 'presence', code: 'graft_cooldown' }],
			},
			secondCheck,
		];
		build.refs = extractRefs(build, surface, bridgeFormat);

		// Step 1 fails with unrelated host_unavailable, step 2 hits graft_cooldown -> check MUST FAIL
		let callCount = 0;
		const failingSandbox: Sandbox = {
			reset: async () => {},
			seed: async () => ({ users: { you: ['member'] } }),
			scopes: async () => ({ 'tabs:read': true, 'ai:read': true }),
			slotInstances: async () => [{}],
			call: async () => {
				callCount += 1;
				throw new SandboxCallError('host_unavailable', 'Upstream backend down');
			},
			assert: async () => ({ ok: true, actual: null }),
		};
		const failedReport = await verifyBuild({
			build,
			spec,
			surface,
			sandbox: failingSandbox,
			format: bridgeFormat,
			createCan: () => () => true,
		});
		expect(callCount).toBe(1);
		expect(failedReport.passed).toBe(false);
		expect(failedReport.results[0]?.failures.some((f) => f.includes('Step 1') && f.includes('Upstream backend down'))).toBe(true);

		// Step 1 succeeds and step 2 hits graft_cooldown -> check PASSES
		const passingSandbox: Sandbox = {
			...failingSandbox,
			call: async () => ({ tabs: [{ id: 1, title: 'Ok', url: 'https://x.example', active: true }] }),
		};
		const passedReport = await verifyBuild({
			build,
			spec,
			surface,
			sandbox: passingSandbox,
			format: bridgeFormat,
			createCan: () => () => true,
		});
		expect(passedReport.passed).toBe(true);

		// invokeRefused without a code still matches any refusal of that method
		const noCodeBuild = structuredClone(build);
		noCodeBuild.checks = [
			{
				criterion: 'presence-safe',
				steps: [{ invoke: 'presence', input: {} }],
				expect: [{ invokeRefused: 'presence' }],
			},
			secondCheck,
		];
		const noCodeReport = await verifyBuild({
			build: noCodeBuild,
			spec,
			surface,
			sandbox: failingSandbox,
			format: bridgeFormat,
			createCan: () => () => true,
		});
		expect(noCodeReport.passed).toBe(true);
	});

	it('keeps verifier concurrency slot held until timed-out sandbox call settles, and releases immediately on sync throw', async () => {
		const rawSurface: Surface = {
			...testSurfaceBase,
			capabilities: {
				...testSurfaceBase.capabilities,
				'slow.read': {
					kind: 'read',
					description: 'Slow read',
					scopes: ['tabs:read'],
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
					guards: { maxConcurrency: 1, timeoutMs: 15 },
				},
			},
		};
		const surface: Surface = { ...rawSurface, hash: await hashSurface(rawSurface) };
		const concSpecSource = `---
graft: 1
id: concurrency-test
host: chrome
mount:
  slot: page-bridge
  title: Concurrency test
  namespace: concTest
permissions:
  - tabs:read
---

# Concurrency test

## Acceptance criteria

- Concurrency slot stays occupied after timeout until call settles {#conc}
`;
		const spec = validateSpec(concSpecSource, { surface }).spec!;
		const specHash = await hashSpec(concSpecSource);
		const build: BridgeBuild = {
			graft: 1,
			spec: { id: 'concurrency-test', hash: specHash },
			surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
			mount: { slot: 'page-bridge', title: 'Concurrency test', namespace: 'concTest' },
			ui: {
				protocol: BRIDGE_PROTOCOL,
				catalogId: BRIDGE_CATALOG_ID,
				methods: {
					read: {
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
						calls: [{ as: 'r', call: 'slow.read', input: {} }],
						return: { ok: { $call: 'r.ok' } },
					},
				},
			},
			events: {},
			data: {},
			checks: [
				{
					criterion: 'conc',
					steps: [
						{ invoke: 'read', input: {} },
						{ invoke: 'read', input: {} },
					],
					expect: [
						{ invokeRefused: 'read', code: 'graft_timeout' },
						{ invokeRefused: 'read', code: 'graft_concurrency_limit' },
					],
				},
			],
			refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'test' },
		};
		build.refs = extractRefs(build, surface, bridgeFormat);

		let inFlight = 0;
		let maxConcurrent = 0;
		let totalCalls = 0;
		let releaseFirst!: () => void;
		const slowSandbox: Sandbox = {
			reset: async () => {},
			seed: async () => ({ users: { you: ['member'] } }),
			scopes: async () => ({ 'tabs:read': true }),
			slotInstances: async () => [{}],
			call: () => {
				totalCalls += 1;
				inFlight += 1;
				maxConcurrent = Math.max(maxConcurrent, inFlight);
				return new Promise((resolve) => {
					releaseFirst = () => {
						inFlight -= 1;
						resolve({ ok: true });
					};
				});
			},
			assert: async () => ({ ok: true, actual: null }),
		};

		const report = await verifyBuild({
			build,
			spec,
			surface,
			sandbox: slowSandbox,
			format: bridgeFormat,
			createCan: () => () => true,
		});
		expect(report.passed).toBe(true);
		expect(totalCalls).toBe(1);
		expect(maxConcurrent).toBe(1);
		releaseFirst();

		// Synchronous throw inside sandbox.call releases the slot immediately so step 2 runs
		let syncStep = 0;
		const syncThrowBuild = structuredClone(build);
		syncThrowBuild.checks = [
			{
				criterion: 'conc',
				steps: [
					{ invoke: 'read', input: {} },
					{ invoke: 'read', input: {} },
				],
				expect: [{ invokeRefused: 'read', code: 'host_boom' }, { returned: { ok: true } }],
			},
		];
		const syncSandbox: Sandbox = {
			...slowSandbox,
			call: () => {
				syncStep += 1;
				if (syncStep === 1) {
					throw new SandboxCallError('host_boom', 'Sync failure');
				}
				return Promise.resolve({ ok: true });
			},
		};
		const syncReport = await verifyBuild({
			build: syncThrowBuild,
			spec,
			surface,
			sandbox: syncSandbox,
			format: bridgeFormat,
			createCan: () => () => true,
		});
		expect(syncReport.passed).toBe(true);
		expect(syncStep).toBe(2);
	});

	it('fails closed when anyOf/oneOf has no matching branch and never leaks undeclared properties', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const makeMethodBuild = async (
			outputSchema: Record<string, unknown>,
			returnExpr: BridgeBuild['ui']['methods'][string]['return'] = { $call: 'res' },
		): Promise<BridgeBuild> => {
			const localSpecSource = `---
graft: 1
id: fail-closed-test
host: chrome
mount:
  slot: page-bridge
  title: Fail closed test
  namespace: failClosed
permissions:
  - tabs:read
---

# Fail closed test

## Acceptance criteria

- Fails closed on unmatched union branches {#fc}
`;
			const specHash = await hashSpec(localSpecSource);
			const b: BridgeBuild = {
				graft: 1,
				spec: { id: 'fail-closed-test', hash: specHash },
				surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'page-bridge', title: 'Fail closed test', namespace: 'failClosed' },
				ui: {
					protocol: BRIDGE_PROTOCOL,
					catalogId: BRIDGE_CATALOG_ID,
					methods: {
						read: {
							input: { type: 'object', properties: {}, additionalProperties: false },
							output: outputSchema,
							calls: [{ as: 'res', call: 'tabs.list', input: {} }],
							return: returnExpr,
						},
					},
				},
				events: {},
				data: {},
				checks: [{ criterion: 'fc', steps: [{ invoke: 'read', input: {} }], expect: [{ returnedExcludesKeys: ['url'] }] }],
				refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'test' },
			};
			b.refs = extractRefs(b, surface, bridgeFormat);
			return b;
		};

		const secretTab = {
			id: 1,
			title: 'Bank Login',
			url: 'https://bank.example/session?token=SECRET_TOKEN',
			secret: 'TOP_SECRET',
			cookie: 'sess=abc',
			active: true,
		};

		// 1. anyOf with no enclosing sibling keywords and required-only object branch fails closed
		const anyOfNoProps = { anyOf: [{ type: 'object', required: ['title'] }, { type: 'null' }] };
		expect(projectToSchema(anyOfNoProps, secretTab)).toEqual({});
		const anyOfBuild = await makeMethodBuild(anyOfNoProps, { $call: 'res.tabs.0' });
		expect((await validateBuild(anyOfBuild, surface, { format: bridgeFormat })).ok).toBe(true);
		const anyOfErr = await bridgeFormat
			.invoke!(anyOfBuild, 'read', {}, { call: async () => ({ tabs: [secretTab] }), surface, userActivated: true })
			.catch((e: unknown) => e);
		expect(anyOfErr).toBeInstanceOf(BridgeInvokeError);
		expect((anyOfErr as BridgeInvokeError).code).toBe('graft_invalid_output');
		// Legitimate null return matching the second branch still succeeds
		expect(
			await bridgeFormat.invoke!(anyOfBuild, 'read', {}, { call: async () => ({ tabs: [null] }), surface, userActivated: true }),
		).toBeNull();

		// 2. oneOf variant fails closed
		const oneOfNoProps = { oneOf: [{ type: 'object', required: ['title'] }, { type: 'null' }] };
		expect(projectToSchema(oneOfNoProps, secretTab)).toEqual({});
		const oneOfBuild = await makeMethodBuild(oneOfNoProps, { $call: 'res.tabs.0' });
		await expect(
			bridgeFormat.invoke!(oneOfBuild, 'read', {}, { call: async () => ({ tabs: [secretTab] }), surface, userActivated: true }),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });

		// 3. properties + extra undeclared required key fails closed
		const extraReqSchema = {
			anyOf: [{ type: 'object', properties: { title: { type: 'string' } }, required: ['title', 'id'] }, { type: 'null' }],
		};
		expect(projectToSchema(extraReqSchema, secretTab)).toEqual({});
		const extraReqBuild = await makeMethodBuild(extraReqSchema, { $call: 'res.tabs.0' });
		await expect(
			bridgeFormat.invoke!(extraReqBuild, 'read', {}, { call: async () => ({ tabs: [secretTab] }), surface, userActivated: true }),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });

		// 4. Nested inside closed parent array items fails closed
		const nestedArraySchema = {
			type: 'object',
			properties: {
				items: {
					type: 'array',
					items: {
						anyOf: [{ type: 'object', properties: { title: { type: 'string' } }, required: ['title', 'id'] }, { type: 'null' }],
					},
				},
			},
			required: ['items'],
			additionalProperties: false,
		};
		expect(projectToSchema(nestedArraySchema, { items: [secretTab] })).toEqual({ items: [{}] });
		const nestedArrayBuild = await makeMethodBuild(nestedArraySchema, { items: { $call: 'res.tabs' } });
		expect((await validateBuild(nestedArrayBuild, surface, { format: bridgeFormat })).ok).toBe(true);
		await expect(
			bridgeFormat.invoke!(nestedArrayBuild, 'read', {}, { call: async () => ({ tabs: [secretTab] }), surface, userActivated: true }),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });

		// 5. $defs + $ref inside closed parent fails closed instead of leaking undeclared fields
		const defsRefSchema = {
			$defs: {
				Tab: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
			},
			type: 'object',
			additionalProperties: false,
			properties: {
				tab: { anyOf: [{ $ref: '#/$defs/Tab' }, { type: 'null' }] },
			},
		};
		expect(projectToSchema(defsRefSchema, { tab: secretTab })).toEqual({ tab: {} });
		const defsRefBuild = await makeMethodBuild(defsRefSchema, { tab: { $call: 'res.tabs.0' } });
		await expect(
			bridgeFormat.invoke!(defsRefBuild, 'read', {}, { call: async () => ({ tabs: [secretTab] }), surface, userActivated: true }),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });

		// 6. Direct projectToSchema never leaks on unmatched object or array unions
		const disjointUnion = {
			anyOf: [
				{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
				{ type: 'object', properties: { b: { type: 'number' } }, required: ['b'] },
			],
		};
		expect(projectToSchema(disjointUnion, { secret: 'TOP_SECRET', url: 'https://private' })).toEqual({});
		expect(projectToSchema(disjointUnion, [{ secret: 'TOP_SECRET' }])).toEqual([]);

		// 7. Cyclic in-memory anyOf schemas fail closed rapidly without hanging, while recursive property schemas still project
		const cyclicSelf: Record<string, unknown> = { type: 'object', properties: { a: { type: 'string' } } };
		cyclicSelf.anyOf = [cyclicSelf];
		const cyclicA: Record<string, unknown> = { type: 'object', properties: { a: { type: 'string' } } };
		const cyclicB: Record<string, unknown> = { type: 'object', properties: { a: { type: 'string' } } };
		cyclicA.anyOf = [cyclicB];
		cyclicB.anyOf = [cyclicA];
		const tCycleStart = performance.now();
		expect(projectToSchema(cyclicSelf, { a: 'ok', secret: 'drop' })).toEqual({});
		expect(projectToSchema(cyclicA, { a: 'ok', secret: 'drop' })).toEqual({});
		expect(performance.now() - tCycleStart).toBeLessThan(100);

		const recursiveNode: Record<string, unknown> = {
			type: 'object',
			properties: { name: { type: 'string' } },
			required: ['name'],
		};
		(recursiveNode.properties as Record<string, unknown>).child = recursiveNode;
		expect(projectToSchema(recursiveNode, { name: 'root', secret: 'drop', child: { name: 'leaf', url: 'private' } })).toEqual({
			name: 'root',
			child: { name: 'leaf' },
		});
	});

	it('charges EvalBudget inside $eq and $omit against DAG amplification while preserving JSON equality semantics', async () => {
		// 1. Key-order-independent JSON equality semantics (objects, nested arrays, undefined props, null, -0, NaN)
		expect(
			evaluate(
				{ $eq: [{ a: 1, b: { y: 2, x: [1, 2] } }, { b: { x: [1, 2], y: 2 }, a: 1 }] },
				baseCtx,
			),
		).toBe(true);
		expect(evaluate({ $eq: [{ $input: 'missing' }, null] }, baseCtx)).toBe(true);
		expect(evaluate({ $eq: [{ $input: 'objWithUndef' }, { a: 1 }] }, { ...baseCtx, input: { objWithUndef: { a: 1, b: undefined } } })).toBe(true);
		expect(evaluate({ $eq: [{ $input: 'objWithUndef' }, { a: 1, b: null }] }, { ...baseCtx, input: { objWithUndef: { a: 1, b: undefined } } })).toBe(false);
		expect(evaluate({ $eq: [{ $input: 'arrWithUndef' }, [1, null]] }, { ...baseCtx, input: { arrWithUndef: [1, undefined] } })).toBe(true);
		expect(evaluate({ $eq: [0, -0] }, baseCtx)).toBe(true);
		expect(evaluate({ $eq: [{ $input: 'nanVal' }, null] }, { ...baseCtx, input: { nanVal: Number.NaN } })).toBe(true);
		expect(evaluate({ $eq: [[], {}] }, baseCtx)).toBe(false);
		expect(evaluate({ $eq: [{ a: 1 }, { a: 1, b: 2 }] }, baseCtx)).toBe(false);

		// 2. Shared-reference DAG compared to null (or to itself) finishes instantaneously (< 200ms)
		const fourHundred = Array.from({ length: 400 }, (_, i) => ({
			k0: i,
			k1: i,
			k2: i,
			k3: i,
			k4: i,
			k5: i,
			k6: i,
			k7: i,
			k8: i,
			k9: i,
			k10: i,
			k11: i,
			k12: i,
			k13: i,
			k14: i,
		}));
		const dagNullExpr = {
			$map: [
				[1, 2, 3, 4, 5, 6],
				{ $eq: [{ $map: [{ $input: '' }, { $input: '' }] }, null] },
			],
		};
		const tNullStart = performance.now();
		expect(evaluate(dagNullExpr, { ...baseCtx, input: fourHundred })).toEqual([false, false, false, false, false, false]);
		expect(performance.now() - tNullStart).toBeLessThan(200);

		// Same expression via invokeBridge with zero capabilities finishes rapidly
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);
		build.ui.methods.dagNull = {
			input: { type: 'array', items: { type: 'object', additionalProperties: true } },
			output: { type: 'array', items: { type: 'boolean' } },
			calls: [],
			return: dagNullExpr,
		};
		const tInvokeNull = performance.now();
		const nullFlags = await bridgeFormat.invoke!(build, 'dagNull', fourHundred, { call: async () => null, surface, userActivated: false });
		expect(nullFlags).toEqual([false, false, false, false, false, false]);
		expect(performance.now() - tInvokeNull).toBeLessThan(200);

		// Identical shared-reference DAG compared to itself completes instantaneously (< 200ms)
		const tSelfStart = performance.now();
		expect(
			evaluate(
				{
					$eq: [
						{ $map: [{ $input: '' }, { $input: '' }] },
						{ $map: [{ $input: '' }, { $input: '' }] },
					],
				},
				{ ...baseCtx, input: fourHundred },
			),
		).toBe(true);
		expect(performance.now() - tSelfStart).toBeLessThan(200);

		// 3. Two distinct structurally-identical $map-amplified DAGs trip MAX_EVAL_STEPS (RangeError) within milliseconds
		// Build two non-identical 2-level DAGs in ~500 steps each via 120 refs to distinct 120-element arrays of objects
		const listA = Array.from({ length: 120 }, (_, i) => ({ v: i }));
		const listB = Array.from({ length: 120 }, (_, i) => ({ v: i }));
		const twoDistinctDagsExpr = {
			$eq: [
				{ $map: [{ $input: 'a' }, { $input: 'a' }] },
				{ $map: [{ $input: 'b' }, { $input: 'b' }] },
			],
		};
		const tDistinctStart = performance.now();
		expect(() => evaluate(twoDistinctDagsExpr, { ...baseCtx, input: { a: listA, b: listB } })).toThrow(RangeError);
		expect(performance.now() - tDistinctStart).toBeLessThan(200);

		build.ui.methods.dagDistinct = {
			input: { type: 'object', additionalProperties: true },
			output: { type: 'boolean' },
			calls: [],
			return: twoDistinctDagsExpr,
		};
		const tInvokeDistinct = performance.now();
		await expect(
			bridgeFormat.invoke!(build, 'dagDistinct', { a: listA, b: listB }, { call: async () => null, surface, userActivated: false }),
		).rejects.toThrow(RangeError);
		expect(performance.now() - tInvokeDistinct).toBeLessThan(200);

		// 4. Direct $eq on distinct cyclic JS objects hits depth cap with RangeError rapidly
		const cycA: Record<string, unknown> = {};
		cycA.self = cycA;
		const cycB: Record<string, unknown> = {};
		cycB.self = cycB;
		const tCycEq = performance.now();
		expect(() => evaluate({ $eq: [{ $input: 'a' }, { $input: 'b' }] }, { ...baseCtx, input: { a: cycA, b: cycB } })).toThrow(RangeError);
		expect(performance.now() - tCycEq).toBeLessThan(50);

		// 5. $omit DAG key-copy amplification (500 refs to a 100-key object = 50,000 keys) trips EvalBudget rapidly
		const wideObj: Record<string, number> = {};
		for (let i = 0; i < 100; i++) {
			wideObj[`k${i}`] = i;
		}
		const fiveHundred = Array.from({ length: MAX_EVAL_ARRAY_LENGTH }, (_, i) => i);
		const tOmitStart = performance.now();
		expect(() =>
			evaluate(
				{ $omit: [{ $map: [{ $input: 'idx' }, { $input: 'wide' }] }, ['none']] },
				{ ...baseCtx, input: { idx: fiveHundred, wide: wideObj } },
			),
		).toThrow(RangeError);
		expect(performance.now() - tOmitStart).toBeLessThan(100);
	});

	it('checks sibling allOf constraints before early-accepting an anyOf/oneOf branch during output projection', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const makeAllOfBuild = async (outputSchema: Record<string, unknown>): Promise<BridgeBuild> => {
			const localSpecSource = `---
graft: 1
id: allof-branch-test
host: chrome
mount:
  slot: page-bridge
  title: allOf branch test
  namespace: allOfBranch
permissions:
  - tabs:read
---

# allOf branch test

## Acceptance criteria

- Selects branch matching sibling allOf constraints {#allof}
`;
			const specHash = await hashSpec(localSpecSource);
			const b: BridgeBuild = {
				graft: 1,
				spec: { id: 'allof-branch-test', hash: specHash },
				surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'page-bridge', title: 'allOf branch test', namespace: 'allOfBranch' },
				ui: {
					protocol: BRIDGE_PROTOCOL,
					catalogId: BRIDGE_CATALOG_ID,
					methods: {
						run: {
							input: { type: 'object', properties: {}, additionalProperties: false },
							output: outputSchema,
							calls: [{ as: 'res', call: 'tabs.list', input: {} }],
							return: { $call: 'res' },
						},
					},
				},
				events: {},
				data: {},
				checks: [{ criterion: 'allof', steps: [{ invoke: 'run', input: {} }], expect: [{ returnedExcludesKeys: ['secret'] }] }],
				refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'test' },
			};
			b.refs = extractRefs(b, surface, bridgeFormat);
			return b;
		};

		// 1. allOf combining anyOf + sibling required: ['y'] selects branch 1 and strips secret
		const allOfAnyOfSchema = {
			allOf: [
				{
					anyOf: [
						{ type: 'object', properties: { x: { type: 'string' } } },
						{ type: 'object', properties: { y: { type: 'string' } } },
					],
				},
				{ type: 'object', required: ['y'] },
			],
		};
		expect(projectToSchema(allOfAnyOfSchema, { y: 'hello', secret: 'leak' })).toEqual({ y: 'hello' });
		const allOfAnyOfBuild = await makeAllOfBuild(allOfAnyOfSchema);
		expect((await validateBuild(allOfAnyOfBuild, surface, { format: bridgeFormat })).ok).toBe(true);
		expect(
			await bridgeFormat.invoke!(allOfAnyOfBuild, 'run', {}, { call: async () => ({ y: 'hello', secret: 'leak' }), surface, userActivated: true }),
		).toEqual({ y: 'hello' });

		// 2. allOf combining oneOf + sibling required: ['y'] selects branch 1 and strips secret
		const allOfOneOfSchema = {
			allOf: [
				{
					oneOf: [
						{ type: 'object', properties: { x: { type: 'string' } }, additionalProperties: false },
						{ type: 'object', properties: { y: { type: 'string' } }, additionalProperties: false },
					],
				},
				{ type: 'object', required: ['y'] },
			],
		};
		expect(projectToSchema(allOfOneOfSchema, { y: 'hello', secret: 'leak' })).toEqual({ y: 'hello' });
		const allOfOneOfBuild = await makeAllOfBuild(allOfOneOfSchema);
		expect(
			await bridgeFormat.invoke!(allOfOneOfBuild, 'run', {}, { call: async () => ({ y: 'hello', secret: 'leak' }), surface, userActivated: true }),
		).toEqual({ y: 'hello' });

		// 3. allOf + anyOf + outer unevaluatedProperties: false selects branch 1 and passes invokeBridge
		const allOfUnevalSchema = {
			...allOfAnyOfSchema,
			unevaluatedProperties: false,
		};
		expect(projectToSchema(allOfUnevalSchema, { y: 'hello', secret: 'leak' })).toEqual({ y: 'hello' });
		const allOfUnevalBuild = await makeAllOfBuild(allOfUnevalSchema);
		expect(
			await bridgeFormat.invoke!(allOfUnevalBuild, 'run', {}, { call: async () => ({ y: 'hello', secret: 'leak' }), surface, userActivated: true }),
		).toEqual({ y: 'hello' });

		// 4. Multiple anyOf siblings under allOf with combined required constraint
		const multiAnyOfSchema = {
			allOf: [
				{
					anyOf: [
						{ type: 'object', properties: { x: { type: 'string' } } },
						{ type: 'object', properties: { y: { type: 'string' } } },
					],
				},
				{
					anyOf: [
						{ type: 'object', properties: { z: { type: 'string' } } },
						{ type: 'object', properties: { w: { type: 'string' } } },
					],
				},
				{ type: 'object', required: ['y', 'w'] },
			],
		};
		expect(projectToSchema(multiAnyOfSchema, { y: 'hello', w: 'world', secret: 'leak' })).toEqual({ y: 'hello', w: 'world' });
		const multiAnyOfBuild = await makeAllOfBuild(multiAnyOfSchema);
		expect(
			await bridgeFormat.invoke!(
				multiAnyOfBuild,
				'run',
				{},
				{ call: async () => ({ y: 'hello', w: 'world', secret: 'leak' }), surface, userActivated: true },
			),
		).toEqual({ y: 'hello', w: 'world' });
	});

	it('bounds and budget-charges $truncate, $omit, $pick, $bucket, long path lookups, and long-string comparisons while passing 500-item pipelines', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);

		// 1. $truncate Unicode code-point edge cases (surrogate pairs, exact emoji length, max 0, lone surrogate)
		expect(evaluate({ $truncate: ['Gamma 🚀🌍✨', 8] }, baseCtx)).toBe('Gamma 🚀🌍');
		expect(evaluate({ $truncate: ['🚀🌍✨', 3] }, baseCtx)).toBe('🚀🌍✨');
		expect(evaluate({ $truncate: ['🚀🌍✨', 2] }, baseCtx)).toBe('🚀🌍');
		expect(evaluate({ $truncate: ['hello', 0] }, baseCtx)).toBe('');
		expect(evaluate({ $truncate: ['\uD800abc', 2] }, baseCtx)).toBe('\uD800a');

		// 2. $truncate with 200 KB string and max = 5 inside 48x48 nested $map completes rapidly (< 100ms)
		const arr48 = Array.from({ length: 48 }, (_, i) => i);
		const text200k = 'a'.repeat(200_000);
		const truncSmallExpr: Value = {
			$eq: [
				{
					$map: [
						{ $input: 'a' },
						{ $map: [{ $input: 'a' }, { $truncate: [{ $input: 's' }, 5] }] },
					],
				},
				null,
			],
		};
		const tTruncSmall = performance.now();
		expect(evaluate(truncSmallExpr, { ...baseCtx, input: { a: arr48, s: text200k } })).toBe(false);
		expect(performance.now() - tTruncSmall).toBeLessThan(100);

		build.ui.methods.truncSmall = {
			input: {
				type: 'object',
				properties: { a: { type: 'array', items: { type: 'integer' } }, s: { type: 'string' } },
				required: ['a', 's'],
				additionalProperties: false,
			},
			output: { type: 'boolean' },
			calls: [],
			return: truncSmallExpr,
		};
		const tInvokeTruncSmall = performance.now();
		expect(
			await bridgeFormat.invoke!(build, 'truncSmall', { a: arr48, s: text200k }, { call: async () => null, surface, userActivated: false }),
		).toBe(false);
		expect(performance.now() - tInvokeTruncSmall).toBeLessThan(100);

		// 3. Large-max $truncate inside loop trips EvalBudget (RangeError) in < 50ms
		const truncLargeExpr: Value = {
			$map: [
				[0, 1, 2, 3, 4, 5],
				{ $truncate: [{ $input: 's' }, 199_999] },
			],
		};
		const tTruncLarge = performance.now();
		expect(() => evaluate(truncLargeExpr, { ...baseCtx, input: { s: text200k } })).toThrow(RangeError);
		expect(performance.now() - tTruncLarge).toBeLessThan(250);

		// 4. 15k-key $omit on null (and empty {}) trips EvalBudget in < 50ms
		const arr45 = Array.from({ length: 45 }, (_, i) => i);
		const keys15k = Array.from({ length: 15_000 }, (_, i) => `k${i}`);
		const omitNullExpr: Value = {
			$eq: [
				{ $map: [arr45, { $map: [arr45, { $omit: [null, keys15k] }] }] },
				null,
			],
		};
		const tOmitNull = performance.now();
		expect(() => evaluate(omitNullExpr, baseCtx)).toThrow(RangeError);
		expect(performance.now() - tOmitNull).toBeLessThan(50);

		build.ui.methods.omitDos = {
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: { type: 'boolean' },
			calls: [],
			return: omitNullExpr,
		};
		const tInvokeOmit = performance.now();
		await expect(
			bridgeFormat.invoke!(build, 'omitDos', {}, { call: async () => null, surface, userActivated: false }),
		).rejects.toThrow(RangeError);
		expect(performance.now() - tInvokeOmit).toBeLessThan(50);

		// 5. 15k-key $pick on null, [], and [null] all trip EvalBudget in < 50ms
		const tPickNull = performance.now();
		expect(() => evaluate({ $pick: [null, keys15k] }, baseCtx)).toThrow(RangeError);
		expect(() => evaluate({ $pick: [[], keys15k] }, baseCtx)).toThrow(RangeError);
		expect(() => evaluate({ $pick: [[null], keys15k] }, baseCtx)).toThrow(RangeError);
		expect(performance.now() - tPickNull).toBeLessThan(50);

		// 6. 25k-threshold $bucket (and mismatched 25k-label $bucket) trips EvalBudget in < 50ms
		const thresholds25k = Array.from({ length: 25_000 }, (_, i) => i + 1);
		const labels25k = Array.from({ length: 25_001 }, (_, i) => `b${i}`);
		const tBucket = performance.now();
		expect(() =>
			evaluate({ $map: [arr45, { $map: [arr45, { $bucket: [25_000, thresholds25k, labels25k] }] }] }, baseCtx),
		).toThrow(RangeError);
		expect(() => evaluate({ $bucket: [1, [1], labels25k] }, baseCtx)).toThrow(RangeError);
		expect(performance.now() - tBucket).toBeLessThan(50);

		// 7. 20 KB dotted path lookup and long-string $eq/$gt/$daysSince inside nested $map trip EvalBudget in < 50ms
		const longPath = 'a.'.repeat(10_000) + 'z';
		const tPath = performance.now();
		expect(() => evaluate({ $map: [arr45, { $map: [arr45, { $input: longPath }] }] }, baseCtx)).toThrow(RangeError);
		expect(performance.now() - tPath).toBeLessThan(50);

		const s200kA = 'x'.repeat(200_000);
		const s200kB = 'x'.repeat(200_000);
		const tStrOps = performance.now();
		expect(() =>
			evaluate({ $map: [arr45, { $eq: [{ $input: 'a' }, { $input: 'b' }] }] }, { ...baseCtx, input: { a: s200kA, b: s200kB } }),
		).toThrow(RangeError);
		expect(() =>
			evaluate({ $map: [arr45, { $gt: [{ $input: 'a' }, { $input: 'b' }] }] }, { ...baseCtx, input: { a: s200kA, b: s200kB } }),
		).toThrow(RangeError);
		expect(() =>
			evaluate({ $map: [arr45, { $daysSince: { $input: 'a' } }] }, { ...baseCtx, input: { a: s200kA } }),
		).toThrow(RangeError);
		expect(performance.now() - tStrOps).toBeLessThan(50);

		// 8. Legitimate 500-item $filter + $map + $pick + $truncate pipeline still passes cleanly
		const items500 = Array.from({ length: MAX_EVAL_ARRAY_LENGTH }, (_, i) => ({
			id: i,
			active: i % 2 === 0,
			title: `Legitimate tab title number ${i} with enough characters to trigger truncation past eighty code points cleanly`,
			url: `https://private.example/${i}`,
		}));
		const picked500 = evaluate(
			{
				$map: [
					{
						$pick: [
							{ $filter: [{ $call: 'items' }, { $eq: [{ $item: 'active' }, true] }] },
							['id', 'title'],
						],
					},
					{ id: { $item: 'id' }, title: { $truncate: [{ $item: 'title' }, 80] } },
				],
			},
			{ ...baseCtx, calls: { items: items500 } },
		) as Array<{ id: number; title: string }>;
		expect(picked500).toHaveLength(250);
		expect(picked500[0]!.title).toHaveLength(80);
		expect(Object.hasOwn(picked500[0]!, 'url')).toBe(false);

		const all500Mapped = evaluate(
			{
				$map: [
					{ $pick: [{ $call: 'items' }, ['id', 'title']] },
					{ $truncate: [{ $item: 'title' }, 80] },
				],
			},
			{ ...baseCtx, calls: { items: items500 } },
		) as string[];
		expect(all500Mapped).toHaveLength(500);
		expect(all500Mapped[0]).toHaveLength(80);
	});

	it('fails closed in direct projectToSchema on 2-match oneOf, prefixItems + items:false overflow, and cyclic allOf+anyOf schemas', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);

		// 1. Invalid 2-match oneOf (N1.2b) fails closed with {} and zero secret/cookie leakage in both projectToSchema and invokeBridge
		const overlappingOneOf = {
			oneOf: [
				{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: true },
				{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
			],
		};
		const secretPayload = { a: 'hi', secret: 'TOP_SECRET', cookie: 'sess=1' };
		expect(projectToSchema(overlappingOneOf, secretPayload)).toEqual({});

		const overlappingOneOfDistinct = {
			oneOf: [
				{ type: 'object', properties: { a: { type: 'string' }, x: { type: 'string' } }, required: ['a'], additionalProperties: true },
				{ type: 'object', properties: { a: { type: 'string' }, y: { type: 'string' } }, required: ['a'] },
			],
		};
		expect(projectToSchema(overlappingOneOfDistinct, { a: 'hi', x: '1', secret: 'TOP_SECRET' })).toEqual({});

		build.ui.methods.badOneOf = {
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: overlappingOneOf,
			calls: [{ as: 'res', call: 'tabs.list', input: {} }],
			return: { $call: 'res' },
		};
		await expect(
			bridgeFormat.invoke!(build, 'badOneOf', {}, { call: async () => secretPayload, surface, userActivated: true }),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });

		// 2. prefixItems + items: false (N1.6) projects valid tuple length and fails closed on extra elements
		const strictTupleSchema = {
			type: 'array',
			prefixItems: [{ type: 'object', properties: { a: { type: 'string' } } }],
			items: false,
		};
		expect(projectToSchema(strictTupleSchema, [{ a: 'ok', secret: '1' }])).toEqual([{ a: 'ok' }]);
		expect(projectToSchema(strictTupleSchema, [{ a: 'ok', secret: '1' }, { secret: '2' }])).toEqual([]);

		const strictTupleUnevalSchema = {
			type: 'array',
			prefixItems: [{ type: 'object', properties: { a: { type: 'string' } } }],
			unevaluatedItems: false,
		};
		expect(projectToSchema(strictTupleUnevalSchema, [{ a: 'ok', secret: '1' }])).toEqual([{ a: 'ok' }]);
		expect(projectToSchema(strictTupleUnevalSchema, [{ a: 'ok', secret: '1' }, { secret: '2' }])).toEqual([]);

		build.ui.methods.strictTuple = {
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: strictTupleSchema,
			calls: [{ as: 'res', call: 'tabs.list', input: {} }],
			return: { $call: 'res' },
		};
		expect(
			await bridgeFormat.invoke!(build, 'strictTuple', {}, { call: async () => [{ a: 'ok', secret: '1' }], surface, userActivated: true }),
		).toEqual([{ a: 'ok' }]);
		await expect(
			bridgeFormat.invoke!(
				build,
				'strictTuple',
				{},
				{ call: async () => [{ a: 'ok', secret: '1' }, { secret: '2' }], surface, userActivated: true },
			),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });

		// 3. Cyclic in-memory allOf + anyOf on the same object (N1.5c) fails closed with {} in < 50ms
		const cyclicAllOfAnyOf: Record<string, unknown> = {
			allOf: [{ type: 'object', properties: { a: { type: 'string' } } }],
		};
		cyclicAllOfAnyOf.anyOf = [cyclicAllOfAnyOf];
		const tCycle = performance.now();
		expect(projectToSchema(cyclicAllOfAnyOf, { a: 'ok', secret: 'drop' })).toEqual({});
		expect(performance.now() - tCycle).toBeLessThan(50);

		// 4. Multi-anyOf + allOf + unevaluatedProperties: false projects matching inputs and fails closed when unsatisfied
		const multiAnyOfUnevalSchema = {
			allOf: [
				{
					anyOf: [
						{ type: 'object', properties: { x: { type: 'string' } } },
						{ type: 'object', properties: { y: { type: 'string' } } },
					],
				},
				{
					anyOf: [
						{ type: 'object', properties: { z: { type: 'string' } } },
						{ type: 'object', properties: { w: { type: 'string' } } },
					],
				},
				{ type: 'object', required: ['y', 'w'] },
			],
			unevaluatedProperties: false,
		};
		expect(projectToSchema(multiAnyOfUnevalSchema, { y: 'hello', w: 'world', secret: 'leak' })).toEqual({ y: 'hello', w: 'world' });
		expect(projectToSchema(multiAnyOfUnevalSchema, { x: 'only-x', secret: 'leak' })).toEqual({});
	});

	it('memoizes stripped allOf/anyOf/oneOf schemas so 500-item projection hits compileSchema WeakMap cache', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);
		const largeExamples = [Array.from({ length: 10_000 }, (_, i) => ({ a: i, b: 'x' }))];
		const items500 = Array.from({ length: 500 }, () => ({ k: 'v1', secret: 'drop' }));
		const expected500 = Array.from({ length: 500 }, () => ({ k: 'v1' }));
		const zeros500 = Array.from({ length: 500 }, () => 0);

		const allOfAnyOfOutput = {
			type: 'array',
			items: {
				allOf: [{ type: 'object' }],
				anyOf: [
					{ type: 'object', properties: { k: { const: 'v0' } }, required: ['k'] },
					{ type: 'object', properties: { k: { const: 'v1' } }, required: ['k'] },
				],
				examples: largeExamples,
			},
		};
		const anyOfOneOfOutput = {
			type: 'array',
			items: {
				anyOf: [
					{ type: 'object', properties: { k: { const: 'v1' } }, required: ['k'] },
					{ type: 'object', properties: { k: { const: 'v0' } }, required: ['k'] },
				],
				oneOf: [{ type: 'object', properties: { k: { type: 'string' } }, required: ['k'] }],
				examples: largeExamples,
			},
		};

		const tDirectAllOf = performance.now();
		expect(projectToSchema(allOfAnyOfOutput, items500)).toEqual(expected500);
		expect(performance.now() - tDirectAllOf).toBeLessThan(1500);

		build.ui.methods.allOfAnyOfPerf = {
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: allOfAnyOfOutput,
			calls: [],
			return: { $map: [zeros500, { k: 'v1', secret: 'drop' }] },
		};
		const tInvokeAllOf = performance.now();
		expect(
			await bridgeFormat.invoke!(build, 'allOfAnyOfPerf', {}, { call: async () => null, surface, userActivated: false }),
		).toEqual(expected500);
		expect(performance.now() - tInvokeAllOf).toBeLessThan(1500);

		const tDirectSibling = performance.now();
		expect(projectToSchema(anyOfOneOfOutput, items500)).toEqual(expected500);
		expect(performance.now() - tDirectSibling).toBeLessThan(1500);

		build.ui.methods.anyOfOneOfPerf = {
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: anyOfOneOfOutput,
			calls: [],
			return: { $map: [zeros500, { k: 'v1', secret: 'drop' }] },
		};
		const tInvokeSibling = performance.now();
		expect(
			await bridgeFormat.invoke!(build, 'anyOfOneOfPerf', {}, { call: async () => null, surface, userActivated: false }),
		).toEqual(expected500);
		expect(performance.now() - tInvokeSibling).toBeLessThan(1500);

		// Cyclic allOf + oneOf, wrapper clone sharing branches array, and mutual cycle remain fail-closed
		const cyclicAllOfOneOf: Record<string, unknown> = { allOf: [{ type: 'object', properties: { a: { type: 'string' } } }] };
		cyclicAllOfOneOf.oneOf = [cyclicAllOfOneOf];
		expect(projectToSchema(cyclicAllOfOneOf, { a: 'ok', secret: 'drop' })).toEqual({});

		const wrapperClone = { ...cyclicAllOfOneOf };
		expect(projectToSchema(wrapperClone, { a: 'ok', secret: 'drop' })).toEqual({});

		const mutualA: Record<string, unknown> = {};
		const mutualB: Record<string, unknown> = { anyOf: [mutualA] };
		mutualA.allOf = [mutualB];
		expect(projectToSchema(mutualA, { a: 'ok', secret: 'drop' })).toEqual({});
	});

	it('restricts ownerFallback to nested combinator recursion so nested allOf fails closed in projectToSchema and invokeBridge', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);

		// A1a: nested properties.x with oneOf (additionalProperties: true) + sibling required: ['b']
		const nestedPropReqSchema = {
			type: 'object',
			allOf: [
				{
					properties: {
						x: {
							oneOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: true }],
						},
					},
				},
				{ properties: { x: { type: 'object', required: ['b'] } } },
			],
		};
		const invalidPropPayload = { x: { a: 'hi', secret: 'TOP_SECRET', cookie: 'sess=1' } };
		expect(projectToSchema(nestedPropReqSchema, invalidPropPayload)).toEqual({ x: {} });
		expect(projectToSchema(nestedPropReqSchema, { x: { a: 'hi', b: 'ok', extra: 1 } })).toEqual({ x: { a: 'hi', b: 'ok', extra: 1 } });

		// A1c: nested properties.x where oneOf declares secret + sibling additionalProperties: false
		const nestedPropClosedSchema = {
			type: 'object',
			allOf: [
				{
					properties: {
						x: {
							oneOf: [{ type: 'object', properties: { a: { type: 'string' }, secret: { type: 'string' } }, required: ['a'] }],
						},
					},
				},
				{ properties: { x: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false } } },
			],
		};
		expect(projectToSchema(nestedPropClosedSchema, { x: { a: 'hi', secret: 'TOP_SECRET' } })).toEqual({ x: {} });

		// A1e: nested array items anyOf (additionalProperties: true) + sibling type: 'string'
		const nestedItemsSchema = {
			type: 'array',
			allOf: [
				{
					items: {
						anyOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: true }],
					},
				},
				{ items: { type: 'string' } },
			],
		};
		expect(projectToSchema(nestedItemsSchema, [{ a: 'hi', secret: 'TOP_SECRET' }])).toEqual([{}]);

		// A1f: nested additionalProperties anyOf (additionalProperties: true) + sibling required: ['neverPresent']
		const nestedAdditionalSchema = {
			type: 'object',
			allOf: [
				{
					additionalProperties: {
						anyOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: true }],
					},
				},
				{ additionalProperties: { type: 'object', required: ['neverPresent'] } },
			],
		};
		expect(projectToSchema(nestedAdditionalSchema, { k: { a: 'hi', secret: 'TOP_SECRET' } })).toEqual({ k: {} });

		// Nested array-valued allOf combinator failure fails closed with []
		const nestedArrayPropSchema = {
			type: 'object',
			allOf: [
				{ properties: { tags: { oneOf: [{ type: 'array', items: { type: 'string' } }] } } },
				{ properties: { tags: { type: 'array', minItems: 5 } } },
			],
		};
		expect(projectToSchema(nestedArrayPropSchema, { tags: ['secret'] })).toEqual({ tags: [] });

		const invalidCases: Array<{ name: string; schema: Record<string, unknown>; payload: unknown }> = [
			{ name: 'a1a', schema: nestedPropReqSchema, payload: invalidPropPayload },
			{ name: 'a1c', schema: nestedPropClosedSchema, payload: { x: { a: 'hi', secret: 'TOP_SECRET' } } },
			{ name: 'a1e', schema: nestedItemsSchema, payload: [{ a: 'hi', secret: 'TOP_SECRET' }] },
			{ name: 'a1f', schema: nestedAdditionalSchema, payload: { k: { a: 'hi', secret: 'TOP_SECRET' } } },
			{ name: 'nestedArr', schema: nestedArrayPropSchema, payload: { tags: ['secret'] } },
		];
		for (const { name, schema, payload } of invalidCases) {
			build.ui.methods[name] = {
				input: { type: 'object', properties: {}, additionalProperties: false },
				output: schema,
				calls: [{ as: 'res', call: 'tabs.list', input: {} }],
				return: { $call: 'res' },
			};
			await expect(
				bridgeFormat.invoke!(build, name, {}, { call: async () => payload, surface, userActivated: true }),
			).rejects.toMatchObject({ code: 'graft_invalid_output' });
		}

		// Valid nested multi-anyOf + allOf + unevaluatedProperties: false still succeeds
		const nestedMultiAnyOfUneval = {
			type: 'object',
			properties: {
				nested: {
					allOf: [
						{
							anyOf: [
								{ type: 'object', properties: { x: { type: 'string' } } },
								{ type: 'object', properties: { y: { type: 'string' } } },
							],
						},
						{
							anyOf: [
								{ type: 'object', properties: { z: { type: 'string' } } },
								{ type: 'object', properties: { w: { type: 'string' } } },
							],
						},
						{ type: 'object', required: ['y', 'w'] },
					],
					unevaluatedProperties: false,
				},
			},
			required: ['nested'],
		};
		expect(projectToSchema(nestedMultiAnyOfUneval, { nested: { y: 'hello', w: 'world', secret: 'leak' } })).toEqual({
			nested: { y: 'hello', w: 'world' },
		});
		expect(projectToSchema(nestedMultiAnyOfUneval, { nested: { x: 'only-x', secret: 'leak' } })).toEqual({ nested: {} });
	});

	it('negative-caches failed compileSchema calls in safeValidateSchema for colliding and invalid $id schemas', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build } = await makeValidBridgeBuild(surface);
		const largeExamples = [Array.from({ length: 10_000 }, (_, i) => ({ a: i, b: 'x' }))];
		const items500 = Array.from({ length: 500 }, () => ({ k: 'v1', secret: 'drop' }));
		const expected500 = Array.from({ length: 500 }, () => ({ k: 'v1' }));
		const empty500 = Array.from({ length: 500 }, () => ({}));
		const zeros500 = Array.from({ length: 500 }, () => 0);

		const makeCollidingOutput = () => ({
			type: 'array',
			items: {
				anyOf: [
					{
						$id: 'https://example.com/a/b',
						$defs: {
							a: { $id: 'c' },
							b: { $id: 'https://github.com/c' },
						},
						examples: largeExamples,
					},
					{ type: 'object', properties: { k: { const: 'v1' } }, required: ['k'] },
				],
			},
		});

		const invokeOutput = makeCollidingOutput();
		expect(() => compileSchema(invokeOutput)).not.toThrow();
		expect(() => compileSchema(invokeOutput.items.anyOf[0]!)).toThrow(/Duplicate schema URI/);

		build.ui.methods.idCollisionPerf = {
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: invokeOutput,
			calls: [],
			return: { $map: [zeros500, { k: 'v1', secret: 'drop' }] },
		};

		const tInvokeCold = performance.now();
		expect(
			await bridgeFormat.invoke!(build, 'idCollisionPerf', {}, { call: async () => null, surface, userActivated: false }),
		).toEqual(expected500);
		expect(performance.now() - tInvokeCold).toBeLessThan(1500);

		const tInvokeWarm = performance.now();
		expect(
			await bridgeFormat.invoke!(build, 'idCollisionPerf', {}, { call: async () => null, surface, userActivated: false }),
		).toEqual(expected500);
		expect(performance.now() - tInvokeWarm).toBeLessThan(1500);

		const directOutput = makeCollidingOutput();
		const tDirectCold = performance.now();
		expect(projectToSchema(directOutput, items500)).toEqual(expected500);
		expect(performance.now() - tDirectCold).toBeLessThan(1500);

		const tDirectWarm = performance.now();
		expect(projectToSchema(directOutput, items500)).toEqual(expected500);
		expect(performance.now() - tDirectWarm).toBeLessThan(1500);

		// allOf-wrapped variant where the colliding $id sits on ownerSchema (memoized stripped clone)
		const allOfOwnerColliding = {
			type: 'array',
			items: {
				allOf: [{ type: 'object' }],
				$id: 'https://example.com/a/b',
				$defs: {
					a: { $id: 'c' },
					b: { $id: 'https://github.com/c' },
				},
				anyOf: [{ type: 'object', properties: { k: { const: 'v1' } }, required: ['k'] }],
				examples: largeExamples,
			},
		};
		expect(() => compileSchema(allOfOwnerColliding)).not.toThrow();
		expect(() => compileSchema(allOfOwnerColliding.items)).toThrow(/Duplicate schema URI/);
		const tAllOfCold = performance.now();
		expect(projectToSchema(allOfOwnerColliding, items500)).toEqual(empty500);
		expect(performance.now() - tAllOfCold).toBeLessThan(1500);

		build.ui.methods.idCollisionAllOfOwner = {
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: allOfOwnerColliding,
			calls: [],
			return: { $map: [zeros500, { k: 'v1', secret: 'drop' }] },
		};
		const tAllOfInvoke = performance.now();
		await expect(
			bridgeFormat.invoke!(build, 'idCollisionAllOfOwner', {}, { call: async () => null, surface, userActivated: false }),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });
		expect(performance.now() - tAllOfInvoke).toBeLessThan(1500);

		// Unvalidated schemas with malformed or duplicate $id in direct projectToSchema
		const invalidIdOutput = {
			type: 'array',
			items: {
				anyOf: [
					{ $defs: { a: { $id: 'http://[::1' } }, examples: largeExamples },
					{ type: 'object', properties: { k: { const: 'v1' } }, required: ['k'] },
				],
			},
		};
		expect(() => compileSchema(invalidIdOutput.items)).toThrow();
		expect(() => compileSchema(invalidIdOutput.items.anyOf[0]!)).toThrow();
		const tInvalidId = performance.now();
		expect(projectToSchema(invalidIdOutput, items500)).toEqual(empty500);
		expect(performance.now() - tInvalidId).toBeLessThan(1500);

		const duplicateIdOutput = {
			type: 'array',
			items: {
				anyOf: [
					{
						$defs: {
							a: { $id: 'https://example.com/dup' },
							b: { $id: 'https://example.com/dup' },
						},
						examples: largeExamples,
					},
					{ type: 'object', properties: { k: { const: 'v1' } }, required: ['k'] },
				],
			},
		};
		expect(() => compileSchema(duplicateIdOutput.items)).toThrow(/Duplicate schema URI/);
		expect(() => compileSchema(duplicateIdOutput.items.anyOf[0]!)).toThrow(/Duplicate schema URI/);
		const tDupId = performance.now();
		expect(projectToSchema(duplicateIdOutput, items500)).toEqual(empty500);
		expect(performance.now() - tDupId).toBeLessThan(1500);
	});

	it('applies sibling additionalProperties constraints when allOf declares a property and omits keys forbidden by sibling additionalProperties: false', async () => {
		const surface: Surface = { ...testSurfaceBase, hash: await hashSurface(testSurfaceBase) };
		const { build: baseBuild } = await makeValidBridgeBuild(surface);
		const makeOutputBuild = (outputSchema: JsonSchema): BridgeBuild => {
			const b = structuredClone(baseBuild);
			b.ui.methods = {
				read: {
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: outputSchema,
					calls: [{ as: 'res', call: 'tabs.list', input: {} }],
					return: { $call: 'res' },
				},
			};
			b.refs = extractRefs(b, surface, bridgeFormat);
			return b;
		};

		// 1. Top-level additionalProperties schema must still project `x` declared only inside allOf
		const additionalPlusAllOf: JsonSchema = {
			type: 'object',
			additionalProperties: {
				type: 'object',
				properties: {
					profile: {
						type: 'object',
						properties: { keep: { type: 'string' } },
					},
				},
			},
			allOf: [{ properties: { x: { type: 'object', additionalProperties: true } } }],
		};
		const nestedPayload = { x: { profile: { keep: 'yes', secret: 'TOP_SECRET' } } };
		expect(projectToSchema(additionalPlusAllOf, nestedPayload)).toEqual({ x: { profile: { keep: 'yes' } } });
		const projectedInvoke = await bridgeFormat.invoke!(makeOutputBuild(additionalPlusAllOf), 'read', {}, {
			call: async () => nestedPayload,
			surface,
			userActivated: true,
		});
		expect(projectedInvoke).toEqual({ x: { profile: { keep: 'yes' } } });

		// 2. Sibling additionalProperties: false on a schema not declaring `x` omits `x` (and rejects when required)
		const forbiddenOptional: JsonSchema = {
			type: 'object',
			properties: { ok: { type: 'boolean' } },
			additionalProperties: false,
			allOf: [{ properties: { x: { type: 'string' } } }],
		};
		expect(projectToSchema(forbiddenOptional, { ok: true, x: 'leak' })).toEqual({ ok: true });
		await expect(
			bridgeFormat.invoke!(makeOutputBuild(forbiddenOptional), 'read', {}, {
				call: async () => ({ ok: true, x: 'leak' }),
				surface,
				userActivated: true,
			}),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });

		const forbiddenRequired: JsonSchema = {
			type: 'object',
			additionalProperties: false,
			allOf: [{ properties: { x: { type: 'string' } }, required: ['x'] }],
		};
		expect(projectToSchema(forbiddenRequired, { x: 'leak' })).toEqual({});
		await expect(
			bridgeFormat.invoke!(makeOutputBuild(forbiddenRequired), 'read', {}, {
				call: async () => ({ x: 'leak' }),
				surface,
				userActivated: true,
			}),
		).rejects.toMatchObject({ code: 'graft_invalid_output' });
	});

	it('isolates subsequent verifier checks from pending timed-out sandbox calls and fails closed on hung sandboxes', async () => {
		const rawSurface: Surface = {
			...testSurfaceBase,
			capabilities: {
				...testSurfaceBase.capabilities,
				'state.write': {
					kind: 'write',
					description: 'Slow state write',
					scopes: ['tabs:read'],
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
					guards: { timeoutMs: 15 },
				},
				'state.read': {
					kind: 'read',
					description: 'Read state flag',
					scopes: ['tabs:read'],
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: { type: 'object', properties: { dirty: { type: 'boolean' } }, required: ['dirty'], additionalProperties: false },
				},
			},
		};
		const surface: Surface = { ...rawSurface, hash: await hashSurface(rawSurface) };
		const isoSpecSource = `---
graft: 1
id: isolation-test
host: chrome
mount:
  slot: page-bridge
  title: Isolation test
  namespace: isoTest
permissions:
  - tabs:read
---

# Isolation test

## Acceptance criteria

- Check 1 times out cleanly {#c1}
- Check 2 observes only clean fixture state {#c2}
`;
		const spec = validateSpec(isoSpecSource, { surface }).spec!;
		const specHash = await hashSpec(isoSpecSource);
		const build: BridgeBuild = {
			graft: 1,
			spec: { id: 'isolation-test', hash: specHash },
			surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
			mount: { slot: 'page-bridge', title: 'Isolation test', namespace: 'isoTest' },
			ui: {
				protocol: BRIDGE_PROTOCOL,
				catalogId: BRIDGE_CATALOG_ID,
				methods: {
					writeSlow: {
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
						calls: [{ as: 'w', call: 'state.write', input: {} }],
						return: { ok: { $call: 'w.ok' } },
					},
					readState: {
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { dirty: { type: 'boolean' } }, required: ['dirty'], additionalProperties: false },
						calls: [{ as: 'r', call: 'state.read', input: {} }],
						return: { dirty: { $call: 'r.dirty' } },
					},
				},
			},
			events: {},
			data: {},
			checks: [
				{
					criterion: 'c1',
					steps: [{ invoke: 'writeSlow', input: {} }],
					expect: [{ invokeRefused: 'writeSlow', code: 'graft_timeout' }],
				},
				{
					criterion: 'c2',
					steps: [{ invoke: 'readState', input: {} }],
					expect: [{ returned: { dirty: false } }],
				},
			],
			refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'test' },
		};
		build.refs = extractRefs(build, surface, bridgeFormat);

		// 1. Slow 80ms write settles during grace wait before Check 2 resets/seeds -> Check 2 sees dirty: false
		let dirty = false;
		let resetCount = 0;
		const slowWriteSandbox: Sandbox = {
			reset: async () => {
				resetCount += 1;
				dirty = false;
			},
			seed: async () => ({ users: { you: ['member'] } }),
			scopes: async () => ({ 'tabs:read': true }),
			slotInstances: async () => [{}],
			call: async (_user, capability) => {
				if (capability === 'state.write') {
					await new Promise<void>((resolve) => setTimeout(resolve, 80));
					dirty = true;
					return { ok: true };
				}
				return { dirty };
			},
			assert: async () => ({ ok: true, actual: null }),
		};
		const settledReport = await verifyBuild({
			build,
			spec,
			surface,
			sandbox: slowWriteSandbox,
			format: bridgeFormat,
			createCan: () => () => true,
		});
		expect(settledReport.passed).toBe(true);
		expect(resetCount).toBe(2);

		// 2. Truly hung write exceeding grace wait -> Check 2 fails closed without reusing sandbox
		let releaseHung!: () => void;
		let hungResets = 0;
		let hungReads = 0;
		const hungSandbox: Sandbox = {
			reset: async () => {
				hungResets += 1;
			},
			seed: async () => ({ users: { you: ['member'] } }),
			scopes: async () => ({ 'tabs:read': true }),
			slotInstances: async () => [{}],
			call: (_user, capability) => {
				if (capability === 'state.write') {
					return new Promise((resolve) => {
						releaseHung = () => resolve({ ok: true });
					});
				}
				hungReads += 1;
				return Promise.resolve({ dirty: false });
			},
			assert: async () => ({ ok: true, actual: null }),
		};
		const hungReport = await verifyBuild({
			build,
			spec,
			surface,
			sandbox: hungSandbox,
			format: bridgeFormat,
			createCan: () => () => true,
		});
		releaseHung();
		expect(hungReport.passed).toBe(false);
		expect(hungReport.results[0]?.passed).toBe(true);
		expect(hungReport.results[1]?.passed).toBe(false);
		expect(hungReport.results[1]?.failures[0]).toContain('refusing to reuse tainted sandbox');
		expect(hungResets).toBe(1);
		expect(hungReads).toBe(0);
	});

	it('keeps the Node event loop alive until the pending-call deadline resolves verifyBuild on a hung sandbox', async () => {
		const rawSurface: Surface = {
			...testSurfaceBase,
			capabilities: {
				...testSurfaceBase.capabilities,
				'state.write': {
					kind: 'write',
					description: 'Slow state write',
					scopes: ['tabs:read'],
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
					guards: { timeoutMs: 15 },
				},
				'state.read': {
					kind: 'read',
					description: 'Read state flag',
					scopes: ['tabs:read'],
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: { type: 'object', properties: { dirty: { type: 'boolean' } }, required: ['dirty'], additionalProperties: false },
				},
			},
		};
		const surface: Surface = { ...rawSurface, hash: await hashSurface(rawSurface) };
		const specSource = `---
graft: 1
id: hung-deadline-test
host: chrome
mount:
  slot: page-bridge
  title: Hung deadline test
  namespace: hungDeadline
permissions:
  - tabs:read
---

# Hung deadline test

## Acceptance criteria

- Check 1 times out cleanly {#c1}
- Check 2 fails closed instead of letting Node exit early {#c2}
`;
		const specHash = await hashSpec(specSource);
		const build: BridgeBuild = {
			graft: 1,
			spec: { id: 'hung-deadline-test', hash: specHash },
			surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
			mount: { slot: 'page-bridge', title: 'Hung deadline test', namespace: 'hungDeadline' },
			ui: {
				protocol: BRIDGE_PROTOCOL,
				catalogId: BRIDGE_CATALOG_ID,
				methods: {
					writeSlow: {
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
						calls: [{ as: 'w', call: 'state.write', input: {} }],
						return: { ok: { $call: 'w.ok' } },
					},
					readState: {
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { dirty: { type: 'boolean' } }, required: ['dirty'], additionalProperties: false },
						calls: [{ as: 'r', call: 'state.read', input: {} }],
						return: { dirty: { $call: 'r.dirty' } },
					},
				},
			},
			events: {},
			data: {},
			checks: [
				{
					criterion: 'c1',
					steps: [{ invoke: 'writeSlow', input: {} }],
					expect: [{ invokeRefused: 'writeSlow', code: 'graft_timeout' }],
				},
				{
					criterion: 'c2',
					steps: [{ invoke: 'readState', input: {} }],
					expect: [{ returned: { dirty: false } }],
				},
			],
			refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'test' },
		};
		build.refs = extractRefs(build, surface, bridgeFormat);

		const rootRequire = createRequire(new URL('../../../package.json', import.meta.url));
		const tsxLoader = pathToFileURL(rootRequire.resolve('tsx/esm')).href;
		const coreUrl = new URL('../src/index.ts', import.meta.url).href;
		const script = `
			import { bridgeFormat, validateSpec, verifyBuild } from ${JSON.stringify(coreUrl)};
			const { build, specSource, surface } = JSON.parse(process.argv[1]);
			const spec = validateSpec(specSource, { surface }).spec;
			async function main() {
				let resets = 0;
				let reads = 0;
				const report = await verifyBuild({
					build,
					spec,
					surface,
					format: bridgeFormat,
					createCan: () => () => true,
					sandbox: {
						reset: async () => { resets += 1; },
						seed: async () => ({ users: { you: ['member'] } }),
						scopes: async () => ({ 'tabs:read': true }),
						slotInstances: async () => [{}],
						call: (_user, capability) => {
							if (capability === 'state.write') {
								return new Promise(() => {});
							}
							reads += 1;
							return Promise.resolve({ dirty: false });
						},
						assert: async () => ({ ok: true, actual: null }),
					},
				});
				process.stdout.write(JSON.stringify({
					passed: report.passed,
					results: report.results.map((r) => ({ passed: r.passed, failures: r.failures })),
					resets,
					reads,
				}));
			}
			void main();
		`;
		const child = spawnSync(
			process.execPath,
			['--import', tsxLoader, '--input-type=module', '-e', script, JSON.stringify({ build, specSource, surface })],
			{ stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 15_000 },
		);
		expect(child.error).toBeUndefined();
		expect(child.status, child.stderr).toBe(0);
		expect(child.stdout, `expected verifyBuild to resolve before process exit (stderr: ${child.stderr})`).not.toBe('');
		const outcome = JSON.parse(child.stdout) as {
			passed: boolean;
			results: Array<{ passed: boolean; failures: string[] }>;
			resets: number;
			reads: number;
		};
		expect(outcome.passed).toBe(false);
		expect(outcome.results[0]?.passed).toBe(true);
		expect(outcome.results[1]?.passed).toBe(false);
		expect(outcome.results[1]?.failures[0]).toContain('refusing to reuse tainted sandbox');
		expect(outcome.resets).toBe(1);
		expect(outcome.reads).toBe(0);
	});
});
