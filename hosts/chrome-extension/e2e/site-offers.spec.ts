import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { buildCacheKey, chromeA2UIFormat, modelAnswers, type CustomizationBundle, type Surface } from '../adapter/src/node/index.ts';
import { startSiteOffers, type SiteOffersServer } from '../fixtures/site-offers/server.ts';
import { closePersistentContext, expect, test, warmUpExtensionWorker } from './fixtures.ts';

/**
 * Site-offered customizations (ADR 0021) end to end in Chromium with the
 * unpacked extension, against two Fieldnotes servers on different ports
 * (two distinct web origins).
 */

const extensionDir = fileURLToPath(new URL('../adapter/dist/extension', import.meta.url));
const chromeSurface = JSON.parse(await readFile(new URL('../adapter/surfaces/chrome.json', import.meta.url), 'utf8')) as Surface;
const openPagesBundle = JSON.parse(await readFile(new URL('../../../examples/browser/bundles/open-pages.json', import.meta.url), 'utf8')) as CustomizationBundle;

async function openTab(context: BrowserContext, url: string): Promise<Page> {
	const page = await context.newPage();
	await page.goto(url);
	return page;
}

async function tabIdFor(worker: Worker, url: string): Promise<number> {
	const id = await worker.evaluate(async (target) => {
		const tabs = await chrome.tabs.query({});
		return tabs.find((t) => t.url === target)?.id;
	}, url);
	if (typeof id !== 'number') {
		throw new Error(`No open tab found for ${url}`);
	}
	return id;
}

async function withSites(fn: (siteA: SiteOffersServer, siteB: SiteOffersServer) => Promise<void>): Promise<void> {
	const siteA = await startSiteOffers({ name: 'Fieldnotes' });
	const siteB = await startSiteOffers({ name: 'Almanac' });
	try {
		await fn(siteA, siteB);
	} finally {
		await Promise.all([siteA.close(), siteB.close()]);
	}
}

test('discovers site offers lazily, verifies a bundle locally, scopes it to its origin, and supports preview, approve, undo, and remove', async ({
	context,
	extensionId,
	worker,
}) => {
	await withSites(async (siteA, siteB) => {
		const guideA = await openTab(context, `${siteA.url}/guide`);
		const refA = await openTab(context, `${siteA.url}/reference`);
		const guideB = await openTab(context, `${siteB.url}/guide`);
		const guideATabId = await tabIdFor(worker, guideA.url());

		siteA.clearLog();
		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${guideATabId}`);
		const offers = panel.locator('#offers');
		await expect(offers.getByRole('heading', { name: `Offered by ${siteA.origin}` })).toBeVisible();
		await expect(offers.locator('.offer-card')).toHaveCount(2);

		// Discovery reads only <link> attributes: zero fetches of /graft/* before the user clicks.
		expect(siteA.log().filter((entry) => entry.includes('/graft/'))).toEqual([]);

		const bundleCard = offers.locator('.offer-card[data-kind="bundle"]');
		await expect(bundleCard).toContainText('Open pages (pre-built)');
		await bundleCard.getByRole('button', { name: 'Verify & add' }).click();
		await expect(bundleCard.getByText('Waiting for approval')).toBeVisible();
		await expect(bundleCard.getByRole('button', { name: 'Review & approve' })).toBeVisible();
		expect(siteA.log()).toContain('GET /graft/open-pages.bundle.json');
		expect(siteA.log()).not.toContain('GET /graft/open-pages.md');

		// Not mounted before preview or approval.
		await expect(panel.getByText('Nothing here yet.')).toBeVisible();

		// Options page shows provenance, origin-scoping notice, and site-supplied-checks notice.
		const idA = `site:${siteA.origin}#open-pages`;
		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		const sectionA = options.locator(`section[data-id="${idA}"]`);
		await expect(sectionA.getByRole('heading', { name: 'Open pages' })).toBeVisible();
		await expect(sectionA.getByRole('heading', { name: 'Verification checks' })).toBeVisible();
		await expect(sectionA).toContainText(`From: offered by ${siteA.origin}.`);
		await expect(sectionA).toContainText(`Limited to ${siteA.origin}`);
		await expect(sectionA).toContainText('The site supplied this build and its checks.');
		await expect(sectionA).toContainText('the bookmarks are');

		// Read-only preview shows only siteA's tabs, strips write buttons, and pins origin provenance above the title.
		await sectionA.getByRole('button', { name: 'Preview' }).click();
		const previewBox = panel.locator(`graft-customization[data-graft="${idA}"]`);
		await expect(previewBox.getByText(`From ${siteA.origin}`)).toBeVisible();
		await expect
			.poll(async () =>
				previewBox.evaluate((host) => {
					const root = host.shadowRoot;
					const origin = root?.querySelector('.graft-origin')?.getBoundingClientRect();
					const title = root?.querySelector('.graft-title')?.getBoundingClientRect();
					if (!origin || !title || origin.height <= 0 || title.height <= 0) {
						return null;
					}
					return { originY: origin.y, titleY: title.y, above: origin.y < title.y };
				}),
			)
			.toMatchObject({ above: true });
		await expect(previewBox.getByText('Fieldnotes — Guide')).toBeVisible();
		await expect(previewBox.getByText('Fieldnotes — Reference')).toBeVisible();
		await expect(previewBox.getByText('Almanac — Guide')).toHaveCount(0);
		await expect(previewBox.getByRole('button', { name: 'Bookmark' })).toHaveCount(0);
		await expect(previewBox.getByRole('button', { name: 'Close' })).toHaveCount(0);

		// Approve: write buttons appear, still strictly scoped to siteA.
		await sectionA.getByRole('button', { name: 'Approve' }).click();
		await expect(sectionA.getByText(`Approved: shown in the side panel for ${siteA.origin}.`)).toBeVisible();

		const liveBox = panel.locator(`graft-customization[data-graft="${idA}"]`);
		const guideRow = liveBox.locator('tr', { hasText: 'Fieldnotes — Guide' });
		const refRow = liveBox.locator('tr', { hasText: 'Fieldnotes — Reference' });
		await expect(guideRow.getByRole('button', { name: 'Bookmark' })).toBeVisible();
		await expect(liveBox.getByText('Almanac — Guide')).toHaveCount(0);

		// Bookmark a siteA tab.
		await guideRow.getByRole('button', { name: 'Bookmark' }).click();
		await expect(liveBox.getByText('Bookmarked')).toBeVisible();
		const createdBookmarks = await worker.evaluate(async (url) => chrome.bookmarks.search({ url }), guideA.url());
		expect(createdBookmarks.map((b) => b.title)).toEqual(['Fieldnotes — Guide']);

		// Close a siteA tab; siteB's tab stays open.
		const closing = refA.waitForEvent('close');
		await refRow.getByRole('button', { name: 'Close' }).click();
		await closing;
		expect(guideB.isClosed()).toBe(false);
		await expect(liveBox.getByText('Fieldnotes — Reference')).toHaveCount(0);

		// Options page updates live via storage.onChanged (no reload needed) and attributes site origin in activity.
		const closeEntry = options.locator('.activity li').filter({ hasText: 'Closes a tab.' }).first();
		await expect(closeEntry).toContainText(`On ${siteA.origin}.`);
		const reopened = context.waitForEvent('page');
		await closeEntry.getByRole('button', { name: 'Undo' }).click();
		expect((await reopened).url()).toBe(`${siteA.url}/reference`);

		const bookmarkEntry = options.locator('.activity li').filter({ hasText: 'Creates a bookmark' }).first();
		await bookmarkEntry.getByRole('button', { name: 'Undo' }).click();
		await expect(bookmarkEntry).toContainText('Undone');
		const remainingBookmarks = await worker.evaluate(async (url) => chrome.bookmarks.search({ url }), guideA.url());
		expect(remainingBookmarks).toEqual([]);

		// Remove the site-offered customization: offer card clears stale add feedback too.
		await options.locator(`section[data-id="${idA}"]`).getByRole('button', { name: 'Remove' }).click();
		await expect(options.locator(`section[data-id="${idA}"]`)).toHaveCount(0);
		await expect(panel.locator(`graft-customization[data-graft="${idA}"]`)).toHaveCount(0);
		await expect(bundleCard.getByRole('button', { name: 'Verify & add' })).toBeVisible();
		await expect(bundleCard.getByText('Review and approve it on the options page.')).toHaveCount(0);
	});
});

test('isolates origins, does not cache site-supplied bundles, and reuses cached compiled builds without sharing grants', async ({
	context,
	extensionId,
	worker,
}) => {
	await withSites(async (siteA, siteB) => {
		const pageA = await openTab(context, `${siteA.url}/`);
		const pageB = await openTab(context, `${siteB.url}/spec-only`);
		const tabA = await tabIdFor(worker, pageA.url());
		const tabB = await tabIdFor(worker, pageB.url());

		// Install and approve siteA's pre-built bundle.
		const panelA = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${tabA}`);
		await panelA.locator('#offers .offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
		await expect(panelA.locator('#offers .offer-card[data-kind="bundle"]').getByText('Waiting for approval')).toBeVisible();

		const idA = `site:${siteA.origin}#open-pages`;
		const idB = `site:${siteB.origin}#open-pages`;
		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		await options.locator(`section[data-id="${idA}"]`).getByRole('button', { name: 'Approve' }).click();
		await expect(options.locator(`section[data-id="${idA}"]`).getByText(`Approved: shown in the side panel for ${siteA.origin}.`)).toBeVisible();

		// siteB offers only the raw spec: siteA's bundle must NOT have populated the shared build cache.
		const panelB = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${tabB}`);
		const specCardB = panelB.locator('#offers .offer-card[data-kind="spec"]');
		await specCardB.getByRole('button', { name: 'Build & verify' }).click();
		await expect(specCardB.locator('[data-code="offer-no-model"]')).toBeVisible();
		await expect(specCardB.getByRole('button', { name: 'Open settings' })).toBeVisible();

		// Seed a locally compiled build in buildCache (as produced after compiling a spec on another origin).
		const cachedEntryJson = JSON.stringify({
			build: openPagesBundle.builds[0]!.build,
			verification: openPagesBundle.builds[0]!.verification,
			cachedAt: new Date().toISOString(),
		});
		await worker.evaluate(
			async ({ key, entryJson }) => {
				await chrome.storage.local.set({ buildCache: { [key]: JSON.parse(entryJson) } });
			},
			{
				key: buildCacheKey(openPagesBundle.spec.hash, chromeSurface.hash!),
				entryJson: cachedEntryJson,
			},
		);

		// Now siteB hits the cache with zero API key, still installed unapproved under its own ID.
		await specCardB.getByRole('button', { name: 'Build & verify' }).click();
		await expect(specCardB.getByText('from the cached verified build')).toBeVisible();
		await expect(specCardB.getByText('Waiting for approval')).toBeVisible();

		// Options page updates live via storage.onChanged without reloading.
		await expect(options.locator(`section[data-id="${idA}"]`).getByText(`Approved: shown in the side panel for ${siteA.origin}.`)).toBeVisible();
		const sectionB = options.locator(`section[data-id="${idB}"]`);
		await expect(sectionB).toContainText(`From: offered by ${siteB.origin}.`);
		await expect(sectionB).toContainText('This extension built this and wrote its checks from the site’s spec');
		await expect(sectionB.getByText('Waiting for approval.')).toBeVisible();

		// Approve siteB: contextual side panel mounts siteB in primary, keeps siteA lazily collapsed under "Other sites (1)".
		await sectionB.getByRole('button', { name: 'Approve' }).click();
		await expect(sectionB.getByText(`Approved: shown in the side panel for ${siteB.origin}.`)).toBeVisible();
		const boxA = panelB.locator(`graft-customization[data-graft="${idA}"]`);
		const boxB = panelB.locator(`graft-customization[data-graft="${idB}"]`);
		await expect(panelB.locator('#panel-primary').locator(`graft-customization[data-graft="${idB}"]`)).toBeVisible();
		await expect(boxB.getByText('Almanac — Spec only')).toBeVisible();
		await expect(boxB.getByText('Fieldnotes — Home')).toHaveCount(0);

		// Strict lazy invariant: siteA is NOT mounted in DOM while "Other sites (1)" is collapsed.
		const otherSites = panelB.locator('#other-sites');
		await expect(otherSites.locator('summary')).toHaveText('Other sites (1)');
		await expect(boxA).toHaveCount(0);

		// Expanding "Other sites (1)" lazily mounts and renders siteA strictly scoped to siteA's tab.
		await otherSites.locator('summary').click();
		await expect(boxA.getByText('Fieldnotes — Home')).toBeVisible();
		await expect(boxA.getByText('Almanac — Spec only')).toHaveCount(0);
	});
});

test('refuses missing integrity, cross-origin, SRI mismatch, unsupported scope, forged bundle, and redirects', async ({
	context,
	extensionId,
	worker,
}) => {
	const site = await startSiteOffers({ name: 'Fieldnotes' });
	try {
		const bad = await openTab(context, `${site.url}/bad-offers`);
		const badTabId = await tabIdFor(worker, bad.url());
		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${badTabId}`);
		const offers = panel.locator('#offers');
		await expect(offers.locator('.offer-card')).toHaveCount(6);

		const card = (title: string) => offers.locator('.offer-card', { hasText: title });

		// Refused before fetching anything.
		await expect(card('Missing integrity').locator('[data-code="offer-missing-integrity"]')).toBeVisible();
		await expect(card('Missing integrity').getByRole('button')).toHaveCount(0);
		await expect(card('Cross-origin spec').locator('[data-code="offer-cross-origin"]')).toBeVisible();
		await expect(card('Cross-origin spec').getByRole('button')).toHaveCount(0);

		// Refused on click (fetch / SRI / spec validation / local sandbox re-verification).
		await card('Wrong integrity').getByRole('button', { name: 'Build & verify' }).click();
		await expect(card('Wrong integrity').locator('[data-code="offer-integrity-mismatch"]')).toBeVisible();

		await card('Unsupported scope').getByRole('button', { name: 'Build & verify' }).click();
		await expect(card('Unsupported scope').locator('[data-code="offer-invalid-spec"]')).toBeVisible();

		await card('Forged bundle').getByRole('button', { name: 'Verify & add' }).click();
		await expect(card('Forged bundle').locator('[data-code="offer-verification-failed"]')).toBeVisible();

		await card('Redirecting spec').getByRole('button', { name: 'Build & verify' }).click();
		await expect(card('Redirecting spec').locator('[data-code="offer-fetch-failed"]')).toBeVisible();

		// Nothing from the site was stored.
		const siteKeys = await worker.evaluate(async () => {
			const stored = (await chrome.storage.local.get('customizations')).customizations as Record<string, unknown> | undefined;
			return Object.keys(stored ?? {}).filter((k) => k.startsWith('site:'));
		});
		expect(siteKeys).toEqual([]);
	} finally {
		await site.close();
	}
});

test('hides and blocks site offers while safe mode is on', async ({ context, extensionId, worker }) => {
	const site = await startSiteOffers({ name: 'Fieldnotes' });
	try {
		const page = await openTab(context, `${site.url}/`);
		const tabId = await tabIdFor(worker, page.url());
		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${tabId}`);
		await expect(panel.locator('#offers')).toBeVisible();

		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		await options.getByRole('button', { name: 'Turn on safe mode' }).click();
		await expect(panel.locator('#offers')).toBeHidden();

		const blocked = await worker.evaluate(
			async ({ tabId, url, integrity }) => {
				type Graft = { handle(msg: unknown, sender: unknown): Promise<{ ok: boolean; code?: string }> };
				const graft = (globalThis as unknown as { graft: Graft }).graft;
				return graft.handle(
					{ type: 'panel-offer-add', tabId, kind: 'bundle', url, integrity },
					{ id: chrome.runtime.id, url: chrome.runtime.getURL('sidepanel.html'), frameId: 0 },
				);
			},
			{ tabId, url: `${site.url}/graft/open-pages.bundle.json`, integrity: site.bundleIntegrity },
		);
		expect(blocked).toMatchObject({ ok: false, code: 'offer-safe-mode' });
	} finally {
		await site.close();
	}
});

test('grants activeTab on toolbar click, opens the side panel without toggling closed, and runs real fetchOfferInTab on localhost', async () => {
	const site = await startSiteOffers({ name: 'Fieldnotes' });
	// localhost:<port> has no persistent host_permissions (only 127.0.0.1/* is in manifest.json),
	// exercising real Chrome activeTab + action.onClicked + isolated-world fetchOfferInTab.
	const localhostOrigin = `http://localhost:${site.port}`;
	const context = await chromium.launchPersistentContext('', {
		headless: true,
		...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : { channel: 'chromium' }),
		args: [
			'--enable-unsafe-extension-debugging',
			`--disable-extensions-except=${extensionDir}`,
			`--load-extension=${extensionDir}`,
		],
	});
	try {
		const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
		await warmUpExtensionWorker(worker);
		const extensionId = new URL(worker.url()).host;

		const page = await openTab(context, `${localhostOrigin}/`);
		const tabId = await tabIdFor(worker, page.url());

		// Before clicking the toolbar button, localhost lacks permission so discovery asks for a toolbar click.
		const before = await worker.evaluate(async (targetTabId) => {
			type Graft = { handle(msg: unknown, sender: unknown): Promise<{ ok: boolean; value?: { needsPermission?: boolean; offers: unknown[] } }> };
			const graft = (globalThis as unknown as { graft: Graft }).graft;
			return graft.handle(
				{ type: 'panel-offers', tabId: targetTabId },
				{ id: chrome.runtime.id, url: chrome.runtime.getURL('sidepanel.html'), frameId: 0 },
			);
		}, tabId);
		expect(before).toMatchObject({ ok: true, value: { needsPermission: true, offers: [] } });

		// Trigger the real toolbar button via browser-level CDP Extensions.triggerAction.
		const cdp = await context.browser()!.newBrowserCDPSession();
		try {
			const { targetInfos } = (await cdp.send('Target.getTargets', { filter: [{}] })) as {
				targetInfos: Array<{ targetId: string; type: string; url: string }>;
			};
			const tabTarget = targetInfos.find((t) => t.type === 'tab' && t.url === `${localhostOrigin}/`);
			expect(tabTarget).toBeDefined();

			await cdp.send('Extensions.triggerAction' as never, { id: extensionId, targetId: tabTarget!.targetId } as never);

			// Side panel opens AND activeTab is granted immediately on the first click.
			const panelTarget = async () => {
				const { targetInfos: infos } = (await cdp.send('Target.getTargets', { filter: [{}] })) as {
					targetInfos: Array<{ targetId: string; type: string; url: string }>;
				};
				return infos.find((t) => t.url.startsWith(`chrome-extension://${extensionId}/sidepanel.html`));
			};
			await expect.poll(async () => Boolean(await panelTarget())).toBe(true);

			const after = await worker.evaluate(async (targetTabId) => {
				type Graft = { handle(msg: unknown, sender: unknown): Promise<{ ok: boolean; value?: { needsPermission?: boolean; offers: unknown[] } }> };
				const graft = (globalThis as unknown as { graft: Graft }).graft;
				return graft.handle(
					{ type: 'panel-offers', tabId: targetTabId },
					{ id: chrome.runtime.id, url: chrome.runtime.getURL('sidepanel.html'), frameId: 0 },
				);
			}, tabId);
			expect(after.ok).toBe(true);
			expect(after.value?.needsPermission).toBeUndefined();
			expect(after.value?.offers).toHaveLength(2);

			// A second toolbar click keeps the side panel open rather than toggling it closed.
			await cdp.send('Extensions.triggerAction' as never, { id: extensionId, targetId: tabTarget!.targetId } as never);
			await expect.poll(async () => Boolean(await panelTarget())).toBe(true);

			// Real isolated-world fetchOfferInTab fetches, verifies, and installs the bundle without host_permissions.
			site.clearLog();
			const added = await worker.evaluate(
				async ({ targetTabId, url, integrity }) => {
					type Graft = { handle(msg: unknown, sender: unknown): Promise<{ ok: boolean; value?: { id: string; status: string }; code?: string }> };
					const graft = (globalThis as unknown as { graft: Graft }).graft;
					return graft.handle(
						{ type: 'panel-offer-add', tabId: targetTabId, kind: 'bundle', url, integrity },
						{ id: chrome.runtime.id, url: chrome.runtime.getURL('sidepanel.html'), frameId: 0 },
					);
				},
				{
					targetTabId: tabId,
					url: `${localhostOrigin}/graft/open-pages.bundle.json`,
					integrity: site.bundleIntegrity,
				},
			);
			expect(added).toMatchObject({
				ok: true,
				value: { id: `site:${localhostOrigin}#open-pages`, status: 'pending' },
			});
			expect(site.log()).toContain('GET /graft/open-pages.bundle.json');
		} finally {
			await cdp.detach();
		}
	} finally {
		await closePersistentContext(context);
		await site.close();
	}
});

test('confirms AI cost on options.html before compiling a cache-miss spec, supports cancel, commits cleanly, and clears build cache', async ({
	context,
	extensionId,
	worker,
}) => {
	const site = await startSiteOffers({ name: 'Fieldnotes' });
	const answers = modelAnswers(openPagesBundle.builds[0]!.build, chromeA2UIFormat);
	const modelRequests: string[] = [];

	await context.route('https://generativelanguage.googleapis.com/**', async (route) => {
		const req = route.request();
		if (req.method() === 'GET' && new URL(req.url()).pathname.endsWith('/models')) {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					models: [
						{
							name: 'models/gemini-2.5-pro',
							displayName: 'Gemini 2.5 Pro',
							modelStage: 'STABLE',
							supportedGenerationMethods: ['generateContent'],
						},
					],
				}),
			});
			return;
		}
		const postData = req.postDataJSON() as { response_format?: { json_schema?: { name?: string } } } | null;
		const schemaName = postData?.response_format?.json_schema?.name ?? 'unknown';
		modelRequests.push(schemaName);
		const output = schemaName === 'graft_checks' ? answers.checks : answers.ui;
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				model: 'gemini-2.5-pro',
				choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
			}),
		});
	});

	try {
		const specPage = await openTab(context, `${site.url}/spec-only`);
		const tabId = await tabIdFor(worker, specPage.url());

		// Configure a provider API key on options.html.
		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		await options.locator('#authoring details summary').click();
		await options.locator('#authoring-key').fill('fake-test-key');
		await options.getByRole('button', { name: 'Save provider' }).click();
		await expect(options.locator('#authoring')).toContainText('gemini · configured');

		// Click Build & verify in the side panel: stages intent and opens options.html?compileOffer=<token> with ZERO model calls.
		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${tabId}`);
		const specCard = panel.locator('#offers .offer-card[data-kind="spec"]');
		const popup1Promise = context.waitForEvent('page');
		await specCard.getByRole('button', { name: 'Build & verify' }).click();
		const confirmPage1 = await popup1Promise;
		await confirmPage1.waitForLoadState('domcontentloaded');
		expect(confirmPage1.url()).toContain('options.html?compileOffer=');
		expect(modelRequests).toEqual([]);

		// Review & Cost Confirmation card displays origin, loopback warning, permissions, criteria, spec preview, and AI cost disclosure.
		const card1 = confirmPage1.locator('#compile-offer .compile-offer-card');
		await expect(card1).toContainText(`From ${site.origin}`);
		await expect(card1).toContainText('Localhost / loopback origin');
		await expect(card1).toContainText('AI cost disclosure');
		await expect(card1).toContainText('Gemini');
		await expect(card1).toContainText('2–6 model requests');

		// Cancel discards the intent without calling the model.
		await card1.getByRole('button', { name: 'Cancel' }).click();
		await expect(confirmPage1.locator('#compile-offer .compile-offer-card')).toHaveCount(0);
		expect(modelRequests).toEqual([]);
		await confirmPage1.close();

		// Trigger again and confirm Build & verify -> compiles in foreground, commits via background re-verification, populates build cache.
		const popup2Promise = context.waitForEvent('page');
		await specCard.getByRole('button', { name: 'Build & verify' }).click();
		const confirmPage2 = await popup2Promise;
		await confirmPage2.waitForLoadState('domcontentloaded');
		const card2 = confirmPage2.locator('#compile-offer .compile-offer-card');
		await expect(card2.getByRole('button', { name: 'Build & verify' })).toBeVisible();
		await card2.getByRole('button', { name: 'Build & verify' }).click();

		// Card closes, customization appears pending with extension-authored checks, and model was called for checks + ui.
		const id = `site:${site.origin}#open-pages`;
		await expect(confirmPage2.locator('#compile-offer .compile-offer-card')).toHaveCount(0, { timeout: 15_000 });
		const section = confirmPage2.locator(`section[data-id="${id}"]`);
		await expect(section).toBeVisible();
		await expect(section).toContainText('This extension built this and wrote its checks from the site’s spec');
		expect(modelRequests).toEqual(['graft_checks', 'graft_ui']);

		// Build cache section shows 1 entry and Clear build cache wipes it.
		const cacheSection = confirmPage2.locator('#storage-cache');
		await expect(cacheSection).toContainText('1 of 20 entries');
		await cacheSection.getByRole('button', { name: 'Clear build cache' }).click();
		await expect(cacheSection).toContainText('0 of 20 entries');
		await expect(cacheSection.getByRole('button', { name: 'Clear build cache' })).toBeDisabled();
	} finally {
		await context.unroute('https://generativelanguage.googleapis.com/**');
		await site.close();
	}
});

test('supports local bundle rebuild with explicit cache choice, copy spec to user customizations, staged updates, rollback, and loopback session grants', async ({
	context,
	extensionId,
	worker,
}) => {
	const site = await startSiteOffers({ name: 'Fieldnotes' });
	try {
		const guide = await openTab(context, `${site.url}/guide`);
		const guideTabId = await tabIdFor(worker, guide.url());
		const id = `site:${site.origin}#open-pages`;

		// Side panel shows loopback warning next to offers.
		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${guideTabId}`);
		await expect(panel.locator('#offers .offer-warning')).toContainText('Localhost / loopback origin');

		// Add pre-built v1 bundle.
		const bundleCard = panel.locator('#offers .offer-card[data-kind="bundle"]');
		await bundleCard.getByRole('button', { name: 'Verify & add' }).click();
		await expect(bundleCard.getByText('Waiting for approval')).toBeVisible();

		// Seed a locally compiled build in buildCache to test explicit cache-reuse choice on "Rebuild checks and UI locally".
		await worker.evaluate(
			async ({ key, entryJson }) => {
				await chrome.storage.local.set({ buildCache: { [key]: JSON.parse(entryJson) } });
			},
			{
				key: buildCacheKey(openPagesBundle.spec.hash, chromeSurface.hash!),
				entryJson: JSON.stringify({
					build: openPagesBundle.builds[0]!.build,
					verification: openPagesBundle.builds[0]!.verification,
					cachedAt: new Date().toISOString(),
				}),
			},
		);

		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		const section = options.locator(`section[data-id="${id}"]`);
		await expect(section.locator('.offer-warning')).toContainText('Localhost / loopback origin');
		await expect(section).toContainText('The site supplied this build and its checks.');

		// F3: Copy spec to user customizations populates authoring editor with all-tabs warning.
		await section.getByRole('button', { name: 'Copy spec to user customizations' }).click();
		await expect(options.locator('#authoring-spec')).toBeVisible();
		await expect(options.locator('#authoring-spec')).toHaveValue(/id:\s*open-pages/);
		await expect(options.locator('#authoring')).toContainText('apply across all tabs');

		// F3: Rebuild checks and UI locally prompts explicitly when a cached local build exists.
		await section.getByRole('button', { name: 'Rebuild checks and UI locally' }).click();
		await expect(section.locator('.rebuild-choice')).toBeVisible();
		await section.getByRole('button', { name: 'Use cached local build' }).click();
		await expect(section).toContainText('This extension built this and wrote its checks from the site’s spec');

		// F5: Loopback approval defaults to session-only; clearing storage.session simulates browser restart and revokes active grant.
		await section.getByRole('button', { name: 'Approve' }).click();
		await expect(section).toContainText('Session only');
		await expect(section.getByText(`Approved: shown in the side panel for ${site.origin}.`)).toBeVisible();

		await worker.evaluate(async () => {
			await chrome.storage.session.clear();
		});
		await options.reload();
		await expect(options.locator(`section[data-id="${id}"]`).getByText('Waiting for approval.')).toBeVisible();

		// F5: Opt-in "Keep approval after browser restarts" persists across session clear.
		const sectionAfterRestart = options.locator(`section[data-id="${id}"]`);
		await sectionAfterRestart.getByLabel('Keep approval after browser restarts').check();
		await sectionAfterRestart.getByRole('button', { name: 'Approve' }).click();
		await expect(sectionAfterRestart.getByText(`Approved: shown in the side panel for ${site.origin}.`)).toBeVisible();
		await worker.evaluate(async () => {
			await chrome.storage.session.clear();
		});
		await options.reload();
		const persistedSection = options.locator(`section[data-id="${id}"]`);
		await expect(persistedSection.getByText(`Approved: shown in the side panel for ${site.origin}.`)).toBeVisible();

		// F4: Switch site to bundle v2 -> reload guide -> side panel shows Update available; options Check for update auto-stages verified v2 bundle while v1 stays running.
		site.setBundleVariant('v2');
		await guide.reload();
		await panel.getByRole('button', { name: 'Check again' }).click();
		await expect(bundleCard.getByText('Update available')).toBeVisible();

		await persistedSection.getByRole('button', { name: 'Check for update' }).click();

		// Staged update box with Approve update appears immediately while v1 stays active in the side panel!
		const stagedBox = persistedSection.locator('.staged-update');
		await expect(stagedBox).toBeVisible();
		await expect(stagedBox.getByRole('button', { name: 'Approve update' })).toBeVisible();
		await panel.reload();
		await expect(panel.locator('#offers .offer-card[data-kind="bundle"]').getByText('Update staged')).toBeVisible();
		const liveBox = panel.locator(`graft-customization[data-graft="${id}"]`);
		await expect(liveBox.getByText('Fieldnotes — Guide')).toBeVisible();

		// Discard staged update drops staged box without affecting active v1.
		await stagedBox.getByRole('button', { name: 'Discard update' }).click();
		await expect(stagedBox).toHaveCount(0);
		await expect(liveBox.getByText('Fieldnotes — Guide')).toBeVisible();

		// Stage from side panel and Approve update -> v2 activates (shows "Saved to bookmarks (v2)") and Rollback button appears.
		const reloadedBundleCard = panel.locator('#offers .offer-card[data-kind="bundle"]');
		await panel.getByRole('button', { name: 'Check again' }).click();
		await reloadedBundleCard.getByRole('button', { name: 'Stage update' }).click();
		await expect(reloadedBundleCard.getByText('Update staged')).toBeVisible();
		await expect(stagedBox).toBeVisible();
		await stagedBox.getByLabel('Keep approval after browser restarts').check();
		await stagedBox.getByRole('button', { name: 'Approve update' }).click();
		await expect(stagedBox).toHaveCount(0);
		await expect(persistedSection.getByRole('button', { name: 'Rollback to previous version' })).toBeVisible();

		// The side panel redraws a moment after the change: a click before that would still run v1.
		await panel.reload();
		await liveBox.locator('tr', { hasText: 'Fieldnotes — Guide' }).getByRole('button', { name: 'Bookmark' }).click();
		await expect(liveBox.getByText('Saved to bookmarks (v2)')).toBeVisible();

		// Clean up the bookmark created during v2 test, then roll back to v1 and verify v1 runs again!
		const bmEntry = options.locator('.activity li').filter({ hasText: 'Creates a bookmark' }).first();
		await bmEntry.getByRole('button', { name: 'Undo' }).click();
		await expect(bmEntry).toContainText('Undone');

		await persistedSection.getByRole('button', { name: 'Rollback to previous version' }).click();
		await expect(persistedSection.getByRole('button', { name: 'Rollback to previous version' })).toHaveCount(0);
		await expect(persistedSection.getByText(`Approved: shown in the side panel for ${site.origin}.`)).toBeVisible();
		await panel.reload();
		await liveBox.locator('tr', { hasText: 'Fieldnotes — Guide' }).getByRole('button', { name: 'Bookmark' }).click();
		await expect(liveBox.getByText('Bookmarked')).toBeVisible();
		await expect(liveBox.getByText('Saved to bookmarks (v2)')).toHaveCount(0);
	} finally {
		await site.close();
	}
});

test('preserves ADR 0022 side-panel New customization entry point, reports offer-no-model on #message without duplicates, and labels fresh local rebuild as Confirm rebuild', async ({
	context,
	extensionId,
	worker,
}) => {
	const site = await startSiteOffers({ name: 'Fieldnotes' });
	const answers = modelAnswers(openPagesBundle.builds[0]!.build, chromeA2UIFormat);
	const modelRequests: string[] = [];

	await context.route('https://generativelanguage.googleapis.com/**', async (route) => {
		const req = route.request();
		if (req.method() === 'GET' && new URL(req.url()).pathname.endsWith('/models')) {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					models: [
						{
							name: 'models/gemini-2.5-pro',
							displayName: 'Gemini 2.5 Pro',
							modelStage: 'STABLE',
							supportedGenerationMethods: ['generateContent'],
						},
					],
				}),
			});
			return;
		}
		const postData = req.postDataJSON() as { response_format?: { json_schema?: { name?: string } } } | null;
		const schemaName = postData?.response_format?.json_schema?.name ?? 'unknown';
		modelRequests.push(schemaName);
		const output = schemaName === 'graft_checks' ? answers.checks : answers.ui;
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				model: 'gemini-2.5-pro',
				choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
			}),
		});
	});

	try {
		const guide = await openTab(context, `${site.url}/guide`);
		const guideTabId = await tabIdFor(worker, guide.url());
		const id = `site:${site.origin}#open-pages`;

		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${guideTabId}`);

		// ADR 0022: #panel-actions renders New customization & Manage all; clicking New customization opens options.html#author and focuses #authoring-prompt.
		const newBtn = panel.locator('#panel-actions [data-graft-new-customization]');
		await expect(newBtn).toHaveText('New customization');
		await expect(panel.locator('#panel-actions').getByRole('button', { name: 'Manage all' })).toBeVisible();
		const authorTabPromise = context.waitForEvent('page');
		await newBtn.click();
		const authorPage = await authorTabPromise;
		await authorPage.waitForLoadState('domcontentloaded');
		expect(authorPage.url()).toBe(`chrome-extension://${extensionId}/options.html#author`);
		await expect(authorPage.locator('#authoring-prompt')).toBeFocused();
		await authorPage.close();

		// Install pre-built bundle (empty build cache, no AI provider key configured).
		const bundleCard = panel.locator('#offers .offer-card[data-kind="bundle"]');
		await bundleCard.getByRole('button', { name: 'Verify & add' }).click();
		await expect(bundleCard.getByText('Waiting for approval')).toBeVisible();

		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		const section = options.locator(`section[data-id="${id}"]`);
		await expect(section).toBeVisible();

		// M1-7: Clicking Rebuild checks and UI locally without an AI key surfaces offer-no-model directly on #message (strictly 1 element).
		await section.getByRole('button', { name: 'Rebuild checks and UI locally' }).click();
		const noModelLocator = options.locator('[data-code="offer-no-model"], #message');
		await expect(noModelLocator).toHaveCount(1);
		await expect(noModelLocator).toHaveAttribute('id', 'message');
		await expect(noModelLocator).toHaveAttribute('data-code', 'offer-no-model');
		await expect(noModelLocator).toContainText(/offer-no-model|API key|provider/i);
		await expect(options.locator('#compile-offer .compile-offer-card')).toHaveCount(0);
		expect(modelRequests).toEqual([]);

		// Configure AI key -> clicking Rebuild checks and UI locally opens #compile-offer with Confirm rebuild button.
		await options.locator('#authoring details summary').click();
		await options.locator('#authoring-key').fill('fake-rebuild-key');
		await options.getByRole('button', { name: 'Save provider' }).click();
		await expect(options.locator('#authoring')).toContainText('gemini · configured');

		await section.getByRole('button', { name: 'Rebuild checks and UI locally' }).click();
		const card = options.locator('#compile-offer .compile-offer-card');
		await expect(card).toBeVisible();
		const confirmRebuild = card.getByRole('button', { name: 'Confirm rebuild' });
		await expect(confirmRebuild).toBeVisible();
		await expect(options.locator('#message')).not.toHaveAttribute('data-code', 'offer-no-model');

		await confirmRebuild.click();
		await expect(options.locator('#compile-offer .compile-offer-card')).toHaveCount(0, { timeout: 15_000 });
		await expect(section).toContainText('This extension built this and wrote its checks from the site’s spec');
		expect(modelRequests).toEqual(['graft_checks', 'graft_ui']);
	} finally {
		await context.unroute('https://generativelanguage.googleapis.com/**');
		await site.close();
	}
});
