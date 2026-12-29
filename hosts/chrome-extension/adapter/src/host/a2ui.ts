import { createA2UIFormat, INPUT_GROUP, localState, walkA2UI, type A2UIBuild, type A2UIFormatHost, type DrawnButton } from '@swissspidy/graft-a2ui';
import { createBridgeFormat, rowKey, type Action, type Build, type BuildFormat, type EvalContext, type UiFormat } from '@swissspidy/graft-core';

export { rowKey };

/**
 * A2UI in the browser host: the Graft catalog as `graft:browser`, drawn
 * in the extension's service worker into a plain view (text, buttons,
 * tables; no markup) that the content script draws with DOM APIs.
 *
 * Buttons in the view carry only a key. What a key does stays in the
 * service worker, which finds it again in a fresh render when the content
 * script sends it back, so the page never names a capability or its
 * input (the same design as the EmDash host's Block Kit).
 *
 * The content script keeps no data of its own, so there are no inputs
 * here yet; a local `set` is a round trip whose state the content script
 * holds and sends back with the next render.
 */
export const browserA2UI: A2UIFormatHost = {
	host: 'browser',
	catalogId: 'graft:browser',
	without: ['TextField', 'CheckBox'],
};

export const browserA2UIFormat = createA2UIFormat(browserA2UI);

/** The same catalog on the browser's own surface (`host: chrome`), drawn in the side panel. */
export const chromeA2UI: A2UIFormatHost = { ...browserA2UI, host: 'chrome' };

const baseChromeA2UIFormat = createA2UIFormat(chromeA2UI);

export const chromeA2UIFormat: UiFormat = {
	...baseChromeA2UIFormat,
	validate(build, surface, spec) {
		const diagnostics = baseChromeA2UIFormat.validate(build, surface, spec);
		if (build.mount?.slot === 'page-bridge') {
			return [
				...diagnostics,
				{
					severity: 'error',
					code: 'build-bridge-slot',
					path: '/mount/slot',
					message: 'A build targeting "page-bridge" must use the graft-bridge/1.0 format.',
				},
			];
		}
		return diagnostics;
	},
};

const baseChromeBridgeFormat = createBridgeFormat({ host: chromeA2UI.host });

/** Declarative non-UI bridge format (`graft-bridge/1.0`) for `host: chrome` `page-bridge` builds. */
export const chromeBridgeFormat: BuildFormat = {
	...baseChromeBridgeFormat,
	validate(build, surface, spec) {
		const diagnostics = baseChromeBridgeFormat.validate(build, surface, spec);
		if (build.mount?.slot !== 'page-bridge') {
			return [
				...diagnostics,
				{
					severity: 'error',
					code: 'build-bridge-slot',
					path: '/mount/slot',
					message: 'A graft-bridge/1.0 build on chrome may only mount in "page-bridge".',
				},
			];
		}
		return diagnostics;
	},
};

/** The A2UI format for either extension host (`chrome` or `browser`). */
export const extensionA2UIFormat = (host: string): UiFormat => (host === chromeA2UI.host ? chromeA2UIFormat : browserA2UIFormat);

/** Picks the format that handles `build` for an extension host (`chrome` supports A2UI and `graft-bridge/1.0`). */
export const extensionFormatForBuild = (host: string, build?: unknown): BuildFormat =>
	host === chromeA2UI.host && chromeBridgeFormat.handles(build) ? chromeBridgeFormat : extensionA2UIFormat(host);

/** Picks the expected format for a spec's host and mount slot. */
export const extensionFormatForSpec = (host: string, slot: string): BuildFormat =>
	host === chromeA2UI.host && slot === 'page-bridge' ? chromeBridgeFormat : extensionA2UIFormat(host);

export type Tone = 'success' | 'warning' | 'error' | 'info';

/** A button as the content script draws it. */
export interface ViewButton {
	key: string;
	label: string;
	primary?: boolean;
}

/** What the content script draws, with DOM APIs only. */
export type ViewNode =
	| { type: 'text'; variant: string; text: string }
	| { type: 'divider' }
	| { type: 'button'; button: ViewButton }
	| { type: 'table'; columns: string[]; rows: Array<{ cells: Array<{ text: string; tone?: Tone }>; buttons: ViewButton[] }>; empty: string }
	| { type: 'group'; kind: 'Column' | 'Row' | 'Card'; children: ViewNode[] }
	| { type: 'notice'; tone: Tone; text: string };

/** A button a render produced: its key, and what it does. Stays in the service worker. */
export interface RenderedAction {
	key: string;
	id: string;
	available: boolean;
	action?: Action;
	/** A local action: it sets `value` at `target` in the state. */
	set?: { target: string; value: unknown };
}

export interface Rendered {
	view: ViewNode[];
	actions: RenderedAction[];
	problems: string[];
}

const TONES = new Set(['success', 'warning', 'error', 'info']);

/**
 * Renders an A2UI build for a context into a view, with the state its
 * local actions set (pointer to value, in order). Unavailable buttons are
 * not drawn. `prefix` namespaces keys, so several customizations can share
 * a page.
 */
export function renderA2UI(build: Build, ctx: EvalContext, prefix: string, sent: Record<string, unknown> = {}): Rendered {
	// The state came from the page: only what the build's own actions set is taken from it.
	const state = localState(build as unknown as A2UIBuild, sent);
	const rendered: Rendered = { view: [], actions: [], problems: [] };
	let out = rendered.view;
	let n = 0;
	const record = (drawn: DrawnButton, key: string): ViewButton | undefined => {
		const available = drawn.available && (drawn.action !== undefined || drawn.set !== undefined);
		rendered.actions.push({ key, id: drawn.id, available, ...(drawn.action ? { action: drawn.action } : {}), ...(drawn.set ? { set: drawn.set } : {}) });
		return available ? { key, label: drawn.label, ...(drawn.variant === 'primary' ? { primary: true } : {}) } : undefined;
	};
	walkA2UI(build as unknown as A2UIBuild, ctx, { [INPUT_GROUP]: state }, build.surface.host === chromeA2UI.host ? chromeA2UI : browserA2UI, {
		text: (text, variant) => {
			if (variant === 'divider') {
				out.push({ type: 'divider' });
			} else if (text.trim()) {
				out.push({ type: 'text', variant: variant ?? 'body', text });
			}
		},
		button: (drawn) => {
			// One of a list's buttons names its item, so a click on a list that changed meanwhile finds nothing instead of its neighbour.
			const b = n++;
			const button = record(drawn, `${prefix}:b${b}${drawn.row === undefined ? '' : `:${rowKey(drawn.row)}`}`);
			if (button) {
				out.push({ type: 'button', button });
			}
		},
		input: ({ id }) => rendered.problems.push(`"${id}" is an input; the browser host has none yet.`),
		table: (table) => {
			const t = n++;
			out.push({
				type: 'table',
				columns: table.columns,
				empty: table.empty,
				rows: table.rows.map((row) => ({
					cells: table.columns.map((column) => {
						const cell = row.cells[column] ?? { text: '' };
						return { text: cell.text, ...(cell.tone && TONES.has(cell.tone) ? { tone: cell.tone as Tone } : {}) };
					}),
					buttons: row.actions.flatMap((drawn, i) => record(drawn, `${prefix}:t${t}:${i}:${rowKey(row.record)}`) ?? []),
				})),
			});
		},
		group: (kind, draw) => {
			const before = out;
			const children: ViewNode[] = [];
			out = children;
			draw();
			out = before;
			out.push({ type: 'group', kind, children });
		},
		problem: (text) => {
			if (!rendered.problems.includes(text)) {
				rendered.problems.push(text);
			}
		},
	});
	return rendered;
}

/** The state after a local action: what it sets, latest last. */
export function nextState(state: Record<string, unknown>, set: { target: string; value: unknown }): Record<string, unknown> {
	const { [set.target]: _previous, ...rest } = state;
	return { ...rest, [set.target]: set.value ?? null };
}

/** What the compiler should know about the browser host when building A2UI surfaces. */
export const a2uiNotes = `Browser host specifics:
- The customization is drawn inside a page of a web app the customer does not own, by a browser extension. It is drawn with the extension's own plain components: Text headings ("# …" to "### …") become headings, the "caption" variant captions, other text body text; Buttons; Tables with per-row buttons; Row, Column and Card group them. There are no inputs: TextField and CheckBox do not exist here.
- Buttons a viewer cannot use are not drawn at all.
- A table field's "tone" ("success", "warning", "error", "info") marks the cell.
- Slots on a page provide one {"id"} per page parameter, e.g. /slot/project/id on a project page. Pass them to data source inputs with {"$slot": "project.id"}.
- Every capability is a call to the app's own API as the viewer; the app may still refuse it for their account. Its output is exactly the declared schema.
- After an action, use "then": ["refresh:<source>"] to load the data again, or "remove-row:<source>".`;

/** What the compiler should know about the browser's own surface (`host: chrome`). */
export const chromeA2UINotes = `Browser surface specifics:
- The customization is drawn in the extension's side panel, next to whatever page the person has open, with the extension's own plain components: Text headings ("# …" to "### …") become headings, the "caption" variant captions, other text body text; Buttons; Tables with per-row buttons; Row, Column and Card group them. There are no inputs: TextField and CheckBox do not exist here.
- There is one person and no audiences: leave "audience" out. Buttons the grant does not cover are not drawn.
- A table field's "tone" ("success", "warning", "error", "info") marks the cell.
- The side panel provides no slot props.
- Capabilities are the browser's functions; their output is exactly the declared schema. "tabs.list" does the filtering (pinned, unusedForDays) and sorts least recently used first.
- Capabilities with guards.userActivation: true (such as "page.context" and "ai.*") can only be called from button events (not "data"); use event "store" and bounded "steps" to run them on click and display their results in local UI state.
- After an action, use "then": ["refresh:<source>"] to load the data again, or "remove-row:<source>".`;

/** What the compiler should know about compiling `page-bridge` (`graft-bridge/1.0`) specs for `host: chrome`. */
export const chromeBridgeNotes = `Browser page-bridge specifics:
- This build mounts in the "page-bridge" slot and uses protocol "graft-bridge/1.0" (catalogId "graft:bridge"), NOT A2UI. There is no visual UI; "data" and "events" must be empty ({}).
- The page calls your declared methods through a browser-owned MessagePort on navigator.graft.connect(namespace).
- There is one person and no audiences: leave "audience" out.
- Never return raw tab URLs, query strings, or secrets unless explicitly required by the spec; use $pick, $omit, $filter, $map, $count, $bucket, $clamp, $truncate, and $coalesce to redact and quantize outputs, and keep every output schema closed (additionalProperties: false).
- Capabilities with guards.userActivation: true (such as "page.context" and "ai.*") require browser-verified user activation; declare "guards": {"userActivation": true} on methods calling them and never set "userActivation": false.
- Checks must use {"invoke": "<method>", "input": {...}, "userActivation": true|false} steps and {"returned": ...} / {"returnedMatches": ...} / {"returnedExcludesKeys": [...]} / {"invokeRefused": "<method>", "code": "..."} expectations.`;
