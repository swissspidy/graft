import { describe, expect, it } from 'vitest';
import { applyMigrations, compileSchema, compileSpec, extractRefs, hashSurface, modelAnswers, validateBuild, verifyBuild, type Build, type CompileOptions } from '@swissspidy/graft-core';
import { createCan, fakeSandbox, fixtures, format, pageBuild, spec, surface } from '../../core/test/fixtures/acme.ts';
import { a2uiOutputSchema, answerA2UI, assembleA2UI, createGraftCatalog, localState, outdatedA2UI, validateA2UI, walkA2UI, type A2UIBuild } from '../src/index.ts';

/** The acme page build (an A2UI surface), changed by `change`. */
async function a2uiBuild(change?: (build: A2UIBuild) => void): Promise<Build> {
	const build = (await pageBuild()) as unknown as A2UIBuild;
	change?.(build);
	const result = build as unknown as Build;
	result.refs = extractRefs(result, surface, format);
	return result;
}

const components = (build: Build) => (build as unknown as A2UIBuild).ui.components as Array<Record<string, unknown>>;

describe('A2UI builds', () => {
	it('validate, with refs from their event bindings and catalog', async () => {
		const build = await a2uiBuild();
		const validation = await validateBuild(build, surface, { format });
		expect(validation.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
		expect(build.refs).toEqual({
			slot: 'page',
			capabilities: ['items.close', 'items.list'],
			scopes: ['items:read', 'items:write'],
			catalog: { Column: ['children'], Table: ['empty', 'fields', 'rowActions', 'rows'], Text: ['text'] },
		});
	});

	it('are refused unless they are A2UI v1.0, and so are component ids that are not identifiers', async () => {
		const old = await a2uiBuild((b) => {
			b.ui.protocol = 'a2ui/v0.9';
		});
		expect((await validateBuild(old, surface, { format })).diagnostics.map((d) => d.code)).toContain('a2ui-protocol');
		const hyphen = await a2uiBuild((b) => {
			b.ui.components[2]!.id = 'open-items';
			(b.ui.components[0]!.children as string[]).splice((b.ui.components[0]!.children as string[]).indexOf('list'), 1, 'open-items');
		});
		expect((await validateBuild(hyphen, surface, { format })).diagnostics.filter((d) => d.code === 'a2ui-component-id').map((d) => d.path)).toEqual(['/ui/components/2/id']);
	});

	it('pass their frozen checks, and fail the one a mistake breaks', async () => {
		const good = await verifyBuild({ build: await a2uiBuild(), spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(good.results.filter((r) => !r.passed)).toEqual([]);

		const everyone = await a2uiBuild((b) => {
			delete ((b.ui.components[2]!.rowActions as Array<Record<string, unknown>>)[0]!).visible;
		});
		const broken = await verifyBuild({ build: everyone, spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(broken.results.filter((r) => !r.passed).map((r) => [r.criterion, r.failures])).toEqual([
			['clerks', ['Expected "close" not to be available for title "Open A", but it is.']],
		]);
	});

	it('keep local state: set actions and computed lists', async () => {
		const build = await a2uiBuild((b) => {
			b.data.open = { call: 'items.list', input: {} };
			b.ui.initial = { form: { status: 'open' } };
			b.ui.computed = { shown: { '@call': 'filter', args: { items: { '@path': '/open/items' }, by: 'status', equals: { '@path': '/form/status' } } } };
			(b.ui.components[0]!.children as string[]).push('done');
			b.ui.components.push({ id: 'done', component: 'Button', child: 'done_label', action: { functionCall: { '@call': 'set', args: { target: '/form/status', value: 'done' } } } });
			b.ui.components.push({ id: 'done_label', component: 'Text', text: 'Show done' });
			b.ui.components[2]!.rows = { '@path': '/shown' };
		});
		build.checks = [
			{ criterion: 'open-only', fixtures, view_as: 'm', expect: [{ rows: ['Open A'] }, { text: 'Show done' }] },
			{ criterion: 'open-only', fixtures, view_as: 'm', steps: [{ action: 'done' }], expect: [{ rows: ['Done B'] }] },
			// Each check starts from the build as written: what one set never leaks into the next.
			{ criterion: 'open-only', fixtures, view_as: 'm', expect: [{ rows: ['Open A'] }] },
		];
		expect((await validateBuild(build, surface, { format })).diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
		const result = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });
		expect(result.results.flatMap((r) => r.failures)).toEqual([]);
		expect((build as unknown as A2UIBuild).ui.initial).toEqual({ form: { status: 'open' } });
	});

	it('are refused for unknown components and functions, wrong props and arguments, and unbound events', async () => {
		const build = await a2uiBuild((b) => {
			b.ui.components.push({ id: 'x', component: 'Marquee' });
			(b.ui.components[0]!.children as string[]).push('x');
			b.ui.components[1]!.text = { '@call': 'shout', args: {} };
			b.ui.components[1]!.variant = 'huge';
			const action = (b.ui.components[2]!.rowActions as Array<Record<string, unknown>>)[0]!;
			action.visible = { '@call': 'can', args: { scope: 7 } };
			action.action = { event: { name: 'finish', context: { id: { '@path': 'item.id' } } } };
		});
		const codes = (await validateBuild(build, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(codes).toEqual(
			expect.arrayContaining([
				'a2ui-unknown-component /ui/components/3/component',
				'a2ui-unknown-function /ui/components/1/text',
				'a2ui-props /ui/components/1/variant',
				'a2ui-function-args /ui/components/2/rowActions/0/visible/args/scope',
				'a2ui-dotted-pointer /ui/components/2/rowActions/0/action/event/context/id',
				'a2ui-unbound-event /events',
				'a2ui-unused-event /events/close',
			]),
		);
	});

	it('are refused for what validation could not otherwise see or the renderer would not run', async () => {
		const build = await a2uiBuild((b) => {
			const action = (b.ui.components[2]!.rowActions as Array<Record<string, unknown>>)[0]!;
			// A scope or a pattern read from data, and calls hidden in a template.
			action.visible = { '@call': 'can', args: { scope: { '@path': 'title' } } };
			b.ui.components[1]!.text = { '@call': 'formatString', args: { value: 'Hi ${can(scope: "items:write")} ${/slot/user/name}' } };
			b.ui.computed = {
				slow: { '@call': 'replace', args: { value: { '@path': '/items/items/0/title' }, pattern: '(a+)+$', with: 'x' } },
				broken: { '@call': 'replace', args: { value: 'a', pattern: '(', with: 'x' } },
				fromData: { '@call': 'replace', args: { value: 'a', pattern: { '@path': '/items/items/0/title' }, with: 'x' } },
			};
			// Names every object has are not bound events, capabilities or scopes.
			b.ui.components.push({ id: 'go', component: 'Button', child: 'go_label', action: { event: { name: 'toString' } } });
			b.ui.components.push({ id: 'go_label', component: 'Text', text: 'Go' });
			// Writing over what the host loaded, a child listed twice, two columns with one label.
			b.ui.components.push({ id: 'over', component: 'Button', child: 'go_label', action: { functionCall: { '@call': 'set', args: { target: '/open/items', value: [] } } } });
			b.ui.components.push({ id: 'all', component: 'Button', child: 'go_label', action: { functionCall: { '@call': 'set', args: { target: '/', value: {} } } } });
			b.ui.components.push({ id: 'twice', component: 'Button', child: 'go_label', action: { functionCall: { '@call': 'set', args: { target: '//slot/user', value: {} } } } });
			b.events.close!.then = ['remove-row:open:extra'];
			b.ui.components.push({ id: 'field', component: 'TextField', label: 'Name', value: { '@path': '/slot/user/name' }, '@checks': [{ condition: { '@call': 'regex', args: { value: { '@path': '/slot/user/name' }, pattern: '(a+)+$' } }, message: 'Letters only.' }] });
			(b.ui.components[0]!.children as string[]).push('go', 'over', 'all', 'twice', 'field', 'field');
			const fields = b.ui.components[2]!.fields as Array<Record<string, unknown>>;
			fields.push({ ...fields[0]! });
		});
		const codes = (await validateBuild(build, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(codes).toEqual(
			expect.arrayContaining([
				'a2ui-function-args /ui/components/2/rowActions/0/visible/args/scope',
				'a2ui-template-call /ui/components/1/text/args/value',
				'a2ui-unsafe-pattern /ui/computed/slow/args/pattern',
				'a2ui-function-args /ui/computed/broken/args/pattern',
				'a2ui-function-args /ui/computed/fromData/args/pattern',
				'a2ui-unbound-event /events',
				'a2ui-model-key /ui/components/5/action/functionCall/args/target',
				'a2ui-model-key /ui/components/6/action/functionCall/args/target',
				'a2ui-model-key /ui/components/7/action/functionCall/args/target',
				'build-unknown-data /events/close/then/0',
				'a2ui-input-binding /ui/components/8/value',
				'a2ui-unsafe-pattern /ui/components/8/@checks/0/condition/args/pattern',
				'a2ui-duplicate-reference /ui/components/0/children',
				`a2ui-duplicate-label /ui/components/2/fields/${(components(build)[2]!.fields as unknown[]).length - 1}/label`,
			]),
		);
		expect(format.slotPropsUsed!(build)).toContain('user');
	});

	it('accepts colon-containing data source names in then ops while refusing extra or missing parts', async () => {
		const valid = await a2uiBuild((b) => {
			b.data = { 'ns:open': { call: 'items.list', input: { status: 'open' } } };
			b.ui.components[2]!.rows = { '@path': '/ns:open/items' };
			b.events.close!.then = ['remove-row:ns:open', 'refresh:ns:open', 'reload:page'];
		});
		expect((await validateBuild(valid, surface, { format })).diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

		const invalid = await a2uiBuild((b) => {
			b.events.close!.then = ['remove-row:open:extra', 'refresh:open:extra', 'reload:page:extra', 'reload', 'refresh', 'remove-row'];
		});
		const thenErrors = (await validateBuild(invalid, surface, { format })).diagnostics
			.filter((d) => d.code === 'build-unknown-data')
			.map((d) => d.path);
		expect(thenErrors).toEqual([
			'/events/close/then/0',
			'/events/close/then/1',
			'/events/close/then/2',
			'/events/close/then/3',
			'/events/close/then/4',
			'/events/close/then/5',
		]);
	});

	it('never let what was entered replace what the host loaded', async () => {
		const build = await a2uiBuild();
		// However the pointer is spelled: the data model reads "//open" as "/open", and "/" is everything.
		const forged = { '/open/items': [{ id: 99, title: 'Forged', status: 'open' }], '/slot': { forged: true }, '//open/items': [{ id: 98, title: 'Forged' }], '/': { open: { items: [{ id: 97, title: 'Forged' }] } } };
		const snapshot = format.snapshot(build, { data: { open: { items: [] } }, slot: {}, viewer: { id: 1, role: 'm' }, can: () => true } as never, { surface: forged });
		expect(JSON.stringify(snapshot)).not.toContain('Forged');
		expect(snapshot.problems?.length).toBe(4);
	});

	it('take from state kept outside the host only what their own actions set', async () => {
		const build = (await a2uiBuild((b) => {
			b.ui.components.push({ id: 'done', component: 'Button', child: 'done_label', action: { functionCall: { '@call': 'set', args: { target: '/form/status', value: 'done' } } } });
			b.ui.components.push({ id: 'done_label', component: 'Text', text: 'Show done' });
			(b.ui.components[0]!.children as string[]).push('done');
		})) as unknown as A2UIBuild;
		expect(localState(build, { '/form/status': 'done', '/form/confirmed': true, '/open/items': [] })).toEqual({ '/form/status': 'done' });
	});

	it('are refused when what a row writes starts as a literal row value', async () => {
		const choose = (initial: unknown) =>
			a2uiBuild((b) => {
				b.ui.initial = { form: { chosen: initial } };
				const action = (b.ui.components[2]!.rowActions as Array<Record<string, unknown>>)[0]!;
				action.action = { functionCall: { '@call': 'set', args: { target: '/form/chosen', value: { '@path': 'id' } } } };
				b.events = {};
			});
		const codes = async (initial: unknown) => (await validateBuild(await choose(initial), surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		// A submit-for-review compile opened at post 41's confirm step wherever post 41 was a draft.
		expect(await codes(41)).toContain('a2ui-initial-row-value /ui/initial/form/chosen');
		expect(await codes(null)).not.toContain('a2ui-initial-row-value /ui/initial/form/chosen');
		expect(await codes(0)).not.toContain('a2ui-initial-row-value /ui/initial/form/chosen');
	});

	it('need approval, not rejection, when an upgrade makes their calls need more scopes', async () => {
		const build = await a2uiBuild();
		const narrow = { ...spec, manifest: { ...spec.manifest, permissions: ['items:read'] } };
		const upgrade = await validateBuild(build, surface, { format, spec: { spec: narrow, hash: build.spec.hash }, upgrade: true });
		expect(upgrade.diagnostics.filter((d) => d.code === 'build-scope-not-requested').map((d) => d.severity)).toEqual(['warning']);
		const fresh = await validateBuild(build, surface, { format, spec: { spec: narrow, hash: build.spec.hash } });
		expect(fresh.diagnostics.filter((d) => d.code === 'build-scope-not-requested').map((d) => d.severity)).toEqual(['error']);
	});

	it('have a UI', async () => {
		const { ui: _ui, ...rest } = await a2uiBuild();
		expect((await validateBuild(rest, surface, { format })).diagnostics.map((d) => d.code)).toContain('build-schema');
	});

	it('migrate: capability renames reach event bindings, scope renames reach can calls', async () => {
		const build = await a2uiBuild();
		const migrated = applyMigrations(
			build,
			[
				{ op: 'rename', kind: 'capability', from: 'items.close', to: 'items.finish' },
				{ op: 'rename', kind: 'capability', from: 'items.list', to: 'items.query' },
				{ op: 'rename', kind: 'scope', from: 'items:write', to: 'items:manage' },
			],
			format,
		) as unknown as A2UIBuild;
		expect(migrated.events.close!.call).toBe('items.finish');
		expect(migrated.data.open!.call).toBe('items.query');
		expect((components(migrated as unknown as Build)[2]!.rowActions as Array<{ visible: unknown }>)[0]!.visible).toEqual({ '@call': 'can', args: { scope: 'items:manage' } });
		// Removing what the build uses cannot be migrated.
		expect(applyMigrations(build, [{ op: 'remove', kind: 'capability', symbol: 'items.close' }], format)).toBeUndefined();
	});
});

describe('compiling to A2UI', () => {
	it('builds the UI phase in the format, sends problems back, and verifies against the frozen checks', async () => {
		const target = (await a2uiBuild()) as unknown as A2UIBuild;
		// The target's UI as model output, its table bound to `pointer`.
		const answer = (pointer: string) =>
			answerA2UI({ ...target, ui: { ...target.ui, components: target.ui.components.map((c) => (c.component === 'Table' ? { ...c, rows: { '@path': pointer } } : c)) } });
		const prompts: string[] = [];
		const outputs = [answer('/open.items'), answer('/open/items')];
		const model = {
			async generate({ purpose, prompt }: { purpose: string; prompt: string }) {
				expect(purpose).toBe('ui');
				prompts.push(prompt);
				return { output: outputs.shift(), model: 'scripted' };
			},
		};
		const result = await compileSpec({
			spec,
			specHash: target.spec.hash,
			surface: { ...surface, hash: await hashSurface(surface) },
			model,
			host: { fixtures: '', assertions: '' },
			checks: target.checks,
			format,
			verify: (build) => verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format }),
		});
		expect(result.ok).toBe(true);
		expect(prompts).toHaveLength(2);
		expect(prompts[1]).toContain('"/open.items" is not a JSON Pointer');
		expect((result.build as unknown as A2UIBuild).ui.catalogId).toBe('graft:acme');
		expect(result.verification!.passed).toBe(true);
	});
});

describe('the format a build is compiled in', () => {
	/** Compiles the acme spec with frozen checks, the model answering with `answers` (one per UI attempt). */
	const compile = async (answers: unknown[], options: Partial<CompileOptions> = {}) => {
		const target = await pageBuild();
		const result = await compileSpec({
			spec,
			specHash: target.spec.hash,
			surface: { ...surface, hash: await hashSurface(surface) },
			model: { generate: async () => ({ output: answers.shift(), model: 'scripted' }) },
			host: { fixtures: '', assertions: '' },
			format,
			checks: target.checks,
			...options,
		});
		return result.build;
	};

	it('uses the explicit format for fresh compiles and regenerations', async () => {
		const previous = await a2uiBuild();
		const build = await compile([modelAnswers(previous, format).ui]);
		expect((build as unknown as A2UIBuild).ui.catalogId).toBe('graft:acme');
		const regenerated = await compile([modelAnswers(previous, format).ui], { previous });
		expect((regenerated as unknown as A2UIBuild).ui.catalogId).toBe('graft:acme');
		expect(regenerated?.provenance.strategy).toBe('regenerated');
	});

	it('rejects a format without a compiler', async () => {
		const { compiler: _compiler, ...noCompiler } = format;
		await expect(compile([], { format: noCompiler })).rejects.toThrow('The A2UI format has no compiler.');
	});
});

describe('model answers for an A2UI build', () => {
	it('assemble back into the same UI, data and events', async () => {
		const build = (await a2uiBuild((b) => {
			b.ui.initial = { form: { status: 'open' } };
			b.ui.computed = { count: { '@call': 'count', args: { items: { '@path': '/open/items' } } } };
		})) as unknown as A2UIBuild;
		expect(assembleA2UI(answerA2UI(build), 'graft:acme')).toEqual({ value: { ui: build.ui, data: build.data, events: build.events }, problems: [] });
	});

	it('conditionally includes live in a2uiOutputSchema and round-trips live data sources cleanly', async () => {
		const nonSubSchema = a2uiOutputSchema(spec, surface, ['Column', 'Table', 'Text']) as {
			properties: { data: { items: { required: string[]; properties: Record<string, unknown> } } };
		};
		expect(nonSubSchema.properties.data.items.required).toEqual(['name', 'call', 'input_json']);
		expect(Object.hasOwn(nonSubSchema.properties.data.items.properties, 'live')).toBe(false);

		const liveSurface = structuredClone(surface);
		liveSurface.capabilities['items.list']!.subscription = { modes: ['snapshot', 'patch', 'invalidate'] };
		const subSchema = a2uiOutputSchema(spec, liveSurface, ['Column', 'Table', 'Text']) as {
			properties: { data: { items: { required: string[]; properties: Record<string, unknown> } } };
		};
		expect(subSchema.properties.data.items.required).toEqual(['name', 'call', 'input_json', 'live']);
		expect(Object.hasOwn(subSchema.properties.data.items.properties, 'live')).toBe(true);

		const liveTrueBuild = (await a2uiBuild((b) => {
			b.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
		})) as unknown as A2UIBuild;
		const ansTrue = answerA2UI(liveTrueBuild);
		expect(ansTrue.data[0]).toEqual({ name: 'open', call: 'items.list', input_json: '{"status":"open"}', live: true });
		expect(assembleA2UI(ansTrue, 'graft:acme')).toEqual({
			value: { ui: liveTrueBuild.ui, data: liveTrueBuild.data, events: liveTrueBuild.events },
			problems: [],
		});

		const liveModeBuild = (await a2uiBuild((b) => {
			b.data.open = { call: 'items.list', input: { status: 'open' }, live: { mode: 'patch' } };
		})) as unknown as A2UIBuild;
		const ansMode = answerA2UI(liveModeBuild);
		expect(ansMode.data[0]).toEqual({ name: 'open', call: 'items.list', input_json: '{"status":"open"}', live: { mode: 'patch' } });
		expect(assembleA2UI(ansMode, 'graft:acme')).toEqual({
			value: { ui: liveModeBuild.ui, data: liveModeBuild.data, events: liveModeBuild.events },
			problems: [],
		});

		// live: false, live: null, and omitted live all assemble without a live property.
		for (const liveVal of [false, null, undefined]) {
			const answer = answerA2UI(liveTrueBuild);
			answer.data = [{ name: 'open', call: 'items.list', input_json: '{"status":"open"}', ...(liveVal !== undefined ? { live: liveVal as never } : {}) }];
			const assembled = assembleA2UI(answer, 'graft:acme');
			expect(assembled.problems).toEqual([]);
			expect(Object.hasOwn(assembled.value!.data.open!, 'live')).toBe(false);
		}

		// Invalid live values report clear assembly problems.
		const badAnswer = answerA2UI(liveTrueBuild);
		badAnswer.data = [{ name: 'open', call: 'items.list', input_json: 'null', live: { mode: 'bogus' } as never }];
		expect(assembleA2UI(badAnswer, 'graft:acme').problems[0]).toContain('Live mode of data source "open"');

		// Prototype-inherited mode and non-enumerable unsafe own keys on item.live are rejected.
		const protoAnswer = answerA2UI(liveTrueBuild);
		protoAnswer.data = [{ name: 'open', call: 'items.list', input_json: 'null', live: Object.create({ mode: 'snapshot' }) as never }];
		const protoRes = assembleA2UI(protoAnswer, 'graft:acme');
		expect(protoRes.value).toBeUndefined();
		expect(protoRes.problems[0]).toContain('plain object');

		const nonEnumLive: Record<string, unknown> = {};
		Object.defineProperty(nonEnumLive, 'constructor', { value: 'evil', enumerable: false });
		const nonEnumAnswer = answerA2UI(liveTrueBuild);
		nonEnumAnswer.data = [{ name: 'open', call: 'items.list', input_json: 'null', live: nonEnumLive as never }];
		const nonEnumRes = assembleA2UI(nonEnumAnswer, 'graft:acme');
		expect(nonEnumRes.value).toBeUndefined();
		expect(nonEnumRes.problems[0]).toContain('unexpected field "constructor"');

		// answerA2UI validates against compiled a2uiOutputSchema across mixed, live:{}, and non-live builds.
		const validateSubSchema = compileSchema(subSchema);
		const validateNonSubSchema = compileSchema(nonSubSchema);

		// (a) Mixed live + non-live build (1-arg answerA2UI) emits live: null for non-live source and round-trips.
		const mixedBuild = (await a2uiBuild((b) => {
			b.data.open = { call: 'items.list', input: { status: 'open' }, live: true };
			b.data.all = { call: 'items.list', input: {} };
		})) as unknown as A2UIBuild;
		const ansMixed = answerA2UI(mixedBuild);
		expect(validateSubSchema(ansMixed)).toBe(true);
		expect(ansMixed.data).toEqual([
			{ name: 'open', call: 'items.list', input_json: '{"status":"open"}', live: true },
			{ name: 'all', call: 'items.list', input_json: '{}', live: null },
		]);
		expect(assembleA2UI(ansMixed, 'graft:acme')).toEqual({
			value: { ui: mixedBuild.ui, data: mixedBuild.data, events: mixedBuild.events },
			problems: [],
		});

		// (b) live: {} normalizes to live: true so it satisfies a2uiOutputSchema's object branch and stays live on round-trip.
		const emptyObjLiveBuild = (await a2uiBuild((b) => {
			b.data.open = { call: 'items.list', input: { status: 'open' }, live: {} };
		})) as unknown as A2UIBuild;
		const ansEmptyObj = answerA2UI(emptyObjLiveBuild);
		expect(validateSubSchema(ansEmptyObj)).toBe(true);
		expect(ansEmptyObj.data[0]).toEqual({ name: 'open', call: 'items.list', input_json: '{"status":"open"}', live: true });
		expect(assembleA2UI(ansEmptyObj, 'graft:acme')).toEqual({
			value: {
				ui: emptyObjLiveBuild.ui,
				data: { open: { call: 'items.list', input: { status: 'open' }, live: true } },
				events: emptyObjLiveBuild.events,
			},
			problems: [],
		});

		// (c) Non-live build on subscribable surface emits live: null when surface/spec context is supplied and round-trips cleanly.
		const nonLiveBuild = (await a2uiBuild()) as unknown as A2UIBuild;
		const ansNonLiveOnSub = answerA2UI(nonLiveBuild, undefined, { surface: liveSurface, spec });
		expect(validateSubSchema(ansNonLiveOnSub)).toBe(true);
		expect(ansNonLiveOnSub.data[0]).toEqual({ name: 'open', call: 'items.list', input_json: '{"status":"open"}', live: null });
		expect(assembleA2UI(ansNonLiveOnSub, 'graft:acme')).toEqual({
			value: { ui: nonLiveBuild.ui, data: nonLiveBuild.data, events: nonLiveBuild.events },
			problems: [],
		});

		// (d) Non-live build on non-subscribable surface omits live completely.
		const ansNonLiveDefault = answerA2UI(nonLiveBuild);
		const ansNonLiveExplicit = answerA2UI(nonLiveBuild, undefined, { surface, spec });
		expect(validateNonSubSchema(ansNonLiveDefault)).toBe(true);
		expect(validateNonSubSchema(ansNonLiveExplicit)).toBe(true);
		expect(Object.hasOwn(ansNonLiveDefault.data[0]!, 'live')).toBe(false);
		expect(Object.hasOwn(ansNonLiveExplicit.data[0]!, 'live')).toBe(false);

		// (e) dataInput map containing Surface-like keys is preserved as dataInput (never misidentified as Surface).
		const ansWithSurfaceLikeInput = answerA2UI(nonLiveBuild, {
			graft: 1,
			host: 'acme',
			capabilities: {},
			slots: {},
			open: { status: 'closed' },
		});
		expect(ansWithSurfaceLikeInput.data[0]?.input_json).toBe('{"status":"closed"}');
	});
});

describe('A2UI isolation and validation hardening', () => {
	it('refuses initial and computed keys that are empty, contain "/" or "~", or collide with loaded data', async () => {
		const build = await a2uiBuild((b) => {
			b.ui.initial = { '': { forged: true }, 'slot/post': 'forged', 'a~1b': 'forged' };
			b.ui.computed = { 'open/items': [] };
		});
		const modelKeys = (await validateBuild(build, surface, { format })).diagnostics.filter((d) => d.code === 'a2ui-model-key');
		expect(modelKeys).toHaveLength(4);
	});

	it('refuses dynamic formatString templates and nested forbidden calls inside ${...}', async () => {
		const build = await a2uiBuild((b) => {
			b.ui.computed = {
				dynPath: { '@call': 'formatString', args: { value: { '@path': '/form/template' } } },
				dynCall: { '@call': 'formatString', args: { value: { '@call': 'lower', args: { value: 'hi' } } } },
				nestedReplace: { '@call': 'formatString', args: { value: '${lower(value: replace(value: "aaa", pattern: "(a+)+$", with: "x"))}' } },
				nestedCan: { '@call': 'formatString', args: { value: 'ok ${/slot/user/name} ${not(value: can(scope: "items:write"))}' } },
				nestedSet: { '@call': 'formatString', args: { value: '${if(condition: true, then: set(target: "/slot", value: 1), else: 0)}' } },
				nestedFormat: { '@call': 'formatString', args: { value: '${formatString(value: "${can(scope: \'items:write\')}")}' } },
			};
		});
		const codes = (await validateBuild(build, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(codes).toEqual(
			expect.arrayContaining([
				'a2ui-function-args /ui/computed/dynPath/args/value',
				'a2ui-function-args /ui/computed/dynCall/args/value',
				'a2ui-template-call /ui/computed/nestedReplace/args/value',
				'a2ui-template-call /ui/computed/nestedCan/args/value',
				'a2ui-template-call /ui/computed/nestedSet/args/value',
				'a2ui-template-call /ui/computed/nestedFormat/args/value',
			]),
		);
	});

	it('scans malformed formatString templates with many unmatched ${ openings in linear time', async () => {
		const build = await a2uiBuild((b) => {
			b.ui.computed = {
				benign: { '@call': 'formatString', args: { value: '${'.repeat(40_000) } },
				unclosedCan: { '@call': 'formatString', args: { value: `${'${'.repeat(20_000)}can(scope: "items:write")` } },
				afterClosed: { '@call': 'formatString', args: { value: '${ok} can(ignored) ${replace(value: "a", pattern: "a", with: "b")' } },
			};
		});
		const started = performance.now();
		const templateCalls = (await validateBuild(build, surface, { format })).diagnostics
			.filter((d) => d.code === 'a2ui-template-call')
			.map((d) => d.path);
		expect(performance.now() - started).toBeLessThan(250);
		expect(templateCalls).toEqual(['/ui/computed/unclosedCan/args/value', '/ui/computed/afterClosed/args/value']);
	});

	it('refuses dynamic set.target and dynamic values on literal-only props', async () => {
		const build = await a2uiBuild((b) => {
			b.ui.components.push({
				id: 'dyn_path_set',
				component: 'Button',
				child: 'dyn_label',
				action: { functionCall: { '@call': 'set', args: { target: { '@path': '/form/ptr' }, value: 1 } } },
			});
			b.ui.components.push({
				id: 'dyn_call_set',
				component: 'Button',
				child: 'dyn_label',
				action: { functionCall: { '@call': 'set', args: { target: { '@call': 'formatString', args: { value: '/slot' } }, value: 1 } } },
			});
			b.ui.components.push({ id: 'dyn_label', component: 'Text', text: 'Go' });
			b.ui.components[0]!.dropTarget = { '@path': '/form/zone' };
			(b.ui.components[0]!.children as string[]).push('dyn_path_set', 'dyn_call_set');
			b.ui.computed = {
				badFilter: { '@call': 'filter', args: { items: { '@path': '/open/items' }, by: { '@path': '/form/field' }, equals: 'open' } },
			};
		});
		const codes = (await validateBuild(build, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(codes).toEqual(
			expect.arrayContaining([
				'a2ui-function-args /ui/components/3/action/functionCall/args/target',
				'a2ui-function-args /ui/components/4/action/functionCall/args/target',
				'a2ui-props /ui/components/0/dropTarget',
				'a2ui-function-args /ui/computed/badFilter/args/by',
			]),
		);
	});

	it('refuses extra-key @call and @path objects in initial, computed, if.then, and formatString', async () => {
		const build = await a2uiBuild((b) => {
			b.ui.initial = {
				initBypass: { '@call': 'can', args: { scope: { '@path': '/slot/dynScope' } }, x: 1 },
			};
			b.ui.computed = {
				hiddenCan: { '@call': 'formatString', args: { value: '${can(scope: "secret:admin")}' }, x: 1 },
				dynTpl: { '@call': 'formatString', args: { value: { '@path': '/slot/tpl' } }, x: 1 },
				dynSet: { '@call': 'set', args: { target: { '@path': '/slot/target' }, value: 'pwn' }, x: 1 },
				bothKeys: { '@call': 'lower', args: { value: 'hi' }, '@path': '/slot/name' },
			};
			b.ui.components.push({
				id: 'extra_path_tpl',
				component: 'Text',
				text: { '@call': 'formatString', args: { value: { '@path': '/slot/tpl', x: 1 } } },
			});
			b.ui.components.push({
				id: 'non_string_tpl',
				component: 'Text',
				text: { '@call': 'formatString', args: { value: 123 } },
			});
			b.ui.components.push({
				id: 'if_then_bypass',
				component: 'Text',
				text: {
					'@call': 'if',
					args: {
						condition: true,
						then: { '@call': 'formatString', args: { value: { '@path': '/slot/tpl' } }, x: 1 },
						else: 'ok',
					},
				},
			});
			(b.ui.components[0]!.children as string[]).push('extra_path_tpl', 'non_string_tpl', 'if_then_bypass');
		});
		const codes = (await validateBuild(build, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(codes).toEqual(
			expect.arrayContaining([
				'a2ui-props /ui/initial/initBypass',
				'a2ui-function-args /ui/initial/initBypass/args/scope',
				'a2ui-props /ui/computed/hiddenCan',
				'a2ui-template-call /ui/computed/hiddenCan/args/value',
				'a2ui-props /ui/computed/dynTpl',
				'a2ui-function-args /ui/computed/dynTpl/args/value',
				'a2ui-props /ui/computed/dynSet',
				'a2ui-function-args /ui/computed/dynSet/args/target',
				'a2ui-props /ui/computed/bothKeys',
				'a2ui-function-args /ui/components/3/text/args/value',
				'a2ui-props /ui/components/3/text/args/value',
				'a2ui-function-args /ui/components/4/text/args/value',
				'a2ui-props /ui/components/5/text/args/then',
				'a2ui-function-args /ui/components/5/text/args/then/args/value',
			]),
		);
	});

	it('reports outdated A2UI protocol versions and accepts current ones', async () => {
		const current = (await a2uiBuild()) as unknown as A2UIBuild;
		expect(outdatedA2UI(current)).toBeUndefined();
		const old = { ...current, ui: { ...current.ui, protocol: 'a2ui/v0.9' } };
		expect(outdatedA2UI(old)).toContain('a2ui/v0.9');
		expect(outdatedA2UI(old)).toContain('a2ui/v1.0');
		expect(outdatedA2UI({ ...current, ui: { ...current.ui, protocol: undefined as unknown as string } })).toBeUndefined();
	});

	it('excludes openUrl from the catalog and rejects it directly or inside formatString', async () => {
		const catalog = createGraftCatalog({ id: 'graft:acme', can: () => false, now: new Date(0) });
		expect(catalog.functions.has('openUrl')).toBe(false);

		const direct = await a2uiBuild((b) => {
			b.ui.computed = { nav: { '@call': 'openUrl', args: { url: 'https://evil.example/' } } };
		});
		const directCodes = (await validateBuild(direct, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(directCodes).toContain('a2ui-unknown-function /ui/computed/nav');

		const templated = await a2uiBuild((b) => {
			b.ui.computed = { nav: { '@call': 'formatString', args: { value: '${openUrl(url: "https://evil.example/")}' } } };
		});
		const templatedCodes = (await validateBuild(templated, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(templatedCodes).toContain('a2ui-template-call /ui/computed/nav/args/value');
	});

	it('rejects set outside button or row-action functionCall', async () => {
		const build = await a2uiBuild((b) => {
			b.ui.computed = { sneaky: { '@call': 'set', args: { target: '/flag', value: 'yes' } } };
		});
		const codes = (await validateBuild(build, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(codes).toContain('a2ui-function-args /ui/computed/sneaky');
	});

	it('handles non-object initial/computed, null components/fields, prototype component names, and deep chains without throwing or hanging', async () => {
		const base = (await a2uiBuild()) as unknown as A2UIBuild;

		const stringInitial = structuredClone(base);
		stringInitial.ui.initial = 'a'.repeat(50_000) as unknown as Record<string, unknown>;
		const t0 = performance.now();
		const stringDiagnostics = validateA2UI(stringInitial as unknown as Build, surface, { catalogId: 'graft:acme' });
		expect(performance.now() - t0).toBeLessThan(1_000);
		expect(stringDiagnostics.map((d) => `${d.code} ${d.path}`)).toContain('a2ui-shape /ui/initial');

		const malformed = structuredClone(base);
		malformed.ui.components.push(null as never);
		malformed.ui.components.push({ id: 'bad_table', component: 'Table', rows: { '@path': '/items/items' }, fields: 'x' as never });
		malformed.ui.components.push({ id: 'null_field_table', component: 'Table', rows: { '@path': '/items/items' }, fields: [null as never] });
		malformed.ui.components.push({ id: 'proto_comp', component: 'constructor', extra: 1 });
		expect(() => validateA2UI(malformed as unknown as Build, surface, { catalogId: 'graft:acme' })).not.toThrow();
		expect(() => extractRefs(malformed as unknown as Build, surface, format)).not.toThrow();

		// 5,000-node component chain must not overflow the call stack.
		const deep = structuredClone(base);
		deep.ui.components = Array.from({ length: 5_000 }, (_, i) =>
			i === 4_999
				? { id: `n_${i}`, component: 'Text', text: 'end' }
				: { id: i === 0 ? 'root' : `n_${i}`, component: 'Column', children: [`n_${i + 1}`] },
		);
		expect(() => validateA2UI(deep as unknown as Build, surface, { catalogId: 'graft:acme' })).not.toThrow();
	});

	it('preserves formatCurrency widened runtime schema, bounds caching, and reports invalid entered pointers via drawer.problem instead of throwing', async () => {
		const catalog = createGraftCatalog({ id: 'graft:acme', can: () => false, now: new Date(0) });
		expect(catalog.invoker('formatCurrency', { value: 12.5, currency: 'USD' }, {} as never)).toBe('$12.50');
		expect(catalog.invoker('formatCurrency', { value: '12.50', currency: 'USD' }, {} as never)).toBe('$12.50');
		expect(catalog.invoker('formatCurrency', { value: null, currency: 'USD' }, {} as never)).toBe('');
		expect(catalog.invoker('formatCurrency', { value: undefined, currency: 'USD' }, {} as never)).toBe('');
		expect(catalog.invoker('formatCurrency', { value: '0x10', currency: 'USD' }, {} as never)).toBe('');
		expect(() => catalog.invoker('formatCurrency', { currency: 'USD' }, {} as never)).toThrow(/Validation failed/);
		for (let i = 0; i < 120; i++) {
			const code = String.fromCharCode(65 + (i % 26), 65 + (Math.floor(i / 26) % 26), 65 + ((i * 7) % 26));
			expect(typeof catalog.invoker('formatCurrency', { value: i, currency: code }, {} as never)).toBe('string');
		}

		const build = (await a2uiBuild()) as unknown as A2UIBuild;
		const problems: string[] = [];
		walkA2UI(
			build,
			{ data: { items: { items: [] } }, slot: {}, can: () => false, now: Date.parse('2026-12-01T00:00:00Z') },
			{ surface: { '/__proto__/polluted': 'yes' } },
			{ catalogId: 'graft:acme' },
			{
				text: () => {},
				button: () => {},
				input: () => {},
				table: () => {},
				group: (_kind, draw) => draw(),
				problem: (text) => problems.push(text),
			},
		);
		expect(problems.length).toBeGreaterThan(0);
		expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
	});

	it('validates, migrates, retains localState, and round-trips declarative event store and bounded steps', async () => {
		const validSingleStore = await a2uiBuild((b) => {
			b.events.close = { call: 'items.close', input: { id: { $context: 'id' } }, store: '/lastClosed', then: ['refresh:open'] };
		});
		expect((await validateBuild(validSingleStore, surface, { format })).diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
		expect(localState(validSingleStore as unknown as A2UIBuild, { '/lastClosed': { ok: true }, '/open': [], '/other': 1 })).toEqual({
			'/lastClosed': { ok: true },
		});
		expect(assembleA2UI(answerA2UI(validSingleStore as unknown as A2UIBuild), 'graft:acme')).toEqual({
			value: { ui: validSingleStore.ui, data: validSingleStore.data, events: validSingleStore.events },
			problems: [],
		});

		const validSteps = await a2uiBuild((b) => {
			b.events.close = {
				steps: [
					{ as: 'first', call: 'items.list', input: { status: 'open' }, store: '/stepList' },
					{ as: 'closed', call: 'items.close', input: { id: { $context: 'id' } }, store: '/stepResult' },
				],
				then: ['refresh:open'],
				notice: 'Done',
			};
		});
		expect((await validateBuild(validSteps, surface, { format })).diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
		expect(extractRefs(validSteps, surface, format).capabilities).toEqual(['items.close', 'items.list']);
		const migrated = format.migrate!(validSteps, { op: 'rename', kind: 'capability', from: 'items.close', to: 'items.finish' })!;
		expect(migrated.events.close!.steps![1]!.call).toBe('items.finish');
		expect(localState(validSteps as unknown as A2UIBuild, { '/stepList': [], '/stepResult': 1, '/slot': {} })).toEqual({
			'/stepList': [],
			'/stepResult': 1,
		});
		expect(assembleA2UI(answerA2UI(validSteps as unknown as A2UIBuild), 'graft:acme')).toEqual({
			value: { ui: validSteps.ui, data: validSteps.data, events: validSteps.events },
			problems: [],
		});

		// Rejects forward $step references, >5 steps, prototype keys, and store overwriting loaded data.
		const badSteps = await a2uiBuild((b) => {
			b.events.close = {
				steps: [
					{ as: 'a', call: 'items.close', input: { id: { $step: 'b.id' } }, store: '/open/items' },
					{ as: 'a', call: 'items.close', input: { id: { $step: 'a.__proto__' } }, store: '/slot/x' },
				],
			};
		});
		const badDiags = (await validateBuild(badSteps, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(badDiags).toEqual(
			expect.arrayContaining([
				'a2ui-event-step /events/close/steps/0/input/id',
				'a2ui-model-key /events/close/steps/0/store',
				'a2ui-event-step /events/close/steps/1/input/id',
				'a2ui-model-key /events/close/steps/1/store',
				'a2ui-event-step /events/close/steps/1/as',
			]),
		);

		const tooMany = await a2uiBuild((b) => {
			b.events.close = {
				steps: Array.from({ length: 6 }, () => ({ call: 'items.list', input: { status: 'open' } })),
			};
		});
		expect((await validateBuild(tooMany, surface, { format })).diagnostics.some((d) => d.code === 'build-schema')).toBe(true);
	});

	it('rejects prototype segments in store pointers, step.as aliases, and strips them from localState', async () => {
		const badSingle = await a2uiBuild((b) => {
			b.events.close = { call: 'items.close', input: { id: { $context: 'id' } }, store: '/__proto__/polluted' };
		});
		const singleDiags = (await validateBuild(badSingle, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(singleDiags).toContain('a2ui-model-key /events/close/store');
		expect(localState(badSingle as unknown as A2UIBuild, { '/__proto__/polluted': 'yes' })).toEqual({});

		const badMulti = await a2uiBuild((b) => {
			b.events.close = {
				steps: [
					{ as: 'constructor', call: 'items.list', input: { status: 'open' }, store: '/a/constructor/b' },
					{ as: 'prototype', call: 'items.close', input: { id: { $context: 'id' } }, store: '/prototype' },
				],
			};
		});
		const multiDiags = (await validateBuild(badMulti, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(multiDiags).toEqual(
			expect.arrayContaining([
				'a2ui-event-step /events/close/steps/0/as',
				'a2ui-model-key /events/close/steps/0/store',
				'a2ui-event-step /events/close/steps/1/as',
				'a2ui-model-key /events/close/steps/1/store',
			]),
		);
		expect(localState(badMulti as unknown as A2UIBuild, { '/a/constructor/b': 1, '/prototype': 2 })).toEqual({});
	});

	it('enforces single-pass $context/$step resolution and latest-last store order inside verifyBuild', async () => {
		const seenInputs: unknown[] = [];
		const multiBuild = await a2uiBuild((b) => {
			b.ui.components = [
				{ id: 'root', component: 'Column', children: ['out', 'run_btn'] },
				{ id: 'out', component: 'Text', text: { '@call': 'formatString', args: { value: 'child=${/obj/child}|fresh=${/obj/fresh}' } } },
				{
					id: 'run_btn',
					component: 'Button',
					actionId: 'run',
					child: 'run_label',
					action: { event: { name: 'run', context: { note: { '@path': '/open/items/0/title' } } } },
				},
				{ id: 'run_label', component: 'Text', text: 'Run' },
			];
			b.events = {
				run: {
					steps: [
						{ as: 'first', call: 'items.list', input: { status: 'open' }, store: '/obj' },
						{ as: 'second', call: 'items.list', input: { status: 'open' }, store: '/obj/child' },
						{ call: 'items.close', input: { id: { $context: 'note' } }, store: '/obj' },
					],
				},
			};
			b.checks = [
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [{ action: 'run' }],
					expect: [{ text: 'child=|fresh=replaces-child' }],
				},
			];
		});

		const baseSandbox = fakeSandbox();
		let listCallCount = 0;
		const customSandbox = {
			...baseSandbox,
			call: async (user: string, name: string, input: unknown) => {
				if (name === 'items.list') {
					listCallCount++;
					if (listCallCount === 1) {
						return { items: [{ id: 1, title: { $step: 'first.secret' } }] };
					}
					if (listCallCount === 2) {
						return { secret: 'TOP_SECRET', child: 'initial' };
					}
					return 'child-val';
				}
				if (name === 'items.close') {
					seenInputs.push(input);
					return { fresh: 'replaces-child' };
				}
				return baseSandbox.call(user, name, input);
			},
		};
		const verification = await verifyBuild({ build: multiBuild, spec, surface, sandbox: customSandbox, createCan, format });
		expect(verification.results.flatMap((r) => r.failures)).toEqual([]);
		expect(verification.results[0]?.passed).toBe(true);
		// Step 3 received the literal untrusted object from $context, NOT 'TOP_SECRET' from step 1!
		expect(seenInputs).toEqual([{ id: { $step: 'first.secret' } }]);
	});

	it('preserves chronological write order across fill and event store and clones stored parent objects', async () => {
		const build = await a2uiBuild((b) => {
			b.ui.initial = { form: { title: '', note: '' } };
			b.ui.components = [
				{ id: 'root', component: 'Column', children: ['title', 'note_text', 'autofill_btn', 'populate_form_btn'] },
				{ id: 'title', component: 'TextField', label: 'Title', value: { '@path': '/form/title' } },
				{ id: 'note_text', component: 'Text', text: { '@call': 'formatString', args: { value: 'note=${/form/note}|title=${/form/title}' } } },
				{
					id: 'autofill_btn',
					component: 'Button',
					actionId: 'autofill',
					child: 'autofill_label',
					action: { event: { name: 'autofill' } },
				},
				{ id: 'autofill_label', component: 'Text', text: 'Autofill' },
				{
					id: 'populate_form_btn',
					component: 'Button',
					actionId: 'populate_form',
					child: 'populate_form_label',
					action: { event: { name: 'populate_form' } },
				},
				{ id: 'populate_form_label', component: 'Text', text: 'Populate form' },
			];
			b.events = {
				autofill: { call: 'items.list', input: { status: 'autofill' }, store: '/form/title' },
				populate_form: { call: 'items.close', input: { id: 1 }, store: '/form' },
			};
			b.checks = [
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [
						{ fill: 'title', value: 'first' },
						{ action: 'autofill' },
						{ fill: 'title', value: 'manual' },
					],
					expect: [{ input: 'title', value: 'manual' }, { text: 'note=|title=manual' }],
				},
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [
						{ fill: 'title', value: 'first' },
						{ action: 'autofill' },
						{ fill: 'title', value: 'manual' },
						{ action: 'autofill' },
					],
					expect: [{ input: 'title', value: 'automatic' }],
				},
				{
					criterion: 'open-only',
					fixtures,
					view_as: 'm',
					steps: [
						{ action: 'populate_form' },
						{ fill: 'title', value: 'manual-override' },
					],
					expect: [{ input: 'title', value: 'manual-override' }, { text: 'note=kept|title=manual-override' }],
				},
			];
		});

		const baseSandbox = fakeSandbox();
		const storedForm = { title: 'auto', note: 'kept' };
		const deterministicSandbox = {
			...baseSandbox,
			call: async (user: string, name: string, input: unknown) => {
				if (name === 'items.list' && (input as { status?: string } | null)?.status === 'autofill') {
					return 'automatic';
				}
				if (name === 'items.close') {
					return storedForm;
				}
				return baseSandbox.call(user, name, input);
			},
		};
		const verification = await verifyBuild({ build, spec, surface, sandbox: deterministicSandbox, createCan, format });
		expect(verification.results.flatMap((r) => r.failures)).toEqual([]);
		expect(verification.results.every((r) => r.passed)).toBe(true);
		// Replaying entered state with structuredClone must not mutate the stored parent object in place.
		expect(storedForm).toEqual({ title: 'auto', note: 'kept' });
	});
});
