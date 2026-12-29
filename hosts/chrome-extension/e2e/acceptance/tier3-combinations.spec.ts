import { expect, test } from '@playwright/test';
import {
	approveCustomization,
	attachOfflineAiInterceptor,
	configureMockProvider,
	launchExtension,
	openOptions,
	openSidePanel,
	openTab,
	readActivityLog,
	retryOnCooldown,
	revokeCustomization,
	runUnactivated,
	tabIdFor,
	toggleSafeMode,
	triggerToolbarAction,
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
 * Tier 3 Playwright Chromium E2E Cross-Gap Combination Suite (12 tests).
 *
 * Covers all 10 unordered pairs across Gaps 1–5 plus the global Safe Mode
 * kill-switch (T3-E2E-11) and cross-origin cache & trust isolation (T3-E2E-12),
 * strictly via contracted opaque-box UI and browser APIs.
 */

const IDLE_BUCKET_RE = /\b(active|idle|locked|1-5m|5-15m|15m\+|1m|5m|15m|60m|away|inactive)\b/i;

test.describe('[@tier3] Cross-Gap Pairwise Combinations, Global Safe Mode & Trust Isolation', { tag: ['@tier3'] }, () => {
	test('T3-E2E-01: Gap 5 x Gap 2 — contextual side panel and staged update preserve live BYO-LLM Fieldnotes Digest across origins', async () => {
		await withResources(async (cleanup) => {
			const fieldnotes = cleanup.use(await loadDemoServer('site-offers', { name: 'Fieldnotes' }));
			const siteB = cleanup.use(await startHostileOfferSurfaceServer({ name: 'OtherSiteB' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const pageA = await openTab(ext.context, `${fieldnotes.url}/digest`);
			const pageB = await openTab(ext.context, `${siteB.origin}/guide`);
			const tabA = await tabIdFor(ext.worker, pageA.url());
			const tabB = await tabIdFor(ext.worker, pageB.url());

			const panelA = await openSidePanel(ext.context, ext.extensionId, tabA);
			const digestCard = panelA.locator('#offers .offer-card', { hasText: /Digest|Reading/i }).first();
			await expect(digestCard).toBeVisible();
			await digestCard.getByRole('button', { name: /Verify & add/i }).click();
			await expect(digestCard.getByText(/Waiting for approval/i)).toBeVisible();

			const digestSection = options.locator(`section[data-id^="site:${fieldnotes.origin}#"]`, { hasText: /Digest|Reading/i }).first();
			const digestId = (await digestSection.getAttribute('data-id'))!;
			await approveCustomization(options, digestId);

			// Exercise real BYO-LLM ai.summarize + quantized idle.state in side panel (Gap 2).
			const digestBox = panelA.locator(`graft-customization[data-graft="${digestId}"]`);
			ai.clearRequests();
			await digestBox.getByRole('button', { name: /Summarize|Digest/i }).first().click();
			await expect(digestBox).toContainText(/Concise offline summary/i);
			await expect(digestBox).toContainText(IDLE_BUCKET_RE);
			expect(ai.requests().some((r) => r.target === 'service_worker' && r.method === 'POST')).toBe(true);

			// Contextual side panel on unrelated origin siteB hides Fieldnotes inside collapsed lazy "Other sites (1)" (Gap 5).
			const panelB = await openSidePanel(ext.context, ext.extensionId, tabB);
			const otherDetails = panelB.locator('details', { hasText: /Other sites\s*\(1\)/i });
			await expect(otherDetails).toBeVisible();
			await expect(otherDetails).toHaveJSProperty('open', false);
			await expect(otherDetails.locator(`graft-customization[data-graft="${digestId}"]`)).toHaveCount(0);
		});
	});

	test('T3-E2E-02: Gap 5 x Gap 1 — same origin offering both site: side-panel offer and app: graft-surface keeps namespaces, mounts, and grants independent', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'DualOrigin' }));
			const ext = cleanup.use(await launchExtension());

			// 1. Add and approve site: side-panel offer on /guide.
			const offerPage = await openTab(ext.context, `${site.origin}/guide`);
			const offerTab = await tabIdFor(ext.worker, offerPage.url());
			const panelOffer = await openSidePanel(ext.context, ext.extensionId, offerTab);
			await panelOffer.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(panelOffer.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			// 2. Enable graft-surface AND install app: customization on /surface-app on the SAME origin.
			const surfacePage = await openTab(ext.context, `${site.origin}/surface-app`);
			const surfaceTab = await tabIdFor(ext.worker, surfacePage.url());
			const panelSurface = await openSidePanel(ext.context, ext.extensionId, surfaceTab);
			await panelSurface.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
			await waitForSiteSurfaceEnabled(ext.worker, site.origin);
			const appCard = panelSurface.locator('#offers .offer-card', { hasText: 'Issue Panel' });
			await expect(appCard).toBeVisible();
			await appCard.getByRole('button', { name: 'Verify & add' }).click();
			await expect(appCard.getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const siteId = `site:${site.origin}#open-pages`;
			const appId = `app:${site.origin}#issue-panel`;
			await approveCustomization(options, siteId);
			await approveCustomization(options, appId);

			// Both mount independently in their distinct hosts (side panel vs page DOM).
			await expect(panelOffer.locator(`graft-customization[data-graft="${siteId}"]`)).toBeVisible();
			await surfacePage.reload();
			await expect(surfacePage.locator(`graft-customization[data-graft="${appId}"]`)).toBeVisible();

			// Revoking site: grant MUST leave app: customization mounted and unaffected.
			await revokeCustomization(options, siteId);
			await expect(panelOffer.locator(`graft-customization[data-graft="${siteId}"]`)).toHaveCount(0);
			await surfacePage.reload();
			await expect(surfacePage.locator(`graft-customization[data-graft="${appId}"]`)).toBeVisible();
		});
	});

	test('T3-E2E-03: Gap 5 x Gap 3 — local bundle rebuild on a graft-bridge/1.0 offer keeps live v1 handle active until staged v2 is approved', async () => {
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
			const id = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, id);

			await page.reload();
			// Acquire and verify live v1 handle before rebuild.
			const before = await page.evaluate(async () => {
				const nav = navigator as unknown as {
					graft: { list(): Promise<Array<{ namespace: string }>>; connect(ns: string): Promise<{ call(m: string, i?: Record<string, unknown>): Promise<unknown> }> };
				};
				const [desc] = await nav.graft.list();
				const h = await nav.graft.connect(desc!.namespace);
				(window as unknown as { __v1Handle: typeof h }).__v1Handle = h;
				return await h.call('presence', {});
			});
			expect(before).toBeTruthy();

			// Rebuild checks and UI locally (handling optional cost confirmation gate).
			await section.getByRole('button', { name: /Rebuild checks and UI locally/i }).click();
			const confirmBtn = options
				.locator('[data-compile-offer], #compile-offer, dialog, section:not([data-id]), article:not([data-id]), form')
				.getByRole('button', { name: /Confirm.*rebuild|Confirm.*compile|Start rebuild|Proceed/i });
			if (await waitVisible(confirmBtn, 2_000)) {
				await confirmBtn.first().click();
			}
			await expect(section).toContainText(/This extension built this|staged|Approve update/i);

			// Live v1 handle MUST keep working while staged rebuild awaits approval
			// (retry strictly on graft_cooldown from the pre-rebuild presence call).
			const duringStaged = await retryOnCooldown(() =>
				page.evaluate(async () => {
					const h = (window as unknown as { __v1Handle: { call(m: string, i?: Record<string, unknown>): Promise<unknown> } }).__v1Handle;
					return await h.call('presence', {});
				}),
			);
			expect(duringStaged).toBeTruthy();

			const approveUpdate = section.getByRole('button', { name: /Approve update|Approve staged/i });
			if (await waitVisible(approveUpdate, 2_000)) {
				await approveUpdate.first().click();
			}
			await expect(section).toContainText(/This extension built this/i);
		});
	});

	test('T3-E2E-04: Gap 5 x Gap 4 — loopback session-grant hygiene coexists with Ed25519 key-pinned environment identity without conflating ports', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'LoopbackOffer' }));
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			// 1. Install and approve loopback site offer on localhostOrigin (session grant).
			const offerPage = await openTab(ext.context, `${site.localhostOrigin}/`);
			await triggerToolbarAction(ext.context, ext.extensionId, offerPage.url());
			const offerTab = await tabIdFor(ext.worker, offerPage.url());
			const offerPanel = await openSidePanel(ext.context, ext.extensionId, offerTab);
			await offerPanel.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(offerPanel.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			// 2. Install and approve Environment Workbench on its distinct origin.
			const workPage = await openTab(ext.context, `${workbench.url}/`);
			const workTab = await tabIdFor(ext.worker, workPage.url());
			const workPanel = await openSidePanel(ext.context, ext.extensionId, workTab);
			await workPanel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(workPanel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const siteId = `site:${site.localhostOrigin}#open-pages`;
			const workSection = options.locator(`section[data-id^="site:${workbench.origin}#"]`).first();
			const workId = (await workSection.getAttribute('data-id'))!;
			await approveCustomization(options, siteId);
			await approveCustomization(options, workId);

			// 3. Trigger key-swap hijack Vector 1 on Workbench -> environment-key-mismatch fails closed while loopback site offer stays live.
			await workPage.reload();
			const outputArea = workPage.locator('output, pre, [data-result], [role="status"], #vector-1-output, #output, #result');
			await workPage.getByRole('button', { name: /Key.?swap|Vector 1/i }).first().click();
			await expect(outputArea.filter({ hasText: /environment-key-mismatch/ }).first()).toBeVisible();

			await expect(offerPanel.locator(`graft-customization[data-graft="${siteId}"]`)).toBeVisible();
		});
	});

	test('T3-E2E-05: Gap 2 x Gap 1 — site-declared IssueDesk customization runs concurrently with Fieldnotes quantized capabilities with independent Undo', async () => {
		await withResources(async (cleanup) => {
			const issueDesk = cleanup.use(await loadDemoServer('site-surface'));
			const fieldnotes = cleanup.use(await loadDemoServer('site-offers', { name: 'Fieldnotes' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const pageApp = await openTab(ext.context, `${issueDesk.url}/`);
			const tabApp = await tabIdFor(ext.worker, pageApp.url());
			const panelApp = await openSidePanel(ext.context, ext.extensionId, tabApp);
			await expect(panelApp.locator('#offers .offer-card').first()).toBeVisible();
			const surfaceBtn = panelApp.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
			await expect(surfaceBtn).toBeVisible();
			await surfaceBtn.click();
			await waitForSiteSurfaceEnabled(ext.worker, issueDesk.origin);
			const addAppBtn = panelApp.getByRole('button', { name: /Verify & add/i }).first();
			await expect(addAppBtn).toBeVisible();
			await addAppBtn.click();
			await expect(panelApp.getByText(/Waiting for approval/i)).toBeVisible();

			const pageOffer = await openTab(ext.context, `${fieldnotes.url}/digest`);
			const tabOffer = await tabIdFor(ext.worker, pageOffer.url());
			const panelOffer = await openSidePanel(ext.context, ext.extensionId, tabOffer);
			const digestCard = panelOffer.locator('#offers .offer-card', { hasText: /Digest|Reading/i }).first();
			await digestCard.getByRole('button', { name: /Verify & add/i }).click();
			await expect(digestCard.getByText(/Waiting for approval/i)).toBeVisible();

			const appId = (await options.locator(`section[data-id^="app:${issueDesk.origin}#"]`).first().getAttribute('data-id'))!;
			const digestId = (await options.locator(`section[data-id^="site:${fieldnotes.origin}#"]`, { hasText: /Digest|Reading/i }).first().getAttribute('data-id'))!;
			await approveCustomization(options, appId);
			await approveCustomization(options, digestId);

			// Invoke Gap 2 quantized/AI capability on Fieldnotes Digest AND Gap 1 mutation on IssueDesk.
			const digestBox = panelOffer.locator(`graft-customization[data-graft="${digestId}"]`);
			await digestBox.getByRole('button', { name: /Summarize|Digest/i }).first().click();
			await expect(digestBox).toContainText(/Concise offline summary/i);
			await expect(digestBox).toContainText(IDLE_BUCKET_RE);

			await pageApp.reload();
			await expect(pageApp.locator('graft-customization')).toBeVisible();
			await pageApp.locator('graft-customization').getByRole('button').first().click();

			const undoEntry = options.locator('.activity li').filter({ hasText: issueDesk.origin }).first();
			await expect(undoEntry.getByRole('button', { name: 'Undo' })).toBeVisible();
			await undoEntry.getByRole('button', { name: 'Undo' }).click();
			await expect(undoEntry).toContainText(/Undone/i);
		});
	});

	test('T3-E2E-06: Gap 2 x Gap 3 — graft-bridge/1.0 invoking ai.classify enforces CDP unactivated refusal, <untrusted_text> escaping, and cooldown over MessagePort', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('page-bridge'));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options, { apiKey: 'sk-pair-2-3-secret' });

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const bridgeId = (await options.locator(`section[data-id^="site:${demo.origin}#"]`).first().getAttribute('data-id'))!;
			await approveCustomization(options, bridgeId);

			// 1. Unactivated call via CDP userGesture: false -> graft_user_activation_required & 0 AI requests.
			ai.clearRequests();
			await page.reload();
			const unactivated = await runUnactivated<{ ok: boolean; code?: string; message?: string }>(
				page,
				`(async () => {
					const [desc] = await navigator.graft.list();
					const h = await navigator.graft.connect(desc.namespace);
					try {
						await h.call('classifyNote', { text: 'Unactivated test' });
						return { ok: true };
					} catch (err) {
						return { ok: false, code: err.code, message: err.message };
					} finally {
						h.close();
					}
				})()`,
			);
			expect(unactivated.ok).toBe(false);
			expect(unactivated.code ?? unactivated.message).toContain('graft_user_activation_required');
			expect(ai.requests()).toEqual([]);

			// 2. Genuine user click succeeds with randomized <untrusted_text_<hex>> delimiter & 0 API key leak.
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #output, #result');
			await page.getByRole('button', { name: /Classify/i }).first().click();
			await expect(outputArea.filter({ hasText: /Classified deterministically/i }).first()).toBeVisible();
			const swReqs = ai.requests().filter((r) => r.target === 'service_worker' && r.method === 'POST');
			expect(swReqs.length).toBe(1);
			expect(swReqs[0]!.body).toMatch(/<untrusted_text_[0-9a-f]{8,}>/);
			expect(await page.content()).not.toContain('sk-pair-2-3-secret');

			// 3. Immediate repeat click inside cooldown refuses with graft_cooldown and 0 extra AI POSTs.
			await page.getByRole('button', { name: /Classify/i }).first().click();
			await expect
				.poll(async () => (await readActivityLog(ext.worker)).some((e) => e.code === 'graft_cooldown' || e.code === 'graft_rate_limited'))
				.toBe(true);
			expect(ai.requests().filter((r) => r.target === 'service_worker' && r.method === 'POST').length).toBe(1);
		});
	});

	test('T3-E2E-07: Gap 2 x Gap 4 — oversized environment output refusal (graft_output_too_large) leaves bounded ai.summarize unaffected', async () => {
		await withResources(async (cleanup) => {
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const aiSite = cleanup.use(await startHostileOfferSurfaceServer({ name: 'AiWorkSite' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const workPage = await openTab(ext.context, `${workbench.url}/`);
			const workTab = await tabIdFor(ext.worker, workPage.url());
			const workPanel = await openSidePanel(ext.context, ext.extensionId, workTab);
			await workPanel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(workPanel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const aiPage = await openTab(ext.context, `${aiSite.origin}/cap-ai-suite`);
			const aiTab = await tabIdFor(ext.worker, aiPage.url());
			const aiPanel = await openSidePanel(ext.context, ext.extensionId, aiTab);
			await aiPanel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(aiPanel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const workId = (await options.locator(`section[data-id^="site:${workbench.origin}#"]`).first().getAttribute('data-id'))!;
			const aiId = `site:${aiSite.origin}#cap-ai-suite`;
			await approveCustomization(options, workId);
			await approveCustomization(options, aiId);

			// 1. Trigger Vector 4 oversized stream cutoff on Environment Workbench -> graft_output_too_large.
			await workPage.reload();
			const outputArea = workPage.locator('output, pre, [data-result], [role="status"], #vector-4-output, #output, #result');
			await workPage.getByRole('button', { name: /Oversized|Output|Vector 4/i }).first().click();
			await expect(outputArea.filter({ hasText: /graft_output_too_large/ }).first()).toBeVisible();

			// 2. Bounded ai.summarize on the independent site continues succeeding cleanly in service worker.
			ai.clearRequests();
			const aiBox = aiPanel.locator(`graft-customization[data-graft="${aiId}"]`);
			await aiBox.getByRole('button', { name: 'Summarize article' }).click();
			await expect(aiBox.getByText('Summarized article')).toBeVisible();
			expect(ai.requests().some((r) => r.target === 'service_worker' && r.method === 'POST')).toBe(true);
		});
	});

	test('T3-E2E-08: Gap 1 x Gap 3 — cooperating app publishing graft-surface and FocusNote page-bridge keep shadow DOM and MessagePort strictly isolated', async () => {
		await withResources(async (cleanup) => {
			const issueDesk = cleanup.use(await loadDemoServer('site-surface'));
			const focusNote = cleanup.use(await loadDemoServer('page-bridge'));
			const ext = cleanup.use(await launchExtension());

			const page1 = await openTab(ext.context, `${issueDesk.url}/`);
			const tab1 = await tabIdFor(ext.worker, page1.url());
			const panel1 = await openSidePanel(ext.context, ext.extensionId, tab1);
			await expect(panel1.locator('#offers .offer-card').first()).toBeVisible();
			const surfaceBtn = panel1.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
			await expect(surfaceBtn).toBeVisible();
			await surfaceBtn.click();
			await waitForSiteSurfaceEnabled(ext.worker, issueDesk.origin);
			const addBtn = panel1.getByRole('button', { name: /Verify & add/i }).first();
			await expect(addBtn).toBeVisible();
			await addBtn.click();
			await expect(panel1.getByText(/Waiting for approval/i)).toBeVisible();

			const page2 = await openTab(ext.context, `${focusNote.url}/`);
			const tab2 = await tabIdFor(ext.worker, page2.url());
			const panel2 = await openSidePanel(ext.context, ext.extensionId, tab2);
			await panel2.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel2.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const appId = (await options.locator(`section[data-id^="app:${issueDesk.origin}#"]`).first().getAttribute('data-id'))!;
			const bridgeId = (await options.locator(`section[data-id^="site:${focusNote.origin}#"]`).first().getAttribute('data-id'))!;
			await approveCustomization(options, appId);
			await approveCustomization(options, bridgeId);

			await page1.reload();
			await page2.reload();
			await expect(page1.locator('graft-customization')).toBeVisible();
			await expect(page2.locator('graft-customization')).toHaveCount(0);

			// IssueDesk origin must NOT receive FocusNote's navigator.graft bridge.
			const issueDeskBridge = await page1.evaluate(async () => {
				const nav = navigator as unknown as { graft?: { list(): Promise<unknown[]> } };
				return nav.graft ? await nav.graft.list() : [];
			});
			expect(issueDeskBridge).toEqual([]);

			const focusBridge = await page2.evaluate(async () => {
				const nav = navigator as unknown as { graft?: { list(): Promise<unknown[]> } };
				return nav.graft ? await nav.graft.list() : [];
			});
			expect(focusBridge.length).toBeGreaterThan(0);
		});
	});

	test('T3-E2E-09: Gap 1 x Gap 4 — ContractSandbox zero-network verification stays isolated from paired live environment', async () => {
		await withResources(async (cleanup) => {
			const issueDesk = cleanup.use(await loadDemoServer('site-surface'));
			const envServer = cleanup.use(await startKeyPinnedEnvironmentServer({ label: 'PairedWork', kind: 'remote' }));
			const ext = cleanup.use(await launchExtension());

			const options = await openOptions(ext.context, ext.extensionId);
			await options.getByLabel(/Environment URL|Pair environment/i).fill(envServer.origin);
			await options.getByRole('button', { name: /Pair|Connect environment/i }).click();
			const fpDigest = envServer.fingerprint().replace(/^sha256:/, '');
			await expect(options.getByText(fpDigest.slice(0, 12))).toBeVisible();

			const page = await openTab(ext.context, `${issueDesk.url}/`);
			await expect(page.locator('#board-issues')).toBeVisible();
			await page.waitForLoadState('networkidle');
			issueDesk.clearLog?.();
			envServer.clearCounters();
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await expect(panel.locator('#offers .offer-card').first()).toBeVisible();
			const surfaceBtn = panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
			await expect(surfaceBtn).toBeVisible();
			await surfaceBtn.click();
			await waitForSiteSurfaceEnabled(ext.worker, issueDesk.origin);
			const addBtn = panel.getByRole('button', { name: /Verify & add/i }).first();
			await expect(addBtn).toBeVisible();
			await addBtn.click();
			// Wait deterministically for local ContractSandbox verification completion before checking server logs.
			await expect(panel.getByText(/Waiting for approval/i)).toBeVisible();

			expect((issueDesk.log?.() ?? []).filter((e) => e.includes('/api/'))).toEqual([]);
			expect(envServer.callCount()).toBe(0);
		});
	});

	test('T3-E2E-10: Gap 3 x Gap 4 — navigator.graft and navigator.environments share static bridge-main.js with independent revocations', async () => {
		await withResources(async (cleanup) => {
			const focusNote = cleanup.use(await loadDemoServer('page-bridge'));
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			const pageBridge = await openTab(ext.context, `${focusNote.url}/`);
			const tabBridge = await tabIdFor(ext.worker, pageBridge.url());
			const panelBridge = await openSidePanel(ext.context, ext.extensionId, tabBridge);
			await panelBridge.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panelBridge.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const pageEnv = await openTab(ext.context, `${workbench.url}/`);
			const tabEnv = await tabIdFor(ext.worker, pageEnv.url());
			const panelEnv = await openSidePanel(ext.context, ext.extensionId, tabEnv);
			await panelEnv.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panelEnv.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const bridgeId = (await options.locator(`section[data-id^="site:${focusNote.origin}#"]`).first().getAttribute('data-id'))!;
			const envId = (await options.locator(`section[data-id^="site:${workbench.origin}#"]`).first().getAttribute('data-id'))!;
			await approveCustomization(options, bridgeId);
			await approveCustomization(options, envId);

			// Positive control: BOTH bridges work before revoking FocusNote.
			await pageBridge.reload();
			await pageEnv.reload();
			const bridgeBefore = await pageBridge.evaluate(async () => {
				const nav = navigator as unknown as {
					graft: { list(): Promise<Array<{ namespace: string }>>; connect(ns: string): Promise<{ call(m: string, i?: Record<string, unknown>): Promise<unknown> }> };
				};
				const [desc] = await nav.graft.list();
				const h = await nav.graft.connect(desc!.namespace);
				(window as unknown as { __heldBridge: typeof h }).__heldBridge = h;
				return await h.call('presence', {});
			});
			expect(bridgeBefore).toBeTruthy();

			// Revoke ONLY the FocusNote bridge: FocusNote MUST stop working with NotAllowedError while Workbench keeps working!
			await revokeCustomization(options, bridgeId);

			const revokedBridge = await pageBridge.evaluate(async () => {
				const h = (window as unknown as { __heldBridge: { call(m: string, i?: Record<string, unknown>): Promise<unknown> } }).__heldBridge;
				try {
					await h.call('presence', {});
					return { ok: true };
				} catch (err) {
					return { ok: false, name: (err as Error).name };
				}
			});
			expect(revokedBridge).toEqual({ ok: false, name: 'NotAllowedError' });

			await pageEnv.reload();
			const envList = await pageEnv.evaluate(async () => {
				const nav = navigator as unknown as { environments: { list(): Promise<unknown[]> } };
				return await nav.environments.list();
			});
			expect(envList.length).toBeGreaterThan(0);
		});
	});

	test('T3-E2E-11: Global Safe Mode kill-switch cuts off all 5 gaps live (including held MessagePorts & Gap 2 AI) and cleanly restores all 5 gaps on turn-off', async () => {
		await withResources(async (cleanup) => {
			const fieldnotes = cleanup.use(await loadDemoServer('site-offers', { name: 'Fieldnotes' }));
			const issueDesk = cleanup.use(await loadDemoServer('site-surface'));
			const focusNote = cleanup.use(await loadDemoServer('page-bridge'));
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const pField = await openTab(ext.context, `${fieldnotes.url}/digest`);
			const pIssue = await openTab(ext.context, `${issueDesk.url}/`);
			const pFocus = await openTab(ext.context, `${focusNote.url}/`);
			const pWork = await openTab(ext.context, `${workbench.url}/`);

			// Install all 4 demo customizations cleanly, awaiting completion BEFORE closing each side panel.
			const tField = await tabIdFor(ext.worker, pField.url());
			const spField = await openSidePanel(ext.context, ext.extensionId, tField);
			const digestCard = spField.locator('#offers .offer-card', { hasText: /Digest|Reading/i }).first();
			await digestCard.getByRole('button', { name: /Verify & add/i }).click();
			await expect(digestCard.getByText(/Waiting for approval/i)).toBeVisible();

			for (const p of [pIssue, pFocus, pWork]) {
				const t = await tabIdFor(ext.worker, p.url());
				const sp = await openSidePanel(ext.context, ext.extensionId, t);
				await expect(sp.locator('#offers .offer-card').first()).toBeVisible();
				if (p === pIssue) {
					const surfaceBtn = sp.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
					await expect(surfaceBtn).toBeVisible();
					await surfaceBtn.click();
					await waitForSiteSurfaceEnabled(ext.worker, new URL(p.url()).origin);
				}
				const addBtn = sp.getByRole('button', { name: /Verify & add/i }).first();
				await expect(addBtn).toBeVisible();
				await addBtn.click();
				await expect(sp.getByText(/Waiting for approval/i)).toBeVisible();
				await sp.close();
			}

			const fieldId = (await options.locator(`section[data-id^="site:${fieldnotes.origin}#"]`, { hasText: /Digest|Reading/i }).first().getAttribute('data-id'))!;
			const issueId = (await options.locator(`section[data-id^="app:${issueDesk.origin}#"]`).first().getAttribute('data-id'))!;
			const focusId = (await options.locator(`section[data-id^="site:${focusNote.origin}#"]`).first().getAttribute('data-id'))!;
			const workId = (await options.locator(`section[data-id^="site:${workbench.origin}#"]`).first().getAttribute('data-id'))!;
			await approveCustomization(options, fieldId);
			await approveCustomization(options, issueId);
			await approveCustomization(options, focusId);
			await approveCustomization(options, workId);

			// 1. Pre-Safe-Mode POSITIVE CONTROLS across ALL 5 GAPS!
			// Gap 5 + Gap 2: Fieldnotes Digest mounted & ai.summarize succeeds in service worker.
			const fieldBox = spField.locator(`graft-customization[data-graft="${fieldId}"]`);
			await expect(fieldBox).toBeVisible();
			ai.clearRequests();
			await fieldBox.getByRole('button', { name: /Summarize|Digest/i }).first().click();
			await expect(fieldBox).toContainText(/Concise offline summary/i);
			expect(ai.requests().some((r) => r.target === 'service_worker' && r.method === 'POST')).toBe(true);

			// Gap 1: IssueDesk shadow DOM mounted.
			await pIssue.reload();
			await expect(pIssue.locator('graft-customization')).toBeVisible();

			// Gap 3: FocusNote navigator.graft works AND retains live held handle.
			await pFocus.reload();
			const preFocusOk = await pFocus.evaluate(async () => {
				const nav = navigator as unknown as {
					graft?: { list(): Promise<Array<{ namespace: string }>>; connect(ns: string): Promise<{ call(m: string, i?: Record<string, unknown>): Promise<unknown> }> };
				};
				if (!nav.graft) {
					return { ok: false, reason: 'missing', namespace: '' };
				}
				const list = await nav.graft.list();
				const namespace = list[0]?.namespace ?? '';
				const h = await nav.graft.connect(namespace);
				(window as unknown as { __heldGraft: typeof h }).__heldGraft = h;
				const out = await h.call('presence', {});
				return { ok: Boolean(out), count: list.length, namespace };
			});
			expect(preFocusOk).toMatchObject({ ok: true });
			expect(preFocusOk.namespace).toBeTruthy();

			// Gap 4: Workbench navigator.environments works AND retains live held handle.
			await pWork.reload();
			const preWorkOk = await pWork.evaluate(async () => {
				const nav = navigator as unknown as {
					environments?: { list(): Promise<Array<{ id: string }>>; get(id: string, ns: string): Promise<{ call(m: string, i?: Record<string, unknown>): Promise<unknown> }> };
				};
				if (!nav.environments) {
					return { ok: false, reason: 'missing' };
				}
				const envs = await nav.environments.list();
				const h = await nav.environments.get(envs[0]!.id, 'workbench');
				(window as unknown as { __heldEnv: typeof h }).__heldEnv = h;
				const out = await h.call('ping', {});
				return { ok: Boolean(out), count: envs.length };
			});
			expect(preWorkOk).toMatchObject({ ok: true });

			// 2. Flip Global Safe Mode ON -> immediate LIVE cutoff across ALL 5 GAPS!
			await toggleSafeMode(options, true);

			// Gap 3 LIVE cutoff BEFORE reload: retained handle MUST reject NotAllowedError!
			const liveGraftCut = await pFocus.evaluate(async () => {
				const h = (window as unknown as { __heldGraft: { call(m: string, i?: Record<string, unknown>): Promise<unknown> } }).__heldGraft;
				try {
					await h.call('presence', {});
					return { blocked: false };
				} catch (err) {
					return { blocked: true, name: (err as Error).name };
				}
			});
			expect(liveGraftCut).toEqual({ blocked: true, name: 'NotAllowedError' });

			// Gap 4 LIVE cutoff BEFORE reload: retained handle MUST reject NotAllowedError!
			const liveEnvCut = await pWork.evaluate(async () => {
				const h = (window as unknown as { __heldEnv: { call(m: string, i?: Record<string, unknown>): Promise<unknown> } }).__heldEnv;
				try {
					await h.call('ping', {});
					return { blocked: false };
				} catch (err) {
					return { blocked: true, name: (err as Error).name };
				}
			});
			expect(liveEnvCut).toEqual({ blocked: true, name: 'NotAllowedError' });

			// Gap 5 & Gap 2: offers hidden and side-panel AI customization unmounted (0 new AI requests).
			ai.clearRequests();
			await spField.reload();
			await expect(spField.locator('#offers')).toBeHidden();
			await expect(spField.locator(`graft-customization[data-graft="${fieldId}"]`)).toHaveCount(0);
			expect(ai.requests()).toEqual([]);

			// Gap 1: app: shadow DOM removed after reload.
			await pIssue.reload();
			await expect(pIssue.locator('graft-customization')).toHaveCount(0);

			// Gap 3 & Gap 4 post-reload cutoff.
			await pFocus.reload();
			const postReloadGraft = await pFocus.evaluate(async (targetNs) => {
				const nav = navigator as unknown as { graft?: { list(): Promise<unknown[]>; connect(ns: string): Promise<unknown> } };
				if (!nav.graft) {
					return { blocked: true };
				}
				try {
					await nav.graft.connect(targetNs);
					return { blocked: false };
				} catch (err) {
					return { blocked: true, name: (err as Error).name };
				}
			}, preFocusOk.namespace);
			expect(postReloadGraft.blocked).toBe(true);

			await pWork.reload();
			const postReloadEnv = await pWork.evaluate(async () => {
				const nav = navigator as unknown as { environments?: { list(): Promise<unknown[]> } };
				if (!nav.environments) {
					return { blocked: true };
				}
				try {
					const list = await nav.environments.list();
					return { blocked: list.length === 0 };
				} catch (err) {
					return { blocked: true, name: (err as Error).name };
				}
			});
			expect(postReloadEnv.blocked).toBe(true);

			// 3. Flip Global Safe Mode OFF -> FULL RECOVERY across ALL 5 GAPS!
			await toggleSafeMode(options, false);

			// Gap 5 + Gap 2 recovery (cooldown-safe poll retries cleanly if ai.summarize cooldown is still draining; zero fixed sleep).
			await spField.reload();
			await expect(spField.locator('#offers')).toBeVisible();
			const recoveredFieldBox = spField.locator(`graft-customization[data-graft="${fieldId}"]`);
			await expect(recoveredFieldBox).toBeVisible();
			ai.clearRequests();
			await expect
				.poll(
					async () => {
						if (ai.requests().some((r) => r.target === 'service_worker' && r.method === 'POST')) {
							return true;
						}
						await recoveredFieldBox.getByRole('button', { name: /Summarize|Digest/i }).first().click();
						return ai.requests().some((r) => r.target === 'service_worker' && r.method === 'POST');
					},
					{ timeout: 20_000, intervals: [500, 1_000, 2_000] },
				)
				.toBe(true);
			await expect(recoveredFieldBox).toContainText(/Concise offline summary/i);

			// Gap 1 recovery:
			await pIssue.reload();
			await expect(pIssue.locator('graft-customization')).toBeVisible();

			// Gap 3 recovery (retry strictly on graft_cooldown from the pre-Safe-Mode presence call):
			await pFocus.reload();
			const recoveredGraft = await retryOnCooldown(() =>
				pFocus.evaluate(async () => {
					const nav = navigator as unknown as {
						graft?: { list(): Promise<Array<{ namespace: string }>>; connect(ns: string): Promise<{ call(m: string, i?: Record<string, unknown>): Promise<unknown>; close(): void }> };
					};
					if (!nav.graft) {
						return { ok: false };
					}
					const list = await nav.graft.list();
					const h = await nav.graft.connect(list[0]!.namespace);
					try {
						return { ok: Boolean(await h.call('presence', {})), count: list.length };
					} finally {
						h.close();
					}
				}),
			);
			expect(recoveredGraft).toMatchObject({ ok: true });

			// Gap 4 recovery:
			await pWork.reload();
			const recoveredEnv = await pWork.evaluate(async () => {
				const nav = navigator as unknown as {
					environments?: { list(): Promise<Array<{ id: string }>>; get(id: string, ns: string): Promise<{ call(m: string, i?: Record<string, unknown>): Promise<unknown>; close(): void }> };
				};
				if (!nav.environments) {
					return { ok: false };
				}
				const envs = await nav.environments.list();
				const h = await nav.environments.get(envs[0]!.id, 'workbench');
				try {
					return { ok: Boolean(await h.call('ping', {})), count: envs.length };
				} finally {
					h.close();
				}
			});
			expect(recoveredEnv).toMatchObject({ ok: true });
		});
	});

	test('T3-E2E-12: cross-origin cache and trust isolation prevents Site A bundles, surfaces, or mounts from poisoning Site B', async () => {
		await withResources(async (cleanup) => {
			const siteA = cleanup.use(await startHostileOfferSurfaceServer({ name: 'SiteA' }));
			const siteB = cleanup.use(await startHostileOfferSurfaceServer({ name: 'SiteB' }));
			const ext = cleanup.use(await launchExtension());

			const pageA = await openTab(ext.context, `${siteA.origin}/guide`);
			const pageB = await openTab(ext.context, `${siteB.origin}/spec-only`);
			const tabA = await tabIdFor(ext.worker, pageA.url());
			const tabB = await tabIdFor(ext.worker, pageB.url());

			const panelA = await openSidePanel(ext.context, ext.extensionId, tabA);
			await panelA.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(panelA.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			// Also enable and approve Site A's site-declared surface & app: customization.
			const surfaceA = await openTab(ext.context, `${siteA.origin}/surface-app`);
			const tabSurfA = await tabIdFor(ext.worker, surfaceA.url());
			const panelSurfA = await openSidePanel(ext.context, ext.extensionId, tabSurfA);
			await panelSurfA.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
			await waitForSiteSurfaceEnabled(ext.worker, siteA.origin);
			const appCardA = panelSurfA.locator('#offers .offer-card', { hasText: 'Issue Panel' });
			await expect(appCardA).toBeVisible();
			await appCardA.getByRole('button', { name: 'Verify & add' }).click();
			await expect(appCardA.getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			await approveCustomization(options, `site:${siteA.origin}#open-pages`);
			await approveCustomization(options, `app:${siteA.origin}#issue-panel`);

			// 1. Site A's bundle MUST NOT populate buildCache for Site B's spec-only page (which has no API key configured).
			const panelB = await openSidePanel(ext.context, ext.extensionId, tabB);
			await panelB.locator('#offers .offer-card[data-kind="spec"]').getByRole('button', { name: /Build & verify/i }).click();
			await expect(panelB.locator('[data-code="offer-no-model"]')).toBeVisible();

			// 2. Site A's approved side-panel customization sees zero tabs belonging to Site B.
			const boxA = panelA.locator(`graft-customization[data-graft="site:${siteA.origin}#open-pages"]`);
			await expect(boxA).toContainText('SiteA');
			await expect(boxA).not.toContainText('SiteB');

			// 3. Site A's approved app: surface mounts on Site A (positive control) and NEVER mounts on Site B's /surface-app.
			await surfaceA.reload();
			await expect(surfaceA.locator(`graft-customization[data-graft="app:${siteA.origin}#issue-panel"]`)).toBeVisible();
			const surfaceB = await openTab(ext.context, `${siteB.origin}/surface-app`);
			await surfaceB.waitForLoadState('networkidle');
			await expect(surfaceB.locator('graft-customization')).toHaveCount(0);
		});
	});
});
