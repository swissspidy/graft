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

export const MAX_SURFACE_RESPONSE_BYTES = 512 * 1024;
export const MAX_CONTROL_RESPONSE_BYTES = 64 * 1024;
// Matches MAX_VOICEBOX_POST_BODY_BYTES for worst-case JSON escaping + metadata; decoded cap stays 4 MiB in validateVoiceboxBundle.
export const MAX_VOICEBOX_RESPONSE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_CONTROL_TIMEOUT_MS = 10_000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const NATIVE_SCHEME_RE = /^native:\/\//i;
const NATIVE_HOST_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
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

export function createSessionRevokedError(): DOMException {
	return new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
}

export function createTimeoutError(timeoutMs: number): EnvironmentError {
	return new EnvironmentError('graft_timeout', `Environment request timed out after ${timeoutMs}ms.`, 'TimeoutError');
}

export async function awaitBeforeDispatch(
	beforeDispatch: () => boolean | void | Promise<boolean | void>,
	remainingMs: number,
	totalTimeoutMs: number,
	signal?: AbortSignal,
): Promise<boolean | void> {
	if (signal?.aborted) {
		throw createSessionRevokedError();
	}
	if (remainingMs <= 0) {
		throw createTimeoutError(totalTimeoutMs);
	}
	const task = Promise.resolve(beforeDispatch());
	// Suppress late unhandled rejections if timeout or abort settles first.
	task.catch(() => {});
	if (signal?.aborted) {
		throw createSessionRevokedError();
	}

	return new Promise<boolean | void>((resolve, reject) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			signal?.removeEventListener('abort', onAbort);
		};
		const onAbort = () => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			reject(createSessionRevokedError());
		};
		timer = setTimeout(() => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			reject(createTimeoutError(totalTimeoutMs));
		}, remainingMs);
		if (signal) {
			signal.addEventListener('abort', onAbort, { once: true });
			if (signal.aborted) {
				onAbort();
				return;
			}
		}
		task.then(
			(value) => {
				if (settled) {
					return;
				}
				settled = true;
				cleanup();
				resolve(value);
			},
			(error) => {
				if (settled) {
					return;
				}
				settled = true;
				cleanup();
				reject(error);
			},
		);
	});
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

export interface NormalizedNativeEnvironmentUrl {
	hostName: string;
	baseUrl: string;
	origin: string;
}

/** Returns true when `rawUrl` uses the `native://` Native Messaging scheme. */
export function isNativeEnvironmentUrl(rawUrl: string): boolean {
	return typeof rawUrl === 'string' && NATIVE_SCHEME_RE.test(rawUrl.trim());
}

/** Parses a `native://<hostName>` URL, returning `undefined` if it is not a valid native host URL. */
export function parseNativeHostUrl(rawUrl: string): NormalizedNativeEnvironmentUrl | undefined {
	if (typeof rawUrl !== 'string') {
		return undefined;
	}
	const trimmed = rawUrl.trim();
	if (!NATIVE_SCHEME_RE.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) {
		return undefined;
	}
	const hostName = trimmed.replace(NATIVE_SCHEME_RE, '');
	if (!NATIVE_HOST_NAME_RE.test(hostName) || hostName.endsWith('.') || hostName.includes('..')) {
		return undefined;
	}
	const baseUrl = `native://${hostName}`;
	return { hostName, baseUrl, origin: baseUrl };
}

/** Validates and normalizes a `native://<hostName>` environment URL. */
export function normalizeNativeEnvironmentUrl(rawUrl: string): NormalizedNativeEnvironmentUrl {
	const parsed = parseNativeHostUrl(rawUrl);
	if (!parsed) {
		throw new EnvironmentError(
			'environment-invalid-url',
			'Native environment URL must use native://<host-name> with a valid native messaging host name.',
			'DataError',
		);
	}
	return parsed;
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
	signal?: AbortSignal;
}

export interface FetchJsonResult {
	status: number;
	data?: unknown;
	errorText?: string;
}

export async function fetchEnvironmentJson(url: string, options: FetchJsonOptions): Promise<FetchJsonResult> {
	if (options.signal?.aborted) {
		throw createSessionRevokedError();
	}
	if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
		throw createTimeoutError(options.timeoutMs);
	}
	const fetchImpl = options.fetchFn ?? globalThis.fetch;
	const method = options.method ?? 'GET';
	const controller = new AbortController();
	let timedOut = false;
	let externalAborted = false;
	const onExternalAbort = () => {
		externalAborted = true;
		controller.abort();
	};
	if (options.signal) {
		options.signal.addEventListener('abort', onExternalAbort, { once: true });
		if (options.signal.aborted) {
			onExternalAbort();
		}
	}
	const cleanup = () => {
		clearTimeout(timer);
		options.signal?.removeEventListener('abort', onExternalAbort);
	};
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
		cleanup();
		if (externalAborted || options.signal?.aborted) {
			throw createSessionRevokedError();
		}
		if (timedOut || controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
			throw createTimeoutError(options.timeoutMs);
		}
		throw new EnvironmentError('environment-unreachable', `Environment endpoint ${url} is unreachable.`, 'NetworkError');
	}

	try {
		if (externalAborted || options.signal?.aborted) {
			await response.body?.cancel().catch(() => {});
			throw createSessionRevokedError();
		}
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
			if (externalAborted || options.signal?.aborted) {
				throw createSessionRevokedError();
			}
			return { status: response.status, errorText };
		}
		let bytes: Uint8Array;
		try {
			bytes = await readBoundedBytes(response, options.maxBytes);
		} catch (error) {
			const abortedByExternal = externalAborted || Boolean(options.signal?.aborted);
			const abortedBeforeCancel = timedOut || controller.signal.aborted;
			controller.abort();
			if (abortedByExternal) {
				throw createSessionRevokedError();
			}
			if (error instanceof OfferError && error.code === 'offer-too-large') {
				throw new EnvironmentError(
					'graft_output_too_large',
					`Environment response exceeded the ${options.maxBytes}-byte ceiling.`,
					'QuotaExceededError',
				);
			}
			if (abortedBeforeCancel || (error instanceof Error && error.name === 'AbortError')) {
				throw createTimeoutError(options.timeoutMs);
			}
			throw new EnvironmentError('environment-unreachable', `Failed reading response from ${url}.`, 'NetworkError');
		}
		if (externalAborted || options.signal?.aborted) {
			throw createSessionRevokedError();
		}
		try {
			return { status: response.status, data: JSON.parse(decoder.decode(bytes)) };
		} catch {
			throw new EnvironmentError('environment-invalid-response', `Environment endpoint ${url} returned invalid JSON.`, 'DataError');
		}
	} finally {
		cleanup();
	}
}

export function randomBase64UrlNonce(byteLength = 32): string {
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
	options: { timeoutMs?: number; fetchFn?: typeof fetch; signal?: AbortSignal } = {},
): Promise<ChallengeVerificationResult> {
	if (options.signal?.aborted) {
		throw createSessionRevokedError();
	}
	const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
	const deadline = Date.now() + timeoutMs;

	let expectedHex: string;
	try {
		expectedHex = await fingerprintPublicKey(expectedPublicKey);
	} catch {
		throw new EnvironmentError('environment-key-mismatch', 'Environment public key is not a valid Ed25519 SPKI key.', 'NotAllowedError');
	}

	const nonce = randomBase64UrlNonce(32);
	const payload = buildChallengePayload({ nonce, origin, surfaceHash });

	let reply: FetchJsonResult | undefined;
	for (const suffix of ['/challenge', '/graft/challenge']) {
		if (options.signal?.aborted) {
			throw createSessionRevokedError();
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			throw createTimeoutError(timeoutMs);
		}
		const res = await fetchEnvironmentJson(`${baseUrl}${suffix}`, {
			method: 'POST',
			body: { payload, nonce },
			timeoutMs: remaining,
			maxBytes: MAX_CONTROL_RESPONSE_BYTES,
			...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
			...(options.signal ? { signal: options.signal } : {}),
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

	const keyToVerify = options.expectedPublicKey ?? declaredKey;
	if (typeof keyToVerify !== 'string' || keyToVerify.trim().length === 0) {
		throw new EnvironmentError(
			'environment-key-mismatch',
			'HTTP environment surface must declare an Ed25519 publicKey.',
			'NotAllowedError',
		);
	}
	const verified = await verifyEnvironmentChallenge(normalized.baseUrl, normalized.origin, surface.hash, keyToVerify, {
		timeoutMs,
		...fetchOpts,
	});
	const pinnedKey = verified.publicKey;
	const fingerprint = verified.fingerprint;
	const challengeLabel = verified.label;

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
	options: {
		fetchFn?: typeof fetch;
		guardTracker?: GuardTracker;
		concurrencyKey?: string;
		signal?: AbortSignal;
		beforeDispatch?: () => boolean | void | Promise<boolean | void>;
	} = {},
): Promise<unknown> {
	if (options.signal?.aborted) {
		throw createSessionRevokedError();
	}
	if (typeof env.publicKey !== 'string' || env.publicKey.trim().length === 0) {
		throw new EnvironmentError(
			'environment-key-mismatch',
			'HTTP environment surface must declare an Ed25519 publicKey.',
			'NotAllowedError',
		);
	}
	const ceilings = effectiveCeilings(env.ceilings, request.ceilings);
	const tracker = options.guardTracker ?? defaultConcurrencyTracker;
	const concurrencyKey = options.concurrencyKey ?? `env:${env.id}`;
	const fetchOpts = options.fetchFn ? { fetchFn: options.fetchFn } : {};
	const signalOpts = options.signal ? { signal: options.signal } : {};

	const refusal = tracker.acquireConcurrency(concurrencyKey, ceilings.maxConcurrency);
	if (refusal) {
		throw new EnvironmentError(
			'graft_concurrency_limit',
			`Environment "${env.id}" exceeded its concurrency ceiling of ${ceilings.maxConcurrency}.`,
			'QuotaExceededError',
		);
	}

	try {
		const deadline = Date.now() + ceilings.timeoutMs;

		// Always verify the pinned Ed25519 identity via a fresh challenge before invoking /call.
		if (options.signal?.aborted) {
			throw createSessionRevokedError();
		}
		const challengeRemaining = deadline - Date.now();
		if (challengeRemaining <= 0) {
			throw createTimeoutError(ceilings.timeoutMs);
		}
		await verifyEnvironmentChallenge(env.url, env.origin, env.surfaceHash, env.publicKey, {
			timeoutMs: Math.min(challengeRemaining, DEFAULT_CONTROL_TIMEOUT_MS),
			...fetchOpts,
			...signalOpts,
		});

		const body = {
			capability: request.capability ?? request.method,
			method: request.method,
			namespace: request.namespace,
			input: request.input === undefined ? {} : request.input,
		};

		let callRes: FetchJsonResult | undefined;
		for (const suffix of ['/call', '/graft/call']) {
			if (options.signal?.aborted) {
				throw createSessionRevokedError();
			}
			const beforeRemaining = deadline - Date.now();
			if (beforeRemaining <= 0) {
				throw createTimeoutError(ceilings.timeoutMs);
			}
			if (options.beforeDispatch) {
				const allowed = await awaitBeforeDispatch(options.beforeDispatch, beforeRemaining, ceilings.timeoutMs, options.signal);
				if (allowed === false || options.signal?.aborted) {
					throw createSessionRevokedError();
				}
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw createTimeoutError(ceilings.timeoutMs);
			}
			const res = await fetchEnvironmentJson(`${env.url}${suffix}`, {
				method: 'POST',
				body,
				timeoutMs: remaining,
				maxBytes: ceilings.maxOutputBytes,
				...fetchOpts,
				...signalOpts,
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
	if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
		throw new EnvironmentError('environment-invalid-response', `Voicebox endpoint on ${baseUrl} returned an invalid receipt.`, 'DataError');
	}
	const receipt = res.data as Record<string, unknown>;
	if (receipt.ok !== true) {
		const detail =
			typeof receipt.error === 'string' && receipt.error.trim().length > 0
				? receipt.error.slice(0, 200)
				: `Voicebox endpoint on ${baseUrl} did not acknowledge receipt.`;
		throw new EnvironmentError('environment-invalid-response', detail, 'DataError');
	}
	const { receivedFiles, totalBytes } = receipt;
	if (
		typeof receivedFiles !== 'number' ||
		!Number.isSafeInteger(receivedFiles) ||
		receivedFiles < 0 ||
		typeof totalBytes !== 'number' ||
		!Number.isSafeInteger(totalBytes) ||
		totalBytes < 0
	) {
		throw new EnvironmentError('environment-invalid-response', `Voicebox endpoint on ${baseUrl} returned invalid receipt counts.`, 'DataError');
	}
	return { ok: true, receivedFiles, totalBytes };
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
