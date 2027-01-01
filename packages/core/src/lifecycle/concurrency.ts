import type { Diagnostic } from '../diagnostics.ts';

/**
 * Current stored version/hash of a spec in a host.
 */
export interface OptimisticConcurrencyCurrent {
	/** Monotonic integer version number of the stored spec (when host tracks numeric versions). */
	version?: number;
	/** Content hash (`sha256:...`) of the stored spec source. */
	hash?: string;
}

/**
 * Expected base version/hash that an incoming edit was authored against.
 */
export interface OptimisticConcurrencyExpected {
	/** Expected version the writer based their edit on. */
	baseVersion?: number;
	/** Expected spec hash the writer based their edit on. */
	baseHash?: string;
}

export interface OptimisticConcurrencyResult {
	ok: boolean;
	/** Present when `ok` is false (`code: 'spec-version-conflict'` or `'spec-base-required'`). */
	diagnostic?: Diagnostic;
	current: OptimisticConcurrencyCurrent;
	expected: OptimisticConcurrencyExpected;
}

/**
 * Pure, host-agnostic optimistic concurrency check for spec edits.
 * - If neither `baseVersion` nor `baseHash` is supplied, returns `{ ok: true }` unless
 *   `{ requireBase: true }` is passed (returning `spec-base-required`).
 * - If `baseVersion` is supplied and differs from `current.version` (or `current.version` is undefined),
 *   returns `{ ok: false }` with `spec-version-conflict`.
 * - If `baseHash` is supplied and differs from `current.hash` (or `current.hash` is undefined),
 *   returns `{ ok: false }` with `spec-version-conflict`.
 * - When both `baseVersion` and `baseHash` are supplied, both must match.
 */
export function checkOptimisticConcurrency(
	current: OptimisticConcurrencyCurrent,
	expected: OptimisticConcurrencyExpected,
	options?: { requireBase?: boolean; specId?: string },
): OptimisticConcurrencyResult {
	const label = options?.specId ? `Spec "${options.specId}"` : 'Spec';
	const hasBaseVersion = expected.baseVersion !== undefined;
	const hasBaseHash = expected.baseHash !== undefined;
	const hasValidBase =
		(typeof expected.baseVersion === 'number' && Number.isFinite(expected.baseVersion)) ||
		typeof expected.baseHash === 'string';

	if (!hasBaseVersion && !hasBaseHash) {
		if (options?.requireBase) {
			return {
				ok: false,
				diagnostic: {
					severity: 'error',
					code: 'spec-base-required',
					message: `${label} edit requires baseVersion or baseHash to prevent concurrent overwrites.`,
				},
				current,
				expected,
			};
		}
		return { ok: true, current, expected };
	}

	const mismatches: string[] = [];
	if (hasBaseVersion) {
		const expectedValid = typeof expected.baseVersion === 'number' && Number.isFinite(expected.baseVersion);
		const currentValid = typeof current.version === 'number' && Number.isFinite(current.version);
		if (!expectedValid || !currentValid || expected.baseVersion !== current.version) {
			mismatches.push(`expected version ${String(expected.baseVersion)}, current is ${currentValid ? current.version : 'unset'}`);
		}
	}
	if (hasBaseHash) {
		const expectedValid = typeof expected.baseHash === 'string';
		const currentValid = typeof current.hash === 'string';
		if (!expectedValid || !currentValid || expected.baseHash !== current.hash) {
			mismatches.push(`expected hash ${String(expected.baseHash)}, current is ${currentValid ? current.hash : 'unset'}`);
		}
	}

	if (mismatches.length > 0) {
		return {
			ok: false,
			diagnostic: {
				severity: 'error',
				code: 'spec-version-conflict',
				message: `${label} was modified concurrently (${mismatches.join('; ')}). Reload the latest version before saving.`,
			},
			current,
			expected,
		};
	}

	if (options?.requireBase && !hasValidBase) {
		return {
			ok: false,
			diagnostic: {
				severity: 'error',
				code: 'spec-base-required',
				message: `${label} edit requires baseVersion or baseHash to prevent concurrent overwrites.`,
			},
			current,
			expected,
		};
	}

	return { ok: true, current, expected };
}
