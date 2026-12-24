import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCorpus } from '../src/corpus.ts';

const root = join(import.meta.dirname, '../../..');

describe('loadCorpus', () => {
	it('loads WordPress canary tenants from corpus.json and tenant subdirectories', async () => {
		const entries = await loadCorpus(join(root, 'fixtures/canary/tenants'));
		expect(entries.map((e) => `${e.tenant}/${e.build.spec.id}`)).toEqual([
			'agency/editorial-inbox',
			'campus-blog/review-queue',
			'daily-news/quick-approve',
			'daily-news/review-queue',
			'newsdesk/headline-check',
			'newsdesk/pending-by-author',
			'newsdesk/publish-checklist',
			'solo/quick-approve',
		]);
		expect(entries.every((e) => e.grant.length > 0)).toBe(true);
	});

	it('loads EmDash canary tenants from corpus.json', async () => {
		const entries = await loadCorpus(join(root, 'fixtures/canary/emdash'));
		expect(entries.map((e) => `${e.tenant}/${e.build.spec.id}`)).toEqual([
			'newsroom/drafts-glance',
			'newsroom/go-live',
			'newsroom/publish-queue',
			'studio/drafts-glance',
			'studio/publish-queue',
			'studio/status-board',
		]);
	});

	it('honors per-customization .grant.json overrides alongside .md/.json pairs', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-corpus-'));
		try {
			const tenant = join(dir, 'pulled-site');
			mkdirSync(tenant, { recursive: true });
			writeFileSync(join(tenant, 'review-queue.md'), readFileSync(join(root, 'examples/specs/review-queue.md'), 'utf8'));
			writeFileSync(join(tenant, 'review-queue.json'), readFileSync(join(root, 'examples/builds/review-queue.json'), 'utf8'));
			writeFileSync(join(tenant, 'review-queue.grant.json'), JSON.stringify({ scopes: ['posts:read'] }));

			const entries = await loadCorpus(dir);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({ tenant: 'pulled-site', grant: ['posts:read'] });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('throws when a file referenced by corpus.json does not exist', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-corpus-missing-'));
		try {
			writeFileSync(
				join(dir, 'corpus.json'),
				JSON.stringify({
					broken: [{ spec: './does-not-exist.md', build: './does-not-exist.json' }],
				}),
			);
			await expect(loadCorpus(dir)).rejects.toThrow(/ENOENT/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
