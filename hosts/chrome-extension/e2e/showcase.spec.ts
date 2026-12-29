import { createConnection } from 'node:net';
import type { Worker } from '@playwright/test';
import { startShowcaseServer } from '../fixtures/showcase/server.ts';
import { expect, test } from './fixtures.ts';

async function tabIdFor(worker: Worker, url: string): Promise<number> {
	const id = await worker.evaluate(async (target) => {
		const tabs = await chrome.tabs.query({});
		return tabs.find((tab) => tab.url === target)?.id;
	}, url);
	if (typeof id !== 'number') {
		throw new Error(`No open tab found for ${url}`);
	}
	return id;
}

function isIgnorableFaviconConsoleError(text: string, locationUrl: string): boolean {
	return locationUrl.endsWith('/favicon.ico') && text.includes('404');
}

test('showcase hub links to all four isolated runtime demos and loads them with the extension', async ({
	context,
	extensionId,
	worker,
}) => {
	const showcase = await startShowcaseServer();
	const openedPages: Array<{ close(): Promise<void> }> = [];

	try {
		const hub = await context.newPage();
		openedPages.push(hub);
		const hubErrors: string[] = [];
		hub.on('pageerror', (err) => hubErrors.push(`pageerror: ${err.message}`));
		hub.on('console', (msg) => {
			if (msg.type() === 'error') {
				hubErrors.push(`console.error: ${msg.text()}`);
			}
		});

		const hubResponse = await hub.goto(showcase.url);
		expect(hubResponse).not.toBeNull();
		expect(hubResponse?.status()).toBe(200);

		const csp = hubResponse?.headers()['content-security-policy'] ?? '';
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).not.toContain('unsafe-inline');
		expect(csp).not.toContain('unsafe-eval');

		const allLinks = hub.getByRole('link');
		await expect(allLinks).toHaveCount(4);

		const fieldnotesLink = hub.getByRole('link', { name: /Fieldnotes/i });
		const issuedeskLink = hub.getByRole('link', { name: /IssueDesk/i });
		const focusnoteLink = hub.getByRole('link', { name: /FocusNote/i });
		const environmentsLink = hub.getByRole('link', { name: /Environment Workbench/i });

		await expect(fieldnotesLink).toBeVisible();
		await expect(issuedeskLink).toBeVisible();
		await expect(focusnoteLink).toBeVisible();
		await expect(environmentsLink).toBeVisible();

		const resolveHref = async (locator: typeof fieldnotesLink): Promise<string> => {
			const href = await locator.getAttribute('href');
			expect(href).toBeTruthy();
			return new URL(href as string, showcase.url).href;
		};

		const fieldnotesUrl = await resolveHref(fieldnotesLink);
		const issuedeskUrl = await resolveHref(issuedeskLink);
		const focusnoteUrl = await resolveHref(focusnoteLink);
		const environmentsUrl = await resolveHref(environmentsLink);

		const demoOrigins = [fieldnotesUrl, issuedeskUrl, focusnoteUrl, environmentsUrl].map(
			(url) => new URL(url).origin,
		);
		for (const origin of demoOrigins) {
			expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
			expect(origin).not.toBe(showcase.origin);
		}
		expect(new Set(demoOrigins).size).toBe(4);

		const demoErrors: string[] = [];
		const openDemo = async (label: string, url: string) => {
			const page = await context.newPage();
			openedPages.push(page);
			page.on('pageerror', (err) => demoErrors.push(`${label} pageerror: ${err.message}`));
			page.on('console', (msg) => {
				if (msg.type() === 'error' && !isIgnorableFaviconConsoleError(msg.text(), msg.location().url)) {
					demoErrors.push(`${label} console.error: ${msg.text()} (${msg.location().url})`);
				}
			});
			const response = await page.goto(url);
			expect(response?.status(), `${label} HTTP status`).toBe(200);
			const demoCsp = response?.headers()['content-security-policy'] ?? '';
			expect(demoCsp.trim().length, `${label} Content-Security-Policy header`).toBeGreaterThan(0);
			return page;
		};

		// Demo 1: Fieldnotes (/digest) + extension side-panel offer discovery
		const fieldnotesPage = await openDemo('Fieldnotes', fieldnotesUrl);
		const fieldnotesOffers = fieldnotesPage.locator('link[rel="graft-bundle"], link[rel="graft-spec"]');
		expect(await fieldnotesOffers.count()).toBeGreaterThanOrEqual(1);
		await expect(fieldnotesOffers.first()).toBeAttached();

		const fieldnotesTabId = await tabIdFor(worker, fieldnotesPage.url());
		const sidePanel = await context.newPage();
		openedPages.push(sidePanel);
		await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel.html?tab=${fieldnotesTabId}`);
		await expect(sidePanel.locator('#offers .offer-card').first()).toBeVisible();

		// Demo 2: IssueDesk
		const issuedeskPage = await openDemo('IssueDesk', issuedeskUrl);
		const surfaceLinks = issuedeskPage.locator('link[rel="graft-surface"]');
		await expect(surfaceLinks).toHaveCount(1);
		const surfaceIntegrity = await surfaceLinks.first().getAttribute('integrity');
		expect(surfaceIntegrity).toMatch(/^sha(256|384|512)-/);

		// Demo 3: FocusNote
		const focusnotePage = await openDemo('FocusNote', focusnoteUrl);
		const focusnoteOffers = focusnotePage.locator('link[rel="graft-bundle"], link[rel="graft-spec"]');
		expect(await focusnoteOffers.count()).toBeGreaterThanOrEqual(1);
		await expect(focusnoteOffers.first()).toBeAttached();

		// Demo 4: Environment Workbench
		const environmentsPage = await openDemo('Environment Workbench', environmentsUrl);
		await expect(environmentsPage.getByRole('button', { name: /Key.?swap|Vector 1/i }).first()).toBeVisible();
		await expect(environmentsPage.getByRole('button', { name: /Lying.*sandbox|Vector 2/i }).first()).toBeVisible();

		expect(hubErrors).toEqual([]);
		expect(demoErrors).toEqual([]);
	} finally {
		for (const page of openedPages.reverse()) {
			await page.close().catch(() => {});
		}
		await showcase.close();
	}
});

test('showcase close is idempotent and does not hang on open keep-alive connections', async () => {
	const showcase = await startShowcaseServer();
	const allUrls = [showcase.url, ...Object.values(showcase.urls)];

	// Open a raw HTTP/1.1 keep-alive connection and leave the socket open after the response completes.
	const keepAliveSocket = createConnection({ host: '127.0.0.1', port: showcase.port });
	try {
		await new Promise<void>((resolve, reject) => {
			let buffered = '';
			const onData = (chunk: Buffer): void => {
				buffered += chunk.toString('utf8');
				if (buffered.includes('\r\n\r\n')) {
					keepAliveSocket.off('data', onData);
					keepAliveSocket.off('error', onError);
					keepAliveSocket.on('error', () => {});
					resolve();
				}
			};
			const onError = (error: Error): void => {
				keepAliveSocket.off('data', onData);
				reject(error);
			};
			keepAliveSocket.on('data', onData);
			keepAliveSocket.once('error', onError);
			keepAliveSocket.once('connect', () => {
				keepAliveSocket.write(
					`GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1:${showcase.port}\r\nConnection: keep-alive\r\n\r\n`,
				);
			});
		});
		expect(keepAliveSocket.destroyed).toBe(false);

		await Promise.all([showcase.close(), showcase.close()]);
	} finally {
		keepAliveSocket.destroy();
		await showcase.close();
	}

	for (const url of allUrls) {
		await expect(fetch(url)).rejects.toThrow();
	}

	await expect(startShowcaseServer({ host: '0.0.0.0' })).rejects.toThrow(RangeError);
});
