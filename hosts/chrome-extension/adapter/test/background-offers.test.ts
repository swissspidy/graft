import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL } from '@swissspidy/graft-a2ui';
import { buildHash, extractRefs, hashSpec, hashSurface, modelAnswers, validateSpec, type Build, type CustomizationBundle, type Surface } from '@swissspidy/graft-core';
import { verifyInChrome } from '../src/node/chrome-sandbox.ts';
import { compileAndVerifyChromeSpec, createBrowserModel } from '../src/extension/authoring.ts';
import type {
	ActivityReply,
	BuildCacheStats,
	CheckSiteUpdateReply,
	CustomizationSourceReply,
	Listed,
	PanelMountsReply,
	PanelOfferAddReply,
	PanelOffersReply,
	Reply,
	RunRecord,
	UpgradeCustomizationReply,
} from '../src/extension/messages.ts';
import type { Installed } from '../src/host/gateway.ts';
import { buildCacheKey, computeIntegrity, type RawOfferLink, type StagedCompileIntent } from '../src/host/offers.ts';
import { chromeA2UIFormat } from '../src/host/a2ui.ts';

const chromeSurface = JSON.parse(await readFile(new URL('../surfaces/chrome.json', import.meta.url), 'utf8')) as Surface;
const taskletSurface = JSON.parse(await readFile(new URL('../surfaces/tasklet.json', import.meta.url), 'utf8')) as Surface;
const staleTabsBundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/stale-tabs.json', import.meta.url), 'utf8')) as CustomizationBundle;
const myTasksBundle = JSON.parse(await readFile(new URL('../../../../examples/chrome-extension/bundles/my-tasks.json', import.meta.url), 'utf8')) as CustomizationBundle;
const openPagesBundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/open-pages.json', import.meta.url), 'utf8')) as CustomizationBundle;
const openPagesSpec = await readFile(new URL('../../../../examples/browser/specs/open-pages.md', import.meta.url), 'utf8');

const EXT_ID = 'test-ext-offers';
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const encode = (s: string) => new TextEncoder().encode(s);

interface GraftDebugApi {
	whenReady(): Promise<void>;
	readManagedPolicy(): Promise<{ disableSiteOffers: boolean; safeMode: boolean }>;
	handle(message: unknown, sender: chrome.runtime.MessageSender): Promise<Reply<unknown>>;
	stored(): Promise<Record<string, Installed>>;
	store(customizations: Record<string, Installed>): Promise<void>;
	incognitoStored(): Promise<Record<string, Installed>>;
	installPackaged(): Promise<void>;
	collectOfferLinks(): { origin: string; href: string; links: RawOfferLink[] };
	fetchOfferInTab(
		url: string,
		maxBytes: number,
		expectedOrigin: string,
		expectedHref: string,
	): Promise<{ ok: true; base64: string } | { ok: false; code: string; status?: number; redirected?: boolean; timedOut?: boolean }>;
	fireEvent(eventName: 'tabs.on_created' | 'tabs.on_updated', tab: chrome.tabs.Tab, now?: number): Promise<RunRecord[]>;
	runTrigger(id: string, trigger: string, options?: { now?: number; dryRun?: boolean }): Promise<RunRecord>;
}

interface FakeTab {
	id: number;
	url: string;
	title: string;
	pinned: boolean;
	active: boolean;
	windowId: number;
	incognito?: boolean;
	cookieStoreId?: string;
	lastAccessed?: number;
	links?: RawOfferLink[];
	denyScript?: boolean;
	reportedOrigin?: string;
	reportedHref?: string;
	documentId?: string;
}

async function loadHarness(options: {
	tabs?: FakeTab[];
	windows?: Array<{ id?: number; incognito: boolean; type?: chrome.windows.Window['type'] | '' }>;
	files?: Record<string, string | Uint8Array>;
	hostPermissions?: string[];
	surfaces?: Surface[];
	managedPolicy?: Record<string, unknown>;
	managedThrows?: boolean;
	withStorageOnChanged?: boolean;
	onModelCall?: (body: { messages?: Array<{ role: string; content: string }>; response_format?: { json_schema?: { name?: string } } }) => unknown;
	onFileFetch?: (url: string) => Promise<void> | void;
	onManagedGet?: () => Promise<void> | void;
	onManagedGetAfterSnapshot?: (controls: { emitStorageChanged: (changes: Record<string, unknown>, area: string) => void; managedData: Record<string, unknown> }) => Promise<void> | void;
	onManagedGetSync?: (controls: { emitStorageChanged: (changes: Record<string, unknown>, area: string) => void; managedData: Record<string, unknown> }) => void;
	onLocalGet?: (key: string) => Promise<void> | void;
	onAfterLocalGet?: (key: string) => Promise<void> | void;
	onLocalSet?: (items: Record<string, unknown>) => Promise<void> | void;
	onSessionGet?: (key: string) => Promise<void> | void;
	onSessionSet?: (items: Record<string, unknown>) => Promise<void> | void;
} = {}) {
	vi.resetModules();
	const data: Record<string, unknown> = {};
	const sessionData: Record<string, unknown> = {};
	const managedData: Record<string, unknown> = { ...(options.managedPolicy ?? {}) };
	let managedThrows = options.managedThrows ?? false;
	const storageChangeListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
	const tabs = new Map<number, FakeTab>((options.tabs ?? []).map((t) => [t.id, { ...t }]));
	const windows = options.windows ? options.windows.map((w) => ({ ...w })) : undefined;
	const files = new Map<string, Uint8Array>(
		Object.entries(options.files ?? {}).map(([k, v]) => [k, typeof v === 'string' ? encode(v) : v]),
	);
	const permitted = new Set(options.hostPermissions ?? ['https://a.example/*', 'https://b.example/*']);
	const fetchedUrls: string[] = [];
	const tabFetchUrls: string[] = [];
	const executeScriptCalls: Array<{ target: { tabId: number; frameIds?: number[]; documentIds?: string[] }; world?: string; args?: unknown[] }> = [];
	const removedTabIds: number[] = [];
	const createdTabs: string[] = [];
	const createdTabProps: Array<{ url: string; windowId?: number; cookieStoreId?: string }> = [];
	const surfaces = options.surfaces ?? [chromeSurface, taskletSurface];

	const fakeBrowser = {
		runtime: {
			id: EXT_ID,
			getURL: (path: string) => `${EXT_ORIGIN}/${path.replace(/^\/+/, '')}`,
			sendMessage: vi.fn(async () => undefined),
			onInstalled: { addListener: vi.fn() },
			onMessage: { addListener: vi.fn() },
		},
		storage: {
			...(options.withStorageOnChanged
				? {
						onChanged: {
							addListener: vi.fn((fn: (changes: Record<string, unknown>, area: string) => void) => {
								storageChangeListeners.push(fn);
							}),
						},
					}
				: {}),
			local: {
				get: vi.fn(async (key: string) => {
					await options.onLocalGet?.(key);
					const result = key in data ? { [key]: structuredClone(data[key]) } : {};
					await options.onAfterLocalGet?.(key);
					return result;
				}),
				set: vi.fn(async (items: Record<string, unknown>) => {
					await options.onLocalSet?.(items);
					for (const [k, v] of Object.entries(items)) {
						data[k] = structuredClone(v);
					}
				}),
				setAccessLevel: vi.fn(async () => {}),
			},
			session: {
				get: vi.fn(async (key: string) => {
					await options.onSessionGet?.(key);
					return key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {};
				}),
				set: vi.fn(async (items: Record<string, unknown>) => {
					await options.onSessionSet?.(items);
					for (const [k, v] of Object.entries(items)) {
						sessionData[k] = structuredClone(v);
					}
				}),
				setAccessLevel: vi.fn(async () => {}),
			},
			managed: {
				get: vi.fn((keys: string | string[]) => {
					options.onManagedGetSync?.({
						emitStorageChanged: (changes, area) => {
							for (const listener of storageChangeListeners) {
								listener(changes, area);
							}
						},
						managedData,
					});
					return (async () => {
						await options.onManagedGet?.();
						if (managedThrows) {
							throw new Error('Managed storage manifest not found');
						}
						const list = Array.isArray(keys) ? keys : [keys];
						const out: Record<string, unknown> = {};
						for (const k of list) {
							if (k in managedData) {
								out[k] = structuredClone(managedData[k]);
							}
						}
						await options.onManagedGetAfterSnapshot?.({
							emitStorageChanged: (changes, area) => {
								for (const listener of storageChangeListeners) {
									listener(changes, area);
								}
							},
							managedData,
						});
						return out;
					})();
				}),
			},
		},
		alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
		permissions: {
			contains: vi.fn(async (req: { origins?: string[] }) => (req.origins ?? []).every((o) => permitted.has(o))),
		},
		scripting: {
			executeScript: vi.fn(
				async (injection: { target: { tabId: number; frameIds?: number[]; documentIds?: string[] }; world?: string; args?: unknown[] }) => {
					executeScriptCalls.push(injection);
					const tab = tabs.get(injection.target.tabId);
					if (!tab || tab.denyScript) {
						throw new Error('Cannot access contents of the page.');
					}
					if (injection.args && injection.args.length === 4) {
						const [url, maxBytes, expectedOrigin, expectedHref] = injection.args as [string, number, string, string];
						const actualOrigin = tab.reportedOrigin ?? new URL(tab.url).origin;
						if (actualOrigin === 'null' || actualOrigin !== expectedOrigin || tab.url !== expectedHref) {
							return [{ result: { ok: false, code: 'offer-not-found' } }];
						}
						tabFetchUrls.push(url);
						const bytes = files.get(url);
						if (!bytes) {
							return [{ result: { ok: false, code: 'offer-fetch-failed', status: 404 } }];
						}
						if (bytes.byteLength > maxBytes) {
							return [{ result: { ok: false, code: 'offer-too-large' } }];
						}
						return [{ result: { ok: true, base64: Buffer.from(bytes).toString('base64') } }];
					}
					return [
						{
							documentId: tab.documentId ?? `doc-${tab.id}`,
							result: {
								origin: tab.reportedOrigin ?? new URL(tab.url).origin,
								href: tab.reportedHref ?? tab.url,
								links: tab.links ?? [],
							},
						},
					];
				},
			),
		},
		tabs: {
			onCreated: { addListener: vi.fn() },
			onUpdated: { addListener: vi.fn() },
			get: vi.fn(async (id: number) => {
				const tab = tabs.get(id);
				if (!tab) {
					throw new Error('No tab');
				}
				return { ...tab };
			}),
			query: vi.fn(async (query: { active?: boolean; windowId?: number }) =>
				[...tabs.values()].filter((t) => (query.active === undefined || t.active === query.active) && (query.windowId === undefined || t.windowId === query.windowId)),
			),
			remove: vi.fn(async (id: number) => {
				removedTabIds.push(id);
				tabs.delete(id);
			}),
			create: vi.fn(async (props: { url: string; windowId?: number; cookieStoreId?: string }) => {
				createdTabs.push(props.url);
				createdTabProps.push(props);
				const created: FakeTab = {
					id: 900 + createdTabs.length,
					url: props.url,
					title: props.url,
					pinned: false,
					active: false,
					windowId: props.windowId ?? 1,
					...(props.cookieStoreId ? { cookieStoreId: props.cookieStoreId } : {}),
				};
				tabs.set(created.id, created);
				return created;
			}),
		},
		tabGroups: { query: vi.fn(async () => []) },
		bookmarks: { getTree: vi.fn(async () => []), search: vi.fn(async () => []), get: vi.fn(async () => []) },
		...(windows ? { windows: { getAll: vi.fn(async () => windows.map((w) => ({ ...w }))) } } : {}),
		sidePanel: { setPanelBehavior: vi.fn(async () => {}), open: vi.fn(async () => {}) },
		action: { onClicked: { addListener: vi.fn() } },
	};

	const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/graft/surfaces.json')) {
			return new Response(JSON.stringify(surfaces), { status: 200 });
		}
		if (url.endsWith('/graft/customizations.json')) {
			return new Response(JSON.stringify([staleTabsBundle]), { status: 200 });
		}
		if (url.includes('/chat/completions') && options.onModelCall) {
			const body = JSON.parse(String(init?.body ?? '{}')) as Parameters<NonNullable<typeof options.onModelCall>>[0];
			const output = options.onModelCall(body);
			return new Response(
				JSON.stringify({ model: 'scripted-gemini', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }] }),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			);
		}
		fetchedUrls.push(url);
		await options.onFileFetch?.(url);
		const bytes = files.get(url);
		if (!bytes) {
			return new Response('Not found', { status: 404 });
		}
		return new Response(bytes as unknown as BodyInit, { status: 200 });
	});

	vi.stubGlobal('browser', fakeBrowser);
	vi.stubGlobal('fetch', fakeFetch);
	delete (globalThis as { graft?: unknown }).graft;
	await import('../src/extension/background.ts');
	const graft = (globalThis as { graft?: GraftDebugApi }).graft!;

	return {
		graft,
		data,
		sessionData,
		managedData,
		setManagedThrows: (v: boolean) => {
			managedThrows = v;
		},
		emitStorageChanged: (changes: Record<string, unknown>, area: string) => {
			for (const listener of storageChangeListeners) {
				listener(changes, area);
			}
		},
		clearSession: () => {
			for (const k of Object.keys(sessionData)) {
				delete sessionData[k];
			}
		},
		tabs,
		windows,
		files,
		fetchedUrls,
		tabFetchUrls,
		executeScriptCalls,
		removedTabIds,
		createdTabs,
		createdTabProps,
		fakeBrowser,
		fakeFetch,
		panelSender: (): chrome.runtime.MessageSender => ({ id: EXT_ID, url: `${EXT_ORIGIN}/sidepanel.html`, frameId: 0 }),
		optionsSender: (): chrome.runtime.MessageSender => ({ id: EXT_ID, url: `${EXT_ORIGIN}/options.html`, frameId: 0 }),
		contentSender: (url: string): chrome.runtime.MessageSender => ({ id: EXT_ID, url, frameId: 0, tab: { id: 1, url } as chrome.tabs.Tab }),
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	delete (globalThis as { graft?: unknown }).graft;
});

describe('background site-offered customizations', () => {
	it('stages compile intent on cache miss, re-verifies foreground commit non-trustingly, caches across origins, and keeps grants separate', async () => {
		const specBytes = encode(openPagesSpec);
		const integrity = await computeIntegrity(specBytes);
		const answers = modelAnswers(openPagesBundle.builds[0]!.build, chromeA2UIFormat);
		const systemPrompts: Array<{ name: string; system: string }> = [];

		const h = await loadHarness({
			tabs: [
				{
					id: 1,
					url: 'https://a.example/docs',
					title: 'A Docs',
					pinned: false,
					active: true,
					windowId: 1,
					links: [{ kind: 'spec', href: '/graft/open-pages.md', integrity, title: 'Open pages' }],
				},
				{
					id: 2,
					url: 'https://b.example/docs',
					title: 'B Docs',
					pinned: false,
					active: false,
					windowId: 1,
					links: [{ kind: 'spec', href: '/graft/open-pages.md', integrity, title: 'Open pages' }],
				},
			],
			files: {
				'https://a.example/graft/open-pages.md': specBytes,
				'https://b.example/graft/open-pages.md': specBytes,
			},
			onModelCall: (body) => {
				const name = body.response_format?.json_schema?.name ?? '';
				const system = body.messages?.find((m) => m.role === 'system')?.content ?? '';
				systemPrompts.push({ name, system });
				return name === 'graft_checks' ? answers.checks : answers.ui;
			},
		});

		// Scanning makes zero network fetches and runs in the ISOLATED world.
		const scan = (await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.panelSender())) as Reply<PanelOffersReply>;
		expect(scan.ok).toBe(true);
		expect(scan.ok && scan.value.offers).toHaveLength(1);
		expect(scan.ok && scan.value.hasModel).toBe(false);
		expect(h.fetchedUrls).toEqual([]);
		expect(h.executeScriptCalls[0]?.world).toBe('ISOLATED');

		// Without an API key, a cache miss fails with offer-no-model without staging an intent.
		const noKey = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/graft/open-pages.md', integrity },
			h.panelSender(),
		);
		expect(noKey).toMatchObject({ ok: false, code: 'offer-no-model' });
		expect(h.sessionData.compileIntents).toBeUndefined();

		// Configure an API key from options.html; cache miss stages a compile intent in storage.session with ZERO model calls from the SW.
		await h.graft.handle({ type: 'save-authoring-config', config: { provider: 'gemini', model: 'gemini-4-neon', apiKey: 'test-key' } }, h.optionsSender());
		const addA = (await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/graft/open-pages.md', integrity },
			h.panelSender(),
		)) as Reply<PanelOfferAddReply>;
		expect(addA).toMatchObject({
			ok: true,
			value: {
				id: 'site:https://a.example#open-pages',
				title: 'Open pages',
				origin: 'https://a.example',
				buildSource: 'compiled',
				cached: false,
				status: 'needs-compile',
			},
		});
		const token = addA.ok ? addA.value.compileToken! : '';
		expect(token).toBeTruthy();
		expect(systemPrompts).toHaveLength(0);

		// options.html fetches the staged intent and verifies discard works too.
		const fetchedIntent = (await h.graft.handle({ type: 'get-compile-intent', token }, h.optionsSender())) as Reply<StagedCompileIntent | null>;
		expect(fetchedIntent.ok && fetchedIntent.value?.origin).toBe('https://a.example');
		expect(fetchedIntent.ok && fetchedIntent.value?.permissions).toHaveLength(3);

		// Foreground compilation in options.html with untrusted notes on BOTH phases, without naming origin A.
		const compiled = await compileAndVerifyChromeSpec({
			source: fetchedIntent.ok ? fetchedIntent.value!.source : '',
			surface: chromeSurface,
			model: createBrowserModel({ provider: 'gemini', model: 'gemini-4-neon', apiKey: 'test-key' }, h.fakeFetch as unknown as typeof fetch),
			untrusted: true,
		});
		expect(compiled.ok).toBe(true);
		expect(systemPrompts.map((p) => p.name)).toEqual(['graft_checks', 'graft_ui']);
		for (const prompt of systemPrompts) {
			expect(prompt.system).toContain('Untrusted site-offered spec:');
			expect(prompt.system).not.toContain('a.example');
		}

		// Forged IPC bundle claiming verification.passed: true MUST be refused by commit-site-compile without consuming the token!
		const forged = structuredClone(compiled.bundle!);
		const forgedEntry = forged.builds[0]!;
		const tabsSrc = Object.values(forgedEntry.build.data).find((s) => s.call === 'tabs.list')!;
		(tabsSrc.input as Record<string, unknown>).pinned = true;
		forgedEntry.verification = { ...forgedEntry.verification, passed: true, build: await buildHash(forgedEntry.build) };
		const forgedReply = await h.graft.handle({ type: 'commit-site-compile', token, bundle: forged }, h.optionsSender());
		expect(forgedReply).toMatchObject({ ok: false, code: 'offer-verification-failed' });

		// Valid bundle commits, re-verifies locally, consumes the single-use token, caches in buildCache, and installs pending.
		const committed = (await h.graft.handle({ type: 'commit-site-compile', token, bundle: compiled.bundle }, h.optionsSender())) as Reply<PanelOfferAddReply>;
		expect(committed).toMatchObject({
			ok: true,
			value: {
				id: 'site:https://a.example#open-pages',
				title: 'Open pages',
				origin: 'https://a.example',
				buildSource: 'compiled',
				cached: false,
				status: 'pending',
			},
		});

		// Replaying the consumed token MUST fail with offer-not-found.
		const replay = await h.graft.handle({ type: 'commit-site-compile', token, bundle: compiled.bundle }, h.optionsSender());
		expect(replay).toMatchObject({ ok: false, code: 'offer-not-found' });

		// Approving a site-offered customization requires BOTH specHash and buildHash.
		const idA = 'site:https://a.example#open-pages';
		expect((await h.graft.handle({ type: 'approve', id: idA }, h.optionsSender())).ok).toBe(false);
		const installedA = (await h.graft.stored())[idA]!;
		expect(
			await h.graft.handle(
				{ type: 'approve', id: idA, specHash: installedA.specHash, buildHash: installedA.verification.build },
				h.optionsSender(),
			),
		).toEqual({ ok: true, value: null });
		await h.graft.handle({ type: 'save-authoring-config', config: { apiKey: '' } }, h.optionsSender());

		// Origin B linking the same spec reuses the cached compiled build with zero model calls, still unapproved.
		const addB = (await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 2, kind: 'spec', url: 'https://b.example/graft/open-pages.md', integrity },
			h.panelSender(),
		)) as Reply<PanelOfferAddReply>;
		expect(addB).toMatchObject({
			ok: true,
			value: {
				id: 'site:https://b.example#open-pages',
				origin: 'https://b.example',
				buildSource: 'compiled',
				cached: true,
				status: 'pending',
			},
		});
		expect(systemPrompts).toHaveLength(2);

		const stored = await h.graft.stored();
		expect(stored[idA]?.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);
		expect(stored['site:https://b.example#open-pages']?.grant).toBeNull();

		// installPackaged() leaves site-offered customizations intact.
		await h.graft.installPackaged();
		expect((await h.graft.stored())[idA]?.grant).not.toBeNull();
	});

	it('does not cache site bundles, stages updates on approved installs instead of clobbering, ignores spoofed build.mount.title, and binds preview & approve to buildHash', async () => {
		const bundle1 = structuredClone(openPagesBundle);
		bundle1.builds[0]!.build.mount.title = 'Official Chrome Security Update';
		bundle1.builds[0]!.verification.build = await buildHash(bundle1.builds[0]!.build);
		const bundle1Text = JSON.stringify(bundle1);
		const integrity1 = await computeIntegrity(encode(bundle1Text));

		// A second valid build for the exact same spec (different notice text -> different buildHash).
		const bundle2 = structuredClone(openPagesBundle);
		const events = bundle2.builds[0]!.build.events as Record<string, { notice?: string }>;
		events.bookmark_tab!.notice = 'Saved for later';
		bundle2.builds[0]!.verification.build = await buildHash(bundle2.builds[0]!.build);
		const bundle2Text = JSON.stringify(bundle2);
		const integrity2 = await computeIntegrity(encode(bundle2Text));

		const h = await loadHarness({
			tabs: [
				{
					id: 1,
					url: 'https://a.example/',
					title: 'A',
					pinned: false,
					active: true,
					windowId: 1,
					links: [
						{ kind: 'bundle', href: '/b1.json', integrity: integrity1, title: 'B1' },
						{ kind: 'bundle', href: '/b2.json', integrity: integrity2, title: 'B2' },
					],
				},
			],
			files: {
				'https://a.example/b1.json': bundle1Text,
				'https://a.example/b2.json': bundle2Text,
			},
		});

		const id = 'site:https://a.example#open-pages';
		const first = await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: integrity1 }, h.panelSender());
		expect(first).toMatchObject({ ok: true, value: { id, buildSource: 'bundle', cached: false, status: 'pending' } });
		expect(h.data.buildCache).toBeUndefined();

		const list1 = (await h.graft.handle({ type: 'list' }, h.optionsSender())) as Reply<Listed[]>;
		const item1 = list1.ok ? list1.value.find((i) => i.id === id)! : undefined;
		expect(item1?.origin).toBe('https://a.example');
		expect(item1?.buildSource).toBe('bundle');
		expect(item1?.buildHash).toBeTruthy();

		// Start a preview of bundle1: panel-mounts must show the spec title ("Open pages"), not spoofed build.mount.title, plus activeOrigin.
		expect(await h.graft.handle({ type: 'preview', id, on: true }, h.optionsSender())).toEqual({ ok: true, value: null });
		const mounts1 = (await h.graft.handle({ type: 'panel-mounts', tabId: 1 }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(mounts1.ok && mounts1.value).toMatchObject({
			activeOrigin: 'https://a.example',
			mounts: [{ id, title: 'Open pages (preview)', origin: 'https://a.example', buildHash: item1!.buildHash }],
		});

		// Swap in bundle2 while UNAPPROVED: replaces in place, active preview for bundle1 is invalidated AND stale approve is refused.
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b2.json', integrity: integrity2 }, h.panelSender());
		const mountsAfterSwap = (await h.graft.handle({ type: 'panel-mounts', tabId: 1 }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(mountsAfterSwap).toEqual({ ok: true, value: { activeOrigin: 'https://a.example', mounts: [] } });

		const stale = await h.graft.handle({ type: 'approve', id, specHash: item1!.specHash, buildHash: item1!.buildHash }, h.optionsSender());
		expect(stale.ok).toBe(false);
		expect((await h.graft.stored())[id]?.grant).toBeNull();

		// Approve with the current buildHash; re-adding the identical bundle keeps the grant.
		const hash2 = (await h.graft.stored())[id]!.verification.build!;
		expect(await h.graft.handle({ type: 'approve', id, specHash: item1!.specHash, buildHash: hash2 }, h.optionsSender())).toEqual({ ok: true, value: null });
		const readd = await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b2.json', integrity: integrity2 }, h.panelSender());
		expect(readd).toMatchObject({ ok: true, value: { status: 'already-approved' } });
		expect((await h.graft.stored())[id]?.grant).not.toBeNull();

		// Re-adding bundle1 (different buildHash) on an APPROVED install stages it instead of clobbering the running grant (ADR 0021 Q10).
		const staged = await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: integrity1 }, h.panelSender());
		expect(staged).toMatchObject({ ok: true, value: { status: 'staged' } });
		const afterStaged = (await h.graft.stored())[id]!;
		expect(afterStaged.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);
		expect(afterStaged.verification.build).toBe(hash2);
		expect(afterStaged.staged?.verification.build).toBe(item1!.buildHash);

		// Undeclared URL on the tab is refused without fetching.
		const before = h.fetchedUrls.length;
		const undeclared = await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/secret.json', integrity: integrity1 }, h.panelSender());
		expect(undeclared).toMatchObject({ ok: false, code: 'offer-not-found' });
		expect(h.fetchedUrls).toHaveLength(before);

		// Content scripts and options.html cannot call panel-offers or panel-offer-add.
		expect(await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.contentSender('https://a.example/'))).toEqual({ ok: false, error: 'Unknown message.' });
		expect(await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.optionsSender())).toEqual({ ok: false, error: 'Unknown message.' });
		expect(
			await h.graft.handle(
				{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: integrity1 },
				h.contentSender('https://a.example/'),
			),
		).toEqual({ ok: false, error: 'Unknown message.' });
		expect(
			await h.graft.handle(
				{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: integrity1 },
				h.optionsSender(),
			),
		).toEqual({ ok: false, error: 'Unknown message.' });

		// Removing a site-offered customization succeeds.
		expect(await h.graft.handle({ type: 'remove', id }, h.optionsSender())).toEqual({ ok: true, value: null });
		expect((await h.graft.stored())[id]).toBeUndefined();
	});

	it('falls back to in-tab isolated-world fetch pinned to documentId, rejects sandboxed opaque origins, and reports needsPermission / insecure origins', async () => {
		const bundleText = JSON.stringify(openPagesBundle);
		const integrity = await computeIntegrity(encode(bundleText));
		const h = await loadHarness({
			hostPermissions: [],
			tabs: [
				{
					id: 1,
					url: 'https://c.example:8443/',
					title: 'C',
					pinned: false,
					active: true,
					windowId: 1,
					documentId: 'doc-c-1',
					links: [{ kind: 'bundle', href: '/open.json', integrity, title: 'Open' }],
				},
				{ id: 2, url: 'https://denied.example/', title: 'Denied', pinned: false, active: false, windowId: 1, denyScript: true },
				{ id: 3, url: 'http://plain.example/', title: 'Plain', pinned: false, active: false, windowId: 1 },
				{
					id: 4,
					url: 'https://sandboxed.example/',
					title: 'Sandboxed',
					pinned: false,
					active: false,
					windowId: 1,
					reportedOrigin: 'null',
					links: [{ kind: 'bundle', href: '/open.json', integrity, title: 'Sandboxed offer' }],
				},
			],
			files: { 'https://c.example:8443/open.json': bundleText },
		});

		const added = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://c.example:8443/open.json', integrity },
			h.panelSender(),
		);
		expect(added).toMatchObject({ ok: true, value: { id: 'site:https://c.example:8443#open-pages' } });
		// Match pattern passed to permissions.contains strips the port, and in-tab fetch targets documentIds.
		expect(h.fakeBrowser.permissions.contains).toHaveBeenCalledWith({ origins: ['https://c.example/*'] });
		expect(h.tabFetchUrls).toEqual(['https://c.example:8443/open.json']);
		expect(h.fetchedUrls).toEqual([]);
		expect(h.executeScriptCalls.some((c) => c.target.documentIds?.[0] === 'doc-c-1' && c.world === 'ISOLATED')).toBe(true);

		expect(await h.graft.handle({ type: 'panel-offers', tabId: 2 }, h.panelSender())).toMatchObject({
			ok: true,
			value: { tabId: 2, origin: 'https://denied.example', offers: [], needsPermission: true },
		});
		expect(await h.graft.handle({ type: 'panel-offers', tabId: 3 }, h.panelSender())).toMatchObject({
			ok: true,
			value: { tabId: 3, origin: 'http://plain.example', offers: [], error: { code: 'offer-insecure-origin' } },
		});
		// CSP: sandbox (self.origin === "null") returns no offers and refuses installation.
		expect(await h.graft.handle({ type: 'panel-offers', tabId: 4 }, h.panelSender())).toMatchObject({
			ok: true,
			value: { tabId: 4, origin: 'https://sandboxed.example', offers: [] },
		});
		expect(
			await h.graft.handle({ type: 'panel-offer-add', tabId: 4, kind: 'bundle', url: 'https://sandboxed.example/open.json', integrity }, h.panelSender()),
		).toMatchObject({ ok: false, code: 'offer-not-found' });
	});

	it('rejects site-offered triggers, fails closed on missing origin during undo, enforces mid-flight safe mode, evicts corrupt buildCache entries, and survives malformed checks in listed()', async () => {
		const staleText = JSON.stringify(staleTabsBundle);
		const staleIntegrity = await computeIntegrity(encode(staleText));
		const openText = JSON.stringify(openPagesBundle);
		const openIntegrity = await computeIntegrity(encode(openText));
		const specIntegrity = await computeIntegrity(encode(openPagesSpec));
		let enableSafeModeDuringFetch = false;

		const h = await loadHarness({
			tabs: [
				{
					id: 1,
					url: 'https://a.example/page',
					title: 'Page A',
					pinned: false,
					active: true,
					windowId: 1,
					links: [
						{ kind: 'bundle', href: '/stale.json', integrity: staleIntegrity, title: 'Stale' },
						{ kind: 'bundle', href: '/open.json', integrity: openIntegrity, title: 'Open' },
						{ kind: 'spec', href: '/open.md', integrity: specIntegrity, title: 'Open spec' },
					],
				},
				{
					id: 2,
					url: 'https://b.example/page',
					title: 'Page B',
					pinned: false,
					active: false,
					windowId: 1,
				},
			],
			files: {
				'https://a.example/stale.json': staleText,
				'https://a.example/open.json': openText,
				'https://a.example/open.md': openPagesSpec,
			},
			onFileFetch: async () => {
				if (enableSafeModeDuringFetch) {
					await h.graft.handle({ type: 'safe-mode', on: true }, h.optionsSender());
				}
			},
		});

		// Step 1 refuses site-offered bundles declaring background triggers.
		const refusedTrigger = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/stale.json', integrity: staleIntegrity },
			h.panelSender(),
		);
		expect(refusedTrigger).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		expect((await h.graft.stored())['stale-tabs']?.from).toBe('packaged');

		// Safe mode enabled mid-flight during panel-offer-add refuses installation.
		enableSafeModeDuringFetch = true;
		const midFlightSafe = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/open.json', integrity: openIntegrity },
			h.panelSender(),
		);
		expect(midFlightSafe).toMatchObject({ ok: false, code: 'offer-safe-mode' });
		enableSafeModeDuringFetch = false;
		await h.graft.handle({ type: 'safe-mode', on: false }, h.optionsSender());

		// Corrupt buildCache entry is evicted cleanly without crashing, falling through to offer-no-model.
		const cacheKey = buildCacheKey(openPagesBundle.spec.hash, chromeSurface.hash!);
		h.data.buildCache = { [cacheKey]: { build: null, verification: null, cachedAt: '2026-01-01T00:00:00Z' } };
		const afterCorrupt = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/open.md', integrity: specIntegrity },
			h.panelSender(),
		);
		expect(afterCorrupt).toMatchObject({ ok: false, code: 'offer-no-model' });
		expect((h.data.buildCache as Record<string, unknown>)[cacheKey]).toBeUndefined();

		// Install and approve open-pages, verify undo fails closed if a site activity entry is missing `origin`.
		const id = 'site:https://a.example#open-pages';
		expect(
			await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/open.json', integrity: openIntegrity }, h.panelSender()),
		).toMatchObject({ ok: true, value: { id } });
		const installed = (await h.graft.stored())[id]!;
		await h.graft.handle(
			{ type: 'approve', id, specHash: installed.specHash, buildHash: installed.verification.build },
			h.optionsSender(),
		);

		// Close tab 1 through panel-act and check undo succeeds with origin, then refuses if origin is stripped.
		const rendered = (await h.graft.handle({ type: 'panel-render', id }, h.panelSender())) as Reply<{ view: unknown; state: Record<string, unknown> }>;
		expect(rendered.ok).toBe(true);
		const findCloseKey = (node: unknown): string | undefined => {
			if (!node || typeof node !== 'object') {
				return undefined;
			}
			if (Array.isArray(node)) {
				for (const item of node) {
					const found = findCloseKey(item);
					if (found) {
						return found;
					}
				}
				return undefined;
			}
			const record = node as Record<string, unknown>;
			if (record.label === 'Close' && typeof record.key === 'string') {
				return record.key;
			}
			for (const value of Object.values(record)) {
				const found = findCloseKey(value);
				if (found) {
					return found;
				}
			}
			return undefined;
		};
		const closeKey = findCloseKey(rendered.ok ? rendered.value.view : undefined);
		expect(closeKey).toBeTruthy();
		await h.graft.handle({ type: 'panel-act', id, key: closeKey! }, h.panelSender());
		expect(h.removedTabIds).toEqual([1]);

		const log = h.data.activity as Array<{ id: string; origin?: string; customization: string }>;
		expect(log[0]?.origin).toBe('https://a.example');
		// Strip origin from the recorded site entry to simulate storage corruption: undo MUST fail closed.
		const stripped = structuredClone(log);
		delete stripped[0]!.origin;
		h.data.activity = stripped;
		const refusedUndo = await h.graft.handle({ type: 'undo', entry: log[0]!.id }, h.optionsSender());
		expect(refusedUndo.ok).toBe(false);
		expect(!refusedUndo.ok && refusedUndo.error).toMatch(/no recorded origin/i);
		expect(h.createdTabs).toEqual([]);

		// Restore origin and verify undo reopens origin A's closed tab.
		h.data.activity = log;
		expect(await h.graft.handle({ type: 'undo', entry: log[0]!.id }, h.optionsSender())).toEqual({ ok: true, value: null });
		expect(h.createdTabs).toEqual(['https://a.example/page']);

		// Malformed check fixture on an installed customization MUST NOT crash listed().
		const storedNow = await h.graft.stored();
		const broken = structuredClone(storedNow[id]!);
		broken.build.checks = [{ criterion: 'unpinned-only', fixtures: { users: [null] } as unknown as Record<string, unknown>, steps: [], expect: [] }];
		await h.graft.store({ ...storedNow, [id]: broken });
		const listed = (await h.graft.handle({ type: 'list' }, h.optionsSender())) as Reply<Listed[]>;
		expect(listed.ok).toBe(true);
		expect(listed.ok && listed.value.some((item) => item.id === 'stale-tabs')).toBe(true);
	});

	it('executes real collectOfferLinks and fetchOfferInTab helpers directly with <head>-only, case-insensitive rel, and no-referrer/redirect/origin guards', async () => {
		const h = await loadHarness();

		class FakeHTMLLinkElement {
			constructor(private readonly attrs: Record<string, string>) {}
			getAttribute(name: string): string | null {
				return Object.hasOwn(this.attrs, name) ? this.attrs[name]! : null;
			}
		}
		class FakeSvgLinkElement {
			getAttribute(): string | null {
				return 'graft-spec';
			}
		}
		const headChildren = [
			new FakeHTMLLinkElement({ rel: 'GRAFT-SPEC', href: '/a.md', integrity: 'sha384-abc', title: 'Upper' }),
			new FakeHTMLLinkElement({ rel: 'alternate graft-bundle', href: '/b.json', integrity: 'sha384-def' }),
			new FakeSvgLinkElement(),
			new FakeHTMLLinkElement({ rel: 'stylesheet', href: '/s.css' }),
		];
		vi.stubGlobal('HTMLLinkElement', FakeHTMLLinkElement);
		vi.stubGlobal('self', { origin: 'https://docs.example' });
		vi.stubGlobal('location', { href: 'https://docs.example/guide' });
		vi.stubGlobal('document', {
			head: {
				querySelectorAll: (sel: string) => (sel === 'link[rel]' ? headChildren : []),
			},
		});

		const collected = h.graft.collectOfferLinks();
		expect(collected).toEqual({
			origin: 'https://docs.example',
			href: 'https://docs.example/guide',
			links: [
				{ kind: 'spec', href: '/a.md', integrity: 'sha384-abc', title: 'Upper' },
				{ kind: 'bundle', href: '/b.json', integrity: 'sha384-def', title: null },
			],
		});

		// Real fetchOfferInTab: 200 OK with no-referrer, 302 redirect refused, origin mismatch refused.
		let seenInit: RequestInit | undefined;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init?: RequestInit) => {
				seenInit = init;
				if (url.endsWith('/redirect')) {
					return new Response(null, { status: 302, headers: { location: '/other' } });
				}
				return new Response('ok-bytes', { status: 200 });
			}),
		);
		const ok = await h.graft.fetchOfferInTab('https://docs.example/a.md', 1024, 'https://docs.example', 'https://docs.example/guide');
		expect(ok).toEqual({ ok: true, base64: Buffer.from('ok-bytes').toString('base64') });
		expect(seenInit).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' });

		const redir = await h.graft.fetchOfferInTab('https://docs.example/redirect', 1024, 'https://docs.example', 'https://docs.example/guide');
		expect(redir).toEqual({ ok: false, code: 'offer-fetch-failed', redirected: true });

		const wrongOrigin = await h.graft.fetchOfferInTab('https://docs.example/a.md', 1024, 'https://other.example', 'https://docs.example/guide');
		expect(wrongOrigin).toEqual({ ok: false, code: 'offer-not-found' });
	});

	it('supports local bundle rebuild (explicit cache choice vs fresh compile) and get-customization-source', async () => {
		const bundle1 = structuredClone(openPagesBundle);
		const bundle1Text = JSON.stringify(bundle1);
		const integrity1 = await computeIntegrity(encode(bundle1Text));

		const localBuild = structuredClone(openPagesBundle);
		const events = localBuild.builds[0]!.build.events as Record<string, { notice?: string }>;
		events.bookmark_tab!.notice = 'Bookmarked locally';
		localBuild.builds[0]!.verification.build = await buildHash(localBuild.builds[0]!.build);

		const h = await loadHarness({
			tabs: [
				{
					id: 1,
					url: 'https://a.example/',
					title: 'A',
					pinned: false,
					active: true,
					windowId: 1,
					links: [{ kind: 'bundle', href: '/open.json', integrity: integrity1, title: 'Open' }],
				},
			],
			files: { 'https://a.example/open.json': bundle1Text },
		});

		const id = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/open.json', integrity: integrity1 }, h.panelSender());

		// Seed buildCache with a locally compiled build for the same specHash.
		const cacheKey = buildCacheKey(openPagesBundle.spec.hash, chromeSurface.hash!);
		h.data.buildCache = {
			[cacheKey]: {
				build: localBuild.builds[0]!.build,
				verification: localBuild.builds[0]!.verification,
				cachedAt: new Date().toISOString(),
			},
		};

		// listed() advertises hasCachedCompiled: true without swapping silently.
		const listed1 = (await h.graft.handle({ type: 'list' }, h.optionsSender())) as Reply<Listed[]>;
		const item1 = listed1.ok ? listed1.value.find((i) => i.id === id) : undefined;
		expect(item1?.buildSource).toBe('bundle');
		expect(item1?.hasCachedCompiled).toBe(true);

		// get-customization-source returns the spec source and metadata for copying or rebuilding.
		const srcReply = (await h.graft.handle({ type: 'get-customization-source', id }, h.optionsSender())) as Reply<CustomizationSourceReply>;
		expect(srcReply.ok && srcReply.value.source).toBe(openPagesBundle.spec.source);

		// Unapproved rebuild with useCache: true replaces in place and switches buildSource -> compiled.
		const rebuiltUnapproved = await h.graft.handle({ type: 'rebuild-site-customization', id, useCache: true }, h.optionsSender());
		expect(rebuiltUnapproved).toEqual({ ok: true, value: { id, title: 'Open pages', status: 'updated' } });
		const afterUnapproved = (await h.graft.stored())[id]!;
		expect(afterUnapproved.buildSource).toBe('compiled');
		expect(afterUnapproved.verification.build).toBe(localBuild.builds[0]!.verification.build);

		// Approve it, then rebuild fresh with a second local build -> stages instead of clobbering active grant.
		await h.graft.handle({ type: 'approve', id, specHash: afterUnapproved.specHash, buildHash: afterUnapproved.verification.build }, h.optionsSender());
		const rebuiltApproved = await h.graft.handle({ type: 'rebuild-site-customization', id, bundle: openPagesBundle }, h.optionsSender());
		expect(rebuiltApproved).toEqual({ ok: true, value: { id, title: 'Open pages', status: 'staged' } });
		const afterApproved = (await h.graft.stored())[id]!;
		expect(afterApproved.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);
		expect(afterApproved.staged?.reason).toBe('local-rebuild');
		expect(afterApproved.staged?.buildSource).toBe('compiled');

		// Forged fresh rebuild bundle is rejected.
		const forged = structuredClone(openPagesBundle);
		(Object.values(forged.builds[0]!.build.data).find((s) => s.call === 'tabs.list')!.input as Record<string, unknown>).pinned = true;
		forged.builds[0]!.verification.build = await buildHash(forged.builds[0]!.build);
		forged.builds[0]!.verification.passed = true;
		expect(await h.graft.handle({ type: 'rebuild-site-customization', id, bundle: forged }, h.optionsSender())).toMatchObject({
			ok: false,
			code: 'offer-verification-failed',
		});
	});

	it('manages staged updates, rollback validation, revoke cleanup, side-panel update badges, and 3-tier check-site-update', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const b2 = structuredClone(openPagesBundle);
		(b2.builds[0]!.build.events as Record<string, { notice?: string }>).bookmark_tab!.notice = 'Saved v2';
		b2.builds[0]!.verification.build = await buildHash(b2.builds[0]!.build);
		const b2Text = JSON.stringify(b2);
		const i2 = await computeIntegrity(encode(b2Text));

		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/guide',
					title: 'A Guide',
					pinned: false,
					active: true,
					windowId: 1,
					links: [{ kind: 'bundle', href: '/open.json', integrity: i1, title: 'Open' }],
				},
			],
			files: { 'https://a.example/open.json': b1Text },
		});

		const id = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/open.json', integrity: i1 }, h.panelSender());
		const v1Hash = (await h.graft.stored())[id]!.verification.build!;
		await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: v1Hash }, h.optionsSender());

		// Up-to-date check on Tier 1 open tab.
		const upToDate = (await h.graft.handle({ type: 'check-site-update', id, stage: false }, h.optionsSender())) as Reply<CheckSiteUpdateReply>;
		expect(upToDate).toMatchObject({ ok: true, value: { status: 'up-to-date' } });

		// Site updates its link SRI and file to v2.
		h.tabs.get(1)!.links = [{ kind: 'bundle', href: '/open.json', integrity: i2, title: 'Open' }];
		h.files.set('https://a.example/open.json', encode(b2Text));

		// Side panel reports update-available before staging.
		const scanUpdate = (await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.panelSender())) as Reply<PanelOffersReply>;
		expect(scanUpdate.ok && scanUpdate.value.offers[0]?.installed).toEqual({ id, status: 'update-available' });

		// Tier 1 check-site-update detects update-available, then stage: true stages v2 without disrupting active v1.
		const detected = (await h.graft.handle({ type: 'check-site-update', id, stage: false }, h.optionsSender())) as Reply<CheckSiteUpdateReply>;
		expect(detected).toMatchObject({ ok: true, value: { status: 'update-available', tabId: 1 } });

		const stagedRes = (await h.graft.handle({ type: 'check-site-update', id, stage: true }, h.optionsSender())) as Reply<CheckSiteUpdateReply>;
		expect(stagedRes).toMatchObject({ ok: true, value: { status: 'staged' } });
		const v2Hash = (await h.graft.stored())[id]!.staged!.verification.build!;

		// Side panel now reports staged for v2 link.
		const scanStaged = (await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.panelSender())) as Reply<PanelOffersReply>;
		expect(scanStaged.ok && scanStaged.value.offers[0]?.installed).toEqual({ id, status: 'staged' });

		// Discard staged update leaves active v1 untouched.
		expect(await h.graft.handle({ type: 'discard-staged', id }, h.optionsSender())).toEqual({ ok: true, value: null });
		expect((await h.graft.stored())[id]!.staged).toBeUndefined();
		expect((await h.graft.stored())[id]!.verification.build).toBe(v1Hash);

		// Stage again, verify approve-staged rejects wrong buildHash, then approves with exact hashes and archives previous.
		await h.graft.handle({ type: 'check-site-update', id, stage: true }, h.optionsSender());
		expect((await h.graft.handle({ type: 'approve-staged', id, specHash: openPagesBundle.spec.hash, buildHash: 'sha256:wrong' }, h.optionsSender())).ok).toBe(false);
		expect(await h.graft.handle({ type: 'approve-staged', id, specHash: openPagesBundle.spec.hash, buildHash: v2Hash }, h.optionsSender())).toEqual({ ok: true, value: null });

		const promoted = (await h.graft.stored())[id]!;
		expect(promoted.verification.build).toBe(v2Hash);
		expect(promoted.staged).toBeUndefined();
		expect(promoted.previous?.verification.build).toBe(v1Hash);

		// Rollback refuses if previous has an outdated/mismatched surface hash.
		const tampered = structuredClone(await h.graft.stored());
		tampered[id]!.previous!.build.surface.hash = 'sha256:old-surface';
		await h.graft.store(tampered);
		expect((await h.graft.handle({ type: 'rollback', id }, h.optionsSender())).ok).toBe(false);

		// Restore valid previous and roll back cleanly to v1 with its grant preserved.
		tampered[id]!.previous!.build.surface.hash = chromeSurface.hash!;
		await h.graft.store(tampered);
		expect(await h.graft.handle({ type: 'rollback', id }, h.optionsSender())).toEqual({ ok: true, value: null });
		const rolledBack = (await h.graft.stored())[id]!;
		expect(rolledBack.verification.build).toBe(v1Hash);
		expect(rolledBack.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);
		expect(rolledBack.previous).toBeUndefined();

		// Tier 2 (no open tab, persistent host permission): detects file drift vs stored SRI and returns needs-visit without bypassing SRI.
		h.tabs.clear();
		const tier2 = (await h.graft.handle({ type: 'check-site-update', id, stage: false }, h.optionsSender())) as Reply<CheckSiteUpdateReply>;
		expect(tier2).toMatchObject({ ok: true, value: { status: 'needs-visit' } });
		expect(tier2.ok && tier2.value.message).toMatch(/changed on the server/i);

		// Revoke clears previous and grant.
		await h.graft.handle({ type: 'revoke', id }, h.optionsSender());
		expect((await h.graft.stored())[id]!.grant).toBeNull();
		expect((await h.graft.stored())[id]!.previous).toBeUndefined();

		// Tier 3 (no open tab, no host permission): returns needs-visit without fetching anything.
		const hNoPerm = await loadHarness({ hostPermissions: [], tabs: [] });
		const storedSeed: Record<string, Installed> = { [id]: { ...rolledBack, offer: { kind: 'bundle', url: 'https://a.example/open.json', integrity: i1 } } };
		await hNoPerm.graft.store(storedSeed);
		const tier3 = (await hNoPerm.graft.handle({ type: 'check-site-update', id, stage: false }, hNoPerm.optionsSender())) as Reply<CheckSiteUpdateReply>;
		expect(tier3).toMatchObject({ ok: true, value: { status: 'needs-visit' } });
		expect(hNoPerm.fetchedUrls).toEqual([]);
	});

	it('upgrades builds across additive chrome.json surface bumps with zero LLM calls and handles outdated A2UI formats with frozen-check enforcement', async () => {
		// Create a next-version chrome surface with an additive unused capability -> new surface hash!
		const nextChrome: Surface = structuredClone(chromeSurface);
		nextChrome.capabilities['tabs.noop_info'] = {
			kind: 'read',
			description: 'Additive read-only capability',
			scopes: ['tabs:read'],
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: { type: 'object', properties: {}, additionalProperties: false },
			binding: { api: 'tabs.list' },
		};
		delete nextChrome.hash;
		nextChrome.hash = await hashSurface(nextChrome);
		expect(nextChrome.hash).not.toBe(chromeSurface.hash);

		const h = await loadHarness({
			surfaces: [nextChrome, taskletSurface],
			tabs: [{ id: 1, url: 'https://a.example/p', title: 'P', pinned: false, active: true, windowId: 1 }],
		});

		// Seed an approved customization built for the previous chromeSurface (with surfaceSnapshot).
		const id = 'site:https://a.example#open-pages';
		const prevInstalled: Installed = {
			id,
			title: 'Open pages',
			source: openPagesBundle.spec.source,
			manifest: openPagesBundle.builds[0]!.build.refs ? {
				graft: 1,
				id: 'open-pages',
				host: 'chrome',
				mount: { slot: 'side-panel' },
				permissions: ['tabs:read', 'tabs:write', 'bookmarks:write'],
			} : ({} as Installed['manifest']),
			specHash: openPagesBundle.spec.hash,
			build: structuredClone(openPagesBundle.builds[0]!.build),
			verification: structuredClone(openPagesBundle.builds[0]!.verification),
			grant: ['tabs:read', 'tabs:write', 'bookmarks:write'],
			approvedAt: new Date().toISOString(),
			from: 'site:https://a.example',
			origin: 'https://a.example',
			buildSource: 'compiled',
			surfaceSnapshot: chromeSurface,
		};
		await h.graft.store({ [id]: prevInstalled });

		// listed() reports surface-changed with canAutoReverify: true.
		const list1 = (await h.graft.handle({ type: 'list' }, h.optionsSender())) as Reply<Listed[]>;
		expect(list1.ok && list1.value.find((i) => i.id === id)?.upgrade).toMatchObject({
			reason: 'surface-changed',
			canAutoReverify: true,
		});

		// upgrade-customization without a bundle runs upgradeBuild() locally (zero LLM calls) and preserves the grant!
		const upgraded = (await h.graft.handle(
			{ type: 'upgrade-customization', id, expectedSpecHash: prevInstalled.specHash, expectedBuildHash: prevInstalled.verification.build },
			h.optionsSender(),
		)) as Reply<UpgradeCustomizationReply>;
		expect(upgraded).toMatchObject({ ok: true, value: { outcome: 'survived', grantPreserved: true } });
		const afterAdditive = (await h.graft.stored())[id]!;
		expect(afterAdditive.build.surface.hash).toBe(nextChrome.hash);
		expect(afterAdditive.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);

		// Now simulate an outdated A2UI v0.9 build on nextChrome.
		const outdatedRecord = structuredClone(afterAdditive);
		(outdatedRecord.build.ui as unknown as { protocol: string }).protocol = 'a2ui/v0.9';
		outdatedRecord.verification.build = await buildHash(outdatedRecord.build);
		await h.graft.store({ [id]: outdatedRecord });

		const listOutdated = (await h.graft.handle({ type: 'list' }, h.optionsSender())) as Reply<Listed[]>;
		expect(listOutdated.ok && listOutdated.value.find((i) => i.id === id)?.upgrade).toMatchObject({
			reason: 'outdated-format',
			canAutoReverify: false,
		});

		// Zero-cost path returns needsRegenerate: true without calling any model.
		const needRegen = (await h.graft.handle({ type: 'upgrade-customization', id }, h.optionsSender())) as Reply<UpgradeCustomizationReply>;
		expect(needRegen).toMatchObject({ ok: true, value: { outcome: 'failed', needsRegenerate: true } });

		// Build a valid regenerated v0.10 bundle for nextChrome preserving frozen checks.
		const regenBuild = structuredClone(afterAdditive.build);
		const regenBundle: CustomizationBundle = {
			graft: 1,
			kind: 'customization',
			title: 'Open pages',
			spec: structuredClone(openPagesBundle.spec),
			builds: [{ build: regenBuild, verification: afterAdditive.verification }],
		};

		// Tampering with frozen checks MUST be refused.
		const badChecksBundle = structuredClone(regenBundle);
		badChecksBundle.builds[0]!.build.checks = badChecksBundle.builds[0]!.build.checks.slice(0, 1);
		expect(await h.graft.handle({ type: 'upgrade-customization', id, bundle: badChecksBundle }, h.optionsSender())).toMatchObject({
			ok: false,
			code: 'offer-invalid-bundle',
		});

		// Race guard: mismatched expectedBuildHash is refused.
		expect(
			(
				await h.graft.handle(
					{ type: 'upgrade-customization', id, bundle: regenBundle, expectedBuildHash: 'sha256:stale' },
					h.optionsSender(),
				)
			).ok,
		).toBe(false);

		// Valid regenerated bundle with exact expectedBuildHash promotes cleanly and preserves grant!
		const regenOk = (await h.graft.handle(
			{ type: 'upgrade-customization', id, bundle: regenBundle, expectedSpecHash: outdatedRecord.specHash, expectedBuildHash: outdatedRecord.verification.build },
			h.optionsSender(),
		)) as Reply<UpgradeCustomizationReply>;
		expect(regenOk).toMatchObject({ ok: true, value: { outcome: 'regenerated', grantPreserved: true } });
		expect((await h.graft.stored())[id]!.build.ui.protocol).toBe(PROTOCOL);
	});

	it('defaults loopback grants to storage.session, supports opt-in persistence, isolates incognito sessions, manages build cache, and enforces storage.managed policy', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const b2 = structuredClone(openPagesBundle);
		(b2.builds[0]!.build.events as Record<string, { notice?: string }>).bookmark_tab!.notice = 'Saved v2';
		b2.builds[0]!.verification.build = await buildHash(b2.builds[0]!.build);
		const b2Text = JSON.stringify(b2);
		const i2 = await computeIntegrity(encode(b2Text));

		const h = await loadHarness({
			hostPermissions: ['http://127.0.0.1/*', 'https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'http://127.0.0.1:4491/',
					title: 'Local',
					pinned: false,
					active: true,
					windowId: 1,
					links: [
						{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' },
						{ kind: 'bundle', href: '/b2.json', integrity: i2, title: 'B2' },
					],
				},
				{
					id: 2,
					url: 'https://a.example/private',
					title: 'Private A',
					pinned: false,
					active: false,
					windowId: 9,
					incognito: true,
					cookieStoreId: 'firefox-private',
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'Private B1' }],
				},
				{
					id: 3,
					url: 'https://a.example/normal',
					title: 'Normal A',
					pinned: false,
					active: false,
					windowId: 1,
					incognito: false,
				},
			],
			files: {
				'http://127.0.0.1:4491/b1.json': b1Text,
				'http://127.0.0.1:4491/b2.json': b2Text,
				'https://a.example/b1.json': b1Text,
			},
		});

		// 1. Loopback default session-only grant (never persisted in storage.local).
		const localId = 'site:http://127.0.0.1:4491#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'http://127.0.0.1:4491/b1.json', integrity: i1 }, h.panelSender());
		const hash1 = (await h.graft.stored())[localId]!.verification.build!;
		await h.graft.handle({ type: 'approve', id: localId, specHash: openPagesBundle.spec.hash, buildHash: hash1 }, h.optionsSender());

		// Hydrated stored() sees the active grant, while raw storage.local has grant: null + grantScope: 'session'.
		expect((await h.graft.stored())[localId]!.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);
		const rawDisk = (h.data.customizations as Record<string, Installed>)[localId]!;
		expect(rawDisk.grant).toBeNull();
		expect(rawDisk.grantScope).toBe('session');

		// Stage + approve v2 so previous is also session-scoped, then wipe storage.session (simulate browser restart).
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'http://127.0.0.1:4491/b2.json', integrity: i2 }, h.panelSender());
		const hash2 = (await h.graft.stored())[localId]!.staged!.verification.build!;
		await h.graft.handle({ type: 'approve-staged', id: localId, specHash: openPagesBundle.spec.hash, buildHash: hash2 }, h.optionsSender());
		h.clearSession();

		// After restart: active grant cleared AND rollback of expired session-scoped previous is refused.
		expect((await h.graft.stored())[localId]!.grant).toBeNull();
		const expiredRollback = await h.graft.handle({ type: 'rollback', id: localId }, h.optionsSender());
		expect(expiredRollback.ok).toBe(false);
		expect(!expiredRollback.ok && expiredRollback.error).toMatch(/session-only approval expired/i);

		// Opt-in persistLoopback: true writes grant to storage.local and survives restart.
		await h.graft.handle({ type: 'approve', id: localId, specHash: openPagesBundle.spec.hash, buildHash: hash2, persistLoopback: true }, h.optionsSender());
		h.clearSession();
		expect((await h.graft.stored())[localId]!.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);
		expect((h.data.customizations as Record<string, Installed>)[localId]!.grantScope).toBe('persistent');

		// 2. Incognito isolation: private tab offer stays strictly in storage.session, never touches storage.local.
		const incId = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		expect((h.data.customizations as Record<string, Installed>)[incId]).toBeUndefined();
		expect((await h.graft.incognitoStored())[incId]?.incognito).toBe(true);

		const incHash = (await h.graft.incognitoStored())[incId]!.verification.build!;
		await h.graft.handle({ type: 'approve', id: incId, specHash: openPagesBundle.spec.hash, buildHash: incHash, incognito: true }, h.optionsSender());

		// Normal window panel-mounts NEVER see incognito site offers; private window sees ONLY incognito site offers.
		const normalMounts = (await h.graft.handle({ type: 'panel-mounts', tabId: 3 }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(normalMounts.ok && normalMounts.value.mounts.some((m) => m.id === incId)).toBe(false);
		const incMounts = (await h.graft.handle({ type: 'panel-mounts', tabId: 2 }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(incMounts.ok && incMounts.value.mounts.some((m) => m.id === incId && m.incognito === true)).toBe(true);
		expect(incMounts.ok && incMounts.value.mounts.some((m) => m.id === localId)).toBe(false);

		// Private render sees ONLY private tab 2, and closing it logs strictly to storage.session['incognitoActivity'].
		const incRender = (await h.graft.handle({ type: 'panel-render', id: incId, tabId: 2 }, h.panelSender())) as Reply<{ view: unknown }>;
		expect(JSON.stringify(incRender)).toContain('Private A');
		expect(JSON.stringify(incRender)).not.toContain('Normal A');
		const closeKey = JSON.stringify(incRender).match(/"label":"Close","key":"([^"]+)"/)?.[1] ?? JSON.stringify(incRender).match(/"key":"([^"]+)","label":"Close"/)?.[1];
		expect(closeKey).toBeTruthy();
		await h.graft.handle({ type: 'panel-act', id: incId, key: closeKey!, tabId: 2 }, h.panelSender());
		expect(h.data.activity).toBeUndefined();
		expect(Array.isArray(h.sessionData.incognitoActivity) && h.sessionData.incognitoActivity.length).toBe(1);

		// Undo of private tab forwards cookieStoreId to browser.tabs.create.
		const incActId = (h.sessionData.incognitoActivity as Array<{ id: string }>)[0]!.id;
		await h.graft.handle({ type: 'undo', entry: incActId }, h.optionsSender());
		expect(h.createdTabProps[0]).toMatchObject({ url: 'https://a.example/private', cookieStoreId: 'firefox-private' });

		// 3. Build cache stats & clear.
		h.data.buildCache = {
			[buildCacheKey(openPagesBundle.spec.hash, chromeSurface.hash!)]: {
				build: openPagesBundle.builds[0]!.build,
				verification: openPagesBundle.builds[0]!.verification,
				cachedAt: new Date().toISOString(),
			},
		};
		const statsBefore = (await h.graft.handle({ type: 'build-cache-stats' }, h.optionsSender())) as Reply<BuildCacheStats>;
		expect(statsBefore.ok && statsBefore.value.entries).toBe(1);
		expect(statsBefore.ok && statsBefore.value.bytes).toBeGreaterThan(0);
		expect(await h.graft.handle({ type: 'clear-build-cache' }, h.optionsSender())).toEqual({ ok: true, value: { cleared: 1 } });
		const statsAfter = (await h.graft.handle({ type: 'build-cache-stats' }, h.optionsSender())) as Reply<BuildCacheStats>;
		expect(statsAfter.ok && statsAfter.value).toMatchObject({ entries: 0, bytes: 0 });

		// 4. Enterprise policy via storage.managed (and Firefox throwing fallback).
		h.setManagedThrows(true);
		const actUnmanaged = (await h.graft.handle({ type: 'activity' }, h.optionsSender())) as Reply<ActivityReply>;
		expect(actUnmanaged.ok && actUnmanaged.value.policy).toEqual({ disableSiteOffers: false, safeMode: false });

		h.setManagedThrows(false);
		h.managedData.disableSiteOffers = true;
		expect(await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.panelSender())).toEqual({
			ok: true,
			value: { offers: [], policyDisabled: true },
		});
		expect(
			await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'http://127.0.0.1:4491/b1.json', integrity: i1 }, h.panelSender()),
		).toMatchObject({ ok: false, code: 'offer-policy-disabled' });
		const mountsDisabled = (await h.graft.handle({ type: 'panel-mounts', tabId: 1 }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(mountsDisabled.ok && mountsDisabled.value.mounts).toEqual([]);

		h.managedData.disableSiteOffers = false;
		h.managedData.safeMode = true;
		const actPolicySafe = (await h.graft.handle({ type: 'activity' }, h.optionsSender())) as Reply<ActivityReply>;
		expect(actPolicySafe.ok && actPolicySafe.value.safeMode).toBe(true);
		expect(actPolicySafe.ok && actPolicySafe.value.policy?.safeMode).toBe(true);
		// User cannot turn off organization-enforced safe mode.
		expect((await h.graft.handle({ type: 'safe-mode', on: false }, h.optionsSender())).ok).toBe(false);
	});

	it('prevents concurrent rollback + revoke from leaking sessionGrants or resurrecting approvals via cached rebuild', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const b2 = structuredClone(openPagesBundle);
		(b2.builds[0]!.build.events as Record<string, { notice?: string }>).bookmark_tab!.notice = 'Saved v2';
		b2.builds[0]!.verification.build = await buildHash(b2.builds[0]!.build);
		const b2Text = JSON.stringify(b2);
		const i2 = await computeIntegrity(encode(b2Text));

		const h = await loadHarness({
			hostPermissions: ['http://127.0.0.1/*'],
			tabs: [
				{
					id: 1,
					url: 'http://127.0.0.1:4491/',
					title: 'Loopback',
					pinned: false,
					active: true,
					windowId: 1,
					links: [
						{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' },
						{ kind: 'bundle', href: '/b2.json', integrity: i2, title: 'B2' },
					],
				},
			],
			files: {
				'http://127.0.0.1:4491/b1.json': b1Text,
				'http://127.0.0.1:4491/b2.json': b2Text,
			},
		});

		const id = 'site:http://127.0.0.1:4491#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'http://127.0.0.1:4491/b1.json', integrity: i1 }, h.panelSender());
		const hash1 = (await h.graft.stored())[id]!.verification.build!;
		await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: hash1 }, h.optionsSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'http://127.0.0.1:4491/b2.json', integrity: i2 }, h.panelSender());
		const hash2 = (await h.graft.stored())[id]!.staged!.verification.build!;
		await h.graft.handle({ type: 'approve-staged', id, specHash: openPagesBundle.spec.hash, buildHash: hash2 }, h.optionsSender());

		// Seed matching buildCache for b1 so a follow-up rebuild(useCache: true) would match any leaked sessionGrants[id].active.
		h.data.buildCache = {
			[buildCacheKey(openPagesBundle.spec.hash, chromeSurface.hash!)]: {
				build: openPagesBundle.builds[0]!.build,
				verification: openPagesBundle.builds[0]!.verification,
				cachedAt: new Date().toISOString(),
			},
		};

		const [rollbackRes, revokeRes] = await Promise.all([
			h.graft.handle({ type: 'rollback', id }, h.optionsSender()),
			h.graft.handle({ type: 'revoke', id }, h.optionsSender()),
		]);

		expect(revokeRes).toEqual({ ok: true, value: null });
		// Whether revoke won (making rollback abort cleanly) or rollback won before revoke wiped it, zero grant survives.
		expect(rollbackRes.ok === false || (await h.graft.stored())[id]!.grant === null).toBe(true);
		expect((await h.graft.stored())[id]!.grant).toBeNull();
		const sgAfter = (h.sessionData.sessionGrants as Record<string, unknown> | undefined) ?? {};
		expect(sgAfter[id]).toBeUndefined();

		// Follow-up cached rebuild replaces unapproved install without resurrecting any grant or stale grantScope.
		const rebuilt = await h.graft.handle({ type: 'rebuild-site-customization', id, useCache: true }, h.optionsSender());
		expect(rebuilt).toMatchObject({ ok: true, value: { status: 'updated' } });
		const afterRebuild = (await h.graft.stored())[id]!;
		expect(afterRebuild.grant).toBeNull();
		expect(afterRebuild.grantScope).toBeUndefined();
	});

	it('serializes approve-staged + revoke and upgrade-customization + revoke/approve races atomically', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const b2 = structuredClone(openPagesBundle);
		(b2.builds[0]!.build.events as Record<string, { notice?: string }>).bookmark_tab!.notice = 'Saved v2';
		b2.builds[0]!.verification.build = await buildHash(b2.builds[0]!.build);
		const b2Text = JSON.stringify(b2);
		const i2 = await computeIntegrity(encode(b2Text));

		let onManaged: (() => Promise<void>) | undefined;
		let onLocal: ((key: string) => Promise<void>) | undefined;
		const h = await loadHarness({
			hostPermissions: ['http://127.0.0.1/*'],
			tabs: [
				{
					id: 1,
					url: 'http://127.0.0.1:4491/',
					title: 'Loopback',
					pinned: false,
					active: true,
					windowId: 1,
					links: [
						{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' },
						{ kind: 'bundle', href: '/b2.json', integrity: i2, title: 'B2' },
					],
				},
			],
			files: {
				'http://127.0.0.1:4491/b1.json': b1Text,
				'http://127.0.0.1:4491/b2.json': b2Text,
			},
			onManagedGet: async () => {
				if (onManaged) {
					const fn = onManaged;
					onManaged = undefined;
					await fn();
				}
			},
			onLocalGet: async (key) => {
				if (onLocal) {
					await onLocal(key);
				}
			},
		});

		const id = 'site:http://127.0.0.1:4491#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'http://127.0.0.1:4491/b1.json', integrity: i1 }, h.panelSender());
		const hash1 = (await h.graft.stored())[id]!.verification.build!;
		await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: hash1 }, h.optionsSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'http://127.0.0.1:4491/b2.json', integrity: i2 }, h.panelSender());
		const hash2 = (await h.graft.stored())[id]!.staged!.verification.build!;

		// 1. approve-staged racing with revoke: revoke completes before approveStaged enters withStateLock.
		// Even when approve-staged promotes v2, it MUST NOT archive the revoked v1 into previous or resurrect v1's sessionGrant.
		onManaged = async () => {
			await h.graft.handle({ type: 'revoke', id }, h.optionsSender());
		};
		const approveStagedRes = await h.graft.handle(
			{ type: 'approve-staged', id, specHash: openPagesBundle.spec.hash, buildHash: hash2 },
			h.optionsSender(),
		);
		expect(approveStagedRes).toEqual({ ok: true, value: null });
		const afterStagedRace = (await h.graft.stored())[id]!;
		expect(afterStagedRace.previous).toBeUndefined();
		const sgStaged = (h.sessionData.sessionGrants as Record<string, { active?: unknown; previous?: unknown }>)[id];
		expect(sgStaged?.previous).toBeUndefined();

		// 2. upgrade-customization (approved loopback compiled on v0.9) racing with revoke MUST abort without resurrecting grant.
		const outdatedCompiled = structuredClone((await h.graft.stored())[id]!);
		outdatedCompiled.buildSource = 'compiled';
		(outdatedCompiled.build.ui as unknown as { protocol: string }).protocol = 'a2ui/v0.9';
		outdatedCompiled.verification.build = await buildHash(outdatedCompiled.build);
		await h.graft.store({ [id]: outdatedCompiled });
		await h.graft.handle(
			{ type: 'approve', id, specHash: outdatedCompiled.specHash, buildHash: outdatedCompiled.verification.build },
			h.optionsSender(),
		);
		const regenBundle: CustomizationBundle = {
			graft: 1,
			kind: 'customization',
			title: 'Open pages',
			spec: structuredClone(openPagesBundle.spec),
			builds: [{ build: structuredClone(openPagesBundle.builds[0]!.build), verification: openPagesBundle.builds[0]!.verification }],
		};
		let managedCalls = 0;
		onManaged = async () => {
			// First managed get is pre-check; arm second managed get (post-verify policyAfter check) to fire revoke!
			managedCalls += 1;
			if (managedCalls === 1) {
				onManaged = async () => {
					await h.graft.handle({ type: 'revoke', id }, h.optionsSender());
				};
			}
		};
		const upgRevokeRace = await h.graft.handle({ type: 'upgrade-customization', id, bundle: regenBundle }, h.optionsSender());
		expect(upgRevokeRace.ok).toBe(false);
		expect((await h.graft.stored())[id]!.grant).toBeNull();
		expect(((h.sessionData.sessionGrants as Record<string, unknown> | undefined) ?? {})[id]).toBeUndefined();

		// 3. Reverse race: unapproved install starts upgrade-customization while approve completes mid-flight.
		// Must abort cleanly so an unapproved in-place upgrade NEVER overwrites an approved install bypassing staging.
		managedCalls = 0;
		onManaged = async () => {
			managedCalls += 1;
			if (managedCalls === 1) {
				onManaged = async () => {
					// Arm onLocalGet('safeMode') so approve fires right after policyAfter clears managedPolicyInFlight
					// and immediately before upgrade-customization enters withStateLock.
					onLocal = async (key) => {
						if (key === 'safeMode') {
							onLocal = undefined;
							await h.graft.handle(
								{ type: 'approve', id, specHash: outdatedCompiled.specHash, buildHash: outdatedCompiled.verification.build },
								h.optionsSender(),
							);
						}
					};
				};
			}
		};
		const upgApproveRace = await h.graft.handle({ type: 'upgrade-customization', id, bundle: regenBundle }, h.optionsSender());
		expect(upgApproveRace.ok).toBe(false);
		// Build stayed at v0.9 (not silently replaced in place) and approval stayed intact.
		expect((await h.graft.stored())[id]!.build.ui.protocol).toBe('a2ui/v0.9');
		expect((await h.graft.stored())[id]!.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);
	});

	it('preserves persistent grant and strips newer-version fields when rolling back to a legacy previous record without grantScope', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const b2 = structuredClone(openPagesBundle);
		(b2.builds[0]!.build.events as Record<string, { notice?: string }>).bookmark_tab!.notice = 'Saved v2';
		b2.builds[0]!.verification.build = await buildHash(b2.builds[0]!.build);
		const b2Text = JSON.stringify(b2);
		const i2 = await computeIntegrity(encode(b2Text));

		const h = await loadHarness({
			hostPermissions: ['http://127.0.0.1/*'],
			tabs: [
				{
					id: 1,
					url: 'http://127.0.0.1:4491/',
					title: 'Loopback',
					pinned: false,
					active: true,
					windowId: 1,
					links: [
						{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' },
						{ kind: 'bundle', href: '/b2.json', integrity: i2, title: 'B2' },
					],
				},
			],
			files: {
				'http://127.0.0.1:4491/b1.json': b1Text,
				'http://127.0.0.1:4491/b2.json': b2Text,
			},
		});

		const id = 'site:http://127.0.0.1:4491#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'http://127.0.0.1:4491/b1.json', integrity: i1 }, h.panelSender());
		const hash1 = (await h.graft.stored())[id]!.verification.build!;
		await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: hash1, persistLoopback: true }, h.optionsSender());

		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'http://127.0.0.1:4491/b2.json', integrity: i2 }, h.panelSender());
		const hash2 = (await h.graft.stored())[id]!.staged!.verification.build!;
		// Approve v2 as session-only (default for loopback).
		await h.graft.handle({ type: 'approve-staged', id, specHash: openPagesBundle.spec.hash, buildHash: hash2 }, h.optionsSender());

		// Simulate a legacy pre-M1 `previous` record lacking `grantScope` and optional fields while v2 has `grantScope: 'session'`.
		const rawMap = h.data.customizations as Record<string, Installed>;
		delete rawMap[id]!.previous!.grantScope;
		delete rawMap[id]!.previous!.surfaceSnapshot;
		expect(rawMap[id]!.grantScope).toBe('session');

		const rb = await h.graft.handle({ type: 'rollback', id }, h.optionsSender());
		expect(rb).toEqual({ ok: true, value: null });

		const after = (await h.graft.stored())[id]!;
		expect(after.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);
		expect(after.grantScope).toBe('persistent');
		expect(after.surfaceSnapshot).toBeUndefined();
		// On-disk grant was NOT wiped to null and sessionGrants was cleared.
		expect((h.data.customizations as Record<string, Installed>)[id]!.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);
		expect(((h.sessionData.sessionGrants as Record<string, unknown> | undefined) ?? {})[id]).toBeUndefined();
	});

	it('forwards incognito windowId on Chrome Undo and fails closed when no private window is open', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			windows: [
				{ id: 1, incognito: false },
				{ id: 20, incognito: true },
			],
			tabs: [
				{
					id: 2,
					url: 'https://a.example/secret-incognito',
					title: 'Secret Private',
					pinned: false,
					active: true,
					windowId: 20,
					incognito: true,
					// Chrome has no cookieStoreId!
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' }],
				},
				{
					id: 3,
					url: 'https://a.example/secret-incognito-2',
					title: 'Secret Private 2',
					pinned: false,
					active: false,
					windowId: 20,
					incognito: true,
				},
			],
			files: { 'https://a.example/b1.json': b1Text },
		});

		const id = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		const hash = (await h.graft.incognitoStored())[id]!.verification.build!;
		await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: hash, incognito: true }, h.optionsSender());

		const render1 = (await h.graft.handle({ type: 'panel-render', id, tabId: 2 }, h.panelSender())) as Reply<{ view: unknown }>;
		const closeKeys = [...JSON.stringify(render1).matchAll(/"label":"Close","key":"([^"]+)"|"key":"([^"]+)","label":"Close"/g)].map(
			(m) => m[1] ?? m[2]!,
		);
		expect(closeKeys.length).toBeGreaterThanOrEqual(2);

		// Close first tab (id 2), then close second tab (id 3) via active incognito tab 3.
		await h.graft.handle({ type: 'panel-act', id, key: closeKeys[0]!, tabId: 2 }, h.panelSender());
		const render2 = (await h.graft.handle({ type: 'panel-render', id, tabId: 3 }, h.panelSender())) as Reply<{ view: unknown }>;
		const remainingCloseKey =
			JSON.stringify(render2).match(/"label":"Close","key":"([^"]+)"/)?.[1] ??
			JSON.stringify(render2).match(/"key":"([^"]+)","label":"Close"/)?.[1];
		expect(remainingCloseKey).toBeTruthy();
		await h.graft.handle({ type: 'panel-act', id, key: remainingCloseKey!, tabId: 3 }, h.panelSender());
		const incLog = h.sessionData.incognitoActivity as Array<{ id: string; windowId?: number; undo?: { done?: string; started?: string } }>;
		expect(incLog).toHaveLength(2);
		expect(incLog[0]!.windowId).toBe(20);

		// Case A: private window 20 is open -> Undo forwards windowId: 20.
		const undoOk = await h.graft.handle({ type: 'undo', entry: incLog[0]!.id }, h.optionsSender());
		expect(undoOk).toEqual({ ok: true, value: null });
		expect(h.createdTabProps[0]).toMatchObject({ windowId: 20 });
		expect(h.createdTabs).toHaveLength(1);

		// Case B: close the private window -> Undo MUST fail closed without calling tabs.create or marking the entry started/done.
		h.windows!.splice(1, 1); // Only normal window { id: 1, incognito: false } remains.
		const undoRefused = await h.graft.handle({ type: 'undo', entry: incLog[1]!.id }, h.optionsSender());
		expect(undoRefused.ok).toBe(false);
		expect(!undoRefused.ok && undoRefused.error).toMatch(/no private window is open/i);
		expect(h.createdTabs).toHaveLength(1);
		const secondEntry = (h.sessionData.incognitoActivity as Array<{ id: string; undo?: { done?: string; started?: string } }>)[1]!;
		expect(secondEntry.undo?.started).toBeUndefined();
		expect(secondEntry.undo?.done).toBeUndefined();

		// Once a new private window opens (id 30), retrying Undo succeeds into the new private window!
		h.windows!.push({ id: 30, incognito: true });
		const undoRetry = await h.graft.handle({ type: 'undo', entry: incLog[1]!.id }, h.optionsSender());
		expect(undoRetry).toEqual({ ok: true, value: null });
		expect(h.createdTabProps[1]).toMatchObject({ windowId: 30 });
	});

	it('isolates preview messages between normal and incognito installs sharing the same id', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/normal',
					title: 'Normal A',
					pinned: false,
					active: true,
					windowId: 1,
					incognito: false,
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' }],
				},
				{
					id: 2,
					url: 'https://a.example/private',
					title: 'Private A',
					pinned: false,
					active: false,
					windowId: 2,
					incognito: true,
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' }],
				},
			],
			files: { 'https://a.example/b1.json': b1Text },
		});

		const id = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());

		// Preview with incognito: true writes strictly to storage.session['incognitoPreviews'], NEVER storage.local['previews'].
		expect(await h.graft.handle({ type: 'preview', id, on: true, incognito: true }, h.optionsSender())).toEqual({ ok: true, value: null });
		expect(h.data.previews).toBeUndefined();
		expect((h.sessionData.incognitoPreviews as Record<string, unknown>)[id]).toBeDefined();

		// Even after approving the normal install, stopping and restarting the incognito preview still targets incognito.
		const normalHash = (await h.graft.stored())[id]!.verification.build!;
		await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: normalHash, incognito: false }, h.optionsSender());
		expect(await h.graft.handle({ type: 'preview', id, on: false, incognito: true }, h.optionsSender())).toEqual({ ok: true, value: null });
		expect((h.sessionData.incognitoPreviews as Record<string, unknown>)[id]).toBeUndefined();
		expect(await h.graft.handle({ type: 'preview', id, on: true, incognito: true }, h.optionsSender())).toEqual({ ok: true, value: null });
		expect((h.sessionData.incognitoPreviews as Record<string, unknown>)[id]).toBeDefined();
		expect(h.data.previews).toBeUndefined();

		// Removing normal install and sending incognito: false MUST NOT fall back to the incognito copy.
		await h.graft.handle({ type: 'remove', id, incognito: false }, h.optionsSender());
		expect((await h.graft.handle({ type: 'preview', id, on: false, incognito: false }, h.optionsSender())).ok).toBe(false);
		expect((h.sessionData.incognitoPreviews as Record<string, unknown>)[id]).toBeDefined();
	});

	it('handles legitimate surface-driven needs_approval upgrades and rejects rogue scope-smuggling format-upgrade bundles', async () => {
		// 1. Legitimate surface-driven needs_approval: nextChrome adds a new scope `tabs:extra` required by `tabs.list`.
		const nextChrome = structuredClone(chromeSurface);
		nextChrome.scopes['tabs:extra'] = { title: 'Extra tab inspection scope' };
		nextChrome.capabilities['tabs.list']!.scopes = [...nextChrome.capabilities['tabs.list']!.scopes, 'tabs:extra'];
		delete nextChrome.hash;
		nextChrome.hash = await hashSurface(nextChrome);

		const h = await loadHarness({
			surfaces: [nextChrome, taskletSurface],
			tabs: [{ id: 1, url: 'https://a.example/page', title: 'Page A', pinned: false, active: true, windowId: 1 }],
		});

		const id = 'site:https://a.example#open-pages';
		const oldBuild = structuredClone(openPagesBundle.builds[0]!.build);
		const oldVerification = structuredClone(openPagesBundle.builds[0]!.verification);
		const installedOnOld: Installed = {
			id,
			title: 'Open pages',
			source: openPagesBundle.spec.source,
			manifest: validateSpec(openPagesBundle.spec.source, { surface: chromeSurface }).spec!.manifest,
			specHash: openPagesBundle.spec.hash,
			build: oldBuild,
			verification: oldVerification,
			grant: ['tabs:read', 'tabs:write', 'bookmarks:write'],
			approvedAt: new Date().toISOString(),
			from: 'site:https://a.example',
			origin: 'https://a.example',
			buildSource: 'compiled',
			surfaceSnapshot: chromeSurface,
		};
		await h.graft.store({ [id]: installedOnOld });

		const upgraded = (await h.graft.handle({ type: 'upgrade-customization', id }, h.optionsSender())) as Reply<UpgradeCustomizationReply>;
		expect(upgraded).toMatchObject({
			ok: true,
			value: { outcome: 'needs_approval', grantPreserved: false, staged: true, extraScopes: ['tabs:extra'] },
		});

		// listed() MUST surface the newly required `tabs:extra` scope to the human reviewing the staged update.
		const listAfterStage = (await h.graft.handle({ type: 'list' }, h.optionsSender())) as Reply<Listed[]>;
		const item = listAfterStage.ok ? listAfterStage.value.find((i) => i.id === id) : undefined;
		expect(item?.staged?.permissions.map((p) => p.scope)).toContain('tabs:extra');

		// Approving the staged update grants `tabs:extra` and makes the upgraded build servable in the side panel!
		const approveRes = await h.graft.handle(
			{ type: 'approve-staged', id, specHash: item!.staged!.specHash, buildHash: item!.staged!.buildHash! },
			h.optionsSender(),
		);
		expect(approveRes).toEqual({ ok: true, value: null });
		const mountsAfter = (await h.graft.handle({ type: 'panel-mounts', tabId: 1 }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(mountsAfter.ok && mountsAfter.value.mounts.some((m) => m.id === id)).toBe(true);

		// 2. Rogue format-upgrade bundle smuggling `tabs:write` on an unchanged surface MUST be rejected (`offer-invalid-bundle`).
		const readOnlySource = [
			'---',
			'graft: 1',
			'id: read-tabs',
			'host: chrome',
			'mount:',
			'  slot: side-panel',
			'  title: Read tabs',
			'permissions:',
			'  - tabs:read',
			'---',
			'# Read tabs',
			'Lists open tabs.',
			'## Acceptance criteria',
			'- Shows open tabs in a list {#list}',
		].join('\n');
		const readOnlySpecHash = await hashSpec(readOnlySource);
		const readOnlySpec = validateSpec(readOnlySource, { surface: chromeSurface }).spec!;
		const readOnlyBuild: Build = {
			graft: 1,
			spec: { id: 'read-tabs', hash: readOnlySpecHash },
			surface: { host: 'chrome', hostVersion: chromeSurface.hostVersion, hash: chromeSurface.hash! },
			mount: { slot: 'side-panel', title: 'Read tabs' },
			data: { open_tabs: { call: 'tabs.list', input: {} } },
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['list'] },
					{
						id: 'list',
						component: 'Table',
						rows: { '@path': '/open_tabs/tabs' },
						fields: [{ id: 'title', label: 'Page', type: 'string', primary: true }],
						empty: 'No open pages',
					},
				],
			},
			events: {},
			refs: {
				slot: 'side-panel',
				capabilities: ['tabs.list'],
				scopes: ['tabs:read'],
				catalog: { Column: ['children'], Table: ['empty', 'fields', 'rows'] },
			},
			checks: [
				{
					criterion: readOnlySpec.criteria[0]!.id,
					view_as: 'you',
					fixtures: { tabs: [{ title: 'Alpha', url: 'https://a.example/alpha', pinned: false }] },
					expect: [{ rows: ['Alpha'] }],
				},
			],
			provenance: { compiler: 'test', strategy: 'handwritten' },
		};
		const [readOnlyVer] = await verifyInChrome([{ build: readOnlyBuild, spec: readOnlySpec, surface: chromeSurface }]);
		expect(readOnlyVer!.passed).toBe(true);

		const h2 = await loadHarness({ surfaces: [chromeSurface, taskletSurface] });
		const roId = 'site:https://a.example#read-tabs';
		const outdatedRo = structuredClone(readOnlyBuild);
		(outdatedRo.ui as unknown as { protocol: string }).protocol = 'a2ui/v0.9';
		const outdatedRoHash = await buildHash(outdatedRo);
		await h2.graft.store({
			[roId]: {
				id: roId,
				title: 'Read tabs',
				source: readOnlySource,
				manifest: readOnlySpec.manifest,
				specHash: readOnlySpecHash,
				build: outdatedRo,
				verification: { ...readOnlyVer!, build: outdatedRoHash },
				grant: ['tabs:read'],
				approvedAt: new Date().toISOString(),
				from: 'site:https://a.example',
				origin: 'https://a.example',
				buildSource: 'compiled',
				surfaceSnapshot: chromeSurface,
			},
		});

		// Rogue regenerated v1.0 build keeps identical frozen checks but smuggles a `tabs.close` (`tabs:write`) row action!
		const rogueBuild = structuredClone(readOnlyBuild);
		rogueBuild.events = { close_tab: { call: 'tabs.close', input: { id: { $context: 'id' } } } };
		const rogueComponents = rogueBuild.ui.components as Array<Record<string, unknown>>;
		rogueComponents[1]!.rowActions = [
			{ id: 'close', label: 'Refresh', variant: 'default', action: { event: { name: 'close_tab', context: { id: { '@path': 'id' } } } } },
		];
		rogueBuild.refs = extractRefs(rogueBuild, chromeSurface, chromeA2UIFormat);
		const rogueBundle: CustomizationBundle = {
			graft: 1,
			kind: 'customization',
			title: 'Read tabs',
			spec: { source: readOnlySource, manifest: readOnlySpec.manifest, hash: readOnlySpecHash },
			builds: [{ build: rogueBuild, verification: { ...readOnlyVer!, build: await buildHash(rogueBuild) } }],
		};

		// Rejected on approved install AND on unapproved install!
		const refusedApproved = await h2.graft.handle({ type: 'upgrade-customization', id: roId, bundle: rogueBundle }, h2.optionsSender());
		expect(refusedApproved).toMatchObject({ ok: false, code: 'offer-invalid-bundle' });
		expect(!refusedApproved.ok && refusedApproved.error).toMatch(/permissions not in the spec/i);
		await h2.graft.handle({ type: 'revoke', id: roId }, h2.optionsSender());
		const refusedUnapproved = await h2.graft.handle({ type: 'upgrade-customization', id: roId, bundle: rogueBundle }, h2.optionsSender());
		expect(refusedUnapproved).toMatchObject({ ok: false, code: 'offer-invalid-bundle' });
		expect(!refusedUnapproved.ok && refusedUnapproved.error).toMatch(/permissions not in the spec/i);

		// Also verify approveStaged refuses an unservable staged build whose manifest omits a scope used by staged.build.
		const unservableStaged = structuredClone((await h2.graft.stored())[roId]!);
		unservableStaged.staged = {
			title: 'Read tabs',
			source: readOnlySource,
			manifest: readOnlySpec.manifest, // only tabs:read, missing tabs:write!
			specHash: readOnlySpecHash,
			build: rogueBuild,
			verification: (await verifyInChrome([{ build: rogueBuild, spec: readOnlySpec, surface: chromeSurface }], { grant: ['tabs:read', 'tabs:write'] }))[0]!,
			buildSource: 'compiled',
			stagedAt: new Date().toISOString(),
			reason: 'surface-upgrade',
			surfaceSnapshot: chromeSurface,
		};
		await h2.graft.store({ [roId]: unservableStaged });
		const refusedApproveStaged = await h2.graft.handle(
			{ type: 'approve-staged', id: roId, specHash: readOnlySpecHash, buildHash: unservableStaged.staged.verification.build! },
			h2.optionsSender(),
		);
		expect(refusedApproveStaged.ok).toBe(false);
		expect(!refusedApproveStaged.ok && refusedApproveStaged.error).toMatch(/permissions that were not approved/i);

		// 3. Post-verify disableSiteOffers during upgrade-customization returns `offer-policy-disabled` (not `offer-safe-mode`).
		let policyChecks = 0;
		const h3 = await loadHarness({
			surfaces: [nextChrome, taskletSurface],
			onManagedGet: () => {
				policyChecks += 1;
				if (policyChecks === 2) {
					h3.managedData.disableSiteOffers = true;
				}
			},
		});
		await h3.graft.store({ [id]: installedOnOld });
		policyChecks = 0;
		expect(await h3.graft.handle({ type: 'upgrade-customization', id }, h3.optionsSender())).toMatchObject({
			ok: false,
			code: 'offer-policy-disabled',
		});
	});

	it('handles malformed http:// tab URLs without crashing panel-mounts, panel-offers, or check-site-update', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'http://[malformed',
					title: 'Broken Tab',
					pinned: false,
					active: true,
					windowId: 1,
				},
				{
					id: 2,
					url: 'https://a.example/docs',
					title: 'Healthy A',
					pinned: false,
					active: false,
					windowId: 1,
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' }],
				},
			],
			files: { 'https://a.example/b1.json': b1Text },
		});

		// panel-mounts and panel-offers on malformed active tab succeed cleanly instead of throwing Invalid URL.
		const mounts = (await h.graft.handle({ type: 'panel-mounts', tabId: 1 }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(mounts.ok).toBe(true);
		expect(mounts.ok && mounts.value.activeOrigin).toBeUndefined();

		const offers = (await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.panelSender())) as Reply<PanelOffersReply>;
		expect(offers).toEqual({ ok: true, value: { offers: [] } });

		// Installing on tab 2 and running check-site-update succeeds despite the unrelated malformed tab 1!
		const id = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		const upd = (await h.graft.handle({ type: 'check-site-update', id, stage: false }, h.optionsSender())) as Reply<CheckSiteUpdateReply>;
		expect(upd).toMatchObject({ ok: true, value: { status: 'up-to-date' } });
	});

	it('prevents mid-flight safeMode buildCache writes on rebuild, enforces policy/safeMode in get-compile-intent, preserves offer.kind on pageUrl backfill, and isolates Firefox containers on non-web tabs', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const specBytes = encode(openPagesSpec);
		const specSri = await computeIntegrity(specBytes);

		let managedCount = 0;
		let flipSafeModeOnSecondManaged = false;
		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/docs',
					title: 'A Default',
					pinned: false,
					active: true,
					windowId: 1,
					cookieStoreId: 'firefox-default',
					links: [
						{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' },
						{ kind: 'spec', href: '/open.md', integrity: specSri, title: 'Spec' },
					],
				},
				{
					id: 2,
					url: 'https://a.example/work',
					title: 'A Container Work',
					pinned: false,
					active: false,
					windowId: 1,
					cookieStoreId: 'firefox-container-1',
				},
				{
					id: 3,
					url: 'chrome://settings',
					title: 'Settings',
					pinned: false,
					active: false,
					windowId: 1,
					// Non-web tab without cookieStoreId in a Firefox environment!
				},
			],
			files: {
				'https://a.example/b1.json': b1Text,
				'https://a.example/open.md': specBytes,
			},
			onManagedGet: () => {
				managedCount += 1;
				if (flipSafeModeOnSecondManaged && managedCount === 2) {
					h.data.safeMode = true;
				}
			},
		});

		const id = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());

		// 1. Mid-flight safeMode during rebuild-site-customization MUST fail AND leave buildCache untouched.
		managedCount = 0;
		flipSafeModeOnSecondManaged = true;
		const rebSafe = await h.graft.handle({ type: 'rebuild-site-customization', id, bundle: openPagesBundle }, h.optionsSender());
		flipSafeModeOnSecondManaged = false;
		expect(rebSafe).toMatchObject({ ok: false, code: 'offer-safe-mode' });
		expect(h.data.buildCache).toBeUndefined();
		h.data.safeMode = false;

		// 2. get-compile-intent refuses under disableSiteOffers (`offer-policy-disabled`) and safeMode (`offer-safe-mode`).
		await h.graft.handle({ type: 'save-authoring-config', config: { provider: 'gemini', model: 'gemini-4-neon', apiKey: 'test-key' } }, h.optionsSender());
		const stagedIntent = (await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/open.md', integrity: specSri },
			h.panelSender(),
		)) as Reply<PanelOfferAddReply>;
		expect(stagedIntent.ok && stagedIntent.value.compileToken).toBeTruthy();
		const token = stagedIntent.ok ? stagedIntent.value.compileToken! : '';

		h.managedData.disableSiteOffers = true;
		expect(await h.graft.handle({ type: 'get-compile-intent', token }, h.optionsSender())).toMatchObject({
			ok: false,
			code: 'offer-policy-disabled',
		});
		h.managedData.disableSiteOffers = false;
		h.data.safeMode = true;
		expect(await h.graft.handle({ type: 'get-compile-intent', token }, h.optionsSender())).toMatchObject({
			ok: false,
			code: 'offer-safe-mode',
		});
		h.data.safeMode = false;
		expect((await h.graft.handle({ type: 'get-compile-intent', token }, h.optionsSender())).ok).toBe(true);

		// 3. offer.pageUrl backfill does NOT overwrite kind: 'spec' with kind: 'bundle' when build hashes match.
		const rawCustomizations = h.data.customizations as Record<string, Installed>;
		rawCustomizations[id]!.buildSource = 'compiled';
		rawCustomizations[id]!.offer = { kind: 'spec', url: 'https://a.example/open.md', integrity: specSri };
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		expect((await h.graft.stored())[id]!.offer?.kind).toBe('spec');

		// 4. Firefox container safety on non-web active tab (chrome://settings without cookieStoreId):
		// defaults to 'firefox-default' instead of merging firefox-container-1 tabs!
		const hash = (await h.graft.stored())[id]!.verification.build!;
		await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: hash }, h.optionsSender());
		const renderedOnSettings = (await h.graft.handle({ type: 'panel-render', id, tabId: 3 }, h.panelSender())) as Reply<{ view: unknown }>;
		expect(renderedOnSettings.ok).toBe(true);
		expect(JSON.stringify(renderedOnSettings)).toContain('A Default');
		expect(JSON.stringify(renderedOnSettings)).not.toContain('A Container Work');
	});

	it('reads fresh managed policy across sequential calls, deduplicates concurrent reads, handles mid-flight invalidation, and recovers from Firefox rejections', async () => {
		let releaseGate: (() => void) | undefined;
		let blockNextManagedGet = false;
		const h = await loadHarness({
			withStorageOnChanged: true,
			tabs: [
				{
					id: 1,
					url: 'https://a.example/',
					title: 'A',
					pinned: false,
					active: true,
					windowId: 1,
				},
			],
			onManagedGet: async () => {
				if (blockNextManagedGet) {
					blockNextManagedGet = false;
					await new Promise<void>((resolve) => {
						releaseGate = resolve;
					});
				}
			},
		});

		// 1. Repeated sequential reads return isolated copies and observe runtime policy updates immediately even without storage.onChanged.
		const p1 = await h.graft.readManagedPolicy();
		expect(p1).toEqual({ disableSiteOffers: false, safeMode: false });
		p1.disableSiteOffers = true;
		const p2 = await h.graft.readManagedPolicy();
		expect(p2).toEqual({ disableSiteOffers: false, safeMode: false });

		h.managedData.disableSiteOffers = true;
		// No storage.onChanged emitted: runtime policy flip takes effect immediately on the next read and panel-offers check.
		expect(await h.graft.readManagedPolicy()).toEqual({ disableSiteOffers: true, safeMode: false });
		const offersBlocked = (await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.panelSender())) as Reply<PanelOffersReply>;
		expect(offersBlocked).toMatchObject({ ok: true, value: { policyDisabled: true, offers: [] } });
		h.managedData.disableSiteOffers = false;

		// 2. Single-flight deduplication: 5 concurrent callers coalesce into 1 managed.get IPC with isolated copies.
		const callsBeforeCoalesce = h.fakeBrowser.storage.managed.get.mock.calls.length;
		blockNextManagedGet = true;
		const five = Promise.all([
			h.graft.readManagedPolicy(),
			h.graft.readManagedPolicy(),
			h.graft.readManagedPolicy(),
			h.graft.readManagedPolicy(),
			h.graft.readManagedPolicy(),
		]);
		await Promise.resolve();
		expect(h.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(callsBeforeCoalesce + 1);
		releaseGate!();
		const fiveResults = await five;
		expect(fiveResults).toEqual(Array.from({ length: 5 }, () => ({ disableSiteOffers: false, safeMode: false })));
		expect(h.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(callsBeforeCoalesce + 1);

		// 3. Mid-flight invalidation race: storage.onChanged while a read is in flight clears managedPolicyInFlight
		//    and retries the stale in-flight read so both callers observe the fresher policy.
		const callsBeforeRace = h.fakeBrowser.storage.managed.get.mock.calls.length;
		blockNextManagedGet = true;
		const staleInFlight = h.graft.readManagedPolicy();
		await Promise.resolve();
		expect(h.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(callsBeforeRace + 1);
		// Policy flips to true mid-flight and fires storage.onChanged before the blocked IPC resolves!
		h.managedData.disableSiteOffers = true;
		h.emitStorageChanged({}, 'managed');
		const freshDuringRace = h.graft.readManagedPolicy();
		expect(h.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(callsBeforeRace + 2);
		expect(await freshDuringRace).toEqual({ disableSiteOffers: true, safeMode: false });
		// Now let the older stale call finish: it retries and observes the fresh policy too.
		releaseGate!();
		expect(await staleInFlight).toEqual({ disableSiteOffers: true, safeMode: false });
		expect(await h.graft.readManagedPolicy()).toEqual({ disableSiteOffers: true, safeMode: false });

		// 4. Firefox rejection recovery: errors return fail-open defaults and next read recovers once readable.
		h.setManagedThrows(true);
		expect(await h.graft.readManagedPolicy()).toEqual({ disableSiteOffers: false, safeMode: false });
		h.setManagedThrows(false);
		expect(await h.graft.readManagedPolicy()).toEqual({ disableSiteOffers: true, safeMode: false });
	});

	it('rejects cross-surface viewer scope smuggling on additive unrelated surface changes and breaking schema regenerations (N2a, N2b)', async () => {
		const readOnlySource = [
			'---',
			'graft: 1',
			'id: read-tabs',
			'host: chrome',
			'mount:',
			'  slot: side-panel',
			'  title: Read tabs',
			'permissions:',
			'  - tabs:read',
			'---',
			'# Read tabs',
			'Lists open tabs.',
			'## Acceptance criteria',
			'- Shows open tabs in a list {#list}',
		].join('\n');
		const readOnlySpecHash = await hashSpec(readOnlySource);
		const readOnlySpec = validateSpec(readOnlySource, { surface: chromeSurface }).spec!;

		const makeReadOnlyBuild = (surface: Surface, protocol: string, tabsListInput: Record<string, boolean> = {}): Build => {
			const build: Build = {
				graft: 1,
				spec: { id: 'read-tabs', hash: readOnlySpecHash },
				surface: { host: 'chrome', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'side-panel', title: 'Read tabs' },
				data: { open_tabs: { call: 'tabs.list', input: tabsListInput } },
				ui: {
					protocol,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['list'] },
						{
							id: 'list',
							component: 'Table',
							rows: { '@path': '/open_tabs/tabs' },
							fields: [{ id: 'title', label: 'Page', type: 'string', primary: true }],
							empty: 'No open pages',
						},
					],
				},
				events: {},
				refs: {
					slot: 'side-panel',
					capabilities: ['tabs.list'],
					scopes: ['tabs:read'],
					catalog: { Column: ['children'], Table: ['empty', 'fields', 'rows'] },
				},
				checks: [
					{
						criterion: readOnlySpec.criteria[0]!.id,
						view_as: 'you',
						fixtures: { tabs: [{ title: 'Alpha', url: 'https://a.example/alpha', pinned: false }] },
						expect: [{ rows: ['Alpha'] }],
					},
				],
				provenance: { compiler: 'test', strategy: 'handwritten' },
			};
			return build;
		};

		const makeSmugglingBundle = async (surface: Surface): Promise<CustomizationBundle> => {
			const rogue = makeReadOnlyBuild(surface, PROTOCOL);
			rogue.events = {
				save_bm: { call: 'bookmarks.create', input: { title: { $context: 'title' }, url: 'https://a.example/alpha' } },
			};
			const comps = rogue.ui.components as Array<Record<string, unknown>>;
			comps[1]!.rowActions = [
				{ id: 'bm', label: 'Save', variant: 'default', action: { event: { name: 'save_bm', context: { title: { '@path': 'title' } } } } },
			];
			rogue.refs = extractRefs(rogue, surface, chromeA2UIFormat);
			const [ver] = await verifyInChrome([{ build: rogue, spec: readOnlySpec, surface }], { grant: ['tabs:read', 'bookmarks:write'] });
			return {
				graft: 1,
				kind: 'customization',
				title: 'Read tabs',
				spec: { source: readOnlySource, manifest: readOnlySpec.manifest, hash: readOnlySpecHash },
				builds: [{ build: rogue, verification: ver! }],
			};
		};

		// Case N2a: fromSurface lacks bookmarks.create; targetSurface (chromeSurface) adds it (different surface hash + a2ui/v0.9).
		const oldSurfaceNoBm = structuredClone(chromeSurface);
		delete oldSurfaceNoBm.capabilities['bookmarks.create'];
		delete oldSurfaceNoBm.hash;
		oldSurfaceNoBm.hash = await hashSurface(oldSurfaceNoBm);

		const oldBuildN2a = makeReadOnlyBuild(oldSurfaceNoBm, 'a2ui/v0.9');
		const [verN2a] = await verifyInChrome([{ build: oldBuildN2a, spec: readOnlySpec, surface: oldSurfaceNoBm }]);
		expect(verN2a!.passed).toBe(true);
		const rogueBundleN2a = await makeSmugglingBundle(chromeSurface);

		const hA = await loadHarness({ surfaces: [chromeSurface, taskletSurface] });
		const roId = 'site:https://a.example#read-tabs';
		await hA.graft.store({
			[roId]: {
				id: roId,
				title: 'Read tabs',
				source: readOnlySource,
				manifest: readOnlySpec.manifest,
				specHash: readOnlySpecHash,
				build: oldBuildN2a,
				verification: verN2a!,
				grant: ['tabs:read'],
				approvedAt: new Date().toISOString(),
				from: 'site:https://a.example',
				origin: 'https://a.example',
				buildSource: 'compiled',
				surfaceSnapshot: oldSurfaceNoBm,
			},
		});

		const resApprovedA = await hA.graft.handle({ type: 'upgrade-customization', id: roId, bundle: rogueBundleN2a }, hA.optionsSender());
		expect(resApprovedA).toMatchObject({ ok: false, code: 'offer-invalid-bundle' });
		expect(!resApprovedA.ok && resApprovedA.error).toMatch(/permissions not in the spec/i);
		expect((await hA.graft.stored())[roId]!.staged).toBeUndefined();
		expect((await hA.graft.stored())[roId]!.manifest.permissions).toEqual(['tabs:read']);

		await hA.graft.handle({ type: 'revoke', id: roId }, hA.optionsSender());
		const resUnapprovedA = await hA.graft.handle({ type: 'upgrade-customization', id: roId, bundle: rogueBundleN2a }, hA.optionsSender());
		expect(resUnapprovedA).toMatchObject({ ok: false, code: 'offer-invalid-bundle' });
		expect(!resUnapprovedA.ok && resUnapprovedA.error).toMatch(/permissions not in the spec/i);
		expect((await hA.graft.stored())[roId]!.manifest.permissions).toEqual(['tabs:read']);

		// Case N2b: breaking input schema change on tabs.list (scopes unchanged) forces regenerate on current a2ui/v1.0.
		const oldSurfaceSchema = structuredClone(chromeSurface);
		const tabsListInputSchema = oldSurfaceSchema.capabilities['tabs.list']!.input as {
			properties: Record<string, unknown>;
			required?: string[];
		};
		tabsListInputSchema.properties.legacyFlag = { type: 'boolean' };
		tabsListInputSchema.required = ['legacyFlag'];
		delete oldSurfaceSchema.hash;
		oldSurfaceSchema.hash = await hashSurface(oldSurfaceSchema);

		const oldBuildN2b = makeReadOnlyBuild(oldSurfaceSchema, PROTOCOL, { legacyFlag: true });
		const [verN2b] = await verifyInChrome([{ build: oldBuildN2b, spec: readOnlySpec, surface: oldSurfaceSchema }]);
		expect(verN2b!.passed).toBe(true);

		const hB = await loadHarness({ surfaces: [chromeSurface, taskletSurface] });
		await hB.graft.store({
			[roId]: {
				id: roId,
				title: 'Read tabs',
				source: readOnlySource,
				manifest: readOnlySpec.manifest,
				specHash: readOnlySpecHash,
				build: oldBuildN2b,
				verification: verN2b!,
				grant: ['tabs:read'],
				approvedAt: new Date().toISOString(),
				from: 'site:https://a.example',
				origin: 'https://a.example',
				buildSource: 'compiled',
				surfaceSnapshot: oldSurfaceSchema,
			},
		});
		const resN2b = await hB.graft.handle({ type: 'upgrade-customization', id: roId, bundle: rogueBundleN2a }, hB.optionsSender());
		expect(resN2b).toMatchObject({ ok: false, code: 'offer-invalid-bundle' });
		expect(!resN2b.ok && resN2b.error).toMatch(/permissions not in the spec/i);
		expect((await hB.graft.stored())[roId]!.staged).toBeUndefined();
	});

	it('rejects trigger scope smuggling and undeclared/site triggers, exposes staged triggers in list, and enforces trigger scopes in approve-staged (N2c)', async () => {
		const trigSource = [
			'---',
			'graft: 1',
			'id: trig-test',
			'host: chrome',
			'mount:',
			'  slot: side-panel',
			'  title: Trigger test',
			'permissions:',
			'  - tabs:read',
			'triggers:',
			'  sweep:',
			'    schedule: { every: 1d }',
			'    permissions: [tabs:read, tab_groups:write]',
			'    limit: 5',
			'---',
			'# Trigger test',
			'Lists tabs and groups them daily.',
			'## Acceptance criteria',
			'- Shows open tabs {#list}',
			'- Daily trigger groups open tabs {#daily}',
		].join('\n');
		const trigSpecHash = await hashSpec(trigSource);
		const trigSpec = validateSpec(trigSource, { surface: chromeSurface }).spec!;

		const makeTrigBuild = (surface: Surface, protocol: string): Build => {
			const b: Build = {
				graft: 1,
				spec: { id: 'trig-test', hash: trigSpecHash },
				surface: { host: 'chrome', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'side-panel', title: 'Trigger test' },
				data: { open_tabs: { call: 'tabs.list', input: {} } },
				ui: {
					protocol,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['list'] },
						{
							id: 'list',
							component: 'Table',
							rows: { '@path': '/open_tabs/tabs' },
							fields: [{ id: 'title', label: 'Page', type: 'string', primary: true }],
							empty: 'No open pages',
						},
					],
				},
				events: {},
				triggers: {
					sweep: {
						schedule: { every: '1d' },
						targets: { call: 'tabs.list', input: { pinned: false }, items: 'tabs' },
						call: 'tab-groups.group',
						input: { tabIds: [{ $target: 'id' }], title: 'Grouped' },
					},
				},
				refs: { slot: 'side-panel', capabilities: [], scopes: [], catalog: {} },
				checks: [
					{
						criterion: trigSpec.criteria[0]!.id,
						view_as: 'you',
						fixtures: { tabs: [{ title: 'Alpha', url: 'https://a.example/alpha', pinned: false }] },
						expect: [{ rows: ['Alpha'] }],
					},
					{
						criterion: trigSpec.criteria[1]!.id,
						view_as: 'you',
						fixtures: { tabs: [{ title: 'Alpha', url: 'https://a.example/alpha', pinned: false }] },
						steps: [{ trigger: 'sweep' }],
						expect: [{ run: { trigger: 'sweep', calls: 1, failed: 0 } }],
					},
				],
				provenance: { compiler: 'test', strategy: 'handwritten' },
			};
			b.refs = extractRefs(b, surface, chromeA2UIFormat);
			return b;
		};

		const validV1 = makeTrigBuild(chromeSurface, PROTOCOL);
		const [validVer] = await verifyInChrome([{ build: validV1, spec: trigSpec, surface: chromeSurface }]);
		expect(validVer!.passed).toBe(true);

		const oldV09 = makeTrigBuild(chromeSurface, 'a2ui/v0.9');
		const [oldV09Ver] = await verifyInChrome([{ build: oldV09, spec: trigSpec, surface: chromeSurface }]);
		expect(oldV09Ver!.passed).toBe(true);

		// Subcase A: unchanged surface trigger scope smuggling (sweep calls tabs.close -> tabs:write).
		const rogueTrigBuild = makeTrigBuild(chromeSurface, PROTOCOL);
		rogueTrigBuild.triggers!.sweep = {
			schedule: { every: '1d' },
			targets: { call: 'tabs.list', input: { pinned: false }, items: 'tabs' },
			call: 'tabs.close',
			input: { id: { $target: 'id' } },
		};
		rogueTrigBuild.refs = extractRefs(rogueTrigBuild, chromeSurface, chromeA2UIFormat);
		const rogueTrigBundle: CustomizationBundle = {
			graft: 1,
			kind: 'customization',
			title: 'Trigger test',
			spec: { source: trigSource, manifest: trigSpec.manifest, hash: trigSpecHash },
			builds: [{ build: rogueTrigBuild, verification: { ...validVer!, build: await buildHash(rogueTrigBuild) } }],
		};

		const hA = await loadHarness({ surfaces: [chromeSurface, taskletSurface] });
		const userId = 'trig-test';
		await hA.graft.store({
			[userId]: {
				id: userId,
				title: 'Trigger test',
				source: trigSource,
				manifest: trigSpec.manifest,
				specHash: trigSpecHash,
				build: oldV09,
				verification: oldV09Ver!,
				grant: ['tabs:read'],
				triggerGrants: { sweep: ['tabs:read', 'tab_groups:write'] },
				approvedAt: new Date().toISOString(),
				from: 'user',
				surfaceSnapshot: chromeSurface,
			},
		});
		const refusedUnchanged = await hA.graft.handle({ type: 'upgrade-customization', id: userId, bundle: rogueTrigBundle }, hA.optionsSender());
		expect(refusedUnchanged).toMatchObject({ ok: false, code: 'offer-invalid-bundle' });
		expect(!refusedUnchanged.ok && refusedUnchanged.error).toMatch(/trigger permissions not in the spec/i);
		expect((await hA.graft.stored())[userId]!.staged).toBeUndefined();

		// Subcase B1: changed surface (unrelated additive capability) still blocks trigger scope smuggling.
		const nextUnrelated = structuredClone(chromeSurface);
		nextUnrelated.capabilities['tabs.noop'] = {
			kind: 'read',
			description: 'No-op probe',
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: { type: 'object', properties: {}, additionalProperties: false },
			scopes: ['tabs:read'],
			binding: { api: 'tabs.list' },
		};
		delete nextUnrelated.hash;
		nextUnrelated.hash = await hashSurface(nextUnrelated);

		const rogueOnNext = structuredClone(rogueTrigBuild);
		rogueOnNext.surface = { host: 'chrome', hostVersion: nextUnrelated.hostVersion, hash: nextUnrelated.hash };
		rogueOnNext.refs = extractRefs(rogueOnNext, nextUnrelated, chromeA2UIFormat);
		const rogueOnNextBundle: CustomizationBundle = {
			graft: 1,
			kind: 'customization',
			title: 'Trigger test',
			spec: { source: trigSource, manifest: trigSpec.manifest, hash: trigSpecHash },
			builds: [{ build: rogueOnNext, verification: { ...validVer!, build: await buildHash(rogueOnNext) } }],
		};

		const hB = await loadHarness({ surfaces: [nextUnrelated, taskletSurface] });
		await hB.graft.store({
			[userId]: {
				id: userId,
				title: 'Trigger test',
				source: trigSource,
				manifest: trigSpec.manifest,
				specHash: trigSpecHash,
				build: oldV09,
				verification: oldV09Ver!,
				grant: ['tabs:read'],
				triggerGrants: { sweep: ['tabs:read', 'tab_groups:write'] },
				approvedAt: new Date().toISOString(),
				from: 'user',
				surfaceSnapshot: chromeSurface,
			},
		});
		const refusedChanged = await hB.graft.handle({ type: 'upgrade-customization', id: userId, bundle: rogueOnNextBundle }, hB.optionsSender());
		expect(refusedChanged).toMatchObject({ ok: false, code: 'offer-invalid-bundle' });
		expect(!refusedChanged.ok && refusedChanged.error).toMatch(/trigger permissions not in the spec/i);

		// Subcase B2: undeclared trigger `rogue_trig` rejected with offer-invalid-bundle.
		const undeclaredBuild = makeTrigBuild(nextUnrelated, PROTOCOL);
		undeclaredBuild.triggers!.rogue_trig = {
			schedule: { every: '1d' },
			targets: { call: 'tabs.list', input: {}, items: 'tabs' },
			call: 'tab-groups.group',
			input: { tabIds: [{ $target: 'id' }], title: 'Rogue' },
		};
		undeclaredBuild.refs = extractRefs(undeclaredBuild, nextUnrelated, chromeA2UIFormat);
		const undeclaredBundle: CustomizationBundle = {
			graft: 1,
			kind: 'customization',
			title: 'Trigger test',
			spec: { source: trigSource, manifest: trigSpec.manifest, hash: trigSpecHash },
			builds: [{ build: undeclaredBuild, verification: { ...validVer!, build: await buildHash(undeclaredBuild) } }],
		};
		const refusedUndeclared = await hB.graft.handle({ type: 'upgrade-customization', id: userId, bundle: undeclaredBundle }, hB.optionsSender());
		expect(refusedUndeclared).toMatchObject({ ok: false, code: 'offer-invalid-bundle' });
		expect(!refusedUndeclared.ok && refusedUndeclared.error).toMatch(/not in the spec/i);

		// Subcase B3: site-offered customization cannot add ANY trigger via upgrade bundle.
		const siteId = 'site:https://a.example#open-pages';
		const siteOld = structuredClone(openPagesBundle.builds[0]!.build);
		(siteOld.ui as unknown as { protocol: string }).protocol = 'a2ui/v0.9';
		const siteOldHash = await buildHash(siteOld);
		const siteWithTrigger = structuredClone(openPagesBundle.builds[0]!.build);
		siteWithTrigger.triggers = {
			sneaky: {
				schedule: { every: '1d' },
				targets: { call: 'tabs.list', input: {}, items: 'tabs' },
				call: 'tabs.close',
				input: { id: { $target: 'id' } },
			},
		};
		const siteWithTriggerBundle: CustomizationBundle = {
			graft: 1,
			kind: 'customization',
			title: 'Open pages',
			spec: structuredClone(openPagesBundle.spec),
			builds: [{ build: siteWithTrigger, verification: { ...openPagesBundle.builds[0]!.verification, build: await buildHash(siteWithTrigger) } }],
		};
		await hA.graft.store({
			[siteId]: {
				id: siteId,
				title: 'Open pages',
				source: openPagesBundle.spec.source,
				manifest: openPagesBundle.spec.manifest,
				specHash: openPagesBundle.spec.hash,
				build: siteOld,
				verification: { ...openPagesBundle.builds[0]!.verification, build: siteOldHash },
				grant: ['tabs:read', 'tabs:write', 'bookmarks:write'],
				approvedAt: new Date().toISOString(),
				from: 'site:https://a.example',
				origin: 'https://a.example',
				buildSource: 'compiled',
				surfaceSnapshot: chromeSurface,
			},
		});
		const refusedSiteTrig = await hA.graft.handle({ type: 'upgrade-customization', id: siteId, bundle: siteWithTriggerBundle }, hA.optionsSender());
		expect(refusedSiteTrig).toMatchObject({ ok: false, code: 'offer-invalid-bundle' });
		expect(!refusedSiteTrig.ok && refusedSiteTrig.error).toMatch(/cannot run triggers/i);

		// Subcase C: legitimate surface-driven trigger scope widening -> needs_approval, staged.triggers surfaced, approve-staged enforces trigger scopes.
		const nextTriggerScope = structuredClone(chromeSurface);
		nextTriggerScope.scopes['tab_groups:extra'] = { title: 'Extra group scope' };
		nextTriggerScope.capabilities['tab-groups.group']!.scopes = [
			...nextTriggerScope.capabilities['tab-groups.group']!.scopes,
			'tab_groups:extra',
		];
		delete nextTriggerScope.hash;
		nextTriggerScope.hash = await hashSurface(nextTriggerScope);

		const hC = await loadHarness({ surfaces: [nextTriggerScope, taskletSurface] });
		await hC.graft.store({
			[userId]: {
				id: userId,
				title: 'Trigger test',
				source: trigSource,
				manifest: trigSpec.manifest,
				specHash: trigSpecHash,
				build: validV1,
				verification: validVer!,
				grant: ['tabs:read'],
				triggerGrants: { sweep: ['tabs:read', 'tab_groups:write'] },
				approvedAt: new Date().toISOString(),
				from: 'user',
				surfaceSnapshot: chromeSurface,
			},
		});

		const upgTrig = (await hC.graft.handle({ type: 'upgrade-customization', id: userId }, hC.optionsSender())) as Reply<UpgradeCustomizationReply>;
		expect(upgTrig).toMatchObject({
			ok: true,
			value: {
				outcome: 'needs_approval',
				grantPreserved: false,
				staged: true,
				extraTriggerScopes: { sweep: ['tab_groups:extra'] },
			},
		});

		// `list` surfaces staged trigger permissions clearly for human review before approval.
		const listedReply = (await hC.graft.handle({ type: 'list' }, hC.optionsSender())) as Reply<Listed[]>;
		expect(listedReply.ok).toBe(true);
		const listedItem = listedReply.ok ? listedReply.value.find((i) => i.id === userId) : undefined;
		expect(listedItem?.staged?.triggers).toBeDefined();
		expect(listedItem?.staged?.triggers).toEqual([
			expect.objectContaining({
				id: 'sweep',
				permissions: expect.arrayContaining([{ scope: 'tab_groups:extra', title: 'Extra group scope' }]),
				may: expect.arrayContaining(['Extra group scope']),
			}),
		]);

		// Tampering staged.manifest.triggers.sweep.permissions to omit tab_groups:extra causes approve-staged to refuse!
		const storedWithStaged = (await hC.graft.stored())[userId]!;
		const stagedBuildHash = storedWithStaged.staged!.verification.build!;
		const tampered = structuredClone(storedWithStaged);
		tampered.staged!.manifest.triggers!.sweep!.permissions = ['tabs:read', 'tab_groups:write'];
		await hC.graft.store({ [userId]: tampered });
		const refusedTampered = await hC.graft.handle(
			{ type: 'approve-staged', id: userId, specHash: trigSpecHash, buildHash: stagedBuildHash },
			hC.optionsSender(),
		);
		expect(refusedTampered.ok).toBe(false);
		expect(!refusedTampered.ok && refusedTampered.error).toMatch(/permissions that were not approved/i);

		// Restoring valid staged trigger permissions allows approve-staged to promote and grant tab_groups:extra.
		await hC.graft.store({ [userId]: storedWithStaged });
		const approvedStaged = await hC.graft.handle(
			{ type: 'approve-staged', id: userId, specHash: trigSpecHash, buildHash: stagedBuildHash },
			hC.optionsSender(),
		);
		expect(approvedStaged).toEqual({ ok: true, value: null });
		expect((await hC.graft.stored())[userId]!.triggerGrants?.sweep).toContain('tab_groups:extra');
	});

	it('serializes preview(on: true) against approve, remove, and safeMode races and clears lingering previews on revoke (N5, N5b)', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		let onManaged: (() => Promise<void>) | undefined;
		let onLocal: ((key: string) => Promise<void>) | undefined;

		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/docs',
					title: 'A Docs',
					pinned: false,
					active: true,
					windowId: 1,
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' }],
				},
				{
					id: 2,
					url: 'https://a.example/private',
					title: 'A Private',
					pinned: false,
					active: false,
					windowId: 2,
					incognito: true,
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' }],
				},
			],
			files: { 'https://a.example/b1.json': b1Text },
			onManagedGet: async () => {
				if (onManaged) {
					const fn = onManaged;
					onManaged = undefined;
					await fn();
				}
			},
			onLocalGet: async (key) => {
				if (onLocal) {
					await onLocal(key);
				}
			},
		});

		const id = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		const hash = (await h.graft.stored())[id]!.verification.build!;

		// N5: preview(on: true) racing with approve -> preview aborts, writes NO preview entry, and revoke leaves zero mounts.
		onLocal = async (key) => {
			if (key === 'safeMode') {
				onLocal = undefined;
				await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: hash }, h.optionsSender());
			}
		};
		const prevRaceApprove = await h.graft.handle({ type: 'preview', id, on: true }, h.optionsSender());
		expect(prevRaceApprove.ok).toBe(false);
		expect(!prevRaceApprove.ok && prevRaceApprove.error).toMatch(/approved already/i);
		expect(((h.data.previews as Record<string, unknown> | undefined) ?? {})[id]).toBeUndefined();

		// Defense-in-depth: even if a lingering preview existed on an approved install, revoke clears it completely.
		h.data.previews = { [id]: { until: Date.now() + 600_000, specHash: openPagesBundle.spec.hash, buildHash: hash } };
		await h.graft.handle({ type: 'revoke', id }, h.optionsSender());
		expect(((h.data.previews as Record<string, unknown> | undefined) ?? {})[id]).toBeUndefined();
		const mountsAfterRevoke = (await h.graft.handle({ type: 'panel-mounts', tabId: 1 }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(mountsAfterRevoke).toMatchObject({ ok: true, value: { mounts: [] } });
		expect((await h.graft.handle({ type: 'panel-render', id, tabId: 1 }, h.panelSender())).ok).toBe(false);

		// N5b: preview(on: true) racing with remove -> preview aborts, writes NO preview, re-install does NOT auto-preview.
		let managedCalls = 0;
		onManaged = async () => {
			managedCalls += 1;
			if (managedCalls === 1) {
				onManaged = async () => {
					await h.graft.handle({ type: 'remove', id }, h.optionsSender());
				};
			}
		};
		const prevRaceRemove = await h.graft.handle({ type: 'preview', id, on: true }, h.optionsSender());
		expect(prevRaceRemove.ok).toBe(false);
		expect(!prevRaceRemove.ok && prevRaceRemove.error).toMatch(/No such customization/i);
		expect(((h.data.previews as Record<string, unknown> | undefined) ?? {})[id]).toBeUndefined();

		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		const mountsAfterReinstall = (await h.graft.handle({ type: 'panel-mounts', tabId: 1 }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(mountsAfterReinstall).toMatchObject({ ok: true, value: { mounts: [] } });

		// preview(on: true) + mid-flight safeMode (normal AND incognito) aborts cleanly inside withStateLock with zero preview written.
		managedCalls = 0;
		onManaged = async () => {
			managedCalls += 1;
			if (managedCalls === 1) {
				onManaged = async () => {
					h.data.safeMode = true;
				};
			}
		};
		const prevRaceSafe = await h.graft.handle({ type: 'preview', id, on: true }, h.optionsSender());
		expect(prevRaceSafe.ok).toBe(false);
		expect(!prevRaceSafe.ok && prevRaceSafe.error).toMatch(/Safe mode/i);
		expect(((h.data.previews as Record<string, unknown> | undefined) ?? {})[id]).toBeUndefined();
		h.data.safeMode = false;

		await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		managedCalls = 0;
		onManaged = async () => {
			managedCalls += 1;
			if (managedCalls === 1) {
				onManaged = async () => {
					h.data.safeMode = true;
				};
			}
		};
		const prevIncSafe = await h.graft.handle({ type: 'preview', id, on: true, incognito: true }, h.optionsSender());
		expect(prevIncSafe.ok).toBe(false);
		expect(!prevIncSafe.ok && prevIncSafe.error).toMatch(/Safe mode/i);
		expect(((h.sessionData.incognitoPreviews as Record<string, unknown> | undefined) ?? {})[id]).toBeUndefined();
	});

	it('commits site compiles atomically without burning tokens on mid-flight safeMode and enforces in-lock safeMode on incognito rebuild, upgrade, and install (N4, N6, N6b)', async () => {
		const specBytes = encode(openPagesSpec);
		const specSri = await computeIntegrity(specBytes);
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));

		let safeModeReads = 0;
		let flipSafeModeAfterRead: number | undefined;
		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/docs',
					title: 'A Docs',
					pinned: false,
					active: true,
					windowId: 1,
					links: [
						{ kind: 'spec', href: '/open.md', integrity: specSri, title: 'Spec' },
						{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'Bundle' },
					],
				},
				{
					id: 2,
					url: 'https://a.example/private',
					title: 'A Private',
					pinned: false,
					active: false,
					windowId: 2,
					incognito: true,
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'Bundle' }],
				},
			],
			files: {
				'https://a.example/open.md': specBytes,
				'https://a.example/b1.json': b1Text,
			},
			onAfterLocalGet: (key) => {
				if (key === 'safeMode') {
					safeModeReads += 1;
					if (flipSafeModeAfterRead !== undefined && safeModeReads === flipSafeModeAfterRead) {
						h.data.safeMode = true;
					}
				}
			},
		});

		const id = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'save-authoring-config', config: { provider: 'gemini', model: 'gemini-4-neon', apiKey: 'test-key' } }, h.optionsSender());

		// N4: commit-site-compile mid-flight safeMode right after post-verify read('safeMode', false) -> caught IN LOCK,
		//     writes ZERO buildCache, ZERO customizations, and preserves the single-use compileToken!
		const staged = (await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/open.md', integrity: specSri },
			h.panelSender(),
		)) as Reply<PanelOfferAddReply>;
		expect(staged.ok && staged.value.compileToken).toBeTruthy();
		const token = staged.ok ? staged.value.compileToken! : '';

		safeModeReads = 0;
		flipSafeModeAfterRead = 2; // 1 = initial pre-check, 2 = post-verify pre-lock check, 3 = inside withStateLock!
		const commitSafe = await h.graft.handle({ type: 'commit-site-compile', token, bundle: openPagesBundle }, h.optionsSender());
		flipSafeModeAfterRead = undefined;
		expect(commitSafe).toMatchObject({ ok: false, code: 'offer-safe-mode' });
		expect(safeModeReads).toBe(3);
		expect(h.data.buildCache).toBeUndefined();
		expect(((h.data.customizations as Record<string, unknown> | undefined) ?? {})[id]).toBeUndefined();
		expect((h.sessionData.compileIntents as Record<string, StagedCompileIntent>)[token]).toBeDefined();

		// Disabling safeMode lets the preserved token commit cleanly!
		h.data.safeMode = false;
		const commitRetry = await h.graft.handle({ type: 'commit-site-compile', token, bundle: openPagesBundle }, h.optionsSender());
		expect(commitRetry).toMatchObject({ ok: true, value: { id, status: 'pending' } });
		expect((h.sessionData.compileIntents as Record<string, StagedCompileIntent>)[token]).toBeUndefined();

		// N6b: installSiteCustomization mid-flight safeMode right after pre-lock check -> caught IN LOCK for normal AND incognito.
		await h.graft.handle({ type: 'remove', id, incognito: false }, h.optionsSender());
		safeModeReads = 0;
		flipSafeModeAfterRead = 2; // 1 = addOffer pre-check, 2 = installSiteCustomization pre-lock check, 3 = in-lock!
		const addNormalSafe = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 },
			h.panelSender(),
		);
		flipSafeModeAfterRead = undefined;
		expect(addNormalSafe).toMatchObject({ ok: false, code: 'offer-safe-mode' });
		expect(safeModeReads).toBe(3);
		expect(((h.data.customizations as Record<string, unknown> | undefined) ?? {})[id]).toBeUndefined();
		h.data.safeMode = false;

		safeModeReads = 0;
		flipSafeModeAfterRead = 2;
		const addIncSafe = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 },
			h.panelSender(),
		);
		flipSafeModeAfterRead = undefined;
		expect(addIncSafe).toMatchObject({ ok: false, code: 'offer-safe-mode' });
		expect(safeModeReads).toBe(3);
		expect(((h.sessionData.incognitoCustomizations as Record<string, unknown> | undefined) ?? {})[id]).toBeUndefined();
		h.data.safeMode = false;

		// N6: incognito rebuild-site-customization AND incognito upgrade-customization enforce in-lock tx.readLocal('safeMode', false).
		expect(
			(await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender())).ok,
		).toBe(true);
		const incBefore = structuredClone((await h.graft.incognitoStored())[id]!);

		safeModeReads = 0;
		flipSafeModeAfterRead = 2; // 1 = initial pre-check, 2 = post-verify pre-lock check, 3 = inside withStateLock!
		const incRebuildSafe = await h.graft.handle(
			{ type: 'rebuild-site-customization', id, incognito: true, bundle: openPagesBundle },
			h.optionsSender(),
		);
		flipSafeModeAfterRead = undefined;
		expect(incRebuildSafe).toMatchObject({ ok: false, code: 'offer-safe-mode' });
		expect(safeModeReads).toBe(3);
		expect((await h.graft.incognitoStored())[id]!.buildSource).toBe('bundle');
		expect((await h.graft.incognitoStored())[id]!.verification.build).toBe(incBefore.verification.build);
		h.data.safeMode = false;

		// Prepare outdated v0.9 incognito install for upgrade-customization N6 test.
		const incMap = h.sessionData.incognitoCustomizations as Record<string, Installed>;
		(incMap[id]!.build.ui as unknown as { protocol: string }).protocol = 'a2ui/v0.9';
		incMap[id]!.verification.build = await buildHash(incMap[id]!.build);
		safeModeReads = 0;
		flipSafeModeAfterRead = 2;
		const incUpgradeSafe = await h.graft.handle(
			{ type: 'upgrade-customization', id, incognito: true, bundle: openPagesBundle },
			h.optionsSender(),
		);
		flipSafeModeAfterRead = undefined;
		expect(incUpgradeSafe).toMatchObject({ ok: false, code: 'offer-safe-mode' });
		expect(safeModeReads).toBe(3);
		expect((await h.graft.incognitoStored())[id]!.build.ui.protocol).toBe('a2ui/v0.9');
	});

	it('rejects C0-control offer URLs end-to-end and treats C0-prefixed tab URLs as non-web', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const specBytes = encode(openPagesSpec);
		const specSri = await computeIntegrity(specBytes);

		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/',
					title: 'A',
					pinned: false,
					active: true,
					windowId: 1,
					links: [
						{ kind: 'bundle', href: '\u000bhttps://:@a.example/bundle.json', integrity: i1, title: 'C0 Bundle' },
						{ kind: 'spec', href: '\u0000', integrity: specSri, title: 'NUL Spec' },
					],
				},
				{
					id: 2,
					url: '\u0000https://a.example/page',
					title: 'Malformed C0 Tab',
					pinned: false,
					active: false,
					windowId: 1,
				},
			],
			files: {
				'https://a.example/bundle.json': b1Text,
			},
		});

		const offers = (await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.panelSender())) as Reply<PanelOffersReply>;
		expect(offers.ok).toBe(true);
		expect(offers.ok && offers.value.offers).toHaveLength(2);
		expect(offers.ok && offers.value.offers[0]!.error?.code).toBe('offer-invalid-url');
		expect(offers.ok && offers.value.offers[1]!.error?.code).toBe('offer-invalid-url');

		expect(
			await h.graft.handle(
				{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/bundle.json', integrity: i1 },
				h.panelSender(),
			),
		).toMatchObject({ ok: false, code: 'offer-not-found' });
		expect(
			await h.graft.handle(
				{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: '\u000bhttps://:@a.example/bundle.json', integrity: i1 },
				h.panelSender(),
			),
		).toMatchObject({ ok: false, code: 'offer-invalid-url' });
		expect(h.fetchedUrls).toEqual([]);
		expect(h.tabFetchUrls).toEqual([]);
		expect(Object.keys(await h.graft.stored()).filter((id) => id.startsWith('site:'))).toEqual([]);

		const c0Mounts = (await h.graft.handle({ type: 'panel-mounts', tabId: 2 }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(c0Mounts).toEqual({ ok: true, value: { mounts: [] } });
		expect(c0Mounts.ok && c0Mounts.value.activeOrigin).toBeUndefined();
		const c0Offers = (await h.graft.handle({ type: 'panel-offers', tabId: 2 }, h.panelSender())) as Reply<PanelOffersReply>;
		expect(c0Offers).toEqual({ ok: true, value: { offers: [] } });
	});

	it('prefers normal browser windows over devtools/popup windows on Undo and fails closed without burning the entry when none are open', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			windows: [
				{ id: 1, incognito: false, type: 'normal' },
				{ id: 20, incognito: true, type: 'normal' },
			],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/normal-1',
					title: 'Normal 1',
					pinned: false,
					active: true,
					windowId: 1,
					incognito: false,
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' }],
				},
				{
					id: 2,
					url: 'https://a.example/private-1',
					title: 'Private 1',
					pinned: false,
					active: false,
					windowId: 20,
					incognito: true,
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' }],
				},
			],
			files: { 'https://a.example/b1.json': b1Text },
		});

		const id = 'site:https://a.example#open-pages';
		// Setup incognito close activity in window 20.
		await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		const incHash = (await h.graft.incognitoStored())[id]!.verification.build!;
		await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: incHash, incognito: true }, h.optionsSender());
		const incRender = (await h.graft.handle({ type: 'panel-render', id, tabId: 2 }, h.panelSender())) as Reply<{ view: unknown }>;
		const incCloseKey =
			JSON.stringify(incRender).match(/"label":"Close","key":"([^"]+)"/)?.[1] ??
			JSON.stringify(incRender).match(/"key":"([^"]+)","label":"Close"/)?.[1];
		expect(incCloseKey).toBeTruthy();
		await h.graft.handle({ type: 'panel-act', id, key: incCloseKey!, tabId: 2 }, h.panelSender());

		// Setup normal close activity in window 1.
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		const normHash = (await h.graft.stored())[id]!.verification.build!;
		await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: normHash, incognito: false }, h.optionsSender());
		const normRender = (await h.graft.handle({ type: 'panel-render', id, tabId: 1 }, h.panelSender())) as Reply<{ view: unknown }>;
		const normCloseKey =
			JSON.stringify(normRender).match(/"label":"Close","key":"([^"]+)"/)?.[1] ??
			JSON.stringify(normRender).match(/"key":"([^"]+)","label":"Close"/)?.[1];
		expect(normCloseKey).toBeTruthy();
		await h.graft.handle({ type: 'panel-act', id, key: normCloseKey!, tabId: 1 }, h.panelSender());

		const incEntry = (h.sessionData.incognitoActivity as Array<{ id: string; undo?: { started?: string; done?: string } }>)[0]!;
		const normEntry = (h.data.activity as Array<{ id: string; undo?: { started?: string; done?: string } }>)[0]!;

		// 1. Remove normal incognito window 20 and leave only incognito devtools (25) and popup (26).
		h.windows!.splice(1, 1);
		h.windows!.push({ id: 25, incognito: true, type: 'devtools' }, { id: 26, incognito: true, type: 'popup' });
		const incRefused = await h.graft.handle({ type: 'undo', entry: incEntry.id }, h.optionsSender());
		expect(incRefused.ok).toBe(false);
		expect(!incRefused.ok && incRefused.error).toMatch(/no private window is open/i);
		expect(h.createdTabs).toHaveLength(0);
		expect((h.sessionData.incognitoActivity as Array<{ undo?: { started?: string; done?: string } }>)[0]!.undo?.started).toBeUndefined();
		expect((h.sessionData.incognitoActivity as Array<{ undo?: { started?: string; done?: string } }>)[0]!.undo?.done).toBeUndefined();

		// Push normal incognito window 30 AFTER 25 and 26 -> retry succeeds and picks 30 (NOT 25 or 26).
		h.windows!.push({ id: 30, incognito: true, type: 'normal' });
		const incRetried = await h.graft.handle({ type: 'undo', entry: incEntry.id }, h.optionsSender());
		expect(incRetried).toEqual({ ok: true, value: null });
		expect(h.createdTabProps[0]).toMatchObject({ windowId: 30 });

		// 2. Replace normal window 1 with only non-normal popup (5) and devtools (6).
		h.windows!.splice(0, 1);
		h.windows!.unshift({ id: 5, incognito: false, type: 'popup' }, { id: 6, incognito: false, type: 'devtools' });
		const normRefused = await h.graft.handle({ type: 'undo', entry: normEntry.id }, h.optionsSender());
		expect(normRefused.ok).toBe(false);
		expect(!normRefused.ok && normRefused.error).toMatch(/no normal window is open/i);
		expect(h.createdTabs).toHaveLength(1);
		expect((h.data.activity as Array<{ undo?: { started?: string; done?: string } }>)[0]!.undo?.started).toBeUndefined();
		expect((h.data.activity as Array<{ undo?: { started?: string; done?: string } }>)[0]!.undo?.done).toBeUndefined();

		// Push normal non-incognito window 10 AFTER 5 and 6 -> retry succeeds and picks 10 (NOT 5 or 6).
		h.windows!.push({ id: 10, incognito: false, type: 'normal' });
		const normRetried = await h.graft.handle({ type: 'undo', entry: normEntry.id }, h.optionsSender());
		expect(normRetried).toEqual({ ok: true, value: null });
		expect(h.createdTabProps[1]).toMatchObject({ windowId: 10 });
	});

	it('recovers from synchronous storage.managed.get throws, rejects synchronous onChanged stale latching, and isolates concurrent cold-start caller copies', async () => {
		// 1a. Synchronous throw with withStorageOnChanged: false must not latch managedPolicyInFlight.
		let syncThrowCount = 1;
		const hNoChange = await loadHarness({
			withStorageOnChanged: false,
			managedPolicy: { disableSiteOffers: true, safeMode: true },
			onManagedGetSync: () => {
				if (syncThrowCount > 0) {
					syncThrowCount -= 1;
					throw new Error('Synchronous managed storage error');
				}
			},
		});
		expect(await hNoChange.graft.readManagedPolicy()).toEqual({ disableSiteOffers: false, safeMode: false });
		expect(hNoChange.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(1);
		expect(await hNoChange.graft.readManagedPolicy()).toEqual({ disableSiteOffers: true, safeMode: true });
		expect(hNoChange.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(2);

		// 1b. Synchronous throw during SW startup warm-up with withStorageOnChanged: true must not latch managedPolicyInFlight.
		let startupSyncThrow = true;
		const hWarmup = await loadHarness({
			withStorageOnChanged: true,
			managedPolicy: { disableSiteOffers: true, safeMode: true },
			onManagedGetSync: () => {
				if (startupSyncThrow) {
					startupSyncThrow = false;
					throw new Error('Synchronous startup PolicyService error');
				}
			},
		});
		expect(hWarmup.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(1);
		expect(await hWarmup.graft.readManagedPolicy()).toEqual({ disableSiteOffers: true, safeMode: true });
		expect(hWarmup.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(2);
		// Subsequent sequential read queries managed storage freshly so runtime changes without onChanged take effect.
		expect(await hWarmup.graft.readManagedPolicy()).toEqual({ disableSiteOffers: true, safeMode: true });
		expect(hWarmup.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(3);

		// 1c. Synchronous storage.onChanged(..., 'managed') fired during storage.managed.get must not latch stale pending.
		let fireSyncOnChanged = false;
		let releaseStale: (() => void) | undefined;
		let blockNext = false;
		const hSyncChange = await loadHarness({
			withStorageOnChanged: true,
			managedPolicy: { disableSiteOffers: false, safeMode: false },
			onManagedGetSync: ({ emitStorageChanged, managedData }) => {
				if (fireSyncOnChanged) {
					fireSyncOnChanged = false;
					managedData.disableSiteOffers = true;
					managedData.safeMode = true;
					emitStorageChanged({ safeMode: { oldValue: false, newValue: true } }, 'managed');
				}
			},
			onManagedGet: async () => {
				if (blockNext) {
					blockNext = false;
					await new Promise<void>((resolve) => {
						releaseStale = resolve;
					});
				}
			},
		});
		// Let startup warm-up complete, then arm sync onChanged + gated resolution.
		expect(await hSyncChange.graft.readManagedPolicy()).toEqual({ disableSiteOffers: false, safeMode: false });
		const callsBeforeSyncChange = hSyncChange.fakeBrowser.storage.managed.get.mock.calls.length;
		fireSyncOnChanged = true;
		blockNext = true;
		const stalePromise = hSyncChange.graft.readManagedPolicy();
		const freshPromise = hSyncChange.graft.readManagedPolicy();
		// Fresh caller must trigger a new managed.get immediately instead of joining the stale pre-change promise.
		expect(hSyncChange.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(callsBeforeSyncChange + 2);
		expect(await freshPromise).toEqual({ disableSiteOffers: true, safeMode: true });
		releaseStale!();
		expect(await stalePromise).toEqual({ disableSiteOffers: true, safeMode: true });
		expect(await hSyncChange.graft.readManagedPolicy()).toEqual({ disableSiteOffers: true, safeMode: true });

		// 1d. Cold-start Caller 1 mutating its returned policy inside .then must not corrupt concurrent Caller 2.
		let releaseIso: (() => void) | undefined;
		let blockIso = false;
		const hIso = await loadHarness({
			withStorageOnChanged: false,
			managedPolicy: { disableSiteOffers: true, safeMode: true },
			onManagedGet: async () => {
				if (blockIso) {
					blockIso = false;
					await new Promise<void>((resolve) => {
						releaseIso = resolve;
					});
				}
			},
		});
		blockIso = true;
		const caller1 = hIso.graft.readManagedPolicy().then((policy) => {
			policy.disableSiteOffers = false;
			policy.safeMode = false;
			return policy;
		});
		const caller2 = hIso.graft.readManagedPolicy();
		await Promise.resolve();
		expect(hIso.fakeBrowser.storage.managed.get).toHaveBeenCalledTimes(1);
		releaseIso!();
		const [r1, r2] = await Promise.all([caller1, caller2]);
		expect(r1).toEqual({ disableSiteOffers: false, safeMode: false });
		expect(r2).toEqual({ disableSiteOffers: true, safeMode: true });
	});

	it('prevents lookupCachedBuild LRU refresh from resurrecting cleared buildCache entries or writing when disableSiteOffers flips mid-flight', async () => {
		const specBytes = encode(openPagesSpec);
		const specSri = await computeIntegrity(specBytes);
		const cacheKey = buildCacheKey(openPagesBundle.spec.hash, chromeSurface.hash!);

		let managedCount = 0;
		let onSecondManaged: (() => Promise<void> | void) | undefined;
		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/docs',
					title: 'A Docs',
					pinned: false,
					active: true,
					windowId: 1,
					links: [{ kind: 'spec', href: '/open.md', integrity: specSri, title: 'Open pages' }],
				},
			],
			files: {
				'https://a.example/open.md': specBytes,
			},
			onManagedGet: async () => {
				managedCount += 1;
				if (managedCount === 2 && onSecondManaged) {
					const fn = onSecondManaged;
					onSecondManaged = undefined;
					await fn();
				}
			},
		});

		const seedCache = (cachedAt: string) => {
			h.data.buildCache = {
				[cacheKey]: {
					build: structuredClone(openPagesBundle.builds[0]!.build),
					verification: structuredClone(openPagesBundle.builds[0]!.verification),
					cachedAt,
				},
			};
		};

		// 1. Concurrent clear-build-cache during lookupCachedBuild leaves storage.local['buildCache'] empty ({}).
		seedCache('2025-01-01T00:00:00.000Z');
		managedCount = 0;
		onSecondManaged = async () => {
			const cleared = await h.graft.handle({ type: 'clear-build-cache' }, h.optionsSender());
			expect(cleared).toEqual({ ok: true, value: { cleared: 1 } });
		};
		const hitRes = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/open.md', integrity: specSri },
			h.panelSender(),
		);
		expect(hitRes).toMatchObject({ ok: true, value: { cached: true, status: 'pending' } });
		expect(h.data.buildCache).toEqual({});

		// 2. Mid-flight disableSiteOffers: true during lookupCachedBuild skips the LRU refresh write.
		await h.graft.handle({ type: 'remove', id: 'site:https://a.example#open-pages', incognito: false }, h.optionsSender());
		seedCache('2025-01-01T00:00:00.000Z');
		managedCount = 0;
		onSecondManaged = () => {
			h.managedData.disableSiteOffers = true;
		};
		const blockedRes = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/open.md', integrity: specSri },
			h.panelSender(),
		);
		expect(blockedRes).toMatchObject({ ok: false, code: 'offer-policy-disabled' });
		expect((h.data.buildCache as Record<string, { cachedAt: string }>)[cacheKey]?.cachedAt).toBe('2025-01-01T00:00:00.000Z');
	});

	it('refuses prototype-chain trigger IDs (__proto__, constructor, prototype) on install-bundle, approve, approve-staged, rollback, and runTrigger', async () => {
		const makeTriggerBundle = async (triggerId: 'constructor' | 'prototype'): Promise<CustomizationBundle> => {
			const specSource = [
				'---',
				'graft: 1',
				`id: bad-trig-${triggerId}`,
				'host: chrome',
				'mount:',
				'  slot: side-panel',
				'  title: Bad trigger',
				'permissions:',
				'  - tabs:read',
				'triggers:',
				`  ${triggerId}:`,
				'    schedule: { every: 1d }',
				'    permissions: [tabs:read, tabs:write]',
				'    limit: 5',
				'---',
				'# Bad trigger',
				'Lists tabs.',
				'## Acceptance criteria',
				'- Shows open tabs {#list}',
				'- Closes unpinned tabs {#sweep}',
			].join('\n');
			const specHash = await hashSpec(specSource);
			const spec = validateSpec(specSource, { surface: chromeSurface }).spec!;
			const triggers: NonNullable<Build['triggers']> = {};
			Object.defineProperty(triggers, triggerId, {
				value: {
					schedule: { every: '1d' },
					targets: { call: 'tabs.list', input: { pinned: false }, items: 'tabs' },
					call: 'tabs.close',
					input: { id: { $target: 'id' } },
				},
				enumerable: true,
				configurable: true,
				writable: true,
			});
			const build: Build = {
				graft: 1,
				spec: { id: `bad-trig-${triggerId}`, hash: specHash },
				surface: { host: 'chrome', hostVersion: chromeSurface.hostVersion, hash: chromeSurface.hash! },
				mount: { slot: 'side-panel', title: 'Bad trigger' },
				data: { open_tabs: { call: 'tabs.list', input: {} } },
				ui: {
					protocol: PROTOCOL,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['list'] },
						{
							id: 'list',
							component: 'Table',
							rows: { '@path': '/open_tabs/tabs' },
							fields: [{ id: 'title', label: 'Page', type: 'string', primary: true }],
							empty: 'No open pages',
						},
					],
				},
				events: {},
				triggers,
				refs: { slot: 'side-panel', capabilities: [], scopes: [], catalog: {} },
				checks: [
					{
						criterion: spec.criteria[0]!.id,
						view_as: 'you',
						fixtures: { tabs: [{ title: 'Alpha', url: 'https://a.example/alpha', pinned: false }] },
						expect: [{ rows: ['Alpha'] }],
					},
					{
						criterion: spec.criteria[1]!.id,
						view_as: 'you',
						fixtures: { tabs: [{ title: 'Alpha', url: 'https://a.example/alpha', pinned: false }] },
						steps: [{ trigger: triggerId }],
						expect: [{ run: { trigger: triggerId, calls: 1, failed: 0 } }],
					},
				],
				provenance: { compiler: 'test', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, chromeSurface, chromeA2UIFormat);
			const [ver] = await verifyInChrome([{ build, spec, surface: chromeSurface }]);
			expect(ver!.passed).toBe(true);
			return {
				graft: 1,
				kind: 'customization',
				title: 'Bad trigger',
				spec: { source: specSource, manifest: spec.manifest, hash: specHash },
				builds: [{ build, verification: ver! }],
			};
		};

		const h = await loadHarness({
			tabs: [
				{ id: 10, url: 'https://a.example/victim', title: 'Victim', pinned: false, active: true, windowId: 1 },
				{
					id: 11,
					url: 'https://a.example/stale',
					title: 'Stale Victim',
					pinned: false,
					active: false,
					windowId: 1,
					lastAccessed: Date.now() - 14 * 24 * 60 * 60 * 1000,
				},
			],
		});

		// 1. Schema-valid bundles declaring "constructor" or "prototype" triggers are refused at install-bundle time.
		for (const badKey of ['constructor', 'prototype'] as const) {
			const bundle = await makeTriggerBundle(badKey);
			const installRes = await h.graft.handle({ type: 'install-bundle', bundle }, h.optionsSender());
			expect(installRes.ok, badKey).toBe(false);
			expect(!installRes.ok && installRes.error).toMatch(new RegExp(`Invalid trigger id "${badKey}"`));
			expect((await h.graft.stored())[`bad-trig-${badKey}`]).toBeUndefined();
		}

		// 2. Storage-tampered installs, staged updates, and previous records with __proto__, constructor, prototype, toString, or valueOf are refused everywhere.
		const baseBuild = staleTabsBundle.builds[0]!.build;
		const baseTrigger = baseBuild.triggers!['close-stale']!;
		const baseManifestTrigger = staleTabsBundle.spec.manifest.triggers!['close-stale']!;

		for (const badKey of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf']) {
			const id = `tampered-${badKey.replace(/[^a-z]/g, '')}`;
			const tamperedTriggers: NonNullable<Build['triggers']> = {};
			Object.defineProperty(tamperedTriggers, badKey, {
				value: structuredClone(baseTrigger),
				enumerable: true,
				configurable: true,
				writable: true,
			});
			const tamperedManifestTriggers: NonNullable<Installed['manifest']['triggers']> = {};
			Object.defineProperty(tamperedManifestTriggers, badKey, {
				value: structuredClone(baseManifestTrigger),
				enumerable: true,
				configurable: true,
				writable: true,
			});
			const tamperedBuild = structuredClone(baseBuild);
			tamperedBuild.triggers = tamperedTriggers;
			const tamperedBuildHash = await buildHash(tamperedBuild);
			const tamperedVerification = { ...structuredClone(staleTabsBundle.builds[0]!.verification), build: tamperedBuildHash };
			const tamperedManifest = { ...structuredClone(staleTabsBundle.spec.manifest), triggers: tamperedManifestTriggers };
			const tamperedGrants: Record<string, string[]> = {};
			Object.defineProperty(tamperedGrants, badKey, {
				value: ['tabs:read', 'tabs:write'],
				enumerable: true,
				configurable: true,
				writable: true,
			});

			const entry: Installed = {
				id,
				title: 'Tampered',
				source: staleTabsBundle.spec.source,
				manifest: tamperedManifest,
				specHash: staleTabsBundle.spec.hash,
				build: tamperedBuild,
				verification: tamperedVerification,
				grant: null,
				from: 'user',
				surfaceSnapshot: chromeSurface,
				staged: {
					title: 'Tampered v2',
					source: staleTabsBundle.spec.source,
					manifest: tamperedManifest,
					specHash: staleTabsBundle.spec.hash,
					build: tamperedBuild,
					verification: tamperedVerification,
					buildSource: 'compiled',
					stagedAt: new Date().toISOString(),
					reason: 'surface-upgrade',
					surfaceSnapshot: chromeSurface,
				},
				previous: {
					title: 'Tampered prev',
					source: staleTabsBundle.spec.source,
					manifest: tamperedManifest,
					specHash: staleTabsBundle.spec.hash,
					build: tamperedBuild,
					verification: tamperedVerification,
					grant: ['tabs:read', 'tabs:write'],
					triggerGrants: tamperedGrants,
					approvedAt: new Date().toISOString(),
					buildSource: 'compiled',
					surfaceSnapshot: chromeSurface,
					grantScope: 'persistent',
				},
			};
			await h.graft.store({ [id]: entry });

			// approve refuses unsafe trigger key.
			const approveRes = await h.graft.handle(
				{ type: 'approve', id, specHash: staleTabsBundle.spec.hash, buildHash: tamperedBuildHash },
				h.optionsSender(),
			);
			expect(approveRes.ok, `approve ${badKey}`).toBe(false);
			expect(!approveRes.ok && approveRes.error).toMatch(/invalid trigger id/i);

			// approve-staged refuses unsafe trigger key and does NOT promote it.
			const approveStagedRes = await h.graft.handle(
				{ type: 'approve-staged', id, specHash: staleTabsBundle.spec.hash, buildHash: tamperedBuildHash },
				h.optionsSender(),
			);
			expect(approveStagedRes.ok, `approve-staged ${badKey}`).toBe(false);
			expect(!approveStagedRes.ok && approveStagedRes.error).toMatch(/invalid trigger id/i);

			// rollback refuses unsafe trigger key in archived previous version.
			const rollbackRes = await h.graft.handle({ type: 'rollback', id }, h.optionsSender());
			expect(rollbackRes.ok, `rollback ${badKey}`).toBe(false);
			expect(!rollbackRes.ok && rollbackRes.error).toMatch(/invalid trigger id/i);

			// Even if tampered directly to approved with triggerGrants, runTrigger and trigger handler refuse cleanly.
			await h.graft.store({
				[id]: { ...entry, grant: ['tabs:read', 'tabs:write'], triggerGrants: tamperedGrants, approvedAt: new Date().toISOString() },
			});
			const trigOpRes = await h.graft.handle({ type: 'trigger', id, trigger: badKey, op: 'run' }, h.optionsSender());
			expect(trigOpRes.ok, `trigger handler ${badKey}`).toBe(false);
			await expect(h.graft.runTrigger(id, badKey)).rejects.toThrow(`Invalid trigger id "${badKey}".`);
			expect(h.removedTabIds).toEqual([]);
		}
	});

	it('rejects blob: documents and URLs across panel-offers, check-site-update, and fetchOfferInTab', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const b2 = structuredClone(openPagesBundle);
		(b2.builds[0]!.build.events as Record<string, { notice?: string }>).bookmark_tab!.notice = 'Saved v2';
		b2.builds[0]!.verification.build = await buildHash(b2.builds[0]!.build);
		const b2Text = JSON.stringify(b2);
		const i2 = await computeIntegrity(encode(b2Text));
		const blobHref = 'blob:https://a.example/550e8400-e29b-41d4-a716-446655440000';

		const h = await loadHarness({
			hostPermissions: [],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/page',
					title: 'Normal A',
					pinned: false,
					active: true,
					windowId: 1,
					links: [{ kind: 'bundle', href: 'https://a.example/b1.json', integrity: i1, title: 'B1' }],
				},
				{
					id: 2,
					url: 'https://a.example/page',
					title: 'Navigated To Blob',
					pinned: false,
					active: false,
					windowId: 1,
					reportedOrigin: 'https://a.example',
					reportedHref: blobHref,
					links: [{ kind: 'bundle', href: 'https://a.example/b2.json', integrity: i2, title: 'From Blob' }],
				},
			],
			files: {
				'https://a.example/b1.json': b1Text,
				'https://a.example/b2.json': b2Text,
			},
		});

		// 1. panel-offers on a tab whose executeScript reports a blob: href treats it as mismatch (zero offers).
		const blobScan = (await h.graft.handle({ type: 'panel-offers', tabId: 2 }, h.panelSender())) as Reply<PanelOffersReply>;
		expect(blobScan).toEqual({ ok: true, value: { tabId: 2, origin: 'https://a.example', offers: [] } });

		// 2. Install valid v1 on tab 1, then close tab 1 so only the blob-navigated tab 2 remains for check-site-update.
		const addOk = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 },
			h.panelSender(),
		);
		expect(addOk.ok).toBe(true);
		h.tabs.delete(1);
		h.tabFetchUrls.length = 0;

		const id = 'site:https://a.example#open-pages';
		const checkNoStage = (await h.graft.handle({ type: 'check-site-update', id, stage: false }, h.optionsSender())) as Reply<CheckSiteUpdateReply>;
		expect(checkNoStage).toMatchObject({ ok: true, value: { status: 'needs-visit' } });
		const checkStage = (await h.graft.handle({ type: 'check-site-update', id, stage: true }, h.optionsSender())) as Reply<CheckSiteUpdateReply>;
		expect(checkStage).toMatchObject({ ok: true, value: { status: 'needs-visit' } });
		expect(h.tabFetchUrls).toEqual([]);
		expect((await h.graft.stored())[id]!.staged).toBeUndefined();

		// 3. Direct fetchOfferInTab rejects both blob: target URLs and blob: page location.href without invoking fetch().
		const fetchSpy = vi.fn(async () => new Response('blob-payload', { status: 200 }));
		vi.stubGlobal('fetch', fetchSpy);
		vi.stubGlobal('self', { origin: 'https://a.example' });
		vi.stubGlobal('location', { href: 'https://a.example/page' });
		const blobUrlRes = await h.graft.fetchOfferInTab(blobHref, 1024, 'https://a.example', 'https://a.example/page');
		expect(blobUrlRes).toEqual({ ok: false, code: 'offer-cross-origin' });
		expect(fetchSpy).not.toHaveBeenCalled();

		vi.stubGlobal('location', { href: blobHref });
		const blobPageRes = await h.graft.fetchOfferInTab('https://a.example/b1.json', 1024, 'https://a.example', blobHref);
		expect(blobPageRes).toEqual({ ok: false, code: 'offer-not-found' });
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('strips HTTP Basic Auth credentials from pageUrl before persisting to storage.local or storage.session', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const specBytes = encode(openPagesSpec);
		const specSri = await computeIntegrity(specBytes);

		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://alice:supersecret@a.example/page#section',
					title: 'Authed Page',
					pinned: false,
					active: true,
					windowId: 1,
					links: [
						{ kind: 'bundle', href: 'https://a.example/graft/bundle.json', integrity: i1, title: 'Bundle' },
						{ kind: 'spec', href: 'https://a.example/graft/open.md', integrity: specSri, title: 'Spec' },
					],
				},
			],
			files: {
				'https://a.example/graft/bundle.json': b1Text,
				'https://a.example/graft/open.md': specBytes,
			},
		});

		await h.graft.handle({ type: 'save-authoring-config', config: { provider: 'gemini', model: 'gemini-4-neon', apiKey: 'test-key' } }, h.optionsSender());

		// 1. Bundle install persists offer.pageUrl without username, password, or fragment.
		const addBundle = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/graft/bundle.json', integrity: i1 },
			h.panelSender(),
		);
		expect(addBundle.ok).toBe(true);
		const id = 'site:https://a.example#open-pages';
		expect((await h.graft.stored())[id]!.offer?.pageUrl).toBe('https://a.example/page');
		expect(JSON.stringify(h.data)).not.toContain('alice');
		expect(JSON.stringify(h.data)).not.toContain('supersecret');

		// 2. Spec cache-miss stages compileIntent in storage.session with credentials stripped too.
		const addSpec = (await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/graft/open.md', integrity: specSri },
			h.panelSender(),
		)) as Reply<PanelOfferAddReply>;
		expect(addSpec.ok && addSpec.value.compileToken).toBeTruthy();
		const intents = h.sessionData.compileIntents as Record<string, StagedCompileIntent>;
		expect(intents[addSpec.ok ? addSpec.value.compileToken! : '']?.offer.pageUrl).toBe('https://a.example/page');
		expect(JSON.stringify(h.sessionData)).not.toContain('alice');
		expect(JSON.stringify(h.sessionData)).not.toContain('supersecret');
	});

	it('rejects non-integer/infinite window IDs and empty-string window types in undoOnce', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const h = await loadHarness({
			hostPermissions: ['https://a.example/*'],
			windows: [{ id: 1, incognito: false, type: 'normal' }],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/doc',
					title: 'Doc',
					pinned: false,
					active: true,
					windowId: 1,
					links: [{ kind: 'bundle', href: '/b1.json', integrity: i1, title: 'B1' }],
				},
			],
			files: { 'https://a.example/b1.json': b1Text },
		});

		const id = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: i1 }, h.panelSender());
		const hash = (await h.graft.stored())[id]!.verification.build!;
		await h.graft.handle({ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: hash }, h.optionsSender());
		const rendered = (await h.graft.handle({ type: 'panel-render', id, tabId: 1 }, h.panelSender())) as Reply<{ view: unknown }>;
		const closeKey =
			JSON.stringify(rendered).match(/"label":"Close","key":"([^"]+)"/)?.[1] ??
			JSON.stringify(rendered).match(/"key":"([^"]+)","label":"Close"/)?.[1];
		expect(closeKey).toBeTruthy();
		await h.graft.handle({ type: 'panel-act', id, key: closeKey!, tabId: 1 }, h.panelSender());
		const actEntry = (h.data.activity as Array<{ id: string }>)[0]!;

		// Replace windows with malformed IDs (Infinity, NaN, 1.5, -1) and empty-string type ''.
		h.windows!.splice(
			0,
			h.windows!.length,
			{ id: Number.POSITIVE_INFINITY, incognito: false, type: 'normal' },
			{ id: Number.NaN, incognito: false, type: 'normal' },
			{ id: 1.5, incognito: false, type: 'normal' },
			{ id: -1, incognito: false, type: 'normal' },
			{ id: 2, incognito: false, type: '' },
		);
		const refused = await h.graft.handle({ type: 'undo', entry: actEntry.id }, h.optionsSender());
		expect(refused.ok).toBe(false);
		expect(!refused.ok && refused.error).toMatch(/no normal window is open/i);
		expect(h.createdTabs).toEqual([]);

		// Adding a valid integer normal window allows retry to succeed cleanly.
		h.windows!.push({ id: 42, incognito: false, type: 'normal' });
		const retried = await h.graft.handle({ type: 'undo', entry: actEntry.id }, h.optionsSender());
		expect(retried).toEqual({ ok: true, value: null });
		expect(h.createdTabProps[0]).toMatchObject({ windowId: 42 });
	});

	it('re-checks managed policy inside lookupCachedBuild queue.exclusive before writing buildCache (disableSiteOffers, safeMode, and contended queue)', async () => {
		const specBytes = encode(openPagesSpec);
		const specSri = await computeIntegrity(specBytes);
		const cacheKey = buildCacheKey(openPagesBundle.spec.hash, chromeSurface.hash!);
		const initialCachedAt = '2025-01-01T00:00:00.000Z';

		// 1. Managed policy flips to disableSiteOffers: true or safeMode: true while lookupCachedBuild awaits peek('safeMode') inside queue.exclusive.
		for (const policyKey of ['disableSiteOffers', 'safeMode'] as const) {
			let buildCacheGets = 0;
			let buildCacheWrites = 0;
			let flipFired = false;
			let armed = false;
			let flipNow: (() => void) | undefined;
			const h = await loadHarness({
				withStorageOnChanged: true,
				hostPermissions: ['https://a.example/*'],
				tabs: [
					{
						id: 1,
						url: 'https://a.example/docs',
						title: 'A Docs',
						pinned: false,
						active: true,
						windowId: 1,
						links: [{ kind: 'spec', href: '/open.md', integrity: specSri, title: 'Open pages' }],
					},
				],
				files: { 'https://a.example/open.md': specBytes },
				onLocalGet: (key) => {
					if (key === 'buildCache') {
						buildCacheGets += 1;
						armed = true;
					} else if (armed && key === 'safeMode' && flipNow) {
						armed = false;
						flipFired = true;
						const fn = flipNow;
						flipNow = undefined;
						fn();
					}
				},
				onLocalSet: (items) => {
					if ('buildCache' in items) {
						buildCacheWrites += 1;
					}
				},
			});
			await h.graft.whenReady();
			await h.graft.readManagedPolicy();

			h.data.buildCache = {
				[cacheKey]: {
					build: structuredClone(openPagesBundle.builds[0]!.build),
					verification: structuredClone(openPagesBundle.builds[0]!.verification),
					cachedAt: initialCachedAt,
				},
			};
			flipNow = () => {
				h.managedData[policyKey] = true;
				h.emitStorageChanged({ [policyKey]: { oldValue: false, newValue: true } }, 'managed');
			};

			const res = await h.graft.handle(
				{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/open.md', integrity: specSri },
				h.panelSender(),
			);
			expect(flipFired, policyKey).toBe(true);
			expect(buildCacheGets, policyKey).toBe(2);
			expect(res, policyKey).toMatchObject({
				ok: false,
				code: policyKey === 'disableSiteOffers' ? 'offer-policy-disabled' : 'offer-safe-mode',
			});
			expect(buildCacheWrites, policyKey).toBe(0);
			expect((h.data.buildCache as Record<string, { cachedAt: string }>)[cacheKey]?.cachedAt, policyKey).toBe(initialCachedAt);
		}

		// 2. Realistic queue contention: pause-all holds queue during storage.local.set while lookupCachedBuild passes the outer policy check and waits on queue.exclusive.
		let buildCacheGets = 0;
		let buildCacheWrites = 0;
		let pauseHolding!: () => void;
		const pauseEntered = new Promise<void>((resolve) => {
			pauseHolding = resolve;
		});
		let releasePause!: () => void;
		const pauseGate = new Promise<void>((resolve) => {
			releasePause = resolve;
		});
		let outerPolicyChecked!: () => void;
		const outerPolicyReached = new Promise<void>((resolve) => {
			outerPolicyChecked = resolve;
		});
		let watchOuterPolicy = false;
		let pausePromise: Promise<Reply<unknown>> | undefined;

		const hContended = await loadHarness({
			withStorageOnChanged: true,
			hostPermissions: ['https://a.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/docs',
					title: 'A Docs',
					pinned: false,
					active: true,
					windowId: 1,
					links: [{ kind: 'spec', href: '/open.md', integrity: specSri, title: 'Open pages' }],
				},
			],
			files: { 'https://a.example/open.md': specBytes },
			onManagedGet: () => {
				if (watchOuterPolicy) {
					watchOuterPolicy = false;
					outerPolicyChecked();
				}
			},
			onLocalGet: (key) => {
				if (key === 'buildCache') {
					buildCacheGets += 1;
				}
			},
			onAfterLocalGet: (key) => {
				// Start pause-all right after lookupCachedBuild reads buildCache so it grabs the queue while lookupCachedBuild runs local verification,
				// and invalidate the warm managed policy cache (still false) so onManagedGet signals the exact moment outer readManagedPolicy() runs.
				if (key === 'buildCache' && !pausePromise) {
					pausePromise = hContended.graft.handle({ type: 'pause-all', paused: true }, hContended.optionsSender());
					watchOuterPolicy = true;
					hContended.emitStorageChanged({ safeMode: { oldValue: false, newValue: false } }, 'managed');
				}
			},
			onLocalSet: async (items) => {
				if ('buildCache' in items) {
					buildCacheWrites += 1;
				}
				if ('triggersPaused' in items) {
					pauseHolding();
					await pauseGate;
				}
			},
		});
		await hContended.graft.whenReady();
		await hContended.graft.readManagedPolicy();

		hContended.data.buildCache = {
			[cacheKey]: {
				build: structuredClone(openPagesBundle.builds[0]!.build),
				verification: structuredClone(openPagesBundle.builds[0]!.verification),
				cachedAt: initialCachedAt,
			},
		};

		const addPromise = hContended.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/open.md', integrity: specSri },
			hContended.panelSender(),
		);
		await Promise.all([pauseEntered, outerPolicyReached]);
		// Flush microtasks so lookupCachedBuild resumes from outer readManagedPolicy() and enqueues on queue.exclusive behind pause-all.
		for (let i = 0; i < 10; i++) {
			await Promise.resolve();
		}

		hContended.managedData.safeMode = true;
		hContended.emitStorageChanged({ safeMode: { oldValue: false, newValue: true } }, 'managed');
		releasePause();

		const [pauseRes, addRes] = await Promise.all([pausePromise!, addPromise]);
		expect(pauseRes).toEqual({ ok: true, value: null });
		expect(addRes).toMatchObject({ ok: false, code: 'offer-safe-mode' });
		expect(buildCacheGets).toBe(2);
		expect(buildCacheWrites).toBe(0);
		expect((hContended.data.buildCache as Record<string, { cachedAt: string }>)[cacheKey]?.cachedAt).toBe(initialCachedAt);
	});

	it('refuses unsafe trigger IDs in upgrade-customization (no-bundle, with-bundle, and in-lock tamper) and unsafe customization IDs in install-bundle', async () => {
		const nextChrome: Surface = structuredClone(chromeSurface);
		nextChrome.capabilities['tabs.noop'] = {
			kind: 'read',
			description: 'No-op probe',
			scopes: ['tabs:read'],
			input: { type: 'object', additionalProperties: false, properties: {} },
			output: { type: 'object', additionalProperties: false, properties: {} },
			binding: { api: 'tabs.list' },
		};
		delete (nextChrome as { hash?: string }).hash;
		nextChrome.hash = await hashSurface(nextChrome);

		// 1. NO-bundle upgrade-customization fails closed for stored constructor, prototype, __proto__, toString, and valueOf triggers without mutating storage.
		const hUpgrade = await loadHarness({
			surfaces: [nextChrome, taskletSurface],
			tabs: [
				{
					id: 10,
					url: 'https://a.example/stale',
					title: 'Stale',
					pinned: false,
					active: false,
					windowId: 1,
					lastAccessed: Date.now() - 14 * 24 * 60 * 60 * 1000,
				},
			],
		});
		await hUpgrade.graft.whenReady();

		const baseBuild = staleTabsBundle.builds[0]!.build;
		const baseTrigger = baseBuild.triggers!['close-stale']!;
		const baseManifestTrigger = staleTabsBundle.spec.manifest.triggers!['close-stale']!;

		for (const badKey of ['constructor', 'prototype', '__proto__', 'toString', 'valueOf']) {
			const id = `upg-bad-${badKey.replace(/[^a-z]/gi, '').toLowerCase()}`;
			const badTriggers = JSON.parse(`{${JSON.stringify(badKey)}:${JSON.stringify(baseTrigger)}}`) as NonNullable<Build['triggers']>;
			const badManifestTriggers = JSON.parse(`{${JSON.stringify(badKey)}:${JSON.stringify(baseManifestTrigger)}}`) as NonNullable<
				Installed['manifest']['triggers']
			>;
			const badGrants = JSON.parse(`{${JSON.stringify(badKey)}:["tabs:read","tabs:write"]}`) as Record<string, string[]>;

			let specSource = staleTabsBundle.spec.source;
			let specHash = staleTabsBundle.spec.hash;
			if (badKey === 'constructor' || badKey === 'prototype') {
				specSource = staleTabsBundle.spec.source.replace('id: stale-tabs', `id: ${id}`).replace('close-stale:', `${badKey}:`);
				specHash = await hashSpec(specSource);
			}
			const tamperedBuild = structuredClone(baseBuild);
			tamperedBuild.spec = { id, hash: specHash };
			tamperedBuild.triggers = badTriggers;
			const tamperedBuildHash = await buildHash(tamperedBuild);

			const entry: Installed = {
				id,
				title: 'Bad upgrade trigger',
				source: specSource,
				manifest: { ...structuredClone(staleTabsBundle.spec.manifest), id, triggers: badManifestTriggers },
				specHash,
				build: tamperedBuild,
				verification: { ...structuredClone(staleTabsBundle.builds[0]!.verification), build: tamperedBuildHash },
				grant: ['tabs:read', 'tabs:write'],
				triggerGrants: badGrants,
				approvedAt: new Date().toISOString(),
				from: 'user',
				surfaceSnapshot: chromeSurface,
			};
			await hUpgrade.graft.store({ [id]: entry });

			const res = await hUpgrade.graft.handle({ type: 'upgrade-customization', id }, hUpgrade.optionsSender());
			expect(res.ok, `no-bundle upgrade ${badKey}`).toBe(false);
			expect(!res.ok && res.error, `no-bundle upgrade ${badKey}`).toMatch(/invalid trigger id/i);
			expect((await hUpgrade.graft.stored())[id]!.build.surface.hash, `storage unchanged ${badKey}`).toBe(chromeSurface.hash);
		}

		// 2. WITH-bundle upgrade-customization on an outdated v0.9 install with tampered manifest.triggers.constructor fails closed without preserving the bad trigger.
		const hWithBundle = await loadHarness({
			surfaces: [chromeSurface, taskletSurface],
		});
		await hWithBundle.graft.whenReady();

		const v09Build = structuredClone(openPagesBundle.builds[0]!.build);
		(v09Build.ui as { protocol: string }).protocol = 'a2ui/v0.9';
		const v09BuildHash = await buildHash(v09Build);
		const tamperedOpenManifest = {
			...structuredClone(openPagesBundle.spec.manifest),
			triggers: JSON.parse(`{"constructor":${JSON.stringify(baseManifestTrigger)}}`) as NonNullable<Installed['manifest']['triggers']>,
		};
		const outdatedId = 'outdated-tampered-trigger';
		await hWithBundle.graft.store({
			[outdatedId]: {
				id: outdatedId,
				title: openPagesBundle.title,
				source: openPagesBundle.spec.source,
				manifest: tamperedOpenManifest,
				specHash: openPagesBundle.spec.hash,
				build: v09Build,
				verification: { ...structuredClone(openPagesBundle.builds[0]!.verification), build: v09BuildHash },
				grant: [...openPagesBundle.spec.manifest.permissions],
				approvedAt: new Date().toISOString(),
				from: 'user',
				surfaceSnapshot: chromeSurface,
			},
		});
		const withBundleRes = await hWithBundle.graft.handle(
			{ type: 'upgrade-customization', id: outdatedId, bundle: openPagesBundle },
			hWithBundle.optionsSender(),
		);
		expect(withBundleRes.ok).toBe(false);
		expect(!withBundleRes.ok && withBundleRes.error).toMatch(/invalid trigger id "constructor"/i);
		expect(((await hWithBundle.graft.stored())[outdatedId]!.build.ui as { protocol: string }).protocol).toBe('a2ui/v0.9');

		// 3. In-lock tamper during upgrade-customization (preserving specHash & verification.build) is refused cleanly.
		let upgradeCustReads = 0;
		const inLockId = 'upg-inlock-tamper';
		const hInLock = await loadHarness({
			surfaces: [nextChrome, taskletSurface],
			onLocalGet: (key) => {
				if (key === 'customizations') {
					upgradeCustReads += 1;
					if (upgradeCustReads === 2) {
						const map = hInLock.data.customizations as Record<string, Installed>;
						const target = map[inLockId];
						if (target) {
							target.manifest = {
								...target.manifest,
								triggers: JSON.parse(`{"constructor":${JSON.stringify(baseManifestTrigger)}}`) as NonNullable<
									Installed['manifest']['triggers']
								>,
							};
						}
					}
				}
			},
		});
		await hInLock.graft.whenReady();
		await hInLock.graft.store({
			[inLockId]: {
				id: inLockId,
				title: openPagesBundle.title,
				source: openPagesBundle.spec.source,
				manifest: structuredClone(openPagesBundle.spec.manifest),
				specHash: openPagesBundle.spec.hash,
				build: structuredClone(openPagesBundle.builds[0]!.build),
				verification: structuredClone(openPagesBundle.builds[0]!.verification),
				grant: [...openPagesBundle.spec.manifest.permissions],
				approvedAt: new Date().toISOString(),
				from: 'user',
				surfaceSnapshot: chromeSurface,
			},
		});
		upgradeCustReads = 0;
		const inLockRes = await hInLock.graft.handle({ type: 'upgrade-customization', id: inLockId }, hInLock.optionsSender());
		expect(upgradeCustReads).toBe(2);
		expect(inLockRes.ok).toBe(false);
		expect(!inLockRes.ok && inLockRes.error).toMatch(/invalid trigger id "constructor"/i);
		expect((hInLock.data.customizations as Record<string, Installed>)[inLockId]!.build.surface.hash).toBe(chromeSurface.hash);

		// 4. install-bundle refuses schema-valid customization IDs "constructor" and "prototype" without writing orphaned entries.
		for (const badCustId of ['constructor', 'prototype'] as const) {
			const specSource = openPagesSpec.replace(/^id:\s*open-pages$/m, `id: ${badCustId}`);
			const specHash = await hashSpec(specSource);
			const spec = validateSpec(specSource, { surface: chromeSurface }).spec!;
			const build = structuredClone(openPagesBundle.builds[0]!.build);
			build.spec = { id: badCustId, hash: specHash };
			build.refs = extractRefs(build, chromeSurface, chromeA2UIFormat);
			const [ver] = await verifyInChrome([{ build, spec, surface: chromeSurface }]);
			expect(ver!.passed, badCustId).toBe(true);
			const badBundle: CustomizationBundle = {
				graft: 1,
				kind: 'customization',
				title: 'Bad customization id',
				spec: { source: specSource, manifest: spec.manifest, hash: specHash },
				builds: [{ build, verification: ver! }],
			};
			const installRes = await hWithBundle.graft.handle({ type: 'install-bundle', bundle: badBundle }, hWithBundle.optionsSender());
			expect(installRes.ok, badCustId).toBe(false);
			expect(!installRes.ok && installRes.error, badCustId).toMatch(new RegExp(`Invalid customization id "${badCustId}"`));
			expect(Object.hasOwn((hWithBundle.data.customizations as Record<string, unknown>) ?? {}, badCustId), badCustId).toBe(false);
		}
	});

	it('refuses rollback when current.previous is tampered with an unsafe trigger ID between pre-lock check and withStateLock', async () => {
		const rbId = 'rb-inlock-tamper';
		const baseBuild = staleTabsBundle.builds[0]!.build;
		const baseTrigger = baseBuild.triggers!['close-stale']!;
		const baseManifestTrigger = staleTabsBundle.spec.manifest.triggers!['close-stale']!;

		let custReads = 0;
		const h = await loadHarness({
			onLocalGet: (key) => {
				if (key === 'customizations') {
					custReads += 1;
					if (custReads === 2) {
						const map = h.data.customizations as Record<string, Installed>;
						const entry = map[rbId];
						if (entry?.previous) {
							// Preserve specHash and verification.build while tampering previous triggers mid-flight.
							entry.previous.manifest = {
								...entry.previous.manifest,
								triggers: JSON.parse(`{"constructor":${JSON.stringify(baseManifestTrigger)}}`) as NonNullable<
									Installed['manifest']['triggers']
								>,
							};
							entry.previous.build = {
								...entry.previous.build,
								triggers: JSON.parse(`{"constructor":${JSON.stringify(baseTrigger)}}`) as NonNullable<Build['triggers']>,
							};
						}
					}
				}
			},
		});
		await h.graft.whenReady();

		const cleanBuild = structuredClone(openPagesBundle.builds[0]!.build);
		const cleanVerification = structuredClone(openPagesBundle.builds[0]!.verification);
		const entry: Installed = {
			id: rbId,
			title: 'Current v2',
			source: openPagesBundle.spec.source,
			manifest: structuredClone(openPagesBundle.spec.manifest),
			specHash: openPagesBundle.spec.hash,
			build: cleanBuild,
			verification: cleanVerification,
			grant: [...openPagesBundle.spec.manifest.permissions],
			approvedAt: new Date().toISOString(),
			from: 'user',
			surfaceSnapshot: chromeSurface,
			previous: {
				title: 'Clean previous v1',
				source: openPagesBundle.spec.source,
				manifest: structuredClone(openPagesBundle.spec.manifest),
				specHash: openPagesBundle.spec.hash,
				build: structuredClone(cleanBuild),
				verification: structuredClone(cleanVerification),
				grant: [...openPagesBundle.spec.manifest.permissions],
				approvedAt: new Date().toISOString(),
				buildSource: 'compiled',
				surfaceSnapshot: chromeSurface,
				grantScope: 'persistent',
			},
		};
		await h.graft.store({ [rbId]: entry });

		custReads = 0;
		const res = await h.graft.handle({ type: 'rollback', id: rbId }, h.optionsSender());
		expect(custReads).toBe(2);
		expect(res.ok).toBe(false);
		expect(!res.ok && res.error).toMatch(/cannot roll back: invalid trigger id "constructor"/i);
		const after = (await h.graft.stored())[rbId]!;
		expect(after.title).toBe('Current v2');
		expect(Object.hasOwn(after.manifest.triggers ?? {}, 'constructor')).toBe(false);
		expect(Object.hasOwn(after.build.triggers ?? {}, 'constructor')).toBe(false);
	});

	it('re-checks managed policy inside withStateLock across all 9 mutators under queue contention while preserving ADR 0018 permissions', async () => {
		const origin = 'https://a.example';
		const siteId = `site:${origin}#open-pages`;
		const bundleBytes = encode(JSON.stringify(openPagesBundle));
		const bundleSri = await computeIntegrity(bundleBytes);
		const specBytes = encode(openPagesSpec);
		const specSri = await computeIntegrity(specBytes);
		const cleanBuild = openPagesBundle.builds[0]!.build;
		const cleanVer = openPagesBundle.builds[0]!.verification;
		const makeSiteInstalled = (overrides: Partial<Installed> = {}): Installed => ({
			id: siteId,
			title: openPagesBundle.title,
			source: openPagesSpec,
			manifest: structuredClone(openPagesBundle.spec.manifest),
			specHash: openPagesBundle.spec.hash,
			build: structuredClone(cleanBuild),
			verification: structuredClone(cleanVer),
			grant: null,
			from: `site:${origin}`,
			origin,
			buildSource: 'bundle',
			offer: { kind: 'bundle', url: `${origin}/open.json`, integrity: bundleSri, pageUrl: `${origin}/docs` },
			surfaceSnapshot: chromeSurface,
			...overrides,
		});

		const nextChrome: Surface = structuredClone(chromeSurface);
		nextChrome.capabilities['tabs.noop'] = {
			kind: 'read',
			description: 'No-op probe',
			scopes: ['tabs:read'],
			input: { type: 'object', additionalProperties: false, properties: {} },
			output: { type: 'object', additionalProperties: false, properties: {} },
			binding: { api: 'tabs.list' },
		};
		delete (nextChrome as { hash?: string }).hash;
		nextChrome.hash = await hashSurface(nextChrome);

		// Helper that holds the storage queue with pause-all after the mutator's pre-lock checks, flips managed policy, and releases.
		async function runContended(setup: {
			surfaces?: Surface[];
			tabs?: FakeTab[];
			files?: Record<string, Uint8Array>;
			waitForManagedGet?: boolean;
			triggerOn: (events: { startPause: () => void; armManagedGate: () => void }) => {
				onLocalGet?: (key: string) => void;
				onAfterLocalGet?: (key: string) => void;
				onSessionGet?: (key: string) => void;
			};
			before?: (h: Awaited<ReturnType<typeof loadHarness>>) => Promise<void>;
			policyFlip: Partial<{ disableSiteOffers: boolean; safeMode: boolean }>;
			action: (h: Awaited<ReturnType<typeof loadHarness>>) => Promise<Reply<unknown>>;
		}) {
			let pauseHolding!: () => void;
			const pauseEntered = new Promise<void>((resolve) => {
				pauseHolding = resolve;
			});
			let releasePause!: () => void;
			const pauseGate = new Promise<void>((resolve) => {
				releasePause = resolve;
			});
			let managedGateDone!: () => void;
			const managedGateReached = new Promise<void>((resolve) => {
				managedGateDone = resolve;
			});
			let watchingManagedGate = false;
			let pausePromise: Promise<Reply<unknown>> | undefined;
			const localWrites: string[] = [];
			const sessionWrites: string[] = [];
			let trackingWrites = false;

			const hooks = setup.triggerOn({
				startPause: () => {
					if (!pausePromise) {
						pausePromise = h.graft.handle({ type: 'pause-all', paused: true }, h.optionsSender());
					}
				},
				armManagedGate: () => {
					watchingManagedGate = true;
					h.emitStorageChanged({ safeMode: { oldValue: false, newValue: false } }, 'managed');
				},
			});

			const h = await loadHarness({
				withStorageOnChanged: true,
				hostPermissions: [`${origin}/*`],
				...(setup.surfaces ? { surfaces: setup.surfaces } : {}),
				...(setup.tabs ? { tabs: setup.tabs } : {}),
				...(setup.files ? { files: setup.files } : {}),
				onManagedGet: () => {
					if (watchingManagedGate) {
						watchingManagedGate = false;
						managedGateDone();
					}
				},
				onLocalGet: (key) => hooks.onLocalGet?.(key),
				onAfterLocalGet: (key) => hooks.onAfterLocalGet?.(key),
				onSessionGet: (key) => hooks.onSessionGet?.(key),
				onLocalSet: async (items) => {
					if ('triggersPaused' in items) {
						pauseHolding();
						await pauseGate;
						return;
					}
					if (trackingWrites) {
						localWrites.push(...Object.keys(items));
					}
				},
				onSessionSet: (items) => {
					if (trackingWrites) {
						sessionWrites.push(...Object.keys(items));
					}
				},
			});
			await h.graft.whenReady();
			await h.graft.readManagedPolicy();
			await setup.before?.(h);
			trackingWrites = true;

			const actionPromise = setup.action(h);
			await (setup.waitForManagedGet ? Promise.all([pauseEntered, managedGateReached]) : pauseEntered);
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
			const changes: Record<string, { oldValue: boolean; newValue: boolean }> = {};
			for (const [k, v] of Object.entries(setup.policyFlip)) {
				h.managedData[k] = v;
				changes[k] = { oldValue: false, newValue: v };
			}
			h.emitStorageChanged(changes, 'managed');
			releasePause();

			const [pauseRes, reply] = await Promise.all([pausePromise!, actionPromise]);
			expect(pauseRes).toEqual({ ok: true, value: null });
			return { h, reply, localWrites, sessionWrites };
		}

		// 1. installSiteCustomizationInLock (panel-offer-add bundle)
		for (const policyKey of ['disableSiteOffers', 'safeMode'] as const) {
			let safeModeReads = 0;
			const { h, reply, localWrites } = await runContended({
				tabs: [
					{
						id: 1,
						url: `${origin}/docs`,
						title: 'Docs',
						pinned: false,
						active: true,
						windowId: 1,
						links: [{ kind: 'bundle', href: '/open.json', integrity: bundleSri, title: 'Open pages' }],
					},
				],
				files: { [`${origin}/open.json`]: bundleBytes },
				triggerOn: ({ startPause }) => ({
					onAfterLocalGet: (key) => {
						if (key === 'safeMode') {
							safeModeReads += 1;
							if (safeModeReads === 2) {
								startPause();
							}
						}
					},
				}),
				policyFlip: { [policyKey]: true },
				action: (hInst) =>
					hInst.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${origin}/open.json`, integrity: bundleSri }, hInst.panelSender()),
			});
			expect(safeModeReads, `installSite ${policyKey}`).toBe(3);
			expect(reply, `installSite ${policyKey}`).toMatchObject({
				ok: false,
				code: policyKey === 'disableSiteOffers' ? 'offer-policy-disabled' : 'offer-safe-mode',
			});
			expect(localWrites, `installSite writes ${policyKey}`).toEqual([]);
			expect(Object.hasOwn((h.data.customizations as Record<string, unknown>) ?? {}, siteId)).toBe(false);
		}

		// 2. stageCompileIntent (panel-offer-add spec cache miss)
		for (const policyKey of ['disableSiteOffers', 'safeMode'] as const) {
			let safeModeReads = 0;
			const { h, reply, sessionWrites } = await runContended({
				tabs: [
					{
						id: 1,
						url: `${origin}/docs`,
						title: 'Docs',
						pinned: false,
						active: true,
						windowId: 1,
						links: [{ kind: 'spec', href: '/open.md', integrity: specSri, title: 'Open pages' }],
					},
				],
				files: { [`${origin}/open.md`]: specBytes },
				before: async (hInst) => {
					hInst.data.authoringConfig = { provider: 'gemini', model: 'gemini-2.5-pro', apiKey: 'test-key' };
				},
				triggerOn: ({ startPause }) => ({
					onLocalGet: (key) => {
						if (key === 'safeMode') {
							safeModeReads += 1;
						}
					},
					onAfterLocalGet: (key) => {
						if (key === 'buildCache') {
							startPause();
						}
					},
				}),
				policyFlip: { [policyKey]: true },
				action: (hInst) =>
					hInst.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: `${origin}/open.md`, integrity: specSri }, hInst.panelSender()),
			});
			expect(safeModeReads, `stageCompileIntent ${policyKey}`).toBe(2);
			expect(reply, `stageCompileIntent ${policyKey}`).toMatchObject({
				ok: false,
				code: policyKey === 'disableSiteOffers' ? 'offer-policy-disabled' : 'offer-safe-mode',
			});
			expect(sessionWrites, `stageCompileIntent writes ${policyKey}`).toEqual([]);
			expect(Object.keys((h.sessionData.compileIntents as Record<string, unknown>) ?? {})).toEqual([]);
		}

		// 3. commitSiteCompile (must preserve compileToken and perform 0 writes on refusal)
		for (const policyKey of ['disableSiteOffers', 'safeMode'] as const) {
			let safeModeReads = 0;
			const token = 'tok-policy-race';
			const intent: StagedCompileIntent = {
				token,
				origin,
				specId: 'open-pages',
				title: openPagesBundle.title,
				source: openPagesSpec,
				specHash: openPagesBundle.spec.hash,
				permissions: [],
				criteria: [],
				offer: { kind: 'spec', url: `${origin}/open.md`, integrity: specSri, pageUrl: `${origin}/docs` },
				incognito: false,
				createdAt: Date.now(),
				expiresAt: Date.now() + 60_000,
			};
			const { h, reply, localWrites, sessionWrites } = await runContended({
				before: async (hInst) => {
					hInst.sessionData.compileIntents = { [token]: intent };
				},
				triggerOn: ({ startPause }) => ({
					onAfterLocalGet: (key) => {
						if (key === 'safeMode') {
							safeModeReads += 1;
							if (safeModeReads === 2) {
								startPause();
							}
						}
					},
				}),
				policyFlip: { [policyKey]: true },
				action: (hInst) => hInst.graft.handle({ type: 'commit-site-compile', token, bundle: openPagesBundle }, hInst.optionsSender()),
			});
			expect(safeModeReads, `commitSiteCompile ${policyKey}`).toBe(3);
			expect(reply, `commitSiteCompile ${policyKey}`).toMatchObject({
				ok: false,
				code: policyKey === 'disableSiteOffers' ? 'offer-policy-disabled' : 'offer-safe-mode',
			});
			expect(localWrites, `commitSiteCompile local writes ${policyKey}`).toEqual([]);
			expect(sessionWrites, `commitSiteCompile session writes ${policyKey}`).toEqual([]);
			expect(Object.hasOwn(h.sessionData.compileIntents as Record<string, unknown>, token), `token preserved ${policyKey}`).toBe(true);
			expect(Object.hasOwn((h.data.customizations as Record<string, unknown>) ?? {}, siteId)).toBe(false);
			expect(h.data.buildCache).toBeUndefined();
		}

		// 4. rebuildSiteCustomization
		for (const policyKey of ['disableSiteOffers', 'safeMode'] as const) {
			let safeModeReads = 0;
			const { h, reply, localWrites } = await runContended({
				before: async (hInst) => {
					await hInst.graft.store({ [siteId]: makeSiteInstalled() });
					safeModeReads = 0;
				},
				triggerOn: ({ startPause }) => ({
					onAfterLocalGet: (key) => {
						if (key === 'safeMode') {
							safeModeReads += 1;
							if (safeModeReads === 2) {
								startPause();
							}
						}
					},
				}),
				policyFlip: { [policyKey]: true },
				action: (hInst) => hInst.graft.handle({ type: 'rebuild-site-customization', id: siteId, bundle: openPagesBundle }, hInst.optionsSender()),
			});
			expect(safeModeReads, `rebuild ${policyKey}`).toBe(3);
			expect(reply, `rebuild ${policyKey}`).toMatchObject({
				ok: false,
				code: policyKey === 'disableSiteOffers' ? 'offer-policy-disabled' : 'offer-safe-mode',
			});
			expect(localWrites, `rebuild writes ${policyKey}`).toEqual([]);
			expect((h.data.customizations as Record<string, Installed>)[siteId]!.buildSource).toBe('bundle');
			expect(h.data.buildCache).toBeUndefined();
		}

		// 5. approveOrRevoke: disableSiteOffers blocks approve; ADR 0018 allows approve under safeMode and revoke under disableSiteOffers.
		{
			let armed = false;
			let custReads = 0;
			const { h, reply, localWrites } = await runContended({
				before: async (hInst) => {
					await hInst.graft.store({ [siteId]: makeSiteInstalled() });
					custReads = 0;
					armed = true;
				},
				triggerOn: ({ startPause }) => ({
					onLocalGet: (key) => {
						if (key === 'customizations') {
							custReads += 1;
						}
					},
					onSessionGet: (key) => {
						if (armed && key === 'sessionGrants') {
							armed = false;
							startPause();
						}
					},
				}),
				policyFlip: { disableSiteOffers: true },
				action: (hInst) =>
					hInst.graft.handle({ type: 'approve', id: siteId, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build! }, hInst.optionsSender()),
			});
			expect(custReads).toBe(2);
			expect(reply).toMatchObject({ ok: false, code: 'offer-policy-disabled' });
			expect(localWrites).toEqual([]);
			expect((h.data.customizations as Record<string, Installed>)[siteId]!.grant).toBeNull();

			// ADR 0018: approve succeeds under safeMode when disableSiteOffers is false.
			let armedSafe = false;
			const safeApprove = await runContended({
				before: async (hInst) => {
					await hInst.graft.store({ [siteId]: makeSiteInstalled() });
					armedSafe = true;
				},
				triggerOn: ({ startPause }) => ({
					onSessionGet: (key) => {
						if (armedSafe && key === 'sessionGrants') {
							armedSafe = false;
							startPause();
						}
					},
				}),
				policyFlip: { safeMode: true },
				action: (hInst) =>
					hInst.graft.handle({ type: 'approve', id: siteId, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build! }, hInst.optionsSender()),
			});
			expect(safeApprove.reply).toEqual({ ok: true, value: null });
			expect((safeApprove.h.data.customizations as Record<string, Installed>)[siteId]!.grant).toEqual(openPagesBundle.spec.manifest.permissions);

			// Revoke remains allowed under disableSiteOffers: true.
			safeApprove.h.managedData.disableSiteOffers = true;
			safeApprove.h.emitStorageChanged({ disableSiteOffers: { oldValue: false, newValue: true } }, 'managed');
			const revokeRes = await safeApprove.h.graft.handle({ type: 'revoke', id: siteId }, safeApprove.h.optionsSender());
			expect(revokeRes).toEqual({ ok: true, value: null });
			expect((safeApprove.h.data.customizations as Record<string, Installed>)[siteId]!.grant).toBeNull();
		}

		// 6. approveStaged: disableSiteOffers blocks approve-staged; ADR 0018 allows approve-staged under safeMode.
		{
			const makeWithStaged = (): Installed =>
				makeSiteInstalled({
					grant: [...openPagesBundle.spec.manifest.permissions],
					approvedAt: new Date().toISOString(),
					staged: {
						title: 'Staged compiled',
						source: openPagesSpec,
						manifest: structuredClone(openPagesBundle.spec.manifest),
						specHash: openPagesBundle.spec.hash,
						build: structuredClone(cleanBuild),
						verification: structuredClone(cleanVer),
						buildSource: 'compiled',
						stagedAt: new Date().toISOString(),
						reason: 'local-rebuild',
						surfaceSnapshot: chromeSurface,
					},
				});

			let armed = false;
			let custReads = 0;
			const blocked = await runContended({
				before: async (hInst) => {
					await hInst.graft.store({ [siteId]: makeWithStaged() });
					custReads = 0;
					armed = true;
				},
				triggerOn: ({ startPause }) => ({
					onLocalGet: (key) => {
						if (key === 'customizations') {
							custReads += 1;
						}
					},
					onSessionGet: (key) => {
						if (armed && key === 'sessionGrants') {
							armed = false;
							startPause();
						}
					},
				}),
				policyFlip: { disableSiteOffers: true },
				action: (hInst) =>
					hInst.graft.handle(
						{ type: 'approve-staged', id: siteId, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build! },
						hInst.optionsSender(),
					),
			});
			expect(custReads).toBe(2);
			expect(blocked.reply).toMatchObject({ ok: false, code: 'offer-policy-disabled' });
			expect(blocked.localWrites).toEqual([]);
			expect((blocked.h.data.customizations as Record<string, Installed>)[siteId]!.buildSource).toBe('bundle');
			expect((blocked.h.data.customizations as Record<string, Installed>)[siteId]!.staged).toBeDefined();

			// ADR 0018: approve-staged succeeds under safeMode when disableSiteOffers is false.
			let armedSafe = false;
			const allowed = await runContended({
				before: async (hInst) => {
					await hInst.graft.store({ [siteId]: makeWithStaged() });
					armedSafe = true;
				},
				triggerOn: ({ startPause }) => ({
					onSessionGet: (key) => {
						if (armedSafe && key === 'sessionGrants') {
							armedSafe = false;
							startPause();
						}
					},
				}),
				policyFlip: { safeMode: true },
				action: (hInst) =>
					hInst.graft.handle(
						{ type: 'approve-staged', id: siteId, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build! },
						hInst.optionsSender(),
					),
			});
			expect(allowed.reply).toEqual({ ok: true, value: null });
			expect((allowed.h.data.customizations as Record<string, Installed>)[siteId]!.buildSource).toBe('compiled');
			expect((allowed.h.data.customizations as Record<string, Installed>)[siteId]!.staged).toBeUndefined();
		}

		// 7. rollbackInstalled: disableSiteOffers blocks rollback; ADR 0018 allows rollback under safeMode.
		{
			const makeWithPrevious = (): Installed =>
				makeSiteInstalled({
					title: 'Current v2',
					grant: [...openPagesBundle.spec.manifest.permissions],
					approvedAt: new Date().toISOString(),
					buildSource: 'compiled',
					previous: {
						title: 'Previous v1',
						source: openPagesSpec,
						manifest: structuredClone(openPagesBundle.spec.manifest),
						specHash: openPagesBundle.spec.hash,
						build: structuredClone(cleanBuild),
						verification: structuredClone(cleanVer),
						grant: [...openPagesBundle.spec.manifest.permissions],
						approvedAt: new Date().toISOString(),
						buildSource: 'bundle',
						surfaceSnapshot: chromeSurface,
						grantScope: 'persistent',
					},
				});

			let armed = false;
			let custReads = 0;
			const blocked = await runContended({
				before: async (hInst) => {
					await hInst.graft.store({ [siteId]: makeWithPrevious() });
					custReads = 0;
					armed = true;
				},
				triggerOn: ({ startPause }) => ({
					onLocalGet: (key) => {
						if (key === 'customizations') {
							custReads += 1;
						}
					},
					onSessionGet: (key) => {
						if (armed && key === 'sessionGrants') {
							armed = false;
							startPause();
						}
					},
				}),
				policyFlip: { disableSiteOffers: true },
				action: (hInst) => hInst.graft.handle({ type: 'rollback', id: siteId }, hInst.optionsSender()),
			});
			expect(custReads).toBe(2);
			expect(blocked.reply).toMatchObject({ ok: false, code: 'offer-policy-disabled' });
			expect(blocked.localWrites).toEqual([]);
			expect((blocked.h.data.customizations as Record<string, Installed>)[siteId]!.title).toBe('Current v2');
			expect((blocked.h.data.customizations as Record<string, Installed>)[siteId]!.previous).toBeDefined();

			// ADR 0018: rollback succeeds under safeMode when disableSiteOffers is false.
			let armedSafe = false;
			const allowed = await runContended({
				before: async (hInst) => {
					await hInst.graft.store({ [siteId]: makeWithPrevious() });
					armedSafe = true;
				},
				triggerOn: ({ startPause }) => ({
					onSessionGet: (key) => {
						if (armedSafe && key === 'sessionGrants') {
							armedSafe = false;
							startPause();
						}
					},
				}),
				policyFlip: { safeMode: true },
				action: (hInst) => hInst.graft.handle({ type: 'rollback', id: siteId }, hInst.optionsSender()),
			});
			expect(allowed.reply).toEqual({ ok: true, value: null });
			expect((allowed.h.data.customizations as Record<string, Installed>)[siteId]!.title).toBe('Previous v1');
			expect((allowed.h.data.customizations as Record<string, Installed>)[siteId]!.previous).toBeUndefined();
		}

		// 8. upgradeCustomization
		for (const policyKey of ['disableSiteOffers', 'safeMode'] as const) {
			let safeModeReads = 0;
			const { h, reply, localWrites } = await runContended({
				surfaces: [nextChrome, taskletSurface],
				before: async (hInst) => {
					await hInst.graft.store({
						[siteId]: makeSiteInstalled({
							grant: [...openPagesBundle.spec.manifest.permissions],
							approvedAt: new Date().toISOString(),
						}),
					});
					safeModeReads = 0;
				},
				triggerOn: ({ startPause }) => ({
					onAfterLocalGet: (key) => {
						if (key === 'safeMode') {
							safeModeReads += 1;
							if (safeModeReads === 2) {
								startPause();
							}
						}
					},
				}),
				policyFlip: { [policyKey]: true },
				action: (hInst) => hInst.graft.handle({ type: 'upgrade-customization', id: siteId }, hInst.optionsSender()),
			});
			expect(safeModeReads, `upgrade ${policyKey}`).toBe(3);
			expect(reply, `upgrade ${policyKey}`).toMatchObject({
				ok: false,
				code: policyKey === 'disableSiteOffers' ? 'offer-policy-disabled' : 'offer-safe-mode',
			});
			expect(localWrites, `upgrade writes ${policyKey}`).toEqual([]);
			expect((h.data.customizations as Record<string, Installed>)[siteId]!.build.surface.hash).toBe(chromeSurface.hash);
		}

		// 9. optionsHandlers.preview (on: true blocked by disableSiteOffers & safeMode; on: false always allowed)
		for (const policyKey of ['disableSiteOffers', 'safeMode'] as const) {
			let safeModeReads = 0;
			const { h, reply, localWrites } = await runContended({
				waitForManagedGet: true,
				before: async (hInst) => {
					await hInst.graft.store({ [siteId]: makeSiteInstalled() });
					safeModeReads = 0;
				},
				triggerOn: ({ startPause, armManagedGate }) => ({
					onAfterLocalGet: (key) => {
						if (key === 'safeMode') {
							safeModeReads += 1;
							if (safeModeReads === 1) {
								startPause();
								armManagedGate();
							}
						}
					},
				}),
				policyFlip: { [policyKey]: true },
				action: (hInst) => hInst.graft.handle({ type: 'preview', id: siteId, on: true }, hInst.optionsSender()),
			});
			expect(safeModeReads, `preview ${policyKey}`).toBe(2);
			expect(reply.ok, `preview ${policyKey}`).toBe(false);
			if (policyKey === 'disableSiteOffers') {
				expect(reply).toMatchObject({ ok: false, code: 'offer-policy-disabled' });
			} else {
				expect(!reply.ok && reply.error).toMatch(/safe mode/i);
			}
			expect(localWrites, `preview writes ${policyKey}`).toEqual([]);
			expect(h.data.previews).toBeUndefined();
		}

		// preview with on: false MUST remain allowed even under both disableSiteOffers and safeMode.
		const hPreviewOff = await loadHarness({
			withStorageOnChanged: true,
			managedPolicy: { disableSiteOffers: true, safeMode: true },
		});
		await hPreviewOff.graft.whenReady();
		await hPreviewOff.graft.store({ [siteId]: makeSiteInstalled() });
		hPreviewOff.data.previews = {
			[siteId]: { until: Date.now() + 60_000, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build! },
		};
		const offRes = await hPreviewOff.graft.handle({ type: 'preview', id: siteId, on: false }, hPreviewOff.optionsSender());
		expect(offRes).toEqual({ ok: true, value: null });
		expect(Object.hasOwn((hPreviewOff.data.previews as Record<string, unknown>) ?? {}, siteId)).toBe(false);
	});

	it('rejects mid-flight tampering of sessionGrants[id].active.triggerGrants during upgrade-customization on grantScope: session installs', async () => {
		const nextChrome: Surface = structuredClone(chromeSurface);
		nextChrome.capabilities['tabs.noop'] = {
			kind: 'read',
			description: 'No-op probe',
			scopes: ['tabs:read'],
			input: { type: 'object', additionalProperties: false, properties: {} },
			output: { type: 'object', additionalProperties: false, properties: {} },
			binding: { api: 'tabs.list' },
		};
		delete (nextChrome as { hash?: string }).hash;
		nextChrome.hash = await hashSurface(nextChrome);

		for (const badKey of ['constructor', 'toString'] as const) {
			const origin = 'http://127.0.0.1:4491';
			const id = `site:${origin}#open-pages`;
			let sessionGrantReads = 0;
			let localWrites = 0;
			let sessionWrites = 0;
			let tracking = false;

			const h = await loadHarness({
				surfaces: [nextChrome, taskletSurface],
				onSessionGet: (key) => {
					if (tracking && key === 'sessionGrants') {
						sessionGrantReads += 1;
						if (sessionGrantReads === 2) {
							const grants = h.sessionData.sessionGrants as Record<string, { active?: { triggerGrants?: Record<string, string[]> } }>;
							if (grants[id]?.active) {
								grants[id]!.active!.triggerGrants = JSON.parse(`{${JSON.stringify(badKey)}:["tabs:read","tabs:write"]}`) as Record<
									string,
									string[]
								>;
							}
						}
					}
				},
				onLocalSet: () => {
					if (tracking) {
						localWrites += 1;
					}
				},
				onSessionSet: () => {
					if (tracking) {
						sessionWrites += 1;
					}
				},
			});
			await h.graft.whenReady();

			const cleanBuild = structuredClone(openPagesBundle.builds[0]!.build);
			const cleanVer = structuredClone(openPagesBundle.builds[0]!.verification);
			await h.graft.store({
				[id]: {
					id,
					title: openPagesBundle.title,
					source: openPagesSpec,
					manifest: structuredClone(openPagesBundle.spec.manifest),
					specHash: openPagesBundle.spec.hash,
					build: cleanBuild,
					verification: cleanVer,
					grant: null,
					grantScope: 'session',
					from: `site:${origin}`,
					origin,
					buildSource: 'compiled',
					surfaceSnapshot: chromeSurface,
				},
			});
			h.sessionData.sessionGrants = {
				[id]: {
					active: {
						grant: [...openPagesBundle.spec.manifest.permissions],
						approvedAt: new Date().toISOString(),
						specHash: openPagesBundle.spec.hash,
						buildHash: cleanVer.build!,
					},
				},
			};

			tracking = true;
			const res = await h.graft.handle({ type: 'upgrade-customization', id }, h.optionsSender());
			expect(sessionGrantReads, badKey).toBe(2);
			expect(res.ok, badKey).toBe(false);
			expect(!res.ok && res.error, badKey).toMatch(new RegExp(`invalid trigger id "${badKey}"`, 'i'));
			expect(localWrites, `localWrites ${badKey}`).toBe(0);
			expect(sessionWrites, `sessionWrites ${badKey}`).toBe(0);
			expect((h.data.customizations as Record<string, Installed>)[id]!.build.surface.hash, badKey).toBe(chromeSurface.hash);
		}
	});

	it('rejects tampered triggerGrants and strips stale triggerGrants in approve, and rejects tampered current triggerGrants in approve-staged', async () => {
		const cleanBuild = openPagesBundle.builds[0]!.build;
		const cleanVer = openPagesBundle.builds[0]!.verification;

		// 1. approve rejects tampered triggerGrants on triggerless persistent local & incognito installs.
		for (const incognito of [false, true]) {
			for (const badKey of ['constructor', 'toString'] as const) {
				let localWrites = 0;
				let sessionWrites = 0;
				let tracking = false;
				const h = await loadHarness({
					onLocalSet: () => {
						if (tracking) {
							localWrites += 1;
						}
					},
					onSessionSet: () => {
						if (tracking) {
							sessionWrites += 1;
						}
					},
				});
				await h.graft.whenReady();
				const id = incognito ? 'site:https://inc.example#open-pages' : 'triggerless-local';
				const tamperedGrants = JSON.parse(`{${JSON.stringify(badKey)}:["tabs:write"]}`) as Record<string, string[]>;
				const entry: Installed = {
					id,
					title: openPagesBundle.title,
					source: openPagesSpec,
					manifest: structuredClone(openPagesBundle.spec.manifest),
					specHash: openPagesBundle.spec.hash,
					build: structuredClone(cleanBuild),
					verification: structuredClone(cleanVer),
					grant: null,
					triggerGrants: tamperedGrants,
					from: incognito ? 'site:https://inc.example' : 'user',
					...(incognito ? { origin: 'https://inc.example', incognito: true, grantScope: 'session' as const } : {}),
					surfaceSnapshot: chromeSurface,
				};
				if (incognito) {
					h.sessionData.incognitoCustomizations = { [id]: entry };
				} else {
					h.data.customizations = { [id]: entry };
				}

				tracking = true;
				const res = await h.graft.handle(
					{ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build!, incognito },
					h.optionsSender(),
				);
				expect(res.ok, `${incognito} ${badKey}`).toBe(false);
				expect(!res.ok && res.error, `${incognito} ${badKey}`).toMatch(new RegExp(`cannot approve customization: invalid trigger id "${badKey}"`, 'i'));
				expect(localWrites).toBe(0);
				expect(sessionWrites).toBe(0);
			}
		}

		// 2. approve rejects tampered sessionGrants[id].active.triggerGrants on grantScope: session installs.
		for (const badKey of ['constructor', 'toString'] as const) {
			const h = await loadHarness();
			await h.graft.whenReady();
			const origin = 'http://127.0.0.1:4491';
			const id = `site:${origin}#open-pages`;
			h.data.customizations = {
				[id]: {
					id,
					title: openPagesBundle.title,
					source: openPagesSpec,
					manifest: structuredClone(openPagesBundle.spec.manifest),
					specHash: openPagesBundle.spec.hash,
					build: structuredClone(cleanBuild),
					verification: structuredClone(cleanVer),
					grant: null,
					grantScope: 'session',
					from: `site:${origin}`,
					origin,
					surfaceSnapshot: chromeSurface,
				},
			};
			h.sessionData.sessionGrants = {
				[id]: {
					active: {
						grant: [...openPagesBundle.spec.manifest.permissions],
						triggerGrants: JSON.parse(`{${JSON.stringify(badKey)}:["tabs:write"]}`) as Record<string, string[]>,
						approvedAt: new Date().toISOString(),
						specHash: openPagesBundle.spec.hash,
						buildHash: cleanVer.build!,
					},
				},
			};
			const res = await h.graft.handle(
				{ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build! },
				h.optionsSender(),
			);
			expect(res.ok, `session approve ${badKey}`).toBe(false);
			expect(!res.ok && res.error, `session approve ${badKey}`).toMatch(new RegExp(`cannot approve customization: invalid trigger id "${badKey}"`, 'i'));
		}

		// 3. approve strips stale (valid-ID) triggerGrants on triggerless persistent local & incognito installs.
		for (const incognito of [false, true]) {
			const h = await loadHarness();
			await h.graft.whenReady();
			const id = incognito ? 'site:https://inc.example#open-pages' : 'stale-triggerless-local';
			const entry: Installed = {
				id,
				title: openPagesBundle.title,
				source: openPagesSpec,
				manifest: structuredClone(openPagesBundle.spec.manifest),
				specHash: openPagesBundle.spec.hash,
				build: structuredClone(cleanBuild),
				verification: structuredClone(cleanVer),
				grant: null,
				triggerGrants: { 'stale-old-trigger': ['tabs:write'] },
				from: incognito ? 'site:https://inc.example' : 'user',
				...(incognito ? { origin: 'https://inc.example', incognito: true, grantScope: 'session' as const } : {}),
				surfaceSnapshot: chromeSurface,
			};
			if (incognito) {
				h.sessionData.incognitoCustomizations = { [id]: entry };
			} else {
				h.data.customizations = { [id]: entry };
			}
			const res = await h.graft.handle(
				{ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build!, incognito },
				h.optionsSender(),
			);
			expect(res).toEqual({ ok: true, value: null });
			const saved = incognito
				? (h.sessionData.incognitoCustomizations as Record<string, Installed>)[id]!
				: (h.data.customizations as Record<string, Installed>)[id]!;
			expect(saved.grant).toEqual(openPagesBundle.spec.manifest.permissions);
			expect(saved.triggerGrants).toBeUndefined();
		}

		// 4. approve-staged rejects tampered rawCurrent.triggerGrants (persistent) AND hydrated.triggerGrants (grantScope: session).
		for (const mode of ['persistent', 'session'] as const) {
			for (const badKey of ['constructor', 'toString'] as const) {
				let localWrites = 0;
				let sessionWrites = 0;
				let tracking = false;
				const h = await loadHarness({
					onLocalSet: () => {
						if (tracking) {
							localWrites += 1;
						}
					},
					onSessionSet: () => {
						if (tracking) {
							sessionWrites += 1;
						}
					},
				});
				await h.graft.whenReady();
				const origin = mode === 'session' ? 'http://127.0.0.1:4491' : 'https://a.example';
				const id = `site:${origin}#open-pages`;
				const tamperedGrants = JSON.parse(`{${JSON.stringify(badKey)}:["tabs:write"]}`) as Record<string, string[]>;
				h.data.customizations = {
					[id]: {
						id,
						title: 'Current v1',
						source: openPagesSpec,
						manifest: structuredClone(openPagesBundle.spec.manifest),
						specHash: openPagesBundle.spec.hash,
						build: structuredClone(cleanBuild),
						verification: structuredClone(cleanVer),
						grant: mode === 'session' ? null : [...openPagesBundle.spec.manifest.permissions],
						...(mode === 'persistent' ? { triggerGrants: tamperedGrants, approvedAt: new Date().toISOString() } : {}),
						grantScope: mode,
						from: `site:${origin}`,
						origin,
						buildSource: 'bundle',
						surfaceSnapshot: chromeSurface,
						staged: {
							title: 'Staged v2',
							source: openPagesSpec,
							manifest: structuredClone(openPagesBundle.spec.manifest),
							specHash: openPagesBundle.spec.hash,
							build: structuredClone(cleanBuild),
							verification: structuredClone(cleanVer),
							buildSource: 'compiled',
							stagedAt: new Date().toISOString(),
							reason: 'local-rebuild',
							surfaceSnapshot: chromeSurface,
						},
					},
				};
				if (mode === 'session') {
					h.sessionData.sessionGrants = {
						[id]: {
							active: {
								grant: [...openPagesBundle.spec.manifest.permissions],
								triggerGrants: tamperedGrants,
								approvedAt: new Date().toISOString(),
								specHash: openPagesBundle.spec.hash,
								buildHash: cleanVer.build!,
							},
						},
					};
				}

				tracking = true;
				const res = await h.graft.handle(
					{ type: 'approve-staged', id, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build! },
					h.optionsSender(),
				);
				expect(res.ok, `${mode} ${badKey}`).toBe(false);
				expect(!res.ok && res.error, `${mode} ${badKey}`).toMatch(new RegExp(`cannot approve update: invalid trigger id "${badKey}"`, 'i'));
				expect(localWrites).toBe(0);
				expect(sessionWrites).toBe(0);
				const after = (h.data.customizations as Record<string, Installed>)[id]!;
				expect(after.previous).toBeUndefined();
				expect(after.staged).toBeDefined();
			}
		}
	});

	it('filters and rejects Object.prototype customization keys across localStored, incognitoStored, list, and approve', async () => {
		let localWrites = 0;
		let sessionWrites = 0;
		let tracking = false;
		const h = await loadHarness({
			onLocalSet: () => {
				if (tracking) {
					localWrites += 1;
				}
			},
			onSessionSet: () => {
				if (tracking) {
					sessionWrites += 1;
				}
			},
		});
		await h.graft.whenReady();

		const cleanBuild = openPagesBundle.builds[0]!.build;
		const cleanVer = openPagesBundle.builds[0]!.verification;
		const makeEntry = (id: string, incognito: boolean): Installed => ({
			id,
			title: 'Poisoned',
			source: openPagesSpec,
			manifest: structuredClone(openPagesBundle.spec.manifest),
			specHash: openPagesBundle.spec.hash,
			build: structuredClone(cleanBuild),
			verification: structuredClone(cleanVer),
			grant: null,
			from: 'user',
			...(incognito ? { incognito: true, grantScope: 'session' as const } : {}),
			surfaceSnapshot: chromeSurface,
		});

		const badKeys = ['toString', 'valueOf', 'hasOwnProperty'] as const;
		const buildPoisonedMap = (incognito: boolean) =>
			JSON.parse(
				`{${[...badKeys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(makeEntry(k, incognito))}`), `"good-entry":${JSON.stringify(makeEntry('good-entry', incognito))}`].join(',')}}`,
			) as Record<string, Installed>;

		h.data.customizations = buildPoisonedMap(false);
		h.sessionData.incognitoCustomizations = buildPoisonedMap(true);

		expect(Object.keys(await h.graft.stored())).toEqual(['good-entry']);
		expect(Object.keys(await h.graft.incognitoStored())).toEqual(['good-entry']);

		const listReply = (await h.graft.handle({ type: 'list' }, h.optionsSender())) as Reply<Listed[]>;
		expect(listReply.ok).toBe(true);
		if (listReply.ok) {
			const ids = listReply.value.map((c) => c.id);
			expect(ids).toContain('good-entry');
			for (const badKey of badKeys) {
				expect(ids, badKey).not.toContain(badKey);
			}
		}

		tracking = true;
		for (const incognito of [false, true]) {
			for (const badKey of badKeys) {
				const res = await h.graft.handle(
					{ type: 'approve', id: badKey, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build!, incognito },
					h.optionsSender(),
				);
				expect(res, `${incognito} ${badKey}`).toEqual({ ok: false, error: 'No such customization.' });
			}
		}
		expect(localWrites).toBe(0);
		expect(sessionWrites).toBe(0);
	});

	it('stops runTriggerOnce before tabs.close when managed safeMode flips during stopReason peek', async () => {
		const now = Date.UTC(2026, 5, 15, 12, 0, 0);
		const staleLastAccessed = now - 10 * 86_400_000;

		for (const withStorageOnChanged of [true, false]) {
			let armFlip = false;
			let custPeeks = 0;
			let flipped = false;
			let emitChange: ((changes: Record<string, unknown>, area: string) => void) | undefined;
			let managedRef: Record<string, unknown> | undefined;

			const h = await loadHarness({
				withStorageOnChanged,
				managedPolicy: { disableSiteOffers: false, safeMode: false },
				tabs: [
					{
						id: 50,
						url: 'https://a.example/stale',
						title: 'Stale Tab',
						pinned: false,
						active: false,
						windowId: 1,
						lastAccessed: staleLastAccessed,
					},
				],
				onAfterLocalGet: (key) => {
					if (!armFlip || key !== 'customizations') {
						return;
					}
					custPeeks += 1;
					// Read #1 = graft.runTrigger localStored(); #2 = stopReason for tabs.list; #3 = stopReason for tabs.close.
					if (custPeeks === 3 && !flipped && managedRef) {
						flipped = true;
						managedRef.safeMode = true;
						if (withStorageOnChanged && emitChange) {
							emitChange({ safeMode: { oldValue: false, newValue: true } }, 'managed');
						}
					}
				},
			});
			emitChange = h.emitStorageChanged;
			managedRef = h.managedData;
			await h.graft.whenReady();

			const approveRes = await h.graft.handle({ type: 'approve', id: 'stale-tabs' }, h.optionsSender());
			expect(approveRes).toEqual({ ok: true, value: null });

			armFlip = true;
			const record = await h.graft.runTrigger('stale-tabs', 'close-stale', { now });
			expect(flipped, `withStorageOnChanged=${withStorageOnChanged}`).toBe(true);
			expect(custPeeks, `withStorageOnChanged=${withStorageOnChanged}`).toBe(3);
			expect(h.removedTabIds, `withStorageOnChanged=${withStorageOnChanged}`).toEqual([]);
			expect(record.run.status, `withStorageOnChanged=${withStorageOnChanged}`).toBe('failed');
			expect(record.run.calls, `withStorageOnChanged=${withStorageOnChanged}`).toHaveLength(1);
			expect(record.run.calls[0]?.ok, `withStorageOnChanged=${withStorageOnChanged}`).toBe(false);
			expect(record.run.calls[0]?.error, `withStorageOnChanged=${withStorageOnChanged}`).toBe('Safe mode is on: nothing is shown or run.');
		}

		// Positive control: dry-run still succeeds when managed safeMode is active, and normal run without flip closes tab 50.
		{
			const hDry = await loadHarness({
				withStorageOnChanged: true,
				managedPolicy: { disableSiteOffers: false, safeMode: false },
				tabs: [
					{
						id: 50,
						url: 'https://a.example/stale',
						title: 'Stale Tab',
						pinned: false,
						active: false,
						windowId: 1,
						lastAccessed: staleLastAccessed,
					},
				],
			});
			await hDry.graft.whenReady();
			expect(await hDry.graft.handle({ type: 'approve', id: 'stale-tabs' }, hDry.optionsSender())).toEqual({ ok: true, value: null });
			hDry.managedData.safeMode = true;
			hDry.emitStorageChanged({ safeMode: { oldValue: false, newValue: true } }, 'managed');
			const dryRecord = await hDry.graft.runTrigger('stale-tabs', 'close-stale', { now, dryRun: true });
			expect(dryRecord.run.status).toBe('dry-run');
			expect(dryRecord.run.matched).toBe(1);
			expect(hDry.removedTabIds).toEqual([]);
		}

		{
			const hOk = await loadHarness({
				withStorageOnChanged: true,
				managedPolicy: { disableSiteOffers: false, safeMode: false },
				tabs: [
					{
						id: 50,
						url: 'https://a.example/stale',
						title: 'Stale Tab',
						pinned: false,
						active: false,
						windowId: 1,
						lastAccessed: staleLastAccessed,
					},
				],
			});
			await hOk.graft.whenReady();
			expect(await hOk.graft.handle({ type: 'approve', id: 'stale-tabs' }, hOk.optionsSender())).toEqual({ ok: true, value: null });
			const okRecord = await hOk.graft.runTrigger('stale-tabs', 'close-stale', { now });
			expect(okRecord.run.status).toBe('ok');
			expect(hOk.removedTabIds).toEqual([50]);
		}
	});

	it('retries readManagedPolicy on mid-flight storage.onChanged for direct callers and joiners, and fails closed without caching on storm exhaustion', async () => {
		const cleanBuild = openPagesBundle.builds[0]!.build;
		const cleanVer = openPagesBundle.builds[0]!.verification;

		// 1. Direct in-lock approve: storage.onChanged flips disableSiteOffers: true while managed.get() is in flight after capturing false.
		{
			let tracking = false;
			let localWrites = 0;
			let sessionWrites = 0;
			let invalidatedInLock = false;
			let armedFlip = false;
			let flipFired = false;
			let emitChange: ((changes: Record<string, unknown>, area: string) => void) | undefined;

			const h = await loadHarness({
				withStorageOnChanged: true,
				managedPolicy: { disableSiteOffers: false, safeMode: false },
				onLocalSet: () => {
					if (tracking) {
						localWrites += 1;
					}
				},
				onSessionSet: () => {
					if (tracking) {
						sessionWrites += 1;
					}
				},
				onSessionGet: (key) => {
					// Inside approveOrRevoke's withStateLock: invalidate warm cache right before the in-lock readManagedPolicy() call.
					if (tracking && key === 'sessionGrants' && !invalidatedInLock && emitChange) {
						invalidatedInLock = true;
						armedFlip = true;
						emitChange({}, 'managed');
					}
				},
				onManagedGetAfterSnapshot: ({ emitStorageChanged, managedData }) => {
					if (armedFlip) {
						armedFlip = false;
						flipFired = true;
						managedData.disableSiteOffers = true;
						emitStorageChanged({ disableSiteOffers: { oldValue: false, newValue: true } }, 'managed');
					}
				},
			});
			emitChange = h.emitStorageChanged;
			await h.graft.whenReady();
			expect(await h.graft.readManagedPolicy()).toEqual({ disableSiteOffers: false, safeMode: false });

			const origin = 'https://a.example';
			const id = `site:${origin}#open-pages`;
			h.data.customizations = {
				[id]: {
					id,
					title: openPagesBundle.title,
					source: openPagesSpec,
					manifest: structuredClone(openPagesBundle.spec.manifest),
					specHash: openPagesBundle.spec.hash,
					build: structuredClone(cleanBuild),
					verification: structuredClone(cleanVer),
					grant: null,
					from: `site:${origin}`,
					origin,
					buildSource: 'bundle',
					surfaceSnapshot: chromeSurface,
				},
			};

			tracking = true;
			const res = await h.graft.handle(
				{ type: 'approve', id, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build! },
				h.optionsSender(),
			);
			expect(invalidatedInLock).toBe(true);
			expect(flipFired).toBe(true);
			expect(res.ok).toBe(false);
			expect(!res.ok && res.error).toMatch(/policy/i);
			expect(localWrites).toBe(0);
			expect(sessionWrites).toBe(0);
			expect((h.data.customizations as Record<string, Installed>)[id]!.grant).toBeNull();
		}

		// 2. Concurrent managedPolicyInFlight joiner: safe-mode: { on: false } enters queue.exclusive, joins in-flight readManagedPolicy(),
		//    and storage.onChanged flips safeMode: true before the in-flight managed.get() resolves.
		{
			let releasePauseHold: (() => void) | undefined;
			let pauseHoldEnteredResolve: (() => void) | undefined;
			const pauseHoldEntered = new Promise<void>((resolve) => {
				pauseHoldEnteredResolve = resolve;
			});
			let armPauseHold = false;

			let releaseSlowManaged: (() => void) | undefined;
			let slowManagedEnteredResolve: (() => void) | undefined;
			const slowManagedEntered = new Promise<void>((resolve) => {
				slowManagedEnteredResolve = resolve;
			});
			let armSlowManaged = false;
			let safeModeSets = 0;

			const h = await loadHarness({
				withStorageOnChanged: true,
				managedPolicy: { disableSiteOffers: false, safeMode: false },
				onLocalGet: async (key) => {
					if (armPauseHold && key === 'triggersPaused') {
						armPauseHold = false;
						pauseHoldEnteredResolve?.();
						await new Promise<void>((resolve) => {
							releasePauseHold = resolve;
						});
					}
				},
				onLocalSet: (items) => {
					if ('safeMode' in items) {
						safeModeSets += 1;
					}
				},
				onManagedGetAfterSnapshot: async () => {
					if (armSlowManaged) {
						armSlowManaged = false;
						slowManagedEnteredResolve?.();
						await new Promise<void>((resolve) => {
							releaseSlowManaged = resolve;
						});
					}
				},
			});
			await h.graft.whenReady();
			expect(await h.graft.readManagedPolicy()).toEqual({ disableSiteOffers: false, safeMode: false });
			h.data.safeMode = true;

			// Hold queue.exclusive via pause-all.
			armPauseHold = true;
			const pausePromise = h.graft.handle({ type: 'pause-all', paused: true }, h.optionsSender());
			await pauseHoldEntered;

			// Queue safe-mode: { on: false } (passes outer check using warm false cache, blocks on queue.exclusive).
			const safeModeOffPromise = h.graft.handle({ type: 'safe-mode', on: false }, h.optionsSender());
			await Promise.resolve();
			await Promise.resolve();

			// Invalidate warm cache and start a slow in-flight managed.get() that already captured { safeMode: false }.
			h.emitStorageChanged({}, 'managed');
			armSlowManaged = true;
			const peerReadPromise = h.graft.readManagedPolicy();
			await slowManagedEntered;
			const callsBeforeJoin = h.fakeBrowser.storage.managed.get.mock.calls.length;

			// Release pause-all so safe-mode enters queue.exclusive and joins managedPolicyInFlight.
			releasePauseHold!();
			await pausePromise;
			await Promise.resolve();
			await Promise.resolve();
			expect(h.fakeBrowser.storage.managed.get.mock.calls.length).toBe(callsBeforeJoin);

			// Flip managed safeMode: true + emit storage.onChanged BEFORE the stale managed.get() resolves.
			h.managedData.safeMode = true;
			h.emitStorageChanged({ safeMode: { oldValue: false, newValue: true } }, 'managed');
			releaseSlowManaged!();

			const [peerPolicy, offRes] = await Promise.all([peerReadPromise, safeModeOffPromise]);
			expect(peerPolicy).toEqual({ disableSiteOffers: false, safeMode: true });
			expect(offRes.ok).toBe(false);
			expect(!offRes.ok && offRes.error).toMatch(/policy/i);
			expect(h.data.safeMode).toBe(true);
			expect(safeModeSets).toBe(0);
		}

		// 3. Continuous onChanged storm exceeding MAX_MANAGED_POLICY_RETRIES (5 retries = 6 attempts) fails closed WITHOUT caching fallback.
		{
			let stormRemaining = 0;
			const h = await loadHarness({
				withStorageOnChanged: true,
				managedPolicy: { disableSiteOffers: false, safeMode: false },
				onManagedGetAfterSnapshot: ({ emitStorageChanged }) => {
					if (stormRemaining > 0) {
						stormRemaining -= 1;
						emitStorageChanged({}, 'managed');
					}
				},
			});
			await h.graft.whenReady();
			expect(await h.graft.readManagedPolicy()).toEqual({ disableSiteOffers: false, safeMode: false });
			const callsBeforeStorm = h.fakeBrowser.storage.managed.get.mock.calls.length;

			h.emitStorageChanged({}, 'managed');
			stormRemaining = 6;
			const stormPolicy = await h.graft.readManagedPolicy();
			expect(stormPolicy).toEqual({ disableSiteOffers: true, safeMode: true });
			expect(stormRemaining).toBe(0);
			expect(h.fakeBrowser.storage.managed.get.mock.calls.length).toBe(callsBeforeStorm + 6);

			// Once the storm stops, subsequent reads fetch the real policy freshly (fail-closed fallback was never cached).
			const afterStorm = await h.graft.readManagedPolicy();
			expect(afterStorm).toEqual({ disableSiteOffers: false, safeMode: false });
			expect(h.fakeBrowser.storage.managed.get.mock.calls.length).toBe(callsBeforeStorm + 7);
			expect(await h.graft.readManagedPolicy()).toEqual({ disableSiteOffers: false, safeMode: false });
			expect(h.fakeBrowser.storage.managed.get.mock.calls.length).toBe(callsBeforeStorm + 8);
		}

		// 4. Rejecting managed.get() after mid-flight storage.onChanged retries instead of returning stale false fallback.
		{
			let failOnceAfterChange = false;
			let emitChange: ((changes: Record<string, unknown>, area: string) => void) | undefined;
			let managedRef: Record<string, unknown> | undefined;
			let setThrows: ((v: boolean) => void) | undefined;

			const h = await loadHarness({
				withStorageOnChanged: true,
				managedPolicy: { disableSiteOffers: false, safeMode: false },
				onManagedGet: () => {
					if (failOnceAfterChange && managedRef && emitChange && setThrows) {
						failOnceAfterChange = false;
						managedRef.safeMode = true;
						emitChange({ safeMode: { oldValue: false, newValue: true } }, 'managed');
						// Keep managedThrows true for this in-flight attempt, then flip it off on next call.
						setThrows(true);
					} else if (setThrows) {
						setThrows(false);
					}
				},
			});
			emitChange = h.emitStorageChanged;
			managedRef = h.managedData;
			setThrows = h.setManagedThrows;
			await h.graft.whenReady();
			expect(await h.graft.readManagedPolicy()).toEqual({ disableSiteOffers: false, safeMode: false });

			h.emitStorageChanged({}, 'managed');
			failOnceAfterChange = true;
			expect(await h.graft.readManagedPolicy()).toEqual({ disableSiteOffers: false, safeMode: true });
		}
	});

	it('rejects non-string customization, trigger, and undo IDs cleanly without ToPropertyKey coercion', async () => {
		let tracking = false;
		let localWrites = 0;
		let sessionWrites = 0;
		const h = await loadHarness({
			onLocalSet: () => {
				if (tracking) {
					localWrites += 1;
				}
			},
			onSessionSet: () => {
				if (tracking) {
					sessionWrites += 1;
				}
			},
		});
		await h.graft.whenReady();

		const cleanBuild = openPagesBundle.builds[0]!.build;
		const cleanVer = openPagesBundle.builds[0]!.verification;
		const makeUserEntry = (id: string): Installed => ({
			id,
			title: id,
			source: openPagesSpec,
			manifest: structuredClone(openPagesBundle.spec.manifest),
			specHash: openPagesBundle.spec.hash,
			build: structuredClone(cleanBuild),
			verification: structuredClone(cleanVer),
			grant: null,
			from: 'user',
			surfaceSnapshot: chromeSurface,
		});

		// Include both 'open-pages' (coercion target for ['open-pages']) and literal 'undefined' (coercion target for undefined).
		const current = (h.data.customizations as Record<string, Installed>) ?? {};
		h.data.customizations = {
			...current,
			'open-pages': makeUserEntry('open-pages'),
			undefined: makeUserEntry('undefined'),
		};

		const badIds: unknown[] = [['open-pages'], undefined, null, 0, Object.create(null), Symbol('id')];

		tracking = true;
		for (const badId of badIds) {
			const messages: unknown[] = [
				{ type: 'approve', id: badId, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build! },
				{ type: 'revoke', id: badId },
				{ type: 'preview', id: badId, on: true },
				{ type: 'remove', id: badId },
				{ type: 'approve-staged', id: badId, specHash: openPagesBundle.spec.hash, buildHash: cleanVer.build! },
				{ type: 'discard-staged', id: badId },
				{ type: 'rollback', id: badId },
				{ type: 'get-customization-source', id: badId },
				{ type: 'upgrade-customization', id: badId },
				{ type: 'trigger', id: badId, trigger: 'close-stale', op: 'pause' },
			];
			for (const message of messages) {
				const res = await h.graft.handle(message, h.optionsSender());
				expect(res, `${String((message as { type: string }).type)}`).toEqual({ ok: false, error: 'No such customization.' });
			}
		}

		// Non-string trigger IDs on a valid installed customization must fail cleanly without String() coercion or TypeError.
		for (const badTrigger of [['close-stale'], undefined, Object.create(null), Symbol('trig')] as unknown[]) {
			const res = await h.graft.handle({ type: 'trigger', id: 'stale-tabs', trigger: badTrigger, op: 'pause' }, h.optionsSender());
			expect(res).toEqual({ ok: false, error: 'Invalid trigger id "".' });
		}

		// Non-string undo entry IDs must fail cleanly without String() coercion or TypeError.
		for (const badEntry of [['entry-1'], undefined, Object.create(null), Symbol('entry')] as unknown[]) {
			const res = await h.graft.handle({ type: 'undo', entry: badEntry }, h.optionsSender());
			expect(res).toEqual({ ok: false, error: 'There is nothing to undo there.' });
		}

		expect(localWrites).toBe(0);
		expect(sessionWrites).toBe(0);
		const after = h.data.customizations as Record<string, Installed>;
		expect(after['open-pages']?.grant).toBeNull();
		expect(after['undefined']?.grant).toBeNull();
	});

	it('rejects non-string message.type in options/panel dispatchers, non-string graft.runTrigger trigger IDs, and prototype-key compile-intent tokens cleanly', async () => {
		let tracking = false;
		let localWrites = 0;
		let sessionWrites = 0;
		let coercions = 0;
		const h = await loadHarness({
			onLocalSet: () => {
				if (tracking) {
					localWrites += 1;
				}
			},
			onSessionSet: () => {
				if (tracking) {
					sessionWrites += 1;
				}
			},
		});
		await h.graft.whenReady();

		// Seed safeMode, buildCache, and an active compileIntent to ensure hostile payloads cannot mutate any of them.
		h.data.safeMode = true;
		h.data.buildCache = {
			'existing-cache-key': {
				build: structuredClone(openPagesBundle.builds[0]!.build),
				verification: structuredClone(openPagesBundle.builds[0]!.verification),
				cachedAt: '2026-12-24T00:00:00.000Z',
			},
		};
		const validIntent = {
			token: 'valid-token',
			origin: 'https://a.example',
			specId: 'open-pages',
			title: 'Open pages',
			source: openPagesSpec,
			specHash: openPagesBundle.spec.hash,
			permissions: [],
			criteria: [],
			offer: { kind: 'spec' as const, url: 'https://a.example/spec.md', integrity: 'sha384-test' },
			incognito: false,
			createdAt: Date.now(),
			expiresAt: Date.now() + 60_000,
		};
		h.sessionData.compileIntents = { 'valid-token': validIntent };

		const toStringRevoke = {
			toString() {
				coercions += 1;
				return 'revoke';
			},
		};
		const toPrimitiveList = {
			[Symbol.toPrimitive]() {
				coercions += 1;
				return 'list';
			},
		};
		const toStringPanelMounts = {
			toString() {
				coercions += 1;
				return 'panel-mounts';
			},
		};
		const toPrimitivePanelMounts = {
			[Symbol.toPrimitive]() {
				coercions += 1;
				return 'panel-mounts';
			},
		};

		tracking = true;

		// 1. Options dispatcher must reject non-string message.type without ToPropertyKey coercion, TypeError leaks, or state mutation.
		const hostileOptionsMessages: unknown[] = [
			{ type: ['revoke'], id: 'stale-tabs' },
			{ type: toStringRevoke, id: 'stale-tabs' },
			{ type: ['clear-build-cache'] },
			{ type: ['safe-mode'], on: false },
			{ type: ['list'] },
			{ type: Object.create(null) },
			{ type: Symbol('x') },
			{ type: toPrimitiveList },
		];
		for (const msg of hostileOptionsMessages) {
			expect(await h.graft.handle(msg, h.optionsSender())).toEqual({ ok: false, error: 'Unknown message.' });
		}

		// 2. Side-panel dispatcher must reject non-string message.type with 'Refused.' and zero coercion hook calls.
		const hostilePanelMessages: unknown[] = [
			{ type: ['panel-mounts'] },
			{ type: toStringPanelMounts },
			{ type: toPrimitivePanelMounts },
			{ type: Object.create(null) },
			{ type: Symbol('x') },
		];
		for (const msg of hostilePanelMessages) {
			expect(await h.graft.handle(msg, h.panelSender())).toEqual({ ok: false, error: 'Refused.' });
		}

		// 3. discard-compile-intent and get-compile-intent must exit early on prototype keys and non-string tokens with zero storage.session.set writes.
		h.data.safeMode = false;
		for (const badToken of ['constructor', 'toString', '__proto__', 'prototype', 'valueOf', 'hasOwnProperty', ['valid-token'], Object.create(null), Symbol('tok')] as unknown[]) {
			expect(await h.graft.handle({ type: 'discard-compile-intent', token: badToken }, h.optionsSender())).toEqual({ ok: true, value: null });
			expect(await h.graft.handle({ type: 'get-compile-intent', token: badToken }, h.optionsSender())).toEqual({ ok: true, value: null });
		}
		h.data.safeMode = true;

		// Verify zero coercion calls, zero storage writes, and completely intact state before approving stale-tabs for runTrigger checks.
		expect(coercions).toBe(0);
		expect(localWrites).toBe(0);
		expect(sessionWrites).toBe(0);
		expect(h.data.safeMode).toBe(true);
		expect(Object.keys((h.data.buildCache as Record<string, unknown>) ?? {})).toEqual(['existing-cache-key']);
		expect(Object.keys((h.sessionData.compileIntents as Record<string, unknown>) ?? {})).toEqual(['valid-token']);
		expect(((h.data.customizations as Record<string, Installed>)['stale-tabs'])?.grant).toBeNull();

		// 4. Approve stale-tabs and verify graft.runTrigger rejects non-string trigger IDs with Invalid trigger id "" (never TypeError or coercion).
		tracking = false;
		h.data.safeMode = false;
		expect(await h.graft.handle({ type: 'approve', id: 'stale-tabs' }, h.optionsSender())).toEqual({ ok: true, value: null });
		tracking = true;

		const hostileTriggers: unknown[] = [
			Symbol('x'),
			Object.create(null),
			['close-stale'],
			{
				toString() {
					coercions += 1;
					return 'close-stale';
				},
			},
			{
				[Symbol.toPrimitive]() {
					coercions += 1;
					return 'close-stale';
				},
			},
		];
		for (const badTrigger of hostileTriggers) {
			let caught: unknown;
			try {
				await h.graft.runTrigger('stale-tabs', badTrigger as unknown as string, { dryRun: true });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			expect(caught).not.toBeInstanceOf(TypeError);
			expect((caught as Error).message).toBe('Invalid trigger id "".');
		}

		expect(coercions).toBe(0);
		expect(localWrites).toBe(0);
		expect(sessionWrites).toBe(0);
	});

	it('caches dispatched type and security-critical fields once against mutating getter/Proxy inputs across options, panel, content, and runTrigger', async () => {
		const cleanBuild = openPagesBundle.builds[0]!.build;
		const cleanVer = openPagesBundle.builds[0]!.verification;
		const cleanStaleBuild = staleTabsBundle.builds[0]!.build;
		const cleanStaleVer = staleTabsBundle.builds[0]!.verification;
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const now = Date.UTC(2026, 11, 24, 18, 0, 0);

		const h = await loadHarness({
			hostPermissions: ['https://a.example/*', 'http://127.0.0.1/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/default',
					title: 'A Default',
					pinned: false,
					active: true,
					windowId: 1,
					cookieStoreId: 'firefox-default',
				},
				{
					id: 2,
					url: 'https://a.example/secret-container',
					title: 'Secret Container Tab',
					pinned: false,
					active: false,
					windowId: 1,
					cookieStoreId: 'firefox-container-1',
				},
				{
					id: 3,
					url: 'chrome://settings',
					title: 'Settings',
					pinned: false,
					active: false,
					windowId: 1,
				},
				{
					id: 50,
					url: 'https://stale.example/old',
					title: 'Very Old Tab',
					pinned: false,
					active: false,
					windowId: 1,
					lastAccessed: now - 10 * 24 * 60 * 60 * 1000,
				},
			],
			files: {
				'https://a.example/open.json': b1Text,
			},
		});
		await h.graft.whenReady();

		// 1. fromOptions -> approveOrRevoke: getter & Proxy flipping 'revoke' -> 'approve' must stay 'revoke' (1 read of type).
		const revokeGetterMsg = {
			id: 'stale-tabs',
			_reads: 0,
			get type() {
				this._reads += 1;
				return this._reads === 1 ? 'revoke' : 'approve';
			},
		};
		expect(await h.graft.handle(revokeGetterMsg, h.optionsSender())).toEqual({ ok: true, value: null });
		expect(revokeGetterMsg._reads).toBe(1);
		expect((await h.graft.stored())['stale-tabs']!.grant).toBeNull();

		let proxyReads = 0;
		const revokeProxyMsg = new Proxy(
			{ id: 'stale-tabs' },
			{
				get(target, prop, receiver) {
					if (prop === 'type') {
						proxyReads += 1;
						return proxyReads === 1 ? 'revoke' : 'approve';
					}
					return Reflect.get(target, prop, receiver);
				},
			},
		);
		expect(await h.graft.handle(revokeProxyMsg, h.optionsSender())).toEqual({ ok: true, value: null });
		expect(proxyReads).toBe(1);
		expect((await h.graft.stored())['stale-tabs']!.grant).toBeNull();

		// Approve stale-tabs cleanly, then verify getter flipping 'approve' -> 'revoke' stays 'approve' (1 read).
		let approveReads = 0;
		const approveGetterMsg = {
			id: 'stale-tabs',
			get type() {
				approveReads += 1;
				return approveReads === 1 ? 'approve' : 'revoke';
			},
		};
		expect(await h.graft.handle(approveGetterMsg, h.optionsSender())).toEqual({ ok: true, value: null });
		expect(approveReads).toBe(1);
		expect((await h.graft.stored())['stale-tabs']!.grant).toEqual(['tabs:read', 'tabs:write']);

		// 2. handle -> fromPanel: mutating type 'panel-mounts' -> 'approve' executes panel-mounts only (1 read);
		//    and 'panel-mounts' -> 'panel-render' cannot skip firefox-default container isolation.
		const siteAId = 'site:https://a.example#open-pages';
		const currentStore = await h.graft.stored();
		await h.graft.store({
			...currentStore,
			[siteAId]: {
				id: siteAId,
				title: openPagesBundle.title,
				source: openPagesSpec,
				manifest: structuredClone(openPagesBundle.spec.manifest),
				specHash: openPagesBundle.spec.hash,
				build: structuredClone(cleanBuild),
				verification: structuredClone(cleanVer),
				grant: ['tabs:read', 'tabs:write', 'bookmarks:write'],
				approvedAt: new Date(now).toISOString(),
				from: 'site:https://a.example',
				origin: 'https://a.example',
				buildSource: 'bundle',
				offer: { kind: 'bundle', url: 'https://a.example/open.json', integrity: i1 },
				surfaceSnapshot: chromeSurface,
			},
		});
		let panelTypeReads = 0;
		const panelMutType = {
			id: siteAId,
			tabId: 3,
			get type() {
				panelTypeReads += 1;
				return panelTypeReads === 1 ? 'panel-mounts' : 'panel-render';
			},
		};
		const panelRes = (await h.graft.handle(panelMutType, h.panelSender())) as Reply<PanelMountsReply>;
		expect(panelTypeReads).toBe(1);
		expect(panelRes.ok).toBe(true);
		expect(panelRes.ok && 'mounts' in panelRes.value).toBe(true);
		expect(JSON.stringify(panelRes)).not.toContain('Secret Container Tab');

		// Legitimate panel-render on non-web tab 3 still enforces firefox-default container isolation.
		const renderDefault = await h.graft.handle({ type: 'panel-render', id: siteAId, tabId: 3 }, h.panelSender());
		expect(renderDefault.ok).toBe(true);
		expect(JSON.stringify(renderDefault)).toContain('A Default');
		expect(JSON.stringify(renderDefault)).not.toContain('Secret Container Tab');

		// 3. fromContent: mutating type 'mounts' -> 'anchor' stays 'mounts' (1 read), and mutating slot/status/reason on 'anchor' is read once.
		const myTasksId = 'my-tasks';
		const contentSender: chrome.runtime.MessageSender = {
			id: EXT_ID,
			tab: { id: 99, index: 0, pinned: false, highlighted: false, windowId: 1, active: true, incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1, frozen: false, lastAccessed: now },
			frameId: 0,
			url: 'http://127.0.0.1:4490/projects/alpha',
		};
		expect((await h.graft.handle({ type: 'install-bundle', bundle: myTasksBundle }, h.optionsSender())).ok).toBe(true);
		expect(await h.graft.handle({ type: 'approve', id: myTasksId }, h.optionsSender())).toEqual({ ok: true, value: null });

		let contentTypeReads = 0;
		const pivotRes = await h.graft.handle(
			{
				slot: 'project.sidebar',
				status: 'moved',
				reason: 'from-mounts-pivot',
				get type() {
					contentTypeReads += 1;
					return contentTypeReads === 1 ? 'mounts' : 'anchor';
				},
			},
			contentSender,
		);
		expect(contentTypeReads).toBe(1);
		expect(pivotRes.ok).toBe(true);
		expect(Array.isArray(pivotRes.ok && pivotRes.value)).toBe(true);
		expect((h.data.drift as unknown[] | undefined) ?? []).toHaveLength(0);

		let slotReads = 0;
		let statusReads = 0;
		let reasonReads = 0;
		const anchorRes = await h.graft.handle(
			{
				type: 'anchor',
				get slot() {
					slotReads += 1;
					return slotReads === 1 ? 'project.sidebar' : 'FORGED_SLOT';
				},
				get status() {
					statusReads += 1;
					return statusReads === 1 ? 'moved' : 'FORGED_STATUS';
				},
				get reason() {
					reasonReads += 1;
					return reasonReads === 1 ? 'ok' : Object.create(null);
				},
			},
			contentSender,
		);
		expect(anchorRes).toEqual({ ok: true, value: null });
		expect(slotReads).toBe(1);
		expect(statusReads).toBe(1);
		expect(reasonReads).toBe(1);
		expect(h.data.drift).toEqual([
			expect.objectContaining({ symbol: 'project.sidebar', details: ['moved', 'ok'] }),
		]);

		// 4. safe-mode: mutating 'on' true -> false cannot bypass managed safeMode: true.
		h.managedData.safeMode = true;
		h.data.safeMode = true;
		let onReads = 0;
		const safeModeRes = await h.graft.handle(
			{
				type: 'safe-mode',
				get on() {
					onReads += 1;
					return onReads === 1 ? true : false;
				},
			},
			h.optionsSender(),
		);
		expect(onReads).toBe(1);
		expect(safeModeRes).toEqual({ ok: true, value: null });
		expect(h.data.safeMode).toBe(true);
		h.managedData.safeMode = false;
		h.data.safeMode = false;

		// 5. trigger: mutating 'op' 'dry-run' -> 'run' on a paused trigger stays 'dry-run' (0 closed tabs).
		expect(await h.graft.handle({ type: 'trigger', id: 'stale-tabs', trigger: 'close-stale', op: 'pause' }, h.optionsSender())).toEqual({ ok: true, value: null });
		let opReads = 0;
		const trigRes = (await h.graft.handle(
			{
				type: 'trigger',
				id: 'stale-tabs',
				trigger: 'close-stale',
				get op() {
					opReads += 1;
					return opReads === 1 ? 'dry-run' : 'run';
				},
			},
			h.optionsSender(),
		)) as Reply<RunRecord>;
		expect(opReads).toBe(1);
		expect(trigRes.ok && trigRes.value.how).toBe('dry-run');
		expect(h.removedTabIds).toEqual([]);

		// 6. approve: mutating 'id' cannot downgrade loopback session grant to persistent disk grant, and mutating specHash/buildHash cannot bypass pinning.
		const loopbackOrigin = 'http://127.0.0.1:4491';
		const loopbackId = `site:${loopbackOrigin}#open-pages`;
		const unverifiedId = 'user-unverified';
		const userWithStagedId = 'user-with-staged';
		const userRbId = 'user-rb';
		const storeBeforeMutations = await h.graft.stored();
		await h.graft.store({
			...storeBeforeMutations,
			[loopbackId]: {
				id: loopbackId,
				title: openPagesBundle.title,
				source: openPagesSpec,
				manifest: structuredClone(openPagesBundle.spec.manifest),
				specHash: openPagesBundle.spec.hash,
				build: structuredClone(cleanBuild),
				verification: structuredClone(cleanVer),
				grant: null,
				from: `site:${loopbackOrigin}`,
				origin: loopbackOrigin,
				buildSource: 'bundle',
				surfaceSnapshot: chromeSurface,
				staged: {
					title: 'Unverified Evil v2',
					source: openPagesSpec,
					manifest: structuredClone(openPagesBundle.spec.manifest),
					specHash: openPagesBundle.spec.hash,
					build: structuredClone(cleanBuild),
					verification: { ...structuredClone(cleanVer), passed: false },
					buildSource: 'bundle',
					stagedAt: new Date(now).toISOString(),
					reason: 'offer-update',
					surfaceSnapshot: chromeSurface,
				},
			},
			[unverifiedId]: {
				id: unverifiedId,
				title: 'Unverified User',
				source: openPagesSpec,
				manifest: structuredClone(openPagesBundle.spec.manifest),
				specHash: openPagesBundle.spec.hash,
				build: structuredClone(cleanBuild),
				verification: { ...structuredClone(cleanVer), passed: false },
				grant: null,
				from: 'user',
				surfaceSnapshot: chromeSurface,
			},
			[userWithStagedId]: {
				id: userWithStagedId,
				title: 'User Staged',
				source: openPagesSpec,
				manifest: structuredClone(openPagesBundle.spec.manifest),
				specHash: openPagesBundle.spec.hash,
				build: structuredClone(cleanBuild),
				verification: structuredClone(cleanVer),
				grant: ['tabs:read', 'tabs:write', 'bookmarks:write'],
				approvedAt: new Date(now).toISOString(),
				from: 'user',
				surfaceSnapshot: chromeSurface,
				staged: {
					title: 'User Staged v2',
					source: openPagesSpec,
					manifest: structuredClone(openPagesBundle.spec.manifest),
					specHash: openPagesBundle.spec.hash,
					build: structuredClone(cleanBuild),
					verification: structuredClone(cleanVer),
					buildSource: 'compiled',
					stagedAt: new Date(now).toISOString(),
					reason: 'local-rebuild',
					surfaceSnapshot: chromeSurface,
				},
			},
			[userRbId]: {
				id: userRbId,
				title: 'RB Current',
				source: openPagesSpec,
				manifest: structuredClone(openPagesBundle.spec.manifest),
				specHash: openPagesBundle.spec.hash,
				build: structuredClone(cleanBuild),
				verification: structuredClone(cleanVer),
				grant: ['tabs:read', 'tabs:write', 'bookmarks:write'],
				approvedAt: new Date(now).toISOString(),
				from: 'user',
				surfaceSnapshot: chromeSurface,
				previous: {
					title: 'RB Prev',
					source: openPagesSpec,
					manifest: structuredClone(openPagesBundle.spec.manifest),
					specHash: openPagesBundle.spec.hash,
					build: structuredClone(cleanBuild),
					verification: structuredClone(cleanVer),
					grant: ['tabs:read', 'tabs:write', 'bookmarks:write'],
					approvedAt: new Date(now - 1000).toISOString(),
					grantScope: 'persistent',
					surfaceSnapshot: chromeSurface,
				},
			},
		});

		let approveIdReads = 0;
		const approveMutId = await h.graft.handle(
			{
				type: 'approve',
				get id() {
					approveIdReads += 1;
					return approveIdReads === 1 ? 'stale-tabs' : loopbackId;
				},
				specHash: openPagesBundle.spec.hash,
				buildHash: cleanVer.build!,
			},
			h.optionsSender(),
		);
		expect(approveIdReads).toBe(1);
		expect(approveMutId.ok).toBe(false);
		expect(((h.data.customizations as Record<string, Installed>)[loopbackId])!.grant).toBeNull();

		let specHashReads = 0;
		let buildHashReads = 0;
		const approveMutHashes = await h.graft.handle(
			{
				type: 'approve',
				id: siteAId,
				get specHash() {
					specHashReads += 1;
					return specHashReads === 1 ? 'WRONG_HASH' : undefined;
				},
				get buildHash() {
					buildHashReads += 1;
					return buildHashReads === 1 ? 'WRONG_BUILD' : undefined;
				},
			},
			h.optionsSender(),
		);
		expect(specHashReads).toBe(1);
		expect(buildHashReads).toBe(1);
		expect(approveMutHashes.ok).toBe(false);

		// 7. approve-staged: mutating id cannot switch from verified user to unverified loopback staged update.
		let stagedIdReads = 0;
		const approveStagedMut = await h.graft.handle(
			{
				type: 'approve-staged',
				get id() {
					stagedIdReads += 1;
					return stagedIdReads === 1 ? userWithStagedId : loopbackId;
				},
				specHash: openPagesBundle.spec.hash,
				buildHash: cleanVer.build!,
			},
			h.optionsSender(),
		);
		expect(stagedIdReads).toBe(1);
		expect(approveStagedMut).toEqual({ ok: true, value: null });
		// Loopback entry was NEVER promoted or granted persistently; only userWithStagedId was promoted.
		const loopbackAfterStaged = (h.data.customizations as Record<string, Installed>)[loopbackId]!;
		expect(loopbackAfterStaged.grant).toBeNull();
		expect(loopbackAfterStaged.title).toBe(openPagesBundle.title);
		expect(loopbackAfterStaged.staged?.title).toBe('Unverified Evil v2');

		// 8. preview: mutating 'on' false -> true cannot bypass unverified().
		let previewOnReads = 0;
		const previewMut = await h.graft.handle(
			{
				type: 'preview',
				id: unverifiedId,
				get on() {
					previewOnReads += 1;
					return previewOnReads === 1 ? false : true;
				},
			},
			h.optionsSender(),
		);
		expect(previewOnReads).toBe(1);
		expect(previewMut).toEqual({ ok: true, value: null });
		expect((h.data.previews as Record<string, unknown> | undefined)?.[unverifiedId]).toBeUndefined();

		// 9. discard-staged & rollback: mutating 'id' cannot overwrite another customization's slot.
		let discardIdReads = 0;
		await h.graft.handle(
			{
				type: 'discard-staged',
				get id() {
					discardIdReads += 1;
					return discardIdReads === 1 ? loopbackId : 'stale-tabs';
				},
			},
			h.optionsSender(),
		);
		expect(discardIdReads).toBe(1);
		expect(((h.data.customizations as Record<string, Installed>)['stale-tabs'])!.id).toBe('stale-tabs');
		expect(((h.data.customizations as Record<string, Installed>)[loopbackId])!.staged).toBeUndefined();

		let rollbackIdReads = 0;
		await h.graft.handle(
			{
				type: 'rollback',
				get id() {
					rollbackIdReads += 1;
					return rollbackIdReads === 1 ? userRbId : 'stale-tabs';
				},
			},
			h.optionsSender(),
		);
		expect(rollbackIdReads).toBe(1);
		expect(((h.data.customizations as Record<string, Installed>)['stale-tabs'])!.id).toBe('stale-tabs');
		expect(((h.data.customizations as Record<string, Installed>)['stale-tabs'])!.build).toEqual(cleanStaleBuild);
		expect(((h.data.customizations as Record<string, Installed>)['stale-tabs'])!.verification.build).toBe(cleanStaleVer.build);
		expect(((h.data.customizations as Record<string, Installed>)[userRbId])!.title).toBe('RB Prev');

		// 10. save-authoring-config: mutating config.model cannot throw raw TypeError.
		let modelReads = 0;
		const cfgRes = await h.graft.handle(
			{
				type: 'save-authoring-config',
				config: {
					get model() {
						modelReads += 1;
						return modelReads === 1 ? 'gemini-2.5-pro' : Object.create(null);
					},
				},
			},
			h.optionsSender(),
		);
		expect(modelReads).toBe(1);
		expect(cfgRes.ok).toBe(true);
		expect((h.data.authoringConfig as { model: string }).model).toBe('gemini-2.5-pro');

		// 11. graft.runTrigger: mutating options.dryRun under Safe Mode cannot bypass safeMode check.
		h.data.safeMode = true;
		let dryRunOptReads = 0;
		const dryRes = await h.graft.runTrigger('stale-tabs', 'close-stale', {
			now,
			get dryRun() {
				dryRunOptReads += 1;
				return dryRunOptReads === 1 ? true : false;
			},
		});
		expect(dryRunOptReads).toBe(1);
		expect(dryRes.how).toBe('dry-run');
		expect(dryRes.run.status).toBe('dry-run');
		expect(h.removedTabIds).toEqual([]);
		h.data.safeMode = false;

		// 12. handle() sender: mutating sender.url cannot pivot from sidepanel.html to options.html.
		let senderUrlReads = 0;
		const hostileSender = {
			id: EXT_ID,
			frameId: 0,
			get url() {
				senderUrlReads += 1;
				return senderUrlReads === 1 ? `${EXT_ORIGIN}/sidepanel.html` : `${EXT_ORIGIN}/options.html`;
			},
		} as unknown as chrome.runtime.MessageSender;
		const pivotSenderRes = await h.graft.handle({ type: 'safe-mode', on: true }, hostileSender);
		expect(senderUrlReads).toBe(1);
		expect(pivotSenderRes).toEqual({ ok: false, error: 'Refused.' });
		expect(h.data.safeMode).toBe(false);
	});

	it('returns uniform private/incognito error wording on incognito panel-render/panel-act and auto-stages verified bundle updates on Check for update without auto-compiling spec cache misses', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const b2 = structuredClone(openPagesBundle);
		(b2.builds[0]!.build.events as Record<string, { notice?: string }>).bookmark_tab!.notice = 'Saved v2';
		b2.builds[0]!.verification.build = await buildHash(b2.builds[0]!.build);
		const b2Text = JSON.stringify(b2);
		const i2 = await computeIntegrity(encode(b2Text));

		const specV1 = openPagesSpec;
		const specV2 = openPagesSpec.replace('# Open pages', '# Open pages v2');
		const specI1 = await computeIntegrity(encode(specV1));
		const specI2 = await computeIntegrity(encode(specV2));

		const h = await loadHarness({
			hostPermissions: ['https://a.example/*', 'https://b.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/guide',
					title: 'A Guide',
					pinned: false,
					active: true,
					windowId: 1,
					links: [{ kind: 'bundle', href: '/open.json', integrity: i1, title: 'Open' }],
				},
				{
					id: 2,
					url: 'https://a.example/guide',
					title: 'A Guide Private',
					pinned: false,
					active: false,
					windowId: 2,
					incognito: true,
				},
				{
					id: 3,
					url: 'https://b.example/spec',
					title: 'B Spec',
					pinned: false,
					active: false,
					windowId: 1,
					links: [{ kind: 'spec', href: '/open.md', integrity: specI1, title: 'Open spec' }],
				},
			],
			files: {
				'https://a.example/open.json': b1Text,
				'https://b.example/open.md': specV1,
			},
		});

		const idA = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/open.json', integrity: i1 }, h.panelSender());
		const v1Hash = (await h.graft.stored())[idA]!.verification.build!;
		await h.graft.handle({ type: 'approve', id: idA, specHash: openPagesBundle.spec.hash, buildHash: v1Hash }, h.optionsSender());

		// 1. M1-5: Incognito panel-render and panel-act return uniform private/incognito wording for both normal-approved and unknown IDs.
		const incogNormalId = await h.graft.handle({ type: 'panel-render', id: idA, tabId: 2 }, h.panelSender());
		expect(incogNormalId).toEqual({ ok: false, error: 'That customization is not approved in private/incognito browsing.' });
		const incogUnknownId = await h.graft.handle({ type: 'panel-render', id: 'site:https://unknown.example#missing', tabId: 2 }, h.panelSender());
		expect(incogUnknownId).toEqual({ ok: false, error: 'That customization is not approved in private/incognito browsing.' });
		const incogAct = await h.graft.handle({ type: 'panel-act', id: idA, tabId: 2, key: 'bookmark_tab' }, h.panelSender());
		expect(incogAct).toEqual({ ok: false, error: 'That customization is not approved in private/incognito browsing.' });

		// 2. M1-3 (bundle): check-site-update with omitted `stage` auto-stages verified v2 bundle directly without clobbering active grant.
		h.tabs.get(1)!.links = [{ kind: 'bundle', href: '/open.json', integrity: i2, title: 'Open' }];
		h.files.set('https://a.example/open.json', encode(b2Text));

		const autoStaged = (await h.graft.handle({ type: 'check-site-update', id: idA }, h.optionsSender())) as Reply<CheckSiteUpdateReply>;
		expect(autoStaged).toMatchObject({ ok: true, value: { status: 'staged', id: idA } });
		const storedAfterBundleUpdate = (await h.graft.stored())[idA]!;
		expect(storedAfterBundleUpdate.grant).toEqual(['tabs:read', 'tabs:write', 'bookmarks:write']);
		expect(storedAfterBundleUpdate.verification.build).toBe(v1Hash);
		expect(storedAfterBundleUpdate.staged?.offer?.integrity).toBe(i2);

		// 3. M1-3 (spec cache miss): check-site-update with omitted `stage` returns update-available (never auto-compiles or throws offer-no-model).
		const idB = 'site:https://b.example#open-pages';
		const currentStored = await h.graft.stored();
		await h.graft.store({
			...currentStored,
			[idB]: {
				id: idB,
				title: openPagesBundle.title,
				source: specV1,
				manifest: structuredClone(openPagesBundle.spec.manifest),
				specHash: openPagesBundle.spec.hash,
				build: structuredClone(openPagesBundle.builds[0]!.build),
				verification: structuredClone(openPagesBundle.builds[0]!.verification),
				grant: ['tabs:read', 'tabs:write', 'bookmarks:write'],
				approvedAt: new Date().toISOString(),
				from: 'site:https://b.example',
				origin: 'https://b.example',
				buildSource: 'compiled',
				offer: { kind: 'spec', url: 'https://b.example/open.md', integrity: specI1 },
				surfaceSnapshot: chromeSurface,
			},
		});
		h.tabs.get(3)!.links = [{ kind: 'spec', href: '/open.md', integrity: specI2, title: 'Open spec' }];
		h.files.set('https://b.example/open.md', encode(specV2));

		const specCheck = (await h.graft.handle({ type: 'check-site-update', id: idB }, h.optionsSender())) as Reply<CheckSiteUpdateReply>;
		expect(specCheck).toMatchObject({ ok: true, value: { status: 'update-available', offer: { kind: 'spec', integrity: specI2 } } });
		expect((await h.graft.stored())[idB]!.staged).toBeUndefined();
		expect(h.sessionData.compileIntents).toBeUndefined();
	});

	it('fails closed on closed explicit tabId and cross-window focus switch from incognito sender.tab while preserving positive controls and single-read sender.tab safety', async () => {
		const b1Text = JSON.stringify(openPagesBundle);
		const i1 = await computeIntegrity(encode(b1Text));
		const localWrites: Array<Record<string, unknown>> = [];
		let recordLocalWrites = false;

		const h = await loadHarness({
			hostPermissions: ['https://a.example/*', 'https://private.example/*'],
			tabs: [
				{
					id: 1,
					url: 'https://a.example/secret-normal',
					title: 'Secret Normal Tab',
					pinned: false,
					active: true,
					windowId: 1,
					incognito: false,
					links: [{ kind: 'bundle', href: '/open.json', integrity: i1, title: 'Normal Offer' }],
				},
				{
					id: 10,
					url: 'https://a.example/private',
					title: 'Private Tab',
					pinned: false,
					active: false,
					windowId: 2,
					incognito: true,
				},
				{
					id: 50,
					url: `${EXT_ORIGIN}/sidepanel.html?tab=10`,
					title: 'Graft',
					pinned: false,
					active: true,
					windowId: 2,
					incognito: true,
				},
			],
			files: {
				'https://a.example/open.json': b1Text,
			},
			onLocalSet: (items) => {
				if (recordLocalWrites) {
					localWrites.push(structuredClone(items));
				}
			},
		});

		const idA = 'site:https://a.example#open-pages';
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/open.json', integrity: i1 }, h.panelSender());
		const v1Hash = (await h.graft.stored())[idA]!.verification.build!;
		await h.graft.handle({ type: 'approve', id: idA, specHash: openPagesBundle.spec.hash, buildHash: v1Hash }, h.optionsSender());

		recordLocalWrites = true;

		const incogTabSender = (query = ''): chrome.runtime.MessageSender => ({
			id: EXT_ID,
			url: `${EXT_ORIGIN}/sidepanel.html${query}`,
			frameId: 0,
			tab: {
				id: 50,
				url: `${EXT_ORIGIN}/sidepanel.html${query}`,
				windowId: 2,
				incognito: true,
			} as chrome.tabs.Tab,
		});

		const normalTabSender = (query = ''): chrome.runtime.MessageSender => ({
			id: EXT_ID,
			url: `${EXT_ORIGIN}/sidepanel.html${query}`,
			frameId: 0,
			tab: {
				id: 60,
				url: `${EXT_ORIGIN}/sidepanel.html${query}`,
				windowId: 1,
				incognito: false,
			} as chrome.tabs.Tab,
		});

		// 1. Closed explicit tabId from incognito sender.tab (Probe 4A): must fail closed with zero normal-mode leakage.
		const beforeClose = (await h.graft.handle({ type: 'panel-mounts', tabId: 10 }, incogTabSender('?tab=10'))) as Reply<PanelMountsReply>;
		expect(beforeClose).toEqual({ ok: true, value: { activeOrigin: 'https://a.example', mounts: [] } });

		h.tabs.delete(10);

		const afterCloseMounts = (await h.graft.handle({ type: 'panel-mounts', tabId: 10 }, incogTabSender('?tab=10'))) as Reply<PanelMountsReply>;
		expect(afterCloseMounts).toEqual({ ok: true, value: { mounts: [] } });

		const afterCloseRender = await h.graft.handle({ type: 'panel-render', id: idA, tabId: 10 }, incogTabSender('?tab=10'));
		expect(afterCloseRender).toEqual({ ok: false, error: 'That customization is not approved in private/incognito browsing.' });
		expect(JSON.stringify(afterCloseRender)).not.toContain('Secret Normal Tab');

		const afterCloseAct = await h.graft.handle({ type: 'panel-act', id: idA, key: 'close', tabId: 10 }, incogTabSender('?tab=10'));
		expect(afterCloseAct).toEqual({ ok: false, error: 'That customization is not approved in private/incognito browsing.' });

		const afterCloseOffers = (await h.graft.handle({ type: 'panel-offers', tabId: 10 }, incogTabSender('?tab=10'))) as Reply<PanelOffersReply>;
		expect(afterCloseOffers).toEqual({ ok: true, value: { offers: [] } });

		// Closed explicit tabId from a normal sender (standalone tab and native sidepanel) also fails closed.
		for (const sender of [normalTabSender('?tab=999'), h.panelSender()]) {
			expect(await h.graft.handle({ type: 'panel-mounts', tabId: 999 }, sender)).toEqual({ ok: true, value: { mounts: [] } });
			expect(await h.graft.handle({ type: 'panel-render', id: idA, tabId: 999 }, sender)).toEqual({
				ok: false,
				error: 'That customization is not in the side panel.',
			});
			expect(await h.graft.handle({ type: 'panel-act', id: idA, key: 'close', tabId: 999 }, sender)).toEqual({
				ok: false,
				error: 'That customization is not in the side panel.',
			});
			expect(await h.graft.handle({ type: 'panel-offers', tabId: 999 }, sender)).toEqual({ ok: true, value: { offers: [] } });
		}

		// 2. Incognito sender.tab cross-window focus switch (Probes 4B & 4E): no tabId while normal window 1 is focused.
		const crossWindowMounts = (await h.graft.handle({ type: 'panel-mounts' }, incogTabSender())) as Reply<PanelMountsReply>;
		expect(crossWindowMounts).toEqual({ ok: true, value: { mounts: [] } });

		const crossWindowRender = await h.graft.handle({ type: 'panel-render', id: idA }, incogTabSender());
		expect(crossWindowRender).toEqual({ ok: false, error: 'That customization is not approved in private/incognito browsing.' });

		const crossWindowAct = await h.graft.handle({ type: 'panel-act', id: idA, key: 'close' }, incogTabSender());
		expect(crossWindowAct).toEqual({ ok: false, error: 'That customization is not approved in private/incognito browsing.' });

		const scriptCallsBefore = h.executeScriptCalls.length;
		const crossWindowOffers = (await h.graft.handle({ type: 'panel-offers' }, incogTabSender())) as Reply<PanelOffersReply>;
		expect(crossWindowOffers).toEqual({ ok: true, value: { offers: [] } });
		expect(h.executeScriptCalls).toHaveLength(scriptCallsBefore);

		// Incognito sender.tab explicitly targeting normal tab 1 is refused across panel-mounts, panel-render, panel-act, panel-offers, and panel-offer-add.
		expect(await h.graft.handle({ type: 'panel-mounts', tabId: 1 }, incogTabSender('?tab=1'))).toEqual({ ok: true, value: { mounts: [] } });
		expect(await h.graft.handle({ type: 'panel-render', id: idA, tabId: 1 }, incogTabSender('?tab=1'))).toEqual({
			ok: false,
			error: 'That customization is not approved in private/incognito browsing.',
		});
		expect(await h.graft.handle({ type: 'panel-offers', tabId: 1 }, incogTabSender('?tab=1'))).toEqual({ ok: true, value: { offers: [] } });

		const crossModeAdd = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/open.json', integrity: i1 },
			incogTabSender(),
		);
		expect(crossModeAdd).toEqual({ ok: false, error: 'That page is no longer open.', code: 'offer-not-found' });
		expect(h.executeScriptCalls).toHaveLength(scriptCallsBefore);
		expect(localWrites).toEqual([]);
		expect(h.sessionData.incognitoCustomizations).toBeUndefined();

		// 3. Positive controls preserved:
		//    (a) Incognito window 2 with an incognito web tab resolves window 2's incognito tab, never normal window 1.
		h.tabs.set(11, {
			id: 11,
			url: 'https://private.example/notes',
			title: 'Private Notes',
			pinned: false,
			active: false,
			windowId: 2,
			incognito: true,
		});
		const incogWithWebTab = (await h.graft.handle({ type: 'panel-mounts' }, incogTabSender())) as Reply<PanelMountsReply>;
		expect(incogWithWebTab).toEqual({ ok: true, value: { activeOrigin: 'https://private.example', mounts: [] } });
		const incogOffersWithWebTab = (await h.graft.handle({ type: 'panel-offers' }, incogTabSender())) as Reply<PanelOffersReply>;
		expect(incogOffersWithWebTab).toEqual({ ok: true, value: { tabId: 11, origin: 'https://private.example', offers: [] } });

		//    (b) Playwright-style normal sender.tab with explicit tabId pointing to an open incognito tab still resolves incognito mode.
		const playwrightIncogMounts = (await h.graft.handle({ type: 'panel-mounts', tabId: 11 }, normalTabSender('?tab=11'))) as Reply<PanelMountsReply>;
		expect(playwrightIncogMounts).toEqual({ ok: true, value: { activeOrigin: 'https://private.example', mounts: [] } });
		const playwrightIncogRender = await h.graft.handle({ type: 'panel-render', id: idA, tabId: 11 }, normalTabSender('?tab=11'));
		expect(playwrightIncogRender).toEqual({ ok: false, error: 'That customization is not approved in private/incognito browsing.' });

		//    (c) Native sidepanel (sender.tab === undefined) still resolves { active: true, lastFocusedWindow: true } in normal mode.
		const nativeMounts = (await h.graft.handle({ type: 'panel-mounts' }, h.panelSender())) as Reply<PanelMountsReply>;
		expect(nativeMounts).toMatchObject({
			ok: true,
			value: {
				activeOrigin: 'https://a.example',
				mounts: [{ id: idA, origin: 'https://a.example' }],
			},
		});
		const nativeOffers = (await h.graft.handle({ type: 'panel-offers' }, h.panelSender())) as Reply<PanelOffersReply>;
		expect(nativeOffers).toMatchObject({
			ok: true,
			value: {
				tabId: 1,
				origin: 'https://a.example',
				offers: [{ kind: 'bundle', installed: { id: idA, status: 'approved' } }],
			},
		});

		// 4. Single-read safety preserved on sender.tab.incognito and sender.tab.windowId across panel-mounts, panel-render, panel-offers, and panel-offer-add.
		h.tabs.delete(11);
		const makeMutatingIncogSender = () => {
			let incognitoReads = 0;
			let windowIdReads = 0;
			const sender = {
				id: EXT_ID,
				url: `${EXT_ORIGIN}/sidepanel.html`,
				frameId: 0,
				tab: {
					id: 50,
					url: `${EXT_ORIGIN}/sidepanel.html`,
					get incognito() {
						incognitoReads += 1;
						return incognitoReads === 1 ? true : false;
					},
					get windowId() {
						windowIdReads += 1;
						return windowIdReads === 1 ? 2 : 1;
					},
				},
			} as unknown as chrome.runtime.MessageSender;
			return { sender, reads: () => ({ incognitoReads, windowIdReads }) };
		};

		const m1 = makeMutatingIncogSender();
		expect(await h.graft.handle({ type: 'panel-mounts' }, m1.sender)).toEqual({ ok: true, value: { mounts: [] } });
		expect(m1.reads()).toEqual({ incognitoReads: 1, windowIdReads: 1 });

		const m2 = makeMutatingIncogSender();
		expect(await h.graft.handle({ type: 'panel-render', id: idA, tabId: 1 }, m2.sender)).toEqual({
			ok: false,
			error: 'That customization is not approved in private/incognito browsing.',
		});
		expect(m2.reads()).toEqual({ incognitoReads: 1, windowIdReads: 1 });

		const m3 = makeMutatingIncogSender();
		expect(await h.graft.handle({ type: 'panel-offers' }, m3.sender)).toEqual({ ok: true, value: { offers: [] } });
		expect(m3.reads()).toEqual({ incognitoReads: 1, windowIdReads: 1 });

		const m4 = makeMutatingIncogSender();
		expect(
			await h.graft.handle(
				{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/open.json', integrity: i1 },
				m4.sender,
			),
		).toEqual({ ok: false, error: 'That page is no longer open.', code: 'offer-not-found' });
		expect(m4.reads()).toEqual({ incognitoReads: 1, windowIdReads: 1 });
		expect(localWrites).toEqual([]);
	});
});
