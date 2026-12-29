// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const MOUNT = {
	id: 'site:https://app.example#demo',
	title: 'Demo',
	origin: 'https://app.example',
	buildHash: 'sha256:abc',
	preview: false,
	incognito: false,
};

const EMPTY_RENDER = {
	ok: true,
	value: {
		view: [],
		state: {},
	},
};

const EMPTY_OFFERS = {
	ok: true,
	value: {
		origin: 'https://app.example',
		offers: [],
		surfaces: [],
		needsPermission: false,
		policyDisabled: false,
		hidden: false,
	},
};

describe('sidepanel draw rerender preservation (F4)', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('preserves pending rerenderExisting when an in-flight draw(true) is superseded by draw(false) and after error recovery', async () => {
		vi.useFakeTimers();
		vi.resetModules();
		document.body.innerHTML = `
			<main id="panel"></main>
			<section id="offers"></section>
			<footer id="panel-actions"></footer>
		`;

		let onMessage: ((msg: unknown) => void) | undefined;
		let onStorageChanged: ((changes: Record<string, unknown>, area: string) => void) | undefined;
		let renderCount = 0;
		const mountsResolvers: Array<(reply: unknown) => void> = [];
		let failNextMounts = false;

		const sendMessage = vi.fn((msg: { type?: string }) => {
			if (msg.type === 'panel-mounts') {
				if (failNextMounts) {
					failNextMounts = false;
					return Promise.resolve({ ok: false, error: 'temporary failure' });
				}
				return new Promise((resolve) => {
					mountsResolvers.push(resolve);
				});
			}
			if (msg.type === 'panel-render') {
				renderCount += 1;
				return Promise.resolve(EMPTY_RENDER);
			}
			if (msg.type === 'panel-offers') {
				return Promise.resolve(EMPTY_OFFERS);
			}
			return Promise.resolve({ ok: true, value: null });
		});

		vi.stubGlobal('browser', {
			runtime: {
				sendMessage,
				openOptionsPage: vi.fn(),
				getURL: (p: string) => `chrome-extension://test/${p}`,
				onMessage: { addListener: (fn: (msg: unknown) => void) => { onMessage = fn; } },
			},
			storage: {
				onChanged: { addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => { onStorageChanged = fn; } },
			},
			tabs: {
				onCreated: { addListener: vi.fn() },
				onRemoved: { addListener: vi.fn() },
				onUpdated: { addListener: vi.fn() },
				onActivated: { addListener: vi.fn() },
			},
			windows: { onFocusChanged: { addListener: vi.fn() } },
			bookmarks: {
				onCreated: { addListener: vi.fn() },
				onRemoved: { addListener: vi.fn() },
				onChanged: { addListener: vi.fn() },
			},
			tabGroups: {
				onCreated: { addListener: vi.fn() },
				onRemoved: { addListener: vi.fn() },
				onUpdated: { addListener: vi.fn() },
			},
		});

		const flush = async () => {
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		};

		await import('../src/extension/sidepanel.ts');
		await flush();
		expect(mountsResolvers.length).toBe(1);

		// Initial draw mounts and renders the view once.
		mountsResolvers.shift()!({ ok: true, value: { mounts: [MOUNT], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderCount).toBe(1);

		// 1. Trigger a slow draw(true) via panel-rescan, then supersede it with draw(false) via storage.onChanged.
		onMessage!({ type: 'panel-rescan' });
		await flush();
		expect(mountsResolvers.length).toBe(1);
		const slowRescanResolve = mountsResolvers.shift()!;

		onStorageChanged!({ safeMode: { oldValue: false, newValue: false } }, 'local');
		await vi.advanceTimersByTimeAsync(350);
		expect(mountsResolvers.length).toBe(1);
		const fastStorageResolve = mountsResolvers.shift()!;

		// Fast draw(false) finishes first — MUST still re-render because draw(true) was pending.
		fastStorageResolve({ ok: true, value: { mounts: [MOUNT], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderCount).toBe(2);

		// Late resolution of the superseded draw(true) is ignored.
		slowRescanResolve({ ok: true, value: { mounts: [MOUNT], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderCount).toBe(2);

		// 2. Recovering from a panel-mounts error via draw(false) also forces re-render.
		failNextMounts = true;
		onStorageChanged!({ safeMode: { oldValue: false, newValue: true } }, 'local');
		await vi.advanceTimersByTimeAsync(350);
		await flush();
		expect(document.getElementById('panel')!.textContent).toContain('temporary failure');
		expect(renderCount).toBe(2);

		onStorageChanged!({ safeMode: { oldValue: true, newValue: false } }, 'local');
		await vi.advanceTimersByTimeAsync(350);
		expect(mountsResolvers.length).toBe(1);
		mountsResolvers.shift()!({ ok: true, value: { mounts: [MOUNT], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderCount).toBe(3);

		// 3. Subsequent plain draw(false) with no pending rerender does NOT re-render the existing view.
		onStorageChanged!({ safeMode: { oldValue: false, newValue: false } }, 'local');
		await vi.advanceTimersByTimeAsync(350);
		mountsResolvers.shift()!({ ok: true, value: { mounts: [MOUNT], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderCount).toBe(3);

		// Clean up sidepanel timers/listeners via pagehide.
		window.dispatchEvent(new Event('pagehide'));
	});
});
