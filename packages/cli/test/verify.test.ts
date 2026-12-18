import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Build, Spec, Verification } from '@swissspidy/graft-core';

// No sandbox: the host verifies by failing the first check of every build.
vi.mock('../src/hosts.ts', async (importOriginal) => {
	const original = await importOriginal<typeof import('../src/hosts.ts')>();
	return {
		...original,
		hostTools: async () => ({
			verify: async (targets: Array<{ build: Build; spec: Spec }>) =>
				targets.map(({ build }): Verification => ({
					passed: false,
					spec: build.spec,
					surface: { host: build.surface.host, hostVersion: '7.1', hash: build.surface.hash },
					results: build.checks.map((check, index) => ({ criterion: check.criterion, check: index, passed: index !== 0, failures: index === 0 ? ['stubbed failure'] : [] })),
					unchecked: [],
					verifiedAt: '2026-01-01T00:00:00.000Z',
				}) as unknown as Verification),
		}),
	};
});

const { formatVerification, verifyFiles } = await import('../src/verify.ts');
const root = join(import.meta.dirname, '../../..');
const surface = join(root, 'hosts/wordpress/plugin/surfaces/7.1.json');
const reviewQueueSpec = join(root, 'examples/specs/review-queue.md');
const reviewQueueBuild = join(root, 'examples/builds/review-queue.json');

describe('graft verify', () => {
	it('names the spec line of a failing criterion and writes --out records', async () => {
		const out = join(mkdtempSync(join(tmpdir(), 'graft-verify-out-')), 'records');
		const results = await verifyFiles([reviewQueueBuild], {
			surface,
			spec: reviewQueueSpec,
			out,
		});
		const [result] = results;
		expect(result?.spec?.file).toBe(reviewQueueSpec);
		const failing = result!.verification!.results[0]!.criterion;
		const line = result!.spec!.criteria[failing];
		expect(line).toBeGreaterThan(0);
		expect(formatVerification(results)).toContain(`✖ ${failing}  (examples/specs/review-queue.md:${line})`);
		expect(existsSync(join(out, 'review-queue.json'))).toBe(true);
	});

	it('discovers specs recursively under a directory', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-verify-rec-'));
		const nested = join(dir, 'nested/sub');
		mkdirSync(nested, { recursive: true });
		cpSync(reviewQueueSpec, join(nested, 'review-queue.md'));
		writeFileSync(join(dir, 'README.md'), '# Not a spec\n');

		const [result] = await verifyFiles([reviewQueueBuild], { surface, spec: dir });
		expect(result?.errors).toEqual([]);
		expect(result?.verification).toBeDefined();
	});

	it('reports diagnostics when a spec file is invalid instead of hiding why', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-verify-bad-'));
		const badSpec = join(dir, 'bad.md');
		writeFileSync(badSpec, '---\ngraft: "1"\nid: review-queue\n---\n');

		const [result] = await verifyFiles([reviewQueueBuild], { surface, spec: badSpec });
		expect(result?.verification).toBeUndefined();
		expect(result?.errors[0]).toContain(`Invalid spec ${badSpec}:`);
	});

	it('reports duplicate spec IDs instead of silently overwriting', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-verify-dup-'));
		cpSync(reviewQueueSpec, join(dir, 'a.md'));
		cpSync(reviewQueueSpec, join(dir, 'b.md'));

		const [result] = await verifyFiles([reviewQueueBuild], { surface, spec: dir });
		expect(result?.verification).toBeUndefined();
		expect(result?.errors[0]).toContain('Duplicate spec id "review-queue"');
	});

	it('reports invalid build JSON cleanly', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-verify-json-'));
		const badBuild = join(dir, 'broken.json');
		writeFileSync(badBuild, '{invalid');

		const [result] = await verifyFiles([badBuild], { surface, spec: reviewQueueSpec });
		expect(result?.errors[0]).toContain('Could not read the build:');
	});
});
