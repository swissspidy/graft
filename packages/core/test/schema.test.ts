import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compileSchema, validateBuild, validateSpec, type Build, type Surface } from '../src/index.ts';
import { wordpressA2UIFormat } from '../../../hosts/wordpress/adapter/src/a2ui.ts';
import { emdashA2UIFormat } from '../../../hosts/emdash/adapter/src/host/a2ui.ts';

const root = join(import.meta.dirname, '../../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const hosts = [
	{ surface: 'hosts/wordpress/plugin/surfaces/7.1.json', examples: ['review-queue', 'quick-approve', 'waiting-posts'], dir: 'examples', format: wordpressA2UIFormat },
	{ surface: 'hosts/emdash/adapter/surfaces/1.7.json', examples: ['publish-queue', 'go-live', 'drafts-glance'], dir: 'examples/emdash', format: emdashA2UIFormat },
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

const errorCodes = (diagnostics: Array<{ severity: string; code: string; path?: string }>) =>
	diagnostics
		.filter((d) => d.severity === 'error')
		.map((d) => `${d.code} ${d.path ?? ''}`)
		.sort();

describe('JSON Schema validation', () => {
	it('accepts every example and rejects broken builds', async () => {
		for (const host of hosts) {
			const surface = JSON.parse(read(host.surface)) as Surface;
			for (const name of host.examples) {
				const source = read(`${host.dir}/specs/${name}.md`);
				expect(errorCodes(validateSpec(source, { surface }).diagnostics), `${name}: spec`).toEqual([]);
				const build = JSON.parse(read(`${host.dir}/builds/${name}.json`)) as Build;
				expect(errorCodes((await validateBuild(build, surface, { format: host.format })).diagnostics), `${name}: build`).toEqual([]);
				for (const [label, mutate] of mutations) {
					const copy = structuredClone(build);
					mutate(copy);
					expect(errorCodes((await validateBuild(copy, surface, { format: host.format })).diagnostics).length, `${name}: ${label}`).toBeGreaterThan(0);
				}
			}
			expect(errorCodes(validateSpec('---\ngraft: 2\nid: X\nhost: wordpress\nmount: {}\n---\n# T\n', { surface }).diagnostics).length).toBeGreaterThan(0);
		}
	});

	it('normalizes error shapes and messages across common keywords', () => {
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
		const validate = compileSchema(schema);
		expect(validate({})).toBe(false);
		expect(validate.errors).toEqual([
			expect.objectContaining({ keyword: 'required', instancePath: '', params: { missingProperty: 'tasks' }, message: "must have required property 'tasks'" }),
		]);

		expect(validate({ tasks: [{ id: 1, status: 'later', kind: 'note', code: 'X1', extra: true }] })).toBe(false);
		const byKey = (validate.errors ?? [])
			.map(({ keyword, instancePath, params, message }) => ({ keyword, instancePath, params, message }))
			.sort((a, b) => `${a.instancePath} ${a.keyword}`.localeCompare(`${b.instancePath} ${b.keyword}`));
		expect(byKey).toEqual([
			{ keyword: 'additionalProperties', instancePath: '/tasks/0', params: { additionalProperty: 'extra' }, message: 'must NOT have additional properties' },
			{ keyword: 'required', instancePath: '/tasks/0', params: { missingProperty: 'due' }, message: "must have required property 'due'" },
			{ keyword: 'pattern', instancePath: '/tasks/0/code', params: { pattern: '^[a-z]+$' }, message: 'must match pattern "^[a-z]+$"' },
			{ keyword: 'type', instancePath: '/tasks/0/id', params: { type: 'string' }, message: 'must be string' },
			{ keyword: 'const', instancePath: '/tasks/0/kind', params: { allowedValue: 'task' }, message: 'must be equal to constant' },
			{ keyword: 'enum', instancePath: '/tasks/0/status', params: { allowedValues: ['open', 'done'] }, message: 'must be equal to one of the allowed values' },
		]);
	});

	it('leaves the schemas it is given untouched', async () => {
		const surface = JSON.parse(read('hosts/emdash/adapter/surfaces/1.7.json')) as Surface;
		const before = JSON.stringify(surface);
		await validateBuild(JSON.parse(read('examples/emdash/builds/go-live.json')) as Build, surface, { format: emdashA2UIFormat });
		expect(JSON.stringify(surface)).toBe(before);
	});

	it('rejects malformed schemas at compile time', () => {
		expect(() => compileSchema({ type: 'strin' })).toThrow('Invalid schema type');
		expect(() => compileSchema({ type: ['string', 'bogus'] })).toThrow('Schema "type"');
		expect(() => compileSchema({ type: 'string', pattern: '[unclosed' })).toThrow();
		expect(() => compileSchema({ type: 'object', patternProperties: { '[unclosed': { type: 'string' } } })).toThrow();
		expect(() => compileSchema({ type: 'object', properties: { nested: { type: 'nope' } } })).toThrow('Invalid schema type');
	});

	it('recovers schema paths for false schemas, unevaluated keywords, and contains', () => {
		const falsePaths = (errors: Array<{ keyword: string; instancePath: string; schemaPath: string }> | null | undefined) =>
			(errors ?? [])
				.filter((e) => e.keyword === 'false schema')
				.map((e) => ({ instancePath: e.instancePath, schemaPath: e.schemaPath }));

		const cases: Array<[object | boolean, unknown, Array<{ instancePath: string; schemaPath: string }>]> = [
			[false, null, [{ instancePath: '', schemaPath: '#/false schema' }]],
			[{ type: 'object', properties: { x: false } }, { x: 1 }, [{ instancePath: '/x', schemaPath: '#/properties/x/false schema' }]],
			[{ type: 'object', properties: { 'a/b~c': false } }, { 'a/b~c': 1 }, [{ instancePath: '/a~1b~0c', schemaPath: '#/properties/a~1b~0c/false schema' }]],
			[{ type: 'object', properties: { '': false } }, { '': 1 }, [{ instancePath: '/', schemaPath: '#/properties//false schema' }]],
			[{ type: 'object', properties: { a: { type: 'object', properties: { b: false } } } }, { a: { b: 1 } }, [{ instancePath: '/a/b', schemaPath: '#/properties/a/properties/b/false schema' }]],
			[{ type: 'object', patternProperties: { '^a/b~c$': false } }, { 'a/b~c': 1 }, [{ instancePath: '/a~1b~0c', schemaPath: '#/patternProperties/%5Ea~1b~0c%24/false schema' }]],
			[{ type: 'object', additionalProperties: { type: 'object', properties: { x: false } } }, { extra: { x: 1 } }, [{ instancePath: '/extra/x', schemaPath: '#/additionalProperties/properties/x/false schema' }]],
			[{ type: 'array', items: false }, [1, 2], [{ instancePath: '/0', schemaPath: '#/items/false schema' }, { instancePath: '/1', schemaPath: '#/items/false schema' }]],
			[{ type: 'array', prefixItems: [{ type: 'string' }, false], minItems: 2, maxItems: 2 }, ['a', 1], [{ instancePath: '/1', schemaPath: '#/prefixItems/1/false schema' }]],
			[{ type: 'object', dependentSchemas: { a: false } }, { a: 1 }, [{ instancePath: '', schemaPath: '#/dependentSchemas/a/false schema' }]],
			[{ allOf: [true, false] }, 1, [{ instancePath: '', schemaPath: '#/allOf/1/false schema' }]],
			[{ allOf: [false, { allOf: [false] }, false] }, 1, [
				{ instancePath: '', schemaPath: '#/allOf/0/false schema' },
				{ instancePath: '', schemaPath: '#/allOf/1/allOf/0/false schema' },
				{ instancePath: '', schemaPath: '#/allOf/2/false schema' },
			]],
			[{ anyOf: [{ type: 'string' }, false] }, 1, [{ instancePath: '', schemaPath: '#/anyOf/1/false schema' }]],
			[{ oneOf: [false] }, 1, [{ instancePath: '', schemaPath: '#/oneOf/0/false schema' }]],
			[{ if: { type: 'number' }, then: false }, 1, [{ instancePath: '', schemaPath: '#/then/false schema' }]],
			[{ if: { type: 'string' }, else: false }, 1, [{ instancePath: '', schemaPath: '#/else/false schema' }]],
			[{ $defs: { nope: false }, $ref: '#/$defs/nope' }, 1, [{ instancePath: '', schemaPath: '#/$defs/nope/false schema' }]],
			[{ type: 'object', propertyNames: false }, { x: 1 }, [{ instancePath: '/x', schemaPath: '#/propertyNames/false schema' }]],
			[{ type: 'object', unevaluatedProperties: false }, { x: 1 }, [{ instancePath: '/x', schemaPath: '#/unevaluatedProperties/false schema' }]],
			[{ type: 'array', prefixItems: [{ type: 'string' }], unevaluatedItems: false }, ['a', 1], [{ instancePath: '/1', schemaPath: '#/unevaluatedItems/false schema' }]],
		];
		for (const [schema, data, expected] of cases) {
			const validate = compileSchema(schema);
			expect(validate(data)).toBe(false);
			expect(falsePaths(validate.errors)).toEqual(expected);
		}

		// contains preserves its error path.
		for (const data of [[2], []]) {
			const validate = compileSchema({ type: 'array', contains: { const: 1 } });
			expect(validate(data)).toBe(false);
			expect((validate.errors ?? []).filter((e) => e.keyword === 'contains').map((e) => ({ instancePath: e.instancePath, schemaPath: e.schemaPath }))).toEqual([
				{ instancePath: '', schemaPath: '#/contains' },
			]);
		}

		// A declared `false` property is reported alongside `additionalProperties: false` without duplicating the extra property.
		const mixed = compileSchema({ type: 'object', properties: { x: false }, additionalProperties: false });
		expect(mixed({ x: 1, extra: 2 })).toBe(false);
		expect(mixed.errors?.map((e) => `${e.instancePath}:${e.keyword}:${e.schemaPath}`)).toEqual([
			'/x:false schema:#/properties/x/false schema',
			':additionalProperties:#/additionalProperties',
		]);
	});

	it('validates a deeply nested expression in time linear in its depth', async () => {
		const nested = (depth: number, leaf: unknown): unknown => (depth === 0 ? leaf : { $not: nested(depth - 1, leaf) });
		const surface = JSON.parse(read('hosts/wordpress/plugin/surfaces/7.1.json')) as Surface;
		const build = JSON.parse(read('examples/builds/review-queue.json')) as Build;
		const source = Object.keys(build.data)[0]!;
		const started = Date.now();
		build.data[source]!.input = { flag: nested(24, true) } as never;
		const valid = await validateBuild(build, surface, { format: wordpressA2UIFormat });
		build.data[source]!.input = { flag: nested(24, { $unknown: 1 }) } as never;
		const invalid = await validateBuild(build, surface, { format: wordpressA2UIFormat });
		expect(Date.now() - started).toBeLessThan(2000);
		expect(valid.diagnostics.map((d) => d.code)).not.toContain('build-schema');
		expect(invalid.diagnostics.map((d) => d.code)).toContain('build-schema');
	});

	it('handles prototype keys and cyclic $refs safely', () => {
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
