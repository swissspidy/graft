import { describe, expect, it, vi } from 'vitest';
import { SubscriptionError, type Build, type SubscriptionUpdate } from '@swissspidy/graft-core';
import {
	createBroadcastTransport,
	createDemoBoardSurface,
	createWebGateway,
	defineWebSurface,
	GatewayRefusalError,
} from '../src/index.ts';
import { createDemoCustomizations } from '../../fixtures/demo/shared.ts';

describe('web 9-step capability gateway & live subscriptions', () => {
	it('enforces exact 9-step precedence including spoofed refs, preview guards, role scopes, userActivation, and zero-spend AI preflight', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue, aiTriageBrief } = await createDemoCustomizations(surface);

		// Spoof build.refs to claim tasks.create is used when the build does NOT use it
		const spoofedBuild = structuredClone(liveTaskQueue.build);
		spoofedBuild.refs.capabilities.push('tasks.create');

		const handlerCalls: string[] = [];
		const gw = createWebGateway({
			customizationId: 'live-task-queue',
			build: spoofedBuild,
			surface,
			audience: ['viewer', 'member', 'admin'],
			grant: ['tasks:read', 'tasks:write'],
			viewerRoles: ['member'],
			handlers: {
				'tasks.list': () => {
					handlerCalls.push('tasks.list');
					return { tasks: [{ id: '1', title: 'T1', status: 'open', secretLeak: 'hidden' }] };
				},
				'tasks.create': () => {
					handlerCalls.push('tasks.create');
					return { id: '2', title: 'T2', status: 'open' };
				},
				'tasks.update_status': () => {
					handlerCalls.push('tasks.update_status');
					return { id: '1', status: 'done', previous_status: 'open' };
				},
			},
		});

		// Step 1: live extractRefs rejects spoofed capability not in build
		await expect(gw.call('tasks.create', { title: 'Nope' })).rejects.toMatchObject({
			code: 'graft_capability_not_in_build',
		});

		// Valid read projects out undeclared secret fields
		const res = (await gw.call('tasks.list', {})) as { tasks: Array<Record<string, unknown>> };
		expect(res.tasks[0]).toEqual({ id: '1', title: 'T1', status: 'open' });
		expect('secretLeak' in res.tasks[0]!).toBe(false);

		// Step 3: preview read-only blocks writes
		gw.updatePolicy({ readOnly: true });
		await expect(gw.call('tasks.update_status', { id: '1', status: 'done' })).rejects.toMatchObject({
			code: 'graft_preview_read_only',
		});
		gw.updatePolicy({ readOnly: false });

		// Step 4: viewer role downgrade refuses write scope
		gw.updatePolicy({ viewerRoles: ['viewer'] });
		await expect(gw.call('tasks.update_status', { id: '1', status: 'done' })).rejects.toMatchObject({
			code: 'graft_not_granted',
		});

		// Step 4: audience mismatch
		gw.updatePolicy({ viewerRoles: ['guest'] });
		await expect(gw.call('tasks.list', {})).rejects.toMatchObject({
			code: 'graft_audience_denied',
		});
		gw.updatePolicy({ viewerRoles: ['member'] });

		// Step 5: invalid input & prototype pollution key rejected
		await expect(gw.call('tasks.update_status', { id: '', status: 'done' })).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});
		const polluted = JSON.parse('{"id":"1","status":"done","__proto__":{"polluted":true}}') as Record<string, unknown>;
		await expect(gw.call('tasks.update_status', polluted)).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});

		// Safe mode hard stop
		gw.updatePolicy({ safeMode: true });
		await expect(gw.call('tasks.list', {})).rejects.toMatchObject({
			code: 'graft_safe_mode',
		});
		gw.dispose();

		// Steps 2, 6, 7, 8 on ai-triage-brief (previewable: false, userActivation: true, AI allowance, cooldown)
		let nowMs = 10_000;
		let aiHandlerCount = 0;
		const aiGw = createWebGateway({
			customizationId: 'ai-triage-brief',
			build: aiTriageBrief.build,
			surface,
			audience: ['member'],
			grant: ['tasks:read', 'ai.triage:read'],
			viewerRoles: ['member'],
			aiAllowance: { enabled: false, maxCalls: 0 }, // Zero-spend default!
			now: () => nowMs,
			handlers: {
				'ai.summarize_tasks': () => {
					aiHandlerCount += 1;
					return { summary: `Run #${aiHandlerCount}`, count: 1 };
				},
			},
		});

		// Step 2: previewable: false refused BEFORE scopes even if grant is null
		aiGw.updatePolicy({ readOnly: true, grant: null });
		await expect(aiGw.call('ai.summarize_tasks', {}, { userActivated: true })).rejects.toMatchObject({
			code: 'graft_preview_not_allowed',
		});
		aiGw.updatePolicy({ readOnly: false, grant: ['tasks:read', 'ai.triage:read'] });

		// Step 6: userActivation required
		await expect(aiGw.call('ai.summarize_tasks', {}, { userActivated: false })).rejects.toMatchObject({
			code: 'graft_user_activation_required',
		});

		// Step 7: AI zero-spend refusal does NOT burn cooldown or invoke handler
		await expect(aiGw.call('ai.summarize_tasks', {}, { userActivated: true })).rejects.toMatchObject({
			code: 'graft_ai_not_configured',
		});
		expect(aiHandlerCount).toBe(0);

		// Enable explicit allowance of 1 call -> succeeds immediately (proving Step 7 did NOT mutate cooldown!)
		aiGw.updatePolicy({ aiAllowance: { enabled: true, maxCalls: 1 } });
		const firstAi = await aiGw.call('ai.summarize_tasks', {}, { userActivated: true });
		expect(firstAi).toEqual({ summary: 'Run #1', count: 1 });
		expect(aiHandlerCount).toBe(1);

		// Step 7 budget exceeded checked before Step 8 cooldown!
		await expect(aiGw.call('ai.summarize_tasks', {}, { userActivated: true })).rejects.toMatchObject({
			code: 'graft_ai_budget_exceeded',
		});

		// Raise budget to 3, now Step 8 cooldown triggers until 1000ms elapses
		aiGw.updatePolicy({ aiAllowance: { enabled: true, maxCalls: 3 } });
		await expect(aiGw.call('ai.summarize_tasks', {}, { userActivated: true })).rejects.toMatchObject({
			code: 'graft_cooldown',
		});

		nowMs += 1500;
		const secondAi = await aiGw.call('ai.summarize_tasks', {}, { userActivated: true });
		expect(secondAi).toEqual({ summary: 'Run #2', count: 1 });
		expect(aiHandlerCount).toBe(2);
		aiGw.dispose();
	});

	it('enforces output schema drift detection and WS2 live subscription revocation on Safe Mode or scope loss', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);
		const transport = createBroadcastTransport('test-gw-sub', { BroadcastChannelImpl: undefined });
		const onDrift = vi.fn();

		const gw = createWebGateway({
			customizationId: 'live-task-queue',
			build: liveTaskQueue.build,
			surface,
			audience: ['viewer', 'member'],
			grant: ['tasks:read', 'tasks:write'],
			viewerRoles: ['member'],
			transport,
			onDrift,
			handlers: {
				'tasks.list': () => ({ tasks: 'not-an-array' }), // triggers graft_drift
			},
		});

		await expect(gw.call('tasks.list', {})).rejects.toBeInstanceOf(GatewayRefusalError);
		await expect(gw.call('tasks.list', {})).rejects.toMatchObject({ code: 'graft_drift' });
		expect(onDrift).toHaveBeenCalled();

		// Subscribe to live tasks.list
		const updates: SubscriptionUpdate[] = [];
		const unsub = await gw.subscribe('tasks.list', { boardId: 'main' }, (u) => updates.push(u));
		expect(gw.activeSubscriptions('tasks.list')).toBe(1);

		// Publish snapshot with extra undeclared field -> projected cleanly
		transport.publish('tasks.list', {
			type: 'snapshot',
			data: { tasks: [{ id: 't1', title: 'Projected', status: 'open', secret: 'nope' }] },
		});
		expect(updates).toEqual([
			{
				type: 'snapshot',
				data: { tasks: [{ id: 't1', title: 'Projected', status: 'open' }] },
			},
		]);

		// Safe Mode immediately revokes active subscription
		gw.updatePolicy({ safeMode: true });
		expect(gw.activeSubscriptions('tasks.list')).toBe(0);
		expect(updates[updates.length - 1]).toMatchObject({
			type: 'revoked',
			code: 'graft_safe_mode',
			reason: 'safe_mode',
		});

		// Subsequent publishes are not delivered
		transport.publish('tasks.list', {
			type: 'snapshot',
			data: { tasks: [{ id: 't2', title: 'After revoke', status: 'open' }] },
		});
		expect(updates).toHaveLength(2);

		unsub();
		gw.dispose();
		transport.close();
	});

	it('rejects non-enumerable __proto__, null-proto __proto__:undefined, non-plain objects, cycles, and NaN/Infinity in call() and normalizes/validates subscribe()', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);
		const transport = createBroadcastTransport('test-gw-input', { BroadcastChannelImpl: undefined });

		const gw = createWebGateway({
			customizationId: 'live-task-queue',
			build: liveTaskQueue.build,
			surface,
			audience: ['viewer', 'member'],
			grant: ['tasks:read', 'tasks:write'],
			viewerRoles: ['member'],
			transport,
			handlers: {
				'tasks.list': () => ({ tasks: [] }),
				'tasks.update_status': () => ({ id: '1', status: 'done', previous_status: 'open' }),
			},
		});

		const nonEnumProto = { id: '1', status: 'done' };
		Object.defineProperty(nonEnumProto, '__proto__', { value: { polluted: true }, enumerable: false });
		await expect(gw.call('tasks.update_status', nonEnumProto)).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});

		const nullProto = Object.create(null) as Record<string, unknown>;
		nullProto.id = '1';
		nullProto.status = 'done';
		nullProto.__proto__ = undefined;
		await expect(gw.call('tasks.update_status', nullProto)).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});

		await expect(gw.call('tasks.list', new Date())).rejects.toMatchObject({ code: 'graft_invalid_input' });
		await expect(gw.call('tasks.list', new Map())).rejects.toMatchObject({ code: 'graft_invalid_input' });

		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		await expect(gw.call('tasks.list', cyclic)).rejects.toMatchObject({ code: 'graft_invalid_input' });

		// subscribe() normalizes undefined -> {} cleanly and rejects invalid inputs with SubscriptionError('graft_invalid_input')
		const unsub = await gw.subscribe('tasks.list', undefined, () => undefined);
		expect(gw.activeSubscriptions('tasks.list')).toBe(1);
		unsub();

		await expect(gw.subscribe('tasks.list', new Date(), () => undefined)).rejects.toBeInstanceOf(SubscriptionError);
		await expect(gw.subscribe('tasks.list', new Date(), () => undefined)).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});
		await expect(gw.subscribe('tasks.list', cyclic, () => undefined)).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});

		gw.dispose();
		transport.close();

		// Verify NaN and Infinity are rejected against a numeric input schema
		const numSurface = await defineWebSurface({
			hostVersion: '1.0.0',
			audiences: ['member'],
			slots: { panel: { kind: 'owned', title: 'Panel' } },
			scopes: { 'num:read': { title: 'Read', host: ['member'] } },
			capabilities: {
				'num.get': {
					kind: 'read',
					scopes: ['num:read'],
					input: {
						type: 'object',
						properties: { n: { type: 'number' } },
						required: ['n'],
						additionalProperties: false,
					},
					output: {
						type: 'object',
						properties: { ok: { type: 'boolean' } },
						required: ['ok'],
						additionalProperties: false,
					},
				},
			},
		});
		const numBuild: Build = {
			graft: 1,
			surface: { host: 'web', hostVersion: numSurface.hostVersion, hash: numSurface.hash! },
			spec: { id: 'num-check', hash: `sha256:${'0'.repeat(64)}` },
			mount: { slot: 'panel' },
			data: { item: { call: 'num.get', input: { n: 1 } } },
			events: {},
			ui: {
				protocol: 'a2ui/v1.0',
				catalogId: 'graft:web',
				components: [{ id: 'root', component: 'Text', text: 'ok' }],
			},
			refs: { slot: 'panel', capabilities: ['num.get'], scopes: ['num:read'], catalog: {} },
			checks: [],
			provenance: { compiler: 'test', strategy: 'handwritten' },
		};
		const numGw = createWebGateway({
			customizationId: 'num-check',
			build: numBuild,
			surface: numSurface,
			audience: ['member'],
			grant: ['num:read'],
			viewerRoles: ['member'],
			handlers: { 'num.get': () => ({ ok: true }) },
		});
		await expect(numGw.call('num.get', { n: Number.NaN })).rejects.toMatchObject({ code: 'graft_invalid_input' });
		await expect(numGw.call('num.get', { n: Number.POSITIVE_INFINITY })).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});
		expect(await numGw.call('num.get', { n: 42 })).toEqual({ ok: true });
		numGw.dispose();
	});

	it('enforces subscribe() policy precedence before touching input, rejects non-enumerable/getter/revoked-Proxy inputs strictly once, and handles revoked Proxy in call()', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);
		const transport = createBroadcastTransport('test-gw-sub-strict', { BroadcastChannelImpl: undefined });
		const refusals: Array<{ capability: string; code: string; message: string }> = [];

		const gw = createWebGateway({
			customizationId: 'live-task-queue',
			build: liveTaskQueue.build,
			surface,
			audience: ['viewer', 'member'],
			grant: ['tasks:read', 'tasks:write'],
			viewerRoles: ['member'],
			transport,
			onRefusal: (rec) => refusals.push(rec),
			handlers: {
				'tasks.list': () => ({ tasks: [] }),
			},
		});

		// 1. Non-enumerable nested __proto__ rejected with SubscriptionError('graft_invalid_input') and strictly 1 refusal
		const hiddenNestedProto: Record<string, unknown> = { boardId: 'main' };
		Object.defineProperty(hiddenNestedProto, 'hidden', {
			value: JSON.parse('{"__proto__":{"polluted":true}}') as unknown,
			enumerable: false,
		});
		const beforeCount1 = refusals.length;
		await expect(gw.subscribe('tasks.list', hiddenNestedProto, () => undefined)).rejects.toMatchObject({
			name: 'SubscriptionError',
			code: 'graft_invalid_input',
		});
		expect(refusals.length).toBe(beforeCount1 + 1);
		expect(refusals[refusals.length - 1]?.code).toBe('graft_invalid_input');

		// 2. Non-enumerable NaN rejected with SubscriptionError('graft_invalid_input') and strictly 1 refusal
		const hiddenNan: Record<string, unknown> = { boardId: 'main' };
		Object.defineProperty(hiddenNan, 'hidden', { value: Number.NaN, enumerable: false });
		const beforeCount2 = refusals.length;
		await expect(gw.subscribe('tasks.list', hiddenNan, () => undefined)).rejects.toMatchObject({
			name: 'SubscriptionError',
			code: 'graft_invalid_input',
		});
		expect(refusals.length).toBe(beforeCount2 + 1);

		// 3. Non-enumerable throwing getter rejected cleanly with SubscriptionError('graft_invalid_input')
		const hiddenThrowingGetter: Record<string, unknown> = { boardId: 'main' };
		Object.defineProperty(hiddenThrowingGetter, 'boom', {
			get() {
				throw new Error('non-enum-getter-exploded');
			},
			enumerable: false,
		});
		const beforeCount3 = refusals.length;
		await expect(gw.subscribe('tasks.list', hiddenThrowingGetter, () => undefined)).rejects.toMatchObject({
			name: 'SubscriptionError',
			code: 'graft_invalid_input',
		});
		expect(refusals.length).toBe(beforeCount3 + 1);

		// 4. Enumerable throwing getter rejected cleanly with SubscriptionError('graft_invalid_input') (no uncaught Error!)
		const enumThrowingGetter = {
			get boardId() {
				throw new Error('enum-getter-exploded');
			},
		};
		const beforeCount4 = refusals.length;
		await expect(gw.subscribe('tasks.list', enumThrowingGetter, () => undefined)).rejects.toBeInstanceOf(SubscriptionError);
		expect(refusals.length).toBe(beforeCount4 + 1);
		expect(refusals[refusals.length - 1]?.code).toBe('graft_invalid_input');

		// 5. Revoked Proxy rejected cleanly with graft_invalid_input in BOTH call() and subscribe() (no TypeError!)
		const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {});
		revoke();
		await expect(gw.call('tasks.list', revokedProxy)).rejects.toMatchObject({
			name: 'GatewayRefusalError',
			code: 'graft_invalid_input',
		});
		const beforeCount5 = refusals.length;
		await expect(gw.subscribe('tasks.list', revokedProxy, () => undefined)).rejects.toMatchObject({
			name: 'SubscriptionError',
			code: 'graft_invalid_input',
		});
		expect(refusals.length).toBe(beforeCount5 + 1);

		// 6. In safeMode: true, subscribe() refuses with graft_safe_mode WITHOUT touching input getters (getterCalls === 0)
		gw.updatePolicy({ safeMode: true });
		let getterCalls = 0;
		const trackedInput = {
			get boardId() {
				getterCalls += 1;
				return 'main';
			},
		};
		const beforeSafeCount = refusals.length;
		await expect(gw.subscribe('tasks.list', trackedInput, () => undefined)).rejects.toMatchObject({
			name: 'SubscriptionError',
			code: 'graft_safe_mode',
		});
		expect(getterCalls).toBe(0);
		expect(refusals.length).toBe(beforeSafeCount + 1);
		expect(refusals[refusals.length - 1]?.code).toBe('graft_safe_mode');

		gw.dispose();
		transport.close();
	});
});

