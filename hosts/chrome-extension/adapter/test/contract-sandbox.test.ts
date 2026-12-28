import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	extractRefs,
	FixtureError,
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

	it('strips undefined input properties before schema validation and rejects multi-role browser fixtures (Finding 12)', async () => {
		const surface = await makeSurface(1);
		const sandbox = createContractSandbox();
		await sandbox.prepare!(surface);

		// Multi-role users are rejected so fixtures cannot union scopes across roles unavailable to single-role live viewerRole().
		await expect(
			sandbox.seed({
				users: [{ as: 'combo', roles: ['viewer', 'maintainer'] }],
			}),
		).rejects.toBeInstanceOf(FixtureError);

		await expect(
			sandbox.seed({
				users: [{ as: 'both', role: 'viewer', roles: ['maintainer'] }],
			}),
		).rejects.toBeInstanceOf(FixtureError);

		// Single-role user still strips undefined input properties before schema validation.
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			issues: [{ id: 'i1', board: 'core', title: 'Landing bug', priority: 'high', status: 'open' }],
		});
		expect(await sandbox.scopes('alice', ['issues:read', 'issues:write'])).toEqual({
			'issues:read': true,
			'issues:write': true,
		});
		const listed = (await sandbox.call('alice', 'issues.list', { board: undefined, status: 'open' })) as { issues: Array<{ title: string }> };
		expect(listed.issues.map((i) => i.title)).toEqual(['Landing bug']);
		await expect(sandbox.call('alice', 'issues.close', { id: 'i1' })).resolves.toMatchObject({ id: 'i1', status: 'closed' });
	});

	it('distinguishes schema-valid raw { output } and { error } bodies from fixture envelopes (Finding 13)', async () => {
		const base = await makeSurface(1);
		const surface: Surface = {
			...base,
			capabilities: {
				...base.capabilities,
				'status.output': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: {
						type: 'object',
						properties: { output: { type: 'string' } },
						required: ['output'],
						additionalProperties: false,
					},
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/status-output' },
				},
				'status.error': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: {
						type: 'object',
						properties: { error: { type: 'string' } },
						required: ['error'],
						additionalProperties: false,
					},
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/status-error' },
				},
				'status.fail': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: {
						type: 'object',
						properties: { error: { type: 'string' } },
						required: ['error'],
						additionalProperties: false,
					},
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/status-fail' },
				},
				'status.wrapped': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: {
						type: 'object',
						properties: { output: { type: 'string' } },
						required: ['output'],
						additionalProperties: false,
					},
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/status-wrapped' },
				},
			},
		};
		const sandbox = createContractSandbox();
		await sandbox.prepare!(surface);
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			responses: {
				'status.output': { output: 'ready' },
				'status.error': { error: 'ready' },
				'status.fail': { error: { code: 'host_error', message: 'simulated failure' } },
				'status.wrapped': { output: { output: 'wrapped-ready' } },
			},
		});

		expect(await sandbox.call('alice', 'status.output', {})).toEqual({ output: 'ready' });
		expect(await sandbox.call('alice', 'status.error', {})).toEqual({ error: 'ready' });
		expect(await sandbox.call('alice', 'status.wrapped', {})).toEqual({ output: 'wrapped-ready' });
		await expect(sandbox.call('alice', 'status.fail', {})).rejects.toMatchObject({ code: 'host_error', message: 'simulated failure' });
	});

	it('preserves optional object output properties and free-form additionalProperties raw bodies while unwrapping envelopes (Defect F)', async () => {
		const base = await makeSurface(1);
		const optionalOutputObjSchema = {
			type: 'object',
			properties: {
				output: {
					type: 'object',
					properties: { status: { type: 'string' } },
					required: ['status'],
				},
			},
			additionalProperties: false,
		};
		const optionalOutputOpenSchema = {
			type: 'object',
			properties: {
				output: {
					type: 'object',
					properties: { status: { type: 'string' } },
				},
			},
		};
		const stringMapSchema = {
			type: 'object',
			additionalProperties: { type: 'string' },
		};
		const normalOptionalSchema = {
			type: 'object',
			properties: { ok: { type: 'boolean' } },
		};

		const surface: Surface = {
			...base,
			capabilities: {
				...base.capabilities,
				'raw.optObj': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: optionalOutputObjSchema,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/raw-opt-obj' },
				},
				'raw.optObjWrapped': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: optionalOutputObjSchema,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/raw-opt-obj-wrapped' },
				},
				'raw.optObjOpenSeq': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: optionalOutputOpenSchema,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/raw-opt-obj-open-seq' },
				},
				'raw.mapOutput': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: stringMapSchema,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/raw-map-output' },
				},
				'raw.mapError': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: stringMapSchema,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/raw-map-error' },
				},
				'raw.mapEnvelope': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: stringMapSchema,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/raw-map-envelope' },
				},
				'raw.mapErrEnvelope': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: stringMapSchema,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/raw-map-err-envelope' },
				},
				'normal.optOk': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: normalOptionalSchema,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/normal-opt-ok' },
				},
				'normal.optBadEnvelope': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: normalOptionalSchema,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/normal-opt-bad' },
				},
			},
		};
		const sandbox = createContractSandbox();
		await sandbox.prepare!(surface);
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			responses: {
				'raw.optObj': { output: { status: 'ready' } },
				'raw.optObjWrapped': { output: { output: { status: 'ready' } } },
				'raw.optObjOpenSeq': {
					sequence: [
						{ output: { status: 'step1' } },
						{ output: { output: { status: 'step2' } } },
					],
				},
				'raw.mapOutput': { output: 'ready' },
				'raw.mapError': { error: 'ready' },
				'raw.mapEnvelope': { output: { a: '1' } },
				'raw.mapErrEnvelope': { error: { code: 'host_error', message: 'map failed' } },
				'normal.optOk': { output: { ok: true } },
				'normal.optBadEnvelope': { output: 'not-an-object' },
			},
		});

		// Bug 13A: raw optional object `output` is preserved (NOT stripped to `{}`), while explicit envelope unwraps cleanly.
		expect(await sandbox.call('alice', 'raw.optObj', {})).toEqual({ output: { status: 'ready' } });
		expect(await sandbox.call('alice', 'raw.optObjWrapped', {})).toEqual({ output: { status: 'ready' } });
		expect(await sandbox.call('alice', 'raw.optObjOpenSeq', {})).toEqual({ output: { status: 'step1' } });
		expect(await sandbox.call('alice', 'raw.optObjOpenSeq', {})).toEqual({ output: { status: 'step2' } });

		// Bug 13B: `additionalProperties: { type: 'string' }` treats raw `{ output: 'ready' }` / `{ error: 'ready' }` as raw bodies,
		// while `{ output: { a: '1' } }` and `{ error: { code, message } }` unwrap as envelopes.
		expect(await sandbox.call('alice', 'raw.mapOutput', {})).toEqual({ output: 'ready' });
		expect(await sandbox.call('alice', 'raw.mapError', {})).toEqual({ error: 'ready' });
		expect(await sandbox.call('alice', 'raw.mapEnvelope', {})).toEqual({ a: '1' });
		await expect(sandbox.call('alice', 'raw.mapErrEnvelope', {})).rejects.toMatchObject({ code: 'host_error', message: 'map failed' });

		// Normal optional-property schemas (not declaring `output`) still unwrap `{ output: { ok: true } }` as an envelope
		// and reject invalid unwrapped payloads with graft_drift.
		expect(await sandbox.call('alice', 'normal.optOk', {})).toEqual({ ok: true });
		await expect(sandbox.call('alice', 'normal.optBadEnvelope', {})).rejects.toMatchObject({ code: 'graft_drift' });
	});

	it('maintains projection parity, avoids uncaught crashes on output-less envelopes, and handles edge-case raw bodies (Defect F bugs F-1, F-2, F-3)', async () => {
		const base = await makeSurface(1);
		const optObjStrictSchema = {
			type: 'object',
			properties: {
				output: {
					type: 'object',
					properties: { status: { type: 'string' } },
					required: ['status'],
					additionalProperties: false,
				},
			},
			additionalProperties: false,
		};
		const reqObjStrictSchema = {
			...optObjStrictSchema,
			required: ['output'],
		};
		const reqErrStrictSchema = {
			type: 'object',
			properties: {
				error: {
					type: 'object',
					properties: { code: { type: 'string' } },
					required: ['code'],
					additionalProperties: false,
				},
			},
			required: ['error'],
			additionalProperties: false,
		};
		const optStrOutputSchema = {
			type: 'object',
			properties: { output: { type: 'string' } },
			additionalProperties: false,
		};
		const freeformSchema = { type: 'object' };
		const objectMapSchema = {
			type: 'object',
			additionalProperties: {
				type: 'object',
				properties: { a: { type: 'string' } },
				required: ['a'],
			},
		};
		const stringArrayMapSchema = {
			type: 'object',
			additionalProperties: { type: 'array', items: { type: 'string' } },
		};
		const patternNestedOutputSchema = {
			type: 'object',
			patternProperties: {
				'^out': {
					type: 'object',
					properties: { output: { type: ['object', 'string'] } },
				},
			},
		};

		const readCap = (path: string, output: Record<string, unknown>) => ({
			kind: 'read' as const,
			input: { type: 'object', additionalProperties: false },
			output,
			scopes: ['issues:read'],
			binding: { method: 'GET' as const, path },
		});

		const surface: Surface = {
			...base,
			capabilities: {
				...base.capabilities,
				// Bug F-1
				'f1.optDirect': readCap('/api/f1-opt-direct', optObjStrictSchema),
				'f1.optSeq': readCap('/api/f1-opt-seq', optObjStrictSchema),
				'f1.reqObj': readCap('/api/f1-req-obj', reqObjStrictSchema),
				'f1.reqErr': readCap('/api/f1-req-err', reqErrStrictSchema),
				'f1.reqErrMsg': readCap('/api/f1-req-err-msg', reqErrStrictSchema),
				// Bug F-2
				'f2.freeUpdates': readCap('/api/f2-free-updates', freeformSchema),
				'f2.freeAfter': readCap('/api/f2-free-after', freeformSchema),
				'f2.mapUpdates': readCap('/api/f2-map-updates', objectMapSchema),
				'f2.mapAfter': readCap('/api/f2-map-after', objectMapSchema),
				'f2.emptySeqFree': readCap('/api/f2-empty-seq-free', freeformSchema),
				'f2.emptySeqStrict': readCap('/api/f2-empty-seq-strict', reqObjStrictSchema),
				'f2.outputlessRule': readCap('/api/f2-outputless-rule', freeformSchema),
				'f2.envelopeUpdates': readCap('/api/f2-envelope-updates', freeformSchema),
				'f2.updatedTarget': readCap('/api/f2-updated-target', freeformSchema),
				// Bug F-3
				'f3.brokenOptStatus': readCap('/api/f3-broken-opt-status', optObjStrictSchema),
				'f3.brokenOptWrong': readCap('/api/f3-broken-opt-wrong', optObjStrictSchema),
				'f3.brokenOptStrObj': readCap('/api/f3-broken-opt-str-obj', optStrOutputSchema),
				'f3.brokenOptStrNum': readCap('/api/f3-broken-opt-str-num', optStrOutputSchema),
				'f3.explicitEmptyEnv': readCap('/api/f3-explicit-empty-env', optObjStrictSchema),
				'f3.seqRawMap': readCap('/api/f3-seq-raw-map', stringArrayMapSchema),
				'f3.seqEnvMap': readCap('/api/f3-seq-env-map', stringArrayMapSchema),
				'f3.patternNested': readCap('/api/f3-pattern-nested', patternNestedOutputSchema),
			},
		};

		const sandbox = createContractSandbox();
		await sandbox.prepare!(surface);
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			responses: {
				// Bug F-1: extra undeclared fields inside nested `output`/`error` with additionalProperties: false
				'f1.optDirect': { output: { status: 'ready', secret_extra: 'drop' } },
				'f1.optSeq': {
					sequence: [
						{ output: { status: 'step1', secret_extra: 'drop' } },
						{ output: { output: { status: 'step2', secret_extra: 'drop' } } },
					],
				},
				'f1.reqObj': { output: { status: 'ready', secret_extra: 'drop' } },
				'f1.reqErr': { error: { code: 'E1', secret_extra: 'drop' } },
				'f1.reqErrMsg': { error: { code: 'E1', message: 'drop' } },
				// Bug F-2: `{ updates }` / `{ after }` alone are raw bodies; empty sequence / output-less rule throw graft_drift
				'f2.freeUpdates': { updates: { a: 1 } },
				'f2.freeAfter': { after: { a: 1 } },
				'f2.mapUpdates': { updates: { a: '1' } },
				'f2.mapAfter': { after: { a: '1' } },
				'f2.emptySeqFree': { sequence: [] },
				'f2.emptySeqStrict': { sequence: [] },
				'f2.outputlessRule': { rules: [{ updates: { 'f2.updatedTarget': { ok: true } } }] },
				'f2.envelopeUpdates': { output: { a: 1 }, updates: { 'f2.updatedTarget': { updated: true } } },
				'f2.updatedTarget': { updated: false },
				// Bug F-3: broken raw optional output fails with graft_drift; array map raw `{ sequence }`; patternProperties nested output
				'f3.brokenOptStatus': { output: { status: 123 } },
				'f3.brokenOptWrong': { output: { wrong: 1 } },
				'f3.brokenOptStrObj': { output: { wrong: 1 } },
				'f3.brokenOptStrNum': { output: 123 },
				'f3.explicitEmptyEnv': { output: {} },
				'f3.seqRawMap': { sequence: ['a', 'b'] },
				'f3.seqEnvMap': { sequence: [{ k1: ['a'] }, { k2: ['b'] }] },
				'f3.patternNested': { output: { output: { a: 1 } } },
			},
		});

		// Bug F-1 assertions
		expect(await sandbox.call('alice', 'f1.optDirect', {})).toEqual({ output: { status: 'ready' } });
		expect(await sandbox.call('alice', 'f1.optSeq', {})).toEqual({ output: { status: 'step1' } });
		expect(await sandbox.call('alice', 'f1.optSeq', {})).toEqual({ output: { status: 'step2' } });
		expect(await sandbox.call('alice', 'f1.reqObj', {})).toEqual({ output: { status: 'ready' } });
		expect(await sandbox.call('alice', 'f1.reqErr', {})).toEqual({ error: { code: 'E1' } });
		expect(await sandbox.call('alice', 'f1.reqErrMsg', {})).toEqual({ error: { code: 'E1' } });

		// Bug F-2 assertions
		expect(await sandbox.call('alice', 'f2.freeUpdates', {})).toEqual({ updates: { a: 1 } });
		expect(await sandbox.call('alice', 'f2.freeAfter', {})).toEqual({ after: { a: 1 } });
		expect(await sandbox.call('alice', 'f2.mapUpdates', {})).toEqual({ updates: { a: '1' } });
		expect(await sandbox.call('alice', 'f2.mapAfter', {})).toEqual({ after: { a: '1' } });
		await expect(sandbox.call('alice', 'f2.emptySeqFree', {})).rejects.toMatchObject({ code: 'graft_drift' });
		await expect(sandbox.call('alice', 'f2.emptySeqStrict', {})).rejects.toMatchObject({ code: 'graft_drift' });
		await expect(sandbox.call('alice', 'f2.outputlessRule', {})).rejects.toMatchObject({ code: 'graft_drift' });
		expect(await sandbox.call('alice', 'f2.envelopeUpdates', {})).toEqual({ a: 1 });
		expect(await sandbox.call('alice', 'f2.updatedTarget', {})).toEqual({ updated: true });

		// Bug F-3 assertions
		await expect(sandbox.call('alice', 'f3.brokenOptStatus', {})).rejects.toMatchObject({ code: 'graft_drift' });
		await expect(sandbox.call('alice', 'f3.brokenOptWrong', {})).rejects.toMatchObject({ code: 'graft_drift' });
		await expect(sandbox.call('alice', 'f3.brokenOptStrObj', {})).rejects.toMatchObject({ code: 'graft_drift' });
		await expect(sandbox.call('alice', 'f3.brokenOptStrNum', {})).rejects.toMatchObject({ code: 'graft_drift' });
		expect(await sandbox.call('alice', 'f3.explicitEmptyEnv', {})).toEqual({});
		expect(await sandbox.call('alice', 'f3.seqRawMap', {})).toEqual({ sequence: ['a', 'b'] });
		expect(await sandbox.call('alice', 'f3.seqEnvMap', {})).toEqual({ k1: ['a'] });
		expect(await sandbox.call('alice', 'f3.seqEnvMap', {})).toEqual({ k2: ['b'] });
		expect(await sandbox.call('alice', 'f3.patternNested', {})).toEqual({ output: { output: { a: 1 } } });
	});

	it('resolves target collection explicitly independent of fixture key order and rejects ambiguous routing (Finding 14)', async () => {
		const base = await makeSurface(1);
		const surface: Surface = {
			...base,
			capabilities: {
				...base.capabilities,
				'issues.get': {
					kind: 'read',
					input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
					output: ISSUE_SCHEMA,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/issues/{id}' },
				},
				'issues.create': {
					kind: 'write',
					input: {
						type: 'object',
						properties: {
							board: { type: 'string' },
							title: { type: 'string' },
							priority: { type: 'string' },
							status: { type: 'string' },
						},
						required: ['board', 'title', 'priority', 'status'],
						additionalProperties: false,
					},
					output: ISSUE_SCHEMA,
					scopes: ['issues:write'],
					binding: { method: 'POST', path: '/api/issues', body: ['board', 'title', 'priority', 'status'] },
				},
				'generic.touch': {
					kind: 'write',
					input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
					output: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
					scopes: ['issues:write'],
					binding: { method: 'POST', path: '/api/touch/{id}' },
				},
			},
		};

		// Test BOTH fixture key orders: boards before issues AND issues before boards.
		for (const boardsFirst of [true, false]) {
			const sandbox = createContractSandbox();
			await sandbox.prepare!(surface);
			const fixtures: Record<string, unknown> = { users: [{ as: 'alice', role: 'maintainer' }] };
			if (boardsFirst) {
				fixtures.boards = [{ id: '1', name: 'Core', status: 'open' }];
				fixtures.issues = [{ id: '1', board: 'core', title: 'Fix bug', priority: 'high', status: 'open' }];
			} else {
				fixtures.issues = [{ id: '1', board: 'core', title: 'Fix bug', priority: 'high', status: 'open' }];
				fixtures.boards = [{ id: '1', name: 'Core', status: 'open' }];
			}
			await sandbox.seed(fixtures);

			// Single-record read targets issues, not boards.
			expect(await sandbox.call('alice', 'issues.get', { id: '1' })).toMatchObject({ id: '1', title: 'Fix bug', status: 'open' });

			// Single-record mutation closes the issue and leaves the board untouched.
			expect(await sandbox.call('alice', 'issues.close', { id: '1' })).toMatchObject({ id: '1', title: 'Fix bug', status: 'closed' });
			expect(await sandbox.assert('issue', { id: '1', status: 'closed' })).toMatchObject({ ok: true });
			expect(await sandbox.assert('board', { id: '1', status: 'open' })).toMatchObject({ ok: true });

			// Create targets issues, not boards.
			expect(await sandbox.call('alice', 'issues.create', { board: 'core', title: 'New issue', priority: 'low', status: 'open' })).toMatchObject({
				title: 'New issue',
			});
			expect(await sandbox.assert('issue', { title: 'New issue', status: 'open' })).toMatchObject({ ok: true });

			// Ambiguous capability matching neither collection fails explicitly instead of picking by key order.
			await expect(sandbox.call('alice', 'generic.touch', { id: '1' })).rejects.toMatchObject({ code: 'graft_ambiguous_collection' });
		}
	});

	it('applies empty-output validation to every HEAD response even when a fixture supplies a body (Finding 15)', async () => {
		const base = await makeSurface(1);
		const surface: Surface = {
			...base,
			capabilities: {
				...base.capabilities,
				'health.headNonEmpty': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
					scopes: ['issues:read'],
					binding: { method: 'HEAD', path: '/api/health' },
				},
				'health.headNull': {
					kind: 'read',
					input: { type: 'object', additionalProperties: false },
					output: { type: 'null' },
					scopes: ['issues:read'],
					binding: { method: 'HEAD', path: '/api/health' },
				},
			},
		};
		const sandbox = createContractSandbox();
		await sandbox.prepare!(surface);
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			responses: {
				'health.headNonEmpty': { ok: true },
				'health.headNull': { ignored: 'body' },
			},
		});

		await expect(sandbox.call('alice', 'health.headNonEmpty', {})).rejects.toMatchObject({ code: 'graft_drift' });
		expect(await sandbox.call('alice', 'health.headNull', {})).toBeNull();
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

	it('generates collision-free record IDs on create after delete and mixed explicit/implicit seeding (#5072177061)', async () => {
		const base = await makeSurface(1);
		const surface: Surface = {
			...base,
			capabilities: {
				...base.capabilities,
				'issues.get': {
					kind: 'read',
					input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
					output: ISSUE_SCHEMA,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/issues/{id}' },
				},
				'issues.delete': {
					kind: 'write',
					input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
					output: ISSUE_SCHEMA,
					scopes: ['issues:write'],
					binding: { method: 'DELETE', path: '/api/issues/{id}' },
				},
				'issues.create': {
					kind: 'write',
					input: {
						type: 'object',
						properties: {
							board: { type: 'string' },
							title: { type: 'string' },
							priority: { type: 'string' },
							status: { type: 'string' },
						},
						required: ['board', 'title', 'priority', 'status'],
						additionalProperties: false,
					},
					output: ISSUE_SCHEMA,
					scopes: ['issues:write'],
					binding: { method: 'POST', path: '/api/issues', body: ['board', 'title', 'priority', 'status'] },
				},
			},
		};

		const sandbox = createContractSandbox();
		await sandbox.prepare!(surface);
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			issues: [
				{ id: 'i1', board: 'core', title: 'First issue', priority: 'high', status: 'open' },
				{ id: 'i2', board: 'core', title: 'Second issue', priority: 'normal', status: 'open' },
			],
		});

		// Delete i1, then create a new issue: allocated ID must never collide with existing i2 or deleted i1.
		await sandbox.call('alice', 'issues.delete', { id: 'i1' });
		const created = (await sandbox.call('alice', 'issues.create', {
			board: 'core',
			title: 'Third issue',
			priority: 'low',
			status: 'open',
		})) as { id: string; title: string };
		expect(created.id).toBe('i3');
		expect(created.id).not.toBe('i2');
		expect(created.id).not.toBe('i1');

		// Reading i2 returns the original second issue, and reading created.id returns the new third issue.
		expect(await sandbox.call('alice', 'issues.get', { id: 'i2' })).toMatchObject({ id: 'i2', title: 'Second issue' });
		expect(await sandbox.call('alice', 'issues.get', { id: created.id })).toMatchObject({ id: 'i3', title: 'Third issue' });

		// Mixed explicit/implicit seeding also avoids colliding with explicit i2.
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			issues: [
				{ id: 'i2', board: 'core', title: 'Explicit i2', priority: 'normal', status: 'open' },
				{ board: 'core', title: 'Implicit seed', priority: 'low', status: 'open' },
			],
		});
		const listed = (await sandbox.call('alice', 'issues.list', { board: 'core' })) as { issues: Array<{ id: string; title: string }> };
		expect(listed.issues.map((item) => item.id)).toEqual(['i2', 'i1']);
		const nextCreated = (await sandbox.call('alice', 'issues.create', {
			board: 'core',
			title: 'Post-mixed create',
			priority: 'high',
			status: 'open',
		})) as { id: string };
		expect(nextCreated.id).toBe('i3');
	});

	it('rejects out-of-range due_in_days fixture dates with FixtureError instead of uncaught RangeError (#5072177074)', async () => {
		const v1 = await makeSurface(1);
		const sandbox = createContractSandbox();
		await sandbox.prepare!(v1);

		// Valid due_in_days succeeds and computes YYYY-MM-DD.
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			issues: [{ id: 'i1', board: 'core', title: 'Valid due', priority: 'high', status: 'open', due_in_days: 1 }],
		});

		// Out-of-range positive, negative, and non-finite due_in_days throw FixtureError (never RangeError).
		for (const badDays of [1_000_000_000, -1_000_000_000, Number.POSITIVE_INFINITY, Number.NaN]) {
			await expect(
				sandbox.seed({
					users: [{ as: 'alice', role: 'maintainer' }],
					issues: [{ id: 'i1', board: 'core', title: 'Bad due', priority: 'high', status: 'open', due_in_days: badDays }],
				}),
			).rejects.toBeInstanceOf(FixtureError);
		}

		// End-to-end inside verifyInContractSandbox / runCheck: returns failed verification feedback rather than aborting.
		const specHash = await hashSpec(SPEC);
		const spec = validateSpec(SPEC, { surface: v1 }).spec!;
		const badCheckBuild: Build = {
			graft: 1,
			spec: { id: spec.manifest.id, hash: specHash },
			surface: { host: 'browser', hostVersion: '1.0', hash: v1.hash! },
			mount: { slot: 'board.sidebar', title: 'Triage' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: {},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{ id: 'table', component: 'Table', rows: { '@path': '/open/issues' }, empty: 'None', fields: [{ id: 'title', label: 'Issue', primary: true }] },
				],
			},
			checks: [
				{
					criterion: 'list',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'i1', board: 'core', title: 'Overflow date', priority: 'high', status: 'open', due_in_days: 1_000_000_000 }],
					},
					view_as: 'alice',
					expect: [{ rows: ['Overflow date'] }],
				},
			],
			refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		badCheckBuild.refs = extractRefs(badCheckBuild, v1, browserA2UIFormat);

		const [verification] = await verifyInContractSandbox([{ build: badCheckBuild, spec, surface: v1 }]);
		expect(verification?.passed).toBe(false);
		expect(verification?.results[0]?.failures.join(' ')).toMatch(/due_in_days|out of range/i);
	});

	it('resolves capability fixtures and assertions with one declared-order migration rule on [B->C, A->B] (Finding 6)', async () => {
		const base = await makeSurface(2);
		const reverseCOnly: Surface = {
			...base,
			migrations: [
				{ op: 'rename', kind: 'capability', from: 'issues.mid', to: 'issues.resolve' },
				{ op: 'rename', kind: 'capability', from: 'issues.old', to: 'issues.mid' },
			],
		};
		const sandbox = createContractSandbox();
		await sandbox.prepare!(reverseCOnly);

		// Case 1: With [B->C, A->B] where only C ('issues.resolve') is declared:
		// A ('issues.old') maps to B ('issues.mid'), NOT C — so fixture under A MUST NOT match C,
		// matching assert('called', 'issues.old') === false!
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			responses: {
				'issues.old': { id: 'i1', board: 'core', title: 'From A', priority: 'high', status: 'closed' },
			},
		});
		// Since A's fixture does NOT match C and no collection holds i1, calling C fails with host_not_found (never consumes A's fixture).
		await expect(sandbox.call('alice', 'issues.resolve', { id: 'i1' })).rejects.toMatchObject({ code: 'host_not_found' });

		// Whereas fixture under B ('issues.mid') DOES map to C ('issues.resolve'), and assert('called', ...) agrees!
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			responses: {
				'issues.old': { id: 'i1', board: 'core', title: 'From A', priority: 'high', status: 'closed' },
				'issues.mid': { id: 'i1', board: 'core', title: 'From B', priority: 'high', status: 'closed' },
			},
		});
		const outC = await sandbox.call('alice', 'issues.resolve', { id: 'i1' });
		expect(outC).toEqual({ id: 'i1', board: 'core', title: 'From B', priority: 'high', status: 'closed' });
		expect((await sandbox.assert('called', 'issues.resolve')).ok).toBe(true);
		expect((await sandbox.assert('called', 'issues.mid')).ok).toBe(true);
		expect((await sandbox.assert('called', 'issues.old')).ok).toBe(false);

		// Case 2: Shift pattern [B->C, A->B] where BOTH B ('issues.mid') and C ('issues.resolve') are declared:
		// Calling B consumes A's fixture and matches assert('called', 'issues.old') while NOT matching C!
		const reverseBothBC: Surface = {
			...reverseCOnly,
			capabilities: {
				...reverseCOnly.capabilities,
				'issues.mid': {
					...reverseCOnly.capabilities['issues.resolve']!,
					binding: { method: 'POST', path: '/api/issues/{id}/mid' },
				},
			},
		};
		await sandbox.prepare!(reverseBothBC);
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			responses: {
				'issues.old': { id: 'i1', board: 'core', title: 'Shifted A->B', priority: 'high', status: 'closed' },
				'issues.resolve': { id: 'i1', board: 'core', title: 'Live C', priority: 'high', status: 'closed' },
			},
		});
		const outB = await sandbox.call('alice', 'issues.mid', { id: 'i1' });
		expect(outB).toEqual({ id: 'i1', board: 'core', title: 'Shifted A->B', priority: 'high', status: 'closed' });
		expect((await sandbox.assert('called', 'issues.old')).ok).toBe(true);
		expect((await sandbox.assert('called', 'issues.mid')).ok).toBe(true);
		expect((await sandbox.assert('called', 'issues.resolve')).ok).toBe(false);

		// Case 3: Forward-ordered [A->B, B->C] chains A -> B -> C consistently for fixtures and assertions.
		const forwardABC: Surface = {
			...base,
			migrations: [
				{ op: 'rename', kind: 'capability', from: 'issues.old', to: 'issues.mid' },
				{ op: 'rename', kind: 'capability', from: 'issues.mid', to: 'issues.resolve' },
			],
		};
		await sandbox.prepare!(forwardABC);
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			responses: {
				'issues.old': { id: 'i1', board: 'core', title: 'Forward A->B->C', priority: 'high', status: 'closed' },
			},
		});
		expect(await sandbox.call('alice', 'issues.resolve', { id: 'i1' })).toEqual({
			id: 'i1',
			board: 'core',
			title: 'Forward A->B->C',
			priority: 'high',
			status: 'closed',
		});
		expect((await sandbox.assert('called', 'issues.old')).ok).toBe(true);
		expect((await sandbox.assert('called', 'issues.mid')).ok).toBe(true);
		expect((await sandbox.assert('called', 'issues.resolve')).ok).toBe(true);
	});

	it('supports output: { type: "null" } on collection-backed DELETE and update writes while preserving collection mutations (Finding 7)', async () => {
		const base = await makeSurface(1);
		const surface: Surface = {
			...base,
			capabilities: {
				...base.capabilities,
				'issues.get': {
					kind: 'read',
					input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
					output: ISSUE_SCHEMA,
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/issues/{id}' },
				},
				'issues.delete': {
					kind: 'write',
					input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
					output: { type: 'null' },
					scopes: ['issues:write'],
					binding: { method: 'DELETE', path: '/api/issues/{id}' },
				},
				'issues.purge': {
					kind: 'write',
					input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
					output: { type: 'null' },
					scopes: ['issues:write'],
					binding: { method: 'DELETE', path: '/api/issues/{id}/purge' },
				},
				'issues.closeQuiet': {
					kind: 'write',
					input: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } }, required: ['id', 'status'], additionalProperties: false },
					output: { type: 'null' },
					scopes: ['issues:write'],
					binding: { method: 'POST', path: '/api/issues/{id}/close-quiet', body: ['status'] },
				},
				'issues.brokenOutput': {
					kind: 'write',
					input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
					output: {
						anyOf: [
							{ type: 'object', properties: { id: { type: 'string' }, missingRequired: { type: 'string' } }, required: ['id', 'missingRequired'] },
							{ type: 'null' },
						],
					},
					scopes: ['issues:write'],
					binding: { method: 'POST', path: '/api/issues/{id}/broken' },
				},
			},
		};

		const sandbox = createContractSandbox();
		await sandbox.prepare!(surface);
		await sandbox.seed({
			users: [{ as: 'alice', role: 'maintainer' }],
			issues: [
				{ id: 'i1', board: 'core', title: 'Delete me', priority: 'high', status: 'open' },
				{ id: 'i2', board: 'core', title: 'Purge me', priority: 'normal', status: 'open' },
				{ id: 'i3', board: 'core', title: 'Close quietly', priority: 'low', status: 'open' },
			],
		});

		// DELETE with output: { type: 'null' } returns null (no graft_drift) AND removes i1 from the collection.
		await expect(sandbox.call('alice', 'issues.delete', { id: 'i1' })).resolves.toBeNull();
		// DELETE method even without 'delete'/'remove' suffix also deletes i2 and returns null.
		await expect(sandbox.call('alice', 'issues.purge', { id: 'i2' })).resolves.toBeNull();
		// Update write with output: { type: 'null' } returns null AND updates i3's status in the collection.
		await expect(sandbox.call('alice', 'issues.closeQuiet', { id: 'i3', status: 'closed' })).resolves.toBeNull();

		const remaining = (await sandbox.call('alice', 'issues.list', { board: 'core' })) as { issues: Array<{ id: string; status: string }> };
		expect(remaining.issues).toEqual([expect.objectContaining({ id: 'i3', status: 'closed' })]);
		await expect(sandbox.call('alice', 'issues.delete', { id: 'i1' })).rejects.toMatchObject({ code: 'host_not_found' });

		// Nullable-object union output still catches genuine object drift instead of silently returning null.
		await expect(sandbox.call('alice', 'issues.brokenOutput', { id: 'i3' })).rejects.toMatchObject({ code: 'graft_drift' });
	});
});
