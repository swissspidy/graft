// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { A2UIBuild } from '@swissspidy/graft-a2ui/client';
import { resolveStepInput, type Action } from '@swissspidy/graft-core';
import { A2UIRenderer, type ActionMessage, type A2UIProcessor } from '@swissspidy/a2ui-wp';
import { A2UIRoot, createProcessor, surfaceId } from '../src/client/a2ui.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
	container = document.createElement('div');
	document.body.append(container);
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

// Tests run from the repository root.
const reviewQueue = () => JSON.parse(readFileSync(`${process.cwd()}/examples/builds/review-queue.json`, 'utf8')) as A2UIBuild;
const post = (id: number, title: string) => ({ id, title, author: { id: 2, name: 'Ada' }, date: '2026-12-01T10:00:00' });

/** Draws the build with two queued posts and returns the processor and the action events it sends. */
function draw(build: A2UIBuild): { processor: A2UIProcessor; actions: ActionMessage[] } {
	const processor = createProcessor(build, {}, () => true);
	processor.processMessage({ version: '1.0', updateDataModel: { surfaceId, path: '/queue', value: { items: [post(5, 'Draft A'), post(6, 'Draft B')] } } });
	const actions: ActionMessage[] = [];
	act(() => root.render(<A2UIRenderer processor={processor} onAction={(message) => void actions.push(message)} />));
	return { processor, actions };
}

async function press(title: string, label: string) {
	const row = [...container.querySelectorAll('tbody tr')].find((tr) => tr.textContent?.includes(title))!;
	const button = [...row.querySelectorAll('button')].find((b) => b.textContent === label)!;
	await act(async () => {
		button.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

describe('the Table’s row actions', () => {
	it('send their event with its context resolved in the row’s scope', async () => {
		const { actions } = draw(reviewQueue());
		await press('Draft B', 'Approve');
		expect(actions.map(({ action }) => [action.name, action.context])).toEqual([['approve', { id: 6 }]]);
	});

	it('run a local `set` in the row’s scope, without an event', async () => {
		const build = reviewQueue();
		const table = build.ui.components.find((c) => c.component === 'Table')!;
		(table.rowActions as Array<Record<string, unknown>>)[0]!.action = { functionCall: { '@call': 'set', args: { target: '/form/picked', value: { '@path': 'id' } } } };
		const { processor, actions } = draw(build);
		await press('Draft B', 'Approve');
		expect(actions).toEqual([]);
		expect(processor.getSurface(surfaceId)!.dataModel.get('/form/picked')).toBe(6);
	});

	it('guards A2UIRoot onStore writes and passes raw multi-step inputs + context for single-pass resolution', async () => {
		const build = reviewQueue();
		build.events.approve = {
			steps: [
				{ as: 'secret', call: 'wp.posts.list', input: {} },
				{ call: 'wp.posts.publish', input: { id: { $context: 'id' }, note: { $context: 'note' }, token: { $step: 'secret.public' } }, store: '/form/stored' },
			],
		};
		const table = build.ui.components.find((c) => c.component === 'Table')!;
		(table.rowActions as Array<Record<string, unknown>>)[0]!.action = {
			event: { name: 'approve', context: { id: { '@path': 'id' }, note: { '@path': 'payload' } } },
		};
		const captured: Array<{ action: Action; onStore?: (pointer: string, value: unknown) => void }> = [];
		const rowData = {
			queue: {
				items: [{ ...post(5, 'Draft A'), payload: { $step: 'secret.private' } }],
			},
		};
		await act(async () => {
			root.render(
				<A2UIRoot
					build={build as never}
					data={rowData}
					slot={{ user: 'alice' }}
					can={() => true}
					invoke={async (action, onStore) => {
						captured.push({ action: action as Action, onStore });
					}}
				/>,
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await press('Draft A', 'Approve');
		expect(captured).toHaveLength(1);
		const { action, onStore } = captured[0]!;
		// Raw step.input keeps $context unexpanded, and context is attached on Action.
		expect(action.steps![1]!.input).toEqual({ id: { $context: 'id' }, note: { $context: 'note' }, token: { $step: 'secret.public' } });
		expect(action.context).toEqual({ id: 5, note: { $step: 'secret.private' } });
		expect(
			resolveStepInput(action.steps![1]!.input, { secret: { private: 'LEAK', public: 'OK' } }, action.context),
		).toEqual({ id: 5, note: { $step: 'secret.private' }, token: 'OK' });

		// onStore must be forwarded and must not throw on prototype segments or overwrite host-loaded /slot or /queue data.
		expect(typeof onStore).toBe('function');
		const store = onStore!;
		expect(() => {
			act(() => {
				store('/slot/user', 'mallory');
				store('//slot/user', 'mallory');
				store('/queue/items', []);
				store('/', {});
				store('relative', 'bad');
				store('/__proto__/polluted', 'yes');
				store('/form/stored', { ok: true });
			});
		}).not.toThrow();
		expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
		// Table still renders Draft A (confirming /queue/items was not wiped by onStore).
		expect(container.textContent).toContain('Draft A');
	});
});
