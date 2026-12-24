import { Validator as CfValidator, type OutputUnit, type Schema } from '@cfworker/json-schema';

/**
 * JSON Schema (draft 2020-12) validation on `@cfworker/json-schema`, which
 * interprets schemas without generating code so it runs identically in Node,
 * browsers, Manifest V3 extensions, and Cloudflare Workers.
 *
 * Validators are compiled lazily and cached per schema object, so importing
 * the core never compiles a schema. Errors are normalized into a stable
 * `{ keyword, instancePath, schemaPath, params, message }` shape.
 */

export interface SchemaError {
	keyword: string;
	/** JSON pointer of the value the error is about. */
	instancePath: string;
	schemaPath: string;
	params: Record<string, unknown>;
	message?: string;
}

export interface Validator {
	(data: unknown): boolean;
	errors?: SchemaError[] | null;
}

/** A validator that narrows what it accepts. */
export interface TypedValidator<T> {
	(data: unknown): data is T;
	errors?: SchemaError[] | null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const JSON_SCHEMA_TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'string', 'integer']);
const SUBSCHEMA_MAP_KEYWORDS = ['properties', '$defs', 'definitions', 'dependentSchemas'] as const;
const SUBSCHEMA_KEYWORDS = ['additionalProperties', 'unevaluatedProperties', 'unevaluatedItems', 'propertyNames', 'contains', 'not', 'if', 'then', 'else'] as const;
const SUBSCHEMA_ARRAY_KEYWORDS = ['prefixItems', 'allOf', 'anyOf', 'oneOf'] as const;

/**
 * Rejects malformed schemas before compilation so typos in embedded surface
 * schemas (e.g. `{ type: "strin" }`, invalid regexes) fail loudly.
 */
function assertValidSchema(schema: unknown, seen = new WeakSet<object>()): void {
	if (typeof schema === 'boolean') {
		return;
	}
	if (!isPlainObject(schema)) {
		throw new Error('Schema must be a boolean or an object.');
	}
	if (seen.has(schema)) {
		return;
	}
	seen.add(schema);

	if (Object.hasOwn(schema, 'type')) {
		const type = schema.type;
		if (typeof type === 'string') {
			if (!JSON_SCHEMA_TYPES.has(type)) {
				throw new Error(`Invalid schema type "${type}".`);
			}
		} else if (Array.isArray(type) && type.length > 0 && type.every((item) => typeof item === 'string' && JSON_SCHEMA_TYPES.has(item))) {
			// valid union type
		} else {
			throw new Error('Schema "type" must be a JSON Schema type name or non-empty array of type names.');
		}
	}

	if (Object.hasOwn(schema, 'pattern')) {
		if (typeof schema.pattern !== 'string') {
			throw new Error('Schema "pattern" must be a string.');
		}
		new RegExp(schema.pattern, 'u');
	}

	if (Object.hasOwn(schema, 'required')) {
		if (!Array.isArray(schema.required) || !schema.required.every((item) => typeof item === 'string')) {
			throw new Error('Schema "required" must be an array of strings.');
		}
	}

	if (Object.hasOwn(schema, 'enum') && !Array.isArray(schema.enum)) {
		throw new Error('Schema "enum" must be an array.');
	}

	if (Object.hasOwn(schema, 'patternProperties')) {
		if (!isPlainObject(schema.patternProperties)) {
			throw new Error('Schema "patternProperties" must be an object.');
		}
		for (const [pattern, sub] of Object.entries(schema.patternProperties)) {
			new RegExp(pattern, 'u');
			assertValidSchema(sub, seen);
		}
	}

	for (const key of SUBSCHEMA_MAP_KEYWORDS) {
		if (!Object.hasOwn(schema, key)) {
			continue;
		}
		const map = schema[key];
		if (!isPlainObject(map)) {
			throw new Error(`Schema "${key}" must be an object.`);
		}
		for (const sub of Object.values(map)) {
			assertValidSchema(sub, seen);
		}
	}

	for (const key of SUBSCHEMA_KEYWORDS) {
		if (Object.hasOwn(schema, key)) {
			assertValidSchema(schema[key], seen);
		}
	}

	if (Object.hasOwn(schema, 'items')) {
		if (Array.isArray(schema.items)) {
			for (const sub of schema.items) {
				assertValidSchema(sub, seen);
			}
		} else {
			assertValidSchema(schema.items, seen);
		}
	}

	for (const key of SUBSCHEMA_ARRAY_KEYWORDS) {
		if (!Object.hasOwn(schema, key)) {
			continue;
		}
		const list = schema[key];
		if (!Array.isArray(list)) {
			throw new Error(`Schema "${key}" must be an array.`);
		}
		for (const sub of list) {
			assertValidSchema(sub, seen);
		}
	}
}

/** Entries that only summarize errors reported on their own. */
const SUMMARIES = new Set(['properties', 'items', 'prefixItems', '$ref', '$dynamicRef', 'allOf', 'dependentSchemas', 'unevaluatedProperties', 'unevaluatedItems', 'then', 'else', 'propertyNames']);

const quoted = (text: string, pattern: RegExp) => pattern.exec(text)?.[1];

function parseJson(text: string | undefined): unknown {
	if (text === undefined) {
		return undefined;
	}
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

const MAX_REF_DEPTH = 32;

/** Follows a keyword location (`#/items/$ref/pattern`) through local $refs. */
function resolveKeyword(root: unknown, location: string, depth = 0): unknown {
	if (depth > MAX_REF_DEPTH) {
		return undefined;
	}
	let current: unknown = root;
	for (const raw of location.replace(/^#\/?/, '').split('/').filter(Boolean)) {
		const segment = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
		if (current === null || typeof current !== 'object') {
			return undefined;
		}
		if (segment === '$ref') {
			const ref = Object.hasOwn(current, '$ref') ? (current as { $ref?: unknown }).$ref : undefined;
			if (typeof ref !== 'string' || !ref.startsWith('#')) {
				return undefined;
			}
			current = resolveKeyword(root, ref, depth + 1);
			continue;
		}
		if (!Object.hasOwn(current, segment)) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

/**
 * cfworker also reports declared properties that failed their own schema
 * under additionalProperties; skip those duplicates.
 */
function isDeclaredProperty(unit: OutputUnit, schema: unknown): boolean {
	if (unit.keyword !== 'additionalProperties') {
		return false;
	}
	const name = quoted(unit.error, /Property "(.*)" does not match/);
	const parent = resolveKeyword(schema, unit.keywordLocation.replace(/\/additionalProperties$/, '')) as
		| { properties?: Record<string, unknown>; patternProperties?: Record<string, unknown> }
		| undefined;
	if (name === undefined || !parent) {
		return false;
	}
	return Object.hasOwn(parent.properties ?? {}, name) || Object.keys(parent.patternProperties ?? {}).some((pattern) => new RegExp(pattern, 'u').test(name));
}

const COMBINATORS = new Set(['allOf', 'anyOf', 'oneOf']);
const CHILD_SUBSCHEMA_KEYWORDS = new Set(['items', 'unevaluatedProperties', 'unevaluatedItems', 'propertyNames', 'additionalProperties']);

const encodeFragmentSegment = (segment: string) => encodeURIComponent(segment.replace(/~/g, '~0').replace(/\//g, '~1'));

function isDirectChild(parent: string, child: string): boolean {
	const prefix = `${parent}/`;
	return child.startsWith(prefix) && !child.slice(prefix.length).includes('/');
}

/**
 * @cfworker/json-schema 4.1.8 copies `instanceLocation` into `keywordLocation`
 * for `false` boolean schemas. Recover the schema location from the enclosing
 * output unit (emitted in depth-first pre-order) and append `/false schema`.
 */
function falseSchemaPath(errors: OutputUnit[], index: number, schema: unknown, combinatorCursors: Map<number, number>): string {
	const unit = errors[index]!;
	if (unit.keywordLocation !== unit.instanceLocation) {
		return `${unit.keywordLocation}/false schema`;
	}
	const prev = errors[index - 1];
	if (!prev) {
		return '#/false schema';
	}
	if (isDirectChild(prev.instanceLocation, unit.instanceLocation)) {
		const child = unit.instanceLocation.slice(prev.instanceLocation.length + 1);
		if (prev.keyword === 'properties' || prev.keyword === 'prefixItems') {
			return `${prev.keywordLocation}/${child}/false schema`;
		}
		if (prev.keyword === 'patternProperties') {
			const pattern = quoted(prev.error, /matches pattern "(.*)" but does not match associated schema\.$/);
			return pattern !== undefined ? `${prev.keywordLocation}/${encodeFragmentSegment(pattern)}/false schema` : `${prev.keywordLocation}/false schema`;
		}
		if (CHILD_SUBSCHEMA_KEYWORDS.has(prev.keyword)) {
			return `${prev.keywordLocation}/false schema`;
		}
	}
	if (prev.instanceLocation === unit.instanceLocation) {
		if (prev.keyword === 'dependentSchemas') {
			const dep = quoted(prev.error, /Instance has "(.*)" but does not match/);
			return dep !== undefined ? `${prev.keywordLocation}/${encodeFragmentSegment(dep)}/false schema` : `${prev.keywordLocation}/false schema`;
		}
		if (prev.keyword === 'if') {
			const branch = quoted(prev.error, /does not match "(then|else)" schema/);
			if (branch) {
				return `${prev.keywordLocation.replace(/\/if$/, `/${branch}`)}/false schema`;
			}
		}
		if (prev.keyword === '$ref') {
			const holder = resolveKeyword(schema, prev.keywordLocation.replace(/\/\$ref$/, ''));
			const ref = typeof holder === 'object' && holder !== null && Object.hasOwn(holder, '$ref') ? (holder as { $ref?: unknown }).$ref : undefined;
			return `${typeof ref === 'string' && ref.startsWith('#') ? ref : prev.keywordLocation}/false schema`;
		}
		if (prev.keyword === '$dynamicRef') {
			return `${prev.keywordLocation}/false schema`;
		}
	}
	// Combinators emit one header unit followed by every failing branch's errors,
	// so earlier branches can sit between the header and a direct `false` branch.
	for (let j = index - 1; j >= 0; j--) {
		const candidate = errors[j]!;
		if (candidate.instanceLocation !== unit.instanceLocation || !COMBINATORS.has(candidate.keyword)) {
			continue;
		}
		const branches = resolveKeyword(schema, candidate.keywordLocation);
		if (!Array.isArray(branches)) {
			return `${candidate.keywordLocation}/false schema`;
		}
		const branchIndex = branches.indexOf(false, combinatorCursors.get(j) ?? 0);
		if (branchIndex !== -1) {
			combinatorCursors.set(j, branchIndex + 1);
			return `${candidate.keywordLocation}/${branchIndex}/false schema`;
		}
	}
	return `${unit.keywordLocation}/false schema`;
}

function toSchemaError(unit: OutputUnit, schema: unknown, schemaPath = unit.keywordLocation): SchemaError {
	const instancePath = unit.instanceLocation.replace(/^#/, '');
	const base = { keyword: unit.keyword, instancePath, schemaPath };
	const lower = unit.error.replace(/\.$/, '');
	switch (unit.keyword) {
		case 'required': {
			const missing = quoted(unit.error, /property "(.*)"/) ?? '';
			return { ...base, params: { missingProperty: missing }, message: `must have required property '${missing}'` };
		}
		case 'additionalProperties':
			return { ...base, params: { additionalProperty: quoted(unit.error, /Property "(.*)" does not match/) ?? '' }, message: 'must NOT have additional properties' };
		case 'enum': {
			const values = resolveKeyword(schema, unit.keywordLocation);
			return { ...base, params: { allowedValues: Array.isArray(values) ? values : (parseJson(quoted(unit.error, /any of (.*)\.$/)) ?? []) }, message: 'must be equal to one of the allowed values' };
		}
		case 'const': {
			const value = resolveKeyword(schema, unit.keywordLocation);
			return { ...base, params: { allowedValue: value !== undefined ? value : parseJson(quoted(unit.error, /match (.*)\.$/)) }, message: 'must be equal to constant' };
		}
		case 'pattern': {
			const pattern = String(resolveKeyword(schema, unit.keywordLocation) ?? '');
			return { ...base, params: { pattern }, message: `must match pattern "${pattern}"` };
		}
		case 'type': {
			const expected = quoted(unit.error, /Expected "(.*)"/) ?? '';
			return { ...base, params: { type: expected }, message: `must be ${expected.replace(/", "/g, ',')}` };
		}
		case 'format':
			return { ...base, params: { format: quoted(unit.error, /format "(.*)"/) ?? '' }, message: `must match format "${quoted(unit.error, /format "(.*)"/) ?? ''}"` };
		case 'anyOf':
			return { ...base, params: {}, message: 'must match a schema in anyOf' };
		case 'oneOf':
			return { ...base, params: {}, message: 'must match exactly one schema in oneOf' };
		case 'false':
			return { ...base, keyword: 'false schema', params: {}, message: 'boolean schema is false' };
		default:
			return { ...base, params: {}, message: lower.charAt(0).toLowerCase() + lower.slice(1) };
	}
}

function createValidator(schema: object | boolean): Validator {
	assertValidSchema(schema);
	// The library annotates the schema objects it is given; keep ours intact.
	const own = typeof schema === 'boolean' ? schema : (structuredClone(schema) as Schema);
	// Graft's schemas only use local refs (#/...). Resolving them against
	// an absolute $id goes wrong under workerd, so resolve them locally.
	if (typeof own === 'object') {
		delete own.$id;
	}
	const reference = typeof schema === 'boolean' ? schema : structuredClone(schema);
	const validator = new CfValidator(own, '2020-12', false);
	const validate: Validator = (data: unknown) => {
		const result = validator.validate(data);
		if (result.valid) {
			validate.errors = null;
			return true;
		}
		const combinatorCursors = new Map<number, number>();
		const located = result.errors.map((unit, i) => ({
			unit,
			schemaPath: unit.keyword === 'false' ? falseSchemaPath(result.errors, i, reference, combinatorCursors) : unit.keywordLocation,
		}));
		const filtered = located.filter(({ unit }, i) => {
			if (SUMMARIES.has(unit.keyword) || isDeclaredProperty(unit, reference)) {
				return false;
			}
			// additionalProperties: false emits a trailing `false` unit for the same property.
			const prev = result.errors[i - 1];
			if (unit.keyword === 'false' && prev?.keyword === 'additionalProperties' && isDirectChild(prev.instanceLocation, unit.instanceLocation)) {
				return false;
			}
			return true;
		});
		// Never report a failed validation with an empty error list.
		const kept = filtered.length > 0 ? filtered : located;
		validate.errors =
			kept.length > 0
				? kept.map(({ unit, schemaPath }) => toSchemaError(unit, reference, schemaPath))
				: [{ keyword: 'schema', instancePath: '', schemaPath: '#', params: {}, message: 'must match schema' }];
		return false;
	};
	validate.errors = null;
	return validate;
}

const cache = new WeakMap<object, Validator>();

/** A validator for a schema, compiled on first use. Throws when the schema itself is malformed. */
export function compileSchema(schema: object | boolean): Validator {
	if (typeof schema === 'boolean') {
		return createValidator(schema);
	}
	let validate = cache.get(schema);
	if (!validate) {
		validate = createValidator(schema);
		cache.set(schema, validate);
	}
	return validate;
}

/** A validator compiled the first time it is called. */
export function lazyValidator<T = unknown>(schema: object): TypedValidator<T> {
	const validate = ((data: unknown) => {
		const inner = compileSchema(schema);
		const ok = inner(data);
		validate.errors = inner.errors ?? null;
		return ok;
	}) as TypedValidator<T>;
	return validate;
}
