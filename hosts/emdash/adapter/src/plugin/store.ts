import { extractRefs, hashSpec, nextSpecState, validateBuild, validateSpec, verificationProblem, type Build, type Diagnostic, type SpecEvent, type SpecState, type Surface, type Verification } from '@swissspidy/graft-core';
import { emdashA2UIFormat } from '../host/a2ui.ts';

/**
 * Customizations, stored in the plugin's KV. One record per spec id, with
 * its versions; each version moves through the shared lifecycle table
 * (schemas/spec-lifecycle.json). Only administrators write here (the
 * routes require plugins:manage), so every spec is site-wide.
 */

export interface Version {
	n: number;
	source: string;
	specHash: string;
	state: SpecState;
	build?: Build;
	verification?: Verification;
	/** Scopes the build needs, derived from its content, never taken from it. */
	scopes: string[];
	createdAt: string;
}

export interface SpecRecord {
	id: string;
	title: string;
	versions: Version[];
	/** Scopes an administrator approved for this customization. */
	grant: string[];
}

export interface KV {
	get<T>(key: string): Promise<T | null>;
	getVersioned<T>(key: string): Promise<{ value: T; revision: string } | null>;
	compareAndSet(key: string, expectedRevision: string | null, value: unknown): Promise<{ applied: true; revision: string } | { applied: false }>;
	set(key: string, value: unknown): Promise<void>;
	delete(key: string): Promise<boolean>;
	list(prefix?: string): Promise<Array<{ key: string; value: unknown }>>;
}

export class StoreError extends Error {
	constructor(
		message: string,
		readonly diagnostics: Diagnostic[] = [],
		readonly status: 400 | 409 = 400,
	) {
		super(message);
		this.name = 'StoreError';
	}
}

export interface AuditEntry {
	time: string;
	user: string;
	role: number;
	spec: string;
	capability: string;
	code: string;
}

const MAX_SOURCE = 20_000;
export const MAX_VERSIONS = 25;
export const MAX_AUDIT_ENTRIES = 100;
const MAX_CAS_ATTEMPTS = 12;
const AUDIT_KEY = 'audit:refusals';
const TERMINAL_STATES = new Set<SpecState>(['superseded', 'archived', 'rejected']);
const key = (id: string) => `spec:${id}`;

function isAuditEntry(value: unknown): value is AuditEntry {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const entry = value as Record<string, unknown>;
	return (
		Object.hasOwn(entry, 'time') &&
		typeof entry.time === 'string' &&
		Object.hasOwn(entry, 'user') &&
		typeof entry.user === 'string' &&
		Object.hasOwn(entry, 'role') &&
		typeof entry.role === 'number' &&
		Object.hasOwn(entry, 'spec') &&
		typeof entry.spec === 'string' &&
		Object.hasOwn(entry, 'capability') &&
		typeof entry.capability === 'string' &&
		Object.hasOwn(entry, 'code') &&
		typeof entry.code === 'string'
	);
}

function sanitizeAuditEntries(stored: unknown): AuditEntry[] {
	if (!Array.isArray(stored)) {
		return [];
	}
	return stored
		.filter(isAuditEntry)
		.slice(-MAX_AUDIT_ENTRIES)
		.map(({ time, user, role, spec, capability, code }): AuditEntry => ({ time, user, role, spec, capability, code }));
}

/** Reads the gateway's latest refusals, oldest first. */
export async function readAuditLog(kv: KV): Promise<AuditEntry[]> {
	return sanitizeAuditEntries(await kv.get<unknown>(AUDIT_KEY));
}

/** Records a gateway refusal in a bounded KV log, evicting the oldest entries past the cap. */
export async function recordAuditRefusal(
	kv: KV,
	entry: Omit<AuditEntry, 'time'> & { time?: string },
	maxEntries = MAX_AUDIT_ENTRIES,
): Promise<void> {
	const limit = Math.max(1, Math.min(Number.isFinite(maxEntries) ? Math.floor(maxEntries) : MAX_AUDIT_ENTRIES, MAX_AUDIT_ENTRIES));
	const next: AuditEntry = {
		time: entry.time ?? new Date().toISOString(),
		user: String(entry.user).slice(0, 64),
		role: entry.role,
		spec: String(entry.spec).slice(0, 63),
		capability: String(entry.capability).slice(0, 100),
		code: String(entry.code).slice(0, 64),
	};
	for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
		const current = await kv.getVersioned<unknown>(AUDIT_KEY);
		const trimmed = [...sanitizeAuditEntries(current?.value), next].slice(-limit);
		const write = await kv.compareAndSet(AUDIT_KEY, current?.revision ?? null, trimmed);
		if (write.applied) {
			return;
		}
	}
	throw new StoreError('Could not record the audit entry because the log changed at the same time. Try again.', [], 409);
}

/** Scopes a build needs, from the capabilities it actually uses. */
export function buildScopes(build: Build, surface: Surface): string[] {
	const refs = extractRefs(build, surface, emdashA2UIFormat);
	return [...new Set(refs.capabilities.flatMap((name) => (Object.hasOwn(surface.capabilities, name) ? surface.capabilities[name]!.scopes : [])))].sort();
}

function transition(version: Version, event: SpecEvent): void {
	const next = nextSpecState(version.state, event);
	if (!next) {
		throw new StoreError(`Version ${version.n} is ${version.state}; "${event}" is not allowed.`);
	}
	version.state = next;
}

export const activeVersion = (record: SpecRecord) => record.versions.find((v) => v.state === 'active');
export const pendingVersion = (record: SpecRecord) => [...record.versions].reverse().find((v) => v.state === 'needs_approval');
export const archivableVersion = (record: SpecRecord) => activeVersion(record) ?? [...record.versions].reverse().find((v) => v.state === 'suspended');
/** A draft only retains a passing verification after being declined (the shared lifecycle maps decline to draft). */
export const isDeclinedDraft = (version: Version) => version.state === 'draft' && version.verification?.passed === true;

/** Oldest version that may be dropped at MAX_VERSIONS without removing live, suspended, pending or in-flight work. */
function evictableVersionIndex(versions: Version[]): number {
	const terminal = versions.findIndex((v) => TERMINAL_STATES.has(v.state));
	if (terminal !== -1) {
		return terminal;
	}
	const declined = versions.findIndex(isDeclinedDraft);
	if (declined !== -1) {
		return declined;
	}
	return versions.findIndex((v) => v.state === 'draft');
}

async function isVerifiedFor(build: Build, specHash: string, verification: Verification, current: Surface): Promise<boolean> {
	// The record must name this version's build: a verification of any other build, or of
	// this one before it was changed, leaves the version a draft.
	return (
		build.surface.hash === current.hash &&
		build.spec.hash === specHash &&
		verification.surface?.hash === current.hash &&
		!(await verificationProblem(verification, build))
	);
}

export function createStore(kv: KV, surface: () => Promise<Surface>) {
	const read = async (id: string) => kv.get<SpecRecord>(key(id));

	const update = async <T>(id: string, mutate: (record: SpecRecord | null) => Promise<{ record: SpecRecord; result: T }> | { record: SpecRecord; result: T }): Promise<T> => {
		for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
			const current = await kv.getVersioned<SpecRecord>(key(id));
			const { record, result } = await mutate(current ? current.value : null);
			const write = await kv.compareAndSet(key(id), current?.revision ?? null, record);
			if (write.applied) {
				return result;
			}
		}
		throw new StoreError(`"${id}" was changed at the same time. Try again.`, [], 409);
	};

	/** Makes `version` the active one; the previous active version is superseded. */
	const activate = (record: SpecRecord, version: Version, event: SpecEvent) => {
		const previous = activeVersion(record);
		transition(version, event);
		if (previous && previous !== version) {
			transition(previous, 'supersede');
		}
		// Older versions still waiting for approval go back to drafts: approving one later would put it over this newer one.
		for (const older of record.versions) {
			if (older.n < version.n && older.state === 'needs_approval') {
				transition(older, 'decline');
			}
		}
		record.grant = [...new Set(version.scopes)].sort();
	};

	/**
	 * Applies a verified check record: the version goes live when the grant
	 * covers its scopes, else waits for approval.
	 */
	const applyVerification = (record: SpecRecord, version: Version, verification: Verification) => {
		version.verification = verification;
		transition(version, 'submit');
		if (version.scopes.every((scope) => record.grant.includes(scope))) {
			activate(record, version, 'verified_within_grant');
		} else {
			transition(version, 'verified_needs_grant');
		}
	};

	return {
		read,

		async list(): Promise<SpecRecord[]> {
			return (await kv.list('spec:')).map((entry) => entry.value as SpecRecord).sort((a, b) => a.id.localeCompare(b.id));
		},

		/**
		 * Stores a new version of a spec, with a build and its verification
		 * when there is one. A build that passed its checks on the current
		 * surface goes live when the grant covers it, else it waits for
		 * approval; anything else is kept as a draft.
		 */
		async put(input: { source: string; build?: unknown; verification?: Verification }): Promise<{ record: SpecRecord; version: Version }> {
			if (input.source.length > MAX_SOURCE) {
				throw new StoreError(`Specs are limited to ${MAX_SOURCE} characters.`);
			}
			const current = await surface();
			const validation = validateSpec(input.source, { surface: current });
			if (!validation.ok || !validation.spec) {
				throw new StoreError('The spec is not valid for this site.', validation.diagnostics);
			}
			const spec = validation.spec;
			const specHash = await hashSpec(input.source);

			// Validate before reading the record so slow checks do not hold a stale snapshot or repeat on retry.
			let validatedBuild: Build | undefined;
			let scopes: string[] = [];
			let verified = false;
			if (input.build !== undefined) {
				const result = await validateBuild(input.build, current, { format: emdashA2UIFormat, spec: { spec, hash: specHash } });
				if (!result.ok || !result.build) {
					throw new StoreError('The build is not valid for this spec and site.', result.diagnostics);
				}
				validatedBuild = result.build;
				scopes = buildScopes(result.build, current);
				if (input.verification) {
					verified = await isVerifiedFor(validatedBuild, specHash, input.verification, current);
				}
			}

			return update(spec.manifest.id, (existing) => {
				const record: SpecRecord = existing ?? { id: spec.manifest.id, title: spec.title, versions: [], grant: [] };
				// Allocate before evicting so version numbers stay strictly monotonic even if the newest draft is dropped.
				const n = (record.versions.at(-1)?.n ?? 0) + 1;
				while (record.versions.length >= MAX_VERSIONS) {
					const drop = evictableVersionIndex(record.versions);
					if (drop === -1) {
						throw new StoreError(`A customization keeps at most ${MAX_VERSIONS} versions.`);
					}
					record.versions.splice(drop, 1);
				}
				record.title = spec.title;
				const version: Version = {
					n,
					source: input.source,
					specHash,
					state: 'draft',
					...(validatedBuild !== undefined ? { build: validatedBuild } : {}),
					scopes: [...scopes],
					createdAt: new Date().toISOString(),
				};
				record.versions.push(version);
				if (verified && input.verification) {
					applyVerification(record, version, input.verification);
				}
				return { record, result: { record, version } };
			});
		},

		/**
		 * Adds a verification to a draft version that has a build (for
		 * example one verified by `graft site verify`).
		 */
		async attach(id: string, n: number, verification: Verification): Promise<{ record: SpecRecord; version: Version }> {
			const current = await surface();
			return update(id, async (record) => {
				const version = record?.versions.find((v) => v.n === n);
				if (!record || !version) {
					throw new StoreError(`"${id}" has no version ${n}.`);
				}
				if (version.state !== 'draft' || !version.build) {
					throw new StoreError(`Version ${n} of "${id}" is ${version.state}${version.build ? '' : ' without a build'}; only built drafts take a verification.`);
				}
				// An older draft (one declined when a newer version went live, say) does not come back over that newer one.
				const live = activeVersion(record);
				if (live && live.n > version.n) {
					throw new StoreError(`Version ${live.n} of "${id}" is live; version ${n} is older and cannot replace it. Install it again as a new version.`);
				}
				// A draft that already holds a passing verification for its build was declined; keep it out of the approval queue.
				if (version.verification?.passed && !(await verificationProblem(version.verification, version.build))) {
					throw new StoreError(`Version ${n} of "${id}" was already verified and declined. Install it again as a new version.`);
				}
				if (await isVerifiedFor(version.build, version.specHash, verification, current)) {
					applyVerification(record, version, verification);
				}
				return { record, result: { record, version } };
			});
		},

		/** Approves the pending version: its scopes become the grant and it goes live. */
		async approve(id: string, versionNumber?: number): Promise<SpecRecord> {
			let target = versionNumber;
			return update(id, (record) => {
				const version = record && pendingVersion(record);
				if (!record || !version) {
					throw new StoreError(
						target !== undefined ? `Version ${target} of "${id}" is not waiting for approval.` : `"${id}" has nothing waiting for approval.`,
					);
				}
				if (target !== undefined && version.n !== target) {
					throw new StoreError(`Version ${target} of "${id}" is no longer the version waiting for approval (version ${version.n} is).`);
				}
				// Pin the first observed version so a CAS retry cannot approve a different pending version.
				target = version.n;
				activate(record, version, 'approve');
				return { record, result: record };
			});
		},

		/** Declines the pending version back to draft without affecting an active version. */
		async decline(id: string, versionNumber?: number): Promise<SpecRecord> {
			let target = versionNumber;
			return update(id, (record) => {
				const version = record && pendingVersion(record);
				if (!record || !version) {
					throw new StoreError(
						target !== undefined ? `Version ${target} of "${id}" is not waiting for approval.` : `"${id}" has nothing waiting for approval.`,
					);
				}
				if (target !== undefined && version.n !== target) {
					throw new StoreError(`Version ${target} of "${id}" is no longer the version waiting for approval (version ${version.n} is).`);
				}
				target = version.n;
				transition(version, 'decline');
				return { record, result: record };
			});
		},

		async archive(id: string, versionNumber?: number): Promise<SpecRecord> {
			let target = versionNumber;
			return update(id, (record) => {
				const version = record && archivableVersion(record);
				if (!record || !version) {
					throw new StoreError(`"${id}" is not active.`);
				}
				if (target !== undefined && version.n !== target) {
					throw new StoreError(`Version ${target} of "${id}" is no longer the ${version.state} version (version ${version.n} is).`);
				}
				target = version.n;
				transition(version, 'archive');
				record.grant = [];
				return { record, result: record };
			});
		},

		async auditLog(): Promise<AuditEntry[]> {
			return readAuditLog(kv);
		},
	};
}

export type Store = ReturnType<typeof createStore>;
