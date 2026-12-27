import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CustomizationBundle, Surface } from '@swissspidy/graft-core';
import type { Installed } from '../src/host/gateway.ts';
import type { Reply } from '../src/extension/messages.ts';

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
}

const EXT_ID = 'test-extension-id';
const ORIGIN = `chrome-extension://${EXT_ID}`;

async function loadBackground(options: HarnessOptions = {}) {
	vi.resetModules();

	const data: Record<string, unknown> = {};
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

	const fakeBrowser: Record<string, unknown> = {
		runtime: {
			id: EXT_ID,
			getURL: (path: string) => `${ORIGIN}/${path.replace(/^\/+/, '')}`,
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
				get: vi.fn(async () => ({})),
				set: vi.fn(async () => {}),
				...(options.target === 'firefox' ? {} : { setAccessLevel }),
			},
		},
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

	const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.endsWith('/graft/surfaces.json')) {
			return new Response(JSON.stringify(surfaces), { status: 200, headers: { 'content-type': 'application/json' } });
		}
		if (url.endsWith('/graft/customizations.json')) {
			return new Response(JSON.stringify(bundles), { status: 200, headers: { 'content-type': 'application/json' } });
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

