import { useEffect, useMemo, useReducer } from 'react';
import { ComponentContext, DataContext, type ComponentApi } from '@a2ui/web_core/v1_0';
import { createGraftCatalog, PROTOCOL_VERSION, seed, tableField, truthy, withContext, writesLoaded, type A2UIBuild } from '@swissspidy/graft-a2ui/client';
import { A2UIProcessor, A2UIRenderer, implementComponents, toText, wordPressViews, type ActionMessage, type View, type ViewProps } from '@swissspidy/a2ui-wp';
import type { UiRootProps } from '@graft/renderer-react';
import type { Field } from '../cells.ts';
import { Card, Column, DragProvider, Row, useDropButton } from './drag.tsx';
import { Table as GraftTable } from './table.tsx';

/**
 * Draws an A2UI build with a2ui-wp (@wordpress/components on
 * @a2ui/web_core and @a2ui/react), for GraftRoot: it gets the build's data
 * sources as they load and `invoke` for the actions its events resolve
 * to, so data loading, the gateway, `then`, notices and reloads are the
 * runtime's own. The Graft runtime plays the A2UI server: the data model
 * is filled from the data sources, and an action event becomes the
 * capability call it is bound to.
 *
 * The surface uses the same Graft catalog as the verifier (@swissspidy/graft-a2ui):
 * the same components and functions, resolved by the same web_core, so
 * what the checks proved is what the viewer gets. `can` refines on the
 * row in scope, and `set` writes the surface's data model through A2UI's
 * own data context. Each component is a2ui-wp's view, or Graft's own for
 * what the basic catalog does not have (Table, dragging, action ids).
 */

export const surfaceId = 'graft';

const UNSAFE_POINTER_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const hasUnsafePointerSegment = (pointer: string): boolean =>
	pointer.split('/').some((seg) => seg !== '' && UNSAFE_POINTER_SEGMENTS.has(seg.replace(/~1/g, '/').replace(/~0/g, '~')));

/** Stores an event output in local UI state, blocking host-loaded keys and prototype segments. */
export function applyStore(processor: A2UIProcessor, loaded: ReadonlySet<string>, pointer: string, value: unknown): void {
	if (!pointer.startsWith('/') || writesLoaded(pointer, loaded) || hasUnsafePointerSegment(pointer)) {
		return;
	}
	processor.processMessage({ version: PROTOCOL_VERSION, updateDataModel: { surfaceId, path: pointer, value: value ?? null } });
}

interface RowAction {
	id: string;
	label: string;
	variant?: string;
	visible?: unknown;
	action: unknown;
}

const isRowAction = (value: unknown): value is RowAction => typeof value === 'object' && value !== null && 'action' in value && 'label' in value;

/** Draws again whenever the surface's data model changes: a table's cells read the model in each row's scope, past what the binder subscribed to. */
function useModelVersion(context: ComponentContext): void {
	const [, bump] = useReducer((n: number) => n + 1, 0);
	useEffect(() => {
		const subscription = context.dataContext.dataModel.subscribe('/', () => bump());
		return () => subscription.unsubscribe();
	}, [context]);
}

/**
 * The catalog's Table: Graft's own WordPress table, drawing rows, cells
 * and actions as the verifier reads them. It reads its properties as
 * written, since fields and row actions resolve in each row's scope, not
 * the table's; a row action dispatches its A2UI action (an event, or a
 * local `set`) from that row.
 */
function Table({ context }: ViewProps<unknown>) {
	useModelVersion(context);
	const raw = context.componentModel.properties as { rows?: { '@path'?: string }; fields?: Field[]; rowActions?: RowAction[]; empty?: unknown };
	const scope = context.dataContext;
	const surface = scope.surface!;
	const rowsScope = typeof raw.rows?.['@path'] === 'string' ? scope.nested(raw.rows['@path']) : undefined;
	const rows = rowsScope ? scope.dataModel.get(rowsScope.path) : undefined;
	const list = Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : undefined;
	// Field ids are JSON Pointers into the row: Graft's table reads them as bindings.
	const fields = (raw.fields ?? []).map(tableField);
	const rowScope = (row: unknown): DataContext | undefined => (list && rowsScope && list.includes(row as never) ? rowsScope.nested(String(list.indexOf(row as never))) : undefined);

	const evaluate = (value: unknown, row?: unknown): unknown => {
		const at = row === undefined ? undefined : rowScope(row);
		if (!at) {
			return value;
		}
		if (isRowAction(value)) {
			return {
				id: value.id,
				label: value.label,
				primary: value.variant === 'primary',
				visible: value.visible === undefined || truthy(at.resolveDynamicValue(value.visible)),
				onClick: { action: value.action, path: at.path },
			};
		}
		return at.resolveDynamicValue(value);
	};
	// As web_core's binder runs a Button's action: a local call runs in the row's scope; an event's context is resolved there, then dispatched.
	const invoke = async (onClick: unknown) => {
		const { action, path } = onClick as { action: Record<string, unknown>; path: string };
		const row = new ComponentContext(surface, context.componentModel.id, path);
		const resolved = await row.dataContext.resolveAction(action, { userActivation: true });
		if (!('functionCall' in action) && resolved !== undefined) {
			await row.dispatchAction(resolved as Record<string, unknown>);
		}
	};

	return (
		<GraftTable
			props={{ rows: list, fields, empty: raw.empty === undefined ? undefined : toText(scope.resolveDynamicValue(raw.empty)) }}
			raw={{ fields, actions: raw.rowActions ?? [] }}
			evaluate={evaluate}
			invoke={invoke}
		/>
	);
}

const BaseButton = wordPressViews.Button!;

/**
 * a2ui-wp's Button, marked with its action id (`actionId`, else its
 * component id) as Graft's own buttons and row actions are. With a
 * `dropTarget`, dropping its draggable Card there presses it (./drag.tsx).
 */
function Button(view: ViewProps<{ actionId?: unknown; dropTarget?: string; action?: () => Promise<void>; isValid?: boolean; variant?: string }>) {
	const { props, context } = view;
	const actionId = toText(props.actionId) || context.componentModel.id;
	useDropButton(props.dropTarget, props.action, props.isValid !== false);
	// The catalog's "secondary" is a2ui-wp's default style.
	const variant = props.variant === 'secondary' ? 'default' : props.variant;
	return (
		<span data-graft-action={actionId}>
			<BaseButton {...view} props={{ ...props, variant }} />
		</span>
	);
}

/** The catalog's `visible`, on every component: false draws nothing. */
const withVisible =
	(Inner: View): View =>
	(view: ViewProps<{ visible?: unknown }>) =>
		view.props.visible === undefined || truthy(view.props.visible) ? <Inner {...view} /> : null;

/** The view of every component of the Graft catalog, by name. */
export const views: Record<string, View> = Object.fromEntries(Object.entries({ ...wordPressViews, Button, Table, Card, Column, Row }).map(([name, view]) => [name, withVisible(view)]));

/** The Graft catalog's components as a2ui-wp draws them. */
const implement = (apis: ComponentApi[]) => implementComponents(apis, views);

/**
 * The A2UI processor for one mounted build, on the Graft catalog for this
 * viewer: its components, the slot, then `initial`; `computed` follows
 * every change of the model.
 */
export function createProcessor(build: A2UIBuild, slot: Record<string, unknown>, can: UiRootProps['can']): A2UIProcessor {
	const loaded = new Set(['slot', ...Object.keys(build.data ?? {})]);
	const catalog = createGraftCatalog({ id: build.ui.catalogId, can, now: new Date(), implement, loaded });
	const processor = new A2UIProcessor({ catalogs: [catalog] });
	processor.processMessages([
		{ version: PROTOCOL_VERSION, createSurface: { surfaceId, catalogId: build.ui.catalogId } },
		{ version: PROTOCOL_VERSION, updateComponents: { surfaceId, components: build.ui.components } },
		{ version: PROTOCOL_VERSION, updateDataModel: { surfaceId, path: '/slot', value: slot } },
	]);
	const surface = processor.getSurface(surfaceId)!;
	const root = new DataContext(surface, '/');
	// The verifier's own seeding: values copied, host-loaded keys skipped, pointer segments escaped.
	seed(root, build.ui.initial, loaded);
	if (build.ui.computed) {
		let computing = false;
		const recompute = () => {
			if (computing) {
				return;
			}
			computing = true;
			try {
				// Reuses seed so computed keys match the verifier's host-ownership and escaping rules; unchanged values are skipped.
				seed(root, build.ui.computed, loaded);
			} finally {
				computing = false;
			}
		};
		surface.dataModel.subscribe('/', recompute);
		recompute();
	}
	return processor;
}

/** Draws an A2UI build for GraftRoot (its `ui`). */
export function A2UIRoot({ build: raw, data, slot, can, invoke }: UiRootProps) {
	const build = raw as unknown as A2UIBuild;
	// The build, slot and viewer are fixed for the lifetime of a root.
	const processor = useMemo(() => createProcessor(build, slot, can), []);

	// Data sources into the model, as they load and change.
	useEffect(() => {
		for (const [name, value] of Object.entries(data)) {
			processor.processMessage({ version: PROTOCOL_VERSION, updateDataModel: { surfaceId, path: `/${name}`, value: value ?? null } });
		}
	}, [data, processor]);

	// An action event: the capability call it is bound to, run through GraftRoot's invoke.
	const onAction = async ({ action }: ActionMessage) => {
		const binding = Object.hasOwn(build.events, action.name) ? build.events[action.name] : undefined;
		if (!binding) {
			console.warn(`Graft: the action event "${action.name}" is not bound.`);
			return;
		}
		const context = (action.context ?? {}) as Record<string, unknown>;
		const loaded = new Set(['slot', ...Object.keys(build.data ?? {}), ...Object.keys(data)]);
		const onStore = (pointer: string, value: unknown) => applyStore(processor, loaded, pointer, value);
		if (Array.isArray(binding.steps) && binding.steps.length > 0) {
			await invoke(
				{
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
					row: context,
				},
				onStore,
			);
			return;
		}
		await invoke(
			{
				$action: true,
				capability: binding.call ?? '',
				input: withContext(binding.input ?? {}, context),
				...(binding.store ? { store: binding.store } : {}),
				then: binding.then ?? [],
				...(binding.notice ? { notice: binding.notice } : {}),
				// remove-row matches by id; the event's context carries it.
				row: context,
			},
			onStore,
		);
	};

	return (
		<DragProvider>
			<A2UIRenderer processor={processor} onAction={onAction} />
		</DragProvider>
	);
}

// The runtime (mount.tsx) draws A2UI builds with this.
window.graftUi = { ...window.graftUi, A2UI: A2UIRoot };
