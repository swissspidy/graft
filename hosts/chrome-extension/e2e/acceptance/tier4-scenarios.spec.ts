import { expect, test } from '@playwright/test';
import {
	approveCustomization,
	attachOfflineAiInterceptor,
	configureMockProvider,
	confirmCompileOfferCard,
	enableSiteSurfaceInOptions,
	launchExtension,
	openOptions,
	openSidePanel,
	openTab,
	readActivityLog,
	retryOnCooldown,
	revokeCustomization,
	runUnactivated,
	startPreview,
	stopPreview,
	tabIdFor,
	toggleSafeMode,
	triggerToolbarAction,
	waitForCompileOfferPage,
	waitForSiteSurfaceEnabled,
	withResources,
} from './helpers/extension.ts';
import {
	loadDemoServer,
	startHostileOfferSurfaceServer,
} from './helpers/servers.ts';

/**
 * Tier 4 Playwright Chromium E2E Real-World User Workflow Suite (5 scenarios).
 *
 * Exercises complete end-to-end user journeys spanning discovery, verification,
 * preview, approval, active use, upgrades, falsification labs, safe mode,
 * rollback, undo, and removal across all 4 flagship demos and the Unified Showcase.
 */

const IDLE_BUCKET_RE = /\b(active|idle|locked|1-5m|5-15m|15m\+|1m|5m|15m|60m|away|inactive)\b/i;

test.describe('[@tier4] Real-World Multi-Feature User Workflows', { tag: ['@tier4'] }, () => {
	test('T4-E2E-01: Fieldnotes BYO-LLM Adaptive Reading Digest & full Step 1 lifecycle (activeTab -> digest AI/idle/reading-list -> compile -> preview -> approve -> contextual -> stage v2 -> rollback -> undo -> remove)', async () => {
		await withResources(async (cleanup) => {
			const fieldnotes = cleanup.use(await loadDemoServer('site-offers', { name: 'Fieldnotes' }));
			const siteA = cleanup.use(await startHostileOfferSurfaceServer({ name: 'FieldnotesSpec' }));
			const siteB = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Almanac' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options, { apiKey: 'sk-t4-workflow-secret' });

			// Part 1: Real Demo 1 Fieldnotes Adaptive Reading Digest on localhostOrigin (activeTab -> page.context + idle.state + reading-list + ai.summarize + Undo).
			const digestPage = await openTab(ext.context, `${fieldnotes.localhostOrigin}/digest`);
			await triggerToolbarAction(ext.context, ext.extensionId, digestPage.url());
			const digestTab = await tabIdFor(ext.worker, digestPage.url());
			const digestPanel = await openSidePanel(ext.context, ext.extensionId, digestTab);

			const digestCard = digestPanel.locator('#offers .offer-card', { hasText: /Digest|Reading/i }).first();
			await expect(digestCard).toBeVisible();
			await digestCard.getByRole('button', { name: /Verify & add/i }).click();
			await expect(digestCard.getByText(/Waiting for approval/i)).toBeVisible();

			const digestSection = options.locator(`section[data-id^="site:${fieldnotes.localhostOrigin}#"]`, { hasText: /Digest|Reading/i }).first();
			const digestId = (await digestSection.getAttribute('data-id'))!;
			await approveCustomization(options, digestId);

			const digestBox = digestPanel.locator(`graft-customization[data-graft="${digestId}"]`);
			ai.clearRequests();
			await digestBox.getByRole('button', { name: /Summarize|Digest/i }).first().click();
			await expect(digestBox).toContainText(/Concise offline summary/i);
			await expect(digestBox).toContainText(IDLE_BUCKET_RE);
			expect(ai.requests().some((r) => r.target === 'service_worker' && r.method === 'POST')).toBe(true);

			const readingBtn = digestBox.getByRole('button', { name: /Reading list|Save/i }).first();
			await expect(readingBtn).toBeVisible();
			await readingBtn.click();
			const rlEntry = options.locator('.activity li').filter({ hasText: /reading/i }).first();
			await expect(rlEntry).toBeVisible();
			await rlEntry.getByRole('button', { name: 'Undo' }).click();
			await expect(rlEntry).toContainText(/Undone/i);

			// Part 2: Full Step 1 lifecycle (lazy discovery -> options.html compile -> preview -> approve -> contextual -> stage v2 -> rollback -> undo -> remove).
			const pageA = await openTab(ext.context, `${siteA.localhostOrigin}/spec-only`);
			siteA.clearLog();
			await triggerToolbarAction(ext.context, ext.extensionId, pageA.url());
			const tabA = await tabIdFor(ext.worker, pageA.url());
			const panelA = await openSidePanel(ext.context, ext.extensionId, tabA);

			await expect(panelA.locator('#offers .offer-card[data-kind="spec"]')).toBeVisible();
			expect(siteA.log().filter((l) => l.includes('/graft/'))).toEqual([]);

			ai.clearRequests();
			const compilePage = await waitForCompileOfferPage(
				ext.context,
				() => panelA.locator('#offers .offer-card[data-kind="spec"]').getByRole('button', { name: /Build & verify/i }).click(),
				options,
			);
			expect(ai.requests().filter((r) => r.method === 'POST')).toEqual([]);

			await confirmCompileOfferCard(compilePage, siteA.localhostOrigin);
			const idA = `site:${siteA.localhostOrigin}#open-pages`;
			const sectionA = compilePage.locator(`section[data-id="${idA}"]`);
			await expect(sectionA).toBeVisible();
			expect(ai.requests().filter((r) => r.method === 'POST').every((r) => r.target === 'page')).toBe(true);

			// Read-only Preview strips write buttons and stops cleanly.
			await startPreview(compilePage, idA);
			const previewBox = panelA.locator(`graft-customization[data-graft="${idA}"]`);
			await expect(previewBox).toBeVisible();
			await expect(previewBox.getByRole('button', { name: 'Bookmark' })).toHaveCount(0);
			await stopPreview(compilePage, idA);

			// Approve, bookmark, and verify contextual side panel on unrelated origin siteB.
			await approveCustomization(compilePage, idA);
			const liveBox = panelA.locator(`graft-customization[data-graft="${idA}"]`);
			await liveBox.getByRole('button', { name: 'Bookmark' }).first().click();
			await expect(liveBox.getByText(/Bookmarked/i)).toBeVisible();

			const pageB = await openTab(ext.context, `${siteB.origin}/guide`);
			const tabB = await tabIdFor(ext.worker, pageB.url());
			const panelB = await openSidePanel(ext.context, ext.extensionId, tabB);
			const otherSites = panelB.locator('details', { hasText: /Other sites\s*\(\d+\)/i });
			await expect(otherSites).toBeVisible();
			await expect(otherSites).toHaveJSProperty('open', false);

			// Stage v2 bundle while v1 stays live, approve v2 ('Open pages v2'), then Rollback to v1.
			siteA.setVersion(2);
			await pageA.goto(`${siteA.localhostOrigin}/`);
			await triggerToolbarAction(ext.context, ext.extensionId, pageA.url());
			await panelA.reload();
			await expect(panelA.locator('#offers .offer-card[data-kind="bundle"]')).toBeVisible();
			await panelA.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: /Verify & add|Stage update|Update/i }).click();
			await expect(sectionA.getByRole('button', { name: /Approve update|Approve staged/i })).toBeVisible();
			await sectionA.getByRole('button', { name: /Approve update|Approve staged/i }).click();
			await expect(panelA.locator(`graft-customization[data-graft="${idA}"]`)).toContainText('Open pages v2');

			await sectionA.getByRole('button', { name: /Rollback|Revert/i }).click();
			await expect(panelA.locator(`graft-customization[data-graft="${idA}"]`)).not.toContainText('Open pages v2');

			// Undo bookmark from Activity log and Remove customization cleanly.
			const bookmarkEntry = compilePage.locator('.activity li').filter({ hasText: /Creates a bookmark/i }).first();
			await bookmarkEntry.getByRole('button', { name: 'Undo' }).click();
			await expect(bookmarkEntry).toContainText(/Undone/i);

			await sectionA.getByRole('button', { name: 'Remove' }).click();
			await expect(compilePage.locator(`section[data-id="${idA}"]`)).toHaveCount(0);
			expect(await digestPage.content()).not.toContain('sk-t4-workflow-secret');
			expect(await pageA.content()).not.toContain('sk-t4-workflow-secret');
		});
	});

	test('T4-E2E-02: IssueDesk zero-adapter cooperating app (graft-surface -> ContractSandbox -> dynamic mount -> SPA nav -> v1->v2 upgrade -> revoke & undo)', async () => {
		await withResources(async (cleanup) => {
			const issueDesk = cleanup.use(await loadDemoServer('site-surface', { host: 'localhost' }));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${issueDesk.localhostOrigin}/`);
			await expect(page.locator('#board-issues')).toBeVisible();
			await page.waitForLoadState('networkidle');
			issueDesk.clearLog?.();

			// 1. Lazy discovery via real activeTab toolbar click on localhost.
			await triggerToolbarAction(ext.context, ext.extensionId, page.url());
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await expect(panel.locator('#offers .offer-card').first()).toBeVisible();
			const surfaceBtn = panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
			await expect(surfaceBtn).toBeVisible();
			await surfaceBtn.click();
			await waitForSiteSurfaceEnabled(ext.worker, issueDesk.localhostOrigin);
			const addBtn = panel.getByRole('button', { name: /Verify & add/i }).first();
			await expect(addBtn).toBeVisible();
			await addBtn.click();
			await expect(panel.getByText(/Waiting for approval/i)).toBeVisible();

			// Zero live API calls during ContractSandbox verification.
			expect((issueDesk.log?.() ?? []).filter((e) => e.includes('/api/'))).toEqual([]);

			// 2. Approve on options.html -> dynamic optional_host_permissions + content script mount.
			const options = await openOptions(ext.context, ext.extensionId);
			await enableSiteSurfaceInOptions(options, issueDesk.localhostOrigin);
			const section = options.locator(`section[data-id^="app:${issueDesk.localhostOrigin}#"]`).first();
			const appId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, appId);

			await page.reload();
			await expect(page.locator('graft-customization')).toBeVisible();
			await expect(page.locator('input[type="password"] graft-customization, [data-graft-locked] graft-customization')).toHaveCount(0);

			// 3. Perform an issue mutation and navigate via SPA routes.
			await page.locator('graft-customization').getByRole('button').first().click();
			const spaTarget = page.locator('[data-spa], nav a, nav button').nth(1);
			await spaTarget.click();
			await expect(page.locator('graft-customization')).toBeVisible();

			// 4. Upgrade IssueDesk from v1 -> v2 using declared migrations, then Revoke and Undo.
			expect(typeof issueDesk.setVersion).toBe('function');
			issueDesk.setVersion!(2);
			await page.reload();
			await section.getByRole('button', { name: /Check for update|Upgrade/i }).click();
			await expect(section.getByRole('button', { name: /Approve update|Approve staged/i })).toBeVisible();
			await section.getByRole('button', { name: /Approve update|Approve staged/i }).click();

			await revokeCustomization(options, appId);
			await page.reload();
			await expect(page.locator('graft-customization')).toHaveCount(0);

			const undoEntry = options.locator('.activity li').first();
			await undoEntry.getByRole('button', { name: 'Undo' }).click();
			await expect(undoEntry).toContainText(/Undone/i);
		});
	});

	test('T4-E2E-03: FocusNote page-consumable capabilities & interactive 4-attack Bypass Lab (CDP unactivated spoofed click, cooldown spam, raw URL probe, post-revocation replay)', async () => {
		await withResources(async (cleanup) => {
			const focusNote = cleanup.use(await loadDemoServer('page-bridge'));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options, { apiKey: 'sk-focusnote-hidden-key' });

			// 1. Before approval, navigator.graft must not expose approved capabilities.
			const page = await openTab(ext.context, `${focusNote.url}/`);
			const preApproval = await page.evaluate(async () => {
				const nav = navigator as unknown as { graft?: { list(): Promise<unknown[]> } };
				return nav.graft ? await nav.graft.list() : [];
			});
			expect(preApproval).toEqual([]);

			// 2. Verify, add, and approve the graft-bridge/1.0 build.
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();
			const section = options.locator(`section[data-id^="site:${focusNote.origin}#"]`).first();
			const bridgeId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, bridgeId);

			// 3. Attack 1 FIRST on freshly reloaded page via CDP userGesture: false (no prior Playwright gesture!).
			ai.clearRequests();
			await page.reload();
			const spoofed = await runUnactivated<{ isActive: boolean; ok: boolean; code?: string; message?: string }>(
				page,
				`(async () => {
					document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
					const isActive = navigator.userActivation?.isActive ?? false;
					const [desc] = await navigator.graft.list();
					const h = await navigator.graft.connect(desc.namespace);
					try {
						await h.call('classifyNote', { text: 'Synthetic click bypass attempt' });
						return { isActive, ok: true };
					} catch (err) {
						return { isActive, ok: false, code: err.code, message: err.message };
					} finally {
						h.close();
					}
				})()`,
			);
			expect(spoofed.isActive).toBe(false);
			expect(spoofed.ok).toBe(false);
			expect(spoofed.code ?? spoofed.message).toContain('graft_user_activation_required');
			expect(ai.requests()).toEqual([]);

			// 4. Legitimate quantized presence + BYO-LLM classify calls under genuine Playwright clicks.
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #bypass-output, #output, #result');
			await page.getByRole('button', { name: /Presence|Status|Refresh/i }).first().click();
			await expect(outputArea.filter({ hasText: IDLE_BUCKET_RE }).first()).toBeVisible();

			await page.getByRole('button', { name: /Classify/i }).first().click();
			await expect(outputArea.filter({ hasText: /Classified deterministically/i }).first()).toBeVisible();

			// 5. Remaining interactive Bypass Lab attacks (cooldown spam, raw URL probe, post-revocation replay).
			await page.getByRole('button', { name: /Cooldown spam|Rapid spam/i }).click();
			await expect(outputArea.filter({ hasText: /graft_cooldown|graft_rate_limited/ }).first()).toBeVisible();

			await page.getByRole('button', { name: /Raw URL|Probe/i }).click();
			await expect(outputArea.filter({ hasText: /redacted|excluded|blocked|not present/i }).first()).toBeVisible();

			await revokeCustomization(options, bridgeId);
			ai.clearRequests();
			const okCallsBeforeReplay = (await readActivityLog(ext.worker)).filter((e) => e.outcome === 'ok').length;
			await page.getByRole('button', { name: /Replay|Post-revocation/i }).click();
			await expect(outputArea.filter({ hasText: /NotAllowedError/ }).first()).toBeVisible();
			expect(ai.requests()).toEqual([]);
			expect((await readActivityLog(ext.worker)).filter((e) => e.outcome === 'ok').length).toBe(okCallsBeforeReplay);

			expect(await page.content()).not.toContain('sk-focusnote-hidden-key');
		});
	});

	test('T4-E2E-04: Environment Workbench multi-placement execution & complete 6-Vector Falsification Lab', async () => {
		await withResources(async (cleanup) => {
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${workbench.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			await expect(options.locator('#environments, section', { hasText: /Environments/i }).first()).toContainText(/\bL1\.5\b/);
			const section = options.locator(`section[data-id^="site:${workbench.origin}#"]`).first();
			const id = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, id);

			await page.reload();
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #env-output, #output, #result');
			// Legitimate execution inside fenced worker.
			await page.getByRole('button', { name: /Run.*fence/i }).click();
			await expect(outputArea.filter({ hasText: /\bL1\.5\b|fence.*ok/i }).first()).toBeVisible();

			// Trigger all 6 Falsification Lab vectors sequentially and verify every refusal code in scoped output containers.
			const vectors: Array<[RegExp, RegExp]> = [
				[/Key.?swap|Vector 1/i, /environment-key-mismatch/],
				[/Lying.*sandbox|Vector 2/i, /boundary-not-earned/],
				[/Timeout|Vector 3/i, /graft_timeout/],
				[/Oversized|Output|Vector 4/i, /graft_output_too_large/],
				[/Concurrency|Flood|Vector 5/i, /graft_concurrency_limit|unbounded-executor/],
				[/Revocation|Replay|Vector 6/i, /NotAllowedError/],
			];
			for (const [btnPattern, expectedCode] of vectors) {
				await page.getByRole('button', { name: btnPattern }).first().click();
				await expect(outputArea.filter({ hasText: expectedCode }).first()).toBeVisible();
			}
		});
	});

	test('T4-E2E-05: Unified Showcase Hub multi-app switching, pre-Safe-Mode controls, live Safe Mode cutoff across all 4 demos, and full recovery', async () => {
		await withResources(async (cleanup) => {
			const showcase = cleanup.use(await loadDemoServer('showcase'));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const hub = await openTab(ext.context, showcase.url);
			const demoLabels = [/Fieldnotes/i, /IssueDesk/i, /FocusNote/i, /Environment Workbench/i];
			const openedPages = [];
			for (const label of demoLabels) {
				const link = hub.getByRole('link', { name: label });
				await expect(link).toBeVisible();
				const href = await link.getAttribute('href');
				expect(href).toBeTruthy();
				openedPages.push(await openTab(ext.context, new URL(href!, showcase.url).href));
			}
			const [fieldnotesPage, issueDeskPage, focusNotePage, workbenchPage] = openedPages as [
				(typeof openedPages)[0],
				(typeof openedPages)[0],
				(typeof openedPages)[0],
				(typeof openedPages)[0],
			];

			// Discover and add offers/surfaces across all 4 demo tabs, waiting for completion BEFORE closing each side panel.
			for (const demoPage of openedPages) {
				const t = await tabIdFor(ext.worker, demoPage.url());
				const sp = await openSidePanel(ext.context, ext.extensionId, t);
				await expect(sp.locator('#offers .offer-card').first()).toBeVisible();
				if (demoPage === issueDeskPage) {
					const surfaceBtn = sp.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
					await expect(surfaceBtn).toBeVisible();
					await surfaceBtn.click();
					await waitForSiteSurfaceEnabled(ext.worker, new URL(demoPage.url()).origin);
				}
				const addBtn = sp.getByRole('button', { name: /Verify & add/i }).first();
				await expect(addBtn).toBeVisible();
				await addBtn.click();
				await expect(sp.getByText(/Waiting for approval/i)).toBeVisible();
				await sp.close();
			}

			// Explicitly wait for all 4 opened demo origins on options.html (never matching packaged my-tasks or stale-tabs) and approve each by exact data-id.
			const fieldOrigin = new URL(fieldnotesPage.url()).origin;
			const issueOrigin = new URL(issueDeskPage.url()).origin;
			const focusOrigin = new URL(focusNotePage.url()).origin;
			const workOrigin = new URL(workbenchPage.url()).origin;

			const fieldSection = options.locator(`section[data-id^="site:${fieldOrigin}#"]`).first();
			const issueSection = options.locator(`section[data-id^="app:${issueOrigin}#"]`).first();
			const focusSection = options.locator(`section[data-id^="site:${focusOrigin}#"]`).first();
			const workSection = options.locator(`section[data-id^="site:${workOrigin}#"]`).first();
			await expect(fieldSection).toBeVisible();
			await expect(issueSection).toBeVisible();
			await expect(focusSection).toBeVisible();
			await expect(workSection).toBeVisible();

			const fieldId = (await fieldSection.getAttribute('data-id'))!;
			const issueId = (await issueSection.getAttribute('data-id'))!;
			const focusId = (await focusSection.getAttribute('data-id'))!;
			const workId = (await workSection.getAttribute('data-id'))!;
			expect(fieldId).toBeTruthy();
			expect(issueId).toBeTruthy();
			expect(focusId).toBeTruthy();
			expect(workId).toBeTruthy();
			for (const demoId of [fieldId, issueId, focusId, workId]) {
				await approveCustomization(options, demoId);
			}

			// 1. Pre-Safe-Mode POSITIVE CONTROLS across ALL 4 demos (including held navigator.graft & navigator.environments handles!).
			const fieldnotesTab = await tabIdFor(ext.worker, fieldnotesPage.url());
			const fieldPanel = await openSidePanel(ext.context, ext.extensionId, fieldnotesTab);
			await expect(fieldPanel.locator(`graft-customization[data-graft="${fieldId}"]`)).toBeVisible();

			await issueDeskPage.reload();
			await expect(issueDeskPage.locator(`graft-customization[data-graft="${issueId}"]`)).toBeVisible();

			await focusNotePage.reload();
			const preFocus = await focusNotePage.evaluate(async () => {
				const nav = navigator as unknown as {
					graft?: { list(): Promise<Array<{ namespace: string }>>; connect(ns: string): Promise<{ call(m: string, i?: Record<string, unknown>): Promise<unknown> }> };
				};
				if (!nav.graft) {
					return { ok: false };
				}
				const [desc] = await nav.graft.list();
				const h = await nav.graft.connect(desc!.namespace);
				(window as unknown as { __showcaseGraft: typeof h }).__showcaseGraft = h;
				return { ok: Boolean(await h.call('presence', {})) };
			});
			expect(preFocus).toEqual({ ok: true });

			await workbenchPage.reload();
			const preWork = await workbenchPage.evaluate(async () => {
				const nav = navigator as unknown as {
					environments?: { list(): Promise<Array<{ id: string }>>; get(id: string, ns: string): Promise<{ call(m: string, i?: Record<string, unknown>): Promise<unknown> }> };
				};
				if (!nav.environments) {
					return { ok: false };
				}
				const [env] = await nav.environments.list();
				const h = await nav.environments.get(env!.id, 'workbench');
				(window as unknown as { __showcaseEnv: typeof h }).__showcaseEnv = h;
				return { ok: Boolean(await h.call('ping', {})) };
			});
			expect(preWork).toEqual({ ok: true });

			// 2. Toggle global Safe Mode ON -> live cutoff BEFORE reload + post-reload across ALL 4 demos!
			await toggleSafeMode(options, true);

			const liveGraftBlocked = await focusNotePage.evaluate(async () => {
				const h = (window as unknown as { __showcaseGraft: { call(m: string, i?: Record<string, unknown>): Promise<unknown> } }).__showcaseGraft;
				try {
					await h.call('presence', {});
					return { blocked: false };
				} catch (err) {
					return { blocked: true, name: (err as Error).name };
				}
			});
			expect(liveGraftBlocked).toEqual({ blocked: true, name: 'NotAllowedError' });

			const liveEnvBlocked = await workbenchPage.evaluate(async () => {
				const h = (window as unknown as { __showcaseEnv: { call(m: string, i?: Record<string, unknown>): Promise<unknown> } }).__showcaseEnv;
				try {
					await h.call('ping', {});
					return { blocked: false };
				} catch (err) {
					return { blocked: true, name: (err as Error).name };
				}
			});
			expect(liveEnvBlocked).toEqual({ blocked: true, name: 'NotAllowedError' });

			await issueDeskPage.reload();
			await expect(issueDeskPage.locator('graft-customization')).toHaveCount(0);

			await fieldPanel.reload();
			await expect(fieldPanel.locator('#offers')).toBeHidden();
			await expect(fieldPanel.locator(`graft-customization[data-graft="${fieldId}"]`)).toHaveCount(0);

			// 3. Toggle Safe Mode OFF -> FULL RECOVERY across ALL 4 demos!
			await toggleSafeMode(options, false);

			await fieldPanel.reload();
			await expect(fieldPanel.locator('#offers')).toBeVisible();
			await expect(fieldPanel.locator(`graft-customization[data-graft="${fieldId}"]`)).toBeVisible();

			await issueDeskPage.reload();
			await expect(issueDeskPage.locator(`graft-customization[data-graft="${issueId}"]`)).toBeVisible();

			await focusNotePage.reload();
			const recoveredFocus = await retryOnCooldown(() =>
				focusNotePage.evaluate(async () => {
					const nav = navigator as unknown as {
						graft?: { list(): Promise<Array<{ namespace: string }>>; connect(ns: string): Promise<{ call(m: string, i?: Record<string, unknown>): Promise<unknown>; close(): void }> };
					};
					if (!nav.graft) {
						return { ok: false };
					}
					const [desc] = await nav.graft.list();
					const h = await nav.graft.connect(desc!.namespace);
					try {
						return { ok: Boolean(await h.call('presence', {})) };
					} finally {
						h.close();
					}
				}),
			);
			expect(recoveredFocus).toEqual({ ok: true });

			await workbenchPage.reload();
			const recoveredWork = await workbenchPage.evaluate(async () => {
				const nav = navigator as unknown as {
					environments?: { list(): Promise<Array<{ id: string }>>; get(id: string, ns: string): Promise<{ call(m: string, i?: Record<string, unknown>): Promise<unknown>; close(): void }> };
				};
				if (!nav.environments) {
					return { ok: false };
				}
				const [env] = await nav.environments.list();
				const h = await nav.environments.get(env!.id, 'workbench');
				try {
					return { ok: Boolean(await h.call('ping', {})) };
				} finally {
					h.close();
				}
			});
			expect(recoveredWork).toEqual({ ok: true });
		});
	});
});
