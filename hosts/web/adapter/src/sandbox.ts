import {
	compileSchema,
	containsUnsafeKey,
	FixtureError,
	hashSpec,
	matchesRecord,
	processSubscriptionEvent,
	projectToSchema,
	SandboxCallError,
	validateBuild,
	validateBundleProvenance,
	validateSpec,
	verifyBuild,
	type Build,
	type Capability,
	type CustomizationBundle,
	type Diagnostic,
	type Sandbox,
	type Spec,
	type SubscriptionEvent,
	type SubscriptionMode,
	type Surface,
	type Unsubscribe,
	type Verification,
} from '@swissspidy/graft-core';
import { canonicalJson, createCan } from '@swissspidy/graft-core/runtime';
import { webA2UIFormat } from './a2ui.ts';
import { validateAndSanitizeInput } from './input-validation.ts';
import { usableWebScopes } from './surface.ts';

/**
 * Browser-native, zero-network ContractSandbox for `host: 'web'`.
 * Runs directly in browsers, JSDOM, and Node without spinning up a backend or
 * making network requests. Supports:
 * - explicit contract fixtures (`users`, `slots`/`slot`/`instances`, `responses`, `errors`)
 * - automatic domain collection simulation (e.g. `tasks: [...]`, auto IDs, read/write/update with `previous_status`)
 * - multi-role viewer permissions via `scope.host`
 * - JSON Schema input validation and output projection/drift detection (`graft_drift`)
 * - `surface.migrations` capability rename aliases
 * - WS2 live subscription simulation (`subscribe()` + `push()`)
 * - journal inspection and host assertions (`called`, `not_called`, `mutations`, `calls`, collection records)
 */

export interface ContractCallEntry {
	user: string;
	roles: string[];
	capability: string;
	kind: 'read' | 'write';
	input: unknown;
	output: unknown;
}

export interface WebContractSandbox extends Sandbox {
	arrange: NonNullable<Sandbox['arrange']>;
	/** Returns all capability calls made since the last `reset()`. */
	journal(): ContractCallEntry[];
	/** Registers a simulated live subscriber for `capability` (WS2). */
	subscribe(capability: string, input: unknown, listener: (event: SubscriptionEvent) => void): Unsubscribe;
	/**
	 * Implements `Sandbox.push` for `{ push }` verifier steps: validates,
	 * projects, updates backing state on `snapshot`, and delivers to matching subscribers.
	 */
	push(capability: string, event: SubscriptionEvent, input?: unknown): Promise<void>;
	/**
	 * Simulates a live subscription push for `capability`, returning structured
	 * delivery details or refusal code without throwing.
	 */
	emitSubscription(
		capability: string,
		event: SubscriptionEvent,
		input?: unknown,
		options?: { allowedModes?: readonly SubscriptionMode[] },
	): { ok: true; event: SubscriptionEvent; delivered: number } | { ok: false; code: string; message: string };
}

export interface WebVerifyTarget {
	build: Build;
	spec: Spec;
	surface: Surface;
	grant?: string[];
}

export interface WebBundleVerificationResult {
	ok: boolean;
	diagnostics: Diagnostic[];
	results: Array<{ buildHash?: string; verification: Verification }>;
	verification?: Verification;
	build?: Build;
	spec?: Spec;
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

interface SandboxSubscriber {
	capability: string;
	inputKey: string;
	currentValue: unknown;
	listener: (event: SubscriptionEvent) => void;
}

const RESERVED_FIXTURE_KEYS = new Set(['users', 'slots', 'slot', 'instances', 'responses', 'errors', 'mutations']);
const ENVELOPE_KEYS = new Set(['output', 'error', 'updates', 'after', 'sequence', 'rules']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const cloneJson = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

function isResponseEnvelope(value: unknown): value is ResponseEnvelope {
	if (!isRecord(value)) {
		return false;
	}
	const keys = Object.keys(value);
	if (keys.length === 0) {
		return false;
	}
	return keys.every((k) => ENVELOPE_KEYS.has(k)) && ('output' in value || 'error' in value || 'sequence' in value || 'rules' in value);
}

function buildMigrationMaps(surface: Surface): {
	toCanonical: Map<string, string>;
	aliasesOf: Map<string, string[]>;
} {
	const toCanonical = new Map<string, string>();
	const aliasesOf = new Map<string, string[]>();
	for (const migration of surface.migrations ?? []) {
		if (migration.op === 'rename' && migration.kind === 'capability') {
			toCanonical.set(migration.from, migration.to);
			const list = aliasesOf.get(migration.to) ?? [];
			list.push(migration.from);
			aliasesOf.set(migration.to, list);
		}
	}
	return { toCanonical, aliasesOf };
}

function formatSchemaErrors(errors: Array<{ instancePath: string; message?: string }> | null | undefined): string[] {
	if (!errors || errors.length === 0) {
		return ['Value does not match schema.'];
	}
	return errors.map((e) => `${e.instancePath || '/'}: ${e.message ?? 'invalid value'}`);
}

function checkOutput(declared: Capability, rawOutput: unknown): unknown {
	const projected = projectToSchema(declared.output, rawOutput);
	const validate = compileSchema(declared.output as object | boolean);
	if (!validate(projected)) {
		const details = formatSchemaErrors(validate.errors);
		throw new SandboxCallError('graft_drift', `Capability output violated declared schema: ${details[0]}`);
	}
	return projected;
}

/**
 * Creates a zero-network, browser-native `ContractSandbox` for a `host: 'web'` surface.
 */
export function createWebContractSandbox(initialSurface: Surface): WebContractSandbox {
	let surface = initialSurface;
	let migrations = buildMigrationMaps(surface);

	let users: Record<string, string[]> = {};
	let slotFixtures: Record<string, Array<Record<string, unknown>>> = {};
	let responses: Record<string, unknown> = {};
	let errors: Record<string, ResponseErrorSpec[]> = {};
	let collections: Record<string, Array<Record<string, unknown>>> = {};
	let callEntries: ContractCallEntry[] = [];
	const sequenceCursor = new Map<string, number>();
	const subscribers = new Set<SandboxSubscriber>();
	const lastOutputByCapability = new Map<string, unknown>();
	const broadcastOutputByCapability = new Map<string, unknown>();
	const lastOutputByKey = new Map<string, unknown>();
	const pushedOutputByKey = new Map<string, unknown>();
	let nextAutoId = 1;

	const resolveCapabilityName = (name: string): string => {
		let current = name;
		const visited = new Set<string>();
		while (migrations.toCanonical.has(current) && !visited.has(current)) {
			visited.add(current);
			current = migrations.toCanonical.get(current)!;
		}
		return current;
	};

	const lookupFixtureKey = <T>(record: Record<string, T>, canonical: string): { key: string; value: T } | undefined => {
		if (Object.hasOwn(record, canonical)) {
			return { key: canonical, value: record[canonical]! };
		}
		for (const alias of migrations.aliasesOf.get(canonical) ?? []) {
			if (Object.hasOwn(record, alias)) {
				return { key: alias, value: record[alias]! };
			}
		}
		return undefined;
	};

	const applyUpdates = (updates: Record<string, unknown> | undefined): void => {
		if (!isRecord(updates)) {
			return;
		}
		for (const [key, value] of Object.entries(updates)) {
			if (Object.hasOwn(collections, key) && Array.isArray(value)) {
				collections[key] = cloneJson(value.filter(isRecord));
			} else {
				responses[key] = cloneJson(value);
			}
		}
	};

	const simulateCollection = (capability: string, declared: Capability, input: Record<string, unknown>): { matched: boolean; output?: unknown } => {
		const dot = capability.indexOf('.');
		if (dot === -1) {
			return { matched: false };
		}
		const resource = capability.slice(0, dot);
		const verb = capability.slice(dot + 1);
		if (!Object.hasOwn(collections, resource)) {
			return { matched: false };
		}
		const items = collections[resource]!;

		if (verb === 'list' || verb === 'search' || verb === 'index') {
			const filtered = items.filter((item) => {
				for (const [key, expected] of Object.entries(input)) {
					if (expected === undefined || expected === null) {
						continue;
					}
					if (Object.hasOwn(item, key) && item[key] !== expected) {
						return false;
					}
				}
				return true;
			});
			const outSchema = declared.output;
			if (isRecord(outSchema) && outSchema.type === 'array') {
				return { matched: true, output: cloneJson(filtered) };
			}
			if (isRecord(outSchema) && isRecord(outSchema.properties)) {
				const propKey = Object.hasOwn(outSchema.properties, resource)
					? resource
					: Object.keys(outSchema.properties).find((k) => {
							const p = (outSchema.properties as Record<string, unknown>)[k];
							return isRecord(p) && p.type === 'array';
						});
				if (propKey) {
					return { matched: true, output: { [propKey]: cloneJson(filtered) } };
				}
			}
			return { matched: true, output: { [resource]: cloneJson(filtered) } };
		}

		if (verb === 'get' || verb === 'read' || verb === 'fetch') {
			const id = input.id;
			const found = items.find((item) => item.id === id);
			if (!found) {
				throw new SandboxCallError('not_found', `Record "${String(id)}" not found in "${resource}".`);
			}
			return { matched: true, output: cloneJson(found) };
		}

		if (verb === 'create' || verb === 'add') {
			let generatedId = typeof input.id === 'string' && input.id.length > 0 ? input.id : '';
			if (!generatedId) {
				const existingIds = new Set(items.map((item) => item.id));
				do {
					generatedId = `${resource}-${nextAutoId++}`;
				} while (existingIds.has(generatedId));
			}
			const created: Record<string, unknown> = {
				id: generatedId,
				...cloneJson(input),
			};
			if (created.status === undefined && isRecord(declared.output) && isRecord(declared.output.properties) && Object.hasOwn(declared.output.properties, 'status')) {
				created.status = 'open';
			}
			items.push(created);
			return { matched: true, output: cloneJson(created) };
		}

		if (verb.startsWith('update') || verb === 'edit' || verb === 'patch' || verb === 'set_status') {
			const id = input.id;
			const found = items.find((item) => item.id === id);
			if (!found) {
				throw new SandboxCallError('not_found', `Record "${String(id)}" not found in "${resource}".`);
			}
			const previousStatus = found.status;
			for (const [k, v] of Object.entries(input)) {
				if (k !== 'id' && v !== undefined) {
					found[k] = cloneJson(v);
				}
			}
			const output: Record<string, unknown> = {
				...cloneJson(found),
				...(previousStatus !== undefined ? { previous_status: previousStatus } : {}),
			};
			return { matched: true, output };
		}

		if (verb === 'delete' || verb === 'remove') {
			const id = input.id;
			const idx = items.findIndex((item) => item.id === id);
			if (idx === -1) {
				throw new SandboxCallError('not_found', `Record "${String(id)}" not found in "${resource}".`);
			}
			const [removed] = items.splice(idx, 1);
			return { matched: true, output: { id, deleted: true, previous: cloneJson(removed) } };
		}

		return { matched: false };
	};

	const reset = async (): Promise<void> => {
		users = {};
		slotFixtures = {};
		responses = {};
		errors = {};
		collections = {};
		callEntries = [];
		sequenceCursor.clear();
		subscribers.clear();
		lastOutputByCapability.clear();
		broadcastOutputByCapability.clear();
		lastOutputByKey.clear();
		pushedOutputByKey.clear();
		nextAutoId = 1;
	};

	const seed = async (fixtures: Record<string, unknown>): Promise<{ users: Record<string, string[]> }> => {
		if (!isRecord(fixtures)) {
			throw new FixtureError('Fixtures must be a plain object.');
		}

		// Parse users (supporting single role string, array of roles, or { role / roles })
		if (fixtures.users !== undefined) {
			if (!isRecord(fixtures.users)) {
				throw new FixtureError('fixtures.users must be an object mapping aliases to roles.');
			}
			for (const [alias, rawRole] of Object.entries(fixtures.users)) {
				let roleList: string[];
				if (typeof rawRole === 'string') {
					roleList = [rawRole];
				} else if (Array.isArray(rawRole) && rawRole.every((r) => typeof r === 'string')) {
					roleList = [...rawRole];
				} else if (isRecord(rawRole) && typeof rawRole.role === 'string') {
					roleList = [rawRole.role];
				} else if (isRecord(rawRole) && Array.isArray(rawRole.roles) && rawRole.roles.every((r) => typeof r === 'string')) {
					roleList = [...rawRole.roles];
				} else {
					throw new FixtureError(`Invalid role specification for fixture user "${alias}".`);
				}
				if (Array.isArray(surface.audiences) && surface.audiences.length > 0) {
					for (const role of roleList) {
						if (!surface.audiences.includes(role)) {
							throw new FixtureError(`Unknown role "${role}" for fixture user "${alias}". Valid audiences: ${surface.audiences.join(', ')}.`);
						}
					}
				}
				users[alias] = roleList;
			}
		}

		// Always provide implicit viewer when no audiences are defined unless explicitly seeded
		if ((!surface.audiences || surface.audiences.length === 0) && !Object.hasOwn(users, 'viewer')) {
			users.viewer = [];
		}

		// Parse slots / slot / instances
		const parseSlotInstances = (slotName: string, raw: unknown): void => {
			if (Array.isArray(raw)) {
				slotFixtures[slotName] = raw.map((item) => (isRecord(item) ? cloneJson(item) : {}));
			} else if (isRecord(raw)) {
				slotFixtures[slotName] = [cloneJson(raw)];
			} else {
				throw new FixtureError(`Invalid slot fixture for "${slotName}".`);
			}
		};

		if (fixtures.slots !== undefined) {
			if (!isRecord(fixtures.slots)) {
				throw new FixtureError('fixtures.slots must be an object.');
			}
			for (const [slotName, raw] of Object.entries(fixtures.slots)) {
				parseSlotInstances(slotName, raw);
			}
		}
		if (fixtures.slot !== undefined) {
			if (isRecord(fixtures.slot)) {
				slotFixtures['*'] = [cloneJson(fixtures.slot)];
			} else {
				throw new FixtureError('fixtures.slot must be an object.');
			}
		}
		if (fixtures.instances !== undefined) {
			if (Array.isArray(fixtures.instances)) {
				slotFixtures['*'] = fixtures.instances.map((item) => (isRecord(item) ? cloneJson(item) : {}));
			} else {
				throw new FixtureError('fixtures.instances must be an array.');
			}
		}

		// Parse responses
		if (fixtures.responses !== undefined) {
			if (!isRecord(fixtures.responses)) {
				throw new FixtureError('fixtures.responses must be an object.');
			}
			for (const [cap, val] of Object.entries(fixtures.responses)) {
				responses[cap] = cloneJson(val);
			}
		}

		// Parse errors
		if (fixtures.errors !== undefined) {
			if (!isRecord(fixtures.errors)) {
				throw new FixtureError('fixtures.errors must be an object.');
			}
			for (const [cap, raw] of Object.entries(fixtures.errors)) {
				const list = Array.isArray(raw) ? raw : [raw];
				errors[cap] = list.map((item) => {
					if (!isRecord(item) || typeof item.code !== 'string' || item.code.length === 0) {
						throw new FixtureError(`Invalid error fixture for capability "${cap}".`);
					}
					return cloneJson(item as unknown as ResponseErrorSpec);
				});
			}
		}

		// Parse domain collections (any non-reserved array key)
		for (const [key, value] of Object.entries(fixtures)) {
			if (RESERVED_FIXTURE_KEYS.has(key)) {
				continue;
			}
			if (Array.isArray(value)) {
				collections[key] = value.map((item) => {
					if (!isRecord(item)) {
						throw new FixtureError(`Domain collection "${key}" items must be objects.`);
					}
					const copy = cloneJson(item);
					if (copy.id === undefined) {
						copy.id = `${key}-${nextAutoId++}`;
					}
					return copy;
				});
			}
		}

		return { users: cloneJson(users) };
	};

	const scopes = async (user: string, scopeNames: string[]): Promise<Record<string, boolean>> => {
		const userRoles = Object.hasOwn(users, user) ? users[user]! : [];
		return usableWebScopes(surface, userRoles, scopeNames, scopeNames);
	};

	const arrange = async (fixtures: Record<string, unknown>, scopeNames: string[]) => {
		await reset();
		const seeded = await seed(fixtures);
		const perUser: Record<string, Record<string, boolean>> = {};
		for (const alias of Object.keys(seeded.users)) {
			perUser[alias] = await scopes(alias, scopeNames);
		}
		return { users: seeded.users, scopes: perUser };
	};

	const call = async (user: string, rawCapability: string, rawInput: unknown): Promise<unknown> => {
		const capability = resolveCapabilityName(rawCapability);
		const declared = Object.hasOwn(surface.capabilities, capability) ? surface.capabilities[capability] : undefined;
		if (!declared) {
			throw new SandboxCallError('graft_unknown_capability', `Capability "${rawCapability}" is not declared on this surface.`);
		}

		const userRoles = Object.hasOwn(users, user) ? users[user]! : [];
		const usable = usableWebScopes(surface, userRoles, declared.scopes, declared.scopes);
		const missing = declared.scopes.filter((scope) => !usable[scope]);
		if (missing.length > 0) {
			throw new SandboxCallError('graft_not_granted', `Viewer "${user}" cannot use scope(s): ${missing.join(', ')}.`);
		}

		const sanitized = validateAndSanitizeInput(rawInput);
		if (!sanitized.ok) {
			throw new SandboxCallError('graft_invalid_input', `Invalid input for "${capability}": ${sanitized.message}`);
		}
		const value = sanitized.value;
		if (containsUnsafeKey(value)) {
			throw new SandboxCallError('graft_invalid_input', `Input for "${capability}" contains an unsafe key.`);
		}
		const validateInput = compileSchema(declared.input as object | boolean);
		if (!validateInput(value)) {
			const details = formatSchemaErrors(validateInput.errors);
			throw new SandboxCallError('graft_invalid_input', `Invalid input for "${capability}": ${details[0]}`);
		}

		// 1. Check explicit errors fixture
		const errorMatch = lookupFixtureKey(errors, capability);
		if (errorMatch) {
			for (const spec of errorMatch.value) {
				if (spec.role && !userRoles.includes(spec.role)) {
					continue;
				}
				if (spec.when && (!isRecord(value) || !matchesRecord(spec.when, value))) {
					continue;
				}
				throw new SandboxCallError(spec.code, spec.message ?? `Simulated error "${spec.code}" on "${capability}".`);
			}
		}

		const inputKey = canonicalJson(value ?? null);
		const capInputKey = `${capability}\0${inputKey}`;

		// 2. Check targeted pushed response, then explicit responses fixture
		let rawOutput: unknown;
		let resolved = false;
		if (pushedOutputByKey.has(capInputKey)) {
			rawOutput = cloneJson(pushedOutputByKey.get(capInputKey));
			resolved = true;
		}
		const responseMatch = !resolved ? lookupFixtureKey(responses, capability) : undefined;
		if (responseMatch) {
			const entry = responseMatch.value;
			if (isResponseEnvelope(entry)) {
				if (Array.isArray(entry.rules)) {
					for (const rule of entry.rules) {
						if (rule.role && !userRoles.includes(rule.role)) {
							continue;
						}
						if (rule.afterCall && !callEntries.some((c) => c.capability === resolveCapabilityName(rule.afterCall!))) {
							continue;
						}
						if (rule.when && (!isRecord(value) || !matchesRecord(rule.when, value))) {
							continue;
						}
						if (rule.error) {
							throw new SandboxCallError(rule.error.code, rule.error.message ?? `Simulated error "${rule.error.code}" on "${capability}".`);
						}
						applyUpdates(rule.updates ?? rule.after);
						rawOutput = cloneJson(rule.output);
						resolved = true;
						break;
					}
				}
				if (!resolved && Array.isArray(entry.sequence) && entry.sequence.length > 0) {
					const idx = sequenceCursor.get(responseMatch.key) ?? 0;
					const item = entry.sequence[Math.min(idx, entry.sequence.length - 1)];
					sequenceCursor.set(responseMatch.key, idx + 1);
					if (isResponseEnvelope(item)) {
						if (item.error) {
							throw new SandboxCallError(item.error.code, item.error.message ?? `Simulated error "${item.error.code}" on "${capability}".`);
						}
						applyUpdates(item.updates ?? item.after);
						rawOutput = cloneJson(item.output);
					} else {
						rawOutput = cloneJson(item);
					}
					resolved = true;
				}
				if (!resolved && entry.error) {
					throw new SandboxCallError(entry.error.code, entry.error.message ?? `Simulated error "${entry.error.code}" on "${capability}".`);
				}
				if (!resolved && 'output' in entry) {
					applyUpdates(entry.updates ?? entry.after);
					rawOutput = cloneJson(entry.output);
					resolved = true;
				}
			} else {
				rawOutput = cloneJson(entry);
				resolved = true;
			}
		}

		// 3. Domain collection simulation fallback
		if (!resolved) {
			const sim = simulateCollection(capability, declared, isRecord(value) ? value : {});
			if (sim.matched) {
				rawOutput = sim.output;
				resolved = true;
			}
		}

		if (!resolved) {
			throw new SandboxCallError('graft_no_fixture_response', `No fixture response or domain collection seeded for "${capability}".`);
		}

		const projected = checkOutput(declared, rawOutput);
		callEntries.push({
			user,
			roles: [...userRoles],
			capability,
			kind: declared.kind,
			input: cloneJson(value),
			output: cloneJson(projected),
		});

		// Track latest projected read output so `{ push, mode: 'patch' }` verifier steps have an input-scoped patch base
		if (declared.kind === 'read') {
			lastOutputByCapability.set(capability, cloneJson(projected));
			lastOutputByKey.set(capInputKey, cloneJson(projected));
		}

		// Update cached value for any matching live subscribers
		for (const sub of subscribers) {
			if (sub.capability === capability && sub.inputKey === inputKey) {
				sub.currentValue = cloneJson(projected);
			}
		}

		return cloneJson(projected);
	};

	const slotInstances = async (_user: string, slot: string): Promise<Array<Record<string, unknown>>> => {
		if (Object.hasOwn(slotFixtures, slot)) {
			return cloneJson(slotFixtures[slot]!);
		}
		if (Object.hasOwn(slotFixtures, '*')) {
			return cloneJson(slotFixtures['*']!);
		}
		const declaredSlot = Object.hasOwn(surface.slots, slot) ? surface.slots[slot] : undefined;
		if (declaredSlot?.provides && isRecord(declaredSlot.provides) && isRecord(declaredSlot.provides.properties)) {
			// Synthesize a minimal slot prop object matching required keys when no explicit slot fixture was provided.
			const synth: Record<string, unknown> = {};
			for (const [k, propSchema] of Object.entries(declaredSlot.provides.properties)) {
				if (isRecord(propSchema) && propSchema.type === 'object' && isRecord(propSchema.properties)) {
					const nested: Record<string, unknown> = {};
					for (const [nk, nSchema] of Object.entries(propSchema.properties)) {
						if (isRecord(nSchema) && nSchema.type === 'string') {
							nested[nk] = `${k}-1`;
						}
					}
					synth[k] = nested;
				} else if (isRecord(propSchema) && propSchema.type === 'string') {
					synth[k] = `${k}-1`;
				}
			}
			return [synth];
		}
		return [{}];
	};

	const assert = async (kind: string, expected: unknown): Promise<{ ok: boolean; actual: unknown }> => {
		if (kind === 'called') {
			const specs = Array.isArray(expected) ? expected : [expected];
			for (const rawSpec of specs) {
				if (typeof rawSpec === 'string') {
					const target = resolveCapabilityName(rawSpec);
					if (!callEntries.some((c) => c.capability === target)) {
						return { ok: false, actual: callEntries };
					}
				} else if (isRecord(rawSpec) && typeof rawSpec.capability === 'string') {
					const target = resolveCapabilityName(rawSpec.capability);
					const matching = callEntries.filter((c) => {
						if (c.capability !== target) {
							return false;
						}
						if (typeof rawSpec.user === 'string' && c.user !== rawSpec.user) {
							return false;
						}
						if (isRecord(rawSpec.input) && (!isRecord(c.input) || !matchesRecord(rawSpec.input, c.input))) {
							return false;
						}
						return true;
					});
					const minCount = typeof rawSpec.count === 'number' ? rawSpec.count : 1;
					if (typeof rawSpec.count === 'number' ? matching.length !== rawSpec.count : matching.length < minCount) {
						return { ok: false, actual: callEntries };
					}
				} else {
					return { ok: false, actual: `Malformed "called" assertion operand: ${JSON.stringify(rawSpec)}` };
				}
			}
			return { ok: true, actual: callEntries };
		}

		if (kind === 'not_called' || kind === 'notCalled') {
			const names = Array.isArray(expected) ? expected : [expected];
			for (const name of names) {
				if (typeof name !== 'string') {
					return { ok: false, actual: `Malformed "${kind}" assertion operand: ${JSON.stringify(name)}` };
				}
				const target = resolveCapabilityName(name);
				if (callEntries.some((c) => c.capability === target)) {
					return { ok: false, actual: callEntries };
				}
			}
			return { ok: true, actual: callEntries };
		}

		if (kind === 'mutations') {
			const writes = callEntries.filter((c) => c.kind === 'write');
			const specs = Array.isArray(expected) ? expected : [expected];
			if (writes.length < specs.length) {
				return { ok: false, actual: writes };
			}
			let cursor = 0;
			for (const spec of specs) {
				if (!isRecord(spec) || typeof spec.capability !== 'string') {
					return { ok: false, actual: `Malformed "mutations" assertion operand: ${JSON.stringify(spec)}` };
				}
				const target = resolveCapabilityName(spec.capability);
				let matchedIdx = -1;
				for (let idx = cursor; idx < writes.length; idx += 1) {
					const w = writes[idx]!;
					if (
						w.capability === target &&
						(!isRecord(spec.input) || (isRecord(w.input) && matchesRecord(spec.input, w.input)))
					) {
						matchedIdx = idx;
						break;
					}
				}
				if (matchedIdx === -1) {
					return { ok: false, actual: writes };
				}
				cursor = matchedIdx + 1;
			}
			return { ok: true, actual: writes };
		}

		if (kind === 'calls') {
			const specs = Array.isArray(expected) ? expected : [expected];
			for (const spec of specs) {
				if (!isRecord(spec) || typeof spec.capability !== 'string') {
					return { ok: false, actual: `Malformed "calls" assertion operand: ${JSON.stringify(spec)}` };
				}
				const target = resolveCapabilityName(spec.capability);
				const found = callEntries.some(
					(c) =>
						c.capability === target &&
						(typeof spec.user !== 'string' || c.user === spec.user) &&
						(!isRecord(spec.input) || (isRecord(c.input) && matchesRecord(spec.input, c.input))),
				);
				if (!found) {
					return { ok: false, actual: callEntries };
				}
			}
			return { ok: true, actual: callEntries };
		}

		if (Object.hasOwn(collections, kind)) {
			const items = collections[kind]!;
			const expectedList = Array.isArray(expected) ? expected : [expected];
			for (const spec of expectedList) {
				if (!isRecord(spec)) {
					return { ok: false, actual: `Malformed "${kind}" collection assertion operand: ${JSON.stringify(spec)}` };
				}
				if (!items.some((item) => matchesRecord(spec, item))) {
					return { ok: false, actual: cloneJson(items) };
				}
			}
			return { ok: true, actual: cloneJson(items) };
		}

		return { ok: false, actual: `Unknown assertion kind "${kind}".` };
	};

	const subscribe = (capability: string, input: unknown, listener: (event: SubscriptionEvent) => void): Unsubscribe => {
		const canonical = resolveCapabilityName(capability);
		const sanitized = validateAndSanitizeInput(input);
		if (!sanitized.ok) {
			throw new SandboxCallError('graft_invalid_input', `Invalid subscription input for "${canonical}": ${sanitized.message}`);
		}
		const inputKey = canonicalJson(sanitized.value ?? null);
		const capInputKey = `${canonical}\0${inputKey}`;
		const cached = pushedOutputByKey.has(capInputKey)
			? pushedOutputByKey.get(capInputKey)
			: lastOutputByKey.has(capInputKey)
				? lastOutputByKey.get(capInputKey)
				: lastOutputByCapability.has(canonical)
					? lastOutputByCapability.get(canonical)
					: undefined;
		const entry: SandboxSubscriber = {
			capability: canonical,
			inputKey,
			currentValue: cached !== undefined ? cloneJson(cached) : undefined,
			listener,
		};
		subscribers.add(entry);
		return () => {
			subscribers.delete(entry);
		};
	};

	const emitSubscription = (
		rawCapability: string,
		event: SubscriptionEvent,
		input?: unknown,
		options?: { allowedModes?: readonly SubscriptionMode[] },
	): { ok: true; event: SubscriptionEvent; delivered: number } | { ok: false; code: string; message: string } => {
		const capability = resolveCapabilityName(rawCapability);
		const declared = Object.hasOwn(surface.capabilities, capability) ? surface.capabilities[capability] : undefined;
		if (!declared || declared.kind !== 'read' || !declared.subscription) {
			return {
				ok: false,
				code: 'graft_not_subscribable',
				message: `Capability "${rawCapability}" does not support live subscriptions.`,
			};
		}
		let targetInputKey: string | undefined;
		if (input !== undefined) {
			const sanitizedInput = validateAndSanitizeInput(input);
			if (!sanitizedInput.ok) {
				return {
					ok: false,
					code: 'graft_invalid_input',
					message: `Invalid subscription input for "${rawCapability}": ${sanitizedInput.message}`,
				};
			}
			targetInputKey = canonicalJson(sanitizedInput.value ?? null);
		}
		const matching = [...subscribers].filter(
			(s) => s.capability === capability && (targetInputKey === undefined || s.inputKey === targetInputKey),
		);
		const capInputKey = targetInputKey !== undefined ? `${capability}\0${targetInputKey}` : undefined;
		let sampleCurrent: unknown;
		if (matching[0] && matching[0].currentValue !== undefined) {
			sampleCurrent = matching[0].currentValue;
		} else if (capInputKey !== undefined) {
			if (pushedOutputByKey.has(capInputKey)) {
				sampleCurrent = pushedOutputByKey.get(capInputKey);
			} else if (lastOutputByKey.has(capInputKey)) {
				sampleCurrent = lastOutputByKey.get(capInputKey);
			} else if (broadcastOutputByCapability.has(capability)) {
				sampleCurrent = broadcastOutputByCapability.get(capability);
			}
		} else if (broadcastOutputByCapability.has(capability)) {
			sampleCurrent = broadcastOutputByCapability.get(capability);
		} else if (lastOutputByCapability.has(capability)) {
			sampleCurrent = lastOutputByCapability.get(capability);
		}
		const processed = processSubscriptionEvent(declared, sampleCurrent, event, {
			allowedModes: options?.allowedModes ?? declared.subscription.modes,
			maxOutputBytes: declared.guards?.maxOutputBytes,
		});
		if (!processed.ok) {
			return {
				ok: false,
				code: processed.error.code,
				message: processed.error.message,
			};
		}
		if ((processed.event.type === 'snapshot' || processed.event.type === 'patch') && processed.nextValue !== undefined) {
			const nextClone = cloneJson(processed.nextValue);
			if (capInputKey !== undefined) {
				pushedOutputByKey.set(capInputKey, nextClone);
				lastOutputByKey.set(capInputKey, cloneJson(nextClone));
			} else {
				lastOutputByCapability.set(capability, nextClone);
				broadcastOutputByCapability.set(capability, cloneJson(nextClone));
				responses[capability] = cloneJson(nextClone);
				for (const key of [...pushedOutputByKey.keys()]) {
					if (key.startsWith(`${capability}\0`)) {
						pushedOutputByKey.delete(key);
					}
				}
				for (const key of [...lastOutputByKey.keys()]) {
					if (key.startsWith(`${capability}\0`)) {
						lastOutputByKey.delete(key);
					}
				}
			}
		}
		let delivered = 0;
		for (const sub of matching) {
			const perSub = processSubscriptionEvent(declared, sub.currentValue, event, {
				allowedModes: options?.allowedModes ?? declared.subscription.modes,
				maxOutputBytes: declared.guards?.maxOutputBytes,
			});
			if (!perSub.ok) {
				return { ok: false, code: perSub.error.code, message: perSub.error.message };
			}
			sub.currentValue = perSub.nextValue;
			if (perSub.nextValue !== undefined) {
				lastOutputByKey.set(`${capability}\0${sub.inputKey}`, cloneJson(perSub.nextValue));
			}
			sub.listener(perSub.event);
			delivered += 1;
		}
		return { ok: true, event: processed.event, delivered };
	};

	const push = async (rawCapability: string, event: SubscriptionEvent, input?: unknown): Promise<void> => {
		const result = emitSubscription(rawCapability, event, input);
		if (!result.ok) {
			throw new SandboxCallError(result.code, result.message);
		}
	};

	return {
		async prepare(nextSurface: Surface): Promise<void> {
			surface = nextSurface;
			migrations = buildMigrationMaps(surface);
		},
		reset,
		seed,
		scopes,
		arrange,
		call,
		slotInstances,
		assert,
		journal: () => cloneJson(callEntries),
		subscribe,
		push,
		emitSubscription,
	};
}

/**
 * Verifies one or more builds against their specs and surfaces in zero-network
 * `ContractSandbox` instances.
 */
export async function verifyInWebSandbox(
	targets: readonly WebVerifyTarget[],
	options?: { captureSnapshots?: boolean },
): Promise<Verification[]> {
	const results: Verification[] = [];
	for (const target of targets) {
		const sandbox = createWebContractSandbox(target.surface);
		const verification = await verifyBuild({
			build: target.build,
			spec: target.spec,
			surface: target.surface,
			sandbox,
			format: webA2UIFormat,
			createCan: (usable) => createCan(usable),
			...(target.grant ? { grant: target.grant } : {}),
			...(options?.captureSnapshots ? { captureSnapshots: true } : {}),
		});
		results.push(verification);
	}
	return results;
}

/**
 * Re-verifies every matching build in a `CustomizationBundle` inside a
 * zero-network browser `ContractSandbox` without trusting caller-supplied
 * verification claims.
 */
export async function verifyBundleInBrowser(
	bundle: CustomizationBundle,
	surface: Surface,
): Promise<WebBundleVerificationResult> {
	const diagnostics: Diagnostic[] = [];
	if (!isRecord(bundle) || bundle.graft !== 1 || bundle.kind !== 'customization') {
		diagnostics.push({
			severity: 'error',
			code: 'bundle-invalid-shape',
			message: 'Not a valid Graft customization bundle (expected graft: 1, kind: "customization").',
		});
		return { ok: false, diagnostics, results: [] };
	}

	// Validate optional provenance (`forkedFrom`, `createdAt`)
	const provenanceDiagnostics = validateBundleProvenance(bundle.provenance);
	diagnostics.push(...provenanceDiagnostics);

	// Validate spec source and hash integrity
	if (!isRecord(bundle.spec) || typeof bundle.spec.source !== 'string' || typeof bundle.spec.hash !== 'string') {
		diagnostics.push({
			severity: 'error',
			code: 'bundle-invalid-spec',
			message: 'Bundle spec is missing source or hash.',
		});
		return { ok: false, diagnostics, results: [] };
	}

	const computedSpecHash = await hashSpec(bundle.spec.source);
	if (computedSpecHash !== bundle.spec.hash) {
		diagnostics.push({
			severity: 'error',
			code: 'bundle-spec-hash-mismatch',
			message: `Bundle spec hash (${bundle.spec.hash}) does not match source (${computedSpecHash}).`,
		});
	}

	const specValidation = validateSpec(bundle.spec.source, { surface });
	diagnostics.push(...specValidation.diagnostics);
	if (specValidation.spec) {
		if (!isRecord(bundle.spec.manifest) || canonicalJson(bundle.spec.manifest) !== canonicalJson(specValidation.spec.manifest)) {
			diagnostics.push({
				severity: 'error',
				code: 'bundle-manifest-mismatch',
				message: 'Bundle spec.manifest does not match the manifest parsed from spec.source.',
			});
		}
	}
	if (!specValidation.spec || diagnostics.some((d) => d.severity === 'error')) {
		return { ok: false, diagnostics, results: [] };
	}

	const matchingBuilds = (Array.isArray(bundle.builds) ? bundle.builds : []).filter(
		(entry) => isRecord(entry) && isRecord(entry.build) && entry.build.surface?.hash === surface.hash,
	);
	if (matchingBuilds.length === 0) {
		diagnostics.push({
			severity: 'error',
			code: 'bundle-no-matching-build',
			message: `Bundle contains no build matching surface hash "${surface.hash ?? 'unknown'}".`,
		});
		return { ok: false, diagnostics, results: [] };
	}

	const results: Array<{ buildHash?: string; verification: Verification }> = [];
	let acceptedBuild: Build | undefined;
	let acceptedVerification: Verification | undefined;

	for (const entry of matchingBuilds) {
		const build = entry.build;
		const buildValidation = await validateBuild(build, surface, {
			format: webA2UIFormat,
			spec: { spec: specValidation.spec, hash: computedSpecHash },
		});
		diagnostics.push(...buildValidation.diagnostics);
		if (buildValidation.diagnostics.some((d) => d.severity === 'error')) {
			continue;
		}

		// Re-run frozen checks locally in zero-network ContractSandbox (never trust entry.verification.passed)
		const [verification] = await verifyInWebSandbox([
			{ build, spec: specValidation.spec, surface },
		]);
		if (verification) {
			results.push({ buildHash: verification.build, verification });
			const claimedBuildHash = isRecord(entry.verification) ? entry.verification.build : undefined;
			const hashMismatch = claimedBuildHash !== undefined && claimedBuildHash !== verification.build;
			if (hashMismatch) {
				diagnostics.push({
					severity: 'error',
					code: 'bundle-build-hash-mismatch',
					message: `Bundle verification build hash (${String(claimedBuildHash)}) does not match build content (${verification.build}).`,
				});
			}
			if (!verification.passed) {
				const failures = verification.results
					.filter((r) => !r.passed)
					.flatMap((r) => r.failures.map((f) => `${r.criterion}: ${f}`));
				diagnostics.push({
					severity: 'error',
					code: 'bundle-verification-failed',
					message: failures.length > 0 ? `Sandbox verification failed: ${failures.join('; ')}` : 'Sandbox verification failed.',
				});
			} else if (!hashMismatch && !acceptedVerification) {
				acceptedBuild = build;
				acceptedVerification = verification;
			}
		}
	}

	const ok = acceptedVerification !== undefined && !diagnostics.some((d) => d.severity === 'error');
	return {
		ok,
		diagnostics,
		results,
		...(acceptedVerification ? { verification: acceptedVerification } : {}),
		...(acceptedBuild ? { build: acceptedBuild } : {}),
		spec: specValidation.spec,
	};
}
