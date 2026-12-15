import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildHash, hashSpec, hashSurface, validateSpec, type Build, type Surface, type Verification } from '@swissspidy/graft-core';
import { exampleFixtures } from '../src/fixtures.ts';
import { paths } from '../src/playground.ts';
import type { WordPressSandbox } from '../src/sandbox.ts';
import { verifyInWordPress, type VerifyTarget } from '../src/verify.ts';

function fakeSandbox(id: number, onCall: (id: number) => Promise<void> | void, closed: number[]): WordPressSandbox {
	return {
		url: `http://127.0.0.1:${9500 + id}/graft-sandbox/`,
		async prepare() {},
		async reset() {
			await onCall(id);
		},
		async seed() {
			return { users: { editor: ['editor'] } };
		},
		async scopes() {
			return {};
		},
		async call() {
			return {};
		},
		async slotInstances() {
			return [{}];
		},
		async assert() {
			return { ok: true, actual: null };
		},
		async patch() {},
		async dump() {
			return {} as never;
		},
		async close() {
			closed.push(id);
		},
	};
}

function minimalTarget(id: string, surface: Surface): VerifyTarget {
	const source = `---
graft: 1
id: ${id}
host: wordpress
mount: { slot: dashboard.widget, title: ${id} }
permissions: [posts:read]
---

# ${id}

Test spec.

## Acceptance criteria

- Renders {#renders}
`;
	const validation = validateSpec(source, { surface });
	if (!validation.spec) {
		throw new Error(`Invalid test spec: ${validation.diagnostics.map((d) => d.message).join('; ')}`);
	}
	const spec = validation.spec;
	const build: Build = {
		graft: 1,
		spec: { id, hash: 'sha256:test' },
		surface: { host: 'wordpress', hostVersion: surface.hostVersion, hash: surface.hash! },
		mount: { slot: 'dashboard.widget' },
		data: {},
		ui: {
			protocol: 'a2ui/v0.9',
			catalogId: 'graft:wordpress',
			components: [{ id: 'root', component: 'Text', text: 'ok' }],
		},
		events: {},
		checks: [{ criterion: 'renders', fixtures: { users: [{ as: 'editor', role: 'editor' }] }, expect: [] }],
		refs: { slot: 'dashboard.widget', capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'test' },
	};
	return { build, spec, surface };
}

describe('verifyInWordPress', () => {
	it('runs multiple builds across a sandbox pool in order and closes every sandbox', async () => {
		const surface = JSON.parse(await readFile(join(paths.surfaces, '7.1.json'), 'utf8')) as Surface;
		const targets = ['one', 'two', 'three', 'four'].map((id) => minimalTarget(id, surface));
		let started = 0;
		let inFlight = 0;
		let maxInFlight = 0;
		const closed: number[] = [];

		const results = await verifyInWordPress(targets, {
			concurrency: 2,
			start: async () => {
				const id = ++started;
				return fakeSandbox(
					id,
					async () => {
						inFlight++;
						maxInFlight = Math.max(maxInFlight, inFlight);
						await new Promise((r) => setTimeout(r, 20));
						inFlight--;
					},
					closed,
				);
			},
		});

		expect(started).toBe(2);
		expect(maxInFlight).toBe(2);
		expect(results.map((r) => r.spec.id)).toEqual(['one', 'two', 'three', 'four']);
		expect(results.every((r) => r.passed)).toBe(true);
		expect(closed.sort()).toEqual([1, 2]);
	});

	it('closes started sandboxes when a check throws', async () => {
		const surface = JSON.parse(await readFile(join(paths.surfaces, '7.1.json'), 'utf8')) as Surface;
		const targets = ['one', 'two'].map((id) => minimalTarget(id, surface));
		let started = 0;
		const closed: number[] = [];

		await expect(
			verifyInWordPress(targets, {
				concurrency: 2,
				start: async () => {
					const id = ++started;
					return fakeSandbox(
						id,
						() => {
							throw new Error('boom');
						},
						closed,
					);
				},
			}),
		).rejects.toThrow('boom');

		expect(closed.length).toBe(started);
	});

	it('waits for pending sandbox startups to close before rejecting', async () => {
		const surface = JSON.parse(await readFile(join(paths.surfaces, '7.1.json'), 'utf8')) as Surface;
		const targets = ['one', 'two'].map((id) => minimalTarget(id, surface));
		let started = 0;
		const closed: number[] = [];
		let releaseSecond!: () => void;
		const secondReady = new Promise<void>((resolve) => {
			releaseSecond = resolve;
		});

		const run = verifyInWordPress(targets, {
			concurrency: 2,
			start: async () => {
				const id = ++started;
				if (id === 2) {
					await secondReady;
				}
				return fakeSandbox(
					id,
					() => {
						throw new Error('worker failed');
					},
					closed,
				);
			},
		});

		let settled = false;
		const caught = run.catch((error: unknown) => {
			settled = true;
			return error;
		});

		await new Promise((r) => setTimeout(r, 25));
		expect(settled).toBe(false);
		releaseSecond();

		const error = await caught;
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe('worker failed');
		expect(closed.sort()).toEqual([1, 2]);
	});
});

describe('exampleFixtures verification reuse', () => {
	it('reuses matching verification records without booting a sandbox', async () => {
		const surface = JSON.parse(await readFile(join(paths.surfaces, '7.1.json'), 'utf8')) as Surface;
		const surfaceHash = await hashSurface(surface);
		const dir = await mkdtemp(join(tmpdir(), 'graft-verifications-'));
		try {
			// Prepare a directory with valid records for every example build.
			const raw = await exampleFixtures();
			for (const [id, fixture] of Object.entries(raw)) {
				if (!fixture.build) {
					continue;
				}
				const build = fixture.build as unknown as Build;
				const record: Verification = {
					passed: true,
					build: await buildHash(build),
					spec: { id, hash: await hashSpec(fixture.source) },
					surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surfaceHash },
					results: build.checks.map((c, i) => ({ criterion: c.criterion, check: i, passed: true, failures: [] })),
					unchecked: [],
					verifiedAt: '2026-01-01T00:00:00.000Z',
				};
				await writeFile(join(dir, `${id}.json`), JSON.stringify(record));
			}

			// If any build were not reused, verifyInWordPress would try to boot Playground.
			const loaded = await exampleFixtures({ verifyAgainst: surface, verificationsDir: dir });
			const verifiedIds = Object.entries(loaded)
				.filter(([, f]) => f.build)
				.map(([id, f]) => ({ id, passed: f.verification?.passed, verifiedAt: f.verification?.verifiedAt }));
			expect(verifiedIds.length).toBeGreaterThan(0);
			expect(verifiedIds.every((v) => v.passed && v.verifiedAt === '2026-01-01T00:00:00.000Z')).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('re-verifies fixtures whose cached records are stale or non-objects', async () => {
		const surface = JSON.parse(await readFile(join(paths.surfaces, '7.1.json'), 'utf8')) as Surface;
		const surfaceHash = await hashSurface(surface);
		const dir = await mkdtemp(join(tmpdir(), 'graft-verifications-stale-'));
		try {
			const raw = await exampleFixtures();
			for (const [id, fixture] of Object.entries(raw)) {
				if (!fixture.build) {
					continue;
				}
				if (id === 'stale-drafts') {
					await writeFile(join(dir, `${id}.json`), 'null');
					continue;
				}
				const build = fixture.build as unknown as Build;
				const record: Verification = {
					passed: true,
					build: await buildHash(build),
					spec: { id, hash: id === 'waiting-posts' ? 'sha256:stale-spec' : await hashSpec(fixture.source) },
					surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surfaceHash },
					results: build.checks.map((c, i) => ({ criterion: c.criterion, check: i, passed: true, failures: [] })),
					unchecked: [],
					verifiedAt: '2026-01-01T00:00:00.000Z',
				};
				await writeFile(join(dir, `${id}.json`), JSON.stringify(record));
			}

			const verified: string[] = [];
			const loaded = await exampleFixtures({
				verifyAgainst: surface,
				verificationsDir: dir,
				verify: async (targets) => {
					return Promise.all(
						targets.map(async ({ build, spec }) => {
							verified.push(spec.manifest.id);
							return {
								passed: true,
								build: await buildHash(build),
								spec: { id: spec.manifest.id, hash: build.spec.hash },
								surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surfaceHash },
								results: build.checks.map((c, i) => ({ criterion: c.criterion, check: i, passed: true, failures: [] })),
								unchecked: [],
								verifiedAt: '2026-01-02T00:00:00.000Z',
							};
						}),
					);
				},
			});

			expect(verified.sort()).toEqual(['stale-drafts', 'waiting-posts']);
			expect(loaded['waiting-posts']?.verification?.verifiedAt).toBe('2026-01-02T00:00:00.000Z');
			expect(loaded['stale-drafts']?.verification?.verifiedAt).toBe('2026-01-02T00:00:00.000Z');
			expect(loaded['review-queue']?.verification?.verifiedAt).toBe('2026-01-01T00:00:00.000Z');
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
