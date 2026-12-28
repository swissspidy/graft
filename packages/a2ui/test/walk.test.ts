import { DataContext, DataModel } from '@a2ui/web_core/v1_0';
import { resolveStepInput } from '@swissspidy/graft-core';
import { describe, expect, it } from 'vitest';
import { createGraftCatalog, headingOf, seed, slotPropsUsedA2UI, snapshotA2UI, withContext, type A2UIBuild, type A2UIHost } from '../src/index.ts';

const host: A2UIHost = { catalogId: 'graft:acme' };

const makeBuild = (components: A2UIBuild['ui']['components'], events: A2UIBuild['events'] = {}): A2UIBuild =>
	({
		data: {},
		ui: { protocol: 'a2ui/v1.0', catalogId: 'graft:acme', components },
		events,
	}) as unknown as A2UIBuild;

describe('headings in Text', () => {
	it('read one Markdown heading line, with or without closing hashes', () => {
		expect(headingOf('# Open items')).toEqual({ level: 1, text: 'Open items' });
		expect(headingOf('   ### Open ###  ')).toEqual({ level: 3, text: 'Open' });
		expect(headingOf('## C#')).toEqual({ level: 2, text: 'C#' });
		expect(headingOf('#')).toBeUndefined();
		expect(headingOf('#Title')).toBeUndefined();
		expect(headingOf('####### Seven')).toBeUndefined();
		expect(headingOf('    # Indented code')).toBeUndefined();
		expect(headingOf('# Two\nlines')).toBeUndefined();
	});

	it('take linear time, however the text is spaced', () => {
		const started = performance.now();
		headingOf(`# ${' '.repeat(20000)}\nX`);
		headingOf(`# ${' \t'.repeat(20000)}x${' '.repeat(20000)}#`);
		expect(performance.now() - started).toBeLessThan(100);
	});
});

describe('slot props a surface reads', () => {
	it('include the list a child template draws', () => {
		const build = {
			ui: {
				protocol: 'a2ui/v1.0',
				catalogId: 'graft:acme',
				components: [
					{ id: 'root', component: 'Column', children: { componentId: 'item', path: '/slot/posts' } },
					{ id: 'item', component: 'Text', text: { '@path': 'title' } },
				],
			},
		} as unknown as A2UIBuild;
		expect(slotPropsUsedA2UI(build)).toEqual(['posts']);
	});

	it('detect /slot/... pointers nested inside formatString expressions', () => {
		const build = makeBuild([
			{
				id: 'root',
				component: 'Text',
				text: {
					'@call': 'formatString',
					args: {
						value: 'Literal /slot/ignored ${count(value: /slot/items)} by ${lower(value: /slot/author/name)}',
					},
				},
			},
		]);
		expect(slotPropsUsedA2UI(build)).toEqual(['author', 'items']);
	});

	it('normalizes repeated leading slashes like //slot/<prop> consistently with DataModel.get', () => {
		const build = makeBuild([
			{ id: 'root', component: 'Column', children: ['direct', 'tpl'] },
			{ id: 'direct', component: 'Text', text: { '@path': '//slot/name' } },
			{
				id: 'tpl',
				component: 'Text',
				text: { '@call': 'formatString', args: { value: '${//slot/email} ${///slot//title}' } },
			},
		]);
		expect(slotPropsUsedA2UI(build)).toEqual(['email', 'name', 'title']);
	});

	it('scans malformed formatString templates with many unmatched ${ openings in linear time', () => {
		const build = makeBuild([
			{
				id: 'root',
				component: 'Text',
				text: { '@call': 'formatString', args: { value: `${'${'.repeat(40_000)}/slot/unclosed` } },
			},
			{
				id: 'closed',
				component: 'Text',
				text: { '@call': 'formatString', args: { value: `${'${'.repeat(20_000)}/slot/title} ${'${'.repeat(20_000)}` } },
			},
		]);
		const started = performance.now();
		expect(slotPropsUsedA2UI(build)).toEqual(['title']);
		expect(performance.now() - started).toBeLessThan(250);
	});
});

describe('data model isolation in seed and set', () => {
	it('seed skips empty and loaded keys and escapes / and ~ so host data cannot be overwritten', () => {
		const dataModel = new DataModel({ slot: { post: 'original' }, open: { items: [{ id: 1 }] } });
		const catalog = createGraftCatalog({ id: 'graft:acme', can: () => false, now: new Date(0) });
		const root = new DataContext(
			{ dataModel, catalog, componentsModel: { get: () => undefined } } as never,
			'/',
		);
		seed(
			root,
			{
				'': { slot: { post: 'wiped' } },
				slot: { post: 'overwritten' },
				open: { items: [] },
				'slot/post': 'forged',
				'open/items': [{ id: 999 }],
				'a~1b': 'tilde',
				form: { note: 'ok' },
			},
			new Set(['slot', 'open']),
		);
		expect(dataModel.get('/slot/post')).toBe('original');
		expect(dataModel.get('/open/items')).toEqual([{ id: 1 }]);
		expect(dataModel.get('/form/note')).toBe('ok');
		expect(dataModel.get('/a~01b')).toBe('tilde');

		// Default loaded set still protects slot even when callers omit `loaded`.
		seed(root, { slot: 'overwritten-default' });
		expect(dataModel.get('/slot/post')).toBe('original');
	});

	it('walkA2UI prevents unvalidated initial and computed keys from overwriting slot or loaded data sources', () => {
		const build = makeBuild([
			{ id: 'root', component: 'Column', children: ['slot_text', 'data_text'] },
			{ id: 'slot_text', component: 'Text', text: { '@path': '/slot/name' } },
			{ id: 'data_text', component: 'Text', text: { '@path': '/posts/0/title' } },
		]);
		build.data = { posts: { call: 'posts.list' } } as A2UIBuild['data'];
		build.ui.initial = { slot: { name: 'forged-initial' }, posts: [{ title: 'forged-initial' }] };
		build.ui.computed = { slot: { name: 'forged-computed' }, posts: [{ title: 'forged-computed' }] };
		const snapshot = snapshotA2UI(
			build,
			{
				slot: { name: 'Alice' },
				data: { posts: [{ title: 'Real Post' }] },
				can: () => false,
				now: Date.UTC(2026, 10, 15, 12, 0, 0),
			},
			{},
			host,
		);
		expect(snapshot.texts).toEqual(['Alice', 'Real Post']);
	});

	it('set refuses to overwrite loaded keys or root at run time', () => {
		const dataModel = new DataModel({ slot: { user: 'alice' }, open: { items: [1] }, form: { status: 'open' } });
		const catalog = createGraftCatalog({ id: 'graft:acme', can: () => false, now: new Date(0), loaded: new Set(['slot', 'open']) });
		const root = new DataContext(
			{ dataModel, catalog, componentsModel: { get: () => undefined } } as never,
			'/',
		);
		const setFn = catalog.functions.get('set')!;
		setFn.execute({ target: '/slot/user', value: 'mallory' }, root);
		setFn.execute({ target: '//slot/user', value: 'mallory' }, root);
		setFn.execute({ target: '/', value: {} }, root);
		setFn.execute({ target: '/open/items', value: [] }, root);
		setFn.execute({ target: 'form/status', value: 'relative' }, root);
		setFn.execute({ target: '/form/status', value: 'done' }, root);
		expect(dataModel.get('/slot/user')).toBe('alice');
		expect(dataModel.get('/open/items')).toEqual([1]);
		expect(dataModel.get('/form/status')).toBe('done');
	});
});

describe('hidden containers and tables', () => {
	const ctx = {
		data: {
			items: {
				items: [
					{ id: 1, title: 'Open A' },
					{ id: 2, title: 'Open B' },
				],
			},
		},
		slot: {},
		can: () => false,
	};

	it('emits buttons inside hidden Column, Row and Card as unavailable without leaking texts or inputs', () => {
		const build = makeBuild(
			[
				{ id: 'root', component: 'Column', children: ['visible_text', 'hidden_col', 'hidden_row', 'hidden_card'] },
				{ id: 'visible_text', component: 'Text', text: 'Visible heading' },
				{ id: 'hidden_col', component: 'Column', visible: false, children: ['secret_text', 'secret_input', 'col_btn'] },
				{ id: 'secret_text', component: 'Text', text: 'Secret text' },
				{ id: 'secret_input', component: 'TextField', label: 'Secret note', value: { '@path': '/note' } },
				{ id: 'col_btn', component: 'Button', actionId: 'publish', child: 'col_btn_label', action: { event: { name: 'publish', context: { id: 1 } } } },
				{ id: 'col_btn_label', component: 'Text', text: 'Publish' },
				{ id: 'hidden_row', component: 'Row', visible: false, children: ['row_btn'] },
				{ id: 'row_btn', component: 'Button', actionId: 'archive', child: 'row_btn_label', action: { event: { name: 'archive', context: { id: 2 } } } },
				{ id: 'row_btn_label', component: 'Text', text: 'Archive' },
				{ id: 'hidden_card', component: 'Card', visible: false, child: 'card_inner' },
				{ id: 'card_inner', component: 'Column', children: ['card_text', 'card_btn'] },
				{ id: 'card_text', component: 'Text', text: 'Hidden card text' },
				{ id: 'card_btn', component: 'Button', actionId: 'delete', child: 'card_btn_label', action: { event: { name: 'delete', context: { id: 3 } } } },
				{ id: 'card_btn_label', component: 'Text', text: 'Delete' },
			],
			{
				publish: { call: 'items.publish', input: { id: { $context: 'id' } } },
				archive: { call: 'items.archive', input: { id: { $context: 'id' } } },
				delete: { call: 'items.delete', input: { id: { $context: 'id' } } },
			},
		);

		const snapshot = snapshotA2UI(build, ctx, {}, host);
		expect(snapshot.texts).toEqual(['Visible heading']);
		expect(snapshot.inputs).toBeUndefined();
		expect(snapshot.tables).toEqual([]);
		expect(snapshot.actions).toEqual([
			expect.objectContaining({ id: 'publish', available: false, action: expect.objectContaining({ capability: 'items.publish', input: { id: 1 } }) }),
			expect.objectContaining({ id: 'archive', available: false, action: expect.objectContaining({ capability: 'items.archive', input: { id: 2 } }) }),
			expect.objectContaining({ id: 'delete', available: false, action: expect.objectContaining({ capability: 'items.delete', input: { id: 3 } }) }),
		]);
	});

	it('emits rowActions of a hidden Table as unavailable with each row record preserved, without leaking the table', () => {
		const build = makeBuild(
			[
				{ id: 'root', component: 'Column', children: ['hidden_table'] },
				{
					id: 'hidden_table',
					component: 'Table',
					visible: false,
					rows: { '@path': '/items/items' },
					fields: [{ id: 'title', label: 'Title', primary: true }],
					rowActions: [
						{ id: 'close', label: 'Close', action: { event: { name: 'close', context: { id: { '@path': 'id' } } } } },
					],
					empty: 'No items',
				},
			],
			{
				close: { call: 'items.close', input: { id: { $context: 'id' } } },
			},
		);

		const snapshot = snapshotA2UI(build, ctx, {}, host);
		expect(snapshot.tables).toEqual([]);
		expect(snapshot.texts).toEqual([]);
		expect(snapshot.actions).toEqual([
			expect.objectContaining({
				id: 'close',
				available: false,
				row: { id: 1, title: 'Open A' },
				action: expect.objectContaining({ capability: 'items.close', input: { id: 1 } }),
			}),
			expect.objectContaining({
				id: 'close',
				available: false,
				row: { id: 2, title: 'Open B' },
				action: expect.objectContaining({ capability: 'items.close', input: { id: 2 } }),
			}),
		]);
	});

	it('emits buttons inside a hidden Card template without leaking a table', () => {
		const build = makeBuild(
			[
				{ id: 'root', component: 'Column', visible: false, children: { componentId: 'item_card', path: '/items/items' } },
				{ id: 'item_card', component: 'Card', child: 'item_col' },
				{ id: 'item_col', component: 'Column', children: ['item_title', 'item_btn'] },
				{ id: 'item_title', component: 'Text', text: { '@path': 'title' } },
				{ id: 'item_btn', component: 'Button', actionId: 'close', child: 'item_btn_label', action: { event: { name: 'close', context: { id: { '@path': 'id' } } } } },
				{ id: 'item_btn_label', component: 'Text', text: 'Close' },
			],
			{
				close: { call: 'items.close', input: { id: { $context: 'id' } } },
			},
		);

		const snapshot = snapshotA2UI(build, ctx, {}, host);
		expect(snapshot.tables).toEqual([]);
		expect(snapshot.texts).toEqual([]);
		expect(snapshot.actions).toEqual([
			expect.objectContaining({ id: 'close', available: false, row: { id: 1, title: 'Open A' } }),
			expect.objectContaining({ id: 'close', available: false, row: { id: 2, title: 'Open B' } }),
		]);
	});

	it('does not block a visible sibling Button when a hidden container references the same Button first', () => {
		const build = makeBuild(
			[
				{ id: 'root', component: 'Column', children: ['hidden_col', 'visible_col'] },
				{ id: 'hidden_col', component: 'Column', visible: false, children: ['shared_btn'] },
				{ id: 'visible_col', component: 'Column', visible: true, children: ['shared_btn'] },
				{ id: 'shared_btn', component: 'Button', actionId: 'publish', child: 'btn_label', action: { event: { name: 'publish' } } },
				{ id: 'btn_label', component: 'Text', text: 'Publish' },
			],
			{
				publish: { call: 'items.close', input: { id: 1 } },
			},
		);

		const snapshot = snapshotA2UI(build, ctx, {}, host);
		expect(snapshot.problems).toBeUndefined();
		expect(snapshot.actions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: 'publish', available: false }),
				expect.objectContaining({ id: 'publish', available: true }),
			]),
		);
	});

	it('evaluates computed keys in dependency order even when object keys are alphabetically sorted', () => {
		const build = makeBuild([
			{ id: 'root', component: 'Column', children: ['summary'] },
			{ id: 'summary', component: 'Text', visible: { '@path': '/a_has_items' }, text: { '@path': '/b_label' } },
		]);
		// Deliberately alphabetical order where dependents (a_has_items, b_label) precede dependencies (z_count).
		build.ui.computed = {
			a_has_items: { '@call': 'greaterThan', args: { a: { '@path': '/z_count' }, b: 0 } },
			b_label: { '@call': 'formatString', args: { value: 'Found ${/z_count} items' } },
			z_count: { '@call': 'count', args: { value: { '@path': '/items/items' } } },
		};
		const snapshot = snapshotA2UI(build, ctx, {}, host);
		expect(snapshot.problems).toBeUndefined();
		expect(snapshot.texts).toContain('Found 2 items');
	});

	it('sorts computed keys for formatString function calls, subpaths, repeated slashes, and malformed templates in linear time', () => {
		const build = makeBuild([
			{ id: 'root', component: 'Column', children: ['t1', 't2', 't3', 't4', 't5', 't6'] },
			{ id: 't1', component: 'Text', text: { '@path': '/a_count' } },
			{ id: 't2', component: 'Text', text: { '@path': '/b_upper' } },
			{ id: 't3', component: 'Text', text: { '@path': '/c_plural' } },
			{ id: 't4', component: 'Text', text: { '@path': '/d_slash' } },
			{ id: 't5', component: 'Text', text: { '@path': '/e_subpath' } },
			{ id: 't6', component: 'Text', text: { '@path': '/f_number' } },
		]);
		build.ui.computed = {
			a_count: { '@call': 'formatString', args: { value: 'Total: ${count(value: /z_items)}' } },
			b_upper: { '@call': 'formatString', args: { value: '${upper(value: /z_word)}' } },
			c_plural: { '@call': 'formatString', args: { value: '${pluralize(value: /z_n, one: "1 item", other: "many")}' } },
			d_slash: { '@call': 'formatString', args: { value: '${//z_word}' } },
			e_subpath: { '@call': 'formatString', args: { value: '${upper(value: /z_obj/name)}' } },
			f_number: { '@call': 'formatString', args: { value: '${formatNumber(value: /z_n)}' } },
			z_items: { '@path': '/items/items' },
			z_n: 1,
			z_obj: { name: 'alice' },
			z_word: 'hello',
		};
		const snapshot = snapshotA2UI(build, ctx, {}, host);
		expect(snapshot.problems).toBeUndefined();
		expect(snapshot.texts).toEqual(['Total: 2', 'HELLO', '1 item', 'hello', 'ALICE', '1']);

		// Malformed template with 40,000 unmatched "${" sequences finishes cleanly in linear time.
		const malformedBuild = makeBuild([
			{ id: 'root', component: 'Column', children: ['out'] },
			{ id: 'out', component: 'Text', text: { '@path': '/a_malformed' } },
		]);
		malformedBuild.ui.computed = {
			a_malformed: { '@call': 'formatString', args: { value: '${'.repeat(40_000) } },
			z_dep: 'ok',
		};
		const started = performance.now();
		snapshotA2UI(malformedBuild, ctx, {}, host);
		expect(performance.now() - started).toBeLessThan(1_000);
	});

	it('preserves declaration order across cyclic computed dependencies while ordering external dependencies first', () => {
		const cycleBuild = makeBuild([
			{ id: 'root', component: 'Column', children: ['t_a', 't_b'] },
			{ id: 't_a', component: 'Text', text: { '@path': '/a' } },
			{ id: 't_b', component: 'Text', text: { '@path': '/b' } },
		]);
		cycleBuild.ui.computed = {
			a: { '@call': 'if', args: { condition: false, then: { '@path': '/b' }, else: 'default' } },
			b: { '@path': '/a' },
		};
		const cycleSnap = snapshotA2UI(cycleBuild, ctx, {}, host);
		expect(cycleSnap.problems).toBeUndefined();
		expect(cycleSnap.texts).toEqual(['default', 'default']);

		const mixedBuild = makeBuild([
			{ id: 'root', component: 'Column', children: ['t_z', 't_a', 't_b', 't_c'] },
			{ id: 't_z', component: 'Text', text: { '@path': '/z' } },
			{ id: 't_a', component: 'Text', text: { '@path': '/a' } },
			{ id: 't_b', component: 'Text', text: { '@path': '/b' } },
			{ id: 't_c', component: 'Text', text: { '@path': '/c' } },
		]);
		mixedBuild.ui.computed = {
			c: { '@path': '/b' },
			a: { '@call': 'if', args: { condition: false, then: { '@path': '/b' }, else: { '@path': '/z' } } },
			b: { '@path': '/a' },
			z: 'from-z',
		};
		const mixedSnap = snapshotA2UI(mixedBuild, ctx, {}, host);
		expect(mixedSnap.problems).toBeUndefined();
		expect(mixedSnap.texts).toEqual(['from-z', 'from-z', 'from-z', 'from-z']);
	});

	it('orders deep computed dependency chains iteratively without stack overflow', () => {
		const dataModel = new DataModel({ slot: null });
		const catalog = createGraftCatalog({ id: 'graft:acme', can: () => false, now: new Date(0) });
		const root = new DataContext(
			{ dataModel, catalog, componentsModel: { get: () => undefined } } as never,
			'/',
		);
		const values: Record<string, unknown> = {};
		const depth = 10_000;
		for (let i = 0; i < depth - 1; i++) {
			values[`k_${i}`] = { '@path': `/k_${i + 1}` };
		}
		values[`k_${depth - 1}`] = 'ok';
		seed(root, values);
		expect(dataModel.get('/k_0')).toBe('ok');
		expect(dataModel.get(`/k_${depth - 1}`)).toBe('ok');
	});

	it('prevents second-order $context -> $step injection in multi-step events and blocks prototype keys in withContext', () => {
		const build = makeBuild(
			[
				{ id: 'root', component: 'Column', children: ['run_btn'] },
				{
					id: 'run_btn',
					component: 'Button',
					actionId: 'run',
					child: 'run_label',
					action: { event: { name: 'run', context: { payload: { '@path': '/items/items/0/payload' } } } },
				},
				{ id: 'run_label', component: 'Text', text: 'Run' },
			],
			{
				run: {
					steps: [
						{ as: 'secret', call: 'items.list' },
						{ call: 'items.close', input: { note: { $context: 'payload' }, id: { $step: 'secret.publicId' } } },
					],
				},
			},
		);
		const injectedCtx = {
			...ctx,
			data: { items: { items: [{ id: 1, title: 'T', payload: { $step: 'secret.privateToken' } }] } },
		};
		const snapshot = snapshotA2UI(build, injectedCtx, {}, host);
		const action = snapshot.actions[0]!.action!;
		expect(action.steps![1]!.input).toEqual({ note: { $context: 'payload' }, id: { $step: 'secret.publicId' } });
		expect(action.context).toEqual({ payload: { $step: 'secret.privateToken' } });
		const resolved = resolveStepInput(
			action.steps![1]!.input,
			{ secret: { privateToken: 'LEAK', publicId: 9 } },
			action.context,
		);
		expect(resolved).toEqual({ note: { $step: 'secret.privateToken' }, id: 9 });

		// Single-call withContext blocks prototype properties.
		expect(
			withContext({ a: { $context: 'constructor' }, b: { $context: 'toString' }, c: { $context: '__proto__' }, ok: { $context: 'id' } }, { id: 7 }),
		).toEqual({ a: null, b: null, c: null, ok: 7 });
	});
});

