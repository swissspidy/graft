import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { buildCacheKey, type CustomizationBundle, type Surface } from '../adapter/src/node/index.ts';
import { startSiteOffers, type SiteOffersServer } from '../fixtures/site-offers/server.ts';
import { expect, test } from './fixtures.ts';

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
		const originBox = await previewBox.locator('.graft-origin').boundingBox();
		const titleBox = await previewBox.locator('.graft-title').boundingBox();
		expect(originBox).not.toBeNull();
		expect(titleBox).not.toBeNull();
		expect(originBox!.y).toBeLessThan(titleBox!.y);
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

		// Approve siteB: each card in the side panel shows only its own origin's tab.
		await sectionB.getByRole('button', { name: 'Approve' }).click();
		await expect(sectionB.getByText(`Approved: shown in the side panel for ${siteB.origin}.`)).toBeVisible();
		const boxA = panelB.locator(`graft-customization[data-graft="${idA}"]`);
		const boxB = panelB.locator(`graft-customization[data-graft="${idB}"]`);
		await expect(boxA.getByText('Fieldnotes — Home')).toBeVisible();
		await expect(boxA.getByText('Almanac — Spec only')).toHaveCount(0);
		await expect(boxB.getByText('Almanac — Spec only')).toBeVisible();
		await expect(boxB.getByText('Fieldnotes — Home')).toHaveCount(0);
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
		await expect(card('Missing integrity')).toHaveAttribute('data-code', 'offer-missing-integrity');
		await expect(card('Missing integrity').getByRole('button')).toHaveCount(0);
		await expect(card('Cross-origin spec')).toHaveAttribute('data-code', 'offer-cross-origin');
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
		await context.close();
		await site.close();
	}
});
