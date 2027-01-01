import { describe, expect, it } from 'vitest';
import { formatHealthReport, scrubHealthLocation, type HealthReport } from '../src/index.ts';
import { formatHealthReport as runtimeFormatHealthReport, scrubHealthLocation as runtimeScrubHealthLocation } from '../src/runtime.ts';

describe('scrubHealthLocation', () => {
	it('strips query parameters, fragments, and credentials from http(s) URLs', () => {
		expect(scrubHealthLocation('https://alice:s3cr3t@app.example.com:8443/board/42?token=abc&user=alice#section-2')).toBe(
			'https://app.example.com:8443/board/42',
		);
		expect(scrubHealthLocation('http://user@localhost:4490/tasks?session=xyz')).toBe('http://localhost:4490/tasks');
		expect(scrubHealthLocation('https://example.com/clean/path')).toBe('https://example.com/clean/path');
	});

	it('handles non-http URLs, protocol-relative URLs, passwords containing @, relative paths, and malformed strings without leaking secrets', () => {
		expect(scrubHealthLocation('chrome-extension://abcdefghijklmnop/options.html?key=123#tab')).toBe(
			'chrome-extension://abcdefghijklmnop/options.html',
		);
		expect(scrubHealthLocation('file:///tmp/secret-doc.html?token=leak#frag')).toBe('file:///tmp/secret-doc.html');
		expect(scrubHealthLocation('/wp-admin/edit.php?post_type=post&nonce=secret#top')).toBe('/wp-admin/edit.php');
		expect(scrubHealthLocation('https://admin:hunter2@bad host/path?token=leak#hash')).toBe('https://bad host/path');
		expect(scrubHealthLocation('//user:secret@example.com/a/b?token=123#frag')).toBe('//example.com/a/b');
		expect(scrubHealthLocation('http://user:p@ss@example.com:99999/a/b?token=123#frag')).toBe(
			'http://example.com:99999/a/b',
		);
		expect(scrubHealthLocation('custom://user:p@ss@host.example/path?secret=1#frag')).toBe('custom://host.example/path');
		expect(scrubHealthLocation('file://user:p@ss@host/etc/passwd?a=1#b')).toBe('file://host/etc/passwd');
		expect(scrubHealthLocation('https://user:p@ss@bad host/path?token=1#frag')).toBe('https://bad host/path');
		expect(scrubHealthLocation('//example.com/users/alice@example.com?token=1')).toBe(
			'//example.com/users/alice@example.com',
		);
		expect(scrubHealthLocation('?token=secret#frag')).toBe('');
		expect(scrubHealthLocation('   ')).toBe('');
		// Backslash inside password on fallback/opaque paths must still scrub credentials completely.
		expect(scrubHealthLocation('http://user:pa\\ss@host/path?t=1#f')).toBe('http://host/path');
		expect(scrubHealthLocation('//user:pa\\ss@host/path?t=1#f')).toBe('//host/path');
		expect(scrubHealthLocation('custom://user:pa\\ss@host/path?t=1#f')).toBe('custom://host/path');
		expect(scrubHealthLocation('http://user:pass@evil.com\\@host/path?t=1#f')).toBe('http://evil.com/@host/path');
	});

	it('handles blob:, view-source:, and filesystem: nested URLs without duplicating origins or leaking credentials', () => {
		expect(scrubHealthLocation('blob:https://app.example/550e8400-e29b-41d4-a716-446655440000?tok=secret#frag')).toBe(
			'blob:https://app.example/550e8400-e29b-41d4-a716-446655440000',
		);
		expect(scrubHealthLocation('blob:https://user:pass@app.example/id?q=1#h')).toBe('blob:https://app.example/id');
		expect(scrubHealthLocation('view-source:https://user:p@host/path?token=1#frag')).toBe('view-source:https://host/path');
		expect(scrubHealthLocation('filesystem:https://user:p@host/temporary/file.txt?k=1#f')).toBe(
			'filesystem:https://host/temporary/file.txt',
		);
	});

	it('is re-exported identically from @swissspidy/graft-core/runtime', () => {
		expect(runtimeScrubHealthLocation).toBe(scrubHealthLocation);
		expect(runtimeFormatHealthReport).toBe(formatHealthReport);
	});
});

describe('formatHealthReport', () => {
	it('renders a concise plain-English report covering serving, refusals, drift, trigger failures, check audits, and notes', () => {
		const report: HealthReport = {
			graft: 1,
			host: 'web',
			hostVersion: '1.2.0',
			generatedAt: '2026-12-30T12:00:00.000Z',
			surfaceHash: 'sha256:abcdef0123456789',
			safeMode: false,
			triggersPaused: true,
			refusalsByCode: {
				graft_not_granted: 2,
				graft_ai_not_configured: 1,
			},
			driftEvents: [
				{
					at: '2026-12-30T11:55:00.000Z',
					kind: 'capability',
					symbol: 'tasks.list',
					location: 'https://user:pass@app.example/boards?token=secret#top',
					details: ['missing required field "status"'],
				},
			],
			customizations: [
				{
					id: 'live-task-queue',
					title: 'Live Task Queue',
					version: 3,
					specHash: 'sha256:spec1',
					buildHash: 'sha256:build1',
					status: 'active',
					serving: true,
					notServedReason: null,
					refusalsByCode: { graft_not_granted: 2 },
					checkAudit: { errors: 0, warnings: 1, codes: ['check-audience-gap'] },
				},
				{
					id: 'stale-cleanup',
					title: 'Stale Cleanup',
					status: 'suspended',
					serving: false,
					notServedReason: { code: 'not_granted', message: 'Scope tasks:write was revoked.' },
					refusalsByCode: {},
					driftEvents: [
						{
							at: '2026-12-30T11:58:00.000Z',
							kind: 'slot',
							symbol: 'board.sidebar',
							location: 'https://app.example/workspace?secret=1',
							details: ['anchor selector missing'],
						},
					],
					triggerFailures: [
						{
							at: '2026-12-30T11:59:00.000Z',
							trigger: 'nightly-archive',
							code: 'graft_not_granted',
							message: 'Missing scope tasks:write',
							paused: true,
						},
					],
				},
			],
			notes: ['Incognito activity is excluded from this report.'],
		};

		const text = formatHealthReport(report);
		expect(text.endsWith('\n')).toBe(true);
		expect(text).toContain('Graft health on web 1.2.0');
		expect(text).toContain('Generated: 2026-12-30T12:00:00.000Z');
		expect(text).toContain('Surface: sha256:abcdef0123456789');
		expect(text).toContain('Safe mode: off');
		expect(text).toContain('Triggers: paused');
		expect(text).toContain('Refusals: graft_ai_not_configured=1, graft_not_granted=2');
		expect(text).toContain('Drift events (1):');
		expect(text).toContain('capability tasks.list (https://app.example/boards): missing required field "status"');
		expect(text).toContain('Customizations (1/2 serving):');
		expect(text).toContain('- live-task-queue (Live Task Queue) v3: active, serving');
		expect(text).toContain('Check audit: 0 error(s), 1 warning(s) (check-audience-gap)');
		expect(text).toContain('- stale-cleanup (Stale Cleanup): suspended, not serving');
		expect(text).toContain('Not served: [not_granted] Scope tasks:write was revoked.');
		expect(text).toContain('slot board.sidebar (https://app.example/workspace): anchor selector missing');
		expect(text).toContain('nightly-archive [graft_not_granted]: Missing scope tasks:write (paused)');
		expect(text).toContain('Incognito activity is excluded from this report.');
		// Defense-in-depth: credentials, query params, and fragments must never appear.
		expect(text).not.toContain('pass@');
		expect(text).not.toContain('token=secret');
		expect(text).not.toContain('secret=1');
		expect(text).not.toContain('#top');
	});

	it('renders minimal safe-mode empty report cleanly', () => {
		const report: HealthReport = {
			graft: 1,
			host: 'chrome',
			generatedAt: '2026-12-30T12:00:00.000Z',
			surfaceHash: null,
			safeMode: true,
			refusalsByCode: {},
			driftEvents: [],
			customizations: [],
		};

		const text = formatHealthReport(report);
		expect(text.endsWith('\n')).toBe(true);
		expect(text).toContain('Graft health on chrome');
		expect(text).toContain('Surface: none recorded');
		expect(text).toContain('Safe mode: ON (no customization is served or run)');
		expect(text).toContain('Refusals: none');
		expect(text).toContain('Customizations: none');
	});

	it('omits empty parentheses for query-only locations and scrubs protocol-relative credentials in drift lines', () => {
		const report: HealthReport = {
			graft: 1,
			host: 'web',
			generatedAt: '2026-12-30T12:00:00.000Z',
			safeMode: false,
			refusalsByCode: {},
			driftEvents: [
				{
					at: '2026-12-30T11:55:00.000Z',
					kind: 'slot',
					symbol: 's1',
					location: '?token=secret#frag',
					details: ['missing'],
				},
				{
					at: '2026-12-30T11:56:00.000Z',
					kind: 'slot',
					symbol: 's2',
					location: '//user:secret@example.com/a/b?token=123#frag',
					details: ['moved'],
				},
			],
			customizations: [],
		};
		const text = formatHealthReport(report);
		expect(text).toContain('- [2026-12-30T11:55:00.000Z] slot s1: missing');
		expect(text).not.toContain('()');
		expect(text).toContain('- [2026-12-30T11:56:00.000Z] slot s2 (//example.com/a/b): moved');
		expect(text).not.toContain('secret');
	});
});
