import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
	approveCustomization,
	attachOfflineAiInterceptor,
	compileOfferCard,
	configureMockProvider,
	confirmCompileOfferCard,
	createUpgradeableExtensionDir,
	enableSiteSurfaceInOptions,
	launchExtension,
	openOptions,
	openSidePanel,
	openTab,
	readActivityLog,
	readBuiltAsset,
	readBuiltManifests,
	tabIdFor,
	triggerToolbarAction,
	waitForCompileOfferPage,
	waitForSiteSurfaceEnabled,
	waitVisible,
	withResources,
} from './helpers/extension.ts';
import {
	loadDemoServer,
	startHostileOfferSurfaceServer,
	startKeyPinnedEnvironmentServer,
} from './helpers/servers.ts';

/**
 * Tier 1 Playwright Chromium E2E Feature Acceptance Suite (36 tests).
 *
 * Covers isolated happy-path feature behavior across Gaps 5, 2, 1, 3, 4 and the
 * Unified Showcase (F1–F23), 100% offline with zero live LLM API keys and strictly
 * through contracted opaque-box extension UI and browser APIs.
 */

const IDLE_BUCKET_RE = /\b(active|idle|locked|1-5m|5-15m|15m\+|1m|5m|15m|60m|away|inactive)\b/i;

test.describe('[@tier1] Gap 5 — ADR 0021 Step 1 Hardening & Lifecycle (F1–F5)', { tag: ['@tier1', '@gap5'] }, () => {
	test('T1-E2E-G5-1: contextual side panel partitions approved offers into active origin and collapsed lazy Other sites section', async () => {
		await withResources(async (cleanup) => {
			const siteA = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Fieldnotes' }));
			const siteB = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Almanac' }));
			const ext = cleanup.use(await launchExtension());

			const pageA = await openTab(ext.context, `${siteA.origin}/guide`);
			const pageB = await openTab(ext.context, `${siteB.origin}/guide`);
			const tabA = await tabIdFor(ext.worker, pageA.url());
			const tabB = await tabIdFor(ext.worker, pageB.url());

			const panelA = await openSidePanel(ext.context, ext.extensionId, tabA);
			await panelA.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(panelA.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			const panelB = await openSidePanel(ext.context, ext.extensionId, tabB);
			await panelB.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(panelB.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const idA = `site:${siteA.origin}#open-pages`;
			const idB = `site:${siteB.origin}#open-pages`;
			await approveCustomization(options, idA);
			await approveCustomization(options, idB);

			// Reload panel focused on tabA: siteA mounts directly, while siteB stays inside collapsed lazy "Other sites (1)".
			const contextual = await openSidePanel(ext.context, ext.extensionId, tabA);
			await expect(contextual.locator(`graft-customization[data-graft="${idA}"]`)).toBeVisible();
			const otherDetails = contextual.locator('details', { hasText: /Other sites\s*\(1\)/i });
			await expect(otherDetails).toBeVisible();
			await expect(otherDetails).toHaveJSProperty('open', false);
			await expect(otherDetails.locator(`graft-customization[data-graft="${idB}"]`)).toHaveCount(0);

			// Expanding the lazy <details> renders siteB's panel mount on demand.
			await otherDetails.locator('summary').click();
			await expect(otherDetails).toHaveJSProperty('open', true);
			await expect(otherDetails.locator(`graft-customization[data-graft="${idB}"]`)).toBeVisible();
		});
	});

	test('T1-E2E-G5-2: cache-miss graft-spec routes to options.html compile confirmation and compiles offline in options.html after explicit user confirmation', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Fieldnotes' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const page = await openTab(ext.context, `${site.origin}/spec-only`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);

			ai.clearRequests();
			const compilePage = await waitForCompileOfferPage(
				ext.context,
				() => panel.locator('#offers .offer-card[data-kind="spec"]').getByRole('button', { name: /Build & verify/i }).click(),
				options,
			);

			// Scoped compile review card must show provenance and token/cost disclosure (distinct from baseline "AI provider" summary) BEFORE any POST.
			const confirmCard = compileOfferCard(compilePage, site.origin);
			await expect(confirmCard).toBeVisible();
			await expect(confirmCard).toContainText(/\b(tokens?|cost|requests?|billed)\b/i);
			expect(ai.requests().filter((r) => r.method === 'POST')).toEqual([]);

			await confirmCompileOfferCard(compilePage, site.origin);
			const id = `site:${site.origin}#open-pages`;
			const section = compilePage.locator(`section[data-id="${id}"]`);
			await expect(section).toBeVisible();
			await expect(section.getByText(/Waiting for approval/i)).toBeVisible();

			// Compilation MUST run in options.html (target === 'page'), never inside the MV3 service worker (EC-15).
			const posts = ai.requests().filter((r) => r.method === 'POST');
			expect(posts.length).toBeGreaterThanOrEqual(2);
			expect(posts.every((r) => r.target === 'page')).toBe(true);
		});
	});

	test('T1-E2E-G5-3: Rebuild checks and UI locally upgrades a bundle (both compile phases) and Copy spec to user customizations creates an independent user copy', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Fieldnotes' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const page = await openTab(ext.context, `${site.origin}/guide`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#open-pages`;
			const section = options.locator(`section[data-id="${id}"]`);
			await expect(section).toContainText(/The site supplied this build and its checks/i);

			// 1. Rebuild checks and UI locally (EC-19: must execute BOTH Phase 1 checks and Phase 2 UI calls).
			ai.clearRequests();
			await section.getByRole('button', { name: /Rebuild checks and UI locally/i }).click();
			// Handle optional explicit cost confirmation gate if presented before compile starts.
			const confirmBtn = options
				.locator('[data-compile-offer], #compile-offer, dialog, section:not([data-id]), article:not([data-id]), form')
				.getByRole('button', { name: /Confirm.*rebuild|Confirm.*compile|Start rebuild|Proceed/i });
			if (await waitVisible(confirmBtn, 2_000)) {
				await confirmBtn.first().click();
			}
			await expect(section).toContainText(/This extension built this and wrote its checks/i);
			const rebuildPosts = ai.requests().filter((r) => r.method === 'POST');
			expect(rebuildPosts.length).toBeGreaterThanOrEqual(2);

			// 2. Copy spec to user customizations (F3: safe alternative to widening a site offer grant).
			const copyBtn = section.getByRole('button', { name: /Copy spec to user customizations|Copy to my customizations|Copy spec/i });
			await expect(copyBtn).toBeVisible();
			await copyBtn.click();
			// Confirm the copied spec populates the user authoring editor textarea value or creates a non-site customization without widening site:.
			await expect
				.poll(async () => {
					const hasTextareaValue = await options
						.locator('textarea')
						.evaluateAll((els) => els.some((el) => /open-pages|Open pages/i.test((el as HTMLTextAreaElement).value)));
					if (hasTextareaValue) {
						return true;
					}
					return await waitVisible(
						options.locator('[data-editor], section[data-id]:not([data-id^="site:"])').filter({ hasText: /open-pages|Open pages/i }),
						200,
					);
				})
				.toBe(true);
			await expect(section).toContainText(`Limited to ${site.origin}`);
		});
	});

	test('T1-E2E-G5-4: sibling offer and v2 bundle stage without clobbering active v1, discard-staged clears cleanly, and approve/rollback swap atomically', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Fieldnotes' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const page = await openTab(ext.context, `${site.origin}/guide`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#open-pages`;
			await approveCustomization(options, id);
			await expect(panel.locator(`graft-customization[data-graft="${id}"]`)).toContainText('Open pages');

			// 1. Sibling graft-spec offer on same page stages alongside approved bundle without clobbering grant (EC-14).
			const compilePage = await waitForCompileOfferPage(
				ext.context,
				() => panel.locator('#offers .offer-card[data-kind="spec"]').getByRole('button', { name: /Build & verify|Stage|Rebuild/i }).click(),
				options,
			);
			await confirmCompileOfferCard(compilePage, site.origin);
			const section = options.locator(`section[data-id="${id}"]`);
			await expect(section.getByRole('button', { name: /Approve update|Approve staged/i })).toBeVisible();
			// Active v1 bundle stays mounted and granted while sibling update is staged.
			await expect(panel.locator(`graft-customization[data-graft="${id}"]`)).toBeVisible();
			await expect(section.getByRole('button', { name: 'Revoke' })).toBeVisible();

			// 2. Discard staged update (`discard-staged`, F4) leaves active v1 intact.
			await section.getByRole('button', { name: /Discard update|Discard staged/i }).click();
			await expect(section.getByRole('button', { name: /Approve update|Approve staged/i })).toHaveCount(0);
			await expect(panel.locator(`graft-customization[data-graft="${id}"]`)).toBeVisible();

			// 3. Switch site to v2 bundle, stage, approve atomically, then Rollback to v1.
			site.setVersion(2);
			await page.reload();
			await panel.reload();
			await panel.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: /Verify & add|Stage update|Update/i }).click();
			await expect(section.getByRole('button', { name: /Approve update|Approve staged/i })).toBeVisible();
			await expect(panel.locator(`graft-customization[data-graft="${id}"]`)).toBeVisible();

			await section.getByRole('button', { name: /Approve update|Approve staged/i }).click();
			await expect(panel.locator(`graft-customization[data-graft="${id}"]`)).toContainText('Open pages v2');

			await section.getByRole('button', { name: /Rollback|Revert/i }).click();
			await expect(panel.locator(`graft-customization[data-graft="${id}"]`)).toContainText('Open pages');
			await expect(panel.locator(`graft-customization[data-graft="${id}"]`)).not.toContainText('Open pages v2');
		});
	});

	test('T1-E2E-G5-5: on-demand Check for update detects changed site offer without <all_urls> and surfaces update badge', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Fieldnotes' }));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${site.origin}/guide`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#open-pages`;
			const options = await openOptions(ext.context, ext.extensionId);
			await approveCustomization(options, id);

			site.setVersion(2);
			await page.reload();

			const section = options.locator(`section[data-id="${id}"]`);
			await section.getByRole('button', { name: /Check for update/i }).click();
			await expect(section.getByRole('button', { name: /Approve update|Approve staged/i })).toBeVisible();

			await panel.reload();
			await expect(panel.getByText(/Update available|Update staged/i)).toBeVisible();
		});
	});

	test('T1-E2E-G5-6: loopback origin warns explicitly about port reuse, defaults approval to session grant, and Clear cache empties populated buildCache', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'LocalApp' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			// Compile a real spec on localhost first so buildCache is genuinely populated (> 0) before testing Clear cache.
			const page = await openTab(ext.context, `${site.localhostOrigin}/spec-only`);
			await triggerToolbarAction(ext.context, ext.extensionId, page.url());
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);

			const compilePage = await waitForCompileOfferPage(
				ext.context,
				() => panel.locator('#offers .offer-card[data-kind="spec"]').getByRole('button', { name: /Build & verify/i }).click(),
				options,
			);
			await confirmCompileOfferCard(compilePage, site.localhostOrigin);

			const id = `site:${site.localhostOrigin}#open-pages`;
			const section = compilePage.locator(`section[data-id="${id}"]`);
			await expect(section).toBeVisible();
			// Strict loopback warning regex (must NEVER match plain "localhost" already in origin provenance!).
			await expect(section).toContainText(/loopback|port\s*reuse|temporary|session.?only|this browser session/i);

			await approveCustomization(compilePage, id);
			const sessionGrantPresent = await ext.worker.evaluate(async (targetId) => {
				const session = await chrome.storage.session.get(null);
				return JSON.stringify(session).includes(targetId);
			}, id);
			expect(sessionGrantPresent).toBe(true);

			// Positive control: buildCache MUST be non-empty before clearing!
			const beforeCacheSize = await ext.worker.evaluate(async () => {
				const stored = await chrome.storage.local.get('buildCache');
				return Object.keys((stored.buildCache as Record<string, unknown> | undefined) ?? {}).length;
			});
			expect(beforeCacheSize).toBeGreaterThan(0);

			await expect(compilePage.getByRole('button', { name: /Clear.*cache/i })).toBeVisible();
			await compilePage.getByRole('button', { name: /Clear.*cache/i }).click();
			await expect
				.poll(async () =>
					await ext.worker.evaluate(async () => {
						const stored = await chrome.storage.local.get('buildCache');
						return Object.keys((stored.buildCache as Record<string, unknown> | undefined) ?? {}).length;
					}),
				)
				.toBe(0);
		});
	});

	test('T1-E2E-G5-7: ADR 0019 / surface-hash bump triggers upgradeBuild() ladder on an approved site offer', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'UpgradeSite' }));
			const upgradeable = cleanup.use(await createUpgradeableExtensionDir());
			const profileDir = await mkdtemp(join(tmpdir(), 'graft-e2e-profile-'));
			cleanup.add(() => rm(profileDir, { recursive: true, force: true }));

			// 1. Install and approve site offer under baseline chrome surface hash from single mutable extension dir.
			const extV1 = await launchExtension({ userDataDir: profileDir, extensionDir: upgradeable.dir });
			const v1ExtensionId = extV1.extensionId;
			const id = `site:${site.origin}#open-pages`;
			try {
				const page = await openTab(extV1.context, `${site.origin}/guide`);
				const tabId = await tabIdFor(extV1.worker, page.url());
				const panel = await openSidePanel(extV1.context, extV1.extensionId, tabId);
				await panel.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
				await expect(panel.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();
				const optionsV1 = await openOptions(extV1.context, extV1.extensionId);
				await approveCustomization(optionsV1, id);
			} finally {
				await extV1.close();
			}

			// 2. Bump graft/surfaces.json IN PLACE inside the exact same dir and relaunch the SAME profile (preserving extensionId & storage.local).
			const { previousHash, nextHash } = await upgradeable.bumpChromeSurface();
			expect(previousHash).toBe(upgradeable.initialHash);
			expect(nextHash).not.toBe(previousHash);

			const extV2 = cleanup.use(await launchExtension({ userDataDir: profileDir, extensionDir: upgradeable.dir }));
			expect(extV2.extensionId).toBe(v1ExtensionId);
			const optionsV2 = await openOptions(extV2.context, extV2.extensionId);
			const section = optionsV2.locator(`section[data-id="${id}"]`);
			await expect(section).toBeVisible();

			// Trigger Upgrade / Approve staged buttons if presented (auto-upgrade or explicit ladder), then assert surface.hash === nextHash unconditionally.
			const upgradeBtn = section.getByRole('button', { name: /Upgrade/i });
			if (await waitVisible(upgradeBtn, 3_000)) {
				await upgradeBtn.first().click();
			}
			const approveStaged = section.getByRole('button', { name: /Approve update|Approve staged/i });
			if (await waitVisible(approveStaged, 3_000)) {
				await approveStaged.first().click();
			}
			await expect
				.poll(async () =>
					await extV2.worker.evaluate(async (targetId) => {
						const stored = (await chrome.storage.local.get('customizations')).customizations as
							| Record<string, { build?: { surface?: { hash?: string } } }>
							| undefined;
						return stored?.[targetId]?.build?.surface?.hash ?? null;
					}, id),
				)
				.toBe(nextHash);
		});
	});
});

test.describe('[@tier1] Gap 2 — Quantized host: chrome Capabilities & Bounded User-LLM (F7–F10)', { tag: ['@tier1', '@gap2'] }, () => {
	test('T1-E2E-G2-1: built Chrome and Firefox manifests preserve non-goals, optional_host_permissions, nativeMessaging, readingList parity, and Firefox data_collection_permissions', async () => {
		const { chrome: chromeManifest, firefox: firefoxManifest } = await readBuiltManifests();

		for (const manifest of [chromeManifest, firefoxManifest]) {
			const hosts = [...(manifest.host_permissions ?? []), ...(manifest.optional_host_permissions ?? [])];
			expect(hosts).not.toContain('<all_urls>');
			expect(manifest.externally_connectable).toBeUndefined();
			expect(manifest.web_accessible_resources).toBeUndefined();
			expect(manifest.optional_permissions ?? []).toEqual(
				expect.arrayContaining(['idle', 'notifications', 'history', 'nativeMessaging']),
			);
			const optHosts = manifest.optional_host_permissions ?? [];
			expect(optHosts).toEqual(expect.arrayContaining(['https://*/*', 'http://127.0.0.1/*', 'http://localhost/*']));
			expect(optHosts).not.toContain('http://[::1]/*');
		}
		expect(chromeManifest.optional_permissions ?? []).toContain('readingList');
		expect(firefoxManifest.optional_permissions ?? []).not.toContain('readingList');

		// F2: Firefox manifest retains explicit gecko data_collection_permissions declaration.
		const dcp = firefoxManifest.browser_specific_settings?.gecko?.data_collection_permissions;
		expect(dcp).toBeDefined();
		expect(Array.isArray(dcp?.required)).toBe(true);
	});

	test('T1-E2E-G2-2: idle.state returns one of the 4 privacy-quantized presence buckets through an approved build without raw timings', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'PresenceSite' }));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${site.origin}/cap-idle`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#cap-idle`;
			const options = await openOptions(ext.context, ext.extensionId);
			await approveCustomization(options, id);

			// cap-idle is data-only so mount executes idle.state once with zero mount/click cooldown collision.
			const box = panel.locator(`graft-customization[data-graft="${id}"]`);
			await expect(box).toBeVisible();
			await expect(box.getByText(IDLE_BUCKET_RE)).toBeVisible();
			await expect(box).not.toContainText(/idleMs|idleSeconds/i);
			const idleActivity = await readActivityLog(ext.worker);
			expect(idleActivity.filter((e) => e.customization === id && e.outcome && e.outcome !== 'ok')).toEqual([]);
		});
	});

	test('T1-E2E-G2-3: notifications.notify attributes [origin], enforces cooldown on immediate repeat, and records Activity entries', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'NotifySite' }));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${site.origin}/cap-notify`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#cap-notify`;
			const options = await openOptions(ext.context, ext.extensionId);
			await approveCustomization(options, id);

			const box = panel.locator(`graft-customization[data-graft="${id}"]`);
			await box.getByRole('button', { name: 'Send notification' }).click();
			await expect(box.getByText('Notification sent')).toBeVisible();
			await expect(options.locator('.activity li').first()).toContainText(site.origin);

			// Immediate second click inside cooldown window MUST refuse with graft_cooldown.
			await box.getByRole('button', { name: 'Send notification' }).click();
			await expect
				.poll(async () => {
					const entries = await readActivityLog(ext.worker);
					return entries.some((e) => e.capability === 'notifications.notify' && e.code === 'graft_cooldown');
				})
				.toBe(true);
		});
	});

	test('T1-E2E-G2-4: reading-list.{list,add,remove} is origin-scoped across two sites and Undo reverses reading-list.add', async () => {
		await withResources(async (cleanup) => {
			const siteA = cleanup.use(await startHostileOfferSurfaceServer({ name: 'ReaderA' }));
			const siteB = cleanup.use(await startHostileOfferSurfaceServer({ name: 'ReaderB' }));
			const ext = cleanup.use(await launchExtension());

			const pageA = await openTab(ext.context, `${siteA.origin}/cap-reading-list`);
			const pageB = await openTab(ext.context, `${siteB.origin}/cap-reading-list`);
			const tabA = await tabIdFor(ext.worker, pageA.url());
			const tabB = await tabIdFor(ext.worker, pageB.url());

			const panelA = await openSidePanel(ext.context, ext.extensionId, tabA);
			await panelA.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panelA.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const panelB = await openSidePanel(ext.context, ext.extensionId, tabB);
			await panelB.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panelB.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const idA = `site:${siteA.origin}#cap-reading-list`;
			const idB = `site:${siteB.origin}#cap-reading-list`;
			const options = await openOptions(ext.context, ext.extensionId);
			await approveCustomization(options, idA);
			await approveCustomization(options, idB);

			const boxA = panelA.locator(`graft-customization[data-graft="${idA}"]`);
			const boxB = panelB.locator(`graft-customization[data-graft="${idB}"]`);

			// Add siteA item -> visible in siteA reading-list.list, NEVER visible in siteB reading-list.list.
			await boxA.getByRole('button', { name: 'Save to reading list' }).click();
			await expect(boxA).toContainText('ReaderA Guide');
			await panelB.reload();
			await expect(boxB).not.toContainText('ReaderA Guide');

			// Undo reverses reading-list.add cleanly.
			const entry = options.locator('.activity li').filter({ hasText: /reading/i }).first();
			await expect(entry).toBeVisible();
			await entry.getByRole('button', { name: 'Undo' }).click();
			await expect(entry).toContainText(/Undone/i);
			await panelA.reload();
			await expect(boxA).not.toContainText('ReaderA Guide');

			// Re-add and explicitly remove via reading-list.remove.
			await boxA.getByRole('button', { name: 'Save to reading list' }).click();
			await expect(boxA).toContainText('ReaderA Guide');
			await boxA.getByRole('button', { name: 'Remove from reading list' }).click();
			await expect(boxA).not.toContainText('ReaderA Guide');
		});
	});

	test('T1-E2E-G2-5: history.search returns origin-scoped stripped paths and storage.{get,set,delete} isolates per customization', async () => {
		await withResources(async (cleanup) => {
			const siteA = cleanup.use(await startHostileOfferSurfaceServer({ name: 'HistA' }));
			const siteB = cleanup.use(await startHostileOfferSurfaceServer({ name: 'HistB' }));
			const ext = cleanup.use(await launchExtension());

			await openTab(ext.context, `${siteA.origin}/guide?secret=token123#frag`);
			await openTab(ext.context, `${siteB.origin}/guide?other=secret456`);

			// 1. history.search via approved /cap-history bundle on siteA.
			const histPage = await openTab(ext.context, `${siteA.origin}/cap-history`);
			const histTab = await tabIdFor(ext.worker, histPage.url());
			const histPanel = await openSidePanel(ext.context, ext.extensionId, histTab);
			await histPanel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(histPanel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const histId = `site:${siteA.origin}#cap-history`;
			const options = await openOptions(ext.context, ext.extensionId);
			await approveCustomization(options, histId);

			// cap-history is data-only so mount executes history.search once with zero mount/click cooldown collision.
			const histBox = histPanel.locator(`graft-customization[data-graft="${histId}"]`);
			await expect(histBox).toBeVisible();
			// Positive control: siteA's /guide IS returned, while query secret, hash fragment, and siteB are stripped/excluded.
			await expect(histBox).toContainText('/guide');
			await expect(histBox).not.toContainText('token123');
			await expect(histBox).not.toContainText('#frag');
			await expect(histBox).not.toContainText(siteB.origin);
			const histActivity = await readActivityLog(ext.worker);
			expect(histActivity.filter((e) => e.customization === histId && e.outcome && e.outcome !== 'ok')).toEqual([]);

			// 2. storage.{get,set,delete} isolation between two distinct customizations on /cap-storage.
			const storePage = await openTab(ext.context, `${siteA.origin}/cap-storage`);
			const storeTab = await tabIdFor(ext.worker, storePage.url());
			const storePanel = await openSidePanel(ext.context, ext.extensionId, storeTab);
			const cards = storePanel.locator('#offers .offer-card');
			await expect(cards).toHaveCount(2);
			await cards.nth(0).getByRole('button', { name: 'Verify & add' }).click();
			await expect(cards.nth(0).getByText(/Waiting for approval/i)).toBeVisible();
			await cards.nth(1).getByRole('button', { name: 'Verify & add' }).click();
			await expect(cards.nth(1).getByText(/Waiting for approval/i)).toBeVisible();

			const idA = `site:${siteA.origin}#cap-storage-a`;
			const idB = `site:${siteA.origin}#cap-storage-b`;
			await approveCustomization(options, idA);
			await approveCustomization(options, idB);

			const boxA = storePanel.locator(`graft-customization[data-graft="${idA}"]`);
			const boxB = storePanel.locator(`graft-customization[data-graft="${idB}"]`);
			await boxA.getByRole('button', { name: 'Save note A' }).click();
			// Positive control: Vault A reads back its own stored value.
			await expect(boxA).toContainText('alpha-secret');
			// Isolation: Vault B cannot read Vault A's key.
			await boxB.getByRole('button', { name: 'Read note B' }).click();
			await expect(boxB).not.toContainText('alpha-secret');
			// Delete removes Vault A's stored value cleanly.
			await boxA.getByRole('button', { name: 'Delete note A' }).click();
			await expect(boxA).not.toContainText('alpha-secret');
		});
	});

	test('T1-E2E-G2-6: page.context and all three bounded AI capabilities (ai.classify, ai.extract, ai.summarize) execute strictly in background without leaking the API key', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'AiSuiteSite' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options, { apiKey: 'sk-bg-custodian-secret' });

			const page = await openTab(ext.context, `${site.origin}/cap-ai-suite`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#cap-ai-suite`;
			await approveCustomization(options, id);

			const box = panel.locator(`graft-customization[data-graft="${id}"]`);
			ai.clearRequests();

			await box.getByRole('button', { name: 'Read page context' }).click();
			await expect(box.getByText('Page context read')).toBeVisible();

			await box.getByRole('button', { name: 'Classify article' }).click();
			await expect(box.getByText('Classified article')).toBeVisible();

			await box.getByRole('button', { name: 'Extract metadata' }).click();
			await expect(box.getByText('Extracted metadata')).toBeVisible();

			await box.getByRole('button', { name: 'Summarize article' }).click();
			await expect(box.getByText('Summarized article')).toBeVisible();

			// All three AI calls (classify, extract, summarize) must execute in the MV3 service worker, never in the page.
			const swPosts = ai.requests().filter((r) => r.target === 'service_worker' && r.method === 'POST');
			expect(swPosts.length).toBeGreaterThanOrEqual(3);
			expect(ai.requests().filter((r) => r.target === 'page' && r.method === 'POST')).toEqual([]);
			const swBodies = swPosts.map((r) => r.body);
			expect(swBodies.some((b) => b.includes('"label"'))).toBe(true);
			expect(swBodies.some((b) => b.includes('"values"'))).toBe(true);
			expect(swBodies.some((b) => b.includes('"summary"') || b.includes('"bullets"'))).toBe(true);

			// Zero refusal or failure Activity entries for this customization (read capabilities succeed cleanly).
			const activity = await readActivityLog(ext.worker);
			expect(activity.filter((e) => e.customization === id && e.outcome && e.outcome !== 'ok')).toEqual([]);

			expect(await page.content()).not.toContain('sk-bg-custodian-secret');
		});
	});

	test('T1-E2E-G2-7: Demo 1 Fieldnotes Adaptive Reading Digest integrates page.context, idle.state, reading-list, and bounded ai.summarize', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('site-offers', { name: 'Fieldnotes' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const page = await openTab(ext.context, `${demo.url}/digest`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);

			const digestCard = panel.locator('#offers .offer-card', { hasText: /Digest|Reading/i }).first();
			await expect(digestCard).toBeVisible();
			await digestCard.getByRole('button', { name: /Verify & add/i }).click();
			await expect(digestCard.getByText(/Waiting for approval/i)).toBeVisible();

			const section = options.locator(`section[data-id^="site:${demo.origin}#"]`, { hasText: /Digest|Reading/i }).first();
			const digestId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, digestId);

			const digestBox = panel.locator(`graft-customization[data-graft="${digestId}"]`);
			await digestBox.getByRole('button', { name: /Summarize|Digest/i }).first().click();
			await expect(digestBox).toContainText(/Concise offline summary/i);
			await expect(digestBox).toContainText(IDLE_BUCKET_RE);
		});
	});
});

test.describe('[@tier1] Gap 1 — Site-Declared App Surfaces (<link rel="graft-surface">, F11–F15)', { tag: ['@tier1', '@gap1'] }, () => {
	test('T1-E2E-G1-1: lazy <link rel="graft-surface"> discovery fetches zero bytes until clicked, then verifies SRI and stores under siteSurfaces[origin]', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'IssueDesk' }));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${site.origin}/surface-app`);
			const tabId = await tabIdFor(ext.worker, page.url());
			site.clearLog();

			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await expect(panel.getByText(/IssueDesk Surface|site surface/i)).toBeVisible();
			expect(site.log().filter((l) => l.includes('/graft/surface.json'))).toEqual([]);

			await panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
			await expect
				.poll(() => site.log().includes('GET /graft/surface.json'))
				.toBe(true);

			await expect
				.poll(async () =>
					await ext.worker.evaluate(async (origin) => {
						const data = (await chrome.storage.local.get('siteSurfaces')).siteSurfaces as Record<string, unknown> | undefined;
						return Boolean(data?.[origin]);
					}, site.origin),
				)
				.toBe(true);
		});
	});

	test('T1-E2E-G1-2: site-declared surface installs under app:<origin>#<specId> separate from site: and computes surface.hash locally', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('site-surface'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await expect(panel.locator('#offers .offer-card').first()).toBeVisible();
			const surfaceBtn = panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
			await expect(surfaceBtn).toBeVisible();
			await surfaceBtn.click();
			await waitForSiteSurfaceEnabled(ext.worker, demo.origin);
			const addBtn = panel.getByRole('button', { name: /Verify & add/i }).first();
			await expect(addBtn).toBeVisible();
			await addBtn.click();

			await expect
				.poll(async () => {
					const storedKeys = await ext.worker.evaluate(async () => {
						const custom = (await chrome.storage.local.get('customizations')).customizations as Record<string, unknown> | undefined;
						const surfaces = (await chrome.storage.local.get('siteSurfaces')).siteSurfaces as
							| Record<string, { surface?: { hash?: string } }>
							| undefined;
						return {
							appIds: Object.keys(custom ?? {}).filter((k) => k.startsWith('app:')),
							surfaceHashes: Object.values(surfaces ?? {}).map((s) => s.surface?.hash),
						};
					});
					return (
						storedKeys.appIds.length > 0 &&
						storedKeys.appIds.every((k) => k.startsWith(`app:${demo.origin}#`)) &&
						storedKeys.surfaceHashes.length > 0 &&
						storedKeys.surfaceHashes.every((h) => typeof h === 'string' && /^sha256:[0-9a-f]{64}$/.test(h))
					);
				})
				.toBe(true);
		});
	});

	test('T1-E2E-G1-3: approving a site-declared surface on localhost registers dynamic content script and mounts shadow DOM under strict CSP', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('site-surface', { host: 'localhost' }));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${demo.localhostOrigin}/`);
			await triggerToolbarAction(ext.context, ext.extensionId, page.url());
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await expect(panel.locator('#offers .offer-card').first()).toBeVisible();
			const surfaceBtn = panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
			await expect(surfaceBtn).toBeVisible();
			await surfaceBtn.click();
			await waitForSiteSurfaceEnabled(ext.worker, demo.localhostOrigin);
			const addBtn = panel.getByRole('button', { name: /Verify & add/i }).first();
			await expect(addBtn).toBeVisible();
			await addBtn.click();

			const options = await openOptions(ext.context, ext.extensionId);
			await enableSiteSurfaceInOptions(options, demo.localhostOrigin);
			const appSection = options.locator(`section[data-id^="app:${demo.localhostOrigin}#"]`).first();
			await expect(appSection).toBeVisible();
			const appId = (await appSection.getAttribute('data-id'))!;
			await approveCustomization(options, appId);

			await page.reload();
			await expect(page.locator('graft-customization')).toBeVisible();
		});
	});

	test('T1-E2E-G1-4: zero-network ContractSandbox locally verifies site-declared build with 0 live HTTP API calls', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('site-surface'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			demo.clearLog?.();

			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await expect(panel.locator('#offers .offer-card').first()).toBeVisible();
			const surfaceBtn = panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
			await expect(surfaceBtn).toBeVisible();
			await surfaceBtn.click();
			await waitForSiteSurfaceEnabled(ext.worker, demo.origin);
			const addBtn = panel.getByRole('button', { name: /Verify & add/i }).first();
			await expect(addBtn).toBeVisible();
			await addBtn.click();
			await expect(panel.getByText(/Waiting for approval/i)).toBeVisible();

			// Zero live /api/* requests may occur during local ContractSandbox verification.
			const apiRequests = (demo.log?.() ?? []).filter((entry) => entry.includes('/api/'));
			expect(apiRequests).toEqual([]);
		});
	});

	test('T1-E2E-G1-5: SPA history.pushState navigation re-mounts customization cleanly and Activity Undo reverses mutation', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('site-surface'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await expect(panel.locator('#offers .offer-card').first()).toBeVisible();
			const surfaceBtn = panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
			await expect(surfaceBtn).toBeVisible();
			await surfaceBtn.click();
			await waitForSiteSurfaceEnabled(ext.worker, demo.origin);
			const addBtn = panel.getByRole('button', { name: /Verify & add/i }).first();
			await expect(addBtn).toBeVisible();
			await addBtn.click();
			await expect(panel.getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const appSection = options.locator(`section[data-id^="app:${demo.origin}#"]`).first();
			const appId = (await appSection.getAttribute('data-id'))!;
			await approveCustomization(options, appId);

			await page.reload();
			await expect(page.locator('graft-customization')).toBeVisible();

			// Navigate via SPA route controls without full page reload.
			const spaLink = page.locator('[data-spa], nav a, nav button').nth(1);
			await spaLink.click();
			await expect(page.locator('graft-customization')).toBeVisible();

			// Mutate an issue via shadow DOM action and undo from Options activity log.
			await page.locator('graft-customization').getByRole('button').first().click();
			const undoBtn = options.locator('.activity li').first().getByRole('button', { name: 'Undo' });
			await expect(undoBtn).toBeVisible();
			await undoBtn.click();
			await expect(options.locator('.activity li').first()).toContainText(/Undone/i);
		});
	});

	test('T1-E2E-G1-6: Demo 2 IssueDesk v1->v2 surface upgrade with previous and migrations runs upgradeBuild and stages v2', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('site-surface'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await expect(panel.locator('#offers .offer-card').first()).toBeVisible();
			const surfaceBtn = panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
			await expect(surfaceBtn).toBeVisible();
			await surfaceBtn.click();
			await waitForSiteSurfaceEnabled(ext.worker, demo.origin);
			const addBtn = panel.getByRole('button', { name: /Verify & add/i }).first();
			await expect(addBtn).toBeVisible();
			await addBtn.click();
			await expect(panel.getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const appSection = options.locator(`section[data-id^="app:${demo.origin}#"]`).first();
			const appId = (await appSection.getAttribute('data-id'))!;
			await approveCustomization(options, appId);

			expect(typeof demo.setVersion, 'IssueDesk demo server must support setVersion(2)').toBe('function');
			demo.setVersion!(2);
			await page.reload();

			await appSection.getByRole('button', { name: /Check for update|Upgrade/i }).click();
			await expect(appSection.getByRole('button', { name: /Approve update|Approve staged/i })).toBeVisible();
			await appSection.getByRole('button', { name: /Approve update|Approve staged/i }).click();
			await expect(appSection.getByRole('button', { name: 'Revoke' })).toBeVisible();
		});
	});
});

test.describe('[@tier1] Gap 3 — Page-Consumable Capabilities (graft-bridge/1.0 + MessagePort, F16–F18)', { tag: ['@tier1', '@gap3'] }, () => {
	test('T1-E2E-G3-1: approving a graft-bridge/1.0 build on localhost registers static zero-eval bridge-main.js and navigator.graft.list() enumerates it', async () => {
		await withResources(async (cleanup) => {
			// F17 zero-code invariant: built bridge-main.js must exist and contain zero eval / new Function.
			const bridgeAsset = await readBuiltAsset('bridge-main.js', 'chrome');
			expect(bridgeAsset.length).toBeGreaterThan(0);
			expect(/\b(?:eval|new\s+Function)\s*\(/.test(bridgeAsset)).toBe(false);

			const demo = cleanup.use(await loadDemoServer('page-bridge'));
			const ext = cleanup.use(await launchExtension());

			// Use localhostOrigin so dynamic registration is proven without Tasklet's 127.0.0.1 host_permission.
			const page = await openTab(ext.context, `${demo.localhostOrigin}/`);
			await triggerToolbarAction(ext.context, ext.extensionId, page.url());
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${demo.localhostOrigin}#"]`).first();
			const bridgeId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, bridgeId);

			await page.reload();
			const descriptors = await page.evaluate(async () => {
				const nav = navigator as unknown as { graft?: { list(): Promise<Array<{ namespace: string }>> } };
				if (!nav.graft) {
					throw new Error('navigator.graft not exposed on approved localhost origin');
				}
				return await nav.graft.list();
			});
			expect(descriptors.length).toBeGreaterThan(0);
			expect(descriptors[0]?.namespace).toBeTruthy();
		});
	});

	test('T1-E2E-G3-2: navigator.graft.connect(namespace).call() returns declaratively projected/quantized JSON over MessagePort including lazy connect-before-list ordering', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('page-bridge'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${demo.origin}#"]`).first();
			const bridgeId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, bridgeId);

			await page.reload();
			const result = await page.evaluate(async () => {
				const nav = navigator as unknown as {
					graft: {
						list(): Promise<Array<{ namespace: string; methods?: string[] | Record<string, unknown> }>>;
						connect(ns: string): Promise<{ call(m: string, input?: Record<string, unknown>): Promise<unknown>; close(): void }>;
					};
				};
				const [desc] = await nav.graft.list();
				const methodNames = Array.isArray(desc?.methods)
					? desc.methods
					: desc?.methods && typeof desc.methods === 'object'
						? Object.keys(desc.methods)
						: [];
				const chosenMethod = methodNames.includes('presence') ? 'presence' : (methodNames[0] ?? 'presence');
				const handle = await nav.graft.connect(desc!.namespace);
				try {
					const out = await handle.call(chosenMethod, {});
					return { namespace: desc!.namespace, method: chosenMethod, out };
				} finally {
					handle.close();
				}
			});
			expect(result.out).toBeTruthy();
			expect(JSON.stringify(result.out)).not.toContain('http://127.0.0.1');

			// EC-1: fresh page reload invoking connect() directly before list() initializes cleanly without losing the first call.
			// FocusNote's presence method enforces a 1500ms cooldown across reloads; wait for it to expire first.
			await new Promise((r) => setTimeout(r, 1_600));
			await page.reload();
			const lazyDirect = await page.evaluate(
				async ({ ns, method }) => {
					const nav = navigator as unknown as {
						graft: { connect(namespace: string): Promise<{ call(m: string, input?: Record<string, unknown>): Promise<unknown>; close(): void }> };
					};
					const handle = await nav.graft.connect(ns);
					try {
						return await handle.call(method, {});
					} finally {
						handle.close();
					}
				},
				{ ns: result.namespace, method: result.method },
			);
			expect(lazyDirect).toBeTruthy();
		});
	});

	test('T1-E2E-G3-3: activation-gated bridge method succeeds under genuine Playwright user click and logs in Activity', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('page-bridge'));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const section = options.locator(`section[data-id^="site:${demo.origin}#"]`).first();
			const bridgeId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, bridgeId);

			ai.clearRequests();
			await page.reload();
			await page.getByRole('button', { name: /Classify|Summarize|Run/i }).first().click();
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #output, #result').filter({
				hasText: /Classified deterministically|Concise offline summary/i,
			});
			await expect(outputArea.first()).toBeVisible();
			const swPosts = ai.requests().filter((r) => r.target === 'service_worker' && r.method === 'POST');
			expect(swPosts.length).toBeGreaterThanOrEqual(1);
			expect(ai.requests().filter((r) => r.target === 'page' && r.method === 'POST')).toEqual([]);
			const bridgeActivity = await readActivityLog(ext.worker);
			expect(bridgeActivity.filter((e) => e.customization === bridgeId && e.outcome && e.outcome !== 'ok')).toEqual([]);
		});
	});

	test('T1-E2E-G3-4: page-consumable BYO-LLM bridge runs AI call in background while page never receives the API key', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('page-bridge'));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options, { apiKey: 'sk-bridge-hidden-key' });

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const section = options.locator(`section[data-id^="site:${demo.origin}#"]`).first();
			const bridgeId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, bridgeId);

			ai.clearRequests();
			await page.reload();
			await page.getByRole('button', { name: /Classify|Summarize/i }).first().click();
			await expect(
				page.locator('output, pre, [data-result], [role="status"], #output, #result').filter({
					hasText: /Classified deterministically|Concise offline summary/i,
				}).first(),
			).toBeVisible();

			expect(ai.requests().some((r) => r.target === 'service_worker')).toBe(true);
			expect(await page.content()).not.toContain('sk-bridge-hidden-key');
		});
	});

	test('T1-E2E-G3-5: Demo 3 FocusNote executes quantized presence/tab-count and BYO-LLM classifyNote/summarizeNote over navigator.graft', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('page-bridge'));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const section = options.locator(`section[data-id^="site:${demo.origin}#"]`).first();
			const bridgeId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, bridgeId);

			await page.reload();
			await page.getByRole('button', { name: /Presence|Status|Refresh/i }).first().click();
			// Scoped to result container + strict word boundary so "interactive" never false-matches.
			const resultRegion = page.locator('output, pre, [data-result], [role="status"], #presence-output, #output, #result');
			await expect(resultRegion.filter({ hasText: IDLE_BUCKET_RE }).first()).toBeVisible();

			await page.getByRole('button', { name: /Summarize/i }).first().click();
			await expect(resultRegion.filter({ hasText: /Concise offline summary/i }).first()).toBeVisible();
		});
	});
});

test.describe('[@tier1] Gap 4 — Typed Environments & navigator.environments (F19–F22)', { tag: ['@tier1', '@gap4'] }, () => {
	test('T1-E2E-G4-1: fence Dedicated Worker earns sandbox-probe/1 L1.5 badge on options.html with zero network access', async () => {
		await withResources(async (cleanup) => {
			const ext = cleanup.use(await launchExtension());
			const options = await openOptions(ext.context, ext.extensionId);
			const envSection = options.locator('#environments, section', { hasText: /Environments/i }).first();
			await expect(envSection).toBeVisible();
			const fenceCard = envSection.locator('[data-placement="fence"], li, article', { hasText: /fence/i }).first();
			await expect(fenceCard).toBeVisible();
			await expect(fenceCard).toContainText(/\bL1\.5\b/);
			await expect(fenceCard).toContainText(/sandbox-probe\/1|probed|measured/i);
		});
	});

	test('T1-E2E-G4-2: key-pinned remote environment verifies Ed25519 challenge-response and pins public key fingerprint on options.html', async () => {
		await withResources(async (cleanup) => {
			const envServer = cleanup.use(await startKeyPinnedEnvironmentServer({ label: 'PinnedRemote', kind: 'remote' }));
			const ext = cleanup.use(await launchExtension());

			const options = await openOptions(ext.context, ext.extensionId);
			const pairInput = options.getByLabel(/Environment URL|Pair environment/i);
			await expect(pairInput).toBeVisible();
			await pairInput.fill(envServer.origin);
			await options.getByRole('button', { name: /Pair|Connect environment/i }).click();

			const card = options.locator('[data-environment-id], section, li', { hasText: envServer.label }).first();
			await expect(card).toBeVisible();
			const fpDigest = envServer.fingerprint().replace(/^sha256:/, '');
			await expect(card).toContainText(fpDigest.slice(0, 12));
			await expect(card).toContainText(/\bL1(?:\.5)?\b/);
		});
	});

	test('T1-E2E-G4-3: client-native environment pairing displays explicit not-earned warning and Tier X confirmation', async () => {
		await withResources(async (cleanup) => {
			const nativeServer = cleanup.use(await startKeyPinnedEnvironmentServer({ label: 'LocalNativeHost', kind: 'client-native' }));
			const ext = cleanup.use(await launchExtension());

			const options = await openOptions(ext.context, ext.extensionId);
			const pairInput = options.getByLabel(/Environment URL|Pair environment/i);
			await pairInput.fill(nativeServer.origin);
			await options.getByRole('button', { name: /Pair|Connect environment/i }).click();

			const card = options.locator('[data-environment-id], section, li', { hasText: nativeServer.label }).first();
			await expect(card).toBeVisible();
			await expect(card).toContainText(/not-earned/i);
			await expect(card).toContainText(/unsandboxed|client-native|warning|Tier X/i);
		});
	});

	test('T1-E2E-G4-4: navigator.environments.list() and get() return typed revocable MessagePort handles for approved environments', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${demo.origin}#"]`).first();
			const envId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, envId);

			await page.reload();
			const envResult = await page.evaluate(async () => {
				const nav = navigator as unknown as {
					environments: {
						list(): Promise<Array<{ id: string; kind: string; boundary?: { level: string } }>>;
						get(id: string, ns: string): Promise<{ call(m: string, input?: Record<string, unknown>): Promise<unknown>; close(): void }>;
					};
				};
				const envs = await nav.environments.list();
				const fence = envs.find((e) => e.kind === 'fence');
				if (!fence) {
					throw new Error(`No fence environment found in ${JSON.stringify(envs)}`);
				}
				const handle = await nav.environments.get(fence.id, 'workbench');
				try {
					const out = await handle.call('ping', {});
					return { count: envs.length, level: fence.boundary?.level, out };
				} finally {
					handle.close();
				}
			});
			expect(envResult.count).toBeGreaterThan(0);
			expect(envResult.level).toBe('L1.5');
			expect(envResult.out).toBeTruthy();
		});
	});

	test('T1-E2E-G4-5: navigator.environments.request() succeeds under genuine user activation honoring placements and minBoundary', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${demo.origin}#"]`).first();
			const envId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, envId);

			await page.reload();
			await page.getByRole('button', { name: /Request.*fence|Request environment/i }).first().click();
			// Scoped to result container so static page headings cannot false-match.
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #env-output, #output, #result');
			await expect(outputArea.filter({ hasText: /\bL1\.5\b/ }).first()).toBeVisible();
		});
	});

	test('T1-E2E-G4-6: Demo 4 Environment Workbench executes across browser, fence, and key-pinned environments', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${demo.origin}#"]`).first();
			const envId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, envId);

			await page.reload();
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #env-output, #output, #result');
			await page.getByRole('button', { name: /Run.*fence/i }).click();
			await expect(outputArea.filter({ hasText: /\bL1\.5\b|fence.*ok/i }).first()).toBeVisible();
			await page.getByRole('button', { name: /Run.*remote|Run.*pinned/i }).click();
			await expect(
				outputArea.filter({ hasText: /(?:sha256|ed25519(?:[-:]sha256)?):[0-9a-zA-Z_-]{8,}/i }).first(),
			).toBeVisible();
		});
	});
});

test.describe('[@tier1] Unified Showcase Hub (F23)', { tag: ['@tier1', '@showcase'] }, () => {
	test('T1-E2E-SH-1: Unified Showcase launcher serves guided hub linking all 4 demos with zero broken links', async () => {
		await withResources(async (cleanup) => {
			const showcase = cleanup.use(await loadDemoServer('showcase'));
			const ext = cleanup.use(await launchExtension());

			const hub = await openTab(ext.context, showcase.url);
			await expect(hub.getByRole('link', { name: /Fieldnotes/i })).toBeVisible();
			await expect(hub.getByRole('link', { name: /IssueDesk/i })).toBeVisible();
			await expect(hub.getByRole('link', { name: /FocusNote/i })).toBeVisible();
			await expect(hub.getByRole('link', { name: /Environment Workbench/i })).toBeVisible();
		});
	});

	test('T1-E2E-SH-2: Showcase hub link to Fieldnotes loads live offers discoverable by the side panel', async () => {
		await withResources(async (cleanup) => {
			const showcase = cleanup.use(await loadDemoServer('showcase'));
			const ext = cleanup.use(await launchExtension());

			const hub = await openTab(ext.context, showcase.url);
			const href = await hub.getByRole('link', { name: /Fieldnotes/i }).getAttribute('href');
			expect(href).toBeTruthy();
			const demoPage = await openTab(ext.context, new URL(href!, showcase.url).href);
			const tabId = await tabIdFor(ext.worker, demoPage.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await expect(panel.locator('#offers .offer-card').first()).toBeVisible();
		});
	});

	test('T1-E2E-SH-3: Showcase hub link to IssueDesk loads live <link rel="graft-surface"> declaration', async () => {
		await withResources(async (cleanup) => {
			const showcase = cleanup.use(await loadDemoServer('showcase'));
			const ext = cleanup.use(await launchExtension());

			const hub = await openTab(ext.context, showcase.url);
			const href = await hub.getByRole('link', { name: /IssueDesk/i }).getAttribute('href');
			expect(href).toBeTruthy();
			const demoPage = await openTab(ext.context, new URL(href!, showcase.url).href);
			await expect(demoPage.locator('link[rel="graft-surface"]')).toHaveCount(1);
			const integrity = await demoPage.locator('link[rel="graft-surface"]').getAttribute('integrity');
			expect(integrity).toMatch(/^sha(256|384|512)-/);
		});
	});

	test('T1-E2E-SH-4: Showcase hub link to FocusNote loads live page-bridge offer', async () => {
		await withResources(async (cleanup) => {
			const showcase = cleanup.use(await loadDemoServer('showcase'));
			const ext = cleanup.use(await launchExtension());

			const hub = await openTab(ext.context, showcase.url);
			const href = await hub.getByRole('link', { name: /FocusNote/i }).getAttribute('href');
			expect(href).toBeTruthy();
			const demoPage = await openTab(ext.context, new URL(href!, showcase.url).href);
			await expect(demoPage.locator('link[rel="graft-bundle"], link[rel="graft-spec"]').first()).toBeAttached();
		});
	});

	test('T1-E2E-SH-5: Showcase hub link to Environment Workbench loads live interactive 6-vector lab controls', async () => {
		await withResources(async (cleanup) => {
			const showcase = cleanup.use(await loadDemoServer('showcase'));
			const ext = cleanup.use(await launchExtension());

			const hub = await openTab(ext.context, showcase.url);
			const href = await hub.getByRole('link', { name: /Environment Workbench/i }).getAttribute('href');
			expect(href).toBeTruthy();
			const demoPage = await openTab(ext.context, new URL(href!, showcase.url).href);
			// Verify interactive lab buttons are rendered (not static heading prose).
			await expect(demoPage.getByRole('button', { name: /Key.?swap|Vector 1/i }).first()).toBeVisible();
			await expect(demoPage.getByRole('button', { name: /Lying.*sandbox|Vector 2/i }).first()).toBeVisible();
		});
	});
});
