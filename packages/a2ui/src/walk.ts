import { DataContext, DataModel, ExpressionParser, SurfaceModel, type ComponentApi } from '@a2ui/web_core/v1_0';
import type { Action, EvalContext } from '@swissspidy/graft-core';
import { createGraftCatalog, PROTOCOL_VERSION } from './catalog.ts';
import { withContext } from './events.ts';
import { modelKey, writesLoaded } from './functions.ts';
import { tableField } from './table.ts';
import type { A2UIBuild, A2UIComponent } from './types.ts';

export { modelKey, writesLoaded };

/** How a host formats a table cell: Graft's cells, given the field's value in the row's scope. */
export type CellFormatter = (field: TableField, record: unknown, evaluate: (value: unknown) => unknown) => { text: string; tone?: string };

export interface TableField {
	id: string;
	label: string;
	type?: string;
	primary?: boolean;
	value?: unknown;
	tone?: unknown;
}

export interface A2UIHost {
	/** The catalog id builds for this host name, e.g. `graft:wordpress`. */
	catalogId: string;
	/** Host components beyond the base catalog. */
	components?: ComponentApi[];
	/** Base components this host cannot draw (e.g. inputs where the host has none). */
	without?: string[];
	/** Formats table cells as the host's renderer does. Default: the value as text. */
	cell?: CellFormatter;
}

/** What the viewer entered and local actions set, by input component id or pointer, in order. */
export const INPUT_GROUP = 'surface';

const defaultCell: CellFormatter = (field, _record, evaluate) => {
	const value = evaluate(field.value);
	const tone = field.tone === undefined ? undefined : evaluate(field.tone);
	return { text: value === undefined || value === null || value === '' ? '—' : String(value), ...(typeof tone === 'string' ? { tone } : {}) };
};

/** A surface for one viewer: the catalog with their `can`, over a data model. */
export function createSurface(build: A2UIBuild, host: A2UIHost, ctx: Pick<EvalContext, 'can' | 'now'>, dataModel: DataModel, loaded: ReadonlySet<string> = new Set(['slot', ...Object.keys(build.data ?? {})])): SurfaceModel<ComponentApi> {
	const catalog = createGraftCatalog({ id: build.ui.catalogId, components: host.components ?? [], without: host.without ?? [], can: ctx.can, now: new Date(ctx.now ?? Date.now()), loaded });
	return new SurfaceModel('graft', catalog, undefined, undefined, false, dataModel, undefined, undefined, PROTOCOL_VERSION);
}

const MAX_VISITS = 5_000;

const expressionParser = new ExpressionParser();

function recordComputedDep(pointer: string, keys: ReadonlySet<string>, out: Set<string>): void {
	if (!pointer.startsWith('/')) {
		return;
	}
	const dep = modelKey(pointer);
	if (dep && keys.has(dep)) {
		out.add(dep);
	}
}

function collectTemplateDeps(template: string, keys: ReadonlySet<string>, out: Set<string>): void {
	if (!template.includes('${')) {
		return;
	}
	const walkExpr = (node: unknown): void => {
		if (Array.isArray(node)) {
			node.forEach(walkExpr);
		} else if (node && typeof node === 'object') {
			const record = node as Record<string, unknown>;
			if (typeof record.path === 'string') {
				recordComputedDep(record.path, keys, out);
			}
			if (
				record.call === 'formatString' &&
				record.args &&
				typeof record.args === 'object' &&
				!Array.isArray(record.args) &&
				typeof (record.args as Record<string, unknown>).value === 'string'
			) {
				collectTemplateDeps((record.args as Record<string, unknown>).value as string, keys, out);
			}
			Object.values(record).forEach(walkExpr);
		}
	};
	try {
		walkExpr(expressionParser.parse(template));
	} catch {
		// Linear single-pass fallback so many unmatched "${" openings cannot rescan the remaining suffix.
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
			for (const match of block.matchAll(/(?:^|[^\w/])\/+([^/}\s,)'"]+)/g)) {
				const dep = match[1]!.replace(/~1/g, '/').replace(/~0/g, '~');
				if (dep && keys.has(dep)) {
					out.add(dep);
				}
			}
			from = close + 1;
		}
	}
}

function collectComputedDeps(value: unknown, keys: ReadonlySet<string>, out: Set<string>, inTemplate = false): void {
	if (typeof value === 'string') {
		if (inTemplate) {
			collectTemplateDeps(value, keys, out);
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			collectComputedDeps(item, keys, out, inTemplate);
		}
		return;
	}
	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>;
		if (typeof record['@path'] === 'string') {
			recordComputedDep(record['@path'], keys, out);
		}
		const isFormatString =
			record['@call'] === 'formatString' &&
			record.args &&
			typeof record.args === 'object' &&
			!Array.isArray(record.args);
		if (isFormatString) {
			collectComputedDeps((record.args as Record<string, unknown>).value, keys, out, true);
		}
		for (const [k, inner] of Object.entries(record)) {
			if (isFormatString && k === 'args') {
				for (const [argKey, argVal] of Object.entries(inner as Record<string, unknown>)) {
					if (argKey !== 'value') {
						collectComputedDeps(argVal, keys, out, false);
					}
				}
				continue;
			}
			collectComputedDeps(inner, keys, out, inTemplate);
		}
	}
}

function orderSeedEntries(values: Record<string, unknown>, loaded: ReadonlySet<string>): Array<[string, unknown]> {
	const entries = Object.entries(values).filter(([key]) => key !== '' && !loaded.has(key));
	if (entries.length <= 1) {
		return entries;
	}
	const keys = new Set(entries.map(([key]) => key));
	const declOrder = new Map<string, number>();
	const byKey = new Map<string, unknown>();
	entries.forEach(([key, value], index) => {
		declOrder.set(key, index);
		byKey.set(key, value);
	});

	const depsOf = (key: string): string[] => {
		const deps = new Set<string>();
		collectComputedDeps(byKey.get(key), keys, deps);
		deps.delete(key);
		return [...deps];
	};

	let nextIndex = 0;
	const indexMap = new Map<string, number>();
	const lowlink = new Map<string, number>();
	const onStack = new Set<string>();
	const tarjanStack: string[] = [];
	const ordered: Array<[string, unknown]> = [];

	interface Frame {
		key: string;
		deps: string[];
		depIdx: number;
	}

	for (const [startKey] of entries) {
		if (indexMap.has(startKey)) {
			continue;
		}
		const callStack: Frame[] = [];
		const enter = (key: string) => {
			const idx = nextIndex++;
			indexMap.set(key, idx);
			lowlink.set(key, idx);
			tarjanStack.push(key);
			onStack.add(key);
			callStack.push({ key, deps: depsOf(key), depIdx: 0 });
		};

		enter(startKey);
		while (callStack.length > 0) {
			const frame = callStack[callStack.length - 1]!;
			if (frame.depIdx < frame.deps.length) {
				const dep = frame.deps[frame.depIdx++]!;
				if (!indexMap.has(dep)) {
					enter(dep);
				} else if (onStack.has(dep)) {
					lowlink.set(frame.key, Math.min(lowlink.get(frame.key)!, indexMap.get(dep)!));
				}
			} else {
				callStack.pop();
				if (callStack.length > 0) {
					const parent = callStack[callStack.length - 1]!;
					lowlink.set(parent.key, Math.min(lowlink.get(parent.key)!, lowlink.get(frame.key)!));
				}
				if (lowlink.get(frame.key) === indexMap.get(frame.key)) {
					const component: string[] = [];
					while (true) {
						const member = tarjanStack.pop()!;
						onStack.delete(member);
						component.push(member);
						if (member === frame.key) {
							break;
						}
					}
					if (component.length > 1) {
						component.sort((a, b) => declOrder.get(a)! - declOrder.get(b)!);
					}
					for (const member of component) {
						ordered.push([member, byKey.get(member)]);
					}
				}
			}
		}
	}
	return ordered;
}

/**
 * Sets `initial` (once) or `computed` (on every change) in the model, ordered
 * by dependencies (so builds survive storage engines like chrome.storage.local
 * that sort object keys alphabetically). Values are copied: a literal object would
 * otherwise be the build's own, and what the viewer enters would write into it.
 * Unchanged values are skipped so live subscribers are not notified again.
 */
export function seed(root: DataContext, values: Record<string, unknown> | undefined, loaded: ReadonlySet<string> = new Set(['slot'])): void {
	if (!values || typeof values !== 'object' || Array.isArray(values)) {
		return;
	}
	for (const [key, value] of orderSeedEntries(values, loaded)) {
		const pointer = `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
		const next = root.resolveDynamicValue(value) ?? null;
		if (JSON.stringify(next) !== JSON.stringify(root.dataModel.get(pointer))) {
			root.dataModel.set(pointer, structuredClone(next));
		}
	}
}

/** A button as drawn: what it does, and whether the viewer can use it now. */
export interface DrawnButton {
	/** Its action id (`actionId`, else the component id). */
	id: string;
	label: string;
	available: boolean;
	variant?: string;
	/** An event's capability call, resolved for this button. */
	action?: Action;
	/** A local action: the pointer `set` writes, and the value. */
	set?: { target: string; value: unknown };
	/** The table row or template item it belongs to. */
	row?: unknown;
	/** Dropping its Card on the container with this `dropTarget` presses it. */
	dropTarget?: string;
}

/**
 * A table, or a template of Cards read as one: each Card a row, its first
 * text the label, its Texts the cells (by component id), its Buttons the
 * row's actions.
 */
export interface DrawnTable {
	columns: string[];
	rows: Array<{ label: string; record: unknown; cells: Record<string, { text: string; tone?: string }>; actions: DrawnButton[] }>;
	empty: string;
	/** Fields as written, for hosts that format columns themselves. */
	fields: TableField[];
	/** The `dropTarget` of the container it is drawn in, if any. */
	zone?: string;
}

/** What a host does with the surface as it is walked: a snapshot, Block Kit, … */
export interface A2UIDrawer {
	/** `id` is the Text's component id, when it is one. */
	text(text: string, variant: string | undefined, id?: string): void;
	button(button: DrawnButton): void;
	input(input: { id: string; component: string; label: string; value: unknown }): void;
	table(table: DrawnTable): void;
	/** A container: its children are drawn inside `draw`. */
	group(kind: 'Column' | 'Row' | 'Card', draw: () => void): void;
	problem(text: string): void;
}

/**
 * Walks an A2UI surface for one viewer: the data model from the data
 * sources, the slot, `initial`, what was entered and set, then `computed`;
 * every visible component resolved in its scope with the Graft catalog,
 * and handed to the drawer.
 */
export function walkA2UI(build: A2UIBuild, ctx: EvalContext, entered: Record<string, Record<string, unknown>>, host: A2UIHost, out: A2UIDrawer): void {
	// Cards a template draws are collected into rows by a drawer of their own (see cardRows).
	let drawer = out;
	// The `dropTarget` of the innermost container being drawn.
	let zone: string | undefined;
	if (build.ui.catalogId !== host.catalogId) {
		drawer.problem(`The surface uses the catalog "${build.ui.catalogId}"; this host draws "${host.catalogId}".`);
		return;
	}
	const components = new Map(
		(Array.isArray(build.ui.components) ? build.ui.components : [])
			.filter((component): component is A2UIComponent => Boolean(component) && typeof component === 'object' && !Array.isArray(component) && typeof component.id === 'string')
			.map((component) => [component.id, component]),
	);
	const cellOf = host.cell ?? defaultCell;
	// Every source the build declares, loaded or not: one whose call failed is still the host's to fill.
	const loaded = new Set(['slot', ...Object.keys(build.data ?? {}), ...Object.keys(ctx.data)]);
	// A copy: inputs and local actions write into the model, never into the data sources' results.
	const dataModel = new DataModel(structuredClone({ ...ctx.data, slot: ctx.slot ?? null }));
	const surface = createSurface(build, host, ctx, dataModel, loaded);
	surface.onError.subscribe((error) => drawer.problem(error.message));
	const root = new DataContext(surface, '/');
	const safely = (what: string, run: () => void) => {
		try {
			run();
		} catch (error) {
			drawer.problem(`${what}: ${(error as Error).message}`);
		}
	};

	safely('"initial"', () => seed(root, build.ui.initial, loaded));
	// What was entered may come from whoever is looking (a host keeps it in the page), so it
	// never replaces what the host loaded: the data sources' results and the slot.
	for (const [id, value] of Object.entries(entered[INPUT_GROUP] ?? {})) {
		const pointer = id.startsWith('/') ? id : pathOf(components.get(id)?.value);
		if (pointer?.startsWith('/') && writesLoaded(pointer, loaded)) {
			drawer.problem(`"${pointer}" is loaded by the host, so nothing entered or set can write to it.`);
		} else if (pointer?.startsWith('/')) {
			safely(`Setting "${pointer}"`, () => dataModel.set(pointer, structuredClone(value ?? null)));
		} else {
			drawer.problem(`The input "${id}" has no absolute "value" binding to write to.`);
		}
	}
	safely('"computed"', () => seed(root, build.ui.computed, loaded));

	const event = (action: { event?: { name?: string; context?: Record<string, unknown> } } | undefined, at: DataContext, row: unknown): Action | undefined => {
		const name = action?.event?.name;
		const binding = name && Object.hasOwn(build.events, name) ? build.events[name] : undefined;
		if (!name || !binding) {
			drawer.problem(name ? `The action event "${name}" is not bound to a capability.` : 'An action has no event.');
			return undefined;
		}
		const context = Object.fromEntries(Object.entries(action!.event!.context ?? {}).map(([key, value]) => [key, at.resolveDynamicValue(value) ?? null]));
		if (Array.isArray(binding.steps) && binding.steps.length > 0) {
			return {
				$action: true,
				capability: binding.steps[0]!.call,
				input: {},
				steps: binding.steps.map((step) => ({
					...(step.as ? { as: step.as } : {}),
					capability: step.call,
					input: step.input ?? {},
					...(step.store ? { store: step.store } : {}),
				})),
				context,
				then: binding.then ?? [],
				...(binding.notice ? { notice: binding.notice } : {}),
				row: row ?? context,
			};
		}
		return {
			$action: true,
			capability: binding.call ?? '',
			input: withContext(binding.input ?? {}, context),
			...(binding.store ? { store: binding.store } : {}),
			then: binding.then ?? [],
			...(binding.notice ? { notice: binding.notice } : {}),
			row: row ?? context,
		};
	};

	/** A button or row action: a local `set`, or an event's capability call. */
	const press = (source: string, action: unknown, at: DataContext, row: unknown, base: Omit<DrawnButton, 'available'>, usable: boolean): DrawnButton => {
		const local = (action as { functionCall?: { '@call': string; args?: Record<string, unknown> } } | undefined)?.functionCall;
		if (local) {
			const target = local['@call'] === 'set' && typeof local.args?.target === 'string' && local.args.target.startsWith('/') ? local.args.target : undefined;
			if (!target) {
				drawer.problem(`The action of "${source}" must be an event or {"functionCall": {"@call": "set", "args": {"target": "/<pointer>", "value": ...}}}.`);
			}
			return { ...base, available: usable && target !== undefined, ...(target ? { set: { target, value: at.resolveDynamicValue(local.args!.value) ?? null } } : {}) };
		}
		const resolved = event(action as never, at, row);
		return { ...base, available: usable && resolved !== undefined, ...(resolved ? { action: resolved } : {}) };
	};

	const label = (id: unknown, at: DataContext): string => {
		const child = typeof id === 'string' ? components.get(id) : undefined;
		return child?.component === 'Text' ? text(at.resolveDynamicValue(child.text)) : '';
	};

	const seen = new Set<string>();
	const seenHidden = new Set<string>();
	let visits = 0;
	let budgetReported = false;
	const visit = (id: string, at: DataContext, row: unknown, hidden = false): void => {
		if (++visits > MAX_VISITS) {
			if (!budgetReported) {
				budgetReported = true;
				drawer.problem(`The surface exceeded ${MAX_VISITS} rendered components.`);
			}
			return;
		}
		const component = components.get(id);
		if (!component) {
			drawer.problem(`The surface has no component "${id}".`);
			return;
		}
		const key = `${id}@${at.path}`;
		const isHidden = hidden || (component.visible !== undefined && !truthy(at.resolveDynamicValue(component.visible)));
		if (isHidden) {
			if (seenHidden.has(key)) {
				return;
			}
			seenHidden.add(key);
			visitHidden(component, at, row);
			return;
		}
		if (seen.has(key)) {
			drawer.problem(`The component "${id}" is drawn twice in the same place (a cycle?).`);
			return;
		}
		seen.add(key);
		draw(component, at, row);
	};

	/**
	 * A hidden subtree emits no visible UI, but any Button or Table rowAction inside
	 * it is still emitted as unavailable so a `direct: true` refusal check can name it.
	 */
	const visitHidden = (component: A2UIComponent, at: DataContext, row: unknown): void => {
		switch (component.component) {
			case 'Button':
				drawer.button(buttonOf(component, at, row, false));
				return;
			case 'Table': {
				const scope = at.nested(pathOf(component.rows) ?? '');
				const rows = dataModel.get(scope.path);
				const records = Array.isArray(rows) ? (rows as unknown[]) : [];
				const rowActions = (component.rowActions as Array<{ id: string; label: string; variant?: string; visible?: unknown; action: never }> | undefined) ?? [];
				records.forEach((record, i) => {
					const rowScope = scope.nested(String(i));
					for (const rowAction of rowActions) {
						const base = { id: rowAction.id, label: rowAction.label, ...(rowAction.variant ? { variant: rowAction.variant } : {}), row: record };
						drawer.button(press(`${component.id}/${rowAction.id}`, rowAction.action, rowScope, record, base, false));
					}
				});
				return;
			}
			case 'Column':
			case 'Row':
			case 'List':
				children(component.children, at, row, true);
				return;
			case 'Card':
				if (component.child !== undefined) {
					children([component.child], at, row, true);
				}
				return;
			case 'Tabs':
				if (Array.isArray(component.tabItems)) {
					for (const item of component.tabItems as Array<{ child?: unknown }>) {
						if (typeof item?.child === 'string') {
							visit(item.child, at, row, true);
						}
					}
				}
				return;
			case 'Modal':
				for (const key of ['entryPointChild', 'contentChild', 'trigger', 'content', 'child']) {
					if (typeof component[key] === 'string') {
						visit(component[key], at, row, true);
					}
				}
				return;
		}
	};

	const children = (list: unknown, at: DataContext, row: unknown, hidden = false) => {
		if (Array.isArray(list)) {
			list.forEach((id) => visit(String(id), at, row, hidden));
		} else if (list && typeof list === 'object') {
			// A template: one child per item of the list at `path`.
			const { componentId, path } = list as { componentId: string; path: string };
			const scope = at.nested(path);
			const items = dataModel.get(scope.path);
			const entries = Array.isArray(items) ? items : [];
			if (!hidden && components.get(componentId)?.component === 'Card') {
				drawer.table(cardRows(componentId, entries.map((item, i) => ({ item, at: scope.nested(String(i)) }))));
			} else {
				entries.forEach((item, i) => visit(componentId, scope.nested(String(i)), item, hidden));
			}
		}
	};

	/** A template of Cards as rows: what each Card shows and offers, drawn by a collecting drawer. */
	const cardRows = (componentId: string, items: Array<{ item: unknown; at: DataContext }>): DrawnTable => {
		const rows: DrawnTable['rows'] = [];
		const outer = drawer;
		for (const { item, at } of items) {
			const texts: string[] = [];
			const cells: Record<string, { text: string }> = Object.create(null);
			const actions: DrawnButton[] = [];
			let drawn = false;
			drawer = {
				...outer,
				text: (value, variant, id) => {
					if (variant !== 'divider') {
						texts.push(value);
						if (id) {
							cells[id] = { text: value };
						}
					}
				},
				button: (button) => actions.push(button),
				group: (kind, draw) => {
					drawn = true;
					draw();
				},
			};
			try {
				visit(componentId, at, item);
			} finally {
				drawer = outer;
			}
			if (drawn) {
				rows.push({ label: texts.find((value) => value.trim() !== '') ?? '', record: item, cells, actions });
			} else {
				for (const button of actions) {
					outer.button(button);
				}
			}
		}
		// Its Texts as the fields, for hosts that draw any list as a table.
		const fields = [...new Set(rows.flatMap((row) => Object.keys(row.cells)))].map((id) => ({ id, label: id }));
		return { columns: [], fields, empty: '', rows, ...(zone !== undefined ? { zone } : {}) };
	};

	/** Draws a container, as the zone a dragged Card can be dropped on when it has a `dropTarget`. */
	const container = (component: A2UIComponent, kind: 'Column' | 'Row' | 'Card', draw: () => void) => {
		const outerZone = zone;
		if (typeof component.dropTarget === 'string') {
			zone = component.dropTarget;
		}
		try {
			drawer.group(kind, draw);
		} finally {
			zone = outerZone;
		}
	};

	/** A Button as drawn: usable when it is shown and its checks pass. */
	const buttonOf = (component: A2UIComponent, at: DataContext, row: unknown, shown: boolean): DrawnButton => {
		const checks = (component['@checks'] as Array<{ condition: unknown }> | undefined) ?? [];
		const passes = shown && checks.every((check) => truthy(at.resolveDynamicValue(check.condition)));
		const base = {
			id: component.actionId === undefined ? component.id : text(at.resolveDynamicValue(component.actionId)),
			label: label(component.child, at),
			...(typeof component.variant === 'string' ? { variant: component.variant } : {}),
			...(row !== undefined ? { row } : {}),
			...(typeof component.dropTarget === 'string' ? { dropTarget: component.dropTarget } : {}),
		};
		return press(component.id, component.action, at, row, base, passes);
	};

	const draw = (component: A2UIComponent, at: DataContext, row: unknown): void => {
		const id = component.id;
		switch (component.component) {
			case 'Column':
			case 'Row':
				container(component, component.component, () => children(component.children, at, row));
				return;
			case 'Card':
				container(component, 'Card', () => children([component.child], at, row));
				return;
			case 'Divider':
				drawer.text('', 'divider');
				return;
			case 'Text': {
				// A heading is Markdown ("## Title"): drawn as its text, with the level as the variant ("h2").
				const value = text(at.resolveDynamicValue(component.text));
				const heading = headingOf(value);
				drawer.text(heading ? heading.text : value, heading ? `h${heading.level}` : typeof component.variant === 'string' ? component.variant : undefined, id);
				return;
			}
			case 'Button':
				drawer.button(buttonOf(component, at, row, true));
				return;
			case 'TextField':
			case 'CheckBox': {
				const fallback = component.component === 'CheckBox' ? false : '';
				drawer.input({ id, component: component.component, label: text(at.resolveDynamicValue(component.label)), value: at.resolveDynamicValue(component.value) ?? fallback });
				return;
			}
			case 'Table': {
				const scope = at.nested(pathOf(component.rows) ?? '');
				const rows = dataModel.get(scope.path);
				const records = Array.isArray(rows) ? (rows as unknown[]) : [];
				const fields = ((component.fields as TableField[] | undefined) ?? []).map(tableField);
				const primary = fields.find((field) => field.primary) ?? fields[0];
				const rowActions = (component.rowActions as Array<{ id: string; label: string; variant?: string; visible?: unknown; action: never }> | undefined) ?? [];
				drawer.table({
					...(zone !== undefined ? { zone } : {}),
					columns: fields.map((field) => field.label),
					fields,
					empty: component.empty === undefined ? 'No items.' : text(at.resolveDynamicValue(component.empty)),
					rows: records.map((record, i) => {
						const rowScope = scope.nested(String(i));
						return {
							label: primary ? text(rowScope.resolveDynamicValue(primary.value)) : '',
							record,
							cells: Object.fromEntries(fields.map((field) => [field.label, cellOf(field, record, (value) => rowScope.resolveDynamicValue(value))])),
							actions: rowActions.map((rowAction): DrawnButton => {
								const visible = rowAction.visible === undefined || truthy(rowScope.resolveDynamicValue(rowAction.visible));
								const base = { id: rowAction.id, label: rowAction.label, ...(rowAction.variant ? { variant: rowAction.variant } : {}), row: record };
								return press(`${id}/${rowAction.id}`, rowAction.action, rowScope, record, base, visible);
							}),
						};
					}),
				});
				return;
			}
			default:
				drawer.problem(`"${component.component}" is not in the ${build.ui.catalogId} catalog.`);
		}
	};

	if (!components.has('root')) {
		drawer.problem('The surface has no "root" component.');
	} else {
		safely('Drawing the surface', () => visit('root', root, undefined));
	}
	surface.dispose();
}

/** The pointer of a binding (`{"@path": ...}`), if it is one. */
export function pathOf(value: unknown): string | undefined {
	const pointer = value && typeof value === 'object' ? (value as Record<string, unknown>)['@path'] : undefined;
	return typeof pointer === 'string' ? pointer : undefined;
}

/**
 * A boolean as A2UI v1.0 reads one: a check function's validation result
 * (`{"valid": false, ...}`) counts as its `valid`.
 */
export function truthy(value: unknown): boolean {
	if (value && typeof value === 'object' && !Array.isArray(value) && typeof (value as { valid?: unknown }).valid === 'boolean') {
		return (value as { valid: boolean }).valid;
	}
	return Boolean(value);
}

const isBlank = (char: string | undefined) => char === ' ' || char === '\t';

/** `value` without the spaces and tabs it ends with. */
function trimBlankEnd(value: string): string {
	let end = value.length;
	while (end > 0 && isBlank(value[end - 1])) end--;
	return value.slice(0, end);
}

/**
 * A Text that is one Markdown heading ("## Title", "## Title ##"): its level
 * and text. Read in one pass, not with a regular expression, as every Text
 * drawn goes through it and its text can come from data.
 */
export function headingOf(value: string): { level: number; text: string } | undefined {
	if (/[\n\r\u2028\u2029]/.test(value)) {
		return undefined;
	}
	let at = 0;
	while (at < 3 && value[at] === ' ') at++;
	let level = 0;
	while (value[at + level] === '#') level++;
	if (level < 1 || level > 6 || !isBlank(value[at + level])) {
		return undefined;
	}
	let start = at + level;
	while (isBlank(value[start])) start++;
	let text = trimBlankEnd(value.slice(start));
	// A closing run of "#", after a space or tab, is not part of the text.
	let end = text.length;
	while (end > 0 && text[end - 1] === '#') end--;
	if (end < text.length && isBlank(text[end - 1])) {
		text = trimBlankEnd(text.slice(0, end));
	}
	return { level, text };
}

function text(value: unknown): string {
	return value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
}
