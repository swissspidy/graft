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
		buildHash: MOUNT.buildHash,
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

	it('discards an in-flight panel-render reply with a mismatched buildHash without poisoning v1View and refreshes cleanly', async () => {
		vi.useFakeTimers();
		vi.resetModules();
		document.body.innerHTML = `
			<main id="panel"></main>
			<section id="offers"></section>
			<footer id="panel-actions"></footer>
		`;

		let onMessage: ((msg: unknown) => void) | undefined;
		const mountsResolvers: Array<(reply: unknown) => void> = [];
		const renderResolvers: Array<(reply: unknown) => void> = [];

		const sendMessage = vi.fn((msg: { type?: string }) => {
			if (msg.type === 'panel-mounts') {
				return new Promise((resolve) => mountsResolvers.push(resolve));
			}
			if (msg.type === 'panel-render') {
				return new Promise((resolve) => renderResolvers.push(resolve));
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
			storage: { onChanged: { addListener: vi.fn() } },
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

		const v1Mount = { ...MOUNT, title: 'Open pages', buildHash: 'sha256:v1' };
		mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderResolvers.length).toBe(1);
		renderResolvers.shift()!({
			ok: true,
			value: {
				view: [{ type: 'text', variant: 'h2', text: 'Open pages v1' }],
				state: {},
				buildHash: 'sha256:v1',
			},
		});
		await flush();

		const host = document.querySelector(`graft-customization[data-graft="${MOUNT.id}"]`)!;
		expect(host.shadowRoot?.textContent).toContain('Open pages v1');

		// Trigger a re-render of v1View whose reply arrives carrying v2's buildHash and body.
		onMessage!({ type: 'panel-rescan' });
		await flush();
		mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderResolvers.length).toBe(1);
		renderResolvers.shift()!({
			ok: true,
			value: {
				view: [{ type: 'text', variant: 'h2', text: 'Open pages v2' }],
				state: { leaked: true },
				buildHash: 'sha256:v2',
			},
		});
		await flush();

		// v2 body must NOT be painted into v1View, and no error notice is painted either.
		expect(host.shadowRoot?.textContent).toContain('Open pages v1');
		expect(host.shadowRoot?.textContent).not.toContain('Open pages v2');
		expect(host.shadowRoot?.querySelector('.notice.error')).toBeNull();

		// The mismatch marked MOUNT.id dirty and scheduled a refresh; even if mounts are still v1 (rollback), v1View re-renders cleanly.
		await vi.advanceTimersByTimeAsync(350);
		expect(mountsResolvers.length).toBe(1);
		mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderResolvers.length).toBe(1);
		renderResolvers.shift()!({
			ok: true,
			value: {
				view: [{ type: 'text', variant: 'h2', text: 'Open pages v1 fresh' }],
				state: {},
				buildHash: 'sha256:v1',
			},
		});
		await flush();
		expect(host.shadowRoot?.textContent).toContain('Open pages v1 fresh');

		window.dispatchEvent(new Event('pagehide'));
	});

	it('re-renders only the changed customization on ABA v1 -> v2 -> v1 storage.onChanged within the debounce window', async () => {
		vi.useFakeTimers();
		vi.resetModules();
		document.body.innerHTML = `
			<main id="panel"></main>
			<section id="offers"></section>
			<footer id="panel-actions"></footer>
		`;

		const v1Mount = { ...MOUNT, id: 'site:https://app.example#demo', buildHash: 'sha256:v1' };
		const otherMount = { ...MOUNT, id: 'site:https://app.example#other', title: 'Other', buildHash: 'sha256:other' };
		let onStorageChanged: ((changes: Record<string, unknown>, area: string) => void) | undefined;
		const mountsResolvers: Array<(reply: unknown) => void> = [];
		const renderCounts = new Map<string, number>();

		const sendMessage = vi.fn((msg: { type?: string; id?: string }) => {
			if (msg.type === 'panel-mounts') {
				return new Promise((resolve) => mountsResolvers.push(resolve));
			}
			if (msg.type === 'panel-render' && msg.id) {
				renderCounts.set(msg.id, (renderCounts.get(msg.id) ?? 0) + 1);
				return Promise.resolve({
					ok: true,
					value: {
						view: [],
						state: {},
						buildHash: msg.id === v1Mount.id ? 'sha256:v1' : 'sha256:other',
					},
				});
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
				onMessage: { addListener: vi.fn() },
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
		mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount, otherMount], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderCounts.get(v1Mount.id)).toBe(1);
		expect(renderCounts.get(otherMount.id)).toBe(1);

		const entryV1 = { id: v1Mount.id, specHash: 's1', verification: { build: 'sha256:v1', passed: true }, grant: ['tabs:read'] };
		const entryV2 = { id: v1Mount.id, specHash: 's2', verification: { build: 'sha256:v2', passed: true }, grant: ['tabs:read'] };
		const entryOther = { id: otherMount.id, specHash: 'so', verification: { build: 'sha256:other', passed: true }, grant: ['tabs:read'] };

		// ABA swap v1 -> v2 -> v1 inside the 300ms debounce window.
		onStorageChanged!({ customizations: { oldValue: { [v1Mount.id]: entryV1, [otherMount.id]: entryOther }, newValue: { [v1Mount.id]: entryV2, [otherMount.id]: entryOther } } }, 'local');
		await vi.advanceTimersByTimeAsync(100);
		onStorageChanged!({ customizations: { oldValue: { [v1Mount.id]: entryV2, [otherMount.id]: entryOther }, newValue: { [v1Mount.id]: entryV1, [otherMount.id]: entryOther } } }, 'local');

		await vi.advanceTimersByTimeAsync(350);
		expect(mountsResolvers.length).toBe(1);
		mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount, otherMount], activeOrigin: 'https://app.example' } });
		await flush();

		// Only the ABA-changed customization re-renders; the unrelated view stays skipped.
		expect(renderCounts.get(v1Mount.id)).toBe(2);
		expect(renderCounts.get(otherMount.id)).toBe(1);

		// A dirty event arriving during an in-flight draw() is preserved for the next draw.
		onStorageChanged!({ customizations: { oldValue: { [v1Mount.id]: entryV1, [otherMount.id]: entryOther }, newValue: { [v1Mount.id]: entryV2, [otherMount.id]: entryOther } } }, 'local');
		await vi.advanceTimersByTimeAsync(350);
		expect(mountsResolvers.length).toBe(1);
		const inFlightMounts = mountsResolvers.shift()!;

		// While draw #1 is awaiting panel-mounts, `other` changes too.
		const entryOther2 = { ...entryOther, grant: ['tabs:read', 'bookmarks:read'] };
		onStorageChanged!({ customizations: { oldValue: { [v1Mount.id]: entryV2, [otherMount.id]: entryOther }, newValue: { [v1Mount.id]: entryV2, [otherMount.id]: entryOther2 } } }, 'local');

		inFlightMounts({ ok: true, value: { mounts: [v1Mount, otherMount], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderCounts.get(v1Mount.id)).toBe(3);
		expect(renderCounts.get(otherMount.id)).toBe(1);

		await vi.advanceTimersByTimeAsync(350);
		expect(mountsResolvers.length).toBe(1);
		mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount, otherMount], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderCounts.get(v1Mount.id)).toBe(3);
		expect(renderCounts.get(otherMount.id)).toBe(2);

		// Non-record customizations value falls back to re-rendering all views.
		onStorageChanged!({ customizations: { oldValue: 'corrupt', newValue: {} } }, 'local');
		await vi.advanceTimersByTimeAsync(350);
		mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount, otherMount], activeOrigin: 'https://app.example' } });
		await flush();
		expect(renderCounts.get(v1Mount.id)).toBe(4);
		expect(renderCounts.get(otherMount.id)).toBe(3);

		window.dispatchEvent(new Event('pagehide'));
	});
});
