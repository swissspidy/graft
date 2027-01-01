import { describe, expect, it } from 'vitest';
import {
	activateStagedFork,
	createDemoBoardSurface,
	createWebHost,
	exportBundle,
	forkCustomization,
	importBundle,
	inspectBundle,
} from '../src/index.ts';
import { createDemoCustomizations } from '../../fixtures/demo/shared.ts';

describe('browser-local Try & Remix / Fork flow', () => {
	it('exports, forks with provenance.forkedFrom, stages without auto-activating, inspects diffs, and activates only on explicit approval', async () => {
		const surface = await createDemoBoardSurface();
		const { liveTaskQueue, aiTriageBrief } = await createDemoCustomizations(surface);

		const host = createWebHost({
			surface,
			viewer: { id: 'alice', roles: ['member'] },
			handlers: {},
		});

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

		// 1. Export bundle JSON and re-import through ContractSandbox
		const exported = await exportBundle(host, 'live-task-queue');
		const imported = await importBundle(surface, JSON.stringify(exported));
		expect(imported.ok).toBe(true);
		expect(imported.verification?.passed).toBe(true);

		// Invalid JSON rejected with bundle-invalid-json
		const badJson = await importBundle(surface, '{not valid json');
		expect(badJson.ok).toBe(false);
		expect(badJson.diagnostics[0]?.code).toBe('bundle-invalid-json');

		// 2. Inspect AI bundle against existing non-AI customization
		const aiInspection = inspectBundle(surface, aiTriageBrief.bundle, host.get('live-task-queue'));
		expect(aiInspection.aiCapabilities).toEqual(['ai.summarize_tasks']);
		expect(aiInspection.addedScopes).toContain('ai.triage:read');

		// 3. Fork locally: attaches provenance.forkedFrom and stages preview WITHOUT activating
		const staged = await forkCustomization(host, 'live-task-queue', {
			id: 'live-task-queue-fork',
			title: 'My Remixed Queue',
			upstreamUrl: 'https://example.com/bundles/live-task-queue.json',
		});
		expect(staged.ok).toBe(true);
		expect(staged.staged).toBe(true);
		expect(staged.bundle.provenance?.forkedFrom).toEqual({
			hash: exported.spec.hash,
			specId: 'live-task-queue',
			title: 'Live Task Queue',
			url: 'https://example.com/bundles/live-task-queue.json',
		});
		expect(staged.bundle.provenance?.createdAt).toBeTruthy();
		expect(staged.inspection?.upstream.forked).toBe(true);
		expect(staged.inspection?.upstream.changed).toBe(false);
		// Must NOT auto-activate!
		expect(host.get('live-task-queue-fork')).toBeUndefined();

		// 4. Refuses activation without explicit approval of all required scopes
		const missingScope = await activateStagedFork(host, staged, {
			approvedScopes: ['tasks:read'], // missing tasks:write
		});
		expect(missingScope.ok).toBe(false);
		expect(missingScope.diagnostics[0]?.code).toBe('remix-scopes-not-approved');
		expect(host.get('live-task-queue-fork')).toBeUndefined();

		// 5. Activates cleanly with explicit scope approval and preserves provenance
		const activated = await activateStagedFork(host, staged, {
			approvedScopes: ['tasks:read', 'tasks:write'],
		});
		expect(activated.ok).toBe(true);
		expect(activated.customization?.status).toBe('active');
		expect(activated.customization?.provenance?.forkedFrom?.hash).toBe(exported.spec.hash);

		// Re-exporting the activated fork preserves provenance.forkedFrom
		const reExported = await exportBundle(host, 'live-task-queue-fork');
		expect(reExported.provenance?.forkedFrom?.hash).toBe(exported.spec.hash);

		// 6. Post-staging stealth UI mutation on staged.bundle MUST be rejected with bundle-build-hash-mismatch
		const tamperedStaged = structuredClone(staged);
		const components = (tamperedStaged.bundle.builds[0]!.build.ui as unknown as { components: Array<Record<string, unknown>> }).components;
		const heading = components.find((c) => c.component === 'Text');
		expect(heading).toBeTruthy();
		heading!.text = '## Tampered Heading After Staging';

		const tamperedActivation = await activateStagedFork(host, tamperedStaged, {
			approvedScopes: ['tasks:read', 'tasks:write'],
		});
		expect(tamperedActivation.ok).toBe(false);
		expect(tamperedActivation.diagnostics.some((d) => d.code === 'bundle-build-hash-mismatch')).toBe(true);

		// Even if an attacker also strips entry.verification.build, staged.verification.build mismatch still catches it!
		const strippedHashStaged = structuredClone(tamperedStaged);
		delete (strippedHashStaged.bundle.builds[0]!.verification as { build?: string }).build;
		const strippedActivation = await activateStagedFork(host, strippedHashStaged, {
			approvedScopes: ['tasks:read', 'tasks:write'],
		});
		expect(strippedActivation.ok).toBe(false);
		expect(strippedActivation.diagnostics.some((d) => d.code === 'bundle-build-hash-mismatch')).toBe(true);

		host.dispose();
	});
});
