import { describe, expect, it, vi } from 'vitest';
import { createDemoCustomizations } from '../src/demo-fixtures.ts';
import {
	createDemoBoardSurface,
	createWebHost,
	createWebReflect,
	decodeShareableBundle,
	encodeShareableBundle,
	exportBundle,
	forkCustomization,
	importBundle,
	inspectBundle,
	MAX_SHAREABLE_BUNDLE_BYTES,
	registerWebMcpTools,
	SHAREABLE_BUNDLE_HASH_KEY,
} from '../src/index.ts';

async function createSeededHost() {
	const surface = await createDemoBoardSurface();
	const host = createWebHost({
		surface,
		viewer: { id: 'alice', roles: ['member'] },
		handlers: {
			'tasks.list': () => ({
				tasks: [{ id: 't1', title: 'Audit gateway', status: 'open', priority: 'high' }],
			}),
			'tasks.update_status': (rawInput) => {
				const input = (rawInput ?? {}) as Record<string, unknown>;
				return {
					task: { id: String(input.id), title: 'Audit gateway', status: String(input.status), priority: 'high' },
				};
			},
		},
	});
	const { liveTaskQueue } = await createDemoCustomizations(surface);
	await host.install({
		id: liveTaskQueue.id,
		title: liveTaskQueue.title,
		source: liveTaskQueue.source,
		manifest: liveTaskQueue.bundle.spec.manifest,
		specHash: liveTaskQueue.bundle.spec.hash,
		build: liveTaskQueue.build,
		verification: liveTaskQueue.verification,
		grant: ['tasks:read', 'tasks:write'],
		status: 'active',
	});
	return { surface, host };
}

describe('shareable fork URL encoding and decoding', () => {
	it('round-trips a forked CustomizationBundle through #graft-bundle hash and verifies in ContractSandbox', async () => {
		const { surface, host } = await createSeededHost();
		const forked = await forkCustomization(host, 'live-task-queue', {
			id: 'live-task-queue-shared',
			title: 'Live Task Queue (Shared)',
		});
		expect(forked.ok).toBe(true);

		const payload = encodeShareableBundle(forked.bundle);
		expect(payload).toMatch(/^[A-Za-z0-9_-]+$/);

		const fullUrl = `https://example.test/graft/web/#${SHAREABLE_BUNDLE_HASH_KEY}=${payload}`;
		const decoded = decodeShareableBundle(fullUrl);
		expect(decoded.ok).toBe(true);
		expect(decoded.bundle?.spec.manifest.id).toBe('live-task-queue-shared');
		expect(decoded.bundle?.provenance?.forkedFrom?.hash).toBe(forked.bundle.provenance?.forkedFrom?.hash);

		const imported = await importBundle(surface, decoded.bundle!);
		expect(imported.ok).toBe(true);
		expect(imported.verification?.results.length).toBeGreaterThan(0);

		host.dispose();
	});

	it('rejects malformed payloads, oversized bundles, and object-valued titles with stable codes', async () => {
		const invalid = decodeShareableBundle('#graft-bundle=not!valid@base64');
		expect(invalid.ok).toBe(false);
		expect(invalid.diagnostics[0]?.code).toBe('bundle-share-invalid-encoding');

		const oversized = decodeShareableBundle(
			`#graft-bundle=${'A'.repeat(Math.ceil((MAX_SHAREABLE_BUNDLE_BYTES * 4) / 3) + 16)}`,
		);
		expect(oversized.ok).toBe(false);
		expect(oversized.diagnostics[0]?.code).toBe('bundle-share-too-large');

		const { surface, host } = await createSeededHost();
		const bundle = await exportBundle(host, 'live-task-queue');
		const objectTitleBundle = {
			...bundle,
			title: { malicious: true } as unknown as string,
		};
		const encodedObjectTitle = encodeShareableBundle(objectTitleBundle);
		const decodedObjectTitle = decodeShareableBundle(`#${SHAREABLE_BUNDLE_HASH_KEY}=${encodedObjectTitle}`);
		expect(decodedObjectTitle.ok).toBe(false);
		expect(decodedObjectTitle.diagnostics[0]?.code).toBe('bundle-invalid-title');

		// inspectBundle also sanitizes object-valued titles and tolerates null entries in bundle.builds.
		const inspected = inspectBundle(surface, {
			...objectTitleBundle,
			builds: [null as unknown as (typeof bundle.builds)[number], ...bundle.builds],
		});
		expect(typeof inspected.title).toBe('string');
		expect(inspected.title).toBe('Live Task Queue');

		const huge = {
			...bundle,
			title: 'x'.repeat(MAX_SHAREABLE_BUNDLE_BYTES + 100),
		};
		expect(() => encodeShareableBundle(huge)).toThrow(/exceeds shareable URL limit/);
		host.dispose();
	});
});

describe('createWebReflect and registerWebMcpTools', () => {
	it('returns read-only snapshots of surface, health, customizations, activity, and plain-English guide', async () => {
		const { surface, host } = await createSeededHost();
		const reflect = createWebReflect(host);

		expect(Object.isFrozen(reflect)).toBe(true);
		const snapSurface = reflect.surface();
		expect(snapSurface.hash).toBe(surface.hash);
		// Mutating the returned snapshot does not affect host.surface.
		(snapSurface as { host: string }).host = 'tampered';
		expect(host.surface.host).toBe('web');

		const items = reflect.customizations();
		expect(items).toHaveLength(1);
		expect(items[0]?.id).toBe('live-task-queue');
		expect(items[0]?.grant).toEqual(['tasks:read', 'tasks:write']);

		const health = reflect.health();
		expect(health.report.surfaceHash).toBe(surface.hash);
		expect(health.formatted).toContain('live-task-queue');

		const guide = reflect.guide();
		expect(guide).toContain(`Surface hash: ${surface.hash}`);
		expect(guide).toContain('live-task-queue');
		expect(guide).toContain('zero generated code');

		host.dispose();
	});

	it('registers via document.modelContext with AbortSignal cleanup and falls back to navigator.modelContext', async () => {
		const { host } = await createSeededHost();
		const registered = new Map<string, { execute: () => unknown; signal?: AbortSignal }>();
		const unregisterTool = vi.fn((name: string) => {
			registered.delete(name);
		});

		const origDocument = (globalThis as Record<string, unknown>).document;
		try {
			(globalThis as Record<string, unknown>).document = {
				modelContext: {
					registerTool(tool: { name: string; execute: () => unknown }, options?: { signal?: AbortSignal }) {
						registered.set(tool.name, { execute: tool.execute, signal: options?.signal });
					},
					unregisterTool,
				},
			};

			const dispose = registerWebMcpTools(host);
			expect([...registered.keys()].sort()).toEqual(['graft_describe_surface', 'graft_read_health']);
			const healthEntry = registered.get('graft_read_health')!;
			expect(healthEntry.signal).toBeInstanceOf(AbortSignal);
			expect(healthEntry.signal?.aborted).toBe(false);

			const healthRes = healthEntry.execute() as { report: { host: string } };
			expect(healthRes.report.host).toBe('web');

			const surfaceRes = registered.get('graft_describe_surface')!.execute() as { guide: string };
			expect(surfaceRes.guide).toContain('live-task-queue');

			dispose();
			expect(healthEntry.signal?.aborted).toBe(true);
			expect(unregisterTool).toHaveBeenCalledWith('graft_read_health');
			expect(unregisterTool).toHaveBeenCalledWith('graft_describe_surface');
			expect(registered.size).toBe(0);
		} finally {
			if (origDocument === undefined) {
				delete (globalThis as Record<string, unknown>).document;
			} else {
				(globalThis as Record<string, unknown>).document = origDocument;
			}
		}

		host.dispose();
	});

	it('handles Promise-based registerTool rejections without unhandled rejections and cleans up settled registrations', async () => {
		const { host } = await createSeededHost();
		const unregisterTool = vi.fn();
		const asyncDispose = vi.fn();
		const dispose = registerWebMcpTools(host, {
			modelContext: {
				registerTool(tool) {
					if (tool.name === 'graft_read_health') {
						return Promise.reject(new Error('already registered'));
					}
					return Promise.resolve(asyncDispose);
				},
				unregisterTool,
			},
		});

		await new Promise((r) => setTimeout(r, 10));
		dispose();
		expect(asyncDispose).toHaveBeenCalledTimes(1);
		expect(unregisterTool).toHaveBeenCalledTimes(1);
		expect(unregisterTool).toHaveBeenCalledWith('graft_describe_surface');

		host.dispose();
	});
});
