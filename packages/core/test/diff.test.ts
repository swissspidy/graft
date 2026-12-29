import { describe, expect, it } from 'vitest';
import {
	diffSnapshots,
	diffVerifications,
	extractRefs,
	formatCanaryReport,
	formatUpgradeDrift,
	hashSpec,
	runCanary,
	upgradeBuild,
	verifyBuild,
	type Build,
	type Snapshot,
	type Surface,
} from '../src/index.ts';
import { createCan, fakeSandbox, format, pageBuild, spec, specSource, surface } from './fixtures/acme.ts';

const specHash = await hashSpec(specSource);
const grant = ['items:read', 'items:write'];

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
	return {
		texts: ['Open items'],
		tables: [
			{
				columns: ['Title', 'Status'],
				rows: [
					{
						label: 'Open A',
						record: { title: 'Open A', status: 'open' },
						cells: { Title: { text: 'Open A' }, Status: { text: 'open', tone: 'neutral' } },
						actions: [{ id: 'close', label: 'Close', available: true }],
					},
				],
			},
		],
		actions: [],
		inputs: [],
		...overrides,
	};
}

describe('diffSnapshots', () => {
	it('returns no changes for identical snapshots', () => {
		expect(diffSnapshots([snapshot()], [snapshot()])).toEqual([]);
	});

	it('detects column, row, cell, action, input, text, and instance-count drift', () => {
		const before = snapshot({
			inputs: [{ group: 'filter', id: 'q', label: 'Search', value: '' }],
		});
		const after = snapshot({
			texts: ['Open items', 'Beta banner'],
			tables: [
				{
					columns: ['Title', 'Owner'],
					rows: [
						{
							label: 'Open A',
							record: { title: 'Open A', status: 'open' },
							cells: { Title: { text: 'Open A' }, Status: { text: 'pending', tone: 'warning' } },
							actions: [{ id: 'archive', label: 'Archive', available: true }],
						},
						{
							label: 'Open B',
							record: { title: 'Open B', status: 'open' },
							actions: [],
						},
					],
				},
			],
			inputs: [{ group: 'filter', id: 'q', label: 'Search', value: 'draft' }],
		});

		const changes = diffSnapshots([before], [after]);
		const kinds = changes.map((c) => c.kind);
		expect(kinds).toEqual([
			'columns-changed',
			'rows-changed',
			'cells-changed',
			'actions-changed',
			'inputs-changed',
			'texts-changed',
		]);

		const instanceDiff = diffSnapshots([before], [before, before]);
		expect(instanceDiff[0]?.kind).toBe('instance-count-changed');
	});

	it('matches duplicate-label rows without reporting false drift on unchanged snapshots', () => {
		const duplicateRows = snapshot({
			tables: [
				{
					columns: ['Title', 'Status'],
					rows: [
						{
							label: 'Same title',
							record: { id: 1, title: 'Same title', status: 'open' },
							cells: { Title: { text: 'Same title' }, Status: { text: 'open' } },
							actions: [],
						},
						{
							label: 'Same title',
							record: { id: 2, title: 'Same title', status: 'done' },
							cells: { Title: { text: 'Same title' }, Status: { text: 'done' } },
							actions: [],
						},
					],
				},
			],
		});

		expect(diffSnapshots([duplicateRows], [structuredClone(duplicateRows)])).toEqual([]);

		const mutated = structuredClone(duplicateRows);
		mutated.tables[0]!.rows[1]!.cells!.Status = { text: 'archived' };
		const changes = diffSnapshots([duplicateRows], [mutated]);
		expect(changes).toHaveLength(1);
		expect(changes[0]?.kind).toBe('cells-changed');
		expect(changes[0]?.detail).toContain('"done" -> "archived"');
	});

	it('detects when an available action moves from one row to another', () => {
		const rowAFirst = snapshot({
			tables: [
				{
					columns: ['Title'],
					rows: [
						{ label: 'Row A', record: { title: 'Row A' }, actions: [{ id: 'close', label: 'Close', available: true }] },
						{ label: 'Row B', record: { title: 'Row B' }, actions: [] },
					],
				},
			],
		});
		const rowBFirst = snapshot({
			tables: [
				{
					columns: ['Title'],
					rows: [
						{ label: 'Row A', record: { title: 'Row A' }, actions: [] },
						{ label: 'Row B', record: { title: 'Row B' }, actions: [{ id: 'close', label: 'Close', available: true }] },
					],
				},
			],
		});

		const changes = diffSnapshots([rowAFirst], [rowBFirst]);
		expect(changes).toHaveLength(1);
		expect(changes[0]?.kind).toBe('actions-changed');
		expect(changes[0]?.detail).toContain('Row A');
		expect(changes[0]?.detail).toContain('Row B');
	});
});

describe('verifyBuild captureSnapshots and differential upgrade oracle', () => {
	it('omits snapshots by default and captures them when captureSnapshots is true', async () => {
		const build = await pageBuild();
		const plain = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, grant, format });
		expect(plain.passed).toBe(true);
		expect(plain.results.every((r) => r.snapshots === undefined)).toBe(true);

		const captured = await verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, grant, format, captureSnapshots: true });
		expect(captured.passed).toBe(true);
		expect(captured.results.every((r) => Array.isArray(r.snapshots) && r.snapshots.length > 0)).toBe(true);

		const sameDrift = diffVerifications(captured, captured);
		expect(sameDrift.compared).toBe(captured.results.length);
		expect(sameDrift.hasDrift).toBe(false);
		expect(formatUpgradeDrift(sameDrift)).toContain('No snapshot drift');
	});

	it('surfaces semantic drift in upgradeBuild and runCanary when a regenerated build passes checks with different UI text', async () => {
		const incumbent = await pageBuild();
		const baseline = await verifyBuild({
			build: incumbent,
			spec,
			surface,
			sandbox: fakeSandbox(),
			createCan,
			grant,
			format,
			captureSnapshots: true,
		});

		// Force regeneration by breaking the items.list input schema on v2.0.
		const to: Surface = structuredClone(surface);
		to.hostVersion = '2.0';
		to.capabilities['items.list']!.input = { type: 'object', properties: { state: { type: 'string' } } };

		// Regenerated build still passes every frozen check, but adds an unasserted header text.
		const regenerated: Build = structuredClone(incumbent);
		regenerated.data.open = { call: 'items.list', input: { state: 'open' } };
		const components = regenerated.ui.components as Array<Record<string, unknown>>;
		components.push({ id: 'extra_heading', component: 'Text', text: 'Updated queue heading' });
		const root = components.find((c) => c.id === 'root') as { children?: string[] };
		root.children = ['extra_heading', ...(root.children ?? [])];
		regenerated.refs = extractRefs(regenerated, to, format);

		const sandboxV2 = () => {
			const base = fakeSandbox();
			return {
				...base,
				call: (viewer: string, capability: string, input: unknown) => {
					if (capability === 'items.list' && input && typeof input === 'object' && 'state' in input) {
						return base.call(viewer, capability, { status: (input as { state: unknown }).state });
					}
					return base.call(viewer, capability, input);
				},
			};
		};

		const upgraded = await upgradeBuild({
			build: incumbent,
			spec,
			specHash,
			grant,
			from: surface,
			to,
			format,
			baseline,
			verify: (candidate, g) =>
				verifyBuild({ build: candidate, spec, surface: to, sandbox: sandboxV2(), createCan, grant: g, format, captureSnapshots: true }),
			regenerate: async () => regenerated,
		});

		expect(upgraded.outcome).toBe('regenerated');
		expect(upgraded.drift?.hasDrift).toBe(true);
		expect(upgraded.drift?.compared).toBe(incumbent.checks.length);
		expect(upgraded.drift?.summary.some((line) => line.includes('Updated queue heading'))).toBe(true);
		expect(formatUpgradeDrift(upgraded.drift!)).toContain('Detected snapshot drift');

		const report = await runCanary({
			corpus: [{ tenant: 'acme-news', source: specSource, build: incumbent, grant }],
			from: surface,
			to,
			format,
			baselineVerify: (candidate, s, g) =>
				verifyBuild({ build: candidate, spec: s, surface, sandbox: fakeSandbox(), createCan, grant: g, format, captureSnapshots: true }),
			verify: (candidate, s, g) =>
				verifyBuild({ build: candidate, spec: s, surface: to, sandbox: sandboxV2(), createCan, grant: g, format, captureSnapshots: true }),
			regenerate: async () => regenerated,
		});

		expect(report.entries[0]?.drift?.hasDrift).toBe(true);
		expect(formatCanaryReport(report)).toContain('snapshot drift in');
	});
});

describe('diffInvocations and bridge invocation capture', () => {
	it('detects return payload, refusal code, status, and count drift across bridge invocations', async () => {
		const { diffInvocations } = await import('../src/index.ts');
		const base = [{ step: 1, method: 'presence', returned: { state: 'active', tabBucket: '1-3' } }];
		expect(diffInvocations(base, structuredClone(base))).toEqual([]);

		const payloadChanged = diffInvocations(base, [
			{ step: 1, method: 'presence', returned: { state: 'idle', tabBucket: '4-9' } },
		]);
		expect(payloadChanged).toHaveLength(1);
		expect(payloadChanged[0]?.kind).toBe('invocations-changed');
		expect(payloadChanged[0]?.detail).toContain('return payload changed');

		const statusChanged = diffInvocations(base, [
			{ step: 1, method: 'presence', refused: { code: 'graft_user_activation_required', message: 'User activation required.' } },
		]);
		expect(statusChanged[0]?.kind).toBe('invocations-changed');
		expect(statusChanged[0]?.detail).toContain('was refused (graft_user_activation_required)');

		const codeChanged = diffInvocations(
			[{ step: 1, method: 'classify', refused: { code: 'graft_user_activation_required', message: 'Activation needed.' } }],
			[{ step: 1, method: 'classify', refused: { code: 'graft_rate_limited', message: 'Rate limited.' } }],
		);
		expect(codeChanged[0]?.detail).toContain('"graft_user_activation_required" to "graft_rate_limited"');

		const countChanged = diffInvocations(base, []);
		expect(countChanged[0]?.detail).toContain('0 bridge call(s) instead of 1');
	});

	it('captures bridge invocations when captureSnapshots is true and detects drift in diffVerifications', async () => {
		const { BRIDGE_CATALOG_ID, BRIDGE_PROTOCOL, bridgeFormat, hashSurface, validateSpec } = await import('../src/index.ts');
		const bridgeSurface: Surface = {
			...surface,
			slots: {
				...surface.slots,
				'page-bridge': { kind: 'owned', title: 'Page bridge' },
			},
		};
		bridgeSurface.hash = await hashSurface(bridgeSurface);
		const bridgeSpecSource = `---
graft: 1
id: items-bridge
host: acme
mount:
  slot: page-bridge
  title: Items bridge
  namespace: itemsBridge
permissions:
  - items:read
---

# Items bridge

Exposes open item counts.

## Acceptance criteria

- Returns item count {#count-check}
`;
		const parsedSpec = validateSpec(bridgeSpecSource, { surface: bridgeSurface });
		expect(parsedSpec.ok).toBe(true);
		const bridgeSpecHash = await hashSpec(bridgeSpecSource);

		const makeBridgeBuild = (bucketLabels: string[]): Build => {
			const build: Build = {
				graft: 1,
				spec: { id: 'items-bridge', hash: bridgeSpecHash },
				surface: { host: bridgeSurface.host, hostVersion: bridgeSurface.hostVersion, hash: bridgeSurface.hash! },
				mount: { slot: 'page-bridge', title: 'Items bridge', namespace: 'itemsBridge' },
				ui: {
					protocol: BRIDGE_PROTOCOL,
					catalogId: BRIDGE_CATALOG_ID,
					methods: {
						summary: {
							description: 'Summarizes open items.',
							input: { type: 'object', properties: {}, additionalProperties: false },
							output: {
								type: 'object',
								properties: {
									count: { type: 'integer' },
									bucket: { type: 'string' },
								},
								required: ['count', 'bucket'],
								additionalProperties: false,
							},
							calls: [{ as: 'items', call: 'items.list', input: { status: 'open' } }],
							return: {
								count: { $count: { $call: 'items.items' } },
								bucket: { $bucket: [{ $count: { $call: 'items.items' } }, [1, 5], bucketLabels] },
							},
						},
					},
				},
				events: {},
				data: {},
				checks: [
					{
						criterion: 'count-check',
						fixtures: {
							users: [{ as: 'm', role: 'manager' }],
							items: [{ title: 'A', status: 'open' }, { title: 'B', status: 'open' }],
						},
						view_as: 'm',
						steps: [{ invoke: 'summary', input: {} }],
						expect: [{ returnedMatches: { count: 2 } }],
					},
				],
				refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'test', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, bridgeSurface, bridgeFormat);
			return build;
		};

		const bridgeSandbox = () => {
			const base = fakeSandbox();
			return {
				...base,
				slotInstances: (user: string, slot: string) =>
					slot === 'page-bridge' ? Promise.resolve([{}]) : base.slotInstances(user, slot),
			};
		};

		const beforeBuild = makeBridgeBuild(['none', 'few', 'many']);
		const afterBuild = makeBridgeBuild(['zero', 'small', 'large']);

		const plain = await verifyBuild({
			build: beforeBuild,
			spec: parsedSpec.spec!,
			surface: bridgeSurface,
			sandbox: bridgeSandbox(),
			createCan,
			grant: ['items:read'],
			format: bridgeFormat,
		});
		expect(plain.results[0]?.failures).toEqual([]);
		expect(plain.passed).toBe(true);
		expect(plain.results[0]?.invocations).toBeUndefined();

		const before = await verifyBuild({
			build: beforeBuild,
			spec: parsedSpec.spec!,
			surface: bridgeSurface,
			sandbox: bridgeSandbox(),
			createCan,
			grant: ['items:read'],
			format: bridgeFormat,
			captureSnapshots: true,
		});
		const after = await verifyBuild({
			build: afterBuild,
			spec: parsedSpec.spec!,
			surface: bridgeSurface,
			sandbox: bridgeSandbox(),
			createCan,
			grant: ['items:read'],
			format: bridgeFormat,
			captureSnapshots: true,
		});
		expect(before.passed).toBe(true);
		expect(after.passed).toBe(true);
		expect(before.results[0]?.invocations).toEqual([{ step: 1, method: 'summary', returned: { count: 2, bucket: 'few' } }]);
		expect(after.results[0]?.invocations).toEqual([{ step: 1, method: 'summary', returned: { count: 2, bucket: 'small' } }]);

		expect(diffVerifications(before, before).hasDrift).toBe(false);
		const drift = diffVerifications(before, after);
		expect(drift.hasDrift).toBe(true);
		expect(drift.checks[0]?.changes[0]?.kind).toBe('invocations-changed');
		expect(drift.summary[0]).toContain('summary');
	});
});
