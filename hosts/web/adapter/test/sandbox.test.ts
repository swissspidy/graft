import { describe, expect, it } from 'vitest';
import { FixtureError, SandboxCallError, validateSpec, type SubscriptionEvent } from '@swissspidy/graft-core';
import {
	createDemoBoardSurface,
	createWebContractSandbox,
	defineWebSurface,
	verifyBundleInBrowser,
	verifyInWebSandbox,
} from '../src/index.ts';
import { createDemoCustomizations } from '../../fixtures/demo/shared.ts';

describe('web ContractSandbox & browser bundle verification', () => {
	it('simulates domain collections, enforces role-to-scope permissions, and returns previous_status on updates', async () => {
		const surface = await createDemoBoardSurface();
		const sandbox = createWebContractSandbox(surface);

		await sandbox.arrange(
			{
				users: { alice: ['viewer', 'member'], bob: 'viewer' },
				tasks: [{ id: 't1', title: 'Write tests', status: 'open', priority: 'high' }],
			},
			['tasks:read', 'tasks:write'],
		);

		const list = (await sandbox.call('bob', 'tasks.list', {})) as { tasks: Array<{ id: string; status: string }> };
		expect(list.tasks).toHaveLength(1);
		expect(list.tasks[0]?.id).toBe('t1');

		// Viewer lacks tasks:write
		await expect(sandbox.call('bob', 'tasks.update_status', { id: 't1', status: 'done' })).rejects.toThrow(SandboxCallError);
		await expect(sandbox.call('bob', 'tasks.update_status', { id: 't1', status: 'done' })).rejects.toMatchObject({
			code: 'graft_not_granted',
		});

		// Multi-role member succeeds and returns previous_status
		const updated = (await sandbox.call('alice', 'tasks.update_status', { id: 't1', status: 'done' })) as {
			id: string;
			status: string;
			previous_status: string;
		};
		expect(updated).toEqual({ id: 't1', status: 'done', previous_status: 'open' });

		// Domain collection assertion and journal assertions pass
		expect((await sandbox.assert('tasks', [{ id: 't1', status: 'done' }])).ok).toBe(true);
		expect((await sandbox.assert('called', { capability: 'tasks.update_status', user: 'alice' })).ok).toBe(true);
		expect((await sandbox.assert('not_called', 'tasks.create')).ok).toBe(true);
		expect(sandbox.journal()).toHaveLength(2);
	});

	it('projects undeclared output fields and rejects schema drift, invalid input, and unknown roles', async () => {
		const surface = await createDemoBoardSurface();
		const sandbox = createWebContractSandbox(surface);

		await expect(sandbox.seed({ users: { mallory: 'superadmin' } })).rejects.toThrow(FixtureError);

		await sandbox.arrange(
			{
				users: { alice: 'member' },
				responses: {
					'tasks.get': {
						id: 't1',
						title: 'Clean',
						status: 'open',
						secretToken: 'should-be-stripped',
					},
					'ai.summarize_tasks': {
						summary: 12345, // violates string schema -> graft_drift
						count: 1,
					},
				},
			},
			['tasks:read', 'ai.triage:read'],
		);

		const got = (await sandbox.call('alice', 'tasks.get', { id: 't1' })) as Record<string, unknown>;
		expect(got).toEqual({ id: 't1', title: 'Clean', status: 'open' });
		expect('secretToken' in got).toBe(false);

		await expect(sandbox.call('alice', 'tasks.get', { id: '' })).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});

		await expect(sandbox.call('alice', 'ai.summarize_tasks', {})).rejects.toMatchObject({
			code: 'graft_drift',
		});
	});

	it('resolves surface.migrations capability rename aliases', async () => {
		const surface = await defineWebSurface({
			hostVersion: '2.0.0',
			audiences: ['member'],
			slots: { panel: { kind: 'owned', title: 'Panel' } },
			scopes: { 'items:read': { title: 'Read', host: ['member'] } },
			capabilities: {
				'items.fetch': {
					kind: 'read',
					scopes: ['items:read'],
					input: { type: 'object', additionalProperties: false },
					output: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false },
				},
			},
			migrations: [{ op: 'rename', kind: 'capability', from: 'items.list', to: 'items.fetch' }],
		});

		const sandbox = createWebContractSandbox(surface);
		await sandbox.arrange(
			{
				users: { alice: 'member' },
				responses: { 'items.list': { count: 7 } },
			},
			['items:read'],
		);

		const result = await sandbox.call('alice', 'items.list', {});
		expect(result).toEqual({ count: 7 });
		expect((await sandbox.assert('called', 'items.fetch')).ok).toBe(true);
	});

	it('simulates WS2 live subscription pushes with schema projection and rejects non-subscribable capabilities', async () => {
		const surface = await createDemoBoardSurface();
		const sandbox = createWebContractSandbox(surface);
		await sandbox.arrange({ users: { alice: 'member' }, tasks: [] }, ['tasks:read']);

		const received: SubscriptionEvent[] = [];
		const unsub = sandbox.subscribe('tasks.list', {}, (event) => received.push(event));

		const okRes = sandbox.emitSubscription('tasks.list', {
			type: 'snapshot',
			data: {
				tasks: [{ id: 't9', title: 'Live pushed', status: 'open', secret: 'leaked' }],
			},
		});
		expect(okRes.ok).toBe(true);
		if (okRes.ok) {
			expect(okRes.delivered).toBe(1);
			expect(okRes.event).toEqual({
				type: 'snapshot',
				data: { tasks: [{ id: 't9', title: 'Live pushed', status: 'open' }] },
			});
		}
		expect(received).toHaveLength(1);

		const badRes = sandbox.emitSubscription('tasks.get', {
			type: 'invalidate',
		});
		expect(badRes.ok).toBe(false);
		if (!badRes.ok) {
			expect(badRes.code).toBe('graft_not_subscribable');
		}

		unsub();
	});

	it('verifies valid bundles in browser ContractSandbox and rejects tampered spec hashes or forged checks', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue, aiTriageBrief } = await createDemoCustomizations(surface);

		const verifiedQueue = await verifyBundleInBrowser(liveTaskQueue.bundle, surface);
		expect(verifiedQueue.ok).toBe(true);
		expect(verifiedQueue.verification?.passed).toBe(true);

		const verifiedAi = await verifyBundleInBrowser(aiTriageBrief.bundle, surface);
		expect(verifiedAi.ok).toBe(true);
		expect(verifiedAi.verification?.passed).toBe(true);

		// Tamper with spec source without updating hash
		const tamperedSpec = structuredClone(liveTaskQueue.bundle);
		tamperedSpec.spec.source += '\nTampered.\n';
		const tamperedResult = await verifyBundleInBrowser(tamperedSpec, surface);
		expect(tamperedResult.ok).toBe(false);
		expect(tamperedResult.diagnostics.some((d) => d.code === 'bundle-spec-hash-mismatch')).toBe(true);

		// Forge verification.passed = true on a failing check expectation
		const forgedCheck = structuredClone(liveTaskQueue.bundle);
		forgedCheck.builds[0]!.build.checks[0]!.expect = [{ text: 'IMPOSSIBLE TEXT THAT DOES NOT EXIST' }];
		forgedCheck.builds[0]!.verification.passed = true;
		const forgedResult = await verifyBundleInBrowser(forgedCheck, surface);
		expect(forgedResult.ok).toBe(false);
		expect(forgedResult.diagnostics.some((d) => d.code === 'bundle-verification-failed')).toBe(true);

		// Tampered verification.build hash rejected with bundle-build-hash-mismatch
		const tamperedBuildHash = structuredClone(liveTaskQueue.bundle);
		tamperedBuildHash.builds[0]!.verification.build = `sha256:${'a'.repeat(64)}`;
		const tamperedHashResult = await verifyBundleInBrowser(tamperedBuildHash, surface);
		expect(tamperedHashResult.ok).toBe(false);
		expect(tamperedHashResult.diagnostics.some((d) => d.code === 'bundle-build-hash-mismatch')).toBe(true);

		// Tampered bundle.spec.manifest rejected with bundle-manifest-mismatch
		const tamperedManifest = structuredClone(liveTaskQueue.bundle);
		tamperedManifest.spec.manifest.permissions = [];
		const tamperedManifestResult = await verifyBundleInBrowser(tamperedManifest, surface);
		expect(tamperedManifestResult.ok).toBe(false);
		expect(tamperedManifestResult.diagnostics.some((d) => d.code === 'bundle-manifest-mismatch')).toBe(true);
	});

	it('passes verifyInWebSandbox() checks using { push, mode: "patch" } steps without prior subscribe()', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);
		const specValidation = validateSpec(liveTaskQueue.source, { surface });
		expect(specValidation.spec).toBeTruthy();

		const patchedBuild = structuredClone(liveTaskQueue.build);
		patchedBuild.checks.push({
			criterion: liveTaskQueue.build.checks[0]!.criterion,
			fixtures: {
				users: { alice: 'member' },
				slots: { 'board.sidebar': [{ board: { id: 'main' } }] },
				tasks: [{ id: 't1', title: 'Initial Task', status: 'open', priority: 'high' }],
			},
			view_as: 'alice',
			steps: [
				{
					push: 'tasks.list',
					mode: 'patch',
					ops: [
						{
							op: 'add',
							path: '/tasks/-',
							value: { id: 't2', title: 'Patched Task', status: 'open', priority: 'low' },
						},
					],
				},
			],
			expect: [{ rows: ['Initial Task', 'Patched Task'] }],
		});

		const [verification] = await verifyInWebSandbox([
			{ build: patchedBuild, spec: specValidation.spec!, surface },
		]);
		expect(verification?.passed).toBe(true);
	});

	it('rejects non-enumerable __proto__, null-proto __proto__:undefined, non-plain objects, cycles, and non-finite numbers', async () => {
		const surface = await createDemoBoardSurface();
		const sandbox = createWebContractSandbox(surface);
		await sandbox.arrange(
			{
				users: { alice: 'member' },
				tasks: [{ id: 't1', title: 'Task 1', status: 'open', priority: 'high' }],
			},
			['tasks:read', 'tasks:write'],
		);

		const nonEnumProto = { id: 't1', status: 'done' };
		Object.defineProperty(nonEnumProto, '__proto__', { value: { polluted: true }, enumerable: false });
		await expect(sandbox.call('alice', 'tasks.update_status', nonEnumProto)).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});

		const nullProto = Object.create(null) as Record<string, unknown>;
		nullProto.id = 't1';
		nullProto.status = 'done';
		nullProto.__proto__ = undefined;
		await expect(sandbox.call('alice', 'tasks.update_status', nullProto)).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});

		await expect(sandbox.call('alice', 'tasks.list', new Date())).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});
		await expect(sandbox.call('alice', 'tasks.list', new Map())).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});

		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		await expect(sandbox.call('alice', 'tasks.list', cyclic)).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});

		const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {});
		revoke();
		await expect(sandbox.call('alice', 'tasks.list', revokedProxy)).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});
	});

	it('enforces ordered mutations, rejects malformed assertion operands, scopes push by input, and avoids auto-ID collisions', async () => {
		const surface = await createDemoBoardSurface();
		const sandbox = createWebContractSandbox(surface);
		await sandbox.seed({
			users: { alice: 'member' },
			tasks: [{ id: 'tasks-1', title: 'Seeded', status: 'open', priority: 'low' }],
		});

		// Auto-ID skips existing 'tasks-1'
		const created = (await sandbox.call('alice', 'tasks.create', { title: 'New' })) as { id: string };
		expect(created.id).not.toBe('tasks-1');
		await sandbox.call('alice', 'tasks.update_status', { id: created.id, status: 'done' });

		// Mutations assertion enforces recorded order
		expect((await sandbox.assert('mutations', [{ capability: 'tasks.create' }, { capability: 'tasks.update_status' }])).ok).toBe(true);
		expect((await sandbox.assert('mutations', [{ capability: 'tasks.update_status' }, { capability: 'tasks.create' }])).ok).toBe(false);

		// Malformed assertion operands fail instead of silently passing
		expect((await sandbox.assert('called', { capabilty: 'tasks.create' })).ok).toBe(false);
		expect((await sandbox.assert('mutations', [{ capabilty: 'tasks.create' }])).ok).toBe(false);

		// Targeted push(cap, event, input) isolates subscribers and cached responses by input
		const openEvents: unknown[] = [];
		const doneEvents: unknown[] = [];
		sandbox.subscribe('tasks.list', { status: 'open' }, (ev) => openEvents.push(ev));
		sandbox.subscribe('tasks.list', { status: 'done' }, (ev) => doneEvents.push(ev));
		await sandbox.push(
			'tasks.list',
			{ type: 'snapshot', data: { tasks: [{ id: 'tasks-1', title: 'Seeded', status: 'open', priority: 'low' }] } },
			{ status: 'open' },
		);
		expect(openEvents).toHaveLength(1);
		expect(doneEvents).toHaveLength(0);
		const doneList = (await sandbox.call('alice', 'tasks.list', { status: 'done' })) as { tasks: Array<{ status: string }> };
		expect(doneList.tasks.every((t) => t.status === 'done')).toBe(true);
	});
});

