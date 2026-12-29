import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Build, CanaryReport } from '@swissspidy/graft-core';

const canaryMock = vi.fn();

vi.mock('../src/hosts.ts', async (importOriginal) => {
	const original = await importOriginal<typeof import('../src/hosts.ts')>();
	return {
		...original,
		hostTools: async () => ({
			guide: { host: 'wordpress', prompt: 'guide' },
			canary: canaryMock,
		}),
	};
});

const { canaryCommand } = await import('../src/canary.ts');
const root = join(import.meta.dirname, '../../..');
const wpSurface = join(root, 'hosts/wordpress/plugin/surfaces/7.1.json');
const emdashSurface = join(root, 'hosts/emdash/adapter/surfaces/1.8.json');

describe('graft canary', () => {
	afterEach(() => {
		vi.clearAllMocks();
	});

	it('creates --out and writes report.json even when all entries fail or corpus is empty', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-canary-'));
		const out = join(dir, 'nested/report-dir');
		const report: CanaryReport = {
			from: { host: 'wordpress', hostVersion: '7.1', hash: 'sha256:a' },
			to: { host: 'wordpress', hostVersion: '7.2', hash: 'sha256:b' },
			counts: { total: 1, unchanged: 0, reanchored: 0, regenerated: 0, failed: 1 },
			entries: [{ tenant: 'acme', spec: 'review-queue', outcome: 'failed', reason: 'check failed' }],
		} as unknown as CanaryReport;
		canaryMock.mockResolvedValueOnce(report);

		const result = await canaryCommand({
			corpus: join(root, 'fixtures/canary'),
			from: wpSurface,
			scenario: 'rename-slot',
			out,
		});

		expect(result.counts.failed).toBe(1);
		const written = join(out, 'report.json');
		expect(existsSync(written)).toBe(true);
		expect(JSON.parse(readFileSync(written, 'utf8'))).toMatchObject({ counts: { failed: 1 } });
	});

	it('writes upgraded builds for passing entries and strips build from report.json', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-canary-ok-'));
		const out = join(dir, 'out');
		const fakeBuild = { graft: '1', spec: { id: 'q', hash: 'sha256:1' } } as unknown as Build;
		const report: CanaryReport = {
			from: { host: 'wordpress', hostVersion: '7.1', hash: 'sha256:a' },
			to: { host: 'wordpress', hostVersion: '7.2', hash: 'sha256:b' },
			counts: { total: 1, unchanged: 1, reanchored: 0, regenerated: 0, failed: 0 },
			entries: [{ tenant: 'acme', spec: 'q', outcome: 'unchanged', build: fakeBuild }],
		} as unknown as CanaryReport;
		canaryMock.mockResolvedValueOnce(report);

		await canaryCommand({
			corpus: join(root, 'fixtures/canary'),
			from: wpSurface,
			to: wpSurface,
			out,
		});

		expect(existsSync(join(out, 'acme', 'q.json'))).toBe(true);
		const reportJson = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
		expect(reportJson.entries[0].build).toBeUndefined();
	});

	it('rejects both --to and --scenario', async () => {
		await expect(
			canaryCommand({
				corpus: join(root, 'fixtures/canary'),
				from: wpSurface,
				to: wpSurface,
				scenario: 'rename-slot',
			}),
		).rejects.toThrow('Pass either --to or --scenario, not both.');
	});

	it('rejects mismatched --from and --to surface hosts', async () => {
		await expect(
			canaryCommand({
				corpus: join(root, 'fixtures/canary'),
				from: wpSurface,
				to: emdashSurface,
			}),
		).rejects.toThrow('Surface host mismatch: --from is "wordpress" but --to is "emdash".');
	});

	it('forwards diff: true to the host canary runner when --diff is enabled', async () => {
		const report: CanaryReport = {
			from: { host: 'wordpress', hostVersion: '7.1', hash: 'sha256:a' },
			to: { host: 'wordpress', hostVersion: '7.2', hash: 'sha256:b' },
			counts: { total: 1, unchanged: 1, reanchored: 0, regenerated: 0, failed: 0 },
			entries: [
				{
					tenant: 'acme',
					spec: 'q',
					outcome: 'unchanged',
					drift: {
						hasDrift: true,
						compared: 1,
						checks: [{ criterion: 'lists-items', check: 0, changes: [{ kind: 'texts-changed', detail: 'Text changed' }] }],
						summary: ['lists-items: Text changed'],
					},
				},
			],
		} as unknown as CanaryReport;
		canaryMock.mockResolvedValueOnce(report);

		const result = await canaryCommand({
			corpus: join(root, 'fixtures/canary'),
			from: wpSurface,
			scenario: 'rename-slot',
			diff: true,
		});

		expect(canaryMock).toHaveBeenCalledWith(expect.objectContaining({ diff: true }));
		expect(result.entries[0]?.drift?.hasDrift).toBe(true);
	});
});
