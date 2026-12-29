import {
	BOUNDARY_SCHEMA,
	buildChallengePayload,
	createGuardTracker,
	fingerprintPublicKey,
	hashSurface,
	validateBoundaryReport,
	validateSurface,
	verifyChallengeSignature,
	type BoundaryReport,
	type EnvironmentCeilings,
	type GuardTracker,
	type Surface,
} from '@swissspidy/graft-core';
import {
	awaitBeforeDispatch,
	createSessionRevokedError,
	createTimeoutError,
	DEFAULT_CONTROL_TIMEOUT_MS,
	DEFAULT_ENV_CEILINGS,
	effectiveCeilings,
	EnvironmentError,
	environmentIdForUrl,
	formatFingerprint,
	MAX_CONTROL_RESPONSE_BYTES,
	MAX_SURFACE_RESPONSE_BYTES,
	normalizeFingerprintHex,
	normalizeNativeEnvironmentUrl,
	parseNativeHostUrl,
	randomBase64UrlNonce,
	toBoundarySummary,
	unmeasuredBoundaryReport,
	utf8JsonByteLength,
	type CallableHttpEnvironment,
	type ChallengeVerificationResult,
	type EnvDescriptor,
	type HttpEnvironmentCallRequest,
	type ListedEnvironment,
	type StoredEnvironment,
} from '../host/environments.ts';

/**
 * Extension-runtime environment dispatch:
 * - Zero-network `fence` execution via direct Dedicated Worker (Firefox MV3 /
 *   worker-capable hosts) or serialized Chrome MV3 offscreen document
 *   (`fence-offscreen.html`).
 * - Optional `nativeMessaging` host connection guarded by runtime permission.
 * - Built-in `fence` (first) and `browser` descriptors.
 */

const FENCE_OFFSCREEN_URL = 'fence-offscreen.html';
let offscreenCreatePromise: Promise<void> | undefined;
let cachedFenceProbe: BoundaryReport | undefined;
let nextFenceOpId = 1;

export type FenceOperation =
	| { op: 'probe' }
	| { op: 'call'; method: string; input?: unknown };

interface FenceOffscreenReply {
	ok: boolean;
	value?: unknown;
	code?: string;
	errorName?: string;
	error?: string;
}

interface ChromeOffscreenApi {
	createDocument(options: { url: string; reasons: string[]; justification: string }): Promise<void>;
	hasDocument?(): Promise<boolean>;
}

interface ChromeRuntimeWithContexts {
	getContexts?(filter: { contextTypes?: string[]; documentUrls?: string[] }): Promise<unknown[]>;
}

async function ensureOffscreenDocument(): Promise<void> {
	const runtime = browser.runtime as typeof browser.runtime & ChromeRuntimeWithContexts;
	const offscreen = (globalThis as unknown as { chrome?: { offscreen?: ChromeOffscreenApi } }).chrome?.offscreen ??
		(browser as unknown as { offscreen?: ChromeOffscreenApi }).offscreen;

	if (!offscreen || typeof offscreen.createDocument !== 'function') {
		throw new EnvironmentError(
			'environment-unreachable',
			'Offscreen document API is unavailable to host the fence worker.',
			'NotSupportedError',
		);
	}

	if (typeof runtime.getContexts === 'function') {
		try {
			const contexts = await runtime.getContexts({
				contextTypes: ['OFFSCREEN_DOCUMENT'],
				documentUrls: [browser.runtime.getURL(FENCE_OFFSCREEN_URL)],
			});
			if (Array.isArray(contexts) && contexts.length > 0) {
				return;
			}
		} catch {
			// Fall through to creation attempt.
		}
	} else if (typeof offscreen.hasDocument === 'function') {
		try {
			if (await offscreen.hasDocument()) {
				return;
			}
		} catch {
			// Fall through to creation attempt.
		}
	}

	if (!offscreenCreatePromise) {
		offscreenCreatePromise = (async () => {
			try {
				await offscreen.createDocument({
					url: FENCE_OFFSCREEN_URL,
					reasons: ['WORKERS'],
					justification: 'Run zero-network declarative fence worker',
				});
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				if (!msg.includes('Only a single offscreen document may be created')) {
					throw error;
				}
			} finally {
				offscreenCreatePromise = undefined;
			}
		})();
	}
	await offscreenCreatePromise;
}

function fenceAbortError(signal?: AbortSignal): unknown {
	return signal?.reason ?? new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
}

function runFenceInDirectWorker(
	operation: FenceOperation,
	ceilings: EnvironmentCeilings,
	signal?: AbortSignal,
): Promise<unknown> {
	if (signal?.aborted) {
		return Promise.reject(fenceAbortError(signal));
	}
	const id = nextFenceOpId++;
	const workerUrl = browser.runtime.getURL('fence-worker.js');

	return new Promise<unknown>((resolve, reject) => {
		let worker: Worker;
		try {
			worker = new Worker(workerUrl);
		} catch (error) {
			reject(
				new EnvironmentError(
					'environment-unreachable',
					error instanceof Error ? error.message : 'Failed to start fence worker.',
					'OperationError',
				),
			);
			return;
		}

		let settled = false;
		const onAbort = () => {
			finish(() => reject(fenceAbortError(signal)));
		};
		const finish = (fn: () => void) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			try {
				worker.terminate();
			} catch {
				// Ignore terminate errors.
			}
			fn();
		};

		const timer = setTimeout(() => {
			finish(() =>
				reject(
					new EnvironmentError(
						'graft_timeout',
						`Fence execution timed out after ${ceilings.timeoutMs}ms.`,
						'TimeoutError',
					),
				),
			);
		}, ceilings.timeoutMs);

		if (signal) {
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener('abort', onAbort, { once: true });
		}

		worker.onmessage = (event: MessageEvent) => {
			const data = event.data as { id?: unknown; ok?: unknown; value?: unknown; code?: unknown; errorName?: unknown; error?: unknown } | null;
			if (!data || typeof data !== 'object' || data.id !== id) {
				return;
			}
			if (data.ok === true) {
				let bytes = 0;
				try {
					bytes = utf8JsonByteLength(data.value);
				} catch {
					finish(() => reject(new EnvironmentError('graft_bridge_error', 'Fence output could not be serialized.', 'DataError')));
					return;
				}
				if (bytes > ceilings.maxOutputBytes) {
					finish(() =>
						reject(
							new EnvironmentError(
								'graft_output_too_large',
								`Fence output (${bytes} bytes) exceeded the ${ceilings.maxOutputBytes}-byte ceiling.`,
								'QuotaExceededError',
							),
						),
					);
					return;
				}
				finish(() => resolve(data.value));
				return;
			}
			finish(() =>
				reject(
					new EnvironmentError(
						typeof data.code === 'string' ? data.code : 'graft_bridge_error',
						typeof data.error === 'string' ? data.error : 'Fence worker returned an error.',
						typeof data.errorName === 'string' ? data.errorName : 'OperationError',
					),
				),
			);
		};

		worker.onerror = (event: ErrorEvent) => {
			finish(() =>
				reject(new EnvironmentError('graft_bridge_error', event.message || 'Fence worker error.', 'OperationError')),
			);
		};

		worker.onmessageerror = () => {
			finish(() => reject(new EnvironmentError('graft_bridge_error', 'Fence worker message error.', 'DataError')));
		};

		try {
			worker.postMessage({
				id,
				...operation,
			});
		} catch (error) {
			finish(() =>
				reject(
					new EnvironmentError(
						'graft_invalid_input',
						error instanceof Error ? error.message : 'Fence input could not be serialized.',
						'DataError',
					),
				),
			);
		}
	});
}

export interface FenceOperationOptions {
	/**
	 * Invoked once an offscreen `fence-offscreen` message is dispatched, with a
	 * promise that resolves only when the underlying offscreen operation settles
	 * (even if `signal` aborts and rejects the returned promise early).
	 */
	onOffscreenPending?: (settled: Promise<void>) => void;
}

export async function runFenceOperation(
	operation: FenceOperation,
	requestedCeilings?: Partial<EnvironmentCeilings>,
	signal?: AbortSignal,
	options?: FenceOperationOptions,
): Promise<unknown> {
	if (signal?.aborted) {
		throw fenceAbortError(signal);
	}
	const ceilings = effectiveCeilings(DEFAULT_ENV_CEILINGS, requestedCeilings);

	if (typeof Worker === 'function') {
		return runFenceInDirectWorker(operation, ceilings, signal);
	}

	const raceWithAbort = async <T>(promise: Promise<T>): Promise<T> => {
		if (!signal) {
			return promise;
		}
		if (signal.aborted) {
			promise.catch(() => {});
			throw fenceAbortError(signal);
		}
		let onAbort: (() => void) | undefined;
		try {
			return await Promise.race([
				promise,
				new Promise<never>((_, reject) => {
					onAbort = () => {
						promise.catch(() => {});
						reject(fenceAbortError(signal));
					};
					signal.addEventListener('abort', onAbort, { once: true });
				}),
			]);
		} finally {
			if (onAbort) {
				signal.removeEventListener('abort', onAbort);
			}
		}
	};

	const deadline = Date.now() + ceilings.timeoutMs;
	let setupTimer: ReturnType<typeof setTimeout> | undefined;
	const setupPromise = ensureOffscreenDocument();
	try {
		await raceWithAbort(
			Promise.race([
				setupPromise,
				new Promise<never>((_, reject) => {
					setupTimer = setTimeout(() => {
						setupPromise.catch(() => {});
						reject(
							new EnvironmentError(
								'graft_timeout',
								`Fence execution timed out after ${ceilings.timeoutMs}ms.`,
								'TimeoutError',
							),
						);
					}, ceilings.timeoutMs);
				}),
			]),
		);
	} finally {
		if (setupTimer !== undefined) {
			clearTimeout(setupTimer);
		}
	}
	if (signal?.aborted) {
		throw fenceAbortError(signal);
	}
	const remainingMs = deadline - Date.now();
	if (remainingMs <= 0) {
		throw new EnvironmentError('graft_timeout', `Fence execution timed out after ${ceilings.timeoutMs}ms.`, 'TimeoutError');
	}
	const id = nextFenceOpId++;
	const dispatchPromise = Promise.resolve(
		browser.runtime.sendMessage({
			target: 'fence-offscreen',
			id,
			...operation,
			timeoutMs: Math.max(1, remainingMs),
			maxOutputBytes: ceilings.maxOutputBytes,
		}),
	);
	if (options?.onOffscreenPending) {
		options.onOffscreenPending(
			dispatchPromise.then(
				() => undefined,
				() => undefined,
			),
		);
	}
	const reply = (await raceWithAbort(dispatchPromise)) as FenceOffscreenReply | undefined;

	if (!reply || typeof reply !== 'object') {
		throw new EnvironmentError('environment-unreachable', 'Fence offscreen host did not respond.', 'OperationError');
	}
	if (!reply.ok) {
		throw new EnvironmentError(
			typeof reply.code === 'string' ? reply.code : 'graft_bridge_error',
			typeof reply.error === 'string' ? reply.error : 'Fence execution failed.',
			typeof reply.errorName === 'string' ? reply.errorName : 'OperationError',
		);
	}
	return reply.value;
}

export async function probeFenceEnvironment(forceRefresh = false): Promise<BoundaryReport> {
	if (cachedFenceProbe && !forceRefresh) {
		return cachedFenceProbe;
	}
	try {
		const raw = await runFenceOperation({ op: 'probe' }, { timeoutMs: 5_000, maxOutputBytes: 65_536 });
		const validation = validateBoundaryReport(raw);
		if (validation.ok && validation.report) {
			cachedFenceProbe = validation.report;
			return validation.report;
		}
	} catch {
		// Fall through to unmeasured report when worker/offscreen cannot run (e.g. unit-test mocks).
	}
	cachedFenceProbe = undefined;
	return unmeasuredBoundaryReport();
}

export async function connectNativeEnvironment(hostName: string): Promise<chrome.runtime.Port> {
	if (typeof browser.permissions?.contains !== 'function') {
		throw new EnvironmentError('host_permission_missing', 'nativeMessaging permission cannot be verified.', 'NotAllowedError');
	}
	const granted = await browser.permissions.contains({ permissions: ['nativeMessaging'] });
	if (!granted) {
		throw new EnvironmentError('host_permission_missing', 'The nativeMessaging optional permission is not granted.', 'NotAllowedError');
	}
	if (typeof browser.runtime?.connectNative !== 'function') {
		throw new EnvironmentError('environment-unreachable', 'Native messaging is unavailable in this browser context.', 'NotSupportedError');
	}
	return browser.runtime.connectNative(hostName);
}

let nextNativeOpId = 1;
const defaultNativeConcurrencyTracker = createGuardTracker();

interface NativeRequestOptions {
	timeoutMs: number;
	maxOutputBytes: number;
	signal?: AbortSignal;
}

interface NativeReplyMessage {
	id?: unknown;
	ok?: unknown;
	value?: unknown;
	code?: unknown;
	error?: unknown;
	errorName?: unknown;
}

function nativeDisconnectReason(port: chrome.runtime.Port): string | undefined {
	const portError = (port as { error?: { message?: unknown } }).error?.message;
	if (typeof portError === 'string' && portError.trim().length > 0) {
		return portError.trim();
	}
	const runtimeError = (browser.runtime as { lastError?: { message?: unknown } }).lastError?.message;
	if (typeof runtimeError === 'string' && runtimeError.trim().length > 0) {
		return runtimeError.trim();
	}
	return undefined;
}

function disconnectPortQuietly(port: chrome.runtime.Port): void {
	try {
		port.disconnect();
	} catch {
		// Ignore disconnect errors.
	}
}

async function openNativePort(
	hostName: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<chrome.runtime.Port> {
	if (signal?.aborted) {
		throw createSessionRevokedError();
	}
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw createTimeoutError(timeoutMs);
	}
	const connectPromise = connectNativeEnvironment(hostName);
	return new Promise<chrome.runtime.Port>((resolve, reject) => {
		let settled = false;
		const cleanup = () => {
			clearTimeout(timer);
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
		const timer = setTimeout(() => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			reject(createTimeoutError(timeoutMs));
		}, timeoutMs);

		if (signal) {
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener('abort', onAbort, { once: true });
		}

		connectPromise.then(
			(port) => {
				if (settled) {
					disconnectPortQuietly(port);
					return;
				}
				settled = true;
				cleanup();
				resolve(port);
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

function sendNativeRequestOnPort(
	port: chrome.runtime.Port,
	hostName: string,
	payload: Record<string, unknown>,
	options: NativeRequestOptions,
): Promise<unknown> {
	if (options.signal?.aborted) {
		return Promise.reject(createSessionRevokedError());
	}
	if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
		return Promise.reject(createTimeoutError(options.timeoutMs));
	}
	const id = nextNativeOpId++;

	return new Promise<unknown>((resolve, reject) => {
		let settled = false;
		const cleanup = () => {
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', onAbort);
			try {
				port.onMessage.removeListener(onMessage);
			} catch {
				// Ignore listener cleanup errors.
			}
			try {
				port.onDisconnect.removeListener(onDisconnect);
			} catch {
				// Ignore listener cleanup errors.
			}
		};
		const finish = (fn: () => void) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			fn();
		};
		const onAbort = () => {
			finish(() => reject(createSessionRevokedError()));
		};
		const onDisconnect = () => {
			const detail = nativeDisconnectReason(port);
			finish(() =>
				reject(
					new EnvironmentError(
						'environment-unreachable',
						detail ? `Native host "${hostName}" disconnected: ${detail}` : `Native host "${hostName}" disconnected before replying.`,
						'NetworkError',
					),
				),
			);
		};
		const onMessage = (raw: unknown) => {
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
				return;
			}
			const reply = raw as NativeReplyMessage;
			if (reply.id !== undefined && reply.id !== id) {
				return;
			}
			if (reply.ok === true) {
				let bytes = 0;
				try {
					bytes = utf8JsonByteLength(reply.value);
				} catch {
					finish(() =>
						reject(new EnvironmentError('environment-invalid-response', 'Native host output could not be serialized.', 'DataError')),
					);
					return;
				}
				if (bytes > options.maxOutputBytes) {
					finish(() =>
						reject(
							new EnvironmentError(
								'graft_output_too_large',
								`Native host output (${bytes} bytes) exceeded the ${options.maxOutputBytes}-byte ceiling.`,
								'QuotaExceededError',
							),
						),
					);
					return;
				}
				finish(() => resolve(reply.value));
				return;
			}
			finish(() =>
				reject(
					new EnvironmentError(
						typeof reply.code === 'string' ? reply.code : 'environment-call-failed',
						typeof reply.error === 'string' ? reply.error : `Native host "${hostName}" returned an error.`,
						typeof reply.errorName === 'string' ? reply.errorName : 'OperationError',
					),
				),
			);
		};

		const timer = setTimeout(() => {
			finish(() => reject(createTimeoutError(options.timeoutMs)));
		}, options.timeoutMs);

		if (options.signal) {
			if (options.signal.aborted) {
				onAbort();
				return;
			}
			options.signal.addEventListener('abort', onAbort, { once: true });
		}

		port.onMessage.addListener(onMessage);
		port.onDisconnect.addListener(onDisconnect);

		try {
			port.postMessage({ id, ...payload });
		} catch (error) {
			finish(() =>
				reject(
					new EnvironmentError(
						'graft_invalid_input',
						error instanceof Error ? error.message : 'Native host message could not be sent.',
						'DataError',
					),
				),
			);
		}
	});
}

async function sendNativeRequest(
	hostName: string,
	payload: Record<string, unknown>,
	options: NativeRequestOptions & { port?: chrome.runtime.Port },
): Promise<unknown> {
	if (options.port) {
		return sendNativeRequestOnPort(options.port, hostName, payload, options);
	}
	const deadline = Date.now() + options.timeoutMs;
	const port = await openNativePort(hostName, options.timeoutMs, options.signal);
	try {
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			throw createTimeoutError(options.timeoutMs);
		}
		return await sendNativeRequestOnPort(port, hostName, payload, {
			...options,
			timeoutMs: remainingMs,
		});
	} finally {
		disconnectPortQuietly(port);
	}
}

function resolveNativeHostName(rawUrlOrHost: string): string {
	return parseNativeHostUrl(rawUrlOrHost)?.hostName ?? normalizeNativeEnvironmentUrl(`native://${rawUrlOrHost}`).hostName;
}

export async function verifyNativeEnvironmentChallenge(
	rawUrlOrHost: string,
	origin: string,
	surfaceHash: string,
	expectedPublicKey: string,
	options: { timeoutMs?: number; signal?: AbortSignal; port?: chrome.runtime.Port } = {},
): Promise<ChallengeVerificationResult> {
	if (options.signal?.aborted) {
		throw createSessionRevokedError();
	}
	const hostName = resolveNativeHostName(rawUrlOrHost);
	const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;

	let expectedHex: string;
	try {
		expectedHex = await fingerprintPublicKey(expectedPublicKey);
	} catch {
		throw new EnvironmentError('environment-key-mismatch', 'Environment public key is not a valid Ed25519 SPKI key.', 'NotAllowedError');
	}

	const nonce = randomBase64UrlNonce(32);
	const payload = buildChallengePayload({ nonce, origin, surfaceHash });

	let rawReply: unknown;
	try {
		rawReply = await sendNativeRequest(
			hostName,
			{ op: 'challenge', payload, nonce },
			{
				timeoutMs,
				maxOutputBytes: MAX_CONTROL_RESPONSE_BYTES,
				...(options.signal ? { signal: options.signal } : {}),
				...(options.port ? { port: options.port } : {}),
			},
		);
	} catch (error) {
		if (
			error instanceof DOMException ||
			(error instanceof EnvironmentError &&
				(error.code === 'graft_timeout' || error.code === 'host_permission_missing' || error.code === 'environment-unreachable'))
		) {
			throw error;
		}
		throw new EnvironmentError(
			'environment-key-mismatch',
			`Native host "${hostName}" challenge failed: ${error instanceof Error ? error.message : String(error)}`,
			'NotAllowedError',
		);
	}

	if (!rawReply || typeof rawReply !== 'object' || Array.isArray(rawReply)) {
		throw new EnvironmentError('environment-key-mismatch', 'Native environment challenge reply was invalid.', 'NotAllowedError');
	}
	const record = rawReply as { label?: unknown; publicKey?: unknown; fingerprint?: unknown; signature?: unknown };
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

export async function probeNativeEnvironment(
	rawUrlOrHost: string,
	options: { timeoutMs?: number; port?: chrome.runtime.Port } = {},
): Promise<BoundaryReport> {
	const hostName = resolveNativeHostName(rawUrlOrHost);
	const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
	try {
		const raw = await sendNativeRequest(
			hostName,
			{ op: 'probe' },
			{
				timeoutMs,
				maxOutputBytes: MAX_CONTROL_RESPONSE_BYTES,
				...(options.port ? { port: options.port } : {}),
			},
		);
		const validation = validateBoundaryReport(raw);
		if (validation.ok && validation.report) {
			return validation.report;
		}
	} catch {
		// Fall through to unmeasured report when probe fails or is invalid.
	}
	return unmeasuredBoundaryReport();
}

export interface PairNativeEnvironmentOptions {
	timeoutMs?: number;
	existingId?: string;
	expectedPublicKey?: string;
	now?: Date;
}

export async function pairNativeEnvironment(
	rawUrl: string,
	options: PairNativeEnvironmentOptions = {},
): Promise<StoredEnvironment> {
	const normalized = normalizeNativeEnvironmentUrl(rawUrl);
	const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
	const deadline = Date.now() + timeoutMs;
	const port = await openNativePort(normalized.hostName, timeoutMs);

	try {
		const remaining = () => {
			const ms = deadline - Date.now();
			if (ms <= 0) {
				throw createTimeoutError(timeoutMs);
			}
			return ms;
		};

		const rawSurface = await sendNativeRequestOnPort(
			port,
			normalized.hostName,
			{ op: 'surface' },
			{ timeoutMs: remaining(), maxOutputBytes: MAX_SURFACE_RESPONSE_BYTES },
		);

		const surfaceValidation = await validateSurface(rawSurface);
		if (!surfaceValidation.ok) {
			const detail = surfaceValidation.diagnostics[0]?.message ?? 'Invalid surface schema.';
			throw new EnvironmentError('environment-invalid-surface', `Environment surface is invalid: ${detail}`, 'DataError');
		}

		const surface = rawSurface as Surface;
		if (!surface.environment) {
			throw new EnvironmentError('environment-invalid-surface', 'Environment surface is missing the "environment" block.', 'DataError');
		}
		if (surface.environment.kind !== 'client-native') {
			throw new EnvironmentError(
				'environment-invalid-surface',
				`Native messaging environment must declare kind "client-native" (got "${surface.environment.kind}").`,
				'DataError',
			);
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
				'Native environment surface must declare an Ed25519 publicKey.',
				'NotAllowedError',
			);
		}

		const verified = await verifyNativeEnvironmentChallenge(normalized.hostName, normalized.origin, surface.hash, keyToVerify, {
			timeoutMs: remaining(),
			port,
		});
		const boundary = await probeNativeEnvironment(normalized.baseUrl, { timeoutMs: remaining(), port });
		const modelLabel =
			surface.model && typeof surface.model === 'object' && typeof (surface.model as { label?: unknown }).label === 'string'
				? (surface.model as { label: string }).label.trim()
				: undefined;
		const label = (modelLabel && modelLabel.length > 0 ? modelLabel : undefined) ?? verified.label ?? normalized.hostName;
		const ceilings = effectiveCeilings(surface.environment.ceilings);
		const nowIso = (options.now ?? new Date()).toISOString();

		return {
			id: options.existingId ?? environmentIdForUrl(normalized.baseUrl),
			url: normalized.baseUrl,
			origin: normalized.origin,
			label,
			kind: 'client-native',
			publicKey: verified.publicKey,
			fingerprint: verified.fingerprint,
			surfaceHash: surface.hash,
			ceilings,
			boundary,
			tierXConfirmed: false,
			loopback: true,
			pairedAt: nowIso,
			updatedAt: nowIso,
		};
	} finally {
		disconnectPortQuietly(port);
	}
}

export async function callNativeEnvironment(
	env: CallableHttpEnvironment,
	request: HttpEnvironmentCallRequest,
	options: {
		guardTracker?: GuardTracker;
		concurrencyKey?: string;
		signal?: AbortSignal;
		beforeDispatch?: () => boolean | void | Promise<boolean | void>;
	} = {},
): Promise<unknown> {
	if (options.signal?.aborted) {
		throw createSessionRevokedError();
	}
	const normalized = normalizeNativeEnvironmentUrl(env.url);
	if (typeof env.publicKey !== 'string' || env.publicKey.trim().length === 0) {
		throw new EnvironmentError(
			'environment-key-mismatch',
			'Native environment surface must declare an Ed25519 publicKey.',
			'NotAllowedError',
		);
	}
	const ceilings = effectiveCeilings(env.ceilings, request.ceilings);
	const tracker = options.guardTracker ?? defaultNativeConcurrencyTracker;
	const concurrencyKey = options.concurrencyKey ?? `env:${env.id}`;

	const refusal = tracker.acquireConcurrency(concurrencyKey, ceilings.maxConcurrency);
	if (refusal) {
		throw new EnvironmentError(
			'graft_concurrency_limit',
			`Environment "${env.id}" exceeded its concurrency ceiling of ${ceilings.maxConcurrency}.`,
			'QuotaExceededError',
		);
	}

	let port: chrome.runtime.Port | undefined;
	try {
		const deadline = Date.now() + ceilings.timeoutMs;
		if (options.signal?.aborted) {
			throw createSessionRevokedError();
		}
		const connectRemaining = deadline - Date.now();
		if (connectRemaining <= 0) {
			throw createTimeoutError(ceilings.timeoutMs);
		}
		port = await openNativePort(normalized.hostName, connectRemaining, options.signal);

		const challengeRemaining = deadline - Date.now();
		if (challengeRemaining <= 0) {
			throw createTimeoutError(ceilings.timeoutMs);
		}
		await verifyNativeEnvironmentChallenge(normalized.hostName, env.origin, env.surfaceHash, env.publicKey, {
			timeoutMs: Math.min(challengeRemaining, DEFAULT_CONTROL_TIMEOUT_MS),
			...(options.signal ? { signal: options.signal } : {}),
			port,
		});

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
		return await sendNativeRequestOnPort(
			port,
			normalized.hostName,
			{
				op: 'call',
				capability: request.capability ?? request.method,
				method: request.method,
				namespace: request.namespace,
				input: request.input === undefined ? {} : request.input,
			},
			{
				timeoutMs: remaining,
				maxOutputBytes: ceilings.maxOutputBytes,
				...(options.signal ? { signal: options.signal } : {}),
			},
		);
	} finally {
		if (port) {
			disconnectPortQuietly(port);
		}
		tracker.releaseConcurrency(concurrencyKey);
	}
}

export function browserBoundaryReport(): BoundaryReport {
	return {
		schema: BOUNDARY_SCHEMA,
		level: 'L1',
		filesystem: 'none',
		processes: 'shared-extension',
		network: 'gateway-controlled',
		syscalls: 'browser-sandbox',
		measuredAt: new Date().toISOString(),
		checks: [
			{ name: 'mv3-gateway', passed: true, detail: 'Executed through the browser extension capability gateway.' },
			{ name: 'no-generated-code', passed: true, detail: 'Manifest V3 CSP disallows eval and arbitrary scripts.' },
		],
	};
}

/**
 * Returns built-in environments (`fence` first, then `browser`) followed by
 * paired environments for `options.html`.
 */
export async function buildListedEnvironments(
	paired: Record<string, StoredEnvironment>,
	forceProbeFence = false,
): Promise<ListedEnvironment[]> {
	const fenceBoundary = await probeFenceEnvironment(forceProbeFence);
	const fence: ListedEnvironment = {
		id: 'fence',
		label: 'Fence (zero-network worker)',
		kind: 'fence',
		placement: 'fence',
		builtIn: true,
		boundary: fenceBoundary,
		ceilings: { ...DEFAULT_ENV_CEILINGS },
	};
	const browserEnv: ListedEnvironment = {
		id: 'browser',
		label: 'Browser (extension gateway)',
		kind: 'browser',
		placement: 'browser',
		builtIn: true,
		boundary: browserBoundaryReport(),
		ceilings: { ...DEFAULT_ENV_CEILINGS },
	};
	const pairedList = Object.values(paired)
		.filter((item): item is StoredEnvironment => Boolean(item && typeof item.id === 'string'))
		.sort((a, b) => a.pairedAt.localeCompare(b.pairedAt))
		.map(
			(item): ListedEnvironment => ({
				id: item.id,
				label: item.label,
				kind: item.kind,
				placement: item.kind,
				builtIn: false,
				url: item.url,
				origin: item.origin,
				...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
				boundary: item.boundary,
				ceilings: item.ceilings,
				...(item.tierXConfirmed !== undefined ? { tierXConfirmed: item.tierXConfirmed } : {}),
				...(item.loopback !== undefined ? { loopback: item.loopback } : {}),
				pairedAt: item.pairedAt,
				updatedAt: item.updatedAt,
			}),
		);
	return [fence, browserEnv, ...pairedList];
}

export function toEnvDescriptor(env: ListedEnvironment | StoredEnvironment): EnvDescriptor {
	return {
		id: env.id,
		kind: env.kind,
		placement: env.kind,
		label: env.label,
		...(env.fingerprint ? { fingerprint: env.fingerprint } : {}),
		boundary: toBoundarySummary(env.boundary),
		ceilings: { ...env.ceilings },
	};
}
