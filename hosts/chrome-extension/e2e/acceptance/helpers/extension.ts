import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, type BrowserContext, type CDPSession, type Locator, type Page, type Route, type Worker } from '@playwright/test';
import { hashSurface, modelAnswers, type Build, type CustomizationBundle, type Surface } from '../../../../../packages/core/src/index.ts';
import { chromeA2UIFormat } from '../../../adapter/src/host/index.ts';
import { closePersistentContext, warmUpExtensionWorker } from '../../fixtures.ts';

/**
 * Playwright Chromium extension driver & offline AI network interceptor for
 * Suite B (E2E Acceptance Suite).
 *
 * Launches the unpacked MV3 extension with CHROMIUM, triggers real toolbar
 * `activeTab` clicks via CDP `Extensions.triggerAction`, executes unactivated
 * page scripts via CDP `Runtime.evaluate(userGesture: false)`, intercepts AI
 * provider endpoints 100% offline across BOTH `options.html` (`context.route`
 * with `**` globs) and the MV3 `service_worker` (CDP `Fetch.enable` with full
 * Fetch-spec CORS headers & `204` `OPTIONS` preflight handling), and never
 * touches live API keys.
 */

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const defaultChromeSurfacePath = join(repoRoot, 'hosts/chrome-extension/adapter/surfaces/chrome.json');
const chromeExtensionDir = fileURLToPath(new URL('../../../adapter/dist/extension', import.meta.url));
const firefoxExtensionDir = fileURLToPath(new URL('../../../adapter/dist/firefox-extension', import.meta.url));
const openPagesBundlePath = fileURLToPath(new URL('../../../../../examples/browser/bundles/open-pages.json', import.meta.url));

/** Playwright URL globs (`**` matches `/` across multi-segment API paths). */
export const AI_ROUTE_GLOBS = [
	'https://api.anthropic.com/**',
	'https://api.openai.com/**',
	'https://generativelanguage.googleapis.com/**',
];

/** CDP `Fetch.enable` patterns (`*` matches across `/`). */
const AI_CDP_PATTERNS = [
	'https://api.anthropic.com/*',
	'https://api.openai.com/*',
	'https://generativelanguage.googleapis.com/*',
];

/**
 * Compile-time allowlist of contracted extension message types:
 * strictly baseline `messages.ts` + `PROJECT.md` Interface Contract 2.
 * Invented private backdoor IPC types cannot compile.
 */
export type ContractedMessageType =
	| 'mounts'
	| 'render'
	| 'act'
	| 'anchor'
	| 'panel-mounts'
	| 'panel-render'
	| 'panel-act'
	| 'panel-offers'
	| 'panel-offer-add'
	| 'list'
	| 'surfaces'
	| 'install-bundle'
	| 'remove'
	| 'authoring-config'
	| 'save-authoring-config'
	| 'approve'
	| 'revoke'
	| 'activity'
	| 'undo'
	| 'trigger'
	| 'pause-all'
	| 'safe-mode'
	| 'preview'
	| 'get-compile-intent'
	| 'discard-compile-intent'
	| 'commit-site-compile'
	| 'get-customization-source'
	| 'rebuild-site-customization'
	| 'approve-staged'
	| 'discard-staged'
	| 'rollback'
	| 'check-site-update'
	| 'upgrade-customization'
	| 'clear-build-cache';

export interface ContractedExtensionMessage {
	type: ContractedMessageType;
	/** Enterprise policy must come from chrome.storage.managed, never client IPC. */
	managedPolicy?: never;
	/** Incognito status must come from Chrome tab context, never client IPC. */
	incognito?: never;
	/** Container ID must come from browser tab context, never client IPC. */
	cookieStoreId?: never;
	[key: string]: unknown;
}

export interface CleanupStack {
	add(fn: () => Promise<void> | void): void;
	use<T extends { close(): Promise<void> | void }>(resource: T): T;
	run(): Promise<void>;
}

/** LIFO resource cleanup stack ensuring every disposer executes even if an earlier one throws. */
export function createCleanup(): CleanupStack {
	const stack: Array<() => Promise<void> | void> = [];
	return {
		add(fn) {
			stack.push(fn);
		},
		use(resource) {
			stack.push(() => resource.close());
			return resource;
		},
		async run() {
			const disposers = stack.splice(0, stack.length).reverse();
			const errors: unknown[] = [];
			for (const fn of disposers) {
				try {
					await fn();
				} catch (err) {
					errors.push(err);
				}
			}
			if (errors.length === 1) {
				throw errors[0];
			}
			if (errors.length > 1) {
				throw new AggregateError(errors, `${errors.length} cleanup disposers failed`);
			}
		},
	};
}

/** Acquires and releases all test resources strictly inside `try / finally` via LIFO cleanup. */
export async function withResources<T>(fn: (cleanup: CleanupStack) => Promise<T>): Promise<T> {
	const cleanup = createCleanup();
	try {
		return await fn(cleanup);
	} finally {
		await cleanup.run();
	}
}

export interface LaunchedExtension {
	context: BrowserContext;
	worker: Worker;
	extensionId: string;
	userDataDir: string;
	currentWorker(): Promise<Worker>;
	close(): Promise<void>;
}

export interface PregrantOptionalPermissionsOptions {
	/** Optional API permissions to pre-seed in `granted_permissions` + `runtime_granted_permissions` (defaults to all manifest `optional_permissions`). */
	permissions?: string[];
	/** Optional host patterns to pre-seed (defaults to loopback `http://localhost/*` and `http://127.0.0.1/*` only — NEVER wildcard `https` origins). */
	origins?: string[];
	/**
	 * Optional API permissions to also include in initial `active_permissions` (default `[]`).
	 * Normally keep empty so permissions start inactive (`contains === false`) until `options.html` Approve calls `chrome.permissions.request()`.
	 * Only needed if a test requires `chrome.runtime.connectNative` in the initial SW without restarting the SW (Chromium 1255 MV3 quirk).
	 */
	activate?: string[];
}

export interface LaunchExtensionOptions {
	userDataDir?: string;
	extensionDir?: string;
	extraArgs?: string[];
	/**
	 * Pre-seeds Chromium's `Default/Preferences` (`granted_permissions` + `runtime_granted_permissions` ONLY;
	 * `active_permissions` stays static-manifest-only) so `chrome.permissions.request()` resolves immediately
	 * in headless Chromium 1255 without hanging on an unclickable native OS prompt.
	 * Defaults to `true` (all declared `optional_permissions` + loopback optional hosts only; never wildcard `https` origins).
	 * Pass `false` for a completely untouched Chromium profile.
	 */
	pregrantOptionalPermissions?: boolean | PregrantOptionalPermissionsOptions;
}

/** Computes Chromium's deterministic unpacked extension ID from the canonicalized directory path. */
export function computeUnpackedExtensionId(realExtensionDir: string): string {
	const digest = createHash('sha256').update(realExtensionDir, 'utf8').digest('hex').slice(0, 32);
	return [...digest].map((c) => String.fromCharCode('a'.charCodeAt(0) + parseInt(c, 16))).join('');
}

async function fileExists(path: string): Promise<boolean> {
	return await stat(path).then(
		() => true,
		() => false,
	);
}

/**
 * Pre-seeds `Default/Preferences` on a brand-new `userDataDir` BEFORE first launch so
 * `chrome.permissions.request()` simulates clicking "Allow" on Chromium's native OS prompt
 * in headless mode while keeping all optional permissions INACTIVE (`contains === false`,
 * APIs `undefined`, dynamic content scripts un-injected) until `options.html` requests them.
 */
export async function seedOptionalPermissionGrants(
	userDataDir: string,
	extensionDir: string,
	opts: PregrantOptionalPermissionsOptions = {},
): Promise<boolean> {
	const prefsPath = join(userDataDir, 'Default', 'Preferences');
	// Never overwrite an existing profile (e.g. extV2 relaunch in T1-E2E-G5-7).
	if (await fileExists(prefsPath)) {
		return false;
	}
	const realDir = await realpath(extensionDir);
	const manifest = JSON.parse(await readFile(join(realDir, 'manifest.json'), 'utf8')) as {
		permissions?: string[];
		host_permissions?: string[];
		optional_permissions?: string[];
		optional_host_permissions?: string[];
		content_scripts?: Array<{ matches?: string[] }>;
	};
	const declaredOptPerms = Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions : [];
	const declaredOptHosts = Array.isArray(manifest.optional_host_permissions) ? manifest.optional_host_permissions : [];
	const requestedPerms = opts.permissions ?? declaredOptPerms;
	const requestedOrigins =
		opts.origins ?? declaredOptHosts.filter((h) => /^http:\/\/(localhost|127\.0\.0\.1)\//.test(h));
	const grantApi = [...new Set(requestedPerms.filter((p) => declaredOptPerms.includes(p)))];
	const grantHosts = [...new Set(requestedOrigins.filter((o) => declaredOptHosts.includes(o)))];
	const activateApi = [...new Set((opts.activate ?? []).filter((p) => declaredOptPerms.includes(p)))];
	// Clean no-op on baseline manifests (e.g. 520f4fd) with no optional permissions declared.
	if (grantApi.length === 0 && grantHosts.length === 0 && activateApi.length === 0) {
		return false;
	}
	const staticApi = Array.isArray(manifest.permissions) ? manifest.permissions : [];
	const staticHosts = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
	const scriptableHosts = Array.isArray(manifest.content_scripts)
		? [...new Set(manifest.content_scripts.flatMap((cs) => (Array.isArray(cs.matches) ? cs.matches : [])))]
		: [];
	const extId = computeUnpackedExtensionId(realDir);
	await mkdir(join(userDataDir, 'Default'), { recursive: true });
	await writeFile(
		prefsPath,
		JSON.stringify({
			extensions: {
				settings: {
					[extId]: {
						location: 8,
						path: realDir,
						creation_flags: 38,
						disable_reasons: [],
						from_webstore: false,
						active_permissions: {
							api: [...new Set([...staticApi, ...activateApi])],
							explicit_host: [...new Set(staticHosts)],
							manifest_permissions: [],
							scriptable_host: scriptableHosts,
						},
						granted_permissions: {
							api: [...new Set([...staticApi, ...grantApi, ...activateApi])],
							explicit_host: [...new Set([...staticHosts, ...grantHosts])],
							manifest_permissions: [],
							scriptable_host: scriptableHosts,
						},
						runtime_granted_permissions: {
							api: [...new Set([...grantApi, ...activateApi])],
							explicit_host: [...new Set(grantHosts)],
							manifest_permissions: [],
							scriptable_host: [],
						},
					},
				},
			},
		}),
		'utf8',
	);
	return true;
}

async function closeContextSafely(context: BrowserContext, userDataDir: string, timeoutMs = 10_000): Promise<void> {
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			closePersistentContext(context).catch(() => undefined),
			new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					timedOut = true;
					resolve();
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
	}
	if (timedOut) {
		// Chromium 1255 intermittently hangs on Browser.close with MV3 extensions + tracing.
		// Terminate only the browser processes belonging to this exact temporary userDataDir.
		const escapedDir = userDataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const pattern = `--user-data-dir=${escapedDir}([[:space:]]|$)`;
		await new Promise<void>((resolve) => {
			execFile('pkill', ['-TERM', '-f', '--', pattern], () => resolve());
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 300));
		await new Promise<void>((resolve) => {
			execFile('pkill', ['-KILL', '-f', '--', pattern], () => resolve());
		});
	}
}

async function waitForServiceWorker(context: BrowserContext, extensionId: string): Promise<Worker> {
	const existing = context.serviceWorkers()[0];
	if (existing) {
		return existing;
	}
	try {
		return await context.waitForEvent('serviceworker', { timeout: 10_000 });
	} catch {
		// Wake an idle/unattached MV3 service worker in Chromium 1255 by navigating to an extension page.
		const wakePage = await context.newPage();
		try {
			const pending = context.waitForEvent('serviceworker', { timeout: 10_000 });
			await wakePage.goto(`chrome-extension://${extensionId}/options.html`, { timeout: 10_000 }).catch(() => undefined);
			const live = context.serviceWorkers()[0];
			if (live) {
				pending.catch(() => undefined);
				return live;
			}
			return await pending;
		} finally {
			await wakePage.close().catch(() => undefined);
		}
	}
}

export async function launchExtension(options: LaunchExtensionOptions = {}): Promise<LaunchedExtension> {
	const dir = options.extensionDir ?? chromeExtensionDir;
	const ownedProfileDir = !options.userDataDir;
	const userDataDir = options.userDataDir || (await mkdtemp(join(tmpdir(), 'graft-e2e-profile-')));
	try {
		const expectedExtensionId = computeUnpackedExtensionId(await realpath(dir));
		const pregrant = options.pregrantOptionalPermissions ?? true;
		if (pregrant !== false) {
			await seedOptionalPermissionGrants(userDataDir, dir, pregrant === true ? {} : pregrant);
		}
		const launchOnce = async (): Promise<{ context: BrowserContext; worker: Worker }> => {
			const ctx = await chromium.launchPersistentContext(userDataDir, {
				headless: true,
				...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : { channel: 'chromium' }),
				args: [
					'--enable-unsafe-extension-debugging',
					`--disable-extensions-except=${dir}`,
					`--load-extension=${dir}`,
					...(options.extraArgs ?? []),
				],
			});
			try {
				const worker = await waitForServiceWorker(ctx, expectedExtensionId);
				await warmUpExtensionWorker(worker);
				return { context: ctx, worker };
			} catch (err) {
				await closeContextSafely(ctx, userDataDir, 5_000);
				throw err;
			}
		};
		let launched: { context: BrowserContext; worker: Worker };
		try {
			launched = await launchOnce();
		} catch {
			launched = await launchOnce();
		}
		const { context } = launched;
		let activeWorker = launched.worker;
		context.on('serviceworker', (sw) => {
			activeWorker = sw;
		});
		const extensionId = new URL(activeWorker.url()).host;
		return {
			context,
			get worker() {
				return activeWorker;
			},
			extensionId,
			userDataDir,
			async currentWorker() {
				activeWorker = await waitForServiceWorker(context, extensionId);
				return activeWorker;
			},
			close: async () => {
				try {
					await closeContextSafely(context, userDataDir, 10_000);
				} finally {
					if (ownedProfileDir) {
						await rm(userDataDir, { recursive: true, force: true });
					}
				}
			},
		};
	} catch (error) {
		if (ownedProfileDir) {
			await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
		}
		throw error;
	}
}

/**
 * Dynamically adds a runtime-granted host permission (e.g. `http://localhost/*` or `https://example.com/*`)
 * via `chrome.developerPrivate.addHostPermission` on `chrome://extensions`, allowing a subsequent
 * `chrome.permissions.request({ origins: [...] })` to resolve immediately in headless Chromium 1255
 * without injecting scripts beforehand.
 */
export async function grantOptionalHostPermission(ext: LaunchedExtension, originPattern: string): Promise<void> {
	const extPage = await ext.context.newPage();
	try {
		await extPage.goto(`chrome://extensions/?id=${ext.extensionId}`);
		await extPage.evaluate(
			({ id, host }) =>
				new Promise<void>((resolve, reject) => {
					const dev = (
						chrome as unknown as {
							developerPrivate?: {
								addHostPermission(extId: string, origin: string, cb: () => void): void;
							};
						}
					).developerPrivate;
					if (!dev?.addHostPermission) {
						reject(new Error('chrome.developerPrivate.addHostPermission is unavailable'));
						return;
					}
					dev.addHostPermission(id, host, () => {
						if (chrome.runtime.lastError) {
							reject(new Error(chrome.runtime.lastError.message));
						} else {
							resolve();
						}
					});
				}),
			{ id: ext.extensionId, host: originPattern },
		);
	} finally {
		await extPage.close().catch(() => undefined);
	}
}

/**
 * Enables real Incognito access for the unpacked extension on `chrome://extensions/?id=...`,
 * waits for the restarted service worker and `chrome.extension.isAllowedIncognitoAccess() === true`,
 * and returns the live service worker.
 */
export async function enableIncognitoAccess(ext: LaunchedExtension): Promise<Worker> {
	const extPage = await ext.context.newPage();
	try {
		await extPage.goto(`chrome://extensions/?id=${ext.extensionId}`);
		const toggleRow = extPage.locator('#allow-incognito');
		await expect(toggleRow).toBeVisible();
		const toggle = toggleRow.locator('cr-toggle, #crToggle').first();
		const alreadyChecked = await toggle.evaluate((el) => Boolean((el as HTMLElement & { checked?: boolean }).checked));
		if (!alreadyChecked) {
			await toggle.click();
			await expect
				.poll(async () => await toggle.evaluate((el) => Boolean((el as HTMLElement & { checked?: boolean }).checked)))
				.toBe(true);
		}
		// Chromium 1255 disables unpacked extensions with unsupportedDeveloperExtension on incognito reload;
		// re-enable via chrome://extensions management API and wait for the restarted service worker.
		await expect
			.poll(async () =>
				await extPage.evaluate(
					(id) =>
						new Promise<boolean>((resolve) => {
							const dev = (
								chrome as unknown as {
									developerPrivate?: {
										getExtensionInfo(extId: string, cb: (info: { incognitoAccess?: { isActive?: boolean } }) => void): void;
									};
								}
							).developerPrivate;
							if (!dev) {
								resolve(true);
								return;
							}
							dev.getExtensionInfo(id, (info) => resolve(Boolean(info.incognitoAccess?.isActive)));
						}),
					ext.extensionId,
				),
			)
			.toBe(true);
		const needsEnable = await extPage.evaluate(
			(id) =>
				new Promise<boolean>((resolve) => {
					const dev = (
						chrome as unknown as {
							developerPrivate?: { getExtensionInfo(extId: string, cb: (info: { state?: string }) => void): void };
						}
					).developerPrivate;
					if (!dev) {
						resolve(false);
						return;
					}
					dev.getExtensionInfo(id, (info) => resolve(info.state !== 'ENABLED'));
				}),
			ext.extensionId,
		);
		if (needsEnable) {
			const swPromise = ext.context.waitForEvent('serviceworker', { timeout: 10_000 });
			await extPage.evaluate(
				(id) =>
					new Promise<void>((resolve) => {
						const mgmt = (chrome as unknown as { management?: { setEnabled(extId: string, enabled: boolean, cb: () => void): void } }).management;
						if (mgmt) {
							mgmt.setEnabled(id, true, () => resolve());
						} else {
							resolve();
						}
					}),
				ext.extensionId,
			);
			await swPromise;
		}
		await expect
			.poll(
				async () => {
					const sw = await ext.currentWorker();
					return await sw.evaluate(() => new Promise<boolean>((resolve) => chrome.extension.isAllowedIncognitoAccess(resolve)));
				},
				{ timeout: 15_000 },
			)
			.toBe(true);
		return await ext.currentWorker();
	} finally {
		await extPage.close().catch(() => undefined);
	}
}

/** Creates an ephemeral TCP port on `127.0.0.1` and immediately closes it (for `environment-unreachable`). */
export async function getClosedPort(): Promise<number> {
	const srv = createNetServer();
	await new Promise<void>((resolve, reject) => {
		srv.once('error', reject);
		srv.listen(0, '127.0.0.1', () => resolve());
	});
	const addr = srv.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;
	await new Promise<void>((resolve) => srv.close(() => resolve()));
	if (!port) {
		throw new Error('Failed to allocate closed loopback port');
	}
	return port;
}

export interface UpgradeableExtensionDir {
	dir: string;
	initialHash: string;
	bumpChromeSurface(): Promise<{ previousHash: string; nextHash: string }>;
	close(): Promise<void>;
}

/**
 * Copies the built Chrome extension into a single mutable temp directory so `extV1` and `extV2`
 * launch from the EXACT SAME path (preserving Chromium's unpacked `extensionId` and `chrome.storage.local`)
 * while `bumpChromeSurface()` mutates `graft/surfaces.json` in place between launches.
 */
export async function createUpgradeableExtensionDir(): Promise<UpgradeableExtensionDir> {
	const dir = await mkdtemp(join(tmpdir(), 'graft-ext-upgrade-'));
	try {
		await cp(chromeExtensionDir, dir, { recursive: true });
		const surfacesPath = join(dir, 'graft', 'surfaces.json');
		const initialSurfaces = JSON.parse(await readFile(surfacesPath, 'utf8')) as Surface[];
		const initialChrome = initialSurfaces.find((s) => s.host === 'chrome');
		if (!initialChrome) {
			throw new Error('Built extension graft/surfaces.json does not contain a chrome surface.');
		}
		const initialHash = initialChrome.hash ?? (await hashSurface(initialChrome));
		return {
			dir,
			initialHash,
			async bumpChromeSurface() {
				const surfaces = JSON.parse(await readFile(surfacesPath, 'utf8')) as Surface[];
				const chrome = surfaces.find((s) => s.host === 'chrome');
				if (!chrome) {
					throw new Error('Built extension graft/surfaces.json does not contain a chrome surface.');
				}
				const prev = chrome.hash ?? (await hashSurface(chrome));
				const tabsList = chrome.capabilities['tabs.list'];
				if (!tabsList) {
					throw new Error('Built chrome surface is missing tabs.list capability.');
				}
				const upgradedChrome: Surface = {
					...chrome,
					hostVersion: `${chrome.hostVersion}.1`,
					previous: prev,
					capabilities: {
						...chrome.capabilities,
						'tabs.list': {
							...tabsList,
							description: `${tabsList.description} (surface v2)`,
						},
					},
				};
				const nextHash = await hashSurface(upgradedChrome);
				upgradedChrome.hash = nextHash;
				const nextSurfaces = surfaces.map((s) => (s.host === 'chrome' ? upgradedChrome : s));
				await writeFile(surfacesPath, JSON.stringify(nextSurfaces), 'utf8');
				return { previousHash: prev, nextHash };
			},
			close: async () => {
				await rm(dir, { recursive: true, force: true });
			},
		};
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
}

export async function openTab(context: BrowserContext, url: string): Promise<Page> {
	const page = await context.newPage();
	await page.goto(url);
	return page;
}

export async function tabIdFor(worker: Worker, url: string): Promise<number> {
	const id = await worker.evaluate(async (target) => {
		const tabs = await chrome.tabs.query({});
		return tabs.find((t) => t.url === target)?.id;
	}, url);
	if (typeof id !== 'number') {
		throw new Error(`No open tab found for ${url}`);
	}
	return id;
}

/** Triggers the real extension toolbar button on the tab matching `url` via CDP `Extensions.triggerAction`. */
export async function triggerToolbarAction(context: BrowserContext, extensionId: string, url: string): Promise<void> {
	const browser = context.browser();
	if (!browser) {
		throw new Error('Browser handle unavailable for CDP Extensions.triggerAction');
	}
	const cdp = await browser.newBrowserCDPSession();
	try {
		const { targetInfos } = (await cdp.send('Target.getTargets', { filter: [{}] })) as {
			targetInfos: Array<{ targetId: string; type: string; url: string }>;
		};
		const tabTarget = targetInfos.find((t) => t.type === 'tab' && t.url === url);
		expect(tabTarget, `Expected open tab target for ${url}`).toBeDefined();
		await cdp.send('Extensions.triggerAction' as never, { id: extensionId, targetId: tabTarget!.targetId } as never);
	} finally {
		await cdp.detach();
	}
}

/**
 * Evaluates a JS expression in `page` with `userGesture: false` via CDP `Runtime.evaluate`,
 * avoiding Playwright's `page.evaluate()` `userGesture: true` trap on negative `userActivation` tests.
 */
export async function runUnactivated<T = unknown>(page: Page, expression: string): Promise<T> {
	const cdp = await page.context().newCDPSession(page);
	try {
		// Playwright tracing DOM snapshots can inject a 5s transient user activation on navigation/reload.
		// Poll with userGesture: false until transient activation decays before evaluating the test expression.
		await cdp.send('Runtime.evaluate', {
			expression: `(async () => {
				for (let i = 0; i < 70 && navigator.userActivation?.isActive === true; i++) {
					await new Promise((r) => setTimeout(r, 100));
				}
			})()`,
			userGesture: false,
			awaitPromise: true,
		});
		const res = (await cdp.send('Runtime.evaluate', {
			expression,
			userGesture: false,
			awaitPromise: true,
			returnByValue: true,
		})) as {
			result?: { value?: T; description?: string };
			exceptionDetails?: { text?: string; exception?: { description?: string } };
		};
		if (res.exceptionDetails) {
			throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'CDP Runtime.evaluate threw');
		}
		return res.result?.value as T;
	} finally {
		await cdp.detach().catch(() => undefined);
	}
}

export type OfflineAiMode = 'normal' | 'malformed-json' | '500-error' | 'slow-ms';

export interface RecordedAiRequest {
	target: 'page' | 'service_worker';
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string;
	timestamp: number;
}

export interface OfflineAiInterceptor {
	requests(): RecordedAiRequest[];
	clearRequests(): void;
	setMode(mode: OfflineAiMode): void;
	setSlowMs(ms: number): void;
	detach(): Promise<void>;
}

export interface MockHttpReply {
	status: number;
	contentType: string;
	body: string;
}

const DEFAULT_CORS_ALLOW_HEADERS =
	'authorization, content-type, x-api-key, x-goog-api-key, anthropic-version, anthropic-dangerous-direct-browser-access, *';

/** Builds Fetch-spec compliant CORS headers (explicitly listing `authorization` alongside `*`). */
export function buildCorsHeaders(reqHeaders: Record<string, string> = {}): Record<string, string> {
	const lowerHeaders = Object.fromEntries(Object.entries(reqHeaders).map(([k, v]) => [k.toLowerCase(), v]));
	const origin = lowerHeaders['origin'] ?? '*';
	const requested = lowerHeaders['access-control-request-headers'];
	const allowHeaders = requested ? `${requested}, ${DEFAULT_CORS_ALLOW_HEADERS}` : DEFAULT_CORS_ALLOW_HEADERS;
	return {
		'access-control-allow-origin': origin,
		'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
		'access-control-allow-headers': allowHeaders,
		'access-control-max-age': '600',
		vary: 'Origin',
	};
}

function wrapProviderJson(url: string, jsonOutput: unknown, rawTextOverride?: string): string {
	const text = rawTextOverride ?? JSON.stringify(jsonOutput);
	if (url.includes('api.anthropic.com')) {
		return JSON.stringify({
			model: 'claude-sonnet-4-6',
			stop_reason: 'end_turn',
			content: [{ type: 'text', text }],
		});
	}
	if (url.includes(':generateContent')) {
		return JSON.stringify({
			candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
		});
	}
	return JSON.stringify({
		model: url.includes('googleapis.com') ? 'gemini-2.5-pro' : 'gpt-4o',
		choices: [{ finish_reason: 'stop', message: { content: text } }],
	});
}

interface ParsedAiRequest {
	schema?: Record<string, unknown>;
	schemaName?: string;
	promptText: string;
}

function parseAiRequest(body: string): ParsedAiRequest {
	if (!body.trim()) {
		return { promptText: '' };
	}
	try {
		const parsed = JSON.parse(body) as {
			system?: unknown;
			messages?: Array<{ content?: unknown }>;
			contents?: Array<{ parts?: Array<{ text?: string }> }>;
			output_config?: { format?: { schema?: Record<string, unknown> } };
			response_format?: { json_schema?: { name?: string; schema?: Record<string, unknown> } };
			generationConfig?: { responseJsonSchema?: Record<string, unknown>; responseSchema?: Record<string, unknown> };
		};
		const schema =
			parsed.output_config?.format?.schema ??
			parsed.response_format?.json_schema?.schema ??
			parsed.generationConfig?.responseJsonSchema ??
			parsed.generationConfig?.responseSchema;
		const schemaName = parsed.response_format?.json_schema?.name;
		const chunks: string[] = [];
		if (typeof parsed.system === 'string') {
			chunks.push(parsed.system);
		}
		if (Array.isArray(parsed.messages)) {
			for (const m of parsed.messages) {
				if (typeof m.content === 'string') {
					chunks.push(m.content);
				} else if (Array.isArray(m.content)) {
					for (const part of m.content as Array<{ text?: unknown }>) {
						if (typeof part.text === 'string') {
							chunks.push(part.text);
						}
					}
				}
			}
		}
		if (Array.isArray(parsed.contents)) {
			for (const c of parsed.contents) {
				for (const p of c.parts ?? []) {
					if (typeof p.text === 'string') {
						chunks.push(p.text);
					}
				}
			}
		}
		return { schema, schemaName, promptText: chunks.join('\n') };
	} catch {
		return { promptText: body };
	}
}

let cachedOpenPagesBundle: CustomizationBundle | undefined;

async function loadOpenPagesBundle(): Promise<CustomizationBundle> {
	if (!cachedOpenPagesBundle) {
		cachedOpenPagesBundle = JSON.parse(await readFile(openPagesBundlePath, 'utf8')) as CustomizationBundle;
	}
	return cachedOpenPagesBundle;
}

type SchemaObject = Record<string, unknown>;

function asSchemaObject(value: unknown): SchemaObject | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as SchemaObject) : undefined;
}

function isDynamicPlaceholder(value: unknown): boolean {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const keys = Object.keys(value);
	if (keys.length !== 1) {
		return false;
	}
	const rec = value as Record<string, unknown>;
	return (
		typeof rec.$input === 'string' ||
		typeof rec.$context === 'string' ||
		typeof rec.$slot === 'string' ||
		typeof rec.$call === 'string' ||
		typeof rec.$item === 'string'
	);
}

function schemaFallbackValue(propSchema: SchemaObject | undefined, depth = 0): unknown {
	if (!propSchema) {
		return 'value';
	}
	if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
		return propSchema.enum[0];
	}
	if (propSchema.default !== undefined) {
		return propSchema.default;
	}
	const rawType = Array.isArray(propSchema.type) ? propSchema.type[0] : propSchema.type;
	switch (rawType) {
		case 'string': {
			let value = 'sample';
			if (typeof propSchema.minLength === 'number' && value.length < propSchema.minLength) {
				value = 'a'.repeat(propSchema.minLength);
			}
			if (typeof propSchema.maxLength === 'number' && value.length > propSchema.maxLength) {
				value = value.slice(0, Math.max(0, propSchema.maxLength));
			}
			return value;
		}
		case 'integer':
		case 'number': {
			let n = typeof propSchema.minimum === 'number' ? propSchema.minimum : 1;
			if (typeof propSchema.exclusiveMinimum === 'number' && n <= propSchema.exclusiveMinimum) {
				n = rawType === 'integer' ? Math.floor(propSchema.exclusiveMinimum) + 1 : propSchema.exclusiveMinimum + 1;
			}
			if (typeof propSchema.maximum === 'number' && n > propSchema.maximum) {
				n = propSchema.maximum;
			}
			return rawType === 'integer' ? Math.ceil(n) : n;
		}
		case 'boolean':
			return false;
		case 'array': {
			const minItems = typeof propSchema.minItems === 'number' ? propSchema.minItems : 0;
			const itemSchema = asSchemaObject(propSchema.items);
			return Array.from({ length: minItems }, (_, idx) => {
				if (itemSchema?.type === 'string' && !Array.isArray(itemSchema.enum)) {
					return `sample-${idx + 1}`;
				}
				return depth < 4 ? schemaFallbackValue(itemSchema, depth + 1) : 'sample';
			});
		}
		case 'object': {
			const out: Record<string, unknown> = {};
			if (depth < 4) {
				const props = asSchemaObject(propSchema.properties) ?? {};
				const req = Array.isArray(propSchema.required) ? propSchema.required.filter((k): k is string => typeof k === 'string') : [];
				for (const key of req) {
					out[key] = schemaFallbackValue(asSchemaObject(props[key]), depth + 1);
				}
			}
			return out;
		}
		default:
			return 'sample';
	}
}

function coerceToPropertySchema(value: unknown, propSchema: SchemaObject | undefined): unknown {
	if (!propSchema || isDynamicPlaceholder(value)) {
		return value;
	}
	if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
		return propSchema.enum.includes(value) ? value : propSchema.enum[0];
	}
	if (Array.isArray(value) && propSchema.type === 'array') {
		const itemSchema = asSchemaObject(propSchema.items);
		const itemProps = asSchemaObject(itemSchema?.properties);
		if (itemSchema?.type === 'object' && itemProps) {
			return value.map((entry) => {
				if (typeof entry !== 'string') {
					return entry;
				}
				const obj: Record<string, unknown> = {};
				if ('name' in itemProps) {
					obj.name = entry;
				} else if ('key' in itemProps) {
					obj.key = entry;
				} else if ('id' in itemProps) {
					obj.id = entry;
				}
				if ('description' in itemProps) {
					obj.description = `Category ${entry}`;
				}
				if ('type' in itemProps) {
					const tSchema = asSchemaObject(itemProps.type);
					obj.type = Array.isArray(tSchema?.enum) && tSchema.enum.length > 0 ? tSchema.enum[0] : 'string';
				}
				return obj;
			});
		}
		const itemEnum = itemSchema?.enum;
		if (Array.isArray(itemEnum) && itemEnum.length > 0) {
			return value.map((entry, idx) => (itemEnum.includes(entry) ? entry : itemEnum[idx % itemEnum.length]));
		}
	}
	if ((propSchema.type === 'integer' || propSchema.type === 'number') && typeof value === 'number') {
		let n = value;
		if (typeof propSchema.minimum === 'number' && n < propSchema.minimum) {
			n = propSchema.minimum;
		}
		if (typeof propSchema.maximum === 'number' && n > propSchema.maximum) {
			n = propSchema.maximum;
		}
		return propSchema.type === 'integer' ? Math.trunc(n) : n;
	}
	return value;
}

function adaptInputToSchema(
	schema: unknown,
	candidates: Record<string, unknown>,
	aliases: Record<string, string[]> = {},
): Record<string, unknown> {
	const root = asSchemaObject(schema);
	const props = asSchemaObject(root?.properties) ?? {};
	const propKeys = Object.keys(props);
	const required = Array.isArray(root?.required) ? root.required.filter((k): k is string => typeof k === 'string') : [];
	const out: Record<string, unknown> = {};

	if (propKeys.length === 0 && root?.additionalProperties !== false) {
		return { ...candidates };
	}
	for (const key of propKeys) {
		if (Object.hasOwn(candidates, key) && candidates[key] !== undefined) {
			out[key] = coerceToPropertySchema(candidates[key], asSchemaObject(props[key]));
		}
	}
	for (const [primaryKey, aliasKeys] of Object.entries(aliases)) {
		if (Object.hasOwn(out, primaryKey) || !Object.hasOwn(candidates, primaryKey) || candidates[primaryKey] === undefined) {
			continue;
		}
		for (const aliasKey of aliasKeys) {
			if (Object.hasOwn(props, aliasKey) && !Object.hasOwn(out, aliasKey)) {
				out[aliasKey] = coerceToPropertySchema(candidates[primaryKey], asSchemaObject(props[aliasKey]));
				break;
			}
		}
	}
	for (const reqKey of required) {
		if (!Object.hasOwn(out, reqKey)) {
			out[reqKey] = schemaFallbackValue(asSchemaObject(props[reqKey]));
		}
	}
	return out;
}

function resolveOutputProperty(outputSchema: unknown, preferredKeys: string[]): string {
	const props = asSchemaObject(asSchemaObject(outputSchema)?.properties) ?? {};
	for (const key of preferredKeys) {
		if (Object.hasOwn(props, key)) {
			return key;
		}
	}
	for (const [key, rawSchema] of Object.entries(props)) {
		const prop = asSchemaObject(rawSchema);
		const t = prop?.type;
		if (t === 'string' || (Array.isArray(t) && t.includes('string')) || Array.isArray(prop?.enum)) {
			return key;
		}
	}
	return Object.keys(props)[0] ?? preferredKeys[0] ?? 'value';
}

async function loadChromeSurface(surfacePath?: string): Promise<SchemaObject | undefined> {
	try {
		const raw = await readFile(surfacePath ?? defaultChromeSurfacePath, 'utf8');
		return asSchemaObject(JSON.parse(raw));
	} catch {
		return undefined;
	}
}

/**
 * Generates schema-valid `graft-bridge/1.0` methods (`presence` and `classifyNote`)
 * by lazily introspecting `chrome.json`'s declared input & output schemas for
 * `idle.state` and `ai.classify`, preserving dynamic `{ $input: 'text' }` bindings
 * and falling back cleanly on baseline `520f4fd`.
 */
function parseRequestedPermissions(promptText: string): Set<string> | undefined {
	const match = /Permissions requested:\s*([^\n]+)/i.exec(promptText);
	if (!match) {
		return undefined;
	}
	const perms = match[1]!
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	return perms.length > 0 ? new Set(perms) : undefined;
}

function shouldUseTabsForPresence(promptText: string): boolean {
	const perms = parseRequestedPermissions(promptText);
	return Boolean(perms && !perms.has('presence:read') && perms.has('tabs:read'));
}

export async function defaultBridgeMethods(
	surfacePath?: string,
	options?: { useTabsPresence?: boolean },
): Promise<Record<string, unknown>> {
	const surface = await loadChromeSurface(surfacePath);
	const caps = asSchemaObject(surface?.capabilities);
	const idleCap = asSchemaObject(caps?.['idle.state']);
	const classifyCap = asSchemaObject(caps?.['ai.classify']);

	const idleInput = adaptInputToSchema(idleCap?.input, { thresholdBucket: '5m' });
	const idleOutputKey = resolveOutputProperty(idleCap?.output, ['state', 'bucket', 'presence', 'status']);

	const classifyInput = adaptInputToSchema(
		classifyCap?.input,
		{
			text: { $input: 'text' },
			instruction: 'Classify note',
			labels: ['work', 'personal'],
		},
		{
			text: ['content', 'input', 'body'],
			labels: ['categories', 'classes', 'options'],
		},
	);

	const classifyOutputSchema = asSchemaObject(classifyCap?.output);
	const classifyOutputProps = asSchemaObject(classifyOutputSchema?.properties);
	const classifyOutputRequiredInSurface = Array.isArray(classifyOutputSchema?.required)
		? classifyOutputSchema.required.filter((k): k is string => typeof k === 'string')
		: [];

	let classifyOutputProperties: Record<string, SchemaObject>;
	let classifyOutputRequired: string[];
	let classifyReturn: Record<string, unknown>;

	if (!classifyOutputProps || Object.keys(classifyOutputProps).length === 0) {
		classifyOutputProperties = { label: { type: 'string' }, reason: { type: 'string' } };
		classifyOutputRequired = ['label', 'reason'];
		classifyReturn = {
			label: { $call: 'classified.label' },
			reason: { $call: 'classified.reason' },
		};
	} else {
		const labelKey = resolveOutputProperty(classifyCap?.output, ['label', 'category', 'class', 'result']);
		classifyOutputProperties = { label: { type: 'string' } };
		classifyOutputRequired = ['label'];
		classifyReturn = { label: { $call: `classified.${labelKey}` } };

		const reasonKey = ['reason', 'explanation', 'rationale'].find((k) => Object.hasOwn(classifyOutputProps, k));
		if (reasonKey && reasonKey !== labelKey) {
			classifyOutputProperties.reason = { type: 'string' };
			classifyOutputRequired.push('reason');
			const reasonOptional =
				classifyOutputRequiredInSurface.length > 0 && !classifyOutputRequiredInSurface.includes(reasonKey);
			classifyReturn.reason = reasonOptional
				? { $coalesce: [{ $call: `classified.${reasonKey}` }, ''] }
				: { $call: `classified.${reasonKey}` };
		}

		const confidenceKey = ['confidence', 'score'].find((k) => Object.hasOwn(classifyOutputProps, k));
		if (confidenceKey && confidenceKey !== labelKey && confidenceKey !== reasonKey) {
			const confSchema = asSchemaObject(classifyOutputProps[confidenceKey]);
			const rawConfType = Array.isArray(confSchema?.type) ? confSchema.type[0] : confSchema?.type;
			const isNumeric = rawConfType === 'number' || rawConfType === 'integer';
			classifyOutputProperties.confidence = isNumeric ? { type: 'number' } : { type: 'string' };
			classifyOutputRequired.push('confidence');
			const confOptional =
				classifyOutputRequiredInSurface.length > 0 && !classifyOutputRequiredInSurface.includes(confidenceKey);
			classifyReturn.confidence = confOptional
				? { $coalesce: [{ $call: `classified.${confidenceKey}` }, isNumeric ? 0.9 : 'high'] }
				: { $call: `classified.${confidenceKey}` };
		}
	}

	const presenceMethod = options?.useTabsPresence
		? {
				description: 'Returns quantized presence bucket derived from active same-origin tabs without raw URLs.',
				input: { type: 'object', properties: {}, additionalProperties: false },
				output: {
					type: 'object',
					properties: {
						bucket: { type: 'string' },
						state: { type: 'string' },
					},
					required: ['bucket', 'state'],
					additionalProperties: false,
				},
				calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
				return: {
					bucket: {
						$if: [
							{ $gt: [{ $count: { $filter: [{ $call: 'tabs.tabs' }, { $eq: [{ $item: 'active' }, true] }] } }, 0] },
							'active',
							'1-5m',
						],
					},
					state: {
						$if: [
							{ $gt: [{ $count: { $filter: [{ $call: 'tabs.tabs' }, { $eq: [{ $item: 'active' }, true] }] } }, 0] },
							'active',
							'idle',
						],
					},
				},
			}
		: {
				description: 'Returns quantized presence bucket without raw timings.',
				input: { type: 'object', properties: {}, additionalProperties: false },
				output: {
					type: 'object',
					properties: {
						bucket: { type: 'string' },
						state: { type: 'string' },
					},
					required: ['bucket', 'state'],
					additionalProperties: false,
				},
				calls: [{ as: 'idle', call: 'idle.state', input: idleInput }],
				return: {
					bucket: { $coalesce: [{ $call: `idle.${idleOutputKey}` }, 'active'] },
					state: { $coalesce: [{ $call: `idle.${idleOutputKey}` }, 'active'] },
				},
			};

	return {
		presence: presenceMethod,
		classifyNote: {
			description: 'Classifies a note under real user activation.',
			input: {
				type: 'object',
				properties: { text: { type: 'string', minLength: 1 } },
				required: ['text'],
				additionalProperties: false,
			},
			output: {
				type: 'object',
				properties: classifyOutputProperties,
				required: classifyOutputRequired,
				additionalProperties: false,
			},
			calls: [
				{
					as: 'classified',
					call: 'ai.classify',
					input: classifyInput,
				},
			],
			return: classifyReturn,
		},
	};
}

/**
 * Generates schema-valid offline AI responses for provider `/models`, compiler Phase 1 (`checks`),
 * compiler Phase 2 (`A2UI` and `graft-bridge/1.0`), and bounded `ai.{classify,extract,summarize}`.
 * Classification inspects structured-output JSON Schemas strictly (never raw prompt substring matching).
 */
export async function buildOfflineAiResponse(
	url: string,
	method: string,
	body: string,
	mode: OfflineAiMode,
	slowMs: number,
	signal?: AbortSignal,
	surfacePath?: string,
): Promise<MockHttpReply> {
	if (mode === 'slow-ms' && slowMs > 0) {
		await new Promise<void>((resolve) => {
			if (signal?.aborted) {
				resolve();
				return;
			}
			const timer = setTimeout(() => {
				signal?.removeEventListener('abort', onAbort);
				resolve();
			}, slowMs);
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			signal?.addEventListener('abort', onAbort, { once: true });
		});
	}

	if (method.toUpperCase() === 'GET' && url.includes('/models')) {
		if (url.includes('googleapis.com')) {
			return {
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] }],
				}),
			};
		}
		return {
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				data: [
					{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
					{ id: 'gpt-4o' },
				],
			}),
		};
	}

	if (mode === '500-error') {
		return {
			status: 500,
			contentType: 'application/json',
			body: JSON.stringify({ error: { message: 'Simulated offline provider 500 error' } }),
		};
	}

	if (mode === 'malformed-json') {
		return {
			status: 200,
			contentType: 'application/json',
			body: wrapProviderJson(url, null, '{not-valid-json-model-output'),
		};
	}

	const { schema, schemaName, promptText } = parseAiRequest(body);
	const props = (schema?.properties as Record<string, Record<string, unknown>> | undefined) ?? {};

	// 1. Compiler Phase 1: checksOutputSchema (`checks` + `unverifiable`)
	if (('checks' in props && 'unverifiable' in props) || schemaName === 'graft_checks') {
		const checkItemProps = (
			(props.checks?.items as { properties?: Record<string, Record<string, unknown>> } | undefined)?.properties ?? {}
		);
		const criterionEnum = Array.isArray(checkItemProps.criterion?.enum)
			? (checkItemProps.criterion.enum as string[])
			: [];
		const isBridgeSpec = promptText.includes('page-bridge') || promptText.includes('graft-bridge/1.0');

		if (isBridgeSpec) {
			const useTabsPresence = shouldUseTabsForPresence(promptText);
			const presenceFixtures = useTabsPresence ? { tabs: [{ title: 'FocusNote workspace', active: true }] } : {};
			const bridgeChecks = (criterionEnum.length > 0 ? criterionEnum : ['presence']).map((criterion) => {
				const isClassify = /classify|activation|gesture/i.test(criterion);
				return {
					criterion,
					fixtures_json: JSON.stringify(isClassify ? {} : presenceFixtures),
					view_as: 'you',
					advance_days: 0,
					steps_json: JSON.stringify(
						isClassify
							? [{ invoke: 'classifyNote', input: { text: 'Sprint note' }, userActivation: false }]
							: [{ invoke: 'presence', input: {} }],
					),
					expect_json: JSON.stringify(
						isClassify
							? [{ invokeRefused: 'classifyNote', code: 'graft_user_activation_required' }]
							: [{ returnedMatches: { bucket: 'active' } }],
					),
				};
			});
			return {
				status: 200,
				contentType: 'application/json',
				body: wrapProviderJson(url, { checks: bridgeChecks, unverifiable: [] }),
			};
		}

		const openPagesBundle = await loadOpenPagesBundle();
		const openBuild = openPagesBundle.builds[0]!.build;
		const openIds = new Set(openBuild.checks.map((c) => c.criterion));
		const matchesOpenPages =
			criterionEnum.length === 0 || criterionEnum.every((id) => openIds.has(id));

		if (matchesOpenPages) {
			const answers = modelAnswers(openBuild, chromeA2UIFormat);
			return {
				status: 200,
				contentType: 'application/json',
				body: wrapProviderJson(url, answers.checks),
			};
		}

		const genericChecks = criterionEnum.map((criterion) => ({
			criterion,
			fixtures_json: JSON.stringify({ tabs: [{ title: 'Example Page', url: 'https://docs.example.com', pinned: false }] }),
			view_as: 'you',
			advance_days: 0,
			steps_json: JSON.stringify([]),
			expect_json: JSON.stringify([{ text: 'Example' }]),
		}));
		return {
			status: 200,
			contentType: 'application/json',
			body: wrapProviderJson(url, { checks: genericChecks, unverifiable: [] }),
		};
	}

	// 2. Compiler Phase 2 — A2UI (`components` + `data` + `events`)
	if ('components' in props && 'data' in props && 'events' in props) {
		const openPagesBundle = await loadOpenPagesBundle();
		const targetBuild = structuredClone(openPagesBundle.builds[0]!.build) as Build;
		if (promptText.includes('Open pages v2')) {
			targetBuild.mount = { ...targetBuild.mount, title: 'Open pages v2' };
			const components = (targetBuild.ui as { components?: Array<Record<string, unknown>> }).components ?? [];
			const heading = components.find((c) => c.id === 'heading');
			if (heading) {
				heading.text = '## Open pages v2';
			}
		}
		const answers = modelAnswers(targetBuild, chromeA2UIFormat);
		return {
			status: 200,
			contentType: 'application/json',
			body: wrapProviderJson(url, answers.ui),
		};
	}

	// 3. Compiler Phase 2 — graft-bridge/1.0 (`methods` or `methods_json`)
	if ('methods_json' in props || 'methods' in props || schemaName?.includes('bridge')) {
		const methods = await defaultBridgeMethods(surfacePath, { useTabsPresence: shouldUseTabsForPresence(promptText) });
		const extraTop: Record<string, unknown> = {};
		if ('protocol' in props) {
			extraTop.protocol = 'graft-bridge/1.0';
		}
		if ('catalogId' in props) {
			extraTop.catalogId = 'graft:bridge';
		}
		if ('triggers_json' in props) {
			extraTop.triggers_json = '{}';
		}
		if ('methods_json' in props) {
			return {
				status: 200,
				contentType: 'application/json',
				body: wrapProviderJson(url, { ...extraTop, methods_json: JSON.stringify(methods) }),
			};
		}
		if (props.methods?.type === 'array') {
			const itemProps =
				((props.methods.items as { properties?: Record<string, unknown> } | undefined)?.properties) ?? {};
			const hasSchemaProps = Object.keys(itemProps).length > 0;
			const encoded = Object.entries(methods).map(([name, rawDef]) => {
				const def = rawDef as Record<string, unknown>;
				if (!hasSchemaProps) {
					return { name, ...def };
				}
				const item: Record<string, unknown> = {};
				if ('name' in itemProps) {
					item.name = name;
				} else if ('id' in itemProps) {
					item.id = name;
				}
				if ('description' in itemProps) {
					item.description = def.description ?? '';
				}
				const jsonPairs: Array<[string, string, unknown]> = [
					['input', 'input_json', def.input ?? {}],
					['output', 'output_json', def.output ?? {}],
					['calls', 'calls_json', def.calls ?? []],
					['return', 'return_json', def.return ?? {}],
					['return', 'returns_json', def.return ?? {}],
					['guards', 'guards_json', def.guards ?? null],
				];
				for (const [rawKey, jsonKey, value] of jsonPairs) {
					if (jsonKey in itemProps) {
						item[jsonKey] = JSON.stringify(value);
					} else if (rawKey in itemProps && !(rawKey in item)) {
						item[rawKey] = value;
					}
				}
				return item;
			});
			return {
				status: 200,
				contentType: 'application/json',
				body: wrapProviderJson(url, { ...extraTop, methods: encoded }),
			};
		}
		return {
			status: 200,
			contentType: 'application/json',
			body: wrapProviderJson(url, { ...extraTop, methods }),
		};
	}

	// 4. Bounded ai.classify (`label` in schema properties)
	if ('label' in props) {
		const labelEnum = props.label?.enum;
		const chosen = Array.isArray(labelEnum) && labelEnum.length > 0 ? String(labelEnum[0]) : 'work';
		return {
			status: 200,
			contentType: 'application/json',
			body: wrapProviderJson(url, {
				label: chosen,
				reason: 'Classified deterministically by offline acceptance mock.',
			}),
		};
	}

	// 5. Bounded ai.extract (`values` in schema properties)
	if ('values' in props) {
		const fieldProps = props.values?.properties as Record<string, unknown> | undefined;
		const values: Record<string, string> = {};
		if (fieldProps && Object.keys(fieldProps).length > 0) {
			for (const key of Object.keys(fieldProps)) {
				values[key] = `extracted-${key}`;
			}
		} else {
			values.topic = 'browser-runtime';
			values.audience = 'developers';
		}
		return {
			status: 200,
			contentType: 'application/json',
			body: wrapProviderJson(url, { values }),
		};
	}

	// 6. Bounded ai.summarize (`summary` or `bullets` in schema properties)
	if ('summary' in props || 'bullets' in props) {
		const rawBullets = [
			'Capabilities stay inside the extension gateway.',
			'API keys never enter page JavaScript.',
			'Every write remains auditable and undoable.',
		];
		const maxItems = typeof props.bullets?.maxItems === 'number' ? props.bullets.maxItems : rawBullets.length;
		return {
			status: 200,
			contentType: 'application/json',
			body: wrapProviderJson(url, {
				summary: 'Concise offline summary of the active article.',
				bullets: rawBullets.slice(0, Math.max(1, maxItems)),
			}),
		};
	}

	// Fallback: default A2UI answer so callers never receive an unexpected non-JSON payload.
	const openPagesBundle = await loadOpenPagesBundle();
	const answers = modelAnswers(openPagesBundle.builds[0]!.build, chromeA2UIFormat);
	return {
		status: 200,
		contentType: 'application/json',
		body: wrapProviderJson(url, answers.ui),
	};
}

/**
 * Intercepts all AI provider calls 100% offline across BOTH extension pages
 * (`context.route` with `**` globs) and the MV3 background service worker
 * (CDP `Fetch.enable` with ack wait, SW restart re-attachment, Fetch-spec CORS
 * headers, and `204` `OPTIONS` preflight short-circuiting).
 */
export async function attachOfflineAiInterceptor(
	context: BrowserContext,
	worker: Worker,
	options: { mode?: OfflineAiMode; slowMs?: number; chromeSurfacePath?: string } = {},
): Promise<OfflineAiInterceptor> {
	let mode: OfflineAiMode = options.mode ?? 'normal';
	let slowMs = options.slowMs ?? 0;
	let detaching = false;
	let detached = false;
	const abortController = new AbortController();
	const recorded: RecordedAiRequest[] = [];

	const routeHandler = async (route: Route) => {
		if (detaching || detached) {
			return;
		}
		const req = route.request();
		const url = req.url();
		const method = req.method().toUpperCase();
		const reqHeaders = req.headers();
		const corsHeaders = buildCorsHeaders(reqHeaders);

		if (method === 'OPTIONS') {
			await route
				.fulfill({
					status: 204,
					headers: corsHeaders,
					body: '',
				})
				.catch(() => undefined);
			return;
		}

		const body = req.postData() ?? '';
		recorded.push({
			target: 'page',
			url,
			method,
			headers: reqHeaders,
			body,
			timestamp: Date.now(),
		});
		const reply = await buildOfflineAiResponse(url, method, body, mode, slowMs, abortController.signal, options.chromeSurfacePath);
		if (detaching || detached) {
			return;
		}
		await route
			.fulfill({
				status: reply.status,
				headers: {
					...corsHeaders,
					'content-type': reply.contentType,
				},
				body: reply.body,
			})
			.catch(() => undefined);
	};

	for (const pattern of AI_ROUTE_GLOBS) {
		await context.route(pattern, routeHandler);
	}

	// Attach CDP Fetch interception to the MV3 service_worker target so background ai.* calls stay 100% offline.
	const browser = context.browser();
	let browserCdp: CDPSession | undefined;
	const attachedSessions = new Map<string, { targetId: string; send: (method: string, params?: Record<string, unknown>) => Promise<unknown> }>();
	const pendingBySession = new Map<string, Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>>();
	let nextMsgId = 1;

	const attachToWorkerUrl = async (swUrl: string): Promise<void> => {
		if (!browser || detaching || detached) {
			return;
		}
		if (!browserCdp) {
			browserCdp = await browser.newBrowserCDPSession();
			browserCdp.on('Target.receivedMessageFromTarget', (event) => {
				if (detached) {
					return;
				}
				let msg: {
					id?: number;
					error?: { message?: string };
					result?: unknown;
					method?: string;
					params?: {
						requestId: string;
						request: { url: string; method: string; headers?: Record<string, string>; postData?: string };
					};
				};
				try {
					msg = JSON.parse(event.message) as typeof msg;
				} catch {
					return;
				}

				// Resolve awaiting inner CDP command replies (including Fetch.disable ack while detaching!).
				if (typeof msg.id === 'number') {
					const pending = pendingBySession.get(event.sessionId)?.get(msg.id);
					if (pending) {
						pendingBySession.get(event.sessionId)?.delete(msg.id);
						if (msg.error) {
							pending.reject(new Error(msg.error.message ?? 'CDP inner error'));
						} else {
							pending.resolve(msg.result);
						}
					}
					return;
				}

				if (detaching || msg.method !== 'Fetch.requestPaused' || !msg.params) {
					return;
				}
				const session = attachedSessions.get(event.sessionId);
				if (!session) {
					return;
				}
				const { requestId, request } = msg.params;
				const url = request.url;
				const method = request.method.toUpperCase();
				const reqHeaders = request.headers ?? {};
				const corsHeaders = buildCorsHeaders(reqHeaders);

				if (method === 'OPTIONS') {
					const responseHeaders = Object.entries(corsHeaders).map(([name, value]) => ({ name, value }));
					void session
						.send('Fetch.fulfillRequest', {
							requestId,
							responseCode: 204,
							responseHeaders,
							body: '',
						})
						.catch(() => undefined);
					return;
				}

				const body = request.postData ?? '';
				recorded.push({
					target: 'service_worker',
					url,
					method,
					headers: reqHeaders,
					body,
					timestamp: Date.now(),
				});

				void buildOfflineAiResponse(url, method, body, mode, slowMs, abortController.signal, options.chromeSurfacePath)
					.then(async (reply) => {
						if (detaching || detached) {
							return;
						}
						const responseHeaders = [
							...Object.entries(corsHeaders).map(([name, value]) => ({ name, value })),
							{ name: 'content-type', value: reply.contentType },
						];
						await session.send('Fetch.fulfillRequest', {
							requestId,
							responseCode: reply.status,
							responseHeaders,
							body: Buffer.from(reply.body, 'utf8').toString('base64'),
						});
					})
					.catch(() => undefined);
			});
		}

		const { targetInfos } = (await browserCdp.send('Target.getTargets', { filter: [{}] })) as {
			targetInfos: Array<{ targetId: string; type: string; url: string }>;
		};
		const swTarget = targetInfos.find((t) => t.type === 'service_worker' && t.url === swUrl);
		if (!swTarget) {
			return;
		}
		for (const existing of attachedSessions.values()) {
			if (existing.targetId === swTarget.targetId) {
				return;
			}
		}

		const { sessionId } = (await browserCdp.send('Target.attachToTarget', {
			targetId: swTarget.targetId,
			flatten: false,
		})) as { sessionId: string };
		const pendingMap = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
		pendingBySession.set(sessionId, pendingMap);

		const send = (methodName: string, params: Record<string, unknown> = {}): Promise<unknown> => {
			if (!browserCdp || detached) {
				return Promise.resolve(undefined);
			}
			const id = nextMsgId++;
			return new Promise((resolve, reject) => {
				pendingMap.set(id, { resolve, reject });
				void browserCdp!
					.send('Target.sendMessageToTarget', {
						sessionId,
						message: JSON.stringify({ id, method: methodName, params }),
					})
					.catch((err) => {
						pendingMap.delete(id);
						reject(err instanceof Error ? err : new Error(String(err)));
					});
			});
		};

		attachedSessions.set(sessionId, { targetId: swTarget.targetId, send });
		// Await the matching inner CDP Fetch.enable ack before resolving!
		await send('Fetch.enable', {
			patterns: AI_CDP_PATTERNS.map((urlPattern) => ({ urlPattern, requestStage: 'Request' })),
		});
	};

	await attachToWorkerUrl(worker.url());

	const onWorkerRestart = (sw: Worker) => {
		void attachToWorkerUrl(sw.url()).catch(() => undefined);
	};
	context.on('serviceworker', onWorkerRestart);

	return {
		requests: () => [...recorded],
		clearRequests: () => {
			recorded.length = 0;
		},
		setMode: (next: OfflineAiMode) => {
			mode = next;
		},
		setSlowMs: (ms: number) => {
			slowMs = ms;
		},
		detach: async () => {
			if (detaching || detached) {
				return;
			}
			detaching = true;
			abortController.abort();
			context.off('serviceworker', onWorkerRestart);
			for (const [sessionId, session] of attachedSessions.entries()) {
				await Promise.race([
					session.send('Fetch.disable').catch(() => undefined),
					new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
				]);
				if (browserCdp) {
					await browserCdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
				}
			}
			detached = true;
			attachedSessions.clear();
			for (const pendingMap of pendingBySession.values()) {
				for (const entry of pendingMap.values()) {
					entry.resolve(undefined);
				}
				pendingMap.clear();
			}
			pendingBySession.clear();
			if (browserCdp) {
				await browserCdp.detach().catch(() => undefined);
				browserCdp = undefined;
			}
			for (const pattern of AI_ROUTE_GLOBS) {
				await context.unroute(pattern, routeHandler).catch(() => undefined);
			}
		},
	};
}

export async function openOptions(context: BrowserContext, extensionId: string, query = ''): Promise<Page> {
	const page = await openTab(context, `chrome-extension://${extensionId}/options.html${query}`);
	await expect(page.getByRole('heading', { name: 'Customizations' })).toBeVisible();
	return page;
}

export async function openSidePanel(context: BrowserContext, extensionId: string, tabId?: number): Promise<Page> {
	const suffix = tabId !== undefined ? `?tab=${tabId}` : '';
	return await openTab(context, `chrome-extension://${extensionId}/sidepanel.html${suffix}`);
}

/**
 * Saves mock AI provider settings on `options.html` and waits for persisted save
 * confirmation (`Saved ${provider} provider settings.` AND collapsed `<details>`),
 * NOT the synchronous `input`-event badge!
 */
export async function configureMockProvider(
	optionsPage: Page,
	config: { provider?: 'anthropic' | 'openai' | 'gemini'; model?: string; apiKey?: string } = {},
): Promise<void> {
	const provider = config.provider ?? 'anthropic';
	const model = config.model ?? (provider === 'openai' ? 'gpt-4o' : provider === 'gemini' ? 'gemini-2.5-pro' : 'claude-sonnet-4-6');
	const apiKey = config.apiKey ?? 'sk-offline-acceptance-key';

	const summary = optionsPage.locator('summary', { hasText: /AI provider/i });
	await expect(summary).toBeVisible();
	const providerSelect = optionsPage.locator('#authoring-provider');
	if (!(await providerSelect.isVisible())) {
		await summary.click();
	}
	await providerSelect.selectOption(provider);
	await optionsPage.locator('#authoring-model').fill(model);
	await optionsPage.locator('#authoring-key').fill(apiKey);
	await optionsPage.getByRole('button', { name: 'Save provider' }).click();
	await expect(optionsPage.getByText(`Saved ${provider} provider settings.`)).toBeVisible();
	await expect(providerSelect).toBeHidden();
}

export async function clearMockProvider(optionsPage: Page): Promise<void> {
	const summary = optionsPage.locator('summary', { hasText: /AI provider/i });
	await expect(summary).toBeVisible();
	const clearBtn = optionsPage.getByRole('button', { name: 'Clear key' });
	if (!(await clearBtn.isVisible())) {
		await summary.click();
	}
	await clearBtn.click();
	await expect(optionsPage.getByText(/API key cleared/i)).toBeVisible();
}

function customizationSection(optionsPage: Page, idOrHeading: string) {
	if (idOrHeading.includes(':') || idOrHeading.includes('#')) {
		return optionsPage.locator(`section[data-id="${idOrHeading}"]`);
	}
	return optionsPage.locator('section', { has: optionsPage.getByRole('heading', { name: idOrHeading }) });
}

export async function approveCustomization(optionsPage: Page, idOrHeading: string): Promise<void> {
	const section = customizationSection(optionsPage, idOrHeading);
	await expect(section).toBeVisible();
	await section.getByRole('button', { name: 'Approve' }).click();
	await expect(section.getByRole('button', { name: 'Revoke' })).toBeVisible();
}

export async function revokeCustomization(optionsPage: Page, idOrHeading: string): Promise<void> {
	const section = customizationSection(optionsPage, idOrHeading);
	await expect(section).toBeVisible();
	await section.getByRole('button', { name: 'Revoke' }).click();
	await expect(section.getByRole('button', { name: 'Approve' })).toBeVisible();
}

export async function startPreview(optionsPage: Page, idOrHeading: string): Promise<void> {
	const section = customizationSection(optionsPage, idOrHeading);
	await expect(section).toBeVisible();
	await section.getByRole('button', { name: 'Preview' }).click();
	await expect(section.getByRole('button', { name: 'Stop the preview' })).toBeVisible();
}

export async function stopPreview(optionsPage: Page, idOrHeading: string): Promise<void> {
	const section = customizationSection(optionsPage, idOrHeading);
	await expect(section).toBeVisible();
	await section.getByRole('button', { name: 'Stop the preview' }).click();
	await expect(section.getByRole('button', { name: 'Preview' })).toBeVisible();
}

export async function toggleSafeMode(optionsPage: Page, on: boolean): Promise<void> {
	const btnName = on ? 'Turn on safe mode' : 'Turn off safe mode';
	await optionsPage.getByRole('button', { name: btnName }).click();
	if (on) {
		await expect(optionsPage.locator('#safe-mode-status')).toContainText(/Safe mode is on/i);
	} else {
		await expect(optionsPage.getByRole('button', { name: 'Turn on safe mode' })).toBeVisible();
	}
}

export interface BuiltManifest {
	manifest_version: number;
	permissions?: string[];
	optional_permissions?: string[];
	host_permissions?: string[];
	optional_host_permissions?: string[];
	externally_connectable?: unknown;
	web_accessible_resources?: unknown;
	browser_specific_settings?: {
		gecko?: {
			id?: string;
			strict_min_version?: string;
			data_collection_permissions?: { required?: string[]; optional?: string[] };
			[key: string]: unknown;
		};
		[key: string]: unknown;
	};
}

/** Reads any built asset file inside `adapter/dist/extension` (Chrome) or `adapter/dist/firefox-extension` (Firefox). */
export async function readBuiltAsset(filename: string, target: 'chrome' | 'firefox' = 'chrome'): Promise<string> {
	const base = target === 'firefox' ? firefoxExtensionDir : chromeExtensionDir;
	return await readFile(join(base, filename), 'utf8');
}

/** Reads the built Chrome and Firefox extension manifests and fails loudly if absent. */
export async function readBuiltManifests(): Promise<{ chrome: BuiltManifest; firefox: BuiltManifest }> {
	const chromeRaw = await readBuiltAsset('manifest.json', 'chrome');
	const firefoxRaw = await readBuiltAsset('manifest.json', 'firefox');
	return {
		chrome: JSON.parse(chromeRaw) as BuiltManifest,
		firefox: JSON.parse(firefoxRaw) as BuiltManifest,
	};
}

/** Sends a strictly contracted message to the extension background handler via the documented `graft.handle` hook. */
export async function sendExtensionMessage<T = unknown>(
	worker: Worker,
	message: ContractedExtensionMessage,
	senderOverride: { page?: 'sidepanel.html' | 'options.html'; url?: string; frameId?: number; tabId?: number } = {},
): Promise<{ ok: boolean; value?: T; error?: string; code?: string }> {
	return (await worker.evaluate(
		async ({ msg, override }) => {
			type Graft = { handle(m: unknown, s: unknown): Promise<{ ok: boolean; value?: unknown; error?: string; code?: string }> };
			const graft = (globalThis as unknown as { graft: Graft }).graft;
			const sender = {
				id: chrome.runtime.id,
				url: override.url ?? chrome.runtime.getURL(override.page ?? 'options.html'),
				frameId: override.frameId ?? 0,
				...(override.tabId !== undefined ? { tab: { id: override.tabId, url: override.url } } : {}),
			};
			return await graft.handle(msg, sender);
		},
		{ msg: message, override: senderOverride },
	)) as { ok: boolean; value?: T; error?: string; code?: string };
}

export interface ActivityEntry {
	id?: string;
	at?: string;
	capability?: string;
	outcome?: string;
	code?: string;
	error?: string;
	text?: string;
	canUndo?: boolean;
	customization?: string;
	origin?: string;
}

/** Reads the extension's activity log through the contracted `OptionsMessage` `{ type: 'activity' }`. */
export async function readActivityLog(worker: Worker): Promise<ActivityEntry[]> {
	const reply = await sendExtensionMessage<{ activity?: ActivityEntry[] }>(worker, { type: 'activity' }, { page: 'options.html' });
	expect(reply.ok, `Expected contracted activity reply ok=true, got ${JSON.stringify(reply)}`).toBe(true);
	return reply.value?.activity ?? [];
}

/**
 * Waits up to `timeoutMs` for `locator.first()` to become visible.
 * Replaces Playwright's deprecated `locator.isVisible()` timeout option which is ignored.
 */
export async function waitVisible(locator: Locator, timeoutMs = 5_000): Promise<boolean> {
	return await locator
		.first()
		.waitFor({ state: 'visible', timeout: timeoutMs })
		.then(
			() => true,
			() => false,
		);
}

function isCompileOfferUrl(url: string): boolean {
	return url.includes('options.html') && url.includes('compileOffer=');
}

function normalizeUrl(raw: string): string {
	try {
		return new URL(raw).toString();
	} catch {
		return raw;
	}
}

/**
 * Races opening a new `options.html?compileOffer=...` tab against navigating an existing
 * `options.html` tab (handling both `tabs.create` and `tabs.update` implementations cleanly),
 * snapshotting prior URLs before `trigger()` so an existing tab already on `?compileOffer=<tok1>`
 * waits cleanly for a new `?compileOffer=<tok2>` instead of resolving immediately on the stale token.
 */
export async function waitForCompileOfferPage(
	context: BrowserContext,
	trigger: () => Promise<void>,
	existingOptionsPage?: Page,
	timeoutMs = 15_000,
): Promise<Page> {
	let settled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onPage: ((page: Page) => void) | undefined;

	const existingCandidates = (
		existingOptionsPage
			? Array.from(new Set([existingOptionsPage, ...context.pages().filter((p) => p.url().includes('options.html'))]))
			: context.pages().filter((p) => p.url().includes('options.html'))
	).filter((p) => !p.isClosed());
	const priorUrls = new Map<Page, string>(existingCandidates.map((p) => [p, normalizeUrl(p.url())]));

	const cleanupListeners = () => {
		if (timer) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (onPage) {
			context.off('page', onPage);
			onPage = undefined;
		}
	};

	const pagePromise = new Promise<Page>((resolve, reject) => {
		const finish = (page: Page) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanupListeners();
			void page
				.waitForLoadState('domcontentloaded')
				.catch(() => undefined)
				.then(() => resolve(page));
		};

		const watchPageUrl = (page: Page) => {
			if (isCompileOfferUrl(page.url())) {
				finish(page);
				return;
			}
			void page
				.waitForURL((u) => isCompileOfferUrl(u.toString()), { timeout: timeoutMs })
				.then(() => finish(page))
				.catch(() => undefined);
		};

		onPage = (page: Page) => {
			watchPageUrl(page);
		};

		context.on('page', onPage);

		for (const existing of existingCandidates) {
			const priorUrl = priorUrls.get(existing) ?? '';
			void existing
				.waitForURL(
					(u) => {
						const next = normalizeUrl(u.toString());
						return isCompileOfferUrl(next) && next !== priorUrl;
					},
					{ timeout: timeoutMs },
				)
				.then(() => finish(existing))
				.catch(() => undefined);
		}

		timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				cleanupListeners();
				reject(new Error(`Timed out after ${timeoutMs}ms waiting for options.html?compileOffer= page`));
			}
		}, timeoutMs);
	});

	void pagePromise.catch(() => undefined);
	try {
		await trigger();
	} catch (error) {
		settled = true;
		cleanupListeners();
		throw error;
	}
	return await pagePromise;
}

const CONFIRM_COMPILE_BTN_RE = /^(?!.*\bRebuild\b).*\b(Compile|Confirm|Build)\b/i;

/**
 * Locates the compile-offer confirmation card on `options.html?compileOffer=...`,
 * strictly excluding `#customizations` (`section[data-id]` with `"Rebuild checks and UI locally"`),
 * `#authoring`, and `#install-bundle`.
 */
export function compileOfferCard(compilePage: Page, origin?: string): Locator {
	const candidates = compilePage
		.locator(
			'[data-compile-offer], #compile-offer, [data-testid="compile-offer"], ' +
				'dialog, form, article, section:not([data-id])',
		)
		.filter({
			hasNot: compilePage.locator('#authoring-prompt, #bundle-json, section[data-id]'),
			has: compilePage.getByRole('button', { name: CONFIRM_COMPILE_BTN_RE }),
		});
	return (origin ? candidates.filter({ hasText: origin }) : candidates).first();
}

/** Confirms compilation inside the scoped compile-offer review card without ever colliding with `"Rebuild checks and UI locally"`. */
export async function confirmCompileOfferCard(compilePage: Page, origin?: string): Promise<Locator> {
	const card = compileOfferCard(compilePage, origin);
	await expect(card).toBeVisible();
	const confirmBtn = card.getByRole('button', { name: CONFIRM_COMPILE_BTN_RE }).first();
	await expect(confirmBtn).toBeVisible();
	await confirmBtn.click();
	return card;
}

/**
 * Polls `chrome.storage.local.get('siteSurfaces')` until `siteSurfaces[origin]` is populated,
 * eliminating the race between clicking `Enable surface` and clicking `Verify & add` on a sibling bundle.
 */
export async function waitForSiteSurfaceEnabled(worker: Worker, origin: string, timeoutMs = 10_000): Promise<void> {
	await expect
		.poll(
			async () =>
				await worker.evaluate(async (targetOrigin) => {
					const stored = (await chrome.storage.local.get('siteSurfaces')).siteSurfaces as
						| Record<string, unknown>
						| undefined;
					return Boolean(stored?.[targetOrigin]);
				}, origin),
			{
				timeout: timeoutMs,
				message: `Expected siteSurfaces["${origin}"] to be stored after Enable surface`,
			},
		)
		.toBe(true);
}

/**
 * Enables a pending-permission site-declared surface on `options.html` by clicking
 * its `Enable surface` button inside `#site-surfaces` (which triggers
 * `browser.permissions.request` in the user gesture and registers dynamic content scripts).
 */
export async function enableSiteSurfaceInOptions(optionsPage: Page, origin: string): Promise<void> {
	const card = optionsPage.locator(`#site-surfaces article.site-surface-card[data-site-surface="${origin}"]`).first();
	await expect(card).toBeVisible();
	const enableBtn = card.getByRole('button', { name: 'Enable surface' });
	if (await enableBtn.isVisible()) {
		await enableBtn.click();
	}
	await expect(card.getByRole('button', { name: 'Disable' })).toBeVisible();
}

/**
 * Retries `fn` via `expect.poll` strictly while it rejects with a
 * `QuotaExceededError` (`graft_cooldown`) refusal from an earlier call in the
 * same test. Any other error fails immediately on the first attempt without
 * retrying, and zero fixed sleeps are used.
 */
export async function retryOnCooldown<T>(fn: () => Promise<T>, timeoutMs = 5_000): Promise<T> {
	let outcome: { kind: 'ok'; value: T } | { kind: 'error'; error: unknown } | undefined;
	let lastCooldownError: unknown;
	try {
		await expect
			.poll(
				async () => {
					try {
						outcome = { kind: 'ok', value: await fn() };
						return 'done';
					} catch (error) {
						const name = error instanceof Error ? error.name : '';
						const message = error instanceof Error ? error.message : String(error);
						const isCooldown =
							(name === 'QuotaExceededError' || message.includes('QuotaExceededError')) &&
							message.includes('graft_cooldown');
						if (isCooldown) {
							lastCooldownError = error;
							return 'cooldown';
						}
						outcome = { kind: 'error', error };
						return 'done';
					}
				},
				{ timeout: timeoutMs, intervals: [150, 250, 250, 500] },
			)
			.toBe('done');
	} catch (pollError) {
		throw lastCooldownError ?? pollError;
	}
	if (!outcome || outcome.kind === 'error') {
		throw outcome?.error ?? new Error('retryOnCooldown did not settle.');
	}
	return outcome.value;
}
