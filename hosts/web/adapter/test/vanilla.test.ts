// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
	createBroadcastTransport,
	createDemoBoardSurface,
	createWebHost,
	mountSlot,
} from '../src/index.ts';
import { createDemoCustomizations } from '../../fixtures/demo/shared.ts';

async function flush() {
	await new Promise((r) => setTimeout(r, 20));
}

describe('vanilla Shadow DOM mountSlot renderer', () => {
	it('renders A2UI inside open Shadow DOM, reacts live to WS2 snapshots/patches, enforces event.isTrusted, and unmounts on Safe Mode', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue, aiTriageBrief } = await createDemoCustomizations(surface);
		const transport = createBroadcastTransport('vanilla-test', { BroadcastChannelImpl: undefined });

		const tasks = [{ id: 't1', title: 'Initial task', status: 'open', priority: 'high' }];
		let aiCalls = 0;

		const host = createWebHost({
			surface,
			transport,
			viewer: { id: 'alice', roles: ['member'] },
			aiAllowance: { enabled: true, maxCalls: 5 },
			handlers: {
				'tasks.list': () => ({ tasks: tasks.map((t) => ({ ...t })) }),
				'tasks.update_status': (input) => {
					const { id, status } = input as { id: string; status: string };
					const item = tasks.find((t) => t.id === id)!;
					const previous_status = item.status;
					item.status = status;
					return { id, status, previous_status };
				},
				'ai.summarize_tasks': () => {
					aiCalls += 1;
					return { summary: 'AI ran', count: tasks.length };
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

		const sidebarContainer = document.createElement('div');
		const workspaceContainer = document.createElement('div');
		document.body.append(sidebarContainer, workspaceContainer);

		const sidebarHandle = mountSlot(sidebarContainer, host, 'board.sidebar', {
			props: { board: { id: 'main' } },
			shadow: true,
		});
		const workspaceHandle = mountSlot(workspaceContainer, host, 'workspace.panel', {
			shadow: true,
		});

		await flush();

		const sidebarShadow = sidebarContainer.firstElementChild?.shadowRoot;
		expect(sidebarShadow).toBeTruthy();
		expect(sidebarShadow?.textContent).toContain('Initial task');
		expect(sidebarShadow?.querySelector('[data-graft-action="mark-done"]')).toBeTruthy();

		// WS2 live snapshot updates Shadow DOM reactively
		host.publish('tasks.list', {
			type: 'snapshot',
			data: {
				tasks: [
					{ id: 't1', title: 'Initial task', status: 'open', priority: 'high' },
					{ id: 't2', title: 'Broadcasted task', status: 'open', priority: 'low' },
				],
			},
		});
		await flush();
		expect(sidebarShadow?.textContent).toContain('Broadcasted task');

		// WS2 live patch updates Shadow DOM reactively (wait >50ms minIntervalMs)
		await new Promise((r) => setTimeout(r, 60));
		host.publish('tasks.list', {
			type: 'patch',
			ops: [{ op: 'replace', path: '/tasks/1/title', value: 'Patched task title' }],
		});
		await flush();
		expect(sidebarShadow?.textContent).toContain('Patched task title');

		// Synthetic untrusted click in JSDOM has event.isTrusted === false -> userActivation refused!
		const workspaceShadow = workspaceContainer.firstElementChild?.shadowRoot;
		const aiBtn = workspaceShadow?.querySelector('[data-graft-action="summarize-tasks"]') as HTMLButtonElement | null;
		expect(aiBtn).toBeTruthy();
		aiBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		await flush();
		expect(aiCalls).toBe(0);
		expect(workspaceShadow?.textContent).toContain('requires a direct user click');

		// Viewer role downgrade hides Mark Done action
		host.setViewer({ id: 'bob', roles: ['viewer'] });
		await flush();
		expect(sidebarShadow?.querySelector('[data-graft-action="mark-done"]')).toBeNull();

		// Safe Mode immediately unmounts rendered Shadow DOM UI
		host.setSafeMode(true);
		await flush();
		expect(sidebarShadow?.textContent).not.toContain('Patched task title');
		expect(sidebarShadow?.querySelector('[data-graft-customization]')).toBeNull();

		sidebarHandle.unmount();
		workspaceHandle.unmount();
		sidebarContainer.remove();
		workspaceContainer.remove();
		host.dispose();
		transport.close();
	});
});
