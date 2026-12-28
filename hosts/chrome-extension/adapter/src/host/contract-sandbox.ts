import {
	compileSchema,
	FixtureError,
	matchesRecord,
	SandboxCallError,
	verifyBuild,
	type Build,
	type Capability,
	type JsonSchema,
	type Sandbox,
	type Spec,
	type Surface,
	type Verification,
} from '@swissspidy/graft-core';
import { browserA2UIFormat } from './a2ui.ts';
import { createCan, usableScopes } from './can.ts';
import { stripUndefined } from './gateway.ts';
import { buildRequest, CallError, checkEmptyOutput, checkOutput } from './http.ts';
import { isSafeRecordKey } from './offers.ts';
import { appModel, httpBinding } from './surface.ts';

/**
 * Browser-safe, zero-network verification sandbox for site-declared `host: browser`
 * surfaces (ADR 0024). Runs directly inside the MV3 background script, options
 * page, and unit tests without spinning up a copy of the target web app or making
 * any network calls.
 *
 * Supports both explicit contract fixtures (`slots`, `responses`, `errors`) and
 * domain collection fixtures (e.g. `issues: [...]`, `boards: [...]`), enforces
 * role-to-scope permissions, dry-runs HTTP binding path construction, projects
 * and validates outputs against declared schemas, and honors `surface.migrations`
 * rename aliases so frozen checks survive v1 -> v2 upgrades unchanged.
 */

export interface ContractCallEntry {
	user: string;
	role?: string;
	capability: string;
	kind: 'read' | 'write';
	input: unknown;
	output: unknown;
}

interface ResponseErrorSpec {
	code: string;
	message?: string;
	role?: string;
	when?: Record<string, unknown>;
}

interface ResponseRule {
	when?: Record<string, unknown>;
	role?: string;
	afterCall?: string;
	output?: unknown;
	error?: { code: string; message?: string };
	updates?: Record<string, unknown>;
	after?: Record<string, unknown>;
}

interface ResponseEnvelope {
	output?: unknown;
	error?: { code: string; message?: string };
	updates?: Record<string, unknown>;
	after?: Record<string, unknown>;
	sequence?: unknown[];
	rules?: ResponseRule[];
}

export interface ContractVerifyTarget {
	build: Build;
	spec: Spec;
	surface: Surface;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const cloneJson = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

const usableScopesForRoles = (current: Surface, roles: string[], scopeNames: string[]): Record<string, boolean> => {
	if (roles.length > 1) {
		throw new FixtureError(`Browser host viewers have at most one role (got: ${roles.join(', ')}).`);
	}
	return usableScopes(current, roles[0], scopeNames, scopeNames);
};

const RESERVED_FIXTURE_KEYS = new Set(['users', 'slots', 'slot', 'instances', 'responses', 'errors', 'mutations']);
const ENVELOPE_KEYS = new Set(['output', 'error', 'updates', 'after', 'sequence', 'rules']);
const RESPONSE_ENVELOPE_PRIMARY_KEYS = ['output', 'error', 'sequence', 'rules'] as const;
const RESPONSE_RULE_KEYS = new Set(['when', 'role', 'afterCall', 'output', 'error', 'updates', 'after']);

function isSchemaDeclaringProperty(schema: unknown, prop: string): boolean {
	if (!isRecord(schema)) {
		return false;
	}
	if (isRecord(schema.properties) && Object.hasOwn(schema.properties, prop)) {
		return true;
	}
	if (Array.isArray(schema.required) && schema.required.includes(prop)) {
		return true;
	}
	if (isRecord(schema.patternProperties)) {
		for (const pattern of Object.keys(schema.patternProperties)) {
			try {
				if (new RegExp(pattern, 'u').test(prop)) {
					return true;
				}
			} catch {
				// Ignore invalid regexes (validated elsewhere).
			}
		}
	}
	for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
		const branches = schema[key];
		if (Array.isArray(branches) && branches.some((branch) => isSchemaDeclaringProperty(branch, prop))) {
			return true;
		}
	}
	return false;
}

function schemaAcceptsProperty(schema: unknown, prop: string): boolean {
	if (!isRecord(schema)) {
		return false;
	}
	if (isSchemaDeclaringProperty(schema, prop)) {
		return true;
	}
	if (!isRecord(schema.properties) && isRecord(schema.additionalProperties)) {
		return true;
	}
	for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
		const branches = schema[key];
		if (Array.isArray(branches) && branches.some((branch) => schemaAcceptsProperty(branch, prop))) {
			return true;
		}
	}
	return false;
}

function schemaPropertyAcceptsNestedKey(schema: unknown, prop: string, nestedKey: string): boolean {
	if (!isRecord(schema)) {
		return false;
	}
	if (isRecord(schema.properties) && Object.hasOwn(schema.properties, prop)) {
		if (schemaAcceptsProperty(schema.properties[prop], nestedKey)) {
			return true;
		}
	}
	if (isRecord(schema.patternProperties)) {
		for (const [pattern, propSchema] of Object.entries(schema.patternProperties)) {
			try {
				if (new RegExp(pattern, 'u').test(prop) && schemaAcceptsProperty(propSchema, nestedKey)) {
					return true;
				}
			} catch {
				// Ignore invalid regexes (validated elsewhere).
			}
		}
	}
	if (!isRecord(schema.properties) && isRecord(schema.additionalProperties) && schemaAcceptsProperty(schema.additionalProperties, nestedKey)) {
		return true;
	}
	for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
		const branches = schema[key];
		if (Array.isArray(branches) && branches.some((branch) => schemaPropertyAcceptsNestedKey(branch, prop, nestedKey))) {
			return true;
		}
	}
	return false;
}

function isFreeformObjectSchema(schema: unknown): boolean {
	if (!isRecord(schema)) {
		return false;
	}
	if (!isRecord(schema.properties) && schema.additionalProperties !== false) {
		if (schema.type === 'object' || (Array.isArray(schema.type) && schema.type.includes('object'))) {
			return true;
		}
		if (schema.additionalProperties === true || isRecord(schema.additionalProperties)) {
			return true;
		}
	}
	for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
		const branches = schema[key];
		if (Array.isArray(branches) && branches.some((branch) => isFreeformObjectSchema(branch))) {
			return true;
		}
	}
	return false;
}

function isStrictErrorPayload(err: unknown): err is { code: string; message?: string } {
	if (!isRecord(err) || typeof err.code !== 'string' || err.code.length === 0) {
		return false;
	}
	if (err.message !== undefined && typeof err.message !== 'string') {
		return false;
	}
	return Object.keys(err).every((k) => k === 'code' || k === 'message');
}

function isStrictResponseRule(rule: unknown): rule is ResponseRule {
	if (!isRecord(rule)) {
		return false;
	}
	const keys = Object.keys(rule);
	if (keys.some((k) => !RESPONSE_RULE_KEYS.has(k))) {
		return false;
	}
	if (Object.hasOwn(rule, 'when') && !isRecord(rule.when)) {
		return false;
	}
	if (Object.hasOwn(rule, 'role') && typeof rule.role !== 'string') {
		return false;
	}
	if (Object.hasOwn(rule, 'afterCall') && typeof rule.afterCall !== 'string') {
		return false;
	}
	if (Object.hasOwn(rule, 'error') && !isStrictErrorPayload(rule.error)) {
		return false;
	}
	if (Object.hasOwn(rule, 'updates') && !isRecord(rule.updates)) {
		return false;
	}
	if (Object.hasOwn(rule, 'after') && !isRecord(rule.after)) {
		return false;
	}
	return true;
}

function isStrictEnvelopeShape(value: unknown): value is ResponseEnvelope {
	if (!isRecord(value)) {
		return false;
	}
	const keys = Object.keys(value);
	if (keys.length === 0 || keys.some((k) => !ENVELOPE_KEYS.has(k))) {
		return false;
	}
	if (!RESPONSE_ENVELOPE_PRIMARY_KEYS.some((k) => Object.hasOwn(value, k))) {
		return false;
	}
	if (Object.hasOwn(value, 'error') && !isStrictErrorPayload(value.error)) {
		return false;
	}
	if (Object.hasOwn(value, 'updates') && !isRecord(value.updates)) {
		return false;
	}
	if (Object.hasOwn(value, 'after') && !isRecord(value.after)) {
		return false;
	}
	if (Object.hasOwn(value, 'sequence') && !Array.isArray(value.sequence)) {
		return false;
	}
	if (Object.hasOwn(value, 'rules') && (!Array.isArray(value.rules) || !value.rules.every(isStrictResponseRule))) {
		return false;
	}
	return true;
}

/**
 * Checks whether `value` satisfies `declared.output` under Graft's normal output projection
 * (`checkOutput`), while requiring every specified root key to survive projection so stripped
 * envelope keys are never mistaken for a valid empty raw body.
 */
function matchesRawObjectWithKeys(declared: Capability, value: unknown, keys: string[]): boolean {
	const checked = checkOutput(declared, value);
	if (checked.problems.length > 0 || !isRecord(checked.output)) {
		return false;
	}
	return keys.every((k) => Object.hasOwn(checked.output as Record<string, unknown>, k));
}

/**
 * Checks whether `payload` is a valid unwrapped envelope payload under `declared.output`
 * without collapsing a non-empty object down to `{}` during projection (preventing broken
 * raw `{ output: ... }` fixtures on optional-`output` schemas from silently returning `{}`).
 */
function isMeaningfulEnvelopePayload(declared: Capability, payload: unknown): boolean {
	if (payload === undefined) {
		return false;
	}
	const checked = checkOutput(declared, payload);
	if (checked.problems.length > 0) {
		return false;
	}
	if (isRecord(payload) && Object.keys(payload).length > 0 && isRecord(checked.output) && Object.keys(checked.output).length === 0) {
		return false;
	}
	return true;
}

/**
 * Distinguishes fixture envelopes (`{ output, updates?, after? }`, `{ error: { code } }`,
 * `{ sequence }`, `{ rules }`) from schema-valid raw response bodies (e.g. `{ output: "ready" }`
 * or `{ error: "ready" }`).
 */
function isResponseEnvelopeFor(value: unknown, declared: Capability): value is ResponseEnvelope {
	if (!isStrictEnvelopeShape(value)) {
		return false;
	}
	const keys = Object.keys(value);

	if (keys.length === 1 && keys[0] === 'output') {
		if (schemaAcceptsProperty(declared.output, 'output')) {
			if (matchesRawObjectWithKeys(declared, value, keys)) {
				// If the caller explicitly double-wrapped `{ output: { output: ... } }` and the
				// declared `output` property does not itself accept a nested `output` key while
				// `value.output` is a valid payload for `declared.output`, unwrap as an envelope.
				if (
					isRecord(value.output) &&
					Object.hasOwn(value.output, 'output') &&
					!schemaPropertyAcceptsNestedKey(declared.output, 'output', 'output') &&
					isMeaningfulEnvelopePayload(declared, value.output)
				) {
					return true;
				}
				return false;
			}
			return isMeaningfulEnvelopePayload(declared, value.output);
		}
		// On a free-form `{ type: 'object' }` schema (no `properties` declared), if raw `{ output: inner }`
		// validates while `inner` does not (e.g. `{ output: 'ready' }`), keep it as a raw body.
		if (isFreeformObjectSchema(declared.output) && matchesRawObjectWithKeys(declared, value, keys) && !isMeaningfulEnvelopePayload(declared, value.output)) {
			return false;
		}
		return true;
	}

	if (keys.every((k) => isSchemaDeclaringProperty(declared.output, k))) {
		return !matchesRawObjectWithKeys(declared, value, keys);
	}

	if (
		keys.length === 1 &&
		keys[0] === 'sequence' &&
		(schemaAcceptsProperty(declared.output, 'sequence') || isFreeformObjectSchema(declared.output)) &&
		matchesRawObjectWithKeys(declared, value, keys)
	) {
		const seq = value.sequence as unknown[];
		if (seq.length === 0) {
			return !schemaAcceptsProperty(declared.output, 'sequence');
		}
		return seq.every((step) => isStrictEnvelopeShape(step) || isMeaningfulEnvelopePayload(declared, step));
	}

	if (
		keys.length === 1 &&
		keys[0] === 'rules' &&
		schemaAcceptsProperty(declared.output, 'rules') &&
		matchesRawObjectWithKeys(declared, value, keys)
	) {
		const rules = value.rules as ResponseRule[];
		return (
			rules.length > 0 &&
			rules.every(
				(r) =>
					Object.keys(r).length > 0 &&
					(Object.hasOwn(r, 'output') ||
						Object.hasOwn(r, 'error') ||
						Object.hasOwn(r, 'when') ||
						Object.hasOwn(r, 'role') ||
						Object.hasOwn(r, 'afterCall')),
			)
		);
	}

	return true;
}

/** Resolves a possibly-old symbol name forward through `surface.migrations` in declared order (matching core's `applyMigrations`). */
function canonicalName(surface: Surface, kind: 'slot' | 'capability', name: string): string {
	let current = name;
	const seen = new Set<string>();
	for (const m of surface.migrations ?? []) {
		if (m.op === 'rename' && m.kind === kind && m.from === current && !seen.has(m.to)) {
			seen.add(current);
			current = m.to;
		}
	}
	return current;
}

/** Collects `name` plus every historical `m.from` whose single declared-order `canonicalName` resolves to `name`. */
function aliasesForCanonical(surface: Surface, kind: 'slot' | 'capability', name: string): string[] {
	const result = [name];
	for (const m of surface.migrations ?? []) {
		if (m.op === 'rename' && m.kind === kind && !result.includes(m.from) && canonicalName(surface, kind, m.from) === name) {
			result.push(m.from);
		}
	}
	return result;
}

function schemaIsNullOnly(schema: unknown): boolean {
	if (!isRecord(schema)) {
		return false;
	}
	if (schema.type === 'null') {
		return true;
	}
	if (Array.isArray(schema.type) && schema.type.length === 1 && schema.type[0] === 'null') {
		return true;
	}
	if (Object.hasOwn(schema, 'const') && schema.const === null) {
		return true;
	}
	if (Array.isArray(schema.enum) && schema.enum.length === 1 && schema.enum[0] === null) {
		return true;
	}
	return false;
}

function normalizeRecordForSchema(item: Record<string, unknown>, schema: unknown): Record<string, unknown> {
	if (!isRecord(schema) || !isRecord(schema.properties)) {
		return item;
	}
	const out: Record<string, unknown> = { ...item };
	for (const [key, propSchema] of Object.entries(schema.properties)) {
		if (!Object.hasOwn(out, key) || out[key] === null || out[key] === undefined) {
			continue;
		}
		const val = out[key];
		// When a fixture specifies a shorthand string alias (e.g. `assignee: "alice"`) and the output schema expects `{ id, name }`.
		if (typeof val === 'string' && isRecord(propSchema)) {
			const expectsObj =
				propSchema.type === 'object' ||
				(Array.isArray(propSchema.anyOf) && propSchema.anyOf.some((b) => isRecord(b) && b.type === 'object')) ||
				(Array.isArray(propSchema.oneOf) && propSchema.oneOf.some((b) => isRecord(b) && b.type === 'object'));
			if (expectsObj) {
				out[key] = { id: val, name: val };
			}
		}
	}
	return out;
}

function inferWriteStatus(capabilityName: string, outputSchema: unknown): string | undefined {
	const suffix = capabilityName.split(/[./_-]/).pop()?.toLowerCase() ?? '';
	let enumValues: string[] | undefined;
	if (isRecord(outputSchema) && isRecord(outputSchema.properties) && isRecord(outputSchema.properties.status)) {
		const rawEnum = outputSchema.properties.status.enum;
		if (Array.isArray(rawEnum)) {
			enumValues = rawEnum.filter((v): v is string => typeof v === 'string');
		}
	}
	if (['close', 'resolve', 'complete', 'done', 'finish', 'archive'].includes(suffix)) {
		if (enumValues?.includes('closed')) return 'closed';
		if (enumValues?.includes('done')) return 'done';
		if (enumValues?.includes('resolved')) return 'resolved';
		if (enumValues?.includes('archived')) return 'archived';
		return suffix === 'done' || suffix === 'complete' ? 'done' : 'closed';
	}
	if (['reopen', 'open', 'unarchive'].includes(suffix)) {
		if (enumValues?.includes('open')) return 'open';
		return 'open';
	}
	return undefined;
}

export interface ContractSandbox extends Sandbox {
	/** Recorded capability calls from the current check run (for inspection and tests). */
	journal(): ContractCallEntry[];
}

/** Creates a browser-safe, zero-network `ContractSandbox` for a `host: browser` surface. */
export function createContractSandbox(initialSurface?: Surface): ContractSandbox {
	let surface: Surface | undefined = initialSurface;
	let users = new Map<string, string[]>();
	let seededSlots = new Map<string, Array<Record<string, unknown>>>();
	let defaultSlotInstances: Array<Record<string, unknown>> | undefined;
	let responses = new Map<string, unknown>();
	let sequenceIndex = new Map<string, number>();
	let errors = new Map<string, ResponseErrorSpec[]>();
	let collections = new Map<string, Array<Record<string, unknown>>>();
	let allocatedIds = new Map<string, Set<string>>();
	let nextCollectionSeq = new Map<string, number>();
	let calls: ContractCallEntry[] = [];

	const requireSurface = (): Surface => {
		if (!surface) {
			throw new Error('ContractSandbox has not been prepared with a surface.');
		}
		return surface;
	};

	const resetState = (): void => {
		users = new Map();
		seededSlots = new Map();
		defaultSlotInstances = undefined;
		responses = new Map();
		sequenceIndex = new Map();
		errors = new Map();
		collections = new Map();
		allocatedIds = new Map();
		nextCollectionSeq = new Map();
		calls = [];
	};

	const allocateCollectionId = (colName: string, items: Array<Record<string, unknown>>): string => {
		const prefix = colName.slice(0, 1) || 'r';
		let seen = allocatedIds.get(colName);
		if (!seen) {
			seen = new Set<string>();
			allocatedIds.set(colName, seen);
		}
		for (const item of items) {
			if (typeof item.id === 'string') {
				seen.add(item.id);
			}
		}
		let seq = Math.max(nextCollectionSeq.get(colName) ?? 1, 1);
		while (seen.has(`${prefix}${seq}`)) {
			seq += 1;
		}
		const id = `${prefix}${seq}`;
		seen.add(id);
		nextCollectionSeq.set(colName, seq + 1);
		return id;
	};

	const findKeyByCanonical = <T>(map: Map<string, T>, kind: 'slot' | 'capability', name: string): { key: string; value: T } | undefined => {
		if (map.has(name)) {
			return { key: name, value: map.get(name)! };
		}
		const current = requireSurface();
		for (const [key, value] of map.entries()) {
			if (canonicalName(current, kind, key) === name) {
				return { key, value };
			}
		}
		if (kind === 'slot' && !Object.hasOwn(current.slots, name)) {
			const resolved = canonicalName(current, kind, name);
			if (resolved !== name && map.has(resolved)) {
				return { key: resolved, value: map.get(resolved)! };
			}
		}
		return undefined;
	};

	const capMatches = (actual: string, expected: string): boolean => {
		if (actual === expected) {
			return true;
		}
		const current = requireSurface();
		return canonicalName(current, 'capability', expected) === actual;
	};

	const applyUpdates = (updates: Record<string, unknown> | undefined): void => {
		if (!updates) {
			return;
		}
		const current = requireSurface();
		for (const [key, value] of Object.entries(updates)) {
			if (!isSafeRecordKey(key)) {
				continue;
			}
			responses.set(key, cloneJson(value));
			sequenceIndex.delete(key);
			if (!Object.hasOwn(current.capabilities, key)) {
				const canonical = canonicalName(current, 'capability', key);
				if (canonical !== key) {
					responses.set(canonical, cloneJson(value));
					sequenceIndex.delete(canonical);
				}
			}
		}
	};

	const findCollectionEntry = (kind: string): [string, Array<Record<string, unknown>>] | undefined => {
		const candidates = [kind, `${kind}s`, `${kind}es`, ...(kind.endsWith('y') ? [`${kind.slice(0, -1)}ies`] : [])];
		for (const candidate of candidates) {
			if (collections.has(candidate)) {
				return [candidate, collections.get(candidate)!];
			}
		}
		return undefined;
	};

	const findCollection = (kind: string): Array<Record<string, unknown>> | undefined => findCollectionEntry(kind)?.[1];

	const resolveTargetCollection = (
		capabilityName: string,
		declared: Capability,
	): [string, Array<Record<string, unknown>>] | undefined => {
		if (collections.size === 0) {
			return undefined;
		}
		const current = requireSurface();
		const byCap = new Map<string, Array<Record<string, unknown>>>();
		for (const alias of aliasesForCanonical(current, 'capability', capabilityName)) {
			const parts = alias.split(/[./:]/).filter(Boolean);
			if (parts.length > 0) {
				const hit = findCollectionEntry(parts[0]!.toLowerCase());
				if (hit) {
					byCap.set(hit[0], hit[1]);
				}
			}
		}
		if (byCap.size === 1) {
			return [...byCap.entries()][0];
		}

		const byPath = new Map<string, Array<Record<string, unknown>>>();
		try {
			const segments = httpBinding(declared)
				.path.split('/')
				.filter((seg) => seg.length > 0 && !seg.startsWith('{'));
			for (const seg of segments) {
				const hit = findCollectionEntry(seg.toLowerCase());
				if (hit) {
					byPath.set(hit[0], hit[1]);
				}
			}
		} catch {
			// Ignore if capability has no HTTP binding.
		}
		if (byPath.size === 1) {
			return [...byPath.entries()][0];
		}
		if (byCap.size > 1 && byPath.size > 0) {
			const intersection = [...byCap.entries()].filter(([name]) => byPath.has(name));
			if (intersection.length === 1) {
				return intersection[0];
			}
		}

		if (collections.size === 1) {
			return [...collections.entries()][0];
		}
		return undefined;
	};

	const readFromCollections = (capabilityName: string, declared: Capability, user: string, inputObj: Record<string, unknown>): unknown => {
		const schema = declared.output;
		if (isRecord(schema) && isRecord(schema.properties)) {
			for (const [prop, propSchema] of Object.entries(schema.properties)) {
				if (isRecord(propSchema) && propSchema.type === 'array') {
					const items = collections.get(prop) ?? (collections.size === 1 ? [...collections.values()][0] : undefined);
					if (!items) {
						return { [prop]: [] };
					}
					const filtered = items.filter((item) => {
						for (const [field, wanted] of Object.entries(inputObj)) {
							if (wanted === undefined || wanted === null) {
								continue;
							}
							if (field === 'assignee' && wanted === 'me') {
								const assignee = Object.hasOwn(item, 'assignee') ? item.assignee : undefined;
								const assigneeId = typeof assignee === 'string' ? assignee : isRecord(assignee) ? assignee.id : undefined;
								if (assigneeId !== user) {
									return false;
								}
								continue;
							}
							if (Object.hasOwn(item, field)) {
								const actual = item[field];
								const actualId = isRecord(actual) ? actual.id : actual;
								if (actualId !== wanted) {
									return false;
								}
							}
						}
						return true;
					});
					const normalized = filtered.map((item) => normalizeRecordForSchema(item, propSchema.items));
					return { [prop]: normalized };
				}
			}
		}
		if (typeof inputObj.id === 'string') {
			const target = resolveTargetCollection(capabilityName, declared);
			if (!target) {
				if (collections.size > 1) {
					throw new SandboxCallError(
						'graft_ambiguous_collection',
						`Ambiguous target collection for "${capabilityName}" across seeded collections (${[...collections.keys()].join(', ')}). Supply an explicit fixtures.responses["${capabilityName}"] entry.`,
					);
				}
				return undefined;
			}
			const found = target[1].find((item) => item.id === inputObj.id);
			if (found) {
				return normalizeRecordForSchema(found, schema);
			}
		}
		return undefined;
	};

	const writeToCollections = (capabilityName: string, declared: Capability, inputObj: Record<string, unknown>): unknown => {
		const targetId = typeof inputObj.id === 'string' ? inputObj.id : undefined;
		const suffix = capabilityName.split(/[./_-]/).pop()?.toLowerCase() ?? '';
		let method: string | undefined;
		try {
			method = httpBinding(declared).method;
		} catch {
			method = undefined;
		}
		const formatWriteOutput = (record: Record<string, unknown>): unknown =>
			schemaIsNullOnly(declared.output) && checkOutput(declared, null).problems.length === 0
				? null
				: normalizeRecordForSchema(record, declared.output);
		const target = resolveTargetCollection(capabilityName, declared);
		if (!target) {
			if (collections.size > 1) {
				throw new SandboxCallError(
					'graft_ambiguous_collection',
					`Ambiguous target collection for "${capabilityName}" across seeded collections (${[...collections.keys()].join(', ')}). Supply an explicit fixtures.responses["${capabilityName}"] entry.`,
				);
			}
			if (targetId !== undefined) {
				throw new SandboxCallError('host_not_found', `No record found with id "${targetId}".`);
			}
			return null;
		}
		const [colName, items] = target;
		if (targetId !== undefined) {
			const idx = items.findIndex((item) => item.id === targetId);
			if (idx === -1) {
				throw new SandboxCallError('host_not_found', `No record found with id "${targetId}".`);
			}
			const existing = items[idx]!;
			if (suffix === 'delete' || suffix === 'remove' || method === 'DELETE') {
				items.splice(idx, 1);
				collections.set(colName, items);
				return formatWriteOutput(existing);
			}
			const updated: Record<string, unknown> = { ...existing };
			for (const [k, v] of Object.entries(inputObj)) {
				if (k !== 'id' && isSafeRecordKey(k) && v !== undefined) {
					updated[k] = cloneJson(v);
				}
			}
			if (!Object.hasOwn(inputObj, 'status')) {
				const inferred = inferWriteStatus(capabilityName, declared.output);
				if (inferred !== undefined) {
					updated.status = inferred;
				}
			}
			items[idx] = updated;
			return formatWriteOutput(updated);
		}
		// Create new record when writing without an explicit id.
		const id = allocateCollectionId(colName, items);
		const created: Record<string, unknown> = { id, ...cloneJson(inputObj) };
		if (typeof created.id === 'string') {
			allocatedIds.get(colName)?.add(created.id);
		}
		items.push(created);
		return formatWriteOutput(created);
	};

	return {
		async prepare(nextSurface: Surface): Promise<void> {
			surface = nextSurface;
			resetState();
		},

		async reset(): Promise<void> {
			resetState();
		},

		async seed(fixtures: Record<string, unknown>): Promise<{ users: Record<string, string[]> }> {
			const current = requireSurface();
			if (!isRecord(fixtures)) {
				throw new FixtureError('ContractSandbox fixtures must be a JSON object.');
			}
			resetState();

			const allowedRoles = Array.isArray(current.audiences) && current.audiences.length > 0 ? new Set(current.audiences) : undefined;
			if (fixtures.users !== undefined) {
				if (!Array.isArray(fixtures.users)) {
					throw new FixtureError('fixtures.users must be an array.');
				}
				for (const rawUser of fixtures.users) {
					if (!isRecord(rawUser) || typeof rawUser.as !== 'string' || !rawUser.as.trim()) {
						throw new FixtureError('Every entry in fixtures.users must have a non-empty string "as".');
					}
					const roleList: string[] = [];
					const hasRole = rawUser.role !== undefined;
					const hasRoles = rawUser.roles !== undefined;
					if (hasRole) {
						if (typeof rawUser.role !== 'string' || !rawUser.role.trim()) {
							throw new FixtureError(`User "${rawUser.as}" has an invalid role.`);
						}
						roleList.push(rawUser.role.trim());
					}
					if (hasRoles) {
						if (!Array.isArray(rawUser.roles)) {
							throw new FixtureError(`User "${rawUser.as}" must specify roles as an array.`);
						}
						for (const r of rawUser.roles) {
							if (typeof r !== 'string' || !r.trim()) {
								throw new FixtureError(`User "${rawUser.as}" has an invalid role.`);
							}
							roleList.push(r.trim());
						}
					}
					if (!hasRole && !hasRoles && allowedRoles && allowedRoles.size > 0) {
						throw new FixtureError(`User "${rawUser.as}" must specify a role.`);
					}
					if (roleList.length > 1) {
						throw new FixtureError(
							`User "${rawUser.as}" specifies multiple roles (${roleList.join(', ')}); browser host viewers have at most one role.`,
						);
					}
					if (allowedRoles) {
						for (const r of roleList) {
							if (!allowedRoles.has(r)) {
								throw new FixtureError(`User "${rawUser.as}" has unknown role "${r}" (expected one of: ${[...allowedRoles].join(', ')}).`);
							}
						}
					}
					users.set(rawUser.as, roleList);
				}
			}
			if (users.size === 0) {
				users.set('viewer', current.audiences?.length ? [current.audiences[0]!] : []);
			}

			if (fixtures.slots !== undefined) {
				if (!isRecord(fixtures.slots)) {
					throw new FixtureError('fixtures.slots must be an object mapping slot ids to instance arrays.');
				}
				for (const [slotId, rawList] of Object.entries(fixtures.slots)) {
					if (!isSafeRecordKey(slotId)) {
						throw new FixtureError(`Unsafe slot key "${slotId}" in fixtures.slots.`);
					}
					const arr = Array.isArray(rawList) ? rawList : isRecord(rawList) ? [rawList] : null;
					if (!arr || !arr.every(isRecord)) {
						throw new FixtureError(`fixtures.slots["${slotId}"] must be an object or array of objects.`);
					}
					seededSlots.set(slotId, cloneJson(arr));
				}
			}
			if (fixtures.slot !== undefined) {
				if (!isRecord(fixtures.slot)) {
					throw new FixtureError('fixtures.slot must be a JSON object.');
				}
				defaultSlotInstances = [cloneJson(fixtures.slot)];
			}
			if (fixtures.instances !== undefined) {
				if (!Array.isArray(fixtures.instances) || !fixtures.instances.every(isRecord)) {
					throw new FixtureError('fixtures.instances must be an array of objects.');
				}
				defaultSlotInstances = cloneJson(fixtures.instances);
			}

			if (fixtures.responses !== undefined) {
				if (!isRecord(fixtures.responses)) {
					throw new FixtureError('fixtures.responses must be an object mapping capability names to responses.');
				}
				for (const [cap, spec] of Object.entries(fixtures.responses)) {
					if (!isSafeRecordKey(cap)) {
						throw new FixtureError(`Unsafe capability key "${cap}" in fixtures.responses.`);
					}
					responses.set(cap, cloneJson(spec));
				}
			}
			if (fixtures.mutations !== undefined) {
				if (!isRecord(fixtures.mutations)) {
					throw new FixtureError('fixtures.mutations must be an object.');
				}
				for (const [cap, spec] of Object.entries(fixtures.mutations)) {
					if (!isSafeRecordKey(cap)) {
						throw new FixtureError(`Unsafe capability key "${cap}" in fixtures.mutations.`);
					}
					responses.set(cap, cloneJson(spec));
				}
			}
			if (fixtures.errors !== undefined) {
				if (!isRecord(fixtures.errors)) {
					throw new FixtureError('fixtures.errors must be an object.');
				}
				for (const [cap, rawErr] of Object.entries(fixtures.errors)) {
					if (!isSafeRecordKey(cap)) {
						throw new FixtureError(`Unsafe capability key "${cap}" in fixtures.errors.`);
					}
					const list = Array.isArray(rawErr) ? rawErr : [rawErr];
					const specs: ResponseErrorSpec[] = [];
					for (const item of list) {
						if (!isRecord(item) || typeof item.code !== 'string' || !item.code) {
							throw new FixtureError(`fixtures.errors["${cap}"] entries must have a string "code".`);
						}
						specs.push(cloneJson(item as unknown as ResponseErrorSpec));
					}
					errors.set(cap, specs);
				}
			}

			// Domain collection arrays (e.g. `issues`, `boards`, `tasks`).
			for (const [key, value] of Object.entries(fixtures)) {
				if (RESERVED_FIXTURE_KEYS.has(key)) {
					continue;
				}
				if (!isSafeRecordKey(key) || !Array.isArray(value) || !value.every(isRecord)) {
					throw new FixtureError(`Unsupported fixture key "${key}". Use users, slots, responses, errors, or an array of domain objects.`);
				}
				const seen = new Set<string>();
				for (const entry of value) {
					if (typeof entry.id === 'string') {
						seen.add(entry.id);
					}
				}
				allocatedIds.set(key, seen);
				nextCollectionSeq.set(key, 1);
				const cloned = value.map((entry, idx) => {
					if (typeof entry.due_in_days === 'number' && !Number.isFinite(entry.due_in_days) && entry.due === undefined) {
						throw new FixtureError(`Invalid due_in_days value "${String(entry.due_in_days)}" in fixtures.${key}[${idx}]: must be a finite number.`);
					}
					const rec = cloneJson(entry);
					if (rec.id === undefined) {
						rec.id = allocateCollectionId(key, []);
					} else if (typeof rec.id === 'string') {
						seen.add(rec.id);
					}
					if (typeof rec.due_in_days === 'number' && rec.due === undefined) {
						const d = new Date(Date.now() + rec.due_in_days * 86_400_000);
						if (!Number.isFinite(d.getTime())) {
							throw new FixtureError(`Invalid due_in_days value "${rec.due_in_days}" in fixtures.${key}[${idx}]: date is out of range.`);
						}
						rec.due = d.toISOString().slice(0, 10);
					}
					return rec;
				});
				collections.set(key, cloned);
			}

			return { users: Object.fromEntries(users.entries()) };
		},

		async scopes(user: string, scopeNames: string[]): Promise<Record<string, boolean>> {
			const current = requireSurface();
			const roles = users.get(user) ?? [];
			return usableScopesForRoles(current, roles, scopeNames);
		},

		async slotInstances(_user: string, slot: string): Promise<Array<Record<string, unknown>>> {
			const current = requireSurface();
			if (!Object.hasOwn(current.slots, slot)) {
				return [];
			}
			const declared = current.slots[slot]!;
			const explicit = findKeyByCanonical(seededSlots, 'slot', slot)?.value ?? defaultSlotInstances;
			if (explicit) {
				if (declared.provides) {
					const validate = compileSchema(declared.provides as object);
					for (const instance of explicit) {
						if (!validate(instance)) {
							throw new FixtureError(`Seeded slot "${slot}" props do not match slot.provides schema.`);
						}
					}
				}
				return cloneJson(explicit);
			}

			const provides = declared.provides as JsonSchema | undefined;
			if (isRecord(provides) && isRecord(provides.properties)) {
				const propNames = Array.isArray(provides.required)
					? provides.required.filter((n): n is string => typeof n === 'string')
					: Object.keys(provides.properties);
				if (propNames.length === 1) {
					const prop = propNames[0]!;
					const col = findCollection(prop);
					if (col && col.length > 0) {
						return col.map((item) => ({ [prop]: { id: String(item.id ?? 'default') } }));
					}
					// Infer distinct values from any other collection carrying this field (e.g. `issues[*].board`).
					const inferredIds: string[] = [];
					for (const items of collections.values()) {
						for (const item of items) {
							const raw = Object.hasOwn(item, prop) ? item[prop] : undefined;
							const id = typeof raw === 'string' ? raw : isRecord(raw) && typeof raw.id === 'string' ? raw.id : undefined;
							if (id && !inferredIds.includes(id)) {
								inferredIds.push(id);
							}
						}
					}
					if (inferredIds.length > 0) {
						return inferredIds.map((id) => ({ [prop]: { id } }));
					}
				}
				if (propNames.length > 0) {
					return [Object.fromEntries(propNames.map((prop) => [prop, { id: 'default' }]))];
				}
			}
			return [{}];
		},

		async call(user: string, capability: string, input: unknown): Promise<unknown> {
			const current = requireSurface();
			if (!Object.hasOwn(current.capabilities, capability)) {
				throw new SandboxCallError('graft_unknown_capability', `Unknown capability "${capability}".`);
			}
			const declared = current.capabilities[capability]!;
			const value = stripUndefined(input ?? {});
			if (!compileSchema(declared.input as object)(value)) {
				throw new SandboxCallError('graft_invalid_input', `Invalid input for "${capability}".`);
			}

			const roles = users.get(user) ?? [];
			const role = roles[0];
			const roleScopes = usableScopesForRoles(current, roles, declared.scopes);
			if (!declared.scopes.every((scope) => roleScopes[scope] === true)) {
				throw new SandboxCallError('host_forbidden', `Role "${roles.join(', ') || 'anonymous'}" is not allowed to call "${capability}".`);
			}

			// Dry-run HTTP request construction with zero network I/O to enforce binding path, placeholders, and basePath.
			const binding = httpBinding(declared);
			let basePath: string | undefined;
			try {
				basePath = appModel(current).app.basePath;
			} catch {
				basePath = undefined;
			}
			try {
				buildRequest(binding, value, 'https://contract.invalid', basePath);
			} catch (error) {
				if (error instanceof CallError) {
					throw new SandboxCallError(error.code, error.message);
				}
				throw error;
			}

			const inputObj = isRecord(value) ? value : {};

			// Check explicit error fixtures first.
			const errMatch = findKeyByCanonical(errors, 'capability', capability);
			if (errMatch) {
				const hit = errMatch.value.find(
					(spec) => (!spec.role || roles.includes(spec.role)) && (!spec.when || matchesRecord(spec.when, inputObj)),
				);
				if (hit) {
					throw new SandboxCallError(hit.code, hit.message ?? `Fixture refused "${capability}" with ${hit.code}.`);
				}
			}

			// Resolve explicit response fixture or fall back to domain collection simulation.
			let rawOutput: unknown;
			let pendingUpdates: Record<string, unknown> | undefined;
			let handledByFixture = false;

			const respMatch = findKeyByCanonical(responses, 'capability', capability);
			if (respMatch) {
				handledByFixture = true;
				const spec = respMatch.value;
				if (isResponseEnvelopeFor(spec, declared)) {
					if (Array.isArray(spec.rules)) {
						const rule = spec.rules.find(
							(r) =>
								(!r.role || roles.includes(r.role)) &&
								(!r.afterCall || calls.some((c) => capMatches(c.capability, r.afterCall!))) &&
								(!r.when || matchesRecord(r.when, inputObj)),
						);
						if (!rule) {
							throw new SandboxCallError('host_error', `No response rule matched for "${capability}".`);
						}
						if (rule.error) {
							throw new SandboxCallError(rule.error.code, rule.error.message ?? `Fixture error on "${capability}".`);
						}
						rawOutput = cloneJson(rule.output);
						pendingUpdates = rule.updates ?? rule.after;
					} else if (Array.isArray(spec.sequence)) {
						if (spec.sequence.length === 0) {
							throw new SandboxCallError('graft_drift', `ContractSandbox fixture sequence for "${capability}" is empty.`);
						}
						const idx = sequenceIndex.get(respMatch.key) ?? 0;
						const step = spec.sequence[Math.min(idx, spec.sequence.length - 1)];
						sequenceIndex.set(respMatch.key, idx + 1);
						if (isResponseEnvelopeFor(step, declared)) {
							if (step.error) {
								throw new SandboxCallError(step.error.code, step.error.message ?? `Fixture error on "${capability}".`);
							}
							rawOutput = cloneJson(step.output);
							pendingUpdates = step.updates ?? step.after;
						} else {
							rawOutput = cloneJson(step);
						}
					} else {
						if (spec.error) {
							throw new SandboxCallError(spec.error.code, spec.error.message ?? `Fixture error on "${capability}".`);
						}
						rawOutput = cloneJson(spec.output);
						pendingUpdates = spec.updates ?? spec.after;
					}
				} else {
					rawOutput = cloneJson(spec);
				}
			} else if (declared.kind === 'read') {
				rawOutput = binding.method === 'HEAD' ? undefined : readFromCollections(capability, declared, user, inputObj);
			} else {
				rawOutput = writeToCollections(capability, declared, inputObj);
			}

			let checked: { output: unknown; problems: string[] };
			if (binding.method === 'HEAD') {
				checked = checkEmptyOutput(declared);
			} else if (!handledByFixture && rawOutput === undefined) {
				checked = checkEmptyOutput(declared);
			} else if (rawOutput === undefined) {
				throw new SandboxCallError('graft_drift', `ContractSandbox fixture for "${capability}" did not produce an output value.`);
			} else {
				checked = checkOutput(declared, rawOutput);
			}
			if (checked.problems.length > 0) {
				throw new SandboxCallError(
					'graft_drift',
					`ContractSandbox output for "${capability}" does not match declared output schema (${checked.problems.slice(0, 3).join('; ')}).`,
				);
			}

			calls.push({
				user,
				...(role !== undefined ? { role } : {}),
				capability,
				kind: declared.kind,
				input: cloneJson(value),
				output: cloneJson(checked.output),
			});
			applyUpdates(pendingUpdates);
			return checked.output;
		},

		async assert(kind: string, expected: unknown): Promise<{ ok: boolean; actual: unknown }> {
			if (kind === 'called') {
				if (typeof expected === 'string') {
					const ok = calls.some((c) => capMatches(c.capability, expected));
					return { ok, actual: calls.map((c) => c.capability) };
				}
				if (isRecord(expected) && typeof expected.capability === 'string') {
					const matching = calls.filter(
						(c) =>
							capMatches(c.capability, expected.capability as string) &&
							(expected.user === undefined || c.user === expected.user) &&
							(expected.input === undefined || (isRecord(expected.input) && matchesRecord(expected.input, c.input))),
					);
					const ok = typeof expected.count === 'number' ? matching.length === expected.count : matching.length > 0;
					return { ok, actual: matching };
				}
				return { ok: false, actual: 'expected capability name or { capability, input?, count? }' };
			}
			if (kind === 'not_called' || kind === 'notCalled') {
				if (typeof expected === 'string') {
					const matching = calls.filter((c) => capMatches(c.capability, expected));
					return { ok: matching.length === 0, actual: matching.map((c) => c.capability) };
				}
				if (isRecord(expected) && typeof expected.capability === 'string') {
					const matching = calls.filter(
						(c) =>
							capMatches(c.capability, expected.capability as string) &&
							(expected.user === undefined || c.user === expected.user) &&
							(expected.input === undefined || (isRecord(expected.input) && matchesRecord(expected.input, c.input))),
					);
					return { ok: matching.length === 0, actual: matching };
				}
				return { ok: false, actual: 'expected capability name or { capability, input? }' };
			}
			if (kind === 'mutations') {
				const writes = calls.filter((c) => c.kind === 'write');
				if (typeof expected === 'number') {
					return { ok: writes.length === expected, actual: writes.length };
				}
				if (Array.isArray(expected)) {
					const ok =
						writes.length === expected.length &&
						expected.every((exp, i) => {
							const actual = writes[i]!;
							if (typeof exp === 'string') {
								return capMatches(actual.capability, exp);
							}
							if (isRecord(exp) && typeof exp.capability === 'string') {
								return (
									capMatches(actual.capability, exp.capability) &&
									(exp.input === undefined || (isRecord(exp.input) && matchesRecord(exp.input, actual.input)))
								);
							}
							return false;
						});
					return { ok, actual: writes.map((w) => ({ capability: w.capability, input: w.input })) };
				}
				return { ok: false, actual: writes };
			}
			if (kind === 'calls') {
				if (typeof expected === 'number') {
					return { ok: calls.length === expected, actual: calls.length };
				}
				if (Array.isArray(expected)) {
					const ok =
						calls.length === expected.length &&
						expected.every((exp, i) => {
							const actual = calls[i]!;
							if (typeof exp === 'string') {
								return capMatches(actual.capability, exp);
							}
							if (isRecord(exp) && typeof exp.capability === 'string') {
								return (
									capMatches(actual.capability, exp.capability) &&
									(exp.input === undefined || (isRecord(exp.input) && matchesRecord(exp.input, actual.input)))
								);
							}
							return false;
						});
					return { ok, actual: calls.map((c) => ({ capability: c.capability, input: c.input })) };
				}
				return { ok: false, actual: calls };
			}

			// Domain collection record or list assertion (e.g. `{ issue: { title: "...", status: "closed" } }`).
			const col = findCollection(kind);
			if (col) {
				if (isRecord(expected)) {
					const found =
						(expected.id !== undefined ? col.find((item) => item.id === expected.id) : undefined) ??
						(expected.title !== undefined ? col.find((item) => item.title === expected.title) : undefined) ??
						col.find((item) => matchesRecord(expected, item));
					return { ok: Boolean(found && matchesRecord(expected, found)), actual: found ?? null };
				}
				if (Array.isArray(expected)) {
					const actualTitles = col.map((item) => String(item.title ?? item.name ?? item.id ?? '')).sort();
					const wanted = expected.map((v) => String(v)).sort();
					const ok = actualTitles.length === wanted.length && actualTitles.every((v, i) => v === wanted[i]);
					return { ok, actual: actualTitles };
				}
			}

			return { ok: false, actual: `unknown assertion "${kind}"` };
		},

		journal(): ContractCallEntry[] {
			return cloneJson(calls);
		},
	};
}

/** Verifies one or more `host: browser` targets locally in the zero-network `ContractSandbox`. */
export async function verifyInContractSandbox(
	targets: ContractVerifyTarget[],
	options: { sandbox?: ContractSandbox; grant?: string[] } = {},
): Promise<Verification[]> {
	const sandbox = options.sandbox ?? createContractSandbox();
	const out: Verification[] = [];
	for (const target of targets) {
		out.push(
			await verifyBuild({
				build: target.build,
				spec: target.spec,
				surface: target.surface,
				sandbox,
				format: browserA2UIFormat,
				createCan,
				...(options.grant ? { grant: options.grant } : {}),
			}),
		);
	}
	return out;
}
