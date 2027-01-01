// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashSpec, hashSurface, type Check, type HealthReport, type ModelClient, type Surface } from '@swissspidy/graft-core';
import { compileAndVerifyBrowserSpec, normalizeProviderBaseUrl } from '../src/extension/authoring.ts';
import type { AuthoringConfig, Listed, OptionsMessage } from '../src/extension/messages.ts';
import { appSurface } from '../src/host/surface.ts';

function setupOptionsDom(): void {
	document.body.innerHTML = `
		<main>
			<p id="message" class="error" role="alert"></p>
			<div id="safe-mode"></div>
			<div id="compile-offer"></div>
			<div id="customizations"></div>
			<div id="install-bundle"></div>
			<div id="authoring"></div>
			<div id="storage-cache"></div>
			<div id="activity"></div>
		</main>
	`;
}

async function mountOptionsPage(options: {
	initialConfig?: AuthoringConfig;
	onModelsFetch: (url: string) => Promise<Response>;
}) {
	vi.resetModules();
	setupOptionsDom();

	let savedConfig: AuthoringConfig = options.initialConfig ?? {
		provider: 'openai',
		model: 'gpt-4o',
		apiKey: '',
	};

	const sendMessage = vi.fn(async (msg: OptionsMessage) => {
		switch (msg.type) {
			case 'list':
				return { ok: true, value: [] };
			case 'activity':
				return {
					ok: true,
					value: {
						activity: [],
						runs: [],
						paused: false,
						safeMode: false,
						policy: { disableSiteOffers: false, safeMode: false },
					},
				};
			case 'build-cache-stats':
				return { ok: true, value: { count: 0, bytes: 0, limit: 20, maxBytes: 1024 * 1024 } };
			case 'authoring-config':
				return { ok: true, value: { ...savedConfig } };
			case 'save-authoring-config': {
				const normalizedBaseUrl = normalizeProviderBaseUrl(msg.config.baseUrl);
				savedConfig = {
					provider: msg.config.provider ?? savedConfig.provider,
					model: msg.config.model ?? savedConfig.model,
					apiKey: msg.config.apiKey !== undefined ? msg.config.apiKey.trim() : savedConfig.apiKey,
					...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
				};
				return { ok: true, value: { ...savedConfig } };
			}
			default:
				return { ok: false, error: `Unhandled message ${(msg as { type: string }).type}` };
		}
	});

	vi.stubGlobal('browser', {
		runtime: {
			sendMessage,
		},
		storage: {
			onChanged: {
				addListener: vi.fn(),
			},
		},
	});
	vi.stubGlobal(
		'fetch',
		vi.fn((input: RequestInfo | URL) => options.onModelsFetch(String(input))),
	);

	await import('../src/extension/options.ts');

	const details = document.querySelector<HTMLDetailsElement>('#authoring details')!;
	const providerSelect = document.getElementById('authoring-provider') as HTMLSelectElement;
	const keyInput = document.getElementById('authoring-key') as HTMLInputElement;
	const baseUrlInput = document.getElementById('authoring-base-url') as HTMLInputElement;
	const modelList = document.getElementById('authoring-models') as HTMLDataListElement;
	const buttons = [...details.querySelectorAll<HTMLButtonElement>('button')];
	const loadModelsBtn = buttons.find((b) => b.textContent === 'Load models')!;
	const saveConfigBtn = buttons.find((b) => b.textContent === 'Save provider')!;
	const configStatus = details.querySelector<HTMLSpanElement>('.row > span.muted')!;

	// Wait for initial async draw() and authoring-config load to complete.
	await vi.waitFor(() => {
		expect(providerSelect.value).toBe(savedConfig.provider);
		expect(keyInput.value).toBe(savedConfig.apiKey);
		expect(baseUrlInput.value).toBe(savedConfig.baseUrl ?? '');
		expect(document.getElementById('customizations')?.textContent).not.toBe('');
	});

	return {
		details,
		providerSelect,
		keyInput,
		baseUrlInput,
		modelList,
		loadModelsBtn,
		saveConfigBtn,
		configStatus,
	};
}

const activeObservers: MutationObserver[] = [];
const NativeMutationObserver = globalThis.MutationObserver;
if (typeof NativeMutationObserver === 'function') {
	class TrackedMutationObserver extends NativeMutationObserver {
		constructor(callback: MutationCallback) {
			super(callback);
			activeObservers.push(this);
		}
	}
	globalThis.MutationObserver = TrackedMutationObserver;
}

afterEach(() => {
	while (activeObservers.length > 0) {
		activeObservers.pop()!.disconnect();
	}
	vi.unstubAllGlobals();
	document.body.innerHTML = '';
});

describe('Options page Load models button lifecycle', () => {
	it('re-enables Load models when a trailing-slash baseUrl is normalized during an in-flight request (resolve and reject)', async () => {
		let resolveFetch!: (res: Response) => void;
		let rejectFetch!: (err: Error) => void;
		let callIndex = 0;

		const ui = await mountOptionsPage({
			initialConfig: {
				provider: 'openai',
				model: 'gpt-4o',
				apiKey: '',
			},
			onModelsFetch: () => {
				callIndex++;
				if (callIndex === 1) {
					return new Promise<Response>((resolve) => {
						resolveFetch = resolve;
					});
				}
				return new Promise<Response>((_resolve, reject) => {
					rejectFetch = reject;
				});
			},
		});

		// Open settings while apiKey is empty (so toggle does not kick off an extra silent load),
		// then enter a key and trailing-slash baseUrl and trigger Load models.
		ui.details.open = true;
		await new Promise((r) => setTimeout(r, 0));

		ui.keyInput.value = 'sk-test';
		ui.baseUrlInput.value = 'http://127.0.0.1:4555/';
		ui.baseUrlInput.dispatchEvent(new Event('input'));

		// Case 1: in-flight loadModels resolves after Save normalizes trailing-slash baseUrl (with empty key so settings stay open).
		ui.loadModelsBtn.click();
		expect(ui.loadModelsBtn.disabled).toBe(true);
		expect(callIndex).toBe(1);

		ui.keyInput.value = '';
		ui.saveConfigBtn.click();
		await vi.waitFor(() => {
			expect(ui.baseUrlInput.value).toBe('http://127.0.0.1:4555');
			expect(ui.configStatus.textContent).toBe('Saved (no API key set).');
		});
		expect(ui.details.open).toBe(true);
		expect(ui.loadModelsBtn.disabled).toBe(true);

		resolveFetch(
			new Response(JSON.stringify({ data: [{ id: 'stale-model' }] }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			}),
		);
		await vi.waitFor(() => {
			expect(ui.loadModelsBtn.disabled).toBe(false);
		});
		// Stale response protection remains intact: status and datalist were NOT overwritten by the pre-normalization request.
		expect(ui.configStatus.textContent).toBe('Saved (no API key set).');
		expect(ui.modelList.children.length).toBe(0);

		// Case 2: same flow when the in-flight loadModels rejects.
		ui.keyInput.value = 'sk-test-2';
		ui.baseUrlInput.value = 'http://127.0.0.1:4555/';
		ui.baseUrlInput.dispatchEvent(new Event('input'));
		ui.loadModelsBtn.click();
		expect(ui.loadModelsBtn.disabled).toBe(true);
		expect(callIndex).toBe(2);

		ui.keyInput.value = '';
		ui.saveConfigBtn.click();
		await vi.waitFor(() => {
			expect(ui.baseUrlInput.value).toBe('http://127.0.0.1:4555');
			expect(ui.configStatus.textContent).toBe('Saved (no API key set).');
		});

		rejectFetch(new Error('network down'));
		await vi.waitFor(() => {
			expect(ui.loadModelsBtn.disabled).toBe(false);
		});
		expect(ui.configStatus.textContent).toBe('Saved (no API key set).');
	});

	it('does not let an older superseded loadModels request re-enable the button while a newer request is still in flight', async () => {
		const resolvers: Array<(res: Response) => void> = [];
		const ui = await mountOptionsPage({
			initialConfig: {
				provider: 'openai',
				model: 'gpt-4o',
				apiKey: '',
			},
			onModelsFetch: () =>
				new Promise<Response>((resolve) => {
					resolvers.push(resolve);
				}),
		});

		ui.details.open = true;
		await new Promise((r) => setTimeout(r, 0));

		ui.keyInput.value = 'sk-test';
		ui.baseUrlInput.value = 'http://127.0.0.1:4555';
		ui.baseUrlInput.dispatchEvent(new Event('input'));

		// Start request #1.
		ui.loadModelsBtn.click();
		expect(ui.loadModelsBtn.disabled).toBe(true);
		expect(resolvers).toHaveLength(1);

		// User edits baseUrl (invalidates token #1 and re-enables button), then starts request #2.
		ui.baseUrlInput.value = 'http://127.0.0.1:4666';
		ui.baseUrlInput.dispatchEvent(new Event('input'));
		expect(ui.loadModelsBtn.disabled).toBe(false);

		ui.loadModelsBtn.click();
		expect(ui.loadModelsBtn.disabled).toBe(true);
		expect(resolvers).toHaveLength(2);

		// Settling request #1 MUST NOT re-enable the button or populate stale models while request #2 is pending.
		resolvers[0]!(
			new Response(JSON.stringify({ data: [{ id: 'old-model' }] }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			}),
		);
		await new Promise((r) => setTimeout(r, 0));
		expect(ui.loadModelsBtn.disabled).toBe(true);
		expect(ui.modelList.children.length).toBe(0);

		// Settling request #2 releases the button and populates the current models.
		resolvers[1]!(
			new Response(JSON.stringify({ data: [{ id: 'new-model' }] }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			}),
		);
		await vi.waitFor(() => {
			expect(ui.loadModelsBtn.disabled).toBe(false);
		});
		expect([...ui.modelList.querySelectorAll('option')].map((o) => o.value)).toEqual(['new-model']);
		expect(ui.configStatus.textContent).toBe('Loaded 1 models.');
	});
});

describe('Site-declared app surfaces UI and content script SPA lifecycle', () => {
	it('requests optional host permission synchronously inside the Enable surface click handler before any await', async () => {
		vi.resetModules();
		document.body.innerHTML = `
			<main>
				<p id="message" class="error" role="alert"></p>
				<div id="safe-mode"></div>
				<div id="compile-offer"></div>
				<div id="site-surfaces"></div>
				<div id="customizations"></div>
				<div id="install-bundle"></div>
				<div id="authoring"></div>
				<div id="storage-cache"></div>
				<div id="activity"></div>
			</main>
		`;

		const callOrder: string[] = [];
		let enabled = false;
		const sendMessage = vi.fn(async (msg: { type: string }) => {
			if (msg.type === 'enable-site-surface') {
				callOrder.push('send:enable-site-surface');
				enabled = true;
				return { ok: true, value: { origin: 'https://issues.example', enabled: true } };
			}
			if (msg.type === 'site-surfaces') {
				return {
					ok: true,
					value: [
						{
							origin: 'https://issues.example',
							title: 'IssueDesk',
							url: 'https://issues.example/graft/surface.json',
							integrity: 'sha384-abc',
							hash: `sha256:${'1'.repeat(64)}`,
							hostVersion: '1.0',
							enabled,
							hasHostPermission: enabled,
							loopback: false,
							slots: [{ id: 'board.sidebar', title: 'Board sidebar' }],
							capabilitiesCount: 3,
							scopesCount: 2,
							addedAt: new Date().toISOString(),
							updatedAt: new Date().toISOString(),
						},
					],
				};
			}
			if (msg.type === 'list') return { ok: true, value: [] };
			if (msg.type === 'activity') return { ok: true, value: { activity: [], runs: [], paused: false, safeMode: false, policy: { disableSiteOffers: false, safeMode: false } } };
			if (msg.type === 'build-cache-stats') return { ok: true, value: { entries: 0, bytes: 0, limit: 20, maxBytes: 1024 * 1024 } };
			if (msg.type === 'authoring-config') return { ok: true, value: { provider: 'gemini', model: 'gemini-2.5-pro', apiKey: '' } };
			return { ok: true, value: null };
		});

		const requestPerm = vi.fn((req: { origins?: string[] }) => {
			callOrder.push(`permissions.request:${req.origins?.join(',')}`);
			return Promise.resolve(true);
		});

		vi.stubGlobal('browser', {
			runtime: { sendMessage },
			permissions: { request: requestPerm },
			storage: { onChanged: { addListener: vi.fn() } },
		});

		await import('../src/extension/options.ts');

		await vi.waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>('#site-surfaces button');
			expect(btn?.textContent).toBe('Enable surface');
		});

		const enableBtn = document.querySelector<HTMLButtonElement>('#site-surfaces button')!;
		enableBtn.click();
		// Synchronous check immediately after `.click()` BEFORE microtasks flush!
		expect(callOrder[0]).toBe('permissions.request:https://issues.example/*');

		await vi.waitFor(() => {
			expect(callOrder).toEqual(['permissions.request:https://issues.example/*', 'send:enable-site-surface']);
		});
	});

	it('guards content.ts against duplicate injection and tears down / remounts views on SPA route changes', async () => {
		vi.resetModules();
		delete (globalThis as Record<string, unknown>).__graftContentActive;
		delete (globalThis as Record<string, unknown>).__graftContentRefresh;

		history.replaceState(null, '', '/about');
		document.body.innerHTML = '<main><h1>About</h1></main>';

		let onMessageListener: ((msg: unknown) => void) | undefined;
		const sendMessage = vi.fn(async (msg: { type: string; id?: string }) => {
			if (msg.type === 'mounts') {
				if (location.pathname === '/boards/core') {
					return {
						ok: true,
						value: [
							{
								id: 'app:http://localhost#triage',
								title: 'Triage',
								slot: 'board.sidebar',
								anchor: { pages: ['/boards/:board'], selectors: ['[data-testid="board-sidebar"]'], insert: 'append' },
							},
						],
					};
				}
				return { ok: true, value: [] };
			}
			if (msg.type === 'render') {
				return { ok: true, value: { view: [{ kind: 'text', text: 'Core issue' }], state: {} } };
			}
			return { ok: true, value: null };
		});

		vi.stubGlobal('browser', {
			runtime: {
				sendMessage,
				onMessage: {
					addListener: vi.fn((fn: (msg: unknown) => void) => {
						onMessageListener = fn;
					}),
				},
			},
		});

		// 1. Initial load on unslotted `/about` keeps script active (does NOT exit early).
		await import('../src/extension/content.ts');
		await vi.waitFor(() => {
			expect(sendMessage).toHaveBeenCalledWith({ type: 'mounts' });
		});
		expect(document.querySelectorAll('graft-customization')).toHaveLength(0);

		// 2. Client-side pushState to `/boards/core` + DOM mutation mounts exactly ONE view.
		history.pushState(null, '', '/boards/core');
		document.body.innerHTML = '<main><aside data-testid="board-sidebar"></aside></main>';
		await vi.waitFor(() => {
			expect(document.querySelectorAll('graft-customization')).toHaveLength(1);
		});

		// 3. Re-invoking refresh (duplicate injection path) does NOT duplicate the mounted view.
		(globalThis as unknown as { __graftContentRefresh?: () => void }).__graftContentRefresh?.();
		await new Promise((r) => setTimeout(r, 20));
		expect(document.querySelectorAll('graft-customization')).toHaveLength(1);

		// 4. Route change message back to `/about` tears down the connected shadow host cleanly.
		expect(onMessageListener).toBeTypeOf('function');
		const connectedHost = document.querySelector('graft-customization');
		expect(connectedHost?.isConnected).toBe(true);
		history.pushState(null, '', '/about');
		onMessageListener!({ type: 'graft-route-change', url: location.href });
		await vi.waitFor(() => {
			expect(document.querySelectorAll('graft-customization')).toHaveLength(0);
			expect(connectedHost?.isConnected).toBe(false);
		});
	});

	it('refreshes the connected content.ts view when buildHash changes while preserving unchanged duplicate injections (Finding 10)', async () => {
		vi.resetModules();
		delete (globalThis as Record<string, unknown>).__graftContentActive;
		delete (globalThis as Record<string, unknown>).__graftContentRefresh;

		history.replaceState(null, '', '/boards/core');
		document.body.innerHTML = '<main><aside data-testid="board-sidebar"></aside></main>';

		let activeBuildHash = 'sha256:build-v1';
		let activeLabel = 'Rendered v1';
		let renderCount = 0;
		let onMessageListener: ((msg: unknown) => void) | undefined;

		const sendMessage = vi.fn(async (msg: { type: string }) => {
			if (msg.type === 'mounts') {
				return {
					ok: true,
					value: [
						{
							id: 'app:http://localhost#triage',
							title: 'Triage',
							slot: 'board.sidebar',
							buildHash: activeBuildHash,
							anchor: { pages: ['/boards/:board'], selectors: ['[data-testid="board-sidebar"]'], insert: 'append' },
						},
					],
				};
			}
			if (msg.type === 'render') {
				renderCount++;
				return { ok: true, value: { view: [{ type: 'text', variant: 'body', text: activeLabel }], state: {} } };
			}
			return { ok: true, value: null };
		});

		vi.stubGlobal('browser', {
			runtime: {
				sendMessage,
				onMessage: {
					addListener: vi.fn((fn: (msg: unknown) => void) => {
						onMessageListener = fn;
					}),
				},
			},
		});

		await import('../src/extension/content.ts');
		await vi.waitFor(() => {
			const host = document.querySelector('graft-customization');
			expect(host?.shadowRoot?.textContent).toContain('Rendered v1');
		});
		const firstHost = document.querySelector('graft-customization');
		expect(renderCount).toBe(1);

		// Duplicate injection with identical buildHash preserves the existing view without re-rendering.
		(globalThis as unknown as { __graftContentRefresh?: () => void }).__graftContentRefresh?.();
		await new Promise((r) => setTimeout(r, 25));
		expect(document.querySelector('graft-customization')).toBe(firstHost);
		expect(renderCount).toBe(1);

		// Upgrade changes ONLY buildHash (every other MountInfo field stays identical) -> view refreshes to v2!
		activeBuildHash = 'sha256:build-v2';
		activeLabel = 'Rendered v2';
		onMessageListener!({ type: 'graft-mounts-changed' });
		await vi.waitFor(() => {
			const host = document.querySelector('graft-customization');
			expect(host).not.toBe(firstHost);
			expect(host?.shadowRoot?.textContent).toContain('Rendered v2');
		});
		expect(renderCount).toBe(2);

		// Rollback changes buildHash back to v1 -> view refreshes back to v1!
		activeBuildHash = 'sha256:build-v1';
		activeLabel = 'Rendered v1';
		onMessageListener!({ type: 'graft-mounts-changed' });
		await vi.waitFor(() => {
			const host = document.querySelector('graft-customization');
			expect(host?.shadowRoot?.textContent).toContain('Rendered v1');
		});
		expect(renderCount).toBe(3);
	});

	it('invalidates drift-report state when an anchor is replaced or a mount is removed, while suppressing duplicate reports for the same anchor (Finding 11)', async () => {
		vi.useFakeTimers();
		try {
			vi.resetModules();
			delete (globalThis as Record<string, unknown>).__graftContentActive;
			delete (globalThis as Record<string, unknown>).__graftContentRefresh;

			history.replaceState(null, '', '/boards/core');
			// Landmark matches (`complementary` named `Board sidebar`) while selector misses -> triggers `moved` report!
			document.body.innerHTML = '<main><aside aria-label="Board sidebar"></aside></main>';

			let currentMounts: Array<Record<string, unknown>> = [
				{
					id: 'app:http://localhost#triage',
					title: 'Triage',
					slot: 'board.sidebar',
					buildHash: 'sha256:v1',
					anchor: {
						pages: ['/boards/:board'],
						selectors: ['[data-testid="missing-v1"]'],
						landmark: { role: 'complementary', name: 'Board sidebar' },
						insert: 'append',
					},
				},
			];
			const anchorReports: Array<{ slot: string; status: string }> = [];
			let onMessageListener: ((msg: unknown) => void) | undefined;

			const sendMessage = vi.fn(async (msg: { type: string; slot?: string; status?: string }) => {
				if (msg.type === 'mounts') {
					return { ok: true, value: currentMounts };
				}
				if (msg.type === 'render') {
					return { ok: true, value: { view: [{ type: 'text', variant: 'body', text: 'OK' }], state: {} } };
				}
				if (msg.type === 'anchor') {
					anchorReports.push({ slot: msg.slot!, status: msg.status! });
					return { ok: true, value: null };
				}
				return { ok: true, value: null };
			});

			vi.stubGlobal('browser', {
				runtime: {
					sendMessage,
					onMessage: {
						addListener: vi.fn((fn: (msg: unknown) => void) => {
							onMessageListener = fn;
						}),
					},
				},
			});

			await import('../src/extension/content.ts');
			await vi.advanceTimersByTimeAsync(50);
			expect(anchorReports).toEqual([{ slot: 'board.sidebar', status: 'moved' }]);

			// Repeated refresh with the same anchor suppresses duplicate `moved` reports.
			onMessageListener!({ type: 'graft-mounts-changed' });
			await vi.advanceTimersByTimeAsync(50);
			expect(anchorReports).toHaveLength(1);

			// Replace anchor with a missing selector and no matching landmark -> must emit `broken` after timeout!
			currentMounts = [
				{
					id: 'app:http://localhost#triage',
					title: 'Triage',
					slot: 'board.sidebar',
					buildHash: 'sha256:v2',
					anchor: {
						pages: ['/boards/:board'],
						selectors: ['[data-testid="never-appears"]'],
						insert: 'append',
					},
				},
			];
			onMessageListener!({ type: 'graft-mounts-changed' });
			await vi.advanceTimersByTimeAsync(6_500);
			expect(anchorReports).toEqual([
				{ slot: 'board.sidebar', status: 'moved' },
				{ slot: 'board.sidebar', status: 'broken' },
			]);

			// Removing the mount clears obsolete reporting state so re-adding the same missing anchor later reports again.
			currentMounts = [];
			onMessageListener!({ type: 'graft-mounts-changed' });
			await vi.advanceTimersByTimeAsync(50);

			currentMounts = [
				{
					id: 'app:http://localhost#triage',
					title: 'Triage',
					slot: 'board.sidebar',
					buildHash: 'sha256:v2',
					anchor: {
						pages: ['/boards/:board'],
						selectors: ['[data-testid="never-appears"]'],
						insert: 'append',
					},
				},
			];
			onMessageListener!({ type: 'graft-mounts-changed' });
			await vi.advanceTimersByTimeAsync(6_500);
			expect(anchorReports).toEqual([
				{ slot: 'board.sidebar', status: 'moved' },
				{ slot: 'board.sidebar', status: 'broken' },
				{ slot: 'board.sidebar', status: 'broken' },
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('regenerates browser specs against multi-hop renamed mount slots and feeds build-bound violations back to the model (Findings 1 & 2)', async () => {
		const rawTarget = appSurface({
			id: 'issuedesk',
			title: 'IssueDesk',
			origins: ['https://issues.example/*'],
			roles: ['maintainer'],
			viewer: { binding: { method: 'GET', path: '/api/me' }, role: '/role' },
			slots: {
				'new.panel': {
					kind: 'extension',
					title: 'New panel',
					provides: { type: 'object', properties: { board: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } },
					at: { pages: ['/boards/:board'], selectors: ['[data-testid="new-panel"]'], insert: 'append' },
				},
			},
			capabilities: {
				'issues.list': {
					kind: 'read',
					input: { type: 'object', properties: { board: { type: 'string' } }, additionalProperties: false },
					output: {
						type: 'object',
						properties: { issues: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } }, required: ['id', 'title'] } } },
						required: ['issues'],
					},
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/issues', query: ['board'] },
				},
			},
			scopes: {
				'issues:read': { title: 'Read issues', host: ['maintainer'] },
			},
		});
		const renamedSurface: Surface = {
			...rawTarget,
			hostVersion: '2.0',
			migrations: [
				{ op: 'rename', kind: 'slot', from: 'old.panel', to: 'mid.panel' },
				{ op: 'rename', kind: 'slot', from: 'mid.panel', to: 'new.panel' },
			],
		};
		renamedSurface.hash = await hashSurface(renamedSurface);

		const oldSpecSource = `---
graft: 1
id: triage-regen
host: browser
mount:
  slot: old.panel
  title: Triage
permissions:
  - issues:read
audience:
  - maintainer
---

# Triage

Lists issues.

## Acceptance criteria

- Shows open issues {#list}
`;
		const originalSpecHash = await hashSpec(oldSpecSource);
		const frozenChecks: Check[] = [
			{
				criterion: 'list',
				fixtures: {
					users: [{ as: 'alice', role: 'maintainer' }],
					slots: { 'old.panel': [{ board: { id: 'core' } }] },
					issues: [{ id: 'i1', title: 'Renamed slot bug' }],
				},
				view_as: 'alice',
				expect: [{ rows: ['Renamed slot bug'] }],
			},
		];

		// Attempt 1 deliberately violates MAX_SITE_DATA_SOURCES (21 data sources); attempt 2 corrects it.
		const promptsSeen: string[] = [];
		let uiAttempt = 0;
		const model: ModelClient = {
			generate: vi.fn(async (req) => {
				promptsSeen.push(req.prompt);
				uiAttempt++;
				const dataSources =
					uiAttempt === 1
						? Array.from({ length: 21 }, (_, idx) => ({
								name: `src_${idx}`,
								call: 'issues.list',
								input_json: JSON.stringify({ board: { $slot: 'board.id' } }),
							}))
						: [{ name: 'open', call: 'issues.list', input_json: JSON.stringify({ board: { $slot: 'board.id' } }) }];
				const rowsPath = uiAttempt === 1 ? '/src_0/issues' : '/open/issues';
				return {
					model: 'mock-model',
					output: {
						components: [
							{ id: 'root', component: 'Column', props_json: JSON.stringify({ children: ['tbl'] }) },
							{
								id: 'tbl',
								component: 'Table',
								props_json: JSON.stringify({
									rows: { '@path': rowsPath },
									empty: 'None',
									fields: [{ id: 'title', label: 'Issue', primary: true }],
								}),
							},
						],
						data: dataSources,
						events: [],
					},
				};
			}),
		};

		const result = await compileAndVerifyBrowserSpec({
			source: oldSpecSource,
			surface: renamedSurface,
			model,
			untrusted: true,
			checks: frozenChecks,
		});

		expect(result.ok).toBe(true);
		expect(uiAttempt).toBe(2);
		// Attempt 2 received the build-bounds violation from Attempt 1 as compiler feedback!
		expect(promptsSeen[1]).toContain('data sources');
		expect(result.bundle?.spec.hash).toBe(originalSpecHash);
		expect(result.bundle?.spec.source).toBe(oldSpecSource);
		expect(result.bundle?.spec.manifest.mount.slot).toBe('old.panel');
		expect(result.bundle?.builds[0]?.build.mount.slot).toBe('new.panel');
		expect(result.bundle?.builds[0]?.build.checks).toEqual(frozenChecks);

		// A spec naming an unmigrated unknown slot still fails before calling the model.
		const badModel: ModelClient = { generate: vi.fn() };
		const unmigrated = await compileAndVerifyBrowserSpec({
			source: oldSpecSource.replace('old.panel', 'totally.unknown'),
			surface: renamedSurface,
			model: badModel,
			untrusted: true,
			checks: frozenChecks,
		});
		expect(unmigrated.ok).toBe(false);
		expect(badModel.generate).not.toHaveBeenCalled();
	});
});

describe('Options page staged slot-change review', () => {
	it('displays staged page-bridge namespace and methods before approval and requests host permission for the staged slot', async () => {
		vi.resetModules();
		setupOptionsDom();

		const listedItem: Listed = {
			id: 'site:https://notes.example#open-pages',
			specHash: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
			buildHash: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
			title: 'Open pages',
			from: 'site:https://notes.example',
			namespace: 'site',
			host: 'chrome',
			origin: 'https://notes.example',
			buildSource: 'bundle',
			slot: 'Side panel',
			slotId: 'side-panel',
			permissions: [{ scope: 'tabs:read', title: 'Read tabs' }],
			criteria: [{ text: 'Lists open pages', checks: ['Shows open tabs'] }],
			approved: true,
			triggers: [],
			staged: {
				title: 'FocusNote bridge',
				specHash: 'sha256:3333333333333333333333333333333333333333333333333333333333333333',
				buildHash: 'sha256:4444444444444444444444444444444444444444444444444444444444444444',
				buildSource: 'bundle',
				reason: 'offer-update',
				stagedAt: '2026-12-28T00:00:00.000Z',
				slot: 'Page bridge',
				slotId: 'page-bridge',
				bridgeNamespace: 'upgradedBridge',
				bridgeMethods: [{ name: 'presence', description: 'Quantized tab presence.' }],
				needsHostPermission: true,
				permissions: [{ scope: 'tabs:read', title: 'Read tabs' }],
				criteria: [{ text: 'Exposes presence', checks: ['Returns quantized count'] }],
			},
		};

		const permissionRequests: Array<Record<string, unknown>> = [];
		const sentMessages: OptionsMessage[] = [];
		const sendMessage = vi.fn(async (msg: OptionsMessage) => {
			sentMessages.push(msg);
			switch (msg.type) {
				case 'list':
					return { ok: true, value: [listedItem] };
				case 'site-surfaces':
					return { ok: true, value: [] };
				case 'activity':
					return {
						ok: true,
						value: {
							activity: [],
							runs: [],
							paused: false,
							safeMode: false,
							policy: { disableSiteOffers: false, safeMode: false },
						},
					};
				case 'build-cache-stats':
					return { ok: true, value: { entries: 0, bytes: 0, limit: 20, maxBytes: 1024 * 1024 } };
				case 'authoring-config':
					return { ok: true, value: { provider: 'openai', model: 'gpt-4o', apiKey: '' } };
				case 'approve-staged':
					return { ok: true, value: null };
				default:
					return { ok: false, error: `Unhandled ${(msg as { type: string }).type}` };
			}
		});

		vi.stubGlobal('browser', {
			runtime: { sendMessage },
			storage: { onChanged: { addListener: vi.fn() } },
			permissions: {
				request: vi.fn(async (req: Record<string, unknown>) => {
					permissionRequests.push(req);
					return true;
				}),
			},
		});

		await import('../src/extension/options.ts');

		let stagedBox: HTMLElement | null = null;
		await vi.waitFor(() => {
			stagedBox = document.querySelector<HTMLElement>('.staged-update');
			expect(stagedBox).not.toBeNull();
		});
		const stagedText = stagedBox!.textContent ?? '';
		expect(stagedText).toContain('Access change: moves from Side panel to Page bridge');
		expect(stagedText).toContain('navigator.graft (upgradedBridge)');
		expect(stagedText).toContain('presence: Quantized tab presence.');

		const approveBtn = [...stagedBox!.querySelectorAll<HTMLButtonElement>('button')].find(
			(b) => b.textContent === 'Approve update',
		);
		expect(approveBtn).toBeDefined();
		approveBtn!.click();

		await vi.waitFor(() => {
			expect(sentMessages.some((m) => m.type === 'approve-staged')).toBe(true);
		});
		expect(permissionRequests).toEqual([{ origins: ['https://notes.example/*'] }]);
	});

	it('preserves the page-bridge label on rebuild and upgrade compilation confirmation cards', async () => {
		vi.resetModules();
		setupOptionsDom();

		const bridgeItem: Listed = {
			id: 'site:https://notes.example#focusnote',
			specHash: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
			buildHash: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
			title: 'FocusNote bridge',
			from: 'site:https://notes.example',
			namespace: 'site',
			host: 'chrome',
			origin: 'https://notes.example',
			buildSource: 'bundle',
			slot: 'Page bridge',
			slotId: 'page-bridge',
			permissions: [{ scope: 'tabs:read', title: 'Read tabs' }],
			criteria: [{ text: 'Exposes presence', checks: ['Returns quantized count'] }],
			approved: true,
			triggers: [],
			upgrade: {
				reason: 'surface-changed',
				summary: 'Surface changed; recompile required.',
				changes: ['Updated capability schema'],
				canAutoReverify: false,
			},
		};

		const sourceReply = {
			id: bridgeItem.id,
			title: bridgeItem.title,
			source: '---\ngraft: 1\nid: focusnote\nhost: chrome\n---\n# FocusNote\n',
			specHash: bridgeItem.specHash,
			buildHash: bridgeItem.buildHash,
			origin: 'https://notes.example',
			host: 'chrome' as const,
			buildSource: 'bundle' as const,
			permissions: bridgeItem.permissions,
			criteria: [{ id: 'c1', text: 'Exposes presence' }],
			checks: [],
			previousBuild: {
				graft: 1,
				spec: { id: 'focusnote', hash: bridgeItem.specHash },
				surface: { host: 'chrome', hostVersion: '1', hash: 'sha256:0000' },
				mount: { slot: 'page-bridge', title: 'FocusNote bridge', namespace: 'focusNote' },
				ui: {},
				events: {},
				data: {},
				checks: [],
				refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
				provenance: { compiler: 'test' },
			},
		};

		const sendMessage = vi.fn(async (msg: OptionsMessage) => {
			switch (msg.type) {
				case 'list':
					return { ok: true, value: [bridgeItem] };
				case 'site-surfaces':
					return { ok: true, value: [] };
				case 'activity':
					return {
						ok: true,
						value: {
							activity: [],
							runs: [],
							paused: false,
							safeMode: false,
							policy: { disableSiteOffers: false, safeMode: false },
						},
					};
				case 'build-cache-stats':
					return { ok: true, value: { entries: 0, bytes: 0, limit: 20, maxBytes: 1024 * 1024 } };
				case 'authoring-config':
					return { ok: true, value: { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-test' } };
				case 'get-customization-source':
					return { ok: true, value: sourceReply };
				default:
					return { ok: false, error: `Unhandled ${(msg as { type: string }).type}` };
			}
		});

		vi.stubGlobal('browser', {
			runtime: { sendMessage },
			storage: { onChanged: { addListener: vi.fn() } },
			permissions: { request: vi.fn(async () => true) },
		});

		await import('../src/extension/options.ts');

		let rebuildBtn: HTMLButtonElement | undefined;
		await vi.waitFor(() => {
			rebuildBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
				(b) => b.textContent === 'Rebuild checks and UI locally',
			);
			expect(rebuildBtn).toBeDefined();
		});
		rebuildBtn!.click();

		await vi.waitFor(() => {
			const card = document.querySelector<HTMLElement>('.compile-offer-card[data-mode="rebuild"]');
			expect(card).not.toBeNull();
			expect(card!.textContent).toContain('Page bridge · callable by this site');
			expect(card!.textContent).not.toContain('Side panel · limited to this site');
		});

		const upgradeBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
			(b) => b.textContent === 'Upgrade & recompile',
		);
		expect(upgradeBtn).toBeDefined();
		upgradeBtn!.click();

		await vi.waitFor(() => {
			const card = document.querySelector<HTMLElement>('.compile-offer-card[data-mode="upgrade"]');
			expect(card).not.toBeNull();
			expect(card!.textContent).toContain('Page bridge · callable by this site');
			expect(card!.textContent).not.toContain('Side panel · limited to this site');
		});
	});

	it('F5: failed save or clear before initial authoring-config resolves does not block hydrating persisted config', async () => {
		const runCase = async (buttonLabel: 'Save provider' | 'Clear key') => {
			vi.resetModules();
			setupOptionsDom();
			let resolveConfig!: (value: { ok: true; value: AuthoringConfig }) => void;
			const configPromise = new Promise<{ ok: true; value: AuthoringConfig }>((r) => {
				resolveConfig = r;
			});
			const sendMessage = vi.fn(async (msg: OptionsMessage) => {
				switch (msg.type) {
					case 'list':
						return { ok: true, value: [] };
					case 'activity':
						return {
							ok: true,
							value: {
								activity: [],
								runs: [],
								paused: false,
								safeMode: false,
								policy: { disableSiteOffers: false, safeMode: false },
							},
						};
					case 'build-cache-stats':
						return { ok: true, value: { count: 0, bytes: 0, limit: 20, maxBytes: 1024 * 1024 } };
					case 'authoring-config':
						return configPromise;
					case 'save-authoring-config':
						return { ok: false, error: 'Simulated save failure' };
					default:
						return { ok: false, error: `Unhandled ${(msg as { type: string }).type}` };
				}
			});
			vi.stubGlobal('browser', {
				runtime: { sendMessage },
				storage: { onChanged: { addListener: vi.fn() } },
			});
			await import('../src/extension/options.ts');
			const details = document.querySelector<HTMLDetailsElement>('#authoring details')!;
			const btn = [...details.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === buttonLabel)!;
			const configStatus = details.querySelector<HTMLSpanElement>('.row > span.muted')!;
			btn.click();
			await vi.waitFor(() => {
				expect(configStatus.textContent).toBe('Simulated save failure');
			});
			resolveConfig({
				ok: true,
				value: { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-saved-123', baseUrl: 'https://api.example/v1' },
			});
			const providerSelect = document.getElementById('authoring-provider') as HTMLSelectElement;
			const keyInput = document.getElementById('authoring-key') as HTMLInputElement;
			const baseUrlInput = document.getElementById('authoring-base-url') as HTMLInputElement;
			await vi.waitFor(() => {
				expect(providerSelect.value).toBe('openai');
				expect(keyInput.value).toBe('sk-saved-123');
				expect(baseUrlInput.value).toBe('https://api.example/v1');
			});
		};
		await runCase('Save provider');
		await runCase('Clear key');
	});

	it('CR-T2: Clear key preserves a replacement API key typed while awaiting save-authoring-config', async () => {
		vi.resetModules();
		setupOptionsDom();
		let resolveClear!: (value: { ok: true; value: AuthoringConfig }) => void;
		const clearPromise = new Promise<{ ok: true; value: AuthoringConfig }>((r) => {
			resolveClear = r;
		});
		let resolveSecondClear!: (value: { ok: true; value: AuthoringConfig }) => void;
		const secondClearPromise = new Promise<{ ok: true; value: AuthoringConfig }>((r) => {
			resolveSecondClear = r;
		});
		let clearCount = 0;
		const sendMessage = vi.fn(async (msg: OptionsMessage) => {
			switch (msg.type) {
				case 'list':
					return { ok: true, value: [] };
				case 'activity':
					return {
						ok: true,
						value: {
							activity: [],
							runs: [],
							paused: false,
							safeMode: false,
							policy: { disableSiteOffers: false, safeMode: false },
						},
					};
				case 'build-cache-stats':
					return { ok: true, value: { count: 0, bytes: 0, limit: 20, maxBytes: 1024 * 1024 } };
				case 'authoring-config':
					return { ok: true, value: { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-old' } };
				case 'save-authoring-config':
					clearCount++;
					return clearCount === 1 ? clearPromise : secondClearPromise;
				default:
					return { ok: false, error: `Unhandled ${(msg as { type: string }).type}` };
			}
		});
		vi.stubGlobal('browser', {
			runtime: { sendMessage },
			storage: { onChanged: { addListener: vi.fn() } },
		});
		await import('../src/extension/options.ts');
		const details = document.querySelector<HTMLDetailsElement>('#authoring details')!;
		const clearBtn = [...details.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Clear key')!;
		const keyInput = document.getElementById('authoring-key') as HTMLInputElement;
		const configStatus = details.querySelector<HTMLSpanElement>('.row > span.muted')!;
		await vi.waitFor(() => {
			expect(keyInput.value).toBe('sk-old');
		});

		// Click Clear key, then enter a replacement key before save resolves.
		clearBtn.click();
		keyInput.value = 'sk-replacement';
		keyInput.dispatchEvent(new Event('input', { bubbles: true }));
		resolveClear({ ok: true, value: { provider: 'openai', model: 'gpt-4o', apiKey: '' } });
		await vi.waitFor(() => {
			expect(configStatus.textContent).toBe('API key cleared.');
		});
		expect(keyInput.value).toBe('sk-replacement');

		// Clicking Clear key without subsequent edits clears the input once save resolves.
		clearBtn.click();
		resolveSecondClear({ ok: true, value: { provider: 'openai', model: 'gpt-4o', apiKey: '' } });
		await vi.waitFor(() => {
			expect(keyInput.value).toBe('');
		});
	});
});

describe('Options page Health panel, drift watcher, and WebMCP graft_read_health (F10)', () => {
	it('renders Health summary and plain-English report via textContent, refreshes on drift changes, and wires WebMCP graft_read_health', async () => {
		vi.resetModules();
		document.body.innerHTML = `
			<main>
				<p id="message" class="error" role="alert"></p>
				<div id="safe-mode"></div>
				<div id="compile-offer"></div>
				<div id="customizations"></div>
				<div id="install-bundle"></div>
				<div id="authoring"></div>
				<div id="storage-cache"></div>
				<div id="health"></div>
				<div id="activity"></div>
			</main>
		`;

		let healthCalls = 0;
		let currentHealth: HealthReport = {
			graft: 1,
			host: 'chrome-extension',
			hostVersion: '0.2.0',
			generatedAt: '2026-12-30T12:00:00.000Z',
			surfaceHash: 'sha256:abc',
			safeMode: false,
			triggersPaused: false,
			refusalsByCode: { graft_not_granted: 2 },
			driftEvents: [],
			customizations: [
				{
					id: 'demo',
					title: '<img src=x onerror=alert(1)>',
					status: 'active',
					serving: true,
					notServedReason: null,
					refusalsByCode: { graft_not_granted: 2 },
				},
			],
		};

		const onChangedListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
		const registeredTools = new Map<string, { name: string; execute(input: Record<string, unknown>): Promise<unknown> }>();
		(document as unknown as { modelContext?: unknown }).modelContext = {
			registerTool(tool: { name: string; execute(input: Record<string, unknown>): Promise<unknown> }) {
				registeredTools.set(tool.name, tool);
			},
		};

		const sendMessage = vi.fn(async (msg: OptionsMessage) => {
			switch (msg.type) {
				case 'list':
					return { ok: true, value: [] };
				case 'activity':
					return {
						ok: true,
						value: {
							activity: [],
							runs: [],
							paused: false,
							safeMode: false,
							policy: { disableSiteOffers: false, safeMode: false },
						},
					};
				case 'build-cache-stats':
					return { ok: true, value: { entries: 0, bytes: 0, limit: 20, maxBytes: 1024 * 1024 } };
				case 'authoring-config':
					return { ok: true, value: { provider: 'gemini', model: 'gemini-2.5-pro', apiKey: '' } };
				case 'health':
					healthCalls++;
					return { ok: true, value: currentHealth };
				default:
					return { ok: false, error: `Unhandled ${(msg as { type: string }).type}` };
			}
		});

		vi.stubGlobal('browser', {
			runtime: { sendMessage },
			storage: {
				onChanged: {
					addListener: vi.fn((fn: (changes: Record<string, unknown>, area: string) => void) => {
						onChangedListeners.push(fn);
					}),
				},
			},
		});

		try {
			await import('../src/extension/options.ts');

			const healthEl = document.getElementById('health')!;
			await vi.waitFor(() => {
				expect(healthEl.textContent).toContain('1 of 1 serving');
				expect(healthEl.textContent).toContain('2 refusals');
				expect(healthEl.textContent).toContain('0 drift events');
			});

			// Safe DOM rendering: raw HTML inside report fields is rendered as text, never parsed into DOM nodes.
			expect(healthEl.querySelector('img')).toBeNull();
			expect(healthEl.querySelector('pre')?.textContent).toContain('<img src=x onerror=alert(1)>');

			// WebMCP graft_read_health is registered and wired to { type: 'health' }.
			const healthTool = registeredTools.get('graft_read_health');
			expect(healthTool).toBeDefined();
			const toolReply = (await healthTool!.execute({ format: 'text' })) as { report: HealthReport; text: string };
			expect(toolReply.report.host).toBe('chrome-extension');
			expect(toolReply.text).toContain('Graft health on chrome-extension 0.2.0');

			// storage.onChanged for 'drift' triggers a redraw that fetches updated health.
			const callsBeforeDrift = healthCalls;
			currentHealth = {
				...currentHealth,
				driftEvents: [
					{
						at: '2026-12-30T12:01:00.000Z',
						kind: 'slot',
						symbol: 'side-panel',
						location: 'https://app.example/tasks',
						details: ['Anchor moved'],
					},
				],
			};
			for (const listener of onChangedListeners) {
				listener({ drift: { newValue: currentHealth.driftEvents } }, 'local');
			}
			await vi.waitFor(() => {
				expect(healthCalls).toBeGreaterThan(callsBeforeDrift);
				expect(healthEl.textContent).toContain('1 drift event');
				expect(healthEl.querySelector('pre')?.textContent).toContain('https://app.example/tasks');
			});
		} finally {
			delete (document as unknown as { modelContext?: unknown }).modelContext;
		}
	});
});
