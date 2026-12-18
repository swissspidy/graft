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

	it('never reports a failed validation with an empty error list on cfworker', () => {
		setSchemaEngine(cfworkerEngine());
		const cases: Array<[object | boolean, unknown, string]> = [
			[false, null, 'false schema'],
			[{ type: 'object', properties: { x: false } }, { x: 1 }, 'false schema'],
			[{ type: 'array', items: false }, [1], 'false schema'],
			[{ type: 'object', unevaluatedProperties: false }, { x: 1 }, 'false schema'],
			[{ type: 'array', prefixItems: [{ type: 'string' }], unevaluatedItems: false }, ['a', 1], 'false schema'],
			[{ type: 'object', dependentSchemas: { a: false } }, { a: 1 }, 'false schema'],
			[{ type: 'array', contains: { const: 1 } }, [2], 'contains'],
			[{ type: 'array', contains: { const: 1 } }, [], 'contains'],
		];
		for (const [schema, data, expectedKeyword] of cases) {
			const validate = compileSchema(schema);
			expect(validate(data)).toBe(false);
			expect(validate.errors?.length).toBeGreaterThan(0);
			expect(validate.errors?.map((e) => e.keyword)).toContain(expectedKeyword);
		}

		// A declared `false` property is still reported alongside `additionalProperties: false` without duplicating the extra property.
		const mixed = compileSchema({ type: 'object', properties: { x: false }, additionalProperties: false });
		expect(mixed({ x: 1, extra: 2 })).toBe(false);
		expect(mixed.errors?.map((e) => `${e.instancePath}:${e.keyword}`)).toEqual(['/x:false schema', ':additionalProperties']);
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
});
});
