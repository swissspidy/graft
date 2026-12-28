import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	extractRefs,
	hashSpec,
	hashSurface,
	upgradeBuild,
	validateSpec,
	type Build,
	type Surface,
} from '@swissspidy/graft-core';
import { PROTOCOL } from '@swissspidy/graft-a2ui';
import { browserA2UIFormat } from '../src/host/a2ui.ts';
import { createContractSandbox, verifyInContractSandbox } from '../src/host/contract-sandbox.ts';
import { appSurface, type AppDescription } from '../src/host/surface.ts';

const ORIGIN = 'https://issuedesk.example';

const ISSUE_SCHEMA = {
	type: 'object',
	properties: {
		id: { type: 'string' },
		board: { type: 'string' },
		title: { type: 'string' },
		priority: { type: 'string', enum: ['high', 'normal', 'low'] },
		status: { type: 'string', enum: ['open', 'closed'] },
	},
	required: ['id', 'board', 'title', 'priority', 'status'],
	additionalProperties: false,
};

async function makeSurface(version: 1 | 2, previous?: string): Promise<Surface> {
	const slotId = version === 1 ? 'board.sidebar' : 'board.panel';
	const closeCap = version === 1 ? 'issues.close' : 'issues.resolve';
	const desc: AppDescription = {
		id: 'issuedesk',
		title: 'IssueDesk',
		origins: [`${ORIGIN}/*`],
		roles: ['viewer', 'maintainer'],
		viewer: { binding: { method: 'GET', path: '/api/me' }, role: '/role' },
		slots: {
			[slotId]: {
				kind: 'extension',
				title: version === 1 ? 'Board sidebar' : 'Board panel',
				provides: {
					type: 'object',
					properties: { board: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
				},
				at: {
					pages: ['/boards/:board'],
					selectors: [version === 1 ? '[data-testid="board-sidebar"]' : '[data-testid="board-panel"]'],
					insert: 'append',
				},
			},
		},
		capabilities: {
			'issues.list': {
				kind: 'read',
				input: {
					type: 'object',
					properties: { board: { type: 'string' }, status: { type: 'string' } },
					additionalProperties: false,
				},
				output: {
					type: 'object',
					properties: { issues: { type: 'array', items: ISSUE_SCHEMA } },
					required: ['issues'],
					additionalProperties: false,
				},
				scopes: ['issues:read'],
				binding: { method: 'GET', path: '/api/issues', query: ['board', 'status'] },
			},
			[closeCap]: {
				kind: 'write',
				input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
				output: ISSUE_SCHEMA,
				scopes: ['issues:write'],
				binding: {
					method: 'POST',
					path: version === 1 ? '/api/issues/{id}/close' : '/api/issues/{id}/resolve',
					headers: { 'X-Csrf': '1' },
				},
			},
		},
		scopes: {
			'issues:read': { title: 'Read issues', host: ['viewer', 'maintainer'] },
			'issues:write': { title: 'Close issues', host: ['maintainer'] },
		},
	};
	const raw = appSurface(desc);
	const surf: Surface = {
		...raw,
		hostVersion: version === 1 ? '1.0' : '2.0',
		...(previous ? { previous } : {}),
		...(version === 2
			? {
					migrations: [
						{ op: 'rename' as const, kind: 'slot' as const, from: 'board.sidebar', to: 'board.panel' },
						{ op: 'rename' as const, kind: 'capability' as const, from: 'issues.close', to: 'issues.resolve' },
					],
				}
			: {}),
	};
	return { ...surf, hash: await hashSurface(surf) };
}

const SPEC = `---
graft: 1
id: triage
host: browser
mount:
  slot: board.sidebar
  title: Triage
permissions:
  - issues:read
  - issues:write
audience:
  - viewer
  - maintainer
---

# Triage

Lists open issues and lets maintainers close them.

## Acceptance criteria

- Shows open issues {#list}
- Maintainer can close an issue {#close}
- Viewer does not see Close {#viewer}
`;

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('ContractSandbox zero-network verification and v1 -> v2 migration survival', () => {
	it('verifies structured contract fixtures with zero network calls, projects outputs, and enforces role scopes', async () => {
		const fetchSpy = vi.fn(() => {
			throw new Error('ContractSandbox MUST NEVER invoke fetch');
		});
		vi.stubGlobal('fetch', fetchSpy);

		const surface = await makeSurface(1);
		const sandbox = createContractSandbox();
		await sandbox.prepare!(surface);
		await sandbox.seed({
			users: [
				{ as: 'alice', role: 'maintainer' },
				{ as: 'bob', role: 'viewer' },
			],
			slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
			responses: {
				'issues.list': {
					issues: [{ id: 'i1', board: 'core', title: 'Bug 1', priority: 'high', status: 'open', secret_extra: 'drop-me' }],
				},
				'issues.close': {
					output: { id: 'i1', board: 'core', title: 'Bug 1', priority: 'high', status: 'closed' },
					updates: { 'issues.list': { issues: [] } },
				},
			},
		});

		// Output projection strips undeclared fields.
		const listed = (await sandbox.call('alice', 'issues.list', { board: 'core', status: 'open' })) as { issues: Array<Record<string, unknown>> };
		expect(listed.issues).toHaveLength(1);
		expect(listed.issues[0]).not.toHaveProperty('secret_extra');

		// Viewer cannot call write capability -> host_forbidden.
		await expect(sandbox.call('bob', 'issues.close', { id: 'i1' })).rejects.toMatchObject({ code: 'host_forbidden' });

		// Path traversal input is caught by buildRequest dry-run.
		await expect(sandbox.call('alice', 'issues.close', { id: '..' })).rejects.toMatchObject({ code: 'graft_invalid_input' });

		// Maintainer write succeeds and updates subsequent read response.
		await sandbox.call('alice', 'issues.close', { id: 'i1' });
		expect(await sandbox.call('alice', 'issues.list', { board: 'core', status: 'open' })).toEqual({ issues: [] });

		// Assertions: called, not_called, mutations.
		expect(await sandbox.assert('called', { capability: 'issues.close', input: { id: 'i1' } })).toMatchObject({ ok: true });
		expect(await sandbox.assert('not_called', { capability: 'issues.close', user: 'bob' })).toMatchObject({ ok: true });
		expect(await sandbox.assert('mutations', [{ capability: 'issues.close', input: { id: 'i1' } }])).toMatchObject({ ok: true });
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('throws graft_drift when a fixture response violates the capability output schema', async () => {
		const surface = await makeSurface(1);
		const sandbox = createContractSandbox();
		await sandbox.prepare!(surface);
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			responses: { 'issues.list': { wrongKey: 123 } },
		});
		await expect(sandbox.call('alice', 'issues.list', { board: 'core' })).rejects.toMatchObject({ code: 'graft_drift' });
	});

	it('strips undefined input properties before schema validation and unions scopes across multi-role users', async () => {
		const surface = await makeSurface(1);
		const sandbox = createContractSandbox();
		await sandbox.prepare!(surface);
		await sandbox.seed({
			users: [{ as: 'combo', roles: ['viewer', 'maintainer'] }],
			issues: [{ id: 'i1', board: 'core', title: 'Landing bug', priority: 'high', status: 'open' }],
		});

		expect(await sandbox.scopes('combo', ['issues:read', 'issues:write'])).toEqual({
			'issues:read': true,
			'issues:write': true,
		});
		const listed = (await sandbox.call('combo', 'issues.list', { board: undefined, status: 'open' })) as { issues: Array<{ title: string }> };
		expect(listed.issues.map((i) => i.title)).toEqual(['Landing bug']);
		await expect(sandbox.call('combo', 'issues.close', { id: 'i1' })).resolves.toMatchObject({ id: 'i1', status: 'closed' });
	});

	it('verifies a full A2UI build offline and migrates v1 -> v2 with unchanged frozen checks via upgradeBuild()', async () => {
		const fetchSpy = vi.fn(() => {
			throw new Error('Zero network during verification and upgrade');
		});
		vi.stubGlobal('fetch', fetchSpy);

		const v1 = await makeSurface(1);
		const v2 = await makeSurface(2, v1.hash);
		const specHash = await hashSpec(SPEC);
		const spec = validateSpec(SPEC, { surface: v1 }).spec!;

		const buildV1: Build = {
			graft: 1,
			spec: { id: spec.manifest.id, hash: specHash },
			surface: { host: 'browser', hostVersion: '1.0', hash: v1.hash! },
			mount: { slot: 'board.sidebar', title: 'Triage' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: { close: { call: 'issues.close', input: { id: { $context: 'id' } }, then: ['remove-row:open'] } },
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{
						id: 'table',
						component: 'Table',
						rows: { '@path': '/open/issues' },
						empty: 'No open issues.',
						fields: [{ id: 'title', label: 'Issue', primary: true }],
						rowActions: [
							{
								id: 'close',
								label: 'Close',
								variant: 'primary',
								visible: { '@call': 'can', args: { scope: 'issues:write' } },
								action: { event: { name: 'close', context: { id: { '@path': 'id' } } } },
							},
						],
					},
				],
			},
			checks: [
				{
					criterion: 'list',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'i1', board: 'core', title: 'Fix login', priority: 'high', status: 'open' }],
					},
					view_as: 'alice',
					expect: [{ rows: ['Fix login'] }],
				},
				{
					criterion: 'close',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'i1', board: 'core', title: 'Fix login', priority: 'high', status: 'open' }],
					},
					view_as: 'alice',
					steps: [{ action: 'close', row: { title: 'Fix login' } }],
					expect: [
						{ rows: [] },
						{ issue: { title: 'Fix login', status: 'closed' } },
						{ called: { capability: 'issues.close', input: { id: 'i1' } } },
					],
				},
				{
					criterion: 'viewer',
					fixtures: {
						users: [{ as: 'bob', role: 'viewer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'i1', board: 'core', title: 'Fix login', priority: 'high', status: 'open' }],
					},
					view_as: 'bob',
					expect: [{ rows: ['Fix login'] }, { action: 'close', available: false }],
				},
			],
			refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		buildV1.refs = extractRefs(buildV1, v1, browserA2UIFormat);

		const [verifiedV1] = await verifyInContractSandbox([{ build: buildV1, spec, surface: v1 }]);
		expect(verifiedV1?.passed).toBe(true);

		// Upgrade v1 -> v2 using core's upgradeBuild + ContractSandbox (zero AI, zero network, frozen checks unchanged).
		const upgraded = await upgradeBuild({
			build: buildV1,
			spec,
			specHash,
			grant: ['issues:read', 'issues:write'],
			from: v1,
			to: v2,
			format: browserA2UIFormat,
			verify: async (candidate, grant) => {
				const [v] = await verifyInContractSandbox([{ build: candidate, spec, surface: v2 }], { grant });
				return v!;
			},
		});

		expect(upgraded.outcome).toBe('migrated');
		expect(upgraded.build?.mount.slot).toBe('board.panel');
		expect(upgraded.build?.events.close?.call).toBe('issues.resolve');
		expect(upgraded.build?.checks).toEqual(buildV1.checks);
		expect(upgraded.verification?.passed).toBe(true);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
