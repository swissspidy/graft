import { Validator as CfValidator, type OutputUnit, type Schema } from '@cfworker/json-schema';
import type { SchemaEngine, SchemaError, Validator } from './schema.ts';

/**
 * A JSON Schema engine for runtimes that forbid code generation (Workers,
 * the EmDash plugin sandbox), on @cfworker/json-schema. Errors are mapped
 * to Ajv's shape so diagnostics read the same:
 *
 *   import { setSchemaEngine } from '@swissspidy/graft-core';
 *   import { cfworkerEngine } from '@swissspidy/graft-core/cfworker';
 *   setSchemaEngine(cfworkerEngine());
 *
 * Unlike Ajv it does not reject unknown keywords in schemas, so surfaces
 * should still be validated with Ajv where they are generated.
 */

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
 * under additionalProperties; Ajv (and the schema's intent) do not.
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
 * output unit (emitted in depth-first pre-order) and append `/false schema` to
 * match Ajv.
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

export function cfworkerEngine(): SchemaEngine {
	return {
		compile(schema) {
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
		},
	};
}
