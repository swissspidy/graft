import { describe, expect, it, vi } from 'vitest';
import {
	applySubscriptionPatch,
	createSubscriptionGateway,
	dataSourceSubscriptionMode,
	isLiveDataSource,
	MAX_SUBSCRIPTION_PATCH_OPS,
	processSubscriptionEvent,
	SubscriptionError,
	type Build,
	type Capability,
	type SubscriptionEvent,
	type SubscriptionRevocation,
	type SubscriptionTransport,
	type Surface,
	type UiFormat,
} from '../src/index.ts';
import {
	applySubscriptionPatch as runtimeApplySubscriptionPatch,
	dataSourceSubscriptionMode as runtimeDataSourceSubscriptionMode,
	isLiveDataSource as runtimeIsLiveDataSource,
} from '../src/runtime.ts';

const stubFormat: UiFormat = {
	name: 'StubA2UI',
	host: 'web',
	handles: () => true,
	validate: () => [],
	refs: () => ({ capabilities: [], scopes: [], catalog: {} }),
	snapshot: () => ({ texts: [], actions: [], tables: [], inputs: [], notes: [] }),
	migrate: (build) => build,
	slotPropsUsed: () => [],
};

const listCapability: Capability = {
	kind: 'read',
	input: {
		type: 'object',
		additionalProperties: false,
		properties: {
			boardId: { type: 'string', minLength: 1 },
		},
	},
	output: {
		type: 'object',
		required: ['items'],
		additionalProperties: false,
		properties: {
			items: {
				type: 'array',
				items: {
					type: 'object',
					required: ['id', 'title'],
					additionalProperties: false,
					properties: {
						id: { type: 'string' },
						title: { type: 'string' },
					},
				},
			},
		},
	},
	scopes: ['tasks:read'],
	guards: {
		maxOutputBytes: 512,
	},
	subscription: {
		modes: ['snapshot', 'patch', 'invalidate'],
		minIntervalMs: 100,
		rateLimit: { maxCalls: 3, windowMs: 1000 },
		maxSubscribers: 2,
	},
};

const surface: Surface = {
	graft: 1,
	host: 'web',
	hostVersion: '1.0.0',
	slots: {
		'board.sidebar': { kind: 'extension', title: 'Board Sidebar' },
	},
	scopes: {
		'tasks:read': { title: 'Read tasks' },
		'tasks:write': { title: 'Write tasks' },
		'secret:read': { title: 'Read secrets' },
	},
	audiences: ['viewer', 'member', 'admin'],
	capabilities: {
		'tasks.list': listCapability,
		'tasks.static': {
			kind: 'read',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes: ['tasks:read'],
		},
		'tasks.nonLive': {
			...listCapability,
		},
		'tasks.write': {
			kind: 'write',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes: ['tasks:write'],
			subscription: { modes: ['snapshot'] },
		},
		'tasks.gesture': {
			kind: 'read',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes: ['tasks:read'],
			guards: { userActivation: true },
			subscription: { modes: ['snapshot'] },
		},
		'tasks.noPreview': {
			kind: 'read',
			input: { type: 'object' },
			output: { type: 'object', properties: { ok: { type: 'boolean' } } },
			scopes: ['tasks:read'],
			guards: { previewable: false },
			subscription: { modes: ['snapshot'] },
		},
		'tasks.patchOnly': {
			...listCapability,
			subscription: { modes: ['patch'] },
		},
	},
};

const makeBuild = (data: Build['data']): Build => ({
	graft: 1,
	spec: { id: 'live-board', hash: 'sha256:spec' },
	surface: { host: 'web', hostVersion: '1.0.0', hash: 'sha256:surface' },
	mount: { slot: 'board.sidebar' },
	ui: { protocol: 'a2ui/v1.0', catalogId: 'graft:web', components: [] },
	events: {},
	data,
	checks: [],
	refs: {
		slot: 'board.sidebar',
		capabilities: [],
		scopes: [],
		catalog: {},
	},
	provenance: { compiler: 'handwritten' },
});

describe('pure subscription helpers and applySubscriptionPatch', () => {
	it('identifies live data sources and modes and re-exports from runtime', () => {
		expect(runtimeIsLiveDataSource).toBe(isLiveDataSource);
		expect(runtimeDataSourceSubscriptionMode).toBe(dataSourceSubscriptionMode);
		expect(runtimeApplySubscriptionPatch).toBe(applySubscriptionPatch);

		expect(isLiveDataSource(undefined)).toBe(false);
		expect(isLiveDataSource({ call: 'tasks.list' })).toBe(false);
		expect(isLiveDataSource({ call: 'tasks.list', live: false })).toBe(false);
		expect(isLiveDataSource({ call: 'tasks.list', live: true })).toBe(true);
		expect(isLiveDataSource({ call: 'tasks.list', live: { mode: 'patch' } })).toBe(true);

		expect(dataSourceSubscriptionMode({ call: 'tasks.list', live: true })).toBeUndefined();
		expect(dataSourceSubscriptionMode({ call: 'tasks.list', live: { mode: 'patch' } })).toBe('patch');
	});

	it('applies add, replace, and remove immutably across objects, arrays, and RFC 6901 escapes', () => {
		const original = {
			items: [{ id: '1', title: 'First' }],
			'a/b': { 'c~d': 'old' },
		};
		const snapshotBefore = JSON.stringify(original);

		const res = applySubscriptionPatch(original, [
			{ op: 'add', path: '/items/-', value: { id: '2', title: 'Second' } },
			{ op: 'replace', path: '/items/0/title', value: 'Updated First' },
			{ op: 'replace', path: '/a~1b/c~0d', value: 'new' },
			{ op: 'add', path: '/count', value: 2 },
			{ op: 'remove', path: '/items/1' },
		]);

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.value).toEqual({
				items: [{ id: '1', title: 'Updated First' }],
				'a/b': { 'c~d': 'new' },
				count: 2,
			});
		}
		// Original must never be mutated.
		expect(JSON.stringify(original)).toBe(snapshotBefore);
	});

	it('supports root replacement and rejects root removal, missing targets, prototype pollution, non-canonical indices, and excess ops', () => {
		expect(applySubscriptionPatch(undefined, [{ op: 'replace', path: '', value: { ok: true } }])).toEqual({
			ok: true,
			value: { ok: true },
		});
		expect(applySubscriptionPatch({ a: 1 }, [{ op: 'remove', path: '' }]).ok).toBe(false);
		expect(applySubscriptionPatch({ a: 1 }, [{ op: 'replace', path: '/missing', value: 2 }]).ok).toBe(false);
		expect(applySubscriptionPatch({ a: 1 }, [{ op: 'remove', path: '/missing' }]).ok).toBe(false);
		expect(applySubscriptionPatch({ items: ['a'] }, [{ op: 'replace', path: '/items/01', value: 'b' }]).ok).toBe(false);
		expect(applySubscriptionPatch({ items: ['a'] }, [{ op: 'add', path: '/items/5', value: 'b' }]).ok).toBe(false);
		expect(applySubscriptionPatch({ a: 1 }, []).ok).toBe(false);

		// Prototype pollution paths and values must fail closed without touching Object.prototype.
		expect(applySubscriptionPatch({}, [{ op: 'add', path: '/__proto__/polluted', value: true }]).ok).toBe(false);
		expect(applySubscriptionPatch({}, [{ op: 'add', path: '/constructor', value: {} }]).ok).toBe(false);
		expect(applySubscriptionPatch({}, [{ op: 'add', path: '/prototype', value: {} }]).ok).toBe(false);
		const evilValue = JSON.parse('{"__proto__": {"polluted": true}}');
		expect(applySubscriptionPatch({}, [{ op: 'add', path: '/nested', value: evilValue }]).ok).toBe(false);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();

		// Over MAX_SUBSCRIPTION_PATCH_OPS must fail closed.
		const tooMany = Array.from({ length: MAX_SUBSCRIPTION_PATCH_OPS + 1 }, (_, i) => ({
			op: 'add' as const,
			path: `/k${i}`,
			value: i,
		}));
		expect(applySubscriptionPatch({}, tooMany).ok).toBe(false);
	});
});

describe('processSubscriptionEvent', () => {
	it('projects undeclared fields on snapshot and converts stripping patches to snapshots when allowed, or fails closed when snapshot mode is disallowed', () => {
		const snap = processSubscriptionEvent(listCapability, undefined, {
			type: 'snapshot',
			data: { items: [{ id: '1', title: 'Task 1', secretToken: 'leak' }], internal: 'hidden' },
		});
		expect(snap.ok).toBe(true);
		if (snap.ok) {
			expect(snap.event).toEqual({
				type: 'snapshot',
				data: { items: [{ id: '1', title: 'Task 1' }] },
			});
		}

		// Patch introducing undeclared property on a snapshot+patch capability falls back to projected snapshot.
		const patchedWithExtra = processSubscriptionEvent(
			listCapability,
			{ items: [{ id: '1', title: 'Task 1' }] },
			{
				type: 'patch',
				ops: [{ op: 'add', path: '/items/-', value: { id: '2', title: 'Task 2', leaked: 'secret' } }],
			},
		);
		expect(patchedWithExtra.ok).toBe(true);
		if (patchedWithExtra.ok) {
			expect(patchedWithExtra.event).toEqual({
				type: 'snapshot',
				data: {
					items: [
						{ id: '1', title: 'Task 1' },
						{ id: '2', title: 'Task 2' },
					],
				},
			});
		}

		// Same patch on a patch-only capability fails closed with graft_drift rather than leaking undeclared fields.
		const patchOnlyExtra = processSubscriptionEvent(
			surface.capabilities['tasks.patchOnly']!,
			{ items: [{ id: '1', title: 'Task 1' }] },
			{
				type: 'patch',
				ops: [{ op: 'add', path: '/items/-', value: { id: '2', title: 'Task 2', leaked: 'secret' } }],
			},
		);
		expect(patchOnlyExtra.ok).toBe(false);
		if (!patchOnlyExtra.ok) {
			expect(patchOnlyExtra.error.code).toBe('graft_drift');
		}
	});
});

describe('createSubscriptionGateway', () => {
	const expectRefusalCode = async (fn: () => Promise<unknown>, code: string) => {
		try {
			await fn();
			expect.unreachable(`Expected refusal code ${code}`);
		} catch (error) {
			expect(error).toBeInstanceOf(SubscriptionError);
			expect((error as SubscriptionError).code).toBe(code);
		}
	};

	it('enforces all subscription admission guards (safeMode, audience, build refs, live refs, subscribable, userActivation, previewable, mode, grants, input schema, maxSubscribers)', async () => {
		const refusals: string[] = [];
		const build = makeBuild({
			tasks: { call: 'tasks.list', live: true },
			notLive: { call: 'tasks.nonLive' },
			staticRead: { call: 'tasks.static', live: true },
			writeAttempt: { call: 'tasks.write', live: true },
			gestureAttempt: { call: 'tasks.gesture', live: true },
			noPreview: { call: 'tasks.noPreview', live: true },
		});
		const transport: SubscriptionTransport = () => () => {};

		// Safe mode blocks everything.
		const safeGw = createSubscriptionGateway({
			build,
			surface,
			format: stubFormat,
			audience: ['member'],
			policy: { grant: ['tasks:read'], viewerRoles: ['member'], safeMode: true },
			transport,
			onRefusal: (r) => refusals.push(r.code),
		});
		await expectRefusalCode(() => safeGw.subscribe('tasks.list', {}, { onEvent: () => {} }), 'graft_safe_mode');

		// Audience mismatch blocks.
		const gw = createSubscriptionGateway({
			build,
			surface,
			format: stubFormat,
			audience: ['member'],
			policy: { grant: ['tasks:read'], viewerRoles: ['viewer'], readOnly: true },
			transport,
			onRefusal: (r) => refusals.push(r.code),
		});
		await expectRefusalCode(() => gw.subscribe('tasks.list', {}, { onEvent: () => {} }), 'graft_not_allowed');

		// Switch viewer to member; test capability/subscription/guard refusals.
		gw.updatePolicy({ viewerRoles: ['member'] });
		await expectRefusalCode(() => gw.subscribe('tasks.unknown', {}, { onEvent: () => {} }), 'graft_capability_not_in_build');
		await expectRefusalCode(() => gw.subscribe('tasks.nonLive', {}, { onEvent: () => {} }), 'graft_subscription_not_in_build');
		await expectRefusalCode(() => gw.subscribe('tasks.static', {}, { onEvent: () => {} }), 'graft_not_subscribable');
		await expectRefusalCode(() => gw.subscribe('tasks.write', {}, { onEvent: () => {} }), 'graft_not_subscribable');
		await expectRefusalCode(() => gw.subscribe('tasks.gesture', {}, { onEvent: () => {} }), 'graft_user_activation_required');
		await expectRefusalCode(() => gw.subscribe('tasks.noPreview', {}, { onEvent: () => {} }), 'graft_preview_not_allowed');

		// Turn off readOnly; test mode, grant, input, and subscriber limit.
		gw.updatePolicy({ readOnly: false, grant: [] });
		await expectRefusalCode(() => gw.subscribe('tasks.list', {}, { onEvent: () => {} }), 'graft_not_granted');

		gw.updatePolicy({ grant: ['tasks:read'] });
		await expectRefusalCode(() => gw.subscribe('tasks.list', { boardId: '' }, { onEvent: () => {} }), 'graft_invalid_input');
		await expectRefusalCode(
			() => gw.subscribe('tasks.list', JSON.parse('{"__proto__": {"x": 1}}'), { onEvent: () => {} }),
			'graft_invalid_input',
		);

		const unsub1 = await gw.subscribe('tasks.list', { boardId: 'b1' }, { onEvent: () => {} });
		const unsub2 = await gw.subscribe('tasks.list', { boardId: 'b2' }, { onEvent: () => {} });
		expect(gw.activeCount('tasks.list')).toBe(2);
		await expectRefusalCode(() => gw.subscribe('tasks.list', { boardId: 'b3' }, { onEvent: () => {} }), 'graft_subscriber_limit');
		unsub1();
		unsub2();
		expect(gw.activeCount()).toBe(0);
		expect(refusals).toContain('graft_safe_mode');
		expect(refusals).toContain('graft_subscriber_limit');
	});

	it('enforces output projection, drift hooks, maxOutputBytes, minIntervalMs, rateLimit, and seedValue for patches', async () => {
		let now = 1000;
		const events: SubscriptionEvent[] = [];
		const errors: SubscriptionError[] = [];
		const drifts: Array<{ cap: string; details: string[] }> = [];
		let pushFn: ((event: SubscriptionEvent) => void) | undefined;

		const gw = createSubscriptionGateway({
			build: makeBuild({ tasks: { call: 'tasks.list', live: true } }),
			surface,
			format: stubFormat,
			policy: { grant: ['tasks:read'] },
			now: () => now,
			onDrift: (cap, details) => drifts.push({ cap, details }),
			transport: (_cap, _input, push) => {
				pushFn = push;
				return () => {};
			},
		});

		await gw.subscribe(
			'tasks.list',
			{ boardId: 'b1' },
			{
				onEvent: (ev) => events.push(ev),
				onError: (err) => errors.push(err),
			},
		);

		// Seed initial value, then apply a clean patch.
		gw.seedValue('tasks.list', { boardId: 'b1' }, { items: [{ id: '1', title: 'Initial' }] });
		pushFn!({ type: 'patch', ops: [{ op: 'replace', path: '/items/0/title', value: 'Patched' }] });
		expect(events).toHaveLength(1);
		expect(events[0]!.type).toBe('patch');

		// Immediate second push hits minIntervalMs (100ms) -> graft_cooldown.
		pushFn!({ type: 'invalidate' });
		expect(errors.at(-1)?.code).toBe('graft_cooldown');

		// Advance past cooldown -> schema drift payload rejected & onDrift notified.
		now += 150;
		pushFn!({ type: 'snapshot', data: { items: 'not-an-array' } });
		expect(errors.at(-1)?.code).toBe('graft_drift');
		expect(drifts).toHaveLength(1);
		expect(drifts[0]!.cap).toBe('tasks.list');

		// Advance past cooldown -> oversized payload hits maxOutputBytes (512).
		now += 150;
		pushFn!({ type: 'snapshot', data: { items: [{ id: '1', title: 'x'.repeat(600) }] } });
		expect(errors.at(-1)?.code).toBe('graft_output_too_large');

		// 3 calls already succeeded/counted in 1000ms window -> 4th hits rateLimit (maxCalls: 3).
		now += 150;
		pushFn!({ type: 'invalidate' });
		expect(errors.at(-1)?.code).toBe('graft_rate_limited');
	});

	it('revokes live subscriptions immediately on safeMode, grant narrowing, audience change, and handles async transport-open race', async () => {
		const cleanups: ReturnType<typeof vi.fn>[] = [];
		const revocations: SubscriptionRevocation[] = [];
		const received: SubscriptionEvent[] = [];
		let pushActive: ((event: SubscriptionEvent) => void) | undefined;

		const gw = createSubscriptionGateway({
			build: makeBuild({ tasks: { call: 'tasks.list', live: true } }),
			surface,
			format: stubFormat,
			audience: ['member', 'admin'],
			policy: { grant: ['tasks:read'], viewerRoles: ['member'] },
			transport: (_cap, _input, push) => {
				pushActive = push;
				const cleanup = vi.fn();
				cleanups.push(cleanup);
				return cleanup;
			},
		});

		await gw.subscribe(
			'tasks.list',
			{},
			{
				onEvent: (ev) => received.push(ev),
				onRevoke: (rev) => revocations.push(rev),
			},
		);

		// Revoke via grant narrowing -> cleanup called once, late pushes silently dropped.
		gw.updatePolicy({ grant: [] });
		expect(cleanups[0]).toHaveBeenCalledTimes(1);
		expect(revocations.at(-1)).toMatchObject({ code: 'graft_not_granted', reason: 'grant_revoked' });
		expect(gw.activeCount()).toBe(0);
		pushActive!({ type: 'snapshot', data: { items: [] } });
		expect(received).toHaveLength(0);

		// Re-subscribe and revoke via audience change.
		gw.updatePolicy({ grant: ['tasks:read'] });
		await gw.subscribe('tasks.list', {}, { onEvent: (ev) => received.push(ev), onRevoke: (rev) => revocations.push(rev) });
		gw.updatePolicy({ viewerRoles: ['viewer'] });
		expect(revocations.at(-1)).toMatchObject({ code: 'graft_not_allowed', reason: 'audience_changed' });
		expect(gw.activeCount()).toBe(0);

		// Async transport-open race: enable safeMode while transport() promise is still pending!
		gw.updatePolicy({ viewerRoles: ['admin'] });
		let resolveTransport!: (cleanup: () => void) => void;
		const lateCleanup = vi.fn();
		let latePush: ((event: SubscriptionEvent) => void) | undefined;
		const raceGw = createSubscriptionGateway({
			build: makeBuild({ tasks: { call: 'tasks.list', live: true } }),
			surface,
			format: stubFormat,
			policy: { grant: ['tasks:read'] },
			transport: (_cap, _input, push) => {
				latePush = push;
				return new Promise((resolve) => {
					resolveTransport = resolve;
				});
			},
		});

		const raceRevocations: SubscriptionRevocation[] = [];
		const raceEvents: SubscriptionEvent[] = [];
		const pendingSub = raceGw.subscribe(
			'tasks.list',
			{},
			{
				onEvent: (ev) => raceEvents.push(ev),
				onRevoke: (rev) => raceRevocations.push(rev),
			},
		);

		// Safe mode toggles ON before transport finishes opening.
		raceGw.updatePolicy({ safeMode: true });
		expect(raceRevocations).toHaveLength(1);
		expect(raceRevocations[0]).toMatchObject({ code: 'graft_safe_mode', reason: 'safe_mode' });

		// Transport now finishes opening -> gateway MUST invoke lateCleanup immediately and ignore pushes.
		resolveTransport(lateCleanup);
		const unsub = await pendingSub;
		expect(lateCleanup).toHaveBeenCalledTimes(1);
		latePush!({ type: 'snapshot', data: { items: [] } });
		expect(raceEvents).toHaveLength(0);
		unsub();
		expect(lateCleanup).toHaveBeenCalledTimes(1);
	});

	it('covers remaining refusal codes (graft_subscription_mode_unsupported, graft_subscription_revoked) and rejects invalid maxSubscribers', async () => {
		const revocations: SubscriptionRevocation[] = [];
		const badMaxCap: Capability = {
			...listCapability,
			subscription: { modes: ['snapshot'], maxSubscribers: Number.NaN },
		};
		const extendedSurface: Surface = {
			...surface,
			capabilities: {
				...surface.capabilities,
				'tasks.badMax': badMaxCap,
			},
		};
		const gw = createSubscriptionGateway({
			build: makeBuild({
				patchOnly: { call: 'tasks.patchOnly', live: true },
				noPreview: { call: 'tasks.noPreview', live: true },
				badMax: { call: 'tasks.badMax', live: true },
			}),
			surface: extendedSurface,
			format: stubFormat,
			policy: { grant: ['tasks:read'], readOnly: false },
			transport: () => () => {},
		});

		await expectRefusalCode(
			() => gw.subscribe('tasks.patchOnly', {}, { onEvent: () => {} }, { mode: 'snapshot' }),
			'graft_subscription_mode_unsupported',
		);

		await expectRefusalCode(() => gw.subscribe('tasks.badMax', {}, { onEvent: () => {} }), 'graft_subscriber_limit');

		await gw.subscribe('tasks.noPreview', {}, { onEvent: () => {}, onRevoke: (rev) => revocations.push(rev) });
		gw.updatePolicy({ readOnly: true });
		expect(revocations.at(-1)).toMatchObject({ code: 'graft_subscription_revoked', reason: 'host_closed' });
		expect(gw.activeCount()).toBe(0);
	});

	it('blocks strict RFC 6901/6902 violations, cyclic input/snapshot graphs, secret smuggling, maxOutputBytes bypass, and unsanitized events', async () => {
		// Strict RFC 6901 tilde validation and RFC 6902 op key allowlist in applySubscriptionPatch.
		expect(applySubscriptionPatch({ a: 1 }, [{ op: 'remove', path: '/a', value: 'secret' } as never]).ok).toBe(false);
		expect(applySubscriptionPatch({ a: 1 }, [{ op: 'replace', path: '/a', value: 2, extra: true } as never]).ok).toBe(false);
		expect(applySubscriptionPatch({ 'a~2': 1 }, [{ op: 'replace', path: '/a~2', value: 2 }]).ok).toBe(false);
		expect(applySubscriptionPatch({ 'a~': 1 }, [{ op: 'replace', path: '/a~', value: 2 }]).ok).toBe(false);

		// Add+remove secret smuggling on patch-only capability MUST fail closed with graft_drift (never leak TOP_SECRET).
		const smugglePatchOnly = processSubscriptionEvent(
			surface.capabilities['tasks.patchOnly']!,
			{ items: [{ id: '1', title: 'Task 1' }] },
			{
				type: 'patch',
				ops: [
					{ op: 'add', path: '/items/0/secret', value: 'TOP_SECRET_TOKEN_999' },
					{ op: 'remove', path: '/items/0/secret' },
				],
			},
		);
		expect(smugglePatchOnly.ok).toBe(false);
		if (!smugglePatchOnly.ok) {
			expect(smugglePatchOnly.error.code).toBe('graft_drift');
		}

		// Same smuggling on snapshot+patch capability falls back to clean projected snapshot without leaking secret.
		const smuggleFallback = processSubscriptionEvent(
			listCapability,
			{ items: [{ id: '1', title: 'Task 1' }] },
			{
				type: 'patch',
				ops: [
					{ op: 'add', path: '/items/0/secret', value: 'TOP_SECRET_TOKEN_999' },
					{ op: 'remove', path: '/items/0/secret' },
				],
			},
		);
		expect(smuggleFallback.ok).toBe(true);
		if (smuggleFallback.ok) {
			expect(smuggleFallback.event.type).toBe('snapshot');
			expect(JSON.stringify(smuggleFallback.event)).not.toContain('TOP_SECRET_TOKEN_999');
		}

		// Valid multi-op patch touching only declared fields still delivers clean cloned patch ops.
		const addedItem = { id: '2', title: 'Initial' };
		const cleanMultiOp = processSubscriptionEvent(
			surface.capabilities['tasks.patchOnly']!,
			{ items: [{ id: '1', title: 'Task 1' }] },
			{
				type: 'patch',
				ops: [
					{ op: 'add', path: '/items/-', value: addedItem },
					{ op: 'replace', path: '/items/1/title', value: 'Updated' },
				],
				secretEventField: 'EVENT_LEAK',
			} as unknown as SubscriptionEvent,
		);
		expect(cleanMultiOp.ok).toBe(true);
		addedItem.title = 'MUTATED_AFTER_PUSH';
		if (cleanMultiOp.ok) {
			expect(cleanMultiOp.event).toEqual({
				type: 'patch',
				ops: [
					{ op: 'add', path: '/items/-', value: { id: '2', title: 'Initial' } },
					{ op: 'replace', path: '/items/1/title', value: 'Updated' },
				],
			});
			expect(JSON.stringify(cleanMultiOp.event)).not.toContain('EVENT_LEAK');
			expect(JSON.stringify(cleanMultiOp.event)).not.toContain('MUTATED_AFTER_PUSH');
		}

		// Patch maxOutputBytes bypass (huge intermediate op + tiny final op) MUST fail with graft_output_too_large.
		const oversizedPatch = processSubscriptionEvent(
			listCapability,
			{ items: [{ id: '1', title: 'Task 1' }] },
			{
				type: 'patch',
				ops: [
					{ op: 'replace', path: '/items/0/title', value: 'X'.repeat(50_000) },
					{ op: 'replace', path: '/items/0/title', value: 'tiny' },
				],
			},
			{ maxOutputBytes: 128 },
		);
		expect(oversizedPatch.ok).toBe(false);
		if (!oversizedPatch.ok) {
			expect(oversizedPatch.error.code).toBe('graft_output_too_large');
		}

		// Extra op property on patch fails closed.
		const extraOpField = processSubscriptionEvent(
			listCapability,
			{ items: [{ id: '1', title: 'Task 1' }] },
			{
				type: 'patch',
				ops: [{ op: 'replace', path: '/items/0/title', value: 'B', secretOpField: 'OP_LEAK' } as never],
			},
		);
		expect(extraOpField.ok).toBe(false);
		if (!extraOpField.ok) {
			expect(extraOpField.error.code).toBe('graft_drift');
		}

		// Unsanitized invalidate with __proto__ fails closed; extra keys are stripped; maxOutputBytes enforced.
		const protoInvalidate = processSubscriptionEvent(
			listCapability,
			undefined,
			JSON.parse('{"type":"invalidate","reason":"ok","secret":"LEAK","__proto__":{"pwn":1}}'),
		);
		expect(protoInvalidate.ok).toBe(false);
		if (!protoInvalidate.ok) {
			expect(protoInvalidate.error.code).toBe('graft_drift');
		}

		const extraInvalidate = processSubscriptionEvent(listCapability, undefined, {
			type: 'invalidate',
			reason: 'ok',
			seq: 3,
			secret: 'LEAK',
		} as unknown as SubscriptionEvent);
		expect(extraInvalidate.ok).toBe(true);
		if (extraInvalidate.ok) {
			expect(extraInvalidate.event).toEqual({ type: 'invalidate', reason: 'ok', seq: 3 });
			expect(JSON.stringify(extraInvalidate.event)).not.toContain('LEAK');
		}

		const hugeInvalidate = processSubscriptionEvent(
			listCapability,
			undefined,
			{ type: 'invalidate', reason: 'r'.repeat(600) },
			{ maxOutputBytes: 128 },
		);
		expect(hugeInvalidate.ok).toBe(false);
		if (!hugeInvalidate.ok) {
			expect(hugeInvalidate.error.code).toBe('graft_output_too_large');
		}

		// Cyclic snapshot fails closed with graft_drift instead of coercing to null.
		const openCap: Capability = {
			kind: 'read',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes: ['tasks:read'],
			subscription: { modes: ['snapshot'] },
		};
		const cyclicSnap: Record<string, unknown> = {};
		cyclicSnap.a = cyclicSnap;
		const cyclicSnapRes = processSubscriptionEvent(openCap, undefined, { type: 'snapshot', data: cyclicSnap });
		expect(cyclicSnapRes.ok).toBe(false);
		if (!cyclicSnapRes.ok) {
			expect(cyclicSnapRes.error.code).toBe('graft_drift');
		}

		// Cyclic input to subscribe() fails cleanly with SubscriptionError('graft_invalid_input') instead of RangeError.
		const openSurface: Surface = {
			...surface,
			capabilities: { ...surface.capabilities, 'tasks.open': openCap },
		};
		const openGw = createSubscriptionGateway({
			build: makeBuild({ open: { call: 'tasks.open', live: true } }),
			surface: openSurface,
			format: stubFormat,
			policy: { grant: ['tasks:read'] },
			transport: () => () => {},
		});
		const cyclicInput: Record<string, unknown> = {};
		cyclicInput.self = cyclicInput;
		await expectRefusalCode(() => openGw.subscribe('tasks.open', cyclicInput, { onEvent: () => {} }), 'graft_invalid_input');
	});

	it('isolates throwing cleanup() and onRevoke() callbacks so updatePolicy() and dispose() close every remaining subscription', async () => {
		const pushes: Array<(event: SubscriptionEvent) => void> = [];
		const sub2Cleanup = vi.fn();
		const sub2Revoke = vi.fn();
		const sub2Events: SubscriptionEvent[] = [];
		let subCount = 0;

		const gw = createSubscriptionGateway({
			build: makeBuild({ tasks: { call: 'tasks.list', live: true } }),
			surface,
			format: stubFormat,
			policy: { grant: ['tasks:read'] },
			transport: (_cap, _input, push) => {
				pushes.push(push);
				const idx = subCount++;
				if (idx === 0) {
					return () => {
						throw new Error('sub1 cleanup crashed');
					};
				}
				return sub2Cleanup;
			},
		});

		await gw.subscribe(
			'tasks.list',
			{ boardId: 'b1' },
			{
				onEvent: () => {},
				onRevoke: () => {
					throw new Error('sub1 onRevoke crashed');
				},
			},
		);
		await gw.subscribe(
			'tasks.list',
			{ boardId: 'b2' },
			{
				onEvent: (ev) => sub2Events.push(ev),
				onRevoke: sub2Revoke,
			},
		);

		// Safe mode MUST still close and revoke sub2 even though sub1's cleanup and onRevoke throw.
		expect(() => gw.updatePolicy({ safeMode: true })).not.toThrow();
		expect(gw.activeCount()).toBe(0);
		expect(sub2Cleanup).toHaveBeenCalledTimes(1);
		expect(sub2Revoke).toHaveBeenCalledTimes(1);
		expect(sub2Revoke.mock.calls[0]?.[0]).toMatchObject({ code: 'graft_safe_mode', reason: 'safe_mode' });

		// Late pushes under safeMode are dropped.
		pushes[1]!({ type: 'snapshot', data: { items: [{ id: '1', title: 'LEAKED_UNDER_SAFE_MODE' }] } });
		expect(sub2Events).toHaveLength(0);

		// Same isolation guarantee for dispose().
		gw.updatePolicy({ safeMode: false });
		subCount = 0;
		const sub2DisposeCleanup = vi.fn();
		const disposeGw = createSubscriptionGateway({
			build: makeBuild({ tasks: { call: 'tasks.list', live: true } }),
			surface,
			format: stubFormat,
			policy: { grant: ['tasks:read'] },
			transport: () => {
				const idx = subCount++;
				if (idx === 0) {
					return () => {
						throw new Error('sub1 dispose crash');
					};
				}
				return sub2DisposeCleanup;
			},
		});
		await disposeGw.subscribe('tasks.list', { boardId: 'b1' }, { onEvent: () => {} });
		await disposeGw.subscribe('tasks.list', { boardId: 'b2' }, { onEvent: () => {} });
		expect(() => disposeGw.dispose()).not.toThrow();
		expect(disposeGw.activeCount()).toBe(0);
		expect(sub2DisposeCleanup).toHaveBeenCalledTimes(1);
	});

	it('blocks intermediate schema-violating patch ops (array-in-scalar and wrong-type smuggling)', () => {
		const countedPatchOnly: Capability = {
			kind: 'read',
			input: { type: 'object' },
			output: {
				type: 'object',
				required: ['items', 'count'],
				additionalProperties: false,
				properties: {
					count: { type: 'integer' },
					items: {
						type: 'array',
						items: {
							type: 'object',
							required: ['id', 'title'],
							additionalProperties: false,
							properties: {
								id: { type: 'string' },
								title: { type: 'string' },
							},
						},
					},
				},
			},
			scopes: ['tasks:read'],
			subscription: { modes: ['patch'] },
		};
		const countedSnapAndPatch: Capability = {
			...countedPatchOnly,
			subscription: { modes: ['snapshot', 'patch'] },
		};
		const baseDoc = { count: 1, items: [{ id: '1', title: 'Initial' }] };

		const attackPatches: Array<{ label: string; secret: string; ops: SubscriptionEvent }> = [
			{
				label: 'array-of-undeclared-objects in string field',
				secret: 'BEARER_999',
				ops: {
					type: 'patch',
					ops: [
						{ op: 'replace', path: '/items/0/title', value: [{ secretToken: 'BEARER_999', password: 'pw' }] },
						{ op: 'replace', path: '/items/0/title', value: 'Clean' },
					],
				},
			},
			{
				label: 'string array in string field',
				secret: 'ARR_SECRET_LEAK',
				ops: {
					type: 'patch',
					ops: [
						{ op: 'replace', path: '/items/0/title', value: ['ARR_SECRET_LEAK'] },
						{ op: 'replace', path: '/items/0/title', value: 'Clean' },
					],
				},
			},
			{
				label: 'string in integer field',
				secret: 'COUNT_SECRET_LEAK',
				ops: {
					type: 'patch',
					ops: [
						{ op: 'replace', path: '/count', value: 'COUNT_SECRET_LEAK' },
						{ op: 'replace', path: '/count', value: 2 },
					],
				},
			},
		];

		for (const attack of attackPatches) {
			// Patch-only capability MUST fail closed with graft_drift.
			const patchOnlyRes = processSubscriptionEvent(countedPatchOnly, baseDoc, attack.ops);
			expect(patchOnlyRes.ok, attack.label).toBe(false);
			if (!patchOnlyRes.ok) {
				expect(patchOnlyRes.error.code).toBe('graft_drift');
			}

			// Snapshot+patch capability MUST fall back to clean projected snapshot and never leak the intermediate secret.
			const fallbackRes = processSubscriptionEvent(countedSnapAndPatch, baseDoc, attack.ops);
			expect(fallbackRes.ok, attack.label).toBe(true);
			if (fallbackRes.ok) {
				expect(fallbackRes.event.type).toBe('snapshot');
				expect(JSON.stringify(fallbackRes.event)).not.toContain(attack.secret);
			}
		}
	});

	it('prevents subscribe() input TOCTOU via getters and async post-call input mutation', async () => {
		const transportReceived: unknown[] = [];
		const gw = createSubscriptionGateway({
			build: makeBuild({ tasks: { call: 'tasks.list', live: true } }),
			surface,
			format: stubFormat,
			policy: { grant: ['tasks:read'] },
			transport: async (_cap, input) => {
				// Yield a microtask so caller post-call mutation runs before transport reads input.
				await Promise.resolve();
				transportReceived.push(structuredClone(input));
				return () => {};
			},
		});

		// Getter TOCTOU: getter returns 'safe-board' on read 1 and '' on later reads.
		let reads = 0;
		const getterInput = {
			get boardId() {
				reads += 1;
				return reads === 1 ? 'safe-board' : '';
			},
		};
		const unsub1 = await gw.subscribe('tasks.list', getterInput, { onEvent: () => {} });
		expect(reads).toBe(1);
		expect(transportReceived[0]).toEqual({ boardId: 'safe-board' });

		// Async post-call mutation: caller mutates boardId to '' before async transport resolves.
		const mutableInput = { boardId: 'allowed-board' };
		const subPromise = gw.subscribe('tasks.list', mutableInput, { onEvent: () => {} });
		mutableInput.boardId = '';
		const unsub2 = await subPromise;
		expect(transportReceived[1]).toEqual({ boardId: 'allowed-board' });

		unsub1();
		unsub2();
	});

	it('isolates snapshot event.data from gateway currentValue and clones/validates initialData and seedValue', async () => {
		const events: SubscriptionEvent[] = [];
		const errors: SubscriptionError[] = [];
		let pushFn: ((event: SubscriptionEvent) => void) | undefined;

		const gw = createSubscriptionGateway({
			build: makeBuild({ tasks: { call: 'tasks.list', live: true } }),
			surface,
			format: stubFormat,
			policy: { grant: ['tasks:read'] },
			transport: (_cap, _input, push) => {
				pushFn = push;
				return () => {};
			},
		});

		let now = 1000;
		const isolatedGw = createSubscriptionGateway({
			build: makeBuild({ tasks: { call: 'tasks.list', live: true } }),
			surface,
			format: stubFormat,
			policy: { grant: ['tasks:read'] },
			now: () => now,
			transport: (_cap, _input, push) => {
				pushFn = push;
				return () => {};
			},
		});

		// Caller mutates initialData after subscribe() -> gateway state must remain uncorrupted.
		const initialData = { items: [{ id: '1', title: 'Initial' }] };
		await isolatedGw.subscribe(
			'tasks.list',
			{ boardId: 'b1' },
			{
				onEvent: (ev) => {
					events.push(ev);
					if (ev.type === 'snapshot') {
						const data = ev.data as { items: Array<Record<string, unknown>>; self?: unknown };
						// Mutate and inject cycle into delivered event.data.
						data.items[0]!.injected = 'POISON';
						data.self = data;
					}
				},
				onError: (err) => errors.push(err),
			},
			{ initialData },
		);
		(initialData.items[0] as Record<string, unknown>).poison = 'CALLER_MUTATION';

		// First patch against initialData must still deliver a clean patch (no CALLER_MUTATION).
		pushFn!({ type: 'patch', ops: [{ op: 'replace', path: '/items/0/title', value: 'Patched 1' }] });
		expect(events).toHaveLength(1);
		expect(events[0]!.type).toBe('patch');
		expect(errors).toHaveLength(0);

		// Deliver snapshot (callback poisons & creates cycle on ev.data), then push clean patch -> must succeed as patch!
		now += 1100;
		pushFn!({ type: 'snapshot', data: { items: [{ id: '1', title: 'Snap' }] } });
		expect(events).toHaveLength(2);
		expect(events[1]!.type).toBe('snapshot');

		now += 1100;
		pushFn!({ type: 'patch', ops: [{ op: 'replace', path: '/items/0/title', value: 'After Poisoned Snap' }] });
		expect(errors).toHaveLength(0);
		expect(events).toHaveLength(3);
		expect(events[2]!.type).toBe('patch');

		// Also verify patch-to-snapshot fallback isolates event.data from nextValue.
		now += 1100;
		pushFn!({
			type: 'patch',
			ops: [{ op: 'add', path: '/items/-', value: { id: '2', title: 'Extra', leaked: 'secret' } }],
		});
		expect(events[3]!.type).toBe('snapshot');
		now += 1100;
		pushFn!({ type: 'patch', ops: [{ op: 'replace', path: '/items/1/title', value: 'After Fallback Poison' }] });
		expect(errors).toHaveLength(0);
		expect(events[4]!.type).toBe('patch');

		// seedValue isolates caller mutations and rejects cyclic/invalid input and value cleanly with graft_invalid_input.
		const seeded = { items: [{ id: '1', title: 'Seeded' }] };
		isolatedGw.seedValue('tasks.list', { boardId: 'b1' }, seeded);
		(seeded.items[0] as Record<string, unknown>).injected = 'SEED_MUTATION';
		now += 1100;
		pushFn!({ type: 'patch', ops: [{ op: 'replace', path: '/items/0/title', value: 'Patched Seed' }] });
		expect(errors).toHaveLength(0);
		expect(events[5]!.type).toBe('patch');

		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => isolatedGw.seedValue('tasks.list', cyclic, { items: [] })).toThrow(SubscriptionError);
		try {
			isolatedGw.seedValue('tasks.list', cyclic, { items: [] });
		} catch (error) {
			expect((error as SubscriptionError).code).toBe('graft_invalid_input');
		}
		expect(() => isolatedGw.seedValue('tasks.list', { boardId: 'b1' }, cyclic)).toThrow(SubscriptionError);
		await expectRefusalCode(
			() => gw.subscribe('tasks.list', { boardId: 'b2' }, { onEvent: () => {} }, { initialData: cyclic }),
			'graft_invalid_input',
		);

		isolatedGw.dispose();
		gw.dispose();
	});
});
