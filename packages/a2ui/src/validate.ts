import { AccessibilityAttributesSchema, ExpressionParser, isValidUax31Identifier, type Catalog, type ComponentApi } from '@a2ui/web_core/v1_0';
import { compileSchema, type Build, type Diagnostic, type Surface } from '@swissspidy/graft-core';
import type { z } from 'zod';
import { createGraftCatalog, INPUT_COMPONENTS, PROTOCOL } from './catalog.ts';
import { safePattern } from './functions.ts';
import { writesLoaded, type A2UIHost } from './walk.ts';
import type { A2UIBuild, A2UIComponent } from './types.ts';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const CALL_KEYS = new Set(['@call', 'args', 'returnType']);
const isBinding = (value: unknown): value is { '@path': string } => isObject(value) && typeof value['@path'] === 'string';
const isCall = (value: unknown): value is { '@call': string; args?: Record<string, unknown> } => isObject(value) && typeof value['@call'] === 'string';
const isDynamic = (value: unknown) => isBinding(value) || isCall(value);
/** Envelope keys of a v1.0 component that are not its own properties (`@checks` is one, on the components that take checks). */
const ENVELOPE = ['id', 'component', '@accessibility', '@metadata', '@catalogId'];

const FORBIDDEN_TEMPLATE_CALLS = new Set(['can', 'openUrl', 'regex', 'replace', 'set']);
const UNSAFE_STEP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const hasUnsafePointerSegment = (pointer: string): boolean =>
	pointer.split('/').some((seg) => seg !== '' && UNSAFE_STEP_KEYS.has(seg.replace(/~1/g, '/').replace(/~0/g, '~')));
const expressionParser = new ExpressionParser();

function findForbiddenTemplateCall(node: unknown): string | undefined {
	if (Array.isArray(node)) {
		for (const item of node) {
			const found = findForbiddenTemplateCall(item);
			if (found) {
				return found;
			}
		}
		return undefined;
	}
	if (!isObject(node)) {
		return undefined;
	}
	if (typeof node.call === 'string') {
		if (FORBIDDEN_TEMPLATE_CALLS.has(node.call)) {
			return node.call;
		}
		if (node.call === 'formatString') {
			const nested = isObject(node.args) ? node.args.value : undefined;
			if (typeof nested !== 'string') {
				return 'formatString';
			}
			const found = hiddenTemplateCall(nested);
			if (found) {
				return found;
			}
		}
	}
	for (const inner of Object.values(node)) {
		const found = findForbiddenTemplateCall(inner);
		if (found) {
			return found;
		}
	}
	return undefined;
}

/** First forbidden call (`can`, `openUrl`, `regex`, `replace`, `set`, or dynamic nested `formatString`) anywhere inside `${...}` blocks of a template. */
function hiddenTemplateCall(template: string): string | undefined {
	try {
		return findForbiddenTemplateCall(expressionParser.parse(template));
	} catch {
		// Single pass so many unmatched "${" openings cannot rescan the remaining suffix.
		let from = 0;
		while (from < template.length) {
			const open = template.indexOf('${', from);
			if (open === -1) {
				return undefined;
			}
			const close = template.indexOf('}', open + 2);
			const block = close === -1 ? template.slice(open + 2) : template.slice(open + 2, close);
			const match = /(?:^|[^\w$])(can|openUrl|regex|replace|set)\s*\(/.exec(block);
			if (match) {
				return match[1];
			}
			if (close === -1) {
				return undefined;
			}
			from = close + 1;
		}
		return undefined;
	}
}

const compiles = (pattern: string): boolean => {
	try {
		new RegExp(pattern);
		return true;
	} catch {
		return false;
	}
};

/** Pointers written with "." where JSON Pointers use "/" (e.g. "can.publish"). */
const dotted = (path: string) => path.split('/').some((segment) => /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+$/.test(segment));

/** The catalog as validation sees it: no viewer, so `can` and `daysSince` never run. */
function catalogFor(host: A2UIHost): Catalog<ComponentApi> {
	return createGraftCatalog({ id: host.catalogId, components: host.components ?? [], without: host.without ?? [], can: () => false, now: new Date(0) });
}

/** zod issues: dynamic values are accepted only where the schema allows them. */
function schemaProblems(schema: z.ZodTypeAny, value: Record<string, unknown>): Array<{ path: string; message: string }> {
	const result = schema.safeParse(value);
	if (result.success) {
		return [];
	}
	return result.error.issues.map((issue) => ({ path: issue.path.map(String).join('/'), message: issue.message }));
}

/**
 * Problems with a capability input: checked against the capability's input
 * schema, with what is filled in at run time ({"$context": ...} in events,
 * {"$slot": ...} in data sources) exempt.
 */
export function inputProblems(surface: Surface, capability: string, input: unknown): string[] {
	const schema = surface.capabilities[capability]?.input;
	if (!schema) {
		return [];
	}
	const placeholders: string[] = [];
	const fill = (value: unknown, path: string): unknown => {
		if (isObject(value) && Object.keys(value).length === 1 && (typeof value.$context === 'string' || typeof value.$slot === 'string' || typeof value.$step === 'string')) {
			placeholders.push(path);
			return null;
		}
		if (Array.isArray(value)) {
			return value.map((item, i) => fill(item, `${path}/${i}`));
		}
		return isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, `${path}/${key}`)])) : value;
	};
	const validate = compileSchema(schema as object);
	if (validate(fill(input ?? {}, ''))) {
		return [];
	}
	return (validate.errors ?? [])
		.filter((error) => {
			const at = error.instancePath;
			return !placeholders.some((p) => at === p || at.startsWith(`${p}/`)) && !((error.keyword === 'anyOf' || error.keyword === 'oneOf') && placeholders.includes(at));
		})
		.map((error) => `${error.instancePath || 'the input'} ${error.message ?? 'is invalid'}`);
}

/**
 * Static problems with an A2UI build's UI against the catalog and the
 * surface, before anything runs: structure, every component's properties,
 * functions and their arguments, inputs, events and what they call.
 */
export function validateA2UI(value: Build, surface: Surface, host: A2UIHost): Diagnostic[] {
	const build = value as unknown as A2UIBuild;
	const diagnostics: Diagnostic[] = [];
	const error = (code: string, path: string, message: string) => diagnostics.push({ severity: 'error', code, path, message });
	if (!isObject(build.ui) || !Array.isArray(build.ui.components)) {
		error('a2ui-shape', '/ui', 'The UI must have a "components" list.');
		return diagnostics;
	}
	if (build.ui.protocol !== PROTOCOL) {
		error('a2ui-protocol', '/ui/protocol', `Only A2UI v1.0 surfaces ("${PROTOCOL}") are supported, not "${build.ui.protocol}". Compile it again.`);
		return diagnostics;
	}
	if (build.ui.catalogId !== host.catalogId) {
		error('a2ui-catalog', '/ui/catalogId', `${surface.host} draws the "${host.catalogId}" catalog, not "${build.ui.catalogId}".`);
		return diagnostics;
	}
	const catalog = catalogFor(host);

	// Components: unique ids, a root, references that exist and reach everything.
	const ids = new Map<string, number>();
	build.ui.components.forEach((component, i) => {
		if (!isObject(component)) {
			error('a2ui-shape', `/ui/components/${i}`, 'Every component must be an object.');
			return;
		}
		if (typeof component.id !== 'string' || !isValidUax31Identifier(component.id)) {
			const suggestion = typeof component.id === 'string' ? component.id.replace(/[^\p{ID_Continue}]+/gu, '_') : 'a_name';
			error('a2ui-component-id', `/ui/components/${i}/id`, `Component id ${JSON.stringify(component.id)} is not an identifier: use letters, digits and "_", starting with a letter, e.g. "${suggestion}".`);
		}
		if (typeof component.id === 'string') {
			if (ids.has(component.id)) {
				error('a2ui-duplicate-id', `/ui/components/${i}/id`, `Component id "${component.id}" is used twice.`);
			}
			ids.set(component.id, i);
		}
	});
	if (!ids.has('root')) {
		error('a2ui-no-root', '/ui/components', 'No component has id "root".');
	}
	const references = (component: A2UIComponent): string[] => {
		const out: string[] = [];
		if (Array.isArray(component.children)) {
			for (const child of component.children) {
				out.push(String(child));
			}
		} else if (isObject(component.children) && typeof component.children.componentId === 'string') {
			out.push(component.children.componentId);
		}
		if (typeof component.child === 'string') {
			out.push(component.child);
		}
		return out;
	};
	const reached = new Set<string>();
	const reachStack: string[] = ['root'];
	while (reachStack.length > 0) {
		const id = reachStack.pop()!;
		if (reached.has(id) || !ids.has(id)) {
			continue;
		}
		reached.add(id);
		const i = ids.get(id)!;
		const component = build.ui.components[i];
		if (!isObject(component)) {
			continue;
		}
		const refs = references(component);
		for (let r = refs.length - 1; r >= 0; r--) {
			const ref = refs[r]!;
			if (!ids.has(ref)) {
				error('a2ui-missing-component', `/ui/components/${i}`, `"${id}" refers to a missing component "${ref}".`);
			} else if (!reached.has(ref)) {
				reachStack.push(ref);
			}
		}
	}
	const unreached = [...ids.keys()].filter((id) => !reached.has(id));
	if (unreached.length) {
		error('a2ui-unreachable', '/ui/components', `Components not reachable from "root": ${unreached.join(', ')}.`);
	}

	const loaded = new Set(['slot', ...Object.keys(build.data ?? {})]);
	const SET_ACTION_PATH = /^\/ui\/components\/\d+(?:\/rowActions\/\d+)?\/action\/functionCall$/;

	// Values anywhere: known functions with valid arguments, pointers, events sent.
	const sent = new Set<string>();
	const scan = (rootItem: unknown, rootPath: string) => {
		const stack: Array<{ item: unknown; path: string }> = [{ item: rootItem, path: rootPath }];
		while (stack.length > 0) {
			const { item, path } = stack.pop()!;
			if (Array.isArray(item)) {
				for (let i = item.length - 1; i >= 0; i--) {
					stack.push({ item: item[i], path: `${path}/${i}` });
				}
				continue;
			}
			if (!isObject(item)) {
				continue;
			}
			if (isCall(item)) {
				const extraKeys = Object.keys(item).filter((k) => !CALL_KEYS.has(k));
				if (extraKeys.length > 0) {
					error('a2ui-props', path, `A "@call" object may only have "@call", "args" and "returnType" (unexpected: ${extraKeys.join(', ')}).`);
				}
				const name = item['@call'];
				const fn = catalog.functions.get(name);
				if (!fn) {
					error('a2ui-unknown-function', path, `"${name}" is not a function of the ${host.catalogId} catalog.`);
				} else {
					const args = isObject(item.args) ? item.args : undefined;
					const explicitDynamic = new Set<string>();
					if ((name === 'regex' || name === 'replace') && isDynamic(args?.pattern)) {
						explicitDynamic.add('pattern');
					}
					if (name === 'can' && isDynamic(args?.scope)) {
						explicitDynamic.add('scope');
					}
					if (name === 'formatString' && typeof args?.value !== 'string') {
						explicitDynamic.add('value');
					}
					if (name === 'set' && isDynamic(args?.target)) {
						explicitDynamic.add('target');
					}
					for (const problem of schemaProblems(fn.schema, (item.args ?? {}) as Record<string, unknown>)) {
						if (!explicitDynamic.has(problem.path)) {
							error('a2ui-function-args', `${path}/args${problem.path ? `/${problem.path}` : ''}`, `${name}: ${problem.message}.`);
						}
					}
					// web_core refuses to run a pattern outside A2UI's regex subset or that can backtrack catastrophically; the call would have no value.
					const pattern = args?.pattern;
					if ((name === 'regex' || name === 'replace') && isDynamic(pattern)) {
						error('a2ui-function-args', `${path}/args/pattern`, `${name}: "pattern" must be written out as a string, not read from data.`);
					} else if (name === 'replace' && typeof pattern === 'string' && !compiles(pattern)) {
						error('a2ui-function-args', `${path}/args/pattern`, `replace: "${pattern}" is not a regular expression.`);
					} else if ((name === 'regex' || name === 'replace') && typeof pattern === 'string' && !safePattern(pattern)) {
						error(
							'a2ui-unsafe-pattern',
							`${path}/args/pattern`,
							`${name}: "${pattern}" is outside A2UI's portable regex subset or can backtrack catastrophically (ReDoS), so the renderer refuses to run it. Use plain classes, anchors and quantifiers (no backreferences or lookbehind), anchor it at the start, and avoid quantified parts that can match the same text.`,
						);
					}
					if (name === 'can' && isDynamic(args?.scope)) {
						error('a2ui-function-args', `${path}/args/scope`, 'can: "scope" must be written out as a string, not read from data.');
					}
					// A template's calls are not objects, so nothing here can check them: keep the ones that need checking out.
					if (name === 'formatString') {
						const template = args?.value;
						if (typeof template !== 'string') {
							error('a2ui-function-args', `${path}/args/value`, 'formatString: "value" must be written out as a string, not read from data.');
						} else {
							const hidden = hiddenTemplateCall(template);
							if (hidden) {
								error(
									'a2ui-template-call',
									`${path}/args/value`,
									`formatString: "${hidden}" cannot be called inside a template. Call it as {"@call": "${hidden}", ...} and put the result in the data model ("computed"), then interpolate its path.`,
								);
							}
						}
					}
					if (name === 'set') {
						if (!SET_ACTION_PATH.test(path)) {
							error('a2ui-function-args', path, 'set: "set" can only be used inside a button or row action\'s "action.functionCall".');
						}
						const target = args?.target;
						if (isDynamic(target)) {
							error('a2ui-function-args', `${path}/args/target`, 'set: "target" must be written out as a string, not read from data.');
						} else if (typeof target === 'string' && target.startsWith('/') && writesLoaded(target, loaded)) {
							error('a2ui-model-key', `${path}/args/target`, `"${target}" is loaded by the host (a data source or the slot), so "set" cannot write to it. Use a key of its own, e.g. "/form/...".`);
						}
					}
				}
			}
			if (isBinding(item)) {
				const extraKeys = Object.keys(item).filter((k) => k !== '@path');
				if (extraKeys.length > 0) {
					error('a2ui-props', path, `A "@path" binding may only have "@path" (unexpected: ${extraKeys.join(', ')}).`);
				}
				if (dotted(item['@path'])) {
					error('a2ui-dotted-pointer', path, `"${item['@path']}" is not a JSON Pointer: keys are separated with "/", e.g. "${item['@path'].replace(/\./g, '/')}".`);
				}
			}
			const event = (item as Record<string, unknown>).event;
			if (isObject(event) && typeof event.name === 'string') {
				sent.add(event.name);
			}
			const entries = Object.entries(item);
			for (let i = entries.length - 1; i >= 0; i--) {
				const [key, inner] = entries[i]!;
				stack.push({ item: inner, path: `${path}/${key}` });
			}
		}
	};

	build.ui.components.forEach((component, i) => {
		if (!isObject(component)) {
			return;
		}
		const path = `/ui/components/${i}`;
		const api = typeof component.component === 'string' ? catalog.components.get(component.component) : undefined;
		if (!api) {
			error('a2ui-unknown-component', `${path}/component`, `"${String(component.component)}" is not in the ${host.catalogId} catalog (${[...catalog.components.keys()].join(', ')}).`);
		} else {
			const props = Object.fromEntries(Object.entries(component).filter(([key]) => !ENVELOPE.includes(key)));
			for (const problem of schemaProblems(api.schema, props)) {
				error('a2ui-props', `${path}${problem.path ? `/${problem.path}` : ''}`, `${component.component} "${component.id}": ${problem.message}.`);
			}
			if (component['@accessibility'] !== undefined) {
				for (const problem of schemaProblems(AccessibilityAttributesSchema, component['@accessibility'] as Record<string, unknown>)) {
					error('a2ui-props', `${path}/@accessibility${problem.path ? `/${problem.path}` : ''}`, `${component.component} "${component.id}": ${problem.message}.`);
				}
			}
		}
		if (INPUT_COMPONENTS.has(component.component) && !(isBinding(component.value) && component.value['@path'].startsWith('/'))) {
			error('a2ui-input-binding', `${path}/value`, `The input "${component.id}" must bind "value" to an absolute pointer, e.g. {"@path": "/form/${component.id}"}.`);
		} else if (INPUT_COMPONENTS.has(component.component) && writesLoaded((component.value as { '@path': string })['@path'], loaded)) {
			error(
				'a2ui-input-binding',
				`${path}/value`,
				`The input "${component.id}" writes to "${(component.value as { '@path': string })['@path']}", which the host loads (a data source or the slot). Bind it to a key of its own, e.g. {"@path": "/form/${component.id}"}, and start it from the loaded value in "initial".`,
			);
		}
		if (component.component === 'Table' && Array.isArray(component.fields)) {
			const labels = new Set<unknown>();
			component.fields.forEach((field, f) => {
				if (!isObject(field)) {
					return;
				}
				if (typeof field.id === 'string' && dotted(field.id)) {
					error('a2ui-dotted-pointer', `${path}/fields/${f}/id`, `Field "${field.id}" is not a JSON Pointer into the row: use "${field.id.replace(/\./g, '/')}".`);
				}
				if (typeof field.label === 'string' && labels.has(field.label)) {
					error('a2ui-duplicate-label', `${path}/fields/${f}/label`, `Two columns of "${component.id}" are labelled "${field.label}": a check names a column by its label.`);
				}
				labels.add(field.label);
			});
		}
		if (Array.isArray(component.children)) {
			const seenChildren = new Set<string>();
			for (const rawChild of component.children) {
				const child = String(rawChild);
				if (seenChildren.has(child)) {
					error('a2ui-duplicate-reference', `${path}/children`, `"${component.id}" lists the child "${child}" twice: a component is drawn once in a place.`);
					break;
				}
				seenChildren.add(child);
			}
		}
		scan(component, path);
	});

	diagnostics.push(...dragProblems(build.ui.components));

	// The data model's top level: data sources, the slot, `initial` and `computed`.
	const sectionKeys: string[] = [];
	for (const section of ['initial', 'computed'] as const) {
		const value = build.ui[section];
		if (value === undefined) {
			continue;
		}
		if (!isObject(value)) {
			error('a2ui-shape', `/ui/${section}`, `"${section}" must be an object.`);
			continue;
		}
		scan(value, `/ui/${section}`);
		for (const key of Object.keys(value)) {
			sectionKeys.push(key);
		}
	}
	const keyCounts = new Map<string, number>();
	for (const key of sectionKeys) {
		keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
	}
	for (const key of sectionKeys) {
		if (key === '' || key.includes('/') || key.includes('~')) {
			error('a2ui-model-key', '/ui', `The data model key ${JSON.stringify(key)} must be a non-empty top-level key without "/" or "~".`);
		} else if (writesLoaded(`/${key}`, loaded) || (keyCounts.get(key) ?? 0) > 1) {
			error('a2ui-model-key', '/ui', `The data model key "${key}" is used twice: data sources, "slot", "initial" and "computed" share the top level.`);
		}
	}

	// Events: every one sent is bound, every bound one is sent, and each is a valid call.
	for (const name of sent) {
		if (!Object.hasOwn(build.events, name)) {
			error('a2ui-unbound-event', '/events', `The event "${name}" is not bound in "events".`);
		}
	}
	const checkStorePointer = (store: unknown, storePath: string) => {
		if (typeof store !== 'string' || !store.startsWith('/') || store === '/') {
			error('a2ui-model-key', storePath, `Event "store" pointer ${JSON.stringify(store)} must be an absolute JSON Pointer such as "/result".`);
		} else if (writesLoaded(store, loaded)) {
			error('a2ui-model-key', storePath, `"${store}" is loaded by the host (a data source or the slot), so an event cannot store to it.`);
		} else if (hasUnsafePointerSegment(store)) {
			error('a2ui-model-key', storePath, `Event "store" pointer "${store}" cannot contain reserved prototype segments.`);
		}
	};
	const checkStepRefs = (value: unknown, refPath: string, definedSteps: ReadonlySet<string>, allowSteps: boolean) => {
		const walkStack: Array<{ item: unknown; at: string }> = [{ item: value, at: refPath }];
		while (walkStack.length > 0) {
			const { item, at } = walkStack.pop()!;
			if (Array.isArray(item)) {
				for (let j = item.length - 1; j >= 0; j--) {
					walkStack.push({ item: item[j], at: `${at}/${j}` });
				}
				continue;
			}
			if (!isObject(item)) {
				continue;
			}
			if (Object.hasOwn(item, '$step')) {
				const ref = item.$step;
				if (!allowSteps) {
					error('a2ui-event-step', at, '"$step" can only be used inside a multi-step event binding.');
					continue;
				}
				if (typeof ref !== 'string' || Object.keys(item).length !== 1) {
					error('a2ui-event-step', at, '"$step" must be a single-key object with a string path such as {"$step": "page.title"}.');
					continue;
				}
				const segments = ref.split('.');
				const alias = segments[0] ?? '';
				if (segments.some((seg) => seg === '' || UNSAFE_STEP_KEYS.has(seg))) {
					error('a2ui-event-step', at, `Invalid "$step" path "${ref}".`);
				} else if (!definedSteps.has(alias)) {
					error('a2ui-event-step', at, `"$step" references "${alias}", which is not defined by an earlier step.`);
				}
				continue;
			}
			for (const [k, inner] of Object.entries(item)) {
				walkStack.push({ item: inner, at: `${at}/${k}` });
			}
		}
	};

	for (const [name, binding] of Object.entries(build.events)) {
		const path = `/events/${name}`;
		if (!sent.has(name)) {
			error('a2ui-unused-event', path, `The event "${name}" is bound but nothing sends it.`);
		}
		if (Array.isArray(binding.steps)) {
			if (binding.steps.length < 1 || binding.steps.length > 5) {
				error('a2ui-event-step', `${path}/steps`, `Event "${name}" must have between 1 and 5 steps.`);
			}
			const definedSteps = new Set<string>();
			binding.steps.forEach((step, s) => {
				const stepPath = `${path}/steps/${s}`;
				if (!isObject(step) || typeof step.call !== 'string' || !Object.hasOwn(surface.capabilities, step.call)) {
					error('build-unknown-capability', `${stepPath}/call`, `Unknown capability "${String((step as { call?: unknown })?.call)}".`);
				} else {
					for (const problem of inputProblems(surface, step.call, step.input ?? {})) {
						error('build-invalid-value', `${stepPath}/input`, `Input for "${step.call}": ${problem}.`);
					}
				}
				if (isObject(step)) {
					checkStepRefs(step.input, `${stepPath}/input`, definedSteps, true);
					if (step.store !== undefined) {
						checkStorePointer(step.store, `${stepPath}/store`);
					}
					if (step.as !== undefined) {
						if (typeof step.as !== 'string' || !/^[a-z][a-zA-Z0-9_]{0,31}$/.test(step.as)) {
							error('a2ui-event-step', `${stepPath}/as`, `Step alias ${JSON.stringify(step.as)} must be a lowercase identifier.`);
						} else if (UNSAFE_STEP_KEYS.has(step.as)) {
							error('a2ui-event-step', `${stepPath}/as`, `Step alias "${step.as}" is a reserved prototype key.`);
						} else if (definedSteps.has(step.as)) {
							error('a2ui-event-step', `${stepPath}/as`, `Step alias "${step.as}" is used twice in event "${name}".`);
						} else {
							definedSteps.add(step.as);
						}
					}
				}
			});
		} else {
			if (typeof binding.call !== 'string' || !Object.hasOwn(surface.capabilities, binding.call)) {
				error('build-unknown-capability', `${path}/call`, `Unknown capability "${String(binding.call)}".`);
				continue;
			}
			// Scopes the spec does not request: core checks refs, which include these calls (a warning when upgrading).
			for (const problem of inputProblems(surface, binding.call, binding.input ?? {})) {
				error('build-invalid-value', `${path}/input`, `Input for "${binding.call}": ${problem}.`);
			}
			checkStepRefs(binding.input, `${path}/input`, new Set(), false);
			if (binding.store !== undefined) {
				checkStorePointer(binding.store, `${path}/store`);
			}
		}
		(binding.then ?? []).forEach((op, i) => {
			const sep = op.indexOf(':');
			const kind = sep === -1 ? op : op.slice(0, sep);
			const target = sep === -1 ? undefined : op.slice(sep + 1);
			const ok = (kind === 'reload' && target === 'page') || ((kind === 'refresh' || kind === 'remove-row') && target !== undefined && Object.hasOwn(build.data, target));
			if (!ok) {
				error('build-unknown-data', `${path}/then/${i}`, `"${op}" is not "refresh:<source>", "remove-row:<source>" or "reload:page".`);
			}
		});
	}

	// What a row writes cannot start as a literal: `initial` would name a row of some other site's data.
	if (isObject(build.ui.initial)) {
		for (const target of rowWrittenTargets(build.ui)) {
			const start = pointerIn(build.ui.initial, target);
			if (start !== undefined && start !== null && start !== '' && start !== 0 && start !== false) {
				error(
					'a2ui-initial-row-value',
					`/ui/initial${target}`,
					`"${target}" is set from a row, so it cannot start as ${JSON.stringify(start)}: that value comes from data this build was written against, not the site's. Start it empty (null).`,
				);
			}
		}
	}

	// `can` checks scopes the surface has.
	const scopes = new Set<string>();
	collectScopes(build.ui, scopes);
	for (const scope of scopes) {
		if (!Object.hasOwn(surface.scopes, scope)) {
			error('build-unknown-scope', '/ui', `Unknown scope "${scope}" in a "can" call.`);
		}
	}
	return diagnostics;
}

/** Scopes named by `can` calls anywhere in a value. */
export function collectScopes(value: unknown, into: Set<string>): Set<string> {
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const current = stack.pop();
		if (Array.isArray(current)) {
			for (let i = current.length - 1; i >= 0; i--) {
				stack.push(current[i]);
			}
		} else if (isObject(current)) {
			if (current['@call'] === 'can' && isObject(current.args) && typeof current.args.scope === 'string') {
				into.add(current.args.scope);
			}
			for (const inner of Object.values(current)) {
				stack.push(inner);
			}
		}
	}
	return into;
}

/**
 * State a host kept outside itself (in the page, in a button's value),
 * cut down to what the build's own `set` actions can write: the pointers
 * they target. Anything else in it was not put there by the build.
 */
export function localState(build: A2UIBuild, state: Record<string, unknown>): Record<string, unknown> {
	const loaded = new Set(['slot', ...Object.keys(build.data ?? {})]);
	const targets = new Set<string>();
	const stack: unknown[] = [build.ui.components];
	while (stack.length > 0) {
		const value = stack.pop();
		if (Array.isArray(value)) {
			for (let i = value.length - 1; i >= 0; i--) {
				stack.push(value[i]);
			}
		} else if (isObject(value)) {
			if (value['@call'] === 'set' && isObject(value.args) && typeof value.args.target === 'string' && !hasUnsafePointerSegment(value.args.target)) {
				targets.add(value.args.target);
			}
			for (const inner of Object.values(value)) {
				stack.push(inner);
			}
		}
	}
	for (const binding of Object.values(build.events ?? {})) {
		if (!isObject(binding)) {
			continue;
		}
		if (typeof binding.store === 'string' && binding.store.startsWith('/') && !writesLoaded(binding.store, loaded) && !hasUnsafePointerSegment(binding.store)) {
			targets.add(binding.store);
		}
		if (Array.isArray(binding.steps)) {
			for (const step of binding.steps) {
				if (isObject(step) && typeof step.store === 'string' && step.store.startsWith('/') && !writesLoaded(step.store, loaded) && !hasUnsafePointerSegment(step.store)) {
					targets.add(step.store);
				}
			}
		}
	}
	return Object.fromEntries(Object.entries(state).filter(([pointer]) => targets.has(pointer)));
}

/** Pointers a local `set` writes from a row's own field ({"@path": "id"} in a row's scope). */
function rowWrittenTargets(value: unknown, into = new Set<string>()): Set<string> {
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const current = stack.pop();
		if (Array.isArray(current)) {
			for (let i = current.length - 1; i >= 0; i--) {
				stack.push(current[i]);
			}
		} else if (isObject(current)) {
			const args = current['@call'] === 'set' && isObject(current.args) ? current.args : undefined;
			if (args && typeof args.target === 'string' && isBinding(args.value) && !args.value['@path'].startsWith('/')) {
				into.add(args.target);
			}
			for (const inner of Object.values(current)) {
				stack.push(inner);
			}
		}
	}
	return into;
}

/** The value at an absolute JSON Pointer, or undefined. */
function pointerIn(value: unknown, pointer: string): unknown {
	return pointer
		.split('/')
		.slice(1)
		.map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
		.reduce<unknown>(
			(at, key) => ((isObject(at) || Array.isArray(at)) && Object.hasOwn(at, key) ? (at as Record<string, unknown>)[key] : undefined),
			value,
		);
}

/**
 * Dragging presses a Button: every Button with a `dropTarget` is inside a
 * draggable Card and names a container that takes drops, and every
 * draggable Card has a Button to press.
 */
function dragProblems(components: A2UIComponent[]): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const byId = new Map<string, { component: A2UIComponent; i: number }>();
	const zones = new Set<string>();
	components.forEach((component, i) => {
		if (!isObject(component) || typeof component.id !== 'string') {
			return;
		}
		byId.set(component.id, { component, i });
		if (component.component !== 'Button' && typeof component.dropTarget === 'string') {
			zones.add(component.dropTarget);
		}
	});
	const error = (i: number, at: string, message: string) => diagnostics.push({ severity: 'error', code: 'a2ui-drag', path: `/ui/components/${i}${at}`, message });
	const pressed = new Set<string>();
	const seen = new Set<string>();
	// From the root, with the draggable Card each component is inside, if any.
	const stack: Array<{ id: string; card: string | undefined }> = [{ id: 'root', card: undefined }];
	while (stack.length > 0) {
		const { id, card } = stack.pop()!;
		const entry = byId.get(id);
		const visitKey = `${id}@${card ?? ''}`;
		if (!entry || seen.has(visitKey)) {
			continue;
		}
		seen.add(visitKey);
		const { component, i } = entry;
		const inside = component.component === 'Card' && component.draggable !== undefined && component.draggable !== false ? id : card;
		if (component.component === 'Button' && typeof component.dropTarget === 'string') {
			if (!card) {
				error(i, '/dropTarget', `The button "${id}" has a "dropTarget" but is not inside a Card with "draggable": nothing is dragged to press it.`);
			} else {
				pressed.add(card);
			}
			if (!zones.has(component.dropTarget)) {
				error(i, '/dropTarget', `The button "${id}" is pressed by a drop on "${component.dropTarget}", but no Column, Row or Card has that "dropTarget"${zones.size ? ` (${[...zones].join(', ')})` : ''}.`);
			}
		}
		const children = component.children;
		const refs: string[] = [];
		if (Array.isArray(children)) {
			for (const child of children) {
				refs.push(String(child));
			}
		} else if (isObject(children) && typeof children.componentId === 'string') {
			refs.push(children.componentId);
		}
		if (typeof component.child === 'string') {
			refs.push(component.child);
		}
		for (let r = refs.length - 1; r >= 0; r--) {
			stack.push({ id: refs[r]!, card: inside });
		}
	}
	for (const { component, i } of byId.values()) {
		if (component.component === 'Card' && component.draggable !== undefined && component.draggable !== false && !pressed.has(component.id)) {
			error(i, '/draggable', `The card "${component.id}" is draggable but has no Button with a "dropTarget": dropping it would do nothing.`);
		}
	}
	return diagnostics;
}
