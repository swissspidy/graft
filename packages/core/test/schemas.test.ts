import { describe, expect, it } from 'vitest';
import { compileSchema } from '../src/index.ts';
import buildSchema from '../../../schemas/build.schema.json' with { type: 'json' };
import specSchema from '../../../schemas/spec.schema.json' with { type: 'json' };
import surfaceSchema from '../../../schemas/surface.schema.json' with { type: 'json' };

describe('schemas', () => {
	it.each([
		['spec', specSchema],
		['surface', surfaceSchema],
		['build', buildSchema],
	])('%s schema compiles', (_, schema) => {
		expect(() => compileSchema(schema)).not.toThrow();
	});

	it('accepts a hand-written review-queue build', () => {
		const validate = compileSchema(buildSchema);
		const build = {
			graft: 1,
			spec: { id: 'review-queue', hash: 'sha256:spec' },
			surface: { host: 'wordpress', hostVersion: '7.1', hash: 'sha256:surface' },
			mount: { slot: 'admin.page' },
			data: { queue: { call: 'posts.list', input: { status: 'pending' } } },
			ui: {
				protocol: 'a2ui/v1.0',
				catalogId: 'graft:wordpress',
				components: [
					{
						id: 'root',
						component: 'Table',
						rows: { '@path': '/queue/items' },
						fields: [{ id: 'title', label: 'Title', primary: true }],
						rowActions: [{ id: 'approve', label: 'Approve', action: { event: { name: 'approve', context: { id: { '@path': 'id' } } } } }],
						empty: 'Nothing to review',
					},
				],
			},
			events: { approve: { call: 'posts.update_status', input: { id: { $context: 'id' }, status: 'publish' }, then: ['remove-row:queue'] } },
			checks: [
				{
					criterion: 'contributors-no-approve',
					fixtures: { users: [{ as: 'c', role: 'contributor' }], posts: [{ status: 'pending', title: 'Draft A' }] },
					view_as: 'c',
					expect: [{ action: 'approve', available: false }],
				},
			],
			refs: {
				slot: 'admin.page',
				capabilities: ['posts.list', 'posts.update_status'],
				scopes: ['posts:read', 'posts.status:write'],
				catalog: { Table: ['empty', 'fields', 'rowActions', 'rows'] },
			},
			provenance: { compiler: 'handwritten', strategy: 'handwritten' },
		};
		expect(validate(build), JSON.stringify(validate.errors)).toBe(true);
		// Unknown $-keys are rejected: there is no expression form beyond the declared ones.
		expect(validate({ ...build, data: { queue: { call: 'posts.list', input: { x: { $eval: 'alert(1)', $data: 'a' } } } } })).toBe(false);
		// A build has a UI.
		const { ui: _ui, ...noUi } = build;
		expect(validate(noUi)).toBe(false);
	});

	it('accepts optional capability.subscription on surfaces and rejects invalid subscription descriptors', () => {
		const validate = compileSchema(surfaceSchema);
		const baseSurface = {
			graft: 1,
			host: 'web',
			hostVersion: '1.0.0',
			slots: { 'board.sidebar': { kind: 'extension', title: 'Board Sidebar' } },
			scopes: { 'tasks:read': { title: 'Read tasks' } },
			capabilities: {
				'tasks.list': {
					kind: 'read',
					input: { type: 'object' },
					output: { type: 'object' },
					scopes: ['tasks:read'],
					subscription: {
						modes: ['snapshot', 'patch', 'invalidate'],
						minIntervalMs: 50,
						rateLimit: { maxCalls: 20, windowMs: 1000 },
						maxSubscribers: 4,
					},
				},
			},
		};

		expect(validate(baseSurface), JSON.stringify(validate.errors)).toBe(true);

		// Empty modes array is rejected.
		expect(
			validate({
				...baseSurface,
				capabilities: {
					'tasks.list': { ...baseSurface.capabilities['tasks.list'], subscription: { modes: [] } },
				},
			}),
		).toBe(false);

		// Unknown mode is rejected.
		expect(
			validate({
				...baseSurface,
				capabilities: {
					'tasks.list': { ...baseSurface.capabilities['tasks.list'], subscription: { modes: ['stream'] } },
				},
			}),
		).toBe(false);

		// maxSubscribers < 1 and unknown subscription fields are rejected.
		expect(
			validate({
				...baseSurface,
				capabilities: {
					'tasks.list': { ...baseSurface.capabilities['tasks.list'], subscription: { modes: ['snapshot'], maxSubscribers: 0 } },
				},
			}),
		).toBe(false);
		expect(
			validate({
				...baseSurface,
				capabilities: {
					'tasks.list': { ...baseSurface.capabilities['tasks.list'], subscription: { modes: ['snapshot'], extra: true } },
				},
			}),
		).toBe(false);
	});

	it('accepts optional data.*.live, refs.subscriptions, and { push } check steps on builds', () => {
		const validate = compileSchema(buildSchema);
		const liveBuild = {
			graft: 1,
			spec: { id: 'live-board', hash: 'sha256:spec' },
			surface: { host: 'web', hostVersion: '1.0.0', hash: 'sha256:surface' },
			mount: { slot: 'board.sidebar' },
			data: {
				tasks: { call: 'tasks.list', live: true },
				patched: { call: 'tasks.list', live: { mode: 'patch' } },
			},
			ui: {
				protocol: 'a2ui/v1.0',
				catalogId: 'graft:web',
				components: [{ id: 'root', component: 'Text', text: 'Live' }],
			},
			events: {},
			checks: [
				{
					criterion: 'live-updates',
					steps: [
						{ push: 'tasks.list', data: { items: [{ id: 't1' }] } },
						{ push: 'tasks.list', mode: 'patch', ops: [{ op: 'replace', path: '/items/0/id', value: 't2' }] },
						{ push: 'tasks.list', mode: 'invalidate', input: { status: 'open' } },
					],
					expect: [{ text: 'Live' }],
				},
			],
			refs: {
				slot: 'board.sidebar',
				capabilities: ['tasks.list'],
				scopes: ['tasks:read'],
				catalog: { Text: ['text'] },
				subscriptions: ['tasks.list'],
			},
			provenance: { compiler: 'handwritten', strategy: 'handwritten' },
		};

		expect(validate(liveBuild), JSON.stringify(validate.errors)).toBe(true);

		// Invalid live mode is rejected.
		expect(validate({ ...liveBuild, data: { tasks: { call: 'tasks.list', live: { mode: 'stream' } } } })).toBe(false);
		// Invalid remove patch op with extra value is rejected.
		expect(
			validate({
				...liveBuild,
				checks: [
					{
						criterion: 'bad-patch',
						steps: [{ push: 'tasks.list', ops: [{ op: 'remove', path: '/items/0', value: 'nope' }] }],
						expect: [{ text: 'Live' }],
					},
				],
			}),
		).toBe(false);
	});
});

