// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { PROTOCOL } from '@swissspidy/graft-a2ui';
import { extractRefs, hashSpec, validateSpec, type Build } from '@swissspidy/graft-core';
import {
	createBroadcastTransport,
	createDemoBoardSurface,
	createWebHost,
	defineWebSurface,
	mountSlot,
	verifyInWebSandbox,
	webA2UIFormat,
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

	it('reloads viewer-scoped data and replaces mount when setViewer() changes viewer.id with identical roles', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue } = await createDemoCustomizations(surface);
		const transport = createBroadcastTransport('vanilla-viewer-switch', { BroadcastChannelImpl: undefined });

		const tasksByUser: Record<string, Array<{ id: string; title: string; status: string; priority: string }>> = {
			alice: [{ id: 'a1', title: 'Alice Private Task', status: 'open', priority: 'high' }],
			bob: [{ id: 'b1', title: 'Bob Private Task', status: 'open', priority: 'low' }],
		};

		let currentUser = 'alice';
		const host = createWebHost({
			surface,
			transport,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {
				'tasks.list': () => ({ tasks: tasksByUser[currentUser]!.map((t) => ({ ...t })) }),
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
		const handle = mountSlot(container, host, 'board.sidebar', {
			props: { board: { id: 'main' } },
			shadow: true,
		});
		await flush();

		const shadow = container.firstElementChild?.shadowRoot;
		expect(shadow?.textContent).toContain('Alice Private Task');
		expect(shadow?.textContent).not.toContain('Bob Private Task');

		// Switch viewer identity (same roles: ['member']) -> must clear Alice's state and load Bob's
		currentUser = 'bob';
		host.setViewer({ id: 'bob', roles: ['member'] });
		await flush();

		expect(shadow?.textContent).toContain('Bob Private Task');
		expect(shadow?.textContent).not.toContain('Alice Private Task');

		handle.unmount();
		container.remove();
		host.dispose();
		transport.close();
	});

	it('keeps action button mounted across text-field blur/change so the first click submits the edited value', async () => {
		const surface = await defineWebSurface({
			hostVersion: '1.0.0',
			audiences: ['member'],
			slots: { panel: { kind: 'owned', title: 'Panel' } },
			scopes: { 'notes:write': { title: 'Write Notes', host: ['member'] } },
			capabilities: {
				'notes.save': {
					kind: 'write',
					scopes: ['notes:write'],
					input: {
						type: 'object',
						properties: { text: { type: 'string' } },
						required: ['text'],
					},
					output: {
						type: 'object',
						properties: { saved: { type: 'string' } },
						required: ['saved'],
					},
				},
			},
		});

		const specSource = `---\ngraft: 1\nid: note-editor\nhost: web\nmount:\n  slot: panel\naudience:\n  - member\npermissions:\n  - notes:write\n---\n\n# Note Editor\n\nSave a note.\n\n## Acceptance Criteria\n\n- Saves the typed note text. {#saves-note}\n`;
		const validated = validateSpec(specSource, { surface });
		expect(validated.spec).toBeTruthy();
		const specHash = await hashSpec(specSource);
		const build: Build = {
			graft: 1,
			spec: { id: 'note-editor', hash: specHash },
			surface: { host: 'web', hostVersion: surface.hostVersion, hash: surface.hash! },
			mount: { slot: 'panel' },
			data: {},
			events: {
				save_note: {
					call: 'notes.save',
					input: { text: { $context: 'text' } },
					notice: 'Saved',
				},
			},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:web',
				initial: { form: { note: '' } },
				components: [
					{ id: 'root', component: 'Column', children: ['note_input', 'save_btn'] },
					{ id: 'note_input', component: 'TextField', label: 'Note', value: { '@path': '/form/note' } },
					{
						id: 'save_btn',
						component: 'Button',
						child: 'save_label',
						action: {
							event: {
								name: 'save_note',
								context: {
									text: { '@path': '/form/note' },
								},
							},
						},
					},
					{ id: 'save_label', component: 'Text', text: 'Save Note' },
				],
			},
			checks: [
				{
					criterion: 'saves-note',
					view_as: 'alice',
					fixtures: {
						users: { alice: 'member' },
						responses: { 'notes.save': { saved: 'Hello' } },
					},
					steps: [
						{ fill: 'note_input', value: 'Hello' },
						{ action: 'save_btn' },
					],
					expect: [{ called: { capability: 'notes.save', input: { text: 'Hello' } } }],
				},
			],
			refs: { slot: 'panel', catalog: {}, capabilities: ['notes.save'], scopes: ['notes:write'] },
			provenance: { compiler: 'test', model: 'test' },
		};
		build.refs = extractRefs(build, surface, webA2UIFormat);
		const [verification] = await verifyInWebSandbox([{ build, spec: validated.spec!, surface }]);
		expect(verification?.results.flatMap((r) => r.failures)).toEqual([]);
		expect(verification?.passed).toBe(true);

		const received: string[] = [];
		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {
				'notes.save': (input) => {
					const { text } = input as { text: string };
					received.push(text);
					return { saved: text };
				},
			},
		});

		await host.install({
			id: 'note-editor',
			title: 'Note Editor',
			source: specSource,
			manifest: validated.spec!.manifest,
			specHash,
			build,
			verification: verification!,
			grant: ['notes:write'],
			status: 'active',
		});

		const container = document.createElement('div');
		document.body.append(container);
		const handle = mountSlot(container, host, 'panel', { shadow: true });
		await flush();

		const shadow = container.firstElementChild?.shadowRoot!;
		const inputEl = shadow.querySelector('input[data-graft-input="note_input"]') as HTMLInputElement;
		const saveBtn = shadow.querySelector('button[data-graft-action="save_btn"]') as HTMLButtonElement;
		expect(inputEl).toBeTruthy();
		expect(saveBtn).toBeTruthy();

		// Simulate typing into the text field, then blurring (change event) right before the first click lands
		inputEl.value = 'Edited note value';
		inputEl.dispatchEvent(new Event('input', { bubbles: true }));
		inputEl.dispatchEvent(new Event('change', { bubbles: true }));

		// The exact same button element must remain mounted so the pending first click lands on it
		expect(saveBtn.isConnected).toBe(true);
		expect(shadow.querySelector('button[data-graft-action="save_btn"]')).toBe(saveBtn);

		// First click submits the edited value
		saveBtn.click();
		await flush();
		expect(received).toEqual(['Edited note value']);

		handle.unmount();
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
		const handle = mountSlot(container, host, 'panel', { shadow: true });
		await flush();

		const shadow = container.firstElementChild?.shadowRoot!;
		// Member sees the visible matching <h3>, so the fallback .graft-title is omitted
		expect(shadow.querySelector('h3.graft-heading')?.textContent).toBe('Gated Heading');
		expect(shadow.querySelector('.graft-title')).toBeNull();

		// Viewer hides the matching <h3>, so the fallback .graft-title is rendered
		host.setViewer({ id: 'bob', roles: ['viewer'] });
		await flush();

		expect(shadow.querySelector('h3.graft-heading')).toBeNull();
		expect(shadow.querySelector('.graft-title')?.textContent).toBe('Gated Heading');

		handle.unmount();
		container.remove();
		host.dispose();
	});
});

