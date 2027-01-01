import { ExpressionParser } from '@a2ui/web_core/v1_0';
import {
	describeSpec,
	describeSurface,
	SUBSCRIPTION_MODES,
	usableCapabilities,
	type Build,
	type Check,
	type DataSourceSubscription,
	type Migration,
	type Refs,
	type Spec,
	type SubscriptionMode,
	type Surface,
	type UiFormat,
} from '@swissspidy/graft-core';
import { BASE_COMPONENTS, PROTOCOL } from './catalog.ts';
import { CATALOG_GUIDE } from './guide.ts';
import { snapshotA2UI } from './snapshot.ts';
import type { A2UIHost } from './walk.ts';
import { isA2UIBuild, type A2UIBuild, type A2UIComponent, type EventBinding, type EventStep } from './types.ts';
import { collectScopes, validateA2UI } from './validate.ts';

export interface A2UIFormatHost extends A2UIHost {
	/** The host's name, as surfaces give it (e.g. "wordpress"). */
	host: string;
	/** The host's components for the compiler's prompt, in the catalog guide's style. */
	guide?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A2UI as a Graft UI format for one host; pass it explicitly to core's validate/verify/compile/upgrade calls. */
export function createA2UIFormat(host: A2UIFormatHost): UiFormat {
	const componentNames = [...new Set([...BASE_COMPONENTS.map((c) => c.name).filter((name) => !(host.without ?? []).includes(name)), ...(host.components ?? []).map((c) => c.name)])].sort();
	return {
		name: 'A2UI',
		host: host.host,
		// Every A2UI version, so an earlier one gets a diagnostic and an upgrade rather than no format at all.
		handles: (build) => isA2UIBuild(build) && typeof build.ui.protocol === 'string' && build.ui.protocol.startsWith('a2ui/') && build.ui.catalogId === host.catalogId,
		validate: (build, surface) => validateA2UI(build, surface, host),
		refs: (build) => a2uiRefs(build as unknown as A2UIBuild),
		snapshot: (build, ctx, entered) => snapshotA2UI(build as unknown as A2UIBuild, ctx, entered, host),
		migrate: (build, migration) => migrateA2UI(build as unknown as A2UIBuild, migration) as unknown as Build | undefined,
		slotPropsUsed: (build) => slotPropsUsedA2UI(build as unknown as A2UIBuild),
		outdated: (build) => outdatedA2UI(build as unknown as A2UIBuild),
		// No rewrite from an earlier version: v0.9 builds are regenerated (ADR 0019).
		compiler: {
			system: (spec, surface, notes) => a2uiSystem(spec, surface, host, notes),
			prompt: (spec, checks, previous, feedback) => a2uiPrompt(spec, checks, previous as unknown as A2UIBuild | undefined, feedback),
			schema: (spec, surface) => a2uiOutputSchema(spec, surface, componentNames),
			assemble: (output) => assembleA2UI(output, host.catalogId) as { value?: Partial<Build>; problems: string[] },
			answer: (build, dataInput, context) => answerA2UI(build as unknown as A2UIBuild, dataInput, context),
			content: (build) => ({ ui: (build as unknown as A2UIBuild).ui, events: (build as unknown as A2UIBuild).events }),
			checksSystem: (base) =>
				`${base}\n\nThe customization's UI will be an A2UI surface:\n${catalogGuide(host)}\n\nIn checks, an action id is a button's action id or a table row action's id, and an input id is a text field's or checkbox's id.`,
		},
	};
}

/** Why a build's UI is in an earlier A2UI version than the one Graft draws, or undefined when it is current. */
export function outdatedA2UI(build: A2UIBuild): string | undefined {
	const protocol = build.ui?.protocol;
	return typeof protocol === 'string' && protocol !== PROTOCOL ? `the UI is ${protocol}, and this version of Graft draws ${PROTOCOL}` : undefined;
}

/** What the UI calls (event bindings), the scopes its `can` checks name, and the catalog it uses. */
export function a2uiRefs(build: A2UIBuild): Pick<Refs, 'capabilities' | 'scopes' | 'catalog'> {
	const catalog = new Map<string, Set<string>>();
	for (const item of Array.isArray(build.ui?.components) ? build.ui.components : []) {
		if (!isObject(item) || typeof item.component !== 'string') {
			continue;
		}
		const { id: _id, component, ...props } = item;
		let used = catalog.get(component);
		if (!used) {
			used = new Set<string>();
			catalog.set(component, used);
		}
		Object.keys(props).forEach((prop) => used.add(prop));
	}
	const eventCapabilities = Object.values(build.events ?? {}).flatMap((event) => {
		if (Array.isArray(event.steps)) {
			return event.steps.map((step) => step.call);
		}
		return typeof event.call === 'string' ? [event.call] : [];
	});
	return {
		capabilities: [...new Set(eventCapabilities)].sort(),
		scopes: [...collectScopes(build.ui, new Set())].sort(),
		catalog: Object.fromEntries(
			[...catalog.entries()]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([name, props]) => [name, [...props].sort()]),
		),
	};
}

/** Every `can` call's scope renamed, wherever it is in the surface. */
function mapCan(value: unknown, rename: (scope: string) => string): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => mapCan(item, rename));
	}
	if (isObject(value)) {
		const object = Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, mapCan(inner, rename)]));
		if (object['@call'] === 'can' && isObject(object.args) && typeof object.args.scope === 'string') {
			object.args = { ...object.args, scope: rename(object.args.scope) };
		}
		return object;
	}
	return value;
}

/**
 * A host migration applied to the UI (core has already moved the mount and
 * data sources): capabilities in event bindings, scopes in `can` calls.
 * Components belong to the catalog, which is versioned on its own (a new
 * catalog id). A removal is handled by core.
 */
export function migrateA2UI(build: A2UIBuild, migration: Migration): A2UIBuild | undefined {
	if (migration.op !== 'rename') {
		return build;
	}
	const { kind, from, to } = migration;
	if (kind === 'capability') {
		return {
			...build,
			events: Object.fromEntries(
				Object.entries(build.events).map(([name, binding]) => [
					name,
					Array.isArray(binding.steps)
						? { ...binding, steps: binding.steps.map((step) => ({ ...step, call: step.call === from ? to : step.call })) }
						: { ...binding, call: binding.call === from ? to : binding.call },
				]),
			),
		};
	}
	if (kind === 'scope') {
		return { ...build, ui: mapCan(build.ui, (scope) => (scope === from ? to : scope)) as A2UIBuild['ui'] };
	}
	return build;
}

const expressionParser = new ExpressionParser();

function recordSlotProp(pointer: string, used: Set<string>): void {
	if (!pointer.startsWith('/')) {
		return;
	}
	const segments = pointer.split('/').filter(Boolean);
	if (segments[0] === 'slot' && segments[1]) {
		used.add(segments[1]);
	}
}

function slotPropsInTemplate(template: string, used: Set<string>): void {
	const walkExpr = (node: unknown): void => {
		if (Array.isArray(node)) {
			node.forEach(walkExpr);
		} else if (isObject(node)) {
			if (typeof node.path === 'string') {
				recordSlotProp(node.path, used);
			}
			if (node.call === 'formatString' && isObject(node.args) && typeof node.args.value === 'string') {
				slotPropsInTemplate(node.args.value, used);
			}
			Object.values(node).forEach(walkExpr);
		}
	};
	try {
		walkExpr(expressionParser.parse(template));
	} catch {
		// Single pass so many unmatched "${" openings cannot rescan the remaining suffix.
		let from = 0;
		while (from < template.length) {
			const open = template.indexOf('${', from);
			if (open === -1) {
				break;
			}
			const close = template.indexOf('}', open + 2);
			if (close === -1) {
				break;
			}
			const block = template.slice(open + 2, close);
			for (const match of block.matchAll(/(?:^|[^\w/])\/+slot\/+([^/}\s,)'"]+)/g)) {
				used.add(match[1]!);
			}
			from = close + 1;
		}
	}
}

/** The slot props the surface reads: the first key of every /slot/... pointer. */
export function slotPropsUsedA2UI(build: A2UIBuild): string[] {
	const used = new Set<string>();
	const walk = (value: unknown): void => {
		if (Array.isArray(value)) {
			value.forEach(walk);
		} else if (isObject(value)) {
			// A binding, or a child template's list ({"componentId", "path"}).
			const pointer = value['@path'] ?? (typeof value.componentId === 'string' ? value.path : undefined);
			if (typeof pointer === 'string') {
				recordSlotProp(pointer, used);
			}
			// A formatString template reads pointers inside ${...}, including nested calls.
			if (value['@call'] === 'formatString' && isObject(value.args) && typeof value.args.value === 'string') {
				slotPropsInTemplate(value.args.value, used);
			}
			Object.values(value).forEach(walk);
		}
	};
	walk(build.ui);
	return [...used].sort();
}

// The compiler's UI phase.

const names = (values: readonly string[]) => (values.length > 0 ? { type: 'string', enum: [...values] } : { type: 'string' });

/** The model's output: a flat component list fits structured outputs (no recursion) as it is. */
export function a2uiOutputSchema(spec: Spec, surface: Surface, components: string[]): Record<string, unknown> {
	const usable = usableCapabilities(spec, surface);
	const reads = usable.filter((name) => surface.capabilities[name]?.kind === 'read' && surface.capabilities[name]?.guards?.userActivation !== true);
	const hasSubscribableReads = reads.some((name) => surface.capabilities[name]?.subscription !== undefined);
	return {
		type: 'object',
		additionalProperties: false,
		required: ['components', 'initial_json', 'computed_json', 'data', 'events'],
		properties: {
			components: {
				type: 'array',
				description: 'The A2UI components. One has id "root".',
				items: {
					type: 'object',
					additionalProperties: false,
					required: ['id', 'component', 'props_json'],
					properties: {
						id: { type: 'string' },
						component: names(components),
						props_json: { type: 'string', description: 'JSON object of the component\'s other properties (children, text, action, visible, ...); "{}" for none.' },
					},
				},
			},
			initial_json: { type: 'string', description: 'JSON object: data model values set when the surface is drawn; "{}" for none.' },
			computed_json: { type: 'string', description: 'JSON object: data model values recomputed whenever the model changes; "{}" for none.' },
			data: {
				type: 'array',
				description: 'Named data sources, loaded into the data model at /<name>.',
				items: {
					type: 'object',
					additionalProperties: false,
					required: hasSubscribableReads ? ['name', 'call', 'input_json', 'live'] : ['name', 'call', 'input_json'],
					properties: {
						name: { type: 'string' },
						call: names(reads),
						input_json: { type: 'string', description: 'JSON input for the capability; "null" for none. {"$slot": "post.id"} inserts a slot value.' },
						...(hasSubscribableReads
							? {
									live: {
										anyOf: [
											{ type: 'boolean' },
											{
												type: 'object',
												additionalProperties: false,
												required: ['mode'],
												properties: {
													mode: { type: 'string', enum: [...SUBSCRIPTION_MODES] },
												},
											},
											{ type: 'null' },
										],
										description: 'Optional live subscription for subscribable read capabilities: true, {"mode": "snapshot"|"patch"|"invalidate"}, false, or null.',
									},
								}
							: {}),
					},
				},
			},
			events: {
				type: 'array',
				description: 'What each action event does.',
				items: {
					type: 'object',
					additionalProperties: false,
					required: ['name', 'call', 'input_json', 'store', 'steps_json', 'then', 'notice'],
					properties: {
						name: { type: 'string' },
						call: { anyOf: [names(usable), { type: 'null' }] },
						input_json: { type: 'string', description: 'JSON input; {"$context": "<key>"} is replaced by the event context value. Use "null" when steps_json is provided.' },
						store: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional absolute JSON Pointer (e.g. "/digest") in local UI state to store the single call output, or null.' },
						steps_json: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional JSON array of 1..5 steps [{as?, call, input?, store?}] instead of a single call, or null.' },
						then: { type: 'array', items: { type: 'string' } },
						notice: { anyOf: [{ type: 'string' }, { type: 'null' }] },
					},
				},
			},
		},
	};
}

/** The catalog guide with the host's components; also what the checks phase is told the UI can be. */
export function catalogGuide(host: A2UIFormatHost): string {
	return host.guide ? `${CATALOG_GUIDE}\n\nThis host's own components:\n${host.guide}` : CATALOG_GUIDE;
}

export function a2uiSystem(spec: Spec, surface: Surface, host: A2UIFormatHost, notes?: string): string {
	return [
		"You build customizations of a web application as A2UI surfaces. The surface may only use the components and functions of the catalog below, the slot's data and the capabilities listed; it is drawn by a trusted renderer and every capability call is permission-checked. Keep it minimal: build what the spec asks, nothing it puts out of scope.",
		catalogGuide(host),
		notes ?? '',
		describeSurface(spec, surface),
	]
		.filter(Boolean)
		.join('\n\n');
}

export function a2uiPrompt(spec: Spec, checks: Check[], previous: A2UIBuild | undefined, feedback: string[]): string {
	const lines = [
		'Build this spec. Your build must pass these frozen checks. Action ids in the checks are Button action ids (their component id unless "actionId" says otherwise) or table row action ids; input ids are TextField and CheckBox component ids. "available": false means hidden or disabled.',
		'',
		describeSpec(spec),
		'',
		`Checks: ${JSON.stringify(checks)}`,
	];
	if (previous) {
		const outdated = outdatedA2UI(previous);
		lines.push(
			'',
			'This replaces an earlier build of the same spec that no longer fits the host. Keep its layout and wording where the parts still exist:',
			JSON.stringify(previous.ui ? { ui: previous.ui, data: previous.data, events: previous.events } : previous),
			...(outdated ? [`It is written in an earlier version of A2UI (${outdated}). Keep what it shows and does, but write every part in the current syntax described above.`] : []),
		);
	}
	if (feedback.length > 0) {
		lines.push('', 'Your previous attempt was rejected:', ...feedback.map((f) => `- ${f}`), 'Fix these problems and return the complete build.');
	}
	return lines.join('\n');
}

function parse(text: unknown, what: string, problems: string[]): unknown {
	try {
		return JSON.parse(String(text)) as unknown;
	} catch (error) {
		problems.push(`${what} is not valid JSON: ${(error as Error).message}.`);
		return undefined;
	}
}

function hasSubscribableReads(surface: Surface, spec?: Spec): boolean {
	if (spec) {
		return usableCapabilities(spec, surface).some(
			(name) =>
				surface.capabilities[name]?.kind === 'read' &&
				surface.capabilities[name]?.guards?.userActivation !== true &&
				surface.capabilities[name]?.subscription !== undefined,
		);
	}
	return Object.values(surface.capabilities).some(
		(cap) => cap.kind === 'read' && cap.guards?.userActivation !== true && cap.subscription !== undefined,
	);
}

/** A build as the model's output for the UI phase: the inverse of `assembleA2UI`, for scripted models. */
export function answerA2UI(
	build: A2UIBuild,
	dataInput?: Record<string, unknown>,
	context?: { surface?: Surface; spec?: Spec } | Surface,
) {
	const resolvedSurface =
		context && 'capabilities' in context && 'slots' in context ? context : (context as { surface?: Surface } | undefined)?.surface;
	const resolvedSpec =
		context && 'capabilities' in context && 'slots' in context ? undefined : (context as { spec?: Spec } | undefined)?.spec;
	const includeLive =
		Boolean(resolvedSurface && hasSubscribableReads(resolvedSurface, resolvedSpec)) ||
		Object.values(build.data).some((source) => source.live !== undefined);
	return {
		components: build.ui.components.map(({ id, component, ...props }) => ({ id, component, props_json: JSON.stringify(props) })),
		initial_json: JSON.stringify(build.ui.initial ?? {}),
		computed_json: JSON.stringify(build.ui.computed ?? {}),
		data: Object.entries(build.data).map(([name, source]) => {
			let liveProp: { live: boolean | { mode: SubscriptionMode } | null } | Record<string, never> = {};
			if (source.live !== undefined) {
				if (typeof source.live === 'object' && source.live !== null) {
					liveProp = { live: source.live.mode !== undefined ? { mode: source.live.mode } : true };
				} else {
					liveProp = { live: source.live };
				}
			} else if (includeLive) {
				liveProp = { live: null };
			}
			return {
				name,
				call: source.call,
				input_json: JSON.stringify(dataInput?.[name] ?? source.input ?? null),
				...liveProp,
			};
		}),
		events: Object.entries(build.events).map(([name, e]) => ({
			name,
			call: e.call ?? null,
			input_json: JSON.stringify(e.input ?? null),
			store: e.store ?? null,
			steps_json: e.steps ? JSON.stringify(e.steps) : null,
			then: e.then ?? [],
			notice: e.notice ?? null,
		})),
	};
}

/** Turns the model's output into the build's `ui`, `data` and `events`. */
export function assembleA2UI(output: unknown, catalogId: string): { value?: Pick<A2UIBuild, 'ui' | 'data' | 'events'>; problems: string[] } {
	const problems: string[] = [];
	if (!isObject(output) || !Array.isArray(output.components) || !Array.isArray(output.data) || !Array.isArray(output.events)) {
		return { problems: ['The output must have "components", "data" and "events" arrays.'] };
	}
	const components: A2UIComponent[] = [];
	for (const item of output.components as Array<{ id: string; component: string; props_json: string }>) {
		const props = parse(item.props_json, `Properties of "${item.id}"`, problems);
		if (props !== undefined && !isObject(props)) {
			problems.push(`Properties of "${item.id}" must be an object.`);
			continue;
		}
		const { id: _id, component: _component, ...rest } = (props ?? {}) as Record<string, unknown>;
		components.push({ id: item.id, component: item.component, ...rest });
	}
	const sections: Record<string, Record<string, unknown>> = {};
	for (const section of ['initial', 'computed'] as const) {
		const value = parse(output[`${section}_json`] ?? '{}', `${section}_json`, problems);
		if (value !== undefined && !isObject(value)) {
			problems.push(`${section}_json must be an object.`);
		} else if (isObject(value) && Object.keys(value).length > 0) {
			sections[section] = value;
		}
	}
	const data: A2UIBuild['data'] = {};
	for (const item of output.data as Array<{ name: string; call: string; input_json: string; live?: unknown }>) {
		if (!/^[a-z][a-zA-Z0-9_-]*$/.test(item.name) || item.name === 'slot') {
			problems.push(`Data source name "${item.name}" must start with a lowercase letter, use letters, digits, _ or -, and not be "slot".`);
		}
		const input = parse(item.input_json, `Input of data source "${item.name}"`, problems);
		let live: boolean | DataSourceSubscription | undefined;
		if (item.live !== undefined && item.live !== null && item.live !== false) {
			if (item.live === true) {
				live = true;
			} else if (isObject(item.live)) {
				const proto = Object.getPrototypeOf(item.live);
				if (proto !== Object.prototype && proto !== null) {
					problems.push(
						`Live option of data source "${item.name}" must be a plain object, boolean, or null.`,
					);
				} else {
					const extraKeys = Object.getOwnPropertyNames(item.live).filter((key) => key !== 'mode');
					if (extraKeys.length > 0) {
						problems.push(`Live option of data source "${item.name}" has unexpected field "${extraKeys[0]}".`);
					} else if (!Object.hasOwn(item.live, 'mode') || item.live.mode === undefined) {
						live = {};
					} else if (typeof item.live.mode === 'string' && SUBSCRIPTION_MODES.includes(item.live.mode as SubscriptionMode)) {
						live = { mode: item.live.mode as SubscriptionMode };
					} else {
						problems.push(
							`Live mode of data source "${item.name}" must be one of ${SUBSCRIPTION_MODES.join(', ')}.`,
						);
					}
				}
			} else {
				problems.push(
					`Live option of data source "${item.name}" must be a boolean, {"mode": "snapshot"|"patch"|"invalidate"}, or null.`,
				);
			}
		}
		data[item.name] = {
			call: item.call,
			...(input !== null && input !== undefined ? { input: input as never } : {}),
			...(live !== undefined ? { live } : {}),
		};
	}
	const events: Record<string, EventBinding> = {};
	for (const item of output.events as Array<{ name: string; call: string | null; input_json: string; store?: string | null; steps_json?: string | null; then: string[]; notice: string | null }>) {
		if (events[item.name]) {
			problems.push(`Event "${item.name}" is bound twice.`);
		}
		const stepsRaw = typeof item.steps_json === 'string' && item.steps_json.trim() !== '' && item.steps_json.trim() !== 'null' ? parse(item.steps_json, `Steps of event "${item.name}"`, problems) : undefined;
		if (stepsRaw !== undefined) {
			if (!Array.isArray(stepsRaw)) {
				problems.push(`Steps of event "${item.name}" must be an array.`);
				continue;
			}
			events[item.name] = {
				steps: stepsRaw as EventStep[],
				...(item.then.length ? { then: item.then } : {}),
				...(item.notice ? { notice: item.notice } : {}),
			};
			continue;
		}
		if (typeof item.call !== 'string' || !item.call) {
			problems.push(`Event "${item.name}" must specify "call" or "steps_json".`);
			continue;
		}
		const input = parse(item.input_json, `Input of event "${item.name}"`, problems);
		events[item.name] = {
			call: item.call,
			...(input !== undefined && input !== null ? { input } : {}),
			...(item.store ? { store: item.store } : {}),
			...(item.then.length ? { then: item.then } : {}),
			...(item.notice ? { notice: item.notice } : {}),
		};
	}
	if (problems.length > 0) {
		return { problems };
	}
	return { value: { ui: { protocol: PROTOCOL, catalogId, ...sections, components }, data, events }, problems };
}
