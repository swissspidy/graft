import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { hashSpec, type Build, type Surface } from '@swissspidy/graft-core';
import { describeVersion } from '../src/plugin/describe.ts';
import { servable } from '../src/plugin/serve.ts';
import type { SpecRecord, Store } from '../src/plugin/store.ts';
import '../src/host/a2ui.ts';

// Tests run from the repository root.
const read = (path: string) => readFileSync(`${process.cwd()}/${path}`, 'utf8');
const surface = JSON.parse(read('hosts/emdash/adapter/surfaces/1.7.json')) as Surface;
const source = read('examples/emdash/specs/drafts-glance.md');
const current = JSON.parse(read('examples/emdash/builds/drafts-glance.json')) as Build;

async function storeWith(build: Build): Promise<{ store: Store; record: SpecRecord }> {
	const record: SpecRecord = {
		id: build.spec.id,
		title: 'Drafts at a glance',
		grant: [],
		versions: [{ n: 1, source, specHash: await hashSpec(source), state: 'active', build, scopes: [], createdAt: '2026-12-01T00:00:00Z' }],
	};
	return { store: { list: async () => [record] } as unknown as Store, record };
}

describe('serving after an update of Graft (ADR 0019)', () => {
	it('serves an active build in the UI protocol this Graft draws', async () => {
		const { store, record } = await storeWith(current);
		expect((await servable(store, surface)).map((s) => s.record.id)).toEqual([current.spec.id]);
		expect(JSON.stringify(describeVersion(record, surface))).not.toContain('earlier version of Graft');
	});

	it('does not serve one built for an earlier version, and says so until it is upgraded', async () => {
		const outdated: Build = { ...current, ui: { ...current.ui, protocol: 'a2ui/v0.9' } };
		const { store, record } = await storeWith(outdated);
		expect(await servable(store, surface)).toEqual([]);
		expect(describeVersion(record, surface)).toContainEqual({
			type: 'banner',
			variant: 'alert',
			description: 'Built for an earlier version of Graft, which drew customizations differently: not served until it is upgraded.',
		});
	});
});
