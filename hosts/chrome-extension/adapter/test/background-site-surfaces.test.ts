import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBundle, extractRefs, hashSpec, validateSpec, type Build, type Surface } from '@swissspidy/graft-core';
import { PROTOCOL } from '@swissspidy/graft-a2ui';
import { browserA2UIFormat } from '../src/host/a2ui.ts';
import { verifyInContractSandbox } from '../src/host/contract-sandbox.ts';
import { computeIntegrity, type RawOfferLink } from '../src/host/offers.ts';
import { DEFAULT_LOCKED_AREAS, siteContentScriptId } from '../src/host/site-surfaces.ts';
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
	onLocalSet?: (items: Record<string, unknown>) => void;
	onTabSendMessage?: (tabId: number, message: unknown) => Promise<void> | void;
	onFetch?: (url: string, init?: RequestInit) => Promise<Response> | undefined;
}) {
	vi.resetModules();

	const chromeSurf = JSON.parse(await readFile(`${repo}hosts/chrome-extension/adapter/surfaces/chrome.json`, 'utf8')) as Surface;
	const taskletSurf = JSON.parse(await readFile(`${repo}hosts/chrome-extension/adapter/surfaces/tasklet.json`, 'utf8')) as Surface;
	const localData: Record<string, unknown> = {};
	const sessionData: Record<string, unknown> = {};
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
			contains: vi.fn(async (req: { origins?: string[] }) => (req.origins ?? []).every((o) => permitted.has(o))),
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
			return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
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
		optionsSender: () => ({ id: EXT_ID, url: `chrome-extension://${EXT_ID}/options.html`, frameId: 0 }),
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

	it('strips superseded staged surface-upgrade on direct-apply upgrade-customization so apply-site-surface-update is not blocked (Defect C)', async () => {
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
		for (const cid of [c1, c2]) {
			const row = initialList.find((x) => x.id === cid)!;
			await h.graft.handle({ type: 'approve', id: cid, specHash: row.specHash, buildHash: row.buildHash }, h.optionsSender());
		}

		// Discover v2 -> stages `surface-upgrade` on both c1 and c2.
		s.setVersion(2);
		tab.links = [{ kind: 'surface', href: '/graft/surface.json', integrity: s.surfaceV2Integrity, title: 'IssueDesk v2' }];
		await h.graft.handle({ type: 'check-site-surface-update', origin: s.origin }, h.optionsSender());

		// Direct-apply `upgrade-customization` on c1 (deterministic migration -> `!shouldStage` direct-apply branch).
		const upg = await h.graft.handle({ type: 'upgrade-customization', id: c1 }, h.optionsSender());
		expect(upg).toMatchObject({ ok: true, value: { outcome: 'migrated', grantPreserved: true } });

		// Superseded `staged` record on c1 MUST be stripped so it no longer shows a stale approval prompt or blocks apply!
		const listAfterUpgrade = (await h.graft.handle({ type: 'list' }, h.optionsSender())).value as Array<{ id: string; staged?: unknown }>;
		expect(listAfterUpgrade.find((x) => x.id === c1)?.staged).toBeUndefined();

		// Removing c2 leaves zero blocking customizations -> apply-site-surface-update succeeds!
		expect(await h.graft.handle({ type: 'remove', id: c2 }, h.optionsSender())).toMatchObject({ ok: true });
		const sites = (await h.graft.handle({ type: 'site-surfaces' }, h.optionsSender())).value as Array<{
			pendingUpdate?: { blockingCustomizations?: number };
		}>;
		expect(sites[0]?.pendingUpdate?.blockingCustomizations).toBeUndefined();
		expect(
			await h.graft.handle({ type: 'apply-site-surface-update', origin: s.origin, expectedHash: s.surfaceV2.hash }, h.optionsSender()),
		).toMatchObject({ ok: true, value: { hostVersion: '2.0', hash: s.surfaceV2.hash } });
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
});
