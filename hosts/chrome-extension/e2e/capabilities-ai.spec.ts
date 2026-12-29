import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type BrowserContext, type Page, type Worker } from '@playwright/test';
import { startSiteOffers } from '../fixtures/site-offers/server.ts';
import { expect, test } from './fixtures.ts';

/**
 * End-to-end tests in real Chromium (unpacked MV3 extension) for ADR 0023:
 * - Demo 1 (`reading-digest` offered on Fieldnotes `/digest`): lazy discovery,
 *   local bundle verification, read-only preview blocking `page.context` and
 *   `ai.summarize`, user-activated active-page summarization with randomized
 *   `<untrusted_text_...>` delimiters (never leaking `<input type="password">`),
 *   1500ms cooldown refusal, and undoable reading-list save when granted.
 * - Live MV3 manifest & optional_permissions invariants.
 */

interface MockAiRequest {
	path: string;
	auth: string | undefined;
	body: {
		model?: string;
		messages?: Array<{ role: string; content: string }>;
	};
}

interface MockAiServer {
	url: string;
	requests: MockAiRequest[];
	close(): Promise<void>;
}

async function startMockAiServer(): Promise<MockAiServer> {
	const requests: MockAiRequest[] = [];
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			const pathname = (req.url ?? '/').split('?')[0] ?? '/';
			if (req.method === 'GET' && pathname.endsWith('/models')) {
				res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify({ data: [{ id: 'mock-gpt' }] }));
				return;
			}
			const raw = Buffer.concat(chunks).toString('utf8');
			let parsed: MockAiRequest['body'] = {};
			try {
				parsed = JSON.parse(raw) as MockAiRequest['body'];
			} catch {
				// Ignore malformed body.
			}
			requests.push({
				path: req.url ?? '/',
				auth: req.headers.authorization,
				body: parsed,
			});
			const content = JSON.stringify({
				summary: 'Graft runs declarative customizations behind guarded browser capabilities.',
				bullets: [
					'Zero generated JavaScript',
					'User-activated bounded AI summarization',
				],
			});
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(
				JSON.stringify({
					model: parsed.model ?? 'mock-model',
					choices: [{ finish_reason: 'stop', message: { content } }],
				}),
			);
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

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

test('Demo 1 (Reading digest): discovers /digest lazily, blocks AI/page.context in preview, enforces userActivation and cooldown, and summarizes real page context without leaking password inputs', async ({
	context,
	extensionId,
	worker,
}) => {
	const site = await startSiteOffers({ name: 'Fieldnotes' });
	const mockAi = await startMockAiServer();
	try {
		// 1. Live manifest invariants in Chromium: minimal install permissions + optional_permissions.
		const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
		expect(manifest.permissions).toEqual(['activeTab', 'alarms', 'bookmarks', 'offscreen', 'scripting', 'sidePanel', 'storage', 'tabGroups', 'tabs']);
		expect(manifest.optional_permissions).toEqual(['history', 'idle', 'nativeMessaging', 'notifications', 'readingList']);
		expect(manifest).not.toHaveProperty('externally_connectable');
		expect(manifest).not.toHaveProperty('web_accessible_resources');
		expect(JSON.stringify(manifest)).not.toContain('<all_urls>');

		// 2. Open Fieldnotes /digest page and discover lazily in side panel.
		const digestPage = await openTab(context, `${site.url}/digest`);
		const digestTabId = await tabIdFor(worker, digestPage.url());
		site.clearLog();

		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${digestTabId}`);
		const offers = panel.locator('#offers');
		await expect(offers.getByRole('heading', { name: `Offered by ${site.origin}` })).toBeVisible();
		expect(site.log().filter((entry) => entry.includes('/graft/'))).toEqual([]);
		expect(mockAi.requests).toHaveLength(0);

		const bundleCard = offers.locator('.offer-card[data-kind="bundle"]');
		await expect(bundleCard).toContainText('Reading digest (pre-built)');
		await bundleCard.getByRole('button', { name: 'Verify & add' }).click();
		await expect(bundleCard.getByText('Waiting for approval')).toBeVisible();
		expect(site.log()).toContain('GET /graft/reading-digest.bundle.json');

		const id = `site:${site.origin}#reading-digest`;
		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		const section = options.locator(`section[data-id="${id}"]`);
		await expect(section.getByRole('heading', { name: 'Reading digest' })).toBeVisible();

		// 3. Preview mode shows the page title, strips Summarize/Save buttons, and never invokes page.context or AI.
		await section.getByRole('button', { name: 'Preview' }).click();
		const panelBox = panel.locator(`graft-customization[data-graft="${id}"]`);
		await expect(panelBox.getByText('Fieldnotes — Adaptive Reading Digest')).toBeVisible();
		await expect(panelBox.getByRole('button', { name: 'Summarize page' })).toHaveCount(0);
		await expect(panelBox.getByRole('button', { name: 'Save to reading list' })).toHaveCount(0);
		expect(mockAi.requests).toHaveLength(0);

		// 4. Approve Reading digest on options.html.
		// Stub permissions.request on options.html to resolve false in headless Chromium so a native
		// OS prompt cannot hang headless execution, then verify optional-permission gating and live flow.
		await options.evaluate(() => {
			const perms = (globalThis as unknown as { browser?: typeof chrome; chrome?: typeof chrome }).browser?.permissions ?? chrome.permissions;
			if (perms) {
				Object.defineProperty(perms, 'request', { value: async () => false, configurable: true });
			}
		});
		await section.getByRole('button', { name: 'Approve' }).click();
		await expect(section.getByText(`Approved: shown in the side panel for ${site.origin}.`)).toBeVisible();
		await expect(section.getByRole('button', { name: 'Grant browser permissions' })).toBeVisible();

		// 5. Missing optional permission (readingList) fails cleanly with host_permission_missing without burning cooldown.
		await expect(panelBox.getByRole('button', { name: 'Save to reading list' })).toBeVisible();
		await panelBox.getByRole('button', { name: 'Save to reading list' }).click();
		await expect(panelBox.getByText(/Grant the "readingList" browser permission/i)).toBeVisible();

		// 6. Grant optional permissions in the worker's test environment (simulating user clicking Allow on Chrome's prompt)
		// while keeping real chrome.scripting.executeScript + real fetch to mockAi + real guardTracker!
		await worker.evaluate(() => {
			const granted = new Set(['idle', 'readingList', 'notifications', 'history']);
			const readingListItems: Array<{ title: string; url: string; hasBeenRead: boolean }> = [];
			const perms = (globalThis as unknown as { browser?: typeof chrome }).browser?.permissions ?? chrome.permissions;
			if (perms) {
				Object.defineProperty(perms, 'contains', {
					value: async (query: { permissions?: string[] }) => (query.permissions ?? []).every((p) => granted.has(p)),
					configurable: true,
				});
			}
			const b = (globalThis as unknown as { browser?: Record<string, unknown> }).browser ?? (chrome as unknown as Record<string, unknown>);
			Object.defineProperty(b, 'idle', {
				value: { queryState: async () => 'active' },
				configurable: true,
			});
			Object.defineProperty(b, 'readingList', {
				value: {
					query: async (q?: { url?: string; hasBeenRead?: boolean }) =>
						readingListItems.filter((item) => (!q?.url || item.url === q.url) && (q?.hasBeenRead === undefined || item.hasBeenRead === q.hasBeenRead)),
					addEntry: async (entry: { title: string; url: string; hasBeenRead?: boolean }) => {
						readingListItems.push({ title: entry.title, url: entry.url, hasBeenRead: Boolean(entry.hasBeenRead) });
					},
					updateEntry: async (entry: { title?: string; url: string; hasBeenRead?: boolean }) => {
						const found = readingListItems.find((i) => i.url === entry.url);
						if (found) {
							if (entry.title !== undefined) found.title = entry.title;
							if (entry.hasBeenRead !== undefined) found.hasBeenRead = entry.hasBeenRead;
						}
					},
					removeEntry: async (q: { url: string }) => {
						const idx = readingListItems.findIndex((i) => i.url === q.url);
						if (idx >= 0) readingListItems.splice(idx, 1);
					},
				},
				configurable: true,
			});
			(globalThis as unknown as { __testReadingList?: typeof readingListItems }).__testReadingList = readingListItems;
		});

		// 7. Clicking Summarize page BEFORE configuring an AI API key refuses with graft_ai_not_configured
		// and does NOT burn cooldown or call the mock AI server.
		await panelBox.getByRole('button', { name: 'Summarize page' }).click();
		await expect(panelBox.getByText(/Configure an AI provider API key/i)).toBeVisible();
		expect(mockAi.requests).toHaveLength(0);

		// 8. Configure the mock AI provider via options.html (using loopback baseUrl) and verify userActivation refusal.
		const details = options.locator('details', { hasText: 'AI provider' });
		await details.locator('summary').click();
		await options.locator('#authoring-provider').selectOption('openai');
		await options.locator('#authoring-model').fill('mock-gpt');
		await options.locator('#authoring-key').fill('mock-secret-api-key');
		await options.locator('#authoring-base-url').fill(mockAi.url);
		await details.getByRole('button', { name: 'Save provider' }).click();
		await expect(options.getByText(/Saved openai provider settings/i)).toBeVisible();

		// Non-activated panel-act must be refused with graft_user_activation_required before calling page.context or AI.
		const unactivatedReply = await worker.evaluate(
			async ({ extId, custId, tabId }) => {
				const graft = (globalThis as unknown as { graft: { handle: (m: unknown, s: unknown) => Promise<unknown> } }).graft;
				const sender = { id: extId, url: `chrome-extension://${extId}/sidepanel.html` };
				const rendered = (await graft.handle({ type: 'panel-render', id: custId, tabId, state: {} }, sender)) as {
					ok: boolean;
					value?: { view: unknown[] };
				};
				const findKey = (nodes: unknown[]): string | undefined => {
					for (const n of nodes) {
						const rec = n as { type?: string; button?: { key: string; label: string }; children?: unknown[] };
						if (rec.type === 'button' && rec.button?.label === 'Summarize page') return rec.button.key;
						if (rec.type === 'group' && Array.isArray(rec.children)) {
							const found = findKey(rec.children);
							if (found) return found;
						}
					}
					return undefined;
				};
				const key = findKey(rendered.value?.view ?? []);
				return graft.handle({ type: 'panel-act', id: custId, key, tabId, state: {}, userActivated: false }, sender);
			},
			{ extId: extensionId, custId: id, tabId: digestTabId },
		);
		expect(unactivatedReply).toMatchObject({
			ok: true,
			value: { notice: { tone: 'error', text: expect.stringMatching(/direct user click or gesture/i) } },
		});
		expect(mockAi.requests).toHaveLength(0);

		// 9. Reset cooldown after step 7's page.context + idle.state succeeded (before ai.summarize failed preflight),
		// and freeze the service-worker clock around the two Summarize clicks so slow CI cannot outrun the 1500ms cooldown.
		await worker.evaluate(() => {
			const g = globalThis as unknown as {
				graft: { guardTracker: { reset: () => void } };
				__origDateNow?: () => number;
			};
			g.graft.guardTracker.reset();
			if (!g.__origDateNow) {
				g.__origDateNow = Date.now;
			}
			const fixedNow = g.__origDateNow.call(Date);
			Date.now = () => fixedNow;
		});
		try {
			await panelBox.getByRole('button', { name: 'Summarize page' }).click();
			await expect(panelBox.getByText('Graft runs declarative customizations behind guarded browser capabilities.')).toBeVisible();
			await expect(panelBox.getByText('Zero generated JavaScript')).toBeVisible();
			await expect(panelBox.getByText('Presence: active')).toBeVisible();

			expect(mockAi.requests).toHaveLength(1);
			const req = mockAi.requests[0]!;
			expect(req.path).toBe('/v1/chat/completions');
			expect(req.auth).toBe('Bearer mock-secret-api-key');
			const userPrompt = req.body.messages?.find((m) => m.role === 'user')?.content ?? '';
			expect(userPrompt).toMatch(/<untrusted_text_[0-9a-f]{16}>/);
			expect(userPrompt).toContain('guarded browser capabilities');
			// Password input on /digest must NEVER be read by page.context or sent to AI.
			expect(userPrompt).not.toContain('never-read-this-secret');

			// 10. Second click within 1500ms cooldown (deterministic at +500ms) is refused without making a second AI request.
			await worker.evaluate(() => {
				const current = Date.now();
				Date.now = () => current + 500;
			});
			await panelBox.getByRole('button', { name: 'Summarize page' }).click();
			await expect(panelBox.getByText(/Wait 1000 ms before calling this capability again/i)).toBeVisible();
			expect(mockAi.requests).toHaveLength(1);
		} finally {
			await worker
				.evaluate(() => {
					const g = globalThis as unknown as { __origDateNow?: () => number };
					if (g.__origDateNow) {
						Date.now = g.__origDateNow;
						delete g.__origDateNow;
					}
				})
				.catch(() => {});
		}

		// 11. Save to reading list succeeds and can be undone from options.html Activity log!
		await panelBox.getByRole('button', { name: 'Save to reading list' }).click();
		await expect(panelBox.getByText('Saved to reading list.')).toBeVisible();
		const rlAfterAdd = await worker.evaluate(
			() => (globalThis as unknown as { __testReadingList?: Array<{ title: string; url: string }> }).__testReadingList ?? [],
		);
		expect(rlAfterAdd.map((i) => i.title)).toEqual(['Fieldnotes — Adaptive Reading Digest']);

		await options.reload();
		const activityEntry = options.locator('#activity li', { hasText: /Adds a page to your reading list/i }).first();
		await expect(activityEntry).toBeVisible();
		await activityEntry.getByRole('button', { name: 'Undo' }).click();
		await expect(activityEntry.getByText(/Undone/i)).toBeVisible();
		const rlAfterUndo = await worker.evaluate(
			() => (globalThis as unknown as { __testReadingList?: Array<{ title: string; url: string }> }).__testReadingList ?? [],
		);
		expect(rlAfterUndo).toEqual([]);
	} finally {
		await Promise.all([site.close(), mockAi.close()]);
	}
});

test('enforces daily per-origin AI quota (graft_ai_budget_exceeded) in chrome.storage.local and cleans up customizationState on remove', async ({
	context,
	extensionId,
	worker,
}) => {
	const site = await startSiteOffers({ name: 'Fieldnotes' });
	const mockAi = await startMockAiServer();
	try {
		const digestPage = await openTab(context, `${site.url}/digest`);
		const digestTabId = await tabIdFor(worker, digestPage.url());
		const id = `site:${site.origin}#reading-digest`;

		// Install & approve Reading digest via service worker + configure mock AI provider + stub idle.
		await worker.evaluate(
			async ({ extId, tabId, url, integrity, custId, mockUrl, origin }) => {
				const g = (globalThis as unknown as { graft: { handle: (m: unknown, s: unknown) => Promise<{ ok: boolean; value?: unknown }> } }).graft;
				const panelSender = { id: extId, url: `chrome-extension://${extId}/sidepanel.html` };
				const optSender = { id: extId, url: `chrome-extension://${extId}/options.html` };
				await g.handle({ type: 'panel-offer-add', tabId, kind: 'bundle', url, integrity }, panelSender);
				const list = (await g.handle({ type: 'list' }, optSender)).value as Array<{ id: string; specHash: string; buildHash?: string }>;
				const item = list.find((x) => x.id === custId)!;
				await g.handle({ type: 'approve', id: custId, specHash: item.specHash, buildHash: item.buildHash }, optSender);
				await g.handle(
					{
						type: 'save-authoring-config',
						config: { provider: 'openai', model: 'mock-gpt', apiKey: 'mock-secret-key', baseUrl: mockUrl },
					},
					optSender,
				);
				// Seed daily AI usage to 20 (at the per-origin limit for today) and seed customizationState for cleanup check.
				const today = new Date().toISOString().slice(0, 10);
				await chrome.storage.local.set({
					aiCapabilityUsage: { date: today, global: 20, byOrigin: { [origin]: 20 } },
					customizationState: { [custId]: { note: 'keep isolated' }, other: { note: 'untouched' } },
				});
				const perms = (globalThis as unknown as { browser?: typeof chrome }).browser?.permissions ?? chrome.permissions;
				if (perms) {
					Object.defineProperty(perms, 'contains', { value: async () => true, configurable: true });
				}
				const b = (globalThis as unknown as { browser?: Record<string, unknown> }).browser ?? (chrome as unknown as Record<string, unknown>);
				Object.defineProperty(b, 'idle', { value: { queryState: async () => 'active' }, configurable: true });
			},
			{
				extId: extensionId,
				tabId: digestTabId,
				url: `${site.url}/graft/reading-digest.bundle.json`,
				integrity: site.digestBundleIntegrity,
				custId: id,
				mockUrl: mockAi.url,
				origin: site.origin,
			},
		);

		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${digestTabId}`);
		const panelBox = panel.locator(`graft-customization[data-graft="${id}"]`);
		await panelBox.getByRole('button', { name: 'Summarize page' }).click();
		await expect(panelBox.getByText(/Daily AI capability budget.*exceeded/i)).toBeVisible();
		expect(mockAi.requests).toHaveLength(0);

		// Removing the customization clears its isolated customizationState entry while leaving other customizations untouched.
		await worker.evaluate(
			async ({ extId, custId }) => {
				const g = (globalThis as unknown as { graft: { handle: (m: unknown, s: unknown) => Promise<unknown> } }).graft;
				const optSender = { id: extId, url: `chrome-extension://${extId}/options.html` };
				await g.handle({ type: 'remove', id: custId }, optSender);
			},
			{ extId: extensionId, custId: id },
		);
		const remainingKv = await worker.evaluate(async () => (await chrome.storage.local.get('customizationState')).customizationState);
		expect(remainingKv).toEqual({ other: { note: 'untouched' } });
	} finally {
		await Promise.all([site.close(), mockAi.close()]);
	}
});
