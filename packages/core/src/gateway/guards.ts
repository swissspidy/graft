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

export interface GuardTracker {
	/**
	 * Atomically checks all declared guards for `key` and records the call
	 * (including acquiring a concurrency slot when `maxConcurrency` is set)
	 * ONLY when every guard passes. Returns a structured refusal without
	 * mutating cooldown, rate-limit, or concurrency state when blocked.
	 */
	checkGuards(key: string, guards: CapabilityGuards | undefined, options?: GuardCheckOptions): GuardRefusal | undefined;
	/** Releases one in-flight concurrency slot for `key`, floored at 0. */
	releaseConcurrency(key: string): void;
	/** Returns the current in-flight count for `key`. */
	activeConcurrency(key: string): number;
	/** Clears recorded state for `key`, or all keys when omitted. */
	reset(key?: string): void;
}

export interface CeilingOptions {
	/** Maximum wall-time in milliseconds before aborting with `graft_timeout`. */
	timeoutMs?: number;
	/** Maximum UTF-8 output size in bytes before rejecting with `graft_output_too_large`. */
	maxOutputBytes?: number;
	/** Optional external AbortSignal forwarded into the signal passed to `fn`. */
	signal?: AbortSignal;
}

interface KeyState {
	active: number;
	lastCall: number | undefined;
	timestamps: number[];
}

const encoder = new TextEncoder();

/**
 * Pure, zero-I/O guard tracker enforcing previewability, transient user
 * activation, max concurrency, cooldown, and sliding-window rate limits.
 */
export function createGuardTracker(options?: GuardTrackerOptions): GuardTracker {
	const clock = options?.now ?? (() => Date.now());
	const states = new Map<string, KeyState>();

	return {
		checkGuards(key: string, guards: CapabilityGuards | undefined, checkOptions?: GuardCheckOptions): GuardRefusal | undefined {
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

			if (guards.maxConcurrency !== undefined && currentActive >= guards.maxConcurrency) {
				return {
					code: 'graft_concurrency_limit',
					message: `At most ${guards.maxConcurrency} concurrent ${guards.maxConcurrency === 1 ? 'call is' : 'calls are'} allowed for this capability.`,
				};
			}

			if (
				guards.cooldownMs !== undefined &&
				guards.cooldownMs > 0 &&
				existing?.lastCall !== undefined &&
				now - existing.lastCall < guards.cooldownMs
			) {
				const retryAfterMs = Math.max(0, guards.cooldownMs - (now - existing.lastCall));
				return {
					code: 'graft_cooldown',
					message: `Wait ${retryAfterMs} ms before calling this capability again.`,
					retryAfterMs,
				};
			}

			let activeTimestamps: number[] | undefined;
			if (guards.rateLimit !== undefined) {
				const { maxCalls, windowMs } = guards.rateLimit;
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
			let state = existing;
			if (!state) {
				state = { active: 0, lastCall: undefined, timestamps: [] };
				states.set(key, state);
			}
			if (guards.maxConcurrency !== undefined) {
				state.active += 1;
			}
			if (guards.cooldownMs !== undefined) {
				state.lastCall = now;
			}
			if (activeTimestamps !== undefined) {
				state.timestamps = [...activeTimestamps, now];
			}
			return undefined;
		},

		releaseConcurrency(key: string): void {
			const state = states.get(key);
			if (state) {
				state.active = Math.max(0, state.active - 1);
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
	};
}

/**
 * Enforces runtime wall-time (`timeoutMs`) and UTF-8 output byte size
 * (`maxOutputBytes`) ceilings on an async capability invocation.
 */
export async function enforceCeilings<T>(fn: (signal: AbortSignal) => Promise<T> | T, ceilings?: CeilingOptions): Promise<T> {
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

	let timedOut = false;
	let timeoutError: GuardError | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	let runPromise: Promise<T>;
	try {
		runPromise = Promise.resolve(fn(controller.signal));
	} catch (error) {
		runPromise = Promise.reject(error);
	}
	let result: T;
	try {
		if (ceilings?.timeoutMs !== undefined) {
			const limit = ceilings.timeoutMs;
			const timeoutPromise = new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					timedOut = true;
					timeoutError = new GuardError('graft_timeout', `Capability call timed out after ${limit} ms.`);
					reject(timeoutError);
					controller.abort(timeoutError);
				}, limit);
			});
			// Suppress unhandled rejection from the losing branch after timeout settles.
			runPromise.catch(() => undefined);
			result = await Promise.race([runPromise, timeoutPromise]);
		} else {
			result = await runPromise;
		}
	} catch (error) {
		if (timedOut && timeoutError) {
			throw timeoutError;
		}
		throw error;
	} finally {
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

	if (ceilings?.maxOutputBytes !== undefined) {
		const bytes = measureOutputBytes(result);
		if (bytes > ceilings.maxOutputBytes) {
			throw new GuardError(
				'graft_output_too_large',
				`Capability output (${bytes} bytes) exceeded the ${ceilings.maxOutputBytes}-byte limit.`,
			);
		}
	}

	return result;
}

function measureOutputBytes(value: unknown): number {
	if (value === undefined) {
		return 0;
	}
	if (typeof value === 'string') {
		return encoder.encode(value).byteLength;
	}
	if (value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
		return value.byteLength;
	}
	const serialized = JSON.stringify(value);
	return serialized === undefined ? 0 : encoder.encode(serialized).byteLength;
}
