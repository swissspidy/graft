// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeProviderBaseUrl } from '../src/extension/authoring.ts';
import type { AuthoringConfig, OptionsMessage } from '../src/extension/messages.ts';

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

afterEach(() => {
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
