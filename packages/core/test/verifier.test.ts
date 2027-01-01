import { describe, expect, it } from 'vitest';
import {
	buildHash,
	describeCheck,
	expectationProblem,
	extractRefs,
	FixtureError,
	hashSurface,
	matchesRecord,
	validateSpec,
	verificationProblem,
	verifyBuild,
	type SubscriptionEvent,
	type Surface,
} from '../src/index.ts';
import { createCan, fakeSandbox, fixtures, format, pageBuild, spec, specSource, surface } from './fixtures/acme.ts';

describe('verifyBuild', () => {
	it('fails a check whose expectation is malformed or names two things, instead of passing part of it or throwing', async () => {
		const build = await pageBuild();
		build.checks = [
			{ criterion: 'open-only', fixtures, view_as: 'm', expect: [{ rows: 1 } as never] },
			{ criterion: 'close', fixtures, view_as: 'm', expect: [{ text: 'NOT SHOWN ANYWHERE', rows: ['Open A'] }] },
			// A kind decided before the view is read is one thing too.
			{ criterion: 'clerks', fixtures, view_as: 'm', expect: [{ refused: 'close', text: 'NOT SHOWN ANYWHERE' } as never] },
		];
		const result = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(result.results.map((r) => [r.criterion, r.passed])).toEqual([
			['open-only', false],
			['close', false],
			['clerks', false],
		]);
		expect(result.results[2]!.failures[0]).toContain('an expectation checks one thing');
		expect(result.results[0]!.failures[0]).toContain('"rows" must be a list of row labels');
		expect(result.results[1]!.failures[0]).toContain('an expectation checks one thing');
	});

	it('passes a build that meets its criteria', async () => {
		const sandbox = fakeSandbox();
		const result = await verifyBuild({ build: await pageBuild(), spec, surface, sandbox, createCan, format });
		expect(result.results.filter((r) => !r.passed)).toEqual([]);
		expect(result.passed).toBe(true);
		expect(result.unchecked).toEqual([]);
		expect(sandbox.calls).toContain('m items.close');
	});

	it('explains which criteria a wrong build breaks', async () => {
		const result = await verifyBuild({ build: await pageBuild({}), spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(result.passed).toBe(false);
		const failed = Object.fromEntries(result.results.filter((r) => !r.passed).map((r) => [r.criterion, r.failures]));
		expect(failed).toEqual({
			'open-only': ['Expected rows "Open A", found "Open A", "Done B".'],
			close: ['Expected rows (none), found "Done B".', 'Expected the text "All done" to be shown.'],
			clerks: ['Expected rows "Open A", found "Open A", "Done B".'],
		});
	});

	it('reports steps the host refuses and actions that are missing', async () => {
		const build = await pageBuild();
		build.checks = [
			{ criterion: 'close', fixtures, view_as: 'c', steps: [{ action: 'close', row: { title: 'Open A' } }], expect: [{ rows: [] }] },
			{ criterion: 'clerks', fixtures, view_as: 'm', steps: [{ action: 'close', row: { title: 'Nope' } }], expect: [{ rows: [] }] },
		];
		// Make the action visible to everyone so the host has to refuse it.
		const list = (build.ui.components as Array<Record<string, unknown>>)[2]!;
		delete (list.rowActions as Array<Record<string, unknown>>)[0]!.visible;
		build.refs = extractRefs(build, surface, format);
		const result = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(result.results.map((r) => r.failures)).toEqual([
			['Step 1: "close" was refused: Only managers may close items (forbidden).'],
			['Step 1: no available "close" action for title "Nope".'],
		]);
		expect(result.unchecked).toEqual(['open-only', 'empty']);
	});

	it('calls hidden actions directly, and checks that the host refuses them', async () => {
		const build = await pageBuild();
		build.checks = [
			// A clerk is not offered "close", and the host refuses it when called anyway.
			{ criterion: 'clerks', fixtures, view_as: 'c', steps: [{ action: 'close', row: { title: 'Open A' }, direct: true }], expect: [{ refused: 'close', row: { title: 'Open A' } }, { rows: ['Open A'] }] },
			// A manager's direct call goes through, so it was not refused.
			{ criterion: 'close', fixtures, view_as: 'm', steps: [{ action: 'close', row: { title: 'Open A' }, direct: true }], expect: [{ refused: 'close' }, { item: { title: 'Open A', status: 'done' } }] },
			// Without a direct step there is nothing to have been refused.
			{ criterion: 'clerks', fixtures, view_as: 'c', expect: [{ refused: 'close' }] },
			{ criterion: 'clerks', fixtures, view_as: 'c', steps: [{ action: 'nope', direct: true }], expect: [{ rows: [] }] },
		];
		const sandbox = fakeSandbox();
		const result = await verifyBuild({ build, spec, surface, sandbox, createCan, format });
		expect(result.results.map((r) => r.failures)).toEqual([
			[],
			['Expected a direct call of "close" to be refused, but it went through.'],
			['Expected a direct call of "close" to be refused, but the check makes none (a step {"action": "close", "direct": true}).'],
			['Step 1: no "nope" action.'],
		]);
		expect(sandbox.calls).toContain('c items.close');
	});

	it('fails a check whose fixtures the host cannot create, and runs the others', async () => {
		const build = await pageBuild();
		const sandbox = fakeSandbox();
		const seed = sandbox.seed.bind(sandbox);
		let seeded = 0;
		sandbox.seed = async (f) => {
			if (seeded++ === 0) {
				throw new FixtureError('Unknown collection "pages".');
			}
			return seed(f);
		};
		const result = await verifyBuild({ build, spec, surface, sandbox, createCan, format });
		expect(result.results[0]!.failures).toEqual(['The check\'s fixtures cannot be created: Unknown collection "pages".']);
		expect(result.results.slice(1).every((r) => r.passed)).toBe(true);
	});

	it('prepares each check in one call when the sandbox can', async () => {
		const build = await pageBuild();
		const separate = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
		const base = fakeSandbox();
		let arranged = 0;
		const sandbox = {
			...base,
			reset: () => Promise.reject(new Error('reset called')),
			seed: () => Promise.reject(new Error('seed called')),
			scopes: () => Promise.reject(new Error('scopes called')),
			async arrange(f: Record<string, unknown>, scopes: string[]) {
				if (arranged++ === 0) {
					throw new FixtureError('Unknown collection "pages".');
				}
				await base.reset();
				const { users } = await base.seed(f);
				return { users, scopes: Object.fromEntries(await Promise.all(Object.keys(users).map(async (user) => [user, await base.scopes(user, scopes)] as const))) };
			},
		};
		const result = await verifyBuild({ build, spec, surface, sandbox, createCan, format });
		expect(arranged).toBe(build.checks.length);
		expect(result.results[0]!.failures).toEqual(['The check\'s fixtures cannot be created: Unknown collection "pages".']);
		expect(result.results.slice(1)).toEqual(separate.results.slice(1));
	});

	it('lets other sandbox errors through', async () => {
		const sandbox = fakeSandbox();
		sandbox.seed = async () => {
			throw new Error('sandbox: 500');
		};
		await expect(verifyBuild({ build: await pageBuild(), spec, surface, sandbox, createCan, format })).rejects.toThrow('sandbox: 500');
	});

	it('renders nothing for users outside the audience', async () => {
		const build = await pageBuild();
		build.checks = [{ criterion: 'open-only', fixtures, view_as: 'x', expect: [{ rows: [] }, { text: 'Open items' }] }];
		const result = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(result.results[0]!.failures).toEqual(['Expected the text "Open items" to be shown.']);
	});

	it('renders extension slots once per instance and binds actions to it', async () => {
		const build = await pageBuild();
		build.mount = { slot: 'item.actions' };
		build.data = {};
		build.ui = {
			...build.ui,
			components: [
				{
					id: 'root',
					component: 'Button',
					actionId: 'close',
					child: 'close_label',
					action: { event: { name: 'close', context: { id: { '@path': '/slot/item/id' } } } },
					'@checks': [
						{ condition: { '@call': 'equals', args: { a: { '@path': '/slot/item/status' }, b: 'open' } }, message: 'Only open items close.' },
						{ condition: { '@call': 'can', args: { scope: 'items:write' } }, message: 'Only managers close items.' },
					],
				},
				{ id: 'close_label', component: 'Text', text: 'Close' },
			],
		};
		build.events = { close: { call: 'items.close', input: { id: { $context: 'id' } }, then: ['reload:page'] } };
		build.checks = [
			{
				criterion: 'close',
				fixtures,
				view_as: 'm',
				expect: [
					{ action: 'close', row: { title: 'Open A' } },
					{ action: 'close', row: { title: 'Done B' }, available: false },
				],
			},
			{
				criterion: 'open-only',
				fixtures,
				view_as: 'm',
				steps: [{ action: 'close', row: { title: 'Open A' } }],
				expect: [{ item: { title: 'Open A', status: 'done' } }, { action: 'close', available: false }],
			},
		];
		build.refs = extractRefs(build, surface, format);
		const result = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(result.results.flatMap((r) => r.failures)).toEqual([]);
	});

	it('refuses capabilities outside the build or the requested permissions', async () => {
		const narrow = validateSpec(specSource.replace('[items:read, items:write]', '[items:read]')).spec!;
		const build = await pageBuild();
		build.checks = [build.checks[1]!];
		const result = await verifyBuild({ build, spec: narrow, surface, sandbox: fakeSandbox(), createCan: () => () => true, format });
		expect(result.results[0]!.failures[0]).toContain('(graft_not_granted)');
	});

	it('splits then ops at the first colon and only reloads on reload:page', async () => {
		for (const op of ['remove-row:ns:open', 'refresh:ns:open']) {
			const build = await pageBuild();
			build.data = { 'ns:open': { call: 'items.list', input: { status: 'open' } } };
			(build.ui.components as Array<Record<string, unknown>>)[2]!.rows = { '@path': '/ns:open/items' };
			build.events.close!.then = [op];
			build.checks = [build.checks[1]!];
			build.refs = extractRefs(build, surface, format);
			const result = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
			expect(result.results[0]!.failures).toEqual([]);
		}

		// Trailing unknown segments, bare ops without a colon, and non-page reload targets must not touch `open` or reload.
		const ignored = await pageBuild();
		ignored.data = {
			open: { call: 'items.list', input: { status: 'open' } },
			'': { call: 'items.list', input: { status: 'open' } },
		};
		ignored.events.close!.then = ['remove-row:open:extra', 'refresh:open:extra', 'refresh', 'remove-row', 'reload', 'reload:other', 'reload:page:extra'];
		ignored.checks = [
			{
				criterion: 'close',
				fixtures,
				view_as: 'm',
				steps: [{ action: 'close', row: { title: 'Open A' } }],
				expect: [{ rows: ['Open A'] }],
			},
		];
		ignored.refs = extractRefs(ignored, surface, format);
		const sandbox = fakeSandbox();
		const ignoredResult = await verifyBuild({ build: ignored, spec, surface, sandbox, createCan, format });
		expect(ignoredResult.results[0]!.failures).toEqual([]);
		expect(sandbox.calls.filter((c) => c === 'm items.list')).toHaveLength(2); // initial load of `open` and `""` only

		// A present colon with an empty target still refreshes a declared `""` source.
		const emptyTarget = structuredClone(ignored);
		emptyTarget.events.close!.then = ['refresh:'];
		const emptySandbox = fakeSandbox();
		await verifyBuild({ build: emptyTarget, spec, surface, sandbox: emptySandbox, createCan, format });
		expect(emptySandbox.calls.filter((c) => c === 'm items.list')).toHaveLength(3);
	});

	it('runs queued refresh ops after remove-row, matching the React renderer', async () => {
		for (const then of [
			['refresh:ns:open', 'remove-row:ns:open'],
			['remove-row:ns:open', 'refresh:ns:open'],
		]) {
			const build = await pageBuild();
			build.data = { 'ns:open': { call: 'items.list', input: { status: 'open' } } };
			(build.ui.components as Array<Record<string, unknown>>)[2]!.rows = { '@path': '/ns:open/items' };
			build.events.close!.then = then;
			build.checks = [
				{
					criterion: 'close',
					fixtures,
					view_as: 'm',
					steps: [{ action: 'close', row: { title: 'Open A' } }],
					expect: [{ rows: ['Open A'] }],
				},
				{
					criterion: 'empty',
					fixtures,
					view_as: 'm',
					steps: [{ action: 'close', row: { title: 'Open A' } }],
					expect: [{ rows: [] }],
				},
			];
			build.refs = extractRefs(build, surface, format);
			// Server accepts items.close without removing id 1 from the list.
			const base = fakeSandbox();
			const sandbox = {
				...base,
				async call(user: string, name: string, input: unknown) {
					if (name === 'items.close') {
						base.calls.push(`${user} ${name}`);
						return { id: 1, title: 'Open A', status: 'open' };
					}
					return base.call(user, name, input);
				},
			};
			const result = await verifyBuild({ build, spec, surface, sandbox, createCan, format });
			expect(result.results[0]!.failures).toEqual([]);
			expect(result.results[1]!.passed).toBe(false);
			expect(result.results[1]!.failures[0]).toContain('found "Open A"');
			expect(base.calls.filter((c) => c === 'm items.list')).toHaveLength(4); // initial + refresh for each of the 2 checks
		}
	});
});

describe('verificationProblem', () => {
	it('accepts the record of the build it verified, and nothing else', async () => {
		const build = await pageBuild();
		const verification = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(verification.build).toBe(await buildHash(build));
		expect(await verificationProblem(verification, build)).toBeUndefined();

		// The same build, changed afterwards in a way that still validates.
		const edited = structuredClone(build);
		(edited.ui.components as Array<Record<string, unknown>>).push({ id: 'note', component: 'Text', text: 'Edited by hand' });
		expect(await verificationProblem(verification, edited)).toMatch(/another build/);

		expect(await verificationProblem({ ...verification, build: undefined }, build)).toMatch(/does not name the build/);
		expect(await verificationProblem({ ...verification, passed: false }, build)).toMatch(/did not pass/);
		expect(await verificationProblem({ ...verification, results: verification.results.slice(1) }, build)).toMatch(/did not pass/);
		expect(await verificationProblem({ ...verification, unchecked: ['close'] }, build)).toMatch(/did not pass/);
		// A result that says it passed but lists failures contradicts itself.
		expect(await verificationProblem({ ...verification, results: verification.results.map((r, i) => (i === 0 ? { ...r, failures: ['Expected a row.'] } : r)) }, build)).toMatch(/did not pass/);
		expect(await verificationProblem(undefined, build)).toMatch(/no verification/);

		// A build without checks verifies nothing, even when its record says it passed.
		const unchecked = { ...structuredClone(build), checks: [] };
		const empty = { ...verification, build: await buildHash(unchecked), results: [], unchecked: [] };
		expect(await verificationProblem(empty, unchecked)).toMatch(/did not pass/);
		expect(await verificationProblem({ ...empty, results: undefined as never }, unchecked)).toMatch(/did not pass/);
	});

	it('holds a record to the spec and surface its build names', async () => {
		const build = await pageBuild();
		const verification = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
		// Rewriting the record to name another spec or surface does not make it fit.
		expect(await verificationProblem({ ...verification, spec: { ...verification.spec, hash: 'sha256:other' } }, build)).toMatch(/another version of the spec/);
		expect(await verificationProblem({ ...verification, surface: { ...verification.surface, hash: 'sha256:other' } }, build)).toMatch(/another surface/);
	});

	it('records the verified surface hash rather than trusting the build claim', async () => {
		const build = await pageBuild();
		build.surface.hash = 'sha256:claimed-by-build';
		const verification = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(verification.surface.hash).toBe(await hashSurface(surface));
		expect(await verificationProblem(verification, build)).toMatch(/another surface/);
	});
});

describe('matchesRecord', () => {
	it('matches direct own properties and never falls back to nested objects', () => {
		const row = { id: 1, title: 'Open A', author: { id: 3, name: 'Ada' } };
		expect(matchesRecord({ id: 1, title: 'Open A' }, row)).toBe(true);
		expect(matchesRecord({ id: 3 }, row)).toBe(false);
		expect(matchesRecord({ name: 'Ada' }, row)).toBe(false);
		expect(matchesRecord({ id: 3 }, { author: { id: 3 } })).toBe(false);
		expect(matchesRecord({ toString: 'x' }, row)).toBe(false);
		expect(matchesRecord({ id: 1 }, [{ id: 1 }])).toBe(false);
	});

	it('matches an extension slot subject directly without falling back to nested objects', async () => {
		const build = await pageBuild();
		build.mount = { slot: 'item.actions' };
		build.data = {};
		build.ui = {
			...build.ui,
			components: [
				{
					id: 'root',
					component: 'Button',
					actionId: 'close',
					child: 'close_label',
					action: { event: { name: 'close', context: { id: { '@path': '/slot/item/id' } } } },
				},
				{ id: 'close_label', component: 'Text', text: 'Close' },
			],
		};
		build.events = { close: { call: 'items.close', input: { id: { $context: 'id' } }, then: ['reload:page'] } };
		build.checks = [
			{
				criterion: 'close',
				fixtures,
				view_as: 'm',
				expect: [
					{ action: 'close', row: { title: 'Open A' } },
					{ action: 'close', row: { id: 99 }, available: false },
				],
			},
		];
		build.refs = extractRefs(build, surface, format);
		const sandbox = fakeSandbox();
		const baseSlots = sandbox.slotInstances.bind(sandbox);
		sandbox.slotInstances = async (user, slot, options) =>
			(await baseSlots(user, slot, options)).map((s) => (s.item ? { item: { ...(s.item as object), author: { id: 99, name: 'Ada' } } } : s));
		const result = await verifyBuild({ build, spec, surface, sandbox, createCan, format });
		expect(result.results[0]!.failures).toEqual([]);
	});

	it('fails cleanly when view_as or trigger step names a prototype property', async () => {
		const build = await pageBuild();
		build.checks = [
			{
				criterion: 'open-only',
				fixtures: { users: [{ as: 'm', roles: ['manager'] }], items: [] },
				view_as: 'constructor',
				expect: [{ rows: [] }],
			},
			{
				criterion: 'close',
				fixtures: { users: [{ as: 'm', roles: ['manager'] }], items: [] },
				view_as: 'm',
				steps: [{ trigger: 'constructor' }],
				expect: [{ rows: [] }],
			},
		];
		const result = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(result.passed).toBe(false);
		expect(result.results[0]!.failures).toEqual(['The check views as "constructor", who is not in its fixtures.']);
		expect(result.results[1]!.failures).toEqual(['Step 1: the build has no trigger "constructor".']);
	});

	it('does not read Object.prototype or pollute data on remove-row with a prototype key', async () => {
		const build = await pageBuild();
		build.checks = [
			{
				criterion: 'close',
				fixtures,
				view_as: 'm',
				steps: [{ action: 'close', row: { title: 'Open A' } }],
				expect: [{ text: 'ok' }],
			},
		];
		const seenData: Record<string, unknown>[] = [];
		const result = await verifyBuild({
			build,
			spec,
			surface,
			sandbox: fakeSandbox(),
			createCan,
			snapshot: (_build, ctx) => {
				seenData.push(ctx.data);
				return {
					texts: ['ok'],
					tables: [],
					actions: [
						{
							id: 'close',
							label: 'Close',
							available: true,
							row: { id: 1, title: 'Open A' },
							action: {
								$action: true,
								capability: 'items.close',
								input: { id: 1 },
								then: ['remove-row:constructor'],
								row: { id: 1, title: 'Open A' },
							},
						},
					],
				};
			},
		});
		expect(result.results[0]!.failures).toEqual([]);
		expect(seenData).toHaveLength(2);
		expect(Object.hasOwn(seenData[1]!, 'constructor')).toBe(false);
	});
});

describe('expectationProblem', () => {
	it('accepts valid expectations for every built-in kind', () => {
		expect(expectationProblem({ rows: ['Open A'] })).toBeUndefined();
		expect(expectationProblem({ rows: [], in: 'todo' })).toBeUndefined();
		expect(expectationProblem({ columns: ['Title', 'Status'] })).toBeUndefined();
		expect(expectationProblem({ text: 'All done' })).toBeUndefined();
		expect(expectationProblem({ cell: { column: 'Status', text: 'Open', row: { title: 'Open A' } } })).toBeUndefined();
		expect(expectationProblem({ cell: { column: 'Status', tone: 'warning' } })).toBeUndefined();
		expect(expectationProblem({ action: 'close', available: false, row: { title: 'Open A' } })).toBeUndefined();
		expect(expectationProblem({ input: 'note', value: 'hello', row: { title: 'Open A' } })).toBeUndefined();
		expect(expectationProblem({ refused: 'close', row: { title: 'Open A' } })).toBeUndefined();
		expect(expectationProblem({ run: { trigger: 'stale', calls: 1, failed: 0, skipped: 0, matched: 1, status: 'ok' } })).toBeUndefined();
		expect(expectationProblem({ run: { calls: 1 } })).toBeUndefined();
		// Host assertion passes through.
		expect(expectationProblem({ item: { title: 'Open A', status: 'done' } })).toBeUndefined();
	});

	it('rejects malformed expectations with specific messages', () => {
		expect(expectationProblem({ rows: ['Open A'], in: 42 })).toMatch(/"in"/);
		expect(expectationProblem({ columns: 'Title' })).toMatch(/"columns"/);
		expect(expectationProblem({ text: 123 })).toMatch(/"text"/);
		expect(expectationProblem({ cell: { text: 'Open' } })).toMatch(/"column"/);
		expect(expectationProblem({ cell: { column: '' , text: 'Open' } })).toMatch(/"column"/);
		expect(expectationProblem({ cell: { column: 'Status' } })).toMatch(/at least one of "text" or "tone"/);
		expect(expectationProblem({ cell: { column: 'Status', text: 5 } })).toMatch(/"cell\.text"/);
		expect(expectationProblem({ cell: { column: 'Status', tone: true } })).toMatch(/"cell\.tone"/);
		expect(expectationProblem({ cell: { column: 'Status', text: 'Open', row: 'Open A' } })).toMatch(/"cell\.row"/);
		expect(expectationProblem({ action: '' })).toMatch(/"action"/);
		expect(expectationProblem({ action: 'close', available: 'yes' })).toMatch(/"available"/);
		expect(expectationProblem({ action: 'close', row: ['Open A'] })).toMatch(/"row"/);
		expect(expectationProblem({ input: '' , value: 'x' })).toMatch(/"input"/);
		expect(expectationProblem({ input: 'note' })).toMatch(/"value"/);
		expect(expectationProblem({ input: 'note', value: 'x', row: null })).toMatch(/"row"/);
		expect(expectationProblem({ refused: '' })).toMatch(/"refused"/);
		expect(expectationProblem({ refused: 'close', row: 'Open A' })).toMatch(/"row"/);
		expect(expectationProblem({ run: null })).toMatch(/"run"/);
		expect(expectationProblem({ run: {} })).toMatch(/at least one of/);
		expect(expectationProblem({ run: { trigger: 1, calls: 1 } })).toMatch(/"run\.trigger"/);
		expect(expectationProblem({ run: { trigger: '', calls: 1 } })).toMatch(/"run\.trigger" must be a non-empty string/);
		expect(expectationProblem({ run: { trigger: '   ', calls: 1 } })).toMatch(/"run\.trigger" must be a non-empty string/);
		expect(expectationProblem({ run: { calls: '1' } })).toMatch(/"run\.calls"/);
		expect(expectationProblem({ run: { status: 200 } })).toMatch(/"run\.status"/);
	});

	it('rejects combined view+host keys, typoed modifiers, and unknown inner keys', () => {
		expect(expectationProblem({ text: 'Saved', post: { title: 'A', status: 'publish' } })).toMatch(/unexpected key "post"/);
		expect(expectationProblem({ action: 'close', availble: false })).toMatch(/unexpected key "availble"/);
		expect(expectationProblem({ rows: ['Open A'], zone: 'todo' })).toMatch(/unexpected key "zone"/);
		expect(expectationProblem({ columns: ['Title'], extra: true })).toMatch(/unexpected key "extra"/);
		expect(expectationProblem({ input: 'note', value: 'x', target: {} })).toMatch(/unexpected key "target"/);
		expect(expectationProblem({ refused: 'close', available: false })).toMatch(/unexpected key "available"/);
		expect(expectationProblem({ cell: { column: 'Status', text: 'Open', color: 'red' } })).toMatch(/"cell" has unexpected key "color"/);
		expect(expectationProblem({ run: { calls: 1, unknown: true } })).toMatch(/"run" has unexpected key "unknown"/);
	});

	it('rejects empty and multi-host expectations', () => {
		expect(expectationProblem({})).toMatch(/empty/);
		expect(expectationProblem({ item: { title: 'Open A' }, extraHost: { status: 'open' } })).toMatch(/checks one thing/);
	});

	it('fails verifyBuild on an empty run.trigger while an omitted selector picks the latest run', async () => {
		const build = await pageBuild();
		build.triggers = {
			earlier: { schedule: { every: '1d' }, targets: { call: 'items.list' }, call: 'items.close' },
			daily: { schedule: { every: '1d' }, targets: { call: 'items.list' }, call: 'items.close' },
		};
		build.checks = [
			{
				criterion: 'close',
				fixtures,
				view_as: 'm',
				steps: [{ trigger: 'daily' }],
				expect: [{ run: { trigger: '', calls: 1 } }],
			},
			{
				criterion: 'open-only',
				fixtures,
				view_as: 'm',
				steps: [{ trigger: 'earlier' }, { trigger: 'daily' }],
				expect: [{ run: { calls: 1 } }, { run: { trigger: 'earlier', calls: 2 } }],
			},
		];
		const sandbox = {
			...fakeSandbox(),
			async fire({ trigger }: { trigger: string }) {
				const count = trigger === 'earlier' ? 2 : 1;
				return {
					trigger,
					status: 'ok' as const,
					targets: count,
					matched: count,
					skipped: 0,
					calls: Array.from({ length: count }, (_, idx) => ({ target: { id: idx + 1 }, input: { id: idx + 1 }, ok: true })),
				};
			},
		};
		const result = await verifyBuild({ build, spec, surface, sandbox, createCan, format });
		expect(result.results[0]!.passed).toBe(false);
		expect(result.results[0]!.failures[0]).toMatch(/"run\.trigger" must be a non-empty string/);
		expect(result.results[1]!.failures).toEqual([]);
	});

	describe('{ push } live subscription simulation', () => {
		function liveSurface(
			overrides: Partial<NonNullable<Surface['capabilities']['items.list']['subscription']>> = {},
			extraCap: Partial<Surface['capabilities']['items.list']> = {},
		): Surface {
			const s = structuredClone(surface);
			s.capabilities['items.list'] = {
				...s.capabilities['items.list']!,
				output: {
					type: 'object',
					properties: {
						items: {
							type: 'array',
							items: {
								type: 'object',
								properties: {
									id: { type: 'integer' },
									title: { type: 'string' },
									status: { type: 'string' },
								},
								required: ['id', 'title', 'status'],
								additionalProperties: false,
							},
						},
					},
					required: ['items'],
					additionalProperties: false,
				},
				subscription: {
					modes: ['snapshot', 'patch', 'invalidate'],
					...overrides,
				},
				...extraCap,
			};
			return s;
		}

		it('updates rendered snapshots via snapshot, patch, and invalidate pushes and invokes sandbox.push', async () => {
			const s = liveSurface();
			const build = await pageBuild();
			build.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
			build.refs = extractRefs(build, s, format);

			const pushedEvents: Array<{ capability: string; event: SubscriptionEvent }> = [];
			let extraItem: { id: number; title: string; status: string } | undefined;
			const base = fakeSandbox();
			const sandbox = {
				...base,
				async reset() {
					extraItem = undefined;
					await base.reset();
				},
				async call(user: string, cap: string, input: unknown) {
					const res = (await base.call(user, cap, input)) as { items?: Array<{ id: number; title: string; status: string }> };
					if (cap === 'items.list' && extraItem && res.items) {
						return { items: [...res.items, extraItem] };
					}
					return res;
				},
				async push(capability: string, event: SubscriptionEvent) {
					pushedEvents.push({ capability, event });
					if (event.type === 'invalidate') {
						extraItem = { id: 99, title: 'Reloaded Live', status: 'open' };
					}
				},
			};

			build.checks = [
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [
						{
							push: 'items.list',
							data: {
								items: [
									{ id: 1, title: 'Open A', status: 'open', undeclaredSecret: 'DROP_ME' },
									{ id: 3, title: 'Pushed Live', status: 'open' },
								],
							},
						},
					],
					expect: [{ rows: ['Open A', 'Pushed Live'] }],
				},
				{
					criterion: 'close',
					fixtures,
					view_as: 'm',
					steps: [
						{
							push: 'items.list',
							ops: [{ op: 'add', path: '/items/-', value: { id: 4, title: 'Patched Live', status: 'open' } }],
						},
					],
					expect: [{ rows: ['Open A', 'Patched Live'] }],
				},
				{
					criterion: 'clerks',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', mode: 'invalidate' }],
					expect: [{ rows: ['Open A', 'Reloaded Live'] }],
				},
				{
					criterion: 'empty',
					fixtures,
					view_as: 'x', // outside audience -> no-op push
					steps: [{ push: 'items.list', data: { items: [{ id: 10, title: 'Hidden', status: 'open' }] } }],
					expect: [{ rows: [] }],
				},
			];

			const result = await verifyBuild({ build, spec, surface: s, sandbox, createCan, format });
			expect(result.results.flatMap((r) => r.failures)).toEqual([]);
			expect(result.passed).toBe(true);
			expect(pushedEvents).toHaveLength(3);
			// Undeclared properties were projected out before sandbox.push received the event.
			expect(pushedEvents[0]!.event).toEqual({
				type: 'snapshot',
				data: {
					items: [
						{ id: 1, title: 'Open A', status: 'open' },
						{ id: 3, title: 'Pushed Live', status: 'open' },
					],
				},
			});
			expect(pushedEvents[1]!.event.type).toBe('patch');
			expect(pushedEvents[2]!.event).toEqual({ type: 'invalidate' });
		});

		it('fails when the build did not subscribe, filters by step.input, and preserves entered form state', async () => {
			const s = liveSurface();
			const nonLive = await pageBuild();
			nonLive.checks = [
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', data: { items: [{ id: 1, title: 'Open A', status: 'open' }] } }],
					expect: [{ rows: ['Open A'] }],
				},
			];
			const nonLiveRes = await verifyBuild({ build: nonLive, spec, surface: s, sandbox: fakeSandbox(), createCan, format });
			expect(nonLiveRes.results[0]!.passed).toBe(false);
			expect(nonLiveRes.results[0]!.failures[0]).toContain('graft_subscription_not_in_build');

			// Preserve entered form state across live push and filter by step.input.
			const withInput = await pageBuild();
			withInput.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
			withInput.ui.initial = { draft: { note: '' } };
			(withInput.ui.components as Array<Record<string, unknown>>).push({
				id: 'note_input',
				component: 'TextField',
				label: 'Note',
				value: { '@path': '/draft/note' },
			});
			((withInput.ui.components as Array<Record<string, unknown>>)[0]!.children as string[]).push('note_input');
			withInput.refs = extractRefs(withInput, s, format);
			withInput.checks = [
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [
						{ fill: 'note_input', value: 'Keep my draft' },
						{ push: 'items.list', input: { status: 'open' }, data: { items: [{ id: 1, title: 'Updated A', status: 'open' }] } },
					],
					expect: [{ rows: ['Updated A'] }, { input: 'note_input', value: 'Keep my draft' }],
				},
				{
					criterion: 'close',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', input: { status: 'done' }, data: { items: [] } }],
					expect: [{ rows: [] }],
				},
			];
			const res = await verifyBuild({ build: withInput, spec, surface: s, sandbox: fakeSandbox(), createCan, format });
			expect(res.results[0]!.failures).toEqual([]);
			expect(res.results[1]!.passed).toBe(false);
			expect(res.results[1]!.failures[0]).toContain('matched input');
		});

		it('enforces schema drift, prototype-pollution protection, scopes, cadence, rate limits, and maxOutputBytes on push', async () => {
			const s = liveSurface({ minIntervalMs: 500, rateLimit: { maxCalls: 2, windowMs: 60_000 } }, { guards: { maxOutputBytes: 180 } });
			const build = await pageBuild();
			build.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
			build.refs = extractRefs(build, s, format);

			build.checks = [
				// Schema drift rejected.
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', data: { items: 'not-an-array' } }],
					expect: [{ rows: [] }],
				},
				// Prototype pollution patch blocked.
				{
					criterion: 'close',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', ops: [{ op: 'add', path: '/__proto__/polluted', value: true }] }],
					expect: [{ rows: ['Open A'] }],
				},
				// Cadence cooldown enforced on consecutive pushes at the same simulated clock.
				{
					criterion: 'clerks',
					fixtures,
					view_as: 'm',
					steps: [
						{ push: 'items.list', data: { items: [{ id: 1, title: 'First', status: 'open' }] } },
						{ push: 'items.list', data: { items: [{ id: 2, title: 'Second', status: 'open' }] } },
					],
					expect: [{ rows: ['Second'] }],
				},
				// Output byte ceiling enforced.
				{
					criterion: 'empty',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', data: { items: [{ id: 1, title: 'x'.repeat(300), status: 'open' }] } }],
					expect: [{ rows: [] }],
				},
			];

			const res = await verifyBuild({ build, spec, surface: s, sandbox: fakeSandbox(), createCan, format });
			expect(res.results[0]!.failures[0]).toContain('graft_drift');
			expect(res.results[1]!.failures[0]).toContain('graft_drift');
			expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
			expect(res.results[2]!.failures[0]).toContain('graft_cooldown');
			expect(res.results[3]!.failures[0]).toContain('graft_output_too_large');

			// Rate limit enforcement without minIntervalMs.
			const rateSurface = liveSurface({ rateLimit: { maxCalls: 1, windowMs: 60_000 } });
			const rateBuild = await pageBuild();
			rateBuild.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
			rateBuild.refs = extractRefs(rateBuild, rateSurface, format);
			rateBuild.checks = [
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [
						{ push: 'items.list', data: { items: [{ id: 1, title: 'One', status: 'open' }] } },
						{ push: 'items.list', data: { items: [{ id: 2, title: 'Two', status: 'open' }] } },
					],
					expect: [{ rows: ['Two'] }],
				},
			];
			const rateRes = await verifyBuild({ build: rateBuild, spec, surface: rateSurface, sandbox: fakeSandbox(), createCan, format });
			expect(rateRes.results[0]!.failures[0]).toContain('graft_rate_limited');

			// Missing scope grant fails with graft_not_granted.
			const ungrantedRes = await verifyBuild({
				build: rateBuild,
				spec,
				surface: rateSurface,
				sandbox: fakeSandbox(),
				createCan,
				grant: [],
				format,
			});
			expect(ungrantedRes.results[0]!.failures[1] ?? ungrantedRes.results[0]!.failures[0]).toContain('graft_not_granted');
		});

		it('describes { push } steps clearly in describeCheck', () => {
			expect(
				describeCheck({
					criterion: 'live',
					view_as: 'm',
					steps: [
						{ push: 'items.list', data: { items: [] } },
						{ push: 'items.list', ops: [{ op: 'remove', path: '/items/0' }], input: { status: 'open' } },
						{ push: 'items.list', mode: 'invalidate' },
					],
					expect: [{ rows: [] }],
				}),
			).toBe(
				'When "m" opens it, and "items.list" pushes a live snapshot update, and "items.list" pushes a live patch update for {"status":"open"}, and "items.list" pushes a live invalidate update, then the list is empty.',
			);
		});

		it('rejects all contradictory { push } mode/data/ops combinations', async () => {
			const s = liveSurface();
			const build = await pageBuild();
			build.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
			build.refs = extractRefs(build, s, format);

			const contradictorySteps = [
				{ push: 'items.list', mode: 'invalidate' as const, data: { items: [] } },
				{ push: 'items.list', mode: 'invalidate' as const, ops: [{ op: 'replace' as const, path: '/items', value: [] }] },
				{ push: 'items.list', data: { items: [] }, ops: [{ op: 'replace' as const, path: '/items', value: [] }] },
				{ push: 'items.list', mode: 'snapshot' as const, data: { items: [] }, ops: [{ op: 'replace' as const, path: '/items', value: [] }] },
				{ push: 'items.list', mode: 'patch' as const, data: { items: [] }, ops: [{ op: 'replace' as const, path: '/items', value: [] }] },
			];

			build.checks = contradictorySteps.map((step, idx) => ({
				criterion: ['open-only', 'close', 'clerks', 'empty', 'open-only'][idx]!,
				fixtures,
				view_as: 'm',
				steps: [step],
				expect: [{ rows: ['Open A'] }],
			}));

			const res = await verifyBuild({ build, spec, surface: s, sandbox: fakeSandbox(), createCan, format });
			for (const checkRes of res.results) {
				expect(checkRes.passed).toBe(false);
				expect(checkRes.failures[0]).toMatch(/cannot specify/);
			}
		});

		it('fails closed when sandbox.scopes omits a required scope key', async () => {
			const s = liveSurface();
			const build = await pageBuild();
			build.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
			build.refs = extractRefs(build, s, format);
			build.checks = [
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', data: { items: [{ id: 2, title: 'Leak', status: 'open' }] } }],
					expect: [{ rows: ['Leak'] }],
				},
			];
			const base = fakeSandbox();
			const omitScopesSandbox = {
				...base,
				async scopes() {
					return {};
				},
			};
			const res = await verifyBuild({
				build,
				spec,
				surface: s,
				sandbox: omitScopesSandbox,
				createCan,
				grant: ['items:read', 'items:write'],
				format,
			});
			expect(res.results[0]!.passed).toBe(false);
			expect(res.results[0]!.failures[0]).toContain('graft_not_granted');
		});

		it('validates pushed events, guards, and invokes sandbox.push even when slotInstances returns []', async () => {
			const s = liveSurface({ minIntervalMs: 500 }, { guards: { maxOutputBytes: 180 } });
			const build = await pageBuild();
			build.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
			build.refs = extractRefs(build, s, format);

			const pushedEvents: SubscriptionEvent[] = [];
			const base = fakeSandbox();
			const emptySlotSandbox = {
				...base,
				async slotInstances() {
					return [];
				},
				async push(_cap: string, event: SubscriptionEvent) {
					pushedEvents.push(event);
				},
			};

			build.checks = [
				// Schema drift rejected even with 0 mounted instances.
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', data: { bad: 'schema_drift' } }],
					expect: [{ rows: [] }],
				},
				// Prototype-pollution patch rejected even with 0 mounted instances.
				{
					criterion: 'close',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', ops: [{ op: 'add', path: '/__proto__/polluted', value: true }] }],
					expect: [{ rows: [] }],
				},
				// maxOutputBytes enforced even with 0 mounted instances.
				{
					criterion: 'clerks',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', data: { items: [{ id: 1, title: 'x'.repeat(300), status: 'open' }] } }],
					expect: [{ rows: [] }],
				},
				// Cooldown enforced on consecutive pushes even with 0 mounted instances.
				{
					criterion: 'empty',
					fixtures,
					view_as: 'm',
					steps: [
						{ push: 'items.list', data: { items: [{ id: 1, title: 'First', status: 'open' }] } },
						{ push: 'items.list', data: { items: [{ id: 2, title: 'Second', status: 'open' }] } },
					],
					expect: [{ rows: [] }],
				},
			];

			const res = await verifyBuild({ build, spec, surface: s, sandbox: emptySlotSandbox, createCan, format });
			expect(res.results[0]!.passed).toBe(false);
			expect(res.results[0]!.failures[0]).toContain('graft_drift');
			expect(res.results[1]!.passed).toBe(false);
			expect(res.results[1]!.failures[0]).toContain('graft_drift');
			expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
			expect(res.results[2]!.passed).toBe(false);
			expect(res.results[2]!.failures[0]).toContain('graft_output_too_large');
			expect(res.results[3]!.passed).toBe(false);
			expect(res.results[3]!.failures[0]).toContain('graft_cooldown');
			// The first valid snapshot in check 4 still invoked sandbox.push with the projected event.
			expect(pushedEvents).toEqual([{ type: 'snapshot', data: { items: [{ id: 1, title: 'First', status: 'open' }] } }]);
		});

		it('enforces declared.subscription.maxSubscribers across live sources and slot instances', async () => {
			const s = liveSurface({ maxSubscribers: 1 });

			// Two live sources on 1 slot instance -> 2 > 1 -> graft_subscriber_limit.
			const twoSources = await pageBuild();
			twoSources.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
			twoSources.data.open2 = { call: 'items.list', input: { status: 'open' }, live: true };
			twoSources.refs = extractRefs(twoSources, s, format);
			twoSources.checks = [
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', data: { items: [{ id: 1, title: 'One', status: 'open' }] } }],
					expect: [{ rows: ['One'] }],
				},
			];
			const twoSourcesRes = await verifyBuild({ build: twoSources, spec, surface: s, sandbox: fakeSandbox(), createCan, format });
			expect(twoSourcesRes.results[0]!.passed).toBe(false);
			expect(twoSourcesRes.results[0]!.failures[0]).toContain('graft_subscriber_limit');

			// One live source on 2 slot instances -> 2 > 1 -> graft_subscriber_limit.
			const oneSource = await pageBuild();
			oneSource.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
			oneSource.refs = extractRefs(oneSource, s, format);
			oneSource.checks = [
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [{ push: 'items.list', data: { items: [{ id: 1, title: 'One', status: 'open' }] } }],
					expect: [{ rows: ['One'] }],
				},
			];
			const base = fakeSandbox();
			const twoInstancesSandbox = {
				...base,
				async slotInstances() {
					return [{}, {}];
				},
			};
			const twoInstRes = await verifyBuild({ build: oneSource, spec, surface: s, sandbox: twoInstancesSandbox, createCan, format });
			expect(twoInstRes.results[0]!.passed).toBe(false);
			expect(twoInstRes.results[0]!.failures[0]).toContain('graft_subscriber_limit');

			// One live source on 1 slot instance -> 1 <= 1 -> passes.
			const okRes = await verifyBuild({ build: oneSource, spec, surface: s, sandbox: fakeSandbox(), createCan, format });
			expect(okRes.results[0]!.failures).toEqual([]);
			expect(okRes.results[0]!.passed).toBe(true);
		});
	});
});

