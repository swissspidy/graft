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

	it('preserves mismatched panel-act reply and schedules dirty refresh while still discarding mismatched panel-render', async () => {
		vi.useFakeTimers();
		vi.resetModules();
		document.body.innerHTML = `
			<main id="panel"></main>
			<section id="offers"></section>
			<footer id="panel-actions"></footer>
		`;

		const v1Mount = { ...MOUNT, id: 'site:https://app.example#demo', title: 'Open pages', buildHash: 'sha256:v1' };
		const otherMount = { ...MOUNT, id: 'site:https://app.example#other', title: 'Other', buildHash: 'sha256:other' };
		const mountsResolvers: Array<(reply: unknown) => void> = [];
		const renderResolvers: Array<{ id: string; resolve: (reply: unknown) => void }> = [];
		const actResolvers: Array<(reply: unknown) => void> = [];
		const renderCounts = new Map<string, number>();

		const sendMessage = vi.fn((msg: { type?: string; id?: string }) => {
			if (msg.type === 'panel-mounts') {
				return new Promise((resolve) => mountsResolvers.push(resolve));
			}
			if (msg.type === 'panel-render' && msg.id) {
				renderCounts.set(msg.id, (renderCounts.get(msg.id) ?? 0) + 1);
				return new Promise((resolve) => renderResolvers.push({ id: msg.id!, resolve }));
			}
			if (msg.type === 'panel-act') {
				return new Promise((resolve) => actResolvers.push(resolve));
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

		const clickListeners = new WeakMap<EventTarget, EventListener>();
		const origAddEventListener = EventTarget.prototype.addEventListener;
		const addListenerSpy = vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementation(function (
			this: EventTarget,
			type: string,
			listener: EventListenerOrEventListenerObject | null,
			options?: boolean | AddEventListenerOptions,
		) {
			if (type === 'click' && typeof listener === 'function') {
				clickListeners.set(this, listener);
			}
			return origAddEventListener.call(this, type, listener, options);
		});

		try {
			await import('../src/extension/sidepanel.ts');
			await flush();
			mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount, otherMount], activeOrigin: 'https://app.example' } });
			await flush();

			expect(renderResolvers.length).toBe(2);
			for (const entry of renderResolvers.splice(0)) {
				if (entry.id === v1Mount.id) {
					entry.resolve({
						ok: true,
						value: {
							view: [
								{ type: 'text', variant: 'h2', text: 'Open pages v1' },
								{ type: 'button', button: { key: 'bookmark', label: 'Bookmark' } },
							],
							state: {},
							buildHash: 'sha256:v1',
						},
					});
				} else {
					entry.resolve({ ok: true, value: { view: [], state: {}, buildHash: 'sha256:other' } });
				}
			}
			await flush();

			const v1Host = document.querySelector(`graft-customization[data-graft="${v1Mount.id}"]`)!;
			const btn = v1Host.shadowRoot!.querySelector('button')!;
			const onClick = clickListeners.get(btn)!;
			expect(onClick).toBeTypeOf('function');

			// Simulate a trusted click on v1View right after v2 took over in background.ts.
			onClick({ isTrusted: true } as MouseEvent);
			await flush();
			expect(actResolvers.length).toBe(1);

			actResolvers.shift()!({
				ok: true,
				value: {
					view: [{ type: 'text', variant: 'h2', text: 'Open pages v2' }],
					state: { saved: true },
					notice: { tone: 'success', text: 'Saved to bookmarks (v2)' },
					buildHash: 'sha256:v2',
				},
			});
			await flush();

			// The already-executed panel-act reply and its notice must be displayed rather than swallowed.
			expect(v1Host.shadowRoot?.textContent).toContain('Saved to bookmarks (v2)');
			expect(v1Host.shadowRoot?.textContent).toContain('Open pages v2');
			expect(v1Host.shadowRoot?.querySelector('.notice.success')).not.toBeNull();

			// The mismatch still marks only v1Mount.id dirty and schedules a refresh.
			await vi.advanceTimersByTimeAsync(350);
			expect(mountsResolvers.length).toBe(1);
			mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount, otherMount], activeOrigin: 'https://app.example' } });
			await flush();
			expect(renderCounts.get(v1Mount.id)).toBe(2);
			expect(renderCounts.get(otherMount.id)).toBe(1);

			// Meanwhile a mismatched panel-render reply is still strictly discarded.
			expect(renderResolvers.length).toBe(1);
			renderResolvers.shift()!.resolve({
				ok: true,
				value: {
					view: [{ type: 'text', variant: 'h2', text: 'Stale v2 render' }],
					state: { poisoned: true },
					buildHash: 'sha256:v2',
				},
			});
			await flush();
			expect(v1Host.shadowRoot?.textContent).not.toContain('Stale v2 render');
			expect(v1Host.shadowRoot?.textContent).toContain('Saved to bookmarks (v2)');
		} finally {
			addListenerSpy.mockRestore();
			window.dispatchEvent(new Event('pagehide'));
		}
	});

	it('caps consecutive mismatch refresh retries for wrong hash and undefined buildHash and resets on storage.onChanged, rerenderAll, or match', async () => {
		vi.useFakeTimers();
		vi.resetModules();
		document.body.innerHTML = `
			<main id="panel"></main>
			<section id="offers"></section>
			<footer id="panel-actions"></footer>
		`;

		const v1Mount = { ...MOUNT, id: 'site:https://app.example#demo', buildHash: 'sha256:v1' };
		let onMessage: ((msg: unknown) => void) | undefined;
		let onStorageChanged: ((changes: Record<string, unknown>, area: string) => void) | undefined;
		let mountCalls = 0;
		let renderCalls = 0;
		let nextRenderHash: string | undefined = 'sha256:v2';

		const sendMessage = vi.fn((msg: { type?: string }) => {
			if (msg.type === 'panel-mounts') {
				mountCalls += 1;
				return Promise.resolve({ ok: true, value: { mounts: [v1Mount], activeOrigin: 'https://app.example' } });
			}
			if (msg.type === 'panel-render') {
				renderCalls += 1;
				return Promise.resolve({
					ok: true,
					value: {
						view: [{ type: 'text', text: `render-${renderCalls}` }],
						state: {},
						...(nextRenderHash !== undefined ? { buildHash: nextRenderHash } : {}),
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
		const settle = async () => {
			for (let i = 0; i < 8; i += 1) {
				await vi.advanceTimersByTimeAsync(350);
				await flush();
			}
		};

		await import('../src/extension/sidepanel.ts');
		await flush();
		expect(mountCalls).toBe(1);
		expect(renderCalls).toBe(1);

		// 1. Repeated mismatched hash stops after MAX_MISMATCH_RETRIES (3 retries => 4 total renders).
		await settle();
		expect(mountCalls).toBe(4);
		expect(renderCalls).toBe(4);

		// 2. storage.onChanged for info.id resets the retry counter (1 + 3 = 4 more renders).
		onStorageChanged!(
			{ customizations: { oldValue: { [v1Mount.id]: { grant: ['tabs:read'] } }, newValue: { [v1Mount.id]: { grant: ['tabs:read', 'bookmarks:read'] } } } },
			'local',
		);
		await settle();
		expect(mountCalls).toBe(8);
		expect(renderCalls).toBe(8);

		// 3. A matching reply resets the retry counter and schedules no retry.
		nextRenderHash = 'sha256:v1';
		onMessage!({ type: 'panel-rescan' });
		await flush();
		await settle();
		expect(mountCalls).toBe(9);
		expect(renderCalls).toBe(9);

		// 4. Repeated buildHash: undefined also stops after 3 retries (1 + 3 = 4 more renders).
		nextRenderHash = undefined;
		onMessage!({ type: 'panel-rescan' });
		await flush();
		await settle();
		expect(mountCalls).toBe(13);
		expect(renderCalls).toBe(13);

		// 5. Non-record storage change (rerenderAll) also clears mismatchRetries.
		nextRenderHash = 'sha256:v3';
		onStorageChanged!({ customizations: { oldValue: null, newValue: {} } }, 'local');
		await settle();
		expect(mountCalls).toBe(17);
		expect(renderCalls).toBe(17);

		window.dispatchEvent(new Event('pagehide'));
	});

	it('handles BigInt values in customizationChanged without throwing and refreshes the changed view', async () => {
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
		const renderCounts = new Map<string, number>();

		const sendMessage = vi.fn((msg: { type?: string; id?: string }) => {
			if (msg.type === 'panel-mounts') {
				return Promise.resolve({ ok: true, value: { mounts: [v1Mount, otherMount], activeOrigin: 'https://app.example' } });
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
		expect(renderCounts.get(v1Mount.id)).toBe(1);
		expect(renderCounts.get(otherMount.id)).toBe(1);

		expect(() => {
			onStorageChanged!(
				{
					customizations: {
						oldValue: { [v1Mount.id]: { id: v1Mount.id, approvedAt: 1n }, [otherMount.id]: { id: otherMount.id, approvedAt: 10 } },
						newValue: { [v1Mount.id]: { id: v1Mount.id, approvedAt: 2n }, [otherMount.id]: { id: otherMount.id, approvedAt: 10 } },
					},
				},
				'local',
			);
		}).not.toThrow();

		await vi.advanceTimersByTimeAsync(350);
		await flush();
		expect(renderCounts.get(v1Mount.id)).toBe(2);
		expect(renderCounts.get(otherMount.id)).toBe(1);

		window.dispatchEvent(new Event('pagehide'));
	});

	it('CR-T3: preserves mismatched panel-act notice across a matching recovery panel-render until the next action', async () => {
		vi.useFakeTimers();
		vi.resetModules();
		document.body.innerHTML = `
			<main id="panel"></main>
			<section id="offers"></section>
			<footer id="panel-actions"></footer>
		`;

		const v1Mount = { ...MOUNT, id: 'site:https://app.example#demo', title: 'Open pages', buildHash: 'sha256:v1' };
		const mountsResolvers: Array<(reply: unknown) => void> = [];
		const renderResolvers: Array<(reply: unknown) => void> = [];
		const actResolvers: Array<(reply: unknown) => void> = [];

		const sendMessage = vi.fn((msg: { type?: string }) => {
			if (msg.type === 'panel-mounts') {
				return new Promise((resolve) => mountsResolvers.push(resolve));
			}
			if (msg.type === 'panel-render') {
				return new Promise((resolve) => renderResolvers.push(resolve));
			}
			if (msg.type === 'panel-act') {
				return new Promise((resolve) => actResolvers.push(resolve));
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

		const clickListeners = new WeakMap<EventTarget, EventListener>();
		const origAddEventListener = EventTarget.prototype.addEventListener;
		const addListenerSpy = vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementation(function (
			this: EventTarget,
			type: string,
			listener: EventListenerOrEventListenerObject | null,
			options?: boolean | AddEventListenerOptions,
		) {
			if (type === 'click' && typeof listener === 'function') {
				clickListeners.set(this, listener);
			}
			return origAddEventListener.call(this, type, listener, options);
		});

		try {
			await import('../src/extension/sidepanel.ts');
			await flush();
			mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount], activeOrigin: 'https://app.example' } });
			await flush();
			renderResolvers.shift()!({
				ok: true,
				value: {
					view: [
						{ type: 'text', variant: 'h2', text: 'Open pages v1' },
						{ type: 'button', button: { key: 'bookmark', label: 'Bookmark' } },
					],
					state: {},
					buildHash: 'sha256:v1',
				},
			});
			await flush();

			const v1Host = document.querySelector(`graft-customization[data-graft="${v1Mount.id}"]`)!;
			clickListeners.get(v1Host.shadowRoot!.querySelector('button')!)!({ isTrusted: true } as MouseEvent);
			await flush();
			actResolvers.shift()!({
				ok: true,
				value: {
					view: [{ type: 'text', variant: 'h2', text: 'Open pages v2' }],
					state: { saved: true },
					notice: { tone: 'success', text: 'Saved to bookmarks (v2)' },
					buildHash: 'sha256:v2',
				},
			});
			await flush();
			expect(v1Host.shadowRoot?.textContent).toContain('Saved to bookmarks (v2)');

			// Recovery refresh returns a matching v1 render with NO notice: notice must stay visible.
			await vi.advanceTimersByTimeAsync(350);
			mountsResolvers.shift()!({ ok: true, value: { mounts: [v1Mount], activeOrigin: 'https://app.example' } });
			await flush();
			renderResolvers.shift()!({
				ok: true,
				value: {
					view: [
						{ type: 'text', variant: 'h2', text: 'Fresh v1 render' },
						{ type: 'button', button: { key: 'next', label: 'Next' } },
					],
					state: {},
					buildHash: 'sha256:v1',
				},
			});
			await flush();
			expect(v1Host.shadowRoot?.textContent).toContain('Fresh v1 render');
			expect(v1Host.shadowRoot?.textContent).toContain('Saved to bookmarks (v2)');

			// Subsequent user action clears the old notice.
			clickListeners.get(v1Host.shadowRoot!.querySelector('button')!)!({ isTrusted: true } as MouseEvent);
			await flush();
			actResolvers.shift()!({
				ok: true,
				value: {
					view: [{ type: 'text', variant: 'h2', text: 'After next action' }],
					state: {},
					buildHash: 'sha256:v1',
				},
			});
			await flush();
			expect(v1Host.shadowRoot?.textContent).toContain('After next action');
			expect(v1Host.shadowRoot?.textContent).not.toContain('Saved to bookmarks (v2)');
		} finally {
			addListenerSpy.mockRestore();
			window.dispatchEvent(new Event('pagehide'));
		}
	});

	it('CR-T4: pinned panel redraws customizations on tab activation and window focus without re-scanning offers', async () => {
		vi.useFakeTimers();
		vi.resetModules();
		window.history.replaceState({}, '', '/sidepanel.html?tab=42');
		document.body.innerHTML = `
			<main id="panel"></main>
			<section id="offers"></section>
			<footer id="panel-actions"></footer>
		`;

		let mountsCalls = 0;
		let offersCalls = 0;
		let onActivated: (() => void) | undefined;
		let onFocusChanged: (() => void) | undefined;

		const sendMessage = vi.fn((msg: { type?: string }) => {
			if (msg.type === 'panel-mounts') {
				mountsCalls++;
				return Promise.resolve({ ok: true, value: { mounts: [MOUNT], activeOrigin: 'https://app.example' } });
			}
			if (msg.type === 'panel-render') {
				return Promise.resolve({ ok: true, value: { view: [{ type: 'text', text: 'ok' }], state: {}, buildHash: MOUNT.buildHash } });
			}
			if (msg.type === 'panel-offers') {
				offersCalls++;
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
			storage: { onChanged: { addListener: vi.fn() } },
			tabs: {
				onCreated: { addListener: vi.fn() },
				onRemoved: { addListener: vi.fn() },
				onUpdated: { addListener: vi.fn() },
				onActivated: {
					addListener: vi.fn((fn: () => void) => {
						onActivated = fn;
					}),
				},
			},
			windows: {
				onFocusChanged: {
					addListener: vi.fn((fn: () => void) => {
						onFocusChanged = fn;
					}),
				},
			},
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

		try {
			await import('../src/extension/sidepanel.ts');
			await flush();
			expect(mountsCalls).toBe(1);
			expect(offersCalls).toBe(1);

			onActivated!();
			await vi.advanceTimersByTimeAsync(350);
			await flush();
			expect(mountsCalls).toBe(2);
			expect(offersCalls).toBe(1);

			onFocusChanged!();
			await vi.advanceTimersByTimeAsync(350);
			await flush();
			expect(mountsCalls).toBe(3);
			expect(offersCalls).toBe(1);
		} finally {
			window.dispatchEvent(new Event('pagehide'));
			window.history.replaceState({}, '', '/');
		}
	});
});
