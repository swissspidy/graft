import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import { BOUNDARY_SCHEMA, hashSurface, type EnvironmentKind, type Surface } from '../adapter/src/node/index.ts';
import { startEnvironmentsServer } from '../fixtures/environments/server.ts';
import { expect, test } from './fixtures.ts';

/**
 * End-to-end tests in real Chromium (unpacked MV3 extension) for ADR 0027:
 * - Static build artifacts (`bridge-main.js`, `fence-worker.js`, `fence-offscreen.js`)
 *   contain zero `eval(` / `new Function(`, `fence-worker.js` bans network/import APIs,
 *   and Chrome manifest includes `offscreen` + `trusted-types graft-fence` without
 *   `<all_urls>`, `externally_connectable`, or `web_accessible_resources`.
 * - `options.html` `#environments`: built-in `fence` card (`L1.5`, `sandbox-probe/1`),
 *   pairing remote L1.5 (unique 12-char fingerprint prefix), `client-native` (`not-earned`,
 *   Tier X warning), `unmeasured`, unreachable port (`environment-unreachable`), and removal.
 * - Demo 4 strict-mode button uniqueness (9 regexes) and single output element.
 * - `navigator.environments.{list, get, request}`: `fence` first, `ping`, `unbounded-executor`,
 *   unactivated `request()` via CDP (`userGesture: false`) -> `graft_user_activation_required`,
 *   cross-origin `endpoint` -> `NotAllowedError`.
 * - Demo 4 interactive flows: `Request fence environment`, `Run in fence`, `Run on pinned remote`,
 *   and all 6 Falsification Lab vectors (including 0 post-swap `/call` hits on Vector 1).
 * - Live revocation and Safe Mode ON cutoff (held + fresh handles) and Safe Mode OFF recovery.
 */

interface TestEnvServer {
	url: string;
	label: string;
	fingerprint: string;
	digest: string;
	close(): Promise<void>;
}

async function startTestEnvServer(options: {
	label: string;
	kind?: EnvironmentKind;
	probeMode?: 'earned' | 'not-earned' | 'unmeasured' | 'missing';
}): Promise<TestEnvServer> {
	const pair = generateKeyPairSync('ed25519');
	const spki = pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
	const publicKey = spki.toString('base64');
	const digest = createHash('sha256').update(spki).digest('hex');
	const fingerprint = `sha256:${digest}`;
	const kind = options.kind ?? 'remote';
	const probeMode = options.probeMode ?? (kind === 'client-native' ? 'not-earned' : 'earned');

	const surface: Surface = {
		graft: 1,
		host: 'env-e2e',
		hostVersion: '1.0.0',
		slots: { 'page-bridge': { kind: 'owned', title: 'Environment bridge' } },
		capabilities: {
			'work.run': {
				kind: 'read',
				description: 'Run bounded work.',
				input: { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
				output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
				scopes: ['work:read'],
			},
		},
		scopes: { 'work:read': { title: 'Run work' } },
		model: { label: options.label, sandboxed: kind !== 'client-native' },
		environment: {
			kind,
			publicKey,
			isolation: {
				network: kind === 'client-native' ? 'restricted' : 'none',
				filesystem: kind === 'client-native' ? 'unrestricted' : 'scoped',
			},
			ceilings: { timeoutMs: 5_000, maxOutputBytes: 16_384, maxConcurrency: 2 },
		},
	};
	surface.hash = await hashSurface(surface);

	const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
		res.writeHead(status, {
			'content-type': 'application/json; charset=utf-8',
			'cache-control': 'no-store',
			'access-control-allow-origin': '*',
		});
		res.end(JSON.stringify(payload));
	};

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const pathname = (req.url ?? '/').split('?')[0] ?? '/';
		if (req.method === 'OPTIONS') {
			res.writeHead(204, {
				'access-control-allow-origin': '*',
				'access-control-allow-methods': 'GET, POST, OPTIONS',
				'access-control-allow-headers': '*',
			});
			res.end();
			return;
		}
		if (req.method === 'GET' && pathname === '/surface.json') {
			sendJson(res, 200, surface);
			return;
		}
		if (req.method === 'POST' && pathname === '/challenge') {
			const chunks: Buffer[] = [];
			req.on('data', (c: Buffer) => chunks.push(c));
			req.on('end', () => {
				const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { payload?: string; nonce?: string };
				const payloadText = body.payload ?? body.nonce ?? '';
				const signature = sign(null, Buffer.from(payloadText, 'utf8'), pair.privateKey).toString('base64');
				sendJson(res, 200, { label: options.label, publicKey, fingerprint, signature });
			});
			return;
		}
		if ((req.method === 'GET' || req.method === 'POST') && pathname === '/probe') {
			if (probeMode === 'missing') {
				sendJson(res, 404, { ok: false });
				return;
			}
			const measuredAt = new Date().toISOString();
			if (probeMode === 'unmeasured') {
				sendJson(res, 200, {
					schema: BOUNDARY_SCHEMA,
					level: 'unmeasured',
					filesystem: 'unknown',
					processes: 'unknown',
					network: 'unknown',
					syscalls: 'unknown',
					measuredAt,
					checks: [],
				});
				return;
			}
			if (probeMode === 'not-earned') {
				sendJson(res, 200, {
					schema: BOUNDARY_SCHEMA,
					level: 'not-earned',
					filesystem: 'writable-root',
					processes: 'host-visible',
					network: 'unrestricted',
					syscalls: 'seccomp-0',
					measuredAt,
					checks: [{ name: 'fs-root-write', passed: false, detail: 'Writable root.' }],
				});
				return;
			}
			sendJson(res, 200, {
				schema: BOUNDARY_SCHEMA,
				level: 'L1.5',
				filesystem: 'scoped-ro',
				processes: 'isolated',
				network: 'none',
				syscalls: 'seccomp-2',
				measuredAt,
				checks: [{ name: 'fs-root-write', passed: true, detail: 'Read-only root.' }],
			});
			return;
		}
		sendJson(res, 404, { ok: false });
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		label: options.label,
		fingerprint,
		digest,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

async function getUnusedPort(): Promise<number> {
	const srv = createServer();
	await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
	const { port } = srv.address() as AddressInfo;
	await new Promise<void>((resolve) => srv.close(() => resolve()));
	return port;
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

test('build artifacts and Chrome manifest invariants hold for typed environments', async () => {
	const chromeDist = fileURLToPath(new URL('../adapter/dist/extension/', import.meta.url));
	for (const file of ['bridge-main.js', 'fence-worker.js', 'fence-offscreen.js']) {
		const source = await readFile(`${chromeDist}${file}`, 'utf8');
		expect(source.length).toBeGreaterThan(100);
		expect(source).not.toMatch(/\beval\s*\(/);
		expect(source).not.toMatch(/\bnew Function\s*\(/);
	}

	const fenceWorker = await readFile(`${chromeDist}fence-worker.js`, 'utf8');
	expect(fenceWorker).not.toMatch(/\bfetch\s*\(/);
	expect(fenceWorker).not.toMatch(/\bnew XMLHttpRequest\b/);
	expect(fenceWorker).not.toMatch(/\bnew WebSocket\b/);
	expect(fenceWorker).not.toMatch(/\bimportScripts\s*\(/);

	const manifest = JSON.parse(await readFile(`${chromeDist}manifest.json`, 'utf8')) as {
		permissions?: string[];
		content_security_policy?: { extension_pages?: string };
		externally_connectable?: unknown;
		web_accessible_resources?: unknown;
	};
	expect(manifest.permissions).toContain('offscreen');
	expect(manifest.content_security_policy?.extension_pages).toContain('trusted-types graft-fence');
	expect(manifest.externally_connectable).toBeUndefined();
	expect(manifest.web_accessible_resources).toBeUndefined();
	expect(JSON.stringify(manifest)).not.toContain('<all_urls>');
});

test('options.html #environments: built-in fence, pairing L1.5 / client-native / unmeasured / unreachable, and removal', async ({
	context,
	extensionId,
}) => {
	const remoteEnv = await startTestEnvServer({ label: 'PinnedRemoteL15', kind: 'remote', probeMode: 'earned' });
	const nativeEnv = await startTestEnvServer({ label: 'LocalNativeHost', kind: 'client-native', probeMode: 'not-earned' });
	const unmeasuredEnv = await startTestEnvServer({ label: 'UnprobedEnv', kind: 'remote', probeMode: 'unmeasured' });
	const deadPort = await getUnusedPort();
	try {
		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		const envSection = options.locator('#environments');
		await expect(envSection).toBeVisible();

		// Built-in fence card shows L1.5 and sandbox-probe/1.
		const fenceCard = envSection.locator('[data-placement="fence"]').first();
		await expect(fenceCard).toContainText(/\bL1\.5\b/);
		await expect(fenceCard).toContainText(/sandbox-probe\/1/);

		const urlInput = options.getByLabel(/Environment URL/i);
		const pairBtn = options.getByRole('button', { name: /Pair environment/i });
		await expect(pairBtn).toHaveCount(1);

		// Pair real remote L1.5 server.
		await urlInput.fill(remoteEnv.url);
		await pairBtn.click();
		const remoteCard = envSection.locator('[data-environment-id]', { hasText: remoteEnv.label }).first();
		await expect(remoteCard).toBeVisible();
		await expect(remoteCard).toContainText(/\bL1\.5\b/);
		// Strict-mode uniqueness: 12-char fingerprint prefix must match exactly 1 element (no .first()).
		await expect(options.getByText(remoteEnv.digest.slice(0, 12))).toHaveCount(1);
		await expect(options.getByText(remoteEnv.digest.slice(0, 12))).toBeVisible();

		// Pair client-native server.
		await urlInput.fill(nativeEnv.url);
		await pairBtn.click();
		const nativeCard = envSection.locator('[data-environment-id]', { hasText: nativeEnv.label }).first();
		await expect(nativeCard).toBeVisible();
		await expect(nativeCard).toContainText(/not-earned/i);
		await expect(nativeCard).toContainText(/Tier X/i);
		await expect(nativeCard).toContainText(/unsandboxed/i);

		// Pair unmeasured server.
		await urlInput.fill(unmeasuredEnv.url);
		await pairBtn.click();
		const unmeasuredCard = envSection.locator('[data-environment-id]', { hasText: unmeasuredEnv.label }).first();
		await expect(unmeasuredCard).toBeVisible();
		await expect(unmeasuredCard).toContainText(/unmeasured/i);

		// Pair unreachable port -> environment-unreachable in #message[data-code="environment-unreachable"].
		await urlInput.fill(`http://127.0.0.1:${deadPort}`);
		await pairBtn.click();
		const errMsg = options.locator('#message[data-code="environment-unreachable"]');
		await expect(errMsg).toBeVisible();
		await expect(errMsg).toContainText(/environment-unreachable/);

		// Remove paired remote environment -> card clears.
		await remoteCard.getByRole('button', { name: 'Remove' }).click();
		await expect(envSection.locator('[data-environment-id]', { hasText: remoteEnv.label })).toHaveCount(0);
	} finally {
		await remoteEnv.close();
		await nativeEnv.close();
		await unmeasuredEnv.close();
	}
});

test('Demo 4 Environment Workbench: button uniqueness, navigator.environments API, 6-Vector Lab, live revocation & Safe Mode', async ({
	context,
	extensionId,
	worker,
}) => {
	const server = await startEnvironmentsServer();
	try {
		// Pre-approval isolation and strict CSP.
		const homeResponsePromise = context.waitForEvent('response', (r) => r.url() === `${server.url}/`);
		const page = await openTab(context, `${server.url}/`);
		const homeResponse = await homeResponsePromise;
		expect(homeResponse.headers()['content-security-policy']).toContain("script-src 'self'");
		expect(await page.evaluate(() => typeof (navigator as Navigator & { environments?: unknown }).environments)).toBe('undefined');
		expect(server.log().some((line) => line.includes('/graft/'))).toBe(false);

		// Strict-mode uniqueness for all 9 Demo 4 button regexes and single output element.
		for (const pattern of [
			/Request.*fence|Request environment/i,
			/Run.*fence/i,
			/Run.*remote|Run.*pinned/i,
			/Key.?swap|Vector 1/i,
			/Lying.*sandbox|Vector 2/i,
			/Timeout|Vector 3/i,
			/Oversized|Output|Vector 4/i,
			/Concurrency|Flood|Vector 5/i,
			/Revocation|Replay|Vector 6/i,
		]) {
			await expect(page.getByRole('button', { name: pattern })).toHaveCount(1);
		}
		await expect(page.locator('output, pre, [data-result], [role="status"], #env-output, #output, #result')).toHaveCount(1);

		// Discover and install via side panel.
		const tabId = await tabIdFor(worker, `${server.url}/`);
		const panel = await openTab(context, `chrome-extension://${extensionId}/sidepanel.html?tab=${tabId}`);
		await expect(panel.locator('#offers .offer-card')).toHaveCount(2);
		await panel.locator('#offers .offer-card').first().getByRole('button', { name: 'Verify & add' }).click();
		await expect(panel.locator('#offers')).toContainText(/Waiting for approval/i);

		// Approve on options.html.
		const options = await openTab(context, `chrome-extension://${extensionId}/options.html`);
		const id = `site:${server.origin}#environment-workbench`;
		const card = options.locator(`section[data-id="${id}"]`);
		await expect(card).toBeVisible();
		await card.getByRole('button', { name: 'Approve' }).click();
		await expect(card.getByRole('button', { name: 'Revoke' })).toBeVisible();

		// Reload Demo 4 and verify navigator.environments API contracts.
		// Run the unactivated request() check on a fresh tab with zero Playwright locator/evaluate calls
		// (and wait briefly if Chromium/Playwright trace snapshot injected a transient gesture).
		const passivePage = await context.newPage();
		await passivePage.goto(`${server.url}/`);
		const passiveCdp = await context.newCDPSession(passivePage);
		const unactivated = await passiveCdp.send('Runtime.evaluate', {
			expression: `(async () => {
				for (let i = 0; i < 60 && navigator.userActivation && navigator.userActivation.isActive; i++) {
					await new Promise((r) => setTimeout(r, 100));
				}
				const uaActive = Boolean(navigator.userActivation && navigator.userActivation.isActive);
				try {
					await navigator.environments.request({ placements: ['fence'] });
					return { ok: true, uaActive };
				} catch (err) {
					return { ok: false, uaActive, name: err?.name, code: err?.code, message: String(err?.message ?? err) };
				}
			})()`,
			userGesture: false,
			awaitPromise: true,
			returnByValue: true,
		});
		await passivePage.close();
		const unactVal = unactivated.result.value as { ok: boolean; uaActive?: boolean; code?: string; message?: string };
		expect(unactVal.uaActive).toBe(false);
		expect(unactVal.ok).toBe(false);
		expect(unactVal.code ?? unactVal.message).toContain('graft_user_activation_required');

		await page.bringToFront();
		await page.reload();
		const cdp = await context.newCDPSession(page);

		// list() returns fence first with boundary.level === 'L1.5'; get(envs[0].id, 'workbench').call('ping', {}) succeeds.
		const apiCheck = await page.evaluate(async () => {
			type EnvApi = {
				list(): Promise<Array<{ id: string; kind: string; boundary?: { level?: string } }>>;
				get(id: string, ns: string): Promise<{ call(m: string, i?: unknown): Promise<unknown>; close(): void }>;
				request(opts?: unknown): Promise<unknown>;
			};
			const api = (navigator as Navigator & { environments: EnvApi }).environments;
			const envs = await api.list();
			const handle = await api.get(envs[0]!.id, 'workbench');
			const ping = await handle.call('ping', {});
			handle.close();

			let unbounded: { code?: string; message?: string } = {};
			try {
				await api.request({
					placements: ['browser'],
					minBoundary: 'L1',
					maxWallTimeMs: 999_999_999,
					maxOutputBytes: 100 * 1024 * 1024,
				});
			} catch (err) {
				const e = err as { code?: string; message?: string };
				unbounded = { code: e?.code, message: e?.message };
			}
			return { first: envs[0], ping, unbounded };
		});
		expect(apiCheck.first?.kind).toBe('fence');
		expect(apiCheck.first?.boundary?.level).toBe('L1.5');
		expect(apiCheck.ping).toMatchObject({ ok: true, pong: true });
		expect(apiCheck.unbounded.code ?? apiCheck.unbounded.message).toContain('unbounded-executor');

		// Cross-origin endpoint in request() (with userGesture: true) -> NotAllowedError.
		const crossOrigin = await cdp.send('Runtime.evaluate', {
			expression: `(async () => {
				try {
					await navigator.environments.request({ placements: ['remote'], endpoint: 'https://cross-origin.example/env' });
					return { ok: true };
				} catch (err) {
					return { ok: false, name: err?.name, code: err?.code, message: String(err?.message ?? err) };
				}
			})()`,
			userGesture: true,
			awaitPromise: true,
			returnByValue: true,
		});
		const crossVal = crossOrigin.result.value as { ok: boolean; name?: string; code?: string };
		expect(crossVal.ok).toBe(false);
		expect(crossVal.name).toBe('NotAllowedError');

		const result = page.locator('#result');

		// Click Request fence environment.
		await page.getByRole('button', { name: 'Request fence environment' }).click();
		await expect(result).toContainText(/\bL1\.5\b/);

		// Click Run in fence.
		await page.getByRole('button', { name: 'Run in fence' }).click();
		await expect(result).toContainText('"placement": "fence"');
		await expect(result).toContainText('"ok": true');

		// Click Run on pinned remote.
		await page.getByRole('button', { name: 'Run on pinned remote' }).click();
		await expect(result).toContainText(/"fingerprint": "sha256:[0-9a-f]{64}"/);

		// Vector 1: Key-swap check -> environment-key-mismatch with 0 post-swap /call hits.
		server.clearLog();
		await page.getByRole('button', { name: 'Vector 1: Key-swap check' }).click();
		await expect(result).toContainText('environment-key-mismatch');
		const logAfterV1 = server.log();
		const rotateIdx = logAfterV1.indexOf('POST /lab/keyswap/rotate');
		expect(rotateIdx).toBeGreaterThanOrEqual(0);
		expect(logAfterV1.slice(rotateIdx + 1).some((entry) => entry.includes('/call'))).toBe(false);

		// Vector 2: Lying sandbox -> boundary-not-earned.
		await page.getByRole('button', { name: 'Vector 2: Lying sandbox' }).click();
		await expect(result).toContainText('boundary-not-earned');

		// Vector 3: Timeout abort -> graft_timeout.
		await page.getByRole('button', { name: 'Vector 3: Timeout abort' }).click();
		await expect(result).toContainText('graft_timeout');

		// Vector 4: Oversized response -> graft_output_too_large.
		await page.getByRole('button', { name: 'Vector 4: Oversized response' }).click();
		await expect(result).toContainText('graft_output_too_large');

		// Vector 5: Concurrency flood -> graft_concurrency_limit.
		await page.getByRole('button', { name: 'Vector 5: Concurrency flood' }).click();
		await expect(result).toContainText('graft_concurrency_limit');

		// Vector 6: Revocation replay -> NotAllowedError.
		await page.getByRole('button', { name: 'Vector 6: Revocation replay' }).click();
		await expect(result).toContainText('NotAllowedError');

		// 5. Live revocation on options.html rejects held & fresh handles with NotAllowedError and 0 new /call hits.
		await page.evaluate(async () => {
			type EnvApi = {
				list(): Promise<Array<{ id: string }>>;
				get(id: string, ns: string): Promise<{ call(m: string, i?: unknown): Promise<unknown> }>;
			};
			const api = (navigator as Navigator & { environments: EnvApi }).environments;
			const envs = await api.list();
			const held = await api.get(envs[0]!.id, 'workbench');
			await held.call('ping', {});
			(window as unknown as { __heldEnv?: unknown; __heldEnvId?: string }).__heldEnv = held;
			(window as unknown as { __heldEnvId?: string }).__heldEnvId = envs[0]!.id;
		});
		// Also acquire a held pinned remote handle via user gesture to verify 0 /call hits after revocation.
		await cdp.send('Runtime.evaluate', {
			expression: `(async () => {
				window.__heldRemote = await navigator.environments.request({ placements: ['remote'], endpoint: '/env/pinned', minBoundary: 'L1.5', namespace: 'workbench' });
			})()`,
			userGesture: true,
			awaitPromise: true,
		});

		await options.bringToFront();
		await card.getByRole('button', { name: 'Revoke' }).click();
		await expect(card.getByRole('button', { name: 'Approve' })).toBeVisible();

		server.clearLog();
		await page.bringToFront();
		const afterRevoke = await page.evaluate(async () => {
			const w = window as unknown as {
				__heldEnv: { call(m: string, i?: unknown): Promise<unknown> };
				__heldRemote: { call(m: string, i?: unknown): Promise<unknown> };
				__heldEnvId: string;
			};
			const api = (navigator as Navigator & { environments: { get(id: string, ns: string): Promise<unknown> } }).environments;
			const catchName = async (fn: () => Promise<unknown>) => {
				try {
					await fn();
					return 'OK';
				} catch (err) {
					return (err as { name?: string })?.name ?? String(err);
				}
			};
			return {
				heldFence: await catchName(() => w.__heldEnv.call('ping', {})),
				heldRemote: await catchName(() => w.__heldRemote.call('work.run', { value: 'after-revoke' })),
				freshGet: await catchName(() => api.get(w.__heldEnvId, 'workbench')),
			};
		});
		expect(afterRevoke.heldFence).toBe('NotAllowedError');
		expect(afterRevoke.heldRemote).toBe('NotAllowedError');
		expect(afterRevoke.freshGet).toBe('NotAllowedError');
		expect(server.log().some((entry) => entry.includes('/call'))).toBe(false);

		// 6. Re-approve -> reload -> Safe Mode ON rejects held & fresh handles; Safe Mode OFF + reload recovers.
		await options.bringToFront();
		await card.getByRole('button', { name: 'Approve' }).click();
		await expect(card.getByRole('button', { name: 'Revoke' })).toBeVisible();

		await page.bringToFront();
		await page.reload();
		await page.evaluate(async () => {
			type EnvApi = {
				list(): Promise<Array<{ id: string }>>;
				get(id: string, ns: string): Promise<{ call(m: string, i?: unknown): Promise<unknown> }>;
			};
			const api = (navigator as Navigator & { environments: EnvApi }).environments;
			const envs = await api.list();
			const held = await api.get(envs[0]!.id, 'workbench');
			await held.call('ping', {});
			(window as unknown as { __heldEnv?: unknown; __heldEnvId?: string }).__heldEnv = held;
			(window as unknown as { __heldEnvId?: string }).__heldEnvId = envs[0]!.id;
		});

		await options.bringToFront();
		await options.getByRole('button', { name: 'Turn on safe mode' }).click();
		await expect(options.getByRole('button', { name: 'Turn off safe mode' })).toBeVisible();

		server.clearLog();
		await page.bringToFront();
		const afterSafeMode = await page.evaluate(async () => {
			const w = window as unknown as {
				__heldEnv: { call(m: string, i?: unknown): Promise<unknown> };
				__heldEnvId: string;
			};
			const api = (navigator as Navigator & { environments: { get(id: string, ns: string): Promise<unknown> } }).environments;
			const catchName = async (fn: () => Promise<unknown>) => {
				try {
					await fn();
					return 'OK';
				} catch (err) {
					return (err as { name?: string })?.name ?? String(err);
				}
			};
			return {
				heldFence: await catchName(() => w.__heldEnv.call('ping', {})),
				freshGet: await catchName(() => api.get(w.__heldEnvId, 'workbench')),
			};
		});
		expect(afterSafeMode.heldFence).toBe('NotAllowedError');
		expect(afterSafeMode.freshGet).toBe('NotAllowedError');
		expect(server.log().some((entry) => entry.includes('/call'))).toBe(false);

		// Safe Mode OFF + reload recovers cleanly.
		await options.bringToFront();
		await options.getByRole('button', { name: 'Turn off safe mode' }).click();
		await expect(options.getByRole('button', { name: 'Turn on safe mode' })).toBeVisible();

		await page.bringToFront();
		await page.reload();
		const recovered = await page.evaluate(async () => {
			type EnvApi = {
				list(): Promise<Array<{ id: string }>>;
				get(id: string, ns: string): Promise<{ call(m: string, i?: unknown): Promise<unknown>; close(): void }>;
			};
			const api = (navigator as Navigator & { environments: EnvApi }).environments;
			const envs = await api.list();
			const handle = await api.get(envs[0]!.id, 'workbench');
			const ping = await handle.call('ping', {});
			handle.close();
			return ping;
		});
		expect(recovered).toMatchObject({ ok: true, pong: true });
	} finally {
		await server.close();
	}
});
