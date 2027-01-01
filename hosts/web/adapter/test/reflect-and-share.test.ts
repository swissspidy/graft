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

	it('rejects malformed payloads and oversized bundles with stable diagnostic codes', async () => {
		const invalid = decodeShareableBundle('#graft-bundle=not!valid@base64');
		expect(invalid.ok).toBe(false);
		expect(invalid.diagnostics[0]?.code).toBe('bundle-share-invalid-encoding');

		const oversized = decodeShareableBundle(
			`#graft-bundle=${'A'.repeat(Math.ceil((MAX_SHAREABLE_BUNDLE_BYTES * 4) / 3) + 16)}`,
		);
		expect(oversized.ok).toBe(false);
		expect(oversized.diagnostics[0]?.code).toBe('bundle-share-too-large');

		const { host } = await createSeededHost();
		const bundle = await exportBundle(host, 'live-task-queue');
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

	it('registers and cleans up read-only WebMCP tools when navigator.modelContext is present', async () => {
		const { host } = await createSeededHost();
		const registered = new Map<string, { execute: () => unknown }>();
		const unregisterTool = vi.fn((name: string) => {
			registered.delete(name);
		});
		const dispose = registerWebMcpTools(host, {
			modelContext: {
				registerTool(tool) {
					registered.set(tool.name, tool);
				},
				unregisterTool,
			},
		});

		expect([...registered.keys()].sort()).toEqual(['graft_describe_surface', 'graft_read_health']);
		const healthRes = registered.get('graft_read_health')!.execute() as { report: { host: string } };
		expect(healthRes.report.host).toBe('web');

		const surfaceRes = registered.get('graft_describe_surface')!.execute() as { guide: string };
		expect(surfaceRes.guide).toContain('live-task-queue');

		dispose();
		expect(unregisterTool).toHaveBeenCalledWith('graft_read_health');
		expect(unregisterTool).toHaveBeenCalledWith('graft_describe_surface');
		expect(registered.size).toBe(0);

		host.dispose();
	});
});
