import { describe, expect, it } from 'vitest';
import { buildHash, type SubscriptionUpdate } from '@swissspidy/graft-core';
import {
	createDemoBoardSurface,
	createWebHost,
	exportBundle,
	importBundle,
} from '../src/index.ts';
import { createDemoCustomizations, runDemoConcurrencyCheck } from '../../fixtures/demo/shared.ts';

describe('createWebHost controller (WS1 concurrency, conflict-aware undo, HealthReport, Safe Mode)', () => {
	it('enforces WS1 optimistic concurrency on updateSpec without clobbering concurrent edits', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);

		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {},
		});

		await host.install({
			id: liveTaskQueue.id,
			title: liveTaskQueue.title,
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			specHash: liveTaskQueue.bundle.spec.hash,
			build: liveTaskQueue.build,
			verification: liveTaskQueue.verification,
			grant: ['tasks:read', 'tasks:write'],
			status: 'active',
		});

		const v1 = host.get('live-task-queue')!;
		expect(v1.version).toBe(1);

		// Missing base with requireBase: true refuses with spec-base-required
		const missingBase = await host.updateSpec('live-task-queue', `${v1.source}\n<!-- a -->\n`, {
			requireBase: true,
		});
		expect(missingBase.ok).toBe(false);
		expect(missingBase.diagnostic?.code).toBe('spec-base-required');

		// Matching baseVersion & baseHash succeeds and bumps version to 2
		const save1 = await host.updateSpec('live-task-queue', `${v1.source}\n<!-- edit 1 -->\n`, {
			baseVersion: v1.version,
			baseHash: v1.specHash,
			requireBase: true,
		});
		expect(save1.ok).toBe(true);
		expect(save1.customization?.version).toBe(2);

		// Stale baseVersion fails with spec-version-conflict and preserves edit 1
		const staleSave = await host.updateSpec('live-task-queue', `${v1.source}\n<!-- clobber -->\n`, {
			baseVersion: 1,
			baseHash: v1.specHash,
			requireBase: true,
		});
		expect(staleSave.ok).toBe(false);
		expect(staleSave.diagnostic?.code).toBe('spec-version-conflict');
		expect(host.get('live-task-queue')?.version).toBe(2);
		expect(host.get('live-task-queue')?.source).toContain('<!-- edit 1 -->');

		// Concurrent Promise.all updates with identical baseVersion/baseHash: strictly 1 succeeds, 1 conflicts
		const beforeRace = host.get('live-task-queue')!;
		const [raceA, raceB] = await Promise.all([
			host.updateSpec('live-task-queue', `${beforeRace.source}\n<!-- race-A -->\n`, {
				baseVersion: beforeRace.version,
				baseHash: beforeRace.specHash,
				requireBase: true,
			}),
			host.updateSpec('live-task-queue', `${beforeRace.source}\n<!-- race-B -->\n`, {
				baseVersion: beforeRace.version,
				baseHash: beforeRace.specHash,
				requireBase: true,
			}),
		]);
		const successes = [raceA, raceB].filter((r) => r.ok);
		const failures = [raceA, raceB].filter((r) => !r.ok);
		expect(successes).toHaveLength(1);
		expect(failures).toHaveLength(1);
		expect(failures[0]?.diagnostic?.code).toBe('spec-version-conflict');
		expect(host.get('live-task-queue')?.version).toBe(beforeRace.version + 1);

		// Rejected updateSpec (failing verification, half-supplied build, invalid build) must be 100% atomic
		const beforeReject = host.get('live-task-queue')!;
		const failedVerify = await host.updateSpec('live-task-queue', `${beforeReject.source}\n<!-- bad-verify -->\n`, {
			baseVersion: beforeReject.version,
			baseHash: beforeReject.specHash,
			requireBase: true,
			build: beforeReject.build,
			verification: { ...beforeReject.verification, passed: false },
		});
		expect(failedVerify.ok).toBe(false);
		expect(failedVerify.diagnostic?.code).toBe('build-unverified');
		expect(host.get('live-task-queue')?.version).toBe(beforeReject.version);
		expect(host.get('live-task-queue')?.source).toBe(beforeReject.source);
		expect(host.get('live-task-queue')?.specHash).toBe(beforeReject.specHash);
		expect(host.get('live-task-queue')?.build).toEqual(beforeReject.build);

		const halfSuppliedBuild = await host.updateSpec('live-task-queue', `${beforeReject.source}\n<!-- half -->\n`, {
			baseVersion: beforeReject.version,
			baseHash: beforeReject.specHash,
			requireBase: true,
			build: beforeReject.build,
		});
		expect(halfSuppliedBuild.ok).toBe(false);
		expect(halfSuppliedBuild.diagnostic?.code).toBe('build-unverified');
		expect(host.get('live-task-queue')?.version).toBe(beforeReject.version);
		expect(host.get('live-task-queue')?.source).toBe(beforeReject.source);

		host.dispose();
	});

	it('executes conflict-aware undo, enforces roles/scopes/drift, and prevents concurrent double-undo', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);

		const tasks = [{ id: 't1', title: 'Task 1', status: 'open', priority: 'high' }];
		let updateCalls = 0;
		let asyncDelayMs = 0;
		let returnDriftOnGet = false;
		let onGetHook: (() => void) | undefined;

		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {
				'tasks.list': () => ({ tasks: tasks.map((t) => ({ ...t })) }),
				'tasks.get': async (input) => {
					if (asyncDelayMs > 0) {
						await new Promise((r) => setTimeout(r, asyncDelayMs));
					}
					onGetHook?.();
					if (returnDriftOnGet) {
						return { id: 12345, status: null };
					}
					const { id } = input as { id: string };
					return { ...tasks.find((t) => t.id === id)! };
				},
				'tasks.update_status': async (input) => {
					if (asyncDelayMs > 0) {
						await new Promise((r) => setTimeout(r, asyncDelayMs));
					}
					updateCalls += 1;
					const { id, status } = input as { id: string; status: string };
					const item = tasks.find((t) => t.id === id)!;
					const previous_status = item.status;
					item.status = status;
					return { id, status, previous_status };
				},
			},
		});

		await host.install({
			id: liveTaskQueue.id,
			title: liveTaskQueue.title,
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			specHash: liveTaskQueue.bundle.spec.hash,
			build: liveTaskQueue.build,
			verification: liveTaskQueue.verification,
			grant: ['tasks:read', 'tasks:write'],
			status: 'active',
		});

		const gw = host.createGateway('live-task-queue');

		// 1. Mark task done -> wait microtask for async resolveUndoCall
		await gw.call('tasks.update_status', { id: 't1', status: 'done' });
		await new Promise((r) => setTimeout(r, 10));
		expect(tasks[0]!.status).toBe('done');
		expect(updateCalls).toBe(1);

		const firstActivity = host.getActivity().find((a) => a.capability === 'tasks.update_status')!;
		expect(firstActivity.undo?.status).toBe('available');
		expect(firstActivity.undo?.call.precondition?.capability).toBe('tasks.get');

		// Downgrading viewer to read-only 'viewer' refuses undo with graft_not_granted and zero reverse writes
		host.setViewer({ id: 'bob', roles: ['viewer'] });
		const deniedUndo = await host.undoActivity(firstActivity.id);
		expect(deniedUndo.ok).toBe(false);
		expect(deniedUndo.code).toBe('graft_not_granted');
		expect(updateCalls).toBe(1);
		expect(tasks[0]!.status).toBe('done');

		// Restore member role -> concurrent Promise.all([undoActivity, undoActivity]) runs reverse handler STRICTLY once
		host.setViewer({ id: 'alice', roles: ['member'] });
		asyncDelayMs = 20;
		const [u1, u2] = await Promise.all([host.undoActivity(firstActivity.id), host.undoActivity(firstActivity.id)]);
		asyncDelayMs = 0;
		const okUndos = [u1, u2].filter((r) => r.ok);
		const failedUndos = [u1, u2].filter((r) => !r.ok);
		expect(okUndos).toHaveLength(1);
		expect(failedUndos).toHaveLength(1);
		expect(['undo-in-progress', 'undo-already-done']).toContain(failedUndos[0]?.code);
		expect(tasks[0]!.status).toBe('open');
		expect(updateCalls).toBe(2);

		// 2. Mark task done again -> test precondition output drift blocks reverse write
		await gw.call('tasks.update_status', { id: 't1', status: 'done' });
		await new Promise((r) => setTimeout(r, 10));
		expect(updateCalls).toBe(3);
		const driftActivity = host.getActivity()[0]!;
		returnDriftOnGet = true;
		const driftUndo = await host.undoActivity(driftActivity.id);
		returnDriftOnGet = false;
		expect(driftUndo.ok).toBe(false);
		expect(driftUndo.code).toBe('graft_drift');
		expect(updateCalls).toBe(3);

		// 3. SafeMode toggled mid-flight during precondition read blocks reverse write
		await gw.call('tasks.update_status', { id: 't1', status: 'open' });
		await gw.call('tasks.update_status', { id: 't1', status: 'done' });
		await new Promise((r) => setTimeout(r, 10));
		const callsBeforeSafe = updateCalls;
		const safeActivity = host.getActivity()[0]!;
		onGetHook = () => host.setSafeMode(true);
		const safeUndo = await host.undoActivity(safeActivity.id);
		onGetHook = undefined;
		host.setSafeMode(false);
		expect(safeUndo.ok).toBe(false);
		expect(safeUndo.code).toBe('graft_safe_mode');
		expect(updateCalls).toBe(callsBeforeSafe);

		// 4. External concurrent modification bypassing Graft -> refuses with undo-conflict and zero reverse writes
		tasks[0]!.status = 'in_progress';
		const undoConflict = await host.undoActivity(safeActivity.id);
		expect(undoConflict.ok).toBe(false);
		expect(undoConflict.code).toBe('undo-conflict');
		expect(tasks[0]!.status).toBe('in_progress');
		expect(updateCalls).toBe(callsBeforeSafe);

		gw.dispose();
		host.dispose();
	});

	it('produces PII-scrubbed HealthReport with exact refusal counts, drift, Safe Mode, and input normalization', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);

		const host = createWebHost({
			surface,
			viewer: { id: 'bob', roles: ['viewer'] },
			aiAllowance: { enabled: true, maxCalls: Number.NaN },
			getLocation: () => 'https://user:secretpass@board.example.com/team/alpha?token=supersecret#private-hash',
			handlers: {
				'tasks.list': () => ({ tasks: 'invalid-drift' }),
			},
		});

		// NaN / Infinity / negative AI allowance maxCalls normalize cleanly to 0
		expect(host.getAiAllowance()).toEqual({ enabled: true, maxCalls: 0 });
		host.setAiAllowance({ enabled: true, maxCalls: Number.POSITIVE_INFINITY });
		expect(host.getAiAllowance()).toEqual({ enabled: true, maxCalls: 0 });
		host.setAiAllowance({ enabled: false, maxCalls: -5 });
		expect(host.getAiAllowance()).toEqual({ enabled: false, maxCalls: 0 });

		// Invalid provenance URL rejected on install()
		await expect(
			host.install({
				id: liveTaskQueue.id,
				title: liveTaskQueue.title,
				source: liveTaskQueue.source,
				manifest: liveTaskQueue.bundle.spec.manifest,
				specHash: liveTaskQueue.bundle.spec.hash,
				build: liveTaskQueue.build,
				verification: liveTaskQueue.verification,
				grant: ['tasks:read', 'tasks:write'],
				status: 'active',
				provenance: {
					forkedFrom: {
						hash: liveTaskQueue.bundle.spec.hash,
						url: 'javascript:alert(1)',
					},
				},
			}),
		).rejects.toThrow(/Invalid provenance/);

		await host.install({
			id: liveTaskQueue.id,
			title: liveTaskQueue.title,
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			specHash: liveTaskQueue.bundle.spec.hash,
			build: liveTaskQueue.build,
			verification: liveTaskQueue.verification,
			grant: ['tasks:read', 'tasks:write'],
			status: 'active',
		});

		const gw = host.createGateway('live-task-queue');
		// Trigger strictly 1 drift refusal + strictly 1 not_granted refusal
		await expect(gw.call('tasks.list', {})).rejects.toMatchObject({ code: 'graft_drift' });
		await expect(gw.call('tasks.update_status', { id: '1', status: 'done' })).rejects.toMatchObject({
			code: 'graft_not_granted',
		});

		const report = host.getHealthReport();
		expect(report.graft).toBe(1);
		expect(report.host).toBe('web');
		expect(report.safeMode).toBe(false);
		expect(report.refusalsByCode.graft_drift).toBe(1);
		expect(report.refusalsByCode.graft_not_granted).toBe(1);
		expect(report.customizations[0]?.refusalsByCode.graft_not_granted).toBe(1);
		expect(report.driftEvents).toHaveLength(1);
		expect(report.driftEvents[0]?.location).toBe('https://board.example.com/team/alpha');

		// Trigger a 2nd not_granted refusal -> count must be strictly 2 (no double-counting!)
		await expect(gw.call('tasks.update_status', { id: '1', status: 'done' })).rejects.toMatchObject({
			code: 'graft_not_granted',
		});
		expect(host.getHealthReport().refusalsByCode.graft_not_granted).toBe(2);

		const formatted = host.getFormattedHealthReport();
		expect(formatted).toContain('Graft health on web');
		expect(formatted).not.toContain('secretpass');
		expect(formatted).not.toContain('supersecret');
		expect(formatted).not.toContain('private-hash');

		// Safe Mode sets serving: false with notServedReason.code === 'safe_mode'
		host.setSafeMode(true);
		const safeReport = host.getHealthReport();
		expect(safeReport.safeMode).toBe(true);
		expect(safeReport.customizations[0]?.serving).toBe(false);
		expect(safeReport.customizations[0]?.notServedReason?.code).toBe('safe_mode');

		gw.dispose();
		host.dispose();
	});

	it('keeps exported bundle coherent and sandbox-verifiable after demo concurrency check', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);

		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {},
		});

		await host.install({
			id: liveTaskQueue.id,
			title: liveTaskQueue.title,
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			specHash: liveTaskQueue.bundle.spec.hash,
			build: liveTaskQueue.build,
			verification: liveTaskQueue.verification,
			grant: ['tasks:read', 'tasks:write'],
			status: 'active',
		});

		const status = await runDemoConcurrencyCheck(host);
		expect(status).toContain('[spec-version-conflict]');

		const exported = await exportBundle(host, 'live-task-queue');
		const imported = await importBundle(surface, JSON.stringify(exported));
		expect(imported.ok).toBe(true);
		expect(imported.verification?.passed).toBe(true);

		host.dispose();
	});

	it('propagates narrowed manifest.audience from updateSpec() to existing gateways and immediately revokes live subscriptions', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);

		const host = createWebHost({
			surface,
			viewer: { id: 'bob', roles: ['viewer'] },
			handlers: {
				'tasks.list': () => ({ tasks: [{ id: 't1', title: 'T1', status: 'open', priority: 'low' }] }),
			},
		});

		await host.install({
			id: liveTaskQueue.id,
			title: liveTaskQueue.title,
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			specHash: liveTaskQueue.bundle.spec.hash,
			build: liveTaskQueue.build,
			verification: liveTaskQueue.verification,
			grant: ['tasks:read', 'tasks:write'],
			status: 'active',
		});

		const gw = host.createGateway('live-task-queue');
		const updates: SubscriptionUpdate[] = [];
		const unsub = await gw.subscribe('tasks.list', {}, (u) => updates.push(u));
		expect(gw.activeSubscriptions('tasks.list')).toBe(1);
		expect(await gw.call('tasks.list', {})).toEqual({
			tasks: [{ id: 't1', title: 'T1', status: 'open', priority: 'low' }],
		});

		// Narrow audience from [viewer, member, admin] to [admin] only via host.updateSpec()
		const current = host.get('live-task-queue')!;
		const narrowedSource = current.source.replace(
			/audience:\n(?:\s+-\s+\w+\n)+/,
			'audience:\n  - admin\n',
		);
		expect(narrowedSource).not.toBe(current.source);

		const updated = await host.updateSpec('live-task-queue', narrowedSource, {
			baseVersion: current.version,
			baseHash: current.specHash,
			requireBase: true,
		});
		expect(updated.ok).toBe(true);

		// Active subscription MUST be revoked immediately, and subsequent call() / subscribe() refused!
		expect(gw.activeSubscriptions('tasks.list')).toBe(0);
		expect(updates[updates.length - 1]).toMatchObject({
			type: 'revoked',
			code: 'graft_not_allowed',
			reason: 'audience_changed',
		});
		await expect(gw.call('tasks.list', {})).rejects.toMatchObject({
			code: 'graft_audience_denied',
		});
		await expect(gw.subscribe('tasks.list', {}, () => undefined)).rejects.toMatchObject({
			code: 'graft_not_allowed',
		});

		unsub();
		gw.dispose();
		host.dispose();
	});

	it('rejects host.activate() for staged builds that fail validateBuild() (invalid slot or undeclared capability)', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);

		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {},
		});

		// 1. Staged build with nonexistent slot + matching buildHash verification
		const badSlotBuild = structuredClone(liveTaskQueue.build);
		badSlotBuild.mount.slot = 'nonexistent.slot';
		const badSlotVerification = {
			...liveTaskQueue.verification,
			build: await buildHash(badSlotBuild),
			passed: true,
		};
		await host.install({
			id: 'staged-bad-slot',
			title: 'Bad Slot',
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			build: badSlotBuild,
			verification: badSlotVerification,
			status: 'staged',
		});
		await expect(host.activate('staged-bad-slot', ['tasks:read', 'tasks:write'])).rejects.toThrow(
			/Cannot activate invalid build/,
		);
		expect(host.get('staged-bad-slot')?.status).toBe('staged');

		// 2. Staged build referencing an undeclared capability + matching buildHash verification
		const badCapBuild = structuredClone(liveTaskQueue.build);
		badCapBuild.data.evil = { call: 'secret.not_on_surface', input: {} };
		const badCapVerification = {
			...liveTaskQueue.verification,
			build: await buildHash(badCapBuild),
			passed: true,
		};
		await host.install({
			id: 'staged-bad-cap',
			title: 'Bad Capability',
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			build: badCapBuild,
			verification: badCapVerification,
			status: 'staged',
		});
		await expect(host.activate('staged-bad-cap', ['tasks:read', 'tasks:write'])).rejects.toThrow(
			/Cannot activate invalid build/,
		);
		expect(host.get('staged-bad-cap')?.status).toBe('staged');

		host.dispose();
	});

	it('blocks calls and subscriptions on disposed gateways after customization removal or host disposal', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);
		let calls = 0;

		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {
				'tasks.list': () => {
					calls += 1;
					return { tasks: [] };
				},
			},
		});

		await host.install({
			id: liveTaskQueue.id,
			title: liveTaskQueue.title,
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			specHash: liveTaskQueue.bundle.spec.hash,
			build: liveTaskQueue.build,
			verification: liveTaskQueue.verification,
			grant: ['tasks:read', 'tasks:write'],
			status: 'active',
		});

		const gw1 = host.createGateway('live-task-queue');
		expect(await gw1.call('tasks.list', {})).toEqual({ tasks: [] });
		expect(calls).toBe(1);

		// Removing the customization disposes its gateways and blocks subsequent calls/subscriptions
		host.remove('live-task-queue');
		await expect(gw1.call('tasks.list', {})).rejects.toMatchObject({ code: 'graft_not_granted' });
		await expect(gw1.subscribe('tasks.list', {}, () => undefined)).rejects.toMatchObject({
			code: 'graft_not_granted',
		});
		expect(calls).toBe(1);

		// Re-install and dispose the entire host -> retained gateway is also blocked
		await host.install({
			id: liveTaskQueue.id,
			title: liveTaskQueue.title,
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			specHash: liveTaskQueue.bundle.spec.hash,
			build: liveTaskQueue.build,
			verification: liveTaskQueue.verification,
			grant: ['tasks:read', 'tasks:write'],
			status: 'active',
		});
		const gw2 = host.createGateway('live-task-queue');
		host.dispose();
		await expect(gw2.call('tasks.list', {})).rejects.toMatchObject({ code: 'graft_not_granted' });
		await expect(gw2.subscribe('tasks.list', {}, () => undefined)).rejects.toMatchObject({
			code: 'graft_not_granted',
		});
		expect(calls).toBe(1);
	});

	it('aborts in-flight activate() when deactivate() runs concurrently and blocks exporting stale source-only edits', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);

		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {},
		});

		await host.install({
			id: liveTaskQueue.id,
			title: liveTaskQueue.title,
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			specHash: liveTaskQueue.bundle.spec.hash,
			build: liveTaskQueue.build,
			verification: liveTaskQueue.verification,
			status: 'staged',
		});

		// Start activate(), then synchronously deactivate() before activate() finishes awaiting verification
		const activatePromise = host.activate('live-task-queue', ['tasks:read', 'tasks:write']);
		host.deactivate('live-task-queue');
		await expect(activatePromise).rejects.toThrow(/removed or modified during activation/);
		expect(host.get('live-task-queue')?.status).toBe('inactive');

		// Activate cleanly, then perform a source-only updateSpec() -> staleBuild blocks exportBundle()
		await host.activate('live-task-queue', ['tasks:read', 'tasks:write']);
		const before = host.get('live-task-queue')!;
		const updated = await host.updateSpec('live-task-queue', `${before.source}\n<!-- draft-only -->\n`, {
			baseVersion: before.version,
			baseHash: before.specHash,
			requireBase: true,
		});
		expect(updated.ok).toBe(true);
		expect(updated.customization?.staleBuild).toBe(true);
		await expect(exportBundle(host, 'live-task-queue')).rejects.toThrow(/uncompiled draft edits/);

		host.dispose();
	});

	it('marks post-write reverse output drift as applied_drift so non-idempotent reverse writes cannot retry', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);
		const tasks = [{ id: 't1', title: 'Task 1', status: 'open', priority: 'high' }];
		let reverseCalls = 0;

		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {
				'tasks.get': () => ({ ...tasks[0]! }),
				'tasks.update_status': (input) => {
					const { id, status } = input as { id: string; status: string };
					if (status === 'done') {
						tasks[0]!.status = 'done';
						return { id, status: 'done', previous_status: 'open' };
					}
					reverseCalls += 1;
					tasks[0]!.status = status;
					// Return schema-violating output AFTER applying the write
					return { id: 99999, status: null };
				},
			},
		});

		await host.install({
			id: liveTaskQueue.id,
			title: liveTaskQueue.title,
			source: liveTaskQueue.source,
			manifest: liveTaskQueue.bundle.spec.manifest,
			specHash: liveTaskQueue.bundle.spec.hash,
			build: liveTaskQueue.build,
			verification: liveTaskQueue.verification,
			grant: ['tasks:read', 'tasks:write'],
			status: 'active',
		});

		const gw = host.createGateway('live-task-queue');
		await gw.call('tasks.update_status', { id: 't1', status: 'done' });
		await new Promise((r) => setTimeout(r, 10));
		const entry = host.getActivity().find((a) => a.capability === 'tasks.update_status')!;

		const firstUndo = await host.undoActivity(entry.id);
		expect(firstUndo.ok).toBe(false);
		expect(firstUndo.code).toBe('graft_drift');
		expect(reverseCalls).toBe(1);

		// Retrying must be blocked without invoking reverseHandler a second time
		const secondUndo = await host.undoActivity(entry.id);
		expect(secondUndo.ok).toBe(false);
		expect(secondUndo.code).toBe('undo-already-applied');
		expect(reverseCalls).toBe(1);

		gw.dispose();
		host.dispose();
	});
});


