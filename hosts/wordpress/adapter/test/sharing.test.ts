import { describe, expect, it } from 'vitest';
import type { Build, Surface } from '@swissspidy/graft-core';
import { parseImportText, pickBundledBuild } from '../src/client/sharing.tsx';

const sampleSpec = `---
graft: 1
id: review-queue
host: wordpress
mount: { slot: admin.page }
permissions: [posts:read]
---

# Review queue

Lists pending posts.

## Acceptance criteria

- Pending posts are shown {#pending}
`;

const fakeBuild = (host: string, hash: string): Build =>
	({
		graft: 1,
		spec: { id: 'review-queue', hash: 'sha256:spec' },
		surface: { host, hostVersion: '7.1', hash },
		mount: { slot: 'admin.page' },
		data: {},
		ui: { protocol: 'a2ui/v0.9', catalogId: 'graft:wordpress', components: [] },
		events: {},
		checks: [],
		refs: { slot: 'admin.page', capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'test' },
	}) as Build;

describe('parseImportText', () => {
	it('parses a valid CustomizationBundle JSON string', () => {
		const raw = JSON.stringify({
			graft: 1,
			kind: 'customization',
			title: 'Review queue',
			spec: { source: sampleSpec, manifest: { graft: 1, id: 'review-queue' }, hash: 'sha256:abc' },
			builds: [{ build: fakeBuild('wordpress', 'sha256:s1'), verification: { passed: true } }],
		});
		const parsed = parseImportText(raw);
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			expect(parsed.value.kind).toBe('bundle');
			expect(parsed.value.source).toBe(sampleSpec);
			expect(parsed.value.builds).toHaveLength(1);
		}
	});

	it('parses a raw Markdown spec', () => {
		const parsed = parseImportText(sampleSpec);
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			expect(parsed.value.kind).toBe('spec');
			expect(parsed.value.source).toBe(sampleSpec);
			expect(parsed.value.builds).toEqual([]);
		}
	});

	it('rejects empty input, malformed JSON, and non-bundle JSON objects', () => {
		expect(parseImportText('   ').ok).toBe(false);
		expect(parseImportText('{not valid').ok).toBe(false);
		expect(parseImportText('{"graft":2,"kind":"customization"}').ok).toBe(false);
		expect(parseImportText('{"graft":1,"kind":"other"}').ok).toBe(false);
	});
});

describe('pickBundledBuild', () => {
	const surface = { graft: 1, host: 'wordpress', hostVersion: '7.1', hash: 'sha256:current', slots: {}, capabilities: {}, scopes: {} } as Surface & { hash: string };

	it('prefers an exact surface hash match and falls back to another build for the same host', () => {
		const oldWp = fakeBuild('wordpress', 'sha256:older');
		const currentWp = fakeBuild('wordpress', 'sha256:current');
		const emdash = fakeBuild('emdash', 'sha256:emdash');

		expect(pickBundledBuild([{ build: oldWp }, { build: currentWp }], surface)).toEqual({ build: currentWp, exact: true });
		expect(pickBundledBuild([{ build: emdash }, { build: oldWp }], surface)).toEqual({ build: oldWp, exact: false });
		expect(pickBundledBuild([{ build: emdash }], surface)).toBeNull();
	});
});
