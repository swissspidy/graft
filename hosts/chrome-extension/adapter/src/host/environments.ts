import {
	BOUNDARY_SCHEMA,
	buildChallengePayload,
	checkBoundaryAdmission,
	createGuardTracker,
	fingerprintPublicKey,
	hashSurface,
	validateBoundaryReport,
	validateSurface,
	validateVoiceboxBundle,
	verifyChallengeSignature,
	type BoundaryLevel,
	type BoundaryReport,
	type EnvironmentCeilings,
	type EnvironmentKind,
	type GuardTracker,
	type RequiredBoundaryLevel,
	type Surface,
	type VoiceboxBundle,
} from '@swissspidy/graft-core';
import { hasUrlCredentials, isLoopbackOrigin, isTrustworthyOrigin, OfferError, readBoundedBytes } from './offers.ts';

/**
 * Pure, extension-agnostic helpers for typed execution environments (ADR 0027):
 * hard ceiling validation/clamping, Ed25519 challenge-response key pinning,
 * `sandbox-probe/1` boundary probing, strict HTTP pairing & execution, and
 * bilateral `voicebox-transport/1` bundle transfers.
 */

export const MAX_ENV_TIMEOUT_MS = 60_000;
export const MAX_ENV_OUTPUT_BYTES = 1_048_576; // 1 MiB
export const MAX_ENV_CONCURRENCY = 16;

export const DEFAULT_ENV_CEILINGS: EnvironmentCeilings = {
	timeoutMs: 5_000,
	maxOutputBytes: 65_536,
	maxConcurrency: 4,
};

const MAX_SURFACE_RESPONSE_BYTES = 512 * 1024;
const MAX_CONTROL_RESPONSE_BYTES = 64 * 1024;
const MAX_VOICEBOX_RESPONSE_BYTES = 6 * 1024 * 1024;
const DEFAULT_CONTROL_TIMEOUT_MS = 10_000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SHA256_PREFIX_RE = /^sha256:/i;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class EnvironmentError extends Error {
	readonly code: string;
	readonly errorName?: string;

	constructor(code: string, message: string, errorName?: string) {
		const text = message.includes(code) ? message : `${message} (${code})`;
		super(text);
		this.name = 'EnvironmentError';
		this.code = code;
		if (errorName !== undefined) {
			this.errorName = errorName;
		}
	}
}

export interface StoredEnvironment {
	id: string;
	url: string;
	origin: string;
	label: string;
	kind: EnvironmentKind;
	publicKey?: string;
	/** Formatted as `sha256:<64-lowercase-hex>`. */
	fingerprint?: string;
	surfaceHash: string;
	ceilings: EnvironmentCeilings;
	boundary: BoundaryReport;
	tierXConfirmed?: boolean;
	loopback?: boolean;
	pairedAt: string;
	updatedAt: string;
}

export interface ListedEnvironment {
	id: string;
	label: string;
	kind: EnvironmentKind;
	placement: EnvironmentKind;
	builtIn: boolean;
	url?: string;
	origin?: string;
	fingerprint?: string;
	boundary: BoundaryReport;
	ceilings: EnvironmentCeilings;
	tierXConfirmed?: boolean;
	loopback?: boolean;
	pairedAt?: string;
	updatedAt?: string;
}

export interface EnvBoundarySummary {
	level: BoundaryLevel;
	schema: typeof BOUNDARY_SCHEMA;
	measuredAt?: string;
	status: BoundaryLevel;
}

export interface EnvDescriptor {
	id: string;
	kind: EnvironmentKind;
	placement: EnvironmentKind;
	label: string;
	fingerprint?: string;
	boundary: EnvBoundarySummary;
	ceilings: EnvironmentCeilings;
}

export interface EnvHandleMetadata extends EnvDescriptor {
	sessionId: string;
	namespace: string;
}

export interface EnvRequestOptions {
	placements?: EnvironmentKind[];
	minBoundary?: RequiredBoundaryLevel;
	namespace?: string;
	maxWallTimeMs?: number;
	timeoutMs?: number;
	maxOutputBytes?: number;
	maxConcurrency?: number;
	endpoint?: string;
}

export interface CeilingRequest {
	maxWallTimeMs?: number;
	timeoutMs?: number;
	maxOutputBytes?: number;
	maxConcurrency?: number;
}

export function toBoundarySummary(report: BoundaryReport): EnvBoundarySummary {
	return {
		level: report.level,
		schema: BOUNDARY_SCHEMA,
		...(report.measuredAt ? { measuredAt: report.measuredAt } : {}),
		status: report.level,
	};
}

export function unmeasuredBoundaryReport(now = new Date()): BoundaryReport {
	return {
		schema: BOUNDARY_SCHEMA,
		level: 'unmeasured',
		filesystem: 'unknown',
		processes: 'unknown',
		network: 'unknown',
		syscalls: 'unknown',
		measuredAt: now.toISOString(),
		checks: [],
	};
}

/** Strips an optional `sha256:` prefix and lowercases a hex fingerprint digest. */
export function normalizeFingerprintHex(value: string): string {
	return value.trim().replace(SHA256_PREFIX_RE, '').toLowerCase();
}

/** Formats a raw or prefixed SHA-256 hex digest as `sha256:<64-lowercase-hex>`. */
export function formatFingerprint(value: string): string {
	return `sha256:${normalizeFingerprintHex(value)}`;
}

function fnv1aHex(input: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

export function environmentIdForUrl(baseUrl: string): string {
	return `env-${fnv1aHex(baseUrl)}`;
}

export interface NormalizedEnvironmentUrl {
	baseUrl: string;
	origin: string;
	host: string;
	loopback: boolean;
}

/** Validates and normalizes an HTTP(S) environment base URL (supporting optional base paths). */
export function normalizeEnvironmentUrl(rawUrl: string): NormalizedEnvironmentUrl {
	if (typeof rawUrl !== 'string') {
		throw new EnvironmentError('environment-invalid-url', 'Environment URL must be a string.', 'DataError');
	}
	const trimmed = rawUrl.trim();
	if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) {
		throw new EnvironmentError('environment-invalid-url', 'Environment URL is empty or contains invalid characters.', 'DataError');
	}
	if (hasUrlCredentials(trimmed)) {
		throw new EnvironmentError('environment-invalid-url', 'Environment URL must not contain embedded credentials.', 'DataError');
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new EnvironmentError('environment-invalid-url', 'Environment URL is not a valid URL.', 'DataError');
	}
	if (!isTrustworthyOrigin(parsed.origin)) {
		throw new EnvironmentError(
			'environment-insecure-origin',
			'Environment URL must use https:// or http:// on a loopback address.',
			'NotAllowedError',
		);
	}
	if (parsed.search !== '' || parsed.hash !== '') {
		throw new EnvironmentError('environment-invalid-url', 'Environment URL must not include a query string or fragment.', 'DataError');
	}
	const pathname = parsed.pathname.replace(/\/+$/, '');
	return {
		baseUrl: `${parsed.origin}${pathname}`,
		origin: parsed.origin,
		host: parsed.host,
		loopback: isLoopbackOrigin(parsed.origin),
	};
}

function assertBoundedPositiveNumber(name: string, value: unknown, max: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max) {
		throw new EnvironmentError(
			'unbounded-executor',
			`Requested ${name} must be a finite number between 1 and ${max}.`,
			'QuotaExceededError',
		);
	}
	return Math.max(1, Math.floor(value));
}

/**
 * Validates requested runtime ceilings against hard extension maximums.
 * Call this BEFORE checking `userActivation` or `minBoundary`.
 */
export function validateCeilingRequest(requested?: CeilingRequest): Partial<EnvironmentCeilings> {
	if (!requested) {
		return {};
	}
	const out: Partial<EnvironmentCeilings> = {};
	if (requested.maxWallTimeMs !== undefined) {
		out.timeoutMs = assertBoundedPositiveNumber('maxWallTimeMs', requested.maxWallTimeMs, MAX_ENV_TIMEOUT_MS);
	}
	if (requested.timeoutMs !== undefined) {
		const t = assertBoundedPositiveNumber('timeoutMs', requested.timeoutMs, MAX_ENV_TIMEOUT_MS);
		out.timeoutMs = out.timeoutMs !== undefined ? Math.min(out.timeoutMs, t) : t;
	}
	if (requested.maxOutputBytes !== undefined) {
		out.maxOutputBytes = assertBoundedPositiveNumber('maxOutputBytes', requested.maxOutputBytes, MAX_ENV_OUTPUT_BYTES);
	}
	if (requested.maxConcurrency !== undefined) {
		out.maxConcurrency = assertBoundedPositiveNumber('maxConcurrency', requested.maxConcurrency, MAX_ENV_CONCURRENCY);
	}
	return out;
}

function clampCeiling(value: number | undefined, fallback: number, max: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
		return fallback;
	}
	return Math.min(Math.floor(value), max);
}

/** Computes `min(requested, surfaceCeilings, HARD_EXTENSION_MAX)` for each ceiling field. */
export function effectiveCeilings(
	surfaceCeilings?: Partial<EnvironmentCeilings>,
	requested?: Partial<EnvironmentCeilings>,
): EnvironmentCeilings {
	const baseTimeout = clampCeiling(surfaceCeilings?.timeoutMs, DEFAULT_ENV_CEILINGS.timeoutMs, MAX_ENV_TIMEOUT_MS);
	const baseBytes = clampCeiling(surfaceCeilings?.maxOutputBytes, DEFAULT_ENV_CEILINGS.maxOutputBytes, MAX_ENV_OUTPUT_BYTES);
	const baseConcurrency = clampCeiling(surfaceCeilings?.maxConcurrency, DEFAULT_ENV_CEILINGS.maxConcurrency, MAX_ENV_CONCURRENCY);
	return {
		timeoutMs: requested?.timeoutMs !== undefined ? Math.min(requested.timeoutMs, baseTimeout, MAX_ENV_TIMEOUT_MS) : baseTimeout,
		maxOutputBytes:
			requested?.maxOutputBytes !== undefined ? Math.min(requested.maxOutputBytes, baseBytes, MAX_ENV_OUTPUT_BYTES) : baseBytes,
		maxConcurrency:
			requested?.maxConcurrency !== undefined
				? Math.min(requested.maxConcurrency, baseConcurrency, MAX_ENV_CONCURRENCY)
				: baseConcurrency,
	};
}

export interface FetchJsonOptions {
	method?: 'GET' | 'POST';
	body?: unknown;
	timeoutMs: number;
	maxBytes: number;
	fetchFn?: typeof fetch;
}

export interface FetchJsonResult {
	status: number;
	data?: unknown;
	errorText?: string;
}

export async function fetchEnvironmentJson(url: string, options: FetchJsonOptions): Promise<FetchJsonResult> {
	const fetchImpl = options.fetchFn ?? globalThis.fetch;
	const method = options.method ?? 'GET';
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, options.timeoutMs);

	let response: Response;
	try {
		const init: RequestInit = {
			method,
			credentials: 'omit',
			redirect: 'error',
			cache: 'no-store',
			referrerPolicy: 'no-referrer',
			signal: controller.signal,
		};
		if (options.body !== undefined) {
			init.headers = { 'content-type': 'application/json' };
			init.body = JSON.stringify(options.body);
		}
		response = await fetchImpl(url, init);
	} catch (error) {
		clearTimeout(timer);
		if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
			throw new EnvironmentError('graft_timeout', `Environment request timed out after ${options.timeoutMs}ms.`, 'TimeoutError');
		}
		throw new EnvironmentError('environment-unreachable', `Environment endpoint ${url} is unreachable.`, 'NetworkError');
	}

	try {
		if (response.type === 'opaqueredirect' || response.redirected || (response.status >= 300 && response.status < 400)) {
			await response.body?.cancel().catch(() => {});
			throw new EnvironmentError('environment-unreachable', 'Redirects are refused for environment endpoints.', 'NetworkError');
		}
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {});
			return { status: 404 };
		}
		if (!response.ok) {
			let errorText = '';
			try {
				const errBytes = await readBoundedBytes(response, 4096);
				errorText = decoder.decode(errBytes);
			} catch {
				// Ignore oversized or unreadable error bodies.
			}
			return { status: response.status, errorText };
		}
		let bytes: Uint8Array;
		try {
			bytes = await readBoundedBytes(response, options.maxBytes);
		} catch (error) {
			const abortedBeforeCancel = timedOut || controller.signal.aborted;
			controller.abort();
			if (error instanceof OfferError && error.code === 'offer-too-large') {
				throw new EnvironmentError(
					'graft_output_too_large',
					`Environment response exceeded the ${options.maxBytes}-byte ceiling.`,
					'QuotaExceededError',
				);
			}
			if (abortedBeforeCancel || (error instanceof Error && error.name === 'AbortError')) {
				throw new EnvironmentError('graft_timeout', `Environment request timed out after ${options.timeoutMs}ms.`, 'TimeoutError');
			}
			throw new EnvironmentError('environment-unreachable', `Failed reading response from ${url}.`, 'NetworkError');
		}
		try {
			return { status: response.status, data: JSON.parse(decoder.decode(bytes)) };
		} catch {
			throw new EnvironmentError('environment-invalid-response', `Environment endpoint ${url} returned invalid JSON.`, 'DataError');
		}
	} finally {
		clearTimeout(timer);
	}
}

function randomBase64UrlNonce(byteLength = 32): string {
	const bytes = new Uint8Array(byteLength);
	globalThis.crypto.getRandomValues(bytes);
	let binary = '';
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]!);
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface ChallengeVerificationResult {
	publicKey: string;
	fingerprint: string;
	label?: string;
}

export async function verifyEnvironmentChallenge(
	baseUrl: string,
	origin: string,
	surfaceHash: string,
	expectedPublicKey: string,
	options: { timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<ChallengeVerificationResult> {
	let expectedHex: string;
	try {
		expectedHex = await fingerprintPublicKey(expectedPublicKey);
	} catch {
		throw new EnvironmentError('environment-key-mismatch', 'Environment public key is not a valid Ed25519 SPKI key.', 'NotAllowedError');
	}

	const nonce = randomBase64UrlNonce(32);
	const payload = buildChallengePayload({ nonce, origin, surfaceHash });
	const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;

	let reply: FetchJsonResult | undefined;
	for (const suffix of ['/challenge', '/graft/challenge']) {
		const res = await fetchEnvironmentJson(`${baseUrl}${suffix}`, {
			method: 'POST',
			body: { payload, nonce },
			timeoutMs,
			maxBytes: MAX_CONTROL_RESPONSE_BYTES,
			...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
		});
		if (res.status !== 404) {
			reply = res;
			break;
		}
	}

	if (!reply || reply.status !== 200 || !reply.data || typeof reply.data !== 'object' || Array.isArray(reply.data)) {
		throw new EnvironmentError('environment-key-mismatch', 'Environment challenge endpoint failed or was missing.', 'NotAllowedError');
	}

	const record = reply.data as { label?: unknown; publicKey?: unknown; fingerprint?: unknown; signature?: unknown };
	if (typeof record.publicKey === 'string' && record.publicKey !== expectedPublicKey) {
		throw new EnvironmentError('environment-key-mismatch', 'Environment returned a different Ed25519 public key.', 'NotAllowedError');
	}
	if (typeof record.fingerprint === 'string' && normalizeFingerprintHex(record.fingerprint) !== expectedHex) {
		throw new EnvironmentError('environment-key-mismatch', 'Environment fingerprint does not match pinned key.', 'NotAllowedError');
	}
	if (typeof record.signature !== 'string' || record.signature.length === 0) {
		throw new EnvironmentError('environment-key-mismatch', 'Environment challenge reply is missing a signature.', 'NotAllowedError');
	}

	const valid = await verifyChallengeSignature(payload, record.signature, expectedPublicKey);
	if (!valid) {
		throw new EnvironmentError('environment-key-mismatch', 'Environment challenge signature verification failed.', 'NotAllowedError');
	}

	return {
		publicKey: expectedPublicKey,
		fingerprint: formatFingerprint(expectedHex),
		...(typeof record.label === 'string' && record.label.trim().length > 0 ? { label: record.label.trim() } : {}),
	};
}

export async function probeHttpEnvironment(
	baseUrl: string,
	options: { timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<BoundaryReport> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
	const attempts: Array<{ suffix: string; method: 'GET' | 'POST' }> = [
		{ suffix: '/probe', method: 'GET' },
		{ suffix: '/probe', method: 'POST' },
		{ suffix: '/graft/probe', method: 'GET' },
		{ suffix: '/graft/probe', method: 'POST' },
	];

	for (const attempt of attempts) {
		try {
			const res = await fetchEnvironmentJson(`${baseUrl}${attempt.suffix}`, {
				method: attempt.method,
				...(attempt.method === 'POST' ? { body: {} } : {}),
				timeoutMs,
				maxBytes: MAX_CONTROL_RESPONSE_BYTES,
				...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
			});
			if (res.status === 404 || res.status === 405) {
				continue;
			}
			if (res.status === 200) {
				const validation = validateBoundaryReport(res.data);
				if (validation.ok && validation.report) {
					return validation.report;
				}
			}
			break;
		} catch {
			return unmeasuredBoundaryReport();
		}
	}
	return unmeasuredBoundaryReport();
}

export interface PairHttpEnvironmentOptions {
	fetchFn?: typeof fetch;
	timeoutMs?: number;
	existingId?: string;
	/** If provided, the environment MUST authenticate with this pinned Ed25519 SPKI public key. */
	expectedPublicKey?: string;
	now?: Date;
}

export async function pairHttpEnvironment(rawUrl: string, options: PairHttpEnvironmentOptions = {}): Promise<StoredEnvironment> {
	const normalized = normalizeEnvironmentUrl(rawUrl);
	const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
	const fetchOpts = options.fetchFn ? { fetchFn: options.fetchFn } : {};

	let surfaceRes: FetchJsonResult | undefined;
	for (const suffix of ['/surface.json', '/graft/surface.json', '/.well-known/graft-environment.json']) {
		const res = await fetchEnvironmentJson(`${normalized.baseUrl}${suffix}`, {
			method: 'GET',
			timeoutMs,
			maxBytes: MAX_SURFACE_RESPONSE_BYTES,
			...fetchOpts,
		});
		if (res.status !== 404) {
			surfaceRes = res;
			break;
		}
	}

	if (!surfaceRes || surfaceRes.status !== 200) {
		throw new EnvironmentError(
			'environment-unreachable',
			`Could not fetch an environment surface from ${normalized.baseUrl}.`,
			'NetworkError',
		);
	}

	const surfaceValidation = await validateSurface(surfaceRes.data);
	if (!surfaceValidation.ok) {
		const detail = surfaceValidation.diagnostics[0]?.message ?? 'Invalid surface schema.';
		throw new EnvironmentError('environment-invalid-surface', `Environment surface is invalid: ${detail}`, 'DataError');
	}

	const surface = surfaceRes.data as Surface;
	if (!surface.environment) {
		throw new EnvironmentError('environment-invalid-surface', 'Environment surface is missing the "environment" block.', 'DataError');
	}

	const computedHash = await hashSurface(surface);
	if (surface.hash !== computedHash) {
		throw new EnvironmentError(
			'environment-invalid-surface',
			`Environment surface hash mismatch (expected ${computedHash}).`,
			'DataError',
		);
	}

	const declaredKey = surface.environment.publicKey;
	if (options.expectedPublicKey !== undefined && declaredKey !== options.expectedPublicKey) {
		throw new EnvironmentError('environment-key-mismatch', 'Environment public key does not match the pinned identity.', 'NotAllowedError');
	}

	let pinnedKey: string | undefined;
	let fingerprint: string | undefined;
	let challengeLabel: string | undefined;
	const keyToVerify = options.expectedPublicKey ?? declaredKey;
	if (keyToVerify !== undefined) {
		const verified = await verifyEnvironmentChallenge(normalized.baseUrl, normalized.origin, surface.hash, keyToVerify, {
			timeoutMs,
			...fetchOpts,
		});
		pinnedKey = verified.publicKey;
		fingerprint = verified.fingerprint;
		challengeLabel = verified.label;
	}

	// Always probe the boundary empirically; never trust surface.model.sandboxed.
	const boundary = await probeHttpEnvironment(normalized.baseUrl, { timeoutMs, ...fetchOpts });
	const modelLabel =
		surface.model && typeof surface.model === 'object' && typeof (surface.model as { label?: unknown }).label === 'string'
			? (surface.model as { label: string }).label.trim()
			: undefined;
	const label = (modelLabel && modelLabel.length > 0 ? modelLabel : undefined) ?? challengeLabel ?? normalized.host;
	const kind = surface.environment.kind;
	const ceilings = effectiveCeilings(surface.environment.ceilings);
	const nowIso = (options.now ?? new Date()).toISOString();
	const needsTierX = kind === 'client-native' || boundary.level === 'not-earned';

	return {
		id: options.existingId ?? environmentIdForUrl(normalized.baseUrl),
		url: normalized.baseUrl,
		origin: normalized.origin,
		label,
		kind,
		...(pinnedKey ? { publicKey: pinnedKey } : {}),
		...(fingerprint ? { fingerprint } : {}),
		surfaceHash: surface.hash,
		ceilings,
		boundary,
		...(needsTierX ? { tierXConfirmed: false } : {}),
		loopback: normalized.loopback,
		pairedAt: nowIso,
		updatedAt: nowIso,
	};
}

export interface CallableHttpEnvironment {
	id: string;
	url: string;
	origin: string;
	surfaceHash: string;
	publicKey?: string;
	ceilings: EnvironmentCeilings;
}

export interface HttpEnvironmentCallRequest {
	method: string;
	capability?: string;
	namespace: string;
	input?: unknown;
	ceilings?: Partial<EnvironmentCeilings>;
}

const defaultConcurrencyTracker = createGuardTracker();

export async function callHttpEnvironment(
	env: CallableHttpEnvironment,
	request: HttpEnvironmentCallRequest,
	options: { fetchFn?: typeof fetch; guardTracker?: GuardTracker; concurrencyKey?: string } = {},
): Promise<unknown> {
	const ceilings = effectiveCeilings(env.ceilings, request.ceilings);
	const tracker = options.guardTracker ?? defaultConcurrencyTracker;
	const concurrencyKey = options.concurrencyKey ?? `env:${env.id}`;
	const fetchOpts = options.fetchFn ? { fetchFn: options.fetchFn } : {};

	const refusal = tracker.acquireConcurrency(concurrencyKey, ceilings.maxConcurrency);
	if (refusal) {
		throw new EnvironmentError(
			'graft_concurrency_limit',
			`Environment "${env.id}" exceeded its concurrency ceiling of ${ceilings.maxConcurrency}.`,
			'QuotaExceededError',
		);
	}

	try {
		// Always verify the pinned Ed25519 identity via a fresh challenge before invoking /call.
		if (env.publicKey) {
			await verifyEnvironmentChallenge(env.url, env.origin, env.surfaceHash, env.publicKey, {
				timeoutMs: Math.min(ceilings.timeoutMs, DEFAULT_CONTROL_TIMEOUT_MS),
				...fetchOpts,
			});
		}

		const body = {
			capability: request.capability ?? request.method,
			method: request.method,
			namespace: request.namespace,
			input: request.input === undefined ? {} : request.input,
		};

		let callRes: FetchJsonResult | undefined;
		for (const suffix of ['/call', '/graft/call']) {
			const res = await fetchEnvironmentJson(`${env.url}${suffix}`, {
				method: 'POST',
				body,
				timeoutMs: ceilings.timeoutMs,
				maxBytes: ceilings.maxOutputBytes,
				...fetchOpts,
			});
			if (res.status !== 404) {
				callRes = res;
				break;
			}
		}

		if (!callRes) {
			throw new EnvironmentError('environment-unreachable', `Environment call endpoint on ${env.url} was not found.`, 'NetworkError');
		}
		if (callRes.status !== 200) {
			throw new EnvironmentError(
				'environment-call-failed',
				`Environment call failed with HTTP ${callRes.status}${callRes.errorText ? `: ${callRes.errorText.slice(0, 200)}` : ''}.`,
				'OperationError',
			);
		}
		return callRes.data;
	} finally {
		tracker.releaseConcurrency(concurrencyKey);
	}
}

export async function fetchVoicebox(
	rawUrl: string,
	options: { timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<VoiceboxBundle> {
	const { baseUrl } = normalizeEnvironmentUrl(rawUrl);
	const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
	const fetchOpts = options.fetchFn ? { fetchFn: options.fetchFn } : {};

	let res: FetchJsonResult | undefined;
	for (const suffix of ['/voicebox', '/graft/voicebox']) {
		const attempt = await fetchEnvironmentJson(`${baseUrl}${suffix}`, {
			method: 'GET',
			timeoutMs,
			maxBytes: MAX_VOICEBOX_RESPONSE_BYTES,
			...fetchOpts,
		});
		if (attempt.status !== 404) {
			res = attempt;
			break;
		}
	}
	if (!res || res.status !== 200) {
		throw new EnvironmentError('environment-unreachable', `Could not fetch voicebox bundle from ${baseUrl}.`, 'NetworkError');
	}
	const validation = await validateVoiceboxBundle(res.data);
	if (!validation.ok || !validation.bundle) {
		const detail = validation.diagnostics[0]?.message ?? 'Invalid voicebox bundle.';
		throw new EnvironmentError(validation.code ?? 'invalid-transport-bundle', detail, 'DataError');
	}
	return validation.bundle;
}

export async function pushVoicebox(
	rawUrl: string,
	bundle: unknown,
	options: { timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<{ ok: true; receivedFiles: number; totalBytes: number }> {
	const { baseUrl } = normalizeEnvironmentUrl(rawUrl);
	const validation = await validateVoiceboxBundle(bundle);
	if (!validation.ok || !validation.bundle) {
		const detail = validation.diagnostics[0]?.message ?? 'Invalid voicebox bundle.';
		throw new EnvironmentError(validation.code ?? 'invalid-transport-bundle', detail, 'DataError');
	}
	const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
	const fetchOpts = options.fetchFn ? { fetchFn: options.fetchFn } : {};

	let res: FetchJsonResult | undefined;
	for (const suffix of ['/voicebox', '/graft/voicebox']) {
		const attempt = await fetchEnvironmentJson(`${baseUrl}${suffix}`, {
			method: 'POST',
			body: validation.bundle,
			timeoutMs,
			maxBytes: MAX_CONTROL_RESPONSE_BYTES,
			...fetchOpts,
		});
		if (attempt.status !== 404) {
			res = attempt;
			break;
		}
	}
	if (!res) {
		throw new EnvironmentError('environment-unreachable', `Voicebox endpoint on ${baseUrl} was not found.`, 'NetworkError');
	}
	if (res.status !== 200) {
		let code = 'environment-call-failed';
		let detail = `Voicebox push failed with HTTP ${res.status}.`;
		if (res.errorText) {
			try {
				const parsed = JSON.parse(res.errorText) as { code?: unknown; error?: unknown };
				if (typeof parsed.code === 'string') {
					code = parsed.code;
				}
				if (typeof parsed.error === 'string') {
					detail = parsed.error;
				}
			} catch {
				// Ignore non-JSON error text.
			}
		}
		throw new EnvironmentError(code, detail, 'DataError');
	}
	return res.data as { ok: true; receivedFiles: number; totalBytes: number };
}

export function assertBoundaryAdmitted(report: BoundaryReport | undefined, minBoundary: RequiredBoundaryLevel): void {
	const admission = checkBoundaryAdmission(report, { minBoundary });
	if (!admission.ok) {
		const code = admission.code ?? 'boundary-not-earned';
		const detail = admission.diagnostics[0]?.message ?? `Environment did not satisfy minimum boundary "${minBoundary}".`;
		throw new EnvironmentError(code, detail, 'NotAllowedError');
	}
}

export function utf8JsonByteLength(value: unknown): number {
	return encoder.encode(JSON.stringify(value ?? null)).byteLength;
}
