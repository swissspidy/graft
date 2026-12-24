import { hasPermission } from '../host/permissions.ts';
import { compileSchema, evaluate, extractRefs, validateSpec, type Build, type Surface } from '@swissspidy/graft-core';
import { findAction, readValue, withState, type Block, type Rendered } from '../host/blocks.ts';
import { emdashA2UIFormat, nextA2UIState, renderA2UI } from '../host/a2ui.ts';
import { createCan } from '../host/can.ts';
import { roleName } from '../host/surface.ts';
import { HostError, runCapability, usableScopes, type Viewer } from './host.ts';
import { activeVersion, archivableVersion, pendingVersion, recordAuditRefusal, StoreError, type SpecRecord, type Store, type Version } from './store.ts';
import { describeVersion } from './describe.ts';
import { authoringAction, authoringBlocks, type Authoring, type AuthoringResult } from './author-ui.ts';
import type { PluginContext } from 'emdash';

/**
 * Serves active customizations as Block Kit: the admin page, the dashboard
 * widget and the entry editor panel. Everything is rendered on the server
 * for the viewer; a button click comes back as an action id and a row id,
 * and the action is found again in a fresh render, so the browser never
 * names a capability or its input. Each call then passes the gateway: the
 * build must use the capability, the grant must cover its scopes, the
 * input must match its schema, and the viewer's role must allow it.
 * What a surface's local actions set travels in the buttons' values
 * (blocks.ts).
 */

export interface Response {
	blocks: Block[];
	toast?: { message: string; type: 'success' | 'error' | 'info' };
}

export interface Served {
	record: SpecRecord;
	version: Version;
	build: Build;
	audience: string[];
	title: string;
}

export type Call = (capability: string, input: unknown) => Promise<unknown>;

/**
 * Active customizations whose build targets the current surface, in the
 * version of its UI format this Graft draws (ADR 0019).
 */
export async function servable(store: Store, surface: Surface): Promise<Served[]> {
	const served: Served[] = [];
	for (const record of await store.list()) {
		const version = activeVersion(record);
		if (!version?.build || version.build.surface.hash !== surface.hash || !emdashA2UIFormat.handles(version.build) || emdashA2UIFormat.outdated?.(version.build)) {
			continue;
		}
		const manifest = validateSpec(version.source).spec?.manifest;
		const mount = version.build.mount as { title?: string };
		served.push({ record, version, build: version.build, audience: manifest?.audience ?? [], title: mount.title ?? record.title });
	}
	return served;
}

export function inAudience(served: Served, viewer: Viewer): boolean {
	const role = roleName(viewer.role);
	return served.audience.length === 0 || (role !== undefined && served.audience.includes(role));
}

/** The gateway for one customization and viewer. */
export function gateway(ctx: PluginContext, viewer: Viewer, served: Served, surface: Surface): Call {
	const used = new Set(extractRefs(served.build, surface, emdashA2UIFormat).capabilities);
	const refuse = async (capability: string, error: HostError): Promise<never> => {
		try {
			if (ctx.kv) {
				await recordAuditRefusal(ctx.kv, {
					user: viewer.id,
					role: viewer.role,
					spec: served.record.id,
					capability,
					code: error.code,
				});
			}
		} catch {
			// Audit logging failures must never mask or replace the refusal itself.
		}
		throw error;
	};
	return async (capability, input) => {
		const declared = Object.hasOwn(surface.capabilities, capability) ? surface.capabilities[capability] : undefined;
		if (!declared || !used.has(capability)) {
			return refuse(capability, new HostError('graft_capability_not_in_build', `This customization does not use "${capability}".`));
		}
		if (!declared.scopes.every((scope) => served.record.grant.includes(scope))) {
			return refuse(capability, new HostError('graft_not_granted', `"${capability}" needs a permission that was not approved.`));
		}
		const validate = compileSchema(declared.input as object);
		const value = input ?? {};
		if (!validate(value)) {
			return refuse(capability, new HostError('graft_invalid_input', `Invalid input for "${capability}".`));
		}
		try {
			return await runCapability(ctx, viewer, capability, value as Record<string, unknown>);
		} catch (error) {
			if (error instanceof HostError) {
				return refuse(capability, error);
			}
			throw error;
		}
	};
}

interface Instance {
	served: Served;
	slot: Record<string, unknown>;
}

/** The state of each customization's surface (by spec id): what its local actions set. */
export type States = Record<string, Record<string, unknown>>;

type InstanceRender = Rendered & { call: Call };

/** Renders one customization in one place; data that fails to load and parts that fail to draw are reported inline. */
async function renderInstance(ctx: PluginContext, viewer: Viewer, instance: Instance, surface: Surface, state: Record<string, unknown> = {}): Promise<InstanceRender> {
	const { served, slot } = instance;
	const call = gateway(ctx, viewer, served, surface);
	const usable = usableScopes(viewer, served.record.grant);
	const can = createCan(usable);
	const now = Date.now();
	const data: Record<string, unknown> = {};
	const errors: string[] = [];
	for (const [name, source] of Object.entries(served.build.data)) {
		try {
			data[name] = await call(source.call, evaluate(source.input, { data: {}, slot, can, now }) ?? null);
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
	}
	const rendered = withState(renderA2UI(served.build, { data, slot, can, now }, served.record.id, state), served.record.id);
	if (errors.length > 0) {
		rendered.blocks.unshift({ type: 'banner', variant: 'error', title: 'Some data could not be loaded', description: errors.join(' ') });
	}
	if (rendered.problems.length > 0) {
		rendered.blocks.unshift({ type: 'banner', variant: 'error', title: 'Some of this could not be drawn', description: rendered.problems.join(' ') });
	}
	return { ...rendered, call };
}

async function renderAll(ctx: PluginContext, viewer: Viewer, instances: Instance[], surface: Surface, titled: boolean, states: States = {}) {
	const blocks: Block[] = [];
	const renders = [];
	for (const instance of instances) {
		const instanceState = Object.hasOwn(states, instance.served.record.id) ? states[instance.served.record.id] : undefined;
		const rendered = await renderInstance(ctx, viewer, instance, surface, instanceState);
		renders.push({ instance, rendered });
		if (titled) {
			if (blocks.length > 0) {
				blocks.push({ type: 'divider' });
			}
			blocks.push({ type: 'header', text: instance.served.title });
		}
		blocks.push(...rendered.blocks);
	}
	return { blocks, renders };
}

/**
 * Handles a click: finds the button in a fresh render (with the state it
 * carried) and either runs its action through the gateway, or, for a local
 * action, computes the next state. Returns the notice and the states to
 * render with. Every `then` re-renders
 * from fresh data (the server keeps no view state).
 */
async function act(
	ctx: PluginContext,
	viewer: Viewer,
	instances: Instance[],
	surface: Surface,
	actionId: string,
	sent: unknown,
): Promise<{ toast?: Response['toast']; states: States }> {
	const specId = actionId.split(':')[0]!;
	const { value, state } = readValue(sent);
	const kept = { [specId]: state };
	for (const instance of instances.filter((i) => i.served.record.id === specId)) {
		const rendered = await renderInstance(ctx, viewer, instance, surface, state);
		const found = findAction(rendered, actionId, value);
		if (found?.event) {
			// A local action: the next state, nothing called.
			return { states: { [specId]: nextA2UIState(state, found.event) } };
		}
		if (!found?.action) {
			continue;
		}
		try {
			await rendered.call(found.action.capability, found.action.input);
		} catch (error) {
			return { toast: { message: error instanceof Error ? error.message : String(error), type: 'error' }, states: kept };
		}
		return { toast: { message: found.action.notice ?? 'Done.', type: 'success' }, states: kept };
	}
	return { toast: { message: 'That action is no longer available.', type: 'error' }, states: kept };
}

export interface Interaction {
	type: string;
	page?: string;
	action_id?: string;
	value?: unknown;
	values?: Record<string, unknown>;
}

const isAdmin = (viewer: Viewer) => hasPermission(viewer, 'plugins:manage');

/** The Manage tab, for administrators: writing new customizations, and every customization with its state. */
async function manage(store: Store, surface: Surface, authoring: Authoring | undefined, result: AuthoringResult | undefined): Promise<Block[]> {
	const blocks: Block[] = authoring ? await authoringBlocks(authoring, result) : [];
	const records = await store.list();
	if (blocks.length > 0) {
		blocks.push({ type: 'divider' }, { type: 'header', text: 'Customizations' });
	}
	if (records.length === 0) {
		blocks.push({ type: 'empty', title: 'No customizations yet', description: authoring ? 'Write one above, or install one with graft site install.' : 'Install one with graft site install.' });
		return blocks;
	}
	for (const [i, record] of records.entries()) {
		if (i > 0) {
			blocks.push({ type: 'divider' });
		}
		blocks.push(...describeVersion(record, surface));
		const pending = pendingVersion(record);
		const archivable = archivableVersion(record);
		const elements: Block[] = [];
		if (pending) {
			elements.push(
				{ type: 'button', action_id: 'graft:approve', value: `${record.id}:${pending.n}`, label: `Approve version ${pending.n}`, style: 'primary' },
				{ type: 'button', action_id: 'graft:decline', value: `${record.id}:${pending.n}`, label: `Decline version ${pending.n}` },
			);
		}
		if (archivable) {
			elements.push({ type: 'button', action_id: 'graft:archive', value: `${record.id}:${archivable.n}`, label: `Archive version ${archivable.n}`, style: 'danger' });
		}
		if (elements.length > 0) {
			blocks.push({ type: 'actions', elements });
		}
	}
	return blocks;
}

function parseManageTarget(sent: unknown): { id: string; version: number } {
	if (typeof sent === 'string') {
		const sep = sent.lastIndexOf(':');
		if (sep > 0) {
			const id = sent.slice(0, sep);
			const raw = sent.slice(sep + 1);
			if (/^[1-9]\d*$/.test(raw)) {
				const version = Number(raw);
				if (Number.isSafeInteger(version)) {
					return { id, version };
				}
			}
		}
	}
	throw new StoreError('That action is missing a version number. Reload the page and try again.');
}

export interface ServeOptions {
	ctx: PluginContext;
	viewer: Viewer;
	store: Store;
	surface: Surface;
	/** Writing customizations in the admin; absent where it is not offered. */
	authoring?: Authoring;
}

/** The admin route: plugin pages and the dashboard widget. */
export async function serveAdmin({ ctx, viewer, store, surface, authoring }: ServeOptions, interaction: Interaction, where: 'admin-page' | 'dashboard-widget'): Promise<Response> {
	const served = await servable(store, surface);
	let toast: Response['toast'];
	let states: States = {};

	if (where === 'dashboard-widget') {
		const instances = served.filter((s) => s.build.mount.slot === 'dashboard.widget' && inAudience(s, viewer)).map((s) => ({ served: s, slot: {} }));
		if (interaction.type === 'block_action' && interaction.action_id) {
			({ toast, states } = await act(ctx, viewer, instances, surface, interaction.action_id, interaction.value));
		}
		const { blocks } = await renderAll(ctx, viewer, instances, surface, true, states);
		return withToast({ blocks: blocks.length > 0 ? blocks : [{ type: 'context', text: 'No customizations here yet.' }] }, toast);
	}

	// The Customizations page: a tab per admin page customization, and
	// for administrators a Manage tab. EmDash only serves declared plugin
	// pages, so customizations cannot have pages of their own.
	const pageInstances = (list: Served[]) => list.filter((s) => s.build.mount.slot === 'admin.page' && inAudience(s, viewer)).map((s) => ({ served: s, slot: {} }));
	let instances = pageInstances(served);
	let open = 0;
	const authored = authoring && isAdmin(viewer) ? await authoringAction(authoring, { store, surface }, interaction) : undefined;
	if (authored) {
		toast = authored.toast;
		open = instances.length; // the Manage tab
	} else if (
		interaction.type === 'block_action' &&
		(interaction.action_id === 'graft:approve' || interaction.action_id === 'graft:decline' || interaction.action_id === 'graft:archive')
	) {
		const action = interaction.action_id.slice('graft:'.length) as 'approve' | 'decline' | 'archive';
		if (!isAdmin(viewer)) {
			const messages = {
				approve: 'Only administrators approve customizations.',
				decline: 'Only administrators decline customizations.',
				archive: 'Only administrators archive customizations.',
			};
			toast = { message: messages[action], type: 'error' };
		} else {
			try {
				const { id, version } = parseManageTarget(interaction.value);
				if (action === 'approve') {
					await store.approve(id, version);
					toast = { message: 'Approved.', type: 'success' };
				} else if (action === 'decline') {
					await store.decline(id, version);
					toast = { message: 'Declined.', type: 'success' };
				} else {
					await store.archive(id, version);
					toast = { message: 'Archived.', type: 'success' };
				}
			} catch (error) {
				toast = { message: error instanceof Error ? error.message : String(error), type: 'error' };
			}
		}
		instances = pageInstances(await servable(store, surface));
		open = instances.length; // the Manage tab
	} else if (interaction.type === 'block_action' && interaction.action_id) {
		({ toast, states } = await act(ctx, viewer, instances, surface, interaction.action_id, interaction.value));
		open = Math.max(0, instances.findIndex((i) => i.served.record.id === interaction.action_id!.split(':')[0]));
	}
	const panels: Array<{ label: string; blocks: Block[] }> = [];
	for (const instance of instances) {
		const { blocks } = await renderAll(ctx, viewer, [instance], surface, false, states);
		panels.push({ label: instance.served.title, blocks });
	}
	if (isAdmin(viewer)) {
		panels.push({ label: 'Manage', blocks: await manage(store, surface, authoring, authored) });
	}
	if (panels.length === 0) {
		return withToast({ blocks: [{ type: 'empty', title: 'No customizations for you yet' }] }, toast);
	}
	const blocks: Block[] = panels.length === 1 ? panels[0]!.blocks : [{ type: 'tab', panels, default_tab: Math.min(open, panels.length - 1) }];
	return withToast({ blocks }, toast);
}

/** The editor panel route, for a saved entry. */
export async function servePanel(
	{ ctx, viewer, store, surface }: ServeOptions,
	interaction: Interaction,
	entry: { collection: string; id: string },
): Promise<Response> {
	const served = (await servable(store, surface)).filter((s) => {
		const collections = (s.build.mount as { collections?: string[] }).collections;
		return s.build.mount.slot === 'content.editor.panel' && inAudience(s, viewer) && (!collections || collections.includes(entry.collection));
	});
	if (served.length === 0) {
		return { blocks: [{ type: 'context', text: 'No customizations for this entry.' }] };
	}
	let slotEntry: unknown;
	try {
		slotEntry = await runCapability(ctx, viewer, 'content.get', { collection: entry.collection, id: entry.id });
	} catch {
		return { blocks: [{ type: 'context', text: 'No customizations for this entry.' }] };
	}
	const instances = served.map((s) => ({ served: s, slot: { entry: slotEntry } }));
	let toast: Response['toast'];
	let states: States = {};
	if (interaction.type === 'block_action' && interaction.action_id) {
		({ toast, states } = await act(ctx, viewer, instances, surface, interaction.action_id, interaction.value));
		if (toast?.type === 'success') {
			const fresh = await runCapability(ctx, viewer, 'content.get', { collection: entry.collection, id: entry.id });
			instances.forEach((i) => (i.slot = { entry: fresh }));
		}
	}
	const { blocks } = await renderAll(ctx, viewer, instances, surface, served.length > 1, states);
	return withToast({ blocks }, toast);
}

function withToast(response: Response, toast: Response['toast']): Response {
	return toast ? { ...response, toast } : response;
}
