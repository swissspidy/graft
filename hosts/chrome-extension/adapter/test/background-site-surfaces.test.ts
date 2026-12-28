import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Surface } from '@swissspidy/graft-core';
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
	const permitted = options.permittedOrigins ?? new Set<string>(['http://127.0.0.1/*']);
	const realFetch = globalThis.fetch.bind(globalThis);
	const files = options.files ?? {};
	const tabMessages: Array<{ tabId: number; message: unknown }> = [];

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
				if (opts.files) return [{ result: null }];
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
			sendMessage: vi.fn(async (tabId: number, message: unknown) => {
				tabMessages.push({ tabId, message });
				return undefined;
			}),
			onCreated: { addListener: vi.fn() },
			onUpdated: { addListener: vi.fn() },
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
		triggerPermissionRemoved: () => {
			for (const fn of permRemovedListeners) fn();
		},
		emitManagedChanged: (changes: Record<string, unknown> = {}) => {
			for (const fn of storageChangedListeners) fn(changes, 'managed');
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
			anchor: { locked?: string[] };
		}>;
		expect(mounts).toHaveLength(1);
		expect(mounts[0]!.id).toBe(appId);
		expect(mounts[0]!.slot).toBe('board.sidebar');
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
		h.managedData.disableSiteOffers = true;
		h.emitManagedChanged({ disableSiteOffers: { newValue: true } });
		h.tabMessages.length = 0;

		const blocked = await h.graft.handle({ type: 'apply-site-surface-update', origin: s.origin }, h.optionsSender());
		expect(blocked).toMatchObject({ ok: false, code: 'offer-policy-disabled' });
		expect(h.tabMessages).toEqual([]);

		// Dynamic content scripts are unregistered when managed policy disables site offers.
		await h.graft.syncDynamicContentScripts();
		expect(h.registeredScripts.size).toBe(0);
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
});
