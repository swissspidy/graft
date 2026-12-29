import {
	BOUNDARY_SCHEMA,
	validateBoundaryReport,
	type BoundaryReport,
	type EnvironmentCeilings,
} from '@swissspidy/graft-core';
import {
	DEFAULT_ENV_CEILINGS,
	effectiveCeilings,
	EnvironmentError,
	toBoundarySummary,
	unmeasuredBoundaryReport,
	utf8JsonByteLength,
	type EnvDescriptor,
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
