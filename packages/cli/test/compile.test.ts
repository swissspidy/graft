import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Build, ModelClient, Verification } from '@swissspidy/graft-core';

const startSandbox = vi.fn(async () => ({ close: vi.fn(async () => {}) }));
const verifyMock = vi.fn();

vi.mock('../src/hosts.ts', async (importOriginal) => {
	const original = await importOriginal<typeof import('../src/hosts.ts')>();
	const wordpress = await import('@graft/wordpress-adapter');
	return {
		...original,
		hostTools: async () => ({
			guide: wordpress.hostGuide,
			format: wordpress.wordpressA2UIFormat,
			startSandbox,
			verify: verifyMock,
		}),
	};
});

const { compileFile } = await import('../src/compile.ts');
const root = join(import.meta.dirname, '../../..');
const surfaceFile = join(root, 'examples/agency/surface.json');
const specFile = join(root, 'examples/agency/specs/upcoming-events.md');
const validBuildFile = join(root, 'examples/agency/builds/upcoming-events.json');

describe('graft compile', () => {
	afterEach(() => {
		vi.clearAllMocks();
	});

	it('logs unverifiable criteria instead of exiting silently', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-compile-'));
		const logs: string[] = [];
		const model: ModelClient = {
			generate: vi.fn(async () => ({
				output: {
					checks: [],
					unverifiable: [{ criterion: 'soonest-first', reason: 'Cannot observe sort order without fixtures.' }],
				},
				model: 'test-model',
			})),
		};

		const result = await compileFile(specFile, {
			surface: surfaceFile,
			out: join(dir, 'nested/out.build.json'),
			model,
			verify: false,
			log: (line) => logs.push(line),
		});

		expect(result.ok).toBe(false);
		expect(result.unverifiable).toHaveLength(1);
		expect(logs.join('\n')).toContain('Unverifiable criteria:');
		expect(logs.join('\n')).toContain('soonest-first: Cannot observe sort order without fixtures.');
		expect(startSandbox).not.toHaveBeenCalled();
	});

	it('rejects --previous when spec id, spec hash, or JSON is invalid before starting sandbox or calling model', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-compile-prev-'));
		const model: ModelClient = { generate: vi.fn() };
		const baseBuild = JSON.parse(readFileSync(validBuildFile, 'utf8')) as Build;

		const badJson = join(dir, 'bad.json');
		writeFileSync(badJson, '{not json');
		await expect(compileFile(specFile, { surface: surfaceFile, out: join(dir, 'out.json'), model, previous: badJson })).rejects.toThrow(
			'Could not read previous build',
		);

		const wrongId = join(dir, 'wrong-id.json');
		writeFileSync(wrongId, JSON.stringify({ ...baseBuild, spec: { ...baseBuild.spec, id: 'other-spec' } }));
		await expect(compileFile(specFile, { surface: surfaceFile, out: join(dir, 'out.json'), model, previous: wrongId })).rejects.toThrow(
			'is for spec "other-spec", not "upcoming-events"',
		);

		const wrongHash = join(dir, 'wrong-hash.json');
		writeFileSync(wrongHash, JSON.stringify({ ...baseBuild, spec: { ...baseBuild.spec, hash: 'sha256:stale' } }));
		await expect(compileFile(specFile, { surface: surfaceFile, out: join(dir, 'out.json'), model, previous: wrongHash })).rejects.toThrow(
			'was compiled from spec hash sha256:stale',
		);

		expect(startSandbox).not.toHaveBeenCalled();
		expect(model.generate).not.toHaveBeenCalled();
	});

	it('creates nested output directories and writes build and verification files', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-compile-out-'));
		const existing = JSON.parse(readFileSync(validBuildFile, 'utf8')) as Build;
		const out = join(dir, 'deep/nested/upcoming-events.build.json');

		const ui = existing.ui as unknown as { components: Array<{ id: string; component: string; [k: string]: unknown }>; initial?: Record<string, unknown>; computed?: Record<string, unknown> };
		const model: ModelClient = {
			generate: vi.fn(async () => ({
				output: {
					components: ui.components.map(({ id, component, ...props }) => ({ id, component, props_json: JSON.stringify(props) })),
					initial_json: JSON.stringify(ui.initial ?? {}),
					computed_json: JSON.stringify(ui.computed ?? {}),
					data: Object.entries(existing.data).map(([name, source]) => ({ name, call: source.call, input_json: JSON.stringify(source.input ?? null) })),
					events: Object.entries(existing.events).map(([name, e]) => ({ name, call: e.call, input_json: JSON.stringify(e.input ?? null), then: e.then ?? [], notice: e.notice ?? null })),
				},
				model: 'test-model',
			})),
		};

		verifyMock.mockResolvedValueOnce([
			{
				passed: true,
				spec: existing.spec,
				surface: existing.surface,
				results: existing.checks.map((c, index) => ({ criterion: c.criterion, check: index, passed: true, failures: [] })),
				unchecked: [],
				verifiedAt: '2026-01-01T00:00:00.000Z',
			} as unknown as Verification,
		]);

		const result = await compileFile(specFile, {
			surface: surfaceFile,
			out,
			model,
			previous: validBuildFile,
			verify: true,
			log: () => {},
		});

		expect(result.ok).toBe(true);
		expect(existsSync(out)).toBe(true);
		expect(existsSync(join(dir, 'deep/nested/upcoming-events.build.verification.json'))).toBe(true);
		expect(startSandbox).toHaveBeenCalledOnce();
	});
});
