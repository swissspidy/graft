import { describe, expect, it } from 'vitest';
import {
	buildHash,
	describeSurface,
	evaluate,
	extractRefs,
	hashSpec,
	hashSurface,
	validateBuild,
	validateSpec,
	type Build,
	type EvalContext,
	type Surface,
} from '../src/index.ts';
import { format } from './fixtures/acme.ts';

const surface: Surface = {
	graft: 1,
	host: 'acme',
	hostVersion: '1.0',
	slots: {
		page: { kind: 'owned', title: 'Page' },
		'row.actions': {
			kind: 'extension',
			title: 'Row actions',
			provides: { type: 'object', properties: { item: { type: 'object' } } },
		},
	},
	capabilities: {
		'items.list': {
			kind: 'read',
			input: { type: 'object', properties: { status: { enum: ['open', 'done'] } }, additionalProperties: false },
			output: { type: 'object' },
			scopes: ['items:read'],
		},
		'items.close': {
			kind: 'write',
			input: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'], additionalProperties: false },
			output: { type: 'object' },
			scopes: ['items:write'],
		},
	},
	scopes: { 'items:read': { title: 'See items' }, 'items:write': { title: 'Change items' } },
};

const specSource = `---
graft: 1
id: open-items
host: acme
mount: { slot: page }
permissions: [items:read, items:write]
---

# Open items

Shows open items and closes them.

## Acceptance criteria

- Only open items are listed {#open-only}
- "Close" closes the item {#close}
`;

async function build(): Promise<Build> {
	const b: Build = {
		graft: 1,
		spec: { id: 'open-items', hash: await hashSpec(specSource) },
		surface: { host: 'acme', hash: await hashSurface(surface) },
		mount: { slot: 'page' },
		data: { items: { call: 'items.list', input: { status: 'open' } } },
		ui: {
			protocol: 'a2ui/v1.0',
			catalogId: 'graft:acme',
			components: [
				{ id: 'root', component: 'Column', children: ['title', 'list'] },
				{ id: 'title', component: 'Text', text: 'Open items' },
				{
					id: 'list',
					component: 'Table',
					rows: { '@path': '/items/items' },
					fields: [{ id: 'title', label: 'Title', primary: true }],
					rowActions: [
						{ id: 'close', label: 'Close', visible: { '@call': 'can', args: { scope: 'items:write' } }, action: { event: { name: 'close', context: { id: { '@path': 'id' } } } } },
					],
					empty: 'Nothing open',
				},
			],
		},
		events: { close: { call: 'items.close', input: { id: { $context: 'id' } }, then: ['remove-row:items'], notice: 'Closed.' } },
		checks: [
			{ criterion: 'open-only', expect: [{ rows: 1 }] },
			{ criterion: 'close', expect: [{ action: 'close' }] },
		],
		refs: { slot: 'page', capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'handwritten', strategy: 'handwritten' },
	};
	b.refs = extractRefs(b, surface, format);
	return b;
}

const spec = validateSpec(specSource).spec!;

describe('extractRefs', () => {
	it('collects catalog components with properties, capabilities and scopes', async () => {
		const refs = (await build()).refs;
		expect(refs).toEqual({
			slot: 'page',
			capabilities: ['items.close', 'items.list'],
			scopes: ['items:read', 'items:write'],
			catalog: { Column: ['children'], Table: ['empty', 'fields', 'rowActions', 'rows'], Text: ['text'] },
		});
		expect(Object.hasOwn(refs, 'subscriptions')).toBe(false);
	});

	it('extracts sorted unique refs.subscriptions only when live data sources are present', async () => {
		const b = await build();
		b.data.items = { call: 'items.list', input: { status: 'open' }, live: false };
		const nonLiveRefs = extractRefs(b, surface, format);
		expect(Object.hasOwn(nonLiveRefs, 'subscriptions')).toBe(false);

		b.data.items = { call: 'items.list', input: { status: 'open' }, live: true };
		b.data.more = { call: 'items.list', input: { status: 'done' }, live: { mode: 'snapshot' } };
		const liveRefs = extractRefs(b, surface, format);
		expect(liveRefs.subscriptions).toEqual(['items.list']);
	});
});

describe('validateBuild', () => {
	it('accepts a consistent build', async () => {
		const result = await validateBuild(await build(), surface, { format, spec: { spec, hash: await hashSpec(specSource) } });
		expect(result.diagnostics).toEqual([]);
		expect(result.ok).toBe(true);
	});

	it('refuses a build when the UI format does not handle it', async () => {
		const result = await validateBuild({ ...(await build()), ui: { protocol: 'other/1', catalogId: 'x' }, events: {} }, surface, { format });
		expect(result.ok).toBe(false);
		expect(result.diagnostics.map((d) => d.code)).toEqual(['build-unknown-format']);
	});

	it('rejects stored refs that do not match the content', async () => {
		const b = await build();
		b.refs.scopes = ['items:read'];
		expect((await validateBuild(b, surface, { format })).diagnostics.map((d) => d.code)).toEqual(['build-refs-mismatch']);
	});

	it('reports unknown components, bad inputs and data sources', async () => {
		const b = await build();
		(b.ui.components as Array<Record<string, unknown>>).push({ id: 'chart', component: 'Chart' });
		b.events.close = { call: 'items.close', input: { id: 'seven' }, then: ['refresh:elsewhere'] };
		b.data.items!.input = { status: 'closed' };
		b.data.more = { call: 'items.close', input: { id: { $data: 'items.first' } } };
		b.refs = extractRefs(b, surface, format);
		const codes = (await validateBuild(b, surface, { format })).diagnostics.map((d) => `${d.code} ${d.path}`);
		expect(codes).toEqual([
			'a2ui-unreachable /ui/components',
			'a2ui-unknown-component /ui/components/3/component',
			'build-invalid-value /events/close/input',
			'build-unknown-data /events/close/then/0',
			'build-invalid-value /data/items/input/status',
			'build-data-not-read /data/more/call',
		]);
	});

	it('checks the slot and target surface', async () => {
		const b = await build();
		b.mount.slot = 'row.actions';
		b.surface.hash = 'sha256:other';
		b.refs = extractRefs(b, surface, format);
		expect((await validateBuild(b, surface, { format })).diagnostics.map((d) => d.code)).toEqual(['build-surface-mismatch']);
	});

	it('checks the build against its spec', async () => {
		const b = await build();
		b.checks = [{ criterion: 'open-only', expect: [{ rows: 1 }] }, { criterion: 'typo', expect: [{ x: 1 }] }];
		const narrow = validateSpec(specSource.replace('[items:read, items:write]', '[items:read]')).spec!;
		const result = await validateBuild(b, surface, { format, spec: { spec: narrow, hash: 'sha256:stale' } });
		expect(result.diagnostics.map((d) => d.code)).toEqual([
			'build-spec-mismatch',
			'build-scope-not-requested',
			'build-unknown-criterion',
			'build-criterion-unchecked',
		]);
	});

	it('points diagnostics about the spec at its lines', async () => {
		const b = await build();
		b.checks = [{ criterion: 'open-only', expect: [{ rows: 1 }] }];
		b.mount.slot = 'row.actions';
		b.refs = extractRefs(b, surface, format);
		const narrow = validateSpec(specSource.replace('[items:read, items:write]', '[items:read]')).spec!;
		const result = await validateBuild(b, surface, { format, spec: { spec: narrow, hash: await hashSpec(specSource) } });
		expect(result.diagnostics.filter((d) => d.spec).map((d) => [d.code, d.spec])).toEqual([
			['build-spec-mismatch', { path: '/mount/slot', line: 5 }],
			['build-scope-not-requested', { path: '/permissions', line: 6 }],
			['build-criterion-unchecked', { line: 16 }],
		]);
	});

	it('rejects malformed builds', async () => {
		expect((await validateBuild({ graft: 1 }, surface, { format })).diagnostics[0]?.code).toBe('build-schema');
	});

	it('validates live data sources against surface subscriptions and preserves build hash when live is omitted', async () => {
		const baseBuild = await build();
		const baseHash = await buildHash(baseBuild);
		const withUndefinedLive = await build();
		withUndefinedLive.data.items!.live = undefined;
		expect(await buildHash(withUndefinedLive)).toBe(baseHash);

		// Non-subscribable surface capability fails with data-source-not-subscribable.
		const nonSub = await build();
		nonSub.data.items = { call: 'items.list', input: { status: 'open' }, live: true };
		nonSub.refs = extractRefs(nonSub, surface, format);
		expect((await validateBuild(nonSub, surface, { format })).diagnostics.map((d) => [d.code, d.path])).toEqual([
			['data-source-not-subscribable', '/data/items/live'],
		]);

		// Subscribable surface accepts live: true and supported { mode }, rejects unsupported mode and stale refs.
		const liveSurface: Surface = {
			...structuredClone(surface),
			capabilities: {
				...structuredClone(surface.capabilities),
				'items.list': {
					...structuredClone(surface.capabilities['items.list']!),
					subscription: { modes: ['snapshot', 'invalidate'], minIntervalMs: 100 },
				},
			},
		};
		liveSurface.hash = await hashSurface(liveSurface);

		const okTrue = await build();
		okTrue.surface.hash = liveSurface.hash;
		okTrue.data.items = { call: 'items.list', input: { status: 'open' }, live: true };
		okTrue.refs = extractRefs(okTrue, liveSurface, format);
		expect((await validateBuild(okTrue, liveSurface, { format })).diagnostics).toEqual([]);

		const okMode = await build();
		okMode.surface.hash = liveSurface.hash;
		okMode.data.items = { call: 'items.list', input: { status: 'open' }, live: { mode: 'snapshot' } };
		okMode.refs = extractRefs(okMode, liveSurface, format);
		expect((await validateBuild(okMode, liveSurface, { format })).diagnostics).toEqual([]);

		// Omitting refs.subscriptions on a live build triggers build-refs-mismatch.
		const staleRefs = structuredClone(okTrue);
		delete staleRefs.refs.subscriptions;
		expect((await validateBuild(staleRefs, liveSurface, { format })).diagnostics.map((d) => d.code)).toEqual(['build-refs-mismatch']);

		// Requesting unsupported mode triggers data-source-subscription-mode.
		const badMode = await build();
		badMode.surface.hash = liveSurface.hash;
		badMode.data.items = { call: 'items.list', input: { status: 'open' }, live: { mode: 'patch' } };
		badMode.refs = extractRefs(badMode, liveSurface, format);
		expect((await validateBuild(badMode, liveSurface, { format })).diagnostics.map((d) => [d.code, d.path])).toEqual([
			['data-source-subscription-mode', '/data/items/live/mode'],
		]);

		// Capability requiring userActivation triggers data-source-subscription-user-activation.
		const gestureSurface = structuredClone(liveSurface);
		gestureSurface.capabilities['items.list']!.guards = { userActivation: true };
		gestureSurface.hash = await hashSurface(gestureSurface);
		const gestureBuild = await build();
		gestureBuild.surface.hash = gestureSurface.hash;
		gestureBuild.data.items = { call: 'items.list', input: { status: 'open' }, live: true };
		gestureBuild.refs = extractRefs(gestureBuild, gestureSurface, format);
		expect((await validateBuild(gestureBuild, gestureSurface, { format })).diagnostics.map((d) => [d.code, d.path])).toEqual([
			['data-source-subscription-user-activation', '/data/items/live'],
		]);

		// describeSurface omits subscription when absent and prints it when present.
		expect(describeSurface(spec, surface)).not.toContain('subscription:');
		expect(describeSurface(spec, liveSurface)).toContain('  subscription: {"modes":["snapshot","invalidate"],"minIntervalMs":100}');
	});
});

describe('evaluate', () => {
	const ctx: EvalContext = {
		data: { items: { items: [{ id: 7, title: 'A' }] } },
		slot: { item: { id: 3, owner: { name: 'Ada' } }, other: { id: 7 } },
		can: (scope, on) => scope === 'items:write' && (on as { id: number } | undefined)?.id === 7,
	};

	it('resolves bindings and permission checks', () => {
		expect(evaluate({ $data: 'items.items.0.title' }, ctx)).toBe('A');
		expect(evaluate({ $slot: 'item.owner.name' }, ctx)).toBe('Ada');
		expect(evaluate({ $slot: 'item.id' }, ctx)).toBe(3);
		expect(evaluate({ $data: 'missing.path' }, ctx)).toBeUndefined();
		expect(evaluate({ $can: 'items:write' }, ctx)).toBe(false);
		expect(evaluate({ $can: 'items:write', on: { $slot: 'item' } }, ctx)).toBe(false);
		expect(evaluate({ $can: 'items:write', on: { $slot: 'other' } }, ctx)).toBe(true);
		expect(evaluate([{ label: { $slot: 'other.id' } }, 'x'], ctx)).toEqual([{ label: 7 }, 'x']);
	});

	it('evaluates logic over values and permission checks', () => {
		expect(evaluate({ $eq: [{ $slot: 'other.id' }, 7] }, ctx)).toBe(true);
		expect(evaluate({ $eq: [{ $slot: 'item.owner' }, { name: 'Ada' }] }, ctx)).toBe(true);
		expect(evaluate({ $eq: [{ $slot: 'missing' }, null] }, ctx)).toBe(true);
		expect(evaluate({ $and: [{ $eq: [{ $slot: 'other.id' }, 7] }, { $can: 'items:write', on: { $slot: 'other' } }] }, ctx)).toBe(true);
		expect(evaluate({ $and: [true, { $can: 'items:write', on: { $slot: 'item' } }] }, ctx)).toBe(false);
		expect(evaluate({ $or: [false, { $not: { $eq: [1, 2] } }] }, ctx)).toBe(true);
		expect(evaluate({ $and: [true, 'yes'] }, ctx)).toBe(false);
	});

	it('does not read inherited properties', () => {
		expect(evaluate({ $slot: 'constructor' }, ctx)).toBeUndefined();
		expect(evaluate({ $data: '__proto__' }, ctx)).toBeUndefined();
	});
});

describe('hashSpec', () => {
	it('ignores line endings and trailing whitespace', async () => {
		expect(await hashSpec('a  \r\nb\n\n')).toBe(await hashSpec('a\nb'));
		expect(await hashSpec('a\nb')).not.toBe(await hashSpec('a\nc'));
	});

describe('names every object has', () => {
	it('are not slots, events, capabilities, triggers or scopes of a surface', async () => {
		const b = await build();
		b.mount.slot = 'constructor';
		expect((await validateBuild(b, surface, { format })).diagnostics.map((d) => d.code)).toContain('build-unknown-slot');
		const mounted = validateSpec(specSource.replace('mount: { slot: page }', 'mount: { slot: constructor }'), { surface });
		expect(mounted.diagnostics.map((d) => d.code)).toContain('mount-unknown-slot');

		const capBuild = await build();
		capBuild.data.items = { call: 'constructor', input: {} };
		capBuild.refs = extractRefs(capBuild, surface, format);
		expect((await validateBuild(capBuild, surface, { format })).diagnostics.map((d) => d.code)).toContain('build-unknown-capability');

		const withTriggers: Surface = {
			...surface,
			triggers: { minInterval: 3600, maxPerRun: 10, capabilities: ['items.list', 'items.close'], events: {} },
		};
		const specWithConstructorTrigger = validateSpec(
			specSource.replace('permissions: [items:read, items:write]', 'permissions: [items:read, items:write]\ntriggers:\n  constructor:\n    schedule: { every: 1d }\n    permissions: [items:write]'),
		).spec!;
		const missingTrigger = await build();
		missingTrigger.surface.hash = await hashSurface(withTriggers);
		expect(
			(await validateBuild(missingTrigger, withTriggers, { format, spec: { spec: specWithConstructorTrigger, hash: await hashSpec(specSource) } })).diagnostics.map(
				(d) => d.code,
			),
		).toContain('build-trigger-missing');

		const undeclaredTrigger = await build();
		undeclaredTrigger.surface.hash = await hashSurface(withTriggers);
		undeclaredTrigger.triggers = {
			constructor: { schedule: { every: '1d' }, targets: { call: 'items.list' }, call: 'constructor' },
		};
		undeclaredTrigger.refs = extractRefs(undeclaredTrigger, withTriggers, format);
		const triggerCodes = (await validateBuild(undeclaredTrigger, withTriggers, { format, spec: { spec, hash: await hashSpec(specSource) } })).diagnostics.map(
			(d) => d.code,
		);
		expect(triggerCodes).toContain('build-trigger-undeclared');
		expect(triggerCodes).toContain('build-unknown-capability');
	});

	it('does not matter in which order the refs are written', async () => {
		const b = await build();
		b.refs = Object.fromEntries(Object.entries(b.refs).reverse()) as typeof b.refs;
		expect((await validateBuild(b, surface, { format })).diagnostics.map((d) => d.code)).not.toContain('build-refs-mismatch');
	});

	it('validates build.mount options against the slot options schema', async () => {
		const restricted: Surface = {
			...surface,
			slots: {
				page: {
					...surface.slots.page!,
					options: {
						type: 'object',
						additionalProperties: false,
						properties: {
							title: { type: 'string', maxLength: 20 },
						},
					},
				},
			},
		};
		restricted.hash = await hashSurface(restricted);

		const okBuild = await build();
		okBuild.surface.hash = restricted.hash;
		okBuild.mount = { slot: 'page', title: 'Short title' };
		expect((await validateBuild(okBuild, restricted, { format })).diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

		const tooLong = await build();
		tooLong.surface.hash = restricted.hash;
		tooLong.mount = { slot: 'page', title: 'x'.repeat(21) };
		expect((await validateBuild(tooLong, restricted, { format })).diagnostics.map((d) => d.code)).toContain('build-mount-invalid-options');

		const wrongType = await build();
		wrongType.surface.hash = restricted.hash;
		wrongType.mount = { slot: 'page', title: { spoof: true } };
		expect((await validateBuild(wrongType, restricted, { format })).diagnostics.map((d) => d.code)).toContain('build-mount-invalid-options');
	});
});
});
