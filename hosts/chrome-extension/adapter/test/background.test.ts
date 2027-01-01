import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildHash, canonicalJson, formatHealthReport, hashSurface, type CustomizationBundle, type HealthReport, type Surface } from '@swissspidy/graft-core';
import { createHash } from 'node:crypto';
import { activityFrom, activityFromAsync, type Activity } from '../src/host/activity.ts';
import type { Installed } from '../src/host/gateway.ts';
import type { ActivityReply, DriftEvent, Reply, RunRecord } from '../src/extension/messages.ts';

const chromeSurface = JSON.parse(await readFile(new URL('../surfaces/chrome.json', import.meta.url), 'utf8')) as Surface;
const taskletSurface = JSON.parse(await readFile(new URL('../surfaces/tasklet.json', import.meta.url), 'utf8')) as Surface;
const staleTabsBundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/stale-tabs.json', import.meta.url), 'utf8')) as CustomizationBundle;
const myTasksBundle = JSON.parse(await readFile(new URL('../../../../examples/chrome-extension/bundles/my-tasks.json', import.meta.url), 'utf8')) as CustomizationBundle;

interface GraftDebugApi {
	handle(message: unknown, sender: chrome.runtime.MessageSender): Promise<Reply<unknown>>;
	stored(): Promise<Record<string, Installed>>;
	store(customizations: Record<string, Installed>): Promise<void>;
	installPackaged(): Promise<void>;
	installUserBundle(raw: unknown): Promise<{ id: string; title: string }>;
}

interface HarnessOptions {
	target?: 'chrome' | 'firefox';
	surfaces?: Surface[];
	bundles?: CustomizationBundle[];
	storageDelayMs?: number;
	manifestVersion?: string;
	permissionsContains?: (details: { origins?: string[]; permissions?: string[] }) => boolean;
	onFetch?: (url: string, init?: RequestInit) => Promise<Response | undefined> | Response | undefined;
}

const EXT_ID = 'test-extension-id';
const ORIGIN = `chrome-extension://${EXT_ID}`;

async function loadBackground(options: HarnessOptions = {}) {
	vi.resetModules();

	const data: Record<string, unknown> = {};
	const sessionData: Record<string, unknown> = {};
	const delay = options.storageDelayMs ?? 0;
	const wait = () => (delay > 0 ? new Promise((resolve) => setTimeout(resolve, delay)) : Promise.resolve());

	const actionClickListeners: Array<(tab?: chrome.tabs.Tab) => void> = [];
	const setPanelBehavior = vi.fn(async () => {});
	const sidePanelOpen = vi.fn(async () => {});
	const sidebarToggle = vi.fn(async () => {});
	const sidebarOpen = vi.fn(async () => {});
	const sendMessage = vi.fn(async () => undefined);
	const setAccessLevel = vi.fn(async () => {});

	const surfaces = options.surfaces ?? [chromeSurface, taskletSurface];
	const bundles = options.bundles ?? [staleTabsBundle];

	const sessionGet = vi.fn(async (key: string) => {
		await wait();
		return key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {};
	});

	const fakeBrowser: Record<string, unknown> = {
		runtime: {
			id: EXT_ID,
			getURL: (path: string) => `${ORIGIN}/${path.replace(/^\/+/, '')}`,
			getManifest: () => ({ version: options.manifestVersion ?? '0.2.0' }),
			sendMessage,
			onInstalled: { addListener: vi.fn() },
			onMessage: { addListener: vi.fn() },
		},
		storage: {
			local: {
				get: vi.fn(async (key: string) => {
					await wait();
					return key in data ? { [key]: structuredClone(data[key]) } : {};
				}),
				set: vi.fn(async (items: Record<string, unknown>) => {
					await wait();
					for (const [k, v] of Object.entries(items)) {
						data[k] = structuredClone(v);
					}
				}),
				...(options.target === 'firefox' ? {} : { setAccessLevel }),
			},
			session: {
				get: sessionGet,
				set: vi.fn(async (items: Record<string, unknown>) => {
					await wait();
					for (const [k, v] of Object.entries(items)) {
						sessionData[k] = structuredClone(v);
					}
				}),
				...(options.target === 'firefox' ? {} : { setAccessLevel }),
			},
		},
		...(options.permissionsContains
			? {
					permissions: {
						contains: vi.fn(async (details: { origins?: string[]; permissions?: string[] }) => options.permissionsContains!(details)),
					},
				}
			: {}),
		alarms: {
			get: vi.fn(async () => undefined),
			create: vi.fn(async () => {}),
			onAlarm: { addListener: vi.fn() },
		},
		tabs: {
			onCreated: { addListener: vi.fn() },
			onUpdated: { addListener: vi.fn() },
		},
		action: {
			onClicked: {
				addListener: vi.fn((fn: (tab?: chrome.tabs.Tab) => void) => {
					actionClickListeners.push(fn);
				}),
			},
		},
		...(options.target === 'firefox'
			? { sidebarAction: { toggle: sidebarToggle, open: sidebarOpen } }
			: { sidePanel: { setPanelBehavior, open: sidePanelOpen } }),
	};

	const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/graft/surfaces.json')) {
			return new Response(JSON.stringify(surfaces), { status: 200, headers: { 'content-type': 'application/json' } });
		}
		if (url.endsWith('/graft/customizations.json')) {
			return new Response(JSON.stringify(bundles), { status: 200, headers: { 'content-type': 'application/json' } });
		}
		const custom = await options.onFetch?.(url, init);
		if (custom) {
			return custom;
		}
		return new Response('Not found', { status: 404 });
	});

	vi.stubGlobal('browser', fakeBrowser);
	vi.stubGlobal('fetch', fakeFetch);
	delete (globalThis as { graft?: unknown }).graft;

	await import('../src/extension/background.ts');
	const graft = (globalThis as { graft?: GraftDebugApi }).graft!;
	expect(graft).toBeDefined();

	return {
		graft,
		data,
		sessionData,
		sessionGet,
		fakeFetch,
		setPanelBehavior,
		sidePanelOpen,
		sidebarToggle,
		sidebarOpen,
		sendMessage,
		setAccessLevel,
		triggerActionClick: (tab: Partial<chrome.tabs.Tab> = { id: 7, windowId: 42 }) =>
			actionClickListeners.forEach((fn) => fn(tab as chrome.tabs.Tab)),
		optionsSender: (suffix = ''): chrome.runtime.MessageSender => ({
			id: EXT_ID,
			url: `${ORIGIN}/options.html${suffix}`,
			frameId: 0,
		}),
		panelSender: (suffix = ''): chrome.runtime.MessageSender => ({
			id: EXT_ID,
			url: `${ORIGIN}/sidepanel.html${suffix}`,
			frameId: 0,
		}),
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	delete (globalThis as { graft?: unknown }).graft;
});

describe('background script hardening', () => {
	it('serializes installPackaged() through the storage queue so concurrent approvals are not clobbered', async () => {
		const { graft, optionsSender } = await loadBackground({ storageDelayMs: 5 });

		// Initial install via handle() readiness.
		const initial = await graft.handle({ type: 'list' }, optionsSender());
		expect(initial.ok).toBe(true);

		// Run installPackaged() and approve concurrently; neither may drop the other's changes.
		const [, approveReply] = await Promise.all([
			graft.installPackaged(),
			graft.handle({ type: 'approve', id: 'stale-tabs' }, optionsSender()),
		]);
		expect(approveReply).toEqual({ ok: true, value: null });

		const after = await graft.stored();
		expect(after['stale-tabs']?.grant).toEqual(['tabs:read', 'tabs:write']);

		// Re-running installPackaged() preserves the approved grant for the same specHash.
		await graft.installPackaged();
		expect((await graft.stored())['stale-tabs']?.grant).toEqual(['tabs:read', 'tabs:write']);
	});

	it('refuses installUserBundle() when a customization with the same id is packaged or site-offered', async () => {
		const { graft, optionsSender } = await loadBackground({ bundles: [staleTabsBundle] });
		await graft.handle({ type: 'list' }, optionsSender());

		// Attempting to shadow the packaged `stale-tabs` bundle must be rejected.
		await expect(graft.installUserBundle(staleTabsBundle)).rejects.toThrow(/shipped with the extension/i);
		const reply = await graft.handle({ type: 'install-bundle', bundle: staleTabsBundle }, optionsSender());
		expect(reply.ok).toBe(false);
		expect(!reply.ok && reply.error).toMatch(/shipped with the extension/i);

		// The packaged customization remains intact with `from: 'packaged'`.
		expect((await graft.stored())['stale-tabs']?.from).toBe('packaged');

		// Attempting to overwrite a site-offered entry is also refused.
		const current = await graft.stored();
		await graft.store({
			...current,
			'my-tasks': { ...current['stale-tabs']!, id: 'my-tasks', from: 'site:https://a.example', origin: 'https://a.example' },
		});
		await expect(graft.installUserBundle(myTasksBundle)).rejects.toThrow(/site-offered/i);
		await graft.store(current);

		// Installing a different, non-packaged bundle (`my-tasks`) still succeeds as a user bundle.
		const userInstall = await graft.handle({ type: 'install-bundle', bundle: myTasksBundle }, optionsSender());
		expect(userInstall).toEqual({ ok: true, value: { id: 'my-tasks', title: myTasksBundle.title } });
		expect((await graft.stored())['my-tasks']?.from).toBe('user');
		expect((await graft.stored())['my-tasks']?.grant).toBeNull();
	});

	it('isolates options.html and sidepanel.html message handlers', async () => {
		const { graft, optionsSender, panelSender } = await loadBackground();

		// sidepanel.html can invoke panel-* messages.
		expect(await graft.handle({ type: 'panel-mounts' }, panelSender())).toEqual({ ok: true, value: { mounts: [] } });
		expect(await graft.handle({ type: 'panel-mounts' }, panelSender('?view=compact'))).toEqual({ ok: true, value: { mounts: [] } });

		// sidepanel.html MUST NOT invoke options-only privileged operations.
		for (const privileged of [
			{ type: 'authoring-config' },
			{ type: 'save-authoring-config', config: { apiKey: 'leaked' } },
			{ type: 'approve', id: 'stale-tabs' },
			{ type: 'revoke', id: 'stale-tabs' },
			{ type: 'safe-mode', on: true },
			{ type: 'install-bundle', bundle: myTasksBundle },
			{ type: 'list' },
			{ type: 'get-compile-intent', token: 'tok' },
			{ type: 'discard-compile-intent', token: 'tok' },
			{ type: 'commit-site-compile', token: 'tok', bundle: {} },
			{ type: 'get-customization-source', id: 'stale-tabs' },
			{ type: 'rebuild-site-customization', id: 'stale-tabs', useCache: true },
			{ type: 'approve-staged', id: 'stale-tabs', specHash: 'x', buildHash: 'y' },
			{ type: 'discard-staged', id: 'stale-tabs' },
			{ type: 'rollback', id: 'stale-tabs' },
			{ type: 'check-site-update', id: 'stale-tabs' },
			{ type: 'upgrade-customization', id: 'stale-tabs' },
			{ type: 'build-cache-stats' },
			{ type: 'clear-build-cache' },
		]) {
			const res = await graft.handle(privileged, panelSender());
			expect(res).toEqual({ ok: false, error: 'Refused.' });
		}

		// options.html can invoke options messages (including with query/hash).
		expect((await graft.handle({ type: 'authoring-config' }, optionsSender())).ok).toBe(true);
		expect((await graft.handle({ type: 'list' }, optionsSender('?tab=activity#top'))).ok).toBe(true);

		// options.html cannot invoke panel-* messages.
		expect(await graft.handle({ type: 'panel-mounts' }, optionsSender())).toEqual({ ok: false, error: 'Unknown message.' });

		// Unknown extension pages, prefix-spoofed paths, and subframes are refused.
		expect(await graft.handle({ type: 'list' }, { id: EXT_ID, url: `${ORIGIN}/options.html.evil`, frameId: 0 })).toEqual({ ok: false, error: 'Refused.' });
		expect(await graft.handle({ type: 'list' }, { id: EXT_ID, url: `${ORIGIN}/other.html`, frameId: 0 })).toEqual({ ok: false, error: 'Refused.' });
		expect(await graft.handle({ type: 'list' }, { id: EXT_ID, url: `${ORIGIN}/options.html`, frameId: 1 })).toEqual({ ok: false, error: 'Refused.' });
	});

	it('wires synchronous action.onClicked open + panel-rescan on Chrome and Firefox and sets storage accessLevel when supported', async () => {
		const chrome = await loadBackground({ target: 'chrome' });
		expect(chrome.setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
		expect(chrome.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: false });
		expect(chrome.sidePanelOpen).not.toHaveBeenCalled();
		chrome.triggerActionClick({ id: 7, windowId: 42 });
		expect(chrome.sidePanelOpen).toHaveBeenCalledWith({ windowId: 42 });
		expect(chrome.sendMessage).toHaveBeenCalledWith({ type: 'panel-rescan', tabId: 7 });

		const firefox = await loadBackground({ target: 'firefox' });
		expect(firefox.sidebarOpen).not.toHaveBeenCalled();
		expect(firefox.sidebarToggle).not.toHaveBeenCalled();
		firefox.triggerActionClick({ id: 9, windowId: 1 });
		expect(firefox.sidebarOpen).toHaveBeenCalledTimes(1);
		expect(firefox.sidebarToggle).not.toHaveBeenCalled();
		expect(firefox.sendMessage).toHaveBeenCalledWith({ type: 'panel-rescan', tabId: 9 });
	});

	it('does not delete a packaged customization when remove races with installPackaged()', async () => {
		const { graft, optionsSender } = await loadBackground({ storageDelayMs: 10 });

		// Initial install via readiness, then replace with a pre-existing user entry sharing the packaged id.
		await graft.handle({ type: 'list' }, optionsSender());
		const current = await graft.stored();
		const userCopy: Installed = { ...current['stale-tabs']!, from: 'user', grant: null };
		await graft.store({ 'stale-tabs': userCopy });

		const [firstRemove, , secondRemove] = await Promise.all([
			graft.handle({ type: 'remove', id: 'stale-tabs' }, optionsSender()),
			graft.installPackaged(),
			graft.handle({ type: 'remove', id: 'stale-tabs' }, optionsSender()),
		]);

		expect(firstRemove).toEqual({ ok: true, value: null });
		expect(secondRemove.ok).toBe(false);
		expect(!secondRemove.ok && secondRemove.error).toMatch(/no such customization|shipped with the extension cannot be removed/i);

		const after = await graft.stored();
		expect(after['stale-tabs']?.from).toBe('packaged');

		const removePackaged = await graft.handle({ type: 'remove', id: 'stale-tabs' }, optionsSender());
		expect(removePackaged.ok).toBe(false);
		expect(!removePackaged.ok && removePackaged.error).toMatch(/shipped with the extension cannot be removed/i);
	});

	it('rejects prototype keys in revoke, approve, remove, and preview without corrupting storage', async () => {
		const { graft, optionsSender, panelSender } = await loadBackground();
		await graft.handle({ type: 'list' }, optionsSender());

		const beforeKeys = Object.keys(await graft.stored());

		for (const message of [
			{ type: 'revoke', id: '__proto__' },
			{ type: 'approve', id: 'toString', specHash: 'ignored' },
			{ type: 'remove', id: 'constructor' },
			{ type: 'preview', id: '__proto__', on: true },
			{ type: 'approve-staged', id: '__proto__', specHash: 'x', buildHash: 'y' },
			{ type: 'discard-staged', id: 'constructor' },
			{ type: 'rollback', id: 'toString' },
			{ type: 'check-site-update', id: '__proto__' },
			{ type: 'get-customization-source', id: 'constructor' },
			{ type: 'rebuild-site-customization', id: 'toString', useCache: true },
			{ type: 'upgrade-customization', id: '__proto__' },
		]) {
			const reply = await graft.handle(message, optionsSender());
			expect(reply).toEqual({ ok: false, error: 'No such customization.' });
		}

		expect(Object.keys(await graft.stored())).toEqual(beforeKeys);

		const listReply = await graft.handle({ type: 'list' }, optionsSender());
		expect(listReply.ok).toBe(true);

		const panelReply = await graft.handle({ type: 'panel-mounts' }, panelSender());
		expect(panelReply).toEqual({ ok: true, value: { mounts: [] } });
	});
});

describe('HealthReport, incognito isolation, and PII scrubbing (F10)', () => {
	it('builds a PII-scrubbed HealthReport strictly excluding all incognito state, activity, and drift', async () => {
		const { graft, data, sessionData, optionsSender } = await loadBackground({
			bundles: [staleTabsBundle],
			manifestVersion: '1.4.2',
		});

		// Initialize packaged customization and approve it.
		await graft.handle({ type: 'list' }, optionsSender());
		await graft.handle({ type: 'approve', id: 'stale-tabs' }, optionsSender());

		const localStored = await graft.stored();
		const baseInstalled = localStored['stale-tabs']!;

		// Seed local activity refusals (including an adversarial prototype-polluting code and an incognito-flagged entry).
		data.activity = [
			{
				id: 'a-refused-1',
				at: '2026-12-30T10:00:00.000Z',
				customization: 'stale-tabs',
				title: 'Stale tabs',
				source: { kind: 'view' },
				surface: chromeSurface.hash ?? '',
				capability: 'tabs.close',
				kind: 'write',
				input: { id: 1, secretToken: 'SHOULD_NEVER_APPEAR_IN_HEALTH' },
				outcome: 'refused',
				code: 'graft_not_granted',
				error: 'Not granted',
			},
			{
				id: 'a-refused-proto',
				at: '2026-12-30T10:01:00.000Z',
				customization: 'stale-tabs',
				title: 'Stale tabs',
				source: { kind: 'view' },
				surface: chromeSurface.hash ?? '',
				capability: 'tabs.close',
				kind: 'write',
				input: {},
				outcome: 'refused',
				code: '__proto__',
				error: 'Bad code',
			},
			{
				id: 'a-incognito-leaked-in-local',
				at: '2026-12-30T10:02:00.000Z',
				customization: 'site:https://private.secret.example#incog',
				title: 'Secret Private Tool',
				source: { kind: 'view' },
				surface: chromeSurface.hash ?? '',
				origin: 'https://private.secret.example',
				incognito: true,
				capability: 'tabs.close',
				kind: 'write',
				input: {},
				outcome: 'refused',
				code: 'incognito_secret_code',
				error: 'Incognito refusal',
			},
		] satisfies Activity[];

		// Seed local drift containing credentials, query token, and fragment.
		data.drift = [
			{
				at: '2026-12-30T10:05:00.000Z',
				kind: 'capability',
				symbol: 'tabs.list',
				url: 'https://alice:supersecret@app.example/dashboard?token=SECRET_Q_TOKEN#frag-secret',
				details: ['Output schema mismatch'],
			},
		] satisfies DriftEvent[];

		// Seed local trigger failure run.
		data.runs = [
			{
				at: '2026-12-30T10:06:00.000Z',
				customization: 'stale-tabs',
				title: 'Stale tabs',
				trigger: 'daily-sweep',
				how: 'schedule',
				run: {
					trigger: 'daily-sweep',
					status: 'failed',
					targets: 1,
					matched: 1,
					skipped: 0,
					calls: [{ target: { id: 1, title: 'Private Tab' }, input: { secret: 'nope' }, ok: false, error: 'Host unreachable' }],
				},
			},
		] satisfies RunRecord[];

		// Seed incognito customizations, incognito activity, and incognito drift in storage.session.
		sessionData.incognitoCustomizations = {
			'site:https://incognito.only.example#secret-custom': {
				...baseInstalled,
				id: 'site:https://incognito.only.example#secret-custom',
				title: 'INCOGNITO_ONLY_TITLE',
				from: 'site:https://incognito.only.example',
				origin: 'https://incognito.only.example',
				incognito: true,
			},
		};
		sessionData.incognitoActivity = [
			{
				id: 'incog-act-1',
				at: '2026-12-30T10:07:00.000Z',
				customization: 'site:https://incognito.only.example#secret-custom',
				title: 'INCOGNITO_ONLY_TITLE',
				source: { kind: 'view' },
				surface: chromeSurface.hash ?? '',
				origin: 'https://incognito.only.example',
				incognito: true,
				capability: 'tabs.close',
				kind: 'write',
				input: {},
				outcome: 'refused',
				code: 'graft_incognito_only_refusal',
			},
		] satisfies Activity[];
		sessionData.incognitoDrift = [
			{
				at: '2026-12-30T10:08:00.000Z',
				kind: 'slot',
				symbol: 'side-panel',
				url: 'https://incognito.only.example/private?s=1',
				details: ['INCOGNITO_DRIFT_DETAIL'],
			},
		] satisfies DriftEvent[];

		const reply = (await graft.handle({ type: 'health' }, optionsSender())) as Reply<HealthReport>;
		expect(reply.ok).toBe(true);
		if (!reply.ok) {
			return;
		}
		const report = reply.value;
		const serialized = JSON.stringify(report);
		const formatted = formatHealthReport(report);

		expect(report.graft).toBe(1);
		expect(report.host).toBe('chrome-extension');
		expect(report.hostVersion).toBe('1.4.2');
		expect(report.surfaceHash).toBe(chromeSurface.hash);
		expect(report.safeMode).toBe(false);
		expect(report.triggersPaused).toBe(false);

		// Prototype-safe refusals aggregation (no __proto__ pollution).
		expect(report.refusalsByCode).toEqual({ graft_not_granted: 1, unknown: 1 });
		expect(({} as Record<string, unknown>).graft_not_granted).toBeUndefined();

		// PII scrubbing on drift URLs (query, fragment, credentials stripped).
		expect(report.driftEvents).toHaveLength(1);
		expect(report.driftEvents[0]?.location).toBe('https://app.example/dashboard');
		for (const forbidden of ['supersecret', 'alice:', 'SECRET_Q_TOKEN', 'frag-secret', 'SHOULD_NEVER_APPEAR_IN_HEALTH']) {
			expect(serialized).not.toContain(forbidden);
			expect(formatted).not.toContain(forbidden);
		}

		// Strict incognito isolation: zero leakage from session storage or incognito-flagged records.
		expect(report.customizations).toHaveLength(1);
		expect(report.customizations[0]).toMatchObject({
			id: 'stale-tabs',
			title: 'Stale tabs',
			status: 'active',
			serving: true,
			notServedReason: null,
			refusalsByCode: { graft_not_granted: 1, unknown: 1 },
		});
		expect(report.customizations[0]?.triggerFailures).toEqual([
			{
				at: '2026-12-30T10:06:00.000Z',
				trigger: 'daily-sweep',
				message: 'Host unreachable',
			},
		]);
		for (const incognitoSecret of [
			'incognito.only.example',
			'INCOGNITO_ONLY_TITLE',
			'graft_incognito_only_refusal',
			'INCOGNITO_DRIFT_DETAIL',
			'private.secret.example',
			'incognito_secret_code',
		]) {
			expect(serialized).not.toContain(incognitoSecret);
			expect(formatted).not.toContain(incognitoSecret);
		}

		// Safe mode flips serving -> false and sets notServedReason.code = 'safe_mode'.
		await graft.handle({ type: 'safe-mode', on: true }, optionsSender());
		const safeReply = (await graft.handle({ type: 'health' }, optionsSender())) as Reply<HealthReport>;
		expect(safeReply.ok).toBe(true);
		if (safeReply.ok) {
			expect(safeReply.value.safeMode).toBe(true);
			expect(safeReply.value.customizations[0]?.serving).toBe(false);
			expect(safeReply.value.customizations[0]?.status).toBe('suspended');
			expect(safeReply.value.customizations[0]?.notServedReason?.code).toBe('safe_mode');
		}
	});

	it('isolates incognito-flagged local entries without touching session incognito keys, attributes trigger capability drift, reports missing host permission, and scrubs nested/backslash drift URLs (F10 Iter 2)', async () => {
		const { graft, data, sessionData, sessionGet, optionsSender } = await loadBackground({
			bundles: [staleTabsBundle],
			permissionsContains: () => false,
		});
		await graft.handle({ type: 'list' }, optionsSender());
		await graft.handle({ type: 'approve', id: 'stale-tabs' }, optionsSender());

		const current = await graft.stored();
		const staleTabs = current['stale-tabs']!;
		// Add a trigger-only capability ref (`bookmarks.create`) not present in viewer `refs.capabilities`.
		staleTabs.build.refs = {
			...staleTabs.build.refs,
			triggers: {
				events: ['tabs.on_created'],
				capabilities: ['tabs.list', 'bookmarks.create'],
				scopes: ['tabs:read', 'bookmarks:write'],
			},
		};

		// Add an approved `page-bridge` customization whose origin lacks host permission.
		const bridgeId = 'site:https://bridge.example#bridge-demo';
		const bridgeManifest = structuredClone(staleTabs.manifest);
		delete bridgeManifest.triggers;
		bridgeManifest.id = bridgeId;
		bridgeManifest.mount = { slot: 'page-bridge', title: 'Bridge demo', namespace: 'bridgeDemo' } as Installed['manifest']['mount'];
		bridgeManifest.permissions = ['tabs:read'];

		const bridgeBuild = structuredClone(staleTabs.build);
		delete bridgeBuild.triggers;
		bridgeBuild.mount = { slot: 'page-bridge', title: 'Bridge demo', namespace: 'bridgeDemo' } as Installed['build']['mount'];
		bridgeBuild.data = {};
		bridgeBuild.ui = {
			protocol: 'graft-bridge/1.0',
			catalogId: 'graft:bridge',
			namespace: 'bridgeDemo',
			methods: {
				listTabs: {
					capability: 'tabs.list',
					input: { type: 'object', properties: {}, additionalProperties: false },
				},
			},
		} as unknown as Installed['build']['ui'];
		bridgeBuild.refs = { slot: 'page-bridge', catalog: {}, capabilities: ['tabs.list'], scopes: ['tabs:read'] };

		const bridgeVerification = structuredClone(staleTabs.verification);
		bridgeVerification.build = await buildHash(bridgeBuild);

		const bridgeInstalled: Installed = {
			...structuredClone(staleTabs),
			id: bridgeId,
			title: 'Bridge demo',
			from: 'site:https://bridge.example',
			origin: 'https://bridge.example',
			grant: ['tabs:read'],
			manifest: bridgeManifest,
			build: bridgeBuild,
			verification: bridgeVerification,
		};

		// Inject an incognito-flagged customization into storage.local.customizations (adversarial corruption).
		const corruptedIncogId = 'app:https://incog-corrupt.example#t1';
		const corruptedIncog: Installed = {
			...structuredClone(staleTabs),
			id: corruptedIncogId,
			title: 'CORRUPTED_LOCAL_INCOG_CANARY',
			from: 'app:https://incog-corrupt.example',
			origin: 'https://incog-corrupt.example',
			incognito: true,
		};

		await graft.store({
			...current,
			'stale-tabs': staleTabs,
			[bridgeId]: bridgeInstalled,
		});
		(data.customizations as Record<string, Installed>)[corruptedIncogId] = corruptedIncog;
		expect((data.customizations as Record<string, Installed>)[corruptedIncogId]?.incognito).toBe(true);

		// Seed session incognito site surfaces & history to verify listed(now, false) NEVER reads them.
		sessionData.incognitoSiteSurfaces = { 'https://incog-corrupt.example': { origin: 'https://incog-corrupt.example' } };
		sessionData.incognitoSurfaceHistory = {};

		// Seed incognito-flagged entries into storage.local.drift and storage.local.runs,
		// plus trigger-only capability drift and nested/backslash credential drift URLs.
		data.drift = [
			{
				at: '2026-12-30T11:01:00.000Z',
				kind: 'capability',
				symbol: 'bookmarks.create',
				url: 'blob:https://user:SECRET_BLOB_PASS@app.example/550e8400-e29b-41d4-a716-446655440000?tok=SECRET_BLOB_Q#frag',
				details: ['Trigger capability drifted'],
			},
			{
				at: '2026-12-30T11:02:00.000Z',
				kind: 'slot',
				symbol: 'side-panel',
				url: 'view-source:https://user:SECRET_VS_PASS@app.example/page?k=SECRET_VS_Q#f',
				details: ['View-source drift'],
			},
			{
				at: '2026-12-30T11:02:30.000Z',
				kind: 'slot',
				symbol: 'side-panel',
				url: 'filesystem:https://user:SECRET_FS_PASS@app.example/temporary/file.txt?k=SECRET_FS_Q#f',
				details: ['Filesystem drift'],
			},
			{
				at: '2026-12-30T11:02:45.000Z',
				kind: 'slot',
				symbol: 'side-panel',
				url: '\\\\user:SECRET_BS_PASS@evil.example/x?k=SECRET_BS_Q',
				details: ['Backslash authority drift'],
			},
			{
				at: '2026-12-30T11:02:55.000Z',
				kind: 'slot',
				symbol: 'side-panel',
				url: 'custom:\\\\user:SECRET_CBS_PASS@evil.example/x?k=SECRET_CBS_Q#f',
				details: ['Custom backslash authority drift'],
			},
			{
				at: '2026-12-30T11:03:00.000Z',
				kind: 'slot',
				symbol: 'side-panel',
				url: 'https://INCOGNITO_LOCAL_DRIFT.example/secret',
				details: ['INCOGNITO_LOCAL_DRIFT_DETAIL'],
				incognito: true,
			} as DriftEvent & { incognito: boolean },
		];
		data.runs = [
			{
				at: '2026-12-30T11:04:00.000Z',
				customization: 'stale-tabs',
				title: 'Stale tabs',
				trigger: 'daily-sweep',
				how: 'schedule',
				incognito: true,
				run: {
					trigger: 'daily-sweep',
					status: 'failed',
					targets: 1,
					matched: 1,
					skipped: 0,
					error: 'INCOGNITO_RUN_ERROR_CANARY',
					calls: [],
				},
			} as RunRecord & { incognito: boolean },
		];

		sessionGet.mockClear();
		const reply = (await graft.handle({ type: 'health' }, optionsSender())) as Reply<HealthReport>;
		expect(reply.ok).toBe(true);
		if (!reply.ok) {
			return;
		}
		const report = reply.value;
		const serialized = JSON.stringify(report);
		const formatted = formatHealthReport(report);

		// Fix 4: Zero reads of storage.session incognito keys, and zero incognito canary leaks.
		const sessionKeysRead = sessionGet.mock.calls.map(([key]) => String(key));
		expect(sessionKeysRead).not.toContain('incognitoSiteSurfaces');
		expect(sessionKeysRead).not.toContain('incognitoSurfaceHistory');
		expect(sessionKeysRead).not.toContain('incognitoCustomizations');
		expect(sessionKeysRead).not.toContain('incognitoActivity');
		expect(sessionKeysRead).not.toContain('incognitoDrift');
		for (const canary of [
			'CORRUPTED_LOCAL_INCOG_CANARY',
			'INCOGNITO_LOCAL_DRIFT',
			'INCOGNITO_LOCAL_DRIFT_DETAIL',
			'INCOGNITO_RUN_ERROR_CANARY',
		]) {
			expect(serialized).not.toContain(canary);
			expect(formatted).not.toContain(canary);
		}

		// Fix 5: Trigger-only capability drift (`bookmarks.create`) attributed to `stale-tabs`.
		const staleHealth = report.customizations.find((c) => c.id === 'stale-tabs')!;
		expect(staleHealth.driftEvents?.some((d) => d.kind === 'capability' && d.symbol === 'bookmarks.create')).toBe(true);
		expect(staleHealth.triggerFailures).toBeUndefined();

		// Fix 6: Approved `page-bridge` with missing host permission reports suspended + host_permission_missing.
		const bridgeHealth = report.customizations.find((c) => c.id === bridgeId)!;
		expect(bridgeHealth.serving).toBe(false);
		expect(bridgeHealth.status).toBe('suspended');
		expect(bridgeHealth.notServedReason).toEqual({
			code: 'host_permission_missing',
			message: 'Host permission for this site has not been granted.',
		});

		// Fix 8: Nested-URL (`blob:`, `view-source:`, `filesystem:`) and double-backslash credentials scrubbed cleanly.
		expect(report.driftEvents.map((d) => d.location)).toEqual([
			'blob:https://app.example/550e8400-e29b-41d4-a716-446655440000',
			'view-source:https://app.example/page',
			'filesystem:https://app.example/temporary/file.txt',
			'\\\\evil.example/x',
			'custom:\\\\evil.example/x',
		]);
		for (const leaked of [
			'SECRET_BLOB_PASS',
			'SECRET_BLOB_Q',
			'SECRET_VS_PASS',
			'SECRET_VS_Q',
			'SECRET_FS_PASS',
			'SECRET_FS_Q',
			'SECRET_BS_PASS',
			'SECRET_BS_Q',
			'SECRET_CBS_PASS',
			'SECRET_CBS_Q',
		]) {
			expect(serialized).not.toContain(leaked);
			expect(formatted).not.toContain(leaked);
		}
	});

	it('scrubs WHATWG URL §4.3 C0/tab/CR/LF parser-desync, jar:, 2+-slash, and opaque-scheme credentials while preserving @ in paths (F10 Fix 2)', async () => {
		const { graft, data, optionsSender } = await loadBackground({ bundles: [staleTabsBundle] });
		await graft.handle({ type: 'list' }, optionsSender());

		const cases: Array<{ label: string; url: string; expected: string }> = [
			{
				label: 'tab-in-blob',
				url: 'bl\tob:https://user:SECRET_01@example.com/uuid?secret=Q01#frag',
				expected: 'blob:https://example.com/uuid',
			},
			{
				label: 'lf-in-blob',
				url: 'b\nlob:https://user:SECRET_02@example.com/uuid?secret=Q02#frag',
				expected: 'blob:https://example.com/uuid',
			},
			{
				label: 'cr-in-blob',
				url: 'b\rlob:https://user:SECRET_03@example.com/uuid?secret=Q03#frag',
				expected: 'blob:https://example.com/uuid',
			},
			{
				label: 'nul-prefix-blob',
				url: '\x00blob:https://user:SECRET_04@example.com/uuid?secret=Q04#frag',
				expected: 'blob:https://example.com/uuid',
			},
			{
				label: 'soh-prefix-blob',
				url: '\x01blob:https://user:SECRET_05@example.com/uuid?secret=Q05#frag',
				expected: 'blob:https://example.com/uuid',
			},
			{
				label: 'tab-in-view-source',
				url: 'view-\tsource:https://user:SECRET_06@example.com/page?k=Q06#f',
				expected: 'view-source:https://example.com/page',
			},
			{
				label: 'tab-in-filesystem',
				url: 'file\tsystem:https://user:SECRET_07@example.com/temp/file.txt?k=Q07#f',
				expected: 'filesystem:https://example.com/temp/file.txt',
			},
			{
				label: 'us-prefix-view-source',
				url: '\x1fview-source:https://user:SECRET_08@example.com/page?k=Q08#f',
				expected: 'view-source:https://example.com/page',
			},
			{
				label: 'jar-nested',
				url: 'jar:https://user:SECRET_09@example.com/a.jar!/b?k=Q09#f',
				expected: 'jar:https://example.com/a.jar!/b',
			},
			{
				label: 'custom-triple-slash',
				url: 'custom:///user:SECRET_10@evil.example/x?k=Q10',
				expected: 'custom:///evil.example/x',
			},
			{
				label: 'bare-triple-slash',
				url: '///user:SECRET_11@evil.example/x?k=Q11',
				expected: '///evil.example/x',
			},
			{
				label: 'opaque-scheme-creds',
				url: 'custom:user:SECRET_12@evil.example/x?k=Q12',
				expected: 'custom:evil.example/x',
			},
			{
				label: 'path-at-preserved',
				url: 'https://example.com/@swissspidy/graft?tab=readme#top',
				expected: 'https://example.com/@swissspidy/graft',
			},
		];

		data.drift = cases.map((c, idx) => ({
			at: `2026-12-30T12:00:${String(idx).padStart(2, '0')}.000Z`,
			kind: 'slot',
			symbol: c.label,
			url: c.url,
			details: ['drifted'],
		}));

		const reply = (await graft.handle({ type: 'health' }, optionsSender())) as Reply<HealthReport>;
		expect(reply.ok).toBe(true);
		if (!reply.ok) {
			return;
		}
		const report = reply.value;
		const serialized = JSON.stringify(report);
		const formatted = formatHealthReport(report);

		expect(report.driftEvents.map((e) => e.location)).toEqual(cases.map((c) => c.expected));
		for (let i = 1; i <= 12; i++) {
			const num = String(i).padStart(2, '0');
			expect(serialized).not.toContain(`SECRET_${num}`);
			expect(serialized).not.toContain(`Q${num}`);
			expect(formatted).not.toContain(`SECRET_${num}`);
			expect(formatted).not.toContain(`Q${num}`);
		}
		expect(formatted).toContain('https://example.com/@swissspidy/graft');
	});

	it('reports suspended + host_permission_missing for approved site-declared app: customizations lacking MV3 host permission and active once granted (F10 Fix 3)', async () => {
		const appOrigin = 'https://myapp.example';
		const appSurfaceCopy = structuredClone(taskletSurface);
		delete appSurfaceCopy.hash;
		((appSurfaceCopy.model as Record<string, unknown>).app as { origins: string[] }).origins = [`${appOrigin}/*`];
		const appSurfaceWithHash: Surface = { ...appSurfaceCopy, hash: await hashSurface(appSurfaceCopy) };

		const patchedBundle = structuredClone(myTasksBundle);
		patchedBundle.builds[0]!.build.surface.hash = appSurfaceWithHash.hash!;
		patchedBundle.builds[0]!.verification.surface.hash = appSurfaceWithHash.hash!;
		patchedBundle.builds[0]!.verification.build = await buildHash(patchedBundle.builds[0]!.build);

		let hostPermissionGranted = false;
		const { graft, data, optionsSender } = await loadBackground({
			surfaces: [chromeSurface, taskletSurface],
			bundles: [staleTabsBundle],
			permissionsContains: (details) => Boolean(details.origins?.includes(`${appOrigin}/*`) && hostPermissionGranted),
		});
		await graft.handle({ type: 'list' }, optionsSender());

		// Seed an enabled site-declared app surface and an approved `app:` customization targeting it.
		data.siteSurfaces = {
			[appOrigin]: {
				origin: appOrigin,
				title: 'My App',
				url: `${appOrigin}/.well-known/graft-surface.json`,
				integrity: appSurfaceWithHash.hash!,
				surface: appSurfaceWithHash,
				enabled: true,
				addedAt: '2026-12-30T10:00:00.000Z',
				updatedAt: '2026-12-30T10:00:00.000Z',
			},
		};

		const appCustomizationId = `app:${appOrigin}#my-tasks`;
		const appInstalled: Installed = {
			id: appCustomizationId,
			title: 'My tasks',
			from: `app:${appOrigin}`,
			origin: appOrigin,
			source: patchedBundle.spec.source,
			specHash: patchedBundle.spec.hash,
			manifest: patchedBundle.spec.manifest,
			build: patchedBundle.builds[0]!.build,
			verification: patchedBundle.builds[0]!.verification,
			grant: [...patchedBundle.spec.manifest.permissions],
		};
		const current = await graft.stored();
		await graft.store({ ...current, [appCustomizationId]: appInstalled });

		// 1. Missing/revoked host permission -> suspended + host_permission_missing.
		const missingReply = (await graft.handle({ type: 'health' }, optionsSender())) as Reply<HealthReport>;
		expect(missingReply.ok).toBe(true);
		if (!missingReply.ok) {
			return;
		}
		const missingHealth = missingReply.value.customizations.find((c) => c.id === appCustomizationId)!;
		expect(missingHealth.serving).toBe(false);
		expect(missingHealth.status).toBe('suspended');
		expect(missingHealth.notServedReason).toEqual({
			code: 'host_permission_missing',
			message: 'Host permission for this site has not been granted.',
		});

		// 2. Host permission granted -> active + serving: true + notServedReason: null.
		hostPermissionGranted = true;
		const grantedReply = (await graft.handle({ type: 'health' }, optionsSender())) as Reply<HealthReport>;
		expect(grantedReply.ok).toBe(true);
		if (!grantedReply.ok) {
			return;
		}
		const grantedHealth = grantedReply.value.customizations.find((c) => c.id === appCustomizationId)!;
		expect(grantedHealth.serving).toBe(true);
		expect(grantedHealth.status).toBe('active');
		expect(grantedHealth.notServedReason).toBeNull();
	});
});

describe('conflict-aware undo preconditions in background.ts (F11)', () => {
	async function makePreconditionTaskletSurface(mode: 'equals' | 'hash'): Promise<Surface> {
		const copy = structuredClone(taskletSurface);
		delete copy.hash;
		copy.capabilities['tasks.get'] = {
			kind: 'read',
			description: 'Reads one task.',
			input: {
				type: 'object',
				properties: { id: { type: 'string', minLength: 1 } },
				required: ['id'],
				additionalProperties: false,
			},
			output: {
				type: 'object',
				properties: { id: { type: 'string' }, status: { type: 'string' } },
				required: ['id', 'status'],
			},
			scopes: ['tasks:read'],
			binding: { method: 'GET', path: '/api/tasks/{id}' },
		};
		copy.capabilities['tasks.otherRead'] = {
			kind: 'read',
			description: 'Reads other sensitive record.',
			input: {
				type: 'object',
				properties: { id: { type: 'string', minLength: 1 } },
				required: ['id'],
				additionalProperties: false,
			},
			output: { type: 'object', properties: { secret: { type: 'string' } } },
			scopes: ['tasks:read'],
			binding: { method: 'GET', path: '/api/other/{id}' },
		};
		(copy.capabilities['tasks.complete']!.binding as Record<string, unknown>).undo = {
			capability: 'tasks.reopen',
			input: { id: { input: 'id' } },
			precondition: {
				capability: 'tasks.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: { output: '/status' },
				mode,
			},
		};
		const hash = await hashSurface(copy);
		return { ...copy, hash };
	}

	it('strips precondition payloads from ActivityReply and exposes only hasPrecondition: true', async () => {
		const preSurface = await makePreconditionTaskletSurface('equals');
		const { graft, data, optionsSender } = await loadBackground({ surfaces: [chromeSurface, preSurface] });
		await graft.handle({ type: 'list' }, optionsSender());

		const entryWithPre = activityFrom(
			{ capability: 'tasks.complete', kind: 'write', input: { id: 't1' }, outcome: 'ok', output: { id: 't1', status: 'SECRET_STATUS_VALUE' } },
			{ customization: 'my-tasks', title: 'My tasks', source: { kind: 'view' }, surface: preSurface, origin: 'http://127.0.0.1:4490' },
		);
		const entryWithoutPre = activityFrom(
			{ capability: 'tasks.complete', kind: 'write', input: { id: 't2' }, outcome: 'ok', output: { id: 't2', status: 'done' } },
			{ customization: 'my-tasks', title: 'My tasks', source: { kind: 'view' }, surface: taskletSurface, origin: 'http://127.0.0.1:4490' },
		);
		data.activity = [entryWithoutPre, entryWithPre];

		const reply = (await graft.handle({ type: 'activity' }, optionsSender())) as Reply<ActivityReply>;
		expect(reply.ok).toBe(true);
		if (!reply.ok) {
			return;
		}
		const withPreReply = reply.value.activity.find((a) => a.id === entryWithPre.id)!;
		const withoutPreReply = reply.value.activity.find((a) => a.id === entryWithoutPre.id)!;

		expect(withPreReply.undo).toEqual({ capability: 'tasks.reopen', hasPrecondition: true });
		expect(JSON.stringify(withPreReply)).not.toContain('SECRET_STATUS_VALUE');
		expect(withoutPreReply.undo).toEqual({ capability: 'tasks.reopen' });
		expect(withoutPreReply.undo).not.toHaveProperty('hasPrecondition');
	});

	it('executes reverse write when precondition passes (equals and hash modes)', async () => {
		for (const mode of ['equals', 'hash'] as const) {
			const preSurface = await makePreconditionTaskletSurface(mode);
			const calls: Array<{ method: string; url: string }> = [];
			const { graft, data, optionsSender } = await loadBackground({
				surfaces: [chromeSurface, preSurface],
				onFetch: (url, init) => {
					calls.push({ method: init?.method ?? 'GET', url });
					if (url.endsWith('/api/tasks/t7') && (init?.method ?? 'GET') === 'GET') {
						return new Response(JSON.stringify({ id: 't7', status: 'done' }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						});
					}
					if (url.endsWith('/api/tasks/t7/reopen') && init?.method === 'POST') {
						return new Response(
							JSON.stringify({ id: 't7', title: 'Task 7', status: 'open', due: null, assignee: null }),
							{
								status: 200,
								headers: { 'content-type': 'application/json' },
							},
						);
					}
					return undefined;
				},
			});
			await graft.handle({ type: 'list' }, optionsSender());

			const entry = await activityFromAsync(
				{ capability: 'tasks.complete', kind: 'write', input: { id: 't7' }, outcome: 'ok', output: { id: 't7', status: 'done' } },
				{ customization: 'my-tasks', title: 'My tasks', source: { kind: 'view' }, surface: preSurface, origin: 'http://127.0.0.1:4490' },
			);
			expect(entry.undo?.precondition?.mode).toBe(mode);
			data.activity = [entry];

			const reply = await graft.handle({ type: 'undo', entry: entry.id }, optionsSender());
			expect(reply).toEqual({ ok: true, value: null });
			expect(calls).toEqual([
				{ method: 'GET', url: 'http://127.0.0.1:4490/api/tasks/t7' },
				{ method: 'POST', url: 'http://127.0.0.1:4490/api/tasks/t7/reopen' },
			]);
			const storedAfter = (data.activity as Activity[]).find((a) => a.id === entry.id)!;
			expect(storedAfter.undo?.done).toBeDefined();
		}

		// Completed `mode: 'equals'` entries scrub URL credentials/queries from stored `precondition.expected`.
		const eqSurface = await makePreconditionTaskletSurface('equals');
		const secretUrl = 'https://user:SECRET_PRE_PASS@app.example/status?token=SECRET_PRE_Q#frag';
		const { graft, data, optionsSender } = await loadBackground({
			surfaces: [chromeSurface, eqSurface],
			onFetch: (url, init) => {
				if (url.endsWith('/api/tasks/t7u') && (init?.method ?? 'GET') === 'GET') {
					return new Response(JSON.stringify({ id: 't7u', status: secretUrl }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					});
				}
				if (url.endsWith('/api/tasks/t7u/reopen') && init?.method === 'POST') {
					return new Response(
						JSON.stringify({ id: 't7u', title: 'Task 7u', status: 'open', due: null, assignee: null }),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					);
				}
				return undefined;
			},
		});
		await graft.handle({ type: 'list' }, optionsSender());
		const urlEntry = activityFrom(
			{ capability: 'tasks.complete', kind: 'write', input: { id: 't7u' }, outcome: 'ok', output: { id: 't7u', status: secretUrl } },
			{ customization: 'my-tasks', title: 'My tasks', source: { kind: 'view' }, surface: eqSurface, origin: 'http://127.0.0.1:4490' },
		);
		data.activity = [urlEntry];
		expect(await graft.handle({ type: 'undo', entry: urlEntry.id }, optionsSender())).toEqual({ ok: true, value: null });
		const scrubbedStored = (data.activity as Activity[]).find((a) => a.id === urlEntry.id)!;
		expect(scrubbedStored.undo?.precondition?.expected).toBe('https://app.example/status…');
		expect(JSON.stringify(scrubbedStored)).not.toContain('SECRET_PRE_PASS');
		expect(JSON.stringify(scrubbedStored)).not.toContain('SECRET_PRE_Q');
	});

	it('refuses with undo-conflict when record changed concurrently, without writing started or executing reverse write', async () => {
		for (const mode of ['equals', 'hash'] as const) {
			const preSurface = await makePreconditionTaskletSurface(mode);
			const calls: Array<{ method: string; url: string }> = [];
			const { graft, data, optionsSender } = await loadBackground({
				surfaces: [chromeSurface, preSurface],
				onFetch: (url, init) => {
					calls.push({ method: init?.method ?? 'GET', url });
					if (url.endsWith('/api/tasks/t8') && (init?.method ?? 'GET') === 'GET') {
						return new Response(JSON.stringify({ id: 't8', status: 'archived-by-someone-else' }), {
							status: 200,
							headers: { 'content-type': 'application/json' },
						});
					}
					return undefined;
				},
			});
			await graft.handle({ type: 'list' }, optionsSender());

			const entry = await activityFromAsync(
				{ capability: 'tasks.complete', kind: 'write', input: { id: 't8' }, outcome: 'ok', output: { id: 't8', status: 'done' } },
				{ customization: 'my-tasks', title: 'My tasks', source: { kind: 'view' }, surface: preSurface, origin: 'http://127.0.0.1:4490' },
			);
			data.activity = [entry];

			const reply = await graft.handle({ type: 'undo', entry: entry.id }, optionsSender());
			expect(reply.ok).toBe(false);
			expect(!reply.ok && reply.code).toBe('undo-conflict');
			// Only the read ran; zero reverse write occurred.
			expect(calls).toEqual([{ method: 'GET', url: 'http://127.0.0.1:4490/api/tasks/t8' }]);
			// `started` MUST NOT be written in storage.
			const storedAfter = (data.activity as Activity[]).find((a) => a.id === entry.id)!;
			expect(storedAfter.undo?.started).toBeUndefined();
			expect(storedAfter.undo?.done).toBeUndefined();
		}
	});

	it('fails closed with undo-precondition-failed on read failure, missing precondition, tampered capability pivot, or invalid input (no started, no write)', async () => {
		const preSurface = await makePreconditionTaskletSurface('equals');
		const calls: Array<{ method: string; url: string }> = [];
		const { graft, data, optionsSender } = await loadBackground({
			surfaces: [chromeSurface, preSurface],
			onFetch: (url, init) => {
				calls.push({ method: init?.method ?? 'GET', url });
				return new Response('Internal Server Error', { status: 500 });
			},
		});
		await graft.handle({ type: 'list' }, optionsSender());

		const baseEntry = activityFrom(
			{ capability: 'tasks.complete', kind: 'write', input: { id: 't9' }, outcome: 'ok', output: { id: 't9', status: 'done' } },
			{ customization: 'my-tasks', title: 'My tasks', source: { kind: 'view' }, surface: preSurface, origin: 'http://127.0.0.1:4490' },
		);

		// Case 1: precondition read returns HTTP 500.
		data.activity = [structuredClone(baseEntry)];
		const readFailReply = await graft.handle({ type: 'undo', entry: baseEntry.id }, optionsSender());
		expect(readFailReply.ok).toBe(false);
		expect(!readFailReply.ok && readFailReply.code).toBe('undo-precondition-failed');
		expect(calls).toEqual([{ method: 'GET', url: 'http://127.0.0.1:4490/api/tasks/t9' }]);
		expect((data.activity as Activity[])[0]?.undo?.started).toBeUndefined();

		// Case 2: tampered storage strips required precondition.
		calls.length = 0;
		const stripped = structuredClone(baseEntry);
		delete stripped.undo!.precondition;
		data.activity = [stripped];
		const strippedReply = await graft.handle({ type: 'undo', entry: stripped.id }, optionsSender());
		expect(strippedReply.ok).toBe(false);
		expect(!strippedReply.ok && strippedReply.code).toBe('undo-precondition-failed');
		expect(calls).toEqual([]);
		expect((data.activity as Activity[])[0]?.undo?.started).toBeUndefined();

		// Case 3: tampered storage pivots precondition.capability to another read capability.
		calls.length = 0;
		const pivoted = structuredClone(baseEntry);
		pivoted.undo!.precondition!.capability = 'tasks.otherRead';
		data.activity = [pivoted];
		const pivotReply = await graft.handle({ type: 'undo', entry: pivoted.id }, optionsSender());
		expect(pivotReply.ok).toBe(false);
		expect(!pivotReply.ok && pivotReply.code).toBe('undo-precondition-failed');
		expect(calls).toEqual([]);
		expect((data.activity as Activity[])[0]?.undo?.started).toBeUndefined();

		// Case 4: tampered storage sets invalid precondition.input failing readCap.input schema.
		calls.length = 0;
		const badInput = structuredClone(baseEntry);
		badInput.undo!.precondition!.input = { id: '' };
		data.activity = [badInput];
		const badInputReply = await graft.handle({ type: 'undo', entry: badInput.id }, optionsSender());
		expect(badInputReply.ok).toBe(false);
		expect(!badInputReply.ok && badInputReply.code).toBe('undo-precondition-failed');
		expect(calls).toEqual([]);
		expect((data.activity as Activity[])[0]?.undo?.started).toBeUndefined();
	});

	it('fails closed via validateUndoCall on tampered literal expect.value (equals & hash), reverse capability pivot, and extra precondition keys (F11 Fix 1)', async () => {
		for (const mode of ['equals', 'hash'] as const) {
			const copy = structuredClone(taskletSurface);
			delete copy.hash;
			copy.capabilities['tasks.get'] = {
				kind: 'read',
				description: 'Reads one task.',
				input: {
					type: 'object',
					properties: { id: { type: 'string', minLength: 1 } },
					required: ['id'],
					additionalProperties: false,
				},
				output: {
					type: 'object',
					properties: { id: { type: 'string' }, status: { type: 'string' } },
					required: ['id', 'status'],
				},
				scopes: ['tasks:read'],
				binding: { method: 'GET', path: '/api/tasks/{id}' },
			};
			copy.capabilities['tasks.delete'] = {
				kind: 'write',
				description: 'Deletes a task.',
				input: {
					type: 'object',
					properties: { id: { type: 'string', minLength: 1 } },
					required: ['id'],
					additionalProperties: false,
				},
				output: { type: 'object', properties: { ok: { type: 'boolean' } } },
				scopes: ['tasks.status:write'],
				binding: { method: 'DELETE', path: '/api/tasks/{id}' },
			};
			(copy.capabilities['tasks.complete']!.binding as Record<string, unknown>).undo = {
				capability: 'tasks.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'tasks.get',
					input: { id: { input: 'id' } },
					pointer: '/status',
					expect: { value: 'done' },
					mode,
				},
			};
			const literalSurface: Surface = { ...copy, hash: await hashSurface(copy) };
			const calls: Array<{ method: string; url: string }> = [];
			const { graft, data, optionsSender } = await loadBackground({
				surfaces: [chromeSurface, literalSurface],
				onFetch: (url, init) => {
					calls.push({ method: init?.method ?? 'GET', url });
					return new Response(JSON.stringify({ id: 't4', status: 'MODIFIED_BY_OTHER' }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					});
				},
			});
			await graft.handle({ type: 'list' }, optionsSender());

			const baseEntry = await activityFromAsync(
				{ capability: 'tasks.complete', kind: 'write', input: { id: 't4' }, outcome: 'ok', output: { id: 't4', status: 'done' } },
				{ customization: 'my-tasks', title: 'My tasks', source: { kind: 'view' }, surface: literalSurface, origin: 'http://127.0.0.1:4490' },
			);

			// 1. Tamper precondition.expected against declared literal expect.value ('done').
			const tamperedExpected = structuredClone(baseEntry);
			tamperedExpected.undo!.precondition!.expected =
				mode === 'hash'
					? `sha256:${createHash('sha256').update(canonicalJson('MODIFIED_BY_OTHER')).digest('hex')}`
					: 'MODIFIED_BY_OTHER';
			data.activity = [tamperedExpected];
			const expectedReply = await graft.handle({ type: 'undo', entry: tamperedExpected.id }, optionsSender());
			expect(expectedReply.ok).toBe(false);
			expect(!expectedReply.ok && expectedReply.code).toBe('undo-precondition-failed');
			expect(calls).toEqual([]);
			expect((data.activity as Activity[])[0]?.undo?.started).toBeUndefined();

			// 2. Tamper undo.capability to pivot to another same-scope write capability (`tasks.delete`).
			const tamperedCap = structuredClone(baseEntry);
			tamperedCap.undo!.capability = 'tasks.delete';
			data.activity = [tamperedCap];
			const capReply = await graft.handle({ type: 'undo', entry: tamperedCap.id }, optionsSender());
			expect(capReply.ok).toBe(false);
			expect(!capReply.ok && capReply.code).toBe('undo-precondition-failed');
			expect(calls).toEqual([]);
			expect((data.activity as Activity[])[0]?.undo?.started).toBeUndefined();

			// 3. Tamper precondition with an unknown extra key.
			const tamperedExtra = structuredClone(baseEntry);
			(tamperedExtra.undo!.precondition as unknown as Record<string, unknown>).extra = 123;
			data.activity = [tamperedExtra];
			const extraReply = await graft.handle({ type: 'undo', entry: tamperedExtra.id }, optionsSender());
			expect(extraReply.ok).toBe(false);
			expect(!extraReply.ok && extraReply.code).toBe('undo-precondition-failed');
			expect(calls).toEqual([]);
			expect((data.activity as Activity[])[0]?.undo?.started).toBeUndefined();
		}
	});

	it('synchronously queues async mode: "hash" activity recording via act() with immediate read-after-write visibility, FIFO ordering, and undo (F11 Fix 2)', async () => {
		const hashSurfaceObj = await makePreconditionTaskletSurface('hash');
		let taskStatus = 'open';
		const calls: Array<{ method: string; url: string }> = [];

		// Re-stamp my-tasks bundle in memory so it cleanly verifies against the modified hashSurfaceObj.
		const patchedBundle = structuredClone(myTasksBundle);
		patchedBundle.builds[0]!.build.surface.hash = hashSurfaceObj.hash!;
		patchedBundle.builds[0]!.verification.surface.hash = hashSurfaceObj.hash!;
		patchedBundle.builds[0]!.verification.build = await buildHash(patchedBundle.builds[0]!.build);

		const { graft, data, optionsSender } = await loadBackground({
			surfaces: [chromeSurface, hashSurfaceObj],
			bundles: [patchedBundle],
			onFetch: (url, init) => {
				const method = init?.method ?? 'GET';
				calls.push({ method, url });
				if (url.endsWith('/api/me') && method === 'GET') {
					return new Response(JSON.stringify({ id: 'u1', name: 'Alice', role: 'member' }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					});
				}
				if (url.includes('/api/projects/p1/tasks') && method === 'GET') {
					return new Response(
						JSON.stringify({
							tasks: [
								{ id: 't1', title: 'First task', status: taskStatus, due: null, assignee: { id: 'u1', name: 'Alice' } },
								{ id: 't2', title: 'Second task', status: 'open', due: null, assignee: { id: 'u1', name: 'Alice' } },
							],
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					);
				}
				if (url.endsWith('/api/tasks/t1/complete') && method === 'POST') {
					taskStatus = 'done';
					return new Response(
						JSON.stringify({ id: 't1', title: 'First task', status: 'done', due: null, assignee: { id: 'u1', name: 'Alice' } }),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					);
				}
				if (url.endsWith('/api/tasks/t2/complete') && method === 'POST') {
					return new Response('Server error', { status: 500 });
				}
				if (url.endsWith('/api/tasks/t1') && method === 'GET') {
					return new Response(JSON.stringify({ id: 't1', status: taskStatus }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					});
				}
				if (url.endsWith('/api/tasks/t1/reopen') && method === 'POST') {
					taskStatus = 'open';
					return new Response(
						JSON.stringify({ id: 't1', title: 'First task', status: 'open', due: null, assignee: { id: 'u1', name: 'Alice' } }),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					);
				}
				return undefined;
			},
		});

		await graft.handle({ type: 'list' }, optionsSender());
		const approveReply = await graft.handle({ type: 'approve', id: 'my-tasks' }, optionsSender());
		expect(approveReply).toEqual({ ok: true, value: null });

		const contentSender: chrome.runtime.MessageSender = {
			id: EXT_ID,
			url: 'http://127.0.0.1:4490/projects/p1',
			tab: { id: 10, url: 'http://127.0.0.1:4490/projects/p1', incognito: false } as chrome.tabs.Tab,
			frameId: 0,
		};

		// Render the customization to discover the real action keys for marking `t1` and `t2` done.
		const renderReply = (await graft.handle({ type: 'render', id: 'my-tasks' }, contentSender)) as Reply<{
			view: unknown;
			state: unknown;
		}>;
		expect(renderReply.ok).toBe(true);
		if (!renderReply.ok) {
			return;
		}
		const viewJson = JSON.stringify(renderReply.value.view);
		const actionKeys = [...viewJson.matchAll(/"key":"([^"]+)"/g)].map((m) => m[1]!);
		expect(actionKeys.length).toBeGreaterThanOrEqual(2);
		const [t1Key, t2Key] = actionKeys as [string, string];

		// 1. Execute the real `mode: 'hash'` write (`t1`) through `act()` (async SHA-256 hash in recorder).
		const actReply = await graft.handle({ type: 'act', id: 'my-tasks', key: t1Key, userActivated: true }, contentSender);
		expect(actReply.ok).toBe(true);

		// 2. IMMEDIATELY (no setTimeout) verify the entry is already visible via `{ type: 'activity' }`.
		const rightAfterHash = (await graft.handle({ type: 'activity' }, optionsSender())) as Reply<ActivityReply>;
		expect(rightAfterHash.ok).toBe(true);
		if (!rightAfterHash.ok) {
			return;
		}
		expect(rightAfterHash.value.activity).toHaveLength(1);
		expect(rightAfterHash.value.activity[0]?.undo).toEqual({ capability: 'tasks.reopen', hasPrecondition: true });

		// 3. Fire another `mode: 'hash'` write (resetting status) followed immediately by a synchronous failed write (`t2`)
		// WITHOUT awaiting `{ type: 'activity' }` in between, verifying strict FIFO ordering in storage!
		const act1Again = await graft.handle({ type: 'act', id: 'my-tasks', key: t1Key, userActivated: true }, contentSender);
		expect(act1Again.ok).toBe(true);
		const act2Fail = await graft.handle({ type: 'act', id: 'my-tasks', key: t2Key, userActivated: true }, contentSender);
		expect(act2Fail.ok).toBe(true);

		const immediateActivity = (await graft.handle({ type: 'activity' }, optionsSender())) as Reply<ActivityReply>;
		expect(immediateActivity.ok).toBe(true);
		if (!immediateActivity.ok) {
			return;
		}
		// Storage is chronological (oldest -> newest): [t1 ok (hash), t1 ok (hash), t2 failed (sync)].
		const rawLog = (data.activity as Activity[]) ?? [];
		expect(rawLog).toHaveLength(3);
		expect(rawLog[0]?.capability).toBe('tasks.complete');
		expect(rawLog[0]?.outcome).toBe('ok');
		expect(rawLog[0]?.undo?.precondition?.mode).toBe('hash');
		expect(rawLog[0]?.undo?.precondition?.expected).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(rawLog[1]?.capability).toBe('tasks.complete');
		expect(rawLog[1]?.outcome).toBe('ok');
		expect(rawLog[1]?.undo?.precondition?.mode).toBe('hash');
		expect(rawLog[2]?.capability).toBe('tasks.complete');
		expect(rawLog[2]?.outcome).toBe('failed');

		const hashEntryId = rawLog[0]!.id;

		// 4. Simulate concurrent modification -> undo refuses with `undo-conflict` (no started, no reopen).
		taskStatus = 'modified-concurrently';
		const conflictReply = await graft.handle({ type: 'undo', entry: hashEntryId }, optionsSender());
		expect(conflictReply.ok).toBe(false);
		expect(!conflictReply.ok && conflictReply.code).toBe('undo-conflict');
		expect((data.activity as Activity[]).find((a) => a.id === hashEntryId)?.undo?.started).toBeUndefined();

		// 5. Restore expected status -> undo succeeds cleanly.
		taskStatus = 'done';
		const undoReply = await graft.handle({ type: 'undo', entry: hashEntryId }, optionsSender());
		expect(undoReply).toEqual({ ok: true, value: null });
		expect(taskStatus).toBe('open');
		expect((data.activity as Activity[]).find((a) => a.id === hashEntryId)?.undo?.done).toBeDefined();
	});
});


