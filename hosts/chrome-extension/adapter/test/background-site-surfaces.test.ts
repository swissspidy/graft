import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBundle, extractRefs, hashSpec, hashSurface, validateSpec, type Build, type CustomizationBundle, type Surface } from '@swissspidy/graft-core';
import { PROTOCOL } from '@swissspidy/graft-a2ui';
import { browserA2UIFormat } from '../src/host/a2ui.ts';
import { verifyInContractSandbox } from '../src/host/contract-sandbox.ts';
import type { Installed } from '../src/host/gateway.ts';
import { computeIntegrity, OfferError, validateBrowserSpecForSurface, validateSiteSpec, type RawOfferLink, type StagedCompileIntent } from '../src/host/offers.ts';
import { DEFAULT_LOCKED_AREAS, privateSiteContentScriptId, siteContentScriptId, validateSiteSurface, type StoredSiteSurface } from '../src/host/site-surfaces.ts';
import { appSurface } from '../src/host/surface.ts';
import { startSiteSurfaceServer, type SiteSurfaceServer } from '../../fixtures/site-surface/server.ts';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const EXT_ID = 'ext-site-surfaces-test';
const encode = (text: string) => new TextEncoder().encode(text);

interface TabStub {
	id: number;
	url: string;
	title?: string;
	active?: boolean;
	incognito?: boolean;
	windowId?: number;
	links?: RawOfferLink[];
}

async function createBackgroundHarness(options: {
	tabs: TabStub[];
	permittedOrigins?: Set<string>;
	realFetchOrigins?: string[];
	files?: Record<string, string | Uint8Array>;
	packagedBundles?: CustomizationBundle[];
	initialLocalData?: Record<string, unknown>;
	initialSessionData?: Record<string, unknown>;
	onLocalSet?: (items: Record<string, unknown>) => void;
	onLocalGet?: (key?: string | string[] | null) => Promise<void> | void;
	onSessionSet?: (items: Record<string, unknown>) => Promise<void> | void;
	onPermissionsContains?: (req: { origins?: string[] }) => Promise<void> | void;
	onTabSendMessage?: (tabId: number, message: unknown) => Promise<void> | void;
	onFetch?: (url: string, init?: RequestInit) => Promise<Response> | undefined;
}) {
	vi.resetModules();

	const chromeSurf = JSON.parse(await readFile(`${repo}hosts/chrome-extension/adapter/surfaces/chrome.json`, 'utf8')) as Surface;
	const taskletSurf = JSON.parse(await readFile(`${repo}hosts/chrome-extension/adapter/surfaces/tasklet.json`, 'utf8')) as Surface;
	const localData: Record<string, unknown> = options.initialLocalData ? structuredClone(options.initialLocalData) : {};
	const sessionData: Record<string, unknown> = options.initialSessionData ? structuredClone(options.initialSessionData) : {};
	const managedData: Record<string, unknown> = {};
	const registeredScripts = new Map<string, chrome.scripting.RegisteredContentScript>();
	const permRemovedListeners: Array<() => void> = [];
	const storageChangedListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
	const tabUpdatedListeners: Array<(tabId: number, changeInfo: { url?: string; status?: string }, tab: TabStub) => void> = [];
	const permitted = options.permittedOrigins ?? new Set<string>(['http://127.0.0.1/*']);
	const realFetch = globalThis.fetch.bind(globalThis);
	const files = options.files ?? {};
	const tabMessages: Array<{ tabId: number; message: unknown }> = [];
	const executedScriptFiles: Array<{ tabId: number; files: string[] }> = [];

	const fakeBrowser = {
		runtime: {
			id: EXT_ID,
			getURL: (p: string) => `chrome-extension://${EXT_ID}/${p.replace(/^\//, '')}`,
			getManifest: () => ({ host_permissions: ['http://127.0.0.1/*'], optional_host_permissions: ['http://127.0.0.1/*', 'http://localhost/*', 'https://*/*'] }),
			onInstalled: { addListener: vi.fn() },
			onMessage: { addListener: vi.fn() },
			sendMessage: vi.fn(async () => undefined),
		},
		storage: {
			local: {
				get: vi.fn(async (key?: string | string[] | null) => {
					if (options.onLocalGet) {
						await options.onLocalGet(key);
					}
					if (typeof key === 'string') {
						return key in localData ? { [key]: structuredClone(localData[key]) } : {};
					}
					return structuredClone(localData);
				}),
				set: vi.fn(async (items: Record<string, unknown>) => {
					options.onLocalSet?.(items);
					for (const [k, v] of Object.entries(items)) {
						localData[k] = structuredClone(v);
					}
				}),
			},
			session: {
				get: vi.fn(async (key?: string | string[] | null) => {
					if (typeof key === 'string') {
						return key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {};
					}
					return structuredClone(sessionData);
				}),
				set: vi.fn(async (items: Record<string, unknown>) => {
					if (options.onSessionSet) {
						await options.onSessionSet(items);
					}
					for (const [k, v] of Object.entries(items)) {
						sessionData[k] = structuredClone(v);
					}
				}),
			},
			managed: {
				get: vi.fn(async (keys?: string | string[] | null) => {
					if (Array.isArray(keys)) {
						const out: Record<string, unknown> = {};
						for (const k of keys) {
							if (k in managedData) out[k] = structuredClone(managedData[k]);
						}
						return out;
					}
					if (typeof keys === 'string') {
						return keys in managedData ? { [keys]: structuredClone(managedData[keys]) } : {};
					}
					return structuredClone(managedData);
				}),
			},
			onChanged: {
				addListener: vi.fn((fn: (changes: Record<string, unknown>, area: string) => void) => storageChangedListeners.push(fn)),
			},
		},
		permissions: {
			contains: vi.fn(async (req: { origins?: string[] }) => {
				if (options.onPermissionsContains) {
					await options.onPermissionsContains(req);
				}
				return (req.origins ?? []).every((o) => permitted.has(o));
			}),
			remove: vi.fn(async (req: { origins?: string[] }) => {
				for (const o of req.origins ?? []) permitted.delete(o);
				return true;
			}),
			onRemoved: {
				addListener: vi.fn((fn: () => void) => permRemovedListeners.push(fn)),
			},
		},
		scripting: {
			executeScript: vi.fn(async (opts: { target: { tabId: number }; func?: (...args: unknown[]) => unknown; args?: unknown[]; files?: string[] }) => {
				const tab = options.tabs.find((t) => t.id === opts.target.tabId);
				if (!tab) throw new Error('No tab');
				if (opts.files) {
					executedScriptFiles.push({ tabId: opts.target.tabId, files: [...opts.files] });
					return [{ result: null }];
				}
				if (opts.func?.name === 'collectOfferLinks') {
					return [{ documentId: `doc-${tab.id}`, result: { origin: new URL(tab.url).origin, href: tab.url, links: tab.links ?? [] } }];
				}
				if (opts.func?.name === 'fetchOfferInTab') {
					const [url] = opts.args as [string];
					const entry = files[url];
					if (entry !== undefined) {
						const bytes = typeof entry === 'string' ? encode(entry) : entry;
						return [{ result: { ok: true, base64: Buffer.from(bytes).toString('base64') } }];
					}
					if ((options.realFetchOrigins ?? []).some((o) => url.startsWith(o))) {
						const res = await realFetch(url);
						const buf = new Uint8Array(await res.arrayBuffer());
						return [{ result: { ok: true, base64: Buffer.from(buf).toString('base64') } }];
					}
					return [{ result: { ok: false, code: 'offer-fetch-failed', status: 404 } }];
				}
				return [{ result: null }];
			}),
			getRegisteredContentScripts: vi.fn(async () => [...registeredScripts.values()]),
			registerContentScripts: vi.fn(async (scripts: chrome.scripting.RegisteredContentScript[]) => {
				for (const s of scripts) registeredScripts.set(s.id, structuredClone(s));
			}),
			unregisterContentScripts: vi.fn(async (filter?: { ids?: string[] }) => {
				for (const id of filter?.ids ?? [...registeredScripts.keys()]) {
					registeredScripts.delete(id);
				}
			}),
		},
		tabs: {
			get: vi.fn(async (id: number) => {
				const found = options.tabs.find((t) => t.id === id);
				if (!found) throw new Error('No tab');
				return { ...found };
			}),
			query: vi.fn(async () => options.tabs.map((t) => ({ ...t }))),
			create: vi.fn(async () => ({ id: 999 })),
			sendMessage: vi.fn(async (tabId: number, message: unknown) => {
				tabMessages.push({ tabId, message });
				if (options.onTabSendMessage) {
					await options.onTabSendMessage(tabId, message);
				}
				return undefined;
			}),
			onCreated: { addListener: vi.fn() },
			onUpdated: {
				addListener: vi.fn((fn: (tabId: number, changeInfo: { url?: string; status?: string }, tab: TabStub) => void) =>
					tabUpdatedListeners.push(fn),
				),
			},
		},
		alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => undefined), onAlarm: { addListener: vi.fn() } },
		sidePanel: { open: vi.fn(), setPanelBehavior: vi.fn() },
		action: { onClicked: { addListener: vi.fn() } },
	};

	const stubFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url === `chrome-extension://${EXT_ID}/graft/surfaces.json`) {
			return new Response(JSON.stringify([taskletSurf, chromeSurf]), { status: 200, headers: { 'content-type': 'application/json' } });
		}
		if (url === `chrome-extension://${EXT_ID}/graft/customizations.json`) {
			return new Response(JSON.stringify(options.packagedBundles ?? []), { status: 200, headers: { 'content-type': 'application/json' } });
		}
		if (options.onFetch) {
			const custom = options.onFetch(url, init);
			if (custom !== undefined) {
				return custom;
			}
		}
		if (Object.hasOwn(files, url)) {
			const body = files[url]!;
			const bytes = typeof body === 'string' ? encode(body) : body;
			return new Response(bytes as BodyInit, { status: 200, headers: { 'content-type': 'application/json' } });
		}
		if ((options.realFetchOrigins ?? []).some((o) => url.startsWith(o))) {
			return realFetch(url, init);
		}
		return new Response('Not found', { status: 404 });
	});

	vi.stubGlobal('browser', fakeBrowser);
	vi.stubGlobal('fetch', stubFetch);

	await import('../src/extension/background.ts');
	const graft = (globalThis as unknown as {
		graft: {
			whenReady: () => Promise<void>;
			syncDynamicContentScripts: () => Promise<void>;
			handle: (msg: unknown, sender: unknown) => Promise<{ ok: boolean; value?: unknown; error?: string; code?: string }>;
		};
	}).graft;
	await graft.whenReady();

	return {
		graft,
		fakeBrowser,
		localData,
		sessionData,
		managedData,
		registeredScripts,
		tabMessages,
		executedScriptFiles,
		triggerPermissionRemoved: () => {
			for (const fn of permRemovedListeners) fn();
		},
		emitManagedChanged: (changes: Record<string, unknown> = {}) => {
			for (const fn of storageChangedListeners) fn(changes, 'managed');
		},
		emitTabUpdated: (tabId: number, changeInfo: { url?: string; status?: string }, tab: TabStub) => {
			for (const fn of tabUpdatedListeners) fn(tabId, changeInfo, tab);
		},
		panelSender: (incognito = false) => ({ id: EXT_ID, url: `chrome-extension://${EXT_ID}/sidepanel.html`, frameId: 0, tab: { id: 99, incognito, windowId: 1 } }),
		optionsSender: (incognito?: boolean) => ({
			id: EXT_ID,
			url: `chrome-extension://${EXT_ID}/options.html`,
			frameId: 0,
			...(incognito !== undefined ? { tab: { id: 98, incognito, windowId: incognito ? 2 : 1 } } : {}),
		}),
		contentSender: (tabUrl: string, incognito = false) => ({ id: EXT_ID, url: tabUrl, frameId: 0, tab: { id: 1, url: tabUrl, incognito, windowId: 1 } }),
	};
}

let activeServer: SiteSurfaceServer | undefined;

afterEach(async () => {
	vi.unstubAllGlobals();
	if (activeServer) {
		await activeServer.close();
		activeServer = undefined;
	}
});

describe('background site-declared app surfaces lifecycle (ADR 0024)', () => {
	it('reports surface-insecure-origin on plain HTTP pages with <link rel="graft-surface"> and rejects hostile surfaces with zero persistence', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const wrongSri = await computeIntegrity(encode('wrong'));

		const hostileCases: Array<{ path: string; expectedCode: string }> = [
			{ path: '/graft/bad-surface/hash-mismatch.json', expectedCode: 'surface-hash-mismatch' },
			{ path: '/graft/bad-surface/unsafe-read.json', expectedCode: 'surface-unsafe-read-method' },
			{ path: '/graft/bad-surface/cross-origin-binding.json', expectedCode: 'surface-cross-origin-binding' },
			{ path: '/graft/bad-surface/forbidden-header.json', expectedCode: 'surface-forbidden-header' },
			{ path: '/graft/bad-surface/invalid-undo.json', expectedCode: 'surface-invalid-undo' },
			{ path: '/graft/bad-surface/invalid-slot.json', expectedCode: 'surface-invalid-slot' },
			{ path: '/graft/bad-surface/too-large.json', expectedCode: 'surface-too-large' },
		];

		const hostileLinks: RawOfferLink[] = [
			{ kind: 'surface', href: '/graft/surface.json', integrity: wrongSri, title: 'SRI mismatch' },
		];
		const hostileIntegrities = new Map<string, string>();
		for (const c of hostileCases) {
			const res = await fetch(`${s.origin}${c.path}`);
			const bytes = new Uint8Array(await res.arrayBuffer());
			const sri = await computeIntegrity(bytes);
			hostileIntegrities.set(c.path, sri);
			hostileLinks.push({ kind: 'surface', href: c.path, integrity: sri, title: c.expectedCode });
		}

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			tabs: [
				{
					id: 1,
					url: 'http://plain.example/',
					links: [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'Plain HTTP surface' }],
				},
				{ id: 2, url: `${s.origin}/bad-surfaces`, links: hostileLinks },
			],
		});

		// Insecure HTTP page declaring <link rel="graft-surface"> surfaces `surface-insecure-origin` refusal card.
		const plainScan = await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.panelSender());
		expect(plainScan).toMatchObject({
			ok: true,
			value: {
				offers: [{ kind: 'surface', error: { code: 'surface-insecure-origin' } }],
			},
		});

		// SRI mismatch refused before storing anything.
		const sriFail = await h.graft.handle(
			{ type: 'panel-surface-enable', tabId: 2, url: `${s.origin}/graft/surface.json`, integrity: wrongSri },
			h.panelSender(),
		);
		expect(sriFail).toMatchObject({ ok: false, code: 'surface-integrity-mismatch' });

		// Every hostile surface fails with its exact Contract 3 code and persists zero entries.
		for (const c of hostileCases) {
			const reply = await h.graft.handle(
				{ type: 'panel-surface-enable', tabId: 2, url: `${s.origin}${c.path}`, integrity: hostileIntegrities.get(c.path)! },
				h.panelSender(),
			);
			expect(reply, `case ${c.path}`).toMatchObject({ ok: false, code: c.expectedCode });
		}
		expect(h.localData.siteSurfaces).toBeUndefined();
		expect(h.registeredScripts.size).toBe(0);
	});

	it('runs IssueDesk end-to-end: enable, dynamic script, app: bundle install/approve/mount/act/undo, port isolation, and offline v1 -> v2 upgrade', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleIntegrity, title: 'Open issue triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			tabs: [tab],
		});

		// 1. Enable v1 surface -> persists and registers deterministic dynamic content script.
		const enabled = await h.graft.handle(
			{ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity },
			h.panelSender(),
		);
		expect(enabled).toMatchObject({ ok: true, value: { origin: s.origin, enabled: true, status: 'enabled' } });
		const expectedScriptId = siteContentScriptId(s.origin);
		expect(h.registeredScripts.get(expectedScriptId)).toMatchObject({
			id: expectedScriptId,
			matches: ['http://127.0.0.1/*'],
			js: ['content.js'],
			allFrames: false,
		});

		// 2. Add pre-built bundle -> stored under `app:<origin>#urgent-triage`, verified offline via ContractSandbox.
		const added = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleIntegrity },
			h.panelSender(),
		);
		const appId = `app:${s.origin}#urgent-triage`;
		expect(added).toMatchObject({ ok: true, value: { id: appId, status: 'pending' } });

		// 3. `app:` customization NEVER appears in side panel `panel-mounts`.
		const panelMounts = await h.graft.handle({ type: 'panel-mounts', tabId: 1 }, h.panelSender());
		expect((panelMounts.value as { mounts: Array<{ id: string }> }).mounts.map((m) => m.id)).not.toContain(appId);

		// 4. Approve on options page -> mounts on IssueDesk with DEFAULT_LOCKED_AREAS merged on anchor.locked.
		const listedBefore = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; namespace: string }>;
		const entry = listedBefore.find((x) => x.id === appId)!;
		expect(entry.namespace).toBe('app');
		expect(
			await h.graft.handle({ type: 'approve', id: appId, specHash: entry.specHash, buildHash: entry.buildHash }, h.optionsSender()),
		).toMatchObject({ ok: true });

		const mounts = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{
			id: string;
			slot: string;
			buildHash?: string;
			anchor: { locked?: string[] };
		}>;
		expect(mounts).toHaveLength(1);
		expect(mounts[0]!.id).toBe(appId);
		expect(mounts[0]!.slot).toBe('board.sidebar');
		expect(mounts[0]!.buildHash).toBe(entry.buildHash);
		expect(mounts[0]!.anchor.locked).toEqual(expect.arrayContaining(['.payment-form', ...DEFAULT_LOCKED_AREAS]));

		// Different port on 127.0.0.1 does NOT receive IssueDesk's customization (port-exact routing!).
		const otherPortMounts = (await h.graft.handle({ type: 'mounts' }, h.contentSender('http://127.0.0.1:4490/boards/core'))).value as unknown[];
		expect(otherPortMounts).toEqual([]);

		// 5a. Landing route `/` (empty slot props -> `{ board: undefined, status: 'open' }`) renders real issue rows + Close button with zero error notices.
		const renderedRoot = await h.graft.handle({ type: 'render', id: appId }, h.contentSender(`${s.origin}/`));
		expect(renderedRoot.ok).toBe(true);
		const rootViewJson = JSON.stringify(renderedRoot.value);
		expect(rootViewJson).toContain('Fix auth redirect loop');
		expect(rootViewJson).toContain('"label":"Close"');
		expect(rootViewJson).not.toContain('"tone":"error"');

		// 5b. Render & close an issue (`act`), verify activity log and `undo` reopens it.
		const rendered = await h.graft.handle({ type: 'render', id: appId }, h.contentSender(`${s.origin}/boards/core`));
		expect(rendered.ok).toBe(true);
		const viewJson = JSON.stringify(rendered.value);
		expect(viewJson).toContain('Fix auth redirect loop');
		// Projection stripped `internal_secret`.
		expect(viewJson).not.toContain('must-be-stripped-by-projection');

		// Find action key for closing iss-1 from rendered view (`ViewButton` has `{ label, key }`).
		const findCloseKey = (node: unknown): string | undefined => {
			if (!node || typeof node !== 'object') return undefined;
			if (Array.isArray(node)) {
				for (const item of node) {
					const k = findCloseKey(item);
					if (k) return k;
				}
				return undefined;
			}
			const rec = node as Record<string, unknown>;
			if (rec.label === 'Close' && typeof rec.key === 'string') return rec.key;
			for (const val of Object.values(rec)) {
				const k = findCloseKey(val);
				if (k) return k;
			}
			return undefined;
		};
		const closeKey = findCloseKey((rendered.value as { view: unknown }).view);
		expect(closeKey).toBeTruthy();

		const acted = await h.graft.handle(
			{ type: 'act', id: appId, key: closeKey!, userActivated: true },
			h.contentSender(`${s.origin}/boards/core`),
		);
		expect(acted.ok).toBe(true);
		expect(s.issues().find((i) => i.id === 'iss-1')?.status).toBe('closed');

		const actReply = (await h.graft.handle({ type: 'activity' }, h.optionsSender())).value as {
			activity: Array<{ id: string; capability: string; canUndo: boolean }>;
		};
		const closeActivity = actReply.activity.find((a) => a.capability === 'issues.close')!;
		expect(closeActivity.canUndo).toBe(true);
		expect(await h.graft.handle({ type: 'undo', entry: closeActivity.id }, h.optionsSender())).toMatchObject({ ok: true });
		expect(s.issues().find((i) => i.id === 'iss-1')?.status).toBe('open');

		// 6. Switch IssueDesk to v2 -> check-site-update migrates offline via ContractSandbox -> approve-staged promotes atomically!
		s.setVersion(2);
		tab.links = [
			{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' },
			{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleIntegrity, title: 'Open issue triage' },
		];

		const checkRes = await h.graft.handle({ type: 'check-site-update', id: appId }, h.optionsSender());
		expect(checkRes).toMatchObject({ ok: true, value: { status: 'staged' } });

		// `surfaces` handler includes pendingUpdate.surface so options.html rebuild/recompile can locate v2 before promotion.
		const surfacesWithPending = (await h.graft.handle({ type: 'surfaces' }, h.optionsSender())).value as Surface[];
		expect(surfacesWithPending.map((sf) => sf.hash)).toEqual(expect.arrayContaining([s.surfaceV1.hash, s.surfaceV2.hash]));

		const listedStaged = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{
			id: string;
			staged?: { specHash: string; buildHash: string; reason: string };
		}>;
		const staged = listedStaged.find((x) => x.id === appId)!.staged!;
		expect(staged.reason).toBe('surface-upgrade');

		const approveStaged = await h.graft.handle(
			{ type: 'approve-staged', id: appId, specHash: staged.specHash, buildHash: staged.buildHash },
			h.optionsSender(),
		);
		expect(approveStaged).toMatchObject({ ok: true });

		// Now mounts targets v2's `board.panel`!
		const v2Mounts = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ slot: string }>;
		expect(v2Mounts).toHaveLength(1);
		expect(v2Mounts[0]!.slot).toBe('board.panel');

		// 7. Revoking host permission immediately tears down already-open tabs and stops mounts/render/act + syncs UI state!
		h.tabMessages.length = 0;
		await h.fakeBrowser.permissions.remove({ origins: ['http://127.0.0.1/*'] });
		h.triggerPermissionRemoved();
		await vi.waitFor(() => {
			expect(h.registeredScripts.size).toBe(0);
			expect(h.tabMessages).toEqual(
				expect.arrayContaining([expect.objectContaining({ tabId: 1, message: { type: 'graft-mounts-changed' } })]),
			);
		});
		// Already-open tabs immediately get [] mounts and refused render/act (never falling through to Tasklet).
		expect((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value).toEqual([]);
		expect((await h.graft.handle({ type: 'render', id: appId }, h.contentSender(`${s.origin}/boards/core`))).ok).toBe(false);
		expect((await h.graft.handle({ type: 'act', id: appId, key: closeKey!, userActivated: true }, h.contentSender(`${s.origin}/boards/core`))).ok).toBe(false);
		// Side panel scan reports `disabled` instead of `enabled`, and re-enabling returns `pending-permission`.
		const revokedScan = (await h.graft.handle({ type: 'panel-offers', tabId: 1 }, h.panelSender())).value as {
			offers: Array<{ kind: string; surfaceStatus?: string }>;
		};
		expect(revokedScan.offers.find((o) => o.kind === 'surface')?.surfaceStatus).toBe('disabled');
		const reenableWithoutPerm = await h.graft.handle(
			{ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV2Integrity },
			h.panelSender(),
		);
		expect(reenableWithoutPerm).toMatchObject({
			ok: true,
			value: { enabled: false, needsHostPermission: true, status: 'pending-permission' },
		});
	});

	it('stages app customization migration on side-panel Update surface, promotes atomically, and resets integrity on rollback', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleIntegrity, title: 'Open issue triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			tabs: [tab],
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleIntegrity },
			h.panelSender(),
		);
		const appId = `app:${s.origin}#urgent-triage`;
		const list1 = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		const item1 = list1.find((x) => x.id === appId)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: item1.specHash, buildHash: item1.buildHash }, h.optionsSender());

		// Switch IssueDesk to v2 and click side-panel "Update surface" (`panel-surface-enable`).
		s.setVersion(2);
		tab.links = [
			{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' },
			{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleIntegrity, title: 'Open issue triage' },
		];
		const panelUpdate = await h.graft.handle(
			{ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV2Integrity },
			h.panelSender(),
		);
		expect(panelUpdate).toMatchObject({ ok: true, value: { status: 'update-staged', hostVersion: '2.0' } });

		// Migration is immediately staged with reason `surface-upgrade` on `options.html` list!
		const list2 = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{
			id: string;
			staged?: { specHash: string; buildHash: string; reason: string };
		}>;
		const staged = list2.find((x) => x.id === appId)?.staged;
		expect(staged).toBeDefined();
		expect(staged!.reason).toBe('surface-upgrade');

		// Approving the staged update atomically promotes both customization and surface to v2.
		expect(
			await h.graft.handle({ type: 'approve-staged', id: appId, specHash: staged!.specHash, buildHash: staged!.buildHash }, h.optionsSender()),
		).toMatchObject({ ok: true });
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ slot: string }>)[0]!.slot).toBe('board.panel');

		// Rolling back restores v1 and clears stale v2 integrity so a follow-up update check detects v2 again.
		expect(await h.graft.handle({ type: 'rollback', id: appId }, h.optionsSender())).toMatchObject({ ok: true });
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ slot: string }>)[0]!.slot).toBe('board.sidebar');
		const recheck = await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		expect(recheck).toMatchObject({ ok: true, value: { status: 'updated', hostVersion: '2.0' } });
	});

	it('blocks apply-site-surface-update and unregisters dynamic scripts under managed policy disableSiteOffers', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' }],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			tabs: [tab],
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		expect(h.registeredScripts.size).toBe(1);

		// Detect v2 update while policy allows it.
		s.setVersion(2);
		tab.links = [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' }];
		expect(await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender())).toMatchObject({
			ok: true,
			value: { status: 'updated', hostVersion: '2.0' },
		});

		// Enable managed enterprise policy `disableSiteOffers: true`.
		// The managed-storage listener automatically reconciles dynamic scripts AND notifies tabs (Finding 4).
		h.tabMessages.length = 0;
		h.managedData.disableSiteOffers = true;
		h.emitManagedChanged({ disableSiteOffers: { newValue: true } });
		await vi.waitFor(() => {
			expect(h.registeredScripts.size).toBe(0);
			expect(h.tabMessages).toEqual(
				expect.arrayContaining([expect.objectContaining({ tabId: 1, message: { type: 'graft-mounts-changed' } })]),
			);
		});

		h.tabMessages.length = 0;
		const blocked = await h.graft.handle({ type: 'apply-site-surface-update', origin: s.origin }, h.optionsSender());
		expect(blocked).toMatchObject({ ok: false, code: 'offer-policy-disabled' });
		expect(h.tabMessages).toEqual([]);
	});

	it('isolates multi-tenant basePath (/app1 vs /app2 and /app10) for mounts, landing render, offer addition, and update discovery', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const permitted = new Set(['http://127.0.0.1/*']);
		const tabs: TabStub[] = [
			{
				id: 1,
				url: `${s.origin}/app1/boards/core`,
				links: [
					{ kind: 'surface', href: '/app1/graft/surface.json', integrity: s.app1SurfaceIntegrity, title: 'App 1 surface' },
					{ kind: 'bundle', href: '/app1/graft/urgent-triage.bundle.json', integrity: s.app1BundleIntegrity, title: 'App 1 triage' },
				],
			},
			{
				id: 2,
				url: `${s.origin}/app2/boards/core`,
				links: [
					{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'Root surface from app2' },
					{ kind: 'bundle', href: '/app1/graft/urgent-triage.bundle.json', integrity: s.app1BundleIntegrity, title: 'Cross-tenant offer' },
				],
			},
		];
		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: permitted,
			tabs,
		});

		expect(
			await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/app1/graft/surface.json`, integrity: s.app1SurfaceIntegrity }, h.panelSender()),
		).toMatchObject({ ok: true, value: { enabled: true } });

		// Sibling `/app2/` CANNOT offer a `host: browser` bundle targeting `/app1`'s basePath surface!
		const crossBasePathAdd = await h.graft.handle(
			{ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: `${s.origin}/app1/graft/urgent-triage.bundle.json`, integrity: s.app1BundleIntegrity },
			h.panelSender(),
		);
		expect(crossBasePathAdd).toMatchObject({ ok: false, code: 'offer-invalid-spec' });

		// Valid `/app1` offer succeeds and renders cleanly on `/app1` landing page too!
		expect(
			await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/app1/graft/urgent-triage.bundle.json`, integrity: s.app1BundleIntegrity }, h.panelSender()),
		).toMatchObject({ ok: true });

		const appId = `app:${s.origin}#urgent-triage`;
		const list = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		const item = list.find((x) => x.id === appId)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: item.specHash, buildHash: item.buildHash }, h.optionsSender());

		// Dynamic content script matches strictly `/app1` and `/app1/*`.
		expect(h.registeredScripts.get(siteContentScriptId(s.origin))?.matches).toEqual(['http://127.0.0.1/app1', 'http://127.0.0.1/app1/*']);

		// Mounts and renders cleanly on `/app1` landing page (empty slot props) AND `/app1/boards/core`, NEVER on `/app2` or `/app10`!
		const app1RootRender = await h.graft.handle({ type: 'render', id: appId }, h.contentSender(`${s.origin}/app1`));
		expect(app1RootRender.ok).toBe(true);
		const app1RootJson = JSON.stringify(app1RootRender.value);
		expect(app1RootJson).toContain('Fix auth redirect loop');
		expect(app1RootJson).toContain('"label":"Close"');
		expect(app1RootJson).not.toContain('"tone":"error"');

		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/app1/boards/core`))).value as unknown[]).length).toBe(1);
		expect((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/app2/boards/core`))).value).toEqual([]);
		expect((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/app10/boards/core`))).value).toEqual([]);

		// `discoverUpdatedSiteSurface` ignores sibling `/app2` tab's different surface link and returns `up-to-date` even without host permission when matching `/app1` tab confirms identical url/integrity.
		permitted.delete('http://127.0.0.1/*');
		const updateCheck = await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		expect(updateCheck).toMatchObject({ ok: true, value: { status: 'up-to-date' } });
		permitted.add('http://127.0.0.1/*');

		// Same-origin SPA pushState: Chromium may leave `sender.url` on `/app1/about` while `sender.tab.url` updates to `/app1/boards/core`.
		const spaSender = {
			id: EXT_ID,
			url: `${s.origin}/app1/about`,
			frameId: 0,
			tab: { id: 1, url: `${s.origin}/app1/boards/core`, incognito: false, windowId: 1 },
		};
		expect(((await h.graft.handle({ type: 'mounts' }, spaSender)).value as unknown[]).length).toBe(1);
	});

	it('keeps private (incognito) surface history strictly in storage.session across enable, update, approve, and rollback (Finding 5)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			incognito: true,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			tabs: [tab],
		});

		const assertNoPrivateInLocalHistory = () => {
			const localHistory = (h.localData.surfaceHistory ?? {}) as Record<string, Surface>;
			expect(Object.keys(localHistory)).not.toContain(s.surfaceV1.hash);
			expect(Object.keys(localHistory)).not.toContain(s.surfaceV2.hash);
			expect(JSON.stringify(h.localData)).not.toContain(s.origin);
		};

		// 1. Enable v1 in incognito, add and approve bundle -> zero private traces in storage.local.
		expect(
			await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender(true)),
		).toMatchObject({ ok: true, value: { status: 'enabled' } });
		assertNoPrivateInLocalHistory();
		expect(Object.keys((h.sessionData.incognitoSurfaceHistory ?? {}) as Record<string, Surface>)).toContain(s.surfaceV1.hash);

		const appId = `app:${s.origin}#urgent-triage`;
		expect(
			await h.graft.handle(
				{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity },
				h.panelSender(true),
			),
		).toMatchObject({ ok: true });
		const listed1 = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; incognito?: boolean }>;
		const item1 = listed1.find((x) => x.id === appId && x.incognito)!;
		expect(
			await h.graft.handle({ type: 'approve', id: appId, specHash: item1.specHash, buildHash: item1.buildHash, incognito: true }, h.optionsSender()),
		).toMatchObject({ ok: true });
		assertNoPrivateInLocalHistory();

		// 2. Discover v2 update in incognito, approve staged v2, then roll back to v1 -> storage.local remains completely clean!
		s.setVersion(2);
		tab.links = [
			{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' },
			{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV2Integrity, title: 'Open issue triage' },
		];
		expect(await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin, incognito: true }, h.optionsSender())).toMatchObject({
			ok: true,
			value: { status: 'updated', hostVersion: '2.0' },
		});
		assertNoPrivateInLocalHistory();
		expect(Object.keys((h.sessionData.incognitoSurfaceHistory ?? {}) as Record<string, Surface>)).toEqual(
			expect.arrayContaining([s.surfaceV1.hash, s.surfaceV2.hash]),
		);

		const listed2 = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{
			id: string;
			incognito?: boolean;
			staged?: { specHash: string; buildHash: string };
		}>;
		const staged = listed2.find((x) => x.id === appId && x.incognito)!.staged!;
		expect(
			await h.graft.handle({ type: 'approve-staged', id: appId, specHash: staged.specHash, buildHash: staged.buildHash, incognito: true }, h.optionsSender()),
		).toMatchObject({ ok: true });
		assertNoPrivateInLocalHistory();

		expect(await h.graft.handle({ type: 'rollback', id: appId, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });
		assertNoPrivateInLocalHistory();
	});

	it('coordinates shared-surface promotion and rollback across two approved customizations on the same origin without breaking either (Finding 6)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;

		// Build a second distinct v1 customization (`urgent-triage-2`) for the same IssueDesk origin.
		const spec2Source = `---
graft: 1
id: urgent-triage-2
host: browser
mount:
  slot: board.sidebar
  title: Secondary triage
permissions:
  - issues:read
  - issues:write
audience:
  - viewer
  - maintainer
---

# Secondary triage

Second customization on IssueDesk.

## Acceptance criteria

- Lists open issues {#open-2}
`;
		const spec2 = validateSpec(spec2Source, { surface: s.surfaceV1 }).spec!;
		const spec2Hash = await hashSpec(spec2Source);
		const build2: Build = {
			graft: 1,
			spec: { id: spec2.manifest.id, hash: spec2Hash },
			surface: { host: 'browser', hostVersion: '1.0', hash: s.surfaceV1.hash! },
			mount: { slot: 'board.sidebar', title: 'Secondary triage' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: { close_issue: { call: 'issues.close', input: { id: { $context: 'id' } }, then: ['remove-row:open'] } },
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{
						id: 'table',
						component: 'Table',
						rows: { '@path': '/open/issues' },
						empty: 'No issues.',
						fields: [{ id: 'title', label: 'Issue', primary: true }],
						rowActions: [
							{
								id: 'close',
								label: 'Close2',
								variant: 'primary',
								visible: { '@call': 'can', args: { scope: 'issues:write' } },
								action: { event: { name: 'close_issue', context: { id: { '@path': 'id' } } } },
							},
						],
					},
				],
			},
			checks: [
				{
					criterion: 'open-2',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'iss-1', board: 'core', title: 'Fix auth redirect loop', priority: 'high', status: 'open', assignee: 'alice' }],
					},
					view_as: 'alice',
					expect: [{ rows: ['Fix auth redirect loop'] }],
				},
			],
			refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		build2.refs = extractRefs(build2, s.surfaceV1, browserA2UIFormat);
		const [ver2] = await verifyInContractSandbox([{ build: build2, spec: spec2, surface: s.surfaceV1 }]);
		expect(ver2?.passed).toBe(true);
		const bundle2Json = JSON.stringify(await createBundle(spec2Source, spec2, [{ build: build2, verification: ver2! }]));
		const bundle2Url = `${s.origin}/graft/triage-2.bundle.json`;
		const bundle2Sri = await computeIntegrity(encode(bundle2Json));

		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
				{ kind: 'bundle', href: '/graft/triage-2.bundle.json', integrity: bundle2Sri, title: 'Secondary triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			files: { [bundle2Url]: bundle2Json },
			tabs: [tab],
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundle2Url, integrity: bundle2Sri }, h.panelSender());

		const c1 = `app:${s.origin}#urgent-triage`;
		const c2 = `app:${s.origin}#urgent-triage-2`;
		const initialList = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		for (const cid of [c1, c2]) {
			const row = initialList.find((x) => x.id === cid)!;
			expect(
				await h.graft.handle({ type: 'approve', id: cid, specHash: row.specHash, buildHash: row.buildHash }, h.optionsSender()),
			).toMatchObject({ ok: true });
		}

		// Discover v2 update -> stages v2 migrations for BOTH c1 and c2.
		s.setVersion(2);
		tab.links = [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' }];
		const upd = await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		expect(upd).toMatchObject({ ok: true, value: { status: 'updated', stagedIds: expect.arrayContaining([c1, c2]) } });

		// 1. Approve ONLY c1 -> c1 runs on v2 (`board.panel`) AND c2 CONTINUES to run on v1 (`board.sidebar`)!
		const stagedList = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{
			id: string;
			staged?: { specHash: string; buildHash: string };
		}>;
		const s1 = stagedList.find((x) => x.id === c1)!.staged!;
		const s2 = stagedList.find((x) => x.id === c2)!.staged!;
		expect(
			await h.graft.handle({ type: 'approve-staged', id: c1, specHash: s1.specHash, buildHash: s1.buildHash }, h.optionsSender()),
		).toMatchObject({ ok: true });

		const mixedMounts = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ id: string; slot: string }>;
		expect(mixedMounts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: c1, slot: 'board.panel' }),
				expect.objectContaining({ id: c2, slot: 'board.sidebar' }),
			]),
		);
		// Both render cleanly during mixed-version review!
		expect((await h.graft.handle({ type: 'render', id: c1 }, h.contentSender(`${s.origin}/boards/core`))).ok).toBe(true);
		expect((await h.graft.handle({ type: 'render', id: c2 }, h.contentSender(`${s.origin}/boards/core`))).ok).toBe(true);
		// Shared site surface keeps pendingUpdate until c2 is also migrated!
		const sitesDuringMixed = (await h.graft.handle({ type: 'site-surfaces' }, h.optionsSender())).value as Array<{
			origin: string;
			hostVersion: string;
			pendingUpdate?: { hostVersion: string; blockingCustomizations?: number };
		}>;
		expect(sitesDuringMixed[0]?.hostVersion).toBe('1.0');
		expect(sitesDuringMixed[0]?.pendingUpdate?.blockingCustomizations).toBe(1);

		// 2. Approve c2 -> now BOTH are on v2 and siteSurfaces[origin] promotes to v2 cleanly!
		expect(
			await h.graft.handle({ type: 'approve-staged', id: c2, specHash: s2.specHash, buildHash: s2.buildHash }, h.optionsSender()),
		).toMatchObject({ ok: true });
		const bothV2 = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ id: string; slot: string }>;
		expect(bothV2).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: c1, slot: 'board.panel' }),
				expect.objectContaining({ id: c2, slot: 'board.panel' }),
			]),
		);
		const sitesPromoted = (await h.graft.handle({ type: 'site-surfaces' }, h.optionsSender())).value as Array<{
			hostVersion: string;
			pendingUpdate?: unknown;
		}>;
		expect(sitesPromoted[0]?.hostVersion).toBe('2.0');
		expect(sitesPromoted[0]?.pendingUpdate).toBeUndefined();

		// 3. Roll back ONLY c1 -> c1 returns to v1 (`board.sidebar`) while c2 CONTINUES working on v2 (`board.panel`)!
		expect(await h.graft.handle({ type: 'rollback', id: c1 }, h.optionsSender())).toMatchObject({ ok: true });
		const reverseMixed = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ id: string; slot: string }>;
		expect(reverseMixed).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: c1, slot: 'board.sidebar' }),
				expect.objectContaining({ id: c2, slot: 'board.panel' }),
			]),
		);
		expect((await h.graft.handle({ type: 'render', id: c1 }, h.contentSender(`${s.origin}/boards/core`))).ok).toBe(true);
		expect((await h.graft.handle({ type: 'render', id: c2 }, h.contentSender(`${s.origin}/boards/core`))).ok).toBe(true);

		// 4. Roll back c2 -> both return to v1 and siteSurfaces[origin] rolls back to v1!
		expect(await h.graft.handle({ type: 'rollback', id: c2 }, h.optionsSender())).toMatchObject({ ok: true });
		const bothV1 = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ id: string; slot: string }>;
		expect(bothV1).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: c1, slot: 'board.sidebar' }),
				expect.objectContaining({ id: c2, slot: 'board.sidebar' }),
			]),
		);
	});

	it('commits customization and site surface atomically in one storage transaction for both approveStaged and rollback (Finding 7)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
			],
		};

		let failNextCombinedCommit = false;
		const combinedCommitKeys: string[][] = [];
		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			tabs: [tab],
			onLocalSet: (items) => {
				if ('customizations' in items && 'siteSurfaces' in items) {
					combinedCommitKeys.push(Object.keys(items).sort());
					if (failNextCombinedCommit) {
						failNextCombinedCommit = false;
						throw new Error('Simulated storage write failure');
					}
				}
			},
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		const appId = `app:${s.origin}#urgent-triage`;
		const list1 = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		const item1 = list1.find((x) => x.id === appId)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: item1.specHash, buildHash: item1.buildHash }, h.optionsSender());

		s.setVersion(2);
		tab.links = [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' }];
		await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		const staged = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; staged?: { specHash: string; buildHash: string } }>).find(
			(x) => x.id === appId,
		)!.staged!;

		// 1. Fail the single atomic write during approve-staged -> NEITHER customization NOR siteSurfaces mutates!
		failNextCombinedCommit = true;
		const failedApprove = await h.graft.handle(
			{ type: 'approve-staged', id: appId, specHash: staged.specHash, buildHash: staged.buildHash },
			h.optionsSender(),
		);
		expect(failedApprove.ok).toBe(false);
		const mountsAfterFailedApprove = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ slot: string }>;
		expect(mountsAfterFailedApprove).toHaveLength(1);
		expect(mountsAfterFailedApprove[0]!.slot).toBe('board.sidebar');
		expect(((h.localData.siteSurfaces as Record<string, { surface: Surface }>)[s.origin]!).surface.hash).toBe(s.surfaceV1.hash);

		// 2. Retry approve-staged -> succeeds atomically in ONE storage.local.set call!
		expect(
			await h.graft.handle({ type: 'approve-staged', id: appId, specHash: staged.specHash, buildHash: staged.buildHash }, h.optionsSender()),
		).toMatchObject({ ok: true });
		expect(combinedCommitKeys.length).toBeGreaterThanOrEqual(2);
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ slot: string }>)[0]!.slot).toBe('board.panel');

		// 3. Fail the single atomic write during rollback -> NEITHER customization NOR siteSurfaces mutates!
		failNextCombinedCommit = true;
		const failedRollback = await h.graft.handle({ type: 'rollback', id: appId }, h.optionsSender());
		expect(failedRollback.ok).toBe(false);
		const mountsAfterFailedRollback = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ slot: string }>;
		expect(mountsAfterFailedRollback).toHaveLength(1);
		expect(mountsAfterFailedRollback[0]!.slot).toBe('board.panel');
		expect(((h.localData.siteSurfaces as Record<string, { surface: Surface }>)[s.origin]!).surface.hash).toBe(s.surfaceV2.hash);
	});

	it('rejects direct apply-site-surface-update while affected customizations await migration approval, and allows it once none depend on the previous surface (Finding 9)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			tabs: [tab],
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		const appId = `app:${s.origin}#urgent-triage`;
		const item = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>).find((x) => x.id === appId)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: item.specHash, buildHash: item.buildHash }, h.optionsSender());

		s.setVersion(2);
		tab.links = [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' }];
		await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());

		// Direct apply MUST be rejected while v1 customization still awaits migration approval!
		const rejected = await h.graft.handle({ type: 'apply-site-surface-update', origin: s.origin, expectedHash: s.surfaceV2.hash }, h.optionsSender());
		expect(rejected.ok).toBe(false);
		expect(rejected.error).toMatch(/migration approval/i);
		// Approved v1 customization remains mounted and active!
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ slot: string }>)[0]!.slot).toBe('board.sidebar');

		// Once the dependent customization is removed, direct apply succeeds!
		expect(await h.graft.handle({ type: 'remove', id: appId }, h.optionsSender())).toMatchObject({ ok: true });
		const applied = await h.graft.handle({ type: 'apply-site-surface-update', origin: s.origin, expectedHash: s.surfaceV2.hash }, h.optionsSender());
		expect(applied).toMatchObject({ ok: true, value: { hostVersion: '2.0', hash: s.surfaceV2.hash } });
	});

	it('notifies all origin tabs when a surface update narrows basePath (Finding 3), does not report failed update checks as up-to-date (Finding 8), injects on SPA basePath entry (Finding 18), and supports fresh v2 installs (Finding 23)', async () => {
		activeServer = await startSiteSurfaceServer({ version: 2 });
		const s = activeServer;

		// Finding 23: Fresh install on IssueDesk v2 succeeds directly with board.panel + issues.resolve!
		const v2Tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleIntegrity, title: 'Open issue triage' },
				{ kind: 'spec', href: '/graft/urgent-triage.md', integrity: s.specIntegrity, title: 'Open issue triage spec' },
			],
		};
		const outsideTab: TabStub = {
			id: 2,
			url: `${s.origin}/other-page`,
			links: [],
		};
		const app1Tab: TabStub = {
			id: 3,
			url: `${s.origin}/app1/boards/core`,
			links: [{ kind: 'surface', href: '/app1/graft/surface.json', integrity: s.app1SurfaceIntegrity, title: 'App 1 surface' }],
		};

		let failPageFetch = false;
		let rejectSendMessageOnTab = -1;
		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			tabs: [v2Tab, outsideTab, app1Tab],
			onFetch: (url) => {
				if (failPageFetch && (url === `${s.origin}/boards/core` || url === `${s.origin}/`)) {
					return Promise.resolve(new Response('Server Error', { status: 500 }));
				}
				return undefined;
			},
			onTabSendMessage: async (tabId) => {
				if (tabId === rejectSendMessageOnTab) {
					throw new Error('Could not establish connection. Receiving end does not exist.');
				}
			},
		});

		expect(
			await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV2Integrity }, h.panelSender()),
		).toMatchObject({ ok: true, value: { status: 'enabled', hostVersion: '2.0' } });
		expect(
			await h.graft.handle(
				{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleIntegrity },
				h.panelSender(),
			),
		).toMatchObject({ ok: true, value: { id: `app:${s.origin}#urgent-triage`, status: 'pending' } });
		// Spec link on v2 also validates cleanly (stages compile intent instead of failing unknown slot)!
		h.localData.authoringConfig = { provider: 'gemini', model: 'gemini-2.5-pro', apiKey: 'test-key' };
		expect(
			await h.graft.handle(
				{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: `${s.origin}/graft/urgent-triage.md`, integrity: s.specIntegrity },
				h.panelSender(),
			),
		).toMatchObject({ ok: true, value: { status: 'needs-compile' } });

		// Remove customization so we can test direct apply narrowing basePath -> `/app1` (Finding 3).
		await h.graft.handle({ type: 'remove', id: `app:${s.origin}#urgent-triage` }, h.optionsSender());

		// Finding 8: With no matching open tab returning surface links and fetch returning HTTP 500, check-site-surface-update returns `needs-visit` (NOT `up-to-date`)!
		v2Tab.links = [];
		app1Tab.links = [];
		failPageFetch = true;
		const failedCheck = await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		expect(failedCheck).toMatchObject({ ok: true, value: { status: 'needs-visit' } });
		failPageFetch = false;

		// Finding 3: Promote a surface update narrowing basePath to `/app1` -> notifies ALL origin tabs (including tab 2 outside `/app1`)!
		app1Tab.links = [{ kind: 'surface', href: '/app1/graft/surface.json', integrity: s.app1SurfaceIntegrity, title: 'App 1 surface' }];
		expect(await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender())).toMatchObject({
			ok: true,
			value: { status: 'updated' },
		});
		h.tabMessages.length = 0;
		h.executedScriptFiles.length = 0;
		rejectSendMessageOnTab = 2; // Even if tab 2 has no receiver, tab 2 gets notified (NOT injected), and tab 1/2/3 all get mount-change notifications!
		const appliedNarrow = await h.graft.handle({ type: 'apply-site-surface-update', origin: s.origin }, h.optionsSender());
		expect(appliedNarrow).toMatchObject({ ok: true, value: { basePath: '/app1' } });
		expect(h.tabMessages.map((m) => m.tabId)).toEqual(expect.arrayContaining([1, 2, 3]));
		// Tab 2 (outside `/app1`) MUST NOT have `content.js` injected!
		expect(h.executedScriptFiles.some((e) => e.tabId === 2)).toBe(false);

		// Finding 18: When SPA navigation enters `/app1` on a tab that originally loaded outside `/app1` (no receiver for graft-route-change), inject `content.js` ONLY inside `/app1`!
		h.executedScriptFiles.length = 0;
		rejectSendMessageOnTab = 2;
		outsideTab.url = `${s.origin}/app2/boards/core`;
		h.emitTabUpdated(2, { url: outsideTab.url }, outsideTab);
		await new Promise((r) => setTimeout(r, 30));
		expect(h.executedScriptFiles).toEqual([]);

		outsideTab.url = `${s.origin}/app1/boards/core`;
		h.emitTabUpdated(2, { url: outsideTab.url }, outsideTab);
		await vi.waitFor(() => {
			expect(h.executedScriptFiles).toEqual([{ tabId: 2, files: ['content.js'] }]);
		});
	});

	it('discards stale IssueDesk async board fetches if the user navigates to /about before the fetch resolves (Finding 22)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const scriptText = await (await fetch(`${s.origin}/static/app.js`)).text();

		type FakeEl = {
			tag: string;
			className: string;
			dataset: Record<string, string>;
			attrs: Record<string, string>;
			textContent: string;
			children: FakeEl[];
			innerHTML: string;
			setAttribute(k: string, v: string): void;
			getAttribute(k: string): string | null;
			append(...nodes: FakeEl[]): void;
			replaceChildren(...nodes: FakeEl[]): void;
			closest(sel: string): FakeEl | null;
		};
		const makeEl = (tag: string, attrs: Record<string, string> = {}): FakeEl => {
			const el: FakeEl = {
				tag,
				className: '',
				dataset: {},
				attrs: { ...attrs },
				textContent: '',
				children: [],
				get innerHTML() {
					return '';
				},
				set innerHTML(_v: string) {
					el.children = [];
					el.textContent = '';
				},
				setAttribute(k, v) {
					el.attrs[k] = v;
				},
				getAttribute(k) {
					return Object.hasOwn(el.attrs, k) ? el.attrs[k]! : null;
				},
				append(...nodes) {
					el.children.push(...nodes);
				},
				replaceChildren(...nodes) {
					el.children = [...nodes];
				},
				closest(sel) {
					return sel === 'a[data-spa]' && el.tag === 'a' && el.attrs['data-spa'] ? el : null;
				},
			};
			return el;
		};
		const flattenText = (node: FakeEl): string => [node.textContent, ...node.children.map(flattenText)].filter(Boolean).join(' ');

		const root = makeEl('div');
		const aboutLink = makeEl('a', { href: '/about', 'data-spa': '1' });
		const locationStub = { pathname: '/boards/core' };
		let clickHandler: ((event: { target: FakeEl; preventDefault: () => void }) => void) | undefined;
		let resolveIssuesFetch!: (res: Response) => void;

		runInNewContext(scriptText, {
			location: locationStub,
			history: {
				pushState(_state: unknown, _title: string, url: string) {
					locationStub.pathname = url;
				},
			},
			window: { addEventListener: () => {} },
			document: {
				getElementById: (id: string) => (id === 'app-root' ? root : null),
				createElement: (tag: string) => makeEl(tag),
				addEventListener: (type: string, fn: (event: { target: FakeEl; preventDefault: () => void }) => void) => {
					if (type === 'click') clickHandler = fn;
				},
			},
			fetch: () =>
				new Promise<Response>((resolve) => {
					resolveIssuesFetch = resolve;
				}),
			encodeURIComponent,
		});

		expect(clickHandler).toBeTypeOf('function');
		expect(resolveIssuesFetch).toBeTypeOf('function');

		// User clicks About while the /api/issues fetch is still pending.
		clickHandler!({ target: aboutLink, preventDefault: () => {} });
		expect(locationStub.pathname).toBe('/about');
		expect(flattenText(root)).toContain('About IssueDesk');

		// Now the stale /api/issues response finishes -> MUST NOT overwrite About!
		resolveIssuesFetch(
			new Response(JSON.stringify({ issues: [{ id: 'iss-1', title: 'Stale issue', priority: 'high', status: 'open' }] }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			}),
		);
		await new Promise((r) => setTimeout(r, 20));
		expect(locationStub.pathname).toBe('/about');
		expect(flattenText(root)).toContain('About IssueDesk');
		expect(flattenText(root)).not.toContain('Core platform board');
	});

	it('does not widen SPA basePath injection from an unapproved pendingUpdate and re-verifies live tab URL before injecting (Defect A)', async () => {
		activeServer = await startSiteSurfaceServer({ version: 1 });
		const s = activeServer;

		// Tenant `/app1` serves an unapproved v2 surface under `/app1/graft/surface-v2.json` whose JSON omits `basePath` (widening `/app1` -> `/`).
		const wideV2 = structuredClone(s.surfaceV2);
		delete wideV2.hash;
		const wideV2Json = JSON.stringify(wideV2);
		const wideV2Url = `${s.origin}/app1/graft/surface-v2.json`;
		const wideV2Sri = await computeIntegrity(encode(wideV2Json));

		const app1Tab: TabStub = {
			id: 1,
			url: `${s.origin}/app1/boards/core`,
			links: [{ kind: 'surface', href: '/app1/graft/surface.json', integrity: s.app1SurfaceIntegrity, title: 'App 1 surface' }],
		};
		const otherTab: TabStub = {
			id: 2,
			url: `${s.origin}/login`,
			links: [],
		};

		let rejectSendMessageOnTab = 2;
		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			files: { [wideV2Url]: wideV2Json },
			tabs: [app1Tab, otherTab],
			onTabSendMessage: async (tabId) => {
				if (tabId === rejectSendMessageOnTab) {
					throw new Error('Could not establish connection. Receiving end does not exist.');
				}
			},
		});

		// Enable `/app1`-scoped surface on the origin.
		expect(
			await h.graft.handle(
				{ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/app1/graft/surface.json`, integrity: s.app1SurfaceIntegrity },
				h.panelSender(),
			),
		).toMatchObject({ ok: true, value: { status: 'enabled' } });

		// Discover an UNAPPROVED pendingUpdate whose surface drops `basePath` (widening `/app1` -> `/`).
		app1Tab.links = [{ kind: 'surface', href: '/app1/graft/surface-v2.json', integrity: wideV2Sri, title: 'IssueDesk wide v2' }];
		expect(await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender())).toMatchObject({
			ok: true,
			value: { status: 'updated' },
		});

		// 1. SPA navigation to `/other-tenant/secret` (outside active `/app1`, covered only by unapproved pendingUpdate) MUST NOT inject `content.js`.
		h.executedScriptFiles.length = 0;
		otherTab.url = `${s.origin}/other-tenant/secret`;
		h.emitTabUpdated(2, { url: otherTab.url }, otherTab);
		await new Promise((r) => setTimeout(r, 40));
		expect(h.executedScriptFiles).toEqual([]);

		// 2. TOCTOU re-check: if the tab navigates away (outside basePath, cross-origin, or closes) before `tabs.get` resolves, MUST NOT inject.
		const origTabsGet = h.fakeBrowser.tabs.get;
		for (const simulated of [
			async () => ({ ...otherTab, url: `${s.origin}/other-tenant/secret` }),
			async () => ({ ...otherTab, url: 'https://evil.example/app1/boards/core' }),
			async () => {
				throw new Error('Tab closed');
			},
		]) {
			h.executedScriptFiles.length = 0;
			h.fakeBrowser.tabs.get = vi.fn(simulated) as unknown as typeof origTabsGet;
			otherTab.url = `${s.origin}/app1/boards/core`;
			h.emitTabUpdated(2, { url: otherTab.url }, otherTab);
			await new Promise((r) => setTimeout(r, 40));
			expect(h.executedScriptFiles).toEqual([]);
		}

		// 3. When the live tab remains within active `/app1`, injection succeeds cleanly.
		h.fakeBrowser.tabs.get = origTabsGet;
		h.executedScriptFiles.length = 0;
		otherTab.url = `${s.origin}/app1/boards/core`;
		h.emitTabUpdated(2, { url: otherTab.url }, otherTab);
		await vi.waitFor(() => {
			expect(h.executedScriptFiles).toEqual([{ tabId: 2, files: ['content.js'] }]);
		});
		rejectSendMessageOnTab = -1;
	});

	it('keeps checkSiteUpdate atomic and mixed-version safe without bogus self-migration on an already-v2 customization (Defect B)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;

		const spec2Source = `---
graft: 1
id: urgent-triage-2
host: browser
mount:
  slot: board.sidebar
  title: Secondary triage
permissions:
  - issues:read
  - issues:write
audience:
  - viewer
  - maintainer
---

# Secondary triage

Second customization on IssueDesk.

## Acceptance criteria

- Lists open issues {#open-2}
`;
		const spec2 = validateSpec(spec2Source, { surface: s.surfaceV1 }).spec!;
		const spec2Hash = await hashSpec(spec2Source);
		const build2: Build = {
			graft: 1,
			spec: { id: spec2.manifest.id, hash: spec2Hash },
			surface: { host: 'browser', hostVersion: '1.0', hash: s.surfaceV1.hash! },
			mount: { slot: 'board.sidebar', title: 'Secondary triage' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: { close_issue: { call: 'issues.close', input: { id: { $context: 'id' } }, then: ['remove-row:open'] } },
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{
						id: 'table',
						component: 'Table',
						rows: { '@path': '/open/issues' },
						empty: 'No issues.',
						fields: [{ id: 'title', label: 'Issue', primary: true }],
						rowActions: [
							{
								id: 'close',
								label: 'Close2',
								variant: 'primary',
								visible: { '@call': 'can', args: { scope: 'issues:write' } },
								action: { event: { name: 'close_issue', context: { id: { '@path': 'id' } } } },
							},
						],
					},
				],
			},
			checks: [
				{
					criterion: 'open-2',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'iss-1', board: 'core', title: 'Fix auth redirect loop', priority: 'high', status: 'open', assignee: 'alice' }],
					},
					view_as: 'alice',
					expect: [{ rows: ['Fix auth redirect loop'] }],
				},
			],
			refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		build2.refs = extractRefs(build2, s.surfaceV1, browserA2UIFormat);
		const [ver2] = await verifyInContractSandbox([{ build: build2, spec: spec2, surface: s.surfaceV1 }]);
		expect(ver2?.passed).toBe(true);
		const bundle2Json = JSON.stringify(await createBundle(spec2Source, spec2, [{ build: build2, verification: ver2! }]));
		const bundle2Url = `${s.origin}/graft/triage-2.bundle.json`;
		const bundle2Sri = await computeIntegrity(encode(bundle2Json));

		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
				{ kind: 'bundle', href: '/graft/triage-2.bundle.json', integrity: bundle2Sri, title: 'Secondary triage' },
			],
		};

		let recordWrites = false;
		const recordedWriteKeys: string[][] = [];
		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			files: { [bundle2Url]: bundle2Json },
			tabs: [tab],
			onLocalSet: (items) => {
				if (recordWrites) {
					recordedWriteKeys.push(Object.keys(items).sort());
				}
			},
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundle2Url, integrity: bundle2Sri }, h.panelSender());

		const c1 = `app:${s.origin}#urgent-triage`;
		const c2 = `app:${s.origin}#urgent-triage-2`;
		const initialList = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		for (const cid of [c1, c2]) {
			const row = initialList.find((x) => x.id === cid)!;
			await h.graft.handle({ type: 'approve', id: cid, specHash: row.specHash, buildHash: row.buildHash }, h.optionsSender());
		}

		// Discover v2 and approve ONLY c1 -> mixed-version state (c1 on v2, c2 on v1, siteSurfaces[origin] stays v1 with pendingUpdate v2).
		s.setVersion(2);
		tab.links = [
			{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' },
			{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV2Integrity, title: 'Open issue triage v2' },
		];
		await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		const s1 = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; staged?: { specHash: string; buildHash: string } }>).find(
			(x) => x.id === c1,
		)!.staged!;
		await h.graft.handle({ type: 'approve-staged', id: c1, specHash: s1.specHash, buildHash: s1.buildHash }, h.optionsSender());

		// Run check-site-update on already-v2 c1:
		// 1. Must commit siteSurfaces + surfaceHistory atomically in ONE storage.local.set call (no split surfaceHistory write).
		// 2. Must NOT stage a bogus surface-upgrade self-migration onto c1.
		// 3. Must validate the v2 bundle offer link against v2 (not v1!).
		recordWrites = true;
		const res = await h.graft.handle({ type: 'check-site-update', id: c1 }, h.optionsSender());
		recordWrites = false;
		expect(res.ok).toBe(true);
		expect(recordedWriteKeys.some((keys) => keys.includes('siteSurfaces') && keys.includes('surfaceHistory'))).toBe(true);
		expect(recordedWriteKeys.some((keys) => keys.length === 1 && keys[0] === 'surfaceHistory')).toBe(false);

		// c1's staged record (if any) must be offer-update (never a bogus surface-upgrade self-migration),
		// and removing c2 must allow apply-site-surface-update to succeed cleanly!
		const c1Row = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; staged?: { reason?: string } }>).find(
			(x) => x.id === c1,
		)!;
		expect(c1Row.staged?.reason).not.toBe('surface-upgrade');
		expect(await h.graft.handle({ type: 'remove', id: c2 }, h.optionsSender())).toMatchObject({ ok: true });
		expect(
			await h.graft.handle({ type: 'apply-site-surface-update', origin: s.origin, expectedHash: s.surfaceV2.hash }, h.optionsSender()),
		).toMatchObject({ ok: true, value: { hostVersion: '2.0', hash: s.surfaceV2.hash } });
	});

	it('stages approved app: upgrades across surface hash changes (Arch Major 1) while preserving direct apply for unapproved and same-surface format upgrades (Defect C)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;

		const spec2Source = `---
graft: 1
id: urgent-triage-2
host: browser
mount:
  slot: board.sidebar
  title: Secondary triage
permissions:
  - issues:read
  - issues:write
audience:
  - viewer
  - maintainer
---

# Secondary triage

Second customization on IssueDesk.

## Acceptance criteria

- Lists open issues {#open-2}
`;
		const spec2 = validateSpec(spec2Source, { surface: s.surfaceV1 }).spec!;
		const spec2Hash = await hashSpec(spec2Source);
		const build2: Build = {
			graft: 1,
			spec: { id: spec2.manifest.id, hash: spec2Hash },
			surface: { host: 'browser', hostVersion: '1.0', hash: s.surfaceV1.hash! },
			mount: { slot: 'board.sidebar', title: 'Secondary triage' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: { close_issue: { call: 'issues.close', input: { id: { $context: 'id' } }, then: ['remove-row:open'] } },
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{
						id: 'table',
						component: 'Table',
						rows: { '@path': '/open/issues' },
						empty: 'No issues.',
						fields: [{ id: 'title', label: 'Issue', primary: true }],
						rowActions: [
							{
								id: 'close',
								label: 'Close2',
								variant: 'primary',
								visible: { '@call': 'can', args: { scope: 'issues:write' } },
								action: { event: { name: 'close_issue', context: { id: { '@path': 'id' } } } },
							},
						],
					},
				],
			},
			checks: [
				{
					criterion: 'open-2',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'iss-1', board: 'core', title: 'Fix auth redirect loop', priority: 'high', status: 'open', assignee: 'alice' }],
					},
					view_as: 'alice',
					expect: [{ rows: ['Fix auth redirect loop'] }],
				},
			],
			refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		build2.refs = extractRefs(build2, s.surfaceV1, browserA2UIFormat);
		const [ver2] = await verifyInContractSandbox([{ build: build2, spec: spec2, surface: s.surfaceV1 }]);
		expect(ver2?.passed).toBe(true);
		const bundle2Json = JSON.stringify(await createBundle(spec2Source, spec2, [{ build: build2, verification: ver2! }]));
		const bundle2Url = `${s.origin}/graft/triage-2.bundle.json`;
		const bundle2Sri = await computeIntegrity(encode(bundle2Json));

		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
				{ kind: 'bundle', href: '/graft/triage-2.bundle.json', integrity: bundle2Sri, title: 'Secondary triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			files: { [bundle2Url]: bundle2Json },
			tabs: [tab],
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundle2Url, integrity: bundle2Sri }, h.panelSender());

		const c1 = `app:${s.origin}#urgent-triage`;
		const c2 = `app:${s.origin}#urgent-triage-2`;
		const initialList = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		// Approve ONLY c1; keep c2 unapproved to verify BOTH branches.
		const c1Row = initialList.find((x) => x.id === c1)!;
		await h.graft.handle({ type: 'approve', id: c1, specHash: c1Row.specHash, buildHash: c1Row.buildHash }, h.optionsSender());

		// Discover v2 -> stages `surface-upgrade` on both c1 (approved) and c2 (unapproved).
		s.setVersion(2);
		tab.links = [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' }];
		await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());

		// 1. Arch Major 1: Approved `app:` customization upgrading across a surface hash change MUST stage
		// for explicit separate approval, leaving the running v1 build & grant untouched.
		const upgApproved = await h.graft.handle({ type: 'upgrade-customization', id: c1 }, h.optionsSender());
		expect(upgApproved).toMatchObject({ ok: true, value: { outcome: 'migrated', grantPreserved: false, staged: true } });

		const c1StoredAfterUpgrade = (h.localData.customizations as Record<string, Installed>)[c1]!;
		expect(c1StoredAfterUpgrade.build.surface.hash).toBe(s.surfaceV1.hash);
		expect(c1StoredAfterUpgrade.staged?.reason).toBe('surface-upgrade');
		expect(c1StoredAfterUpgrade.staged?.build.surface.hash).toBe(s.surfaceV2.hash);
		// Running mount stays on v1 until the user explicitly approves the staged contract upgrade.
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ slot: string }>)[0]!.slot).toBe('board.sidebar');
		// Direct apply-site-surface-update stays blocked while c1 awaits separate approval.
		expect((await h.graft.handle({ type: 'apply-site-surface-update', origin: s.origin, expectedHash: s.surfaceV2.hash }, h.optionsSender())).ok).toBe(false);

		// 2. Unapproved `app:` customization upgrading v1 -> v2 direct-applies AND strips its superseded staged `surface-upgrade`.
		const upgUnapproved = await h.graft.handle({ type: 'upgrade-customization', id: c2 }, h.optionsSender());
		expect(upgUnapproved).toMatchObject({ ok: true, value: { outcome: 'migrated', grantPreserved: false } });
		expect((upgUnapproved.value as { staged?: boolean }).staged).toBeUndefined();
		const listAfterUnapproved = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; staged?: unknown }>;
		expect(listAfterUnapproved.find((x) => x.id === c2)?.staged).toBeUndefined();
		expect((h.localData.customizations as Record<string, Installed>)[c2]!.build.surface.hash).toBe(s.surfaceV2.hash);

		// 3. Explicit separate approval of c1's staged v2 upgrade activates v2 and promotes siteSurfaces[origin] cleanly.
		const stagedC1 = c1StoredAfterUpgrade.staged!;
		expect(
			await h.graft.handle({ type: 'approve-staged', id: c1, specHash: stagedC1.specHash, buildHash: stagedC1.verification.build! }, h.optionsSender()),
		).toMatchObject({ ok: true });
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ slot: string }>)[0]!.slot).toBe('board.panel');
		const sitesPromoted = (await h.graft.handle({ type: 'site-surfaces' }, h.optionsSender())).value as Array<{ hostVersion: string; pendingUpdate?: unknown }>;
		expect(sitesPromoted[0]?.hostVersion).toBe('2.0');
		expect(sitesPromoted[0]?.pendingUpdate).toBeUndefined();

		// 4. Same-surface format upgrade on an approved compiled `app:` customization STILL direct-applies and preserves its grant!
		const currentC1 = (h.localData.customizations as Record<string, Installed>)[c1]!;
		const freshV2Build = structuredClone(currentC1.build);
		const freshV2Ver = structuredClone(currentC1.verification);
		const freshBundle = await createBundle(
			currentC1.source,
			validateSpec(currentC1.source).spec!,
			[{ build: freshV2Build, verification: freshV2Ver }],
		);
		// Simulate an outdated a2ui/v0.9 compiled build on the SAME v2 surface hash.
		currentC1.buildSource = 'compiled';
		(currentC1.build.ui as { protocol: string }).protocol = 'a2ui/v0.9';
		const sameSurfaceUpg = await h.graft.handle({ type: 'upgrade-customization', id: c1, bundle: freshBundle }, h.optionsSender());
		expect(sameSurfaceUpg).toMatchObject({ ok: true, value: { outcome: 'regenerated', grantPreserved: true } });
		expect((sameSurfaceUpg.value as { staged?: boolean }).staged).toBeUndefined();
		expect(((h.localData.customizations as Record<string, Installed>)[c1]!.build.ui as { protocol: string }).protocol).toBe(PROTOCOL);
	});

	it('returns an accurate blocking message from check-site-surface-update when deterministic migration fails and customizations still depend on the old surface (Defect D)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;

		// Build a breaking v2 surface without migrations so deterministic migration of v1 `board.sidebar` fails.
		const breakingV2 = structuredClone(s.surfaceV2);
		delete breakingV2.hash;
		delete breakingV2.migrations;
		const breakingV2Json = JSON.stringify(breakingV2);
		const breakingV2Url = `${s.origin}/graft/surface-breaking.json`;
		const breakingV2Sri = await computeIntegrity(encode(breakingV2Json));

		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			files: { [breakingV2Url]: breakingV2Json },
			tabs: [tab],
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		const appId = `app:${s.origin}#urgent-triage`;
		const item = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>).find(
			(x) => x.id === appId,
		)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: item.specHash, buildHash: item.buildHash }, h.optionsSender());

		// Point the tab at the breaking v2 surface -> stagedIds is empty, but 1 customization still blocks direct apply.
		tab.links = [{ kind: 'surface', href: '/graft/surface-breaking.json', integrity: breakingV2Sri, title: 'IssueDesk breaking v2' }];
		const check = await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		expect(check).toMatchObject({ ok: true, value: { status: 'updated', stagedIds: [] } });
		const message = (check.value as { message: string }).message;
		expect(message).toMatch(/depend on the previous surface/i);
		expect(message).toMatch(/regenerate, approve, or remove/i);
		expect(message).not.toMatch(/Click Apply update to activate it/i);
	});

	it('normalizes declared slot and scope renames during app: rebuild-site-customization and verifySubmittedSiteBundle while rejecting invalid slots (Outside-Diff Major 1)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
			],
		};

		// Also construct a v2 surface that renames BOTH `board.sidebar -> board.panel` AND `issues:write -> tickets:write`
		// AND adds a second extension slot `board.footer` so we can prove wrong-slot builds are still rejected!
		const renamedV2Raw = structuredClone(s.surfaceV2);
		delete renamedV2Raw.hash;
		const boardPanelSlot = renamedV2Raw.slots['board.panel']!;
		renamedV2Raw.slots['board.footer'] = { ...boardPanelSlot, title: 'Board footer' };
		const renamedModel = renamedV2Raw.model as { anchors: Record<string, unknown> };
		renamedModel.anchors['board.footer'] = structuredClone(renamedModel.anchors['board.panel']);
		renamedV2Raw.scopes['tickets:write'] = renamedV2Raw.scopes['issues:write']!;
		delete renamedV2Raw.scopes['issues:write'];
		renamedV2Raw.capabilities['issues.resolve']!.scopes = ['tickets:write'];
		renamedV2Raw.capabilities['issues.reopen']!.scopes = ['tickets:write'];
		renamedV2Raw.migrations = [
			...(renamedV2Raw.migrations ?? []),
			{ op: 'rename', kind: 'scope', from: 'issues:write', to: 'tickets:write' },
		];
		const renamedV2Hash = await hashSurface(renamedV2Raw);
		const renamedV2: Surface = { ...renamedV2Raw, hash: renamedV2Hash };
		const renamedV2Json = JSON.stringify(renamedV2Raw);
		const renamedV2Url = `${s.origin}/graft/surface-v2-renamed.json`;
		const renamedV2Sri = await computeIntegrity(encode(renamedV2Json));

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			files: { [renamedV2Url]: renamedV2Json },
			tabs: [tab],
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		const appId = `app:${s.origin}#urgent-triage`;
		const row = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>).find((x) => x.id === appId)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: row.specHash, buildHash: row.buildHash }, h.optionsSender());

		// Discover v2 with slot + scope rename migrations.
		tab.links = [{ kind: 'surface', href: '/graft/surface-v2-renamed.json', integrity: renamedV2Sri, title: 'IssueDesk v2 renamed' }];
		expect(await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender())).toMatchObject({
			ok: true,
			value: { status: 'updated' },
		});

		const storedV1 = (h.localData.customizations as Record<string, Installed>)[appId]!;
		const v1Source = storedV1.source;
		expect(v1Source).toContain('slot: board.sidebar');
		expect(v1Source).toContain('issues:write');
		const originalSpec = validateSpec(v1Source).spec!;

		// Construct a compiled v2 bundle preserving original v1 `source` & `specHash` while targeting migrated `board.panel` + `tickets:write`.
		const migratedBuild: Build = {
			graft: 1,
			spec: { id: originalSpec.manifest.id, hash: storedV1.specHash },
			surface: { host: 'browser', hostVersion: renamedV2.hostVersion, hash: renamedV2Hash },
			mount: { slot: 'board.panel', title: 'Open issue triage' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: { close_issue: { call: 'issues.resolve', input: { id: { $context: 'id' } }, then: ['remove-row:open'] } },
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{
						id: 'table',
						component: 'Table',
						rows: { '@path': '/open/issues' },
						empty: 'No open issues.',
						fields: [
							{ id: 'title', label: 'Issue', primary: true },
							{ id: 'priority', label: 'Priority' },
						],
						rowActions: [
							{
								id: 'close',
								label: 'Close',
								variant: 'primary',
								visible: { '@call': 'can', args: { scope: 'tickets:write' } },
								action: { event: { name: 'close_issue', context: { id: { '@path': 'id' } } } },
							},
						],
					},
				],
			},
			checks: structuredClone(storedV1.build.checks),
			refs: { slot: 'board.panel', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		migratedBuild.refs = extractRefs(migratedBuild, renamedV2, browserA2UIFormat);
		const targetSpec = {
			...originalSpec,
			manifest: {
				...originalSpec.manifest,
				mount: { ...originalSpec.manifest.mount, slot: 'board.panel' },
				permissions: ['issues:read', 'tickets:write'],
			},
		};
		const [migratedVer] = await verifyInContractSandbox([{ build: migratedBuild, spec: targetSpec, surface: renamedV2 }]);
		expect(migratedVer?.passed).toBe(true);
		const rebuiltBundle = await createBundle(v1Source, originalSpec, [{ build: migratedBuild, verification: migratedVer! }]);

		// 1. Wrong-slot build (`board.footer` instead of migrated `board.panel`) MUST still be rejected!
		const wrongSlotBuild = structuredClone(migratedBuild);
		wrongSlotBuild.mount = { slot: 'board.footer', title: 'Open issue triage' };
		wrongSlotBuild.refs = extractRefs(wrongSlotBuild, renamedV2, browserA2UIFormat);
		const wrongSlotBundle = await createBundle(v1Source, originalSpec, [{ build: wrongSlotBuild, verification: migratedVer! }]);
		expect(
			await h.graft.handle({ type: 'rebuild-site-customization', id: appId, bundle: wrongSlotBundle }, h.optionsSender()),
		).toMatchObject({ ok: false, code: 'offer-invalid-bundle' });

		// 2. Valid migrated rebuild succeeds, stages `local-rebuild`, preserves original source/specHash, and populates migrated manifest!
		const rebuilt = await h.graft.handle({ type: 'rebuild-site-customization', id: appId, bundle: rebuiltBundle }, h.optionsSender());
		expect(rebuilt).toMatchObject({ ok: true, value: { id: appId, status: 'staged' } });
		const afterRebuild = (h.localData.customizations as Record<string, Installed>)[appId]!;
		expect(afterRebuild.staged?.reason).toBe('local-rebuild');
		expect(afterRebuild.staged?.source).toBe(v1Source);
		expect(afterRebuild.staged?.specHash).toBe(storedV1.specHash);
		expect(afterRebuild.staged?.manifest.mount.slot).toBe('board.panel');
		expect(afterRebuild.staged?.manifest.permissions).toEqual(['issues:read', 'tickets:write']);

		// 3. Cached rebuild (`useCache: true`) also succeeds for the migrated v1-source -> v2-surface build!
		expect(
			await h.graft.handle({ type: 'rebuild-site-customization', id: appId, useCache: true }, h.optionsSender()),
		).toMatchObject({ ok: true, value: { id: appId, status: 'staged' } });

		// 4. Approving the staged local rebuild promotes it onto v2 `board.panel`!
		const stagedRebuild = afterRebuild.staged!;
		expect(
			await h.graft.handle(
				{ type: 'approve-staged', id: appId, specHash: stagedRebuild.specHash, buildHash: stagedRebuild.verification.build! },
				h.optionsSender(),
			),
		).toMatchObject({ ok: true });
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ slot: string }>)[0]!.slot).toBe('board.panel');

		// 5. Revoking (making it unapproved) and rebuilding directly updates `manifest` to migrated slot & scopes too!
		expect(await h.graft.handle({ type: 'revoke', id: appId }, h.optionsSender())).toMatchObject({ ok: true });
		expect(
			await h.graft.handle({ type: 'rebuild-site-customization', id: appId, bundle: rebuiltBundle }, h.optionsSender()),
		).toMatchObject({ ok: true, value: { id: appId, status: 'updated' } });
		const afterDirectRebuild = (h.localData.customizations as Record<string, Installed>)[appId]!;
		expect(afterDirectRebuild.manifest.mount.slot).toBe('board.panel');
		expect(afterDirectRebuild.manifest.permissions).toEqual(['issues:read', 'tickets:write']);
		expect(afterDirectRebuild.specHash).toBe(storedV1.specHash);

		// 6. Genuinely unknown/unmigrated slot in stored source STILL fails with `offer-invalid-spec`!
		const brokenSource = v1Source.replace('slot: board.sidebar', 'slot: board.unknown_slot');
		const brokenHash = await hashSpec(brokenSource);
		const custMap = h.localData.customizations as Record<string, Installed>;
		custMap[appId]!.source = brokenSource;
		custMap[appId]!.specHash = brokenHash;
		expect(
			await h.graft.handle({ type: 'rebuild-site-customization', id: appId, bundle: rebuiltBundle }, h.optionsSender()),
		).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
	});

	it('routes private-window slot and capability drift records strictly to storage.session without touching storage.local (Outside-Diff Major 2)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const privateUrl = `${s.origin}/boards/core?secret=private-token-999`;
		const normalUrl = `${s.origin}/boards/core?normal=1`;
		const tabs: TabStub[] = [
			{
				id: 1,
				url: privateUrl,
				incognito: true,
				links: [
					{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
					{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
				],
			},
			{
				id: 2,
				url: normalUrl,
				incognito: false,
				links: [
					{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
					{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
				],
			},
		];

		let driftIssuesResponse = false;
		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			tabs,
			onFetch: (url) => {
				if (driftIssuesResponse && url.startsWith(`${s.origin}/api/issues`)) {
					return Promise.resolve(new Response(JSON.stringify({ wrong_field: 'drifted' }), { status: 200, headers: { 'content-type': 'application/json' } }));
				}
				return undefined;
			},
		});

		const appId = `app:${s.origin}#urgent-triage`;
		// Enable and approve in incognito first.
		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender(true));
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender(true));
		const incRow = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; incognito?: boolean }>).find(
			(x) => x.id === appId && x.incognito,
		)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: incRow.specHash, buildHash: incRow.buildHash, incognito: true }, h.optionsSender());

		// 1. Private-window anchor/slot drift -> stored ONLY in storage.session (`incognitoDrift`), NEVER in storage.local (`drift`)!
		expect(
			await h.graft.handle({ type: 'anchor', slot: 'board.sidebar', status: 'moved', reason: 'landmark fallback' }, h.contentSender(privateUrl, true)),
		).toMatchObject({ ok: true });
		expect(h.localData.drift).toBeUndefined();
		expect(JSON.stringify(h.localData)).not.toContain('private-token-999');
		expect(h.sessionData.incognitoDrift).toEqual([
			expect.objectContaining({ kind: 'slot', symbol: 'board.sidebar', url: privateUrl, details: ['moved', 'landmark fallback'] }),
		]);

		// 2. Private-window capability drift -> stored ONLY in storage.session (`incognitoDrift`), NEVER in storage.local!
		driftIssuesResponse = true;
		await h.graft.handle({ type: 'render', id: appId }, h.contentSender(privateUrl, true));
		await vi.waitFor(() => {
			const incDrift = (h.sessionData.incognitoDrift as Array<{ kind: string; symbol: string; url: string }>) ?? [];
			expect(incDrift.some((d) => d.kind === 'capability' && d.symbol === 'issues.list' && d.url === privateUrl)).toBe(true);
		});
		expect(h.localData.drift).toBeUndefined();
		expect(JSON.stringify(h.localData)).not.toContain('private-token-999');

		// 3. Normal-window slot & capability drift still persist in storage.local (`drift`) cleanly!
		driftIssuesResponse = false;
		await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender(false));
		await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender(false));
		const normRow = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; incognito?: boolean }>).find(
			(x) => x.id === appId && !x.incognito,
		)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: normRow.specHash, buildHash: normRow.buildHash, incognito: false }, h.optionsSender());

		expect(
			await h.graft.handle({ type: 'anchor', slot: 'board.sidebar', status: 'broken', reason: 'selector missing' }, h.contentSender(normalUrl, false)),
		).toMatchObject({ ok: true });
		driftIssuesResponse = true;
		await h.graft.handle({ type: 'render', id: appId }, h.contentSender(normalUrl, false));
		await vi.waitFor(() => {
			const normDrift = (h.localData.drift as Array<{ kind: string; symbol: string; url: string }>) ?? [];
			expect(normDrift.some((d) => d.kind === 'slot' && d.symbol === 'board.sidebar' && d.url === normalUrl)).toBe(true);
			expect(normDrift.some((d) => d.kind === 'capability' && d.symbol === 'issues.list' && d.url === normalUrl)).toBe(true);
		});
		expect(JSON.stringify(h.localData)).not.toContain('private-token-999');
	});

	it('retains surfaces still required by installed customizations past 24-entry history churn and falls back to canonically validated surfaceSnapshot (#5072177033)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;

		const spec2Source = `---
graft: 1
id: urgent-triage-2
host: browser
mount:
  slot: board.sidebar
  title: Secondary triage
permissions:
  - issues:read
  - issues:write
audience:
  - viewer
  - maintainer
---

# Secondary triage

Second customization on IssueDesk.

## Acceptance criteria

- Lists open issues {#open-2}
`;
		const spec2 = validateSpec(spec2Source, { surface: s.surfaceV1 }).spec!;
		const spec2Hash = await hashSpec(spec2Source);
		const build2: Build = {
			graft: 1,
			spec: { id: spec2.manifest.id, hash: spec2Hash },
			surface: { host: 'browser', hostVersion: '1.0', hash: s.surfaceV1.hash! },
			mount: { slot: 'board.sidebar', title: 'Secondary triage' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: { close_issue: { call: 'issues.close', input: { id: { $context: 'id' } }, then: ['remove-row:open'] } },
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{
						id: 'table',
						component: 'Table',
						rows: { '@path': '/open/issues' },
						empty: 'No issues.',
						fields: [{ id: 'title', label: 'Issue', primary: true }],
						rowActions: [
							{
								id: 'close',
								label: 'Close2',
								variant: 'primary',
								visible: { '@call': 'can', args: { scope: 'issues:write' } },
								action: { event: { name: 'close_issue', context: { id: { '@path': 'id' } } } },
							},
						],
					},
				],
			},
			checks: [
				{
					criterion: 'open-2',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'iss-1', board: 'core', title: 'Fix auth redirect loop', priority: 'high', status: 'open', assignee: 'alice' }],
					},
					view_as: 'alice',
					expect: [{ rows: ['Fix auth redirect loop'] }],
				},
			],
			refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		build2.refs = extractRefs(build2, s.surfaceV1, browserA2UIFormat);
		const [ver2] = await verifyInContractSandbox([{ build: build2, spec: spec2, surface: s.surfaceV1 }]);
		expect(ver2?.passed).toBe(true);
		const bundle2Json = JSON.stringify(await createBundle(spec2Source, spec2, [{ build: build2, verification: ver2! }]));
		const bundle2Url = `${s.origin}/graft/triage-2.bundle.json`;
		const bundle2Sri = await computeIntegrity(encode(bundle2Json));

		// Prepare 26 unrelated valid surfaces on distinct https:// origins (exceeding SURFACE_HISTORY_LIMIT = 24).
		const extraFiles: Record<string, string> = { [bundle2Url]: bundle2Json };
		const extraPermitted = new Set<string>(['http://127.0.0.1/*']);
		const extraTabs: TabStub[] = [];
		const extraEnables: Array<{ tabId: number; url: string; integrity: string }> = [];
		for (let i = 1; i <= 26; i++) {
			const extraOrigin = `https://unrelated-${i}.example`;
			extraPermitted.add(`${extraOrigin}/*`);
			const extraSurf = structuredClone(s.surfaceV1);
			delete extraSurf.hash;
			extraSurf.hostVersion = `1.0.${i}`;
			(extraSurf.model as { app: { id: string; title: string; origins: string[] } }).app.id = `unrelated-${i}`;
			(extraSurf.model as { app: { id: string; title: string; origins: string[] } }).app.title = `Unrelated ${i}`;
			(extraSurf.model as { app: { id: string; title: string; origins: string[] } }).app.origins = [`${extraOrigin}/*`];
			const surfUrl = `${extraOrigin}/graft/surface.json`;
			const surfJson = JSON.stringify(extraSurf);
			const surfSri = await computeIntegrity(encode(surfJson));
			extraFiles[surfUrl] = surfJson;
			extraTabs.push({
				id: 10 + i,
				url: `${extraOrigin}/`,
				links: [{ kind: 'surface', href: '/graft/surface.json', integrity: surfSri, title: `Unrelated ${i}` }],
			});
			extraEnables.push({ tabId: 10 + i, url: surfUrl, integrity: surfSri });
		}

		const mainTab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
				{ kind: 'bundle', href: '/graft/triage-2.bundle.json', integrity: bundle2Sri, title: 'Secondary triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: extraPermitted,
			files: extraFiles,
			tabs: [mainTab, ...extraTabs],
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundle2Url, integrity: bundle2Sri }, h.panelSender());

		const c1 = `app:${s.origin}#urgent-triage`;
		const c2 = `app:${s.origin}#urgent-triage-2`;
		const list1 = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		for (const cid of [c1, c2]) {
			const row = list1.find((x) => x.id === cid)!;
			await h.graft.handle({ type: 'approve', id: cid, specHash: row.specHash, buildHash: row.buildHash }, h.optionsSender());
		}

		// Upgrade BOTH c1 and c2 to v2 (so siteSurfaces[origin] promotes to v2), then roll back ONLY c1 to v1!
		s.setVersion(2);
		mainTab.links = [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' }];
		await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		const stagedList = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; staged?: { specHash: string; buildHash: string } }>;
		for (const cid of [c1, c2]) {
			const st = stagedList.find((x) => x.id === cid)!.staged!;
			await h.graft.handle({ type: 'approve-staged', id: cid, specHash: st.specHash, buildHash: st.buildHash }, h.optionsSender());
		}
		expect(await h.graft.handle({ type: 'rollback', id: c1 }, h.optionsSender())).toMatchObject({ ok: true });

		// Enable 26 unrelated valid surfaces (> SURFACE_HISTORY_LIMIT = 24)!
		for (const item of extraEnables) {
			expect(
				await h.graft.handle({ type: 'panel-surface-enable', tabId: item.tabId, url: item.url, integrity: item.integrity }, h.panelSender()),
			).toMatchObject({ ok: true });
		}

		// 1. v1 hash is STILL protected in surfaceHistory and BOTH c1 (v1) and c2 (v2) still mount!
		expect(Object.keys((h.localData.surfaceHistory ?? {}) as Record<string, Surface>)).toContain(s.surfaceV1.hash);
		const mountsAfterChurn = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ id: string; slot: string }>;
		expect(mountsAfterChurn).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: c1, slot: 'board.sidebar' }),
				expect.objectContaining({ id: c2, slot: 'board.panel' }),
			]),
		);

		// 2. Even if v1 is absent from surfaceHistory, resolveAppSurfaceFor canonically revalidates c1.surfaceSnapshot!
		delete (h.localData.surfaceHistory as Record<string, Surface>)[s.surfaceV1.hash!];
		const mountsFromSnapshot = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ id: string; slot: string }>;
		expect(mountsFromSnapshot).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: c1, slot: 'board.sidebar' }),
				expect.objectContaining({ id: c2, slot: 'board.panel' }),
			]),
		);
		expect((await h.graft.handle({ type: 'render', id: c1 }, h.contentSender(`${s.origin}/boards/core`))).ok).toBe(true);

		// 3. Tampering c1.surfaceSnapshot (changing a binding without matching canonical hash) fails closed!
		const c1Record = (h.localData.customizations as Record<string, Installed>)[c1]!;
		(c1Record.surfaceSnapshot!.capabilities['issues.list']!.binding as { path: string }).path = '/api/tampered';
		const mountsAfterTamper = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ id: string; slot: string }>;
		expect(mountsAfterTamper.map((m) => m.id)).not.toContain(c1);
		expect(mountsAfterTamper.map((m) => m.id)).toContain(c2);
	});

	it('preserves unrelated staged offer-update, local-rebuild, and newer surface-upgrade records while stripping only superseded upgrade records (#5072177051)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			tabs: [tab],
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		const appId = `app:${s.origin}#urgent-triage`;

		// Keep customization unapproved so upgrade-customization executes the direct-apply (`!shouldStage`) path.
		s.setVersion(2);
		tab.links = [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' }];
		await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());

		// 1. Staged `offer-update` carrying a DIFFERENT specHash is preserved across v1 -> v2 direct-apply.
		const cust = (h.localData.customizations as Record<string, Installed>)[appId]!;
		const diffSpecSource = `${cust.source}\n<!-- updated offer revision -->\n`;
		const diffSpecHash = await hashSpec(diffSpecSource);
		expect(diffSpecHash).not.toBe(cust.specHash);
		const v2StagedTemplate = structuredClone(cust.staged!);
		cust.staged = {
			...v2StagedTemplate,
			title: 'Updated offer title',
			source: diffSpecSource,
			specHash: diffSpecHash,
			reason: 'offer-update',
		};

		const upg = await h.graft.handle({ type: 'upgrade-customization', id: appId }, h.optionsSender());
		expect(upg).toMatchObject({ ok: true, value: { outcome: 'migrated' } });
		const afterCust = (h.localData.customizations as Record<string, Installed>)[appId]!;
		expect(afterCust.build.surface.hash).toBe(s.surfaceV2.hash);
		expect(afterCust.staged).toBeDefined();
		expect(afterCust.staged?.reason).toBe('offer-update');
		expect(afterCust.staged?.specHash).toBe(diffSpecHash);
		expect(afterCust.staged?.title).toBe('Updated offer title');

		// Prepare a fresh v2 bundle so we can run same-surface mechanical format upgrades (`a2ui/v0.9 -> PROTOCOL`).
		const freshV2Bundle = await createBundle(
			afterCust.source,
			validateSpec(afterCust.source).spec!,
			[{ build: structuredClone(afterCust.build), verification: structuredClone(afterCust.verification) }],
		);
		const runSameSurfaceFormatUpgrade = async (stagedRecord: NonNullable<Installed['staged']>) => {
			const record = (h.localData.customizations as Record<string, Installed>)[appId]!;
			record.buildSource = 'compiled';
			(record.build.ui as { protocol: string }).protocol = 'a2ui/v0.9';
			record.staged = structuredClone(stagedRecord);
			const res = await h.graft.handle({ type: 'upgrade-customization', id: appId, bundle: freshV2Bundle }, h.optionsSender());
			expect(res).toMatchObject({ ok: true, value: { outcome: 'regenerated' } });
			return (h.localData.customizations as Record<string, Installed>)[appId]!;
		};

		// 2. Staged `offer-update` with the SAME specHash and SAME surface hash MUST be preserved.
		const afterSameSpecOffer = await runSameSurfaceFormatUpgrade({
			...v2StagedTemplate,
			title: 'Republished bundle same spec',
			source: afterCust.source,
			specHash: afterCust.specHash,
			reason: 'offer-update',
		});
		expect(afterSameSpecOffer.staged).toMatchObject({
			reason: 'offer-update',
			specHash: afterCust.specHash,
			title: 'Republished bundle same spec',
		});

		// 3. Staged `local-rebuild` (`buildSource: 'compiled'`, same specHash & surface hash) MUST be preserved.
		const afterLocalRebuild = await runSameSurfaceFormatUpgrade({
			...v2StagedTemplate,
			title: 'User local rebuild',
			source: afterCust.source,
			specHash: afterCust.specHash,
			buildSource: 'compiled',
			reason: 'local-rebuild',
		});
		expect(afterLocalRebuild.staged).toMatchObject({
			reason: 'local-rebuild',
			buildSource: 'compiled',
			specHash: afterCust.specHash,
			title: 'User local rebuild',
		});

		// 4. Staged `surface-upgrade` targeting a DIFFERENT (newer) surface hash MUST be preserved.
		const newerSurfaceHash = 'sha256:' + 'f'.repeat(64);
		const afterOtherSurfaceUpgrade = await runSameSurfaceFormatUpgrade({
			...v2StagedTemplate,
			title: 'Newer v3 surface upgrade',
			build: { ...structuredClone(v2StagedTemplate.build), surface: { ...v2StagedTemplate.build.surface, hash: newerSurfaceHash } },
			reason: 'surface-upgrade',
		});
		expect(afterOtherSurfaceUpgrade.staged).toMatchObject({
			reason: 'surface-upgrade',
			title: 'Newer v3 surface upgrade',
			build: { surface: { hash: newerSurfaceHash } },
		});

		// 5. Staged `format-upgrade` IS stripped during direct-apply format upgrade.
		const afterFormatUpgrade = await runSameSurfaceFormatUpgrade({
			...v2StagedTemplate,
			reason: 'format-upgrade',
		});
		expect(afterFormatUpgrade.staged).toBeUndefined();

		// 6. Staged `surface-upgrade` matching `targetSurface.hash` IS stripped during direct-apply upgrade.
		const afterMatchingSurfaceUpgrade = await runSameSurfaceFormatUpgrade({
			...v2StagedTemplate,
			reason: 'surface-upgrade',
		});
		expect(afterMatchingSurfaceUpgrade.staged).toBeUndefined();
	});

	it('preserves a newer pendingUpdate and clears stale integrity when approve-staged promotes an earlier surface revision (Arch Minor 2)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;

		// Build a breaking v3 surface (different hash from both v1 and v2, no migrations so v2 staged update remains intact).
		const v3Raw = structuredClone(s.surfaceV2);
		delete v3Raw.hash;
		delete v3Raw.migrations;
		v3Raw.hostVersion = '3.0';
		(v3Raw.model as { app: { title: string } }).app.title = 'IssueDesk v3';
		const v3Hash = await hashSurface(v3Raw);
		const v3Json = JSON.stringify(v3Raw);
		const v3Url = `${s.origin}/graft/surface-v3.json`;
		const v3Sri = await computeIntegrity(encode(v3Json));

		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			files: { [v3Url]: v3Json },
			tabs: [tab],
		});

		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		const appId = `app:${s.origin}#urgent-triage`;
		const initialRow = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>).find(
			(x) => x.id === appId,
		)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: initialRow.specHash, buildHash: initialRow.buildHash }, h.optionsSender());

		// 1. Discover v2 -> stages v2 build on appId and sets pendingUpdate = v2.
		s.setVersion(2);
		tab.links = [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' }];
		await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		const stagedV2 = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; staged?: { specHash: string; buildHash: string } }>).find(
			(x) => x.id === appId,
		)!.staged!;

		// 2. Another Options view discovers breaking v3 -> pendingUpdate advances to v3 while appId.staged stays on v2!
		tab.links = [{ kind: 'surface', href: '/graft/surface-v3.json', integrity: v3Sri, title: 'IssueDesk v3' }];
		expect(await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender())).toMatchObject({
			ok: true,
			value: { status: 'updated', hash: v3Hash, hostVersion: '3.0' },
		});

		// 3. User approves the staged v2 build -> promotes active surface to v2, MUST PRESERVE pendingUpdate (v3),
		// and MUST clear stale v1 integrity so subsequent update checks never falsely report "up to date"!
		expect(
			await h.graft.handle({ type: 'approve-staged', id: appId, specHash: stagedV2.specHash, buildHash: stagedV2.buildHash }, h.optionsSender()),
		).toMatchObject({ ok: true });

		const siteAfterApprove = (h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[s.origin]!;
		expect(siteAfterApprove.surface.hash).toBe(s.surfaceV2.hash);
		expect(siteAfterApprove.pendingUpdate?.surface.hash).toBe(v3Hash);
		expect(siteAfterApprove.integrity).toBe('');

		// 4. Even if the live site serves the old v1 link (matching old url & v1 integrity), check-site-surface-update
		// MUST compare against active surface hash (v2) and NOT falsely report `up-to-date`!
		s.setVersion(1);
		tab.links = [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' }];
		const recheckAgainstV1 = await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		expect(recheckAgainstV1).toMatchObject({ ok: true, value: { status: 'updated', hash: s.surfaceV1.hash } });
	});

	it('keeps private basePath content scripts strictly non-persistent under graft-site-private-* without polluting normal persistent registrations (Arch Minor 3)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;

		// Build a second surface on the SAME origin covering `/app2` for the private window!
		const app2SurfRaw = structuredClone(await (await fetch(`${s.origin}/app1/graft/surface.json`)).json()) as Surface;
		delete app2SurfRaw.hash;
		const app2Model = app2SurfRaw.model as {
			app: { id: string; title: string; basePath?: string };
			viewer: { binding: { path: string } };
			anchors: Record<string, { pages: string[] }>;
		};
		app2Model.app.id = 'issuedesk-app2';
		app2Model.app.title = 'IssueDesk App 2';
		app2Model.app.basePath = '/app2';
		app2Model.viewer.binding.path = '/app2/api/me';
		for (const anchor of Object.values(app2Model.anchors)) {
			anchor.pages = anchor.pages.map((p) => p.replace(/^\/app1\b/, '/app2'));
		}
		for (const cap of Object.values(app2SurfRaw.capabilities)) {
			const binding = cap.binding as { path: string };
			binding.path = binding.path.replace(/^\/app1\b/, '/app2');
		}
		const app2Url = `${s.origin}/app2/graft/surface.json`;
		const app2Json = JSON.stringify(app2SurfRaw);
		const app2Sri = await computeIntegrity(encode(app2Json));

		const normalTab: TabStub = {
			id: 1,
			url: `${s.origin}/app1/boards/core`,
			incognito: false,
			links: [{ kind: 'surface', href: '/app1/graft/surface.json', integrity: s.app1SurfaceIntegrity, title: 'App 1' }],
		};
		const privateTab: TabStub = {
			id: 2,
			url: `${s.origin}/app2/boards/core`,
			incognito: true,
			links: [{ kind: 'surface', href: '/app2/graft/surface.json', integrity: app2Sri, title: 'Private App 2' }],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			files: { [app2Url]: app2Json },
			tabs: [normalTab, privateTab],
		});

		// Enable normal `/app1` and private `/app2` on the SAME origin.
		expect(
			await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/app1/graft/surface.json`, integrity: s.app1SurfaceIntegrity }, h.panelSender(false)),
		).toMatchObject({ ok: true, value: { enabled: true } });
		expect(
			await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: app2Url, integrity: app2Sri }, h.panelSender(true)),
		).toMatchObject({ ok: true, value: { enabled: true } });

		const normalId = siteContentScriptId(s.origin);
		const privateId = privateSiteContentScriptId(s.origin);
		expect(normalId).not.toBe(privateId);

		// Normal registration MUST remain persistent and contain ONLY `/app1` (ZERO `/app2` leak!).
		const normalScript = h.registeredScripts.get(normalId);
		expect(normalScript).toMatchObject({
			id: normalId,
			matches: ['http://127.0.0.1/app1', 'http://127.0.0.1/app1/*'],
			persistAcrossSessions: true,
		});
		expect(normalScript?.matches?.some((m) => m.includes('/app2'))).toBe(false);

		// Private registration MUST be separate with `persistAcrossSessions: false` and contain ONLY `/app2`.
		const privateScript = h.registeredScripts.get(privateId);
		expect(privateScript).toMatchObject({
			id: privateId,
			matches: ['http://127.0.0.1/app2', 'http://127.0.0.1/app2/*'],
			persistAcrossSessions: false,
		});

		// Disabling the private surface cleanly unregisters `graft-site-private-*` while keeping normal intact.
		expect(await h.graft.handle({ type: 'disable-site-surface', origin: s.origin, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });
		expect(h.registeredScripts.has(privateId)).toBe(false);
		expect(h.registeredScripts.has(normalId)).toBe(true);

		// When private uses the SAME `/app1` path as normal, no redundant private script is registered;
		// disabling normal immediately activates the non-persistent `graft-site-private-*` script!
		privateTab.url = `${s.origin}/app1/boards/core`;
		privateTab.links = [{ kind: 'surface', href: '/app1/graft/surface.json', integrity: s.app1SurfaceIntegrity, title: 'Private App 1' }];
		expect(
			await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: `${s.origin}/app1/graft/surface.json`, integrity: s.app1SurfaceIntegrity }, h.panelSender(true)),
		).toMatchObject({ ok: true, value: { enabled: true } });
		expect(h.registeredScripts.has(normalId)).toBe(true);
		expect(h.registeredScripts.has(privateId)).toBe(false);

		expect(await h.graft.handle({ type: 'disable-site-surface', origin: s.origin, incognito: false }, h.optionsSender())).toMatchObject({ ok: true });
		expect(h.registeredScripts.has(normalId)).toBe(false);
		expect(h.registeredScripts.get(privateId)).toMatchObject({
			id: privateId,
			matches: ['http://127.0.0.1/app1', 'http://127.0.0.1/app1/*'],
			persistAcrossSessions: false,
		});
	});

	it('falls back cleanly to packaged apps when a stored site surface is disabled, unpermitted, policy-blocked, or on a non-matching basePath (Arch Minor 4)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const myTasksBundle = JSON.parse(await readFile(`${repo}examples/chrome-extension/bundles/my-tasks.json`, 'utf8')) as CustomizationBundle;
		const permitted = new Set<string>(['http://127.0.0.1/*']);
		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/app1/boards/core`,
			links: [
				{ kind: 'surface', href: '/app1/graft/surface.json', integrity: s.app1SurfaceIntegrity, title: 'App 1' },
				{ kind: 'bundle', href: '/app1/graft/urgent-triage.bundle.json', integrity: s.app1BundleIntegrity, title: 'App 1 triage' },
			],
		};
		const rootTab: TabStub = {
			id: 2,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk root' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Root triage' },
			],
		};

		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: permitted,
			packagedBundles: [myTasksBundle],
			tabs: [tab, rootTab],
		});

		// Approve packaged Tasklet customization `my-tasks` (mounts on `/projects/:project` across `http://127.0.0.1/*`).
		expect(await h.graft.handle({ type: 'approve', id: 'my-tasks' }, h.optionsSender())).toMatchObject({ ok: true });
		const taskletUrl = `${s.origin}/projects/alpha`;

		// Enable `/app1` site surface and approve its `app:` customization.
		const appId = `app:${s.origin}#urgent-triage`;
		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/app1/graft/surface.json`, integrity: s.app1SurfaceIntegrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/app1/graft/urgent-triage.bundle.json`, integrity: s.app1BundleIntegrity }, h.panelSender());
		const appRow = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>).find((x) => x.id === appId)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: appRow.specHash, buildHash: appRow.buildHash }, h.optionsSender());

		// 1. Enabled site surface with `basePath: '/app1'`: serves IssueDesk on `/app1/boards/core`, falls back to packaged Tasklet on `/projects/alpha`!
		const onApp1 = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/app1/boards/core`))).value as Array<{ id: string }>;
		expect(onApp1.map((m) => m.id)).toEqual([appId]);
		const onTaskletOutsideBasePath = (await h.graft.handle({ type: 'mounts' }, h.contentSender(taskletUrl))).value as Array<{ id: string }>;
		expect(onTaskletOutsideBasePath.map((m) => m.id)).toEqual(['my-tasks']);

		// Replace with root site surface (`basePath: undefined`) on the same origin.
		await h.graft.handle({ type: 'remove', id: appId }, h.optionsSender());
		await h.graft.handle({ type: 'remove-site-surface', origin: s.origin }, h.optionsSender());
		permitted.add('http://127.0.0.1/*');
		await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		const rootRow = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>).find((x) => x.id === appId)!;
		await h.graft.handle({ type: 'approve', id: appId, specHash: rootRow.specHash, buildHash: rootRow.buildHash }, h.optionsSender());

		// When root site surface IS eligible, it serves the origin (not Tasklet).
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value as Array<{ id: string }>).map((m) => m.id)).toEqual([appId]);

		// 2. Disabled site surface -> falls back cleanly to packaged Tasklet (`my-tasks`), without mounting `app:`!
		await h.graft.handle({ type: 'disable-site-surface', origin: s.origin }, h.optionsSender());
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(taskletUrl))).value as Array<{ id: string }>).map((m) => m.id)).toEqual(['my-tasks']);
		expect((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value).toEqual([]);

		// 3. Re-enable site surface, then block via enterprise policy `disableSiteOffers: true` -> falls back cleanly to packaged Tasklet!
		await h.graft.handle({ type: 'enable-site-surface', origin: s.origin }, h.optionsSender());
		h.managedData.disableSiteOffers = true;
		h.emitManagedChanged({ disableSiteOffers: { newValue: true } });
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(taskletUrl))).value as Array<{ id: string }>).map((m) => m.id)).toEqual(['my-tasks']);
		expect((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value).toEqual([]);

		// 4. Clear policy and revoke host permission (site surface unpermitted) -> falls back cleanly to packaged Tasklet (never mounting `app:`)!
		h.managedData.disableSiteOffers = false;
		h.emitManagedChanged({ disableSiteOffers: { newValue: false } });
		permitted.delete('http://127.0.0.1/*');
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(taskletUrl))).value as Array<{ id: string }>).map((m) => m.id)).toEqual(['my-tasks']);
		expect((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${s.origin}/boards/core`))).value).toEqual([]);
	});

	it('never mounts, previews, renders, or acts on an app: customization sharing packaged Tasklet surface hash via packaged fallback (Arch Minor 4 security regression)', async () => {
		const taskletRawText = await readFile(`${repo}hosts/chrome-extension/adapter/surfaces/tasklet.json`, 'utf8');
		const taskletSurf = JSON.parse(taskletRawText) as Surface;
		const myTasksBundle = JSON.parse(await readFile(`${repo}examples/chrome-extension/bundles/my-tasks.json`, 'utf8')) as CustomizationBundle;
		const origin = 'http://127.0.0.1';
		const pageUrl = `${origin}/projects/alpha`;

		// Verify shipped tasklet.json validates verbatim as a site surface on `http://127.0.0.1` with the exact same hash.
		const validatedSiteTasklet = await validateSiteSurface(encode(taskletRawText), origin);
		expect(validatedSiteTasklet.hash).toBe(taskletSurf.hash);

		// Construct an `app:http://127.0.0.1#site-tasklet-addon` bundle targeting Tasklet's exact surface hash.
		const addonSpecSource = `---
graft: 1
id: site-tasklet-addon
host: browser
mount:
  slot: project.sidebar
  title: Site Tasklet Addon
permissions:
  - tasks:read
  - tasks.status:write
audience:
  - member
---

# Site Tasklet Addon

Lists open tasks in the Tasklet sidebar.

## Acceptance criteria

- Lists open tasks {#open-tasks}
`;
		const addonSpec = validateSpec(addonSpecSource, { surface: taskletSurf }).spec!;
		const addonSpecHash = await hashSpec(addonSpecSource);
		const addonBuild: Build = {
			graft: 1,
			spec: { id: addonSpec.manifest.id, hash: addonSpecHash },
			surface: { host: 'browser', hostVersion: taskletSurf.hostVersion, hash: taskletSurf.hash! },
			mount: { slot: 'project.sidebar', title: 'Site Tasklet Addon' },
			data: { tasks: { call: 'tasks.list', input: { project: { $slot: 'project.id' }, status: 'open' } } },
			events: { done_task: { call: 'tasks.complete', input: { id: { $context: 'id' } }, then: ['remove-row:tasks'] } },
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{
						id: 'table',
						component: 'Table',
						rows: { '@path': '/tasks/tasks' },
						empty: 'No open tasks.',
						fields: [{ id: 'title', label: 'Task', primary: true }],
						rowActions: [
							{
								id: 'complete',
								label: 'Complete',
								variant: 'primary',
								visible: { '@call': 'can', args: { scope: 'tasks.status:write' } },
								action: { event: { name: 'done_task', context: { id: { '@path': 'id' } } } },
							},
						],
					},
				],
			},
			checks: [
				{
					criterion: 'open-tasks',
					fixtures: {
						users: [{ as: 'ada', role: 'member' }],
						slots: { 'project.sidebar': [{ project: { id: 'alpha' } }] },
						tasks: [{ id: 't1', project: 'alpha', title: 'Ship patch', assignee: { id: 'ada', name: 'Ada' }, status: 'open', due: '2026-12-30' }],
					},
					view_as: 'ada',
					expect: [{ rows: ['Ship patch'] }],
				},
			],
			refs: { slot: 'project.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		addonBuild.refs = extractRefs(addonBuild, taskletSurf, browserA2UIFormat);
		const [addonVer] = await verifyInContractSandbox([{ build: addonBuild, spec: addonSpec, surface: taskletSurf }]);
		expect(addonVer?.passed).toBe(true);

		const addonBundleJson = JSON.stringify(await createBundle(addonSpecSource, addonSpec, [{ build: addonBuild, verification: addonVer! }]));
		const surfaceUrl = `${origin}/graft/surface.json`;
		const addonBundleUrl = `${origin}/graft/site-tasklet-addon.bundle.json`;
		const surfaceSri = await computeIntegrity(encode(taskletRawText));
		const addonBundleSri = await computeIntegrity(encode(addonBundleJson));

		const normalTab: TabStub = {
			id: 1,
			url: pageUrl,
			incognito: false,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: surfaceSri, title: 'Tasklet Site Surface' },
				{ kind: 'bundle', href: '/graft/site-tasklet-addon.bundle.json', integrity: addonBundleSri, title: 'Site Tasklet Addon' },
			],
		};
		const incognitoTab: TabStub = {
			id: 2,
			url: pageUrl,
			incognito: true,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: surfaceSri, title: 'Tasklet Site Surface' },
				{ kind: 'bundle', href: '/graft/site-tasklet-addon.bundle.json', integrity: addonBundleSri, title: 'Site Tasklet Addon' },
			],
		};
		const permitted = new Set<string>(['http://127.0.0.1/*']);
		const h = await createBackgroundHarness({
			permittedOrigins: permitted,
			packagedBundles: [myTasksBundle],
			files: {
				[surfaceUrl]: taskletRawText,
				[addonBundleUrl]: addonBundleJson,
			},
			tabs: [normalTab, incognitoTab],
			onFetch: (url, init) => {
				if (url === `${origin}/api/me`) {
					return Promise.resolve(
						new Response(JSON.stringify({ id: 'ada', name: 'Ada', role: 'member' }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				if (url.startsWith(`${origin}/api/projects/alpha/tasks`)) {
					return Promise.resolve(
						new Response(
							JSON.stringify({
								tasks: [{ id: 't1', title: 'Ship patch', assignee: { id: 'ada', name: 'Ada' }, status: 'open', due: '2026-12-30' }],
							}),
							{ status: 200, headers: { 'content-type': 'application/json' } },
						),
					);
				}
				if (url === `${origin}/api/tasks/t1/complete` && init?.method === 'POST') {
					return Promise.resolve(
						new Response(
							JSON.stringify({ id: 't1', title: 'Ship patch', assignee: { id: 'ada', name: 'Ada' }, status: 'done', due: '2026-12-30' }),
							{
								status: 200,
								headers: { 'content-type': 'application/json' },
							},
						),
					);
				}
				return undefined;
			},
		});

		const appId = `app:${origin}#site-tasklet-addon`;
		// Approve packaged `my-tasks`.
		expect(await h.graft.handle({ type: 'approve', id: 'my-tasks' }, h.optionsSender())).toMatchObject({ ok: true });

		// Enable & approve the same-hash site surface and `app:` customization in normal mode.
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: surfaceUrl, integrity: surfaceSri }, h.panelSender(false))).toMatchObject({
			ok: true,
		});
		expect(
			await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: addonBundleUrl, integrity: addonBundleSri }, h.panelSender(false)),
		).toMatchObject({ ok: true });
		const normRow = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; incognito?: boolean }>).find(
			(x) => x.id === appId && !x.incognito,
		)!;
		expect(
			await h.graft.handle({ type: 'approve', id: appId, specHash: normRow.specHash, buildHash: normRow.buildHash, incognito: false }, h.optionsSender()),
		).toMatchObject({ ok: true });

		// Baseline: when enabled and allowed, site surface serves `appId` cleanly.
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(pageUrl, false))).value as Array<{ id: string }>).map((m) => m.id)).toEqual([appId]);
		expect((await h.graft.handle({ type: 'render', id: appId }, h.contentSender(pageUrl, false))).ok).toBe(true);

		const assertPackagedOnlyNoAppLeak = async (label: string) => {
			const mounts = (await h.graft.handle({ type: 'mounts' }, h.contentSender(pageUrl, false))).value as Array<{ id: string }>;
			expect(mounts.map((m) => m.id), label).toEqual(['my-tasks']);
			expect((await h.graft.handle({ type: 'render', id: appId }, h.contentSender(pageUrl, false))).ok, `${label}: render appId`).toBe(false);
			expect(
				(await h.graft.handle({ type: 'act', id: appId, key: `${appId}:t0:0:t1`, userActivated: true }, h.contentSender(pageUrl, false))).ok,
				`${label}: act appId`,
			).toBe(false);
			expect((await h.graft.handle({ type: 'render', id: 'my-tasks' }, h.contentSender(pageUrl, false))).ok, `${label}: render my-tasks`).toBe(true);
		};

		// Bypass 1: Disabled site surface (`disable-site-surface`) MUST NOT mount/render/act `appId` via packaged fallback!
		expect(await h.graft.handle({ type: 'disable-site-surface', origin }, h.optionsSender())).toMatchObject({ ok: true });
		await assertPackagedOnlyNoAppLeak('disabled site surface');

		// Bypass 2: Re-enabled + enterprise managed policy `disableSiteOffers: true` MUST NOT mount/render/act `appId`!
		expect(await h.graft.handle({ type: 'enable-site-surface', origin }, h.optionsSender())).toMatchObject({ ok: true });
		h.managedData.disableSiteOffers = true;
		h.emitManagedChanged({ disableSiteOffers: { newValue: true } });
		await assertPackagedOnlyNoAppLeak('policy disableSiteOffers=true');

		// Bypass 3: Policy cleared + host permission revoked MUST NOT mount/render/act `appId`!
		h.managedData.disableSiteOffers = false;
		h.emitManagedChanged({ disableSiteOffers: { newValue: false } });
		permitted.delete('http://127.0.0.1/*');
		await assertPackagedOnlyNoAppLeak('revoked host permission');

		// Bypass 4: Removed site surface (and even a stale/orphaned approved or previewing `appId` record) MUST NOT mount/render/act `appId`!
		permitted.add('http://127.0.0.1/*');
		const savedAppRecord = structuredClone((h.localData.customizations as Record<string, Installed>)[appId]!);
		expect(await h.graft.handle({ type: 'remove-site-surface', origin }, h.optionsSender())).toMatchObject({ ok: true });
		expect((h.localData.customizations as Record<string, Installed>)[appId]?.grant).toBeNull();
		expect((h.sessionData.sessionGrants as Record<string, unknown> | undefined)?.[appId]).toBeUndefined();
		await assertPackagedOnlyNoAppLeak('removed site surface');
		(h.localData.customizations as Record<string, Installed>)[appId] = {
			...savedAppRecord,
			grant: [...savedAppRecord.manifest.permissions],
			grantScope: 'persistent',
		};
		await assertPackagedOnlyNoAppLeak('orphaned approved app record after surface removal');
		(h.localData.customizations as Record<string, Installed>)[appId] = { ...savedAppRecord, grant: null, grantScope: 'persistent' };
		h.localData.previews = {
			[appId]: {
				until: Date.now() + 60_000,
				specHash: savedAppRecord.specHash,
				buildHash: savedAppRecord.verification.build,
			},
		};
		await assertPackagedOnlyNoAppLeak('orphaned preview app record after surface removal');

		// Bypass 5: Incognito `appId` MUST NOT mount/render when incognito site surface is disabled + `disableSiteOffers: true`!
		permitted.add('http://127.0.0.1/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: surfaceUrl, integrity: surfaceSri }, h.panelSender(true))).toMatchObject({
			ok: true,
		});
		expect(
			await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: addonBundleUrl, integrity: addonBundleSri }, h.panelSender(true)),
		).toMatchObject({ ok: true });
		const incRow = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; incognito?: boolean }>).find(
			(x) => x.id === appId && x.incognito,
		)!;
		expect(
			await h.graft.handle({ type: 'approve', id: appId, specHash: incRow.specHash, buildHash: incRow.buildHash, incognito: true }, h.optionsSender()),
		).toMatchObject({ ok: true });
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(pageUrl, true))).value as Array<{ id: string }>).map((m) => m.id)).toEqual([appId]);

		expect(await h.graft.handle({ type: 'disable-site-surface', origin, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });
		h.managedData.disableSiteOffers = true;
		h.emitManagedChanged({ disableSiteOffers: { newValue: true } });
		expect((await h.graft.handle({ type: 'mounts' }, h.contentSender(pageUrl, true))).value).toEqual([]);
		expect((await h.graft.handle({ type: 'render', id: appId }, h.contentSender(pageUrl, true))).ok).toBe(false);
	});

	it('fails closed on cyclic, self-looping, and ambiguous slot/scope rename maps across validateBrowserSpecForSurface, validateSiteSpec, panel-offer-add, commit-site-compile, rebuild, and upgrade', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const specRes = await fetch(`${s.origin}/graft/urgent-triage.md`);
		expect(specRes.ok).toBe(true);
		const v1SpecSource = await specRes.text();
		expect(v1SpecSource).toContain('slot: board.sidebar');
		const v2DirectSlotSpecSource = v1SpecSource.replace('slot: board.sidebar', 'slot: board.panel');
		expect(v2DirectSlotSpecSource).toContain('slot: board.panel');

		const makeSurfaceWithMigrations = (migrations: NonNullable<Surface['migrations']>, extraScopes: Record<string, Surface['scopes'][string]> = {}): Surface => {
			const raw = structuredClone(s.surfaceV2);
			delete raw.hash;
			const boardPanelSlot = raw.slots['board.panel']!;
			raw.slots['board.footer'] = { ...boardPanelSlot, title: 'Board footer' };
			const model = raw.model as { anchors: Record<string, unknown> };
			model.anchors['board.footer'] = structuredClone(model.anchors['board.panel']);
			for (const [k, v] of Object.entries(extraScopes)) {
				raw.scopes[k] = v;
			}
			raw.migrations = migrations;
			return raw;
		};

		const expectRejected = async (
			label: string,
			specSource: string,
			surface: Surface,
			options: { alsoRejectNonMigrating?: boolean } = {},
		) => {
			const res = validateBrowserSpecForSurface(specSource, surface);
			expect(res.ok, `${label}: validateBrowserSpecForSurface`).toBe(false);
			expect(!res.ok && res.invalidMigrations, `${label}: invalidMigrations`).toBe(true);
			expect(!res.ok && res.problems.join(' '), `${label}: problems`).toMatch(/cyclic or ambiguous/i);
			try {
				await validateSiteSpec(specSource, surface, { allowMigrations: true });
				expect.unreachable(`${label}: expected validateSiteSpec(allowMigrations) to reject`);
			} catch (error) {
				expect(error, `${label}: OfferError`).toBeInstanceOf(OfferError);
				expect((error as OfferError).code, `${label}: code`).toBe('offer-invalid-spec');
				expect((error as OfferError).message, `${label}: message`).toMatch(/cyclic or ambiguous/i);
			}
			if (options.alsoRejectNonMigrating) {
				try {
					await validateSiteSpec(specSource, surface);
					expect.unreachable(`${label}: expected validateSiteSpec (non-migrating) to reject`);
				} catch (error) {
					expect(error, `${label}: non-migrating OfferError`).toBeInstanceOf(OfferError);
					expect((error as OfferError).code, `${label}: non-migrating code`).toBe('offer-invalid-spec');
					expect((error as OfferError).message, `${label}: non-migrating message`).toMatch(/cyclic or ambiguous/i);
				}
			}
		};

		// Cycle 1: 2-cycle of undeclared slots (`board.sidebar <-> board.mid`).
		await expectRejected(
			'Cycle 1 (undeclared 2-cycle)',
			v1SpecSource,
			makeSurfaceWithMigrations([
				{ op: 'rename', kind: 'slot', from: 'board.sidebar', to: 'board.mid' },
				{ op: 'rename', kind: 'slot', from: 'board.mid', to: 'board.sidebar' },
			]),
		);

		// Cycle 2: direct 2-cycle involving declared slot (`board.sidebar <-> board.panel`).
		await expectRejected(
			'Cycle 2 (board.sidebar <-> board.panel)',
			v1SpecSource,
			makeSurfaceWithMigrations([
				{ op: 'rename', kind: 'slot', from: 'board.sidebar', to: 'board.panel' },
				{ op: 'rename', kind: 'slot', from: 'board.panel', to: 'board.sidebar' },
			]),
		);

		// Cycle 3: lasso cycle (`board.sidebar -> board.panel -> board.footer -> board.panel`) that passes validateSiteSurface!
		const cycle3Surface = makeSurfaceWithMigrations([
			{ op: 'rename', kind: 'slot', from: 'board.sidebar', to: 'board.panel' },
			{ op: 'rename', kind: 'slot', from: 'board.panel', to: 'board.footer' },
			{ op: 'rename', kind: 'slot', from: 'board.footer', to: 'board.panel' },
			{ op: 'rename', kind: 'capability', from: 'issues.close', to: 'issues.resolve' },
		]);
		const cycle3Validated = await validateSiteSurface(encode(JSON.stringify(cycle3Surface)), s.origin);
		await expectRejected('Cycle 3 (lasso cycle)', v1SpecSource, cycle3Validated.surface);

		// Cycle 4: self-loop on declared target (`board.sidebar -> board.panel -> board.panel`), also valid site surface!
		const cycle4Surface = makeSurfaceWithMigrations([
			{ op: 'rename', kind: 'slot', from: 'board.sidebar', to: 'board.panel' },
			{ op: 'rename', kind: 'slot', from: 'board.panel', to: 'board.panel' },
		]);
		const cycle4Validated = await validateSiteSurface(encode(JSON.stringify(cycle4Surface)), s.origin);
		await expectRejected('Cycle 4 (target self-loop)', v1SpecSource, cycle4Validated.surface);

		// Direct self-loop and cycle starting from an already-declared valid slot (`board.panel`), including non-migrating `validateSiteSpec`.
		const validSlotSelfLoopRaw = makeSurfaceWithMigrations([{ op: 'rename', kind: 'slot', from: 'board.panel', to: 'board.panel' }]);
		const validSlotSelfLoopValidated = await validateSiteSurface(encode(JSON.stringify(validSlotSelfLoopRaw)), s.origin);
		await expectRejected(
			'Direct self-loop on valid slot (board.panel -> board.panel)',
			v2DirectSlotSpecSource,
			validSlotSelfLoopValidated.surface,
			{ alsoRejectNonMigrating: true },
		);
		await expectRejected(
			'Cycle starting on valid slot (board.panel -> board.footer -> board.panel)',
			v2DirectSlotSpecSource,
			cycle3Validated.surface,
			{ alsoRejectNonMigrating: true },
		);

		// Scope cycle (`issues:write -> tickets:write -> ops:write -> tickets:write`) and self-loop on declared scope!
		const writeScopeBase = s.surfaceV2.scopes['issues:write']!;
		const scopeCycleRaw = makeSurfaceWithMigrations(
			[
				{ op: 'rename', kind: 'slot', from: 'board.sidebar', to: 'board.panel' },
				{ op: 'rename', kind: 'scope', from: 'issues:write', to: 'tickets:write' },
				{ op: 'rename', kind: 'scope', from: 'tickets:write', to: 'ops:write' },
				{ op: 'rename', kind: 'scope', from: 'ops:write', to: 'tickets:write' },
			],
			{
				'tickets:write': { ...writeScopeBase, title: 'Tickets write' },
				'ops:write': { ...writeScopeBase, title: 'Ops write' },
			},
		);
		delete scopeCycleRaw.scopes['issues:write'];
		scopeCycleRaw.capabilities['issues.resolve']!.scopes = ['tickets:write'];
		scopeCycleRaw.capabilities['issues.reopen']!.scopes = ['tickets:write'];
		const scopeCycleValidated = await validateSiteSurface(encode(JSON.stringify(scopeCycleRaw)), s.origin);
		await expectRejected('Scope cycle (issues:write -> tickets:write -> ops:write -> tickets:write)', v1SpecSource, scopeCycleValidated.surface);

		await expectRejected(
			'Self-loop on valid scope (issues:read -> issues:read)',
			v2DirectSlotSpecSource,
			makeSurfaceWithMigrations([{ op: 'rename', kind: 'scope', from: 'issues:read', to: 'issues:read' }]),
			{ alsoRejectNonMigrating: true },
		);

		// Ambiguous / conflicting duplicate `from` rename rules for slot and scope.
		await expectRejected(
			'Ambiguous slot rename (board.sidebar -> board.panel & board.footer)',
			v1SpecSource,
			makeSurfaceWithMigrations([
				{ op: 'rename', kind: 'slot', from: 'board.sidebar', to: 'board.panel' },
				{ op: 'rename', kind: 'slot', from: 'board.sidebar', to: 'board.footer' },
			]),
		);
		const ambiguousScopeRaw = makeSurfaceWithMigrations(
			[
				{ op: 'rename', kind: 'slot', from: 'board.sidebar', to: 'board.panel' },
				{ op: 'rename', kind: 'scope', from: 'issues:write', to: 'tickets:write' },
				{ op: 'rename', kind: 'scope', from: 'issues:write', to: 'ops:write' },
			],
			{
				'tickets:write': { ...writeScopeBase, title: 'Tickets write' },
				'ops:write': { ...writeScopeBase, title: 'Ops write' },
			},
		);
		delete ambiguousScopeRaw.scopes['issues:write'];
		await expectRejected('Ambiguous scope rename (issues:write -> tickets:write & ops:write)', v1SpecSource, ambiguousScopeRaw);

		// End-to-end: rebuild-site-customization and upgrade-customization against a Cycle 3 pending surface MUST fail closed with `offer-invalid-spec`!
		const cycle3Json = JSON.stringify(cycle3Surface);
		const cycle3Url = `${s.origin}/graft/surface-cycle3.json`;
		const cycle3Sri = await computeIntegrity(encode(cycle3Json));
		const tab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk v1' },
				{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
			],
		};
		const h = await createBackgroundHarness({
			realFetchOrigins: [s.origin],
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			files: { [cycle3Url]: cycle3Json },
			tabs: [tab],
		});
		await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: `${s.origin}/graft/surface.json`, integrity: s.surfaceV1Integrity }, h.panelSender());
		await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: `${s.origin}/graft/urgent-triage.bundle.json`, integrity: s.bundleV1Integrity }, h.panelSender());
		const appId = `app:${s.origin}#urgent-triage`;

		tab.links = [{ kind: 'surface', href: '/graft/surface-cycle3.json', integrity: cycle3Sri, title: 'Cycle 3 Surface' }];
		const updateCheck = await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());
		expect(updateCheck).toMatchObject({ ok: true, value: { status: 'updated', stagedIds: [] } });

		const rebuildRes = await h.graft.handle({ type: 'rebuild-site-customization', id: appId, useCache: true }, h.optionsSender());
		expect(rebuildRes).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		expect((rebuildRes as { error?: string }).error).toMatch(/cyclic or ambiguous/i);

		const upgradeRes = await h.graft.handle({ type: 'upgrade-customization', id: appId }, h.optionsSender());
		expect(upgradeRes).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		expect((upgradeRes as { error?: string }).error).toMatch(/cyclic or ambiguous/i);

		// End-to-end non-migrating consistency: `panel-offer-add` (spec & bundle) and `commit-site-compile` MUST reject a valid-slot self-loop surface!
		s.setVersion(2);
		const v2BundleRaw = (await (await fetch(`${s.origin}/graft/urgent-triage.bundle.json`)).json()) as CustomizationBundle;
		const v2SpecParsed = validateSpec(v2DirectSlotSpecSource, { surface: validSlotSelfLoopValidated.surface }).spec!;
		const v2SpecHash = await hashSpec(v2DirectSlotSpecSource);
		const selfLoopBuild: Build = {
			...structuredClone(v2BundleRaw.builds[0]!.build),
			spec: { id: v2SpecParsed.manifest.id, hash: v2SpecHash },
			surface: {
				host: validSlotSelfLoopValidated.surface.host,
				hostVersion: validSlotSelfLoopValidated.surface.hostVersion,
				hash: validSlotSelfLoopValidated.hash,
			},
		};
		selfLoopBuild.refs = extractRefs(selfLoopBuild, validSlotSelfLoopValidated.surface, browserA2UIFormat);
		const [selfLoopVer] = await verifyInContractSandbox([{ build: selfLoopBuild, spec: v2SpecParsed, surface: validSlotSelfLoopValidated.surface }]);
		expect(selfLoopVer?.passed).toBe(true);
		const selfLoopBundle = await createBundle(v2DirectSlotSpecSource, v2SpecParsed, [{ build: selfLoopBuild, verification: selfLoopVer! }]);
		const selfLoopBundleJson = JSON.stringify(selfLoopBundle);
		const selfLoopSurfaceJson = JSON.stringify(validSlotSelfLoopRaw);
		const selfLoopSurfaceUrl = `${s.origin}/graft/surface-self-loop.json`;
		const selfLoopBundleUrl = `${s.origin}/graft/self-loop.bundle.json`;
		const selfLoopSpecUrl = `${s.origin}/graft/self-loop.md`;
		const selfLoopSurfaceSri = await computeIntegrity(encode(selfLoopSurfaceJson));
		const selfLoopBundleSri = await computeIntegrity(encode(selfLoopBundleJson));
		const selfLoopSpecSri = await computeIntegrity(encode(v2DirectSlotSpecSource));

		const selfLoopTab: TabStub = {
			id: 1,
			url: `${s.origin}/boards/core`,
			links: [
				{ kind: 'surface', href: '/graft/surface-self-loop.json', integrity: selfLoopSurfaceSri, title: 'Self-Loop Surface' },
				{ kind: 'bundle', href: '/graft/self-loop.bundle.json', integrity: selfLoopBundleSri, title: 'Open issue triage' },
				{ kind: 'spec', href: '/graft/self-loop.md', integrity: selfLoopSpecSri, title: 'Open issue triage' },
			],
		};
		const hSelfLoop = await createBackgroundHarness({
			permittedOrigins: new Set(['http://127.0.0.1/*']),
			files: {
				[selfLoopSurfaceUrl]: selfLoopSurfaceJson,
				[selfLoopBundleUrl]: selfLoopBundleJson,
				[selfLoopSpecUrl]: v2DirectSlotSpecSource,
			},
			tabs: [selfLoopTab],
		});
		expect(
			await hSelfLoop.graft.handle(
				{ type: 'panel-surface-enable', tabId: 1, url: selfLoopSurfaceUrl, integrity: selfLoopSurfaceSri },
				hSelfLoop.panelSender(),
			),
		).toMatchObject({ ok: true });

		const panelBundleAddRes = await hSelfLoop.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: selfLoopBundleUrl, integrity: selfLoopBundleSri },
			hSelfLoop.panelSender(),
		);
		expect(panelBundleAddRes).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		expect((panelBundleAddRes as { error?: string }).error).toMatch(/cyclic or ambiguous/i);

		const panelSpecAddRes = await hSelfLoop.graft.handle(
			{ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: selfLoopSpecUrl, integrity: selfLoopSpecSri },
			hSelfLoop.panelSender(),
		);
		expect(panelSpecAddRes).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		expect((panelSpecAddRes as { error?: string }).error).toMatch(/cyclic or ambiguous/i);

		const compileToken = 'self-loop-compile-token';
		const now = Date.now();
		const stagedIntent: StagedCompileIntent = {
			token: compileToken,
			origin: s.origin,
			specId: v2SpecParsed.manifest.id,
			title: v2SpecParsed.title,
			source: v2DirectSlotSpecSource,
			specHash: v2SpecHash,
			host: 'browser',
			surfaceHash: validSlotSelfLoopValidated.hash,
			permissions: v2SpecParsed.manifest.permissions.map((scope) => ({
				scope,
				title: validSlotSelfLoopValidated.surface.scopes[scope]?.title ?? scope,
			})),
			criteria: v2SpecParsed.criteria.map((c) => ({ id: c.id, text: c.text })),
			offer: { kind: 'spec', url: selfLoopSpecUrl, integrity: selfLoopSpecSri, pageUrl: `${s.origin}/boards/core` },
			createdAt: now,
			expiresAt: now + 60_000,
			incognito: false,
		};
		hSelfLoop.sessionData.compileIntents = { [compileToken]: stagedIntent };
		const commitCompileRes = await hSelfLoop.graft.handle(
			{ type: 'commit-site-compile', token: compileToken, bundle: selfLoopBundle },
			hSelfLoop.optionsSender(),
		);
		expect(commitCompileRes).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		expect((commitCompileRes as { error?: string }).error).toMatch(/cyclic or ambiguous/i);
	});

	it('revokes app: grants/previews on remove-site-surface and enforces storedSite.basePath containment when replacing root Tasklet with /other-app', async () => {
		const taskletRawText = await readFile(`${repo}hosts/chrome-extension/adapter/surfaces/tasklet.json`, 'utf8');
		const taskletSurf = JSON.parse(taskletRawText) as Surface;
		const myTasksBundle = JSON.parse(await readFile(`${repo}examples/chrome-extension/bundles/my-tasks.json`, 'utf8')) as CustomizationBundle;
		const origin = 'http://127.0.0.1';
		const taskletPageUrl = `${origin}/projects/alpha`;

		const buildTaskletAddon = async (id: string, title: string, surface: Surface, slotPagePrefix = '') => {
			const specSource = `---
graft: 1
id: ${id}
host: browser
mount:
  slot: project.sidebar
  title: ${title}
permissions:
  - tasks:read
  - tasks.status:write
audience:
  - member
---

# ${title}

Lists open tasks in the sidebar.

## Acceptance criteria

- Lists open tasks {#open-tasks}
`;
			const spec = validateSpec(specSource, { surface }).spec!;
			const specHash = await hashSpec(specSource);
			const build: Build = {
				graft: 1,
				spec: { id: spec.manifest.id, hash: specHash },
				surface: { host: 'browser', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'project.sidebar', title },
				data: { tasks: { call: 'tasks.list', input: { project: { $slot: 'project.id' }, status: 'open' } } },
				events: { done_task: { call: 'tasks.complete', input: { id: { $context: 'id' } }, then: ['remove-row:tasks'] } },
				ui: {
					protocol: PROTOCOL,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['table'] },
						{
							id: 'table',
							component: 'Table',
							rows: { '@path': '/tasks/tasks' },
							empty: 'No open tasks.',
							fields: [{ id: 'title', label: 'Task', primary: true }],
							rowActions: [
								{
									id: 'complete',
									label: 'Complete',
									variant: 'primary',
									visible: { '@call': 'can', args: { scope: 'tasks.status:write' } },
									action: { event: { name: 'done_task', context: { id: { '@path': 'id' } } } },
								},
							],
						},
					],
				},
				checks: [
					{
						criterion: 'open-tasks',
						fixtures: {
							users: [{ as: 'ada', role: 'member' }],
							slots: { 'project.sidebar': [{ project: { id: `${slotPagePrefix || 'alpha'}` } }] },
							tasks: [{ id: 't1', project: `${slotPagePrefix || 'alpha'}`, title: 'Ship patch', assignee: { id: 'ada', name: 'Ada' }, status: 'open', due: '2026-12-30' }],
						},
						view_as: 'ada',
						expect: [{ rows: ['Ship patch'] }],
					},
				],
				refs: { slot: 'project.sidebar', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, surface, browserA2UIFormat);
			const [ver] = await verifyInContractSandbox([{ build, spec, surface }]);
			expect(ver?.passed).toBe(true);
			const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
			return { bundleJson, sri: await computeIntegrity(encode(bundleJson)) };
		};

		const rootAddon = await buildTaskletAddon('site-tasklet-addon', 'Site Tasklet Addon', taskletSurf);
		const rootPreview = await buildTaskletAddon('site-tasklet-preview', 'Site Tasklet Preview', taskletSurf);

		// Create a disjoint `/other-app`-scoped site surface on the same origin.
		const otherAppSurfaceRaw = structuredClone(taskletSurf);
		delete otherAppSurfaceRaw.hash;
		const otherModel = otherAppSurfaceRaw.model as {
			app: { id: string; title: string; origins: string[]; basePath?: string };
			anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
			viewer: { binding: { path: string }; role: string };
		};
		otherModel.app.id = 'other-app';
		otherModel.app.title = 'Other App';
		otherModel.app.basePath = '/other-app';
		for (const anchor of Object.values(otherModel.anchors)) {
			anchor.pages = anchor.pages.map((p) => `/other-app${p}`);
		}
		otherModel.viewer.binding.path = `/other-app${otherModel.viewer.binding.path}`;
		for (const cap of Object.values(otherAppSurfaceRaw.capabilities) as Array<{ binding?: { path: string } }>) {
			if (cap.binding) {
				cap.binding.path = `/other-app${cap.binding.path}`;
			}
		}
		const otherAppSurfaceJson = JSON.stringify(otherAppSurfaceRaw);
		const otherAppValidated = await validateSiteSurface(encode(otherAppSurfaceJson), origin);
		const otherAppSurfaceSri = await computeIntegrity(encode(otherAppSurfaceJson));
		const otherAppAddon = await buildTaskletAddon('other-app-addon', 'Other App Addon', otherAppValidated.surface);

		const rootSurfaceUrl = `${origin}/graft/surface.json`;
		const rootAddonUrl = `${origin}/graft/site-tasklet-addon.bundle.json`;
		const rootPreviewUrl = `${origin}/graft/site-tasklet-preview.bundle.json`;
		const otherSurfaceUrl = `${origin}/other-app/graft/surface.json`;
		const otherAddonUrl = `${origin}/other-app/graft/other-app-addon.bundle.json`;
		const rootSurfaceSri = await computeIntegrity(encode(taskletRawText));

		const rootTab: TabStub = {
			id: 1,
			url: taskletPageUrl,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: rootSurfaceSri, title: 'Root Tasklet Surface' },
				{ kind: 'bundle', href: '/graft/site-tasklet-addon.bundle.json', integrity: rootAddon.sri, title: 'Site Tasklet Addon' },
				{ kind: 'bundle', href: '/graft/site-tasklet-preview.bundle.json', integrity: rootPreview.sri, title: 'Site Tasklet Preview' },
			],
		};
		const otherTab: TabStub = {
			id: 2,
			url: `${origin}/other-app/projects/alpha`,
			links: [
				{ kind: 'surface', href: '/other-app/graft/surface.json', integrity: otherAppSurfaceSri, title: 'Other App' },
				{ kind: 'bundle', href: '/other-app/graft/other-app-addon.bundle.json', integrity: otherAppAddon.sri, title: 'Other App Addon' },
			],
		};

		const permitted = new Set<string>(['http://127.0.0.1/*']);
		let completePostCount = 0;
		const h = await createBackgroundHarness({
			permittedOrigins: permitted,
			packagedBundles: [myTasksBundle],
			files: {
				[rootSurfaceUrl]: taskletRawText,
				[rootAddonUrl]: rootAddon.bundleJson,
				[rootPreviewUrl]: rootPreview.bundleJson,
				[otherSurfaceUrl]: otherAppSurfaceJson,
				[otherAddonUrl]: otherAppAddon.bundleJson,
			},
			tabs: [rootTab, otherTab],
			onFetch: (url, init) => {
				if (url === `${origin}/api/me` || url === `${origin}/other-app/api/me`) {
					return Promise.resolve(new Response(JSON.stringify({ id: 'ada', name: 'Ada', role: 'member' }), { status: 200, headers: { 'content-type': 'application/json' } }));
				}
				if (url.startsWith(`${origin}/api/projects/alpha/tasks`) || url.startsWith(`${origin}/other-app/api/projects/alpha/tasks`)) {
					return Promise.resolve(
						new Response(
							JSON.stringify({ tasks: [{ id: 't1', title: 'Ship patch', assignee: { id: 'ada', name: 'Ada' }, status: 'open', due: '2026-12-30' }] }),
							{ status: 200, headers: { 'content-type': 'application/json' } },
						),
					);
				}
				if ((url === `${origin}/api/tasks/t1/complete` || url === `${origin}/other-app/api/tasks/t1/complete`) && init?.method === 'POST') {
					completePostCount += 1;
					return Promise.resolve(
						new Response(JSON.stringify({ id: 't1', title: 'Ship patch', assignee: { id: 'ada', name: 'Ada' }, status: 'done', due: '2026-12-30' }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				return undefined;
			},
		});

		const addonId = `app:${origin}#site-tasklet-addon`;
		const previewId = `app:${origin}#site-tasklet-preview`;
		const otherAddonId = `app:${origin}#other-app-addon`;

		// Approve packaged `my-tasks`, enable root Tasklet surface, approve `addonId`, and preview `previewId`.
		expect(await h.graft.handle({ type: 'approve', id: 'my-tasks' }, h.optionsSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: rootSurfaceUrl, integrity: rootSurfaceSri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: rootAddonUrl, integrity: rootAddon.sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: rootPreviewUrl, integrity: rootPreview.sri }, h.panelSender())).toMatchObject({ ok: true });
		const rows = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		const addonRow = rows.find((r) => r.id === addonId)!;
		expect(
			await h.graft.handle({ type: 'approve', id: addonId, specHash: addonRow.specHash, buildHash: addonRow.buildHash }, h.optionsSender()),
		).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'preview', id: previewId, on: true }, h.optionsSender())).toMatchObject({ ok: true });

		// Baseline: both root `app:` customizations mount on `/projects/alpha` before removal.
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(taskletPageUrl))).value as Array<{ id: string }>).map((m) => m.id).sort()).toEqual([addonId, previewId].sort());
		expect((h.sessionData.sessionGrants as Record<string, unknown> | undefined)?.[addonId]).toBeDefined();
		expect((h.localData.previews as Record<string, unknown> | undefined)?.[previewId]).toBeDefined();

		// Remove root site surface -> MUST atomically revoke grants, sessionGrants, and previews for matching `app:` customizations!
		expect(await h.graft.handle({ type: 'remove-site-surface', origin }, h.optionsSender())).toMatchObject({ ok: true });
		const customizationsAfterRemove = h.localData.customizations as Record<string, Installed>;
		expect(customizationsAfterRemove[addonId]).toBeDefined();
		expect(customizationsAfterRemove[addonId]!.grant).toBeNull();
		expect(customizationsAfterRemove[addonId]!.approvedAt).toBeUndefined();
		expect(customizationsAfterRemove[addonId]!.triggerGrants).toBeUndefined();
		expect(customizationsAfterRemove[addonId]!.previous).toBeUndefined();
		expect((h.sessionData.sessionGrants as Record<string, unknown> | undefined)?.[addonId]).toBeUndefined();
		expect((h.localData.previews as Record<string, unknown> | undefined)?.[previewId]).toBeUndefined();

		// Enable brand-new `/other-app` surface on the same origin (100% real API flow, zero manual storage edits).
		permitted.add('http://127.0.0.1/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: otherSurfaceUrl, integrity: otherAppSurfaceSri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: otherAddonUrl, integrity: otherAppAddon.sri }, h.panelSender())).toMatchObject({ ok: true });
		const otherRow = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>).find((r) => r.id === otherAddonId)!;
		expect(await h.graft.handle({ type: 'approve', id: otherAddonId, specHash: otherRow.specHash, buildHash: otherRow.buildHash }, h.optionsSender())).toMatchObject({ ok: true });

		const assertStrictOtherAppIsolation = async (label: string) => {
			// Dynamic content script MUST stay strictly scoped to `/other-app` (NEVER widened to `/*`).
			expect(h.registeredScripts.get(siteContentScriptId(origin))?.matches, `${label}: matches`).toEqual([
				'http://127.0.0.1/other-app',
				'http://127.0.0.1/other-app/*',
			]);
			// `/projects/alpha` MUST fall through cleanly to packaged Tasklet (`my-tasks`) with ZERO `app:` resurrection!
			const taskletMounts = (await h.graft.handle({ type: 'mounts' }, h.contentSender(taskletPageUrl))).value as Array<{ id: string }>;
			expect(taskletMounts.map((m) => m.id), `${label}: tasklet mounts`).toEqual(['my-tasks']);
			expect((await h.graft.handle({ type: 'render', id: addonId }, h.contentSender(taskletPageUrl))).ok, `${label}: render addonId`).toBe(false);
			expect((await h.graft.handle({ type: 'render', id: previewId }, h.contentSender(taskletPageUrl))).ok, `${label}: render previewId`).toBe(false);
			const postsBefore = completePostCount;
			expect(
				(await h.graft.handle({ type: 'act', id: addonId, key: `${addonId}:t0:0:t1`, userActivated: true }, h.contentSender(taskletPageUrl))).ok,
				`${label}: act addonId`,
			).toBe(false);
			expect(completePostCount, `${label}: no POST from removed app:`).toBe(postsBefore);

			const myTasksRender = await h.graft.handle({ type: 'render', id: 'my-tasks' }, h.contentSender(taskletPageUrl));
			expect(myTasksRender.ok, `${label}: render my-tasks`).toBe(true);
			const myTasksAct = await h.graft.handle({ type: 'act', id: 'my-tasks', key: 'my-tasks:t0:0:t1', userActivated: true }, h.contentSender(taskletPageUrl));
			expect(myTasksAct.ok, `${label}: act my-tasks`).toBe(true);

			// `/other-app/projects/alpha` MUST mount ONLY `/other-app`'s own customization.
			const otherMounts = (await h.graft.handle({ type: 'mounts' }, h.contentSender(`${origin}/other-app/projects/alpha`))).value as Array<{ id: string }>;
			expect(otherMounts.map((m) => m.id), `${label}: other-app mounts`).toEqual([otherAddonId]);
		};

		await assertStrictOtherAppIsolation('post-removal real flow');

		// Defense-in-depth: even if old root `app:` records had live grants/previews restored while `/other-app` is enabled,
		// `resolveAppSurfaceFor` basePath containment STILL prevents script widening and Tasklet hijacking!
		const savedAddon = customizationsAfterRemove[addonId]!;
		const savedPreview = customizationsAfterRemove[previewId]!;
		customizationsAfterRemove[addonId] = { ...savedAddon, grant: [...savedAddon.manifest.permissions], grantScope: 'persistent' };
		h.localData.previews = {
			[previewId]: { until: Date.now() + 60_000, specHash: savedPreview.specHash, buildHash: savedPreview.verification.build },
		};
		// Re-run syncDynamicContentScripts via disable + enable of `/other-app`.
		expect(await h.graft.handle({ type: 'disable-site-surface', origin }, h.optionsSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'enable-site-surface', origin }, h.optionsSender())).toMatchObject({ ok: true });
		await assertStrictOtherAppIsolation('defense-in-depth with restored root grants/previews');
	});

	it('isolates multi-tenant HTTPS basePaths (/app1 removed -> /app2 enabled) and revokes grants/previews per privacy mode', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const httpsOrigin = 'https://pages.example';

		const makeTenantSurface = async (basePath: string, appIdSlug: string, title: string) => {
			const raw = structuredClone(s.surfaceV1);
			delete raw.hash;
			const model = raw.model as {
				app: { id: string; title: string; origins: string[]; basePath?: string };
				anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
				viewer: { binding: { path: string }; role: string };
			};
			model.app.id = appIdSlug;
			model.app.title = title;
			model.app.origins = [`${httpsOrigin}/*`];
			model.app.basePath = basePath;
			for (const anchor of Object.values(model.anchors)) {
				anchor.pages = anchor.pages.map((p) => `${basePath}${p}`);
			}
			model.viewer.binding.path = `${basePath}${model.viewer.binding.path}`;
			for (const cap of Object.values(raw.capabilities) as Array<{ binding?: { path: string } }>) {
				if (cap.binding) {
					cap.binding.path = `${basePath}${cap.binding.path}`;
				}
			}
			const json = JSON.stringify(raw);
			const validated = await validateSiteSurface(encode(json), httpsOrigin);
			return { json, sri: await computeIntegrity(encode(json)), surface: validated.surface };
		};

		const makeTenantBundle = async (specId: string, title: string, surface: Surface) => {
			const specSource = `---
graft: 1
id: ${specId}
host: browser
mount:
  slot: board.sidebar
  title: ${title}
permissions:
  - issues:read
audience:
  - maintainer
---

# ${title}

Shows open board issues.

## Acceptance criteria

- Shows open issues {#open-issues}
`;
			const spec = validateSpec(specSource, { surface }).spec!;
			const specHash = await hashSpec(specSource);
			const build: Build = {
				graft: 1,
				spec: { id: spec.manifest.id, hash: specHash },
				surface: { host: 'browser', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'board.sidebar', title },
				data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
				events: {},
				ui: {
					protocol: PROTOCOL,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['table'] },
						{
							id: 'table',
							component: 'Table',
							rows: { '@path': '/open/issues' },
							empty: 'No open issues.',
							fields: [{ id: 'title', label: 'Issue', primary: true }],
						},
					],
				},
				checks: [
					{
						criterion: 'open-issues',
						fixtures: {
							users: [{ as: 'alice', role: 'maintainer' }],
							slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
							issues: [{ id: 'i1', board: 'core', title: 'Fix tenant leak', status: 'open', priority: 'high', assignee: 'alice' }],
						},
						view_as: 'alice',
						expect: [{ rows: ['Fix tenant leak'] }],
					},
				],
				refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, surface, browserA2UIFormat);
			const [ver] = await verifyInContractSandbox([{ build, spec, surface }]);
			expect(ver?.passed).toBe(true);
			const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
			return { bundleJson, sri: await computeIntegrity(encode(bundleJson)) };
		};

		const app1Surf = await makeTenantSurface('/app1', 'tenant-app1', 'Tenant App 1');
		const app2Surf = await makeTenantSurface('/app2', 'tenant-app2', 'Tenant App 2');
		const app1Widget = await makeTenantBundle('app1-widget', 'App 1 Widget', app1Surf.surface);
		const app1Preview = await makeTenantBundle('app1-preview', 'App 1 Preview', app1Surf.surface);
		const app2Widget = await makeTenantBundle('app2-widget', 'App 2 Widget', app2Surf.surface);

		const app1SurfaceUrl = `${httpsOrigin}/app1/graft/surface.json`;
		const app1WidgetUrl = `${httpsOrigin}/app1/graft/widget.bundle.json`;
		const app1PreviewUrl = `${httpsOrigin}/app1/graft/preview.bundle.json`;
		const app2SurfaceUrl = `${httpsOrigin}/app2/graft/surface.json`;
		const app2WidgetUrl = `${httpsOrigin}/app2/graft/widget.bundle.json`;

		const app1Tab: TabStub = {
			id: 1,
			url: `${httpsOrigin}/app1/boards/core`,
			links: [
				{ kind: 'surface', href: '/app1/graft/surface.json', integrity: app1Surf.sri, title: 'Tenant App 1' },
				{ kind: 'bundle', href: '/app1/graft/widget.bundle.json', integrity: app1Widget.sri, title: 'App 1 Widget' },
				{ kind: 'bundle', href: '/app1/graft/preview.bundle.json', integrity: app1Preview.sri, title: 'App 1 Preview' },
			],
		};
		const app2Tab: TabStub = {
			id: 2,
			url: `${httpsOrigin}/app2/boards/core`,
			links: [
				{ kind: 'surface', href: '/app2/graft/surface.json', integrity: app2Surf.sri, title: 'Tenant App 2' },
				{ kind: 'bundle', href: '/app2/graft/widget.bundle.json', integrity: app2Widget.sri, title: 'App 2 Widget' },
			],
		};
		const incApp1Tab: TabStub = {
			id: 3,
			url: `${httpsOrigin}/app1/boards/core`,
			incognito: true,
			links: app1Tab.links,
		};

		const permitted = new Set<string>(['https://pages.example/*']);
		const h = await createBackgroundHarness({
			permittedOrigins: permitted,
			files: {
				[app1SurfaceUrl]: app1Surf.json,
				[app1WidgetUrl]: app1Widget.bundleJson,
				[app1PreviewUrl]: app1Preview.bundleJson,
				[app2SurfaceUrl]: app2Surf.json,
				[app2WidgetUrl]: app2Widget.bundleJson,
			},
			tabs: [app1Tab, app2Tab, incApp1Tab],
			onFetch: (url) => {
				if (url === `${httpsOrigin}/app1/api/me` || url === `${httpsOrigin}/app2/api/me`) {
					return Promise.resolve(new Response(JSON.stringify({ id: 'alice', name: 'Alice', role: 'maintainer' }), { status: 200, headers: { 'content-type': 'application/json' } }));
				}
				if (url.startsWith(`${httpsOrigin}/app1/api/boards/core/issues`) || url.startsWith(`${httpsOrigin}/app2/api/boards/core/issues`)) {
					return Promise.resolve(
						new Response(JSON.stringify({ issues: [{ id: 'i1', title: 'Fix tenant leak', status: 'open', priority: 'high', assignee: 'alice' }] }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				return undefined;
			},
		});

		const app1WidgetId = `app:${httpsOrigin}#app1-widget`;
		const app1PreviewId = `app:${httpsOrigin}#app1-preview`;
		const app2WidgetId = `app:${httpsOrigin}#app2-widget`;

		// Enable `/app1` in both normal and incognito modes, approve `app1-widget` and preview `app1-preview`.
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: app1SurfaceUrl, integrity: app1Surf.sri }, h.panelSender(false))).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: app1WidgetUrl, integrity: app1Widget.sri }, h.panelSender(false))).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: app1PreviewUrl, integrity: app1Preview.sri }, h.panelSender(false))).toMatchObject({ ok: true });
		const app1Row = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; incognito?: boolean }>).find(
			(r) => r.id === app1WidgetId && !r.incognito,
		)!;
		expect(await h.graft.handle({ type: 'approve', id: app1WidgetId, specHash: app1Row.specHash, buildHash: app1Row.buildHash }, h.optionsSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'preview', id: app1PreviewId, on: true }, h.optionsSender())).toMatchObject({ ok: true });

		// Also enable & approve `/app1` in incognito mode so we verify privacy-mode separation during removal.
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 3, url: app1SurfaceUrl, integrity: app1Surf.sri }, h.panelSender(true))).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 3, kind: 'bundle', url: app1WidgetUrl, integrity: app1Widget.sri }, h.panelSender(true))).toMatchObject({ ok: true });
		const incApp1Row = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; incognito?: boolean }>).find(
			(r) => r.id === app1WidgetId && r.incognito,
		)!;
		expect(
			await h.graft.handle({ type: 'approve', id: app1WidgetId, specHash: incApp1Row.specHash, buildHash: incApp1Row.buildHash, incognito: true }, h.optionsSender()),
		).toMatchObject({ ok: true });

		// Baseline: `/app1/boards/core` mounts & renders `app1-widget` cleanly.
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${httpsOrigin}/app1/boards/core`))).value as Array<{ id: string }>).map((m) => m.id).sort()).toEqual(
			[app1PreviewId, app1WidgetId].sort(),
		);
		expect((await h.graft.handle({ type: 'render', id: app1WidgetId }, h.contentSender(`${httpsOrigin}/app1/boards/core`))).ok).toBe(true);

		// Remove normal `/app1` site surface -> revokes normal persistent grant & preview, leaves incognito intact!
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		expect((h.localData.customizations as Record<string, Installed>)[app1WidgetId]?.grant).toBeNull();
		expect((h.localData.previews as Record<string, unknown> | undefined)?.[app1PreviewId]).toBeUndefined();
		expect((h.sessionData.incognitoCustomizations as Record<string, Installed>)[app1WidgetId]?.grant).toEqual(['issues:read']);

		// Remove incognito `/app1` site surface -> revokes incognito grant cleanly too.
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });
		expect((h.sessionData.incognitoCustomizations as Record<string, Installed>)[app1WidgetId]?.grant).toBeNull();

		// Enable `/app2` in normal mode.
		permitted.add('https://pages.example/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: app2SurfaceUrl, integrity: app2Surf.sri }, h.panelSender(false))).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: app2WidgetUrl, integrity: app2Widget.sri }, h.panelSender(false))).toMatchObject({ ok: true });
		const app2Row = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; incognito?: boolean }>).find(
			(r) => r.id === app2WidgetId && !r.incognito,
		)!;
		expect(await h.graft.handle({ type: 'approve', id: app2WidgetId, specHash: app2Row.specHash, buildHash: app2Row.buildHash }, h.optionsSender())).toMatchObject({ ok: true });

		const assertStrictApp2Isolation = async (label: string) => {
			expect(h.registeredScripts.get(siteContentScriptId(httpsOrigin))?.matches, `${label}: matches`).toEqual([
				'https://pages.example/app2',
				'https://pages.example/app2/*',
			]);
			expect((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${httpsOrigin}/app1/boards/core`))).value, `${label}: /app1 mounts`).toEqual([]);
			expect((await h.graft.handle({ type: 'render', id: app1WidgetId }, h.contentSender(`${httpsOrigin}/app1/boards/core`))).ok, `${label}: render app1-widget`).toBe(false);
			expect((await h.graft.handle({ type: 'render', id: app1PreviewId }, h.contentSender(`${httpsOrigin}/app1/boards/core`))).ok, `${label}: render app1-preview`).toBe(false);
			expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${httpsOrigin}/app2/boards/core`))).value as Array<{ id: string }>).map((m) => m.id), `${label}: /app2 mounts`).toEqual([
				app2WidgetId,
			]);
			expect((await h.graft.handle({ type: 'render', id: app2WidgetId }, h.contentSender(`${httpsOrigin}/app2/boards/core`))).ok, `${label}: render app2-widget`).toBe(true);
		};

		await assertStrictApp2Isolation('post-removal multi-tenant flow');

		// Defense-in-depth: even if `app1-widget` had a persistent grant restored directly in storage, `/app2` containment blocks it!
		const storedApp1 = (h.localData.customizations as Record<string, Installed>)[app1WidgetId]!;
		(h.localData.customizations as Record<string, Installed>)[app1WidgetId] = { ...storedApp1, grant: ['issues:read'] };
		expect(await h.graft.handle({ type: 'disable-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'enable-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		await assertStrictApp2Isolation('defense-in-depth with restored app1 grant');
	});

	it('strips staged updates and matching compileIntents on remove-site-surface and blocks stale root approve-staged from hijacking /other-app or Tasklet (Attack A)', async () => {
		const taskletRawText = await readFile(`${repo}hosts/chrome-extension/adapter/surfaces/tasklet.json`, 'utf8');
		const taskletSurf = JSON.parse(taskletRawText) as Surface;
		const myTasksBundle = JSON.parse(await readFile(`${repo}examples/chrome-extension/bundles/my-tasks.json`, 'utf8')) as CustomizationBundle;
		const openPagesBundleText = await readFile(`${repo}examples/browser/bundles/open-pages.json`, 'utf8');
		const openPagesSri = await computeIntegrity(encode(openPagesBundleText));
		const origin = 'http://127.0.0.1';
		const taskletPageUrl = `${origin}/projects/alpha`;

		const buildTaskletAddon = async (id: string, title: string, surface: Surface, labelSuffix = '') => {
			const specSource = `---
graft: 1
id: ${id}
host: browser
mount:
  slot: project.sidebar
  title: ${title}
permissions:
  - tasks:read
  - tasks.status:write
audience:
  - member
---

# ${title}

Lists open tasks in the sidebar${labelSuffix ? ` (${labelSuffix})` : ''}.

## Acceptance criteria

- Lists open tasks {#open-tasks}
`;
			const spec = validateSpec(specSource, { surface }).spec!;
			const specHash = await hashSpec(specSource);
			const build: Build = {
				graft: 1,
				spec: { id: spec.manifest.id, hash: specHash },
				surface: { host: 'browser', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'project.sidebar', title },
				data: { tasks: { call: 'tasks.list', input: { project: { $slot: 'project.id' }, status: 'open' } } },
				events: { done_task: { call: 'tasks.complete', input: { id: { $context: 'id' } }, then: ['remove-row:tasks'] } },
				ui: {
					protocol: PROTOCOL,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['table'] },
						{
							id: 'table',
							component: 'Table',
							rows: { '@path': '/tasks/tasks' },
							empty: `No open tasks${labelSuffix ? ` (${labelSuffix})` : ''}.`,
							fields: [{ id: 'title', label: 'Task', primary: true }],
							rowActions: [
								{
									id: 'complete',
									label: 'Complete',
									variant: 'primary',
									visible: { '@call': 'can', args: { scope: 'tasks.status:write' } },
									action: { event: { name: 'done_task', context: { id: { '@path': 'id' } } } },
								},
							],
						},
					],
				},
				checks: [
					{
						criterion: 'open-tasks',
						fixtures: {
							users: [{ as: 'ada', role: 'member' }],
							slots: { 'project.sidebar': [{ project: { id: 'alpha' } }] },
							tasks: [{ id: 't1', project: 'alpha', title: 'Ship patch', assignee: { id: 'ada', name: 'Ada' }, status: 'open', due: '2026-12-30' }],
						},
						view_as: 'ada',
						expect: [{ rows: ['Ship patch'] }],
					},
				],
				refs: { slot: 'project.sidebar', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, surface, browserA2UIFormat);
			const [ver] = await verifyInContractSandbox([{ build, spec, surface }]);
			expect(ver?.passed).toBe(true);
			const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
			return { bundleJson, sri: await computeIntegrity(encode(bundleJson)) };
		};

		const rootV1 = await buildTaskletAddon('site-tasklet-addon', 'Site Tasklet Addon v1', taskletSurf, 'v1');
		const rootV2 = await buildTaskletAddon('site-tasklet-addon', 'Site Tasklet Addon v2', taskletSurf, 'v2');
		const rootUnapproved = await buildTaskletAddon('site-tasklet-unapproved', 'Site Tasklet Unapproved', taskletSurf, 'u1');

		// Create disjoint `/other-app` surface on the same origin.
		const otherAppSurfaceRaw = structuredClone(taskletSurf);
		delete otherAppSurfaceRaw.hash;
		const otherModel = otherAppSurfaceRaw.model as {
			app: { id: string; title: string; origins: string[]; basePath?: string };
			anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
			viewer: { binding: { path: string }; role: string };
		};
		otherModel.app.id = 'other-app';
		otherModel.app.title = 'Other App';
		otherModel.app.basePath = '/other-app';
		for (const anchor of Object.values(otherModel.anchors)) {
			anchor.pages = anchor.pages.map((p) => `/other-app${p}`);
		}
		otherModel.viewer.binding.path = `/other-app${otherModel.viewer.binding.path}`;
		for (const cap of Object.values(otherAppSurfaceRaw.capabilities) as Array<{ binding?: { path: string } }>) {
			if (cap.binding) {
				cap.binding.path = `/other-app${cap.binding.path}`;
			}
		}
		const otherAppSurfaceJson = JSON.stringify(otherAppSurfaceRaw);
		const otherAppValidated = await validateSiteSurface(encode(otherAppSurfaceJson), origin);
		const otherAppSurfaceSri = await computeIntegrity(encode(otherAppSurfaceJson));
		const otherAppAddon = await buildTaskletAddon('other-app-addon', 'Other App Addon', otherAppValidated.surface);

		const rootSurfaceUrl = `${origin}/graft/surface.json`;
		const rootV1Url = `${origin}/graft/site-tasklet-addon-v1.bundle.json`;
		const rootV2Url = `${origin}/graft/site-tasklet-addon-v2.bundle.json`;
		const rootUnapprovedUrl = `${origin}/graft/site-tasklet-unapproved.bundle.json`;
		const siteOfferUrl = `${origin}/graft/open-pages.bundle.json`;
		const otherSurfaceUrl = `${origin}/other-app/graft/surface.json`;
		const otherAddonUrl = `${origin}/other-app/graft/other-app-addon.bundle.json`;
		const rootSurfaceSri = await computeIntegrity(encode(taskletRawText));

		const rootTab: TabStub = {
			id: 1,
			url: taskletPageUrl,
			links: [
				{ kind: 'surface', href: '/graft/surface.json', integrity: rootSurfaceSri, title: 'Root Tasklet Surface' },
				{ kind: 'bundle', href: '/graft/site-tasklet-addon-v1.bundle.json', integrity: rootV1.sri, title: 'Site Tasklet Addon v1' },
				{ kind: 'bundle', href: '/graft/site-tasklet-addon-v2.bundle.json', integrity: rootV2.sri, title: 'Site Tasklet Addon v2' },
				{ kind: 'bundle', href: '/graft/site-tasklet-unapproved.bundle.json', integrity: rootUnapproved.sri, title: 'Site Tasklet Unapproved' },
				{ kind: 'bundle', href: '/graft/open-pages.bundle.json', integrity: openPagesSri, title: 'Open Pages' },
			],
		};
		const otherTab: TabStub = {
			id: 2,
			url: `${origin}/other-app/projects/alpha`,
			links: [
				{ kind: 'surface', href: '/other-app/graft/surface.json', integrity: otherAppSurfaceSri, title: 'Other App' },
				{ kind: 'bundle', href: '/other-app/graft/other-app-addon.bundle.json', integrity: otherAppAddon.sri, title: 'Other App Addon' },
			],
		};

		const permitted = new Set<string>(['http://127.0.0.1/*']);
		let completePostCount = 0;
		const h = await createBackgroundHarness({
			permittedOrigins: permitted,
			packagedBundles: [myTasksBundle],
			onTabSendMessage: () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')),
			files: {
				[rootSurfaceUrl]: taskletRawText,
				[rootV1Url]: rootV1.bundleJson,
				[rootV2Url]: rootV2.bundleJson,
				[rootUnapprovedUrl]: rootUnapproved.bundleJson,
				[siteOfferUrl]: openPagesBundleText,
				[otherSurfaceUrl]: otherAppSurfaceJson,
				[otherAddonUrl]: otherAppAddon.bundleJson,
			},
			tabs: [rootTab, otherTab],
			onFetch: (url, init) => {
				if (url === `${origin}/api/me` || url === `${origin}/other-app/api/me`) {
					return Promise.resolve(new Response(JSON.stringify({ id: 'ada', name: 'Ada', role: 'member' }), { status: 200, headers: { 'content-type': 'application/json' } }));
				}
				if (url.startsWith(`${origin}/api/projects/alpha/tasks`) || url.startsWith(`${origin}/other-app/api/projects/alpha/tasks`)) {
					return Promise.resolve(
						new Response(
							JSON.stringify({ tasks: [{ id: 't1', title: 'Ship patch', assignee: { id: 'ada', name: 'Ada' }, status: 'open', due: '2026-12-30' }] }),
							{ status: 200, headers: { 'content-type': 'application/json' } },
						),
					);
				}
				if ((url === `${origin}/api/tasks/t1/complete` || url === `${origin}/other-app/api/tasks/t1/complete`) && init?.method === 'POST') {
					completePostCount += 1;
					return Promise.resolve(
						new Response(JSON.stringify({ id: 't1', title: 'Ship patch', assignee: { id: 'ada', name: 'Ada' }, status: 'done', due: '2026-12-30' }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				return undefined;
			},
		});

		const addonId = `app:${origin}#site-tasklet-addon`;
		const unapprovedId = `app:${origin}#site-tasklet-unapproved`;
		const siteOfferId = `site:${origin}#open-pages`;
		const otherAddonId = `app:${origin}#other-app-addon`;

		// 1. Approve packaged my-tasks, enable root Tasklet, approve addon v1, stage addon v2 via real panel-offer-add,
		// install unapproved addon, and install + approve a site: offer on the same origin.
		expect(await h.graft.handle({ type: 'approve', id: 'my-tasks' }, h.optionsSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: rootSurfaceUrl, integrity: rootSurfaceSri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: rootV1Url, integrity: rootV1.sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: rootUnapprovedUrl, integrity: rootUnapproved.sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: siteOfferUrl, integrity: openPagesSri }, h.panelSender())).toMatchObject({ ok: true });
		const rows1 = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		const addonRow1 = rows1.find((r) => r.id === addonId)!;
		const siteOfferRow = rows1.find((r) => r.id === siteOfferId)!;
		expect(
			await h.graft.handle({ type: 'approve', id: addonId, specHash: addonRow1.specHash, buildHash: addonRow1.buildHash, persistLoopback: true }, h.optionsSender()),
		).toMatchObject({ ok: true });
		expect(
			await h.graft.handle({ type: 'approve', id: siteOfferId, specHash: siteOfferRow.specHash, buildHash: siteOfferRow.buildHash, persistLoopback: true }, h.optionsSender()),
		).toMatchObject({ ok: true });

		// Stage v2 onto approved addon via real panel-offer-add.
		const stageV2Res = await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: rootV2Url, integrity: rootV2.sri }, h.panelSender());
		expect(stageV2Res).toMatchObject({ ok: true, value: { id: addonId, status: 'staged' } });

		const savedStagedRoot = structuredClone((h.localData.customizations as Record<string, Installed>)[addonId]!.staged!);
		expect(savedStagedRoot).toBeDefined();
		expect(savedStagedRoot.surfaceSnapshot?.hash).toBe(taskletSurf.hash);

		// Also attach a staged update onto the unapproved `app:` customization (as stageAppSurfaceMigration produces)
		// and onto the `site:` offer, plus 3 compileIntents (matching normal browser, chrome site:, incognito browser).
		const custsBefore = h.localData.customizations as Record<string, Installed>;
		custsBefore[unapprovedId] = { ...custsBefore[unapprovedId]!, staged: structuredClone(savedStagedRoot) };
		const siteStagedMarker = {
			title: custsBefore[siteOfferId]!.title,
			source: custsBefore[siteOfferId]!.source,
			manifest: custsBefore[siteOfferId]!.manifest,
			specHash: custsBefore[siteOfferId]!.specHash,
			build: custsBefore[siteOfferId]!.build,
			verification: custsBefore[siteOfferId]!.verification,
			buildSource: 'bundle' as const,
			stagedAt: new Date().toISOString(),
			reason: 'offer-update' as const,
		};
		custsBefore[siteOfferId] = { ...custsBefore[siteOfferId]!, staged: siteStagedMarker };
		const now = Date.now();
		const baseIntent = {
			origin,
			specId: 'demo',
			title: 'Demo',
			source: 'demo',
			specHash: 'sha256:demo',
			permissions: [],
			criteria: [],
			offer: { kind: 'spec' as const, url: `${origin}/graft/demo.md`, integrity: 'sha384-demo' },
			createdAt: now,
			expiresAt: now + 60_000,
		};
		h.sessionData.compileIntents = {
			'intent-app-normal': { ...baseIntent, token: 'intent-app-normal', host: 'browser', incognito: false },
			'intent-site-normal': { ...baseIntent, token: 'intent-site-normal', host: 'chrome', incognito: false },
			'intent-app-inc': { ...baseIntent, token: 'intent-app-inc', host: 'browser', incognito: true },
		} satisfies Record<string, StagedCompileIntent>;

		// 2. Call remove-site-surface -> MUST atomically strip `staged` on BOTH approved & unapproved `app:` customizations
		// AND prune matching `compileIntents`, while leaving `site:` offer (grant + staged) and other compileIntents intact!
		expect(await h.graft.handle({ type: 'remove-site-surface', origin }, h.optionsSender())).toMatchObject({ ok: true });
		const custsAfter = h.localData.customizations as Record<string, Installed>;
		expect(custsAfter[addonId]!.grant).toBeNull();
		expect(custsAfter[addonId]!.staged).toBeUndefined();
		expect(custsAfter[unapprovedId]!.grant).toBeNull();
		expect(custsAfter[unapprovedId]!.staged).toBeUndefined();
		expect(custsAfter[siteOfferId]!.grant).toEqual(custsBefore[siteOfferId]!.grant);
		expect(custsAfter[siteOfferId]!.staged).toBeDefined();
		const remainingIntents = h.sessionData.compileIntents as Record<string, StagedCompileIntent>;
		expect(remainingIntents['intent-app-normal']).toBeUndefined();
		expect(remainingIntents['intent-site-normal']).toBeDefined();
		expect(remainingIntents['intent-app-inc']).toBeDefined();

		// 3. Defense-in-depth with NO stored site surface: re-inject stale root `staged` -> approve-staged MUST fail closed!
		custsAfter[addonId] = { ...custsAfter[addonId]!, staged: structuredClone(savedStagedRoot) };
		const approveNoSite = await h.graft.handle(
			{ type: 'approve-staged', id: addonId, specHash: savedStagedRoot.specHash, buildHash: savedStagedRoot.verification.build! },
			h.optionsSender(),
		);
		expect(approveNoSite.ok).toBe(false);
		expect((h.localData.customizations as Record<string, Installed>)[addonId]!.grant).toBeNull();
		expect(h.localData.siteSurfaces).toEqual({});

		// 4. Defense-in-depth with `/other-app` enabled and ZERO customizations on `/other-app` (othersStillOnActiveSurface === false):
		permitted.add('http://127.0.0.1/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: otherSurfaceUrl, integrity: otherAppSurfaceSri }, h.panelSender())).toMatchObject({ ok: true });
		h.executedScriptFiles.length = 0;

		const approveHijackZero = await h.graft.handle(
			{ type: 'approve-staged', id: addonId, specHash: savedStagedRoot.specHash, buildHash: savedStagedRoot.verification.build! },
			h.optionsSender(),
		);
		expect(approveHijackZero.ok).toBe(false);
		expect(((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[origin])?.basePath).toBe('/other-app');
		expect(h.registeredScripts.get(siteContentScriptId(origin))?.matches).toEqual([
			'http://127.0.0.1/other-app',
			'http://127.0.0.1/other-app/*',
		]);
		expect(h.executedScriptFiles.filter((e) => e.tabId === 1)).toEqual([]);
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(taskletPageUrl))).value as Array<{ id: string }>).map((m) => m.id)).toEqual(['my-tasks']);
		expect((await h.graft.handle({ type: 'render', id: 'my-tasks' }, h.contentSender(taskletPageUrl))).ok).toBe(true);
		expect((await h.graft.handle({ type: 'render', id: addonId }, h.contentSender(taskletPageUrl))).ok).toBe(false);
		const postsBefore = completePostCount;
		expect((await h.graft.handle({ type: 'act', id: addonId, key: `${addonId}:t0:0:t1`, userActivated: true }, h.contentSender(taskletPageUrl))).ok).toBe(false);
		expect(completePostCount).toBe(postsBefore);

		// 5. Defense-in-depth with an existing `/other-app` customization installed (othersStillOnActiveSurface === true):
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: otherAddonUrl, integrity: otherAppAddon.sri }, h.panelSender())).toMatchObject({ ok: true });
		const otherRow = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>).find((r) => r.id === otherAddonId)!;
		expect(await h.graft.handle({ type: 'approve', id: otherAddonId, specHash: otherRow.specHash, buildHash: otherRow.buildHash }, h.optionsSender())).toMatchObject({ ok: true });
		h.executedScriptFiles.length = 0;

		const approveHijackWithSibling = await h.graft.handle(
			{ type: 'approve-staged', id: addonId, specHash: savedStagedRoot.specHash, buildHash: savedStagedRoot.verification.build! },
			h.optionsSender(),
		);
		expect(approveHijackWithSibling.ok).toBe(false);
		expect(h.executedScriptFiles.filter((e) => e.tabId === 1)).toEqual([]);
		expect((h.localData.customizations as Record<string, Installed>)[addonId]!.grant).toBeNull();
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(taskletPageUrl))).value as Array<{ id: string }>).map((m) => m.id)).toEqual(['my-tasks']);
	});

	it('isolates staged and rollback stripping per privacy mode and blocks stale /app1 staged or previous from hijacking /app2 in normal and incognito modes (Attack B)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const httpsOrigin = 'https://pages.example';

		const makeTenantSurface = async (basePath: string, appIdSlug: string, title: string) => {
			const raw = structuredClone(s.surfaceV1);
			delete raw.hash;
			const model = raw.model as {
				app: { id: string; title: string; origins: string[]; basePath?: string };
				anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
				viewer: { binding: { path: string }; role: string };
			};
			model.app.id = appIdSlug;
			model.app.title = title;
			model.app.origins = [`${httpsOrigin}/*`];
			model.app.basePath = basePath;
			for (const anchor of Object.values(model.anchors)) {
				anchor.pages = anchor.pages.map((p) => `${basePath}${p}`);
			}
			model.viewer.binding.path = `${basePath}${model.viewer.binding.path}`;
			for (const cap of Object.values(raw.capabilities) as Array<{ binding?: { path: string } }>) {
				if (cap.binding) {
					cap.binding.path = `${basePath}${cap.binding.path}`;
				}
			}
			const json = JSON.stringify(raw);
			const validated = await validateSiteSurface(encode(json), httpsOrigin);
			return { json, sri: await computeIntegrity(encode(json)), surface: validated.surface };
		};

		const makeTenantBundle = async (specId: string, title: string, surface: Surface, rev: string) => {
			const specSource = `---
graft: 1
id: ${specId}
host: browser
mount:
  slot: board.sidebar
  title: ${title}
permissions:
  - issues:read
audience:
  - maintainer
---

# ${title}

Shows open board issues (${rev}).

## Acceptance criteria

- Shows open issues {#open-issues}
`;
			const spec = validateSpec(specSource, { surface }).spec!;
			const specHash = await hashSpec(specSource);
			const build: Build = {
				graft: 1,
				spec: { id: spec.manifest.id, hash: specHash },
				surface: { host: 'browser', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'board.sidebar', title },
				data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
				events: {},
				ui: {
					protocol: PROTOCOL,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['table'] },
						{
							id: 'table',
							component: 'Table',
							rows: { '@path': '/open/issues' },
							empty: `No open issues (${rev}).`,
							fields: [{ id: 'title', label: 'Issue', primary: true }],
						},
					],
				},
				checks: [
					{
						criterion: 'open-issues',
						fixtures: {
							users: [{ as: 'alice', role: 'maintainer' }],
							slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
							issues: [{ id: 'i1', board: 'core', title: 'Fix tenant leak', status: 'open', priority: 'high', assignee: 'alice' }],
						},
						view_as: 'alice',
						expect: [{ rows: ['Fix tenant leak'] }],
					},
				],
				refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, surface, browserA2UIFormat);
			const [ver] = await verifyInContractSandbox([{ build, spec, surface }]);
			expect(ver?.passed).toBe(true);
			const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
			return { bundleJson, sri: await computeIntegrity(encode(bundleJson)) };
		};

		const app1Surf = await makeTenantSurface('/app1', 'tenant-app1', 'Tenant App 1');
		const app2Surf = await makeTenantSurface('/app2', 'tenant-app2', 'Tenant App 2');
		const app1W1 = await makeTenantBundle('app1-widget', 'App 1 Widget v1', app1Surf.surface, 'v1');
		const app1W2 = await makeTenantBundle('app1-widget', 'App 1 Widget v2', app1Surf.surface, 'v2');
		const app1PrevV1 = await makeTenantBundle('app1-prev', 'App 1 Prev v1', app1Surf.surface, 'p1');
		const app1PrevV2 = await makeTenantBundle('app1-prev', 'App 1 Prev v2', app1Surf.surface, 'p2');

		const app1SurfaceUrl = `${httpsOrigin}/app1/graft/surface.json`;
		const app1W1Url = `${httpsOrigin}/app1/graft/widget-v1.bundle.json`;
		const app1W2Url = `${httpsOrigin}/app1/graft/widget-v2.bundle.json`;
		const app1PrevV1Url = `${httpsOrigin}/app1/graft/prev-v1.bundle.json`;
		const app1PrevV2Url = `${httpsOrigin}/app1/graft/prev-v2.bundle.json`;
		const app2SurfaceUrl = `${httpsOrigin}/app2/graft/surface.json`;

		const app1Links: RawOfferLink[] = [
			{ kind: 'surface', href: '/app1/graft/surface.json', integrity: app1Surf.sri, title: 'Tenant App 1' },
			{ kind: 'bundle', href: '/app1/graft/widget-v1.bundle.json', integrity: app1W1.sri, title: 'App 1 Widget v1' },
			{ kind: 'bundle', href: '/app1/graft/widget-v2.bundle.json', integrity: app1W2.sri, title: 'App 1 Widget v2' },
			{ kind: 'bundle', href: '/app1/graft/prev-v1.bundle.json', integrity: app1PrevV1.sri, title: 'App 1 Prev v1' },
			{ kind: 'bundle', href: '/app1/graft/prev-v2.bundle.json', integrity: app1PrevV2.sri, title: 'App 1 Prev v2' },
		];
		const app2Links: RawOfferLink[] = [{ kind: 'surface', href: '/app2/graft/surface.json', integrity: app2Surf.sri, title: 'Tenant App 2' }];

		const tabs: TabStub[] = [
			{ id: 1, url: `${httpsOrigin}/app1/boards/core`, incognito: false, links: app1Links },
			{ id: 2, url: `${httpsOrigin}/app2/boards/core`, incognito: false, links: app2Links },
			{ id: 3, url: `${httpsOrigin}/app1/boards/core`, incognito: true, links: app1Links },
			{ id: 4, url: `${httpsOrigin}/app2/boards/core`, incognito: true, links: app2Links },
		];

		const permitted = new Set<string>(['https://pages.example/*']);
		const h = await createBackgroundHarness({
			permittedOrigins: permitted,
			onTabSendMessage: () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')),
			files: {
				[app1SurfaceUrl]: app1Surf.json,
				[app1W1Url]: app1W1.bundleJson,
				[app1W2Url]: app1W2.bundleJson,
				[app1PrevV1Url]: app1PrevV1.bundleJson,
				[app1PrevV2Url]: app1PrevV2.bundleJson,
				[app2SurfaceUrl]: app2Surf.json,
			},
			tabs,
			onFetch: (url) => {
				if (url === `${httpsOrigin}/app1/api/me` || url === `${httpsOrigin}/app2/api/me`) {
					return Promise.resolve(new Response(JSON.stringify({ id: 'alice', name: 'Alice', role: 'maintainer' }), { status: 200, headers: { 'content-type': 'application/json' } }));
				}
				if (url.startsWith(`${httpsOrigin}/app1/api/boards/core/issues`) || url.startsWith(`${httpsOrigin}/app2/api/boards/core/issues`)) {
					return Promise.resolve(
						new Response(JSON.stringify({ issues: [{ id: 'i1', title: 'Fix tenant leak', status: 'open', priority: 'high', assignee: 'alice' }] }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				return undefined;
			},
		});

		const widgetId = `app:${httpsOrigin}#app1-widget`;
		const prevId = `app:${httpsOrigin}#app1-prev`;

		// Setup identical `/app1` state in BOTH normal (tab 1) and incognito (tab 3):
		// - `app1-widget`: approved v1 with staged v2
		// - `app1-prev`: approved v2 with `previous` pointing at v1
		for (const incognito of [false, true]) {
			const tabId = incognito ? 3 : 1;
			expect(await h.graft.handle({ type: 'panel-surface-enable', tabId, url: app1SurfaceUrl, integrity: app1Surf.sri }, h.panelSender(incognito))).toMatchObject({ ok: true });
			expect(await h.graft.handle({ type: 'panel-offer-add', tabId, kind: 'bundle', url: app1W1Url, integrity: app1W1.sri }, h.panelSender(incognito))).toMatchObject({ ok: true });
			expect(await h.graft.handle({ type: 'panel-offer-add', tabId, kind: 'bundle', url: app1PrevV1Url, integrity: app1PrevV1.sri }, h.panelSender(incognito))).toMatchObject({ ok: true });
			const listRows = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; incognito?: boolean }>;
			const wRow = listRows.find((r) => r.id === widgetId && Boolean(r.incognito) === incognito)!;
			const pRow = listRows.find((r) => r.id === prevId && Boolean(r.incognito) === incognito)!;
			expect(await h.graft.handle({ type: 'approve', id: widgetId, specHash: wRow.specHash, buildHash: wRow.buildHash, incognito }, h.optionsSender())).toMatchObject({ ok: true });
			expect(await h.graft.handle({ type: 'approve', id: prevId, specHash: pRow.specHash, buildHash: pRow.buildHash, incognito }, h.optionsSender())).toMatchObject({ ok: true });
			expect(await h.graft.handle({ type: 'panel-offer-add', tabId, kind: 'bundle', url: app1W2Url, integrity: app1W2.sri }, h.panelSender(incognito))).toMatchObject({
				ok: true,
				value: { status: 'staged' },
			});
			expect(await h.graft.handle({ type: 'panel-offer-add', tabId, kind: 'bundle', url: app1PrevV2Url, integrity: app1PrevV2.sri }, h.panelSender(incognito))).toMatchObject({
				ok: true,
				value: { status: 'staged' },
			});
			const listRows2 = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{
				id: string;
				incognito?: boolean;
				staged?: { specHash: string; buildHash: string };
			}>;
			const pStaged = listRows2.find((r) => r.id === prevId && Boolean(r.incognito) === incognito)!.staged!;
			expect(
				await h.graft.handle({ type: 'approve-staged', id: prevId, specHash: pStaged.specHash, buildHash: pStaged.buildHash, incognito }, h.optionsSender()),
			).toMatchObject({ ok: true });
		}

		const savedNormalStaged = structuredClone((h.localData.customizations as Record<string, Installed>)[widgetId]!.staged!);
		const savedIncStaged = structuredClone((h.sessionData.incognitoCustomizations as Record<string, Installed>)[widgetId]!.staged!);
		const savedNormalPrev = structuredClone((h.localData.customizations as Record<string, Installed>)[prevId]!.previous!);
		const savedIncPrev = structuredClone((h.sessionData.incognitoCustomizations as Record<string, Installed>)[prevId]!.previous!);

		// 1. Remove normal `/app1` -> strips normal `staged` & `previous` ONLY; incognito stays completely intact!
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin, incognito: false }, h.optionsSender())).toMatchObject({ ok: true });
		expect((h.localData.customizations as Record<string, Installed>)[widgetId]!.staged).toBeUndefined();
		expect((h.localData.customizations as Record<string, Installed>)[prevId]!.previous).toBeUndefined();
		expect((h.sessionData.incognitoCustomizations as Record<string, Installed>)[widgetId]!.staged).toBeDefined();
		expect((h.sessionData.incognitoCustomizations as Record<string, Installed>)[prevId]!.previous).toBeDefined();

		// 2. Remove incognito `/app1` -> strips incognito `staged` & `previous` cleanly!
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });
		expect((h.sessionData.incognitoCustomizations as Record<string, Installed>)[widgetId]!.staged).toBeUndefined();
		expect((h.sessionData.incognitoCustomizations as Record<string, Installed>)[prevId]!.previous).toBeUndefined();

		// 3. Defense-in-depth in BOTH normal AND incognito modes:
		for (const incognito of [false, true]) {
			const pool = (incognito ? h.sessionData.incognitoCustomizations : h.localData.customizations) as Record<string, Installed>;
			const stagedSnap = incognito ? savedIncStaged : savedNormalStaged;
			const prevSnap = incognito ? savedIncPrev : savedNormalPrev;
			pool[widgetId] = { ...pool[widgetId]!, staged: structuredClone(stagedSnap) };
			pool[prevId] = { ...pool[prevId]!, previous: structuredClone(prevSnap) };

			// 3a. With NO site surface stored, BOTH approve-staged AND rollback fail closed!
			expect(
				(await h.graft.handle({ type: 'approve-staged', id: widgetId, specHash: stagedSnap.specHash, buildHash: stagedSnap.verification.build!, incognito }, h.optionsSender())).ok,
			).toBe(false);
			expect((await h.graft.handle({ type: 'rollback', id: prevId, incognito }, h.optionsSender())).ok).toBe(false);

			// 3b. Enable `/app2` with ZERO customizations on `/app2`!
			permitted.add('https://pages.example/*');
			expect(
				await h.graft.handle({ type: 'panel-surface-enable', tabId: incognito ? 4 : 2, url: app2SurfaceUrl, integrity: app2Surf.sri }, h.panelSender(incognito)),
			).toMatchObject({ ok: true });
			h.executedScriptFiles.length = 0;

			// Stale `/app1` approve-staged MUST fail closed and NEVER overwrite `/app2`!
			expect(
				(await h.graft.handle({ type: 'approve-staged', id: widgetId, specHash: stagedSnap.specHash, buildHash: stagedSnap.verification.build!, incognito }, h.optionsSender())).ok,
			).toBe(false);
			// Stale `/app1` rollback MUST fail closed and NEVER overwrite `/app2`!
			expect((await h.graft.handle({ type: 'rollback', id: prevId, incognito }, h.optionsSender())).ok).toBe(false);

			const siteMap = (incognito ? h.sessionData.incognitoSiteSurfaces : h.localData.siteSurfaces) as Record<string, StoredSiteSurface>;
			expect(siteMap[httpsOrigin]?.basePath).toBe('/app2');
			expect(h.executedScriptFiles.filter((e) => e.tabId === 1 || e.tabId === 3)).toEqual([]);
			const expectedScriptId = incognito && !h.registeredScripts.has(siteContentScriptId(httpsOrigin))
				? privateSiteContentScriptId(httpsOrigin)
				: siteContentScriptId(httpsOrigin);
			expect(h.registeredScripts.get(expectedScriptId)?.matches).toEqual([
				'https://pages.example/app2',
				'https://pages.example/app2/*',
			]);
			expect((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${httpsOrigin}/app1/boards/core`, incognito))).value).toEqual([]);
			expect((await h.graft.handle({ type: 'render', id: widgetId }, h.contentSender(`${httpsOrigin}/app1/boards/core`, incognito))).ok).toBe(false);
			expect((await h.graft.handle({ type: 'render', id: prevId }, h.contentSender(`${httpsOrigin}/app1/boards/core`, incognito))).ok).toBe(false);
		}
	});

	it('blocks mixed-version narrowing rollback outside storedSite.basePath with zero out-of-scope executeScript calls while preserving single-customization rollback (Attack C / Probe 3C.1)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const trackerOrigin = 'https://tracker.example';

		const makeScopedSurface = async (baseSurface: Surface, basePath: string, hostVersion: string) => {
			const raw = structuredClone(baseSurface);
			delete raw.hash;
			raw.hostVersion = hostVersion;
			const model = raw.model as {
				app: { id: string; title: string; origins: string[]; basePath?: string };
				anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
				viewer: { binding: { path: string }; role: string };
			};
			model.app.origins = [`${trackerOrigin}/*`];
			model.app.basePath = basePath;
			for (const anchor of Object.values(model.anchors)) {
				anchor.pages = anchor.pages.map((p) => `${basePath}${p}`);
			}
			model.viewer.binding.path = `${basePath}${model.viewer.binding.path}`;
			for (const cap of Object.values(raw.capabilities) as Array<{ binding?: { path: string } }>) {
				if (cap.binding) {
					cap.binding.path = `${basePath}${cap.binding.path}`;
				}
			}
			const json = JSON.stringify(raw);
			const validated = await validateSiteSurface(encode(json), trackerOrigin);
			return { json, sri: await computeIntegrity(encode(json)), surface: validated.surface };
		};

		const makeIssuesBundle = async (specId: string, title: string, surface: Surface) => {
			const specSource = `---
graft: 1
id: ${specId}
host: browser
mount:
  slot: board.sidebar
  title: ${title}
permissions:
  - issues:read
audience:
  - maintainer
---

# ${title}

Lists open board issues.

## Acceptance criteria

- Lists open issues {#open-issues}
`;
			const spec = validateSpec(specSource, { surface }).spec!;
			const specHash = await hashSpec(specSource);
			const build: Build = {
				graft: 1,
				spec: { id: spec.manifest.id, hash: specHash },
				surface: { host: 'browser', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'board.sidebar', title },
				data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
				events: {},
				ui: {
					protocol: PROTOCOL,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['table'] },
						{
							id: 'table',
							component: 'Table',
							rows: { '@path': '/open/issues' },
							empty: 'No open issues.',
							fields: [{ id: 'title', label: 'Issue', primary: true }],
						},
					],
				},
				checks: [
					{
						criterion: 'open-issues',
						fixtures: {
							users: [{ as: 'alice', role: 'maintainer' }],
							slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
							issues: [{ id: 'i1', board: 'core', title: 'Narrowing guard', status: 'open', priority: 'high', assignee: 'alice' }],
						},
						view_as: 'alice',
						expect: [{ rows: ['Narrowing guard'] }],
					},
				],
				refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, surface, browserA2UIFormat);
			const [ver] = await verifyInContractSandbox([{ build, spec, surface }]);
			expect(ver?.passed).toBe(true);
			const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
			return { bundleJson, sri: await computeIntegrity(encode(bundleJson)) };
		};

		const surfV1 = await makeScopedSurface(s.surfaceV1, '/issues', '1.0');
		const surfV2 = await makeScopedSurface(s.surfaceV2, '/issues/v2', '2.0');
		const bundleA = await makeIssuesBundle('w-a', 'Widget A', surfV1.surface);
		const bundleB = await makeIssuesBundle('w-b', 'Widget B', surfV1.surface);

		const surfV1Url = `${trackerOrigin}/issues/graft/surface.json`;
		const surfV2Url = `${trackerOrigin}/issues/v2/graft/surface.json`;
		const bundleAUrl = `${trackerOrigin}/issues/graft/w-a.bundle.json`;
		const bundleBUrl = `${trackerOrigin}/issues/graft/w-b.bundle.json`;

		const issuesTab: TabStub = {
			id: 1,
			url: `${trackerOrigin}/issues/boards/core`,
			links: [
				{ kind: 'surface', href: '/issues/graft/surface.json', integrity: surfV1.sri, title: 'Tracker v1' },
				{ kind: 'bundle', href: '/issues/graft/w-a.bundle.json', integrity: bundleA.sri, title: 'Widget A' },
				{ kind: 'bundle', href: '/issues/graft/w-b.bundle.json', integrity: bundleB.sri, title: 'Widget B' },
			],
		};
		const issuesV2Tab: TabStub = {
			id: 2,
			url: `${trackerOrigin}/issues/v2/boards/core`,
			links: [{ kind: 'surface', href: '/issues/v2/graft/surface.json', integrity: surfV2.sri, title: 'Tracker v2' }],
		};

		const h = await createBackgroundHarness({
			permittedOrigins: new Set<string>(['https://tracker.example/*']),
			onTabSendMessage: () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')),
			files: {
				[surfV1Url]: surfV1.json,
				[surfV2Url]: surfV2.json,
				[bundleAUrl]: bundleA.bundleJson,
				[bundleBUrl]: bundleB.bundleJson,
			},
			tabs: [issuesTab, issuesV2Tab],
			onFetch: (url) => {
				if (url === `${trackerOrigin}/issues/api/me` || url === `${trackerOrigin}/issues/v2/api/me`) {
					return Promise.resolve(new Response(JSON.stringify({ id: 'alice', name: 'Alice', role: 'maintainer' }), { status: 200, headers: { 'content-type': 'application/json' } }));
				}
				if (url.startsWith(`${trackerOrigin}/issues/api/boards/core/issues`) || url.startsWith(`${trackerOrigin}/issues/v2/api/boards/core/issues`)) {
					return Promise.resolve(
						new Response(JSON.stringify({ issues: [{ id: 'i1', title: 'Narrowing guard', status: 'open', priority: 'high', assignee: 'alice' }] }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				return undefined;
			},
		});

		const wA = `app:${trackerOrigin}#w-a`;
		const wB = `app:${trackerOrigin}#w-b`;

		// 1. Enable `/issues` v1, install & approve w-a and w-b.
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: surfV1Url, integrity: surfV1.sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundleAUrl, integrity: bundleA.sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundleBUrl, integrity: bundleB.sri }, h.panelSender())).toMatchObject({ ok: true });
		const initRows = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		for (const cid of [wA, wB]) {
			const row = initRows.find((r) => r.id === cid)!;
			expect(await h.graft.handle({ type: 'approve', id: cid, specHash: row.specHash, buildHash: row.buildHash }, h.optionsSender())).toMatchObject({ ok: true });
		}

		// 2. Narrow surface from `/issues` to `/issues/v2` via panel-surface-enable on the `/issues/v2` tab and approve both w-a and w-b.
		expect(
			await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: surfV2Url, integrity: surfV2.sri }, h.panelSender()),
		).toMatchObject({
			ok: true,
			value: { status: 'update-staged', hash: surfV2.surface.hash },
		});
		const stagedRows = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; staged?: { specHash: string; buildHash: string } }>;
		for (const cid of [wA, wB]) {
			const st = stagedRows.find((r) => r.id === cid)!.staged!;
			expect(await h.graft.handle({ type: 'approve-staged', id: cid, specHash: st.specHash, buildHash: st.buildHash }, h.optionsSender())).toMatchObject({ ok: true });
		}
		expect(((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[trackerOrigin])?.basePath).toBe('/issues/v2');
		expect(h.registeredScripts.get(siteContentScriptId(trackerOrigin))?.matches).toEqual([
			'https://tracker.example/issues/v2',
			'https://tracker.example/issues/v2/*',
		]);

		// 3. Mixed-version narrowing rollback of w-a while w-b remains on `/issues/v2` MUST fail closed with ZERO executeScript calls on `/issues/boards/core`!
		h.executedScriptFiles.length = 0;
		const blockedRollback = await h.graft.handle({ type: 'rollback', id: wA }, h.optionsSender());
		expect(blockedRollback.ok).toBe(false);
		expect(blockedRollback.error).toMatch(/broader app path/i);
		expect(((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[trackerOrigin])?.basePath).toBe('/issues/v2');
		expect((h.localData.customizations as Record<string, Installed>)[wA]!.build.surface.hash).toBe(surfV2.surface.hash);
		expect(h.registeredScripts.get(siteContentScriptId(trackerOrigin))?.matches).toEqual([
			'https://tracker.example/issues/v2',
			'https://tracker.example/issues/v2/*',
		]);
		expect(h.executedScriptFiles.filter((e) => e.tabId === 1)).toEqual([]);

		// 4. Legitimate last-customization rollback from `/issues/v2` -> `/issues` (after removing w-b) MUST still succeed cleanly!
		expect(await h.graft.handle({ type: 'remove', id: wB }, h.optionsSender())).toMatchObject({ ok: true });
		h.executedScriptFiles.length = 0;
		expect(await h.graft.handle({ type: 'rollback', id: wA }, h.optionsSender())).toMatchObject({ ok: true });
		expect(((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[trackerOrigin])?.basePath).toBe('/issues');
		expect(h.registeredScripts.get(siteContentScriptId(trackerOrigin))?.matches).toEqual([
			'https://tracker.example/issues',
			'https://tracker.example/issues/*',
		]);
		expect(h.executedScriptFiles.some((e) => e.tabId === 1 && e.files.includes('content.js'))).toBe(true);
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${trackerOrigin}/issues/boards/core`))).value as Array<{ id: string }>).map((m) => m.id)).toEqual([wA]);
		expect((await h.graft.handle({ type: 'render', id: wA }, h.contentSender(`${trackerOrigin}/issues/boards/core`))).ok).toBe(true);
	});

	it('preserves legitimate widening pendingUpdate upgrades (/issues/v1 -> /issues -> root /) without premature executeScript injection while siblings remain on the prior surface', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const trackerOrigin = 'https://tracker.example';

		const makeSurfaceAt = async (baseSurface: Surface, basePath: string | undefined, hostVersion: string) => {
			const raw = structuredClone(baseSurface);
			delete raw.hash;
			raw.hostVersion = hostVersion;
			const model = raw.model as {
				app: { id: string; title: string; origins: string[]; basePath?: string };
				anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
				viewer: { binding: { path: string }; role: string };
			};
			model.app.origins = [`${trackerOrigin}/*`];
			if (basePath !== undefined) {
				model.app.basePath = basePath;
				for (const anchor of Object.values(model.anchors)) {
					anchor.pages = anchor.pages.map((p) => `${basePath}${p}`);
				}
				model.viewer.binding.path = `${basePath}${model.viewer.binding.path}`;
				for (const cap of Object.values(raw.capabilities) as Array<{ binding?: { path: string } }>) {
					if (cap.binding) {
						cap.binding.path = `${basePath}${cap.binding.path}`;
					}
				}
			} else {
				delete model.app.basePath;
			}
			const json = JSON.stringify(raw);
			const validated = await validateSiteSurface(encode(json), trackerOrigin);
			return { json, sri: await computeIntegrity(encode(json)), surface: validated.surface };
		};

		const makeIssuesBundle = async (specId: string, title: string, surface: Surface) => {
			const specSource = `---
graft: 1
id: ${specId}
host: browser
mount:
  slot: board.sidebar
  title: ${title}
permissions:
  - issues:read
audience:
  - maintainer
---

# ${title}

Lists open board issues.

## Acceptance criteria

- Lists open issues {#open-issues}
`;
			const spec = validateSpec(specSource, { surface }).spec!;
			const specHash = await hashSpec(specSource);
			const build: Build = {
				graft: 1,
				spec: { id: spec.manifest.id, hash: specHash },
				surface: { host: 'browser', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'board.sidebar', title },
				data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
				events: {},
				ui: {
					protocol: PROTOCOL,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['table'] },
						{
							id: 'table',
							component: 'Table',
							rows: { '@path': '/open/issues' },
							empty: 'No open issues.',
							fields: [{ id: 'title', label: 'Issue', primary: true }],
						},
					],
				},
				checks: [
					{
						criterion: 'open-issues',
						fixtures: {
							users: [{ as: 'alice', role: 'maintainer' }],
							slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
							issues: [{ id: 'i1', board: 'core', title: 'Widening OK', status: 'open', priority: 'high', assignee: 'alice' }],
						},
						view_as: 'alice',
						expect: [{ rows: ['Widening OK'] }],
					},
				],
				refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, surface, browserA2UIFormat);
			const [ver] = await verifyInContractSandbox([{ build, spec, surface }]);
			expect(ver?.passed).toBe(true);
			const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
			return { bundleJson, sri: await computeIntegrity(encode(bundleJson)) };
		};

		const surfV1 = await makeSurfaceAt(s.surfaceV1, '/issues/v1', '1.0');
		const surfV2 = await makeSurfaceAt(s.surfaceV2, '/issues', '2.0');
		const surfRoot = await makeSurfaceAt(s.surfaceV2, undefined, '3.0');
		const b1 = await makeIssuesBundle('w-1', 'Widget 1', surfV1.surface);
		const b2 = await makeIssuesBundle('w-2', 'Widget 2', surfV1.surface);
		const b3 = await makeIssuesBundle('w-3', 'Widget 3', surfV1.surface);

		const surfV1Url = `${trackerOrigin}/issues/v1/graft/surface.json`;
		const surfV2Url = `${trackerOrigin}/issues/graft/surface.json`;
		const surfRootUrl = `${trackerOrigin}/graft/surface.json`;
		const b1Url = `${trackerOrigin}/issues/v1/graft/w-1.bundle.json`;
		const b2Url = `${trackerOrigin}/issues/v1/graft/w-2.bundle.json`;
		const b3Url = `${trackerOrigin}/issues/v1/graft/w-3.bundle.json`;

		const tabV1: TabStub = {
			id: 1,
			url: `${trackerOrigin}/issues/v1/boards/core`,
			links: [
				{ kind: 'surface', href: '/issues/v1/graft/surface.json', integrity: surfV1.sri, title: 'Tracker v1' },
				{ kind: 'bundle', href: '/issues/v1/graft/w-1.bundle.json', integrity: b1.sri, title: 'Widget 1' },
				{ kind: 'bundle', href: '/issues/v1/graft/w-2.bundle.json', integrity: b2.sri, title: 'Widget 2' },
				{ kind: 'bundle', href: '/issues/v1/graft/w-3.bundle.json', integrity: b3.sri, title: 'Widget 3' },
			],
		};
		const tabIssues: TabStub = {
			id: 2,
			url: `${trackerOrigin}/issues/boards/core`,
			links: [{ kind: 'surface', href: '/issues/graft/surface.json', integrity: surfV2.sri, title: 'Tracker v2' }],
		};
		const tabRoot: TabStub = {
			id: 3,
			url: `${trackerOrigin}/boards/core`,
			links: [{ kind: 'surface', href: '/graft/surface.json', integrity: surfRoot.sri, title: 'Tracker Root v3' }],
		};

		const h = await createBackgroundHarness({
			permittedOrigins: new Set<string>(['https://tracker.example/*']),
			onTabSendMessage: () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')),
			files: {
				[surfV1Url]: surfV1.json,
				[surfV2Url]: surfV2.json,
				[surfRootUrl]: surfRoot.json,
				[b1Url]: b1.bundleJson,
				[b2Url]: b2.bundleJson,
				[b3Url]: b3.bundleJson,
			},
			tabs: [tabV1, tabIssues, tabRoot],
			onFetch: (url) => {
				if (url === `${trackerOrigin}/issues/v1/api/me` || url === `${trackerOrigin}/issues/api/me` || url === `${trackerOrigin}/api/me`) {
					return Promise.resolve(new Response(JSON.stringify({ id: 'alice', name: 'Alice', role: 'maintainer' }), { status: 200, headers: { 'content-type': 'application/json' } }));
				}
				if (
					url.startsWith(`${trackerOrigin}/issues/v1/api/boards/core/issues`) ||
					url.startsWith(`${trackerOrigin}/issues/api/boards/core/issues`) ||
					url.startsWith(`${trackerOrigin}/api/boards/core/issues`)
				) {
					return Promise.resolve(
						new Response(JSON.stringify({ issues: [{ id: 'i1', title: 'Widening OK', status: 'open', priority: 'high', assignee: 'alice' }] }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				return undefined;
			},
		});

		const w1 = `app:${trackerOrigin}#w-1`;
		const w2 = `app:${trackerOrigin}#w-2`;
		const w3 = `app:${trackerOrigin}#w-3`;

		// 1. Enable `/issues/v1`, approve w-1 and w-2, leave w-3 unapproved.
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: surfV1Url, integrity: surfV1.sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: b1Url, integrity: b1.sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: b2Url, integrity: b2.sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: b3Url, integrity: b3.sri }, h.panelSender())).toMatchObject({ ok: true });
		const rows = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
		for (const cid of [w1, w2]) {
			const row = rows.find((r) => r.id === cid)!;
			expect(await h.graft.handle({ type: 'approve', id: cid, specHash: row.specHash, buildHash: row.buildHash }, h.optionsSender())).toMatchObject({ ok: true });
		}

		// 2. Detect widening surface update (`/issues/v1` -> `/issues`) via panel-surface-enable on `/issues/boards/core`.
		expect(
			await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: surfV2Url, integrity: surfV2.sri }, h.panelSender()),
		).toMatchObject({
			ok: true,
			value: { status: 'update-staged', hash: surfV2.surface.hash },
		});

		// 3. Direct-apply `upgrade-customization` on unapproved w-3 while w-1 & w-2 remain on `/issues/v1`
		// MUST inject ONLY within `/issues/v1` (tab 1) and NEVER outside `/issues/v1` (tabs 2 or 3)!
		h.executedScriptFiles.length = 0;
		expect(await h.graft.handle({ type: 'upgrade-customization', id: w3 }, h.optionsSender())).toMatchObject({ ok: true });
		expect(((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[trackerOrigin])?.basePath).toBe('/issues/v1');
		expect(h.executedScriptFiles.some((e) => e.tabId === 1 && e.files.includes('content.js'))).toBe(true);
		expect(h.executedScriptFiles.filter((e) => e.tabId === 2 || e.tabId === 3)).toEqual([]);

		// 4. Approve w-1's staged widening update while w-2 remains on `/issues/v1` (Finding 4):
		// MUST keep w-1's old `/issues/v1` build active & mounted, record `staged.readyToPromote`,
		// keep `basePath === '/issues/v1'`, and emit ZERO `executeScript` calls before promotion!
		const stagedV2Rows = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{
			id: string;
			staged?: { specHash: string; buildHash: string; waitingForSiblings?: boolean };
		}>;
		const s1 = stagedV2Rows.find((r) => r.id === w1)!.staged!;
		const s2 = stagedV2Rows.find((r) => r.id === w2)!.staged!;
		h.executedScriptFiles.length = 0;
		expect(await h.graft.handle({ type: 'approve-staged', id: w1, specHash: s1.specHash, buildHash: s1.buildHash }, h.optionsSender())).toMatchObject({ ok: true });
		expect(((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[trackerOrigin])?.basePath).toBe('/issues/v1');
		expect(h.registeredScripts.get(siteContentScriptId(trackerOrigin))?.matches).toEqual([
			'https://tracker.example/issues/v1',
			'https://tracker.example/issues/v1/*',
		]);
		expect(h.executedScriptFiles).toEqual([]);
		const storedW1AfterDefer = (h.localData.customizations as Record<string, Installed>)[w1]!;
		expect(storedW1AfterDefer.build.surface.hash).toBe(surfV1.surface.hash);
		expect(storedW1AfterDefer.staged?.readyToPromote?.surfaceHash).toBe(surfV2.surface.hash);
		const listedAfterDefer = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{
			id: string;
			blocked?: string;
			staged?: { waitingForSiblings?: boolean };
		}>;
		expect(listedAfterDefer.find((r) => r.id === w1)?.blocked).toBeUndefined();
		expect(listedAfterDefer.find((r) => r.id === w1)?.staged?.waitingForSiblings).toBe(true);
		// w-1 MUST remain mounted and rendering on `/issues/v1` (never disappearing while w-2 pins `/issues/v1`)!
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${trackerOrigin}/issues/v1/boards/core`))).value as Array<{ id: string }>).map((m) => m.id).sort()).toEqual(
			[w1, w2].sort(),
		);
		expect((await h.graft.handle({ type: 'render', id: w1 }, h.contentSender(`${trackerOrigin}/issues/v1/boards/core`))).ok).toBe(true);
		expect((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${trackerOrigin}/issues/boards/core`))).value).toEqual([]);

		// 5. Approve w-2's staged widening update -> atomically promotes `siteSurfaces[origin]` to `/issues` AND activates BOTH w-1 and w-2!
		h.executedScriptFiles.length = 0;
		expect(await h.graft.handle({ type: 'approve-staged', id: w2, specHash: s2.specHash, buildHash: s2.buildHash }, h.optionsSender())).toMatchObject({ ok: true });
		expect(((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[trackerOrigin])?.basePath).toBe('/issues');
		expect(((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[trackerOrigin])?.pendingUpdate).toBeUndefined();
		const storedW1Promoted = (h.localData.customizations as Record<string, Installed>)[w1]!;
		const storedW2Promoted = (h.localData.customizations as Record<string, Installed>)[w2]!;
		expect(storedW1Promoted.build.surface.hash).toBe(surfV2.surface.hash);
		expect(storedW1Promoted.staged).toBeUndefined();
		expect(storedW1Promoted.previous?.build.surface.hash).toBe(surfV1.surface.hash);
		expect(storedW2Promoted.build.surface.hash).toBe(surfV2.surface.hash);
		expect(storedW2Promoted.staged).toBeUndefined();
		expect(storedW2Promoted.previous?.build.surface.hash).toBe(surfV1.surface.hash);
		expect(h.registeredScripts.get(siteContentScriptId(trackerOrigin))?.matches).toEqual([
			'https://tracker.example/issues',
			'https://tracker.example/issues/*',
		]);
		expect(h.executedScriptFiles.some((e) => e.tabId === 2 && e.files.includes('content.js'))).toBe(true);
		expect(h.executedScriptFiles.filter((e) => e.tabId === 3)).toEqual([]);
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${trackerOrigin}/issues/boards/core`))).value as Array<{ id: string }>).map((m) => m.id).sort()).toEqual(
			[w1, w2].sort(),
		);
		expect((await h.graft.handle({ type: 'render', id: w1 }, h.contentSender(`${trackerOrigin}/issues/boards/core`))).ok).toBe(true);
		expect((await h.graft.handle({ type: 'render', id: w2 }, h.contentSender(`${trackerOrigin}/issues/boards/core`))).ok).toBe(true);

		// 6. Legitimate widening `/issues` -> root `/` via pendingUpdate + approve-staged MUST also succeed cleanly!
		expect(await h.graft.handle({ type: 'remove', id: w2 }, h.optionsSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'remove', id: w3 }, h.optionsSender())).toMatchObject({ ok: true });
		expect(
			await h.graft.handle({ type: 'panel-surface-enable', tabId: 3, url: surfRootUrl, integrity: surfRoot.sri }, h.panelSender()),
		).toMatchObject({
			ok: true,
			value: { status: 'update-staged', hash: surfRoot.surface.hash },
		});
		const stagedRoot = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; staged?: { specHash: string; buildHash: string } }>).find(
			(r) => r.id === w1,
		)!.staged!;
		h.executedScriptFiles.length = 0;
		expect(
			await h.graft.handle({ type: 'approve-staged', id: w1, specHash: stagedRoot.specHash, buildHash: stagedRoot.buildHash }, h.optionsSender()),
		).toMatchObject({ ok: true });
		expect(((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[trackerOrigin])?.basePath).toBeUndefined();
		expect(((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[trackerOrigin])?.pendingUpdate).toBeUndefined();
		expect(h.registeredScripts.get(siteContentScriptId(trackerOrigin))?.matches).toEqual(['https://tracker.example/*']);
		expect(h.executedScriptFiles.some((e) => e.tabId === 3 && e.files.includes('content.js'))).toBe(true);
		expect(((await h.graft.handle({ type: 'mounts' }, h.contentSender(`${trackerOrigin}/boards/core`))).value as Array<{ id: string }>).map((m) => m.id)).toEqual([w1]);
		expect((await h.graft.handle({ type: 'render', id: w1 }, h.contentSender(`${trackerOrigin}/boards/core`))).ok).toBe(true);
	});

	it('fails closed on approve, upgrade, rebuild, and check-site-update for orphaned app: records with no stored surface or under a disjoint tenant (normal & incognito)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const httpsOrigin = 'https://pages.example';

		const makeTenantSurface = async (origin: string, basePath: string | undefined, slug: string, title: string) => {
			const raw = structuredClone(s.surfaceV1);
			delete raw.hash;
			const model = raw.model as {
				app: { id: string; title: string; origins: string[]; basePath?: string };
				anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
				viewer: { binding: { path: string }; role: string };
			};
			model.app.id = slug;
			model.app.title = title;
			model.app.origins = [`${origin}/*`];
			if (basePath !== undefined) {
				model.app.basePath = basePath;
				for (const anchor of Object.values(model.anchors)) {
					anchor.pages = anchor.pages.map((p) => `${basePath}${p}`);
				}
				model.viewer.binding.path = `${basePath}${model.viewer.binding.path}`;
				for (const cap of Object.values(raw.capabilities) as Array<{ binding?: { path: string } }>) {
					if (cap.binding) {
						cap.binding.path = `${basePath}${cap.binding.path}`;
					}
				}
			} else {
				delete model.app.basePath;
			}
			const json = JSON.stringify(raw);
			const validated = await validateSiteSurface(encode(json), origin);
			return { json, sri: await computeIntegrity(encode(json)), surface: validated.surface };
		};

		const makeIssuesBundle = async (specId: string, title: string, surface: Surface) => {
			const specSource = `---
graft: 1
id: ${specId}
host: browser
mount:
  slot: board.sidebar
  title: ${title}
permissions:
  - issues:read
audience:
  - maintainer
---

# ${title}

Lists open board issues.

## Acceptance criteria

- Lists open issues {#open-issues}
`;
			const spec = validateSpec(specSource, { surface }).spec!;
			const specHash = await hashSpec(specSource);
			const build: Build = {
				graft: 1,
				spec: { id: spec.manifest.id, hash: specHash },
				surface: { host: 'browser', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'board.sidebar', title },
				data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
				events: {},
				ui: {
					protocol: PROTOCOL,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['table'] },
						{
							id: 'table',
							component: 'Table',
							rows: { '@path': '/open/issues' },
							empty: 'No open issues.',
							fields: [{ id: 'title', label: 'Issue', primary: true }],
						},
					],
				},
				checks: [
					{
						criterion: 'open-issues',
						fixtures: {
							users: [{ as: 'alice', role: 'maintainer' }],
							slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
							issues: [{ id: 'i1', board: 'core', title: 'Orphan check', status: 'open', priority: 'high', assignee: 'alice' }],
						},
						view_as: 'alice',
						expect: [{ rows: ['Orphan check'] }],
					},
				],
				refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, surface, browserA2UIFormat);
			const [ver] = await verifyInContractSandbox([{ build, spec, surface }]);
			expect(ver?.passed).toBe(true);
			const bundle = await createBundle(specSource, spec, [{ build, verification: ver! }]);
			const bundleJson = JSON.stringify(bundle);
			return { bundle, bundleJson, sri: await computeIntegrity(encode(bundleJson)), specHash, buildHash: ver!.build! };
		};

		const app1 = await makeTenantSurface(httpsOrigin, '/app1', 'app1-issues', 'Tenant App 1');
		const app2 = await makeTenantSurface(httpsOrigin, '/app2', 'app2-issues', 'Tenant App 2');
		const app1Bundle = await makeIssuesBundle('shared-widget', 'Shared Widget', app1.surface);
		const app2RebuildBundle = await makeIssuesBundle('shared-widget', 'Shared Widget', app2.surface);

		const loopOrigin = 'http://127.0.0.1';
		const rootLoop = await makeTenantSurface(loopOrigin, undefined, 'loop-root', 'Loop Root App');
		const otherLoop = await makeTenantSurface(loopOrigin, '/other-app', 'loop-other', 'Loop Other App');
		const rootLoopBundle = await makeIssuesBundle('root-widget', 'Root Widget', rootLoop.surface);
		const otherLoopRebuildBundle = await makeIssuesBundle('root-widget', 'Root Widget', otherLoop.surface);

		const app1SurfUrl = `${httpsOrigin}/app1/graft/surface.json`;
		const app2SurfUrl = `${httpsOrigin}/app2/graft/surface.json`;
		const app1BundleUrl = `${httpsOrigin}/app1/graft/widget.bundle.json`;
		const rootSurfUrl = `${loopOrigin}/graft/surface.json`;
		const otherSurfUrl = `${loopOrigin}/other-app/graft/surface.json`;
		const rootBundleUrl = `${loopOrigin}/graft/widget.bundle.json`;

		const tabs: TabStub[] = [
			{
				id: 1,
				url: `${httpsOrigin}/app1/boards/core`,
				incognito: false,
				links: [
					{ kind: 'surface', href: '/app1/graft/surface.json', integrity: app1.sri, title: 'App 1' },
					{ kind: 'bundle', href: '/app1/graft/widget.bundle.json', integrity: app1Bundle.sri, title: 'Shared Widget' },
				],
			},
			{
				id: 2,
				url: `${httpsOrigin}/app2/boards/core`,
				incognito: false,
				links: [{ kind: 'surface', href: '/app2/graft/surface.json', integrity: app2.sri, title: 'App 2' }],
			},
			{
				id: 3,
				url: `${httpsOrigin}/app1/boards/core`,
				incognito: true,
				links: [
					{ kind: 'surface', href: '/app1/graft/surface.json', integrity: app1.sri, title: 'App 1' },
					{ kind: 'bundle', href: '/app1/graft/widget.bundle.json', integrity: app1Bundle.sri, title: 'Shared Widget' },
				],
			},
			{
				id: 4,
				url: `${httpsOrigin}/app2/boards/core`,
				incognito: true,
				links: [{ kind: 'surface', href: '/app2/graft/surface.json', integrity: app2.sri, title: 'App 2' }],
			},
			{
				id: 5,
				url: `${loopOrigin}/boards/core`,
				incognito: false,
				links: [
					{ kind: 'surface', href: '/graft/surface.json', integrity: rootLoop.sri, title: 'Loop Root' },
					{ kind: 'bundle', href: '/graft/widget.bundle.json', integrity: rootLoopBundle.sri, title: 'Root Widget' },
				],
			},
			{
				id: 6,
				url: `${loopOrigin}/other-app/boards/core`,
				incognito: false,
				links: [{ kind: 'surface', href: '/other-app/graft/surface.json', integrity: otherLoop.sri, title: 'Loop Other' }],
			},
		];

		const permittedOrigins = new Set<string>(['https://pages.example/*', 'http://127.0.0.1/*']);
		const h = await createBackgroundHarness({
			permittedOrigins,
			onTabSendMessage: () => Promise.reject(new Error('No content script')),
			files: {
				[app1SurfUrl]: app1.json,
				[app2SurfUrl]: app2.json,
				[app1BundleUrl]: app1Bundle.bundleJson,
				[rootSurfUrl]: rootLoop.json,
				[otherSurfUrl]: otherLoop.json,
				[rootBundleUrl]: rootLoopBundle.bundleJson,
			},
			tabs,
		});

		// Verify normal & incognito HTTPS (/app1 -> remove -> no surface -> enable /app2)
		for (const incognito of [false, true]) {
			const app1TabId = incognito ? 3 : 1;
			const app2TabId = incognito ? 4 : 2;
			const cid = `app:${httpsOrigin}#shared-widget`;
			const pool = () => (incognito ? h.sessionData.incognitoCustomizations : h.localData.customizations) as Record<string, Installed>;
			const sites = () => (incognito ? h.sessionData.incognitoSiteSurfaces : h.localData.siteSurfaces) as Record<string, StoredSiteSurface>;

			expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: app1TabId, url: app1SurfUrl, integrity: app1.sri }, h.panelSender(incognito))).toMatchObject({ ok: true });
			expect(
				await h.graft.handle({ type: 'panel-offer-add', tabId: app1TabId, kind: 'bundle', url: app1BundleUrl, integrity: app1Bundle.sri }, h.panelSender(incognito)),
			).toMatchObject({ ok: true });
			expect(
				await h.graft.handle(
					{ type: 'approve', id: cid, specHash: app1Bundle.specHash, buildHash: app1Bundle.buildHash, incognito },
					h.optionsSender(),
				),
			).toMatchObject({ ok: true });

			// Remove /app1 -> leaves orphaned cid with grant === null.
			expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin, incognito }, h.optionsSender())).toMatchObject({ ok: true });
			expect(pool()[cid]?.grant).toBeNull();

			// 1. With NO stored surface: approve, upgrade, rebuild, check-site-update MUST fail closed; revoke MUST still succeed; list() MUST NOT advertise upgrade!
			h.executedScriptFiles.length = 0;
			const approveNoSite = await h.graft.handle(
				{ type: 'approve', id: cid, specHash: app1Bundle.specHash, buildHash: app1Bundle.buildHash, incognito },
				h.optionsSender(),
			);
			expect(approveNoSite.ok).toBe(false);
			expect(approveNoSite.error).toMatch(/no longer enabled|does not match/i);
			expect(pool()[cid]?.grant).toBeNull();
			expect(await h.graft.handle({ type: 'revoke', id: cid, incognito }, h.optionsSender())).toMatchObject({ ok: true });
			expect((await h.graft.handle({ type: 'upgrade-customization', id: cid, incognito }, h.optionsSender())).ok).toBe(false);
			expect((await h.graft.handle({ type: 'rebuild-site-customization', id: cid, bundle: app2RebuildBundle.bundle, incognito }, h.optionsSender())).ok).toBe(false);
			expect((await h.graft.handle({ type: 'check-site-update', id: cid, incognito }, h.optionsSender())).ok).toBe(false);
			const listNoSite = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; incognito?: boolean; upgrade?: unknown; blocked?: string }>;
			const rowNoSite = listNoSite.find((r) => r.id === cid && Boolean(r.incognito) === incognito)!;
			expect(rowNoSite.upgrade).toBeUndefined();
			expect(rowNoSite.blocked).toBeTruthy();
			expect(h.executedScriptFiles).toEqual([]);

			// 2. Enable disjoint /app2: orphaned /app1 cid MUST STILL fail closed on approve, upgrade, rebuild, check-site-update, and list() MUST NOT advertise an upgrade banner!
			permittedOrigins.add('https://pages.example/*');
			expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: app2TabId, url: app2SurfUrl, integrity: app2.sri }, h.panelSender(incognito))).toMatchObject({ ok: true, value: { enabled: true } });
			h.executedScriptFiles.length = 0;
			const approveUnderApp2 = await h.graft.handle(
				{ type: 'approve', id: cid, specHash: app1Bundle.specHash, buildHash: app1Bundle.buildHash, incognito },
				h.optionsSender(),
			);
			expect(approveUnderApp2.ok).toBe(false);
			expect(approveUnderApp2.error).toMatch(/no longer enabled|does not match/i);
			expect(pool()[cid]?.grant).toBeNull();
			const upgradeUnderApp2 = await h.graft.handle({ type: 'upgrade-customization', id: cid, incognito }, h.optionsSender());
			expect(upgradeUnderApp2.ok).toBe(false);
			expect(upgradeUnderApp2.error).toMatch(/no longer enabled|does not match/i);
			expect((await h.graft.handle({ type: 'rebuild-site-customization', id: cid, bundle: app2RebuildBundle.bundle, incognito }, h.optionsSender())).ok).toBe(false);
			expect((await h.graft.handle({ type: 'check-site-update', id: cid, incognito }, h.optionsSender())).ok).toBe(false);
			const listUnderApp2 = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; incognito?: boolean; upgrade?: unknown; blocked?: string }>;
			const rowUnderApp2 = listUnderApp2.find((r) => r.id === cid && Boolean(r.incognito) === incognito)!;
			expect(rowUnderApp2.upgrade).toBeUndefined();
			expect(rowUnderApp2.blocked).toBeTruthy();
			expect(sites()[httpsOrigin]?.basePath).toBe('/app2');
			expect(h.executedScriptFiles).toEqual([]);
		}

		// Verify loopback root / -> remove -> enable /other-app (Attack 1B vector)
		const rootCid = `app:${loopOrigin}#root-widget`;
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 5, url: rootSurfUrl, integrity: rootLoop.sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 5, kind: 'bundle', url: rootBundleUrl, integrity: rootLoopBundle.sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(
			await h.graft.handle(
				{ type: 'approve', id: rootCid, specHash: rootLoopBundle.specHash, buildHash: rootLoopBundle.buildHash, persistLoopback: true },
				h.optionsSender(),
			),
		).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: loopOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		permittedOrigins.add('http://127.0.0.1/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 6, url: otherSurfUrl, integrity: otherLoop.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });

		h.executedScriptFiles.length = 0;
		expect(
			(
				await h.graft.handle(
					{ type: 'approve', id: rootCid, specHash: rootLoopBundle.specHash, buildHash: rootLoopBundle.buildHash, persistLoopback: true },
					h.optionsSender(),
				)
			).ok,
		).toBe(false);
		expect((await h.graft.handle({ type: 'upgrade-customization', id: rootCid }, h.optionsSender())).ok).toBe(false);
		expect((await h.graft.handle({ type: 'rebuild-site-customization', id: rootCid, bundle: otherLoopRebuildBundle.bundle }, h.optionsSender())).ok).toBe(false);
		const loopRow = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; upgrade?: unknown }>).find((r) => r.id === rootCid)!;
		expect(loopRow.upgrade).toBeUndefined();
		expect((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin]?.basePath).toBe('/other-app');
		expect(h.executedScriptFiles).toEqual([]);
	});

	it('replaces orphaned colliding-ID records cleanly across disjoint schemas (/app1 Issues vs /app2 Notes) and never archives unresolvable rawCurrent into previous (Attacks 1D & 1E)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const httpsOrigin = 'https://pages.example';

		// /app1: Issues schema
		const app1Raw = structuredClone(s.surfaceV1);
		delete app1Raw.hash;
		const app1Model = app1Raw.model as {
			app: { id: string; title: string; origins: string[]; basePath?: string };
			anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
			viewer: { binding: { path: string }; role: string };
		};
		app1Model.app.id = 'tenant-issues';
		app1Model.app.title = 'Tenant App 1 (Issues)';
		app1Model.app.origins = [`${httpsOrigin}/*`];
		app1Model.app.basePath = '/app1';
		for (const anchor of Object.values(app1Model.anchors)) {
			anchor.pages = anchor.pages.map((p) => `/app1${p}`);
		}
		app1Model.viewer.binding.path = `/app1${app1Model.viewer.binding.path}`;
		for (const cap of Object.values(app1Raw.capabilities) as Array<{ binding?: { path: string } }>) {
			if (cap.binding) {
				cap.binding.path = `/app1${cap.binding.path}`;
			}
		}
		const app1Json = JSON.stringify(app1Raw);
		const app1Surf = (await validateSiteSurface(encode(app1Json), httpsOrigin)).surface;
		const app1Sri = await computeIntegrity(encode(app1Json));

		// /app2: Completely disjoint Notes schema (zero overlapping slots, capabilities, or scopes)
		const { fingerprint: _notesFp, ...app2Raw } = appSurface(
			{
				id: 'tenant-notes',
				title: 'Tenant App 2 (Notes)',
				origins: [`${httpsOrigin}/*`],
				basePath: '/app2',
				roles: ['member'],
				locked: ['.payment-form'],
				viewer: { binding: { method: 'GET', path: '/app2/api/me' }, role: '/role' },
				slots: {
					'notes.sidebar': {
						kind: 'extension',
						title: 'Notes sidebar',
						description: 'Sidebar beside notebook notes.',
						provides: {
							type: 'object',
							properties: {
								notebook: {
									type: 'object',
									properties: { id: { type: 'string' } },
									required: ['id'],
									additionalProperties: false,
								},
							},
							additionalProperties: false,
						},
						at: {
							pages: ['/app2/notebooks/:notebook'],
							selectors: ['#notes-aside'],
							landmark: { role: 'complementary', name: 'Notes sidebar' },
							insert: 'append',
						},
					},
				},
				capabilities: {
					'notes.list': {
						kind: 'read',
						description: 'List notes in a notebook.',
						scopes: ['notes:read'],
						input: {
							type: 'object',
							properties: { notebook: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
							additionalProperties: false,
						},
						output: {
							type: 'object',
							properties: {
								notes: {
									type: 'array',
									items: {
										type: 'object',
										properties: {
											id: { type: 'string' },
											notebook: { type: 'string' },
											title: { type: 'string' },
										},
										required: ['id', 'notebook', 'title'],
										additionalProperties: false,
									},
								},
							},
							required: ['notes'],
							additionalProperties: false,
						},
						binding: { method: 'GET', path: '/app2/api/notes', query: ['notebook'] },
					},
				},
				scopes: {
					'notes:read': { title: 'Read notes', host: ['member'] },
				},
			},
			{ hostVersion: '1.0', fingerprint: `sha256:${'0'.repeat(64)}` },
		);
		const app2Json = JSON.stringify(app2Raw);
		const app2Surf = (await validateSiteSurface(encode(app2Json), httpsOrigin)).surface;
		const app2Sri = await computeIntegrity(encode(app2Json));

		// Build colliding `spec.id = 'sidebar'` bundles for /app1 (Issues) and /app2 (Notes)
		const app1SpecSource = `---
graft: 1
id: sidebar
host: browser
mount:
  slot: board.sidebar
  title: Issues Sidebar
permissions:
  - issues:read
audience:
  - maintainer
---

# Issues Sidebar

Lists open issues.

## Acceptance criteria

- Lists issues {#list-issues}
`;
		const app1Spec = validateSpec(app1SpecSource, { surface: app1Surf }).spec!;
		const app1SpecHash = await hashSpec(app1SpecSource);
		const app1Build: Build = {
			graft: 1,
			spec: { id: 'sidebar', hash: app1SpecHash },
			surface: { host: 'browser', hostVersion: app1Surf.hostVersion, hash: app1Surf.hash! },
			mount: { slot: 'board.sidebar', title: 'Issues Sidebar' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: {},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{ id: 'table', component: 'Table', rows: { '@path': '/open/issues' }, empty: 'Empty', fields: [{ id: 'title', label: 'Issue', primary: true }] },
				],
			},
			checks: [
				{
					criterion: 'list-issues',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'i1', board: 'core', title: 'App1 secret issue', status: 'open', priority: 'high', assignee: 'alice' }],
					},
					view_as: 'alice',
					expect: [{ rows: ['App1 secret issue'] }],
				},
			],
			refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		app1Build.refs = extractRefs(app1Build, app1Surf, browserA2UIFormat);
		const [app1Ver] = await verifyInContractSandbox([{ build: app1Build, spec: app1Spec, surface: app1Surf }]);
		expect(app1Ver?.passed).toBe(true);
		const app1BundleJson = JSON.stringify(await createBundle(app1SpecSource, app1Spec, [{ build: app1Build, verification: app1Ver! }]));
		const app1BundleSri = await computeIntegrity(encode(app1BundleJson));

		const app2SpecSource = `---
graft: 1
id: sidebar
host: browser
mount:
  slot: notes.sidebar
  title: Notes Sidebar
permissions:
  - notes:read
audience:
  - member
---

# Notes Sidebar

Lists notebook notes.

## Acceptance criteria

- Lists notes {#list-notes}
`;
		const app2Spec = validateSpec(app2SpecSource, { surface: app2Surf }).spec!;
		const app2SpecHash = await hashSpec(app2SpecSource);
		const app2Build: Build = {
			graft: 1,
			spec: { id: 'sidebar', hash: app2SpecHash },
			surface: { host: 'browser', hostVersion: app2Surf.hostVersion, hash: app2Surf.hash! },
			mount: { slot: 'notes.sidebar', title: 'Notes Sidebar' },
			data: { items: { call: 'notes.list', input: { notebook: { $slot: 'notebook.id' } } } },
			events: {},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{ id: 'table', component: 'Table', rows: { '@path': '/items/notes' }, empty: 'Empty', fields: [{ id: 'title', label: 'Note', primary: true }] },
				],
			},
			checks: [
				{
					criterion: 'list-notes',
					fixtures: {
						users: [{ as: 'bob', role: 'member' }],
						slots: { 'notes.sidebar': [{ notebook: { id: 'main' } }] },
						notes: [{ id: 'n1', notebook: 'main', title: 'App2 note' }],
					},
					view_as: 'bob',
					expect: [{ rows: ['App2 note'] }],
				},
			],
			refs: { slot: 'notes.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		app2Build.refs = extractRefs(app2Build, app2Surf, browserA2UIFormat);
		const [app2Ver] = await verifyInContractSandbox([{ build: app2Build, spec: app2Spec, surface: app2Surf }]);
		expect(app2Ver?.passed).toBe(true);
		const app2BundleJson = JSON.stringify(await createBundle(app2SpecSource, app2Spec, [{ build: app2Build, verification: app2Ver! }]));
		const app2BundleSri = await computeIntegrity(encode(app2BundleJson));

		const app1SurfUrl = `${httpsOrigin}/app1/graft/surface.json`;
		const app1BundleUrl = `${httpsOrigin}/app1/graft/sidebar.bundle.json`;
		const app2SurfUrl = `${httpsOrigin}/app2/graft/surface.json`;
		const app2BundleUrl = `${httpsOrigin}/app2/graft/sidebar.bundle.json`;

		const permittedOrigins = new Set<string>(['https://pages.example/*']);
		const h = await createBackgroundHarness({
			permittedOrigins,
			onTabSendMessage: () => Promise.reject(new Error('No content script')),
			files: {
				[app1SurfUrl]: app1Json,
				[app1BundleUrl]: app1BundleJson,
				[app2SurfUrl]: app2Json,
				[app2BundleUrl]: app2BundleJson,
			},
			tabs: [
				{
					id: 1,
					url: `${httpsOrigin}/app1/boards/core`,
					links: [
						{ kind: 'surface', href: '/app1/graft/surface.json', integrity: app1Sri, title: 'App 1' },
						{ kind: 'bundle', href: '/app1/graft/sidebar.bundle.json', integrity: app1BundleSri, title: 'Issues Sidebar' },
					],
				},
				{
					id: 2,
					url: `${httpsOrigin}/app2/notebooks/main`,
					links: [
						{ kind: 'surface', href: '/app2/graft/surface.json', integrity: app2Sri, title: 'App 2' },
						{ kind: 'bundle', href: '/app2/graft/sidebar.bundle.json', integrity: app2BundleSri, title: 'Notes Sidebar' },
					],
				},
			],
		});

		const collidingId = `app:${httpsOrigin}#sidebar`;
		const custMap = () => h.localData.customizations as Record<string, Installed>;

		// Install & approve /app1 sidebar, remove /app1, enable /app2.
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: app1SurfUrl, integrity: app1Sri }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: app1BundleUrl, integrity: app1BundleSri }, h.panelSender())).toMatchObject({ ok: true });
		expect(
			await h.graft.handle({ type: 'approve', id: collidingId, specHash: app1SpecHash, buildHash: app1Ver!.build! }, h.optionsSender()),
		).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		permittedOrigins.add('https://pages.example/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: app2SurfUrl, integrity: app2Sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });

		// Attack 1D (real API) + Attack 1E (tampered grant on orphaned /app1 record):
		// Even with a tampered grant, panel-offer-add on /app2 MUST cleanly replace orphaned /app1 with fresh pending /app2 (NOT stage over it!).
		custMap()[collidingId]!.grant = ['issues:read'];
		custMap()[collidingId]!.approvedAt = new Date().toISOString();
		h.localData.previews = { [collidingId]: { until: Date.now() + 60_000, specHash: app1SpecHash, buildHash: app1Ver!.build! } };
		h.sessionData.sessionGrants = {
			[collidingId]: { active: { grant: ['issues:read'], approvedAt: new Date().toISOString(), specHash: app1SpecHash, buildHash: app1Ver!.build! } },
		};

		const addApp2 = await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: app2BundleUrl, integrity: app2BundleSri }, h.panelSender());
		expect(addApp2).toMatchObject({ ok: true, value: { id: collidingId, status: 'pending' } });
		expect(custMap()[collidingId]!.grant).toBeNull();
		expect(custMap()[collidingId]!.staged).toBeUndefined();
		expect(custMap()[collidingId]!.previous).toBeUndefined();
		expect(custMap()[collidingId]!.approvedAt).toBeUndefined();
		expect(custMap()[collidingId]!.build.surface.hash).toBe(app2Surf.hash);
		expect((h.localData.previews as Record<string, unknown>)[collidingId]).toBeUndefined();
		expect((h.sessionData.sessionGrants as Record<string, unknown>)[collidingId]).toBeUndefined();

		// Defense-in-Depth Attack 1E directly on approveStaged:
		// If an unresolvable out-of-basePath /app1 rawCurrent somehow has grant + staged(/app2) + previous(/app1),
		// approve-staged MUST promote /app2 WITHOUT archiving rawCurrent (or carrying over rawCurrent.previous) into `previous`!
		custMap()[collidingId] = {
			id: collidingId,
			title: 'Issues Sidebar',
			source: app1SpecSource,
			manifest: app1Spec.manifest,
			specHash: app1SpecHash,
			build: app1Build,
			verification: app1Ver!,
			grant: ['issues:read'],
			approvedAt: new Date().toISOString(),
			from: `app:${httpsOrigin}`,
			origin: httpsOrigin,
			buildSource: 'bundle',
			surfaceSnapshot: app1Surf,
			previous: {
				title: 'Issues Sidebar',
				source: app1SpecSource,
				manifest: app1Spec.manifest,
				specHash: app1SpecHash,
				build: app1Build,
				verification: app1Ver!,
				grant: ['issues:read'],
				surfaceSnapshot: app1Surf,
				grantScope: 'persistent',
			},
			staged: {
				title: 'Notes Sidebar',
				source: app2SpecSource,
				manifest: app2Spec.manifest,
				specHash: app2SpecHash,
				build: app2Build,
				verification: app2Ver!,
				buildSource: 'bundle',
				stagedAt: new Date().toISOString(),
				reason: 'offer-update',
				surfaceSnapshot: app2Surf,
			},
		};
		h.executedScriptFiles.length = 0;
		expect(
			await h.graft.handle({ type: 'approve-staged', id: collidingId, specHash: app2SpecHash, buildHash: app2Ver!.build! }, h.optionsSender()),
		).toMatchObject({ ok: true });
		expect(custMap()[collidingId]!.build.surface.hash).toBe(app2Surf.hash);
		expect(custMap()[collidingId]!.previous).toBeUndefined();
		expect((h.sessionData.sessionGrants as Record<string, { previous?: unknown }>)[collidingId]?.previous).toBeUndefined();
		// Rollback MUST fail closed and NEVER overwrite /app2 -> /app1 or inject into /app1!
		expect((await h.graft.handle({ type: 'rollback', id: collidingId }, h.optionsSender())).ok).toBe(false);
		expect((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[httpsOrigin]?.basePath).toBe('/app2');
		expect(h.registeredScripts.get(siteContentScriptId(httpsOrigin))?.matches).toEqual([
			'https://pages.example/app2',
			'https://pages.example/app2/*',
		]);
		expect(h.executedScriptFiles.filter((e) => e.tabId === 1)).toEqual([]);
	});

	it('blocks check-site-surface-update and check-site-update TOCTOU races against remove-site-surface and tenant switches without poisoning pendingUpdate or staging orphaned apps', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const httpsOrigin = 'https://pages.example';

		const makeTenantSurface = async (basePath: string, slug: string, title: string, hostVersion: string) => {
			const raw = structuredClone(s.surfaceV1);
			delete raw.hash;
			raw.hostVersion = hostVersion;
			const model = raw.model as {
				app: { id: string; title: string; origins: string[]; basePath?: string };
				anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
				viewer: { binding: { path: string }; role: string };
			};
			model.app.id = slug;
			model.app.title = title;
			model.app.origins = [`${httpsOrigin}/*`];
			model.app.basePath = basePath;
			for (const anchor of Object.values(model.anchors)) {
				anchor.pages = anchor.pages.map((p) => `${basePath}${p}`);
			}
			model.viewer.binding.path = `${basePath}${model.viewer.binding.path}`;
			for (const cap of Object.values(raw.capabilities) as Array<{ binding?: { path: string } }>) {
				if (cap.binding) {
					cap.binding.path = `${basePath}${cap.binding.path}`;
				}
			}
			const json = JSON.stringify(raw);
			const validated = await validateSiteSurface(encode(json), httpsOrigin);
			return { json, sri: await computeIntegrity(encode(json)), surface: validated.surface };
		};

		const app1V1 = await makeTenantSurface('/app1', 'app1', 'Tenant App 1', '1.0');
		const app1V2 = await makeTenantSurface('/app1', 'app1', 'Tenant App 1 v2', '1.1');
		expect(app1V2.surface.hash).not.toBe(app1V1.surface.hash);
		const app2 = await makeTenantSurface('/app2', 'app2', 'Tenant App 2', '1.0');

		const specSource = `---
graft: 1
id: c1
host: browser
mount:
  slot: board.sidebar
  title: Widget App1
permissions:
  - issues:read
audience:
  - maintainer
---

# Widget App1

Lists open board issues.

## Acceptance criteria

- Lists issues {#open-issues}
`;
		const spec = validateSpec(specSource, { surface: app1V1.surface }).spec!;
		const specHash = await hashSpec(specSource);
		const build: Build = {
			graft: 1,
			spec: { id: 'c1', hash: specHash },
			surface: { host: 'browser', hostVersion: '1.0', hash: app1V1.surface.hash! },
			mount: { slot: 'board.sidebar', title: 'Widget App1' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: {},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{ id: 'table', component: 'Table', rows: { '@path': '/open/issues' }, empty: 'Empty', fields: [{ id: 'title', label: 'Issue', primary: true }] },
				],
			},
			checks: [
				{
					criterion: 'open-issues',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'i1', board: 'core', title: 'Race item', status: 'open', priority: 'high', assignee: 'alice' }],
					},
					view_as: 'alice',
					expect: [{ rows: ['Race item'] }],
				},
			],
			refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		build.refs = extractRefs(build, app1V1.surface, browserA2UIFormat);
		const [ver] = await verifyInContractSandbox([{ build, spec, surface: app1V1.surface }]);
		expect(ver?.passed).toBe(true);
		const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
		const bundleSri = await computeIntegrity(encode(bundleJson));

		const app1V1Url = `${httpsOrigin}/app1/graft/surface-v1.json`;
		const app1V2Url = `${httpsOrigin}/app1/graft/surface-v2.json`;
		const app2Url = `${httpsOrigin}/app2/graft/surface.json`;
		const bundleUrl = `${httpsOrigin}/app1/graft/c1.bundle.json`;

		const tab1: TabStub = {
			id: 1,
			url: `${httpsOrigin}/app1/boards/core`,
			links: [
				{ kind: 'surface', href: '/app1/graft/surface-v1.json', integrity: app1V1.sri, title: 'App 1 v1' },
				{ kind: 'bundle', href: '/app1/graft/c1.bundle.json', integrity: bundleSri, title: 'Widget App1' },
			],
		};
		const tab2: TabStub = {
			id: 2,
			url: `${httpsOrigin}/app2/boards/core`,
			links: [{ kind: 'surface', href: '/app2/graft/surface.json', integrity: app2.sri, title: 'App 2' }],
		};

		let pauseUrl: string | undefined;
		let notifyPaused: (() => void) | undefined;
		let releasePaused: (() => void) | undefined;

		const armPause = (url: string) => {
			pauseUrl = url;
			const entered = new Promise<void>((resolve) => {
				notifyPaused = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				releasePaused = resolve;
			});
			return { entered, release: () => releasePaused?.(), gate };
		};
		let activeGate: Promise<void> | undefined;

		const filesMap: Record<string, string> = {
			[app1V1Url]: app1V1.json,
			[app1V2Url]: app1V2.json,
			[app2Url]: app2.json,
			[bundleUrl]: bundleJson,
		};

		const permittedOrigins = new Set<string>(['https://pages.example/*']);
		const h = await createBackgroundHarness({
			permittedOrigins,
			onTabSendMessage: () => Promise.reject(new Error('No content script')),
			onFetch: (url) => {
				if (pauseUrl === url && activeGate) {
					pauseUrl = undefined;
					const gate = activeGate;
					notifyPaused?.();
					return gate.then(
						() => new Response(filesMap[url]!, { status: 200, headers: { 'content-type': 'application/json' } }),
					);
				}
				return undefined;
			},
			files: filesMap,
			tabs: [tab1, tab2],
		});

		const cid = `app:${httpsOrigin}#c1`;
		const setupApp1 = async () => {
			permittedOrigins.add('https://pages.example/*');
			tab1.links = [
				{ kind: 'surface', href: '/app1/graft/surface-v1.json', integrity: app1V1.sri, title: 'App 1 v1' },
				{ kind: 'bundle', href: '/app1/graft/c1.bundle.json', integrity: bundleSri, title: 'Widget App1' },
			];
			expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: app1V1Url, integrity: app1V1.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
			expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundleUrl, integrity: bundleSri }, h.panelSender())).toMatchObject({ ok: true });
			expect(await h.graft.handle({ type: 'approve', id: cid, specHash, buildHash: ver!.build! }, h.optionsSender())).toMatchObject({ ok: true });
			// Point tab1 at /app1 v2 so update check discovers v2.
			tab1.links = [
				{ kind: 'surface', href: '/app1/graft/surface-v2.json', integrity: app1V2.sri, title: 'App 1 v2' },
				{ kind: 'bundle', href: '/app1/graft/c1.bundle.json', integrity: bundleSri, title: 'Widget App1' },
			];
		};

		// 3A. check-site-surface-update racing with remove-site-surface ONLY -> MUST fail closed (NOT fake `{ ok: true, status: 'updated' }`).
		await setupApp1();
		let p = armPause(app1V2Url);
		activeGate = p.gate;
		const race3A = h.graft.handle({ type: 'check-site-surface-update', origin: httpsOrigin }, h.optionsSender());
		await p.entered;
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		p.release();
		const res3A = await race3A;
		expect(res3A).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		expect((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[httpsOrigin]).toBeUndefined();
		expect((h.localData.customizations as Record<string, Installed>)[cid]?.staged).toBeUndefined();

		// 3B. check-site-surface-update racing with remove-site-surface + enable /app2 -> MUST NOT poison /app2 pendingUpdate or re-stage c1!
		await setupApp1();
		p = armPause(app1V2Url);
		activeGate = p.gate;
		const race3B = h.graft.handle({ type: 'check-site-surface-update', origin: httpsOrigin }, h.optionsSender());
		await p.entered;
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		permittedOrigins.add('https://pages.example/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: app2Url, integrity: app2.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
		h.executedScriptFiles.length = 0;
		p.release();
		const res3B = await race3B;
		expect(res3B).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		const site3B = (h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[httpsOrigin]!;
		expect(site3B.basePath).toBe('/app2');
		expect(site3B.pendingUpdate).toBeUndefined();
		expect((h.localData.customizations as Record<string, Installed>)[cid]?.staged).toBeUndefined();
		expect((await h.graft.handle({ type: 'apply-site-surface-update', origin: httpsOrigin }, h.optionsSender())).ok).toBe(false);
		expect(h.executedScriptFiles.filter((e) => e.tabId === 1)).toEqual([]);

		// 3C. check-site-update racing with remove-site-surface + enable /app2 -> MUST fail closed and NOT poison /app2 pendingUpdate or re-stage c1!
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		await setupApp1();
		p = armPause(app1V2Url);
		activeGate = p.gate;
		const race3C = h.graft.handle({ type: 'check-site-update', id: cid }, h.optionsSender());
		await p.entered;
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		permittedOrigins.add('https://pages.example/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: app2Url, integrity: app2.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
		h.executedScriptFiles.length = 0;
		p.release();
		const res3C = await race3C;
		expect(res3C).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		const site3C = (h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[httpsOrigin]!;
		expect(site3C.basePath).toBe('/app2');
		expect(site3C.pendingUpdate).toBeUndefined();
		expect((h.localData.customizations as Record<string, Installed>)[cid]?.staged).toBeUndefined();
		expect(h.executedScriptFiles.filter((e) => e.tabId === 1)).toEqual([]);
	});

	it('enforces locked siteSurfaces guards on panel-offer-add, stageCompileIntent, commit-site-compile, preview, and prunes compileIntents on direct surface replacement', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const httpsOrigin = 'https://pages.example';

		const makeTenantSurface = async (basePath: string, slug: string, title: string) => {
			const raw = structuredClone(s.surfaceV1);
			delete raw.hash;
			const model = raw.model as {
				app: { id: string; title: string; origins: string[]; basePath?: string };
				anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
				viewer: { binding: { path: string }; role: string };
			};
			model.app.id = slug;
			model.app.title = title;
			model.app.origins = [`${httpsOrigin}/*`];
			model.app.basePath = basePath;
			for (const anchor of Object.values(model.anchors)) {
				anchor.pages = anchor.pages.map((p) => `${basePath}${p}`);
			}
			model.viewer.binding.path = `${basePath}${model.viewer.binding.path}`;
			for (const cap of Object.values(raw.capabilities) as Array<{ binding?: { path: string } }>) {
				if (cap.binding) {
					cap.binding.path = `${basePath}${cap.binding.path}`;
				}
			}
			const json = JSON.stringify(raw);
			const validated = await validateSiteSurface(encode(json), httpsOrigin);
			return { json, sri: await computeIntegrity(encode(json)), surface: validated.surface };
		};

		const app1 = await makeTenantSurface('/app1', 'app1', 'Tenant App 1');
		const app2 = await makeTenantSurface('/app2', 'app2', 'Tenant App 2');

		const specSource = `---
graft: 1
id: race-app
host: browser
mount:
  slot: board.sidebar
  title: Race App
permissions:
  - issues:read
audience:
  - maintainer
---

# Race App

Lists open issues.

## Acceptance criteria

- Lists issues {#open-issues}
`;
		const spec = validateSpec(specSource, { surface: app1.surface }).spec!;
		const specHash = await hashSpec(specSource);
		const specSri = await computeIntegrity(encode(specSource));
		const build: Build = {
			graft: 1,
			spec: { id: 'race-app', hash: specHash },
			surface: { host: 'browser', hostVersion: '1.0', hash: app1.surface.hash! },
			mount: { slot: 'board.sidebar', title: 'Race App' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: {},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{ id: 'table', component: 'Table', rows: { '@path': '/open/issues' }, empty: 'Empty', fields: [{ id: 'title', label: 'Issue', primary: true }] },
				],
			},
			checks: [
				{
					criterion: 'open-issues',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'i1', board: 'core', title: 'TOCTOU guard', status: 'open', priority: 'high', assignee: 'alice' }],
					},
					view_as: 'alice',
					expect: [{ rows: ['TOCTOU guard'] }],
				},
			],
			refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		build.refs = extractRefs(build, app1.surface, browserA2UIFormat);
		const [ver] = await verifyInContractSandbox([{ build, spec, surface: app1.surface }]);
		expect(ver?.passed).toBe(true);
		const bundleObj = await createBundle(specSource, spec, [{ build, verification: ver! }]);
		const bundleJson = JSON.stringify(bundleObj);
		const bundleSri = await computeIntegrity(encode(bundleJson));

		const app1SurfUrl = `${httpsOrigin}/app1/graft/surface.json`;
		const app2SurfUrl = `${httpsOrigin}/app2/graft/surface.json`;
		const bundleUrl = `${httpsOrigin}/app1/graft/race-app.bundle.json`;
		const specUrl = `${httpsOrigin}/app1/graft/race-app.md`;

		let pauseFetchUrl: string | undefined;
		let notifyFetchPaused: (() => void) | undefined;
		let activeFetchGate: Promise<void> | undefined;
		let releaseFetchPaused: (() => void) | undefined;
		const armFetchPause = (url: string) => {
			pauseFetchUrl = url;
			const entered = new Promise<void>((resolve) => {
				notifyFetchPaused = resolve;
			});
			activeFetchGate = new Promise<void>((resolve) => {
				releaseFetchPaused = resolve;
			});
			return { entered, release: () => releaseFetchPaused?.() };
		};

		let pauseLocalKey: string | undefined;
		let pauseLocalHitTarget = 0;
		let localHits = 0;
		let notifyLocalPaused: (() => void) | undefined;
		let activeLocalGate: Promise<void> | undefined;
		let releaseLocalPaused: (() => void) | undefined;
		const armLocalGetPause = (key: string, hitNumber: number) => {
			pauseLocalKey = key;
			pauseLocalHitTarget = hitNumber;
			localHits = 0;
			const entered = new Promise<void>((resolve) => {
				notifyLocalPaused = resolve;
			});
			activeLocalGate = new Promise<void>((resolve) => {
				releaseLocalPaused = resolve;
			});
			return { entered, release: () => releaseLocalPaused?.() };
		};

		const filesMap: Record<string, string> = {
			[app1SurfUrl]: app1.json,
			[app2SurfUrl]: app2.json,
			[bundleUrl]: bundleJson,
			[specUrl]: specSource,
		};

		const permittedOrigins = new Set<string>(['https://pages.example/*']);
		const h = await createBackgroundHarness({
			permittedOrigins,
			onTabSendMessage: () => Promise.reject(new Error('No content script')),
			onFetch: (url) => {
				if (pauseFetchUrl === url && activeFetchGate) {
					pauseFetchUrl = undefined;
					const gate = activeFetchGate;
					notifyFetchPaused?.();
					return gate.then(
						() => new Response(filesMap[url]!, { status: 200, headers: { 'content-type': 'application/json' } }),
					);
				}
				return undefined;
			},
			onLocalGet: async (key) => {
				if (pauseLocalKey !== undefined && key === pauseLocalKey && activeLocalGate) {
					localHits += 1;
					if (localHits === pauseLocalHitTarget) {
						pauseLocalKey = undefined;
						pauseLocalHitTarget = 0;
						const gate = activeLocalGate;
						notifyLocalPaused?.();
						await gate;
					}
				}
			},
			files: filesMap,
			tabs: [
				{
					id: 1,
					url: `${httpsOrigin}/app1/boards/core`,
					links: [
						{ kind: 'surface', href: '/app1/graft/surface.json', integrity: app1.sri, title: 'App 1' },
						{ kind: 'bundle', href: '/app1/graft/race-app.bundle.json', integrity: bundleSri, title: 'Race App' },
						{ kind: 'spec', href: '/app1/graft/race-app.md', integrity: specSri, title: 'Race App Spec' },
					],
				},
				{
					id: 2,
					url: `${httpsOrigin}/app2/boards/core`,
					links: [{ kind: 'surface', href: '/app2/graft/surface.json', integrity: app2.sri, title: 'App 2' }],
				},
			],
		});

		// Configure API key so spec cache-miss stages a compile intent.
		expect(
			await h.graft.handle(
				{ type: 'save-authoring-config', config: { provider: 'gemini', model: 'gemini-2.5-pro', apiKey: 'test-key' } },
				h.optionsSender(),
			),
		).toMatchObject({ ok: true });

		const cid = `app:${httpsOrigin}#race-app`;

		// 4A. panel-offer-add(bundle) racing with remove-site-surface + enable /app2 -> fails closed, ZERO orphaned customization!
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: app1SurfUrl, integrity: app1.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
		let fp = armFetchPause(bundleUrl);
		const addBundleRace = h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundleUrl, integrity: bundleSri }, h.panelSender());
		await fp.entered;
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		permittedOrigins.add('https://pages.example/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: app2SurfUrl, integrity: app2.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
		fp.release();
		expect(await addBundleRace).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		expect((h.localData.customizations as Record<string, Installed> | undefined)?.[cid]).toBeUndefined();

		// 4B. panel-offer-add(spec) -> stageCompileIntent racing with remove-site-surface -> fails closed, ZERO stale compileIntents!
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		permittedOrigins.add('https://pages.example/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: app1SurfUrl, integrity: app1.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
		fp = armFetchPause(specUrl);
		const addSpecRace = h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: specUrl, integrity: specSri }, h.panelSender());
		await fp.entered;
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		fp.release();
		expect(await addSpecRace).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		expect(Object.keys((h.sessionData.compileIntents as Record<string, StagedCompileIntent> | undefined) ?? {})).toEqual([]);

		// 4C. enableSiteSurfaceFromPanel direct replacement (/app1 -> /app2, 0 customizations) prunes host:'browser' compileIntents
		// while preserving unrelated host:'chrome' intents, AND commit-site-compile racing with tenant switch fails closed with ZERO customization or buildCache writes!
		permittedOrigins.add('https://pages.example/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: app1SurfUrl, integrity: app1.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
		const stagedSpec = await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: specUrl, integrity: specSri }, h.panelSender());
		expect(stagedSpec).toMatchObject({ ok: true, value: { status: 'needs-compile' } });
		const token = (stagedSpec.value as { compileToken: string }).compileToken;
		// Seed an unrelated host:chrome compileIntent on the same origin to prove surgical pruning.
		(h.sessionData.compileIntents as Record<string, StagedCompileIntent>)['chrome-intent-keep'] = {
			token: 'chrome-intent-keep',
			origin: httpsOrigin,
			specId: 'keep-me',
			title: 'Keep Chrome Intent',
			source: '---',
			specHash: 'sha256:keep',
			host: 'chrome',
			permissions: [],
			criteria: [],
			offer: { kind: 'spec', url: `${httpsOrigin}/chrome.md`, integrity: 'sha384-keep' },
			incognito: false,
			createdAt: Date.now(),
			expiresAt: Date.now() + 60_000,
		};

		// Pause commit-site-compile at its 2nd read('safeMode') (after verifySubmittedSiteBundle, right before withStateLock).
		let lp = armLocalGetPause('safeMode', 2);
		const commitRace = h.graft.handle({ type: 'commit-site-compile', token, bundle: bundleObj }, h.optionsSender());
		await lp.entered;
		// Directly replace /app1 -> /app2 via panel-surface-enable while commit-site-compile is paused!
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: app2SurfUrl, integrity: app2.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
		const intentsAfterSwitch = (h.sessionData.compileIntents as Record<string, StagedCompileIntent>) ?? {};
		expect(intentsAfterSwitch[token]).toBeUndefined();
		expect(intentsAfterSwitch['chrome-intent-keep']).toBeDefined();
		lp.release();
		expect((await commitRace).ok).toBe(false);
		expect((h.localData.customizations as Record<string, Installed> | undefined)?.[cid]).toBeUndefined();
		expect(Object.keys((h.localData.buildCache as Record<string, unknown> | undefined) ?? {})).toEqual([]);

		// 4C-DiD. Even if the compileIntent token somehow survived a concurrent siteSurfaces swap before withStateLock,
		// installSiteCustomizationInLock MUST STILL fail closed with offer-invalid-spec and ZERO writes!
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		permittedOrigins.add('https://pages.example/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: app1SurfUrl, integrity: app1.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
		const stagedSpec2 = await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'spec', url: specUrl, integrity: specSri }, h.panelSender());
		const token2 = (stagedSpec2.value as { compileToken: string }).compileToken;
		const savedIntent2 = structuredClone((h.sessionData.compileIntents as Record<string, StagedCompileIntent>)[token2]!);
		lp = armLocalGetPause('safeMode', 2);
		const commitRaceDid = h.graft.handle({ type: 'commit-site-compile', token: token2, bundle: bundleObj }, h.optionsSender());
		await lp.entered;
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: app2SurfUrl, integrity: app2.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
		// Re-inject token2 so execution reaches installSiteCustomizationInLock under lock.
		(h.sessionData.compileIntents as Record<string, StagedCompileIntent>)[token2] = savedIntent2;
		lp.release();
		expect(await commitRaceDid).toMatchObject({ ok: false, code: 'offer-invalid-spec' });
		expect((h.localData.customizations as Record<string, Installed> | undefined)?.[cid]).toBeUndefined();
		expect(Object.keys((h.localData.buildCache as Record<string, unknown> | undefined) ?? {})).toEqual([]);

		// 4D. preview(on: true) racing with remove-site-surface -> fails closed inside lock, ZERO stale previews!
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		permittedOrigins.add('https://pages.example/*');
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: app1SurfUrl, integrity: app1.sri }, h.panelSender())).toMatchObject({ ok: true, value: { enabled: true } });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundleUrl, integrity: bundleSri }, h.panelSender())).toMatchObject({ ok: true });
		// Pause preview(on: true) at its pre-lock read('safeMode') (after pre-lock surfaceOf(installed) succeeded, before withStateLock).
		lp = armLocalGetPause('safeMode', 1);
		const previewRace = h.graft.handle({ type: 'preview', id: cid, on: true }, h.optionsSender());
		await lp.entered;
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: httpsOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		lp.release();
		const previewRes = await previewRace;
		expect(previewRes.ok).toBe(false);
		expect(previewRes.error).toMatch(/does not know this version/i);
		expect((h.localData.previews as Record<string, unknown> | undefined)?.[cid]).toBeUndefined();
	});

	it('isolates injectAndNotifyOriginTabs by privacy mode so incognito site surface actions never executeScript on normal tabs and vice versa', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const httpsOrigin = 'https://pages.example';

		const makeTenantSurface = async (basePath: string, slug: string, title: string) => {
			const raw = structuredClone(s.surfaceV1);
			delete raw.hash;
			const model = raw.model as {
				app: { id: string; title: string; origins: string[]; basePath?: string };
				anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
				viewer: { binding: { path: string }; role: string };
			};
			model.app.id = slug;
			model.app.title = title;
			model.app.origins = [`${httpsOrigin}/*`];
			model.app.basePath = basePath;
			for (const anchor of Object.values(model.anchors)) {
				anchor.pages = anchor.pages.map((p) => `${basePath}${p}`);
			}
			model.viewer.binding.path = `${basePath}${model.viewer.binding.path}`;
			for (const cap of Object.values(raw.capabilities) as Array<{ binding?: { path: string } }>) {
				if (cap.binding) {
					cap.binding.path = `${basePath}${cap.binding.path}`;
				}
			}
			const json = JSON.stringify(raw);
			const validated = await validateSiteSurface(encode(json), httpsOrigin);
			return { json, sri: await computeIntegrity(encode(json)), surface: validated.surface };
		};

		const app1 = await makeTenantSurface('/app1', 'app1', 'Tenant App 1');
		const app2 = await makeTenantSurface('/app2', 'app2', 'Tenant App 2');
		const specSource = `---
graft: 1
id: priv-widget
host: browser
mount:
  slot: board.sidebar
  title: Private Widget
permissions:
  - issues:read
audience:
  - maintainer
---

# Private Widget

Lists open board issues.

## Acceptance criteria

- Lists issues {#open-issues}
`;
		const spec = validateSpec(specSource, { surface: app1.surface }).spec!;
		const specHash = await hashSpec(specSource);
		const build: Build = {
			graft: 1,
			spec: { id: 'priv-widget', hash: specHash },
			surface: { host: 'browser', hostVersion: '1.0', hash: app1.surface.hash! },
			mount: { slot: 'board.sidebar', title: 'Private Widget' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
			events: {},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{ id: 'table', component: 'Table', rows: { '@path': '/open/issues' }, empty: 'Empty', fields: [{ id: 'title', label: 'Issue', primary: true }] },
				],
			},
			checks: [
				{
					criterion: 'open-issues',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
						issues: [{ id: 'i1', board: 'core', title: 'Private isolation', status: 'open', priority: 'high', assignee: 'alice' }],
					},
					view_as: 'alice',
					expect: [{ rows: ['Private isolation'] }],
				},
			],
			refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		build.refs = extractRefs(build, app1.surface, browserA2UIFormat);
		const [ver] = await verifyInContractSandbox([{ build, spec, surface: app1.surface }]);
		expect(ver?.passed).toBe(true);
		const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
		const bundleSri = await computeIntegrity(encode(bundleJson));

		const app1SurfUrl = `${httpsOrigin}/app1/graft/surface.json`;
		const app2SurfUrl = `${httpsOrigin}/app2/graft/surface.json`;
		const app1BundleUrl = `${httpsOrigin}/app1/graft/priv-widget.bundle.json`;

		const h = await createBackgroundHarness({
			permittedOrigins: new Set<string>(['https://pages.example/*']),
			onTabSendMessage: () => Promise.reject(new Error('No content script')),
			files: {
				[app1SurfUrl]: app1.json,
				[app2SurfUrl]: app2.json,
				[app1BundleUrl]: bundleJson,
			},
			tabs: [
				{ id: 1, url: `${httpsOrigin}/app1/boards/core`, incognito: false },
				{
					id: 2,
					url: `${httpsOrigin}/app2/boards/core`,
					incognito: false,
					links: [{ kind: 'surface', href: '/app2/graft/surface.json', integrity: app2.sri, title: 'App 2' }],
				},
				{
					id: 3,
					url: `${httpsOrigin}/app1/boards/core`,
					incognito: true,
					links: [
						{ kind: 'surface', href: '/app1/graft/surface.json', integrity: app1.sri, title: 'App 1' },
						{ kind: 'bundle', href: '/app1/graft/priv-widget.bundle.json', integrity: bundleSri, title: 'Private Widget' },
					],
				},
			],
		});

		// Enable /app2 in normal mode -> injects ONLY normal tab 2 (never tab 1 or incognito tab 3).
		h.executedScriptFiles.length = 0;
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: app2SurfUrl, integrity: app2.sri }, h.panelSender(false))).toMatchObject({ ok: true });
		expect(h.executedScriptFiles).toEqual([{ tabId: 2, files: ['content.js'] }]);

		// Enable /app1 in incognito mode -> MUST inject ONLY incognito tab 3 (ZERO executeScript on normal tab 1!).
		h.executedScriptFiles.length = 0;
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 3, url: app1SurfUrl, integrity: app1.sri }, h.panelSender(true))).toMatchObject({ ok: true });
		expect(h.executedScriptFiles).toEqual([{ tabId: 3, files: ['content.js'] }]);
		expect(h.registeredScripts.get(privateSiteContentScriptId(httpsOrigin))?.persistAcrossSessions).toBe(false);

		// Install /app1 widget in incognito, then preview, approve, and re-enable -> EVERY call injects ONLY incognito tab 3!
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 3, kind: 'bundle', url: app1BundleUrl, integrity: bundleSri }, h.panelSender(true))).toMatchObject({ ok: true });
		const cid = `app:${httpsOrigin}#priv-widget`;

		h.executedScriptFiles.length = 0;
		expect(await h.graft.handle({ type: 'preview', id: cid, on: true, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });
		expect(h.executedScriptFiles).toEqual([{ tabId: 3, files: ['content.js'] }]);

		h.executedScriptFiles.length = 0;
		expect(await h.graft.handle({ type: 'approve', id: cid, specHash, buildHash: ver!.build!, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });
		expect(h.executedScriptFiles).toEqual([{ tabId: 3, files: ['content.js'] }]);

		expect(await h.graft.handle({ type: 'disable-site-surface', origin: httpsOrigin, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });
		h.executedScriptFiles.length = 0;
		expect(await h.graft.handle({ type: 'enable-site-surface', origin: httpsOrigin, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });
		expect(h.executedScriptFiles).toEqual([{ tabId: 3, files: ['content.js'] }]);

		// Normal-mode re-enable of /app2 injects ONLY normal tab 2 (never tab 1 or incognito tab 3).
		expect(await h.graft.handle({ type: 'disable-site-surface', origin: httpsOrigin, incognito: false }, h.optionsSender())).toMatchObject({ ok: true });
		h.executedScriptFiles.length = 0;
		expect(await h.graft.handle({ type: 'enable-site-surface', origin: httpsOrigin, incognito: false }, h.optionsSender())).toMatchObject({ ok: true });
		expect(h.executedScriptFiles).toEqual([{ tabId: 2, files: ['content.js'] }]);
	});

	it('uses credentials: omit for incognito appPage render/act/undo and credentials: include for normal windows, with Undo privacy isolation (Finding 1)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const httpsOrigin = 'https://priv-cookies.example';
		const rawSurf = structuredClone(s.surfaceV1);
		delete rawSurf.hash;
		(rawSurf.model as { app: { origins: string[] } }).app.origins = [`${httpsOrigin}/*`];
		const surfHash = await hashSurface(rawSurf);
		const surf: Surface = { ...rawSurf, hash: surfHash };
		const surfJson = JSON.stringify(rawSurf);
		const surfSri = await computeIntegrity(encode(surfJson));
		const surfUrl = `${httpsOrigin}/graft/surface.json`;

		const specSource = await (await fetch(`${s.origin}/graft/urgent-triage.md`)).text();
		const specHash = await hashSpec(specSource);
		const spec = validateSpec(specSource, { surface: surf }).spec!;
		const baseBundle = JSON.parse(await (await fetch(`${s.origin}/graft/urgent-triage.bundle.json`)).text()) as CustomizationBundle;
		const build: Build = {
			...structuredClone(baseBundle.builds[0]!.build),
			surface: { host: 'browser', hostVersion: surf.hostVersion, hash: surfHash },
			spec: { id: spec.manifest.id, hash: specHash },
		};
		build.refs = extractRefs(build, surf, browserA2UIFormat);
		const [ver] = await verifyInContractSandbox([{ build, spec, surface: surf }]);
		expect(ver?.passed).toBe(true);
		const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
		const bundleSri = await computeIntegrity(encode(bundleJson));
		const bundleUrl = `${httpsOrigin}/graft/urgent-triage.bundle.json`;

		const fetchLog: Array<{ url: string; method: string; credentials: RequestCredentials | undefined }> = [];
		const h = await createBackgroundHarness({
			permittedOrigins: new Set<string>([`${httpsOrigin}/*`]),
			files: {
				[surfUrl]: surfJson,
				[bundleUrl]: bundleJson,
			},
			tabs: [
				{
					id: 1,
					url: `${httpsOrigin}/boards/core`,
					incognito: false,
					links: [
						{ kind: 'surface', href: '/graft/surface.json', integrity: surfSri, title: 'IssueDesk' },
						{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: bundleSri, title: 'Open issue triage' },
					],
				},
				{
					id: 2,
					url: `${httpsOrigin}/boards/core`,
					incognito: true,
					links: [
						{ kind: 'surface', href: '/graft/surface.json', integrity: surfSri, title: 'IssueDesk' },
						{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: bundleSri, title: 'Open issue triage' },
					],
				},
			],
			onFetch: (url, init) => {
				if (!url.startsWith(`${httpsOrigin}/api/`)) {
					return undefined;
				}
				fetchLog.push({ url, method: init?.method ?? 'GET', credentials: init?.credentials });
				if (url === `${httpsOrigin}/api/me`) {
					return Promise.resolve(new Response(JSON.stringify({ id: 'alice', name: 'Alice', role: 'maintainer' }), { status: 200, headers: { 'content-type': 'application/json' } }));
				}
				if (url.startsWith(`${httpsOrigin}/api/issues?`) || url === `${httpsOrigin}/api/issues`) {
					return Promise.resolve(
						new Response(JSON.stringify({ issues: [{ id: 'iss-1', board: 'core', title: 'Cookie leak check', status: 'open', priority: 'high', assignee: 'alice' }] }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				if (url === `${httpsOrigin}/api/issues/iss-1/close`) {
					return Promise.resolve(
						new Response(JSON.stringify({ id: 'iss-1', board: 'core', title: 'Cookie leak check', status: 'closed', priority: 'high', assignee: 'alice' }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				if (url === `${httpsOrigin}/api/issues/iss-1/reopen`) {
					return Promise.resolve(
						new Response(JSON.stringify({ id: 'iss-1', board: 'core', title: 'Cookie leak check', status: 'open', priority: 'high', assignee: 'alice' }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				return undefined;
			},
		});

		const cid = `app:${httpsOrigin}#urgent-triage`;

		// Enable & approve in BOTH normal and incognito modes.
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: surfUrl, integrity: surfSri }, h.panelSender(false))).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundleUrl, integrity: bundleSri }, h.panelSender(false))).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'approve', id: cid, specHash, buildHash: ver!.build!, incognito: false }, h.optionsSender())).toMatchObject({ ok: true });

		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: surfUrl, integrity: surfSri }, h.panelSender(true))).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: bundleUrl, integrity: bundleSri }, h.panelSender(true))).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'approve', id: cid, specHash, buildHash: ver!.build!, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });

		const findCloseKey = (node: unknown): string | undefined => {
			if (!node || typeof node !== 'object') return undefined;
			if (Array.isArray(node)) {
				for (const item of node) {
					const k = findCloseKey(item);
					if (k) return k;
				}
				return undefined;
			}
			const rec = node as Record<string, unknown>;
			if (rec.label === 'Close' && typeof rec.key === 'string') return rec.key;
			for (const val of Object.values(rec)) {
				const k = findCloseKey(val);
				if (k) return k;
			}
			return undefined;
		};

		// 1. Normal window: render, act, and Undo MUST ALL pass credentials: 'include'.
		fetchLog.length = 0;
		const normRender = await h.graft.handle({ type: 'render', id: cid }, h.contentSender(`${httpsOrigin}/boards/core`, false));
		expect(normRender.ok).toBe(true);
		const normCloseKey = findCloseKey((normRender.value as { view: unknown }).view);
		expect(normCloseKey).toBeTruthy();
		expect(await h.graft.handle({ type: 'act', id: cid, key: normCloseKey, userActivated: true }, h.contentSender(`${httpsOrigin}/boards/core`, false))).toMatchObject({ ok: true });
		expect(fetchLog.length).toBeGreaterThanOrEqual(3);
		expect(fetchLog.every((r) => r.credentials === 'include')).toBe(true);

		const normLog = (h.localData.activity as Array<{ id: string; incognito?: boolean; capability: string }>) ?? [];
		expect(normLog).toHaveLength(1);
		expect(normLog[0]!.incognito).toBeUndefined();
		const normEntryId = normLog[0]!.id;

		// Privacy-mode isolation: incognito Undo request or incognito options tab MUST refuse normal entry!
		expect(await h.graft.handle({ type: 'undo', entry: normEntryId, incognito: true }, h.optionsSender())).toMatchObject({ ok: false });
		expect(await h.graft.handle({ type: 'undo', entry: normEntryId }, h.optionsSender(true))).toMatchObject({ ok: false });
		expect(await h.graft.handle({ type: 'undo', entry: normEntryId, incognito: false }, h.optionsSender(true))).toMatchObject({ ok: false });

		// Normal Undo succeeds with credentials: 'include'.
		fetchLog.length = 0;
		expect(await h.graft.handle({ type: 'undo', entry: normEntryId, incognito: false }, h.optionsSender(false))).toMatchObject({ ok: true });
		expect(fetchLog).toEqual([{ url: `${httpsOrigin}/api/issues/iss-1/reopen`, method: 'POST', credentials: 'include' }]);

		// 2. Incognito window: render, act, and Undo MUST ALL pass credentials: 'omit' (NEVER normal profile cookies!).
		fetchLog.length = 0;
		const incRender = await h.graft.handle({ type: 'render', id: cid }, h.contentSender(`${httpsOrigin}/boards/core`, true));
		expect(incRender.ok).toBe(true);
		const incCloseKey = findCloseKey((incRender.value as { view: unknown }).view);
		expect(incCloseKey).toBeTruthy();
		expect(await h.graft.handle({ type: 'act', id: cid, key: incCloseKey, userActivated: true }, h.contentSender(`${httpsOrigin}/boards/core`, true))).toMatchObject({ ok: true });
		expect(fetchLog.length).toBeGreaterThanOrEqual(3);
		expect(fetchLog.some((r) => r.url.endsWith('/api/me'))).toBe(true);
		expect(fetchLog.some((r) => r.url.endsWith('/api/issues/iss-1/close'))).toBe(true);
		expect(fetchLog.every((r) => r.credentials === 'omit')).toBe(true);

		const incLog = (h.sessionData.incognitoActivity as Array<{ id: string; incognito?: boolean; capability: string }>) ?? [];
		expect(incLog).toHaveLength(1);
		expect(incLog[0]!.incognito).toBe(true);
		const incEntryId = incLog[0]!.id;

		// Privacy-mode isolation: normal-scoped Undo request (`incognito: false`) MUST NOT trigger private Undo!
		fetchLog.length = 0;
		expect(await h.graft.handle({ type: 'undo', entry: incEntryId, incognito: false }, h.optionsSender(false))).toMatchObject({ ok: false });
		expect(fetchLog).toEqual([]);

		// Private Undo succeeds with credentials: 'omit' and records the undo entry strictly in incognitoActivity!
		fetchLog.length = 0;
		expect(await h.graft.handle({ type: 'undo', entry: incEntryId, incognito: true }, h.optionsSender())).toMatchObject({ ok: true });
		expect(fetchLog).toEqual([{ url: `${httpsOrigin}/api/issues/iss-1/reopen`, method: 'POST', credentials: 'omit' }]);
		const incLogAfterUndo = h.sessionData.incognitoActivity as Array<{ id: string; incognito?: boolean; source: { kind: string } }>;
		expect(incLogAfterUndo.some((e) => e.source.kind === 'undo' && e.incognito === true)).toBe(true);
		expect((h.localData.activity as Array<{ source: { kind: string } }>).filter((e) => e.source.kind === 'undo')).toHaveLength(1);
	});

	it('serializes syncDynamicContentScripts via a single promise chain and recovers after a prior rejection (Finding 2)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const httpsOrigin = 'https://sync-race.example';
		const rawSurf = structuredClone(s.surfaceV1);
		delete rawSurf.hash;
		(rawSurf.model as { app: { origins: string[] } }).app.origins = [`${httpsOrigin}/*`];
		const surfJson = JSON.stringify(rawSurf);
		const surfSri = await computeIntegrity(encode(surfJson));
		const surfUrl = `${httpsOrigin}/graft/surface.json`;

		let pauseFirstContains = false;
		let resolvePausedContains: (() => void) | undefined;
		let notifyPausedContains: (() => void) | undefined;
		const pausedContainsEntered = new Promise<void>((resolve) => {
			notifyPausedContains = resolve;
		});
		let failNextLocalGet = false;

		const h = await createBackgroundHarness({
			permittedOrigins: new Set<string>([`${httpsOrigin}/*`]),
			files: { [surfUrl]: surfJson },
			tabs: [
				{
					id: 1,
					url: `${httpsOrigin}/boards/core`,
					links: [{ kind: 'surface', href: '/graft/surface.json', integrity: surfSri, title: 'IssueDesk' }],
				},
			],
			onPermissionsContains: async () => {
				if (pauseFirstContains) {
					pauseFirstContains = false;
					notifyPausedContains?.();
					await new Promise<void>((resolve) => {
						resolvePausedContains = resolve;
					});
				}
			},
			onLocalGet: () => {
				if (failNextLocalGet) {
					failNextLocalGet = false;
					throw new Error('simulated storage.local read error');
				}
			},
		});

		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: surfUrl, integrity: surfSri }, h.panelSender())).toMatchObject({ ok: true });
		expect(h.registeredScripts.has(siteContentScriptId(httpsOrigin))).toBe(true);

		// (a) Overlapping enable + disable sync: pause Call 1 while surface is enabled, flip surface disabled in storage,
		// invoke Call 2 concurrently, then release Call 1 -> Call 2 MUST run after Call 1 and unregister the script!
		pauseFirstContains = true;
		const sync1 = h.graft.syncDynamicContentScripts();
		await pausedContainsEntered;

		// Flip stored surface to disabled while sync1 is mid-flight, then launch sync2.
		const sites = h.localData.siteSurfaces as Record<string, StoredSiteSurface>;
		sites[httpsOrigin] = { ...sites[httpsOrigin]!, enabled: false };
		const sync2 = h.graft.syncDynamicContentScripts();

		// Release sync1; both settle and final registered state MUST be unregistered (sync1 cannot overwrite sync2).
		resolvePausedContains?.();
		await Promise.all([sync1, sync2]);
		expect(h.registeredScripts.size).toBe(0);

		// (b) A failing earlier sync MUST NOT wedge subsequent syncs: re-enable surface, fail sync3, queue sync4 -> sync3 rejects, sync4 succeeds!
		sites[httpsOrigin] = { ...sites[httpsOrigin]!, enabled: true };
		failNextLocalGet = true;
		const sync3 = h.graft.syncDynamicContentScripts();
		const sync4 = h.graft.syncDynamicContentScripts();
		await expect(sync3).rejects.toThrow(/simulated storage\.local read error/);
		await expect(sync4).resolves.toBeUndefined();
		expect(h.registeredScripts.has(siteContentScriptId(httpsOrigin))).toBe(true);
	});

	it('persists and hydrates appPage cooldown guards across a simulated MV3 worker restart for both normal and incognito tabs (Finding 3)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const httpsOrigin = 'https://guarded-app.example';
		const rawSurf = structuredClone(s.surfaceV1);
		delete rawSurf.hash;
		(rawSurf.model as { app: { origins: string[] } }).app.origins = [`${httpsOrigin}/*`];
		rawSurf.capabilities['issues.close'] = {
			...rawSurf.capabilities['issues.close']!,
			guards: { cooldownMs: 60_000 },
		};
		const surfHash = await hashSurface(rawSurf);
		const surf: Surface = { ...rawSurf, hash: surfHash };
		const surfJson = JSON.stringify(rawSurf);
		const surfSri = await computeIntegrity(encode(surfJson));
		const surfUrl = `${httpsOrigin}/graft/surface.json`;

		const specSource = await (await fetch(`${s.origin}/graft/urgent-triage.md`)).text();
		const specHash = await hashSpec(specSource);
		const spec = validateSpec(specSource, { surface: surf }).spec!;
		const baseBundle = JSON.parse(await (await fetch(`${s.origin}/graft/urgent-triage.bundle.json`)).text()) as CustomizationBundle;
		const build: Build = {
			...structuredClone(baseBundle.builds[0]!.build),
			surface: { host: 'browser', hostVersion: surf.hostVersion, hash: surfHash },
			spec: { id: spec.manifest.id, hash: specHash },
		};
		build.refs = extractRefs(build, surf, browserA2UIFormat);
		const [ver] = await verifyInContractSandbox([{ build, spec, surface: surf }]);
		expect(ver?.passed).toBe(true);
		const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
		const bundleSri = await computeIntegrity(encode(bundleJson));
		const bundleUrl = `${httpsOrigin}/graft/urgent-triage.bundle.json`;

		const makeHarnessOpts = (initialLocalData?: Record<string, unknown>, initialSessionData?: Record<string, unknown>) => ({
			permittedOrigins: new Set<string>([`${httpsOrigin}/*`]),
			files: { [surfUrl]: surfJson, [bundleUrl]: bundleJson },
			...(initialLocalData ? { initialLocalData } : {}),
			...(initialSessionData ? { initialSessionData } : {}),
			tabs: [
				{
					id: 1,
					url: `${httpsOrigin}/boards/core`,
					incognito: false,
					links: [
						{ kind: 'surface' as const, href: '/graft/surface.json', integrity: surfSri, title: 'IssueDesk' },
						{ kind: 'bundle' as const, href: '/graft/urgent-triage.bundle.json', integrity: bundleSri, title: 'Open issue triage' },
					],
				},
				{
					id: 2,
					url: `${httpsOrigin}/boards/core`,
					incognito: true,
					links: [
						{ kind: 'surface' as const, href: '/graft/surface.json', integrity: surfSri, title: 'IssueDesk' },
						{ kind: 'bundle' as const, href: '/graft/urgent-triage.bundle.json', integrity: bundleSri, title: 'Open issue triage' },
					],
				},
			],
			onFetch: (url: string) => {
				if (url === `${httpsOrigin}/api/me`) {
					return Promise.resolve(new Response(JSON.stringify({ id: 'alice', name: 'Alice', role: 'maintainer' }), { status: 200, headers: { 'content-type': 'application/json' } }));
				}
				if (url.startsWith(`${httpsOrigin}/api/issues?`) || url === `${httpsOrigin}/api/issues`) {
					return Promise.resolve(
						new Response(JSON.stringify({ issues: [{ id: 'iss-1', board: 'core', title: 'Guard test', status: 'open', priority: 'high', assignee: 'alice' }] }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				if (url === `${httpsOrigin}/api/issues/iss-1/close`) {
					return Promise.resolve(
						new Response(JSON.stringify({ id: 'iss-1', board: 'core', title: 'Guard test', status: 'closed', priority: 'high', assignee: 'alice' }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						}),
					);
				}
				return undefined;
			},
		});

		const cid = `app:${httpsOrigin}#urgent-triage`;
		const h1 = await createBackgroundHarness(makeHarnessOpts());
		expect(await h1.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: surfUrl, integrity: surfSri }, h1.panelSender(false))).toMatchObject({ ok: true });
		expect(await h1.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundleUrl, integrity: bundleSri }, h1.panelSender(false))).toMatchObject({ ok: true });
		expect(await h1.graft.handle({ type: 'approve', id: cid, specHash, buildHash: ver!.build!, incognito: false }, h1.optionsSender())).toMatchObject({ ok: true });

		expect(await h1.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: surfUrl, integrity: surfSri }, h1.panelSender(true))).toMatchObject({ ok: true });
		expect(await h1.graft.handle({ type: 'panel-offer-add', tabId: 2, kind: 'bundle', url: bundleUrl, integrity: bundleSri }, h1.panelSender(true))).toMatchObject({ ok: true });
		expect(await h1.graft.handle({ type: 'approve', id: cid, specHash, buildHash: ver!.build!, incognito: true }, h1.optionsSender())).toMatchObject({ ok: true });

		const render1 = await h1.graft.handle({ type: 'render', id: cid }, h1.contentSender(`${httpsOrigin}/boards/core`, false));
		const findCloseKey = (node: unknown): string | undefined => {
			if (!node || typeof node !== 'object') return undefined;
			if (Array.isArray(node)) {
				for (const item of node) {
					const k = findCloseKey(item);
					if (k) return k;
				}
				return undefined;
			}
			const rec = node as Record<string, unknown>;
			if (rec.label === 'Close' && typeof rec.key === 'string') return rec.key;
			for (const val of Object.values(rec)) {
				const k = findCloseKey(val);
				if (k) return k;
			}
			return undefined;
		};
		const closeKey = findCloseKey((render1.value as { view: unknown }).view);
		expect(closeKey).toBeTruthy();

		// First act in normal + incognito windows succeeds and persists guardState / incognitoGuardState.
		expect(await h1.graft.handle({ type: 'act', id: cid, key: closeKey, userActivated: true }, h1.contentSender(`${httpsOrigin}/boards/core`, false))).toMatchObject({
			ok: true,
			value: { notice: { tone: 'success' } },
		});
		expect(await h1.graft.handle({ type: 'act', id: cid, key: closeKey, userActivated: true }, h1.contentSender(`${httpsOrigin}/boards/core`, true))).toMatchObject({
			ok: true,
			value: { notice: { tone: 'success' } },
		});
		expect(Object.keys((h1.localData.guardState as Record<string, unknown>) ?? {})).toContain(`normal:${cid}:issues.close`);
		expect(Object.keys((h1.localData.guardState as Record<string, unknown>) ?? {}).some((k) => k.startsWith('incognito:'))).toBe(false);
		expect(Object.keys((h1.sessionData.incognitoGuardState as Record<string, unknown>) ?? {})).toContain(`incognito:${cid}:issues.close`);

		// Simulate an MV3 service worker restart: fresh background module over the SAME persisted localData & sessionData!
		const h2 = await createBackgroundHarness(makeHarnessOpts(h1.localData, h1.sessionData));
		const normalAfterRestart = await h2.graft.handle({ type: 'act', id: cid, key: closeKey, userActivated: true }, h2.contentSender(`${httpsOrigin}/boards/core`, false));
		expect(normalAfterRestart).toMatchObject({
			ok: true,
			value: { notice: { tone: 'error', text: expect.stringMatching(/wait|cooldown/i) } },
		});
		const incAfterRestart = await h2.graft.handle({ type: 'act', id: cid, key: closeKey, userActivated: true }, h2.contentSender(`${httpsOrigin}/boards/core`, true));
		expect(incAfterRestart).toMatchObject({
			ok: true,
			value: { notice: { tone: 'error', text: expect.stringMatching(/wait|cooldown/i) } },
		});
	});

	it('promotes readyToPromote siblings atomically on loopback session grants and when removing a blocking sibling (Finding 4)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const loopOrigin = 'http://127.0.0.1:4599';

		const makeVersionedSurface = async (basePath: string, hostVersion: string) => {
			const raw = structuredClone(s.surfaceV1);
			delete raw.hash;
			raw.hostVersion = hostVersion;
			const model = raw.model as {
				app: { origins: string[]; basePath?: string };
				anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
				viewer: { binding: { path: string }; role: string };
			};
			model.app.origins = [`${loopOrigin}/*`];
			model.app.basePath = basePath;
			for (const anchor of Object.values(model.anchors)) {
				anchor.pages = anchor.pages.map((p) => `${basePath}${p}`);
			}
			model.viewer.binding.path = `${basePath}${model.viewer.binding.path}`;
			for (const cap of Object.values(raw.capabilities)) {
				const b = cap.binding as { path?: string } | undefined;
				if (b?.path) {
					b.path = `${basePath}${b.path}`;
				}
			}
			const hash = await hashSurface(raw);
			const surface: Surface = { ...raw, hash };
			const json = JSON.stringify(raw);
			return { surface, json, sri: await computeIntegrity(encode(json)) };
		};

		const surfV1 = await makeVersionedSurface('/issues/v1', '1.0');
		const surfV2 = await makeVersionedSurface('/issues', '2.0');
		const surfV1Url = `${loopOrigin}/issues/v1/graft/surface.json`;
		const surfV2Url = `${loopOrigin}/issues/graft/surface.json`;

		const makeWidgetBundle = async (specId: string, title: string, surface: Surface) => {
			const specSource = `---\ngraft: 1\nid: ${specId}\nhost: browser\nmount:\n  slot: board.sidebar\n  title: ${title}\npermissions:\n  - issues:read\naudience:\n  - maintainer\n---\n\n# ${title}\n\n## Acceptance criteria\n\n- Lists open issues {#open-issues}\n`;
			const specHash = await hashSpec(specSource);
			const spec = validateSpec(specSource, { surface }).spec!;
			const build: Build = {
				graft: 1,
				spec: { id: specId, hash: specHash },
				surface: { host: 'browser', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'board.sidebar', title },
				data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
				events: {},
				ui: {
					protocol: PROTOCOL,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['table'] },
						{ id: 'table', component: 'Table', rows: { '@path': '/open/issues' }, empty: 'None', fields: [{ id: 'title', label: 'Issue', primary: true }] },
					],
				},
				checks: [
					{
						criterion: 'open-issues',
						fixtures: {
							users: [{ as: 'alice', role: 'maintainer' }],
							slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
							issues: [{ id: 'i1', board: 'core', title: `${title} row`, priority: 'high', status: 'open', assignee: 'alice' }],
						},
						view_as: 'alice',
						expect: [{ rows: [`${title} row`] }],
					},
				],
				refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, surface, browserA2UIFormat);
			const [ver] = await verifyInContractSandbox([{ build, spec, surface }]);
			expect(ver?.passed).toBe(true);
			const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
			return { bundleJson, sri: await computeIntegrity(encode(bundleJson)) };
		};

		const b1 = await makeWidgetBundle('w-1', 'Widget 1', surfV1.surface);
		const b2 = await makeWidgetBundle('w-2', 'Widget 2', surfV1.surface);
		const b1Url = `${loopOrigin}/issues/v1/graft/w-1.bundle.json`;
		const b2Url = `${loopOrigin}/issues/v1/graft/w-2.bundle.json`;
		const w1 = `app:${loopOrigin}#w-1`;
		const w2 = `app:${loopOrigin}#w-2`;

		const makeHarness = async () => {
			const h = await createBackgroundHarness({
				permittedOrigins: new Set<string>(['http://127.0.0.1/*']),
				onTabSendMessage: () => Promise.reject(new Error('No content script')),
				files: {
					[surfV1Url]: surfV1.json,
					[surfV2Url]: surfV2.json,
					[b1Url]: b1.bundleJson,
					[b2Url]: b2.bundleJson,
				},
				tabs: [
					{
						id: 1,
						url: `${loopOrigin}/issues/v1/boards/core`,
						links: [
							{ kind: 'surface', href: '/issues/v1/graft/surface.json', integrity: surfV1.sri, title: 'V1' },
							{ kind: 'bundle', href: '/issues/v1/graft/w-1.bundle.json', integrity: b1.sri, title: 'Widget 1' },
							{ kind: 'bundle', href: '/issues/v1/graft/w-2.bundle.json', integrity: b2.sri, title: 'Widget 2' },
						],
					},
					{
						id: 2,
						url: `${loopOrigin}/issues/boards/core`,
						links: [{ kind: 'surface', href: '/issues/graft/surface.json', integrity: surfV2.sri, title: 'V2' }],
					},
				],
				onFetch: (url) => {
					if (url.endsWith('/api/me')) {
						return Promise.resolve(new Response(JSON.stringify({ id: 'alice', name: 'Alice', role: 'maintainer' }), { status: 200, headers: { 'content-type': 'application/json' } }));
					}
					if (url.includes('/api/issues')) {
						return Promise.resolve(
							new Response(JSON.stringify({ issues: [{ id: 'i1', board: 'core', title: 'Loopback widening', status: 'open', priority: 'high', assignee: 'alice' }] }), {
								status: 200,
								headers: { 'content-type': 'application/json' },
							}),
						);
					}
					return undefined;
				},
			});
			expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: surfV1Url, integrity: surfV1.sri }, h.panelSender())).toMatchObject({ ok: true });
			expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: b1Url, integrity: b1.sri }, h.panelSender())).toMatchObject({ ok: true });
			expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: b2Url, integrity: b2.sri }, h.panelSender())).toMatchObject({ ok: true });
			const rows = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string }>;
			for (const cid of [w1, w2]) {
				const row = rows.find((r) => r.id === cid)!;
				// Loopback default -> session-scoped grant (persistLoopback omitted).
				expect(await h.graft.handle({ type: 'approve', id: cid, specHash: row.specHash, buildHash: row.buildHash }, h.optionsSender())).toMatchObject({ ok: true });
			}
			// Detect widening update `/issues/v1` -> `/issues`.
			expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: surfV2Url, integrity: surfV2.sri }, h.panelSender())).toMatchObject({
				ok: true,
				value: { status: 'update-staged', hash: surfV2.surface.hash },
			});
			return h;
		};

		// Scenario A: Loopback session-scoped widening promotion of w-1 then w-2 keeps session grants strictly in storage.session!
		const hA = await makeHarness();
		const rowsA = (await hA.graft.handle({ type: 'list' }, hA.optionsSender())).value as Array<{ id: string; staged?: { specHash: string; buildHash: string } }>;
		const s1A = rowsA.find((r) => r.id === w1)!.staged!;
		const s2A = rowsA.find((r) => r.id === w2)!.staged!;

		expect(await hA.graft.handle({ type: 'approve-staged', id: w1, specHash: s1A.specHash, buildHash: s1A.buildHash }, hA.optionsSender())).toMatchObject({ ok: true });
		// Disk record MUST NOT persist session grant scopes; live staged grant stays in storage.session.sessionGrants[w1].staged!
		const diskW1 = (hA.localData.customizations as Record<string, Installed>)[w1]!;
		expect(diskW1.grant).toBeNull();
		expect(diskW1.staged?.readyToPromote?.grantScope).toBe('session');
		expect(diskW1.staged?.readyToPromote?.grant).toEqual([]);
		const sgAfterW1 = hA.sessionData.sessionGrants as Record<string, { active?: { grant: string[] }; staged?: { grant: string[] } }>;
		expect(sgAfterW1[w1]?.active?.grant).toEqual(['issues:read']);
		expect(sgAfterW1[w1]?.staged?.grant).toEqual(['issues:read']);
		// w-1 remains mounted on `/issues/v1`!
		expect(((await hA.graft.handle({ type: 'mounts' }, hA.contentSender(`${loopOrigin}/issues/v1/boards/core`))).value as Array<{ id: string }>).map((m) => m.id).sort()).toEqual(
			[w1, w2].sort(),
		);

		// Approving w-2 promotes BOTH w-1 and w-2 atomically with active + previous session grants!
		expect(await hA.graft.handle({ type: 'approve-staged', id: w2, specHash: s2A.specHash, buildHash: s2A.buildHash }, hA.optionsSender())).toMatchObject({ ok: true });
		expect(((hA.localData.siteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin])?.basePath).toBe('/issues');
		const sgAfterW2 = hA.sessionData.sessionGrants as Record<string, { active?: { grant: string[] }; previous?: { grant: string[] }; staged?: unknown }>;
		expect(sgAfterW2[w1]?.active?.grant).toEqual(['issues:read']);
		expect(sgAfterW2[w1]?.previous?.grant).toEqual(['issues:read']);
		expect(sgAfterW2[w1]?.staged).toBeUndefined();
		expect(sgAfterW2[w2]?.active?.grant).toEqual(['issues:read']);
		expect(sgAfterW2[w2]?.previous?.grant).toEqual(['issues:read']);
		expect(((hA.localData.customizations as Record<string, Installed>)[w1]!).grant).toBeNull();
		expect(((await hA.graft.handle({ type: 'mounts' }, hA.contentSender(`${loopOrigin}/issues/boards/core`))).value as Array<{ id: string }>).map((m) => m.id).sort()).toEqual(
			[w1, w2].sort(),
		);

		// Scenario B: Removing blocking sibling w-2 while w-1 is readyToPromote atomically promotes siteSurfaces[origin] and w-1!
		const hB = await makeHarness();
		const rowsB = (await hB.graft.handle({ type: 'list' }, hB.optionsSender())).value as Array<{ id: string; staged?: { specHash: string; buildHash: string } }>;
		const s1B = rowsB.find((r) => r.id === w1)!.staged!;
		expect(await hB.graft.handle({ type: 'approve-staged', id: w1, specHash: s1B.specHash, buildHash: s1B.buildHash }, hB.optionsSender())).toMatchObject({ ok: true });
		expect(((hB.localData.siteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin])?.basePath).toBe('/issues/v1');

		hB.executedScriptFiles.length = 0;
		expect(await hB.graft.handle({ type: 'remove', id: w2 }, hB.optionsSender())).toMatchObject({ ok: true });
		expect(((hB.localData.siteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin])?.basePath).toBe('/issues');
		expect(((hB.localData.siteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin])?.pendingUpdate).toBeUndefined();
		const w1AfterRemove = (hB.localData.customizations as Record<string, Installed>)[w1]!;
		expect(w1AfterRemove.build.surface.hash).toBe(surfV2.surface.hash);
		expect(w1AfterRemove.staged).toBeUndefined();
		expect(w1AfterRemove.previous?.build.surface.hash).toBe(surfV1.surface.hash);
		expect(hB.executedScriptFiles.some((e) => e.tabId === 2 && e.files.includes('content.js'))).toBe(true);
		expect(((await hB.graft.handle({ type: 'mounts' }, hB.contentSender(`${loopOrigin}/issues/boards/core`))).value as Array<{ id: string }>).map((m) => m.id)).toEqual([w1]);
		expect((await hB.graft.handle({ type: 'render', id: w1 }, hB.contentSender(`${loopOrigin}/issues/boards/core`))).ok).toBe(true);

		// Scenario C: If storage.session clears (browser restart) after loopback w-1 became readyToPromote,
		// approving w-2 MUST NOT silently promote w-1 with an expired session grant!
		const hC = await makeHarness();
		const rowsC = (await hC.graft.handle({ type: 'list' }, hC.optionsSender())).value as Array<{ id: string; staged?: { specHash: string; buildHash: string } }>;
		const s1C = rowsC.find((r) => r.id === w1)!.staged!;
		const s2C = rowsC.find((r) => r.id === w2)!.staged!;
		expect(await hC.graft.handle({ type: 'approve-staged', id: w1, specHash: s1C.specHash, buildHash: s1C.buildHash }, hC.optionsSender())).toMatchObject({ ok: true });
		// Simulate browser restart wiping storage.session.
		delete hC.sessionData.sessionGrants;
		expect(await hC.graft.handle({ type: 'approve-staged', id: w2, specHash: s2C.specHash, buildHash: s2C.buildHash }, hC.optionsSender())).toMatchObject({ ok: true });
		// Because w-1's staged session grant expired, w-1 still blocks widening: site stays at `/issues/v1` and w-2 defers!
		expect(((hC.localData.siteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin])?.basePath).toBe('/issues/v1');
		expect(((hC.localData.customizations as Record<string, Installed>)[w1]!).build.surface.hash).toBe(surfV1.surface.hash);
		expect(((hC.localData.customizations as Record<string, Installed>)[w2]!).staged?.readyToPromote?.surfaceHash).toBe(surfV2.surface.hash);
	});

	it('rolls back local state when remove-site-surface fails storage.session.set and sweeps orphaned session grants on retry even when !existing (Finding 5)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const loopOrigin = s.origin;
		const surfUrl = `${loopOrigin}/graft/surface.json`;
		const bundleUrl = `${loopOrigin}/graft/urgent-triage.bundle.json`;
		const cid = `app:${loopOrigin}#urgent-triage`;

		let failNextSessionSet = false;
		const h = await createBackgroundHarness({
			permittedOrigins: new Set<string>(['http://127.0.0.1/*']),
			realFetchOrigins: [loopOrigin],
			tabs: [
				{
					id: 1,
					url: `${loopOrigin}/boards/core`,
					links: [
						{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV1Integrity, title: 'IssueDesk' },
						{ kind: 'bundle', href: '/graft/urgent-triage.bundle.json', integrity: s.bundleV1Integrity, title: 'Open issue triage' },
					],
				},
			],
			onSessionSet: () => {
				if (failNextSessionSet) {
					failNextSessionSet = false;
					throw new Error('simulated storage.session write error');
				}
			},
		});

		// Enable surface and approve loopback customization (creates sessionGrants[cid]).
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: surfUrl, integrity: s.surfaceV1Integrity }, h.panelSender())).toMatchObject({ ok: true });
		expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: bundleUrl, integrity: s.bundleV1Integrity }, h.panelSender())).toMatchObject({ ok: true });
		const row = ((await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; approved: boolean }>).find((r) => r.id === cid)!;
		expect(await h.graft.handle({ type: 'approve', id: cid, specHash: row.specHash, buildHash: row.buildHash }, h.optionsSender())).toMatchObject({ ok: true });
		expect(Object.hasOwn((h.sessionData.sessionGrants as Record<string, unknown>) ?? {}, cid)).toBe(true);
		expect(h.registeredScripts.has(siteContentScriptId(loopOrigin))).toBe(true);

		// 1. Fail storage.session.set during remove-site-surface -> returns error AND rolls back local siteSurfaces!
		failNextSessionSet = true;
		const failedRemove = await h.graft.handle({ type: 'remove-site-surface', origin: loopOrigin }, h.optionsSender());
		expect(failedRemove.ok).toBe(false);
		expect(failedRemove.error).toMatch(/simulated storage\.session write error/);
		expect(Object.hasOwn((h.localData.siteSurfaces as Record<string, unknown>) ?? {}, loopOrigin)).toBe(true);
		expect(Object.hasOwn((h.sessionData.sessionGrants as Record<string, unknown>) ?? {}, cid)).toBe(true);
		expect(h.registeredScripts.has(siteContentScriptId(loopOrigin))).toBe(true);

		// 2. Retrying remove-site-surface succeeds cleanly and clears BOTH local surface and sessionGrants!
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: loopOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		expect(Object.hasOwn((h.localData.siteSurfaces as Record<string, unknown>) ?? {}, loopOrigin)).toBe(false);
		expect(Object.hasOwn((h.sessionData.sessionGrants as Record<string, unknown>) ?? {}, cid)).toBe(false);
		expect(h.registeredScripts.has(siteContentScriptId(loopOrigin))).toBe(false);

		// 3. Orphaned session grant scenario: siteSurfaces[loopOrigin] is ALREADY absent (!existing),
		// while stale sessionGrants[cid] & compileIntents remain -> retrying remove-site-surface STILL sweeps them,
		// so re-enabling the surface does NOT restore approved: true!
		h.sessionData.sessionGrants = {
			[cid]: {
				active: {
					grant: ['issues:read', 'issues:write'],
					approvedAt: new Date().toISOString(),
					specHash: row.specHash,
					buildHash: row.buildHash,
				},
			},
		};
		h.sessionData.compileIntents = {
			'stale-token': {
				token: 'stale-token',
				origin: loopOrigin,
				incognito: false,
				host: 'browser',
				surfaceHash: s.surfaceV1.hash!,
				specId: 'urgent-triage',
				title: 'Stale',
				source: '',
				specHash: row.specHash,
				offer: { kind: 'spec', url: `${loopOrigin}/graft/urgent-triage.md`, integrity: s.specV1Integrity },
				createdAt: Date.now(),
				expiresAt: Date.now() + 60_000,
			},
		};
		expect(await h.graft.handle({ type: 'remove-site-surface', origin: loopOrigin }, h.optionsSender())).toMatchObject({ ok: true });
		expect(Object.hasOwn((h.sessionData.sessionGrants as Record<string, unknown>) ?? {}, cid)).toBe(false);
		expect(Object.hasOwn((h.sessionData.compileIntents as Record<string, unknown>) ?? {}, 'stale-token')).toBe(false);

		// Re-enabling the same site surface MUST keep the customization unapproved (`approved: false`).
		h.fakeBrowser.permissions.contains.mockImplementation(async () => true);
		expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: surfUrl, integrity: s.surfaceV1Integrity }, h.panelSender())).toMatchObject({ ok: true });
		const listedAfterReenable = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; approved: boolean }>;
		expect(listedAfterReenable.find((r) => r.id === cid)?.approved).toBe(false);
	});

	it('removes blocking siblings cleanly without auto-promoting readyToPromote or injecting content.js under disableSiteOffers or safeMode (normal and incognito)', async () => {
		activeServer = await startSiteSurfaceServer();
		const s = activeServer;
		const loopOrigin = 'http://127.0.0.1:4601';

		const makeVersionedSurface = async (basePath: string, hostVersion: string) => {
			const raw = structuredClone(s.surfaceV1);
			delete raw.hash;
			raw.hostVersion = hostVersion;
			const model = raw.model as {
				app: { origins: string[]; basePath?: string };
				anchors: Record<string, { pages: string[]; selectors: string[]; insert: string }>;
				viewer: { binding: { path: string }; role: string };
			};
			model.app.origins = [`${loopOrigin}/*`];
			model.app.basePath = basePath;
			for (const anchor of Object.values(model.anchors)) {
				anchor.pages = anchor.pages.map((p) => `${basePath}${p}`);
			}
			model.viewer.binding.path = `${basePath}${model.viewer.binding.path}`;
			for (const cap of Object.values(raw.capabilities)) {
				const b = cap.binding as { path?: string } | undefined;
				if (b?.path) {
					b.path = `${basePath}${b.path}`;
				}
			}
			const hash = await hashSurface(raw);
			const surface: Surface = { ...raw, hash };
			const json = JSON.stringify(raw);
			return { surface, json, sri: await computeIntegrity(encode(json)) };
		};

		const surfV1 = await makeVersionedSurface('/issues/v1', '1.0');
		const surfV2 = await makeVersionedSurface('/issues', '2.0');
		const surfV1Url = `${loopOrigin}/issues/v1/graft/surface.json`;
		const surfV2Url = `${loopOrigin}/issues/graft/surface.json`;

		const makeWidgetBundle = async (specId: string, title: string, surface: Surface) => {
			const specSource = `---\ngraft: 1\nid: ${specId}\nhost: browser\nmount:\n  slot: board.sidebar\n  title: ${title}\npermissions:\n  - issues:read\naudience:\n  - maintainer\n---\n\n# ${title}\n\n## Acceptance criteria\n\n- Lists open issues {#open-issues}\n`;
			const specHash = await hashSpec(specSource);
			const spec = validateSpec(specSource, { surface }).spec!;
			const build: Build = {
				graft: 1,
				spec: { id: specId, hash: specHash },
				surface: { host: 'browser', hostVersion: surface.hostVersion, hash: surface.hash! },
				mount: { slot: 'board.sidebar', title },
				data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' }, status: 'open' } } },
				events: {},
				ui: {
					protocol: PROTOCOL,
					catalogId: 'graft:browser',
					components: [
						{ id: 'root', component: 'Column', children: ['table'] },
						{ id: 'table', component: 'Table', rows: { '@path': '/open/issues' }, empty: 'None', fields: [{ id: 'title', label: 'Issue', primary: true }] },
					],
				},
				checks: [
					{
						criterion: 'open-issues',
						fixtures: {
							users: [{ as: 'alice', role: 'maintainer' }],
							slots: { 'board.sidebar': [{ board: { id: 'core' } }] },
							issues: [{ id: 'i1', board: 'core', title: `${title} row`, priority: 'high', status: 'open', assignee: 'alice' }],
						},
						view_as: 'alice',
						expect: [{ rows: [`${title} row`] }],
					},
				],
				refs: { slot: 'board.sidebar', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
			};
			build.refs = extractRefs(build, surface, browserA2UIFormat);
			const [ver] = await verifyInContractSandbox([{ build, spec, surface }]);
			expect(ver?.passed).toBe(true);
			const bundleJson = JSON.stringify(await createBundle(specSource, spec, [{ build, verification: ver! }]));
			return { bundleJson, sri: await computeIntegrity(encode(bundleJson)) };
		};

		const b1 = await makeWidgetBundle('w-1', 'Widget 1', surfV1.surface);
		const b2 = await makeWidgetBundle('w-2', 'Widget 2', surfV1.surface);
		const b1Url = `${loopOrigin}/issues/v1/graft/w-1.bundle.json`;
		const b2Url = `${loopOrigin}/issues/v1/graft/w-2.bundle.json`;
		const w1 = `app:${loopOrigin}#w-1`;
		const w2 = `app:${loopOrigin}#w-2`;

		const setupReadyToPromote = async (incognito: boolean) => {
			const h = await createBackgroundHarness({
				permittedOrigins: new Set<string>(['http://127.0.0.1/*']),
				onTabSendMessage: () => Promise.reject(new Error('No content script')),
				files: {
					[surfV1Url]: surfV1.json,
					[surfV2Url]: surfV2.json,
					[b1Url]: b1.bundleJson,
					[b2Url]: b2.bundleJson,
				},
				tabs: [
					{
						id: 1,
						url: `${loopOrigin}/issues/v1/boards/core`,
						incognito,
						links: [
							{ kind: 'surface', href: '/issues/v1/graft/surface.json', integrity: surfV1.sri, title: 'V1' },
							{ kind: 'bundle', href: '/issues/v1/graft/w-1.bundle.json', integrity: b1.sri, title: 'Widget 1' },
							{ kind: 'bundle', href: '/issues/v1/graft/w-2.bundle.json', integrity: b2.sri, title: 'Widget 2' },
						],
					},
					{
						id: 2,
						url: `${loopOrigin}/issues/boards/core`,
						incognito,
						links: [{ kind: 'surface', href: '/issues/graft/surface.json', integrity: surfV2.sri, title: 'V2' }],
					},
				],
			});
			expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 1, url: surfV1Url, integrity: surfV1.sri }, h.panelSender(incognito))).toMatchObject({ ok: true });
			expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: b1Url, integrity: b1.sri }, h.panelSender(incognito))).toMatchObject({ ok: true });
			expect(await h.graft.handle({ type: 'panel-offer-add', tabId: 1, kind: 'bundle', url: b2Url, integrity: b2.sri }, h.panelSender(incognito))).toMatchObject({ ok: true });
			const rows = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; specHash: string; buildHash: string; incognito?: boolean }>;
			for (const cid of [w1, w2]) {
				const row = rows.find((r) => r.id === cid && Boolean(r.incognito) === incognito)!;
				expect(await h.graft.handle({ type: 'approve', id: cid, specHash: row.specHash, buildHash: row.buildHash, incognito }, h.optionsSender())).toMatchObject({ ok: true });
			}
			expect(await h.graft.handle({ type: 'panel-surface-enable', tabId: 2, url: surfV2Url, integrity: surfV2.sri }, h.panelSender(incognito))).toMatchObject({
				ok: true,
				value: { status: 'update-staged', hash: surfV2.surface.hash },
			});
			const stagedRows = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{
				id: string;
				incognito?: boolean;
				staged?: { specHash: string; buildHash: string };
			}>;
			const s1 = stagedRows.find((r) => r.id === w1 && Boolean(r.incognito) === incognito)!.staged!;
			expect(await h.graft.handle({ type: 'approve-staged', id: w1, specHash: s1.specHash, buildHash: s1.buildHash, incognito }, h.optionsSender())).toMatchObject({ ok: true });
			h.executedScriptFiles.length = 0;
			return { h, s1 };
		};

		// 1. Normal mode + managed disableSiteOffers: true -> removes w-2, leaves w-1 readyToPromote & pendingUpdate untouched, ZERO executeScript!
		{
			const { h } = await setupReadyToPromote(false);
			h.managedData.disableSiteOffers = true;
			h.emitManagedChanged({ disableSiteOffers: { newValue: true } });
			h.executedScriptFiles.length = 0;

			expect(await h.graft.handle({ type: 'remove', id: w2 }, h.optionsSender())).toEqual({ ok: true, value: null });
			const custs = h.localData.customizations as Record<string, Installed>;
			expect(custs[w2]).toBeUndefined();
			expect(custs[w1]?.build.surface.hash).toBe(surfV1.surface.hash);
			expect(custs[w1]?.staged?.readyToPromote?.surfaceHash).toBe(surfV2.surface.hash);
			const sg = h.sessionData.sessionGrants as Record<string, { active?: { grant: string[] }; staged?: { grant: string[] } }>;
			expect(sg[w2]).toBeUndefined();
			expect(sg[w1]?.staged?.grant).toEqual(['issues:read']);
			const site = (h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin]!;
			expect(site.basePath).toBe('/issues/v1');
			expect(site.pendingUpdate?.surface.hash).toBe(surfV2.surface.hash);
			expect(h.executedScriptFiles).toEqual([]);
		}

		// 2. Normal mode + local safeMode: true -> removes w-2 without promotion or executeScript; leaving safeMode lets apply-site-surface-update promote cleanly!
		{
			const { h } = await setupReadyToPromote(false);
			expect(await h.graft.handle({ type: 'safe-mode', on: true }, h.optionsSender())).toEqual({ ok: true, value: null });
			h.executedScriptFiles.length = 0;

			expect(await h.graft.handle({ type: 'remove', id: w2 }, h.optionsSender())).toEqual({ ok: true, value: null });
			const custs = h.localData.customizations as Record<string, Installed>;
			expect(custs[w2]).toBeUndefined();
			expect(custs[w1]?.build.surface.hash).toBe(surfV1.surface.hash);
			expect(custs[w1]?.staged?.readyToPromote?.surfaceHash).toBe(surfV2.surface.hash);
			const site = (h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin]!;
			expect(site.basePath).toBe('/issues/v1');
			expect(site.pendingUpdate?.surface.hash).toBe(surfV2.surface.hash);
			expect(h.executedScriptFiles).toEqual([]);

			// Once safeMode is turned off, apply-site-surface-update atomically promotes the deferred readyToPromote w-1 and injects tab 2!
			expect(await h.graft.handle({ type: 'safe-mode', on: false }, h.optionsSender())).toEqual({ ok: true, value: null });
			expect(await h.graft.handle({ type: 'apply-site-surface-update', origin: loopOrigin, expectedHash: surfV2.surface.hash }, h.optionsSender())).toMatchObject({ ok: true });
			expect((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin]?.basePath).toBe('/issues');
			expect((h.localData.customizations as Record<string, Installed>)[w1]?.build.surface.hash).toBe(surfV2.surface.hash);
			expect((h.localData.customizations as Record<string, Installed>)[w1]?.staged).toBeUndefined();
			expect(h.executedScriptFiles.some((e) => e.tabId === 2 && e.files.includes('content.js'))).toBe(true);
		}

		// 3. Normal mode + managed safeMode: true -> removes w-2 without promotion or executeScript, AND explicit ADR 0018 approve-staged skips executeScript while safeMode is active!
		{
			const { h, s1 } = await setupReadyToPromote(false);
			h.managedData.safeMode = true;
			h.emitManagedChanged({ safeMode: { newValue: true } });
			h.executedScriptFiles.length = 0;

			expect(await h.graft.handle({ type: 'remove', id: w2 }, h.optionsSender())).toEqual({ ok: true, value: null });
			expect((h.localData.customizations as Record<string, Installed>)[w2]).toBeUndefined();
			expect((h.localData.customizations as Record<string, Installed>)[w1]?.staged?.readyToPromote?.surfaceHash).toBe(surfV2.surface.hash);
			expect((h.localData.siteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin]?.basePath).toBe('/issues/v1');
			expect(h.executedScriptFiles).toEqual([]);

			// Explicit approve-staged under managed safeMode succeeds (ADR 0018) while injectAndNotifyOriginTabs STILL emits ZERO executeScript calls!
			expect(await h.graft.handle({ type: 'approve-staged', id: w1, specHash: s1.specHash, buildHash: s1.buildHash }, h.optionsSender())).toEqual({ ok: true, value: null });
			expect((h.localData.customizations as Record<string, Installed>)[w1]?.build.surface.hash).toBe(surfV2.surface.hash);
			expect(h.executedScriptFiles).toEqual([]);
		}

		// 4. Incognito mode + managed disableSiteOffers: true -> removes w-2 without promoting w-1 or incognitoSiteSurfaces and with ZERO executeScript!
		{
			const { h } = await setupReadyToPromote(true);
			h.managedData.disableSiteOffers = true;
			h.emitManagedChanged({ disableSiteOffers: { newValue: true } });
			h.executedScriptFiles.length = 0;

			expect(await h.graft.handle({ type: 'remove', id: w2, incognito: true }, h.optionsSender())).toEqual({ ok: true, value: null });
			const incCusts = h.sessionData.incognitoCustomizations as Record<string, Installed>;
			expect(incCusts[w2]).toBeUndefined();
			expect(incCusts[w1]?.build.surface.hash).toBe(surfV1.surface.hash);
			expect(incCusts[w1]?.staged?.readyToPromote?.surfaceHash).toBe(surfV2.surface.hash);
			const incSite = (h.sessionData.incognitoSiteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin]!;
			expect(incSite.basePath).toBe('/issues/v1');
			expect(incSite.pendingUpdate?.surface.hash).toBe(surfV2.surface.hash);
			expect(h.executedScriptFiles).toEqual([]);
		}

		// 5. Incognito mode + local safeMode: true -> removes w-2 without promoting w-1 or incognitoSiteSurfaces and with ZERO executeScript!
		{
			const { h } = await setupReadyToPromote(true);
			expect(await h.graft.handle({ type: 'safe-mode', on: true }, h.optionsSender())).toEqual({ ok: true, value: null });
			h.executedScriptFiles.length = 0;

			expect(await h.graft.handle({ type: 'remove', id: w2, incognito: true }, h.optionsSender())).toEqual({ ok: true, value: null });
			const incCusts = h.sessionData.incognitoCustomizations as Record<string, Installed>;
			expect(incCusts[w2]).toBeUndefined();
			expect(incCusts[w1]?.build.surface.hash).toBe(surfV1.surface.hash);
			expect(incCusts[w1]?.staged?.readyToPromote?.surfaceHash).toBe(surfV2.surface.hash);
			const incSite = (h.sessionData.incognitoSiteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin]!;
			expect(incSite.basePath).toBe('/issues/v1');
			expect(incSite.pendingUpdate?.surface.hash).toBe(surfV2.surface.hash);
			expect(h.executedScriptFiles).toEqual([]);
		}

		// 6. Incognito mode + managed safeMode: true -> removes w-2 without promoting w-1 or incognitoSiteSurfaces and with ZERO executeScript!
		{
			const { h } = await setupReadyToPromote(true);
			h.managedData.safeMode = true;
			h.emitManagedChanged({ safeMode: { newValue: true } });
			h.executedScriptFiles.length = 0;

			expect(await h.graft.handle({ type: 'remove', id: w2, incognito: true }, h.optionsSender())).toEqual({ ok: true, value: null });
			const incCusts = h.sessionData.incognitoCustomizations as Record<string, Installed>;
			expect(incCusts[w2]).toBeUndefined();
			expect(incCusts[w1]?.build.surface.hash).toBe(surfV1.surface.hash);
			expect(incCusts[w1]?.staged?.readyToPromote?.surfaceHash).toBe(surfV2.surface.hash);
			const incSite = (h.sessionData.incognitoSiteSurfaces as Record<string, StoredSiteSurface>)[loopOrigin]!;
			expect(incSite.basePath).toBe('/issues/v1');
			expect(incSite.pendingUpdate?.surface.hash).toBe(surfV2.surface.hash);
			expect(h.executedScriptFiles).toEqual([]);
		}
	});
});
