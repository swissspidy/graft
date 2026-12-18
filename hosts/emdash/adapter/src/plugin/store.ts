import { extractRefs, hashSpec, nextSpecState, validateBuild, validateSpec, verificationProblem, type Build, type Diagnostic, type SpecEvent, type SpecState, type Surface, type Verification } from '@swissspidy/graft-core';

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
	set(key: string, value: unknown): Promise<void>;
	delete(key: string): Promise<boolean>;
	list(prefix?: string): Promise<Array<{ key: string; value: unknown }>>;
}

export class StoreError extends Error {
	constructor(
		message: string,
		readonly diagnostics: Diagnostic[] = [],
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
const MAX_VERSIONS = 25;
export const MAX_AUDIT_ENTRIES = 100;
const AUDIT_KEY = 'audit:refusals';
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

/** Reads the gateway's latest refusals, oldest first. */
export async function readAuditLog(kv: KV): Promise<AuditEntry[]> {
	const stored = await kv.get<unknown>(AUDIT_KEY);
	if (!Array.isArray(stored)) {
		return [];
	}
	return stored
		.filter(isAuditEntry)
		.slice(-MAX_AUDIT_ENTRIES)
		.map(({ time, user, role, spec, capability, code }): AuditEntry => ({ time, user, role, spec, capability, code }));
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
	const existing = await readAuditLog(kv);
	const trimmed = [...existing, next].slice(-limit);
	await kv.set(AUDIT_KEY, trimmed);
}

/** Scopes a build needs, from the capabilities it actually uses. */
export function buildScopes(build: Build, surface: Surface): string[] {
	const refs = extractRefs(build, surface);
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

export function createStore(kv: KV, surface: () => Promise<Surface>) {
	const read = async (id: string) => kv.get<SpecRecord>(key(id));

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
	 * A build that passed its checks for this spec version on the current
	 * surface goes live when the grant covers it, else waits for approval.
	 * Anything else leaves the version a draft.
	 */
	const settle = async (record: SpecRecord, version: Version, verification: Verification, current: Surface) => {
		// The record must name this version's build: a verification of any other build, or of
		// this one before it was changed, leaves the version a draft.
		const verified =
			version.build !== undefined &&
			version.build.surface.hash === current.hash &&
			version.build.spec.hash === version.specHash &&
			verification.surface?.hash === current.hash &&
			!(await verificationProblem(verification, version.build));
		if (!verified) {
			return;
		}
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
			const record: SpecRecord = (await read(spec.manifest.id)) ?? { id: spec.manifest.id, title: spec.title, versions: [], grant: [] };
			if (record.versions.length >= MAX_VERSIONS) {
				throw new StoreError(`A customization keeps at most ${MAX_VERSIONS} versions.`);
			}
			record.title = spec.title;
			const version: Version = { n: (record.versions.at(-1)?.n ?? 0) + 1, source: input.source, specHash, state: 'draft', scopes: [], createdAt: new Date().toISOString() };
			record.versions.push(version);

			if (input.build !== undefined) {
				const result = await validateBuild(input.build, current, { spec: { spec, hash: specHash } });
				if (!result.ok || !result.build) {
					throw new StoreError('The build is not valid for this spec and site.', result.diagnostics);
				}
				version.build = result.build;
				version.scopes = buildScopes(result.build, current);
				if (input.verification) {
					await settle(record, version, input.verification, current);
				}
			}
			await kv.set(key(record.id), record);
			return { record, version };
		},

		/**
		 * Adds a verification to a draft version that has a build (for
		 * example one verified by `graft site verify`).
		 */
		async attach(id: string, n: number, verification: Verification): Promise<{ record: SpecRecord; version: Version }> {
			const record = await read(id);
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
			await settle(record, version, verification, await surface());
			await kv.set(key(id), record);
			return { record, version };
		},

		/** Approves the pending version: its scopes become the grant and it goes live. */
		async approve(id: string, versionNumber?: number): Promise<SpecRecord> {
			const record = await read(id);
			const version = record && pendingVersion(record);
			if (!record || !version) {
				throw new StoreError(
					versionNumber !== undefined ? `Version ${versionNumber} of "${id}" is not waiting for approval.` : `"${id}" has nothing waiting for approval.`,
				);
			}
			if (versionNumber !== undefined && version.n !== versionNumber) {
				throw new StoreError(`Version ${versionNumber} of "${id}" is no longer the version waiting for approval (version ${version.n} is).`);
			}
			activate(record, version, 'approve');
			await kv.set(key(id), record);
			return record;
		},

		/** Declines the pending version back to draft without affecting an active version. */
		async decline(id: string, versionNumber?: number): Promise<SpecRecord> {
			const record = await read(id);
			const version = record && pendingVersion(record);
			if (!record || !version) {
				throw new StoreError(
					versionNumber !== undefined ? `Version ${versionNumber} of "${id}" is not waiting for approval.` : `"${id}" has nothing waiting for approval.`,
				);
			}
			if (versionNumber !== undefined && version.n !== versionNumber) {
				throw new StoreError(`Version ${versionNumber} of "${id}" is no longer the version waiting for approval (version ${version.n} is).`);
			}
			transition(version, 'decline');
			await kv.set(key(id), record);
			return record;
		},

		async archive(id: string, versionNumber?: number): Promise<SpecRecord> {
			const record = await read(id);
			const version = record && archivableVersion(record);
			if (!record || !version) {
				throw new StoreError(`"${id}" is not active.`);
			}
			if (versionNumber !== undefined && version.n !== versionNumber) {
				throw new StoreError(`Version ${versionNumber} of "${id}" is no longer the ${version.state} version (version ${version.n} is).`);
			}
			transition(version, 'archive');
			record.grant = [];
			await kv.set(key(id), record);
			return record;
		},

		async auditLog(): Promise<AuditEntry[]> {
			return readAuditLog(kv);
		},
	};
}

export type Store = ReturnType<typeof createStore>;
