import { describe, expect, it, vi } from 'vitest';
import {
	createGuardTracker,
	describeSurface,
	enforceCeilings,
	GUARD_REFUSAL_CODES,
	GuardError,
	hashSurface,
	MAX_TIMEOUT_MS,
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
	MAX_TIMEOUT_MS as runtimeMaxTimeoutMs,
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

		const maxTimeoutValid = await makeSurface((s) => {
			s.capabilities['ai.summarize']!.guards = { timeoutMs: MAX_TIMEOUT_MS };
		});
		expect((await validateSurface(maxTimeoutValid)).ok).toBe(true);

		const overflowTimeout = await makeSurface((s) => {
			s.capabilities['ai.summarize']!.guards = { timeoutMs: MAX_TIMEOUT_MS + 1 };
		});
		const overflowRes = await validateSurface(overflowTimeout);
		expect(overflowRes.ok).toBe(false);
		expect(overflowRes.diagnostics.some((d) => d.code === 'surface-schema' || d.code === 'surface-invalid-guard')).toBe(true);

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
		expect(runtimeMaxTimeoutMs).toBe(MAX_TIMEOUT_MS);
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

	it('chunks timeoutMs beyond 32-bit timer max and rejects invalid timeoutMs before invoking fn', async () => {
		// Real timer: > 2_147_483_647 must not overflow to 1ms and fire early.
		expect(
			await enforceCeilings(
				() => new Promise<string>((resolve) => setTimeout(() => resolve('ok'), 15)),
				{ timeoutMs: MAX_TIMEOUT_MS + 1 },
			),
		).toBe('ok');

		// Fake timer: fires at exact deadline (2_147_483_647 + 1 ms), not earlier.
		vi.useFakeTimers();
		try {
			let settled = false;
			const pending = enforceCeilings(() => new Promise<string>(() => {}), { timeoutMs: MAX_TIMEOUT_MS + 1 });
			const outcome = pending.then(
				() => {
					settled = true;
					return 'resolved';
				},
				(err) => {
					settled = true;
					return err;
				},
			);
			await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(settled).toBe(true);
			expect(await outcome).toMatchObject({ name: 'GuardError', code: 'graft_timeout' });
		} finally {
			vi.useRealTimers();
		}

		// Invalid timeoutMs throws RangeError before invoking fn or attaching external AbortSignal listeners.
		const fn = vi.fn(async () => 'never');
		for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
			await expect(enforceCeilings(fn, { timeoutMs: bad })).rejects.toThrow(RangeError);
		}
		expect(fn).not.toHaveBeenCalled();
	});

	it('measures exact UTF-8 byte boundary for strings and JSON-escaped byte size for structured objects', async () => {
		expect(await enforceCeilings(async () => 'a'.repeat(1024), { maxOutputBytes: 1024 })).toBe('a'.repeat(1024));
		await expect(enforceCeilings(async () => 'a'.repeat(1025), { maxOutputBytes: 1024 })).rejects.toMatchObject({
			name: 'GuardError',
			code: 'graft_output_too_large',
		});

		expect(await enforceCeilings(async () => 'é'.repeat(512), { maxOutputBytes: 1024 })).toBe('é'.repeat(512));
		await expect(enforceCeilings(async () => `${'é'.repeat(512)}a`, { maxOutputBytes: 1024 })).rejects.toMatchObject({
			name: 'GuardError',
			code: 'graft_output_too_large',
		});

		// Structured object JSON-escapes control chars (`{"s":"\u0000\u0000\u0000"}` = 26 bytes).
		await expect(enforceCeilings(async () => ({ s: '\0'.repeat(3) }), { maxOutputBytes: 16 })).rejects.toMatchObject({
			name: 'GuardError',
			code: 'graft_output_too_large',
		});
		expect(await enforceCeilings(async () => ({ s: '\0'.repeat(3) }), { maxOutputBytes: 26 })).toEqual({ s: '\0'.repeat(3) });
	});

	it('exports and imports cooldown and rate-limit state without clobbering live concurrency or prototype keys', () => {
		let now = 50_000;
		const tracker = createGuardTracker({ now: () => now });
		const guards = {
			maxConcurrency: 1,
			cooldownMs: 1500,
			rateLimit: { maxCalls: 2, windowMs: 10_000 },
		};
		expect(tracker.checkGuards('normal:op', guards)).toBeUndefined();
		expect(tracker.checkGuards('incognito:normal:op', guards)).toBeUndefined();
		expect(tracker.activeConcurrency('normal:op')).toBe(1);

		const normalSnap = tracker.exportState((k) => !k.startsWith('incognito:'));
		const incSnap = tracker.exportState((k) => k.startsWith('incognito:'));
		expect(Object.keys(normalSnap)).toEqual(['normal:op']);
		expect(Object.keys(incSnap)).toEqual(['incognito:normal:op']);
		expect(normalSnap['normal:op']).toEqual({ lastCall: 50_000, timestamps: [50_000] });

		// Simulate restart with fresh tracker and verify cooldown + rate limit survive while live concurrency resets to 0.
		const restored = createGuardTracker({ now: () => now });
		// Pre-acquire an active slot on restored to ensure importState does not clobber live concurrency.
		expect(restored.checkGuards('normal:op', { maxConcurrency: 2 })).toBeUndefined();
		restored.importState(normalSnap);
		restored.importState(
			JSON.parse('{"__proto__":{"lastCall":1},"constructor":{"lastCall":1},"bad":{"lastCall":"x","timestamps":[null,"y"]}}'),
		);
		expect(restored.activeConcurrency('normal:op')).toBe(1);
		now += 500;
		expect(restored.checkGuards('normal:op', { cooldownMs: 1500 })).toMatchObject({
			code: 'graft_cooldown',
			retryAfterMs: 1000,
		});
		now += 1000;
		expect(restored.checkGuards('normal:op', { cooldownMs: 1500, rateLimit: { maxCalls: 2, windowMs: 10_000 } })).toBeUndefined();
		now += 2000;
		expect(restored.checkGuards('normal:op', { cooldownMs: 1500, rateLimit: { maxCalls: 2, windowMs: 10_000 } })).toMatchObject({
			code: 'graft_rate_limited',
			retryAfterMs: 6500,
		});
	});

	it('importState ignores negative lastCall and negative timestamps', () => {
		let now = 0;
		const tracker = createGuardTracker({ now: () => now });
		tracker.importState({
			negOnly: { lastCall: -100, timestamps: [-500, -10] },
			mixed: { lastCall: -1, timestamps: [-25, 0, 10] },
		});
		expect(tracker.exportState()).toEqual({
			mixed: { timestamps: [0, 10] },
		});
		// Ignored negative lastCall must not trigger cooldown at now = 0.
		expect(tracker.checkGuards('negOnly', { cooldownMs: 1000 })).toBeUndefined();
		now = 500;
		expect(tracker.checkGuards('negOnly', { cooldownMs: 1000 })).toMatchObject({
			code: 'graft_cooldown',
			retryAfterMs: 500,
		});
	});

	it('exportState prunes expired cooldown-only, rateLimit-only, and combined entries while retaining active and freshly imported entries', () => {
		let now = 10_000;
		const tracker = createGuardTracker({ now: () => now });

		// Freshly imported entry (before any checkGuards establishes cooldown/window) is retained intact.
		tracker.importState({
			hydrated: { lastCall: 1000, timestamps: [1000] },
		});

		// Record cooldown-only, rateLimit-only, combined, and concurrency+cooldown entries.
		expect(tracker.checkGuards('cd-only', { cooldownMs: 1500 })).toBeUndefined();
		expect(tracker.checkGuards('rl-only', { rateLimit: { maxCalls: 2, windowMs: 10_000 } })).toBeUndefined();
		expect(tracker.checkGuards('both', { cooldownMs: 1500, rateLimit: { maxCalls: 2, windowMs: 10_000 } })).toBeUndefined();
		expect(tracker.checkGuards('with-active', { maxConcurrency: 1, cooldownMs: 1500 })).toBeUndefined();

		// At t = 11_000 (within cooldown and window): everything is exported.
		now = 11_000;
		expect(tracker.exportState()).toEqual({
			hydrated: { lastCall: 1000, timestamps: [1000] },
			'cd-only': { lastCall: 10_000 },
			'rl-only': { timestamps: [10_000] },
			both: { lastCall: 10_000, timestamps: [10_000] },
			'with-active': { lastCall: 10_000 },
		});

		// At t = 12_000 (past 1500ms cooldown, inside 10s rateLimit window):
		// cd-only and with-active drop lastCall (with-active preserves live active=1!),
		// both drops lastCall while keeping timestamps, rl-only and hydrated remain.
		now = 12_000;
		expect(tracker.exportState()).toEqual({
			hydrated: { lastCall: 1000, timestamps: [1000] },
			'rl-only': { timestamps: [10_000] },
			both: { timestamps: [10_000] },
		});
		expect(tracker.activeConcurrency('with-active')).toBe(1);

		// At t = 20_000 (past 10s rateLimit window too): rl-only and both are completely pruned;
		// hydrated (never checked yet) remains until checked; a fresh call at t = 20_000 is exported.
		now = 20_000;
		expect(tracker.checkGuards('fresh', { cooldownMs: 1500, rateLimit: { maxCalls: 2, windowMs: 10_000 } })).toBeUndefined();
		expect(tracker.exportState()).toEqual({
			hydrated: { lastCall: 1000, timestamps: [1000] },
			fresh: { lastCall: 20_000, timestamps: [20_000] },
		});

		// Once hydrated is checked and admitted, its expiry bounds are tracked and pruned cleanly once elapsed.
		expect(tracker.checkGuards('hydrated', { cooldownMs: 1500, rateLimit: { maxCalls: 2, windowMs: 10_000 } })).toBeUndefined();
		now = 35_000;
		expect(tracker.exportState()).toEqual({});
	});

	it('clearHistory preserves live concurrency counts, omits active-only keys from exportState, and cleans up on release', () => {
		let now = 20_000;
		const tracker = createGuardTracker({ now: () => now });
		const singleGuards = {
			maxConcurrency: 1,
			cooldownMs: 1500,
			rateLimit: { maxCalls: 2, windowMs: 10_000 },
		};
		const doubleGuards = {
			maxConcurrency: 2,
			cooldownMs: 1500,
			rateLimit: { maxCalls: 2, windowMs: 10_000 },
		};

		// Idle key: clearHistory(key) removes its history immediately.
		expect(tracker.checkGuards('idle', singleGuards)).toBeUndefined();
		tracker.releaseConcurrency('idle');
		expect(tracker.exportState()).toHaveProperty('idle');
		tracker.clearHistory('idle');
		expect(tracker.exportState()).toEqual({});
		expect(tracker.activeConcurrency('idle')).toBe(0);
		expect(tracker.checkGuards('idle', singleGuards)).toBeUndefined();
		tracker.releaseConcurrency('idle');
		tracker.clearHistory('idle');

		// Active key under maxConcurrency: 1: clearHistory(key) drops cooldown/rate-limit history
		// while preserving active=1 so a concurrent call cannot slip in.
		expect(tracker.checkGuards('one', singleGuards)).toBeUndefined();
		expect(tracker.activeConcurrency('one')).toBe(1);
		expect(tracker.exportState()).toEqual({ one: { lastCall: 20_000, timestamps: [20_000] } });

		tracker.clearHistory('one');
		expect(tracker.activeConcurrency('one')).toBe(1);
		expect(tracker.exportState()).toEqual({});
		expect(tracker.checkGuards('one', singleGuards)?.code).toBe('graft_concurrency_limit');

		// Once the in-flight call finishes, releaseConcurrency drops active to 0 and cleans up the empty entry;
		// the next call succeeds immediately without hitting the old cooldown.
		tracker.releaseConcurrency('one');
		expect(tracker.activeConcurrency('one')).toBe(0);
		expect(tracker.exportState()).toEqual({});
		now += 100;
		expect(tracker.checkGuards('one', singleGuards)).toBeUndefined();
		tracker.releaseConcurrency('one');
		tracker.clearHistory('one');

		// Active key under maxConcurrency: 2: clearHistory preserves slot 1 so call 2 uses slot 2
		// and call 1 settling does NOT release call 2's slot.
		expect(tracker.checkGuards('two', doubleGuards)).toBeUndefined();
		expect(tracker.activeConcurrency('two')).toBe(1);
		tracker.clearHistory('two');
		expect(tracker.activeConcurrency('two')).toBe(1);
		expect(tracker.exportState()).toEqual({});

		// Call 2 is admitted immediately (cooldown history was cleared), bringing active to 2.
		now += 100;
		expect(tracker.checkGuards('two', doubleGuards)).toBeUndefined();
		expect(tracker.activeConcurrency('two')).toBe(2);
		// Call 3 is blocked while both call 1 and call 2 remain in flight.
		expect(tracker.checkGuards('two', doubleGuards)?.code).toBe('graft_concurrency_limit');
		// Call 1 settles -> active drops to 1 (call 2's slot remains held).
		tracker.releaseConcurrency('two');
		expect(tracker.activeConcurrency('two')).toBe(1);
		// Call 2 settles -> active drops to 0 while call 2's cooldown/rate-limit history remains exported.
		tracker.releaseConcurrency('two');
		expect(tracker.activeConcurrency('two')).toBe(0);
		expect(tracker.exportState()).toEqual({ two: { lastCall: 20_200, timestamps: [20_200] } });

		// clearHistory() without a key clears history across all entries while keeping live concurrency intact.
		expect(tracker.checkGuards('active-a', singleGuards)).toBeUndefined();
		expect(tracker.checkGuards('idle-b', singleGuards)).toBeUndefined();
		tracker.releaseConcurrency('idle-b');
		tracker.clearHistory();
		expect(tracker.exportState()).toEqual({});
		expect(tracker.activeConcurrency('active-a')).toBe(1);
		expect(tracker.activeConcurrency('idle-b')).toBe(0);
		tracker.releaseConcurrency('active-a');
		expect(tracker.activeConcurrency('active-a')).toBe(0);
		expect(tracker.exportState()).toEqual({});

		// Nonexistent key is a safe no-op.
		tracker.clearHistory('does-not-exist');
		expect(tracker.activeConcurrency('does-not-exist')).toBe(0);
	});

	it('enforceCeilings rejects synchronous blocking callbacks, honors remaining deadline after sync work, and lets fast sync callbacks succeed', async () => {
		// (c) Fast synchronous callback succeeds without false-positive timeout, still enforces maxOutputBytes,
		// and propagates fast synchronous throws without turning them into timeouts.
		expect(await enforceCeilings(() => 'fast-sync', { timeoutMs: 1000 })).toBe('fast-sync');
		await expect(enforceCeilings(() => 'too-large-sync', { timeoutMs: 1000, maxOutputBytes: 4 })).rejects.toMatchObject({
			name: 'GuardError',
			code: 'graft_output_too_large',
		});
		await expect(
			enforceCeilings(
				() => {
					throw new Error('sync-boom');
				},
				{ timeoutMs: 1000 },
			),
		).rejects.toThrow('sync-boom');

		// (a) Real synchronous busy-wait exceeding timeoutMs rejects with GuardError('graft_timeout') and aborts signal.
		let realSyncSignal: AbortSignal | undefined;
		await expect(
			enforceCeilings(
				(signal) => {
					realSyncSignal = signal;
					const t0 = Date.now();
					while (Date.now() - t0 < 25) {
						// Busy-wait synchronously past the deadline.
					}
					return 'late-sync-result';
				},
				{ timeoutMs: 10 },
			),
		).rejects.toMatchObject({ name: 'GuardError', code: 'graft_timeout' });
		expect(realSyncSignal?.aborted).toBe(true);
		expect(realSyncSignal?.reason).toBeInstanceOf(GuardError);

		// Deterministic fake-timer checks for sync overrun, sync overrun returning a rejecting promise,
		// partial sync block + remaining async budget, and post-await deadline check.
		vi.useFakeTimers();
		try {
			// Sync overrun with a returned promise that rejects on abort (must not cause unhandled rejection)
			// and external signal listener cleanup.
			const external = new AbortController();
			let syncPromiseSignal: AbortSignal | undefined;
			await expect(
				enforceCeilings(
					(signal) => {
						syncPromiseSignal = signal;
						vi.setSystemTime(Date.now() + 50);
						return new Promise<string>((_resolve, reject) => {
							signal.addEventListener('abort', () => reject(signal.reason));
						});
					},
					{ timeoutMs: 25, signal: external.signal },
				),
			).rejects.toMatchObject({ name: 'GuardError', code: 'graft_timeout' });
			expect(syncPromiseSignal?.aborted).toBe(true);

			// (b) Partial synchronous block (60ms) + pending async promise honors the remaining 40ms budget
			// rather than granting a fresh 100ms timer.
			let settled = false;
			let partialSignal: AbortSignal | undefined;
			const partialPending = enforceCeilings(
				(signal) => {
					partialSignal = signal;
					vi.setSystemTime(Date.now() + 60);
					return new Promise<string>(() => {});
				},
				{ timeoutMs: 100 },
			);
			const partialOutcome = partialPending.then(
				() => {
					settled = true;
					return 'resolved';
				},
				(err) => {
					settled = true;
					return err;
				},
			);
			await vi.advanceTimersByTimeAsync(39);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(settled).toBe(true);
			expect(partialSignal?.aborted).toBe(true);
			expect(await partialOutcome).toMatchObject({ name: 'GuardError', code: 'graft_timeout' });

			// Post-await deadline check: result resolving after wall-clock deadline (before timer fires) is rejected.
			let resolveLate!: (value: string) => void;
			let postAwaitSignal: AbortSignal | undefined;
			const postAwaitPending = enforceCeilings(
				(signal) => {
					postAwaitSignal = signal;
					return new Promise<string>((resolve) => {
						resolveLate = resolve;
					});
				},
				{ timeoutMs: 100 },
			);
			vi.setSystemTime(Date.now() + 120);
			resolveLate('resolved-past-deadline');
			await expect(postAwaitPending).rejects.toMatchObject({ name: 'GuardError', code: 'graft_timeout' });
			expect(postAwaitSignal?.aborted).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('GuardTracker.acquireConcurrency', () => {
	it('acquires slots up to maxConcurrency, refuses overflow, and recovers after release', () => {
		const tracker = createGuardTracker();
		expect(tracker.acquireConcurrency('env:fence', 2)).toBeUndefined();
		expect(tracker.acquireConcurrency('env:fence', 2)).toBeUndefined();
		expect(tracker.activeConcurrency('env:fence')).toBe(2);

		const refused = tracker.acquireConcurrency('env:fence', 2);
		expect(refused).toMatchObject({ code: 'graft_concurrency_limit' });
		expect(tracker.activeConcurrency('env:fence')).toBe(2);

		tracker.releaseConcurrency('env:fence');
		expect(tracker.activeConcurrency('env:fence')).toBe(1);
		expect(tracker.acquireConcurrency('env:fence', 2)).toBeUndefined();
		expect(tracker.activeConcurrency('env:fence')).toBe(2);

		// Different keys remain independent.
		expect(tracker.acquireConcurrency('env:remote', 1)).toBeUndefined();
		expect(tracker.acquireConcurrency('env:remote', 1)).toMatchObject({ code: 'graft_concurrency_limit' });

		tracker.releaseConcurrency('env:fence');
		tracker.releaseConcurrency('env:fence');
		tracker.releaseConcurrency('env:remote');
		expect(tracker.activeConcurrency('env:fence')).toBe(0);
		expect(tracker.activeConcurrency('env:remote')).toBe(0);
	});

	it('fails closed on non-positive, fractional, NaN, or infinite maxConcurrency', () => {
		const tracker = createGuardTracker();
		for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			const refusal = tracker.acquireConcurrency('env:bad', bad);
			expect(refusal).toMatchObject({ code: 'graft_concurrency_limit' });
			expect(tracker.activeConcurrency('env:bad')).toBe(0);
		}
	});

	it('works when destructured and from the runtime entrypoint', () => {
		const { acquireConcurrency, releaseConcurrency, activeConcurrency } = runtimeCreateGuardTracker();
		expect(acquireConcurrency('k', 1)).toBeUndefined();
		expect(acquireConcurrency('k', 1)).toMatchObject({ code: 'graft_concurrency_limit' });
		expect(activeConcurrency('k')).toBe(1);
		releaseConcurrency('k');
		expect(activeConcurrency('k')).toBe(0);
	});

	it('recovers concurrency slot in finally block after enforceCeilings timeout or overflow', async () => {
		const tracker = createGuardTracker();
		const run = async (fn: (signal: AbortSignal) => Promise<string>, opts: { timeoutMs?: number; maxOutputBytes?: number }) => {
			const refusal = tracker.acquireConcurrency('env:op', 1);
			if (refusal) {
				throw new GuardError(refusal.code, refusal.message);
			}
			try {
				return await enforceCeilings(fn, opts);
			} finally {
				tracker.releaseConcurrency('env:op');
			}
		};

		await expect(run(async () => 'x'.repeat(100), { maxOutputBytes: 10 })).rejects.toMatchObject({
			code: 'graft_output_too_large',
		});
		expect(tracker.activeConcurrency('env:op')).toBe(0);

		await expect(
			run((signal) => new Promise<string>((_, reject) => {
				signal.addEventListener('abort', () => reject(new Error('aborted')));
			}), { timeoutMs: 15 }),
		).rejects.toMatchObject({ code: 'graft_timeout' });
		expect(tracker.activeConcurrency('env:op')).toBe(0);

		expect(await run(async () => 'ok', { timeoutMs: 1000, maxOutputBytes: 100 })).toBe('ok');
	});
});

