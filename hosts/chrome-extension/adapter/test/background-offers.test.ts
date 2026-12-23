import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildHash, modelAnswers, type CustomizationBundle, type Surface } from '@swissspidy/graft-core';
import type { Listed, PanelInfo, PanelOfferAddReply, PanelOffersReply, Reply, RunRecord } from '../src/extension/messages.ts';
import type { Installed } from '../src/host/gateway.ts';
import { buildCacheKey, computeIntegrity, type RawOfferLink } from '../src/host/offers.ts';
import { chromeA2UIFormat } from '../src/host/a2ui.ts';

const chromeSurface = JSON.parse(await readFile(new URL('../surfaces/chrome.json', import.meta.url), 'utf8')) as Surface;
const taskletSurface = JSON.parse(await readFile(new URL('../surfaces/tasklet.json', import.meta.url), 'utf8')) as Surface;
const staleTabsBundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/stale-tabs.json', import.meta.url), 'utf8')) as CustomizationBundle;
const openPagesBundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/open-pages.json', import.meta.url), 'utf8')) as CustomizationBundle;
const openPagesSpec = await readFile(new URL('../../../../examples/browser/specs/open-pages.md', import.meta.url), 'utf8');

const EXT_ID = 'test-ext-offers';
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const encode = (s: string) => new TextEncoder().encode(s);

interface GraftDebugApi {
	handle(message: unknown, sender: chrome.runtime.MessageSender): Promise<Reply<unknown>>;
	stored(): Promise<Record<string, Installed>>;
	store(customizations: Record<string, Installed>): Promise<void>;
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
	lastAccessed?: number;
	links?: RawOfferLink[];
	denyScript?: boolean;
	reportedOrigin?: string;
	documentId?: string;
}

async function loadHarness(options: {
	tabs?: FakeTab[];
	files?: Record<string, string | Uint8Array>;
	hostPermissions?: string[];
	onModelCall?: (body: { messages?: Array<{ role: string; content: string }>; response_format?: { json_schema?: { name?: string } } }) => unknown;
	onFileFetch?: (url: string) => Promise<void> | void;
} = {}) {
	vi.resetModules();
	const data: Record<string, unknown> = {};
	const tabs = new Map<number, FakeTab>((options.tabs ?? []).map((t) => [t.id, { ...t }]));
	const files = new Map<string, Uint8Array>(
		Object.entries(options.files ?? {}).map(([k, v]) => [k, typeof v === 'string' ? encode(v) : v]),
	);
	const permitted = new Set(options.hostPermissions ?? ['https://a.example/*', 'https://b.example/*']);
	const fetchedUrls: string[] = [];
	const tabFetchUrls: string[] = [];
	const executeScriptCalls: Array<{ target: { tabId: number; frameIds?: number[]; documentIds?: string[] }; world?: string; args?: unknown[] }> = [];
	const removedTabIds: number[] = [];
	const createdTabs: string[] = [];

	const fakeBrowser = {
		runtime: {
			id: EXT_ID,
			getURL: (path: string) => `${EXT_ORIGIN}/${path.replace(/^\/+/, '')}`,
			sendMessage: vi.fn(async () => undefined),
			onInstalled: { addListener: vi.fn() },
			onMessage: { addListener: vi.fn() },
		},
		storage: {
			local: {
				get: vi.fn(async (key: string) => (key in data ? { [key]: structuredClone(data[key]) } : {})),
				set: vi.fn(async (items: Record<string, unknown>) => {
					for (const [k, v] of Object.entries(items)) {
						data[k] = structuredClone(v);
					}
				}),
				setAccessLevel: vi.fn(async () => {}),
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
								href: tab.url,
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
			create: vi.fn(async ({ url }: { url: string }) => {
				createdTabs.push(url);
				const created: FakeTab = { id: 900 + createdTabs.length, url, title: url, pinned: false, active: false, windowId: 1 };
				tabs.set(created.id, created);
				return created;
			}),
		},
		tabGroups: { query: vi.fn(async () => []) },
		bookmarks: { getTree: vi.fn(async () => []), search: vi.fn(async () => []), get: vi.fn(async () => []) },
		sidePanel: { setPanelBehavior: vi.fn(async () => {}), open: vi.fn(async () => {}) },
		action: { onClicked: { addListener: vi.fn() } },
	};

	const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/graft/surfaces.json')) {
			return new Response(JSON.stringify([chromeSurface, taskletSurface]), { status: 200 });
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
		tabs,
		files,
		fetchedUrls,
		tabFetchUrls,
		executeScriptCalls,
		removedTabIds,
		createdTabs,
		fakeBrowser,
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
	it('compiles a spec once with untrusted notes on both phases, caches it across origins, and keeps grants separate', async () => {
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

		// Without an API key, a cache miss fails with offer-no-model.
		const noKey = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: 'https://a.example/graft/open-pages.md', integrity },
			h.panelSender(),
		);
		expect(noKey).toMatchObject({ ok: false, code: 'offer-no-model' });

		// Configure an API key from options.html and compile for origin A.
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
				status: 'pending',
			},
		});

		// Both compiler phases received the untrusted-spec note, without naming origin A.
		expect(systemPrompts.map((p) => p.name)).toEqual(['graft_checks', 'graft_ui']);
		for (const prompt of systemPrompts) {
			expect(prompt.system).toContain('Untrusted site-offered spec:');
			expect(prompt.system).not.toContain('a.example');
		}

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

	it('does not cache site bundles, preserves grants on identical re-add, resets on build change, ignores spoofed build.mount.title, and binds preview & approve to buildHash', async () => {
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

		// Start a preview of bundle1: panel-mounts must show the spec title ("Open pages"), not spoofed build.mount.title.
		expect(await h.graft.handle({ type: 'preview', id, on: true }, h.optionsSender())).toEqual({ ok: true, value: null });
		const mounts1 = (await h.graft.handle({ type: 'panel-mounts' }, h.panelSender())) as Reply<PanelInfo[]>;
		expect(mounts1.ok && mounts1.value).toMatchObject([{ id, title: 'Open pages (preview)', origin: 'https://a.example', buildHash: item1!.buildHash }]);

		// Swap in bundle2 (same specHash, different buildHash): active preview for bundle1 is invalidated AND stale approve is refused.
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b2.json', integrity: integrity2 }, h.panelSender());
		const mountsAfterSwap = (await h.graft.handle({ type: 'panel-mounts' }, h.panelSender())) as Reply<PanelInfo[]>;
		expect(mountsAfterSwap).toEqual({ ok: true, value: [] });

		const stale = await h.graft.handle({ type: 'approve', id, specHash: item1!.specHash, buildHash: item1!.buildHash }, h.optionsSender());
		expect(stale.ok).toBe(false);
		expect((await h.graft.stored())[id]?.grant).toBeNull();

		// Approve with the current buildHash; re-adding the identical bundle keeps the grant.
		const hash2 = (await h.graft.stored())[id]!.verification.build!;
		expect(await h.graft.handle({ type: 'approve', id, specHash: item1!.specHash, buildHash: hash2 }, h.optionsSender())).toEqual({ ok: true, value: null });
		const readd = await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b2.json', integrity: integrity2 }, h.panelSender());
		expect(readd).toMatchObject({ ok: true, value: { status: 'already-approved' } });
		expect((await h.graft.stored())[id]?.grant).not.toBeNull();

		// Re-adding bundle1 (different buildHash) resets grant to null.
		const downgrade = await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: 'https://a.example/b1.json', integrity: integrity1 }, h.panelSender());
		expect(downgrade).toMatchObject({ ok: true, value: { status: 'pending' } });
		expect((await h.graft.stored())[id]?.grant).toBeNull();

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
});
