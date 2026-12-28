import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelClient } from '@swissspidy/graft-core';
import { checkBuildFile } from '../src/build.ts';
import { extractFile, formatExtractResult } from '../src/extract.ts';
import { main } from '../src/main.ts';

const root = resolve(import.meta.dirname, '../../..');
const wpSurface = join(root, 'hosts/wordpress/plugin/surfaces/7.1.json');
const reviewSpec = join(root, 'examples/specs/review-queue.md');
const reviewBuild = join(root, 'examples/builds/review-queue.json');

const extractedMarkdown = `---
graft: 1
id: legacy-pending-queue
host: wordpress
mount:
  slot: admin.page
  menu: { parent: posts, title: Legacy Pending }
audience: [editor]
permissions:
  - posts:read
---

# Legacy pending queue

Shows pending posts in a dedicated admin screen.

## Acceptance criteria

- Only pending posts are listed {#pending-only}
`;

describe('CLI extract and build --audit', () => {
	const dirs: string[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const dir of dirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('extracts a spec from a legacy PHP file, writes --out, and formats gaps and contracts', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'graft-extract-'));
		dirs.push(dir);
		const phpFile = join(dir, 'legacy.php');
		const outFile = join(dir, 'out', 'legacy-pending-queue.md');
		await writeFile(phpFile, '<?php // Legacy admin page querying pending posts\n');

		const model: ModelClient = {
			async generate() {
				return {
					model: 'scripted-cli-model',
					output: {
						spec: extractedMarkdown,
						gaps: [{ behavior: 'CSV export button', reason: 'No file-download capability on the surface.' }],
						stateContracts: [{ kind: 'post_status', name: 'pending', format: 'WordPress core post status "pending"' }],
					},
				};
			},
		};

		const result = await extractFile(phpFile, { surface: wpSurface, model, out: outFile });
		expect(result.ok).toBe(true);
		expect(await readFile(outFile, 'utf8')).toBe(extractedMarkdown);

		const formatted = formatExtractResult(result, outFile);
		expect(formatted).toContain('Extracted "legacy-pending-queue"');
		expect(formatted).toContain('[post_status] pending');
		expect(formatted).toContain('CSV export button');
	});

	it('validates extract CLI flags and build --audit requirement', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});

		expect(await main(['extract', '--help'])).toBe(0);
		expect(String(log.mock.calls[0]?.[0])).toContain('extract <file>');

		expect(await main(['extract', 'legacy.php'])).toBe(2);
		expect(String(err.mock.calls.at(-1)?.[0])).toContain('pass one source file and --surface');

		expect(await main(['build', reviewBuild, '--surface', wpSurface, '--audit'])).toBe(2);
		expect(String(err.mock.calls.at(-1)?.[0])).toContain('--audit requires --spec');
	});

	it('runs check-strength audit via checkBuildFile with audit: true and skips auditing schema-invalid builds', async () => {
		const clean = await checkBuildFile(reviewBuild, { surface: wpSurface, spec: reviewSpec, audit: true });
		expect(clean.ok).toBe(true);

		const missingSpec = await checkBuildFile(reviewBuild, { surface: wpSurface, audit: true });
		expect(missingSpec.ok).toBe(false);
		expect(missingSpec.diagnostics.some((d) => d.code === 'build-audit-requires-spec')).toBe(true);

		// A build failing schema validation (e.g. missing check.expect) must return build-schema diagnostics without crashing in auditChecks.
		const dir = await mkdtemp(join(tmpdir(), 'graft-audit-invalid-'));
		dirs.push(dir);
		const invalidBuild = JSON.parse(await readFile(reviewBuild, 'utf8')) as { checks: Array<Record<string, unknown>> };
		delete invalidBuild.checks[0]!.expect;
		const invalidFile = join(dir, 'invalid.json');
		await writeFile(invalidFile, JSON.stringify(invalidBuild));

		const invalidResult = await checkBuildFile(invalidFile, { surface: wpSurface, spec: reviewSpec, audit: true });
		expect(invalidResult.ok).toBe(false);
		expect(invalidResult.diagnostics.some((d) => d.code === 'build-schema')).toBe(true);
	});

	it('includes surface gaps and state contracts in formatted output when extraction fails', () => {
		const formatted = formatExtractResult({
			ok: false,
			errors: ['Model returned an empty spec.'],
			gaps: [{ behavior: 'Outbound Slack webhook', reason: 'Outside the WordPress surface.' }],
			stateContracts: [{ kind: 'meta', name: '_slack_sent', format: 'boolean' }],
		});
		expect(formatted).toContain('Could not extract a valid spec');
		expect(formatted).toContain('Outbound Slack webhook');
		expect(formatted).toContain('[meta] _slack_sent');
	});
});
