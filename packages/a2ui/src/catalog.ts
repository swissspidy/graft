import { BASIC_FUNCTIONS, Catalog, ChildListSchema, ChildSchema, createFunctionImplementation, type ComponentApi, type DataContext, type FunctionImplementation } from '@a2ui/web_core/v1_0';
import { z } from 'zod';
import { pureFunctions, writesLoaded } from './functions.ts';

export { readPointer } from './functions.ts';

/**
 * The Graft A2UI catalog: the parts of A2UI's basic catalog a Graft build
 * may use, a Table, and what Graft needs on top of A2UI:
 *
 * - `visible` on every component (A2UI cannot hide anything);
 * - functions: comparisons, arithmetic, strings and lists; `if` (A2UI has
 *   no conditional); `can`, the host's permission check; `daysSince`;
 * - `set`, a local action that writes a value into the data model;
 * - `actionId` on Button, so buttons a template draws get ids checks name;
 * - dragging: a `draggable` Card is dropped on a container with a
 *   `dropTarget`, which presses the Card's Button with that `dropTarget`.
 *
 * Hosts extend it with their own components and give it its id (e.g.
 * `graft:wordpress`). Functions and components carry zod schemas, so a
 * wrong argument or prop is caught before anything runs.
 */

/** The protocol a build's UI names: A2UI v1.0. */
export const PROTOCOL = 'a2ui/v1.0';

/** The A2UI protocol version of the catalog, as web_core names it. */
export const PROTOCOL_VERSION = '1.0';

/** What functions need from the host and the moment they are drawn in. */
export interface CatalogContext {
	/** The host's permission check; `on` refines on an object (a post). */
	can(scope: string, on: unknown): boolean;
	now: Date;
	/** Top-level data model keys loaded by the host (slot and data sources) that `set` may not overwrite. */
	loaded?: ReadonlySet<string>;
}

// Dynamic values: a literal, a binding or a function call. The `REF:`
// descriptions are how web_core and its binders know a property is dynamic
// (and a DynamicBoolean takes a check's validation result as its `valid`).
export const binding = z.object({ '@path': z.string() }).strict().describe('REF:#/$defs/DataBinding');
const call = z.object({ '@call': z.string(), args: z.record(z.any()).optional(), returnType: z.string().optional() }).strict().describe('REF:#/$defs/FunctionCall');
export const dynamicString = z.union([z.string(), binding, call]).describe('REF:#/$defs/DynamicString');
export const dynamicBoolean = z.union([z.boolean(), binding, call]).describe('REF:#/$defs/DynamicBoolean');
const dynamicAny = z.any();

const eventAction = z.object({ event: z.object({ name: z.string(), context: z.record(dynamicAny).optional() }).strict() }).strict();
const setAction = z
	.object({ functionCall: z.object({ '@call': z.literal('set'), args: z.object({ target: z.string().startsWith('/'), value: dynamicAny }).strict() }).strict() })
	.strict();
export const action = z.union([eventAction, setAction]).describe('REF:#/$defs/Action');
const checks = z.array(z.object({ condition: z.union([binding, call]), message: z.string() }).strict().describe('REF:#/$defs/CheckRule'));

/** Properties every component takes, besides its envelope (`id`, `component`, `@accessibility`), which web_core takes apart before checking a schema. */
const common = { visible: dynamicBoolean.optional() };
const component = (name: string, props: z.ZodRawShape): ComponentApi => ({ name, schema: z.object({ ...common, ...props }).strict() });

export const tableField = z
	.object({
		id: z.string(),
		label: z.string(),
		type: z.string().optional(),
		primary: z.boolean().optional(),
		value: dynamicAny.optional(),
		tone: dynamicAny.optional(),
	})
	.strict();
export const rowAction = z
	.object({ id: z.string(), label: z.string(), variant: z.enum(['primary', 'default', 'secondary']).optional(), visible: dynamicBoolean.optional(), action })
	.strict();

/** A container a dragged Card can be dropped on, named for the Buttons it presses. */
const dropTarget = z.string().min(1);
const childList = ChildListSchema;
const child = ChildSchema;

export const BASE_COMPONENTS: ComponentApi[] = [
	component('Column', { children: childList, align: z.string().optional(), justify: z.string().optional(), dropTarget: dropTarget.optional() }),
	component('Row', { children: childList, align: z.string().optional(), justify: z.string().optional(), dropTarget: dropTarget.optional() }),
	component('Card', { child, draggable: dynamicBoolean.optional(), dropTarget: dropTarget.optional() }),
	component('Divider', { axis: z.enum(['horizontal', 'vertical']).optional() }),
	component('Text', { text: dynamicString, variant: z.enum(['body', 'caption']).optional() }),
	component('Button', { child, action, variant: z.enum(['primary', 'default', 'secondary', 'borderless']).optional(), '@checks': checks.optional(), actionId: dynamicString.optional(), dropTarget: dropTarget.optional() }),
	component('TextField', { label: dynamicString, value: binding, placeholder: dynamicString.optional(), variant: z.enum(['shortText', 'longText', 'number', 'obscured']).optional(), '@checks': checks.optional() }),
	component('CheckBox', { label: dynamicString, value: binding, '@checks': checks.optional() }),
	component('Table', { rows: binding, fields: z.array(tableField), rowActions: z.array(rowAction).optional(), empty: dynamicString.optional() }),
];

/** Component types that take what the viewer enters. */
export const INPUT_COMPONENTS = new Set(['TextField', 'CheckBox']);

const ab = { a: dynamicAny, b: dynamicAny };
const items = { items: dynamicAny, by: z.string().optional() };

/** Argument schemas of the pure functions (see functions.ts). */
const ARGS: Record<string, z.ZodRawShape> = {
	equals: ab,
	notEquals: ab,
	greaterThan: ab,
	lessThan: ab,
	add: ab,
	subtract: ab,
	multiply: ab,
	divide: ab,
	// A DynamicBoolean, so a check function's validation result counts as its `valid`.
	if: { condition: dynamicBoolean, then: dynamicAny, else: dynamicAny },
	contains: { string: dynamicAny, substring: dynamicAny },
	startsWith: { string: dynamicAny, prefix: dynamicAny },
	endsWith: { string: dynamicAny, suffix: dynamicAny },
	lower: { value: dynamicAny },
	upper: { value: dynamicAny },
	replace: { value: dynamicAny, pattern: z.string(), with: dynamicAny },
	count: { value: dynamicAny },
	join: { values: dynamicAny, separator: dynamicAny.optional() },
	filter: { ...items, equals: dynamicAny },
	map: items,
	distinct: items,
	sort: { ...items, descending: dynamicBoolean.optional() },
	slice: { items: dynamicAny, start: dynamicAny.optional(), end: dynamicAny.optional() },
	daysSince: { value: dynamicAny },
};

const fn = (name: string, shape: z.ZodRawShape, run: (args: Record<string, unknown>, context: DataContext) => unknown, description?: string): FunctionImplementation =>
	createFunctionImplementation({ name, returnType: 'any', schema: z.object(shape).strict(), ...(description ? { description } : {}) }, run as never);

/** The record a function is evaluated for: the row or template item in scope, if any. */
function rowOf(context: DataContext): unknown {
	return context.path === '/' || context.path === '' ? undefined : context.dataModel.get(context.path);
}

/** Functions on top of A2UI's basic ones, for one viewer at one moment. */
export function graftFunctions({ can, now, loaded }: CatalogContext): FunctionImplementation[] {
	const pure = pureFunctions(now);
	const protectedKeys = loaded ?? new Set(['slot']);
	return [
		...Object.entries(pure).map(([name, run]) => fn(name, ARGS[name] ?? {}, (args) => run(args))),
		fn('can', { scope: z.string(), on: dynamicAny.optional() }, ({ scope, on }, context) => can(String(scope), on ?? rowOf(context)), 'Whether the viewer may use a permission scope; in a row it refines on the row.'),
		// The local action: writes the data model, where the surface is live.
		fn('set', { target: z.string().startsWith('/'), value: dynamicAny }, ({ target, value }, context) => {
			if (typeof target !== 'string' || !target.startsWith('/') || writesLoaded(target, protectedKeys)) {
				return;
			}
			context.set(target, value ?? null);
		}),
	];
}

export interface CatalogOptions<T extends ComponentApi = ComponentApi> extends CatalogContext {
	/** The catalog id builds name, e.g. `graft:wordpress`. */
	id: string;
	/** Host components beyond the base ones (they may replace one by name). */
	components?: ComponentApi[];
	/** Base components the host cannot draw. */
	without?: string[];
	/**
	 * Turns the catalog's component APIs into a renderer's implementations,
	 * e.g. a2ui-wp's React views. Without it, the catalog holds the APIs
	 * (enough to validate and resolve, not to draw).
	 */
	implement?: (apis: ComponentApi[]) => T[];
}

/** The Graft catalog for one host, viewer and moment. */
export function createGraftCatalog<T extends ComponentApi = ComponentApi>({ id, components = [], without = [], implement, ...context }: CatalogOptions<T>): Catalog<T> {
	const byName = new Map(BASE_COMPONENTS.filter((c) => !without.includes(c.name)).map((c) => [c.name, c]));
	for (const extra of components) {
		byName.set(extra.name, extra);
	}
	const apis = [...byName.values()];
	const ours = graftFunctions(context);
	const names = new Set(ours.map((f) => f.name));
	return new Catalog<T>(id, PROTOCOL_VERSION, implement ? implement(apis) : (apis as T[]), [...BASIC_FUNCTIONS.filter((f) => !names.has(f.name)), ...ours]);
}
