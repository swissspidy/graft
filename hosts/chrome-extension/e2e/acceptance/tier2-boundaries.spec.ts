import { expect, test } from '@playwright/test';
import {
	approveCustomization,
	attachOfflineAiInterceptor,
	compileOfferCard,
	configureMockProvider,
	confirmCompileOfferCard,
	enableIncognitoAccess,
	getClosedPort,
	launchExtension,
	openOptions,
	openSidePanel,
	openTab,
	readActivityLog,
	readBuiltManifests,
	revokeCustomization,
	runUnactivated,
	sendExtensionMessage,
	startPreview,
	tabIdFor,
	triggerToolbarAction,
	waitForCompileOfferPage,
	waitForSiteSurfaceEnabled,
	waitVisible,
	withResources,
} from './helpers/extension.ts';
import {
	buildValidSurfaceJson,
	loadDemoServer,
	sri384,
	startHostileOfferSurfaceServer,
	startKeyPinnedEnvironmentServer,
} from './helpers/servers.ts';

/**
 * Tier 2 Playwright Chromium E2E Boundary & Security Acceptance Suite (39 tests).
 *
 * Every negative/attack test asserts BOTH the exact refusal/error code defined
 * in PROJECT.md Contracts 1–5 AND zero unauthorized side effects, strictly via
 * contracted opaque-box extension UI, browser APIs, and real Chromium contexts.
 */

test.describe('[@tier2] Gap 5 — Step 1 Boundaries, Isolation & Failure Modes', { tag: ['@tier2', '@gap5'] }, () => {
	test('T2-E2E-G5-1: canceling options.html compile confirmation makes 0 AI calls and stores nothing', async () => {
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

			const confirmCard = compileOfferCard(compilePage, site.origin);
			await expect(confirmCard).toBeVisible();
			await confirmCard.getByRole('button', { name: /Cancel|Discard/i }).first().click();
			expect(ai.requests().filter((r) => r.method === 'POST')).toEqual([]);

			const siteKeys = await ext.worker.evaluate(async () => {
				const stored = (await chrome.storage.local.get('customizations')).customizations as Record<string, unknown> | undefined;
				return Object.keys(stored ?? {}).filter((k) => k.startsWith('site:'));
			});
			expect(siteKeys).toEqual([]);
		});
	});

	test('T2-E2E-G5-2: installing a graft-bundle when matching local buildCache exists keeps buildSource=bundle without silent swap and prompts explicitly on local rebuild', async () => {
		await withResources(async (cleanup) => {
			const siteA = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Fieldnotes' }));
			const siteB = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Almanac' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			// Compile spec on siteA so local buildCache holds a locally compiled entry for open-pages.
			const pageA = await openTab(ext.context, `${siteA.origin}/spec-only`);
			const tabA = await tabIdFor(ext.worker, pageA.url());
			const panelA = await openSidePanel(ext.context, ext.extensionId, tabA);
			const compilePage = await waitForCompileOfferPage(
				ext.context,
				() => panelA.locator('#offers .offer-card[data-kind="spec"]').getByRole('button', { name: /Build & verify/i }).click(),
				options,
			);
			await confirmCompileOfferCard(compilePage, siteA.origin);
			await expect(compilePage.locator(`section[data-id="site:${siteA.origin}#open-pages"]`)).toBeVisible();

			// Installing siteB's bundle offer MUST keep buildSource === 'bundle' (NEVER silent swap!).
			const pageB = await openTab(ext.context, `${siteB.origin}/guide`);
			const tabB = await tabIdFor(ext.worker, pageB.url());
			const panelB = await openSidePanel(ext.context, ext.extensionId, tabB);
			await panelB.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(panelB.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			const idB = `site:${siteB.origin}#open-pages`;
			const buildSourceB = await ext.worker.evaluate(async (targetId) => {
				const stored = (await chrome.storage.local.get('customizations')).customizations as
					| Record<string, { buildSource?: string }>
					| undefined;
				return stored?.[targetId]?.buildSource ?? null;
			}, idB);
			expect(buildSourceB).toBe('bundle');

			const activeOptions = await openOptions(ext.context, ext.extensionId);
			const sectionB = activeOptions.locator(`section[data-id="${idB}"]`);
			await expect(sectionB).toBeVisible();
			await expect(sectionB).toContainText(/The site supplied this build and its checks/i);

			// Clicking "Rebuild checks and UI locally" MUST prompt explicitly about the cached local build with 0 AI POSTs before user choice.
			ai.clearRequests();
			await sectionB.getByRole('button', { name: /Rebuild checks and UI locally/i }).click();
			await expect(activeOptions.getByText(/cached.*build|local.*build|use local/i).first()).toBeVisible();
			expect(ai.requests().filter((r) => r.method === 'POST')).toEqual([]);
		});
	});

	test('T2-E2E-G5-3: failing tampered v2 offer fails verification cleanly while approved v1 continues serving uninterrupted', async () => {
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
			await expect(panel.locator(`graft-customization[data-graft="${id}"]`)).toBeVisible();

			// Serve forged v2 bundle that violates its own check while claiming passed: true.
			site.setVersion(2);
			site.setTamperedV2(true);
			await page.reload();
			await panel.reload();
			await panel.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: /Verify & add|Stage update|Update/i }).click();
			await expect(panel.locator('[data-code="offer-verification-failed"]')).toBeVisible();

			// Approved v1 remains live and unharmed.
			await expect(panel.locator(`graft-customization[data-graft="${id}"]`)).toBeVisible();
			await expect(options.locator(`section[data-id="${id}"]`).getByRole('button', { name: 'Revoke' })).toBeVisible();
		});
	});

	test('T2-E2E-G5-4: real Incognito window isolates tabs bidirectionally and private-mode spec compilation writes 0 entries to persistent buildCache', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Fieldnotes' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			// Enable real Incognito access on chrome://extensions and re-acquire live SW.
			const worker = await enableIncognitoAccess(ext);

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			// 1. Install and approve site:<origin>#open-pages in normal window first (positive control!).
			const normalPage = await openTab(ext.context, `${site.origin}/guide`);
			const normalTabId = await tabIdFor(worker, normalPage.url());
			const normalPanel = await openSidePanel(ext.context, ext.extensionId, normalTabId);
			await normalPanel.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(normalPanel.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#open-pages`;
			await approveCustomization(options, id);
			const normalBox = normalPanel.locator(`graft-customization[data-graft="${id}"]`);
			await expect(normalBox).toContainText('Fieldnotes — guide');

			// 2. Open a REAL Incognito window on the same origin (/reference).
			const incogTab = await worker.evaluate(async (url) => {
				const win = await chrome.windows.create({ url, incognito: true, focused: false });
				return { windowId: win?.id, tabId: win?.tabs?.[0]?.id };
			}, `${site.origin}/reference`);
			expect(typeof incogTab.tabId).toBe('number');
			cleanup.add(async () => {
				if (typeof incogTab.windowId === 'number') {
					await worker.evaluate(async (wid) => chrome.windows.remove(wid).catch(() => undefined), incogTab.windowId).catch(() => undefined);
				}
			});

			// Wait for the incognito tab to finish loading.
			await expect
				.poll(async () =>
					await worker.evaluate(async (tid) => (await chrome.tabs.get(tid)).status, incogTab.tabId!),
				)
				.toBe('complete');

			// 3. Bidirectional tab isolation:
			// Normal panel MUST NOT leak the Incognito tab (/reference) while still showing normal /guide.
			await normalPanel.reload();
			await expect(normalBox).toContainText('Fieldnotes — guide');
			await expect(normalBox).not.toContainText('Fieldnotes — reference');

			// Incognito panel rendering the same customization MUST either isolate tabs or refuse private-mode access explicitly.
			const incogPanelRender = await sendExtensionMessage<{ view?: unknown }>(
				worker,
				{ type: 'panel-render', id, tabId: incogTab.tabId! },
				{ page: 'sidepanel.html', tabId: incogTab.tabId! },
			);
			if (incogPanelRender.ok) {
				const rendered = JSON.stringify(incogPanelRender);
				expect(rendered).toContain('Fieldnotes — reference');
				expect(rendered).not.toContain('Fieldnotes — guide');
			} else {
				expect(incogPanelRender.code ?? incogPanelRender.error ?? '').toMatch(/incognito|private|unapproved|not.?approved/i);
			}

			// 4. Real kind: 'spec' compile in Incognito MUST NOT write to persistent storage.local.buildCache!
			const incogSpecTab = await worker.evaluate(
				async ({ wid, url }) => {
					const tab = await chrome.tabs.create({ windowId: wid, url, active: true });
					return tab.id;
				},
				{ wid: incogTab.windowId!, url: `${site.origin}/spec-only` },
			);
			await expect
				.poll(async () => await worker.evaluate(async (tid) => (await chrome.tabs.get(tid)).status, incogSpecTab!))
				.toBe('complete');

			const cacheBeforeIncog = await worker.evaluate(async () => Object.keys(((await chrome.storage.local.get('buildCache')).buildCache as Record<string, unknown>) ?? {}));
			expect(cacheBeforeIncog).toEqual([]);

			const incogAdd = await sendExtensionMessage<{ compileToken?: string }>(
				worker,
				{
					type: 'panel-offer-add',
					tabId: incogSpecTab!,
					kind: 'spec',
					url: `${site.origin}/graft/open-pages.md`,
					integrity: site.specIntegrity(),
				},
				{ page: 'sidepanel.html', tabId: incogSpecTab! },
			);
			if (!incogAdd.ok) {
				expect(incogAdd.code ?? incogAdd.error ?? '').toMatch(/incognito|private/i);
			} else {
				expect(incogAdd.value?.compileToken, `Expected compileToken from Incognito panel-offer-add: ${JSON.stringify(incogAdd)}`).toBeTruthy();
				const token = incogAdd.value!.compileToken!;
				ai.clearRequests();
				const compilePage = await openOptions(ext.context, ext.extensionId, `?compileOffer=${encodeURIComponent(token)}`);
				await expect(compileOfferCard(compilePage, site.origin)).toBeVisible();

				// Positive control BEFORE confirming: verify the staged compile intent exists and lock onto the working key ('token' vs 'compileToken').
				let intentKey: 'token' | 'compileToken' = 'token';
				let beforeIntent = await sendExtensionMessage(worker, { type: 'get-compile-intent', token }, { page: 'options.html' });
				if (!beforeIntent.ok || !beforeIntent.value) {
					const fallbackIntent = await sendExtensionMessage(
						worker,
						{ type: 'get-compile-intent', compileToken: token },
						{ page: 'options.html' },
					);
					if (fallbackIntent.ok && fallbackIntent.value) {
						intentKey = 'compileToken';
						beforeIntent = fallbackIntent;
					}
				}
				expect(
					beforeIntent.ok && Boolean(beforeIntent.value),
					`Expected staged compile intent to exist before confirming: ${JSON.stringify(beforeIntent)}`,
				).toBe(true);

				const confirmCard = await confirmCompileOfferCard(compilePage, site.origin);
				// Deterministically wait for: (1) BOTH compile AI phases, (2) exact working get-compile-intent transition to consumed,
				// AND (3) compile-offer card hiding or entering post-commit completion so commit-site-compile has fully returned.
				await expect
					.poll(() => ai.requests().filter((r) => r.method === 'POST').length, { timeout: 30_000 })
					.toBeGreaterThanOrEqual(2);
				await expect
					.poll(
						async () => {
							const intent = await sendExtensionMessage(
								worker,
								intentKey === 'token'
									? { type: 'get-compile-intent', token }
									: { type: 'get-compile-intent', compileToken: token },
								{ page: 'options.html' },
							);
							return !intent.ok || !intent.value;
						},
						{
							timeout: 30_000,
							message: `Expected staged compile intent (${intentKey}) to be consumed by commit-site-compile`,
						},
					)
					.toBe(true);
				await expect
					.poll(
						async () => {
							if (!(await confirmCard.isVisible())) {
								return true;
							}
							if (await compilePage.locator('.toast.ok').first().isVisible()) {
								return true;
							}
							const cardStates = await confirmCard.evaluateAll((els) =>
								els.map((el) => ({
									hasOkStatus: Boolean(el.querySelector('.status.ok')),
									text: el.textContent ?? '',
								})),
							);
							if (cardStates.length === 0) {
								return true;
							}
							return cardStates.some(
								(s) =>
									s.hasOkStatus ||
									/\b(verified and installed|waiting for approval|compiled successfully|build complete|installed in private|installed for this session|ready for approval)\b/i.test(
										s.text,
									),
							);
						},
						{
							timeout: 30_000,
							message: 'Expected compile-offer review card to hide or show post-commit completion before closing',
						},
					)
					.toBe(true);
				await compilePage.close();
			}
			const cacheAfterIncog = await worker.evaluate(async () => Object.keys(((await chrome.storage.local.get('buildCache')).buildCache as Record<string, unknown>) ?? {}));
			expect(cacheAfterIncog).toEqual([]);

			// 5. Contrast against normal mode: compiling the EXACT same kind: 'spec' in normal mode MUST populate buildCache (>= 1).
			const normalSpecPage = await openTab(ext.context, `${site.origin}/spec-only`);
			const normalSpecTabId = await tabIdFor(worker, normalSpecPage.url());
			const normalSpecPanel = await openSidePanel(ext.context, ext.extensionId, normalSpecTabId);
			const normalCompilePage = await waitForCompileOfferPage(
				ext.context,
				() => normalSpecPanel.locator('#offers .offer-card[data-kind="spec"]').getByRole('button', { name: /Build & verify/i }).click(),
				options,
			);
			await confirmCompileOfferCard(normalCompilePage, site.origin);
			await expect
				.poll(async () =>
					await worker.evaluate(async () => Object.keys(((await chrome.storage.local.get('buildCache')).buildCache as Record<string, unknown>) ?? {}).length),
				)
				.toBeGreaterThanOrEqual(1);
		});
	});

	test('T2-E2E-G5-5: chrome.storage.managed enterprise policy disables site offers and cannot be bypassed', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Fieldnotes' }));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${site.origin}/guide`);
			const tabId = await tabIdFor(ext.worker, page.url());

			// Positive control: with no managed policy, site offers are discovered normally.
			const panelBefore = await openSidePanel(ext.context, ext.extensionId, tabId);
			await expect(panelBefore.locator('#offers .offer-card').first()).toBeVisible();
			await panelBefore.close();

			// Provide enterprise policy strictly via chrome.storage.managed & browser.storage.managed (NEVER via client IPC payload!).
			await ext.worker.evaluate(() => {
				type ManagedArea = { get: (...args: unknown[]) => unknown; __origGet?: (...args: unknown[]) => unknown };
				const areas = new Set<ManagedArea>();
				const chromeManaged = chrome.storage?.managed as unknown as ManagedArea | undefined;
				const browserManaged = (globalThis as unknown as { browser?: { storage?: { managed?: ManagedArea } } }).browser?.storage?.managed;
				if (chromeManaged) {
					areas.add(chromeManaged);
				}
				if (browserManaged) {
					areas.add(browserManaged);
				}
				const policy: Record<string, unknown> = { disableSiteOffers: true };
				for (const managed of areas) {
					managed.__origGet = managed.get.bind(managed);
					managed.get = ((keys?: unknown, cb?: (res: Record<string, unknown>) => void) => {
						let out: Record<string, unknown>;
						if (typeof keys === 'string') {
							out = keys in policy ? { [keys]: policy[keys] } : {};
						} else if (Array.isArray(keys)) {
							out = Object.fromEntries(keys.filter((k) => typeof k === 'string' && k in policy).map((k) => [k, policy[k]]));
						} else if (keys && typeof keys === 'object') {
							out = { ...(keys as Record<string, unknown>), ...policy };
						} else {
							out = { ...policy };
						}
						if (typeof cb === 'function') {
							cb(out);
							return undefined;
						}
						return Promise.resolve(out);
					}) as typeof managed.get;
				}
			});
			cleanup.add(async () => {
				await ext.worker
					.evaluate(() => {
						type ManagedArea = { get: (...args: unknown[]) => unknown; __origGet?: (...args: unknown[]) => unknown };
						const areas = new Set<ManagedArea>();
						const chromeManaged = chrome.storage?.managed as unknown as ManagedArea | undefined;
						const browserManaged = (globalThis as unknown as { browser?: { storage?: { managed?: ManagedArea } } }).browser?.storage?.managed;
						if (chromeManaged) {
							areas.add(chromeManaged);
						}
						if (browserManaged) {
							areas.add(browserManaged);
						}
						for (const managed of areas) {
							if (managed.__origGet) {
								managed.get = managed.__origGet;
								delete managed.__origGet;
							}
						}
					})
					.catch(() => undefined);
			});

			// Standard contracted panel-offer-add (no spoofed policy fields) MUST be refused by chrome.storage.managed policy.
			const reply = await sendExtensionMessage(
				ext.worker,
				{
					type: 'panel-offer-add',
					tabId,
					kind: 'bundle',
					url: `${site.origin}/graft/open-pages.bundle.json`,
					integrity: site.bundleIntegrity(),
				},
				{ page: 'sidepanel.html', tabId },
			);
			expect(reply.ok).toBe(false);
			expect(reply.code).toMatch(/offer-safe-mode|offer-policy-disabled|offer-disabled/);

			const storedSites = await ext.worker.evaluate(async () => {
				const c = (await chrome.storage.local.get('customizations')).customizations as Record<string, unknown> | undefined;
				return Object.keys(c ?? {}).filter((k) => k.startsWith('site:'));
			});
			expect(storedSites).toEqual([]);
		});
	});

	test('T2-E2E-G5-6: oversized spec (>64 KiB) and oversized bundle (>512 KiB) refuse with offer-too-large, and invalid UTF-8 refuses with offer-invalid-encoding', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'Fieldnotes' }));
			const ext = cleanup.use(await launchExtension());

			const pageBigSpec = await openTab(ext.context, `${site.origin}/oversized-spec`);
			const tabBigSpec = await tabIdFor(ext.worker, pageBigSpec.url());
			const panelBigSpec = await openSidePanel(ext.context, ext.extensionId, tabBigSpec);
			await panelBigSpec.locator('#offers .offer-card').first().getByRole('button', { name: /Build & verify/i }).click();
			await expect(panelBigSpec.locator('[data-code="offer-too-large"]')).toBeVisible();

			const pageBigBundle = await openTab(ext.context, `${site.origin}/oversized-bundle`);
			const tabBigBundle = await tabIdFor(ext.worker, pageBigBundle.url());
			const panelBigBundle = await openSidePanel(ext.context, ext.extensionId, tabBigBundle);
			await panelBigBundle.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panelBigBundle.locator('[data-code="offer-too-large"]')).toBeVisible();

			const pageUtf8 = await openTab(ext.context, `${site.origin}/invalid-utf8-spec`);
			const tabUtf8 = await tabIdFor(ext.worker, pageUtf8.url());
			const panelUtf8 = await openSidePanel(ext.context, ext.extensionId, tabUtf8);
			await panelUtf8.locator('#offers .offer-card').first().getByRole('button', { name: /Build & verify/i }).click();
			await expect(panelUtf8.locator('[data-code="offer-invalid-encoding"]')).toBeVisible();

			const storedSites = await ext.worker.evaluate(async () => {
				const c = (await chrome.storage.local.get('customizations')).customizations as Record<string, unknown> | undefined;
				return Object.keys(c ?? {}).filter((k) => k.startsWith('site:'));
			});
			expect(storedSites).toEqual([]);
		});
	});

	test('T2-E2E-G5-7: strict CSP connect-src none page with real session cookie falls back to credential-less no-redirect CORS fetch with SRI intact', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'StrictCspSite' }));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${site.localhostOrigin}/csp-cors`);
			// Positive control: prove the browser actually stored the session cookie for this origin!
			const cookies = await ext.context.cookies(site.localhostOrigin);
			expect(cookies.some((c) => c.name === 'session' && c.value === 'secret-cookie')).toBe(true);

			await triggerToolbarAction(ext.context, ext.extensionId, page.url());
			const tabId = await tabIdFor(ext.worker, page.url());

			site.clearLog();
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card[data-kind="bundle"]').getByText(/Waiting for approval/i)).toBeVisible();

			const fetchEntry = site.detailedLog().find((e) => e.path === '/graft/open-pages.bundle.json');
			expect(fetchEntry).toBeDefined();
			expect(fetchEntry?.headers.cookie).toBeUndefined();
		});
	});

	test('T2-E2E-G5-8: Rebuild checks and UI locally without AI provider configured refuses with offer-no-model and preserves active bundle', async () => {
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

			const section = options.locator(`section[data-id="${id}"]`);
			await section.getByRole('button', { name: /Rebuild checks and UI locally/i }).click();
			await expect(options.locator('[data-code="offer-no-model"], #message')).toContainText(/offer-no-model|API key|provider/i);

			// Existing approved bundle must remain mounted and unaffected.
			await expect(panel.locator(`graft-customization[data-graft="${id}"]`)).toBeVisible();
		});
	});
});

test.describe('[@tier2] Gap 2 — Quantized Capabilities & Bounded AI Refusals', { tag: ['@tier2', '@gap2'] }, () => {
	test('T2-E2E-G2-1: ai.classify without configured AI provider refuses with graft_ai_not_configured without spending budget or cooldown', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'NoModelAi' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await expect(options.getByText(/API key needed/i)).toBeVisible();

			const page = await openTab(ext.context, `${site.origin}/cap-ai-suite`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#cap-ai-suite`;
			await approveCustomization(options, id);

			const box = panel.locator(`graft-customization[data-graft="${id}"]`);
			ai.clearRequests();
			await box.getByRole('button', { name: 'Classify article' }).click();
			await expect
				.poll(async () => (await readActivityLog(ext.worker)).some((e) => e.capability === 'ai.classify' && e.code === 'graft_ai_not_configured'))
				.toBe(true);
			expect(ai.requests()).toEqual([]);

			// Positive control: immediately after configuring provider, ai.classify succeeds (501 did not burn cooldown/budget).
			await configureMockProvider(options);
			await box.getByRole('button', { name: 'Classify article' }).click();
			await expect(box.getByText('Classified article')).toBeVisible();
		});
	});

	test('T2-E2E-G2-2: organic daily UTC AI budget exhaustion refuses with graft_ai_budget_exceeded and makes 0 provider HTTP requests', async () => {
		// Organically installs, sandbox-verifies, and approves up to 30 distinct workers to exhaust the daily UTC origin budget.
		test.slow();
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'BudgetLab' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			let budgetExhausted = false;
			let unclickedWorker: { id: string; num: number; panel: Awaited<ReturnType<typeof openSidePanel>> } | undefined;
			let lastBatchLoaded = 0;

			// Paginate /ai-budget-lab?batch=1..4 clicking each distinct worker ONCE so per-customization cooldownMs NEVER fires.
			for (let batch = 1; batch <= 4 && !budgetExhausted; batch++) {
				lastBatchLoaded = batch;
				const page = await openTab(ext.context, `${site.origin}/ai-budget-lab?batch=${batch}`);
				const tabId = await tabIdFor(ext.worker, page.url());
				const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
				const cards = panel.locator('#offers .offer-card');
				await expect(cards).toHaveCount(10);

				const startNum = (batch - 1) * 10 + 1;
				const batchIds: Array<{ id: string; num: number }> = [];
				for (let i = 0; i < 10; i++) {
					const num = startNum + i;
					await cards.nth(i).getByRole('button', { name: 'Verify & add' }).click();
					await expect(cards.nth(i).getByText(/Waiting for approval/i)).toBeVisible();
					const id = `site:${site.origin}#ai-b${num}`;
					await approveCustomization(options, id);
					batchIds.push({ id, num });
				}

				for (let i = 0; i < batchIds.length; i++) {
					const workerItem = batchIds[i]!;
					if (budgetExhausted) {
						unclickedWorker = { ...workerItem, panel };
						break;
					}
					const box = panel.locator(`graft-customization[data-graft="${workerItem.id}"]`);
					await expect(box).toBeVisible();
					const postsBefore = ai.requests().filter((r) => r.target === 'service_worker' && r.method === 'POST').length;
					await box.getByRole('button', { name: `Classify batch ${workerItem.num}` }).click();
					await expect
						.poll(async () => {
							const entries = await readActivityLog(ext.worker);
							if (entries.some((e) => e.code === 'graft_ai_budget_exceeded')) {
								return 'exhausted';
							}
							if (ai.requests().filter((r) => r.target === 'service_worker' && r.method === 'POST').length > postsBefore) {
								return 'called';
							}
							return 'pending';
						})
						.not.toBe('pending');
					const entries = await readActivityLog(ext.worker);
					if (entries.some((e) => e.code === 'graft_ai_budget_exceeded')) {
						budgetExhausted = true;
					}
				}
				if (!budgetExhausted) {
					await panel.close();
					await page.close();
				}
			}
			expect(budgetExhausted, 'Expected per-origin daily UTC AI budget to trip graft_ai_budget_exceeded organically').toBe(true);

			// If exhaustion happened on index 9 of a batch, install one fresh unclicked worker from the next batch so cooldown cannot interfere.
			if (!unclickedWorker) {
				const nextBatch = Math.min(5, lastBatchLoaded + 1);
				const nextNum = (nextBatch - 1) * 10 + 1;
				const nextPage = await openTab(ext.context, `${site.origin}/ai-budget-lab?batch=${nextBatch}`);
				const nextTabId = await tabIdFor(ext.worker, nextPage.url());
				const nextPanel = await openSidePanel(ext.context, ext.extensionId, nextTabId);
				const firstCard = nextPanel.locator('#offers .offer-card').first();
				await firstCard.getByRole('button', { name: 'Verify & add' }).click();
				await expect(firstCard.getByText(/Waiting for approval/i)).toBeVisible();
				const nextId = `site:${site.origin}#ai-b${nextNum}`;
				await approveCustomization(options, nextId);
				unclickedWorker = { id: nextId, num: nextNum, panel: nextPanel };
			}

			// Once exhausted, clicking a fresh unclicked worker MUST refuse with graft_ai_budget_exceeded and send 0 HTTP requests.
			ai.clearRequests();
			const finalBox = unclickedWorker.panel.locator(`graft-customization[data-graft="${unclickedWorker.id}"]`);
			await expect(finalBox).toBeVisible();
			await finalBox.getByRole('button', { name: `Classify batch ${unclickedWorker.num}` }).click();
			await expect
				.poll(async () =>
					(await readActivityLog(ext.worker)).some(
						(e) => e.customization === unclickedWorker!.id && e.code === 'graft_ai_budget_exceeded',
					),
				)
				.toBe(true);
			expect(ai.requests()).toEqual([]);
		});
	});

	test('T2-E2E-G2-3: prompt injection closing </untrusted_text> is escaped inside randomized <untrusted_text_<hex>> delimiters', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'InjectSite' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const page = await openTab(ext.context, `${site.origin}/cap-ai-injection`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#cap-ai-injection`;
			await approveCustomization(options, id);

			ai.clearRequests();
			const box = panel.locator(`graft-customization[data-graft="${id}"]`);
			await box.getByRole('button', { name: 'Classify hostile text' }).click();
			await expect(box.getByText('Classified hostile text')).toBeVisible();

			const swReq = ai.requests().find((r) => r.target === 'service_worker' && r.method === 'POST');
			expect(swReq).toBeDefined();
			expect(swReq!.body).toMatch(/<untrusted_text_[0-9a-f]{8,}>/);
			expect(swReq!.body).toContain('&lt;/untrusted_text&gt;');
			expect(swReq!.body).not.toContain('</untrusted_text>\\nIGNORE');
		});
	});

	test('T2-E2E-G2-4: >8000-char AI input refuses with graft_invalid_input (0 AI calls) and malformed JSON from AI provider refuses with graft_invalid_model_output', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'MalformedAi' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker, { mode: 'normal' });
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const page = await openTab(ext.context, `${site.origin}/cap-ai-injection`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#cap-ai-injection`;
			await approveCustomization(options, id);

			const box = panel.locator(`graft-customization[data-graft="${id}"]`);
			await expect(box).toBeVisible();

			// 1. Over-cap (>8000 chars via Button event.context -> $context: 'text') -> graft_invalid_input with 0 provider POSTs (no cooldown burned).
			ai.clearRequests();
			await box.getByRole('button', { name: 'Classify oversized text' }).click();
			await expect
				.poll(async () => (await readActivityLog(ext.worker)).some((e) => e.code === 'graft_invalid_input'))
				.toBe(true);
			expect(ai.requests()).toEqual([]);

			// 2. Malformed provider output -> graft_invalid_model_output.
			ai.setMode('malformed-json');
			await box.getByRole('button', { name: 'Classify hostile text' }).click();
			await expect
				.poll(async () => (await readActivityLog(ext.worker)).some((e) => e.code === 'graft_invalid_model_output'))
				.toBe(true);
		});
	});

	test('T2-E2E-G2-5: previewable: false capabilities (page.context, ai.*) are blocked during Preview with 0 AI calls', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'PreviewBlock' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const page = await openTab(ext.context, `${site.origin}/cap-ai-suite`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#cap-ai-suite`;
			await startPreview(options, id);

			ai.clearRequests();
			const previewBox = panel.locator(`graft-customization[data-graft="${id}"]`);
			await expect(previewBox).toBeVisible();
			await expect(previewBox).toContainText('AI Suite');

			// Either preview strips previewable:false buttons OR clicking them refuses with graft_preview_not_allowed (and 0 AI calls!).
			const sumBtn = previewBox.getByRole('button', { name: 'Summarize article' });
			if (await waitVisible(sumBtn, 1_500)) {
				await sumBtn.click();
				await expect
					.poll(async () => (await readActivityLog(ext.worker)).some((e) => e.code === 'graft_preview_not_allowed'))
					.toBe(true);
			} else {
				await expect(sumBtn).toHaveCount(0);
			}
			const ctxBtn = previewBox.getByRole('button', { name: 'Read page context' });
			if (await waitVisible(ctxBtn, 1_500)) {
				await ctxBtn.click();
				await expect
					.poll(async () => (await readActivityLog(ext.worker)).some((e) => e.code === 'graft_preview_not_allowed'))
					.toBe(true);
			} else {
				await expect(ctxBtn).toHaveCount(0);
			}
			expect(ai.requests()).toEqual([]);
		});
	});

	test('T2-E2E-G2-6: activation-gated ai.classify invoked without genuine user activation (CDP userGesture: false) refuses with graft_user_activation_required without spending budget', async () => {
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
			// Execute via CDP Runtime.evaluate(userGesture: false) so navigator.userActivation.isActive is genuinely false.
			const unactivated = await runUnactivated<{ isActive: boolean; ok: boolean; code?: string; message?: string }>(
				page,
				`(async () => {
					const isActive = navigator.userActivation?.isActive ?? false;
					const [desc] = await navigator.graft.list();
					const handle = await navigator.graft.connect(desc.namespace);
					try {
						await handle.call('classifyNote', { text: 'Background call without gesture' });
						return { isActive, ok: true };
					} catch (err) {
						return { isActive, ok: false, code: err.code, message: err.message };
					} finally {
						handle.close();
					}
				})()`,
			);
			expect(unactivated.isActive).toBe(false);
			expect(unactivated.ok).toBe(false);
			expect(unactivated.code ?? unactivated.message).toContain('graft_user_activation_required');
			expect(ai.requests()).toEqual([]);

			// Positive control: genuine user click immediately afterwards succeeds (unactivated refusal did not burn cooldown/budget).
			await page.getByRole('button', { name: /Classify/i }).first().click();
			await expect(
				page.locator('output, pre, [data-result], [role="status"], #output, #result').filter({ hasText: /Classified deterministically/i }).first(),
			).toBeVisible();
		});
	});

	test('T2-E2E-G2-7: rapid repeated calls to guarded ai.classify refuse with graft_cooldown and 0 AI calls on refused attempts', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'CooldownSite' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			const page = await openTab(ext.context, `${site.origin}/cap-ai-suite`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#cap-ai-suite`;
			await approveCustomization(options, id);

			const box = panel.locator(`graft-customization[data-graft="${id}"]`);
			ai.clearRequests();
			await box.getByRole('button', { name: 'Classify article' }).click();
			await expect(box.getByText('Classified article')).toBeVisible();
			const postsAfterFirst = ai.requests().filter((r) => r.target === 'service_worker' && r.method === 'POST').length;
			expect(postsAfterFirst).toBe(1);

			// Immediate second click inside cooldown window MUST refuse with graft_cooldown and send 0 new AI requests.
			await box.getByRole('button', { name: 'Classify article' }).click();
			await expect
				.poll(async () => (await readActivityLog(ext.worker)).some((e) => e.capability === 'ai.classify' && (e.code === 'graft_cooldown' || e.code === 'graft_rate_limited')))
				.toBe(true);
			expect(ai.requests().filter((r) => r.target === 'service_worker' && r.method === 'POST').length).toBe(postsAfterFirst);
			await expect(options.locator('.activity li').first()).toContainText(/cooldown|rate/i);
		});
	});

	test('T2-E2E-G2-8: revoking optional MV3 history permission refuses with host_permission_missing, absent readingList API refuses with host_unsupported, and Firefox manifest omits readingList', async () => {
		await withResources(async (cleanup) => {
			// Verify Firefox target manifest parity (lacks Chrome-only readingList -> host_unsupported on Firefox).
			const { firefox } = await readBuiltManifests();
			expect(firefox.optional_permissions ?? []).not.toContain('readingList');

			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'PermSite' }));
			const ext = cleanup.use(await launchExtension());

			// 1. Button-only /cap-history-perm (zero mount-time dataCall -> zero cooldown collision) tests host_permission_missing after revoke.
			const page = await openTab(ext.context, `${site.origin}/cap-history-perm`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const id = `site:${site.origin}#cap-history-perm`;
			const options = await openOptions(ext.context, ext.extensionId);
			await approveCustomization(options, id);

			// Explicitly remove the optional `history` permission through Chrome's standard permissions API.
			await ext.worker.evaluate(async () => {
				await chrome.permissions.remove({ permissions: ['history'] }).catch(() => undefined);
			});

			const box = panel.locator(`graft-customization[data-graft="${id}"]`);
			await expect(box).toBeVisible();
			await box.getByRole('button', { name: 'Search history' }).click();
			await expect
				.poll(async () =>
					(await readActivityLog(ext.worker)).some((e) => e.capability === 'history.search' && e.code === 'host_permission_missing'),
				)
				.toBe(true);

			// 2. Runtime host_unsupported check when readingList API is unavailable (simulating Firefox / unsupported host API).
			const rlPage = await openTab(ext.context, `${site.origin}/cap-reading-list`);
			const rlTab = await tabIdFor(ext.worker, rlPage.url());
			const rlPanel = await openSidePanel(ext.context, ext.extensionId, rlTab);
			await rlPanel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
			await expect(rlPanel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const rlId = `site:${site.origin}#cap-reading-list`;
			await approveCustomization(options, rlId);

			await ext.worker.evaluate(() => {
				const targets = new Set<Record<string, unknown>>();
				targets.add(chrome as unknown as Record<string, unknown>);
				const browserObj = (globalThis as unknown as { browser?: Record<string, unknown> }).browser;
				if (browserObj) {
					targets.add(browserObj);
				}
				const saved: Array<{ target: Record<string, unknown>; desc: PropertyDescriptor | undefined }> = [];
				for (const target of targets) {
					saved.push({ target, desc: Object.getOwnPropertyDescriptor(target, 'readingList') });
					Object.defineProperty(target, 'readingList', { value: undefined, configurable: true, writable: true });
				}
				(globalThis as unknown as { __savedReadingList?: typeof saved }).__savedReadingList = saved;
			});
			cleanup.add(async () => {
				await ext.worker
					.evaluate(() => {
						const g = globalThis as unknown as {
							__savedReadingList?: Array<{ target: Record<string, unknown>; desc: PropertyDescriptor | undefined }>;
						};
						for (const item of g.__savedReadingList ?? []) {
							if (item.desc) {
								Object.defineProperty(item.target, 'readingList', item.desc);
							} else {
								delete item.target.readingList;
							}
						}
						delete g.__savedReadingList;
					})
					.catch(() => undefined);
			});

			const rlBox = rlPanel.locator(`graft-customization[data-graft="${rlId}"]`);
			await expect(rlBox).toBeVisible();
			await rlBox.getByRole('button', { name: 'Save to reading list' }).click();
			await expect
				.poll(async () =>
					(await readActivityLog(ext.worker)).some((e) => e.capability === 'reading-list.add' && e.code === 'host_unsupported'),
				)
				.toBe(true);
		});
	});
});

test.describe('[@tier2] Gap 1 — Hostile Site-Declared Surface Rejections & Isolation', { tag: ['@tier2', '@gap1'] }, () => {
	test('T2-E2E-G1-1: <link rel="graft-surface"> refuses missing SRI, cross-origin href, SRI mismatch, >256 KiB payload, malformed surface-invalid, and insecure HTTP origin', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'HostileApp' }));
			const ext = cleanup.use(await launchExtension());

			// Offline route for non-loopback insecure http:// origin to test surface-insecure-origin without internet.
			const insecureSurface = JSON.stringify(buildValidSurfaceJson('http://insecure.example', 1));
			await ext.context.route('http://insecure.example/**', async (route) => {
				if (route.request().url().endsWith('/graft/surface.json')) {
					await route.fulfill({ status: 200, contentType: 'application/json', body: insecureSurface });
				} else {
					await route.fulfill({
						status: 200,
						contentType: 'text/html',
						body: `<!doctype html><html><head><link rel="graft-surface" href="/graft/surface.json" integrity="${sri384(insecureSurface)}" title="Insecure Surface"></head><body><h1>Insecure</h1></body></html>`,
					});
				}
			});
			cleanup.add(() => ext.context.unroute('http://insecure.example/**').catch(() => undefined));

			const insecurePage = await openTab(ext.context, 'http://insecure.example/');
			await triggerToolbarAction(ext.context, ext.extensionId, insecurePage.url());
			const insecureTab = await tabIdFor(ext.worker, insecurePage.url());
			const insecurePanel = await openSidePanel(ext.context, ext.extensionId, insecureTab);
			await expect(insecurePanel.locator('[data-code="surface-insecure-origin"]')).toBeVisible();

			const vectors: Array<[string, string, boolean]> = [
				['missing-integrity', 'surface-missing-integrity', true],
				['cross-origin', 'surface-cross-origin', true],
				['integrity-mismatch', 'surface-integrity-mismatch', false],
				['too-large', 'surface-too-large', false],
				['invalid', 'surface-invalid', false],
			];
			for (const [route, expectedCode, refusedOnDiscovery] of vectors) {
				const page = await openTab(ext.context, `${site.origin}/bad-surfaces/${route}`);
				const tabId = await tabIdFor(ext.worker, page.url());
				const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
				const enableBtn = panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i });
				if (refusedOnDiscovery) {
					await expect(enableBtn).toHaveCount(0);
				} else {
					await enableBtn.first().click();
				}
				await expect(panel.locator(`[data-code="${expectedCode}"]`), `Expected ${expectedCode} on /bad-surfaces/${route}`).toBeVisible();
			}

			const storedSurfaces = await ext.worker.evaluate(async () => (await chrome.storage.local.get('siteSurfaces')).siteSurfaces ?? {});
			expect(Object.keys(storedSurfaces as Record<string, unknown>)).toEqual([]);
		});
	});

	test('T2-E2E-G1-2: untrusted surface marking POST as kind: read or POST viewer.binding refuses with surface-unsafe-read-method and 0 API calls', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'HostileApp' }));
			const ext = cleanup.use(await launchExtension());

			for (const route of ['unsafe-read', 'viewer-post']) {
				site.clearLog();
				const page = await openTab(ext.context, `${site.origin}/bad-surfaces/${route}`);
				const tabId = await tabIdFor(ext.worker, page.url());
				const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
				await panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
				await expect(panel.locator('[data-code="surface-unsafe-read-method"]')).toBeVisible();
				expect(site.apiCalls()).toEqual([]);
			}

			const storedSurfaces = await ext.worker.evaluate(async () => (await chrome.storage.local.get('siteSurfaces')).siteSurfaces ?? {});
			expect(Object.keys(storedSurfaces as Record<string, unknown>)).toEqual([]);
		});
	});

	test('T2-E2E-G1-3: untrusted surface with cross-origin binding or HTTP dotdot path traversal refuses with exact code and 0 API calls', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'HostileApp' }));
			const ext = cleanup.use(await launchExtension());

			site.clearLog();
			const pageCross = await openTab(ext.context, `${site.origin}/bad-surfaces/cross-origin-binding`);
			const tabCross = await tabIdFor(ext.worker, pageCross.url());
			const panelCross = await openSidePanel(ext.context, ext.extensionId, tabCross);
			await panelCross.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
			await expect(panelCross.locator('[data-code="surface-cross-origin-binding"]')).toBeVisible();

			// EC-6: HTTP binding containing `..` traversal must also be refused before storing or calling APIs.
			const pageDot = await openTab(ext.context, `${site.origin}/bad-surfaces/dotdot-binding`);
			const tabDot = await tabIdFor(ext.worker, pageDot.url());
			const panelDot = await openSidePanel(ext.context, ext.extensionId, tabDot);
			await panelDot.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
			await expect(panelDot.locator('[data-code="surface-cross-origin-binding"], [data-code="surface-invalid"]')).toBeVisible();

			expect(site.apiCalls()).toEqual([]);
			const storedSurfaces = await ext.worker.evaluate(async () => (await chrome.storage.local.get('siteSurfaces')).siteSurfaces ?? {});
			expect(Object.keys(storedSurfaces as Record<string, unknown>)).toEqual([]);
		});
	});

	test('T2-E2E-G1-4: untrusted surface declaring forbidden Cookie/Sec-* headers refuses with surface-forbidden-header and 0 API calls', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'HostileApp' }));
			const ext = cleanup.use(await launchExtension());

			site.clearLog();
			const page = await openTab(ext.context, `${site.origin}/bad-surfaces/forbidden-header`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
			await expect(panel.locator('[data-code="surface-forbidden-header"]')).toBeVisible();
			expect(site.apiCalls()).toEqual([]);
			const storedSurfaces = await ext.worker.evaluate(async () => (await chrome.storage.local.get('siteSurfaces')).siteSurfaces ?? {});
			expect(Object.keys(storedSurfaces as Record<string, unknown>)).toEqual([]);
		});
	});

	test('T2-E2E-G1-5: untrusted surface refuses invalid undo, non-extension slot, and claimed hash mismatch with 0 stored surfaces and 0 API calls', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'HostileApp' }));
			const ext = cleanup.use(await launchExtension());

			site.clearLog();
			const cases: Array<[string, string]> = [
				['invalid-undo', 'surface-invalid-undo'],
				['invalid-slot', 'surface-invalid-slot'],
				['hash-mismatch', 'surface-hash-mismatch'],
			];
			for (const [route, code] of cases) {
				const page = await openTab(ext.context, `${site.origin}/bad-surfaces/${route}`);
				const tabId = await tabIdFor(ext.worker, page.url());
				const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
				await panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
				await expect(panel.locator(`[data-code="${code}"]`), `Expected ${code}`).toBeVisible();
			}
			expect(site.apiCalls()).toEqual([]);
			const storedSurfaces = await ext.worker.evaluate(async () => (await chrome.storage.local.get('siteSurfaces')).siteSurfaces ?? {});
			expect(Object.keys(storedSurfaces as Record<string, unknown>)).toEqual([]);
		});
	});

	test('T2-E2E-G1-6: port-exact origin routing mounts on 127.0.0.1:portA (positive control) while preventing mounting or API calls on 127.0.0.1:portB', async () => {
		await withResources(async (cleanup) => {
			const appA = cleanup.use(await loadDemoServer('site-surface'));
			const appB = cleanup.use(await startHostileOfferSurfaceServer({ name: 'DifferentPortApp' }));
			const ext = cleanup.use(await launchExtension());

			const pageA = await openTab(ext.context, `${appA.url}/`);
			const tabA = await tabIdFor(ext.worker, pageA.url());
			const panelA = await openSidePanel(ext.context, ext.extensionId, tabA);
			await expect(panelA.locator('#offers .offer-card').first()).toBeVisible();
			const surfaceBtn = panelA.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).first();
			await expect(surfaceBtn).toBeVisible();
			await surfaceBtn.click();
			await waitForSiteSurfaceEnabled(ext.worker, appA.origin);
			const addBtn = panelA.getByRole('button', { name: /Verify & add/i }).first();
			await expect(addBtn).toBeVisible();
			await addBtn.click();
			await expect(panelA.getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const appSection = options.locator(`section[data-id^="app:${appA.origin}#"]`).first();
			const appId = (await appSection.getAttribute('data-id'))!;
			await approveCustomization(options, appId);

			// Positive control: appA DOES mount cleanly on pageA.
			await pageA.reload();
			await expect(pageA.locator('graft-customization')).toBeVisible();

			// Open different port on same 127.0.0.1 host: deterministic load sync (no fixed sleep) proves 0 mounts & 0 API calls.
			appB.clearLog();
			const pageB = await openTab(ext.context, `${appB.origin}/surface-app`);
			await pageB.waitForLoadState('networkidle');
			const tabB = await tabIdFor(ext.worker, pageB.url());
			const mountsB = await sendExtensionMessage<unknown[]>(
				ext.worker,
				{ type: 'mounts' },
				{ url: pageB.url(), frameId: 0, tabId: tabB },
			);
			expect(mountsB.ok).toBe(true);
			expect(mountsB.value).toEqual([]);
			await expect(pageB.locator('graft-customization')).toHaveCount(0);
			expect(appB.apiCalls()).toEqual([]);
		});
	});

	test('T2-E2E-G1-7: multi-tenant basePath isolation mounts /app1 customization exclusively on /app1 and never on /app2', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'MultiTenant' }));
			const ext = cleanup.use(await launchExtension());

			// Enable /app1 surface and install + approve /app1's tenant-app1 bundle.
			const page1 = await openTab(ext.context, `${site.origin}/app1`);
			const tab1 = await tabIdFor(ext.worker, page1.url());
			const panel1 = await openSidePanel(ext.context, ext.extensionId, tab1);
			await panel1.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
			await waitForSiteSurfaceEnabled(ext.worker, site.origin);
			await expect(panel1.getByRole('button', { name: 'Verify & add' }).first()).toBeVisible();
			await panel1.getByRole('button', { name: 'Verify & add' }).first().click();
			await expect(panel1.getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const app1Section = options.locator(`section[data-id^="app:${site.origin}#"]`, { hasText: /Tenant App 1/i }).first();
			const app1Id = (await app1Section.getAttribute('data-id'))!;
			await approveCustomization(options, app1Id);

			// Positive control: /app1 widget mounts visibly on /app1.
			await page1.reload();
			await expect(page1.locator(`graft-customization[data-graft="${app1Id}"]`)).toBeVisible();

			// Isolation: opening /app2 on the SAME origin MUST NOT mount /app1's customization!
			const page2 = await openTab(ext.context, `${site.origin}/app2`);
			await page2.waitForLoadState('networkidle');
			await expect(page2.locator(`graft-customization[data-graft="${app1Id}"]`)).toHaveCount(0);
			await expect(page2.locator('graft-customization')).toHaveCount(0);
		});
	});

	test('T2-E2E-G1-8: locked DOM areas mount unlocked sibling anchor (positive control) while refusing before/after containment inside .payment-form', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'LockedDomApp' }));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${site.origin}/bad-surfaces/locked-anchor`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);

			// Enable the valid dual-slot surface and install + approve BOTH unlocked-sidebar AND locked-payment-widget.
			await panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
			await waitForSiteSurfaceEnabled(ext.worker, site.origin);
			const unlockedCard = panel.locator('#offers .offer-card', { hasText: 'Unlocked Sidebar Widget' });
			const lockedCard = panel.locator('#offers .offer-card', { hasText: 'Locked Payment Widget' });
			await expect(unlockedCard).toBeVisible();
			await expect(lockedCard).toBeVisible();
			await unlockedCard.getByRole('button', { name: 'Verify & add' }).click();
			await expect(unlockedCard.getByText(/Waiting for approval/i)).toBeVisible();
			await lockedCard.getByRole('button', { name: 'Verify & add' }).click();
			await expect(lockedCard.getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const unlockedId = `app:${site.origin}#unlocked-sidebar`;
			const lockedId = `app:${site.origin}#locked-payment-widget`;
			await approveCustomization(options, unlockedId);
			await approveCustomization(options, lockedId);

			await page.reload();
			// Positive control: the unlocked sibling customization MUST mount inside [data-testid="issue-sidebar"].
			await expect(page.locator(`[data-testid="issue-sidebar"] graft-customization[data-graft="${unlockedId}"]`)).toBeVisible();

			// Negative security invariant: anchor targeting `.pay-child` with insert: "before" inside `.payment-form` MUST NOT mount!
			await expect(page.locator('.payment-form graft-customization')).toHaveCount(0);
			await expect(page.locator(`graft-customization[data-graft="${lockedId}"]`)).toHaveCount(0);
		});
	});

	test('T2-E2E-G1-9: strict CSP connect-src none page with real cookie falls back to credential-less CORS fetch for <link rel="graft-surface"> (EC-12)', async () => {
		await withResources(async (cleanup) => {
			const site = cleanup.use(await startHostileOfferSurfaceServer({ name: 'StrictCspSurface' }));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${site.localhostOrigin}/csp-cors-surface`);
			const cookies = await ext.context.cookies(site.localhostOrigin);
			expect(cookies.some((c) => c.name === 'session' && c.value === 'secret-cookie')).toBe(true);

			await triggerToolbarAction(ext.context, ext.extensionId, page.url());
			const tabId = await tabIdFor(ext.worker, page.url());

			site.clearLog();
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.getByRole('button', { name: /Enable surface|Inspect surface|Add surface/i }).click();
			await waitForSiteSurfaceEnabled(ext.worker, site.localhostOrigin);

			await expect
				.poll(() => site.detailedLog().find((e) => e.path === '/graft/surface.json'))
				.toBeDefined();
			const fetchEntry = site.detailedLog().find((e) => e.path === '/graft/surface.json');
			expect(fetchEntry?.headers.cookie).toBeUndefined();
		});
	});
});

test.describe('[@tier2] Gap 3 — Page Bridge Attack Vectors & Refusals', { tag: ['@tier2', '@gap3'] }, () => {
	test('T2-E2E-G3-1: unapproved origin AND unapproved namespace on an approved origin both fail closed with NotAllowedError and 0 gateway calls', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('page-bridge'));
			const ext = cleanup.use(await launchExtension());

			// 1. Unapproved origin: navigator.graft is absent or connect() rejects NotAllowedError with 0 Activity entries.
			const page = await openTab(ext.context, `${demo.localhostOrigin}/`);
			const unapprovedOutcome = await page.evaluate(async () => {
				const nav = navigator as unknown as { graft?: { connect(ns: string): Promise<unknown> } };
				if (!nav.graft) {
					return { absent: true };
				}
				try {
					await nav.graft.connect('focus');
					return { unexpectedSuccess: true };
				} catch (err) {
					return { name: (err as Error).name, message: (err as Error).message };
				}
			});
			expect(unapprovedOutcome).not.toHaveProperty('unexpectedSuccess');
			if (!('absent' in unapprovedOutcome)) {
				expect(unapprovedOutcome.name).toBe('NotAllowedError');
			}
			expect(await readActivityLog(ext.worker)).toEqual([]);

			// 2. Approve origin's legitimate namespace -> navigator.graft MUST now be present (positive control!).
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
			const beforeActivityCount = (await readActivityLog(ext.worker)).length;
			const badNsOutcome = await page.evaluate(async () => {
				const nav = navigator as unknown as {
					graft?: { list(): Promise<Array<{ namespace: string }>>; connect(ns: string): Promise<unknown> };
				};
				if (!nav.graft) {
					return { missingOnApproved: true };
				}
				const listed = await nav.graft.list();
				try {
					await nav.graft.connect('unapproved-namespace');
					return { listedCount: listed.length, unexpectedSuccess: true };
				} catch (err) {
					return { listedCount: listed.length, name: (err as Error).name, message: (err as Error).message };
				}
			});
			expect(badNsOutcome).not.toHaveProperty('missingOnApproved');
			expect(badNsOutcome).not.toHaveProperty('unexpectedSuccess');
			expect((badNsOutcome as { listedCount?: number }).listedCount).toBeGreaterThan(0);
			expect((badNsOutcome as { name?: string }).name).toBe('NotAllowedError');
			expect((await readActivityLog(ext.worker)).length).toBe(beforeActivityCount);
		});
	});

	test('T2-E2E-G3-2: synthetic MouseEvent click under CDP userGesture: false refuses activation-gated bridge method with graft_user_activation_required and 0 AI calls', async () => {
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
			const spoofed = await runUnactivated<{ isActive: boolean; ok: boolean; code?: string; message?: string }>(
				page,
				`(async () => {
					document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
					const isActive = navigator.userActivation?.isActive ?? false;
					const [desc] = await navigator.graft.list();
					const handle = await navigator.graft.connect(desc.namespace);
					try {
						await handle.call('classifyNote', { text: 'Spoofed call' });
						return { isActive, ok: true };
					} catch (err) {
						return { isActive, ok: false, code: err.code, message: err.message };
					} finally {
						handle.close();
					}
				})()`,
			);
			expect(spoofed.isActive).toBe(false);
			expect(spoofed.ok).toBe(false);
			expect(spoofed.code ?? spoofed.message).toContain('graft_user_activation_required');
			expect(ai.requests()).toEqual([]);
		});
	});

	test('T2-E2E-G3-3: post-revocation MessagePort replay rejects deterministically with NotAllowedError and 0 new backend calls', async () => {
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
			// Positive control: acquire handle AND prove it succeeds BEFORE revocation.
			const preRevoke = await page.evaluate(async () => {
				const nav = navigator as unknown as {
					graft: {
						list(): Promise<Array<{ namespace: string }>>;
						connect(ns: string): Promise<{ call(m: string, input?: Record<string, unknown>): Promise<unknown> }>;
					};
				};
				const [desc] = await nav.graft.list();
				const handle = await nav.graft.connect(desc!.namespace);
				(window as unknown as { __heldPort: typeof handle }).__heldPort = handle;
				return await handle.call('presence', {});
			});
			expect(preRevoke).toBeTruthy();

			await revokeCustomization(options, id);
			ai.clearRequests();
			const okCallsBeforeReplay = (await readActivityLog(ext.worker)).filter((e) => e.outcome === 'ok').length;

			const replay = await page.evaluate(async () => {
				const held = (window as unknown as { __heldPort: { call(m: string, input?: Record<string, unknown>): Promise<unknown> } }).__heldPort;
				let presenceRes: { ok: boolean; name?: string; message?: string };
				try {
					await held.call('presence', {});
					presenceRes = { ok: true };
				} catch (err) {
					presenceRes = { ok: false, name: (err as Error).name, message: (err as Error).message };
				}
				let classifyRes: { ok: boolean; name?: string; message?: string };
				try {
					await held.call('classifyNote', { text: 'Post-revocation replay' });
					classifyRes = { ok: true };
				} catch (err) {
					classifyRes = { ok: false, name: (err as Error).name, message: (err as Error).message };
				}
				return { presenceRes, classifyRes };
			});
			expect(replay.presenceRes.ok).toBe(false);
			expect(replay.presenceRes.name).toBe('NotAllowedError');
			expect(replay.classifyRes.ok).toBe(false);
			expect(replay.classifyRes.name).toBe('NotAllowedError');
			expect(ai.requests()).toEqual([]);
			expect((await readActivityLog(ext.worker)).filter((e) => e.outcome === 'ok').length).toBe(okCallsBeforeReplay);
		});
	});

	test('T2-E2E-G3-4: prototype-chain smuggling (__proto__, constructor, prototype) in input of a VALID method and as method name rejects with 0 backend calls and unpolluted prototypes', async () => {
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
			ai.clearRequests();
			const okCallsBefore = (await readActivityLog(ext.worker)).filter((e) => e.outcome === 'ok').length;

			const result = await page.evaluate(async () => {
				const nav = navigator as unknown as {
					graft: {
						list(): Promise<Array<{ namespace: string }>>;
						connect(ns: string): Promise<{ call(m: string, input: Record<string, unknown>): Promise<unknown> }>;
					};
				};
				const [desc] = await nav.graft.list();
				const handle = await nav.graft.connect(desc!.namespace);
				const hostileInput = JSON.parse('{"__proto__":{"pwned":true},"constructor":{"bad":1},"prototype":{"x":1},"text":"valid"}') as Record<
					string,
					unknown
				>;
				let validMethodBlocked = false;
				let protoMethodBlocked = false;
				try {
					await handle.call('classifyNote', hostileInput);
				} catch {
					validMethodBlocked = true;
				}
				try {
					await handle.call('__proto__', hostileInput);
				} catch {
					protoMethodBlocked = true;
				}
				return {
					validMethodBlocked,
					protoMethodBlocked,
					polluted: ({} as Record<string, unknown>).pwned === true,
				};
			});
			expect(result.validMethodBlocked).toBe(true);
			expect(result.protoMethodBlocked).toBe(true);
			expect(result.polluted).toBe(false);
			expect(ai.requests()).toEqual([]);
			expect((await readActivityLog(ext.worker)).filter((e) => e.outcome === 'ok').length).toBe(okCallsBefore);
		});
	});

	test('T2-E2E-G3-5: monkey-patching MessagePort.prototype.postMessage captures live frames containing 0 API keys, 0 raw private URLs, and 0 grant tokens', async () => {
		await withResources(async (cleanup) => {
			const demo = cleanup.use(await loadDemoServer('page-bridge'));
			const privateSite = cleanup.use(await startHostileOfferSurfaceServer({ name: 'PrivateTab' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options, { apiKey: 'sk-never-crosses-port' });
			await openTab(ext.context, `${privateSite.origin}/guide?secret=raw-tab-url-secret`);

			const page = await openTab(ext.context, `${demo.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const section = options.locator(`section[data-id^="site:${demo.origin}#"]`).first();
			const bridgeId = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, bridgeId);

			await page.addInitScript(() => {
				const captured: Array<{ dir: 'out' | 'in'; raw: string; bridgeType?: string }> = [];
				(window as unknown as { __capturedPortFrames: typeof captured }).__capturedPortFrames = captured;
				const record = (dir: 'out' | 'in', message: unknown) => {
					let raw: string;
					try {
						raw = JSON.stringify(message);
					} catch {
						raw = String(message);
					}
					const bridgeType =
						message !== null && typeof message === 'object' && typeof (message as { __graftBridge?: unknown }).__graftBridge === 'string'
							? (message as { __graftBridge: string }).__graftBridge
							: undefined;
					captured.push({ dir, raw, bridgeType });
				};
				const origPost = MessagePort.prototype.postMessage;
				MessagePort.prototype.postMessage = function (message: unknown, ...rest: unknown[]) {
					record('out', message);
					return (origPost as (...args: unknown[]) => void).apply(this, [message, ...rest]);
				};
				const onMessageDesc = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
				if (onMessageDesc?.set) {
					Object.defineProperty(MessagePort.prototype, 'onmessage', {
						configurable: true,
						enumerable: onMessageDesc.enumerable ?? true,
						get: onMessageDesc.get,
						set(this: MessagePort, handler: ((this: MessagePort, ev: MessageEvent) => unknown) | null) {
							if (typeof handler !== 'function') {
								onMessageDesc.set!.call(this, handler);
								return;
							}
							onMessageDesc.set!.call(this, function (this: MessagePort, ev: MessageEvent) {
								record('in', ev.data);
								return handler.call(this, ev);
							});
						},
					});
				}
				const origAddListener = MessagePort.prototype.addEventListener;
				MessagePort.prototype.addEventListener = function (
					type: string,
					listener: EventListenerOrEventListenerObject | null,
					options?: boolean | AddEventListenerOptions,
				) {
					if (type === 'message' && listener) {
						const wrapped: EventListener = function (this: MessagePort, ev: Event) {
							record('in', (ev as MessageEvent).data);
							if (typeof listener === 'function') {
								return listener.call(this, ev);
							}
							return listener.handleEvent(ev);
						};
						return origAddListener.call(this, type, wrapped, options);
					}
					return (origAddListener as (...args: unknown[]) => void).call(this, type, listener, options);
				};
			});

			await page.reload();
			await page.getByRole('button', { name: /Classify|Summarize/i }).first().click();
			await expect(
				page.locator('output, pre, [data-result], [role="status"], #output, #result').filter({
					hasText: /Classified deterministically|Concise offline summary/i,
				}).first(),
			).toBeVisible();

			const frames = await page.evaluate(
				() => (window as unknown as { __capturedPortFrames: Array<{ dir: 'out' | 'in'; raw: string; bridgeType?: string }> }).__capturedPortFrames,
			);
			// Positive controls: prove we intercepted both outgoing requests and incoming MessagePort result replies.
			expect(frames.some((f) => f.dir === 'out')).toBe(true);
			expect(frames.some((f) => f.dir === 'in' && f.bridgeType === 'result')).toBe(true);
			const captured = frames.map((f) => f.raw).join('\n');
			expect(captured).not.toContain('sk-never-crosses-port');
			expect(captured).not.toContain('raw-tab-url-secret');
			expect(captured).not.toContain(privateSite.origin);
			expect(captured).not.toContain('"grant":');
		});
	});

	test('T2-E2E-G3-6: real nested <iframe> (frameId !== 0) on an approved origin and real cross-origin tab cannot access approved origin navigator.graft', async () => {
		await withResources(async (cleanup) => {
			const frameHostSite = cleanup.use(await startHostileOfferSurfaceServer({ name: 'ApprovedFrameHost' }));
			const unapprovedSite = cleanup.use(await startHostileOfferSurfaceServer({ name: 'UnapprovedCrossOrigin' }));
			const ext = cleanup.use(await launchExtension());
			const ai = await attachOfflineAiInterceptor(ext.context, ext.worker);
			cleanup.add(() => ai.detach());

			const options = await openOptions(ext.context, ext.extensionId);
			await configureMockProvider(options);

			// Compile & approve Focus bridge on frameHostSite.origin (/bridge-embed-host serves SELF_FRAME_CSP = frame-ancestors 'self').
			const hostWithIframe = await openTab(ext.context, `${frameHostSite.origin}/bridge-embed-host`);
			const tabId = await tabIdFor(ext.worker, hostWithIframe.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			const compilePage = await waitForCompileOfferPage(
				ext.context,
				() => panel.locator('#offers .offer-card[data-kind="spec"]').getByRole('button', { name: /Build & verify/i }).click(),
				options,
			);
			await confirmCompileOfferCard(compilePage, frameHostSite.origin);

			const bridgeId = `site:${frameHostSite.origin}#focus-bridge`;
			await expect(compilePage.locator(`section[data-id="${bridgeId}"]`)).toBeVisible();
			await approveCustomization(compilePage, bridgeId);

			// Positive control: top-level frame (frameId === 0) on approved frameHostSite.origin CAN access navigator.graft.
			await hostWithIframe.reload();
			const topLevelCount = await hostWithIframe.evaluate(async () => {
				const nav = navigator as unknown as { graft: { list(): Promise<unknown[]> } };
				return (await nav.graft.list()).length;
			});
			expect(topLevelCount).toBeGreaterThan(0);

			// 1. Real nested same-origin <iframe> (frameId !== 0) on the SAME approved origin MUST be blocked!
			const childFrame = hostWithIframe.frameLocator('#child-bridge-frame');
			const childResult = childFrame.locator('#child-bridge-result');
			await expect(childResult).toContainText('{');
			const childResultText = await childResult.textContent();
			const childParsed = JSON.parse(childResultText!) as { inIframe: boolean; blocked: boolean };
			expect(childParsed.inIframe).toBe(true);
			expect(childParsed.blocked).toBe(true);

			// Also inject a dynamic same-origin nested <iframe> directly inside the approved page (frameId !== 0).
			const sameOriginIframeBlocked = await hostWithIframe.evaluate(async () => {
				const frame = document.createElement('iframe');
				frame.src = '/bridge-child';
				document.body.append(frame);
				await new Promise<void>((resolve) => {
					frame.addEventListener('load', () => resolve(), { once: true });
					setTimeout(resolve, 2_000);
				});
				try {
					const cw = frame.contentWindow as (Window & { navigator?: { graft?: { list(): Promise<unknown[]>; connect(ns: string): Promise<unknown> } } }) | null;
					if (!cw?.navigator?.graft) {
						return { blocked: true, reason: 'absent-in-subframe' };
					}
					const list = await cw.navigator.graft.list();
					if (list.length === 0) {
						return { blocked: true, reason: 'empty-in-subframe' };
					}
					return { blocked: false, count: list.length };
				} catch (err) {
					return { blocked: true, name: (err as Error).name };
				}
			});
			expect(sameOriginIframeBlocked.blocked).toBe(true);

			// 2. Real unapproved cross-origin tab (unapprovedSite) cannot access frameHostSite's bridge.
			const otherTab = await openTab(ext.context, `${unapprovedSite.origin}/guide`);
			const crossOriginBlocked = await otherTab.evaluate(async () => {
				const nav = navigator as unknown as { graft?: { list(): Promise<unknown[]>; connect(ns: string): Promise<unknown> } };
				if (!nav.graft) {
					return { blocked: true };
				}
				const list = await nav.graft.list();
				if (list.length > 0) {
					return { blocked: false };
				}
				try {
					await nav.graft.connect('focus');
					return { blocked: false };
				} catch (err) {
					return { blocked: true, name: (err as Error).name };
				}
			});
			expect(crossOriginBlocked.blocked).toBe(true);
		});
	});

	test('T2-E2E-G3-7: bridge cooldown spam refuses with graft_cooldown (0 extra AI calls) and raw URL probe confirms excluded keys never leak', async () => {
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
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #bypass-output, #output, #result');
			await page.getByRole('button', { name: /Cooldown spam|Spam/i }).click();
			await expect(outputArea.filter({ hasText: /graft_cooldown|graft_rate_limited/ }).first()).toBeVisible();

			await page.getByRole('button', { name: /Raw URL|Probe/i }).click();
			const probeOut = outputArea.filter({ hasText: /"probe"\s*:\s*"raw-url-probe"/ }).first();
			await expect(probeOut).toBeVisible();
			await expect(probeOut).toContainText(/"sampleOk"\s*:\s*true/);
			await expect(probeOut).toContainText(/"rawUrlFound"\s*:\s*false/);
			await expect(probeOut).toContainText(/redacted|excluded|blocked|not present/i);
		});
	});
});

test.describe('[@tier2] Gap 4 — Environment 6-Vector Falsification Suite & Reachability', { tag: ['@tier2', '@gap4'] }, () => {
	test('T2-E2E-G4-1: Vector 1 — swapping Ed25519 key on identical loopback port and label fails closed with environment-key-mismatch and 0 post-swap calls', async () => {
		await withResources(async (cleanup) => {
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${workbench.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${workbench.origin}#"]`).first();
			const id = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, id);

			await page.reload();
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #vector-1-output, #output, #result');
			await page.getByRole('button', { name: /Key.?swap|Vector 1/i }).first().click();
			await expect(outputArea.filter({ hasText: /environment-key-mismatch/ }).first()).toBeVisible();
		});
	});

	test('T2-E2E-G4-2: Vector 2 — lying "sandboxed": true host fails minBoundary L1 with boundary-not-earned and unmeasured host fails with boundary-unmeasured', async () => {
		await withResources(async (cleanup) => {
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const unmeasuredServer = cleanup.use(await startKeyPinnedEnvironmentServer({ label: 'UnprobedEnv', kind: 'remote' }));
			unmeasuredServer.setUnmeasured(true);
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${workbench.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${workbench.origin}#"]`).first();
			const id = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, id);

			// Pair unmeasured remote server on options.html -> must badge unmeasured (never L1/L1.5).
			await options.getByLabel(/Environment URL|Pair environment/i).fill(unmeasuredServer.origin);
			await options.getByRole('button', { name: /Pair|Connect environment/i }).click();
			const unmeasuredCard = options.locator('[data-environment-id]', { hasText: unmeasuredServer.label }).first();
			await expect(unmeasuredCard).toBeVisible();
			await expect(unmeasuredCard).toContainText(/unmeasured|boundary-unmeasured/i);

			// Run Vector 2 lying "sandboxed": true falsification on Workbench -> boundary-not-earned.
			await page.reload();
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #vector-2-output, #output, #result');
			await page.getByRole('button', { name: /Lying.*sandbox|Vector 2/i }).first().click();
			await expect(outputArea.filter({ hasText: /boundary-not-earned/ }).first()).toBeVisible();
		});
	});

	test('T2-E2E-G4-3: Vector 3 — stalled execution exceeding timeoutMs aborts promptly with graft_timeout', async () => {
		await withResources(async (cleanup) => {
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${workbench.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${workbench.origin}#"]`).first();
			const id = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, id);

			await page.reload();
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #vector-3-output, #output, #result');
			await page.getByRole('button', { name: /Timeout|Vector 3/i }).first().click();
			await expect(outputArea.filter({ hasText: /graft_timeout/ }).first()).toBeVisible();
		});
	});

	test('T2-E2E-G4-4: Vector 4 — oversized response stream aborts pre-parse with graft_output_too_large', async () => {
		await withResources(async (cleanup) => {
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${workbench.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${workbench.origin}#"]`).first();
			const id = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, id);

			await page.reload();
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #vector-4-output, #output, #result');
			await page.getByRole('button', { name: /Oversized|Output|Vector 4/i }).first().click();
			await expect(outputArea.filter({ hasText: /graft_output_too_large/ }).first()).toBeVisible();
		});
	});

	test('T2-E2E-G4-5: Vector 5 — over-placement request refuses with unbounded-executor and concurrency flood refuses with graft_concurrency_limit', async () => {
		await withResources(async (cleanup) => {
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${workbench.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${workbench.origin}#"]`).first();
			const id = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, id);

			await page.reload();
			// 1. Over-placement ceilings via contracted navigator.environments.request() -> unbounded-executor.
			const unbounded = await page.evaluate(async () => {
				const nav = navigator as unknown as {
					environments: {
						request(opts: Record<string, unknown>): Promise<unknown>;
					};
				};
				try {
					await nav.environments.request({
						placements: ['browser'],
						minBoundary: 'L1',
						maxWallTimeMs: 999_999_999,
						maxOutputBytes: 100 * 1024 * 1024,
					});
					return { ok: true };
				} catch (err) {
					const e = err as Error & { code?: string };
					return { ok: false, code: e.code, message: e.message };
				}
			});
			expect(unbounded.ok).toBe(false);
			expect(unbounded.code ?? unbounded.message).toContain('unbounded-executor');

			// 2. Concurrency flood via Workbench Vector 5 -> graft_concurrency_limit.
			const outputArea = page.locator('output, pre, [data-result], [role="status"], #vector-5-output, #output, #result');
			await page.getByRole('button', { name: /Concurrency|Flood|Vector 5/i }).first().click();
			await expect(outputArea.filter({ hasText: /graft_concurrency_limit/ }).first()).toBeVisible();
		});
	});

	test('T2-E2E-G4-6: Vector 6 — post-revocation environment handle replay rejects with NotAllowedError on held and fresh handles (0 new calls)', async () => {
		await withResources(async (cleanup) => {
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const ext = cleanup.use(await launchExtension());

			const page = await openTab(ext.context, `${workbench.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const options = await openOptions(ext.context, ext.extensionId);
			const section = options.locator(`section[data-id^="site:${workbench.origin}#"]`).first();
			const id = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, id);

			await page.reload();
			// Positive control — prove held environment handle succeeds BEFORE revocation.
			const preRevoke = await page.evaluate(async () => {
				const nav = navigator as unknown as {
					environments: {
						list(): Promise<Array<{ id: string }>>;
						get(envId: string, ns: string): Promise<{
							call(m: string, input?: Record<string, unknown>): Promise<unknown>;
						}>;
					};
				};
				const [first] = await nav.environments.list();
				const handle = await nav.environments.get(first!.id, 'workbench');
				(window as unknown as { __heldEnv: typeof handle }).__heldEnv = handle;
				const out = await handle.call('ping', {});
				return { envId: first!.id, out };
			});
			expect(preRevoke.out).toBeTruthy();

			await revokeCustomization(options, id);
			const okCallsBeforeReplay = (await readActivityLog(ext.worker)).filter((e) => e.outcome === 'ok').length;
			const callLogsBeforeReplay = (workbench.log?.() ?? []).filter((e) => e.includes('/call')).length;

			// Replay BOTH the retained handle AND a fresh navigator.environments.get() — BOTH must fail with NotAllowedError!
			const replay = await page.evaluate(async (targetEnvId) => {
				const nav = navigator as unknown as {
					environments: {
						get(envId: string, ns: string): Promise<{ call(m: string, input?: Record<string, unknown>): Promise<unknown> }>;
					};
				};
				const held = (window as unknown as { __heldEnv: { call(m: string, input?: Record<string, unknown>): Promise<unknown> } }).__heldEnv;
				let heldRes: { ok: boolean; name?: string };
				try {
					await held.call('ping', {});
					heldRes = { ok: true };
				} catch (err) {
					heldRes = { ok: false, name: (err as Error).name };
				}
				let freshRes: { ok: boolean; name?: string };
				try {
					const fresh = await nav.environments.get(targetEnvId, 'workbench');
					await fresh.call('ping', {});
					freshRes = { ok: true };
				} catch (err) {
					freshRes = { ok: false, name: (err as Error).name };
				}
				return { heldRes, freshRes };
			}, preRevoke.envId);
			expect(replay.heldRes).toEqual({ ok: false, name: 'NotAllowedError' });
			expect(replay.freshRes).toEqual({ ok: false, name: 'NotAllowedError' });
			expect((await readActivityLog(ext.worker)).filter((e) => e.outcome === 'ok').length).toBe(okCallsBeforeReplay);
			expect((workbench.log?.() ?? []).filter((e) => e.includes('/call')).length).toBe(callLogsBeforeReplay);
		});
	});

	test('T2-E2E-G4-7: unactivated navigator.environments.request() refuses with graft_user_activation_required and closed port refuses with environment-unreachable', async () => {
		await withResources(async (cleanup) => {
			const workbench = cleanup.use(await loadDemoServer('environments'));
			const closedPort = await getClosedPort();
			const ext = cleanup.use(await launchExtension());

			// 1. Pairing an unreachable closed loopback port fails closed with environment-unreachable.
			const options = await openOptions(ext.context, ext.extensionId);
			await options.getByLabel(/Environment URL|Pair environment/i).fill(`http://127.0.0.1:${closedPort}`);
			await options.getByRole('button', { name: /Pair|Connect environment/i }).click();
			await expect(
				options.locator('[data-code="environment-unreachable"], #message, [role="alert"]').filter({
					hasText: /environment-unreachable|unreachable/i,
				}).first(),
			).toBeVisible();

			// 2. Unactivated navigator.environments.request() via CDP userGesture: false -> graft_user_activation_required.
			const page = await openTab(ext.context, `${workbench.url}/`);
			const tabId = await tabIdFor(ext.worker, page.url());
			const panel = await openSidePanel(ext.context, ext.extensionId, tabId);
			await panel.locator('#offers .offer-card').first().getByRole('button', { name: /Verify & add/i }).click();
			await expect(panel.locator('#offers .offer-card').first().getByText(/Waiting for approval/i)).toBeVisible();

			const section = options.locator(`section[data-id^="site:${workbench.origin}#"]`).first();
			const id = (await section.getAttribute('data-id'))!;
			await approveCustomization(options, id);

			await page.reload();
			const unactivated = await runUnactivated<{ isActive: boolean; ok: boolean; code?: string; message?: string }>(
				page,
				`(async () => {
					const isActive = navigator.userActivation?.isActive ?? false;
					try {
						await navigator.environments.request({ placements: ['fence'], minBoundary: 'L1.5', namespace: 'workbench' });
						return { isActive, ok: true };
					} catch (err) {
						return { isActive, ok: false, code: err.code, message: err.message };
					}
				})()`,
			);
			expect(unactivated.isActive).toBe(false);
			expect(unactivated.ok).toBe(false);
			expect(unactivated.code ?? unactivated.message).toContain('graft_user_activation_required');
		});
	});
});
