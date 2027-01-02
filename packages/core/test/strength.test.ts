import { describe, expect, it } from 'vitest';
import {
	auditChecks,
	compileSpec,
	hashSpec,
	hashSurface,
	isVacuousCheck,
	verifyBuild,
	type Build,
	type Check,
	type ModelClient,
	type ModelRequest,
} from '../src/index.ts';
import { answerA2UI, type A2UIBuild } from '../../a2ui/src/index.ts';
import { createCan, fakeSandbox, fixtures, format, pageBuild, spec, specSource, surface as baseSurface } from './fixtures/acme.ts';

const surface = { ...baseSurface, hash: await hashSurface(baseSurface) };
const specHash = await hashSpec(specSource);
const host = { fixtures: 'users: [{as, role}], items: [{title, status}]', assertions: '{"item": {"title", "status"}}' };

function scripted(answers: Partial<Record<ModelRequest['purpose'], unknown[]>>): ModelClient & { requests: ModelRequest[] } {
	const requests: ModelRequest[] = [];
	return {
		requests,
		async generate(request) {
			requests.push(request);
			const output = answers[request.purpose]?.shift();
			if (output === undefined) {
				throw new Error(`No scripted answer left for ${request.purpose}`);
			}
			return { output, model: 'scripted-model' };
		},
	};
}

describe('isVacuousCheck', () => {
	it('flags checks with no steps and only empty or absent UI assertions', () => {
		expect(isVacuousCheck({ criterion: 'empty', fixtures: {}, expect: [] })).toBe(true);
		expect(isVacuousCheck({ criterion: 'empty', fixtures: {}, expect: [{ rows: [] }] })).toBe(true);
		expect(isVacuousCheck({ criterion: 'empty', fixtures: {}, expect: [{ columns: [] }, { text: '   ' }] })).toBe(true);
		expect(isVacuousCheck({ criterion: 'clerks', fixtures: {}, expect: [{ action: 'close', available: false }] })).toBe(true);
	});

	it('accepts checks with steps, positive UI expectations, or host-state assertions', () => {
		expect(isVacuousCheck({ criterion: 'open', fixtures: {}, expect: [{ rows: ['Open A'] }] })).toBe(false);
		expect(isVacuousCheck({ criterion: 'empty', fixtures: {}, expect: [{ text: 'All done' }] })).toBe(false);
		expect(isVacuousCheck({ criterion: 'act', fixtures: {}, expect: [{ action: 'close' }] })).toBe(false);
		expect(isVacuousCheck({ criterion: 'state', fixtures: {}, expect: [{ item: { title: 'A', status: 'done' } }] })).toBe(false);
		expect(
			isVacuousCheck({
				criterion: 'close',
				fixtures: {},
				steps: [{ action: 'close', row: { title: 'Open A' } }],
				expect: [{ rows: [] }],
			}),
		).toBe(false);
	});
});

describe('auditChecks', () => {
	it('reports checks-suite-vacuous error when every check in the suite is vacuous', () => {
		const vacuousSuite: Check[] = [
			{ criterion: 'open-only', fixtures, view_as: 'm', expect: [{ rows: [] }] },
			{ criterion: 'close', fixtures, view_as: 'm', expect: [{ action: 'close', available: false }] },
		];
		const diagnostics = auditChecks(spec, vacuousSuite, { surface });
		expect(diagnostics.find((d) => d.code === 'checks-suite-vacuous')?.severity).toBe('error');
		// Suite-level error avoids spamming per-criterion check-vacuous warnings.
		expect(diagnostics.some((d) => d.code === 'check-vacuous')).toBe(false);
	});

	it('warns on a criterion with only vacuous checks, but stays quiet when paired with a positive check', () => {
		const singleVacuous: Check[] = [
			{ criterion: 'open-only', fixtures, view_as: 'm', expect: [{ rows: ['Open A'] }] },
			{ criterion: 'close', fixtures, view_as: 'm', steps: [{ action: 'close' }], expect: [{ item: { title: 'Open A', status: 'done' } }] },
			{ criterion: 'clerks', fixtures, view_as: 'c', expect: [{ action: 'close', available: false }] },
		];
		expect(auditChecks(spec, singleVacuous, { surface }).map((d) => d.code)).toEqual(['check-vacuous']);

		const paired: Check[] = [
			...singleVacuous,
			{ criterion: 'clerks', fixtures, view_as: 'c', expect: [{ rows: ['Open A'] }, { action: 'close', available: false }] },
		];
		expect(auditChecks(spec, paired, { surface })).toEqual([]);
	});

	it('warns on untested audience roles and missing host-state checks for write-capable specs', () => {
		const weakWriteChecks: Check[] = [
			{ criterion: 'open-only', fixtures, view_as: 'm', expect: [{ rows: ['Open A'] }] },
			{ criterion: 'close', fixtures, view_as: 'm', steps: [{ action: 'close' }], expect: [{ rows: [] }] },
		];
		const codes = auditChecks(spec, weakWriteChecks, { surface }).map((d) => d.code);
		expect(codes).toContain('check-audience-gap');
		expect(codes).toContain('check-write-state-unverified');
	});

	it('does not treat UI expectation modifiers (in, row, available, value) as host-state assertions', () => {
		const uiModifiersOnly: Check[] = [
			{ criterion: 'open-only', fixtures, view_as: 'm', expect: [{ rows: ['Open A'], in: 'open' }] },
			{
				criterion: 'close',
				fixtures,
				view_as: 'm',
				steps: [{ action: 'close', row: { title: 'Open A' } }],
				expect: [{ action: 'close', row: { title: 'Open A' }, available: false }, { input: 'title', value: 'Open A', row: { title: 'Open A' } }],
			},
			{ criterion: 'clerks', fixtures, view_as: 'c', expect: [{ rows: ['Open A'] }, { action: 'close', row: { title: 'Open A' }, available: false }] },
		];
		const codes = auditChecks(spec, uiModifiersOnly, { surface }).map((d) => d.code);
		expect(codes).toContain('check-write-state-unverified');
	});

	it('recognizes viewed roles from map-form fixtures.users (string, array, and object entries independently)', () => {
		const buildMapSuite = (
			managerEntry: unknown,
			clerkEntry: unknown,
		): Check[] => [
			{
				criterion: 'open-only',
				fixtures: { users: { m: managerEntry } },
				view_as: 'm',
				expect: [{ rows: ['Open A'] }],
			},
			{
				criterion: 'close',
				fixtures: { users: { m: managerEntry } },
				view_as: 'm',
				steps: [{ action: 'close' }],
				expect: [{ item: { title: 'Open A', status: 'done' } }],
			},
			{
				criterion: 'clerks',
				fixtures: { users: { c: clerkEntry } },
				view_as: 'c',
				expect: [{ rows: ['Open A'] }, { action: 'close', available: false }],
			},
		];

		expect(auditChecks(spec, buildMapSuite('manager', 'clerk'), { surface })).toEqual([]);
		expect(auditChecks(spec, buildMapSuite(['manager'], ['clerk']), { surface })).toEqual([]);
		expect(auditChecks(spec, buildMapSuite({ role: 'manager' }, { roles: ['clerk'] }), { surface })).toEqual([]);
	});

	it('does not warn on audience gap or host-state for read-only specs', () => {
		const readOnlySpec = {
			...spec,
			manifest: { ...spec.manifest, permissions: ['items:read'] },
		};
		const checks: Check[] = [
			{ criterion: 'open-only', fixtures, view_as: 'm', expect: [{ rows: ['Open A'] }] },
		];
		expect(auditChecks(readOnlySpec, checks, { surface })).toEqual([]);
	});
});

describe('compileSpec check-strength gate', () => {
	it('rejects a completely vacuous check suite in phase 1 and feeds the reason back to the model', async () => {
		const makeCheck = (criterion: string, expectList: unknown[], steps: unknown[] = [], view_as = 'm', items = fixtures.items) => ({
			criterion,
			fixtures_json: JSON.stringify({ ...fixtures, items }),
			view_as,
			steps_json: JSON.stringify(steps),
			expect_json: JSON.stringify(expectList),
		});

		const vacuousAttempt = {
			unverifiable: [],
			checks: [
				makeCheck('open-only', [{ rows: [] }]),
				makeCheck('close', [{ action: 'close', available: false }]),
				makeCheck('clerks', [{ action: 'close', available: false }], [], 'c'),
				makeCheck('empty', [{ rows: [] }], [], 'm', []),
			],
		};

		const solidAttempt = {
			unverifiable: [],
			checks: [
				makeCheck('open-only', [{ rows: ['Open A'] }]),
				makeCheck('close', [{ rows: [] }, { item: { title: 'Open A', status: 'done' } }], [{ action: 'close', row: { title: 'Open A' } }]),
				makeCheck('clerks', [{ action: 'close', row: { title: 'Open A' }, available: false }], [], 'c'),
				makeCheck('empty', [{ text: 'All done' }], [], 'm', []),
			],
		};

		const page = (await pageBuild()) as unknown as A2UIBuild;
		const model = scripted({
			checks: [vacuousAttempt, solidAttempt],
			ui: [answerA2UI(page, { open: { status: 'open' } })],
		});
		const verify = (build: Build) => verifyBuild({ build, spec, surface, sandbox: fakeSandbox(), createCan, format });

		const result = await compileSpec({ spec, specHash, surface, model, host, format, verify });
		expect(result.ok).toBe(true);
		expect(result.attempts[0]!.phase).toBe('checks');
		expect(result.attempts[0]!.problems.some((p) => p.includes('blank or unmounted build'))).toBe(true);
		expect(model.requests[1]!.prompt).toContain('blank or unmounted build');
		// Individual vacuous check for "clerks" surfaces as a non-blocking audit warning.
		expect(result.checkAudit?.map((d) => d.code)).toEqual(['check-vacuous']);
	});
});
