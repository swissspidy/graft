import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ajvEngine, compileSchema, setSchemaEngine, validateBuild, validateSpec, type Build, type Surface } from '../src/index.ts';
import { cfworkerEngine } from '../src/schema-cfworker.ts';
// The hosts' A2UI formats read the example builds.
import '../../../hosts/wordpress/adapter/src/a2ui.ts';
import '../../../hosts/emdash/adapter/src/host/a2ui.ts';

/**
 * The cfworker engine (for runtimes without code generation) must accept
 * and reject the same things as Ajv, at the same places.
 */

const root = join(import.meta.dirname, '../../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const hosts = [
	{ surface: 'hosts/wordpress/plugin/surfaces/7.1.json', examples: ['review-queue', 'quick-approve', 'waiting-posts'], dir: 'examples' },
	{ surface: 'hosts/emdash/adapter/surfaces/1.7.json', examples: ['publish-queue', 'go-live', 'drafts-glance'], dir: 'examples/emdash' },
];

type Mutation = [string, (build: Build) => void];
const mutations: Mutation[] = [
	['unknown top-level field', (b) => ((b as unknown as Record<string, unknown>).extra = 1)],
	['missing ui', (b) => delete (b as Partial<Build>).ui],
	['unknown component', (b) => ((b.ui.components as Array<Record<string, unknown>>)[0]!.component = 'Marquee')],
	['bad prop value', (b) => ((b.ui.components as Array<Record<string, unknown>>)[0]!.nonsense = true)],
	['unknown capability', (b) => (b.data = { x: { call: 'nope.nothing', input: {} } })],
	['check with a bad shape', (b) => (b.checks[0] = { criterion: 42 } as unknown as Build['checks'][number])],
	['stale refs', (b) => (b.refs.capabilities = [])],
];

const summarize = (diagnostics: Array<{ severity: string; code: string; path?: string }>) =>
	diagnostics
		.filter((d) => d.severity === 'error')
		.map((d) => `${d.code} ${d.path ?? ''}`)
		.sort();

async function run(engine: 'ajv' | 'cfworker') {
	setSchemaEngine(engine === 'ajv' ? ajvEngine() : cfworkerEngine());
	const out: Record<string, string[]> = {};
	for (const host of hosts) {
		const surface = JSON.parse(read(host.surface)) as Surface;
		for (const name of host.examples) {
			const source = read(`${host.dir}/specs/${name}.md`);
			out[`${name}: spec`] = summarize(validateSpec(source, { surface }).diagnostics);
			const build = JSON.parse(read(`${host.dir}/builds/${name}.json`)) as Build;
			out[`${name}: build`] = summarize((await validateBuild(build, surface)).diagnostics);
			for (const [label, mutate] of mutations) {
				const copy = structuredClone(build);
				mutate(copy);
				out[`${name}: ${label}`] = summarize((await validateBuild(copy, surface)).diagnostics);
			}
		}
		out[`${host.surface}: bad frontmatter`] = summarize(validateSpec('---\ngraft: 2\nid: X\nhost: wordpress\nmount: {}\n---\n# T\n', { surface }).diagnostics);
	}
	return out;
}

describe('schema engines', () => {
	afterAll(() => setSchemaEngine(ajvEngine()));

	it('agree on every example and on broken builds', async () => {
		const ajv = await run('ajv');
		const cfworker = await run('cfworker');
		for (const [key, value] of Object.entries(ajv)) {
			if (key.endsWith(': spec') || key.endsWith(': build')) {
				expect(value, key).toEqual([]);
			}
		}
		expect(cfworker).toEqual(ajv);
		// The mutations are actually caught.
		expect(Object.entries(ajv).filter(([k, v]) => !k.endsWith(': spec') && !k.endsWith(': build') && v.length === 0).map(([k]) => k)).toEqual([]);
	});

	it('describe errors the same way', async () => {
		const surface = JSON.parse(read('hosts/emdash/adapter/surfaces/1.7.json')) as Surface;
		const build = JSON.parse(read('examples/emdash/builds/publish-queue.json')) as Build;
		(build.data.queue!.input as Record<string, unknown>).status = 'pending';
		const messages = async (engine: 'ajv' | 'cfworker') => {
			setSchemaEngine(engine === 'ajv' ? ajvEngine() : cfworkerEngine());
			return (await validateBuild(build, surface)).diagnostics.filter((d) => d.severity === 'error').map((d) => d.message);
		};
		expect(await messages('cfworker')).toEqual(await messages('ajv'));
	});

	it('report the same raw errors, messages included', () => {
		// Hosts read errors directly too, not only through Graft's diagnostics.
		const schema = {
			type: 'object',
			properties: {
				tasks: {
					type: 'array',
					items: {
						type: 'object',
						properties: { id: { type: 'string' }, status: { enum: ['open', 'done'] }, kind: { const: 'task' }, code: { type: 'string', pattern: '^[a-z]+$' } },
						required: ['id', 'due'],
						additionalProperties: false,
					},
				},
			},
			required: ['tasks'],
		};
		const errors = (engine: 'ajv' | 'cfworker', data: unknown) => {
			setSchemaEngine(engine === 'ajv' ? ajvEngine() : cfworkerEngine());
			const validate = compileSchema(schema);
			validate(data);
			return (validate.errors ?? []).map(({ keyword, instancePath, params, message }) => ({ keyword, instancePath, params, message })).sort((a, b) => `${a.instancePath} ${a.keyword}`.localeCompare(`${b.instancePath} ${b.keyword}`));
		};
		for (const data of [{}, { tasks: [{ id: 1, status: 'later', kind: 'note', code: 'X1', extra: true }] }]) {
			const ajv = errors('ajv', data);
			expect(ajv.length).toBeGreaterThan(0);
			expect(errors('cfworker', data)).toEqual(ajv);
		}
	});

	it('leave the schemas they are given untouched', async () => {
		const surface = JSON.parse(read('hosts/emdash/adapter/surfaces/1.7.json')) as Surface;
		const before = JSON.stringify(surface);
		setSchemaEngine(cfworkerEngine());
		await validateBuild(JSON.parse(read('examples/emdash/builds/go-live.json')) as Build, surface);
		expect(JSON.stringify(surface)).toBe(before);
	});

	it('never reports a failed validation with an empty error list on cfworker and matches Ajv schema paths', () => {
		const ajv = ajvEngine();
		const cf = cfworkerEngine();
		const falsePaths = (errors: Array<{ keyword: string; instancePath: string; schemaPath: string }> | null | undefined) =>
			(errors ?? [])
				.filter((e) => e.keyword === 'false schema')
				.map((e) => ({ instancePath: e.instancePath, schemaPath: e.schemaPath }));

		const parityCases: Array<[object | boolean, unknown]> = [
			[false, null],
			[{ type: 'object', properties: { x: false } }, { x: 1 }],
			[{ type: 'object', properties: { 'a/b~c': false } }, { 'a/b~c': 1 }],
			[{ type: 'object', properties: { '': false } }, { '': 1 }],
			[{ type: 'object', properties: { a: { type: 'object', properties: { b: false } } } }, { a: { b: 1 } }],
			[{ type: 'object', properties: { x: { type: 'string' }, y: false } }, { x: 1, y: 2 }],
			[{ type: 'object', patternProperties: { '^a/b~c$': false } }, { 'a/b~c': 1 }],
			[{ type: 'object', additionalProperties: { type: 'object', properties: { x: false } } }, { extra: { x: 1 } }],
			[{ type: 'array', items: false }, [1, 2]],
			[{ type: 'array', items: { type: 'object', properties: { x: false } } }, [{ x: 1 }]],
			[{ type: 'array', prefixItems: [{ type: 'string' }, false], minItems: 2, maxItems: 2 }, ['a', 1]],
			[{ type: 'object', dependentSchemas: { a: false } }, { a: 1 }],
			[{ type: 'object', dependentSchemas: { 'a/b': false, 'c d': false } }, { 'a/b': 1, 'c d': 2 }],
			[{ allOf: [true, false] }, 1],
			[{ allOf: [false, { allOf: [false] }, false] }, 1],
			[{ allOf: [{ type: 'object', properties: { x: false } }, false] }, { x: 1 }],
			[{ $defs: { nope: false }, allOf: [{ $ref: '#/$defs/nope' }, false] }, 1],
			[{ anyOf: [{ type: 'string' }, false] }, 1],
			[{ oneOf: [false] }, 1],
			[{ if: { type: 'number' }, then: false }, 1],
			[{ if: { type: 'string' }, else: false }, 1],
			[{ $defs: { nope: false }, $ref: '#/$defs/nope' }, 1],
			[{ $defs: { nope: false }, type: 'object', properties: { x: { $ref: '#/$defs/nope' } } }, { x: 1 }],
		];
		for (const [schema, data] of parityCases) {
			const cfValidate = cf.compile(schema);
			const ajvValidate = ajv.compile(schema);
			expect(cfValidate(data)).toBe(false);
			expect(ajvValidate(data)).toBe(false);
			expect(falsePaths(cfValidate.errors)).toEqual(falsePaths(ajvValidate.errors));
			expect(falsePaths(cfValidate.errors).length).toBeGreaterThan(0);
		}

		// URI-encoded property names and propertyNames match Ajv's schemaPath.
		const encodedSchema = { type: 'object', properties: { 'a b': false, '^x': false, '10%': false } };
		const cfEncoded = cf.compile(encodedSchema);
		const ajvEncoded = ajv.compile(encodedSchema);
		expect(cfEncoded({ 'a b': 1, '^x': 1, '10%': 1 })).toBe(false);
		expect(ajvEncoded({ 'a b': 1, '^x': 1, '10%': 1 })).toBe(false);
		expect(falsePaths(cfEncoded.errors).map((e) => e.schemaPath)).toEqual(falsePaths(ajvEncoded.errors).map((e) => e.schemaPath));

		const propNamesSchema = { type: 'object', propertyNames: false };
		const cfPropNames = cf.compile(propNamesSchema);
		const ajvPropNames = ajv.compile(propNamesSchema);
		expect(cfPropNames({ x: 1 })).toBe(false);
		expect(ajvPropNames({ x: 1 })).toBe(false);
		expect(falsePaths(cfPropNames.errors).map((e) => e.schemaPath)).toEqual(falsePaths(ajvPropNames.errors).map((e) => e.schemaPath));

		// Ajv reports unevaluatedProperties/unevaluatedItems directly rather than `false schema`;
		// cfworker reports the `false schema` child at the enclosing keyword's schema location.
		const cfUnevalProps = cf.compile({ type: 'object', unevaluatedProperties: false });
		expect(cfUnevalProps({ x: 1 })).toBe(false);
		expect(falsePaths(cfUnevalProps.errors)).toEqual([{ instancePath: '/x', schemaPath: '#/unevaluatedProperties/false schema' }]);

		const cfUnevalItems = cf.compile({ type: 'array', prefixItems: [{ type: 'string' }], unevaluatedItems: false });
		expect(cfUnevalItems(['a', 1])).toBe(false);
		expect(falsePaths(cfUnevalItems.errors)).toEqual([{ instancePath: '/1', schemaPath: '#/unevaluatedItems/false schema' }]);

		// contains preserves its error and matches Ajv's contains path.
		for (const data of [[2], []]) {
			const schema = { type: 'array', contains: { const: 1 } };
			const cfContains = cf.compile(schema);
			const ajvContains = ajv.compile(schema);
			expect(cfContains(data)).toBe(false);
			expect(ajvContains(data)).toBe(false);
			const pick = (errs: typeof cfContains.errors) => (errs ?? []).filter((e) => e.keyword === 'contains').map((e) => ({ instancePath: e.instancePath, schemaPath: e.schemaPath }));
			expect(pick(cfContains.errors)).toEqual(pick(ajvContains.errors));
			expect(pick(cfContains.errors)).toHaveLength(1);
		}

		// A declared `false` property is still reported alongside `additionalProperties: false` without duplicating the extra property.
		setSchemaEngine(cf);
		const mixed = compileSchema({ type: 'object', properties: { x: false }, additionalProperties: false });
		expect(mixed({ x: 1, extra: 2 })).toBe(false);
		expect(mixed.errors?.map((e) => `${e.instancePath}:${e.keyword}:${e.schemaPath}`)).toEqual([
			'/x:false schema:#/properties/x/false schema',
			':additionalProperties:#/additionalProperties',
		]);
	});

describe('a deeply nested expression', () => {
	afterAll(() => setSchemaEngine(ajvEngine()));
	const nested = (depth: number, leaf: unknown): unknown => (depth === 0 ? leaf : { $not: nested(depth - 1, leaf) });

	for (const [name, engine] of [
		['ajv', ajvEngine],
		['cfworker', cfworkerEngine],
	] as const) {
		it(`is validated in time linear in its depth (${name})`, async () => {
			setSchemaEngine(engine());
			const surface = JSON.parse(read('hosts/wordpress/plugin/surfaces/7.1.json')) as Surface;
			const build = JSON.parse(read('examples/builds/review-queue.json')) as Build;
			const source = Object.keys(build.data)[0]!;
			const started = Date.now();
			build.data[source]!.input = { flag: nested(24, true) } as never;
			const valid = await validateBuild(build, surface);
			build.data[source]!.input = { flag: nested(24, { $unknown: 1 }) } as never;
			const invalid = await validateBuild(build, surface);
			expect(Date.now() - started).toBeLessThan(2000);
			expect(valid.diagnostics.map((d) => d.code)).not.toContain('build-schema');
			// The schema itself refuses the unknown expression at the bottom, not some later check.
			expect(invalid.diagnostics.map((d) => d.code)).toContain('build-schema');
		});
	}

	it('handles prototype keys and cyclic $refs safely in cfworkerEngine', () => {
		setSchemaEngine(cfworkerEngine());
		const cyclic = {
			$defs: {
				node: {
					type: 'object',
					properties: { next: { $ref: '#/$defs/node' }, kind: { enum: ['leaf'] } },
					additionalProperties: false,
				},
			},
			$ref: '#/$defs/node',
		};
		const validate = compileSchema(cyclic);
		expect(validate({ kind: 'bad', constructor: 1, toString: 2 })).toBe(false);
		expect(validate.errors?.some((e) => e.keyword === 'additionalProperties')).toBe(true);
	});
});
});
