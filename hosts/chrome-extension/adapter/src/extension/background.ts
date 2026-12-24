import { compileSchema, describeCheck, setSchemaEngine, validateSpec, type CustomizationBundle, type Surface } from '@swissspidy/graft-core';
import { cfworkerEngine } from '@swissspidy/graft-core/cfworker';
import { CHROME, browserModel } from '../browser/surface.ts';
import { tabJson, tabsPerform } from '../browser/tabs.ts';
import { activityFrom, appendActivity, changedNothing, describeActivity, shownInput, undoRefusal, worthRecording, type Activity, type ActivitySource } from '../host/activity.ts';
import { describersFor } from '../host/describe.ts';
import { act, asPreview, fromBundle, guarded, httpPerform, mountsFor, previewGrant, renderMount, unservable, unverified, type CallRecord, type Context, type Installed, type Mount, type PageContext } from '../host/gateway.ts';
import { CallError } from '../host/http.ts';
import { originMatches } from '../host/pages.ts';
import { afterRun, describeTrigger, dueTriggers, eventTriggers, nextRun, pauseOrResume, runInstalledTrigger, SAFE_MODE_REASON, stateFor, stopReason, stoppable, triggerKey, unrunnable, type TriggerState } from '../host/runner.ts';
import { HOST, appModel } from '../host/surface.ts';
import type { ActivityReply, AuthoringConfig, ContentMessage, DriftEvent, Listed, MountInfo, OptionsMessage, OptionsReplies, PageMessage, PanelInfo, Reply, RunRecord } from './messages.ts';
import { createQueue } from './queue.ts';
import { chromeTabs, toTab } from './tabs.ts';
import '../host/a2ui.ts';

/**
 * The background script (service worker in Chrome, event page in Firefox):
 * the extension's gateway and store. It holds the surfaces (the apps', and
 * the browser's own) and the customizations the extension ships with, which
 * the options page approves, and answers the content scripts and the side
 * panel. It also keeps the activity log (every write and refusal, with undo),
 * and runs triggers when `alarms` or `tabs` events wake it. Nothing here
 * listens to web pages: the manifest has no externally_connectable and no
 * web-accessible resources, so only the extension's own content scripts
 * and pages reach it.
 *
 * Manifest V3 forbids generated code, so schemas are validated with the
 * cfworker engine instead of Ajv.
 */

setSchemaEngine(cfworkerEngine());

const PACKAGED = 'packaged';
const USER = 'user';
const ALARM = 'graft-triggers';
const RUNS_LIMIT = 100;

interface Packaged {
	surfaces: Surface[];
	bundles: CustomizationBundle[];
}

let packaged: Promise<Packaged> | undefined;

/** The surfaces and bundles shipped in the extension package (written by scripts/build-extension.ts). */
function loadPackaged(): Promise<Packaged> {
	packaged ??= (async () => {
		const read = async <T>(file: string) => (await (await fetch(browser.runtime.getURL(file))).json()) as T;
		return { surfaces: await read<Surface[]>('graft/surfaces.json'), bundles: await read<CustomizationBundle[]>('graft/customizations.json') };
	})();
	return packaged;
}

// Storage in order (./queue.ts): two changes at once never drop each other.
const queue = createQueue({ get: (key) => browser.storage.local.get(key), set: (items) => browser.storage.local.set(items) });
const { update, read } = queue;

async function stored(): Promise<Record<string, Installed>> {
	return read<Record<string, Installed>>('customizations', {});
}

async function store(customizations: Record<string, Installed>): Promise<void> {
	await update<Record<string, Installed>>('customizations', {}, () => customizations);
}

/**
 * Installs the packaged bundles that validate for a shipped surface. A
 * customization keeps its grants while its spec version is the same;
 * a new spec version waits for approval again.
 */
async function installPackaged(): Promise<void> {
	const { surfaces, bundles } = await loadPackaged();
	const candidates: Installed[] = [];
	for (const bundle of bundles) {
		for (const surface of surfaces) {
			const { installed, problems } = await fromBundle(bundle, surface, PACKAGED);
			if (!installed) {
				if (bundle.builds.some((b) => b.build.surface.hash === surface.hash)) {
					console.warn(`Graft: not installing "${bundle.title}":`, problems.join(' '));
				}
				continue;
			}
			candidates.push(installed);
		}
	}
	await update<Record<string, Installed>>('customizations', {}, (current) => {
		const next: Record<string, Installed> = { ...current };
		const shipped = new Set<string>();
		for (const installed of candidates) {
			shipped.add(installed.id);
			const previous = Object.hasOwn(next, installed.id) ? next[installed.id] : undefined;
			if (previous?.from === USER) {
				continue;
			}
			const keep = previous && previous.specHash === installed.specHash && previous.grant;
			next[installed.id] = keep
				? {
						...installed,
						grant: previous.grant,
						...(previous.triggerGrants ? { triggerGrants: previous.triggerGrants } : {}),
						...(previous.approvedAt ? { approvedAt: previous.approvedAt } : {}),
					}
				: installed;
		}
		// What an update of the extension withdrew, or ships in a form that no longer installs, goes with its grant.
		// User-installed customizations (`from: 'user'`) are never deleted by extension updates.
		for (const [id, installed] of Object.entries(next)) {
			if (installed.from === PACKAGED && !shipped.has(id)) {
				delete next[id];
			}
		}
		return next;
	});
	// Woken every 15 minutes to start the triggers that are due; schedules are at least an hour apart. Created
	// once: creating it again on every start of the service worker would push it back each time, and a busy
	// browser would never let it fire.
	if (surfaces.some((surface) => surface.triggers)) {
		// Apart from readiness: a scheduling failure must not stop the views and the options page from working.
		void scheduleTriggers();
	}
}

/** The alarm that starts due triggers; retried on the next start of the service worker if setting it failed. */
async function scheduleTriggers(): Promise<void> {
	try {
		if (!(await browser.alarms.get(ALARM))) {
			await browser.alarms.create(ALARM, { periodInMinutes: 15 });
		}
	} catch (error) {
		console.error('Graft: triggers cannot be scheduled:', error);
	}
}

let ready: Promise<void> | undefined;
const whenReady = () => (ready ??= installPackaged());

browser.runtime.onInstalled.addListener(() => {
	ready = installPackaged();
});

const appSurfaces = async () => (await loadPackaged()).surfaces.filter((surface) => surface.host === HOST);
const browserSurface = async () => (await loadPackaged()).surfaces.find((surface) => surface.host === CHROME);

async function surfaceFor(url: string): Promise<Surface | undefined> {
	return (await appSurfaces()).find((surface) => appModel(surface).app.origins.some((origin) => originMatches(origin, url)));
}

async function surfaceOf(installed: Installed): Promise<Surface | undefined> {
	return (await loadPackaged()).surfaces.find((surface) => surface.hash === installed.build.surface.hash);
}

async function recordDrift(event: Omit<DriftEvent, 'at'>): Promise<void> {
	await update<DriftEvent[]>('drift', [], (drift) => [...drift, { at: new Date().toISOString(), ...event }].slice(-50));
}

async function recordActivity(entry: Activity): Promise<void> {
	await update<Activity[]>('activity', [], (log) => appendActivity(log, entry));
}

/** The gateway's report of a call, into the activity log when it belongs there. */
function recorder(installed: Installed, surface: Surface, source: ActivitySource, origin?: string) {
	return (record: CallRecord) => {
		if (worthRecording(record)) {
			recordActivity(activityFrom(record, { customization: installed.id, title: installed.title, source, surface, ...(origin ? { origin } : {}) })).catch((error: unknown) => {
				// The call is done and is not repeated; what is lost is its entry (and its Undo), which is said here.
				console.error(`Graft: "${record.capability}" by ${installed.id} could not be added to the activity log:`, error);
			});
		}
	};
}

// Safe mode and previews -------------------------------------------------------------------------

/** How long a preview lasts once the person asks for it. */
const PREVIEW_MINUTES = 10;


/** Safe mode: nothing is served, previewed or run; the options page, approval and undo still work. */
const safeMode = () => read('safeMode', false);

interface Preview {
	/** When it ends, in ms since the epoch. */
	until: number;
	/** The spec version it was asked for: a new version needs asking again. */
	specHash: string;
}

/** The customizations the person asked to preview, and that are still being previewed. */
async function activePreviews(now: number = Date.now()): Promise<Map<string, Preview>> {
	const previews = await read<Record<string, Preview>>('previews', {});
	const customizations = await stored();
	// One read, kept with its entries: eligibility and the expiry shown come from the same snapshot.
	return new Map(
		Object.entries(previews).filter(([id, p]) => {
			const installed = Object.hasOwn(customizations, id) ? customizations[id] : undefined;
			return p.until > now && installed !== undefined && installed.specHash === p.specHash && !installed.grant;
		}),
	);
}

const titleOf = (m: Mount) => `${(m.installed.build.mount.title as string | undefined) ?? m.installed.title}${m.preview ? ' (preview)' : ''}`;

async function pageFor(url: string): Promise<{ surface: Surface; mounts: Mount[] } | undefined> {
	const surface = await surfaceFor(url);
	if (!surface) {
		return undefined;
	}
	if (await safeMode()) {
		return { surface, mounts: [] };
	}
	return { surface, mounts: await mountsFor(Object.values(await stored()), surface, url, new Set((await activePreviews()).keys())) };
}

/** An app page's context for one customization: calls to the page's origin, recorded as the person's. */
function appPage(surface: Surface, url: string, installed: Installed): PageContext {
	return {
		surface,
		url,
		fetch: (input, init) => fetch(input, init),
		onDrift: (capability, details) => void recordDrift({ kind: 'capability', symbol: capability, url, details }),
		onCall: recorder(installed, surface, { kind: 'view' }, new URL(url).origin),
	};
}

/** The side panel's context for one customization: the browser's tab functions. */
function panelContext(surface: Surface, installed: Installed): Context {
	return { surface, perform: tabsPerform(chromeTabs()), role: async () => undefined, onCall: recorder(installed, surface, { kind: 'view' }) };
}

/** The customizations served in the side panel. */
async function panelMounts(): Promise<{ surface: Surface; mounts: Mount[] } | undefined> {
	const surface = await browserSurface();
	if (!surface) {
		return undefined;
	}
	const mounts: Mount[] = [];
	if (await safeMode()) {
		return { surface, mounts };
	}
	const previews = await activePreviews();
	for (const installed of Object.values(await stored())) {
		const slot = installed.build.mount.slot;
		if (installed.build.surface.hash !== surface.hash || browserModel(surface).pages[slot] !== 'sidepanel.html') {
			continue;
		}
		if ((await unservable(installed, surface)) === undefined) {
			mounts.push({ installed, slot, props: {} });
		} else if (!installed.grant && previews.has(installed.id) && (await unverified(installed, surface)) === undefined) {
			mounts.push({ installed: asPreview(installed, surface), slot, props: {}, preview: true });
		}
	}
	return { surface, mounts };
}

const CONTENT_MESSAGES = new Set(['mounts', 'render', 'act', 'anchor']);

const stateOf = (state: unknown) => (typeof state === 'object' && state !== null && !Array.isArray(state) ? (state as Record<string, unknown>) : {});

async function fromContent(message: ContentMessage, url: string): Promise<unknown> {
	if (!CONTENT_MESSAGES.has(message.type)) {
		throw new Error('Unknown message.');
	}
	const found = await pageFor(url);
	if (!found) {
		return message.type === 'mounts' ? [] : Promise.reject(new Error('This page is not part of an app the extension knows.'));
	}
	const { surface, mounts } = found;
	if (message.type === 'mounts') {
		return mounts.map((m): MountInfo => ({ id: m.installed.id, title: titleOf(m), slot: m.slot, anchor: m.anchor!, ...(m.preview ? { preview: true } : {}) }));
	}
	if (message.type === 'anchor') {
		if (!mounts.some((m) => m.slot === message.slot) || (message.status !== 'moved' && message.status !== 'broken')) {
			throw new Error('No customization is mounted there.');
		}
		await recordDrift({ kind: 'slot', symbol: message.slot, url, details: [message.status, String(message.reason).slice(0, 500)] });
		return null;
	}
	const mount = mounts.find((m) => m.installed.id === message.id);
	if (!mount) {
		throw new Error('That customization is not on this page.');
	}
	const page = appPage(surface, url, mount.installed);
	const state = stateOf(message.state);
	if (message.type === 'render') {
		const rendered = await renderMount(page, mount, state);
		return { view: rendered.view, state: rendered.state };
	}
	if (message.type === 'act' && typeof message.key === 'string') {
		return act(page, mount, message.key, state);
	}
	throw new Error('Unknown message.');
}

async function fromPanel(message: Extract<PageMessage, { type: `panel-${string}` }>): Promise<unknown> {
	const found = await panelMounts();
	if (message.type === 'panel-mounts') {
		return (found?.mounts ?? []).map((m): PanelInfo => ({ id: m.installed.id, title: titleOf(m), ...(m.preview ? { preview: true } : {}) }));
	}
	const mount = found?.mounts.find((m) => m.installed.id === message.id);
	if (!found || !mount) {
		throw new Error('That customization is not in the side panel.');
	}
	const context = panelContext(found.surface, mount.installed);
	const state = stateOf(message.state);
	if (message.type === 'panel-render') {
		const rendered = await renderMount(context, mount, state);
		return { view: rendered.view, state: rendered.state };
	}
	if (message.type === 'panel-act' && typeof message.key === 'string') {
		return act(context, mount, message.key, state);
	}
	throw new Error('Unknown message.');
}

// Triggers ---------------------------------------------------------------------------------------

async function triggerStates(): Promise<Record<string, TriggerState>> {
	return read<Record<string, TriggerState>>('triggers', {});
}

async function recordRun(record: RunRecord): Promise<void> {
	await update<RunRecord[]>('runs', [], (runs) => [...runs, record].slice(-RUNS_LIMIT));
}

/** Runs one trigger now: on its schedule, because someone asked, or as a dry run that changes nothing. */
/** Triggers running now, by key: a trigger runs once at a time. */
const running = new Set<string>();

async function runTrigger(installed: Installed, surface: Surface, trigger: string, how: RunRecord['how'], now: number, subject?: unknown): Promise<RunRecord> {
	const key = triggerKey(installed.id, trigger);
	if (running.has(key)) {
		throw new Error('It is running already.');
	}
	running.add(key);
	try {
		return await runTriggerOnce(installed, surface, trigger, how, now, subject);
	} finally {
		running.delete(key);
	}
}

async function runTriggerOnce(installed: Installed, surface: Surface, trigger: string, how: RunRecord['how'], now: number, subject?: unknown): Promise<RunRecord> {
	const states = await triggerStates();
	const before = stateFor(installed, trigger, states);
	// Tabs "unused for more than N days" count to the run's clock.
	const tabs = tabsPerform(chromeTabs(), () => now);
	const { run, state } = await runInstalledTrigger({
		installed,
		surface,
		trigger,
		perform: stoppable(queue.exclusive, (peek) => stopReason(peek, installed, trigger, how), tabs),
		state: before,
		now,
		...(subject !== undefined ? { subject } : {}),
		dryRun: how === 'dry-run',
		onCall: recorder(installed, surface, { kind: 'trigger', trigger }),
	});
	if (how !== 'dry-run') {
		// Against the state stored now: a pause or resume saved while the run went on is kept.
		const key = triggerKey(installed.id, trigger);
		await update<Record<string, TriggerState>>('triggers', {}, (stored) => ({
			...stored,
			[key]: afterRun(Object.hasOwn(stored, key) ? stored[key] : undefined, state, before),
		}));
	}
	const record: RunRecord = { at: new Date(now).toISOString(), customization: installed.id, title: installed.title, trigger, how, run };
	await recordRun(record);
	return record;
}

/** Starts the triggers that are due; what an alarm does. */
async function tick(now: number = Date.now()): Promise<RunRecord[]> {
	await whenReady();
	if ((await read('triggersPaused', false)) || (await safeMode())) {
		return [];
	}
	const { surfaces } = await loadPackaged();
	const list = Object.values(await stored());
	const due = await dueTriggers(list, (installed) => surfaces.find((s) => s.hash === installed.build.surface.hash), await triggerStates(), now);
	const records: RunRecord[] = [];
	for (const { installed, surface, trigger } of due) {
		try {
			records.push(await runTrigger(installed, surface, trigger, 'schedule', now));
		} catch (error) {
			// Running already (started by hand): this tick leaves it alone.
			console.warn(`Graft: "${trigger}" of ${installed.id} not started:`, (error as Error).message);
		}
	}
	return records;
}

const pendingEvents = new Map<string, Array<{ eventName: 'tabs.on_created' | 'tabs.on_updated'; subject: Record<string, unknown>; now: number }>>();
const MAX_PENDING_EVENTS = 20;

/** Runs approved, unpaused event triggers matching a Chrome tab event, queueing events that arrive while a trigger is already running. */
async function fireEvent(eventName: 'tabs.on_created' | 'tabs.on_updated', tab: chrome.tabs.Tab, now: number = Date.now()): Promise<RunRecord[]> {
	await whenReady();
	if ((await read('triggersPaused', false)) || (await safeMode())) {
		return [];
	}
	const { surfaces } = await loadPackaged();
	const list = Object.values(await stored());
	const matching = await eventTriggers(list, (installed) => surfaces.find((s) => s.hash === installed.build.surface.hash), await triggerStates(), eventName, now);
	const subject = tabJson(toTab(tab));
	const records: RunRecord[] = [];
	for (const { installed, surface, trigger } of matching) {
		const key = `${installed.id}/${trigger}`;
		if (running.has(key)) {
			const queued = pendingEvents.get(key) ?? [];
			if (queued.length < MAX_PENDING_EVENTS) {
				queued.push({ eventName, subject, now });
				pendingEvents.set(key, queued);
			}
			continue;
		}
		await runEventAndDrain(installed, surface, trigger, eventName, now, subject, records);
	}
	return records;
}

async function runEventAndDrain(
	installed: Installed,
	surface: Surface,
	trigger: string,
	eventName: 'tabs.on_created' | 'tabs.on_updated',
	now: number,
	subject: Record<string, unknown>,
	records: RunRecord[],
): Promise<void> {
	const key = `${installed.id}/${trigger}`;
	let next: { eventName: 'tabs.on_created' | 'tabs.on_updated'; subject: Record<string, unknown>; now: number } | undefined = { eventName, subject, now };
	while (next) {
		try {
			records.push(await runTrigger(installed, surface, trigger, 'event', next.now, next.subject));
		} catch (error) {
			console.warn(`Graft: "${trigger}" of ${installed.id} on ${next.eventName} not started:`, (error as Error).message);
		}
		const queued = pendingEvents.get(key);
		if (!queued || queued.length === 0) {
			pendingEvents.delete(key);
			break;
		}
		if ((await read('triggersPaused', false)) || (await safeMode())) {
			pendingEvents.delete(key);
			break;
		}
		next = queued.shift();
	}
}

browser.alarms?.onAlarm.addListener((alarm) => {
	if (alarm.name === ALARM) {
		void tick();
	}
});

browser.tabs?.onCreated?.addListener((tab) => {
	if (typeof tab.id === 'number') {
		void fireEvent('tabs.on_created', tab);
	}
});

browser.tabs?.onUpdated?.addListener((_tabId, changeInfo, tab) => {
	if (typeof tab.id === 'number' && (changeInfo.status === 'complete' || changeInfo.title !== undefined || changeInfo.url !== undefined || changeInfo.pinned !== undefined)) {
		void fireEvent('tabs.on_updated', tab);
	}
});

// Undo -------------------------------------------------------------------------------------------

const undoing = new Set<string>();

/** Puts back what a logged write did, with the reverse its capability declares, as the person; once, however often it is asked. */
async function undo(id: string): Promise<Activity> {
	if (undoing.has(id)) {
		throw new Error('It is being undone.');
	}
	undoing.add(id);
	try {
		return await undoOnce(id);
	} finally {
		undoing.delete(id);
	}
}

async function undoOnce(id: string): Promise<Activity> {
	const log = await read<Activity[]>('activity', []);
	const entry = log.find((e) => e.id === id);
	const surface = entry ? (await loadPackaged()).surfaces.find((s) => s.hash === entry.surface) : undefined;
	const refused = undoRefusal(entry, surface);
	if (refused) {
		throw new Error(refused);
	}
	const reverse = entry!.undo!;
	const declared = surface!.capabilities[reverse.capability];
	const refusal = compileSchema(declared!.input as object)(reverse.input) ? undefined : new CallError('graft_invalid_input', `Invalid input for "${reverse.capability}".`);
	if (surface!.host === HOST && (!entry!.origin || !appModel(surface!).app.origins.some((origin) => originMatches(origin, `${entry!.origin}/`)))) {
		throw new Error('The app this was done in is not one the extension knows any more.');
	}
	const perform = surface!.host === CHROME ? tabsPerform(chromeTabs()) : httpPerform(entry!.origin!, (input, init) => fetch(input, init));
	const installed = { id: entry!.customization, title: entry!.title } as Installed;
	// Marked before the reverse runs: if saving its outcome fails afterwards, the entry is not offered again.
	const started = new Date().toISOString();
	// The mark is saved with the input shortened: if the worker stops before the outcome is saved, the entry cannot be
	// undone again and needs no full address. The full input stays in memory for the call, and is saved back only
	// after a refusal that changed nothing.
	await update<Activity[]>('activity', [], (current) => current.map((e) => (e.id === id ? { ...e, undo: { ...reverse, input: shownInput(reverse.input), started } } : e)));
	let error: string | undefined;
	let changed = true;
	try {
		await guarded(reverse.capability, declared, reverse.input, refusal, perform, { onCall: recorder(installed, surface!, { kind: 'undo', of: entry!.id }, entry!.origin) });
	} catch (caught) {
		error = (caught as Error).message;
		// Only a refusal known to change nothing lets it be tried again; anything else may have taken effect.
		changed = !changedNothing(caught);
	}
	// The full reverse input is kept only while the entry can still be undone: after a refusal that changed nothing.
	const kept = error && !changed ? reverse : { ...reverse, input: shownInput(reverse.input) };
	const done: Activity = { ...entry!, undo: { ...kept, ...(error ? { error, ...(changed ? { started } : {}) } : { done: new Date().toISOString() }) } };
	await update<Activity[]>('activity', [], (current) => current.map((e) => (e.id === id ? done : e)));
	if (error) {
		throw new Error(`It could not be undone: ${error}`);
	}
	return done;
}

// The options page -------------------------------------------------------------------------------

async function listed(now: number = Date.now()): Promise<Listed[]> {
	const customizations = await stored();
	const states = await triggerStates();
	const safe = await safeMode();
	const previewing = await activePreviews(now);
	const result: Listed[] = [];
	for (const installed of Object.values(customizations)) {
		const surface = await surfaceOf(installed);
		const unserved = surface ? await unservable(installed, surface) : 'The extension does not know this version of the app.';
		const blocked = safe && installed.grant ? (unserved ?? SAFE_MODE_REASON) : unserved;
		const canPreview = !installed.grant && surface !== undefined && (await unverified(installed, surface)) === undefined;
		const triggers = [];
		for (const id of Object.keys(installed.build.triggers ?? {})) {
			const described = describeTrigger(installed, surface, id);
			const state = stateFor(installed, id, states);
			const unrun = surface ? await unrunnable(installed, surface, id) : blocked;
			// Safe mode stops runs, not dry runs: the options page keeps Dry run when safe mode is all that blocks it.
			const why = unrun ?? (safe ? SAFE_MODE_REASON : undefined);
			const schedule = installed.build.triggers?.[id]?.schedule;
			const next = state.nextRun ?? (schedule && installed.approvedAt ? nextRun(schedule, Date.parse(installed.approvedAt), false) : undefined);
			triggers.push({
				id,
				...described,
				...(why ? { blocked: why } : {}),
				...(!unrun && safe ? { safeMode: true } : {}),
				...(state.paused ? { paused: state.paused.reason } : {}),
				...(state.lastRun ? { lastRun: new Date(state.lastRun).toISOString() } : {}),
				...(next && !why && !state.paused ? { nextRun: new Date(next).toISOString() } : {}),
			});
		}
		result.push({
			id: installed.id,
			specHash: installed.specHash,
			title: installed.title,
			from: installed.from,
			slot: surface?.slots[installed.build.mount.slot]?.title ?? installed.build.mount.slot,
			permissions: installed.manifest.permissions.map((scope) => ({ scope, title: surface?.scopes[scope]?.title ?? scope })),
			criteria: (validateSpec(installed.source).spec?.criteria ?? []).map((criterion) => {
				const checkDescribers = describersFor(installed.manifest.host);
				return {
					text: criterion.text,
					checks: installed.build.checks
						.filter((c) => c.criterion === criterion.id)
						.map((c) => {
							try {
								return describeCheck(c, checkDescribers);
							} catch {
								return `Checks "${criterion.id}".`;
							}
						}),
				};
			}),
			approved: installed.grant !== null,
			...(blocked ? { blocked } : {}),
			...(canPreview && !safe
				? {
						preview: {
							reads: previewGrant(installed, surface!).map((scope) => surface!.scopes[scope]?.title ?? scope),
							minutes: PREVIEW_MINUTES,
							...(previewing.has(installed.id) ? { until: new Date(previewing.get(installed.id)!.until).toISOString() } : {}),
						},
					}
				: {}),
			triggers,
			...(triggers.length > 0 && surface?.triggers?.identity ? { identity: surface.triggers.identity } : {}),
		});
	}
	return result;
}

async function activity(): Promise<ActivityReply> {
	const { surfaces } = await loadPackaged();
	const log = await read<Activity[]>('activity', []);
	return {
		// What the page needs to show, not the raw inputs: those stay in the service worker, for Undo.
		activity: [...log].reverse().map((full) => {
			const { input: _input, undo, ...entry } = full;
			return {
				...entry,
				...(undo ? { undo: { capability: undo.capability, ...(undo.done ? { done: undo.done } : {}), ...(undo.error ? { error: undo.error } : {}) } } : {}),
				text: describeActivity(full),
				canUndo: undoRefusal(full, surfaces.find((s) => s.hash === full.surface)) === undefined,
			};
		}),
		runs: [...(await read<RunRecord[]>('runs', []))].reverse(),
		paused: await read('triggersPaused', false),
		safeMode: await safeMode(),
	};
}

const DEFAULT_AUTHORING: AuthoringConfig = { provider: 'gemini', model: 'gemini-2.5-pro', apiKey: '' };

/** Validates a user-provided CustomizationBundle against installed surfaces and stores it unapproved (`from: 'user'`). */
async function installUserBundle(raw: unknown): Promise<{ id: string; title: string }> {
	let parsed: unknown = raw;
	if (typeof raw === 'string') {
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new Error('The bundle is not valid JSON.');
		}
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new Error('Not a customization bundle.');
	}
	const bundle = parsed as CustomizationBundle;
	const { surfaces } = await loadPackaged();
	const allProblems: string[] = [];
	for (const surface of surfaces) {
		const { installed, problems } = await fromBundle(bundle, surface, USER);
		if (installed) {
			// Always unapproved on install: human approval happens on the options page.
			const fresh: Installed = { ...installed, grant: null };
			let shadowedPackaged = false;
			await update<Record<string, Installed>>('customizations', {}, (latest) => {
				const existing = Object.hasOwn(latest, fresh.id) ? latest[fresh.id] : undefined;
				if (existing?.from === PACKAGED) {
					shadowedPackaged = true;
					return latest;
				}
				return { ...latest, [fresh.id]: fresh };
			});
			if (shadowedPackaged) {
				throw new Error(`"${fresh.id}" is shipped with the extension and cannot be replaced by a user bundle.`);
			}
			return { id: fresh.id, title: fresh.title };
		}
		allProblems.push(...problems);
	}
	const unique = [...new Set(allProblems)];
	throw new Error(unique.length > 0 ? unique.join(' ') : 'The bundle does not match any surface in this extension.');
}

/** Removes a user-installed customization and its preview/trigger state. */
async function removeUserCustomization(id: string): Promise<void> {
	let refusal: string | undefined;
	await update<Record<string, Installed>>('customizations', {}, (latest) => {
		const installed = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (!installed) {
			refusal = 'No such customization.';
			return latest;
		}
		if (installed.from !== USER) {
			refusal = 'Customizations shipped with the extension cannot be removed; revoke them instead.';
			return latest;
		}
		const { [id]: _removed, ...rest } = latest;
		return rest;
	});
	if (refusal) {
		throw new Error(refusal);
	}
	await update<Record<string, Preview>>('previews', {}, (previews) => {
		const { [id]: _removed, ...rest } = previews;
		return rest;
	});
	await update<Record<string, TriggerState>>('triggers', {}, (states) =>
		Object.fromEntries(Object.entries(states).filter(([key]) => !key.startsWith(`${id}/`))),
	);
}

type OptionsHandlers = {
	[K in OptionsMessage['type']]: (message: Extract<OptionsMessage, { type: K }>, now: number) => Promise<OptionsReplies[K]>;
};

async function requireInstalled(id: string): Promise<Installed> {
	const customizations = await stored();
	const installed = Object.hasOwn(customizations, id) ? customizations[id] : undefined;
	if (!installed) {
		throw new Error('No such customization.');
	}
	return installed;
}

async function approveOrRevoke(message: Extract<OptionsMessage, { type: 'approve' | 'revoke' }>, now: number): Promise<null> {
	const installed = await requireInstalled(message.id);
	// In the storage queue, on the map as it is then: two approvals at once must not drop each other.
	let staleApproval = false;
	await update<Record<string, Installed>>('customizations', {}, (latest) => {
		const current = Object.hasOwn(latest, message.id) ? latest[message.id] : undefined;
		if (!current) {
			return latest;
		}
		if (message.type === 'revoke') {
			const { approvedAt: _approvedAt, triggerGrants: _triggerGrants, ...rest } = current;
			return { ...latest, [message.id]: { ...rest, grant: null } };
		}
		if (typeof message.specHash === 'string' && message.specHash !== current.specHash) {
			staleApproval = true;
			return latest;
		}
		// The grants are what the spec asks for, as the person read it on the page: for its views, and for each trigger apart.
		const triggerGrants = Object.fromEntries(Object.entries(current.manifest.triggers ?? {}).map(([id, trigger]) => [id, [...trigger.permissions]]));
		return {
			...latest,
			[message.id]: { ...current, grant: [...current.manifest.permissions], ...(Object.keys(triggerGrants).length > 0 ? { triggerGrants } : {}), approvedAt: new Date(now).toISOString() },
		};
	});
	if (staleApproval) {
		throw new Error('This customization changed while the page was open. Reload and review the updated permissions before approving.');
	}
	if (message.type === 'approve') {
		// Approving ends its preview, once the approval is saved.
		await update<Record<string, Preview>>('previews', {}, (previews) => {
			const { [installed.id]: _previous, ...rest } = previews;
			return rest;
		});
	}
	return null;
}

const optionsHandlers: OptionsHandlers = {
	list: () => listed(),
	surfaces: async () => (await loadPackaged()).surfaces,
	'install-bundle': (message) => installUserBundle(message.bundle),
	remove: async (message) => {
		await removeUserCustomization(String(message.id));
		return null;
	},
	'authoring-config': () => read<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING),
	'save-authoring-config': (message) => {
		const patch = message.config ?? {};
		return update<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING, (current) => ({
			provider: patch.provider === 'anthropic' || patch.provider === 'openai' || patch.provider === 'gemini' ? patch.provider : current.provider,
			model: typeof patch.model === 'string' && patch.model.trim() ? patch.model.trim() : current.model,
			apiKey: typeof patch.apiKey === 'string' ? patch.apiKey.trim() : current.apiKey,
		}));
	},
	activity: () => activity(),
	undo: async (message) => {
		// The page redraws from the log; the entry itself, with the reverse call's input, stays here.
		await undo(String(message.entry));
		return null;
	},
	'safe-mode': async (message) => {
		await update('safeMode', false, () => message.on === true);
		return null;
	},
	'pause-all': async (message) => {
		await update('triggersPaused', false, () => message.paused === true);
		return null;
	},
	trigger: async (message, now) => {
		const installed = await requireInstalled(message.id);
		const surface = await surfaceOf(installed);
		const trigger = String(message.trigger);
		const triggers = installed.build.triggers;
		if (!surface || !triggers || !Object.hasOwn(triggers, trigger)) {
			throw new Error(`It has no trigger "${trigger}".`);
		}
		const state = stateFor(installed, trigger, await triggerStates());
		// Pause and resume change the state as it is stored when their turn in the queue comes, never a copy read
		// before: a run that saved meanwhile keeps its schedule and the targets it handled.
		if (message.op === 'pause' || message.op === 'resume') {
			const op = message.op;
			await update<Record<string, TriggerState>>('triggers', {}, (states) => pauseOrResume(states, installed, trigger, op, now));
			return null;
		}
		const why = await unrunnable(installed, surface, trigger);
		if (why) {
			throw new Error(why);
		}
		if (message.op === 'run' && (await safeMode())) {
			throw new Error(SAFE_MODE_REASON);
		}
		if (message.op === 'run' && state.paused) {
			throw new Error('It is paused: resume it first, or try a dry run.');
		}
		if (message.op === 'run' || message.op === 'dry-run') {
			return runTrigger(installed, surface, trigger, message.op === 'run' ? 'manual' : 'dry-run', now);
		}
		throw new Error('Unknown message.');
	},
	preview: async (message, now) => {
		const installed = await requireInstalled(message.id);
		if (message.on === true) {
			const surface = await surfaceOf(installed);
			const why = installed.grant ? 'It is approved already.' : (await safeMode()) ? SAFE_MODE_REASON : surface ? await unverified(installed, surface) : 'The extension does not know this version of the app.';
			if (why) {
				throw new Error(why);
			}
		}
		await update<Record<string, Preview>>('previews', {}, (previews) => {
			const { [installed.id]: _previous, ...rest } = previews;
			return message.on === true ? { ...rest, [installed.id]: { until: now + PREVIEW_MINUTES * 60_000, specHash: installed.specHash } } : rest;
		});
		return null;
	},
	approve: approveOrRevoke,
	revoke: approveOrRevoke,
};

async function fromOptions<M extends OptionsMessage>(message: M, now: number = Date.now()): Promise<OptionsReplies[M['type']]> {
	if (!Object.hasOwn(optionsHandlers, message.type)) {
		throw new Error('Unknown message.');
	}
	const handler = optionsHandlers[message.type] as unknown as (msg: M, now: number) => Promise<OptionsReplies[M['type']]>;
	return handler(message, now);
}

function isExtensionPage(senderUrl: string, page: 'options.html' | 'sidepanel.html'): boolean {
	try {
		const actual = new URL(senderUrl);
		const expected = new URL(browser.runtime.getURL(page));
		return (
			actual.origin === expected.origin &&
			actual.protocol === expected.protocol &&
			actual.host !== '' &&
			actual.host === expected.host &&
			actual.pathname === expected.pathname
		);
	} catch {
		return false;
	}
}

/** Answers a message from the extension's own content scripts and pages; anything else is refused. */
async function handle(message: unknown, sender: chrome.runtime.MessageSender): Promise<Reply<unknown>> {
	try {
		await whenReady();
		if (sender.id !== browser.runtime.id || typeof message !== 'object' || message === null) {
			throw new Error('Refused.');
		}
		const own = browser.runtime.getURL('');
		if (sender.url?.startsWith(own) && !sender.frameId) {
			if (isExtensionPage(sender.url, 'sidepanel.html')) {
				const type = String((message as { type?: unknown }).type);
				if (!type.startsWith('panel-')) {
					throw new Error('Refused.');
				}
				return { ok: true, value: await fromPanel(message as Extract<PageMessage, { type: `panel-${string}` }>) };
			}
			if (isExtensionPage(sender.url, 'options.html')) {
				return { ok: true, value: await fromOptions(message as OptionsMessage) };
			}
			throw new Error('Refused.');
		}
		// A content script in a top-level page; the URL is the browser's, not something the page says.
		if (!sender.tab || sender.frameId !== 0 || !sender.url) {
			throw new Error('Refused.');
		}
		return { ok: true, value: await fromContent(message as ContentMessage, sender.url) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

browser.runtime.onMessage.addListener((message, sender, reply) => {
	void handle(message, sender).then(reply);
	return true;
});

// The toolbar button opens the side panel (Chrome) or toggles the sidebar (Firefox).
if (browser.sidePanel?.setPanelBehavior) {
	void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
} else if (browser.sidebarAction?.toggle) {
	browser.action?.onClicked.addListener(() => {
		void browser.sidebarAction?.toggle().catch(() => {});
	});
}

/**
 * For the end-to-end tests and debugging from the service worker's own
 * console; not reachable from pages. `runTrigger`, `tick` and `fireEvent`
 * take a clock, so a test can run "a week later" without waiting a week.
 */
(globalThis as { graft?: unknown }).graft = {
	handle,
	stored,
	store,
	installPackaged,
	installUserBundle,
	tick,
	fireEvent,
	runTrigger: async (id: string, trigger: string, options: { now?: number; dryRun?: boolean } = {}) => {
		const customizations = await stored();
		const installed = Object.hasOwn(customizations, id) ? customizations[id] : undefined;
		const surface = installed ? await surfaceOf(installed) : undefined;
		const why = (await safeMode()) && !options.dryRun ? SAFE_MODE_REASON : installed && surface ? await unrunnable(installed, surface, trigger) : 'No such customization.';
		if (why) {
			throw new Error(why);
		}
		return runTrigger(installed!, surface!, trigger, options.dryRun ? 'dry-run' : 'manual', options.now ?? Date.now());
	},
};
