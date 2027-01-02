// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import {
	createBroadcastTransport,
	createDemoBoardSurface,
	createWebHost,
	defineWebSurface,
	verifyInWebSandbox,
	webA2UIFormat,
} from '../src/index.ts';
import { PROTOCOL } from '@swissspidy/graft-a2ui';
import { extractRefs, hashSpec, validateSpec, type Build } from '@swissspidy/graft-core';
import {
	GraftSlot,
	GraftWebProvider,
	useGraftHealth,
} from '../src/react/index.tsx';
import { createDemoCustomizations } from '../../fixtures/demo/shared.ts';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function settle(ms = 30) {
	await act(async () => {
		await new Promise((r) => setTimeout(r, ms));
	});
}

function HealthProbe() {
	const { report, formatted } = useGraftHealth();
	return (
		<div>
			<span data-testid="probe-safe">{String(report.safeMode)}</span>
			<pre data-testid="probe-text">{formatted}</pre>
		</div>
	);
}

describe('React embedding API (<GraftWebProvider>, <GraftSlot>, WebA2UIRoot, useGraftHealth)', () => {
	it('renders A2UI via GraftRoot, reacts live to WS2 broadcasts, supports component overrides, and unmounts on Safe Mode', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);
		const transport = createBroadcastTransport('react-test', { BroadcastChannelImpl: undefined });

		const tasks = [{ id: 't1', title: 'React initial task', status: 'open', priority: 'high' }];
		const host = createWebHost({
			surface,
			transport,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {
				'tasks.list': () => ({ tasks: tasks.map((t) => ({ ...t })) }),
				'tasks.update_status': (input) => {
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

		const container = document.createElement('div');
		document.body.append(container);
		const root = createRoot(container);

		await act(async () => {
			root.render(
				<GraftWebProvider host={host}>
					<GraftSlot
						slot="board.sidebar"
						props={{ board: { id: 'main' } }}
						components={{
							Text: ({ text }) => <h3 data-custom-heading="true">{text}</h3>,
						}}
					/>
					<HealthProbe />
				</GraftWebProvider>,
			);
		});
		await settle();

		expect(container.textContent).toContain('React initial task');
		expect(container.querySelector('[data-custom-heading="true"]')).toBeTruthy();
		expect(container.querySelector('[data-graft-action="mark-done"]')).toBeTruthy();
		expect(container.querySelector('[data-testid="probe-safe"]')?.textContent).toBe('false');

		// Publish live snapshot via WS2 transport -> React slot updates live!
		await act(async () => {
			host.publish('tasks.list', {
				type: 'snapshot',
				data: {
					tasks: [
						{ id: 't1', title: 'React initial task', status: 'open', priority: 'high' },
						{ id: 't2', title: 'React live pushed task', status: 'open', priority: 'medium' },
					],
				},
			});
		});
		await settle();
		expect(container.textContent).toContain('React live pushed task');

		// Downgrade viewer role -> Mark Done button disappears
		await act(async () => {
			host.setViewer({ id: 'bob', roles: ['viewer'] });
		});
		await settle();
		expect(container.querySelector('[data-graft-action="mark-done"]')).toBeNull();

		// Enable Safe Mode -> slot unmounts immediately & useGraftHealth reflects safeMode: true
		await act(async () => {
			host.setSafeMode(true);
		});
		await settle();
		expect(container.querySelector('[data-graft-slot="board.sidebar"]')).toBeNull();
		expect(container.querySelector('[data-testid="probe-safe"]')?.textContent).toBe('true');
		expect(container.querySelector('[data-testid="probe-text"]')?.textContent).toContain('Safe mode: ON');

		await act(async () => {
			root.unmount();
		});
		container.remove();
		host.dispose();
		transport.close();
	});

	it('keeps gateway attached to host under React <StrictMode> so setAiAllowance, setViewer, and setSafeMode propagate', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue, aiTriageBrief } = await createDemoCustomizations(surface);
		const transport = createBroadcastTransport('react-strict-test', { BroadcastChannelImpl: undefined });

		let aiCalls = 0;
		const tasks = [{ id: 't1', title: 'StrictMode Task', status: 'open', priority: 'high' }];
		const host = createWebHost({
			surface,
			transport,
			viewer: { id: 'alice', roles: ['member'] },
			aiAllowance: { enabled: false, maxCalls: 0 },
			handlers: {
				'tasks.list': () => ({ tasks: tasks.map((t) => ({ ...t })) }),
				'ai.summarize_tasks': () => {
					aiCalls += 1;
					return { summary: `Strict summary #${aiCalls}`, count: tasks.length };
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
		await host.install({
			id: aiTriageBrief.id,
			title: aiTriageBrief.title,
			source: aiTriageBrief.source,
			manifest: aiTriageBrief.bundle.spec.manifest,
			specHash: aiTriageBrief.bundle.spec.hash,
			build: aiTriageBrief.build,
			verification: aiTriageBrief.verification,
			grant: ['tasks:read', 'ai.triage:read'],
			status: 'active',
		});

		const container = document.createElement('div');
		document.body.append(container);
		const root = createRoot(container);

		await act(async () => {
			root.render(
				<StrictMode>
					<GraftWebProvider host={host}>
						<GraftSlot slot="board.sidebar" props={{ board: { id: 'main' } }} />
						<GraftSlot
							slot="workspace.panel"
							components={{
								Button: ({ button, onClick }) => (
									<button type="button" data-trusted-btn={button.id} onClick={() => onClick(true)}>
										{button.label}
									</button>
								),
							}}
						/>
					</GraftWebProvider>
				</StrictMode>,
			);
		});
		await settle(50);

		expect(container.textContent).toContain('StrictMode Task');
		const aiBtn = container.querySelector('[data-trusted-btn="summarize-tasks"]') as HTMLButtonElement | null;
		expect(aiBtn).toBeTruthy();

		// 1. Default zero-spend blocks AI call
		await act(async () => {
			aiBtn!.click();
		});
		await settle(30);
		expect(aiCalls).toBe(0);

		// 2. Enabling AI allowance MUST propagate to the <StrictMode>-mounted gateway!
		await act(async () => {
			host.setAiAllowance({ enabled: true, maxCalls: 2 });
		});
		await settle(30);
		await act(async () => {
			aiBtn!.click();
		});
		await settle(30);
		expect(aiCalls).toBe(1);
		expect(container.textContent).toContain('Strict summary #1');

		// 3. Switching viewer to read-only 'viewer' propagates (revokes tasks:write button & live subscription policy)
		await act(async () => {
			host.setViewer({ id: 'bob', roles: ['viewer'] });
		});
		await settle(30);
		expect(container.querySelector('[data-graft-action="mark-done"]')).toBeNull();

		// 4. Enabling Safe Mode propagates & unmounts slots immediately
		await act(async () => {
			host.setSafeMode(true);
		});
		await settle(30);
		expect(container.querySelector('[data-graft-slot="board.sidebar"]')).toBeNull();
		expect(container.querySelector('[data-graft-slot="workspace.panel"]')).toBeNull();

		await act(async () => {
			root.unmount();
		});
		container.remove();
		host.dispose();
		transport.close();
	});

	it('preserves userActivation across all steps of a multi-step action invoke()', async () => {
		const surface = await defineWebSurface({
			hostVersion: '1.0.0',
			audiences: ['member'],
			slots: { panel: { kind: 'owned', title: 'Panel' } },
			scopes: { 'steps:write': { title: 'Write', host: ['member'] } },
			capabilities: {
				'steps.one': {
					kind: 'write',
					scopes: ['steps:write'],
					guards: { userActivation: true },
					input: { type: 'object', additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
				},
				'steps.two': {
					kind: 'write',
					scopes: ['steps:write'],
					guards: { userActivation: true },
					input: { type: 'object', additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
				},
			},
		});

		const source = `---
graft: 1
id: multi-step-test
host: web
mount:
  slot: panel
audience:
  - member
permissions:
  - steps:write
---

# Multi-Step Action

Runs two user-activated write steps in sequence.

## Acceptance Criteria

- Runs both guarded steps when clicked by a member.
`;
		const validated = validateSpec(source, { surface });
		expect(validated.spec).toBeTruthy();
		const specHash = await hashSpec(source);

		const build: Build = {
			graft: 1,
			surface: { host: 'web', hostVersion: surface.hostVersion, hash: surface.hash! },
			spec: { id: 'multi-step-test', hash: specHash },
			mount: { slot: 'panel' },
			data: {},
			events: {
				run_both: {
					steps: [
						{ call: 'steps.one', input: {} },
						{ call: 'steps.two', input: {} },
					],
				},
			},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:web',
				components: [
					{
						id: 'root',
						component: 'Column',
						children: ['run_both_btn'],
					},
					{
						id: 'run_both_label',
						component: 'Text',
						text: 'Run Both Steps',
					},
					{
						id: 'run_both_btn',
						component: 'Button',
						actionId: 'run-both',
						child: 'run_both_label',
						action: {
							event: { name: 'run_both' },
						},
					},
				],
			},
			refs: { slot: 'panel', capabilities: [], scopes: [], catalog: {} },
			checks: [
				{
					criterion: validated.spec!.criteria[0]!.id,
					fixtures: {
						users: { alice: 'member' },
						responses: { 'steps.one': { ok: true }, 'steps.two': { ok: true } },
					},
					view_as: 'alice',
					steps: [{ action: 'run-both' }],
					expect: [
						{ called: 'steps.one' },
						{ called: 'steps.two' },
					],
				},
			],
			provenance: { compiler: 'test', strategy: 'handwritten' },
		};
		build.refs = extractRefs(build, surface, webA2UIFormat);

		const [verification] = await verifyInWebSandbox([{ build, spec: validated.spec!, surface }]);
		expect(verification?.passed).toBe(true);

		const executed: string[] = [];
		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {
				'steps.one': async () => {
					await new Promise((r) => setTimeout(r, 10));
					executed.push('one');
					return { ok: true };
				},
				'steps.two': async () => {
					executed.push('two');
					return { ok: true };
				},
			},
		});

		await host.install({
			id: 'multi-step-test',
			title: 'Multi-Step Action',
			source,
			manifest: validated.spec!.manifest,
			build,
			verification: verification!,
			grant: ['steps:write'],
			status: 'active',
		});

		const container = document.createElement('div');
		document.body.append(container);
		const root = createRoot(container);

		await act(async () => {
			root.render(
				<GraftWebProvider host={host}>
					<GraftSlot
						slot="panel"
						components={{
							Button: ({ button, onClick }) => (
								<button type="button" data-step-btn={button.id} onClick={() => onClick(true)}>
									{button.label}
								</button>
							),
						}}
					/>
				</GraftWebProvider>,
			);
		});
		await settle(30);

		const btn = container.querySelector('[data-step-btn="run-both"]') as HTMLButtonElement | null;
		expect(btn).toBeTruthy();
		await act(async () => {
			btn!.click();
		});
		await settle(50);

		expect(executed).toEqual(['one', 'two']);

		await act(async () => {
			root.unmount();
		});
		container.remove();
		host.dispose();
	});

	it('blocks untrusted synthetic clicks on userActivation buttons even while another trusted action (or the same button) is in-flight', async () => {
		const surface = await defineWebSurface({
			hostVersion: '1.0.0',
			audiences: ['member'],
			slots: { panel: { kind: 'owned', title: 'Panel' } },
			scopes: { 'ops:write': { title: 'Write', host: ['member'] } },
			capabilities: {
				'ops.slow_normal': {
					kind: 'write',
					scopes: ['ops:write'],
					input: { type: 'object', additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
				},
				'ops.step1': {
					kind: 'write',
					scopes: ['ops:write'],
					guards: { userActivation: true },
					input: { type: 'object', additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
				},
				'ops.step2': {
					kind: 'write',
					scopes: ['ops:write'],
					guards: { userActivation: true },
					input: { type: 'object', additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
				},
			},
		});

		const source = `---
graft: 1
id: concurrent-activation-test
host: web
mount:
  slot: panel
audience:
  - member
permissions:
  - ops:write
---

# Concurrent Activation Isolation

Tests that untrusted clicks cannot ride on an in-flight trusted click.

## Acceptance Criteria

- Runs guarded steps only on trusted clicks.
`;
		const validated = validateSpec(source, { surface });
		expect(validated.spec).toBeTruthy();
		const specHash = await hashSpec(source);

		const build: Build = {
			graft: 1,
			surface: { host: 'web', hostVersion: surface.hostVersion, hash: surface.hash! },
			spec: { id: 'concurrent-activation-test', hash: specHash },
			mount: { slot: 'panel' },
			data: {},
			events: {
				run_slow: { call: 'ops.slow_normal', input: {} },
				run_both: {
					steps: [
						{ call: 'ops.step1', input: {} },
						{ call: 'ops.step2', input: {} },
					],
				},
			},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:web',
				components: [
					{ id: 'root', component: 'Column', children: ['slow_btn', 'both_btn'] },
					{ id: 'slow_lbl', component: 'Text', text: 'Slow Normal' },
					{ id: 'slow_btn', component: 'Button', actionId: 'run-slow', child: 'slow_lbl', action: { event: { name: 'run_slow' } } },
					{ id: 'both_lbl', component: 'Text', text: 'Guarded Both' },
					{ id: 'both_btn', component: 'Button', actionId: 'run-both', child: 'both_lbl', action: { event: { name: 'run_both' } } },
				],
			},
			refs: { slot: 'panel', capabilities: [], scopes: [], catalog: {} },
			checks: [
				{
					criterion: validated.spec!.criteria[0]!.id,
					fixtures: {
						users: { alice: 'member' },
						responses: { 'ops.slow_normal': { ok: true }, 'ops.step1': { ok: true }, 'ops.step2': { ok: true } },
					},
					view_as: 'alice',
					steps: [{ action: 'run-both' }],
					expect: [{ called: 'ops.step1' }, { called: 'ops.step2' }],
				},
			],
			provenance: { compiler: 'test', strategy: 'handwritten' },
		};
		build.refs = extractRefs(build, surface, webA2UIFormat);

		const [verification] = await verifyInWebSandbox([{ build, spec: validated.spec!, surface }]);
		expect(verification?.passed).toBe(true);

		let slowCalls = 0;
		let step1Calls = 0;
		let step2Calls = 0;
		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {
				'ops.slow_normal': async () => {
					await new Promise((r) => setTimeout(r, 60));
					slowCalls += 1;
					return { ok: true };
				},
				'ops.step1': async () => {
					await new Promise((r) => setTimeout(r, 40));
					step1Calls += 1;
					return { ok: true };
				},
				'ops.step2': async () => {
					await new Promise((r) => setTimeout(r, 15));
					step2Calls += 1;
					return { ok: true };
				},
			},
		});

		await host.install({
			id: 'concurrent-activation-test',
			title: 'Concurrent Activation Isolation',
			source,
			manifest: validated.spec!.manifest,
			build,
			verification: verification!,
			grant: ['ops:write'],
			status: 'active',
		});

		let nextTrusted = false;
		const container = document.createElement('div');
		document.body.append(container);
		const root = createRoot(container);

		await act(async () => {
			root.render(
				<GraftWebProvider host={host}>
					<GraftSlot
						slot="panel"
						components={{
							Button: ({ button, onClick }) => (
								<button type="button" data-race-btn={button.id} onClick={() => onClick(nextTrusted)}>
									{button.label}
								</button>
							),
						}}
					/>
				</GraftWebProvider>,
			);
		});
		await settle(30);

		const btnSlow = container.querySelector('[data-race-btn="run-slow"]') as HTMLButtonElement;
		const btnBoth = container.querySelector('[data-race-btn="run-both"]') as HTMLButtonElement;
		expect(btnSlow).toBeTruthy();
		expect(btnBoth).toBeTruthy();

		// Case 1: Trusted click on slow unrelated button + concurrent untrusted click on userActivation:true button
		await act(async () => {
			nextTrusted = true;
			btnSlow.click();
		});
		await settle(10);
		await act(async () => {
			nextTrusted = false;
			btnBoth.click();
		});
		await settle(120);

		expect(slowCalls).toBe(1);
		expect(step1Calls).toBe(0);
		expect(step2Calls).toBe(0);
		expect(host.getHealthReport().refusalsByCode.graft_user_activation_required).toBe(1);

		// Case 2: Trusted click on userActivation:true button + concurrent untrusted click on the EXACT SAME button
		await act(async () => {
			nextTrusted = true;
			btnBoth.click();
		});
		await settle(10);
		await act(async () => {
			nextTrusted = false;
			btnBoth.click();
		});
		await settle(140);

		expect(step1Calls).toBe(1);
		expect(step2Calls).toBe(1);
		expect(host.getHealthReport().refusalsByCode.graft_user_activation_required).toBe(2);

		await act(async () => {
			root.unmount();
		});
		container.remove();
		host.dispose();
	});

	it('prevents cross-invocation userActivation credit stealing across overlapping trusted clicks (BUG-8 Cases 1e-A & 1e-B)', async () => {
		const surface = await defineWebSurface({
			hostVersion: '1.0.0',
			audiences: ['member'],
			slots: { panel: { kind: 'owned', title: 'Panel' } },
			scopes: { 'ops:write': { title: 'Write', host: ['member'] } },
			capabilities: {
				'ops.normal': {
					kind: 'write',
					scopes: ['ops:write'],
					input: { type: 'object', additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
				},
				'ops.step1': {
					kind: 'write',
					scopes: ['ops:write'],
					guards: { userActivation: true },
					input: { type: 'object', additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
				},
				'ops.step2': {
					kind: 'write',
					scopes: ['ops:write'],
					guards: { userActivation: true },
					input: { type: 'object', additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
				},
			},
		});

		const source = `---
graft: 1
id: overlapping-trusted-activation-test
host: web
mount:
  slot: panel
audience:
  - member
permissions:
  - ops:write
---

# Overlapping Trusted Activation Isolation

Tests out-of-order overlapping trusted clicks sharing a userActivation capability.

## Acceptance Criteria

- Completes overlapping trusted multi-step and single-step clicks without spurious activation refusals.
`;
		const validated = validateSpec(source, { surface });
		expect(validated.spec).toBeTruthy();
		const specHash = await hashSpec(source);

		const build: Build = {
			graft: 1,
			surface: { host: 'web', hostVersion: surface.hostVersion, hash: surface.hash! },
			spec: { id: 'overlapping-trusted-activation-test', hash: specHash },
			mount: { slot: 'panel' },
			data: {},
			events: {
				run_normal: { call: 'ops.normal', input: {} },
				run_both: {
					steps: [
						{ call: 'ops.step1', input: {} },
						{ call: 'ops.step2', input: {} },
					],
				},
				run_step2: { call: 'ops.step2', input: {} },
				run_mixed: {
					steps: [
						{ call: 'ops.normal', input: {} },
						{ call: 'ops.step2', input: {} },
					],
				},
			},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:web',
				components: [
					{ id: 'root', component: 'Column', children: ['normal_btn', 'both_btn', 'step2_btn', 'mixed_btn'] },
					{ id: 'normal_lbl', component: 'Text', text: 'Normal' },
					{ id: 'normal_btn', component: 'Button', actionId: 'run-normal', child: 'normal_lbl', action: { event: { name: 'run_normal' } } },
					{ id: 'both_lbl', component: 'Text', text: 'Both Steps' },
					{ id: 'both_btn', component: 'Button', actionId: 'run-both', child: 'both_lbl', action: { event: { name: 'run_both' } } },
					{ id: 'step2_lbl', component: 'Text', text: 'Step 2 Only' },
					{ id: 'step2_btn', component: 'Button', actionId: 'run-step2', child: 'step2_lbl', action: { event: { name: 'run_step2' } } },
					{ id: 'mixed_lbl', component: 'Text', text: 'Mixed Steps' },
					{ id: 'mixed_btn', component: 'Button', actionId: 'run-mixed', child: 'mixed_lbl', action: { event: { name: 'run_mixed' } } },
				],
			},
			refs: { slot: 'panel', capabilities: [], scopes: [], catalog: {} },
			checks: [
				{
					criterion: validated.spec!.criteria[0]!.id,
					fixtures: {
						users: { alice: 'member' },
						responses: { 'ops.normal': { ok: true }, 'ops.step1': { ok: true }, 'ops.step2': { ok: true } },
					},
					view_as: 'alice',
					steps: [{ action: 'run-both' }, { action: 'run-step2' }],
					expect: [{ called: 'ops.step1' }, { called: 'ops.step2' }],
				},
			],
			provenance: { compiler: 'test', strategy: 'handwritten' },
		};
		build.refs = extractRefs(build, surface, webA2UIFormat);

		const [verification] = await verifyInWebSandbox([{ build, spec: validated.spec!, surface }]);
		expect(verification?.passed).toBe(true);

		let normalCalls = 0;
		let normalInFlight = 0;
		let maxNormalInFlight = 0;
		let step1Calls = 0;
		let step2Calls = 0;
		let step1Latencies: number[] = [80];

		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {
				'ops.normal': async () => {
					normalInFlight += 1;
					maxNormalInFlight = Math.max(maxNormalInFlight, normalInFlight);
					await new Promise((r) => setTimeout(r, 50));
					normalInFlight -= 1;
					normalCalls += 1;
					return { ok: true };
				},
				'ops.step1': async () => {
					const delay = step1Latencies.shift() ?? 15;
					await new Promise((r) => setTimeout(r, delay));
					step1Calls += 1;
					return { ok: true };
				},
				'ops.step2': async () => {
					await new Promise((r) => setTimeout(r, 15));
					step2Calls += 1;
					return { ok: true };
				},
			},
		});

		await host.install({
			id: 'overlapping-trusted-activation-test',
			title: 'Overlapping Trusted Activation Isolation',
			source,
			manifest: validated.spec!.manifest,
			build,
			verification: verification!,
			grant: ['ops:write'],
			status: 'active',
		});

		let nextTrusted = false;
		const notices: Array<{ status: string; message: string }> = [];
		const container = document.createElement('div');
		document.body.append(container);
		const root = createRoot(container);

		await act(async () => {
			root.render(
				<GraftWebProvider host={host}>
					<GraftSlot
						slot="panel"
						onNotice={(n) => notices.push(n)}
						components={{
							Button: ({ button, onClick }) => (
								<button type="button" data-overlap-btn={button.id} onClick={() => onClick(nextTrusted)}>
									{button.label}
								</button>
							),
						}}
					/>
				</GraftWebProvider>,
			);
		});
		await settle(30);

		const btnNormal = container.querySelector('[data-overlap-btn="run-normal"]') as HTMLButtonElement;
		const btnBoth = container.querySelector('[data-overlap-btn="run-both"]') as HTMLButtonElement;
		const btnStep2 = container.querySelector('[data-overlap-btn="run-step2"]') as HTMLButtonElement;
		const btnMixed = container.querySelector('[data-overlap-btn="run-mixed"]') as HTMLButtonElement;
		expect(btnNormal).toBeTruthy();
		expect(btnBoth).toBeTruthy();
		expect(btnStep2).toBeTruthy();
		expect(btnMixed).toBeTruthy();

		// Case 1e-A: Trusted btnBoth ([ops.step1 (80ms), ops.step2 (15ms)]) + 10ms later trusted btnStep2 ([ops.step2 (15ms)])
		step1Latencies = [80];
		await act(async () => {
			nextTrusted = true;
			btnBoth.click();
		});
		await settle(10);
		await act(async () => {
			nextTrusted = true;
			btnStep2.click();
		});
		await settle(160);

		expect(step1Calls).toBe(1);
		expect(step2Calls).toBe(2);
		expect(notices.filter((n) => n.status === 'error')).toEqual([]);
		expect(host.getHealthReport().refusalsByCode.graft_user_activation_required).toBeUndefined();

		// Subsequent untrusted click on btnStep2 must still be refused (zero leaked credits)
		await act(async () => {
			nextTrusted = false;
			btnStep2.click();
		});
		await settle(40);
		expect(step2Calls).toBe(2);
		expect(host.getHealthReport().refusalsByCode.graft_user_activation_required).toBe(1);

		// Case 1e-B: Two overlapping trusted clicks on btnBoth with variable ops.step1 latency (80ms vs 10ms)
		notices.length = 0;
		step1Calls = 0;
		step2Calls = 0;
		step1Latencies = [80, 10];
		await act(async () => {
			nextTrusted = true;
			btnBoth.click();
		});
		await settle(5);
		await act(async () => {
			nextTrusted = true;
			btnBoth.click();
		});
		await settle(200);

		expect(step1Calls).toBe(2);
		expect(step2Calls).toBe(2);
		expect(notices.filter((n) => n.status === 'error')).toEqual([]);
		expect(host.getHealthReport().refusalsByCode.graft_user_activation_required).toBe(1);

		// Subsequent untrusted click on btnBoth must still be refused
		await act(async () => {
			nextTrusted = false;
			btnBoth.click();
		});
		await settle(40);
		expect(step1Calls).toBe(2);
		expect(step2Calls).toBe(2);
		expect(host.getHealthReport().refusalsByCode.graft_user_activation_required).toBe(2);

		// Parallel single-step trusted clicks must NOT block each other
		normalCalls = 0;
		maxNormalInFlight = 0;
		await act(async () => {
			nextTrusted = true;
			btnNormal.click();
			btnNormal.click();
		});
		await settle(100);
		expect(normalCalls).toBe(2);
		expect(maxNormalInFlight).toBe(2);

		// Mixed untrusted multi-step ([ops.normal (50ms), ops.step2 (userActivation)]) + overlapping trusted btnBoth
		// must NOT let the untrusted action steal ops.step2 from the trusted action
		notices.length = 0;
		normalCalls = 0;
		step1Calls = 0;
		step2Calls = 0;
		step1Latencies = [80];
		await act(async () => {
			nextTrusted = false;
			btnMixed.click();
		});
		await settle(10);
		await act(async () => {
			nextTrusted = true;
			btnBoth.click();
		});
		await settle(220);

		expect(normalCalls).toBe(1);
		expect(step1Calls).toBe(1);
		expect(step2Calls).toBe(1);
		expect(host.getHealthReport().refusalsByCode.graft_user_activation_required).toBe(3);

		await act(async () => {
			root.unmount();
		});
		container.remove();
		host.dispose();
	});

	it('deduplicates .graft-title only when a matching heading is actually visible', async () => {
		const surface = await defineWebSurface({
			hostVersion: '1.0.0',
			audiences: ['member', 'viewer'],
			slots: { panel: { kind: 'owned', title: 'Panel' } },
			scopes: {
				'notes:read': { title: 'Read Notes', host: ['member', 'viewer'] },
				'notes:write': { title: 'Write Notes', host: ['member'] },
			},
			capabilities: {
				'notes.list': {
					kind: 'read',
					scopes: ['notes:read'],
					input: { type: 'object', properties: {} },
					output: {
						type: 'object',
						properties: { items: { type: 'array', items: { type: 'string' } } },
						required: ['items'],
					},
				},
			},
		});

		const specSource = `---\ngraft: 1\nid: gated-heading\nhost: web\nmount:\n  slot: panel\naudience:\n  - member\n  - viewer\npermissions:\n  - notes:read\n  - notes:write\n---\n\n# Gated Heading\n\nShows a gated heading.\n\n## Acceptance Criteria\n\n- Shows body text for viewers and heading for members. {#shows-body}\n`;
		const validated = validateSpec(specSource, { surface });
		const specHash = await hashSpec(specSource);
		const build: Build = {
			graft: 1,
			spec: { id: 'gated-heading', hash: specHash },
			surface: { host: 'web', hostVersion: surface.hostVersion, hash: surface.hash! },
			mount: { slot: 'panel' },
			data: { notes: { call: 'notes.list', input: {} } },
			events: {},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:web',
				components: [
					{ id: 'root', component: 'Column', children: ['heading', 'body'] },
					{
						id: 'heading',
						component: 'Text',
						text: '### Gated Heading',
						visible: { '@call': 'can', args: { scope: 'notes:write' } },
					},
					{ id: 'body', component: 'Text', text: 'Panel body' },
				],
			},
			checks: [
				{
					criterion: 'shows-body',
					view_as: 'alice',
					fixtures: {
						users: { alice: 'member', bob: 'viewer' },
						responses: { 'notes.list': { items: [] } },
					},
					expect: [{ text: 'Panel body' }],
				},
			],
			refs: { slot: 'panel', catalog: {}, capabilities: ['notes.list'], scopes: ['notes:read', 'notes:write'] },
			provenance: { compiler: 'test', model: 'test' },
		};
		build.refs = extractRefs(build, surface, webA2UIFormat);
		const [verification] = await verifyInWebSandbox([{ build, spec: validated.spec!, surface }]);
		expect(verification?.results.flatMap((r) => r.failures)).toEqual([]);
		expect(verification?.passed).toBe(true);

		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: { 'notes.list': () => ({ items: [] }) },
		});
		await host.install({
			id: 'gated-heading',
			title: 'Gated Heading',
			source: specSource,
			manifest: validated.spec!.manifest,
			specHash,
			build,
			verification: verification!,
			grant: ['notes:read', 'notes:write'],
			status: 'active',
		});

		const container = document.createElement('div');
		document.body.append(container);
		const root = createRoot(container);

		await act(async () => {
			root.render(
				<GraftWebProvider host={host}>
					<GraftSlot slot="panel" />
				</GraftWebProvider>,
			);
		});
		await settle();

		// Member sees the visible matching <h3>, so the fallback .graft-title is omitted
		expect(container.querySelector('h3.graft-heading')?.textContent).toBe('Gated Heading');
		expect(container.querySelector('.graft-title')).toBeNull();

		// Viewer hides the matching <h3>, so the fallback .graft-title is rendered
		await act(async () => {
			host.setViewer({ id: 'bob', roles: ['viewer'] });
		});
		await settle();

		expect(container.querySelector('h3.graft-heading')).toBeNull();
		expect(container.querySelector('.graft-title')?.textContent).toBe('Gated Heading');

		await act(async () => {
			root.unmount();
		});
		container.remove();
		host.dispose();
	});
});



