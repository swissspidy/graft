import { INPUT_GROUP, walkA2UI, writesLoaded, type A2UIBuild, type DrawnButton, type DrawnTable } from '@swissspidy/graft-a2ui';
import {
	applySubscriptionPatch,
	dataSourceSubscriptionMode,
	evaluate,
	isLiveDataSource,
	removeRow,
	resolveStepInput,
	UNSAFE_KEYS,
	type Action,
	type Build,
	type EvalContext,
	type SubscriptionUpdate,
	type Unsubscribe,
} from '@swissspidy/graft-core/runtime';
import { webA2UI } from './a2ui.ts';
import type { WebLiveGateway } from './gateway.ts';
import type { InstalledWebCustomization, WebHost } from './host.ts';

/**
 * Zero-framework vanilla DOM embedding API (`mountSlot`).
 * Renders A2UI builds via `walkA2UI` using pure DOM APIs (`document.createElement`,
 * `textContent`, `setAttribute` — ZERO `innerHTML`), optional open Shadow DOM
 * with constructed `CSSStyleSheet` (falling back to `<style>` textContent when
 * `adoptedStyleSheets` is unavailable), `event.isTrusted` enforcement for
 * `userActivation` guards, and live WS2 subscription updates + instant Safe Mode
 * unmount.
 */

export interface VanillaNotice {
	status: 'success' | 'error';
	message: string;
}

export interface VanillaMountOptions {
	/** Slot props passed into `$slot` / `/slot`. */
	props?: Record<string, unknown>;
	/** Whether to isolate rendered DOM inside an open ShadowRoot (default `true`). */
	shadow?: boolean;
	/** Optional notice callback for action successes/errors and revocations. */
	onNotice?(notice: VanillaNotice): void;
}

export interface VanillaMountHandle {
	unmount(): void;
	updateProps(nextProps: Record<string, unknown>): void;
	refresh(): Promise<void>;
}

const SHADOW_STYLES = `:host{all:initial;display:block;font:14px/1.5 system-ui,-apple-system,sans-serif;color:#141413;min-width:0}
*,*::before,*::after{box-sizing:border-box}
.graft-slot{display:flex;flex-direction:column;gap:12px;min-width:0}
.graft-card{border:1px solid #dfd9ce;border-radius:10px;padding:14px;background:#ffffff;min-width:0}
.graft-title{font-weight:600;margin:0 0 8px;font-size:15px;color:#141413}
.graft-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.graft-column{display:flex;flex-direction:column;gap:8px;min-width:0}
.graft-divider{border:none;border-top:1px solid #dfd9ce;margin:8px 0}
.graft-caption{color:#4b4a46;font-size:12px;margin:0}
.graft-text{margin:0}
.graft-heading{margin:2px 0 4px;font-weight:600;font-size:14px}
.graft-button{font:inherit;font-size:13px;font-weight:600;border:1px solid #1d4ed8;border-radius:7px;background:#ffffff;color:#1d4ed8;padding:6px 12px;cursor:pointer;white-space:nowrap}
.graft-button.primary{background:#1d4ed8;color:#ffffff}
.graft-button:disabled{opacity:0.5;cursor:not-allowed}
.graft-table-wrap{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}
.graft-table{border-collapse:collapse;width:100%;font-size:13px}
.graft-table th,.graft-table td{text-align:left;padding:8px 10px;border-bottom:1px solid #eeeae1;vertical-align:middle}
.graft-table th{font-weight:600;color:#6b6963;font-size:11px;text-transform:uppercase;letter-spacing:0.04em}
.graft-table tbody tr:last-child td{border-bottom:none}
.graft-tone-success{color:#156e39;font-weight:500}
.graft-tone-warning{color:#9a6700;font-weight:500}
.graft-tone-error{color:#b91c1c;font-weight:500}
.graft-tone-info{color:#1d4ed8;font-weight:500}
.graft-field{display:flex;flex-direction:column;gap:4px;font-size:13px}
.graft-field input[type="text"]{font:inherit;padding:6px 10px;border:1px solid #c8c0b1;border-radius:7px}
.graft-checkbox{display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer}
.graft-notice{padding:8px 12px;border:1px solid #bfdbfe;background:#eff6ff;border-radius:8px;margin:0 0 8px;font-size:13px;color:#1e3a8a}
.graft-notice.error{border-color:#fecaca;color:#991b1b;background:#fef2f2}
.graft-notice.success{border-color:#bbf7d0;color:#156e39;background:#ecfdf3}
.graft-empty{color:#6b6963;font-style:italic;margin:4px 0}
@media (max-width:640px){
.graft-table thead{display:none}
.graft-table,.graft-table tbody{display:block;width:100%}
.graft-table tr{display:grid;grid-template-columns:1fr 1fr;gap:6px 12px;padding:12px 0;border-bottom:1px solid #eeeae1}
.graft-table tr:first-child{padding-top:4px}
.graft-table tr:last-child{border-bottom:none;padding-bottom:2px}
.graft-table td{display:flex;flex-direction:column;gap:2px;padding:0;border-bottom:none}
.graft-table td[data-primary="true"]{grid-column:1 / -1;font-weight:600;font-size:14px;color:#141413;margin-bottom:2px}
.graft-table td[data-label]:not([data-primary="true"]):not(.graft-actions-cell)::before{content:attr(data-label);font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.04em;color:#6b6963}
.graft-table td.graft-actions-cell{grid-column:1 / -1;margin-top:6px}
.graft-table td.graft-actions-cell .graft-row{width:100%}
.graft-table td.graft-actions-cell .graft-button{width:100%;justify-content:center}
}`;

let sharedSheet: CSSStyleSheet | undefined;

function attachShadowStyles(doc: Document, root: ShadowRoot): void {
	try {
		if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in root) {
			if (!sharedSheet) {
				sharedSheet = new CSSStyleSheet();
				sharedSheet.replaceSync(SHADOW_STYLES);
			}
			root.adoptedStyleSheets = [sharedSheet];
			return;
		}
	} catch {
		// Fall back to <style> element when adoptedStyleSheets is not supported (e.g. JSDOM).
	}
	const style = doc.createElement('style');
	style.textContent = SHADOW_STYLES;
	root.append(style);
}

function hasUnsafePointerSegment(pointer: string): boolean {
	return pointer
		.split('/')
		.some((seg) => seg !== '' && UNSAFE_KEYS.has(seg.replace(/~1/g, '/').replace(/~0/g, '~')));
}

function errorMessage(error: unknown): string {
	if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
		return (error as { message: string }).message;
	}
	return 'Something went wrong.';
}

interface MountedInstance {
	id: string;
	specHash: string;
	version: number;
	viewerId: string;
	wrapper: HTMLElement;
	gateway: WebLiveGateway;
	data: Record<string, unknown>;
	entered: Record<string, unknown>;
	notice?: VanillaNotice;
	subscriptions: Unsubscribe[];
	disposed: boolean;
	refresh(): Promise<void>;
	render(): void;
	dispose(): void;
}

/**
 * Mounts all active customizations for `slotId` inside `container`.
 */
export function mountSlot(
	container: HTMLElement,
	host: WebHost,
	slotId: string,
	options: VanillaMountOptions = {},
): VanillaMountHandle {
	const doc = container.ownerDocument ?? document;
	const useShadow = options.shadow !== false;
	let slotProps: Record<string, unknown> = { ...(options.props ?? {}) };
	let unmounted = false;

	const hostEl = doc.createElement('div');
	hostEl.setAttribute('data-graft-slot', slotId);

	let mountRoot: HTMLElement | ShadowRoot;
	let slotContainer: HTMLElement;

	if (useShadow && typeof hostEl.attachShadow === 'function') {
		const shadowRoot = hostEl.attachShadow({ mode: 'open' });
		attachShadowStyles(doc, shadowRoot);
		slotContainer = doc.createElement('div');
		slotContainer.className = 'graft-slot';
		shadowRoot.append(slotContainer);
		mountRoot = shadowRoot;
	} else {
		slotContainer = doc.createElement('div');
		slotContainer.className = 'graft-slot';
		hostEl.append(slotContainer);
		mountRoot = hostEl;
	}

	container.append(hostEl);

	const mounted = new Map<string, MountedInstance>();

	const createInstance = (item: InstalledWebCustomization): MountedInstance => {
		const gateway = host.createGateway(item.id);
		const wrapper = doc.createElement('section');
		wrapper.className = 'graft-card';
		wrapper.setAttribute('data-graft-customization', item.id);
		wrapper.setAttribute('aria-label', item.title);

		const instance: MountedInstance = {
			id: item.id,
			specHash: item.specHash,
			version: item.version,
			viewerId: host.getViewer().id,
			wrapper,
			gateway,
			data: {},
			entered: {},
			notice: undefined,
			subscriptions: [],
			disposed: false,
			refresh: async () => {},
			render: () => {},
			dispose: () => {},
		};

		const loadedKeys = (): Set<string> =>
			new Set(['slot', ...Object.keys(item.build.data ?? {}), ...Object.keys(instance.data)]);

		const applyStore = (pointer: string, value: unknown): void => {
			if (!pointer.startsWith('/') || writesLoaded(pointer, loadedKeys()) || hasUnsafePointerSegment(pointer)) {
				return;
			}
			instance.entered = { ...instance.entered, [pointer]: value ?? null };
		};

		const emitNotice = (notice: VanillaNotice): void => {
			instance.notice = notice;
			options.onNotice?.(notice);
			instance.render();
		};

		const sourceGen = new Map<string, number>();
		const bumpSourceGen = (name: string): number => {
			const next = (sourceGen.get(name) ?? 0) + 1;
			sourceGen.set(name, next);
			return next;
		};
		let subRefreshToken = 0;

		const loadSource = async (name: string): Promise<void> => {
			if (instance.disposed || host.isSafeMode()) {
				return;
			}
			const source = Object.hasOwn(item.build.data, name) ? item.build.data[name] : undefined;
			if (!source) {
				return;
			}
			const gen = bumpSourceGen(name);
			const ctx: EvalContext = { data: {}, slot: slotProps, can: host.createCanFor(item.id) };
			const input = evaluate(source.input, ctx) ?? {};
			try {
				const result = await gateway.call(source.call, input);
				if (!instance.disposed && !host.isSafeMode() && sourceGen.get(name) === gen) {
					instance.data = { ...instance.data, [name]: result };
					instance.render();
				}
			} catch (error) {
				if (!instance.disposed && sourceGen.get(name) === gen) {
					emitNotice({ status: 'error', message: errorMessage(error) });
				}
			}
		};

		const retireSubscriptions = (): number => {
			const token = ++subRefreshToken;
			for (const unsub of instance.subscriptions) {
				try {
					unsub();
				} catch {
					// Ignore cleanup errors.
				}
			}
			instance.subscriptions = [];
			return token;
		};

		const subscribeLiveSources = async (): Promise<void> => {
			const token = retireSubscriptions();
			if (instance.disposed || host.isSafeMode()) {
				return;
			}

			const ctx: EvalContext = { data: {}, slot: slotProps, can: host.createCanFor(item.id) };
			for (const [name, source] of Object.entries(item.build.data ?? {})) {
				if (instance.disposed || token !== subRefreshToken) {
					return;
				}
				if (!isLiveDataSource(source)) {
					continue;
				}
				const input = evaluate(source.input, ctx) ?? {};
				const mode = dataSourceSubscriptionMode(source);
				try {
					const unsub = await gateway.subscribe(
						source.call,
						input,
						(update: SubscriptionUpdate) => {
							if (instance.disposed || host.isSafeMode() || token !== subRefreshToken) {
								return;
							}
							if (update.type === 'snapshot') {
								bumpSourceGen(name);
								instance.data = { ...instance.data, [name]: update.data };
								instance.render();
							} else if (update.type === 'patch') {
								const patched = applySubscriptionPatch(instance.data[name], update.ops);
								if (patched.ok) {
									bumpSourceGen(name);
									instance.data = { ...instance.data, [name]: patched.value };
									instance.render();
								} else {
									void loadSource(name);
								}
							} else if (update.type === 'invalidate') {
								void loadSource(name);
							} else if (update.type === 'revoked') {
								emitNotice({
									status: 'error',
									message: update.message ?? `Live subscription revoked (${update.reason ?? 'revoked'}).`,
								});
							}
						},
						{
							...(mode !== undefined ? { mode } : {}),
							...(instance.data[name] !== undefined ? { initialData: instance.data[name] } : {}),
						},
					);
					if (instance.disposed || token !== subRefreshToken) {
						unsub();
						return;
					}
					instance.subscriptions.push(unsub);
				} catch {
					// Subscription may be refused for current viewer role or preview mode; initial data still renders if permitted.
				}
			}
		};

		const invokeAction = async (action: Action, userActivated: boolean): Promise<void> => {
			if (instance.disposed || host.isSafeMode()) {
				return;
			}
			const stored: Array<[string, unknown]> = [];
			try {
				if (action.steps && action.steps.length > 0) {
					const stepOutputs: Record<string, unknown> = Object.create(null);
					for (const step of action.steps) {
						const stepInput = resolveStepInput(step.input ?? null, stepOutputs, action.context ?? {});
						const output = await gateway.call(step.capability, stepInput, { userActivated });
						if (instance.disposed) {
							return;
						}
						if (step.as) {
							stepOutputs[step.as] = output;
						}
						if (step.store) {
							stored.push([step.store, output ?? null]);
						}
					}
				} else {
					const output = await gateway.call(action.capability, action.input ?? {}, { userActivated });
					if (instance.disposed) {
						return;
					}
					if (action.store) {
						stored.push([action.store, output ?? null]);
					}
				}
			} catch (error) {
				if (!instance.disposed) {
					emitNotice({ status: 'error', message: errorMessage(error) });
				}
				return;
			}

			for (const [pointer, value] of stored) {
				applyStore(pointer, value);
			}
			if (action.notice) {
				emitNotice({ status: 'success', message: action.notice });
			} else {
				instance.notice = undefined;
			}

			const toRefresh: string[] = [];
			for (const op of action.then) {
				const sep = op.indexOf(':');
				const kind = sep === -1 ? op : op.slice(0, sep);
				const target = sep === -1 ? undefined : op.slice(sep + 1);
				if (kind === 'refresh' && target) {
					toRefresh.push(target);
				} else if (kind === 'remove-row' && target && action.row !== undefined && Object.hasOwn(instance.data, target)) {
					instance.data = { ...instance.data, [target]: removeRow(instance.data[target], action.row) };
				}
			}
			instance.render();
			if (toRefresh.length > 0) {
				await Promise.all(toRefresh.map((name) => loadSource(name)));
			}
		};

		type ButtonLocator =
			| { kind: 'button'; buttonIndex: number }
			| { kind: 'table'; tableIndex: number; rowIndex: number; actionIndex: number; recordKey: string };

		let enteredDirty = false;
		const buttonState = new WeakMap<HTMLButtonElement, { drawn: DrawnButton; locator: ButtonLocator }>();

		const stableRowRecordKey = (
			row: DrawnTable['rows'][number],
			act: DrawnButton,
		): string => {
			const record =
				act.action?.row ??
				(act as { row?: unknown }).row ??
				(row as { row?: unknown }).row;
			if (record !== undefined) {
				try {
					return JSON.stringify(record);
				} catch {
					// Fall back to cell text fingerprint.
				}
			}
			return JSON.stringify(Object.entries(row.cells).map(([k, v]) => [k, v?.text ?? '']));
		};

		const resolveFreshButton = (locator: ButtonLocator): DrawnButton | undefined => {
			let found: DrawnButton | undefined;
			let buttonIdx = 0;
			let tableIdx = 0;
			const ctx: EvalContext = {
				data: instance.data,
				slot: slotProps,
				can: host.createCanFor(item.id),
			};
			walkA2UI(
				item.build as unknown as A2UIBuild,
				ctx,
				{ [INPUT_GROUP]: instance.entered },
				webA2UI,
				{
					text: () => {},
					button: (candidate) => {
						const idx = buttonIdx++;
						if (locator.kind === 'button' && locator.buttonIndex === idx) {
							found = candidate;
						}
					},
					input: () => {},
					table: (table) => {
						const tIdx = tableIdx++;
						if (locator.kind === 'table' && locator.tableIndex === tIdx) {
							const row = table.rows[locator.rowIndex];
							const match = row?.actions[locator.actionIndex];
							if (row && match && stableRowRecordKey(row, match) === locator.recordKey) {
								found = match;
							}
						}
					},
					group: (_kind, draw) => draw(),
					problem: () => {},
				},
			);
			return found;
		};

		const createButtonEl = (drawn: DrawnButton, locator: ButtonLocator): HTMLButtonElement => {
			const btn = doc.createElement('button');
			btn.type = 'button';
			btn.className = drawn.variant === 'primary' ? 'graft-button primary' : 'graft-button';
			btn.textContent = drawn.label;
			btn.setAttribute('data-graft-action', drawn.id);
			btn.setAttribute(
				'data-graft-btn-key',
				locator.kind === 'button'
					? `b:${locator.buttonIndex}`
					: `t:${locator.tableIndex}:${locator.actionIndex}:${locator.recordKey}`,
			);
			btn.disabled = !drawn.available;
			buttonState.set(btn, { drawn, locator });
			btn.addEventListener('click', (event: MouseEvent) => {
				if (instance.disposed) {
					return;
				}
				const current = buttonState.get(btn);
				if (!current) {
					return;
				}
				const activeDrawn = enteredDirty ? resolveFreshButton(current.locator) : current.drawn;
				if (!activeDrawn || !activeDrawn.available) {
					return;
				}
				if (activeDrawn.set) {
					applyStore(activeDrawn.set.target, activeDrawn.set.value);
					instance.render();
					return;
				}
				if (activeDrawn.action) {
					// Strictly forward real browser `event.isTrusted` for userActivation enforcement.
					void invokeAction(activeDrawn.action, event.isTrusted === true);
				}
			});
			return btn;
		};

		const createTableEl = (table: DrawnTable, tableIndex: number): HTMLElement => {
			if (table.rows.length === 0) {
				const empty = doc.createElement('p');
				empty.className = 'graft-empty';
				empty.textContent = table.empty || 'No items.';
				return empty;
			}
			const wrap = doc.createElement('div');
			wrap.className = 'graft-table-wrap';
			const el = doc.createElement('table');
			el.className = 'graft-table';
			const thead = doc.createElement('thead');
			const headRow = doc.createElement('tr');
			const cols = table.columns.length > 0 ? table.columns : table.fields.map((f) => f.label);
			for (const col of cols) {
				const th = doc.createElement('th');
				th.scope = 'col';
				th.textContent = col;
				headRow.append(th);
			}
			const hasActions = table.rows.some((r) => r.actions.some((a) => a.available));
			if (hasActions) {
				const th = doc.createElement('th');
				th.scope = 'col';
				th.textContent = 'Actions';
				headRow.append(th);
			}
			thead.append(headRow);
			el.append(thead);

			const tbody = doc.createElement('tbody');
			for (let rowIndex = 0; rowIndex < table.rows.length; rowIndex += 1) {
				const row = table.rows[rowIndex]!;
				const tr = doc.createElement('tr');
				for (let colIndex = 0; colIndex < cols.length; colIndex += 1) {
					const col = cols[colIndex]!;
					const td = doc.createElement('td');
					const cell = row.cells[col];
					td.textContent = cell?.text ?? '';
					td.setAttribute('data-label', col);
					if (colIndex === 0) {
						td.setAttribute('data-primary', 'true');
					}
					if (cell?.tone) {
						td.className = `graft-tone-${cell.tone}`;
						td.setAttribute('data-tone', cell.tone);
					}
					tr.append(td);
				}
				if (hasActions) {
					const td = doc.createElement('td');
					td.className = 'graft-actions-cell';
					td.setAttribute('data-label', 'Actions');
					const rowWrap = doc.createElement('div');
					rowWrap.className = 'graft-row';
					for (let actionIndex = 0; actionIndex < row.actions.length; actionIndex += 1) {
						const act = row.actions[actionIndex]!;
						if (act.available) {
							const recordKey = stableRowRecordKey(row, act);
							rowWrap.append(
								createButtonEl(act, { kind: 'table', tableIndex, rowIndex, actionIndex, recordKey }),
							);
						}
					}
					td.append(rowWrap);
					tr.append(td);
				}
				tbody.append(tr);
			}
			el.append(tbody);
			wrap.append(el);
			return wrap;
		};

		const isActiveElement = (el: Element): boolean => {
			if (doc.activeElement === el) {
				return true;
			}
			if (mountRoot instanceof ShadowRoot && mountRoot.activeElement === el) {
				return true;
			}
			return false;
		};

		const elementPatchKey = (el: Element): string | null => {
			const inputKey = el.getAttribute('data-graft-input');
			if (inputKey) {
				return `input:${inputKey}`;
			}
			const btnKey = el.getAttribute('data-graft-btn-key');
			if (btnKey) {
				return `btn:${btnKey}`;
			}
			const wrapKey = el.getAttribute('data-graft-field-key');
			if (wrapKey) {
				return `field:${wrapKey}`;
			}
			return null;
		};

		const patchElement = (existing: Element, next: Element): void => {
			if (existing.className !== next.className) {
				existing.className = next.className;
			}
			if (existing.tagName === 'BUTTON' && next.tagName === 'BUTTON') {
				const existingBtn = existing as HTMLButtonElement;
				const nextBtn = next as HTMLButtonElement;
				if (existingBtn.textContent !== nextBtn.textContent) {
					existingBtn.textContent = nextBtn.textContent;
				}
				existingBtn.disabled = nextBtn.disabled;
				const nextAction = nextBtn.getAttribute('data-graft-action');
				if (nextAction !== null) {
					existingBtn.setAttribute('data-graft-action', nextAction);
				}
				const nextBtnKey = nextBtn.getAttribute('data-graft-btn-key');
				if (nextBtnKey !== null) {
					existingBtn.setAttribute('data-graft-btn-key', nextBtnKey);
				}
				const nextState = buttonState.get(nextBtn);
				if (nextState) {
					buttonState.set(existingBtn, nextState);
				}
				return;
			}
			if (existing.tagName === 'INPUT' && next.tagName === 'INPUT') {
				const existingInput = existing as HTMLInputElement;
				const nextInput = next as HTMLInputElement;
				if (existingInput.type === 'checkbox') {
					existingInput.checked = nextInput.checked;
				} else if (!isActiveElement(existingInput) && existingInput.value !== nextInput.value) {
					existingInput.value = nextInput.value;
				}
				return;
			}
			if (next.children.length === 0 && existing.children.length === 0) {
				if (existing.textContent !== next.textContent) {
					existing.textContent = next.textContent;
				}
				const nextRole = next.getAttribute('role');
				if (nextRole !== null) {
					existing.setAttribute('role', nextRole);
				} else {
					existing.removeAttribute('role');
				}
				const nextTone = next.getAttribute('data-tone');
				if (nextTone !== null) {
					existing.setAttribute('data-tone', nextTone);
				} else {
					existing.removeAttribute('data-tone');
				}
				return;
			}
			patchChildren(existing, next);
		};

		const patchChildren = (currentParent: Element, nextParent: Element): void => {
			const keyedExisting = new Map<string, Element>();
			for (const child of Array.from(currentParent.children)) {
				const k = elementPatchKey(child);
				if (k) {
					keyedExisting.set(k, child);
				}
			}

			const nextChildren = Array.from(nextParent.children);
			let cursor = currentParent.firstElementChild;
			for (const nextChild of nextChildren) {
				const k = elementPatchKey(nextChild);
				let target: Element | null = null;
				if (k && keyedExisting.has(k)) {
					target = keyedExisting.get(k)!;
					keyedExisting.delete(k);
				} else if (cursor && !elementPatchKey(cursor) && cursor.tagName === nextChild.tagName) {
					target = cursor;
				}

				if (target) {
					patchElement(target, nextChild);
					if (target !== cursor) {
						currentParent.insertBefore(target, cursor);
					} else {
						cursor = cursor.nextElementSibling;
					}
				} else {
					currentParent.insertBefore(nextChild, cursor);
				}
			}

			while (cursor) {
				const nextSibling = cursor.nextElementSibling;
				cursor.remove();
				cursor = nextSibling;
			}
		};

		instance.render = () => {
			if (instance.disposed || host.isSafeMode()) {
				wrapper.replaceChildren();
				return;
			}
			enteredDirty = false;
			const content = doc.createElement('div');
			content.className = 'graft-column';

			const normalizedTitle = item.title.trim().toLowerCase();
			const buildComps = (item.build.ui as { components?: Array<{ component?: string; text?: unknown }> } | undefined)
				?.components;
			const buildHasHeading =
				Array.isArray(buildComps) &&
				buildComps.some((c) => {
					if (c?.component !== 'Text' || typeof c.text !== 'string') {
						return false;
					}
					const headingMatch = c.text.trim().match(/^#{1,6}\s+(.+)$/);
					return headingMatch?.[1]?.trim().toLowerCase() === normalizedTitle;
				});

			if (!buildHasHeading) {
				const header = doc.createElement('p');
				header.className = 'graft-title';
				header.textContent = item.title;
				content.append(header);
			}

			if (instance.notice) {
				const noticeEl = doc.createElement('p');
				noticeEl.className = `graft-notice ${instance.notice.status}`;
				noticeEl.setAttribute('role', instance.notice.status === 'error' ? 'alert' : 'status');
				noticeEl.textContent = instance.notice.message;
				content.append(noticeEl);
			}

			const stack: HTMLElement[] = [content];
			const currentParent = () => stack[stack.length - 1]!;
			const ctx: EvalContext = {
				data: instance.data,
				slot: slotProps,
				can: host.createCanFor(item.id),
			};

			let buttonIndex = 0;
			let tableIndex = 0;

			walkA2UI(
				item.build as unknown as A2UIBuild,
				ctx,
				{ [INPUT_GROUP]: instance.entered },
				webA2UI,
				{
					text: (text, variant) => {
						if (variant === 'divider') {
							const hr = doc.createElement('hr');
							hr.className = 'graft-divider';
							currentParent().append(hr);
							return;
						}
						if (!text) {
							return;
						}
						const tag =
							variant === 'h1' || variant === 'h2' || variant === 'h3' || variant === 'h4' || variant === 'h5' || variant === 'h6'
								? variant
								: 'p';
						const node = doc.createElement(tag);
						node.className =
							tag !== 'p' ? 'graft-heading' : variant === 'caption' ? 'graft-caption' : 'graft-text';
						node.textContent = text;
						currentParent().append(node);
					},
					button: (drawn) => {
						const idx = buttonIndex++;
						if (!drawn.available) {
							return;
						}
						currentParent().append(createButtonEl(drawn, { kind: 'button', buttonIndex: idx }));
					},
					input: ({ id, component, label, value }) => {
						if (component === 'CheckBox') {
							const wrap = doc.createElement('label');
							wrap.className = 'graft-checkbox';
							wrap.setAttribute('data-graft-field-key', id);
							const checkbox = doc.createElement('input');
							checkbox.type = 'checkbox';
							checkbox.checked = Boolean(value);
							checkbox.setAttribute('data-graft-input', id);
							checkbox.addEventListener('change', () => {
								instance.entered = { ...instance.entered, [id]: checkbox.checked };
								instance.render();
							});
							const span = doc.createElement('span');
							span.textContent = label;
							wrap.append(checkbox, span);
							currentParent().append(wrap);
							return;
						}
						const wrap = doc.createElement('label');
						wrap.className = 'graft-field';
						wrap.setAttribute('data-graft-field-key', id);
						const span = doc.createElement('span');
						span.textContent = label;
						const inputEl = doc.createElement('input');
						inputEl.type = 'text';
						inputEl.value = value === null || value === undefined ? '' : String(value);
						inputEl.setAttribute('data-graft-input', id);
						inputEl.addEventListener('input', () => {
							instance.entered = { ...instance.entered, [id]: inputEl.value };
							enteredDirty = true;
							instance.render();
						});
						inputEl.addEventListener('change', () => {
							instance.entered = { ...instance.entered, [id]: inputEl.value };
							enteredDirty = true;
							instance.render();
						});
						wrap.append(span, inputEl);
						currentParent().append(wrap);
					},
					table: (table) => {
						const tIdx = tableIndex++;
						currentParent().append(createTableEl(table, tIdx));
					},
					group: (kind, draw) => {
						const div = doc.createElement('div');
						div.className =
							kind === 'Row' ? 'graft-row' : kind === 'Card' ? 'graft-card' : 'graft-column';
						currentParent().append(div);
						stack.push(div);
						try {
							draw();
						} finally {
							stack.pop();
						}
					},
					problem: (text) => {
						const p = doc.createElement('p');
						p.className = 'graft-notice error';
						p.textContent = text;
						currentParent().append(p);
					},
				},
			);

			const existingContent = wrapper.firstElementChild;
			if (existingContent && existingContent.tagName === content.tagName) {
				patchElement(existingContent, content);
			} else {
				wrapper.replaceChildren(content);
			}
		};

		instance.refresh = async () => {
			if (instance.disposed || host.isSafeMode()) {
				return;
			}
			// Retire previous subscriptions BEFORE loading new slot-prop data so stale callbacks cannot advance sourceGen.
			retireSubscriptions();
			const sourceNames = Object.keys(item.build.data ?? {});
			await Promise.all(sourceNames.map((name) => loadSource(name)));
			await subscribeLiveSources();
		};

		instance.dispose = () => {
			if (instance.disposed) {
				return;
			}
			instance.disposed = true;
			retireSubscriptions();
			gateway.dispose();
			wrapper.remove();
		};

		return instance;
	};

	const reconcile = (): void => {
		if (unmounted) {
			return;
		}
		if (host.isSafeMode()) {
			for (const inst of mounted.values()) {
				inst.dispose();
			}
			mounted.clear();
			slotContainer.replaceChildren();
			return;
		}

		const active = host.getActiveForSlot(slotId);
		const activeIds = new Set(active.map((a) => a.id));

		for (const [id, inst] of [...mounted.entries()]) {
			if (!activeIds.has(id)) {
				inst.dispose();
				mounted.delete(id);
			}
		}

		const currentViewerId = host.getViewer().id;
		for (const item of active) {
			const existing = mounted.get(item.id);
			if (
				existing &&
				existing.specHash === item.specHash &&
				existing.version === item.version &&
				existing.viewerId === currentViewerId
			) {
				existing.render();
				continue;
			}
			if (existing) {
				existing.dispose();
				mounted.delete(item.id);
			}
			const created = createInstance(item);
			mounted.set(item.id, created);
			slotContainer.append(created.wrapper);
			created.render();
			void created.refresh();
		}
	};

	const unsubscribeHost = host.subscribeHost(() => {
		reconcile();
	});

	reconcile();

	return {
		unmount() {
			if (unmounted) {
				return;
			}
			unmounted = true;
			unsubscribeHost();
			for (const inst of mounted.values()) {
				inst.dispose();
			}
			mounted.clear();
			if (mountRoot instanceof ShadowRoot) {
				mountRoot.replaceChildren();
			}
			hostEl.remove();
		},
		updateProps(nextProps: Record<string, unknown>) {
			slotProps = { ...nextProps };
			for (const inst of mounted.values()) {
				void inst.refresh();
			}
		},
		async refresh() {
			if (unmounted || host.isSafeMode()) {
				return;
			}
			await Promise.all([...mounted.values()].map((inst) => inst.refresh()));
		},
	};
}
