import { evaluate, MAX_EVAL_STEPS, type EvalBudget, type EvalContext } from '../build/evaluate.ts';
import { UNSAFE_KEYS } from '../build/expressions.ts';
import type { BridgeRuntime } from '../build/format.ts';
import type { Build } from '../build/types.ts';
import { GuardError } from '../gateway/guards.ts';
import { compileSchema } from '../schema.ts';
import type { JsonSchema } from '../surface/types.ts';
import { BridgeInvokeError, isBridgeBuild, MAX_BRIDGE_CALLS_PER_METHOD } from './types.ts';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: object): boolean {
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		return false;
	}
	if (ArrayBuffer.isView(value)) {
		return false;
	}
	try {
		return Object.prototype.toString.call(value) === '[object Object]';
	} catch {
		return false;
	}
}

function isJsonPrimitive(value: unknown): boolean {
	return (
		value === null ||
		typeof value === 'boolean' ||
		typeof value === 'string' ||
		(typeof value === 'number' && Number.isFinite(value))
	);
}

const MAX_WALK_DEPTH = 64;
const MAX_WALK_NODES = 10_000;
const MAX_WALK_STRING_CHARS = 4 * 1024 * 1024;

interface WalkState {
	ancestors: Set<object>;
	remaining: number;
	remainingChars: number;
	invalid: boolean;
	schemaCycle?: boolean;
}

function chargeStringChars(state: WalkState, value: string): boolean {
	state.remainingChars -= value.length;
	if (state.remainingChars < 0) {
		state.invalid = true;
		return false;
	}
	return true;
}

/**
 * Recursively detects any own `__proto__`, `constructor`, or `prototype` key
 * (enumerable OR non-enumerable, at any depth) using `Object.getOwnPropertyNames`.
 * Cycle- and DAG-safe (`visited`) and fails closed on non-plain objects,
 * excessive depth (`> maxDepth`), or edge/node-visit budget (`> maxNodes`).
 */
export function containsUnsafeKey(value: unknown, maxDepth = MAX_WALK_DEPTH, maxNodes = MAX_WALK_NODES): boolean {
	const visited = new Set<object>();
	const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
	let visitedNodes = 0;
	while (stack.length > 0) {
		const current = stack.pop()!;
		const { node, depth } = current;
		if (node === null || node === undefined || typeof node !== 'object') {
			continue;
		}
		if (depth > maxDepth) {
			return true;
		}
		if (visited.has(node)) {
			continue;
		}
		if (!Array.isArray(node) && !isPlainObject(node)) {
			return true;
		}
		visitedNodes++;
		if (visitedNodes > maxNodes) {
			return true;
		}
		visited.add(node);
		const names = Object.getOwnPropertyNames(node);
		visitedNodes += names.length;
		if (visitedNodes > maxNodes) {
			return true;
		}
		for (const name of names) {
			if (UNSAFE_KEYS.has(name)) {
				return true;
			}
		}
		for (const name of names) {
			const child = (node as Record<string, unknown>)[name];
			if (child !== null && child !== undefined && typeof child === 'object') {
				stack.push({ node: child, depth: depth + 1 });
			}
		}
	}
	return false;
}

/**
 * Detects non-JSON primitives (`undefined`, `BigInt`, `NaN`, `Infinity`, `symbol`,
 * `function`), non-plain objects (`TypedArray`, boxed `String`/`Number`/`Boolean`,
 * `Date`, `Map`, `Set`, `RegExp`, etc.), sparse array holes, cyclic object/array
 * graphs (active-path ancestor back-edges), excessive nesting depth (`> maxDepth`),
 * and oversized / exponential DAG payloads exceeding the visit budget (`> maxNodes`).
 * Valid small non-cyclic shared sibling references remain allowed.
 * When `allowUndefinedObjectProps` is true, plain-object own properties with value
 * `undefined` are allowed (e.g. raw capability results prior to projection).
 */
function hasInvalidJsonGraph(
	value: unknown,
	allowUndefinedObjectProps = false,
	maxDepth = MAX_WALK_DEPTH,
	maxNodes = MAX_WALK_NODES,
): boolean {
	if (value === null || typeof value !== 'object') {
		return !isJsonPrimitive(value);
	}
	const ancestors = new Set<object>();
	const stack: Array<{ node: object; depth: number; exiting: boolean }> = [{ node: value, depth: 0, exiting: false }];
	let visitedNodes = 1;
	if (visitedNodes > maxNodes) {
		return true;
	}
	while (stack.length > 0) {
		const frame = stack.pop()!;
		if (frame.exiting) {
			ancestors.delete(frame.node);
			continue;
		}
		const { node, depth } = frame;
		if (depth > maxDepth) {
			return true;
		}
		if (ancestors.has(node)) {
			return true;
		}
		const isArray = Array.isArray(node);
		if (!isArray && !isPlainObject(node)) {
			return true;
		}
		ancestors.add(node);
		stack.push({ node, depth, exiting: true });
		if (isArray) {
			if (node.length > maxNodes - visitedNodes) {
				return true;
			}
			visitedNodes += node.length;
			for (let i = node.length - 1; i >= 0; i--) {
				if (!Object.hasOwn(node, i)) {
					return true;
				}
				const item = node[i];
				if (item !== null && typeof item === 'object') {
					stack.push({ node: item, depth: depth + 1, exiting: false });
				} else if (!isJsonPrimitive(item)) {
					return true;
				}
			}
		} else {
			const keys = Object.keys(node);
			if (keys.length > maxNodes - visitedNodes) {
				return true;
			}
			visitedNodes += keys.length;
			for (let i = keys.length - 1; i >= 0; i--) {
				const prop = (node as Record<string, unknown>)[keys[i]!];
				if (prop !== null && typeof prop === 'object') {
					stack.push({ node: prop, depth: depth + 1, exiting: false });
				} else if (!(allowUndefinedObjectProps && prop === undefined) && !isJsonPrimitive(prop)) {
					return true;
				}
			}
		}
	}
	return false;
}

function containsUndefinedOrCycle(value: unknown, maxDepth = MAX_WALK_DEPTH, maxNodes = MAX_WALK_NODES): boolean {
	return hasInvalidJsonGraph(value, false, maxDepth, maxNodes);
}

function stripUnsafeKeysInternal(value: unknown, depth: number, state: WalkState): unknown {
	if (state.remaining <= 0 || state.remainingChars < 0) {
		state.invalid = true;
		return null;
	}
	state.remaining--;
	if (value === null || typeof value !== 'object') {
		if (!isJsonPrimitive(value)) {
			state.invalid = true;
			return null;
		}
		if (typeof value === 'string' && !chargeStringChars(state, value)) {
			return null;
		}
		return value;
	}
	const isArray = Array.isArray(value);
	if (depth > MAX_WALK_DEPTH || state.ancestors.has(value) || (!isArray && !isPlainObject(value))) {
		state.invalid = true;
		return null;
	}
	state.ancestors.add(value);
	try {
		if (isArray) {
			const out: unknown[] = [];
			for (let i = 0; i < value.length; i++) {
				if (state.remaining <= 0 || state.remainingChars < 0) {
					state.invalid = true;
					break;
				}
				if (!Object.hasOwn(value, i)) {
					state.invalid = true;
					state.remaining--;
					out.push(undefined);
					continue;
				}
				out.push(stripUnsafeKeysInternal(value[i], depth + 1, state));
			}
			return out;
		}
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			if (state.remaining <= 0 || state.remainingChars < 0) {
				state.invalid = true;
				break;
			}
			const val = (value as Record<string, unknown>)[key];
			if (!UNSAFE_KEYS.has(key) && val !== undefined) {
				if (!chargeStringChars(state, key)) {
					break;
				}
				out[key] = stripUnsafeKeysInternal(val, depth + 1, state);
			} else {
				state.remaining--;
			}
		}
		return out;
	} finally {
		state.ancestors.delete(value);
	}
}

// Memoize stripped schema clones per source object so compileSchema's WeakMap cache
// stays effective across repeated element projections (matching schema.ts's immutability contract).
const strippedAllOfCache = new WeakMap<object, Record<string, unknown> | null>();
const strippedCombinatorCache: Record<'anyOf' | 'oneOf', WeakMap<object, Record<string, unknown> | null>> = {
	anyOf: new WeakMap(),
	oneOf: new WeakMap(),
};
const failedSchemaCache = new WeakSet<object>();

function stripSchemaKey(
	schema: Record<string, unknown>,
	key: 'allOf' | 'anyOf' | 'oneOf',
	cache: WeakMap<object, Record<string, unknown> | null>,
): Record<string, unknown> | null {
	const cached = cache.get(schema);
	if (cached !== undefined) {
		return cached;
	}
	const { [key]: _removed, ...rest } = schema;
	const stripped = Object.keys(rest).length > 0 ? rest : null;
	cache.set(schema, stripped);
	return stripped;
}

function flattenAllOfSchemas(
	schemas: JsonSchema[],
	state: WalkState,
): { hasFalse: boolean; objects: Array<Record<string, unknown>> } {
	const objects: Array<Record<string, unknown>> = [];
	const seen = new Set<object>();
	const ancestors = new Set<object>();
	const stack: Array<{ schema: JsonSchema; depth: number; exiting?: boolean }> = [];
	for (let i = schemas.length - 1; i >= 0; i--) {
		stack.push({ schema: schemas[i]!, depth: 0 });
	}
	while (stack.length > 0) {
		const frame = stack.pop()!;
		if (frame.exiting) {
			ancestors.delete(frame.schema as object);
			continue;
		}
		const { schema, depth } = frame;
		if (state.remaining <= 0 || depth > MAX_WALK_DEPTH) {
			state.invalid = true;
			return { hasFalse: true, objects };
		}
		if (schema === false) {
			return { hasFalse: true, objects };
		}
		if (schema === true || !isPlainRecord(schema)) {
			continue;
		}
		if (ancestors.has(schema)) {
			state.schemaCycle = true;
			state.invalid = true;
			return { hasFalse: true, objects };
		}
		if (seen.has(schema)) {
			continue;
		}
		seen.add(schema);
		state.remaining--;
		if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
			const allOf = schema.allOf;
			const rest = stripSchemaKey(schema, 'allOf', strippedAllOfCache);
			if (rest !== null) {
				objects.push(rest);
			}
			ancestors.add(schema);
			stack.push({ schema, depth, exiting: true });
			for (let i = allOf.length - 1; i >= 0; i--) {
				stack.push({ schema: allOf[i] as JsonSchema, depth: depth + 1 });
			}
		} else {
			objects.push(schema);
		}
	}
	return { hasFalse: false, objects };
}

function safeValidateSchema(schema: JsonSchema, value: unknown): boolean {
	const isObj = typeof schema === 'object' && schema !== null;
	if (isObj && failedSchemaCache.has(schema)) {
		return false;
	}
	let validate: ReturnType<typeof compileSchema>;
	try {
		validate = compileSchema(schema);
	} catch {
		if (isObj) {
			failedSchemaCache.add(schema);
		}
		return false;
	}
	try {
		return validate(value);
	} catch {
		return false;
	}
}

function mergeProjectedValues(base: unknown, extra: unknown, depth: number, state: WalkState): unknown {
	if (state.remaining <= 0 || depth > MAX_WALK_DEPTH) {
		state.invalid = true;
		return base;
	}
	state.remaining--;
	if (
		base !== null &&
		typeof base === 'object' &&
		!Array.isArray(base) &&
		isPlainObject(base) &&
		extra !== null &&
		typeof extra === 'object' &&
		!Array.isArray(extra) &&
		isPlainObject(extra)
	) {
		const merged: Record<string, unknown> = {};
		for (const [key, val] of Object.entries(base as Record<string, unknown>)) {
			if (state.remaining <= 0) {
				state.invalid = true;
				return merged;
			}
			if (!UNSAFE_KEYS.has(key)) {
				merged[key] = val;
				state.remaining--;
			}
		}
		for (const [key, val] of Object.entries(extra as Record<string, unknown>)) {
			if (state.remaining <= 0) {
				state.invalid = true;
				return merged;
			}
			if (UNSAFE_KEYS.has(key)) {
				continue;
			}
			if (Object.hasOwn(merged, key)) {
				merged[key] = mergeProjectedValues(merged[key], val, depth + 1, state);
				if (state.invalid) {
					return merged;
				}
			} else {
				merged[key] = val;
				state.remaining--;
			}
		}
		return merged;
	}
	if (Array.isArray(base) && Array.isArray(extra) && base.length === extra.length) {
		const merged: unknown[] = [];
		for (let i = 0; i < base.length; i++) {
			if (state.remaining <= 0) {
				state.invalid = true;
				return merged;
			}
			merged.push(mergeProjectedValues(base[i], extra[i], depth + 1, state));
			if (state.invalid) {
				return merged;
			}
		}
		return merged;
	}
	return base;
}

function projectToSchemasInternal(
	schemas: JsonSchema[],
	value: unknown,
	depth: number,
	state: WalkState,
	activeOwners?: ReadonlySet<object>,
	allowOwnerFallback = false,
): unknown {
	if (state.remaining <= 0 || state.remainingChars < 0) {
		state.invalid = true;
		return null;
	}
	if (depth > MAX_WALK_DEPTH) {
		state.invalid = true;
		return null;
	}
	const { hasFalse, objects } = flattenAllOfSchemas(schemas, state);
	if (hasFalse) {
		state.remaining--;
		if (state.schemaCycle) {
			state.invalid = true;
			if (value === null || typeof value !== 'object') {
				return null;
			}
			return Array.isArray(value) ? [] : {};
		}
		if (value === null || typeof value !== 'object') {
			if (!isJsonPrimitive(value)) {
				state.invalid = true;
				return null;
			}
			return value;
		}
		state.invalid = true;
		return null;
	}
	if (objects.length === 0) {
		return stripUnsafeKeysInternal(value, depth, state);
	}
	if (value === null || typeof value !== 'object') {
		state.remaining--;
		if (!isJsonPrimitive(value)) {
			state.invalid = true;
			return null;
		}
		if (typeof value === 'string' && !chargeStringChars(state, value)) {
			return null;
		}
		return value;
	}
	const isArray = Array.isArray(value);
	if (!isArray && !isPlainObject(value)) {
		state.remaining--;
		state.invalid = true;
		return null;
	}

	// Resolve anyOf/oneOf while retaining every enclosing sibling and allOf schema constraint.
	const branchOwnerIndex = objects.findIndex(
		(s) => (Array.isArray(s.anyOf) && s.anyOf.length > 0) || (Array.isArray(s.oneOf) && s.oneOf.length > 0),
	);
	if (branchOwnerIndex !== -1) {
		const ownerSchema = objects[branchOwnerIndex]!;
		const combinatorKey = Array.isArray(ownerSchema.anyOf) && ownerSchema.anyOf.length > 0 ? 'anyOf' : 'oneOf';
		const branches = ownerSchema[combinatorKey] as JsonSchema[];
		if (activeOwners?.has(ownerSchema) || activeOwners?.has(branches)) {
			state.schemaCycle = true;
			state.invalid = true;
			return isArray ? [] : {};
		}
		const siblingSchema = stripSchemaKey(ownerSchema, combinatorKey, strippedCombinatorCache[combinatorKey]);
		const remainingSchemas: JsonSchema[] = [];
		for (let i = 0; i < objects.length; i++) {
			if (i === branchOwnerIndex) {
				if (siblingSchema !== null) {
					remainingSchemas.push(siblingSchema);
				}
			} else {
				remainingSchemas.push(objects[i]!);
			}
		}

		const nextActiveOwners = new Set(activeOwners);
		nextActiveOwners.add(ownerSchema);
		nextActiveOwners.add(branches);

		let ownerFallback: { candidate: unknown; score: number } | undefined;
		for (const branch of branches) {
			if (state.remaining <= 0) {
				state.invalid = true;
				return null;
			}
			if (isPlainRecord(branch) && nextActiveOwners.has(branch)) {
				state.schemaCycle = true;
				state.invalid = true;
				return isArray ? [] : {};
			}
			const branchState: WalkState = {
				ancestors: state.ancestors,
				remaining: state.remaining - 1,
				remainingChars: state.remainingChars,
				invalid: false,
			};
			const candidate = projectToSchemasInternal(
				[...remainingSchemas, branch],
				value,
				depth + 1,
				branchState,
				nextActiveOwners,
				true,
			);
			state.remaining = branchState.remaining;
			state.remainingChars = branchState.remainingChars;
			if (branchState.schemaCycle) {
				state.schemaCycle = true;
				state.invalid = true;
				return isArray ? [] : {};
			}
			if (branchState.invalid || !safeValidateSchema(branch, candidate)) {
				continue;
			}
			if (!safeValidateSchema(ownerSchema, candidate)) {
				continue;
			}
			let matchedCount = 0;
			for (const s of schemas) {
				if (s === ownerSchema || safeValidateSchema(s, candidate)) {
					matchedCount++;
				}
			}
			if (matchedCount === schemas.length) {
				return candidate;
			}
			if (allowOwnerFallback && (!ownerFallback || matchedCount > ownerFallback.score)) {
				ownerFallback = { candidate, score: matchedCount };
			}
		}
		if (ownerFallback) {
			return ownerFallback.candidate;
		}
		// No anyOf/oneOf branch satisfied the owning combinator schema: fail closed so
		// invalid oneOf/anyOf combinations can never leak undeclared properties.
		state.invalid = true;
		return isArray ? [] : {};
	}

	state.remaining--;
	if (state.ancestors.has(value)) {
		state.invalid = true;
		return null;
	}
	state.ancestors.add(value);
	try {
		if (isArray) {
			const out: unknown[] = [];
			for (let i = 0; i < value.length; i++) {
				if (state.remaining <= 0 || state.remainingChars < 0) {
					state.invalid = true;
					break;
				}
				if (!Object.hasOwn(value, i)) {
					state.invalid = true;
					state.remaining--;
					out.push(undefined);
					continue;
				}
				const element = value[i];
				let itemForbidden = false;
				const elemSchemas: JsonSchema[] = [];
				for (const s of objects) {
					const prefixItems = Array.isArray(s.prefixItems) ? (s.prefixItems as JsonSchema[]) : undefined;
					if (prefixItems && i < prefixItems.length) {
						elemSchemas.push(prefixItems[i]!);
					} else if (s.items === false) {
						itemForbidden = true;
					} else if (s.items !== undefined) {
						elemSchemas.push(s.items as JsonSchema);
					}
				}
				if (!itemForbidden && elemSchemas.length === 0 && objects.some((s) => s.unevaluatedItems === false)) {
					const containsSchemas: JsonSchema[] = [];
					for (const s of objects) {
						if (Object.hasOwn(s, 'contains') && (typeof s.contains === 'boolean' || isPlainRecord(s.contains))) {
							containsSchemas.push(s.contains as JsonSchema);
						}
					}
					if (containsSchemas.length === 0) {
						itemForbidden = true;
					} else if (containsSchemas.length === 1) {
						elemSchemas.push(containsSchemas[0]!);
					} else {
						// Preserve fields contributed by every mutually compatible matching contains
						// projection for this element (e.g. allOf: [{ contains: A }, { contains: B }]
						// with unevaluatedItems: false) without requiring every element to satisfy every clause.
						const matchedCandidates: Array<{ schema: JsonSchema; candidate: unknown }> = [];
						for (const cs of containsSchemas) {
							if (state.remaining <= 0 || state.remainingChars < 0) {
								state.invalid = true;
								return [];
							}
							if (isPlainRecord(cs) && activeOwners?.has(cs)) {
								state.schemaCycle = true;
								state.invalid = true;
								return [];
							}
							const branchState: WalkState = {
								ancestors: state.ancestors,
								remaining: state.remaining - 1,
								remainingChars: state.remainingChars,
								invalid: false,
							};
							const candidate = projectToSchemasInternal([cs], element, depth + 1, branchState, activeOwners);
							state.remaining = branchState.remaining;
							state.remainingChars = branchState.remainingChars;
							if (branchState.schemaCycle) {
								state.schemaCycle = true;
								state.invalid = true;
								return [];
							}
							if (!branchState.invalid && safeValidateSchema(cs, candidate)) {
								matchedCandidates.push({ schema: cs, candidate });
							}
						}
						if (matchedCandidates.length === 0) {
							state.invalid = true;
							return [];
						}
						const contributing: JsonSchema[] = [matchedCandidates[0]!.schema];
						let merged: unknown = matchedCandidates[0]!.candidate;
						for (let c = 1; c < matchedCandidates.length; c++) {
							const entry = matchedCandidates[c]!;
							const nextMerged = mergeProjectedValues(merged, entry.candidate, depth + 1, state);
							if (state.invalid) {
								return [];
							}
							let compatible = true;
							for (const s of contributing) {
								if (state.remaining <= 0) {
									state.invalid = true;
									return [];
								}
								state.remaining--;
								if (!safeValidateSchema(s, nextMerged)) {
									compatible = false;
									break;
								}
							}
							if (compatible) {
								if (state.remaining <= 0) {
									state.invalid = true;
									return [];
								}
								state.remaining--;
								compatible = safeValidateSchema(entry.schema, nextMerged);
							}
							if (compatible) {
								merged = nextMerged;
								contributing.push(entry.schema);
							}
						}
						out.push(merged);
						continue;
					}
				}
				if (itemForbidden) {
					state.invalid = true;
					return [];
				}
				if (elemSchemas.length > 0) {
					out.push(projectToSchemasInternal(elemSchemas, element, depth + 1, state));
				} else {
					out.push(stripUnsafeKeysInternal(element, depth + 1, state));
				}
			}
			return out;
		}

		const record = value as Record<string, unknown>;
		const propertySchemas = new Map<string, JsonSchema[]>();
		let additionalForbidden = false;
		let additionalExplicitTrue = false;
		const additionalSchemas: JsonSchema[] = [];
		const additionalEntries: Array<{
			props: Record<string, JsonSchema> | undefined;
			schema: false | JsonSchema;
		}> = [];

		for (const s of objects) {
			const props = isPlainRecord(s.properties) ? (s.properties as Record<string, JsonSchema>) : undefined;
			if (props) {
				for (const key of Object.keys(props)) {
					if (UNSAFE_KEYS.has(key)) {
						continue;
					}
					let list = propertySchemas.get(key);
					if (!list) {
						list = [];
						propertySchemas.set(key, list);
					}
					list.push(props[key]!);
				}
			}
			if (Object.hasOwn(s, 'additionalProperties')) {
				const additional = s.additionalProperties as JsonSchema | undefined;
				if (additional === false) {
					additionalForbidden = true;
					additionalEntries.push({ props, schema: false });
				} else if (additional === true) {
					additionalExplicitTrue = true;
				} else if (isPlainRecord(additional)) {
					additionalSchemas.push(additional);
					additionalEntries.push({ props, schema: additional });
				}
			}
		}

		const out: Record<string, unknown> = {};
		for (const [key, propSchemas] of propertySchemas.entries()) {
			if (state.remaining <= 0 || state.remainingChars < 0) {
				state.invalid = true;
				break;
			}
			if (!Object.hasOwn(record, key) || !Object.prototype.propertyIsEnumerable.call(record, key)) {
				continue;
			}
			const propVal = record[key];
			if (propVal !== undefined) {
				let keyForbidden = false;
				let combinedSchemas = propSchemas;
				for (const entry of additionalEntries) {
					if (entry.props && Object.hasOwn(entry.props, key)) {
						continue;
					}
					if (entry.schema === false) {
						keyForbidden = true;
						break;
					}
					if (combinedSchemas === propSchemas) {
						combinedSchemas = [...propSchemas];
					}
					combinedSchemas.push(entry.schema);
				}
				if (keyForbidden) {
					state.invalid = true;
					state.remaining--;
					continue;
				}
				if (!chargeStringChars(state, key)) {
					break;
				}
				out[key] = projectToSchemasInternal(combinedSchemas, propVal, depth + 1, state);
			} else {
				state.remaining--;
			}
		}

		// Omitted additionalProperties stays closed by default; preserve undeclared fields
		// only when explicitly permitted by additionalProperties (true or schema) and not
		// forbidden by any sibling/allOf schema.
		if (!additionalForbidden && (additionalSchemas.length > 0 || additionalExplicitTrue)) {
			for (const key of Object.keys(record)) {
				if (state.remaining <= 0 || state.remainingChars < 0) {
					state.invalid = true;
					break;
				}
				if (propertySchemas.has(key)) {
					continue;
				}
				const propVal = record[key];
				if (!UNSAFE_KEYS.has(key) && propVal !== undefined) {
					if (!chargeStringChars(state, key)) {
						break;
					}
					out[key] =
						additionalSchemas.length > 0
							? projectToSchemasInternal(additionalSchemas, propVal, depth + 1, state)
							: stripUnsafeKeysInternal(propVal, depth + 1, state);
				} else {
					state.remaining--;
				}
			}
		}

		return out;
	} finally {
		state.ancestors.delete(value);
	}
}

function projectToSchemaInternal(schema: JsonSchema, value: unknown, depth: number, state: WalkState): unknown {
	return projectToSchemasInternal([schema], value, depth, state);
}

/**
 * Projects a value onto a JSON Schema: drops undeclared object properties
 * (unless `additionalProperties` explicitly permits them) and always strips
 * prototype keys (`__proto__`, `constructor`, `prototype`) recursively.
 * Stops cleanly on cyclic references, excessive depth, or visit-budget exhaustion.
 */
export function projectToSchema(schema: JsonSchema, value: unknown, depth = 0): unknown {
	const state: WalkState = {
		ancestors: new Set<object>(),
		remaining: MAX_WALK_NODES,
		remainingChars: MAX_WALK_STRING_CHARS,
		invalid: false,
	};
	return projectToSchemaInternal(schema, value, depth, state);
}

/**
 * Executes one named method of a `graft-bridge/1.0` build with strict security
 * ordering: method/cycle/prototype-key/input validation and method guards run BEFORE
 * any capability call, and outputs are schema-projected and validated.
 */
export async function invokeBridge(build: Build, method: string, input: unknown, runtime: BridgeRuntime): Promise<unknown> {
	if (!isBridgeBuild(build)) {
		throw new BridgeInvokeError('graft_invalid_build', 'Build is not a graft-bridge/1.0 build.');
	}
	if (typeof method !== 'string' || method.length === 0 || UNSAFE_KEYS.has(method)) {
		throw new BridgeInvokeError('graft_invalid_input', 'Invalid bridge method name.');
	}
	if (!isPlainRecord(build.ui.methods) || !Object.hasOwn(build.ui.methods, method)) {
		throw new BridgeInvokeError('graft_unknown_method', `Unknown bridge method "${method}".`);
	}
	const methodDef = build.ui.methods[method]!;

	const expectsObject = isPlainRecord(methodDef.input) && methodDef.input.type === 'object';
	const normalizedInput = input === undefined && expectsObject ? {} : input;
	// Reject undefined, sparse arrays, cyclic graphs, excessive depth, and DAG bombs BEFORE
	// prototype-key scanning, schema validation, guard checking, and any capability call.
	if (normalizedInput === undefined || containsUndefinedOrCycle(normalizedInput)) {
		throw new BridgeInvokeError('graft_invalid_input', `Invalid input for bridge method "${method}".`);
	}

	// Reject prototype keys at any depth BEFORE schema validation (even when additionalProperties: true) and BEFORE any capability call.
	if (containsUnsafeKey(normalizedInput)) {
		throw new BridgeInvokeError('graft_invalid_input', 'Input contains a forbidden prototype property.');
	}

	let inputValid = false;
	try {
		const validateInput = compileSchema(methodDef.input);
		inputValid = validateInput(normalizedInput);
	} catch {
		throw new BridgeInvokeError('graft_invalid_input', `Invalid input for bridge method "${method}".`);
	}
	if (!inputValid) {
		throw new BridgeInvokeError('graft_invalid_input', `Invalid input for bridge method "${method}".`);
	}

	if (!Array.isArray(methodDef.calls) || methodDef.calls.length > MAX_BRIDGE_CALLS_PER_METHOD) {
		throw new BridgeInvokeError('graft_invalid_build', `Method "${method}" exceeds maximum call steps (${MAX_BRIDGE_CALLS_PER_METHOD}).`);
	}

	const activated =
		runtime.userActivated !== false &&
		runtime.userActivation !== false &&
		Boolean(runtime.userActivated || runtime.userActivation);

	// Fail closed BEFORE charging method guards or executing any call steps when
	// either the method or any unconditional call step requires user activation.
	const unconditionalActivatedStep = runtime.surface
		? methodDef.calls.find(
				(step) =>
					(step.when === undefined || step.when === true) &&
					Object.hasOwn(runtime.surface!.capabilities, step.call) &&
					runtime.surface!.capabilities[step.call]?.guards?.userActivation === true,
			)
		: undefined;
	const requiresActivation = methodDef.guards?.userActivation === true || unconditionalActivatedStep !== undefined;

	if (requiresActivation && !activated) {
		const message =
			methodDef.guards?.userActivation === true
				? `Method "${method}" requires a direct user click or gesture.`
				: `Capability "${unconditionalActivatedStep!.call}" requires a direct user click or gesture.`;
		throw new GuardError('graft_user_activation_required', message);
	}
	if (runtime.guards && methodDef.guards) {
		const key = runtime.guardKeyPrefix ? `${runtime.guardKeyPrefix}:method:${method}` : `method:${method}`;
		// Forward only supported BridgeMethodGuards so unvalidated builds cannot leak maxConcurrency slots.
		const methodGuards = {
			...(methodDef.guards.cooldownMs !== undefined ? { cooldownMs: methodDef.guards.cooldownMs } : {}),
			...(methodDef.guards.rateLimit !== undefined ? { rateLimit: methodDef.guards.rateLimit } : {}),
			...(methodDef.guards.userActivation !== undefined ? { userActivation: methodDef.guards.userActivation } : {}),
		};
		const refusal = runtime.guards.checkGuards(key, methodGuards, {
			now: runtime.now,
			userActivated: activated,
			preview: runtime.preview,
		});
		if (refusal) {
			throw new GuardError(refusal.code, refusal.message, refusal.retryAfterMs);
		}
	}

	const callResults: Record<string, unknown> = Object.create(null);
	const budget: EvalBudget = { steps: 0, limit: MAX_EVAL_STEPS };
	const evalCtx: EvalContext = {
		data: runtime.data ?? {},
		slot: runtime.slot ?? {},
		can: runtime.can ?? (() => false),
		now: runtime.now,
		input: normalizedInput,
		calls: callResults,
		budget,
	};

	for (const step of methodDef.calls) {
		if (UNSAFE_KEYS.has(step.as)) {
			throw new BridgeInvokeError('graft_invalid_build', `Forbidden step alias "${step.as}".`);
		}
		if (step.when !== undefined && evaluate(step.when, evalCtx) !== true) {
			callResults[step.as] = null;
			continue;
		}
		if (runtime.surface) {
			const declared = Object.hasOwn(runtime.surface.capabilities, step.call) ? runtime.surface.capabilities[step.call] : undefined;
			if (declared?.guards?.userActivation === true && !activated) {
				throw new GuardError('graft_user_activation_required', `Capability "${step.call}" requires a direct user click or gesture.`);
			}
		}
		const stepInput = step.input === undefined ? {} : evaluate(step.input, evalCtx);
		const callResult = await runtime.call(step.call, stepInput, { userActivated: activated });
		if (hasInvalidJsonGraph(callResult, true)) {
			throw new BridgeInvokeError(
				'graft_invalid_output',
				`Capability "${step.call}" returned an invalid value for bridge method "${method}".`,
			);
		}
		callResults[step.as] = callResult;
	}

	const rawReturn = evaluate(methodDef.return, evalCtx);
	const projectionState: WalkState = {
		ancestors: new Set<object>(),
		remaining: MAX_WALK_NODES,
		remainingChars: MAX_WALK_STRING_CHARS,
		invalid: false,
	};
	const projected = projectToSchemaInternal(methodDef.output, rawReturn, 0, projectionState);
	if (projectionState.remainingChars < 0) {
		throw new BridgeInvokeError('graft_invalid_output', `Output of bridge method "${method}" exceeds the maximum serialized size.`);
	}
	if (projectionState.invalid || projected === undefined || containsUndefinedOrCycle(projected)) {
		throw new BridgeInvokeError('graft_invalid_output', `Output of bridge method "${method}" does not match its declared output schema.`);
	}
	if (containsUnsafeKey(projected)) {
		throw new BridgeInvokeError('graft_invalid_output', `Output of bridge method "${method}" contains a forbidden prototype property.`);
	}
	let outputValid = false;
	try {
		const validateOutput = compileSchema(methodDef.output);
		outputValid = validateOutput(projected);
	} catch {
		throw new BridgeInvokeError('graft_invalid_output', `Output of bridge method "${method}" does not match its declared output schema.`);
	}
	if (!outputValid) {
		throw new BridgeInvokeError('graft_invalid_output', `Output of bridge method "${method}" does not match its declared output schema.`);
	}
	return projected;
}
