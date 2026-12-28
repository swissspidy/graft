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
