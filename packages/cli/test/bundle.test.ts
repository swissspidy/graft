import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Build, Spec, Surface, Verification } from '@swissspidy/graft-core';

const verifyMock = vi.fn();

vi.mock('../src/hosts.ts', async (importOriginal) => {
	const original = await importOriginal<typeof import('../src/hosts.ts')>();
	return {
		...original,
		hostTools: async () => ({
			verify: verifyMock,
		}),
	};
});

const { bundleFiles } = await import('../src/bundle.ts');
const root = join(import.meta.dirname, '../../..');
const surfaceFile = join(root, 'examples/agency/surface.json');
const specFile = join(root, 'examples/agency/specs/upcoming-events.md');
const buildFile = join(root, 'examples/agency/builds/upcoming-events.json');

function passingVerification(build: Build, surface: Surface): Verification {
	return {
		passed: true,
		spec: build.spec,
		surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
		results: build.checks.map((c, index) => ({ criterion: c.criterion, check: index, passed: true, failures: [] })),
		unchecked: [],
		verifiedAt: '2026-01-01T00:00:00.000Z',
	} as unknown as Verification;
}

describe('graft bundle', () => {
	afterEach(() => {
		vi.clearAllMocks();
	});

	it('batches host.verify by surface hash and creates nested output parent directories', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-bundle-'));
		const buildA = join(dir, 'a.json');
		const buildB = join(dir, 'b.json');
		copyFileSync(buildFile, buildA);
		copyFileSync(buildFile, buildB);
		const out = join(dir, 'nested/managed/bundle.json');

		verifyMock.mockImplementationOnce(async (targets: Array<{ build: Build; spec: Spec; surface: Surface }>) =>
			targets.map(({ build, surface }) => passingVerification(build, surface)),
		);

		const result = await bundleFiles({
			spec: specFile,
			builds: [buildA, buildB],
			surfaces: [surfaceFile],
			out,
		});

		expect(result.problems).toEqual([]);
		expect(result.bundle?.builds).toHaveLength(2);
		expect(verifyMock).toHaveBeenCalledOnce();
		expect(verifyMock.mock.calls[0]?.[0]).toHaveLength(2);
		expect(existsSync(out)).toBe(true);
	});

	it('catches malformed build JSON and does not write a partial bundle when any build has problems', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-bundle-partial-'));
		const good = join(dir, 'good.json');
		const bad = join(dir, 'bad.json');
		copyFileSync(buildFile, good);
		writeFileSync(bad, '{invalid json');
		const out = join(dir, 'bundle.json');

		verifyMock.mockImplementationOnce(async (targets: Array<{ build: Build; spec: Spec; surface: Surface }>) =>
			targets.map(({ build, surface }) => passingVerification(build, surface)),
		);

		const result = await bundleFiles({
			spec: specFile,
			builds: [good, bad],
			surfaces: [surfaceFile],
			out,
		});

		expect(result.bundle).toBeUndefined();
		expect(result.problems).toHaveLength(1);
		expect(result.problems[0]).toContain('could not read build');
		expect(existsSync(out)).toBe(false);
	});

	it('does not write a bundle when verification fails for one of the builds', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-bundle-fail-'));
		const buildA = join(dir, 'a.json');
		const buildB = join(dir, 'b.json');
		copyFileSync(buildFile, buildA);
		copyFileSync(buildFile, buildB);
		const out = join(dir, 'bundle.json');

		verifyMock.mockImplementationOnce(async (targets: Array<{ build: Build; spec: Spec; surface: Surface }>) => [
			passingVerification(targets[0]!.build, targets[0]!.surface),
			{
				...passingVerification(targets[1]!.build, targets[1]!.surface),
				passed: false,
				results: [{ criterion: 'soonest-first', check: 0, passed: false, failures: ['wrong order'] }],
			} as unknown as Verification,
		]);

		const result = await bundleFiles({
			spec: specFile,
			builds: [buildA, buildB],
			surfaces: [surfaceFile],
			out,
		});

		expect(result.bundle).toBeUndefined();
		expect(result.problems).toHaveLength(1);
		expect(result.problems[0]).toContain('checks fail');
		expect(existsSync(out)).toBe(false);
		expect(readFileSync(buildA, 'utf8')).toBe(readFileSync(buildFile, 'utf8'));
	});
});
