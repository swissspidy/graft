import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import { startPageBridgeServer } from '../fixtures/page-bridge/server.ts';
import { expect, test } from './fixtures.ts';

/**
 * End-to-end tests in real Chromium (unpacked MV3 extension) for ADR 0026:
 * - Static `bridge-main.js` artifact contains zero `eval(` / `new Function(`.
 * - FocusNote Demo 3 pre-approval isolation (`navigator.graft === undefined`),
 *   lazy SRI-pinned discovery, local sandbox verification, non-previewable
 *   approval on `options.html`, never mounted in side panel.
 * - Direct `navigator.graft.connect('focusNote')` BEFORE `list()` on fresh load
 *   under strict CSP (`script-src 'self'`).
 * - Quantized `presence` with multi-tab URL redaction (zero raw URLs / query tokens).
 * - User-activated `classifyNote` and `summarizeNote` over loopback mock AI server,
 *   unactivated passive refusal (`graft_user_activation_required`, 0 AI calls),
 *   `<untrusted_text_...>` prompt wrapping, and zero API key / grant leaks.
 * - Bypass Lab (Cooldown spam, Raw URL probe, Prototype-key probe), nested same-origin
 *   `<iframe>` blocking (`frameId !== 0`), and live revocation + live Safe Mode
 *   against already-held `MessagePort` handles.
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
			const joined = (parsed.messages ?? []).map((m) => m.content).join('\n');
			const isClassify = /labels|classify/i.test(joined) && !/bullets/i.test(joined);
			const content = isClassify
				? JSON.stringify({ label: 'action', reason: 'Contains a concrete roadmap follow-up by Friday.' })
				: JSON.stringify({
						summary: 'Send Q3 roadmap draft to Maya and schedule architecture review.',
						bullets: ['Send Q3 roadmap draft to Maya', 'Schedule platform architecture review'],
					});
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(
				JSON.stringify({
					model: parsed.model ?? 'mock-gpt',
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

test('static bridge-main.js and manifest invariants have zero generated JS and minimal permissions', async () => {
	const chromeDist = fileURLToPath(new URL('../adapter/dist/extension/', import.meta.url));
	const bridgeMain = await readFile(`${chromeDist}bridge-main.js`, 'utf8');
	expect(bridgeMain.length).toBeGreaterThan(200);
	expect(bridgeMain).not.toMatch(/\beval\s*\(/);
	expect(bridgeMain).not.toMatch(/\bnew Function\s*\(/);

	const manifest = JSON.parse(await readFile(`${chromeDist}manifest.json`, 'utf8')) as Record<string, unknown>;
	expect(manifest.externally_connectable).toBeUndefined();
	expect(manifest.web_accessible_resources).toBeUndefined();
	expect(JSON.stringify(manifest)).not.toContain('<all_urls>');
});

test('FocusNote Demo 3: lazy discovery, direct connect() before list(), quantized presence redaction, user-activated AI, Bypass Lab, iframe isolation, live revocation & Safe Mode', async ({
	context,
	extensionId,
	worker,
}) => {
	const server = await startPageBridgeServer();
	const mockAi = await startMockAiServer();
	const secretApiKey = 'sk-graft-bridge-secret-key-987654';
	try {
		// 1. Pre-approval isolation: navigator.graft is undefined, strict CSP present, zero /graft/* fetches
		const homeResponsePromise = context.waitForEvent('response', (r) => r.url() === `${server.url}/`);
		const page = await openTab(context, `${server.url}/`);
		const homeResponse = await homeResponsePromise;
		expect(homeResponse.headers()['content-security-policy']).toContain("script-src 'self'");
		expect(await page.evaluate(() => typeof (navigator as Navigator & { graft?: unknown }).graft)).toBe('undefined');
		expect(server.log().some((line) => line.includes('/graft/'))).toBe(false);

		// Strict-mode uniqueness checks: each of the 6 FocusNote action button regexes
		// and the output union selector must resolve to strictly 1 element.
		for (const pattern of [
			/Presence|Status|Refresh/i,
			/Classify/i,
			/Summarize/i,
			/Cooldown spam|Rapid spam|Spam/i,
			/Raw URL|Probe/i,
			/Replay|Post-revocation/i,
		]) {
			await expect(page.getByRole('button', { name: pattern })).toHaveCount(1);
		}
		await expect(
			page.locator('output, pre, [data-result], [role="status"], #presence-output, #bypass-output, #output, #result'),
		).toHaveCount(1);

		// 2. Open side panel on FocusNote tab -> lazy discovery, still zero /graft/* fetches until Verify & add
		const tabId = await tabIdFor(worker, `${server.url}/`);
		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${tabId}`);
		await expect(panel.locator('#offers .offer-card')).toHaveCount(2);
		expect(server.log().some((line) => line.includes('/graft/'))).toBe(false);

		// Verify & add pre-built FocusNote bundle
		await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
		await expect(panel.locator('#offers')).toContainText(/added|pending|review/i);
		// page-bridge customizations NEVER mount in the side panel
		await expect(panel.locator('#panel graft-customization')).toHaveCount(0);

		// 3. Review on options.html (no Preview button), configure mock AI provider, and Approve
		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		const id = `site:${server.origin}#focus-note`;
		const card = options.locator(`section[data-id="${id}"]`);
		await expect(card).toBeVisible();
		await expect(card.getByRole('button', { name: 'Preview' })).toHaveCount(0);
		await expect(card).toContainText('focusNote');

		// Configure loopback mock AI provider via SW handler (same as capabilities-ai.spec.ts)
		await worker.evaluate(
			async ({ extId, baseUrl, apiKey }) => {
				const graft = (globalThis as unknown as { graft: { handle(m: unknown, s: unknown): Promise<{ ok: boolean; error?: string }> } }).graft;
				const res = await graft.handle(
					{
						type: 'save-authoring-config',
						config: { provider: 'openai', model: 'mock-gpt', apiKey, baseUrl },
					},
					{ id: extId, url: `chrome-extension://${extId}/options.html` },
				);
				if (!res.ok) {
					throw new Error(res.error ?? 'save-authoring-config failed');
				}
			},
			{ extId: extensionId, baseUrl: mockAi.url, apiKey: secretApiKey },
		);

		await card.getByRole('button', { name: 'Approve' }).click();
		await expect(card.getByRole('button', { name: 'Revoke' })).toBeVisible();

		// Confirm dynamic bridge scripts registered in MAIN + ISOLATED worlds
		const registered = await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts());
		expect(registered.some((s) => s.id.startsWith('graft-bridge-main-') && s.world === 'MAIN')).toBe(true);
		expect(registered.some((s) => s.id.startsWith('graft-bridge-iso-') && s.world === 'ISOLATED')).toBe(true);

		// 4. Reload FocusNote & call navigator.graft.connect('focusNote') DIRECTLY before list()!
		await page.reload();
		const directConnect = await page.evaluate(async () => {
			const g = (navigator as Navigator & { graft: { connect(ns: string): Promise<{ namespace: string; methods: string[]; close(): void }>; list(): Promise<unknown[]> } }).graft;
			const handle = await g.connect('focusNote');
			const info = { namespace: handle.namespace, methods: [...handle.methods] };
			handle.close();
			const listed = await g.list();
			return { info, listed };
		});
		expect(directConnect.info.namespace).toBe('focusNote');
		expect(directConnect.info.methods).toEqual(expect.arrayContaining(['presence', 'classifyNote', 'summarizeNote']));
		const listedJson = JSON.stringify(directConnect.listed);
		expect(listedJson).toContain('focusNote');
		expect(listedJson).not.toContain(secretApiKey);
		expect(listedJson).not.toContain('"grant":');

		// 5. Passive / unactivated classifyNote on a fresh page load (zero clicks, even with MAIN-world navigator.userActivation spoofed)
		// MUST be refused with NotAllowedError / graft_user_activation_required and 0 AI requests.
		// Observe passively via console event first because Playwright locator/evaluate calls inject CDP userGesture: true.
		const passivePage = await context.newPage();
		const passiveConsole = passivePage.waitForEvent('console', (msg) => msg.text().startsWith('PASSIVE_PROBE:'));
		await passivePage.goto(`${server.url}/?passiveProbe=1`);
		const passiveMsg = await passiveConsole;
		const passiveResult = JSON.parse(passiveMsg.text().slice('PASSIVE_PROBE:'.length)) as { ok: boolean; name?: string; code?: string };
		expect(passiveResult.ok).toBe(false);
		expect(passiveResult.name).toBe('NotAllowedError');
		expect(passiveResult.code).toBe('graft_user_activation_required');
		expect(mockAi.requests).toHaveLength(0);
		await expect(passivePage.locator('#passive-probe-output')).toContainText('"code": "graft_user_activation_required"');
		await passivePage.close();

		// 6. Open a second FocusNote tab with a secret query token -> Refresh presence must NOT leak raw URLs or tokens
		const secretTab = await openTab(context, `${server.url}/secret-tab?token=secret-query-999`);
		await page.bringToFront();
		await page.getByRole('button', { name: 'Refresh presence' }).click();
		await expect(page.locator('#presence-panel')).toContainText('"tabBucket": "1-3"');
		await expect(page.locator('#presence-panel')).toContainText('"openTabCount": 2');
		const presenceText = (await page.locator('#presence-panel').textContent()) ?? '';
		expect(presenceText).not.toContain('secret-query-999');
		expect(presenceText).not.toContain('http://127.0.0.1');
		expect(presenceText).not.toContain('"url"');
		await secretTab.close();

		// 7. User-activated Classify note & Summarize note via real Chromium clicks
		await page.getByRole('button', { name: 'Classify note' }).click();
		await expect(page.locator('#note-panel')).toContainText('"label": "action"');
		expect(mockAi.requests).toHaveLength(1);
		const promptText = (mockAi.requests[0]!.body.messages ?? []).map((m) => m.content).join('\n');
		expect(promptText).toMatch(/<untrusted_text_[0-9a-f]{16}>/);
		const noteOutput = (await page.locator('#note-panel').textContent()) ?? '';
		expect(noteOutput).not.toContain(secretApiKey);

		// Reset guard state in SW so Summarize note runs immediately without waiting 1500ms
		await worker.evaluate(() =>
			(globalThis as unknown as { graft: { guardTracker: { reset(): Promise<void> } } }).graft.guardTracker.reset(),
		);
		await page.getByRole('button', { name: 'Summarize note' }).click();
		await expect(page.locator('#note-panel')).toContainText('"summary"');
		await expect(page.locator('#note-panel')).toContainText('"bullets"');
		expect(mockAi.requests).toHaveLength(2);

		// 8. Bypass Lab: Cooldown spam, Raw URL probe, Prototype-key check
		await page.getByRole('button', { name: 'Cooldown spam' }).click();
		await expect(page.locator('#bypass-panel')).toContainText('graft_cooldown');

		await page.getByRole('button', { name: 'Raw URL probe' }).click();
		await expect(page.locator('#bypass-panel')).toContainText('"rawUrlFound": false');
		await expect(page.locator('#bypass-panel')).toContainText('graft_invalid_input');

		const aiCountBeforeProto = mockAi.requests.length;
		await page.getByRole('button', { name: 'Prototype-key check' }).click();
		await expect(page.locator('#bypass-panel')).toContainText('graft_invalid_input');
		expect(mockAi.requests).toHaveLength(aiCountBeforeProto);

		// 9. Nested same-origin <iframe> blocking (allFrames: false + event.source !== window + frameId !== 0)
		const iframeProbe = await page.evaluate(
			() =>
				new Promise<{ hasGraft: boolean; status: string; reply: { code?: string; name?: string } | null }>((resolve) => {
					const onMsg = (ev: MessageEvent) => {
						const d = ev.data as { __focusNoteIframeProbe?: boolean; hasGraft?: boolean; status?: string; reply?: { code?: string; name?: string } | null } | null;
						if (d && d.__focusNoteIframeProbe) {
							window.removeEventListener('message', onMsg);
							resolve({ hasGraft: Boolean(d.hasGraft), status: String(d.status), reply: d.reply ?? null });
						}
					};
					window.addEventListener('message', onMsg);
					const iframe = document.createElement('iframe');
					iframe.src = '/iframe-probe';
					document.body.append(iframe);
				}),
		);
		expect(iframeProbe.hasGraft).toBe(false);
		expect(iframeProbe.reply?.code).toBe('graft_not_allowed');
		expect(iframeProbe.reply?.name).toBe('NotAllowedError');

		// 10. Live revocation against HELD handle (`heldHandle` already connected in FocusNote!)
		await options.bringToFront();
		await card.getByRole('button', { name: 'Revoke' }).click();
		await expect(card.getByRole('button', { name: 'Approve' })).toBeVisible();

		await page.bringToFront();
		await page.getByRole('button', { name: 'Replay after revocation' }).click();
		await expect(page.locator('#bypass-panel')).toContainText('"name": "NotAllowedError"');

		// Re-approve -> reload -> capture held handle -> turn on Safe Mode -> held handle rejects with NotAllowedError!
		await options.bringToFront();
		await card.getByRole('button', { name: 'Approve' }).click();
		await expect(card.getByRole('button', { name: 'Revoke' })).toBeVisible();

		await page.bringToFront();
		await page.reload();
		await worker.evaluate(() =>
			(globalThis as unknown as { graft: { guardTracker: { reset(): Promise<void> } } }).graft.guardTracker.reset(),
		);
		await page.getByRole('button', { name: 'Refresh presence' }).click();
		await expect(page.locator('#presence-panel')).toContainText('"tabBucket": "1-3"');

		await options.bringToFront();
		await options.getByRole('button', { name: 'Turn on safe mode' }).click();
		await expect(options.getByRole('button', { name: 'Turn off safe mode' })).toBeVisible();

		await page.bringToFront();
		await page.getByRole('button', { name: 'Replay after revocation' }).click();
		await expect(page.locator('#bypass-panel')).toContainText('"name": "NotAllowedError"');
	} finally {
		await mockAi.close();
		await server.close();
	}
});
