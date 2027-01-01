import { describe, expect, it } from 'vitest';
import {
	applyMigrations,
	compatibleSchema,
	extractRefs,
	hashSpec,
	reanchorCandidates,
	staticCheck,
	upgradeBuild,
	verifyBuild,
	type Build,
	type Surface,
	type UpgradeOptions,
} from '../src/index.ts';
import { createCan, fakeSandbox, format, pageBuild, spec, specSource, surface, type FakeHostOptions } from './fixtures/acme.ts';

const specHash = await hashSpec(specSource);
const grant = ['items:read', 'items:write'];

/** A surface derived from the base one. */
function surfaceB(change: (s: Surface) => void): Surface {
	const s = structuredClone(surface);
	s.hostVersion = '2.0';
	change(s);
	return s;
}

function upgrade(build: Build, to: Surface, host: FakeHostOptions = {}, extra: Partial<UpgradeOptions> = {}) {
	return upgradeBuild({
		build,
		spec,
		specHash,
		grant,
		from: surface,
		to,
		format,
		verify: (candidate, g) => verifyBuild({ build: candidate, spec, surface: to, sandbox: fakeSandbox(host), createCan, grant: g, format }),
		...extra,
	});
}

/** A row-action build on the item.actions extension slot. */
async function linkBuild(): Promise<Build> {
	const build = await pageBuild();
	build.mount = { slot: 'item.actions' };
	build.data = {};
	build.ui = {
		...build.ui,
		components: [
			{
				id: 'root',
				component: 'Button',
				child: 'close_label',
				actionId: 'close',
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
	const close = {
		criterion: 'close',
		fixtures: { users: [{ as: 'm', role: 'manager' }], items: [{ title: 'Open A', status: 'open' }, { title: 'Done B', status: 'done' }] },
		view_as: 'm',
		steps: [{ action: 'close', row: { title: 'Open A' } }],
		expect: [{ item: { title: 'Open A', status: 'done' } }, { action: 'close', row: { title: 'Done B' }, available: false }],
	};
	// One behavioral check, filed under every criterion so none is unchecked.
	build.checks = spec.criteria.map((c) => ({ ...close, criterion: c.id }));
	build.refs = extractRefs(build, surface, format);
	return build;
}

describe('staticCheck', () => {
	it('ignores text-only changes and classifies the rest', async () => {
		const build = await pageBuild();
		const text = surfaceB((s) => {
			s.slots.page!.description = 'Now with better docs';
			s.capabilities['items.list']!.description = 'Lists items.';
		});
		expect(staticCheck(build, surface, text)).toEqual({ changes: [], start: 'reverify' });

		const renamed = surfaceB((s) => {
			s.capabilities['items.query'] = s.capabilities['items.list']!;
			delete s.capabilities['items.list'];
			s.migrations = [{ op: 'rename', kind: 'capability', from: 'items.list', to: 'items.query' }];
		});
		expect(staticCheck(build, surface, renamed).start).toBe('migrate');

		const scopes = surfaceB((s) => {
			s.scopes['items:admin'] = { title: 'Administer items' };
			s.capabilities['items.close']!.scopes = ['items:write', 'items:admin'];
		});
		expect(staticCheck(build, surface, scopes)).toEqual({
			changes: [{ kind: 'capability', symbol: 'items.close', change: 'changed', refsOnly: true }],
			start: 'reverify',
		});

		const input = surfaceB((s) => {
			s.capabilities['items.list']!.input = { type: 'object', properties: { state: { type: 'string' } } };
		});
		expect(staticCheck(build, surface, input).start).toBe('regenerate');
	});

	it('keeps adding subscription compatible for non-live builds, and escalates broken subscriptions for live builds', async () => {
		const nonLiveBuild = await pageBuild();
		const addedSub = surfaceB((s) => {
			s.capabilities['items.list']!.subscription = { modes: ['snapshot', 'patch'] };
		});
		expect(staticCheck(nonLiveBuild, surface, addedSub)).toEqual({
			changes: [{ kind: 'capability', symbol: 'items.list', change: 'changed', refsOnly: true }],
			start: 'reverify',
		});

		const fromLive = surfaceB((s) => {
			s.hostVersion = '1.0';
			s.capabilities['items.list']!.subscription = { modes: ['snapshot', 'patch'] };
		});
		const liveBuild = await pageBuild();
		liveBuild.data.open = { ...liveBuild.data.open!, live: { mode: 'patch' } };
		liveBuild.refs = extractRefs(liveBuild, fromLive, format);

		// Dropping subscription completely forces regeneration.
		const droppedSub = surfaceB((s) => {
			delete s.capabilities['items.list']!.subscription;
		});
		expect(staticCheck(liveBuild, fromLive, droppedSub).start).toBe('regenerate');

		// Dropping the requested mode forces regeneration, while keeping the requested mode stays reverify.
		const droppedPatch = surfaceB((s) => {
			s.capabilities['items.list']!.subscription = { modes: ['snapshot'] };
		});
		expect(staticCheck(liveBuild, fromLive, droppedPatch).start).toBe('regenerate');

		const liveSnapshotBuild = await pageBuild();
		liveSnapshotBuild.data.open = { ...liveSnapshotBuild.data.open!, live: { mode: 'snapshot' } };
		liveSnapshotBuild.refs = extractRefs(liveSnapshotBuild, fromLive, format);
		expect(staticCheck(liveSnapshotBuild, fromLive, droppedPatch).start).toBe('reverify');

		// Adding userActivation to a subscribed capability forces regeneration.
		const addedActivation = surfaceB((s) => {
			s.capabilities['items.list']!.subscription = { modes: ['snapshot', 'patch'] };
			s.capabilities['items.list']!.guards = { userActivation: true };
		});
		expect(staticCheck(liveBuild, fromLive, addedActivation).start).toBe('regenerate');
	});
});

describe('compatibleSchema', () => {
	const post = {
		type: 'object',
		properties: { id: { type: 'integer' }, status: { type: 'string', enum: ['draft', 'publish'] }, meta: { type: 'object', properties: { venue: { type: ['string', 'null'] } }, additionalProperties: false } },
		required: ['id', 'status'],
		additionalProperties: false,
	};
	const change = (edit: (schema: typeof post & Record<string, unknown>) => void) => {
		const schema = structuredClone(post) as typeof post & Record<string, unknown>;
		edit(schema);
		return schema;
	};

	it('lets outputs gain properties and keep what they promised', () => {
		const more = change((s) => {
			(s.properties.meta.properties as Record<string, unknown>).notes = { type: ['string', 'null'] };
		});
		expect(compatibleSchema(post, more, 'provides')).toBe(true);
		expect(compatibleSchema(post, change((s) => void delete (s.properties as Record<string, unknown>).status), 'provides')).toBe(false);
		expect(compatibleSchema(post, change((s) => (s.required = ['id'])), 'provides')).toBe(false);
		expect(compatibleSchema(post, change((s) => (s.properties.status.enum = ['draft', 'publish', 'trash'])), 'provides')).toBe(false);
		expect(compatibleSchema(post, change((s) => (s.properties.id = { type: ['integer', 'null'] as never })), 'provides')).toBe(false);
	});

	it('lets inputs accept more, never less', () => {
		expect(compatibleSchema(post, change((s) => (s.properties.status.enum = ['draft', 'publish', 'pending'])), 'accepts')).toBe(true);
		expect(compatibleSchema(post, change((s) => (s.required = ['id'])), 'accepts')).toBe(true);
		expect(compatibleSchema(post, change((s) => ((s.properties as Record<string, unknown>).search = { type: 'string' })), 'accepts')).toBe(true);
		expect(compatibleSchema(post, change((s) => (s.required = ['id', 'status', 'search'])), 'accepts')).toBe(false);
		expect(compatibleSchema(post, change((s) => (s.properties.status.enum = ['draft'])), 'accepts')).toBe(false);
		expect(compatibleSchema(post, change((s) => (s.properties.id = { type: 'integer', minimum: 5 } as never)), 'accepts')).toBe(false);
		expect(compatibleSchema({ type: 'object' }, { type: 'object', additionalProperties: false }, 'accepts')).toBe(false);
	});

	it('compares schema-valued additionalProperties conservatively in both modes', () => {
		const strMap = { type: 'object', additionalProperties: { type: 'string' } };
		const numMap = { type: 'object', additionalProperties: { type: 'number' } };
		const unionMap = { type: 'object', additionalProperties: { type: ['string', 'number'] } };
		const open = { type: 'object' };
		const closed = { type: 'object', additionalProperties: false };

		// accepts: may widen, never narrow or swap incompatible types.
		expect(compatibleSchema(open, strMap, 'accepts')).toBe(false);
		expect(compatibleSchema(strMap, closed, 'accepts')).toBe(false);
		expect(compatibleSchema(strMap, numMap, 'accepts')).toBe(false);
		expect(compatibleSchema(unionMap, strMap, 'accepts')).toBe(false);
		expect(compatibleSchema(strMap, unionMap, 'accepts')).toBe(true);
		expect(compatibleSchema(strMap, open, 'accepts')).toBe(true);
		expect(compatibleSchema(closed, strMap, 'accepts')).toBe(true);

		// provides: may narrow, never widen or swap incompatible types.
		expect(compatibleSchema(strMap, open, 'provides')).toBe(false);
		expect(compatibleSchema(strMap, numMap, 'provides')).toBe(false);
		expect(compatibleSchema(strMap, unionMap, 'provides')).toBe(false);
		expect(compatibleSchema(closed, strMap, 'provides')).toBe(false);
		expect(compatibleSchema(unionMap, strMap, 'provides')).toBe(true);
		expect(compatibleSchema(open, strMap, 'provides')).toBe(true);
		expect(compatibleSchema(strMap, closed, 'provides')).toBe(true);
	});

	it('validates newly added properties against schema-valued before.additionalProperties', () => {
		const before = { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: { type: 'string' } };
		const incompatible = { type: 'object', properties: { id: { type: 'integer' }, count: { type: 'integer' } }, additionalProperties: { type: 'string' } };
		const widened = { type: 'object', properties: { id: { type: 'integer' }, count: { type: ['string', 'integer'] } }, additionalProperties: { type: 'string' } };
		const matching = { type: 'object', properties: { id: { type: 'integer' }, note: { type: 'string' } }, additionalProperties: { type: 'string' } };

		expect(compatibleSchema(before, incompatible, 'accepts')).toBe(false);
		expect(compatibleSchema(before, incompatible, 'provides')).toBe(false);
		expect(compatibleSchema(before, widened, 'accepts')).toBe(true);
		expect(compatibleSchema(before, widened, 'provides')).toBe(false);
		expect(compatibleSchema(before, matching, 'accepts')).toBe(true);
		expect(compatibleSchema(before, matching, 'provides')).toBe(true);
	});
});

describe('applyMigrations', () => {
	it('renames capabilities in data and events, and refuses removals the build uses', async () => {
		const build = await pageBuild();
		const migrated = applyMigrations(
			build,
			[
				{ op: 'rename', kind: 'capability', from: 'items.close', to: 'items.archive' },
				{ op: 'rename', kind: 'capability', from: 'items.list', to: 'items.query' },
			],
			format,
		)!;
		expect(migrated.events.close!.call).toBe('items.archive');
		expect(migrated.data.open!.call).toBe('items.query');
		expect(applyMigrations(build, [{ op: 'remove', kind: 'capability', symbol: 'items.close' }], format)).toBeUndefined();
		expect(applyMigrations(build, [{ op: 'remove', kind: 'capability', symbol: 'unused' }], format)).toEqual(build);
	});

	it('preserves data source live settings on capability rename and omits live when absent', async () => {
		const nonLive = await pageBuild();
		const migratedNonLive = applyMigrations(
			nonLive,
			[{ op: 'rename', kind: 'capability', from: 'items.list', to: 'items.query' }],
			format,
		)!;
		expect(Object.hasOwn(migratedNonLive.data.open!, 'live')).toBe(false);

		const liveBool = await pageBuild();
		liveBool.data.open = { ...liveBool.data.open!, live: true };
		liveBool.refs = extractRefs(liveBool, surface, format);
		const migratedBool = applyMigrations(
			liveBool,
			[{ op: 'rename', kind: 'capability', from: 'items.list', to: 'items.query' }],
			format,
		)!;
		expect(migratedBool.data.open).toEqual({ call: 'items.query', input: { status: 'open' }, live: true });

		const liveMode = await pageBuild();
		liveMode.data.open = { ...liveMode.data.open!, live: { mode: 'patch' } };
		liveMode.refs = extractRefs(liveMode, surface, format);
		const migratedMode = applyMigrations(
			liveMode,
			[{ op: 'rename', kind: 'capability', from: 'items.list', to: 'items.query' }],
			format,
		)!;
		expect(migratedMode.data.open).toEqual({ call: 'items.query', input: { status: 'open' }, live: { mode: 'patch' } });
		// Cloned live object is detached from source build.
		(migratedMode.data.open!.live as { mode?: string }).mode = 'snapshot';
		expect(liveMode.data.open!.live).toEqual({ mode: 'patch' });
	});
});

describe('upgradeBuild', () => {
	it('survives a host change that does not touch the build', async () => {
		const result = await upgrade(await pageBuild(), surfaceB(() => {}));
		expect(result.outcome).toBe('survived');
		expect(result.build!.surface.hostVersion).toBe('2.0');
		expect(result.path.map((p) => p.state)).toEqual(['static_check', 'reverify']);
	});

	it('re-verifies a build when a capability and its slot only gained optional fields', async () => {
		const typed = surfaceB((s) => {
			s.hostVersion = '1.0';
			s.capabilities['items.list']!.input = { type: 'object', properties: { status: { type: 'string' } }, additionalProperties: false };
			s.capabilities['items.list']!.output = { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' } } } } } };
		});
		const wider = structuredClone(typed);
		wider.hostVersion = '2.0';
		(wider.capabilities['items.list']!.input as { properties: Record<string, unknown> }).properties.search = { type: 'string' };
		(wider.capabilities['items.list']!.output as { properties: { items: { items: { properties: Record<string, unknown> } } } }).properties.items.items.properties.notes = {
			type: 'string',
		};
		(wider.slots['item.actions']!.provides as { properties: Record<string, unknown> }).properties.labels = { type: 'array' };
		const build = await linkBuild();
		const check = staticCheck(await pageBuild(), typed, wider);
		expect(check.start).toBe('reverify');
		expect(check.changes).toEqual([{ kind: 'capability', symbol: 'items.list', change: 'changed', compatible: true }]);
		expect(staticCheck(build, typed, wider).changes).toEqual([{ kind: 'slot', symbol: 'item.actions', change: 'changed', compatible: true }]);

		const result = await upgradeBuild({
			build: await pageBuild(),
			spec,
			specHash,
			grant,
			from: typed,
			to: wider,
			format,
			verify: (candidate, g) => verifyBuild({ build: candidate, spec, surface: wider, sandbox: fakeSandbox(), createCan, grant: g, format }),
		});
		expect(result.outcome).toBe('survived');
		expect(result.path[0]!.note).toBe('capability items.list changed compatibly');
	});

	it('migrates a renamed capability', async () => {
		const to = surfaceB((s) => {
			s.capabilities['items.query'] = s.capabilities['items.list']!;
			delete s.capabilities['items.list'];
			s.migrations = [{ op: 'rename', kind: 'capability', from: 'items.list', to: 'items.query' }];
		});
		const result = await upgrade(await pageBuild(), to, { aliases: { 'items.query': 'items.list' } });
		expect(result.outcome).toBe('migrated');
		expect(result.build!.data.open!.call).toBe('items.query');
		expect(result.build!.provenance).toMatchObject({ strategy: 'migrated', replaces: expect.stringMatching(/^sha256:/) });
	});

	it('re-anchors to a deprecated slot\'s successor', async () => {
		const to = surfaceB((s) => {
			s.slots['item.links'] = { ...s.slots['item.actions']! };
			s.slots['item.actions'] = { ...s.slots['item.actions']!, deprecated: true, successor: 'item.links' };
		});
		const result = await upgrade(await linkBuild(), to, { itemSlots: ['item.actions', 'item.links'] });
		expect(result.outcome).toBe('reanchored');
		expect(result.build!.mount.slot).toBe('item.links');
		expect(result.path.map((p) => p.state)).toEqual(['static_check', 'verify_reanchored']);
	});

	it('regenerates when nothing deterministic fits, and fails without a compiler', async () => {
		const to = surfaceB((s) => {
			s.capabilities['items.list']!.input = { type: 'object', properties: { state: { type: 'string' } }, additionalProperties: false };
		});
		const host = { statusKey: 'state' };
		const failed = await upgrade(await pageBuild(), to, host);
		expect(failed.outcome).toBe('failed');
		expect(failed.path.at(-1)).toEqual({ state: 'regenerate', note: 'no compiler available' });

		const regenerated = await upgrade(await pageBuild(), to, host, {
			regenerate: async ({ previous, checks }) => {
				const build = structuredClone(previous);
				build.data.open!.input = { state: 'open' };
				build.checks = checks;
				build.provenance = { compiler: 'test', strategy: 'regenerated' };
				return build;
			},
		});
		expect(regenerated.outcome).toBe('regenerated');
		expect(regenerated.build!.data.open!.input).toEqual({ state: 'open' });
	});

	it('escalates when the behavior behind an unchanged capability broke', async () => {
		// The host ignores the old filter name now, but the schema did not say so.
		const result = await upgrade(await pageBuild(), surfaceB(() => {}), { statusKey: 'state' });
		expect(result.outcome).toBe('failed');
		expect(result.path.map((p) => p.state)).toEqual(['static_check', 'reverify', 'migrate', 'regenerate']);
		expect(result.path[1]!.note).toContain('checks fail: open-only');
	});

	it('exits as needs_approval when the new host needs a scope outside the grant', async () => {
		const to = surfaceB((s) => {
			s.scopes['items:admin'] = { title: 'Administer items' };
			s.capabilities['items.close']!.scopes = ['items:write', 'items:admin'];
		});
		const result = await upgrade(await pageBuild(), to);
		expect(result.outcome).toBe('needs_approval');
		expect(result.extraScopes).toEqual(['items:admin']);
		expect(result.verification?.passed).toBe(true);
	});

	it('rejects a regenerated build that changes or mutates the frozen checks', async () => {
		const to = surfaceB((s) => {
			s.capabilities['items.list']!.input = { type: 'object', properties: { state: { type: 'string' } }, additionalProperties: false };
		});
		const host = { statusKey: 'state' };

		// Replacing checks with weaker ones fails instead of verifying them.
		let verified = 0;
		const replaced = await upgrade(await pageBuild(), to, host, {
			verify: async (candidate, g) => {
				verified++;
				return verifyBuild({ build: candidate, spec, surface: to, sandbox: fakeSandbox(host), createCan, grant: g, format });
			},
			regenerate: async ({ previous, checks }) => {
				const build = structuredClone(previous);
				build.data.open!.input = { state: 'open' };
				build.checks = checks.map((c) => ({ ...c, expect: [] }));
				return build;
			},
		});
		expect(replaced.outcome).toBe('failed');
		expect(verified).toBe(0);
		expect(replaced.path.at(-1)).toEqual({ state: 'regenerate', note: 'checks changed; frozen checks must stay unchanged' });

		// Mutating the checks argument in place does not bypass the comparison either.
		const original = await pageBuild();
		const snapshot = JSON.stringify(original.checks);
		const mutated = await upgrade(original, to, host, {
			regenerate: async ({ previous, checks }) => {
				checks[0]!.expect = [];
				previous.data.open!.input = { state: 'open' };
				previous.checks = checks;
				return previous;
			},
		});
		expect(mutated.outcome).toBe('failed');
		expect(JSON.stringify(original.checks)).toBe(snapshot);
		expect(mutated.path.at(-1)).toEqual({ state: 'regenerate', note: 'checks changed; frozen checks must stay unchanged' });
	});
});

describe('runCanary', () => {
	it('reports per tenant and shares results for identical customizations', async () => {
		const { runCanary, formatCanaryReport } = await import('../src/index.ts');
		const to = surfaceB((s) => {
			s.scopes['items:admin'] = { title: 'Administer items' };
			s.capabilities['items.close']!.scopes = ['items:write', 'items:admin'];
		});
		const build = await pageBuild();
		let verifications = 0;
		const report = await runCanary({
			corpus: [
				{ tenant: 'north', source: specSource, build, grant },
				{ tenant: 'south', source: specSource, build, grant },
				{ tenant: 'east', source: specSource, build, grant: [...grant, 'items:admin'] },
				{ tenant: 'west', source: 'not a spec', build, grant },
			],
			from: surface,
			to,
			format,
			verify: (candidate, s, g) => {
				verifications++;
				return verifyBuild({ build: candidate, spec: s, surface: to, sandbox: fakeSandbox(), createCan, grant: g, format });
			},
		});
		expect(report.entries.map((e) => [e.tenant, e.outcome, e.shared])).toEqual([
			['north', 'needs_approval', false],
			['south', 'needs_approval', true],
			['east', 'survived', false],
			['west', 'failed', false],
		]);
		expect(report.runs).toBe(3);
		expect(verifications).toBe(2);
		expect(report.counts).toMatchObject({ needs_approval: 2, survived: 1, failed: 1 });
		const text = formatCanaryReport(report);
		expect(text).toContain('north / open-items  needs approval  needs items:admin');
		expect(text).toContain('(shared)');
		expect(text).toContain('4 customizations, 3 distinct upgrade runs');
	});
});

describe('upgrading a build whose UI format moved on', () => {
	/** The page build as if compiled for an earlier A2UI. */
	async function outdatedBuild(): Promise<Build> {
		const build = await pageBuild();
		build.ui.protocol = 'a2ui/v0.9';
		return build;
	}

	it('never serves the outdated build as it is, and fails without a rewrite or a compiler', async () => {
		const result = await upgrade(await outdatedBuild(), surface);
		expect(result.outcome).toBe('failed');
		expect(result.path).toEqual([
			{ state: 'static_check', note: 'no referenced symbol changed; the UI is a2ui/v0.9, and this version of Graft draws a2ui/v1.0' },
			{ state: 'migrate', note: 'no rewrite of the UI into the current A2UI' },
			{ state: 'regenerate', note: 'no compiler available' },
		]);
	});

	it('is caught by a canary between two copies of the same surface, which says why', async () => {
		const { runCanary, formatCanaryReport } = await import('../src/index.ts');
		const report = await runCanary({
			corpus: [
				{ tenant: 'north', source: specSource, build: await outdatedBuild(), grant },
				{ tenant: 'south', source: specSource, build: await pageBuild(), grant },
			],
			from: surface,
			to: surface,
			format,
			verify: (candidate, s, g) => verifyBuild({ build: candidate, spec: s, surface, sandbox: fakeSandbox(), createCan, grant: g, format }),
		});
		expect(report.entries.map((e) => [e.tenant, e.outcome, e.outdated])).toEqual([
			['north', 'failed', 'the UI is a2ui/v0.9, and this version of Graft draws a2ui/v1.0'],
			['south', 'survived', undefined],
		]);
		expect(formatCanaryReport(report)).toContain('failed          the UI is a2ui/v0.9, and this version of Graft draws a2ui/v1.0');
	});

	it('keeps the reason in the canary report whatever the outcome', async () => {
		const { formatCanaryReport } = await import('../src/index.ts');
		const reason = 'the UI is a2ui/v0.9, and this version of Graft draws a2ui/v1.0';
		const build = await pageBuild();
		const entry = { spec: 'open-items', specHash: 'sha256:x', changes: [], outdated: reason, path: [], shared: false };
		const text = formatCanaryReport({
			from: { hostVersion: '1', hash: 'sha256:a' },
			to: { hostVersion: '1', hash: 'sha256:a' },
			entries: [
				{ ...entry, tenant: 'north', outcome: 'needs_approval', extraScopes: ['items:admin'] },
				{ ...entry, tenant: 'south', outcome: 'reanchored', build: { ...build, mount: { ...build.mount, slot: 'items.aside' } } },
			],
			counts: { survived: 0, migrated: 0, reanchored: 1, regenerated: 0, needs_approval: 1, failed: 0 },
			runs: 2,
		});
		expect(text).toContain(`needs items:admin; ${reason}`);
		expect(text).toContain(`moved to items.aside; ${reason}`);
	});

	it('rewrites it mechanically, verifies it with the frozen checks, and serves it as migrated', async () => {
		const original = await outdatedBuild();
		const rewritable = { ...format, upgrade: (build: Build) => ({ ...build, ui: { ...build.ui, protocol: 'a2ui/v1.0' } }) };
		const result = await upgrade(original, surface, {}, { format: rewritable });
		expect(result.outcome).toBe('migrated');
		expect(result.path.map((p) => p.state)).toEqual(['static_check', 'verify_migrated']);
		expect(result.build!.ui.protocol).toBe('a2ui/v1.0');
		expect(result.build!.checks).toEqual(original.checks);
		expect(result.build!.provenance.strategy).toBe('migrated');
		expect(result.verification?.passed).toBe(true);
	});

	it('applies the rewrite and the host migrations together when the surface changed too', async () => {
		const to = surfaceB((s) => {
			s.capabilities['items.query'] = s.capabilities['items.list']!;
			delete s.capabilities['items.list'];
			s.migrations = [{ op: 'rename', kind: 'capability', from: 'items.list', to: 'items.query' }];
		});
		const rewritable = { ...format, upgrade: (build: Build) => ({ ...build, ui: { ...build.ui, protocol: 'a2ui/v1.0' } }) };
		const result = await upgrade(await outdatedBuild(), to, { aliases: { 'items.query': 'items.list' } }, { format: rewritable });
		expect(result.outcome).toBe('migrated');
		expect(result.build!.ui.protocol).toBe('a2ui/v1.0');
		expect(result.build!.refs.capabilities).toContain('items.query');
		expect(result.build!.surface.hostVersion).toBe('2.0');
	});

	it('regenerates when the rewrite gives no current build', async () => {
		const noopRewrite = { ...format, upgrade: (build: Build) => build };
		const result = await upgrade(await outdatedBuild(), surface, {}, {
			format: noopRewrite,
			regenerate: async ({ previous, checks }) => {
				expect(previous.ui.protocol).toBe('a2ui/v0.9');
				const build = structuredClone(previous);
				build.ui.protocol = 'a2ui/v1.0';
				build.checks = checks;
				build.provenance = { compiler: 'test', strategy: 'regenerated' };
				return build;
			},
		});
		expect(result.outcome).toBe('regenerated');
		expect(result.path[1]).toMatchObject({ state: 'migrate' });
		expect(result.path[1]!.note).toContain('invalid for the new surface');
		expect(result.build!.ui.protocol).toBe('a2ui/v1.0');
	});

	it('regenerates without a rewrite, and tells the compiler the previous build is outdated', async () => {
		const { a2uiPrompt } = await import('../../a2ui/src/index.ts');
		let prompt = '';
		const result = await upgrade(await outdatedBuild(), surface, {}, {
			regenerate: async ({ previous, checks }) => {
				prompt = a2uiPrompt(spec, checks, previous as never, []);
				return { ...structuredClone(previous), ui: { ...previous.ui, protocol: 'a2ui/v1.0' }, provenance: { compiler: 'test', strategy: 'regenerated' } };
			},
		});
		expect(result.outcome).toBe('regenerated');
		expect(prompt).toContain('written in an earlier version of A2UI (the UI is a2ui/v0.9');
	});

	it('fails cleanly when the build or regenerated candidate uses an unhandled UI format', async () => {
		const unknown: Build = { ...(await pageBuild()), ui: { protocol: 'unknown/1.0', catalogId: 'acme:unknown' } };
		const result = await upgrade(unknown, surfaceB(() => {}));
		expect(result.outcome).toBe('failed');
		expect(result.path.some((step) => step.note.includes('unsupported UI format (unknown/1.0)'))).toBe(true);

		const badRegen = await upgrade(
			await pageBuild(),
			surfaceB((s) => {
				delete s.capabilities['items.close'];
			}),
			{},
			{
				regenerate: async ({ previous, checks }) => ({
					...structuredClone(previous),
					ui: { protocol: 'unknown/1.0', catalogId: 'acme:unknown' },
					checks,
				}),
			},
		);
		expect(badRegen.outcome).toBe('failed');
		expect(badRegen.path.some((step) => step.state === 'regenerate' && step.note.includes('unsupported UI format (unknown/1.0)'))).toBe(true);
	});

	it('fails cleanly when a multi-step migration produces an intermediate build with an unhandled UI format', async () => {
		const to = surfaceB((s) => {
			s.capabilities['items.query'] = s.capabilities['items.list']!;
			delete s.capabilities['items.list'];
			s.capabilities['items.archive'] = s.capabilities['items.close']!;
			delete s.capabilities['items.close'];
			s.migrations = [
				{ op: 'rename', kind: 'capability', from: 'items.list', to: 'items.query' },
				{ op: 'rename', kind: 'capability', from: 'items.close', to: 'items.archive' },
			];
		});
		const brokenMigrate = {
			...format,
			migrate: (build: Build) => ({ ...build, ui: { protocol: 'unknown/2.0', catalogId: 'acme:unknown' } }),
		};
		const build = await pageBuild();
		expect(applyMigrations(build, to.migrations!, brokenMigrate)).toBeUndefined();
		const result = await upgrade(build, to, {}, { format: brokenMigrate });
		expect(result.outcome).toBe('failed');
	});

	it('ignores prototype property names in reanchorCandidates', async () => {
		const build = await pageBuild();
		const to = surfaceB((s) => {
			s.slots.page!.deprecated = true;
			s.slots.page!.successor = 'constructor';
		});
		expect(reanchorCandidates(build, surface, to, format)).not.toContain('constructor');

		const propBuild = await pageBuild();
		propBuild.data.open!.input = { status: { $slot: 'toString' } };
		const withOtherSlot = surfaceB((s) => {
			s.slots.alt = { kind: 'owned', title: 'Alt', provides: { type: 'object', properties: {} } };
		});
		expect(reanchorCandidates(propBuild, surface, withOtherSlot, format)).toEqual([]);
	});
});
