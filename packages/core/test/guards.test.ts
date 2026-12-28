import { describe, expect, it } from 'vitest';
import {
	createGuardTracker,
	describeSurface,
	enforceCeilings,
	GUARD_REFUSAL_CODES,
	GuardError,
	hashSurface,
	resolveStepInput,
	staticCheck,
	triggerCallRefusal,
	validateBuild,
	validateSurface,
	type Build,
	type Spec,
	type Surface,
	type UiFormat,
} from '../src/index.ts';
import {
	createGuardTracker as runtimeCreateGuardTracker,
	enforceCeilings as runtimeEnforceCeilings,
	GUARD_REFUSAL_CODES as runtimeCodes,
	GuardError as RuntimeGuardError,
	resolveStepInput as runtimeResolveStepInput,
} from '../src/runtime.ts';
import { describeTriggers } from '../src/compiler/prompt.ts';

async function makeSurface(mutate?: (surface: Surface) => void): Promise<Surface> {
	const base: Surface = {
		graft: 1,
		host: 'acme',
		hostVersion: '1.0',
		slots: {
			main: { kind: 'owned', title: 'Main' },
		},
		scopes: {
			'items:read': { title: 'Read items' },
			'items:write': { title: 'Write items' },
			'ai:read': { title: 'Run AI' },
		},
		capabilities: {
			'items.list': {
				kind: 'read',
				description: 'List items',
				input: { type: 'object', additionalProperties: false },
				output: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } }, required: ['items'] },
				scopes: ['items:read'],
			},
			'items.close': {
				kind: 'write',
				description: 'Close an item',
				input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
				output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
				scopes: ['items:write'],
			},
			'ai.summarize': {
				kind: 'read',
				description: 'Summarize text',
				input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
				output: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
				scopes: ['ai:read'],
				guards: {
					cooldownMs: 1500,
					rateLimit: { maxCalls: 20, windowMs: 3_600_000 },
					userActivation: true,
					previewable: false,
					timeoutMs: 30_000,
					maxOutputBytes: 16_384,
					maxConcurrency: 1,
				},
			},
		},
		triggers: {
			minInterval: 3600,
			maxPerRun: 10,
			capabilities: ['items.list', 'items.close'],
			events: {
				'item.created': {
					title: 'Item created',
					provides: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
				},
			},
		},
	};
	mutate?.(base);
	return { ...base, hash: await hashSurface(base) };
}

const dummyFormat: UiFormat = {
	name: 'dummy',
	host: 'acme',
	handles: () => true,
	validate: () => [],
	refs: () => ({ capabilities: [], scopes: [], catalog: {} }),
	snapshot: () => ({ texts: [], tables: [], actions: [] }),
	migrate: () => undefined,
	slotPropsUsed: () => [],
};

describe('Capability.guards schema, validation, triggers, and upgrades', () => {
	it('accepts valid capability guards and rejects invalid numeric bounds, Infinity, and unknown properties', async () => {
		const valid = await makeSurface();
		expect((await validateSurface(valid)).ok).toBe(true);

		const negativeCooldown = await makeSurface((s) => {
			s.capabilities['ai.summarize']!.guards = { cooldownMs: -1 };
		});
		expect((await validateSurface(negativeCooldown)).ok).toBe(false);

		const zeroRate = await makeSurface((s) => {
			s.capabilities['ai.summarize']!.guards = { rateLimit: { maxCalls: 0, windowMs: 1000 } };
		});
		expect((await validateSurface(zeroRate)).ok).toBe(false);

		const infiniteTimeout = await makeSurface((s) => {
			s.capabilities['ai.summarize']!.guards = { timeoutMs: Number.POSITIVE_INFINITY };
		});
		const infRes = await validateSurface(infiniteTimeout);
		expect(infRes.ok).toBe(false);
		expect(infRes.diagnostics.some((d) => d.code === 'surface-invalid-guard' || d.code === 'surface-schema')).toBe(true);

		const extraProp = await makeSurface((s) => {
			(s.capabilities['ai.summarize']!.guards as Record<string, unknown>).unknownGuard = true;
		});
		expect((await validateSurface(extraProp)).diagnostics.some((d) => d.code === 'surface-schema')).toBe(true);
	});

	it('forbids userActivation capabilities on surface triggers, build triggers (targets and call), runtime triggers, and upgrades', async () => {
		const badSurface = await makeSurface((s) => {
			s.triggers!.capabilities.push('ai.summarize');
		});
		const surfaceVal = await validateSurface(badSurface);
		expect(surfaceVal.ok).toBe(false);
		expect(surfaceVal.diagnostics.map((d) => d.code)).toContain('surface-trigger-user-activation');

		// Even if a surface slipped a userActivation capability into triggers.capabilities, build validation and runtime refuse it.
		const surfaceWithUserActList = await makeSurface((s) => {
			s.capabilities['items.list']!.guards = { userActivation: true };
			s.capabilities['items.close']!.guards = { userActivation: true };
		});
		const build: Build = {
			graft: 1,
			spec: { id: 'auto', hash: 'sha256:00' },
			surface: { host: 'acme', hostVersion: '1.0', hash: surfaceWithUserActList.hash! },
			mount: { slot: 'main' },
			ui: { protocol: 'dummy/1', catalogId: 'dummy' },
			events: {},
			data: {},
			triggers: {
				nightly: {
					schedule: { every: '1d' },
					targets: { call: 'items.list' },
					call: 'items.close',
					input: { id: { $target: 'id' } },
				},
			},
			checks: [],
			refs: {
				slot: 'main',
				capabilities: [],
				scopes: [],
				catalog: {},
				triggers: {
					events: [],
					capabilities: ['items.close', 'items.list'],
					scopes: ['items:read', 'items:write'],
				},
			},
			provenance: { compiler: 'test' },
		};
		const buildVal = await validateBuild(build, surfaceWithUserActList, { format: dummyFormat });
		expect(buildVal.diagnostics.filter((d) => d.code === 'build-trigger-user-activation').map((d) => d.path)).toEqual([
			'/triggers/nightly/targets/call',
			'/triggers/nightly/call',
		]);

		expect(triggerCallRefusal(build.triggers!.nightly!, 'items.close', surfaceWithUserActList, ['items:read', 'items:write'])).toBe(
			'graft_user_activation_required',
		);

		const beforeSurface = await makeSurface();
		const afterSurface = await makeSurface((s) => {
			s.capabilities['items.close']!.guards = { userActivation: true };
		});
		const diff = staticCheck(build, beforeSurface, afterSurface);
		expect(diff.start).toBe('regenerate');

		// Prompt descriptions expose guards in describeSurface and omit userActivation capabilities in describeTriggers.
		const spec: Spec = {
			title: 'Auto',
			description: 'Test',
			manifest: {
				graft: 1,
				id: 'auto',
				host: 'acme',
				mount: { slot: 'main' },
				permissions: ['items:read', 'ai:read'],
				triggers: { nightly: { schedule: { every: '1d' }, permissions: ['items:read', 'items:write', 'ai:read'] } },
			},
			criteria: [],
			outOfScope: [],
			sections: [],
		};
		expect(describeSurface(spec, beforeSurface)).toContain('guards: {');
		const trigDesc = describeTriggers(spec, surfaceWithUserActList);
		expect(trigDesc).not.toContain('- items.close');
		expect(trigDesc).not.toContain('- items.list');
	});
});

describe('createGuardTracker and enforceCeilings', () => {
	it('enforces preview, userActivation, concurrency, cooldown, and sliding-window rate limits atomically', () => {
		let now = 10_000;
		const tracker = createGuardTracker({ now: () => now });
		const guards = {
			previewable: false,
			userActivation: true,
			maxConcurrency: 1,
			cooldownMs: 1500,
			rateLimit: { maxCalls: 2, windowMs: 10_000 },
		};

		// Refusals never mutate cooldown, rate limit, or concurrency.
		expect(tracker.checkGuards('k', guards, { preview: true, userActivated: true })?.code).toBe('graft_preview_not_allowed');
		expect(tracker.checkGuards('k', guards, { preview: false, userActivated: false })?.code).toBe('graft_user_activation_required');
		expect(tracker.activeConcurrency('k')).toBe(0);

		// First valid call acquires concurrency, sets cooldown and rate limit timestamp.
		expect(tracker.checkGuards('k', guards, { userActivated: true })).toBeUndefined();
		expect(tracker.activeConcurrency('k')).toBe(1);

		// Overlapping call hits concurrency limit without mutating cooldown or rateLimit.
		expect(tracker.checkGuards('k', guards, { userActivated: true })?.code).toBe('graft_concurrency_limit');
		tracker.releaseConcurrency('k');
		tracker.releaseConcurrency('k'); // floored at 0
		expect(tracker.activeConcurrency('k')).toBe(0);

		// Within cooldown window -> graft_cooldown with exact retryAfterMs, no rate-limit mutation.
		now += 500;
		const cd = tracker.checkGuards('k', guards, { userActivated: true });
		expect(cd).toMatchObject({ code: 'graft_cooldown', retryAfterMs: 1000 });

		// At cooldown boundary -> 2nd call succeeds.
		now += 1000;
		expect(tracker.checkGuards('k', guards, { userActivated: true })).toBeUndefined();
		tracker.releaseConcurrency('k');

		// After cooldown, 3rd call in 10s window hits rate limit.
		now += 2000;
		const rl = tracker.checkGuards('k', guards, { userActivated: true });
		expect(rl).toMatchObject({ code: 'graft_rate_limited', retryAfterMs: 6500 });

		// After oldest timestamp leaves window, next call succeeds.
		now += 6500;
		expect(tracker.checkGuards('k', guards, { userActivated: true })).toBeUndefined();
		tracker.releaseConcurrency('k');

		// Reset clears state.
		tracker.reset('k');
		expect(tracker.checkGuards('k', guards, { userActivated: true })).toBeUndefined();
	});

	it('enforces timeoutMs and UTF-8 maxOutputBytes ceilings and forwards AbortSignal', async () => {
		let aborted = false;
		await expect(
			enforceCeilings(
				(signal) =>
					new Promise((_resolve, reject) => {
						signal.addEventListener('abort', () => {
							aborted = true;
							reject(signal.reason);
						});
					}),
				{ timeoutMs: 25 },
			),
		).rejects.toMatchObject({ name: 'GuardError', code: 'graft_timeout' });
		expect(aborted).toBe(true);

		// Multi-byte UTF-8: 4 emoji characters = 16 bytes, exceeding 12-byte ceiling even though length is 8 UTF-16 code units.
		await expect(enforceCeilings(async () => '😀😀😀😀', { maxOutputBytes: 12 })).rejects.toMatchObject({
			name: 'GuardError',
			code: 'graft_output_too_large',
		});
		expect(await enforceCeilings(async () => ({ ok: true }), { maxOutputBytes: 64 })).toEqual({ ok: true });

		// External AbortSignal forwarding.
		const external = new AbortController();
		let sawExternalAbort = false;
		const pending = enforceCeilings(
			(signal) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener('abort', () => {
						sawExternalAbort = true;
						reject(new Error('cancelled'));
					});
				}),
			{ signal: external.signal },
		);
		external.abort('stop');
		await expect(pending).rejects.toThrow('cancelled');
		expect(sawExternalAbort).toBe(true);
	});

	it('resolves $step inputs safely and matches runtime barrel exports', () => {
		const outputs = {
			page: { title: 'Hello', headings: ['Intro', 'Body'] },
		};
		expect(
			resolveStepInput(
				{
					title: { $step: 'page.title' },
					first: { $step: 'page.headings.0' },
					proto: { $step: 'page.__proto__' },
					ctor: { $step: 'page.constructor' },
					missing: { $step: 'page.nope' },
					whole: { $step: 'page' },
				},
				outputs,
			),
		).toEqual({
			title: 'Hello',
			first: 'Intro',
			proto: null,
			ctor: null,
			missing: null,
			whole: outputs.page,
		});

		expect(runtimeCodes).toEqual(GUARD_REFUSAL_CODES);
		expect(RuntimeGuardError).toBe(GuardError);
		expect(runtimeCreateGuardTracker).toBe(createGuardTracker);
		expect(runtimeEnforceCeilings).toBe(enforceCeilings);
		expect(runtimeResolveStepInput).toBe(resolveStepInput);
	});

	it('throws GuardError(graft_timeout) even when fn resolves synchronously inside its abort listener', async () => {
		let aborted = false;
		await expect(
			enforceCeilings(
				(signal) =>
					new Promise<string>((resolve) => {
						signal.addEventListener('abort', () => {
							aborted = true;
							resolve('partial-after-timeout');
						});
					}),
				{ timeoutMs: 25 },
			),
		).rejects.toMatchObject({ name: 'GuardError', code: 'graft_timeout' });
		expect(aborted).toBe(true);
	});

	it('fails closed on mixed preview/activation aliases and returns finite retryAfterMs when maxCalls <= 0', () => {
		const tracker = createGuardTracker({ now: () => 10_000 });
		expect(tracker.checkGuards('mix-p1', { previewable: false }, { preview: false, readOnly: true })?.code).toBe('graft_preview_not_allowed');
		expect(tracker.checkGuards('mix-p2', { previewable: false }, { preview: false, isPreview: true })?.code).toBe('graft_preview_not_allowed');
		expect(tracker.checkGuards('mix-p3', { previewable: false }, { preview: false, isPreview: false, readOnly: true })?.code).toBe('graft_preview_not_allowed');

		expect(tracker.checkGuards('mix-u1', { userActivation: true }, { userActivated: true, userActivation: false })?.code).toBe('graft_user_activation_required');
		expect(tracker.checkGuards('mix-u2', { userActivation: true }, { userActivated: false, userActivation: true })?.code).toBe('graft_user_activation_required');
		expect(tracker.checkGuards('mix-u3', { userActivation: true }, { userActivated: true })).toBeUndefined();

		const zeroRate = tracker.checkGuards('zero-rate', { rateLimit: { maxCalls: 0, windowMs: 1000 } }, { now: 10_000 });
		expect(zeroRate?.code).toBe('graft_rate_limited');
		expect(Number.isFinite(zeroRate?.retryAfterMs)).toBe(true);
		expect(zeroRate?.retryAfterMs).toBe(1000);
	});

	it('resolves $context and $step in one non-recursive pass so untrusted context values cannot trigger $step injection', () => {
		const stepOutputs = { secret: { private: 'SENSITIVE', public: 'OK' } };
		const untrustedContext = { payload: { $step: 'secret.private' }, label: 'note' };
		expect(
			resolveStepInput(
				{
					untrusted: { $context: 'payload' },
					legit: { $step: 'secret.public' },
					label: { $context: 'label' },
					proto: { $context: 'toString' },
					ctor: { $context: 'constructor' },
					dunder: { $context: '__proto__' },
					missing: { $context: 'absent' },
				},
				stepOutputs,
				untrustedContext,
			),
		).toEqual({
			untrusted: { $step: 'secret.private' },
			legit: 'OK',
			label: 'note',
			proto: null,
			ctor: null,
			dunder: null,
			missing: null,
		});

		// 2-arg call without context remains backward-compatible (leaves $context untouched).
		expect(resolveStepInput({ keep: { $context: 'payload' }, id: { $step: 'secret.public' } }, stepOutputs)).toEqual({
			keep: { $context: 'payload' },
			id: 'OK',
		});
	});
});
