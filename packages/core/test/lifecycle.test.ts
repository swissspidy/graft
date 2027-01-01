import { describe, expect, it } from 'vitest';
import { checkOptimisticConcurrency, nextSpecState, specEvents, specLifecycle, type SpecState } from '../src/index.ts';
import { checkOptimisticConcurrency as runtimeCheckOptimisticConcurrency } from '../src/runtime.ts';

describe('spec lifecycle', () => {
	it('follows the happy path and the approval path', () => {
		expect(nextSpecState('draft', 'submit')).toBe('building');
		expect(nextSpecState('building', 'verified_within_grant')).toBe('active');
		expect(nextSpecState('building', 'verified_needs_grant')).toBe('needs_approval');
		expect(nextSpecState('needs_approval', 'approve')).toBe('active');
		expect(nextSpecState('active', 'supersede')).toBe('superseded');
	});

	it('rejects events that are not allowed', () => {
		expect(nextSpecState('draft', 'approve')).toBeUndefined();
		expect(nextSpecState('superseded', 'host_changed')).toBeUndefined();
		expect(specEvents('archived')).toEqual([]);
	});

	it('only uses declared states and reaches every state from the initial one', () => {
		const states = Object.keys(specLifecycle.states) as SpecState[];
		const reached = new Set<SpecState>([specLifecycle.initial]);
		for (let changed = true; changed; ) {
			changed = false;
			for (const t of specLifecycle.transitions) {
				expect(states).toContain(t.from);
				expect(states).toContain(t.to);
				if (reached.has(t.from) && !reached.has(t.to)) {
					reached.add(t.to);
					changed = true;
				}
			}
		}
		expect([...reached].sort()).toEqual([...states].sort());
	});

	it('is deterministic: one target per state and event', () => {
		const keys = specLifecycle.transitions.map((t) => `${t.from}:${t.event}`);
		expect(new Set(keys).size).toBe(keys.length);
	});
});

describe('optimistic concurrency', () => {
	it('allows edits without base expectations by default and rejects them when requireBase is true', () => {
		const allowed = checkOptimisticConcurrency({ version: 2, hash: 'sha256:abc' }, {});
		expect(allowed.ok).toBe(true);
		expect(allowed.diagnostic).toBeUndefined();

		const required = checkOptimisticConcurrency({ version: 2, hash: 'sha256:abc' }, {}, { requireBase: true, specId: 'task-queue' });
		expect(required.ok).toBe(false);
		expect(required.diagnostic).toMatchObject({
			severity: 'error',
			code: 'spec-base-required',
		});
		expect(required.diagnostic?.message).toContain('task-queue');
		expect(runtimeCheckOptimisticConcurrency).toBe(checkOptimisticConcurrency);
	});

	it('accepts matching baseVersion and/or baseHash', () => {
		expect(checkOptimisticConcurrency({ version: 3 }, { baseVersion: 3 }).ok).toBe(true);
		expect(checkOptimisticConcurrency({ hash: 'sha256:111' }, { baseHash: 'sha256:111' }).ok).toBe(true);
		expect(checkOptimisticConcurrency({ version: 3, hash: 'sha256:111' }, { baseVersion: 3, baseHash: 'sha256:111' }).ok).toBe(true);
	});

	it('rejects stale baseVersion, stale baseHash, missing current fields, or partial mismatch when both are supplied', () => {
		const staleVersion = checkOptimisticConcurrency({ version: 4, hash: 'sha256:111' }, { baseVersion: 3 }, { specId: 'board' });
		expect(staleVersion.ok).toBe(false);
		expect(staleVersion.diagnostic).toMatchObject({ severity: 'error', code: 'spec-version-conflict' });
		expect(staleVersion.diagnostic?.message).toContain('board');

		const missingCurrentVersion = checkOptimisticConcurrency({}, { baseVersion: 1 });
		expect(missingCurrentVersion.ok).toBe(false);
		expect(missingCurrentVersion.diagnostic?.code).toBe('spec-version-conflict');

		const staleHash = checkOptimisticConcurrency({ hash: 'sha256:222' }, { baseHash: 'sha256:111' });
		expect(staleHash.ok).toBe(false);
		expect(staleHash.diagnostic?.code).toBe('spec-version-conflict');

		const missingCurrentHash = checkOptimisticConcurrency({ version: 1 }, { baseHash: 'sha256:111' });
		expect(missingCurrentHash.ok).toBe(false);
		expect(missingCurrentHash.diagnostic?.code).toBe('spec-version-conflict');

		// Both provided: version matches, hash differs -> must conflict.
		const partialMismatch = checkOptimisticConcurrency({ version: 3, hash: 'sha256:new' }, { baseVersion: 3, baseHash: 'sha256:old' });
		expect(partialMismatch.ok).toBe(false);
		expect(partialMismatch.diagnostic?.code).toBe('spec-version-conflict');
	});

	it('fails closed on runtime null, NaN, Infinity, or non-string base values even with requireBase', () => {
		const nullVersion = checkOptimisticConcurrency(
			{ version: null as unknown as number },
			{ baseVersion: null as unknown as number },
			{ requireBase: true },
		);
		expect(nullVersion.ok).toBe(false);
		expect(nullVersion.diagnostic?.code).toBe('spec-version-conflict');

		const nullHash = checkOptimisticConcurrency(
			{ hash: null as unknown as string },
			{ baseHash: null as unknown as string },
			{ requireBase: true },
		);
		expect(nullHash.ok).toBe(false);
		expect(nullHash.diagnostic?.code).toBe('spec-version-conflict');

		const nanVersion = checkOptimisticConcurrency({ version: 1 }, { baseVersion: Number.NaN });
		expect(nanVersion.ok).toBe(false);
		expect(nanVersion.diagnostic?.code).toBe('spec-version-conflict');

		const infVersion = checkOptimisticConcurrency({ version: Number.POSITIVE_INFINITY }, { baseVersion: Number.POSITIVE_INFINITY });
		expect(infVersion.ok).toBe(false);
		expect(infVersion.diagnostic?.code).toBe('spec-version-conflict');

		// Falsy version 0 still succeeds cleanly.
		expect(checkOptimisticConcurrency({ version: 0 }, { baseVersion: 0 }, { requireBase: true }).ok).toBe(true);
	});
});

