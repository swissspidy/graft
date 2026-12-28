import {
	compileSpec,
	createBundle,
	hashSpec,
	validateSpec,
	type Build,
	type Check,
	type CompileEvent,
	type CustomizationBundle,
	type ModelClient,
	type Spec,
	type Surface,
	type Verification,
} from '@swissspidy/graft-core';
import { browserA2UIFormat, chromeA2UIFormat } from '../host/a2ui.ts';
import { verifyInContractSandbox } from '../host/contract-sandbox.ts';
import { chromeHostGuide, contractHostGuide } from '../host/guide.ts';
import { checkSiteBuildBounds, hasUrlCredentials, isTrustworthyOrigin, siteCompilerNotes } from '../host/offers.ts';
import { verifyInChrome } from '../node/chrome-sandbox.ts';
import type { AuthoringConfig, AuthoringProvider } from './messages.ts';

/**
 * In-extension authoring for `host: chrome`:
 * - Creates a browser-safe `ModelClient` using `fetch` (Gemini, Anthropic, or OpenAI).
 * - Drafts a Markdown spec from a plain-English description using the Chrome surface.
 * - Compiles and verifies a spec in-browser using the in-memory Chrome sandbox,
 *   returning a verified `CustomizationBundle` ready to install (unapproved).
 */

export const DEFAULT_MODELS: Record<AuthoringProvider, string> = {
	gemini: 'gemini-2.5-pro',
	anthropic: 'claude-sonnet-4-6',
	openai: 'gpt-4o',
};

/** Default per-request timeout in milliseconds (5 minutes). */
export const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;

const PROVIDER_LABELS: Record<AuthoringProvider, string> = {
	gemini: 'Gemini',
	anthropic: 'Anthropic',
	openai: 'OpenAI',
};

export interface ProviderModelOption {
	id: string;
	name: string;
}

function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal | undefined {
	const timeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
	if (externalSignal && timeout) {
		if (typeof AbortSignal.any === 'function') {
			return AbortSignal.any([externalSignal, timeout]);
		}
		return externalSignal;
	}
	return externalSignal ?? timeout;
}

/** Validates an optional provider API base URL (https or loopback http, no credentials, query, or fragment). */
export function normalizeProviderBaseUrl(raw: string | undefined): string | undefined {
	if (typeof raw !== 'string') {
		return undefined;
	}
	const trimmed = raw.trim();
	if (!trimmed) {
		return undefined;
	}
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
		throw new Error('Provider base URL must be a valid https:// or loopback http:// URL.');
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error('Provider base URL must be a valid https:// or loopback http:// URL.');
	}
	if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !isTrustworthyOrigin(parsed.origin) || hasUrlCredentials(trimmed)) {
		throw new Error('Provider base URL must use https:// or a loopback http:// origin without credentials.');
	}
	if (parsed.search !== '' || parsed.hash !== '' || trimmed.includes('?') || trimmed.includes('#')) {
		throw new Error('Provider base URL must not include a query string or fragment.');
	}
	return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

function resolveProviderEndpoint(provider: AuthoringProvider, baseUrl?: string): string {
	const base = normalizeProviderBaseUrl(baseUrl);
	if (provider === 'anthropic') {
		if (!base) {
			return 'https://api.anthropic.com/v1/messages';
		}
		if (base.endsWith('/v1/messages')) {
			return base;
		}
		return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
	}
	if (provider === 'openai') {
		if (!base) {
			return 'https://api.openai.com/v1/chat/completions';
		}
		if (base.endsWith('/chat/completions')) {
			return base;
		}
		return base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
	}
	if (!base) {
		return 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
	}
	if (base.endsWith('/chat/completions')) {
		return base;
	}
	if (base.endsWith('/openai')) {
		return `${base}/chat/completions`;
	}
	if (base.endsWith('/v1beta')) {
		return `${base}/openai/chat/completions`;
	}
	return `${base}/v1beta/openai/chat/completions`;
}

function resolveProviderModelsEndpoint(provider: AuthoringProvider, baseUrl?: string): string {
	const base = normalizeProviderBaseUrl(baseUrl);
	if (provider === 'anthropic') {
		if (!base) {
			return 'https://api.anthropic.com/v1/models';
		}
		if (base.endsWith('/v1/messages')) {
			return `${base.slice(0, -'/messages'.length)}/models`;
		}
		if (base.endsWith('/v1/models')) {
			return base;
		}
		return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
	}
	if (provider === 'openai') {
		if (!base) {
			return 'https://api.openai.com/v1/models';
		}
		if (base.endsWith('/chat/completions')) {
			return `${base.slice(0, -'/chat/completions'.length)}/models`;
		}
		if (base.endsWith('/models')) {
			return base;
		}
		return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
	}
	// gemini
	if (!base) {
		return 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000';
	}
	if (base.endsWith('/openai/chat/completions')) {
		return `${base.slice(0, -'/openai/chat/completions'.length)}/models?pageSize=1000`;
	}
	if (base.endsWith('/chat/completions')) {
		return `${base.slice(0, -'/chat/completions'.length)}/models?pageSize=1000`;
	}
	if (base.endsWith('/openai')) {
		return `${base.slice(0, -'/openai'.length)}/models?pageSize=1000`;
	}
	if (base.endsWith('/models')) {
		return `${base}?pageSize=1000`;
	}
	if (base.endsWith('/v1beta')) {
		return `${base}/models?pageSize=1000`;
	}
	return `${base}/v1beta/models?pageSize=1000`;
}

function extractErrorMessage(body: string): string | null {
	const trimmed = body.trim();
	if (!trimmed) {
		return null;
	}
	try {
		const parsed = JSON.parse(trimmed) as { error?: { message?: unknown; type?: unknown }; message?: unknown };
		if (parsed && typeof parsed === 'object') {
			if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
				return parsed.error.message.trim();
			}
			if (typeof parsed.message === 'string' && parsed.message.trim()) {
				return parsed.message.trim();
			}
		}
	} catch {
		// Non-JSON response body (e.g. HTML gateway page).
	}
	return null;
}

/** Formats an HTTP error response from an AI provider into a readable message. */
export function formatProviderHttpError(provider: AuthoringProvider, status: number, body: string): string {
	const label = PROVIDER_LABELS[provider];
	const detail = extractErrorMessage(body);
	if (status === 504) {
		return `${label} timed out (HTTP 504). Try again, or pick a different model.`;
	}
	if (status === 503 || (detail && /\boverloaded\b/i.test(detail))) {
		return `${label} is temporarily overloaded or unavailable (HTTP ${status}). Try again, or pick a different model.`;
	}
	if (status === 429) {
		return `${label} rate limit reached (HTTP 429). Wait a moment and try again, or pick a different model.`;
	}
	if (status === 401 || status === 403) {
		return `${label} rejected the API key (HTTP ${status}). Check your key in AI provider settings.`;
	}
	if (detail) {
		return `${label} API ${status}: ${detail}`;
	}
	const snippet = body.trim().slice(0, 200);
	return snippet && !snippet.startsWith('<') ? `${label} API ${status}: ${snippet}` : `${label} request failed (HTTP ${status}).`;
}

function formatProviderFetchError(provider: AuthoringProvider, error: unknown, timeoutMs: number): Error {
	const label = PROVIDER_LABELS[provider];
	if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
		const seconds = Math.round(timeoutMs / 1000);
		return new Error(`${label} timed out after ${seconds}s. Try again, or pick a different model.`);
	}
	if (error instanceof Error) {
		return error;
	}
	return new Error(`${label} request failed.`);
}

async function fetchJson<T>(
	provider: AuthoringProvider,
	url: string,
	init: RequestInit,
	fetchFn: typeof globalThis.fetch,
	timeoutMs: number,
	externalSignal?: AbortSignal,
): Promise<T> {
	const signal = combineSignals(timeoutMs, externalSignal);
	let response: Response;
	try {
		response = await fetchFn(url, { ...init, redirect: 'error', ...(signal ? { signal } : {}) });
	} catch (error) {
		if (externalSignal?.aborted) {
			throw error;
		}
		throw formatProviderFetchError(provider, error, timeoutMs);
	}
	if (response.redirected || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
		throw new Error(`${PROVIDER_LABELS[provider]} redirected the request, which is not allowed.`);
	}
	if (!response.ok) {
		const text = await response.text().catch(() => '');
		throw new Error(formatProviderHttpError(provider, response.status, text));
	}
	try {
		return (await response.json()) as T;
	} catch (error) {
		if (externalSignal?.aborted) {
			throw error;
		}
		if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
			throw formatProviderFetchError(provider, error, timeoutMs);
		}
		throw new Error(`${PROVIDER_LABELS[provider]} returned an unexpected response (HTTP ${response.status}).`);
	}
}

/**
 * Lists available models for the selected provider using the user's API key.
 * For Gemini, discards models whose `modelStage` is `LEGACY` or `RETIRED`
 * and models that do not advertise `generateContent`.
 */
export async function listProviderModels(
	provider: AuthoringProvider,
	apiKey: string,
	baseUrl?: string,
	fetchFn?: typeof globalThis.fetch,
	timeoutMs?: number,
): Promise<ProviderModelOption[]>;
export async function listProviderModels(
	provider: AuthoringProvider,
	apiKey: string,
	fetchFn: typeof globalThis.fetch,
	timeoutMs?: number,
	baseUrl?: string,
): Promise<ProviderModelOption[]>;
export async function listProviderModels(
	provider: AuthoringProvider,
	apiKey: string,
	baseUrlOrFetch?: string | typeof globalThis.fetch,
	fetchOrTimeout?: typeof globalThis.fetch | number,
	timeoutOrBaseUrl?: number | string,
): Promise<ProviderModelOption[]> {
	const isFnThird = typeof baseUrlOrFetch === 'function';
	const baseUrl = isFnThird
		? typeof timeoutOrBaseUrl === 'string'
			? timeoutOrBaseUrl
			: undefined
		: baseUrlOrFetch;
	const fetchFn: typeof globalThis.fetch = isFnThird
		? baseUrlOrFetch
		: typeof fetchOrTimeout === 'function'
			? fetchOrTimeout
			: (input, init) => globalThis.fetch(input, init);
	const timeoutMs = isFnThird
		? typeof fetchOrTimeout === 'number'
			? fetchOrTimeout
			: 30_000
		: typeof timeoutOrBaseUrl === 'number'
			? timeoutOrBaseUrl
			: 30_000;
	const key = apiKey.trim();
	if (!key) {
		throw new Error('Enter an API key first to load available models.');
	}
	const endpoint = resolveProviderModelsEndpoint(provider, baseUrl);

	if (provider === 'gemini') {
		const payload = await fetchJson<{
			models?: Array<{
				name?: string;
				displayName?: string;
				modelStage?: string;
				supportedGenerationMethods?: string[];
			}>;
		}>(
			'gemini',
			endpoint,
			{
				method: 'GET',
				headers: { 'x-goog-api-key': key },
			},
			fetchFn,
			timeoutMs,
		);
		const discardStages = new Set(['LEGACY', 'RETIRED']);
		const models: ProviderModelOption[] = [];
		for (const item of payload.models ?? []) {
			if (item.modelStage && discardStages.has(item.modelStage.toUpperCase())) {
				continue;
			}
			if (Array.isArray(item.supportedGenerationMethods) && !item.supportedGenerationMethods.includes('generateContent')) {
				continue;
			}
			const rawId = (item.name ?? '').trim();
			const id = rawId.startsWith('models/') ? rawId.slice(7) : rawId;
			if (!id) {
				continue;
			}
			models.push({ id, name: item.displayName?.trim() || id });
		}
		return models;
	}

	if (provider === 'anthropic') {
		const payload = await fetchJson<{ data?: Array<{ id?: string; display_name?: string }> }>(
			'anthropic',
			endpoint,
			{
				method: 'GET',
				headers: {
					'x-api-key': key,
					'anthropic-version': '2023-06-01',
					'anthropic-dangerous-direct-browser-access': 'true',
				},
			},
			fetchFn,
			timeoutMs,
		);
		return (payload.data ?? [])
			.filter((item) => typeof item.id === 'string' && item.id.trim().length > 0)
			.map((item) => ({ id: item.id!.trim(), name: item.display_name?.trim() || item.id!.trim() }));
	}

	const payload = await fetchJson<{ data?: Array<{ id?: string }> }>(
		'openai',
		endpoint,
		{
			method: 'GET',
			headers: { authorization: `Bearer ${key}` },
		},
		fetchFn,
		timeoutMs,
	);
	return (payload.data ?? [])
		.filter((item) => typeof item.id === 'string' && item.id.trim().length > 0)
		.map((item) => ({ id: item.id!.trim(), name: item.id!.trim() }))
		.sort((a, b) => a.id.localeCompare(b.id));
}

export const STARTER_SPEC = `---
graft: 1
id: my-browser-tool
host: chrome
mount:
  slot: side-panel
  title: My browser tool
permissions:
  - tabs:read
---
# My browser tool

## What it does
Lists your open tabs in the side panel.

## Acceptance criteria
- Shows the title of each open tab.
- Shows a message when there are no open tabs.
`;

/** Creates a browser-safe ModelClient for the configured provider. */
export function createBrowserModel(
	config: AuthoringConfig,
	fetchFn?: typeof globalThis.fetch,
	timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
	externalSignal?: AbortSignal,
): ModelClient {
	const callFetch: typeof globalThis.fetch = fetchFn ?? ((input, init) => globalThis.fetch(input, init));
	const apiKey = config.apiKey.trim();
	if (!apiKey) {
		throw new Error('Configure an API key in Provider settings before drafting or compiling.');
	}
	const model = config.model.trim() || DEFAULT_MODELS[config.provider];
	const endpoint = resolveProviderEndpoint(config.provider, config.baseUrl);

	if (config.provider === 'anthropic') {
		return {
			async generate({ system, prompt, schema }) {
				const payload = await fetchJson<{
					model?: string;
					stop_reason?: string;
					content?: Array<{ type: string; text?: string }>;
				}>(
					'anthropic',
					endpoint,
					{
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							'x-api-key': apiKey,
							'anthropic-version': '2023-06-01',
							'anthropic-dangerous-direct-browser-access': 'true',
						},
						body: JSON.stringify({
							model,
							max_tokens: 64000,
							system,
							messages: [{ role: 'user', content: prompt }],
							output_config: { format: { type: 'json_schema', schema } },
						}),
					},
					callFetch,
					timeoutMs,
					externalSignal,
				);
				if (payload.stop_reason === 'max_tokens') {
					throw new Error('Anthropic ran out of output tokens before finishing.');
				}
				const text = (payload.content ?? [])
					.filter((b) => b.type === 'text' && typeof b.text === 'string')
					.map((b) => b.text!)
					.join('');
				if (!text.trim()) {
					throw new Error('Anthropic returned an empty response.');
				}
				return { output: JSON.parse(text) as unknown, model: payload.model ?? model };
			},
		};
	}

	const maxTokens = config.provider === 'openai' ? 16384 : 65536;

	return {
		async generate({ purpose, system, prompt, schema }) {
			const payload = await fetchJson<{
				model?: string;
				choices?: Array<{ finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }>;
			}>(
				config.provider,
				endpoint,
				{
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						authorization: `Bearer ${apiKey}`,
					},
					body: JSON.stringify({
						model,
						max_tokens: maxTokens,
						messages: [
							{ role: 'system', content: system },
							{ role: 'user', content: prompt },
						],
						response_format: {
							type: 'json_schema',
							json_schema: {
								name: `graft_${purpose}`,
								strict: true,
								schema,
							},
						},
					}),
				},
				callFetch,
				timeoutMs,
				externalSignal,
			);
			const choice = payload.choices?.[0];
			if (choice?.message?.refusal) {
				throw new Error(`The model declined: ${choice.message.refusal}`);
			}
			if (choice?.finish_reason === 'length') {
				throw new Error('The model ran out of output tokens before finishing.');
			}
			if (choice?.finish_reason && choice.finish_reason !== 'stop') {
				throw new Error(`The model stopped early (${choice.finish_reason}).`);
			}
			const text = choice?.message?.content ?? '';
			if (!text.trim()) {
				throw new Error('The model returned an empty response.');
			}
			return { output: JSON.parse(text) as unknown, model: payload.model ?? model };
		},
	};
}

export interface CompileInBrowserResult {
	ok: boolean;
	bundle?: CustomizationBundle;
	verification?: Verification;
	unverifiable?: Array<{ criterion: string; reason: string }>;
	problems: string[];
}

function failedBoundsVerification(build: Build, surface: Surface, error: unknown): Verification {
	const message = error instanceof Error ? error.message : String(error);
	return {
		passed: false,
		spec: { id: build.spec.id, hash: build.spec.hash },
		surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash ?? build.surface.hash },
		results: [{ criterion: 'build-bounds', check: 0, passed: false, failures: [message] }],
		unchecked: [],
		verifiedAt: new Date().toISOString(),
	};
}

/** Follows declared rename migrations in `surface.migrations` (including multi-hop chains) with cycle protection. */
function resolveRenameChain(symbol: string, migrations: Surface['migrations'], kind: 'slot' | 'scope'): string {
	let current = symbol;
	const visited = new Set<string>([current]);
	let changed = true;
	while (changed) {
		changed = false;
		for (const migration of migrations ?? []) {
			if (migration.op === 'rename' && migration.kind === kind && migration.from === current && !visited.has(migration.to)) {
				visited.add(migration.to);
				current = migration.to;
				changed = true;
				break;
			}
		}
	}
	return current;
}

/**
 * Validates `source` against `surface`, falling back to declared slot/scope rename migrations
 * on `surface` when the installed spec still names a pre-migration slot or scope.
 * Preserves the original spec manifest/identity (`originalSpec`) alongside the target-mapped `compileSpec`.
 */
function validateBrowserSpecForSurface(
	source: string,
	surface: Surface,
): { ok: true; originalSpec: Spec; targetSpec: Spec } | { ok: false; problems: string[] } {
	const direct = validateSpec(source, { surface });
	if (direct.ok && direct.spec) {
		return { ok: true, originalSpec: direct.spec, targetSpec: direct.spec };
	}
	const base = validateSpec(source);
	if (!base.ok || !base.spec || !surface.migrations?.length) {
		return {
			ok: false,
			problems: direct.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message),
		};
	}

	const originalSpec = base.spec;
	const originalSlot = originalSpec.manifest.mount.slot;
	const migratedSlot = Object.hasOwn(surface.slots, originalSlot)
		? originalSlot
		: resolveRenameChain(originalSlot, surface.migrations, 'slot');

	const migratedPermissions: string[] = [];
	const aliasedScopes: Record<string, Surface['scopes'][string]> = {};
	let anyScopeMigrated = false;
	for (const scope of originalSpec.manifest.permissions) {
		if (Object.hasOwn(surface.scopes, scope)) {
			migratedPermissions.push(scope);
			continue;
		}
		const targetScope = resolveRenameChain(scope, surface.migrations, 'scope');
		if (targetScope !== scope && Object.hasOwn(surface.scopes, targetScope)) {
			aliasedScopes[scope] = surface.scopes[targetScope]!;
			migratedPermissions.push(targetScope);
			anyScopeMigrated = true;
		} else {
			migratedPermissions.push(scope);
		}
	}

	const slotMigrated = migratedSlot !== originalSlot && Object.hasOwn(surface.slots, migratedSlot);
	if (!slotMigrated && !anyScopeMigrated) {
		return {
			ok: false,
			problems: direct.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message),
		};
	}

	// Validate the original spec against a compatibility view of `surface` where each renamed
	// symbol points to its target definition so slot options, audience, host, and other scopes stay checked.
	const validationSurface: Surface = {
		...surface,
		slots: slotMigrated ? { ...surface.slots, [originalSlot]: surface.slots[migratedSlot]! } : surface.slots,
		scopes: anyScopeMigrated ? { ...surface.scopes, ...aliasedScopes } : surface.scopes,
	};
	const migratedValidation = validateSpec(source, { surface: validationSurface });
	if (!migratedValidation.ok || !migratedValidation.spec) {
		return {
			ok: false,
			problems: migratedValidation.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message),
		};
	}

	const targetSpec: Spec = {
		...migratedValidation.spec,
		manifest: {
			...migratedValidation.spec.manifest,
			mount: slotMigrated ? { ...migratedValidation.spec.manifest.mount, slot: migratedSlot } : migratedValidation.spec.manifest.mount,
			permissions: anyScopeMigrated ? [...new Set(migratedPermissions)] : migratedValidation.spec.manifest.permissions,
		},
	};
	return { ok: true, originalSpec, targetSpec };
}

/** Compiles a `host: chrome` spec and verifies it in the in-memory Chrome sandbox. */
export async function compileAndVerifyChromeSpec(options: {
	source: string;
	surface: Surface;
	model: ModelClient;
	/** Set when compiling a spec offered by an untrusted website (ADR 0021). */
	untrusted?: boolean;
	/** Frozen checks from an earlier build of the same spec version (ADR 0019 regeneration). */
	checks?: Check[];
	/** Earlier build being replaced as layout/wording reference (ADR 0019 regeneration). */
	previous?: Build;
	onEvent?: (event: CompileEvent) => void;
}): Promise<CompileInBrowserResult> {
	const { source, surface, model, untrusted, checks, previous, onEvent } = options;
	const validation = validateSpec(source, { surface });
	if (!validation.ok || !validation.spec) {
		return {
			ok: false,
			problems: validation.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message),
		};
	}
	const spec = validation.spec;
	const specHash = await hashSpec(source);
	const problems: string[] = [];
	let lastVerification: Verification | undefined;
	const notes = untrusted ? siteCompilerNotes() : undefined;
	const host = notes ? { ...chromeHostGuide, notes: `${chromeHostGuide.notes}\n\n${notes}` } : chromeHostGuide;
	const compileModel: ModelClient = notes
		? {
				generate: (request) =>
					model.generate(request.purpose === 'checks' ? { ...request, system: `${request.system}\n\n${notes}` } : request),
			}
		: model;

	const result = await compileSpec({
		spec,
		specHash,
		surface,
		format: chromeA2UIFormat,
		model: compileModel,
		host,
		...(checks ? { checks } : {}),
		...(previous ? { previous } : {}),
		onEvent: (event) => {
			if (event.type === 'rejected') {
				problems.splice(0, problems.length, ...event.problems);
			}
			onEvent?.(event);
		},
		verify: async (build) => {
			if (untrusted) {
				try {
					if (build.mount?.slot !== 'side-panel') {
						throw new Error('Site-offered builds must mount in the side-panel slot.');
					}
					checkSiteBuildBounds(build);
				} catch (error) {
					const failed = failedBoundsVerification(build, surface, error);
					lastVerification = failed;
					return failed;
				}
			}
			const [verification] = await verifyInChrome([{ build, spec, surface }]);
			lastVerification = verification!;
			return verification!;
		},
	});

	if (result.unverifiable?.length) {
		return {
			ok: false,
			unverifiable: result.unverifiable,
			problems: result.unverifiable.map((u) => `"${u.criterion}": ${u.reason}`),
		};
	}
	if (!result.ok || !result.build || !lastVerification?.passed) {
		return {
			ok: false,
			problems: problems.length > 0 ? problems : ['Compilation or verification failed.'],
		};
	}

	const bundle = await createBundle(source, spec, [{ build: result.build, verification: lastVerification }]);
	return { ok: true, bundle, verification: lastVerification, problems: [] };
}

/** Compiles a `host: browser` spec for a site-declared app surface and verifies it offline in ContractSandbox. */
export async function compileAndVerifyBrowserSpec(options: {
	source: string;
	surface: Surface;
	model: ModelClient;
	untrusted?: boolean;
	checks?: Check[];
	previous?: Build;
	onEvent?: (event: CompileEvent) => void;
}): Promise<CompileInBrowserResult> {
	const { source, surface, model, untrusted, checks, previous, onEvent } = options;
	const validated = validateBrowserSpecForSurface(source, surface);
	if (!validated.ok) {
		return { ok: false, problems: validated.problems };
	}
	const { originalSpec, targetSpec: spec } = validated;
	const specHash = await hashSpec(source);
	const problems: string[] = [];
	let lastVerification: Verification | undefined;
	const baseGuide = contractHostGuide(surface);
	const notes = untrusted ? siteCompilerNotes() : undefined;
	const host = notes ? { ...baseGuide, notes: `${baseGuide.notes}\n\n${notes}` } : baseGuide;
	const compileModel: ModelClient = notes
		? {
				generate: (request) =>
					model.generate(request.purpose === 'checks' ? { ...request, system: `${request.system}\n\n${notes}` } : request),
			}
		: model;

	const result = await compileSpec({
		spec,
		specHash,
		surface,
		format: browserA2UIFormat,
		model: compileModel,
		host,
		...(checks ? { checks } : {}),
		...(previous ? { previous } : {}),
		onEvent: (event) => {
			if (event.type === 'rejected') {
				problems.splice(0, problems.length, ...event.problems);
			}
			onEvent?.(event);
		},
		verify: async (build) => {
			if (untrusted) {
				try {
					const slot = build.mount?.slot;
					const declaredSlot = typeof slot === 'string' && Object.hasOwn(surface.slots, slot) ? surface.slots[slot] : undefined;
					if (!declaredSlot || declaredSlot.kind !== 'extension') {
						throw new Error('App-surface builds must mount in a declared extension slot.');
					}
					checkSiteBuildBounds(build);
				} catch (error) {
					const failed = failedBoundsVerification(build, surface, error);
					lastVerification = failed;
					return failed;
				}
			}
			const [verification] = await verifyInContractSandbox([{ build, spec, surface }]);
			lastVerification = verification!;
			return verification!;
		},
	});

	if (result.unverifiable?.length) {
		return {
			ok: false,
			unverifiable: result.unverifiable,
			problems: result.unverifiable.map((u) => `"${u.criterion}": ${u.reason}`),
		};
	}
	if (!result.ok || !result.build || !lastVerification?.passed) {
		return {
			ok: false,
			problems: problems.length > 0 ? problems : ['Compilation or verification failed.'],
		};
	}

	const bundle = await createBundle(source, originalSpec, [{ build: result.build, verification: lastVerification }]);
	return { ok: true, bundle, verification: lastVerification, problems: [] };
}
