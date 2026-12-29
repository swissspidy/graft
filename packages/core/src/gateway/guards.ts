import type { CapabilityGuards } from '../surface/types.ts';

export const GUARD_REFUSAL_CODES = [
	'graft_preview_not_allowed',
	'graft_user_activation_required',
	'graft_concurrency_limit',
	'graft_cooldown',
	'graft_rate_limited',
	'graft_timeout',
	'graft_output_too_large',
] as const;

export type GuardRefusalCode = (typeof GUARD_REFUSAL_CODES)[number];

export interface GuardRefusal {
	code: GuardRefusalCode;
	message: string;
	retryAfterMs?: number;
}

export class GuardError extends Error {
	constructor(
		readonly code: GuardRefusalCode,
		message: string,
		readonly retryAfterMs?: number,
	) {
		super(message);
		this.name = 'GuardError';
	}
}

export interface GuardTrackerOptions {
	/** Clock returning ms since epoch. Default: `Date.now`. */
	now?: () => number;
}

export interface GuardCheckOptions {
	/** Override current timestamp in ms since epoch. */
	now?: number;
	/** Whether the call has browser-verified transient user activation. */
	userActivated?: boolean;
	/** Alias for `userActivated`. */
	userActivation?: boolean;
	/** Whether the call runs in read-only preview mode. */
	preview?: boolean;
	/** Alias for `preview`. */
	isPreview?: boolean;
	/** Alias for `preview` (matches gateway `readOnly`). */
	readOnly?: boolean;
}

/** Serializable persisted cooldown and rate-limit state for one guard key (excludes live concurrency). */
export interface PersistedGuardEntry {
	lastCall?: number;
	timestamps?: number[];
}

/** Serializable guard tracker snapshot keyed by guard key. */
export type GuardSnapshot = Record<string, PersistedGuardEntry>;

export interface GuardTracker {
	/**
	 * Atomically checks all declared guards for `key` and records the call
	 * (including acquiring a concurrency slot when `maxConcurrency` is set)
	 * ONLY when every guard passes. Returns a structured refusal without
	 * mutating cooldown, rate-limit, or concurrency state when blocked.
	 */
	checkGuards(key: string, guards: CapabilityGuards | undefined, options?: GuardCheckOptions): GuardRefusal | undefined;
	/** Acquires one in-flight concurrency slot for `key` if fewer than `maxConcurrency` are active. */
	acquireConcurrency(key: string, maxConcurrency: number): GuardRefusal | undefined;
	/** Releases one in-flight concurrency slot for `key`, floored at 0. */
	releaseConcurrency(key: string): void;
	/** Returns the current in-flight count for `key`. */
	activeConcurrency(key: string): number;
	/** Clears recorded state for `key`, or all keys when omitted. */
	reset(key?: string): void;
	/**
	 * Clears persisted cooldown and rate-limit history for `key` (or all keys when omitted)
	 * while preserving live in-flight concurrency counts.
	 */
	clearHistory(key?: string): void;
	/** Exports JSON-serializable cooldown and rate-limit state (excluding live concurrency). */
	exportState(filter?: (key: string) => boolean): GuardSnapshot;
	/** Restores persisted cooldown and rate-limit state without clobbering live concurrency counts. */
	importState(snapshot: GuardSnapshot | undefined): void;
}

export interface CeilingOptions {
	/** Maximum wall-time in milliseconds before aborting with `graft_timeout`. */
	timeoutMs?: number;
	/** Maximum output size in bytes before rejecting with `graft_output_too_large` (UTF-8 bytes for strings, byteLength for binary buffers, JSON-serialized UTF-8 bytes for structured values). */
	maxOutputBytes?: number;
	/** Optional external AbortSignal forwarded into the signal passed to `fn`. */
	signal?: AbortSignal;
}

interface KeyState {
	active: number;
	lastCall: number | undefined;
	cooldownUntil: number | undefined;
	timestamps: number[];
	windowMs: number | undefined;
}

/** Maximum single-shot `setTimeout` delay (32-bit signed int max, ~24.85 days). */
export const MAX_TIMEOUT_MS = 2_147_483_647;

const encoder = new TextEncoder();

/**
 * Pure, zero-I/O guard tracker enforcing previewability, transient user
 * activation, max concurrency, cooldown, and sliding-window rate limits.
 */
export function createGuardTracker(options?: GuardTrackerOptions): GuardTracker {
	const clock = options?.now ?? (() => Date.now());
	const states = new Map<string, KeyState>();

	const checkGuards = (key: string, guards: CapabilityGuards | undefined, checkOptions?: GuardCheckOptions): GuardRefusal | undefined => {
		if (!guards) {
			return undefined;
		}

		const isPreview = Boolean(checkOptions?.preview || checkOptions?.isPreview || checkOptions?.readOnly);
		if (isPreview && guards.previewable === false) {
			return {
				code: 'graft_preview_not_allowed',
				message: 'This capability cannot be called during a preview.',
			};
		}

		const activated =
			checkOptions?.userActivated !== false &&
			checkOptions?.userActivation !== false &&
			Boolean(checkOptions?.userActivated || checkOptions?.userActivation);
		if (guards.userActivation === true && !activated) {
			return {
				code: 'graft_user_activation_required',
				message: 'This capability requires a direct user click or gesture.',
			};
		}

		const now = checkOptions?.now ?? clock();
		const existing = states.get(key);
		const currentActive = existing?.active ?? 0;

		if (guards.maxConcurrency !== undefined) {
			if (!Number.isSafeInteger(guards.maxConcurrency) || guards.maxConcurrency < 1) {
				return {
					code: 'graft_concurrency_limit',
					message: 'Concurrency limit must be a positive integer.',
				};
			}
			if (currentActive >= guards.maxConcurrency) {
				return {
					code: 'graft_concurrency_limit',
					message: `At most ${guards.maxConcurrency} concurrent ${guards.maxConcurrency === 1 ? 'call is' : 'calls are'} allowed for this capability.`,
				};
			}
		}

		if (guards.cooldownMs !== undefined) {
			if (!Number.isFinite(guards.cooldownMs) || guards.cooldownMs < 0) {
				return {
					code: 'graft_cooldown',
					message: 'Cooldown must be a finite non-negative number.',
				};
			}
			if (guards.cooldownMs > 0 && existing?.lastCall !== undefined && now - existing.lastCall < guards.cooldownMs) {
				const retryAfterMs = Math.max(0, guards.cooldownMs - (now - existing.lastCall));
				return {
					code: 'graft_cooldown',
					message: `Wait ${retryAfterMs} ms before calling this capability again.`,
					retryAfterMs,
				};
			}
		}

		let activeTimestamps: number[] | undefined;
		if (guards.rateLimit !== undefined) {
			const { maxCalls, windowMs } = guards.rateLimit;
			if (!Number.isSafeInteger(maxCalls) || maxCalls < 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
				return {
					code: 'graft_rate_limited',
					message: 'Rate limit requires finite non-negative maxCalls and positive windowMs.',
				};
			}
			activeTimestamps = (existing?.timestamps ?? []).filter((ts) => now - ts < windowMs);
			if (activeTimestamps.length >= maxCalls) {
				const oldest = activeTimestamps[0];
				const retryAfterMs = oldest !== undefined ? Math.max(0, oldest + windowMs - now) : Math.max(0, windowMs);
				return {
					code: 'graft_rate_limited',
					message: `Rate limit reached (${maxCalls} calls per ${windowMs} ms).`,
					retryAfterMs,
				};
			}
		}

		// Atomic commit: only reached once every check passes.
		const trackCooldown = guards.cooldownMs !== undefined && guards.cooldownMs > 0;
		if (guards.maxConcurrency === undefined && !trackCooldown && activeTimestamps === undefined) {
			return undefined;
		}
		let state = existing;
		if (!state) {
			state = { active: 0, lastCall: undefined, cooldownUntil: undefined, timestamps: [], windowMs: undefined };
			states.set(key, state);
		}
		if (guards.maxConcurrency !== undefined) {
			state.active += 1;
		}
		if (trackCooldown) {
			const until = now + guards.cooldownMs!;
			state.lastCall = now;
			state.cooldownUntil = state.cooldownUntil !== undefined ? Math.max(state.cooldownUntil, until) : until;
		}
		if (activeTimestamps !== undefined && guards.rateLimit !== undefined) {
			state.timestamps = [...activeTimestamps, now];
			state.windowMs = state.windowMs !== undefined ? Math.max(state.windowMs, guards.rateLimit.windowMs) : guards.rateLimit.windowMs;
		}
		return undefined;
	};

	return {
		checkGuards,

		acquireConcurrency(key: string, maxConcurrency: number): GuardRefusal | undefined {
			if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
				return {
					code: 'graft_concurrency_limit',
					message: 'Concurrency limit must be a positive integer.',
				};
			}
			return checkGuards(key, { maxConcurrency });
		},

		releaseConcurrency(key: string): void {
			const state = states.get(key);
			if (!state) {
				return;
			}
			state.active = Math.max(0, state.active - 1);
			if (
				state.active === 0 &&
				state.lastCall === undefined &&
				state.cooldownUntil === undefined &&
				state.timestamps.length === 0
			) {
				states.delete(key);
			}
		},

		activeConcurrency(key: string): number {
			return states.get(key)?.active ?? 0;
		},

		reset(key?: string): void {
			if (key === undefined) {
				states.clear();
			} else {
				states.delete(key);
			}
		},

		clearHistory(key?: string): void {
			const clearOne = (k: string, state: KeyState): void => {
				state.lastCall = undefined;
				state.cooldownUntil = undefined;
				state.timestamps = [];
				state.windowMs = undefined;
				if (state.active === 0) {
					states.delete(k);
				}
			};
			if (key === undefined) {
				for (const [k, state] of [...states.entries()]) {
					clearOne(k, state);
				}
				return;
			}
			const state = states.get(key);
			if (state) {
				clearOne(key, state);
			}
		},

		exportState(filter?: (key: string) => boolean): GuardSnapshot {
			const now = clock();
			const entries: Array<[string, PersistedGuardEntry]> = [];
			for (const [key, state] of states.entries()) {
				if (state.lastCall !== undefined && state.cooldownUntil !== undefined && now >= state.cooldownUntil) {
					state.lastCall = undefined;
					state.cooldownUntil = undefined;
				}
				if (state.windowMs !== undefined && state.timestamps.length > 0) {
					state.timestamps = state.timestamps.filter((ts) => now - ts < state.windowMs!);
				}
				if (state.timestamps.length === 0) {
					state.windowMs = undefined;
				}
				if (state.lastCall === undefined && state.timestamps.length === 0) {
					if (state.active === 0) {
						states.delete(key);
					}
					continue;
				}
				if (filter && !filter(key)) {
					continue;
				}
				entries.push([
					key,
					{
						...(state.lastCall !== undefined ? { lastCall: state.lastCall } : {}),
						...(state.timestamps.length > 0 ? { timestamps: [...state.timestamps] } : {}),
					},
				]);
			}
			return Object.fromEntries(entries);
		},

		importState(snapshot: GuardSnapshot | undefined): void {
			if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
				return;
			}
			for (const [key, raw] of Object.entries(snapshot)) {
				if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
					continue;
				}
				if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
					continue;
				}
				const lastCall = typeof raw.lastCall === 'number' && Number.isFinite(raw.lastCall) && raw.lastCall >= 0 ? raw.lastCall : undefined;
				const timestamps = Array.isArray(raw.timestamps)
					? raw.timestamps.filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t >= 0).sort((a, b) => a - b)
					: [];
				if (lastCall === undefined && timestamps.length === 0) {
					continue;
				}
				const existing = states.get(key);
				states.set(key, {
					active: existing?.active ?? 0,
					lastCall,
					cooldownUntil: undefined,
					timestamps,
					windowMs: undefined,
				});
			}
		},
	};
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false;
	}
	return typeof (value as { then?: unknown }).then === 'function';
}

/**
 * Enforces runtime wall-time (`timeoutMs`) and UTF-8 output byte size
 * (`maxOutputBytes`) ceilings on an async capability invocation.
 */
export async function enforceCeilings<T>(fn: (signal: AbortSignal) => Promise<T> | T, ceilings?: CeilingOptions): Promise<T> {
	const timeoutMs = ceilings?.timeoutMs;
	if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > Number.MAX_SAFE_INTEGER)) {
		throw new RangeError(`Invalid timeoutMs (${timeoutMs}): expected a positive finite number.`);
	}
	const maxOutputBytes = ceilings?.maxOutputBytes;
	if (maxOutputBytes !== undefined && (!Number.isFinite(maxOutputBytes) || maxOutputBytes < 0 || maxOutputBytes > Number.MAX_SAFE_INTEGER)) {
		throw new RangeError(`Invalid maxOutputBytes (${maxOutputBytes}): expected a non-negative finite number.`);
	}

	const controller = new AbortController();
	const externalSignal = ceilings?.signal;
	let onExternalAbort: (() => void) | undefined;

	if (externalSignal) {
		if (externalSignal.aborted) {
			controller.abort(externalSignal.reason);
		} else {
			onExternalAbort = () => controller.abort(externalSignal.reason);
			externalSignal.addEventListener('abort', onExternalAbort, { once: true });
		}
	}

	let done = false;
	let timedOut = false;
	let timeoutError: GuardError | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let awaited = false;

	const startedAt = timeoutMs !== undefined ? Date.now() : 0;
	const triggerTimeout = (): GuardError => {
		const err = new GuardError('graft_timeout', `Capability call timed out after ${timeoutMs} ms.`);
		timedOut = true;
		timeoutError = err;
		controller.abort(err);
		return err;
	};

	let result: T;
	try {
		let raw: Promise<T> | T;
		let syncThrew = false;
		let syncError: unknown;
		try {
			raw = fn(controller.signal);
		} catch (error) {
			syncThrew = true;
			syncError = error;
			raw = undefined as T;
		}

		if (timeoutMs !== undefined) {
			const elapsed = Math.max(0, Date.now() - startedAt);
			if (elapsed >= timeoutMs) {
				if (!syncThrew) {
					Promise.resolve(raw).catch(() => undefined);
				}
				throw triggerTimeout();
			}
			if (syncThrew) {
				throw syncError;
			}
			if (!isPromiseLike<T>(raw)) {
				result = raw;
			} else {
				awaited = true;
				const runPromise = Promise.resolve(raw);
				const limit = timeoutMs;
				const remainingMs = limit - elapsed;
				const timeoutPromise = new Promise<never>((_, reject) => {
					let remaining = remainingMs;
					const fire = () => {
						if (done) {
							return;
						}
						timedOut = true;
						timeoutError = new GuardError('graft_timeout', `Capability call timed out after ${limit} ms.`);
						reject(timeoutError);
						controller.abort(timeoutError);
					};
					const schedule = () => {
						if (done) {
							return;
						}
						if (remaining <= MAX_TIMEOUT_MS) {
							timer = setTimeout(fire, remaining);
							return;
						}
						remaining -= MAX_TIMEOUT_MS;
						timer = setTimeout(schedule, MAX_TIMEOUT_MS);
					};
					schedule();
				});
				// Suppress unhandled rejection from the losing branch after timeout settles.
				runPromise.catch(() => undefined);
				result = await Promise.race([runPromise, timeoutPromise]);
			}
		} else {
			if (syncThrew) {
				throw syncError;
			}
			result = await Promise.resolve(raw);
		}
	} catch (error) {
		if (timedOut && timeoutError) {
			throw timeoutError;
		}
		throw error;
	} finally {
		done = true;
		if (timer !== undefined) {
			clearTimeout(timer);
		}
		if (externalSignal && onExternalAbort) {
			externalSignal.removeEventListener('abort', onExternalAbort);
		}
	}

	if (timedOut && timeoutError) {
		throw timeoutError;
	}
	if (awaited && timeoutMs !== undefined && !timedOut && Date.now() - startedAt >= timeoutMs) {
		throw triggerTimeout();
	}

	if (maxOutputBytes !== undefined) {
		const bytes = measureOutputBytes(result, maxOutputBytes);
		if (bytes > maxOutputBytes) {
			throw new GuardError(
				'graft_output_too_large',
				`Capability output (${bytes} bytes) exceeded the ${maxOutputBytes}-byte limit.`,
			);
		}
	}

	return result;
}

function measureOutputBytes(value: unknown, maxOutputBytes?: number): number {
	if (value === undefined) {
		return 0;
	}
	if (typeof value === 'string') {
		if (maxOutputBytes !== undefined && value.length > maxOutputBytes) {
			return value.length;
		}
		return encoder.encode(value).byteLength;
	}
	if (
		value instanceof Uint8Array ||
		value instanceof ArrayBuffer ||
		ArrayBuffer.isView(value) ||
		(typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
	) {
		return value.byteLength;
	}
	const serialized = JSON.stringify(value);
	if (serialized === undefined) {
		return 0;
	}
	if (maxOutputBytes !== undefined && serialized.length > maxOutputBytes) {
		return serialized.length;
	}
	return encoder.encode(serialized).byteLength;
}
