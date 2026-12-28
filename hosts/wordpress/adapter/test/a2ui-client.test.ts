// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DataContext } from '@a2ui/web_core/v1_0';
import { PROTOCOL, type A2UIBuild } from '@swissspidy/graft-a2ui/client';
import { applyStore, createProcessor, surfaceId } from '../src/client/a2ui.tsx';

// Tests run from the repository root.
const example = (name: string) => JSON.parse(readFileSync(`${process.cwd()}/examples/builds/${name}.json`, 'utf8')) as A2UIBuild;
const can = () => true;

describe('the A2UI client', () => {
	it('seeds the model from the slot as the verifier does, with copies of the build’s values', () => {
		const build = example('publish-checklist');
		const before = JSON.stringify(build);
		const processor = createProcessor(build, { post: { id: 7, title: 'Draft B', excerpt: '', status: 'draft', can: { edit: true, publish: true } } }, can);
		const model = processor.getSurface(surfaceId)!.dataModel;
		expect(model.get('/form/title')).toBe('Draft B');
		expect(model.get('/form/facts')).toBe(false);
		model.set('/form/facts', true);
		expect(JSON.stringify(build)).toBe(before);
	});

	it('recomputes `computed` as the model changes', () => {
		const build = example('pending-by-author');
		const processor = createProcessor(build, {}, can);
		const model = processor.getSurface(surfaceId)!.dataModel;
		model.set('/pending', {
			items: [
				{ id: 1, title: 'Ada one', author: { id: 3, name: 'Ada' } },
				{ id: 2, title: 'Bob one', author: { id: 4, name: 'Bob' } },
			],
		});
		expect((model.get('/authors') as unknown[]).length).toBe(2);
		expect((model.get('/shown') as unknown[]).length).toBe(2);
		// What the author buttons' `set` writes.
		model.set('/form/author', 4);
		expect((model.get('/shown') as Array<{ title: string }>).map((p) => p.title)).toEqual(['Bob one']);
	});

	it('protects slot and declared data sources from runtime set, initial, and computed writes', async () => {
		const build = example('pending-by-author');
		build.ui.initial = {
			...build.ui.initial,
			'': { wiped: true },
			slot: { user: 'forged-initial' },
			pending: { items: [{ id: 998, title: 'Forged initial' }] },
			'slot/user': 'forged-nested-initial',
		};
		build.ui.computed = {
			...build.ui.computed,
			'': { wiped: true },
			slot: { user: 'forged-computed' },
			pending: { items: [{ id: 999, title: 'Forged computed' }] },
			'slot/user': 'forged-nested-computed',
			'pending/items': [{ id: 997, title: 'Forged nested' }],
			'a~1b': 'tilde',
		};
		const processor = createProcessor(build, { user: 'alice' }, can);
		const surface = processor.getSurface(surfaceId)!;
		const model = surface.dataModel;

		// Before host data loads, initial and computed must not claim slot or declared data keys.
		expect(model.get('/slot/user')).toBe('alice');
		expect(model.get('/pending')).toBeUndefined();
		expect(model.get('/slot~1user')).toBe('forged-nested-computed');
		expect(model.get('/a~01b')).toBe('tilde');

		// Loading host data triggers recompute; host values stay intact.
		const real = [{ id: 1, title: 'Real', author: { id: 3, name: 'Ada' } }];
		model.set('/pending', { items: real });
		expect(model.get('/slot/user')).toBe('alice');
		expect(model.get('/pending/items')).toEqual(real);
		expect(model.get('/pending~1items')).toEqual([{ id: 997, title: 'Forged nested' }]);

		// Runtime `set` through the live catalog refuses root, slot, and declared data sources.
		const root = new DataContext(surface, '/');
		for (const [target, value] of [
			['/', {}],
			['/slot/user', 'mallory'],
			['//slot/user', 'mallory'],
			['/pending/items', [{ id: 999, title: 'Forged' }]],
			['/pending', { items: [] }],
		] as const) {
			await root.resolveAction({ functionCall: { '@call': 'set', args: { target, value } } }, { userActivation: true });
		}
		expect(model.get('/slot/user')).toBe('alice');
		expect(model.get('/pending/items')).toEqual(real);

		// Unprotected UI-owned keys remain writable, and unchanged computed keys do not re-notify.
		let notifications = 0;
		const sub = model.subscribe('/', () => notifications++);
		await root.resolveAction({ functionCall: { '@call': 'set', args: { target: '/form/note', value: 'ok' } } }, { userActivation: true });
		sub.unsubscribe();
		expect(model.get('/form/note')).toBe('ok');
		expect(notifications).toBe(1);

		// Event store helper applyStore blocks root, slot, declared data sources, relative paths, and prototype segments.
		const loaded = new Set(['slot', ...Object.keys(build.data ?? {})]);
		for (const badPointer of ['/', '/slot', '/slot/user', '//slot/user', '/pending', '/pending/items', 'relative', '/__proto__/polluted', '/a/constructor/b', '/prototype']) {
			applyStore(processor, loaded, badPointer, 'forged');
		}
		expect(model.get('/slot/user')).toBe('alice');
		expect(model.get('/pending/items')).toEqual(real);
		expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

		applyStore(processor, loaded, '/form/stored', { ok: true });
		expect(model.get('/form/stored')).toEqual({ ok: true });
	});
});

describe('the plugin', () => {
	it('refuses builds in any UI protocol but the one the renderer draws', () => {
		const store = readFileSync(`${process.cwd()}/hosts/wordpress/plugin/includes/store.php`, 'utf8');
		expect(/const UI_PROTOCOL = '([^']+)';/.exec(store)?.[1]).toBe(PROTOCOL);
	});
});
