import type { BrowserContext, Page, Worker } from '@playwright/test';
import { startSiteSurfaceServer, type SiteSurfaceServer } from '../fixtures/site-surface/server.ts';
import { expect, test } from './fixtures.ts';

/**
 * Site-declared app surfaces (ADR 0024) end to end in Chromium with the
 * unpacked extension against IssueDesk (not packaged in the extension).
 */

async function openTab(context: BrowserContext, url: string): Promise<Page> {
	const page = await context.newPage();
	await page.goto(url);
	return page;
}

async function tabIdFor(worker: Worker, urlPrefix: string): Promise<number> {
	const id = await worker.evaluate(async (target) => {
		const tabs = await chrome.tabs.query({});
		return tabs.find((t) => t.url === target)?.id ?? tabs.find((t) => t.url?.startsWith(target))?.id;
	}, urlPrefix);
	if (typeof id !== 'number') {
		throw new Error(`No open tab found for ${urlPrefix}`);
	}
	return id;
}

async function withIssueDesk(fn: (server: SiteSurfaceServer) => Promise<void>): Promise<void> {
	const server = await startSiteSurfaceServer();
	try {
		await fn(server);
	} finally {
		await server.close();
	}
}

test('IssueDesk end-to-end: discover surface, enable, verify bundle via ContractSandbox, preview, approve, close + undo, viewer role gating, SPA pushState navigation, and offline v1 -> v2 upgrade', async ({
	context,
	extensionId,
	worker,
}) => {
	await withIssueDesk(async (server) => {
		// 1. Open IssueDesk on /boards/core (defaults to alice, maintainer).
		const appPage = await openTab(context, `${server.url}/boards/core`);
		await expect(appPage.locator('[data-testid="board-sidebar"]')).toBeVisible();
		const appTabId = await tabIdFor(worker, appPage.url());

		// 2. Open side panel for IssueDesk tab: zero speculative /graft/* fetches before clicking.
		server.clearLog();
		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${appTabId}`);
		const offers = panel.locator('#offers');
		await expect(offers.getByRole('heading', { name: `Offered by ${server.origin}` })).toBeVisible();
		expect(server.log().filter((entry) => entry.includes('/graft/'))).toEqual([]);

		// 3. Enable the site-declared app surface.
		const surfaceCard = offers.locator('.offer-card[data-kind="surface"]');
		await expect(surfaceCard).toContainText('App surface');
		await surfaceCard.getByRole('button', { name: 'Enable surface' }).click();
		await expect(surfaceCard.getByText('Enabled', { exact: true })).toBeVisible();

		// 4. Verify & add the pre-built bundle (offline via ContractSandbox).
		const bundleCard = offers.locator('.offer-card[data-kind="bundle"]');
		await bundleCard.getByRole('button', { name: 'Verify & add' }).click();
		await expect(bundleCard.getByText('Waiting for approval')).toBeVisible();

		// `app:` customizations NEVER appear in the browser side panel primary mounts.
		const appId = `app:${server.origin}#urgent-triage`;
		await expect(panel.locator(`graft-customization[data-graft="${appId}"]`)).toHaveCount(0);

		// 5. Options page shows the enabled app surface and the pending app: customization.
		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		const surfaceRow = options.locator(`#site-surfaces [data-site-surface="${server.origin}"]`);
		await expect(surfaceRow).toContainText('IssueDesk');
		await expect(surfaceRow).toContainText('Enabled');

		const section = options.locator(`section[data-id="${appId}"]`);
		await expect(section.getByRole('heading', { name: 'Open issue triage' })).toBeVisible();
		await expect(section).toContainText(`Scoped to ${server.origin}`);

		// 6. Read-only Preview mounts in IssueDesk's sidebar WITHOUT write buttons.
		await section.getByRole('button', { name: 'Preview' }).click();
		const mounted = appPage.locator(`[data-testid="board-sidebar"] graft-customization[data-graft="${appId}"]`);
		await expect(mounted).toBeVisible();
		await expect(mounted.getByText('Fix auth redirect loop')).toBeVisible();
		await expect(mounted.getByRole('button', { name: 'Close' })).toHaveCount(0);
		// Locked payment form never receives a customization.
		await expect(appPage.locator('.payment-form graft-customization')).toHaveCount(0);

		// 7. Approve: Close button appears; closing iss-1 updates server and logs undoable activity.
		await section.getByRole('button', { name: 'Approve' }).click();
		await expect(section).toContainText(`Approved: shown in ${server.origin}`);

		const issueRow = mounted.locator('tr', { hasText: 'Fix auth redirect loop' });
		await expect(issueRow.getByRole('button', { name: 'Close' })).toBeVisible();
		await issueRow.getByRole('button', { name: 'Close' }).click();
		await expect(mounted.getByText('Fix auth redirect loop')).toHaveCount(0);
		expect(server.issues().find((i) => i.id === 'iss-1')?.status).toBe('closed');

		// Undo reopens iss-1 via the site-declared surface's undo capability.
		const closeActivity = options.locator('.activity li').filter({ hasText: 'Close an open issue.' }).first();
		await expect(closeActivity).toContainText(`On ${server.origin}.`);
		await closeActivity.getByRole('button', { name: 'Undo' }).click();
		await expect(closeActivity).toContainText('Undone');
		expect(server.issues().find((i) => i.id === 'iss-1')?.status).toBe('open');

		// 7b. Landing route `/` (empty slot props) renders real issue rows + Close button with zero error banners!
		const rootPage = await openTab(context, `${server.url}/`);
		const rootMount = rootPage.locator(`[data-testid="board-sidebar"] graft-customization[data-graft="${appId}"]`);
		await expect(rootMount.getByText('Fix auth redirect loop')).toBeVisible();
		await expect(rootMount.locator('tr', { hasText: 'Fix auth redirect loop' }).getByRole('button', { name: 'Close' })).toBeVisible();
		await expect(rootMount.locator('.notice.error')).toHaveCount(0);
		await rootPage.close();

		// 8. Role gating: sign in as viewer `bob` -> Close button is hidden.
		await appPage.goto(`${server.url}/login?as=bob&next=/boards/core`);
		await expect(appPage.locator('#viewer-badge')).toContainText('Bob (viewer)');
		await expect(mounted.getByText('Fix auth redirect loop')).toBeVisible();
		await expect(mounted.getByRole('button', { name: 'Close' })).toHaveCount(0);

		// 9. SPA pushState navigation from unslotted /about -> /boards/core -> /boards/ops -> /about without page reloads.
		await appPage.goto(`${server.url}/login?as=alice&next=/about`);
		await expect(appPage.locator('h1')).toContainText('About IssueDesk');
		await expect(appPage.locator('graft-customization')).toHaveCount(0);

		await appPage.getByRole('link', { name: 'Core board' }).click();
		await expect(appPage).toHaveURL(`${server.url}/boards/core`);
		await expect(mounted.getByText('Fix auth redirect loop')).toBeVisible();
		await expect(mounted.getByText('Rotate staging TLS keys')).toHaveCount(0);

		await appPage.getByRole('link', { name: 'Ops board' }).click();
		await expect(appPage).toHaveURL(`${server.url}/boards/ops`);
		await expect(mounted.getByText('Rotate staging TLS keys')).toBeVisible();
		await expect(mounted.getByText('Fix auth redirect loop')).toHaveCount(0);

		await appPage.getByRole('link', { name: 'About' }).click();
		await expect(appPage).toHaveURL(`${server.url}/about`);
		await expect(appPage.locator('graft-customization')).toHaveCount(0);

		// 10. Offline v1 -> v2 upgrade: server renames board.sidebar -> board.panel and issues.close -> issues.resolve.
		server.setVersion(2);
		await appPage.goto(`${server.url}/boards/core`);
		await expect(appPage.locator('[data-testid="board-panel"]')).toBeVisible();

		await section.getByRole('button', { name: 'Check for update' }).click();
		await expect(section.locator('.staged-update')).toBeVisible();
		await expect(section.locator('.staged-update')).toContainText('Surface upgrade');

		await section.getByRole('button', { name: 'Approve update' }).click();
		await expect(section.locator('.staged-update')).toHaveCount(0);

		// Migrated build now mounts in v2's `[data-testid="board-panel"]` and calls POST /api/issues/iss-1/resolve!
		const v2Mounted = appPage.locator(`[data-testid="board-panel"] graft-customization[data-graft="${appId}"]`);
		await expect(v2Mounted.getByText('Fix auth redirect loop')).toBeVisible();
		server.clearLog();
		await v2Mounted.locator('tr', { hasText: 'Fix auth redirect loop' }).getByRole('button', { name: 'Close' }).click();
		await expect(v2Mounted.getByText('Fix auth redirect loop')).toHaveCount(0);
		expect(server.log()).toContain('POST /api/issues/iss-1/resolve');
	});
});

test('refuses all hostile <link rel="graft-surface"> declarations with exact Contract 3 codes and zero persistence', async ({
	context,
	extensionId,
	worker,
}) => {
	await withIssueDesk(async (server) => {
		const badPage = await openTab(context, `${server.url}/bad-surfaces`);
		const badTabId = await tabIdFor(worker, badPage.url());

		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${badTabId}`);
		const offers = panel.locator('#offers');
		await expect(offers.getByRole('heading', { name: `Offered by ${server.origin}` })).toBeVisible();

		// Discovery-time refusals show exact data-code and have NO Enable surface button.
		const missingSri = offers.locator('.offer-card', { hasText: 'Missing integrity' });
		await expect(missingSri.locator('[data-code="surface-missing-integrity"]')).toBeVisible();
		await expect(missingSri.getByRole('button', { name: 'Enable surface' })).toHaveCount(0);

		const crossOrigin = offers.locator('.offer-card', { hasText: 'Cross-origin surface' });
		await expect(crossOrigin.locator('[data-code="surface-cross-origin"]')).toBeVisible();
		await expect(crossOrigin.getByRole('button', { name: 'Enable surface' })).toHaveCount(0);

		// Fetch/validation-time refusals report exact Contract 3 codes on click.
		const fetchCases: Array<{ title: string; code: string }> = [
			{ title: 'Wrong integrity', code: 'surface-integrity-mismatch' },
			{ title: 'Tampered surface hash', code: 'surface-hash-mismatch' },
			{ title: 'POST read capability', code: 'surface-unsafe-read-method' },
			{ title: 'Cross-origin binding', code: 'surface-cross-origin-binding' },
			{ title: 'Forbidden Authorization header', code: 'surface-forbidden-header' },
			{ title: 'Undo targeting read capability', code: 'surface-invalid-undo' },
			{ title: 'Owned slot surface', code: 'surface-invalid-slot' },
			{ title: 'Oversized surface', code: 'surface-too-large' },
		];

		for (const item of fetchCases) {
			const card = offers.locator('.offer-card', { hasText: item.title });
			await card.getByRole('button', { name: 'Enable surface' }).click();
			await expect(card.locator(`[data-code="${item.code}"]`)).toBeVisible();
		}

		// Zero hostile surfaces persisted to storage or options page.
		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		await expect(options.locator('#site-surfaces [data-site-surface]')).toHaveCount(0);
	});
});

test('enforces multi-tenant basePath (/app1 vs /app2 and /app10) on the same origin and cleans up on disable', async ({
	context,
	extensionId,
	worker,
}) => {
	await withIssueDesk(async (server) => {
		const app1Page = await openTab(context, `${server.url}/app1/boards/core`);
		await expect(app1Page.locator('[data-testid="board-sidebar"]')).toBeVisible();
		const app1TabId = await tabIdFor(worker, app1Page.url());

		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${app1TabId}`);
		const offers = panel.locator('#offers');
		await offers.locator('.offer-card[data-kind="surface"]').getByRole('button', { name: 'Enable surface' }).click();
		await expect(offers.locator('.offer-card[data-kind="surface"]').getByText('Enabled', { exact: true })).toBeVisible();
		await offers.locator('.offer-card[data-kind="bundle"]').getByRole('button', { name: 'Verify & add' }).click();
		await expect(offers.locator('.offer-card[data-kind="bundle"]').getByText('Waiting for approval')).toBeVisible();

		const appId = `app:${server.origin}#urgent-triage`;
		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		await options.locator(`section[data-id="${appId}"]`).getByRole('button', { name: 'Approve' }).click();

		// Mounts inside /app1/boards/core AND /app1 landing page (empty slot props) with zero error banners.
		const app1Mount = app1Page.locator(`[data-testid="board-sidebar"] graft-customization[data-graft="${appId}"]`);
		await expect(app1Mount.getByText('Fix auth redirect loop')).toBeVisible();
		await expect(app1Mount.locator('.notice.error')).toHaveCount(0);

		const app1RootPage = await openTab(context, `${server.url}/app1`);
		const app1RootMount = app1RootPage.locator(`[data-testid="board-sidebar"] graft-customization[data-graft="${appId}"]`);
		await expect(app1RootMount.getByText('Fix auth redirect loop')).toBeVisible();
		await expect(app1RootMount.locator('tr', { hasText: 'Fix auth redirect loop' }).getByRole('button', { name: 'Close' })).toBeVisible();
		await expect(app1RootMount.locator('.notice.error')).toHaveCount(0);
		await app1RootPage.close();

		// Sibling /app2 and prefix-collision /app10 on the SAME origin NEVER mount /app1's customization!
		const app2Page = await openTab(context, `${server.url}/app2`);
		await expect(app2Page.locator('[data-testid="board-sidebar"]')).toBeVisible();
		await app2Page.waitForTimeout(500);
		await expect(app2Page.locator('graft-customization')).toHaveCount(0);

		const app10Page = await openTab(context, `${server.url}/app10`);
		await expect(app10Page.locator('[data-testid="board-sidebar"]')).toBeVisible();
		await app10Page.waitForTimeout(500);
		await expect(app10Page.locator('graft-customization')).toHaveCount(0);

		// Disabling the app surface removes the live mount cleanly.
		await options.locator(`#site-surfaces [data-site-surface="${server.origin}"]`).getByRole('button', { name: 'Disable' }).click();
		await expect(app1Mount).toHaveCount(0);
	});
});

test('renders [data-code="surface-insecure-origin"] in #offers with zero enable buttons on non-loopback http:// pages', async ({
	context,
	extensionId,
	worker,
}) => {
	await context.route('http://insecure.example/**', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'text/html; charset=utf-8',
			body: `<!doctype html><html><head><meta charset="utf-8"><title>Insecure App</title><link rel="graft-surface" href="/graft/surface.json" integrity="sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" title="Insecure surface"></head><body><h1>Insecure HTTP App</h1></body></html>`,
		});
	});

	const insecurePage = await openTab(context, 'http://insecure.example/');
	const insecureTabId = await tabIdFor(worker, insecurePage.url());

	const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${insecureTabId}`);
	const offers = panel.locator('#offers');
	await expect(offers).toBeVisible();
	await expect(offers.locator('[data-code="surface-insecure-origin"]')).toBeVisible();
	await expect(offers.getByRole('button')).toHaveCount(0);

	// Zero surfaces persisted to storage or options page.
	const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
	await expect(options.locator('#site-surfaces [data-site-surface]')).toHaveCount(0);
});
