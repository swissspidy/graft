import {
	canonicalJson,
	compileSchema,
	createGuardTracker,
	describeChange,
	describeCheck,
	extractRefs,
	hashSpec,
	staticCheck,
	triggerCapabilities,
	triggerScopes,
	upgradeBuild,
	validateBuild,
	validateSpec,
	verificationProblem,
	type Build,
	type Capability,
	type CustomizationBundle,
	type GuardSnapshot,
	type Migration,
	type Spec,
	type SpecManifest,
	type Surface,
	type Verification,
} from '@swissspidy/graft-core';
import { CHROME, browserModel } from '../browser/surface.ts';
import { originScopedTabs, putStorageEntry, tabJson, tabsPerform, validateChromeInput, validateStorageKey } from '../browser/tabs.ts';
import { chromeA2UIFormat, extensionA2UIFormat } from '../host/a2ui.ts';
import { activityFrom, appendActivity, changedNothing, describeActivity, shownInput, undoRefusal, worthRecording, type Activity, type ActivitySource } from '../host/activity.ts';
import { describersFor } from '../host/describe.ts';
import {
	act,
	asPreview,
	fromBundle,
	guarded,
	httpPerform,
	mountsFor,
	previewGrant,
	renderMount,
	unservable,
	unverified,
	type CallRecord,
	type Context,
	type Installed,
	type Mount,
	type PageContext,
	type PreviousApproved,
	type SiteOfferRef,
	type StagedUpdate,
	type StagedUpdateReason,
} from '../host/gateway.ts';
import { CallError } from '../host/http.ts';
import {
	BUILD_CACHE_LIMIT,
	buildCacheKey,
	checkSiteBuildBounds,
	cleanOfferText,
	collectBuildLiteralUrls,
	COMPILE_INTENT_TTL_MS,
	decodeOfferText,
	fetchOfferBytes,
	isLoopbackOrigin,
	isSafeRecordKey,
	isSafeTriggerId,
	isSiteFrom,
	isTrustworthyOrigin,
	MAX_BUILD_CACHE_BYTES,
	MAX_BUNDLE_BYTES,
	MAX_INCOGNITO_SITE_INSTALLS,
	MAX_SITE_INSTALLS,
	MAX_SITE_SPEC_TITLE,
	MAX_SPEC_BYTES,
	normalizeOfferLinks,
	OfferError,
	pruneCompileIntents,
	putBuildCache,
	putCompileIntent,
	sameOrigin,
	siteCustomizationId,
	siteFrom,
	siteOriginOf,
	validateSiteSpec,
	verifyIntegrity,
	verifySiteBundle,
	type CachedBuild,
	type OfferKind,
	type RawOfferLink,
	type StagedCompileIntent,
} from '../host/offers.ts';
import { originMatches } from '../host/pages.ts';
import { afterRun, describeTrigger, dueTriggers, eventTriggers, nextRun, pauseOrResume, runInstalledTrigger, SAFE_MODE_REASON, stateFor, stopReason, stoppable, triggerKey, unrunnable, type TriggerState } from '../host/runner.ts';
import { HOST, appModel } from '../host/surface.ts';
import { verifyInChrome } from '../node/chrome-sandbox.ts';
import type {
	ActivityReply,
	AuthoringConfig,
	BuildCacheStats,
	CheckSiteUpdateReply,
	ContentMessage,
	CustomizationSourceReply,
	DriftEvent,
	Listed,
	ListedStaged,
	ListedStagedTrigger,
	ListedUpgrade,
	ManagedPolicy,
	MountInfo,
	OptionsMessage,
	OptionsReplies,
	PageMessage,
	PanelInfo,
	PanelMountsReply,
	PanelOfferAddReply,
	PanelOffersReply,
	Reply,
	RunRecord,
	SiteOfferInfo,
	UpgradeCustomizationReply,
} from './messages.ts';
import { checkDailyAiBudget, createAiCapabilities, reserveDailyAiBudget, type AiCapabilityUsage } from './ai.ts';
import { normalizeProviderBaseUrl } from './authoring.ts';
import { createQueue, type Storage } from './queue.ts';
import { checkOptionalPermission, chromeTabs, collectPageContext, cookieStoreIdOf, toTab, type ChromeTabsAiHooks, type ChromeTabsStorageHooks } from './tabs.ts';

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
 */

const PACKAGED = 'packaged';
const USER = 'user';
const ALARM = 'graft-triggers';
const RUNS_LIMIT = 100;
const SURFACE_HISTORY_LIMIT = 10;
const POLICY_SITE_OFFERS_REASON = 'Site-offered customizations are disabled by your organization’s policy.';
const POLICY_SAFE_MODE_REASON = 'Safe mode is enforced by your organization’s policy.';

interface Packaged {
	surfaces: Surface[];
	bundles: CustomizationBundle[];
}

interface SessionGrantRecord {
	grant: string[];
	triggerGrants?: Record<string, string[]>;
	approvedAt: string;
	specHash: string;
	buildHash: string;
}

interface SessionGrantEntry {
	active?: SessionGrantRecord;
	previous?: SessionGrantRecord;
}

interface TabContext {
	tabId?: number;
	incognito?: boolean;
	cookieStoreId?: string;
	windowId?: number;
}

const guardTracker = createGuardTracker();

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
const localStorageBackend: Storage = { get: (key) => browser.storage.local.get(key), set: (items) => browser.storage.local.set(items) };
const queue = createQueue(localStorageBackend);
const { update, read } = queue;

// Ephemeral session storage (browser.storage.session in Chrome 102+ / Firefox 115+,
// with an in-memory Map fallback for unit-test harnesses that only stub storage.local).
function createSessionStorage(): Storage {
	const area = browser.storage?.session;
	if (typeof area?.get === 'function' && typeof area?.set === 'function') {
		return {
			get: (key) => area.get(key),
			set: (items) => area.set(items),
		};
	}
	const memory = new Map<string, unknown>();
	return {
		async get(key) {
			return memory.has(key) ? { [key]: structuredClone(memory.get(key)) } : {};
		},
		async set(items) {
			for (const [k, v] of Object.entries(items)) {
				memory.set(k, structuredClone(v));
			}
		},
	};
}

const sessionStorageBackend: Storage = createSessionStorage();
const sessionQueue = createQueue(sessionStorageBackend);
const { update: updateSession, read: readSession } = sessionQueue;

interface StateLockContext {
	readLocal<T>(key: string, fallback: T): Promise<T>;
	writeLocal<T>(key: string, value: T): Promise<void>;
	readSession<T>(key: string, fallback: T): Promise<T>;
	writeSession<T>(key: string, value: T): Promise<void>;
}

/**
 * Serializes cross-storage state transitions touching `customizations` / `incognitoCustomizations`
 * and `sessionGrants`. Always acquires `queue` (outer) then `sessionQueue` (inner) so lock ordering
 * is strictly acyclic and deadlocks are impossible. Never triggers `storage.local` I/O unless `tx.*Local` is called.
 */
function withStateLock<T>(step: (tx: StateLockContext) => Promise<T>): Promise<T> {
	return queue.exclusive((peekLocal) =>
		sessionQueue.exclusive((peekSession) =>
			step({
				readLocal: peekLocal,
				writeLocal: (key, value) => localStorageBackend.set({ [key]: value }),
				readSession: peekSession,
				writeSession: (key, value) => sessionStorageBackend.set({ [key]: value }),
			}),
		),
	);
}

let guardsHydrated: Promise<void> | undefined;
let guardsHydrating = false;
let guardHydrationEpoch = 0;
const pendingResetKeys = new Set<string>();

function filterGuardSnapshot(raw: GuardSnapshot | undefined, predicate: (key: string) => boolean): GuardSnapshot {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return {};
	}
	return Object.fromEntries(Object.entries(raw).filter(([k]) => isSafeRecordKey(k) && predicate(k)));
}

function matchesGuardKeyPrefix(key: string, prefix: string): boolean {
	return key.startsWith(prefix) && !key.slice(prefix.length).includes(':');
}

function ensureGuardsHydrated(): Promise<void> {
	if (guardsHydrated) {
		return guardsHydrated;
	}
	const epoch = guardHydrationEpoch;
	guardsHydrating = true;
	pendingResetKeys.clear();
	guardsHydrated = withStateLock(async (tx) => {
		const [localSnap, sessionSnap] = await Promise.all([
			tx.readLocal<GuardSnapshot>('guardState', {}),
			tx.readSession<GuardSnapshot>('incognitoGuardState', {}),
		]);
		if (epoch !== guardHydrationEpoch) {
			return;
		}
		guardTracker.importState(filterGuardSnapshot(localSnap, (k) => k.startsWith('normal:') && !pendingResetKeys.has(k)));
		guardTracker.importState(filterGuardSnapshot(sessionSnap, (k) => k.startsWith('incognito:') && !pendingResetKeys.has(k)));
	})
		.catch((error) => {
			if (epoch === guardHydrationEpoch) {
				guardsHydrated = undefined;
			}
			throw error;
		})
		.finally(() => {
			if (epoch === guardHydrationEpoch) {
				guardsHydrating = false;
				pendingResetKeys.clear();
			}
		});
	return guardsHydrated;
}

async function persistGuardState(incognito: boolean): Promise<void> {
	await withStateLock(async (tx) => {
		if (incognito) {
			await tx.writeSession('incognitoGuardState', guardTracker.exportState((k) => k.startsWith('incognito:')));
		} else {
			await tx.writeLocal('guardState', guardTracker.exportState((k) => k.startsWith('normal:')));
		}
	});
}

async function removeGuardStateInLock(tx: StateLockContext, prefix: string, incognito: boolean): Promise<void> {
	for (const key of Object.keys(guardTracker.exportState((k) => matchesGuardKeyPrefix(k, prefix)))) {
		guardTracker.clearHistory(key);
	}
	const current = incognito
		? await tx.readSession<GuardSnapshot>('incognitoGuardState', {})
		: await tx.readLocal<GuardSnapshot>('guardState', {});
	const filtered = Object.fromEntries(Object.entries(current).filter(([k]) => !matchesGuardKeyPrefix(k, prefix)));
	if (Object.keys(filtered).length !== Object.keys(current).length) {
		if (incognito) {
			await tx.writeSession('incognitoGuardState', filtered);
		} else {
			await tx.writeLocal('guardState', filtered);
		}
	}
}

function withoutSessionGrant(
	current: Record<string, SessionGrantEntry>,
	id: string,
	which: 'all' | 'active' | 'previous' = 'all',
): Record<string, SessionGrantEntry> {
	if (!Object.hasOwn(current, id)) {
		return current;
	}
	if (which === 'all') {
		const { [id]: _removed, ...rest } = current;
		return rest;
	}
	const entry = current[id]!;
	const nextEntry: SessionGrantEntry =
		which === 'active'
			? { ...(entry.previous ? { previous: entry.previous } : {}) }
			: { ...(entry.active ? { active: entry.active } : {}) };
	if (!nextEntry.active && !nextEntry.previous) {
		const { [id]: _removed, ...rest } = current;
		return rest;
	}
	return { ...current, [id]: nextEntry };
}

let managedPolicyInFlight: Promise<ManagedPolicy> | undefined;
let managedPolicyGeneration = 0;
const hasManagedOnChanged = typeof browser.storage?.onChanged?.addListener === 'function';

if (hasManagedOnChanged) {
	browser.storage.onChanged.addListener((_changes, area) => {
		if (area === 'managed') {
			managedPolicyGeneration += 1;
			managedPolicyInFlight = undefined;
		}
	});
}

const MAX_MANAGED_POLICY_RETRIES = 5;

function readManagedPolicy(): Promise<ManagedPolicy> {
	return readManagedPolicyAttempt(0);
}

function readManagedPolicyAttempt(attempt: number): Promise<ManagedPolicy> {
	if (typeof browser.storage?.managed?.get !== 'function') {
		return Promise.resolve({ disableSiteOffers: false, safeMode: false });
	}
	if (managedPolicyInFlight) {
		return managedPolicyInFlight.then((policy) => ({ ...policy }));
	}
	const generation = managedPolicyGeneration;
	let settled = false;
	let pending: Promise<ManagedPolicy> | undefined;
	pending = (async (): Promise<ManagedPolicy> => {
		try {
			const raw = (await browser.storage.managed.get(['disableSiteOffers', 'safeMode'])) as Record<string, unknown> | undefined;
			const policy: ManagedPolicy = {
				disableSiteOffers: raw?.disableSiteOffers === true,
				safeMode: raw?.safeMode === true,
			};
			if (hasManagedOnChanged && managedPolicyGeneration !== generation) {
				if (managedPolicyInFlight === pending) {
					managedPolicyInFlight = undefined;
				}
				if (attempt < MAX_MANAGED_POLICY_RETRIES) {
					return readManagedPolicyAttempt(attempt + 1);
				}
				return { disableSiteOffers: true, safeMode: true };
			}
			return policy;
		} catch {
			if (hasManagedOnChanged && managedPolicyGeneration !== generation) {
				if (managedPolicyInFlight === pending) {
					managedPolicyInFlight = undefined;
				}
				if (attempt < MAX_MANAGED_POLICY_RETRIES) {
					return readManagedPolicyAttempt(attempt + 1);
				}
				return { disableSiteOffers: true, safeMode: true };
			}
			// Firefox rejects storage.managed.get() when no native managed policy manifest is installed.
			return { disableSiteOffers: false, safeMode: false };
		} finally {
			settled = true;
			if (managedPolicyInFlight === pending) {
				managedPolicyInFlight = undefined;
			}
		}
	})();
	if (!settled && managedPolicyGeneration === generation) {
		managedPolicyInFlight = pending;
	}
	return pending.then((policy) => ({ ...policy }));
}

function hydrateInstalled(item: Installed, sessionGrants: Record<string, SessionGrantEntry>): Installed {
	if (item.incognito) {
		return item;
	}
	const sg = Object.hasOwn(sessionGrants, item.id) ? sessionGrants[item.id] : undefined;
	let next = item;
	if (item.grantScope === 'session') {
		const active = sg?.active;
		if (active && active.specHash === item.specHash && active.buildHash === (item.verification.build ?? '')) {
			next = {
				...next,
				grant: [...active.grant],
				approvedAt: active.approvedAt,
				...(active.triggerGrants ? { triggerGrants: active.triggerGrants } : {}),
			};
		} else {
			const { approvedAt: _a, triggerGrants: _t, ...rest } = next;
			next = { ...rest, grant: null };
		}
	}
	if (next.previous?.grantScope === 'session') {
		const prev = sg?.previous;
		if (prev && prev.specHash === next.previous.specHash && prev.buildHash === (next.previous.verification.build ?? '')) {
			next = {
				...next,
				previous: {
					...next.previous,
					grant: [...prev.grant],
					approvedAt: prev.approvedAt,
					...(prev.triggerGrants ? { triggerGrants: prev.triggerGrants } : {}),
				},
			};
		} else {
			next = {
				...next,
				previous: {
					...next.previous,
					grant: [],
				},
			};
		}
	}
	return next;
}

/** Strips any session-scoped grants before writing an Installed record to persistent storage.local. */
function stripSessionGrantForDisk(item: Installed): Installed {
	let next = item;
	if (next.grantScope === 'session') {
		const { approvedAt: _a, triggerGrants: _t, ...rest } = next;
		next = { ...rest, grant: null };
	}
	if (next.previous?.grantScope === 'session') {
		const { approvedAt: _a, triggerGrants: _t, ...prevRest } = next.previous;
		next = { ...next, previous: { ...prevRest, grant: [] } };
	}
	return next;
}

async function localStored(): Promise<Record<string, Installed>> {
	return withStateLock(async (tx) => {
		const raw = await tx.readLocal<Record<string, Installed>>('customizations', {});
		const sessionGrants = await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		return Object.fromEntries(
			Object.entries(raw)
				.filter(([id]) => Object.hasOwn(raw, id) && isSafeRecordKey(id))
				.map(([id, item]) => [id, hydrateInstalled(item, sessionGrants)]),
		);
	});
}

async function incognitoStored(): Promise<Record<string, Installed>> {
	const raw = await readSession<Record<string, Installed>>('incognitoCustomizations', {});
	return Object.fromEntries(Object.entries(raw).filter(([id]) => Object.hasOwn(raw, id) && isSafeRecordKey(id)));
}

async function stored(): Promise<Record<string, Installed>> {
	return localStored();
}

async function store(customizations: Record<string, Installed>): Promise<void> {
	const persisted = Object.fromEntries(
		Object.entries(customizations)
			.filter(([id, item]) => Object.hasOwn(customizations, id) && isSafeRecordKey(id) && !item.incognito)
			.map(([id, item]) => [id, stripSessionGrantForDisk(item)]),
	);
	await update<Record<string, Installed>>('customizations', {}, () => persisted);
}

/**
 * Installs the packaged bundles that validate for a shipped surface. A
 * customization keeps its grants while its spec version is the same;
 * a new spec version waits for approval again.
 */
async function installPackaged(): Promise<void> {
	const { surfaces, bundles } = await loadPackaged();
	// Record shipped surfaces in a bounded history so older builds without `surfaceSnapshot` can still run staticCheck/upgradeBuild.
	await update<Record<string, Surface>>('surfaceHistory', {}, (current) => {
		const entries = Object.entries(current);
		for (const surface of surfaces) {
			if (!surface.hash) {
				continue;
			}
			const existingIndex = entries.findIndex(([hash]) => hash === surface.hash);
			if (existingIndex >= 0) {
				entries.splice(existingIndex, 1);
			}
			entries.push([surface.hash, surface]);
		}
		return Object.fromEntries(entries.slice(-SURFACE_HISTORY_LIMIT));
	});
	const candidates: Array<{ installed: Installed; surface: Surface }> = [];
	for (const bundle of bundles) {
		for (const surface of surfaces) {
			const { installed, problems } = await fromBundle(bundle, surface, PACKAGED);
			if (!installed) {
				if (bundle.builds.some((b) => b.build.surface.hash === surface.hash)) {
					console.warn(`Graft: not installing "${bundle.title}":`, problems.join(' '));
				}
				continue;
			}
			candidates.push({ installed, surface });
		}
	}
	await update<Record<string, Installed>>('customizations', {}, (current) => {
		const next: Record<string, Installed> = { ...current };
		const shipped = new Set<string>();
		for (const { installed, surface } of candidates) {
			shipped.add(installed.id);
			const previous = Object.hasOwn(next, installed.id) ? next[installed.id] : undefined;
			if (previous?.from === USER || isSiteFrom(previous?.from)) {
				continue;
			}
			const keep = previous && previous.specHash === installed.specHash && previous.grant;
			next[installed.id] = keep
				? {
						...installed,
						surfaceSnapshot: surface,
						grant: previous.grant,
						...(previous.triggerGrants ? { triggerGrants: previous.triggerGrants } : {}),
						...(previous.approvedAt ? { approvedAt: previous.approvedAt } : {}),
					}
				: { ...installed, surfaceSnapshot: surface };
		}
		// What an update of the extension withdrew, or ships in a form that no longer installs, goes with its grant.
		// User-installed and site-offered customizations are never deleted by extension updates.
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

/** Exact-hash surface lookup for fail-closed serving, preview, triggers, and rollback. */
async function surfaceOf(installed: Installed): Promise<Surface | undefined> {
	return (await loadPackaged()).surfaces.find((surface) => surface.hash === installed.build.surface.hash);
}

/** Target current surface for an installed customization's host (used for upgrade detection and upgradeBuild). */
async function targetSurfaceFor(installed: Installed): Promise<Surface | undefined> {
	const exact = await surfaceOf(installed);
	if (exact) {
		return exact;
	}
	if (installed.manifest.host === CHROME) {
		return browserSurface();
	}
	return (await appSurfaces()).find((surface) => surface.host === installed.manifest.host);
}

async function recordDrift(event: Omit<DriftEvent, 'at'>): Promise<void> {
	await update<DriftEvent[]>('drift', [], (drift) => [...drift, { at: new Date().toISOString(), ...event }].slice(-50));
}

async function recordActivity(entry: Activity): Promise<void> {
	if (entry.incognito) {
		await updateSession<Activity[]>('incognitoActivity', [], (log) => appendActivity(log, entry));
		return;
	}
	await update<Activity[]>('activity', [], (log) => appendActivity(log, entry));
}

/** The gateway's report of a call, into the activity log when it belongs there. */
function recorder(installed: Installed, surface: Surface, source: ActivitySource, origin?: string, tabCtx?: TabContext) {
	const incognito = Boolean(tabCtx?.incognito || installed.incognito);
	const cookieStoreId = tabCtx?.cookieStoreId;
	const windowId = typeof tabCtx?.windowId === 'number' ? tabCtx.windowId : undefined;
	return (record: CallRecord) => {
		if (worthRecording(record)) {
			recordActivity(
				activityFrom(record, {
					customization: installed.id,
					title: installed.title,
					source,
					surface,
					...(origin ? { origin } : {}),
					...(incognito ? { incognito: true } : {}),
					...(cookieStoreId ? { cookieStoreId } : {}),
					...(windowId !== undefined ? { windowId } : {}),
				}),
			).catch((error: unknown) => {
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
const safeMode = async (): Promise<boolean> => (await read('safeMode', false)) || (await readManagedPolicy()).safeMode;

interface Preview {
	/** When it ends, in ms since the epoch. */
	until: number;
	/** The spec version it was asked for: a new version needs asking again. */
	specHash: string;
	/** The verified build hash it was asked for: a swapped build of the same spec needs asking again. */
	buildHash?: string;
}

/** The customizations the person asked to preview, and that are still being previewed. */
async function activePreviews(now: number = Date.now(), incognito = false): Promise<Map<string, Preview>> {
	const previews = incognito
		? await readSession<Record<string, Preview>>('incognitoPreviews', {})
		: await read<Record<string, Preview>>('previews', {});
	const customizations = incognito ? await incognitoStored() : await localStored();
	// One read, kept with its entries: eligibility and the expiry shown come from the same snapshot.
	return new Map(
		Object.entries(previews).filter(([id, p]) => {
			const installed = Object.hasOwn(customizations, id) ? customizations[id] : undefined;
			if (!installed || p.until <= now || installed.specHash !== p.specHash || installed.grant) {
				return false;
			}
			if (
				(p.buildHash !== undefined || isSiteFrom(installed.from) || installed.origin !== undefined) &&
				installed.verification.build !== p.buildHash
			) {
				return false;
			}
			return true;
		}),
	);
}

async function clearPreviewInLock(tx: StateLockContext, id: string, incognito: boolean): Promise<void> {
	if (incognito) {
		const previews = await tx.readSession<Record<string, Preview>>('incognitoPreviews', {});
		if (!Object.hasOwn(previews, id)) {
			return;
		}
		const { [id]: _previous, ...rest } = previews;
		await tx.writeSession('incognitoPreviews', rest);
		return;
	}
	const previews = await tx.readLocal<Record<string, Preview>>('previews', {});
	if (!Object.hasOwn(previews, id)) {
		return;
	}
	const { [id]: _previous, ...rest } = previews;
	await tx.writeLocal('previews', rest);
}

const titleOf = (m: Mount) => {
	// For site-offered customizations, always use the capped spec title rather than build.mount.title (ADR 0021).
	const base =
		isSiteFrom(m.installed.from) || m.installed.origin !== undefined
			? (cleanOfferText(m.installed.title, MAX_SITE_SPEC_TITLE) ?? m.installed.id)
			: ((m.installed.build.mount.title as string | undefined) ?? m.installed.title);
	return `${base}${m.preview ? ' (preview)' : ''}`;
};

async function pageFor(url: string): Promise<{ surface: Surface; mounts: Mount[] } | undefined> {
	const surface = await surfaceFor(url);
	if (!surface) {
		return undefined;
	}
	if (await safeMode()) {
		return { surface, mounts: [] };
	}
	return { surface, mounts: await mountsFor(Object.values(await localStored()), surface, url, new Set((await activePreviews()).keys())) };
}

/** An app page's context for one customization: calls to the page's origin, recorded as the person's. */
function appPage(surface: Surface, url: string, installed: Installed): PageContext {
	return {
		surface,
		url,
		fetch: (input, init) => fetch(input, init),
		onDrift: (capability, details) => void recordDrift({ kind: 'capability', symbol: capability, url, details }),
		onCall: recorder(installed, surface, { kind: 'view' }, parseWebOrigin(url)),
	};
}

const OPTIONAL_PERMISSION_CAPABILITY: Record<string, { permission: string; feature: string; apiCheck: () => boolean }> = {
	'idle.state': { permission: 'idle', feature: 'Idle state', apiCheck: () => typeof browser.idle?.queryState === 'function' },
	'notifications.notify': { permission: 'notifications', feature: 'Browser notifications', apiCheck: () => typeof browser.notifications?.create === 'function' },
	'reading-list.list': { permission: 'readingList', feature: 'Reading list', apiCheck: () => typeof browser.readingList?.query === 'function' },
	'reading-list.add': { permission: 'readingList', feature: 'Reading list', apiCheck: () => typeof browser.readingList?.addEntry === 'function' },
	'reading-list.remove': { permission: 'readingList', feature: 'Reading list', apiCheck: () => typeof browser.readingList?.removeEntry === 'function' },
	'history.search': { permission: 'history', feature: 'Browsing history', apiCheck: () => typeof browser.history?.search === 'function' },
};

const AI_CAPABILITIES = new Set(['ai.classify', 'ai.extract', 'ai.summarize']);

function chromePreflight(installed: Installed, incognito: boolean): (name: string, declared: Capability) => Promise<void> {
	const originKey = siteOriginOf(installed) ?? 'user';
	return async (name) => {
		if (Object.hasOwn(OPTIONAL_PERMISSION_CAPABILITY, name)) {
			const spec = OPTIONAL_PERMISSION_CAPABILITY[name]!;
			await checkOptionalPermission(spec.permission, spec.apiCheck(), spec.feature);
		}
		if (AI_CAPABILITIES.has(name)) {
			const [config, localUsage, sessionUsage] = await withStateLock(async (tx) => [
				await tx.readLocal<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING),
				await tx.readLocal<AiCapabilityUsage | undefined>('aiCapabilityUsage', undefined),
				await tx.readSession<AiCapabilityUsage | undefined>('incognitoAiCapabilityUsage', undefined),
			] as const);
			if (!config.apiKey.trim()) {
				throw new CallError('graft_ai_not_configured', 'Configure an AI provider API key in Graft Options before using AI capabilities.');
			}
			const primary = incognito ? sessionUsage : localUsage;
			const secondary = incognito ? localUsage : sessionUsage;
			const budget = checkDailyAiBudget(primary, originKey, Date.now(), { secondary });
			if (!budget.allowed) {
				throw new CallError('graft_ai_budget_exceeded', budget.reason ?? 'Daily AI capability budget exceeded.');
			}
		}
	};
}

function customizationStorageHooks(installed: Installed, incognito: boolean): ChromeTabsStorageHooks {
	const id = installed.id;
	const keyName = incognito ? 'incognitoCustomizationState' : 'customizationState';
	const readMap = () =>
		incognito
			? readSession<Record<string, Record<string, unknown>>>(keyName, {})
			: read<Record<string, Record<string, unknown>>>(keyName, {});
	const updateMap = (fn: (current: Record<string, Record<string, unknown>>) => Record<string, Record<string, unknown>>) =>
		incognito ? updateSession<Record<string, Record<string, unknown>>>(keyName, {}, fn) : update<Record<string, Record<string, unknown>>>(keyName, {}, fn);

	return {
		async get(key) {
			const safeKey = validateStorageKey(key);
			const all = await readMap();
			const bag = Object.hasOwn(all, id) ? all[id] : undefined;
			if (!bag || !Object.hasOwn(bag, safeKey)) {
				return { key: safeKey, value: null, found: false };
			}
			return { key: safeKey, value: bag[safeKey] ?? null, found: true };
		},
		async set(key, value) {
			let result: { key: string; value: unknown } | undefined;
			await updateMap((all) => {
				const bag = Object.hasOwn(all, id) && all[id] ? all[id]! : {};
				const updated = putStorageEntry(bag, key, value);
				result = { key: updated.key, value: updated.value };
				return { ...all, [id]: updated.next };
			});
			return result!;
		},
		async delete(key) {
			const safeKey = validateStorageKey(key);
			let deleted = false;
			await updateMap((all) => {
				const bag = Object.hasOwn(all, id) ? all[id] : undefined;
				if (!bag || !Object.hasOwn(bag, safeKey)) {
					return all;
				}
				deleted = true;
				const { [safeKey]: _removed, ...rest } = bag;
				return { ...all, [id]: rest };
			});
			return { key: safeKey, deleted };
		},
	};
}

function aiHooksFor(installed: Installed, incognito: boolean): ChromeTabsAiHooks {
	const originKey = siteOriginOf(installed) ?? 'user';
	return createAiCapabilities({
		readConfig: () => read<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING),
		reserveBudget: async (now) =>
			withStateLock(async (tx) => {
				const localUsage = await tx.readLocal<AiCapabilityUsage | undefined>('aiCapabilityUsage', undefined);
				const sessionUsage = await tx.readSession<AiCapabilityUsage | undefined>('incognitoAiCapabilityUsage', undefined);
				const primary = incognito ? sessionUsage : localUsage;
				const secondary = incognito ? localUsage : sessionUsage;
				const outcome = reserveDailyAiBudget(primary, originKey, now, { secondary });
				if (outcome.allowed) {
					if (incognito) {
						await tx.writeSession('incognitoAiCapabilityUsage', outcome.next);
					} else {
						await tx.writeLocal('aiCapabilityUsage', outcome.next);
					}
				}
				return { allowed: outcome.allowed, ...(outcome.reason ? { reason: outcome.reason } : {}) };
			}),
	});
}

/** The browser's tab API for one customization: scoped to its offering origin + incognito/container context when site-offered (ADR 0021). */
function tabsFor(installed: Installed, tabCtx?: TabContext) {
	const isSite = isSiteFrom(installed.from) || installed.origin !== undefined;
	const origin = isSite ? (siteOriginOf(installed) ?? '') : undefined;
	const effectiveIncognito = installed.incognito ? true : tabCtx?.incognito;
	const isIncognito = Boolean(effectiveIncognito);
	const tabsApi = chromeTabs({
		...(typeof tabCtx?.tabId === 'number' ? { tabId: tabCtx.tabId } : {}),
		...(typeof tabCtx?.windowId === 'number' ? { windowId: tabCtx.windowId } : {}),
		...(effectiveIncognito !== undefined ? { incognito: effectiveIncognito } : {}),
		...(tabCtx?.cookieStoreId ? { cookieStoreId: tabCtx.cookieStoreId } : {}),
		...(origin ? { origin } : {}),
		storage: customizationStorageHooks(installed, isIncognito),
		ai: aiHooksFor(installed, isIncognito),
	});
	if (isSite) {
		return originScopedTabs(tabsApi, origin ?? '', {
			allowedUrls: collectBuildLiteralUrls(installed.build),
			grantedScopes: new Set(installed.grant ?? []),
			...(effectiveIncognito !== undefined ? { incognito: effectiveIncognito } : {}),
			...(tabCtx?.cookieStoreId ? { cookieStoreId: tabCtx.cookieStoreId } : {}),
		});
	}
	return tabsApi;
}

/** The side panel's context for one customization: the browser's capability functions + guards. */
function panelContext(surface: Surface, installed: Installed, tabCtx?: TabContext, userActivated = false): Context {
	const origin = siteOriginOf(installed);
	const isIncognito = Boolean(installed.incognito || tabCtx?.incognito);
	return {
		surface,
		perform: tabsPerform(tabsFor(installed, tabCtx)),
		role: async () => undefined,
		onCall: recorder(installed, surface, { kind: 'view' }, origin, tabCtx),
		guards: guardTracker,
		guardKeyPrefix: isIncognito ? `incognito:${installed.id}` : `normal:${installed.id}`,
		beforeGuardCheck: () => ensureGuardsHydrated(),
		onGuardAdmitted: () => persistGuardState(isIncognito),
		preflight: chromePreflight(installed, isIncognito),
		validateInput: (name, _declared, input) => validateChromeInput(name, input),
		userActivated,
	};
}

/** The customizations served in the side panel, filtered by incognito context and enterprise policy. */
async function panelMounts(incognito = false): Promise<{ surface: Surface; mounts: Mount[] } | undefined> {
	const surface = await browserSurface();
	if (!surface) {
		return undefined;
	}
	const mounts: Mount[] = [];
	const policy = await readManagedPolicy();
	if (policy.safeMode || (await read('safeMode', false))) {
		return { surface, mounts };
	}
	const localList = Object.values(await localStored());
	const localPreviews = await activePreviews(Date.now(), false);
	const incognitoList = incognito ? Object.values(await incognitoStored()) : [];
	const incognitoPreviews = incognito ? await activePreviews(Date.now(), true) : new Map<string, Preview>();

	const candidates: Array<{ installed: Installed; previews: Map<string, Preview> }> = [];
	for (const installed of localList) {
		const isSite = isSiteFrom(installed.from) || installed.origin !== undefined;
		if (isSite && (incognito || policy.disableSiteOffers)) {
			continue;
		}
		candidates.push({ installed, previews: localPreviews });
	}
	if (incognito && !policy.disableSiteOffers) {
		for (const installed of incognitoList) {
			candidates.push({ installed, previews: incognitoPreviews });
		}
	}

	for (const { installed, previews } of candidates) {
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
	const type = (message as { type?: unknown }).type;
	if (typeof type !== 'string' || !CONTENT_MESSAGES.has(type)) {
		throw new Error('Unknown message.');
	}
	const found = await pageFor(url);
	if (!found) {
		return type === 'mounts' ? [] : Promise.reject(new Error('This page is not part of an app the extension knows.'));
	}
	const { surface, mounts } = found;
	if (type === 'mounts') {
		return mounts.map((m): MountInfo => ({ id: m.installed.id, title: titleOf(m), slot: m.slot, anchor: m.anchor!, ...(m.preview ? { preview: true } : {}) }));
	}
	if (type === 'anchor') {
		const slot = (message as { slot?: unknown }).slot;
		const status = (message as { status?: unknown }).status;
		const reason = (message as { reason?: unknown }).reason;
		if (typeof slot !== 'string' || !mounts.some((m) => m.slot === slot) || (status !== 'moved' && status !== 'broken')) {
			throw new Error('No customization is mounted there.');
		}
		await recordDrift({
			kind: 'slot',
			symbol: slot,
			url,
			details: [status, typeof reason === 'string' ? reason.slice(0, 500) : ''],
		});
		return null;
	}
	const id = (message as { id?: unknown }).id;
	const rawState = (message as { state?: unknown }).state;
	const key = type === 'act' ? (message as { key?: unknown }).key : undefined;
	const mount = typeof id === 'string' ? mounts.find((m) => m.installed.id === id) : undefined;
	if (!mount) {
		throw new Error('That customization is not on this page.');
	}
	const page = appPage(surface, url, mount.installed);
	const state = stateOf(rawState);
	if (type === 'render') {
		const rendered = await renderMount(page, mount, state);
		return { view: rendered.view, state: rendered.state };
	}
	if (type === 'act' && typeof key === 'string') {
		return act(page, mount, key, state);
	}
	throw new Error('Unknown message.');
}

async function resolvePanelTab(requestedTabId: number | undefined, sender: chrome.runtime.MessageSender): Promise<chrome.tabs.Tab | undefined> {
	const senderTab = sender.tab;
	const senderIncognito = Boolean(senderTab?.incognito);
	if (requestedTabId !== undefined) {
		if (typeof requestedTabId !== 'number' || !Number.isInteger(requestedTabId) || requestedTabId < 0) {
			return undefined;
		}
		if (typeof browser.tabs?.get !== 'function') {
			return undefined;
		}
		try {
			const tab = await browser.tabs.get(requestedTabId);
			if (senderIncognito && !tab.incognito) {
				return undefined;
			}
			return tab;
		} catch {
			return undefined;
		}
	}
	if (senderTab) {
		if (typeof browser.tabs?.query !== 'function' || typeof senderTab.windowId !== 'number') {
			return senderTab;
		}
		try {
			const tabs = await browser.tabs.query({ windowId: senderTab.windowId });
			const sameMode = tabs.filter((t) => Boolean(t.incognito) === senderIncognito);
			const active = sameMode.find((t) => t.active);
			if (active && isWebUrl(active.url)) {
				return active;
			}
			if (active && active.id !== senderTab.id) {
				return active;
			}
			const web = sameMode
				.filter((t) => typeof t.id === 'number' && isWebUrl(t.url))
				.sort((a, b) => ((b as { lastAccessed?: number }).lastAccessed ?? 0) - ((a as { lastAccessed?: number }).lastAccessed ?? 0));
			return web[0] ?? active ?? senderTab;
		} catch {
			return senderTab;
		}
	}
	if (typeof browser.tabs?.query !== 'function') {
		return undefined;
	}
	const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
	return active;
}

async function fromPanel(type: string, message: Extract<PageMessage, { type: `panel-${string}` }>, sender: chrome.runtime.MessageSender): Promise<unknown> {
	if (type === 'panel-offers') {
		const tabId = (message as { tabId?: number }).tabId;
		return scanOffers(tabId, sender);
	}
	if (type === 'panel-offer-add') {
		return addOffer(message as Extract<PageMessage, { type: 'panel-offer-add' }>, sender);
	}
	if (type !== 'panel-mounts' && type !== 'panel-render' && type !== 'panel-act') {
		throw new Error('Unknown message.');
	}
	const tabId = (message as { tabId?: number }).tabId;
	const id = type === 'panel-mounts' ? undefined : (message as { id?: unknown }).id;
	const rawState = type === 'panel-mounts' ? undefined : (message as { state?: unknown }).state;
	const key = type === 'panel-act' ? (message as { key?: unknown }).key : undefined;
	const senderIncognito = Boolean(sender.tab?.incognito);
	const tab = await resolvePanelTab(tabId, sender);
	if (tabId !== undefined && !tab) {
		if (type === 'panel-mounts') {
			return { mounts: [] } satisfies PanelMountsReply;
		}
		if (senderIncognito) {
			throw new Error('That customization is not approved in private/incognito browsing.');
		}
		throw new Error('That customization is not in the side panel.');
	}
	const activeOrigin = parseWebOrigin(tab?.url);
	const activeIncognito = Boolean(tab?.incognito || senderIncognito);
	let cookieStoreId = cookieStoreIdOf(tab);
	if (
		!cookieStoreId &&
		!activeIncognito &&
		(type === 'panel-render' || type === 'panel-act') &&
		typeof browser.tabs?.query === 'function'
	) {
		const allTabs = await browser.tabs.query({});
		if (allTabs.some((t) => cookieStoreIdOf(t) !== undefined)) {
			cookieStoreId = 'firefox-default';
		}
	}
	const tabCtx: TabContext = {
		...(typeof tab?.id === 'number' ? { tabId: tab.id } : {}),
		incognito: activeIncognito,
		...(cookieStoreId ? { cookieStoreId } : {}),
		...(typeof tab?.windowId === 'number' ? { windowId: tab.windowId } : {}),
	};
	const found = await panelMounts(activeIncognito);
	if (type === 'panel-mounts') {
		const mounts = (found?.mounts ?? []).map((m): PanelInfo => {
			const origin = siteOriginOf(m.installed);
			const buildHashValue = m.installed.verification.build;
			return {
				id: m.installed.id,
				title: titleOf(m),
				...(m.preview ? { preview: true } : {}),
				...(origin ? { origin } : {}),
				...(buildHashValue ? { buildHash: buildHashValue } : {}),
				...(m.installed.incognito ? { incognito: true } : {}),
				...(m.installed.grantScope ? { grantScope: m.installed.grantScope } : {}),
				...(m.installed.staged ? { hasStagedUpdate: true } : {}),
			};
		});
		const reply: PanelMountsReply = { ...(activeOrigin ? { activeOrigin } : {}), mounts };
		return reply;
	}
	const mount = typeof id === 'string' ? found?.mounts.find((m) => m.installed.id === id) : undefined;
	if (!found || !mount) {
		if (activeIncognito) {
			throw new Error('That customization is not approved in private/incognito browsing.');
		}
		throw new Error('That customization is not in the side panel.');
	}
	const userActivated = type === 'panel-act' && (message as { userActivated?: unknown }).userActivated === true;
	const context = panelContext(found.surface, mount.installed, tabCtx, userActivated);
	const state = stateOf(rawState);
	if (type === 'panel-render') {
		const rendered = await renderMount(context, mount, state);
		return { view: rendered.view, state: rendered.state };
	}
	if (type === 'panel-act' && typeof key === 'string') {
		return act(context, mount, key, state);
	}
	throw new Error('Unknown message.');
}

// Site-offered customizations (ADR 0021) ---------------------------------------------------------

interface CollectedOffers {
	origin: string;
	href: string;
	links: RawOfferLink[];
}

/**
 * Injected into a tab's top-level frame (ISOLATED world) via
 * `browser.scripting.executeScript`. Keep it completely self-contained with NO
 * inner functions, arrow functions, or outer references: esbuild's `keepNames`
 * injects a module-level helper around nested functions, which does not exist
 * after `func.toString()`.
 */
function collectOfferLinks(): CollectedOffers {
	const out: RawOfferLink[] = [];
	const head = document.head;
	if (head) {
		const nodes = head.querySelectorAll('link[rel]');
		for (let i = 0; i < nodes.length && out.length < 50; i++) {
			const node = nodes[i];
			if (!(node instanceof HTMLLinkElement)) {
				continue;
			}
			const relAttr = node.getAttribute('rel') || '';
			const tokens = relAttr.split(/[\t\n\f\r ]+/);
			let isBundle = false;
			let isSpec = false;
			for (let t = 0; t < tokens.length; t++) {
				const token = tokens[t]!.toLowerCase();
				if (token === 'graft-bundle') {
					isBundle = true;
				} else if (token === 'graft-spec') {
					isSpec = true;
				}
			}
			if (!isBundle && !isSpec) {
				continue;
			}
			const rawHref = node.getAttribute('href');
			const rawIntegrity = node.getAttribute('integrity');
			const rawTitle = node.getAttribute('title');
			const href = rawHref === null ? null : rawHref.slice(0, 4096);
			const integrity = rawIntegrity === null ? null : rawIntegrity.slice(0, 2048);
			const title = rawTitle === null ? null : rawTitle.slice(0, 512);
			if (isBundle && out.length < 50) {
				out.push({ kind: 'bundle', href, integrity, title });
			}
			if (isSpec && out.length < 50) {
				out.push({ kind: 'spec', href, integrity, title });
			}
		}
	}
	return { origin: self.origin, href: location.href, links: out };
}

type TabFetchResult =
	| { ok: true; base64: string }
	| {
			ok: false;
			code: 'offer-cross-origin' | 'offer-too-large' | 'offer-fetch-failed' | 'offer-not-found';
			status?: number;
			redirected?: boolean;
			timedOut?: boolean;
	  };

/**
 * Same-origin fallback fetch inside a tab's ISOLATED world for sites reached
 * only through `activeTab` (no persistent host permission and no CORS header).
 * The background script still checks the byte cap and SRI digest on the
 * returned bytes. Keep completely self-contained with NO inner/arrow functions.
 */
async function fetchOfferInTab(url: string, maxBytes: number, expectedOrigin: string, expectedHref: string): Promise<TabFetchResult> {
	if (self.origin === 'null' || self.origin !== expectedOrigin || location.href !== expectedHref) {
		return { ok: false, code: 'offer-not-found' };
	}
	try {
		const parsedPage = new URL(location.href);
		if ((parsedPage.protocol !== 'http:' && parsedPage.protocol !== 'https:') || parsedPage.origin !== expectedOrigin) {
			return { ok: false, code: 'offer-not-found' };
		}
		const parsedUrl = new URL(url);
		if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') || parsedUrl.origin !== expectedOrigin) {
			return { ok: false, code: 'offer-cross-origin' };
		}
	} catch {
		return { ok: false, code: 'offer-fetch-failed' };
	}
	const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(15000) : undefined;
	let response: Response;
	try {
		response = await fetch(url, {
			method: 'GET',
			credentials: 'omit',
			redirect: 'error',
			cache: 'no-store',
			referrerPolicy: 'no-referrer',
			...(signal ? { signal } : {}),
		});
	} catch (error) {
		const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
		return { ok: false, code: 'offer-fetch-failed', ...(timedOut ? { timedOut: true } : {}) };
	}
	if (response.redirected || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
		if (response.body) {
			try {
				await response.body.cancel();
			} catch {
				// Ignore cancel errors.
			}
		}
		return { ok: false, code: 'offer-fetch-failed', redirected: true };
	}
	if (response.url && response.url !== url) {
		if (response.body) {
			try {
				await response.body.cancel();
			} catch {
				// Ignore cancel errors.
			}
		}
		return { ok: false, code: 'offer-fetch-failed', redirected: true };
	}
	if (!response.ok) {
		if (response.body) {
			try {
				await response.body.cancel();
			} catch {
				// Ignore cancel errors.
			}
		}
		return { ok: false, code: 'offer-fetch-failed', status: response.status };
	}
	const declared = response.headers.get('content-length');
	if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
		if (response.body) {
			try {
				await response.body.cancel();
			} catch {
				// Ignore cancel errors.
			}
		}
		return { ok: false, code: 'offer-too-large' };
	}
	let bytes: Uint8Array;
	try {
		if (!response.body) {
			bytes = new Uint8Array(await response.arrayBuffer());
			if (bytes.byteLength > maxBytes) {
				return { ok: false, code: 'offer-too-large' };
			}
		} else {
			const reader = response.body.getReader();
			const chunks: Uint8Array[] = [];
			let total = 0;
			try {
				while (true) {
					const step = await reader.read();
					if (step.done) {
						break;
					}
					if (!step.value) {
						continue;
					}
					total += step.value.byteLength;
					if (total > maxBytes) {
						try {
							await reader.cancel();
						} catch {
							// Ignore cancel errors.
						}
						return { ok: false, code: 'offer-too-large' };
					}
					chunks.push(step.value);
				}
			} finally {
				reader.releaseLock();
			}
			bytes = new Uint8Array(total);
			let offset = 0;
			for (let i = 0; i < chunks.length; i++) {
				const chunk = chunks[i]!;
				bytes.set(chunk, offset);
				offset += chunk.byteLength;
			}
		}
	} catch {
		return { ok: false, code: 'offer-fetch-failed' };
	}
	let binary = '';
	for (let i = 0; i < bytes.byteLength; i++) {
		binary += String.fromCharCode(bytes[i]!);
	}
	return { ok: true, base64: btoa(binary) };
}

function base64ToBytes(base64: unknown, maxBytes: number): Uint8Array {
	const maxBase64 = Math.ceil(maxBytes / 3) * 4 + 4;
	if (typeof base64 !== 'string' || base64.length > maxBase64) {
		throw new OfferError('offer-too-large', `The offered file is larger than the ${Math.round(maxBytes / 1024)} KiB limit.`);
	}
	let binary: string;
	try {
		binary = atob(base64);
	} catch {
		throw new OfferError('offer-fetch-failed', 'Could not decode the fetched offer bytes.');
	}
	if (binary.length > maxBytes) {
		throw new OfferError('offer-too-large', `The offered file is larger than the ${Math.round(maxBytes / 1024)} KiB limit.`);
	}
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

async function hasOriginPermission(origin: string): Promise<boolean> {
	// Fail closed when permissions.contains is unavailable so callers fall back to activeTab-scoped execution.
	if (typeof browser.permissions?.contains !== 'function') {
		return false;
	}
	try {
		// MV3 match patterns forbid port numbers.
		const parsed = new URL(origin);
		return await browser.permissions.contains({ origins: [`${parsed.protocol}//${parsed.hostname}/*`] });
	} catch {
		return false;
	}
}

type ReadOffersOutcome =
	| { status: 'ok'; links: RawOfferLink[]; href: string; documentId?: string }
	| { status: 'no-permission' }
	| { status: 'mismatch' };

async function readOfferLinks(tabId: number, expectedOrigin: string, expectedHref?: string): Promise<ReadOffersOutcome> {
	if (typeof browser.scripting?.executeScript !== 'function') {
		return { status: 'no-permission' };
	}
	try {
		const results = await browser.scripting.executeScript({
			target: { tabId, frameIds: [0] },
			world: 'ISOLATED',
			func: collectOfferLinks,
		});
		const first = results?.[0] as ({ result?: unknown; documentId?: string } | undefined);
		const value = first?.result;
		if (!value || typeof value !== 'object' || Array.isArray(value)) {
			return { status: 'mismatch' };
		}
		const collected = value as Partial<CollectedOffers>;
		if (
			typeof collected.origin !== 'string' ||
			collected.origin === 'null' ||
			collected.origin !== expectedOrigin ||
			typeof collected.href !== 'string' ||
			parseWebOrigin(collected.href) !== expectedOrigin ||
			!Array.isArray(collected.links)
		) {
			return { status: 'mismatch' };
		}
		if (expectedHref !== undefined && collected.href !== expectedHref) {
			return { status: 'mismatch' };
		}
		return {
			status: 'ok',
			links: collected.links as RawOfferLink[],
			href: collected.href,
			...(typeof first?.documentId === 'string' && first.documentId.length > 0 ? { documentId: first.documentId } : {}),
		};
	} catch {
		return { status: 'no-permission' };
	}
}

async function loadOfferBytes(
	tabId: number,
	url: string,
	origin: string,
	pageHref: string,
	maxBytes: number,
	documentId?: string,
): Promise<Uint8Array> {
	if (await hasOriginPermission(origin)) {
		return fetchOfferBytes(url, maxBytes, (input, init) => fetch(input, init));
	}
	if (typeof browser.scripting?.executeScript !== 'function') {
		throw new OfferError('offer-fetch-failed', 'Could not fetch the offered file without permission for this site.');
	}
	let result: TabFetchResult | undefined;
	try {
		const target: chrome.scripting.InjectionTarget = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] };
		const injected = await browser.scripting.executeScript({
			target,
			world: 'ISOLATED',
			func: fetchOfferInTab,
			args: [url, maxBytes, origin, pageHref],
		});
		result = injected?.[0]?.result as TabFetchResult | undefined;
	} catch {
		throw new OfferError('offer-fetch-failed', 'Could not fetch the offered file. Click the Graft toolbar button on that tab and try again.');
	}
	if (!result) {
		throw new OfferError('offer-fetch-failed', 'Could not fetch the offered file.');
	}
	if (!result.ok) {
		if (result.code === 'offer-not-found') {
			throw new OfferError('offer-not-found', 'The page changed before the offer could be fetched. Check the page again.');
		}
		if (result.code === 'offer-too-large') {
			throw new OfferError('offer-too-large', `The offered file is larger than the ${Math.round(maxBytes / 1024)} KiB limit.`);
		}
		if (result.code === 'offer-cross-origin') {
			throw new OfferError('offer-cross-origin', `Offer links must be on the same origin as the page (${origin}).`);
		}
		if (result.redirected) {
			throw new OfferError('offer-fetch-failed', 'The offered file redirected; redirects are refused.');
		}
		// Firefox enforces page CSP `connect-src 'none'` inside isolated worlds: fall back to a credential-less
		// background fetch so sites serving CORS headers on `/graft/*` can still work when isolated fetch is blocked.
		if (!result.status && !result.timedOut) {
			try {
				return await fetchOfferBytes(url, maxBytes, (input, init) => fetch(input, init));
			} catch {
				// Keep the primary fetch failure message below.
			}
		}
		throw new OfferError(
			'offer-fetch-failed',
			result.status ? `Could not fetch the offered file (HTTP ${result.status}).` : 'Could not fetch the offered file (network error, CSP, timeout, or redirect refused).',
		);
	}
	return base64ToBytes(result.base64, maxBytes);
}

function parseWebOrigin(url: string | undefined): string | undefined {
	if (typeof url !== 'string' || url.length === 0 || /[\u0000-\u001f\u007f]/.test(url) || url.startsWith(' ') || url.endsWith(' ')) {
		return undefined;
	}
	try {
		const parsed = new URL(url);
		if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null') {
			return parsed.origin;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

const isWebUrl = (url: string | undefined): url is string => parseWebOrigin(url) !== undefined;

async function resolveOfferTab(requestedTabId: number | undefined, sender: chrome.runtime.MessageSender): Promise<chrome.tabs.Tab | undefined> {
	const senderTab = sender.tab;
	const senderIncognito = Boolean(senderTab?.incognito);
	if (requestedTabId !== undefined) {
		if (typeof requestedTabId !== 'number' || !Number.isInteger(requestedTabId) || requestedTabId < 0) {
			return undefined;
		}
		if (typeof browser.tabs?.get !== 'function') {
			return undefined;
		}
		try {
			const tab = await browser.tabs.get(requestedTabId);
			if (senderIncognito && !tab.incognito) {
				return undefined;
			}
			return tab;
		} catch {
			return undefined;
		}
	}
	if (senderTab) {
		if (typeof browser.tabs?.query !== 'function' || typeof senderTab.windowId !== 'number') {
			return undefined;
		}
		try {
			const tabs = await browser.tabs.query({ windowId: senderTab.windowId });
			const sameMode = tabs.filter((t) => Boolean(t.incognito) === senderIncognito);
			const active = sameMode.find((t) => t.active);
			if (active && isWebUrl(active.url)) {
				return active;
			}
			if (active && active.id !== senderTab.id) {
				return undefined;
			}
			const web = sameMode
				.filter((t) => typeof t.id === 'number' && isWebUrl(t.url))
				.sort((a, b) => ((b as { lastAccessed?: number }).lastAccessed ?? 0) - ((a as { lastAccessed?: number }).lastAccessed ?? 0));
			return web[0];
		} catch {
			return undefined;
		}
	}
	if (typeof browser.tabs?.query !== 'function') {
		return undefined;
	}
	const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
	if (active && isWebUrl(active.url)) {
		return active;
	}
	return undefined;
}

function stripFragment(href: string): string | undefined {
	try {
		const parsed = new URL(href);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return undefined;
		}
		parsed.username = '';
		parsed.password = '';
		parsed.hash = '';
		return parsed.href;
	} catch {
		return undefined;
	}
}

async function scanOffers(requestedTabId: number | undefined, sender: chrome.runtime.MessageSender): Promise<PanelOffersReply> {
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		return { offers: [], policyDisabled: true };
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		return { offers: [], safeMode: true };
	}
	if (!(await browserSurface())) {
		return { offers: [] };
	}
	const tab = await resolveOfferTab(requestedTabId, sender);
	const origin = tab && typeof tab.id === 'number' ? parseWebOrigin(tab.url) : undefined;
	if (!tab || typeof tab.id !== 'number' || !origin) {
		return { offers: [] };
	}
	if (!isTrustworthyOrigin(origin)) {
		return {
			tabId: tab.id,
			origin,
			offers: [],
			error: { code: 'offer-insecure-origin', message: 'Only https:// pages (or http:// on localhost) can offer customizations.' },
		};
	}
	const readResult = await readOfferLinks(tab.id, origin);
	if (readResult.status === 'no-permission') {
		return { tabId: tab.id, origin, offers: [], needsPermission: true };
	}
	if (readResult.status === 'mismatch') {
		return { tabId: tab.id, origin, offers: [] };
	}
	const normalized = normalizeOfferLinks(readResult.links, readResult.href);
	if (normalized.length === 0) {
		return { tabId: tab.id, origin, offers: [] };
	}
	const activeIncognito = Boolean(tab.incognito || sender.tab?.incognito);
	const pool = activeIncognito ? await incognitoStored() : await localStored();
	const customizations = Object.values(pool).filter((item) => siteOriginOf(item) === origin);
	const config = await read<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING);
	const offers: SiteOfferInfo[] = normalized.map((offer) => {
		if (offer.error) {
			return offer;
		}
		const exactActive = customizations.find(
			(item) => item.offer?.kind === offer.kind && item.offer.url === offer.url && item.offer.integrity === offer.integrity,
		);
		if (exactActive) {
			return {
				...offer,
				installed: {
					id: exactActive.id,
					status: exactActive.grant ? 'approved' : 'pending',
					...(exactActive.staged ? { hasStaged: true } : {}),
				},
			};
		}
		const exactStaged = customizations.find(
			(item) => item.staged?.offer?.kind === offer.kind && item.staged.offer.url === offer.url && item.staged.offer.integrity === offer.integrity,
		);
		if (exactStaged) {
			return {
				...offer,
				installed: { id: exactStaged.id, status: 'staged' },
			};
		}
		const sameUrlUpdated = customizations.find(
			(item) => item.offer?.kind === offer.kind && item.offer.url === offer.url && item.offer.integrity !== offer.integrity,
		);
		if (sameUrlUpdated) {
			return {
				...offer,
				installed: { id: sameUrlUpdated.id, status: 'update-available' },
			};
		}
		return offer;
	});
	return { tabId: tab.id, origin, offers, hasModel: config.apiKey.trim().length > 0 };
}

async function verifyChromeBuild(build: Build, spec: Spec, surface: Surface): Promise<Verification> {
	const [verification] = await verifyInChrome([{ build, spec, surface }]);
	return verification!;
}

/** Validates and locally re-verifies a site-offered bundle submitted from options.html; never trusts IPC verification records. */
async function verifySubmittedSiteBundle(
	rawBundle: unknown,
	expectedSource: string,
	expectedSpecHash: string,
	surface: Surface,
	expectedSpecId?: string,
): Promise<{ spec: Spec; specHash: string; build: Build; verification: Verification }> {
	if (!surface.hash) {
		throw new OfferError('offer-invalid-bundle', 'The browser surface has no hash.');
	}
	if (typeof rawBundle !== 'object' || rawBundle === null || Array.isArray(rawBundle)) {
		throw new OfferError('offer-invalid-bundle', 'Not a customization bundle.');
	}
	const bundle = rawBundle as Partial<CustomizationBundle>;
	if (
		bundle.graft !== 1 ||
		bundle.kind !== 'customization' ||
		typeof bundle.spec?.source !== 'string' ||
		typeof bundle.spec.hash !== 'string' ||
		!Array.isArray(bundle.builds)
	) {
		throw new OfferError('offer-invalid-bundle', 'Not a valid Graft v1 customization bundle.');
	}
	if (bundle.spec.source !== expectedSource || bundle.spec.hash !== expectedSpecHash || (await hashSpec(bundle.spec.source)) !== expectedSpecHash) {
		throw new OfferError('offer-invalid-bundle', 'The compiled bundle does not match the staged spec.');
	}
	const { spec, specHash } = await validateSiteSpec(expectedSource, surface);
	if (specHash !== expectedSpecHash || (expectedSpecId !== undefined && spec.manifest.id !== expectedSpecId)) {
		throw new OfferError('offer-invalid-spec', 'The compiled bundle does not match the expected spec identity.');
	}
	const matching = bundle.builds.find(
		(entry) => typeof entry === 'object' && entry !== null && typeof entry.build === 'object' && entry.build !== null && entry.build.surface?.hash === surface.hash,
	);
	if (!matching) {
		throw new OfferError('offer-invalid-bundle', 'The compiled bundle has no build for this version of the browser surface.');
	}
	const build = matching.build;
	checkSiteBuildBounds(build);
	if (build.spec?.hash !== expectedSpecHash || build.spec?.id !== spec.manifest.id || build.mount?.slot !== 'side-panel') {
		throw new OfferError('offer-invalid-bundle', 'The compiled build does not match its spec or the side-panel slot.');
	}
	if (chromeA2UIFormat.outdated?.(build)) {
		throw new OfferError('offer-invalid-bundle', 'The compiled build uses an outdated UI format.');
	}
	const validation = await validateBuild(build, surface, { format: chromeA2UIFormat, spec: { spec, hash: expectedSpecHash } });
	const errors = validation.diagnostics.filter((d) => d.severity === 'error');
	if (errors.length > 0) {
		const detail = errors.map((d) => `${d.path ?? ''} ${d.message}`.trim()).slice(0, 3).join(' ');
		throw new OfferError('offer-invalid-bundle', `The compiled build is not valid: ${detail}`);
	}
	// Discard any IPC verification record and re-run checks locally inside the background script.
	const verification = await verifyChromeBuild(build, spec, surface);
	const problem = await verificationProblem(verification, build);
	if (!verification.passed || problem) {
		throw new OfferError('offer-verification-failed', `Local verification failed in the sandbox${problem ? ` (${problem})` : ''}.`);
	}
	return { spec, specHash, build, verification };
}

/** Looks up a locally compiled build in the shared cross-origin cache and re-verifies it before reuse. */
async function lookupCachedBuild(spec: Spec, specHash: string, surface: Surface): Promise<{ build: Build; verification: Verification } | undefined> {
	const key = buildCacheKey(specHash, surface.hash ?? '');
	const cache = await read<Record<string, CachedBuild>>('buildCache', {});
	if (!Object.hasOwn(cache, key)) {
		return undefined;
	}
	const evict = async () => {
		await update<Record<string, CachedBuild>>('buildCache', {}, (current) => {
			if (!Object.hasOwn(current, key)) {
				return current;
			}
			const { [key]: _removed, ...rest } = current;
			return rest;
		});
	};
	try {
		const entry = cache[key];
		const build = entry?.build;
		if (!build || build.surface?.hash !== surface.hash || build.spec?.hash !== specHash || build.spec?.id !== spec.manifest.id || build.mount?.slot !== 'side-panel') {
			await evict();
			return undefined;
		}
		if (chromeA2UIFormat.outdated?.(build)) {
			await evict();
			return undefined;
		}
		checkSiteBuildBounds(build);
		const validation = await validateBuild(build, surface, { format: chromeA2UIFormat, spec: { spec, hash: specHash } });
		if (validation.diagnostics.some((d) => d.severity === 'error')) {
			await evict();
			return undefined;
		}
		const verification = await verifyChromeBuild(build, spec, surface);
		if (!verification.passed || (await verificationProblem(verification, build))) {
			await evict();
			return undefined;
		}
		// Refresh LRU recency on hit (skip if policy/safe mode changed or the entry was cleared/evicted meanwhile).
		const policy = await readManagedPolicy();
		if (!policy.safeMode && !policy.disableSiteOffers) {
			await queue.exclusive(async (peek) => {
				if (await peek('safeMode', false)) {
					return;
				}
				const current = await peek<Record<string, CachedBuild>>('buildCache', {});
				if (!Object.hasOwn(current, key)) {
					return;
				}
				const currentPolicy = await readManagedPolicy();
				if (currentPolicy.safeMode || currentPolicy.disableSiteOffers) {
					return;
				}
				await localStorageBackend.set({
					buildCache: putBuildCache(current, key, { build, verification, cachedAt: new Date().toISOString() }),
				});
			});
		}
		return { build, verification };
	} catch {
		await evict();
		return undefined;
	}
}

interface InstallSiteInput {
	origin: string;
	source: string;
	spec: Spec;
	specHash: string;
	build: Build;
	verification: Verification;
	buildSource: 'compiled' | 'bundle';
	offer: SiteOfferRef;
	surface: Surface;
	incognito: boolean;
	reason?: StagedUpdateReason;
	now?: number;
}

async function installSiteCustomizationInLock(
	tx: StateLockContext,
	input: InstallSiteInput,
): Promise<{ id: string; status: PanelOfferAddReply['status'] }> {
	const id = siteCustomizationId(input.origin, input.spec.manifest.id);
	const title = cleanOfferText(input.spec.title, MAX_SITE_SPEC_TITLE) ?? input.spec.manifest.id;
	const fresh: Installed = {
		id,
		title,
		source: input.source,
		manifest: input.spec.manifest,
		specHash: input.specHash,
		build: input.build,
		verification: input.verification,
		grant: null,
		from: siteFrom(input.origin),
		origin: input.origin,
		buildSource: input.buildSource,
		offer: input.offer,
		surfaceSnapshot: input.surface,
		...(input.incognito ? { incognito: true, grantScope: 'session' as const } : {}),
	};
	const nowIso = new Date(input.now ?? Date.now()).toISOString();
	const stagedCandidate: StagedUpdate = {
		title,
		source: input.source,
		manifest: input.spec.manifest,
		specHash: input.specHash,
		build: input.build,
		verification: input.verification,
		buildSource: input.buildSource,
		offer: input.offer,
		stagedAt: nowIso,
		reason: input.reason ?? 'offer-update',
		surfaceSnapshot: input.surface,
	};

	const latest = input.incognito
		? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
		: await tx.readLocal<Record<string, Installed>>('customizations', {});
	const sessionGrants = input.incognito
		? {}
		: await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
	const localSafeMode = await tx.readLocal('safeMode', false);
	const livePolicy = await readManagedPolicy();
	if (livePolicy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (livePolicy.safeMode || localSafeMode) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const cap = input.incognito ? MAX_INCOGNITO_SITE_INSTALLS : MAX_SITE_INSTALLS;
	const writePool = (next: Record<string, Installed>) =>
		input.incognito ? tx.writeSession('incognitoCustomizations', next) : tx.writeLocal('customizations', next);

	const rawExisting = Object.hasOwn(latest, id) ? latest[id] : undefined;
	const existing = rawExisting ? hydrateInstalled(rawExisting, sessionGrants) : undefined;

	if (existing && existing.specHash === fresh.specHash && existing.verification.build && existing.verification.build === fresh.verification.build) {
		const status: PanelOfferAddReply['status'] = existing.grant ? 'already-approved' : 'already-pending';
		const upgradedSource = existing.buildSource === 'bundle' && fresh.buildSource === 'compiled';
		const clearedStaged = Boolean(
			existing.staged && existing.staged.specHash === fresh.specHash && existing.staged.verification.build === fresh.verification.build,
		);
		const sameOfferIdentity =
			existing.offer?.kind === fresh.offer?.kind &&
			existing.offer?.url === fresh.offer?.url &&
			existing.offer?.integrity === fresh.offer?.integrity;
		const backfillPageUrl = Boolean(sameOfferIdentity && fresh.offer?.pageUrl && !existing.offer?.pageUrl);
		if (upgradedSource || clearedStaged || backfillPageUrl) {
			const { staged: _droppedStaged, ...withoutStaged } = rawExisting!;
			const nextEntry: Installed = {
				...(clearedStaged ? withoutStaged : rawExisting!),
				...(upgradedSource
					? { buildSource: 'compiled' as const, offer: fresh.offer }
					: backfillPageUrl
						? { offer: { ...rawExisting!.offer!, pageUrl: fresh.offer!.pageUrl } }
						: {}),
			};
			await writePool({ ...latest, [id]: nextEntry });
		}
		return { id, status };
	}

	if (!existing) {
		const siteCount = Object.values(latest).filter((item) => isSiteFrom(item.from) || item.origin !== undefined).length;
		if (siteCount >= cap) {
			throw new OfferError(
				'offer-too-large',
				`You already have ${cap} site-offered customizations installed. Remove one on the options page first.`,
			);
		}
		await writePool({ ...latest, [id]: fresh });
		return { id, status: 'pending' as const };
	}

	if (existing.grant !== null) {
		// Active approved customization stays running with its grant intact; stage the replacement for review (ADR 0021 Q10).
		await writePool({
			...latest,
			[id]: {
				...rawExisting!,
				staged: stagedCandidate,
			},
		});
		return { id, status: 'staged' as const };
	}

	await writePool({ ...latest, [id]: fresh });
	if (!input.incognito && Object.hasOwn(sessionGrants, id)) {
		await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'all'));
	}
	await clearPreviewInLock(tx, id, input.incognito);
	return { id, status: 'pending' as const };
}

async function installSiteCustomization(input: InstallSiteInput): Promise<{ id: string; status: PanelOfferAddReply['status'] }> {
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	return withStateLock((tx) => installSiteCustomizationInLock(tx, input));
}

async function stageCompileIntent(input: {
	origin: string;
	source: string;
	spec: Spec;
	specHash: string;
	surface: Surface;
	offer: SiteOfferRef & { kind: 'spec' };
	incognito: boolean;
	now?: number;
}): Promise<PanelOfferAddReply> {
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const now = input.now ?? Date.now();
	const token = crypto.randomUUID();
	const intent: StagedCompileIntent = {
		token,
		origin: input.origin,
		specId: input.spec.manifest.id,
		title: cleanOfferText(input.spec.title, MAX_SITE_SPEC_TITLE) ?? input.spec.manifest.id,
		source: input.source,
		specHash: input.specHash,
		permissions: input.spec.manifest.permissions.map((scope) => ({ scope, title: input.surface.scopes[scope]?.title ?? scope })),
		criteria: input.spec.criteria.map((c) => ({ id: c.id, text: c.text })),
		offer: input.offer,
		incognito: input.incognito,
		createdAt: now,
		expiresAt: now + COMPILE_INTENT_TTL_MS,
	};
	await withStateLock(async (tx) => {
		const config = await tx.readLocal<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING);
		const current = await tx.readSession<Record<string, StagedCompileIntent>>('compileIntents', {});
		const localSafeMode = await tx.readLocal('safeMode', false);
		const livePolicy = await readManagedPolicy();
		if (livePolicy.disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		if (livePolicy.safeMode || localSafeMode) {
			throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
		}
		if (!config.apiKey.trim()) {
			throw new OfferError('offer-no-model', 'No AI provider API key is configured. Add one on the options page to build this spec.');
		}
		await tx.writeSession('compileIntents', putCompileIntent(current, intent, now));
	});
	return {
		id: siteCustomizationId(input.origin, input.spec.manifest.id),
		title: intent.title,
		origin: input.origin,
		specHash: input.specHash,
		buildSource: 'compiled',
		cached: false,
		status: 'needs-compile',
		compileToken: token,
	};
}

const addingOffers = new Set<string>();

async function addOffer(message: Extract<PageMessage, { type: 'panel-offer-add' }>, sender: chrome.runtime.MessageSender): Promise<PanelOfferAddReply> {
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const surface = await browserSurface();
	if (!surface) {
		throw new OfferError('offer-invalid-spec', 'This extension has no browser surface.');
	}
	const { tabId, kind, url, integrity } = message;
	if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0 || (kind !== 'spec' && kind !== 'bundle') || typeof url !== 'string' || typeof integrity !== 'string') {
		throw new OfferError('offer-not-found', 'Invalid offer request.');
	}
	let tab: chrome.tabs.Tab | undefined;
	try {
		tab = await browser.tabs.get(tabId);
	} catch {
		tab = undefined;
	}
	const senderIncognito = Boolean(sender.tab?.incognito);
	if (!tab || (senderIncognito && !tab.incognito)) {
		throw new OfferError('offer-not-found', 'That page is no longer open.');
	}
	const origin = parseWebOrigin(tab.url);
	if (!origin) {
		throw new OfferError('offer-not-found', 'That page is no longer open.');
	}
	if (!isTrustworthyOrigin(origin)) {
		throw new OfferError('offer-insecure-origin', 'Only https:// pages (or http:// on localhost) can offer customizations.');
	}
	const incognito = Boolean(tab.incognito || senderIncognito);
	// Confirm the offer is still declared on this exact document so a stale click cannot fetch an arbitrary URL.
	const readResult = await readOfferLinks(tabId, origin, tab.url);
	if (readResult.status === 'no-permission') {
		throw new OfferError('offer-fetch-failed', 'Click the Graft toolbar button on that tab to allow reading its offers.');
	}
	if (readResult.status === 'mismatch') {
		throw new OfferError('offer-not-found', 'This offer is no longer declared on the page. Check the page again.');
	}
	const matched = normalizeOfferLinks(readResult.links, readResult.href).find((offer) => offer.kind === kind && offer.url === url && offer.integrity === integrity);
	if (!matched) {
		throw new OfferError('offer-not-found', 'This offer is no longer declared on the page. Check the page again.');
	}
	if (matched.error) {
		throw new OfferError(matched.error.code, matched.error.message);
	}

	// Lock by canonical (origin, kind, url, incognito) so non-canonical SRI variations cannot launch parallel work.
	const lock = `${origin}\0${kind}\0${matched.url}\0${incognito ? '1' : '0'}`;
	if (addingOffers.has(lock)) {
		throw new OfferError('offer-in-progress', 'This offer is already being checked or built.');
	}
	addingOffers.add(lock);
	try {
		const maxBytes = kind === 'bundle' ? MAX_BUNDLE_BYTES : MAX_SPEC_BYTES;
		const bytes = await loadOfferBytes(tabId, matched.url, origin, readResult.href, maxBytes, readResult.documentId);
		await verifyIntegrity(bytes, matched.integrity);
		const text = decodeOfferText(bytes);
		const pageUrl = stripFragment(readResult.href);
		const offer: SiteOfferRef = { kind, url: matched.url, integrity: matched.integrity, ...(pageUrl ? { pageUrl } : {}) };

		if (kind === 'bundle') {
			// Site-supplied bundles are re-verified locally and NEVER written to the shared build cache,
			// so one origin cannot supply weak checks or a deceptive build for another origin's spec.
			const verified = await verifySiteBundle(text, surface, (build, spec) => verifyChromeBuild(build, spec, surface));
			const { id, status } = await installSiteCustomization({
				origin,
				source: verified.source,
				spec: verified.spec,
				specHash: verified.specHash,
				build: verified.build,
				verification: verified.verification,
				buildSource: 'bundle',
				offer,
				surface,
				incognito,
				reason: 'offer-update',
			});
			return { id, title: verified.spec.title, origin, specHash: verified.specHash, buildSource: 'bundle', cached: false, status };
		}

		const { spec, specHash } = await validateSiteSpec(text, surface);
		// Private browsing bypasses persistent buildCache to avoid cross-mode timing signals and disk leaks (ADR 0021 Q6/Q12).
		if (!incognito) {
			const cached = await lookupCachedBuild(spec, specHash, surface);
			if (cached) {
				const { id, status } = await installSiteCustomization({
					origin,
					source: text,
					spec,
					specHash,
					build: cached.build,
					verification: cached.verification,
					buildSource: 'compiled',
					offer,
					surface,
					incognito: false,
					reason: 'offer-update',
				});
				return { id, title: spec.title, origin, specHash, buildSource: 'compiled', cached: true, status };
			}
		}

		// Cache miss (or incognito): stage an intent in storage.session so options.html confirms cost and compiles in the foreground (ADR 0021 Q7/Q14).
		return await stageCompileIntent({
			origin,
			source: text,
			spec,
			specHash,
			surface,
			offer: { ...offer, kind: 'spec' },
			incognito,
		});
	} finally {
		addingOffers.delete(lock);
	}
}

// Triggers ---------------------------------------------------------------------------------------

async function triggerStates(): Promise<Record<string, TriggerState>> {
	return read<Record<string, TriggerState>>('triggers', {});
}

async function recordRun(record: RunRecord): Promise<void> {
	await update<RunRecord[]>('runs', [], (runs) => [...runs, record].slice(-RUNS_LIMIT));
}

/** Triggers running now, by key: a trigger runs once at a time. */
const running = new Set<string>();

async function runTrigger(installed: Installed, surface: Surface, trigger: string, how: RunRecord['how'], now: number, subject?: unknown): Promise<RunRecord> {
	if (!isSafeTriggerId(trigger)) {
		throw new Error(`Invalid trigger id "${typeof trigger === 'string' ? trigger : ''}".`);
	}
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
	const origin = siteOriginOf(installed);
	const tabs = tabsPerform(tabsFor(installed), () => now);
	const { run, state } = await runInstalledTrigger({
		installed,
		surface,
		trigger,
		perform: stoppable(
			queue.exclusive,
			async (peek) => {
				const reason = await stopReason(peek, installed, trigger, how);
				if (reason) {
					return reason;
				}
				if (how !== 'dry-run' && (await readManagedPolicy()).safeMode) {
					return SAFE_MODE_REASON;
				}
				return undefined;
			},
			tabs,
		),
		state: before,
		now,
		...(subject !== undefined ? { subject } : {}),
		dryRun: how === 'dry-run',
		onCall: recorder(installed, surface, { kind: 'trigger', trigger }, origin),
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
	const list = Object.values(await localStored());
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
	const list = Object.values(await localStored());
	const matching = await eventTriggers(list, (installed) => surfaces.find((s) => s.hash === installed.build.surface.hash), await triggerStates(), eventName, now);
	const subject = tabJson(toTab(tab));
	const records: RunRecord[] = [];
	for (const { installed, surface, trigger } of matching) {
		const origin = siteOriginOf(installed);
		if ((isSiteFrom(installed.from) || installed.origin !== undefined) && (!origin || !sameOrigin(tab.url ?? '', origin))) {
			continue;
		}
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
	const [localLog, incognitoLog] = await Promise.all([
		read<Activity[]>('activity', []),
		readSession<Activity[]>('incognitoActivity', []),
	]);
	let isIncognitoEntry = false;
	let entry = localLog.find((e) => e.id === id);
	if (!entry) {
		entry = incognitoLog.find((e) => e.id === id);
		if (entry) {
			isIncognitoEntry = true;
		}
	}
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
	if (surface!.host === CHROME && isSiteFrom(entry!.customization) && !entry!.origin) {
		throw new Error('This site-offered change has no recorded origin and cannot be undone.');
	}
	let targetWindowId: number | undefined;
	if (surface!.host === CHROME) {
		const hasWindowsGetAll = typeof browser.windows?.getAll === 'function';
		const isTabWindow = (w: chrome.windows.Window): boolean => w.type === undefined || w.type === 'normal';
		const isValidWindowId = (id: unknown): id is number => typeof id === 'number' && Number.isInteger(id) && id >= 0;
		if (entry!.incognito) {
			if (hasWindowsGetAll) {
				const windows = await browser.windows.getAll({});
				const openIncognito = windows.filter((w) => w.incognito === true && isValidWindowId(w.id) && isTabWindow(w));
				const preferred = isValidWindowId(entry!.windowId) ? openIncognito.find((w) => w.id === entry!.windowId) : undefined;
				targetWindowId = preferred?.id ?? openIncognito[0]?.id;
			} else if (isValidWindowId(entry!.windowId)) {
				targetWindowId = entry!.windowId;
			}
			if (reverse.capability === 'tabs.open' && targetWindowId === undefined && (hasWindowsGetAll || !entry!.cookieStoreId)) {
				throw new Error('Cannot undo: no private window is open to reopen this tab safely.');
			}
		} else if (reverse.capability === 'tabs.open') {
			if (hasWindowsGetAll) {
				const windows = await browser.windows.getAll({});
				const openNormal = windows.filter((w) => !w.incognito && isValidWindowId(w.id) && isTabWindow(w));
				const preferred = isValidWindowId(entry!.windowId) ? openNormal.find((w) => w.id === entry!.windowId) : undefined;
				targetWindowId = preferred?.id ?? openNormal[0]?.id;
				if (targetWindowId === undefined && windows.length > 0) {
					throw new Error('Cannot undo: no normal window is open to reopen this tab safely.');
				}
			} else if (isValidWindowId(entry!.windowId)) {
				targetWindowId = entry!.windowId;
			}
		}
	}
	const undoTabsApi = chromeTabs({
		...(targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
		...(entry!.cookieStoreId ? { cookieStoreId: entry!.cookieStoreId } : {}),
	});
	const perform =
		surface!.host === CHROME
			? tabsPerform(
					entry!.origin || isSiteFrom(entry!.customization)
						? originScopedTabs(undoTabsApi, entry!.origin ?? '', {
								restrictUrls: false,
								incognito: Boolean(entry!.incognito),
								...(entry!.cookieStoreId ? { cookieStoreId: entry!.cookieStoreId } : {}),
							})
						: undoTabsApi,
				)
			: httpPerform(entry!.origin!, (input, init) => fetch(input, init));
	const installed = { id: entry!.customization, title: entry!.title, ...(entry!.incognito ? { incognito: true } : {}) } as Installed;
	const updateLog = (fn: (current: Activity[]) => Activity[]) =>
		isIncognitoEntry ? updateSession<Activity[]>('incognitoActivity', [], fn) : update<Activity[]>('activity', [], fn);
	// Marked before the reverse runs: if saving its outcome fails afterwards, the entry is not offered again.
	const started = new Date().toISOString();
	// The mark is saved with the input shortened: if the worker stops before the outcome is saved, the entry cannot be
	// undone again and needs no full address. The full input stays in memory for the call, and is saved back only
	// after a refusal that changed nothing.
	await updateLog((current) => current.map((e) => (e.id === id ? { ...e, undo: { ...reverse, input: shownInput(reverse.input), started } } : e)));
	let error: string | undefined;
	let changed = true;
	try {
		await guarded(reverse.capability, declared, reverse.input, refusal, perform, {
			onCall: recorder(installed, surface!, { kind: 'undo', of: entry!.id }, entry!.origin, {
				...(entry!.incognito ? { incognito: true } : {}),
				...(entry!.cookieStoreId ? { cookieStoreId: entry!.cookieStoreId } : {}),
				...(targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
			}),
		});
	} catch (caught) {
		error = (caught as Error).message;
		// Only a refusal known to change nothing lets it be tried again; anything else may have taken effect.
		changed = !changedNothing(caught);
	}
	// The full reverse input is kept only while the entry can still be undone: after a refusal that changed nothing.
	const kept = error && !changed ? reverse : { ...reverse, input: shownInput(reverse.input) };
	const done: Activity = { ...entry!, undo: { ...kept, ...(error ? { error, ...(changed ? { started } : {}) } : { done: new Date().toISOString() }) } };
	await updateLog((current) => current.map((e) => (e.id === id ? done : e)));
	if (error) {
		throw new Error(`It could not be undone: ${error}`);
	}
	return done;
}

// The options page -------------------------------------------------------------------------------

function describeCriteriaFor(source: string, build: Build, host: string): Array<{ text: string; checks: string[] }> {
	const hostDescribers = describersFor(host);
	const describeOneCheck = (check: Build['checks'][number]): string => {
		try {
			return describeCheck(check, hostDescribers);
		} catch {
			return check.criterion ? `Check for "${check.criterion}" (could not be described).` : 'Check (could not be described).';
		}
	};
	return (validateSpec(source).spec?.criteria ?? []).map((criterion) => ({
		text: criterion.text,
		checks: build.checks.filter((c) => c.criterion === criterion.id).map(describeOneCheck),
	}));
}

function detectUpgrade(installed: Installed, targetSurface: Surface | undefined, surfaceHistory: Record<string, Surface>): ListedUpgrade | undefined {
	if (!targetSurface || installed.from === PACKAGED) {
		return undefined;
	}
	const format = extensionA2UIFormat(targetSurface.host);
	const outdated = Boolean(format.handles(installed.build) && format.outdated?.(installed.build));
	const surfaceChanged = Boolean(targetSurface.hash && installed.build.surface.hash !== targetSurface.hash);
	if (!outdated && !surfaceChanged) {
		return undefined;
	}
	const fromSurface =
		installed.surfaceSnapshot ??
		(installed.build.surface.hash && Object.hasOwn(surfaceHistory, installed.build.surface.hash)
			? surfaceHistory[installed.build.surface.hash]
			: undefined) ??
		targetSurface;
	const check = staticCheck(installed.build, fromSurface, targetSurface);
	const changes = check.changes.map(describeChange);
	if (outdated) {
		return {
			reason: 'outdated-format',
			canAutoReverify: false,
			changes,
			summary: 'Built for an earlier A2UI format. Recompile the UI with its frozen checks to upgrade.',
		};
	}
	const canAutoReverify = check.start === 'reverify' || (check.start === 'migrate' && Boolean(targetSurface.migrations?.length));
	return {
		reason: 'surface-changed',
		canAutoReverify,
		changes,
		summary: canAutoReverify
			? 'The browser surface updated compatibly. Re-verify locally (no AI call needed) to continue running.'
			: 'The browser surface changed in a way this build depends on. Recompile to upgrade.',
	};
}

async function optionalPermissionsForScopes(
	surface: Surface | undefined,
	scopes: string[],
): Promise<{ optionalPermissions: string[]; missingOptionalPermissions: string[] }> {
	if (!surface || surface.host !== CHROME) {
		return { optionalPermissions: [], missingOptionalPermissions: [] };
	}
	const map = browserModel(surface).optionalPermissions ?? {};
	const manifest = typeof browser.runtime?.getManifest === 'function' ? browser.runtime.getManifest() : undefined;
	const declaredOptional = Array.isArray(manifest?.optional_permissions) ? new Set(manifest.optional_permissions) : undefined;
	const needed = new Set<string>();
	for (const scope of scopes) {
		for (const perm of Object.hasOwn(map, scope) ? map[scope]! : []) {
			if (!declaredOptional || declaredOptional.has(perm)) {
				needed.add(perm);
			}
		}
	}
	const optionalPermissions = [...needed].sort();
	const missingOptionalPermissions: string[] = [];
	if (optionalPermissions.length > 0 && typeof browser.permissions?.contains === 'function') {
		for (const perm of optionalPermissions) {
			try {
				const has = await browser.permissions.contains({ permissions: [perm as chrome.runtime.ManifestPermission] });
				if (!has) {
					missingOptionalPermissions.push(perm);
				}
			} catch {
				// Unsupported permission in this browser; omit from requestable missing list.
			}
		}
	}
	return { optionalPermissions, missingOptionalPermissions };
}

async function listed(now: number = Date.now()): Promise<Listed[]> {
	const [localMap, incognitoMap, states, policy, localSafe, localPreviewing, incognitoPreviewing, buildCache, surfaceHistory] = await Promise.all([
		localStored(),
		incognitoStored(),
		triggerStates(),
		readManagedPolicy(),
		read('safeMode', false),
		activePreviews(now, false),
		activePreviews(now, true),
		read<Record<string, CachedBuild>>('buildCache', {}),
		read<Record<string, Surface>>('surfaceHistory', {}),
	]);
	const safe = localSafe || policy.safeMode;
	const entries: Array<{ installed: Installed; previewing: Map<string, Preview> }> = [
		...Object.values(localMap).map((installed) => ({ installed, previewing: localPreviewing })),
		...Object.values(incognitoMap).map((installed) => ({ installed, previewing: incognitoPreviewing })),
	];
	const result: Listed[] = [];
	for (const { installed, previewing } of entries) {
		const origin = siteOriginOf(installed);
		const isSite = Boolean(origin) || isSiteFrom(installed.from);
		const policyBlocked = isSite && policy.disableSiteOffers ? POLICY_SITE_OFFERS_REASON : undefined;
		const exactSurface = await surfaceOf(installed);
		const targetSurface = exactSurface ?? (await targetSurfaceFor(installed));
		const unserved = exactSurface ? await unservable(installed, exactSurface) : 'The extension does not know this version of the app.';
		const blocked = policyBlocked ?? (safe && installed.grant ? (unserved ?? SAFE_MODE_REASON) : unserved);
		const canPreview = !policyBlocked && !installed.grant && exactSurface !== undefined && (await unverified(installed, exactSurface)) === undefined;
		const triggers = [];
		for (const id of Object.keys(installed.build.triggers ?? {})) {
			const described = describeTrigger(installed, exactSurface ?? targetSurface, id);
			const state = stateFor(installed, id, states);
			const unrun = !isSafeTriggerId(id) ? `Invalid trigger id "${id}".` : exactSurface ? await unrunnable(installed, exactSurface, id) : blocked;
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

		let hasCachedCompiled = false;
		if (origin && installed.buildSource === 'bundle' && !installed.incognito && targetSurface?.hash) {
			const cacheKey = buildCacheKey(installed.specHash, targetSurface.hash);
			if (Object.hasOwn(buildCache, cacheKey)) {
				const cachedBuild = buildCache[cacheKey]?.build;
				if (
					cachedBuild &&
					cachedBuild.surface?.hash === targetSurface.hash &&
					cachedBuild.spec?.hash === installed.specHash &&
					!chromeA2UIFormat.outdated?.(cachedBuild)
				) {
					hasCachedCompiled = true;
				}
			}
		}

		let stagedInfo: ListedStaged | undefined;
		if (installed.staged) {
			const stagedSurface = targetSurface ?? installed.staged.surfaceSnapshot ?? exactSurface;
			const stagedTriggerIds = [
				...new Set([
					...Object.keys(installed.staged.build.triggers ?? {}),
					...Object.keys(installed.staged.manifest.triggers ?? {}),
				]),
			].filter(isSafeTriggerId);
			const stagedTriggers: ListedStagedTrigger[] = stagedTriggerIds.map((tid) => {
				const described = describeTrigger(installed.staged!, stagedSurface, tid);
				const declared =
					installed.staged!.manifest.triggers && Object.hasOwn(installed.staged!.manifest.triggers, tid)
						? installed.staged!.manifest.triggers[tid]
						: undefined;
				const perms = (declared?.permissions ?? []).map((scope) => ({
					scope,
					title: (stagedSurface && Object.hasOwn(stagedSurface.scopes, scope) ? stagedSurface.scopes[scope]?.title : undefined) ?? scope,
				}));
				return {
					id: tid,
					when: described.when,
					limit: described.limit,
					permissions: perms,
					may: perms.map((p) => p.title),
				};
			});
			const stagedAllScopes = [
				...new Set([
					...installed.staged.manifest.permissions,
					...stagedTriggers.flatMap((t) => t.permissions.map((p) => p.scope)),
				]),
			];
			const stagedOpt = await optionalPermissionsForScopes(stagedSurface, stagedAllScopes);
			stagedInfo = {
				title: installed.staged.title,
				specHash: installed.staged.specHash,
				...(installed.staged.verification.build ? { buildHash: installed.staged.verification.build } : {}),
				buildSource: installed.staged.buildSource,
				reason: installed.staged.reason,
				stagedAt: installed.staged.stagedAt,
				permissions: installed.staged.manifest.permissions.map((scope) => ({
					scope,
					title: (stagedSurface && Object.hasOwn(stagedSurface.scopes, scope) ? stagedSurface.scopes[scope]?.title : undefined) ?? scope,
				})),
				...(stagedOpt.optionalPermissions.length > 0 ? { optionalPermissions: stagedOpt.optionalPermissions } : {}),
				...(stagedOpt.missingOptionalPermissions.length > 0 ? { missingOptionalPermissions: stagedOpt.missingOptionalPermissions } : {}),
				...(stagedTriggers.length > 0 ? { triggers: stagedTriggers } : {}),
				criteria: describeCriteriaFor(installed.staged.source, installed.staged.build, installed.staged.manifest.host),
			};
		}

		const upgrade = detectUpgrade(installed, targetSurface, surfaceHistory);
		const loopback = origin ? isLoopbackOrigin(origin) : false;
		const activeAllScopes = [
			...new Set([
				...installed.manifest.permissions,
				...Object.entries(installed.manifest.triggers ?? {})
					.filter(([tid]) => isSafeTriggerId(tid))
					.flatMap(([, trigger]) => trigger.permissions ?? []),
			]),
		];
		const activeOpt = await optionalPermissionsForScopes(exactSurface ?? targetSurface, activeAllScopes);

		result.push({
			id: installed.id,
			specHash: installed.specHash,
			...(installed.verification.build ? { buildHash: installed.verification.build } : {}),
			title: installed.title,
			from: installed.from,
			...(origin ? { origin } : {}),
			...(installed.buildSource ? { buildSource: installed.buildSource } : {}),
			...(hasCachedCompiled ? { hasCachedCompiled: true } : {}),
			...(installed.grantScope ? { grantScope: installed.grantScope } : {}),
			...(installed.incognito ? { incognito: true } : {}),
			...(loopback ? { loopback: true } : {}),
			slot: (exactSurface ?? targetSurface)?.slots[installed.build.mount.slot]?.title ?? installed.build.mount.slot,
			permissions: installed.manifest.permissions.map((scope) => ({ scope, title: (exactSurface ?? targetSurface)?.scopes[scope]?.title ?? scope })),
			...(activeOpt.optionalPermissions.length > 0 ? { optionalPermissions: activeOpt.optionalPermissions } : {}),
			...(activeOpt.missingOptionalPermissions.length > 0 ? { missingOptionalPermissions: activeOpt.missingOptionalPermissions } : {}),
			criteria: describeCriteriaFor(installed.source, installed.build, installed.manifest.host),
			approved: installed.grant !== null,
			...(blocked ? { blocked } : {}),
			...(canPreview && !safe
				? {
						preview: {
							reads: previewGrant(installed, exactSurface!).map((scope) => exactSurface!.scopes[scope]?.title ?? scope),
							minutes: PREVIEW_MINUTES,
							...(previewing.has(installed.id) ? { until: new Date(previewing.get(installed.id)!.until).toISOString() } : {}),
						},
					}
				: {}),
			...(stagedInfo ? { staged: stagedInfo } : {}),
			...(installed.previous
				? {
						hasPrevious: true,
						previousTitle: installed.previous.title,
						...(installed.previous.buildSource ? { previousBuildSource: installed.previous.buildSource } : {}),
					}
				: {}),
			...(upgrade ? { upgrade } : {}),
			triggers,
			...(triggers.length > 0 && exactSurface?.triggers?.identity ? { identity: exactSurface.triggers.identity } : {}),
		});
	}
	return result;
}

async function activity(): Promise<ActivityReply> {
	const [{ surfaces }, localLog, incognitoLog, runs, paused, localSafe, policy] = await Promise.all([
		loadPackaged(),
		read<Activity[]>('activity', []),
		readSession<Activity[]>('incognitoActivity', []),
		read<RunRecord[]>('runs', []),
		read('triggersPaused', false),
		read('safeMode', false),
		readManagedPolicy(),
	]);
	const merged = [...localLog, ...incognitoLog].sort((a, b) => a.at.localeCompare(b.at));
	return {
		// What the page needs to show, not the raw inputs: those stay in the service worker, for Undo.
		activity: [...merged].reverse().map((full) => {
			const { input: _input, undo, ...entry } = full;
			return {
				...entry,
				...(undo ? { undo: { capability: undo.capability, ...(undo.done ? { done: undo.done } : {}), ...(undo.error ? { error: undo.error } : {}) } } : {}),
				text: describeActivity(full),
				canUndo: undoRefusal(full, surfaces.find((s) => s.hash === full.surface)) === undefined,
			};
		}),
		runs: [...runs].reverse(),
		paused,
		safeMode: localSafe || policy.safeMode,
		policy,
	};
}

const DEFAULT_AUTHORING: AuthoringConfig = { provider: 'gemini', model: 'gemini-2.5-pro', apiKey: '' };

function findUnsafeTriggerId(
	manifestTriggers: Record<string, unknown> | undefined,
	buildTriggers: Record<string, unknown> | undefined,
	triggerGrants?: Record<string, unknown>,
): string | undefined {
	for (const tid of Object.keys(manifestTriggers ?? {})) {
		if (!isSafeTriggerId(tid)) {
			return tid;
		}
	}
	for (const tid of Object.keys(buildTriggers ?? {})) {
		if (!isSafeTriggerId(tid)) {
			return tid;
		}
	}
	for (const tid of Object.keys(triggerGrants ?? {})) {
		if (!isSafeTriggerId(tid)) {
			return tid;
		}
	}
	return undefined;
}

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
			if (isSiteFrom(installed.id)) {
				throw new Error(`"${installed.id}" uses the reserved site-offered ID prefix.`);
			}
			if (!isSafeRecordKey(installed.id)) {
				throw new Error(`Invalid customization id "${installed.id}".`);
			}
			const unsafeTrigger = findUnsafeTriggerId(installed.manifest.triggers, installed.build.triggers);
			if (unsafeTrigger !== undefined) {
				throw new Error(`Invalid trigger id "${unsafeTrigger}".`);
			}
			// Always unapproved on install: human approval happens on the options page.
			const fresh: Installed = { ...installed, grant: null, surfaceSnapshot: surface };
			let refusal: string | undefined;
			await update<Record<string, Installed>>('customizations', {}, (latest) => {
				const existing = Object.hasOwn(latest, fresh.id) ? latest[fresh.id] : undefined;
				if (existing?.from === PACKAGED) {
					refusal = `"${fresh.id}" is shipped with the extension and cannot be replaced by a user bundle.`;
					return latest;
				}
				if (existing && isSiteFrom(existing.from)) {
					refusal = `"${fresh.id}" is a site-offered customization and cannot be replaced by a user bundle.`;
					return latest;
				}
				return { ...latest, [fresh.id]: fresh };
			});
			if (refusal) {
				throw new Error(refusal);
			}
			return { id: fresh.id, title: fresh.title };
		}
		allProblems.push(...problems);
	}
	const unique = [...new Set(allProblems)];
	throw new Error(unique.length > 0 ? unique.join(' ') : 'The bundle does not match any surface in this extension.');
}


async function findInstalled(id: string, incognito?: boolean): Promise<{ installed: Installed; incognito: boolean } | undefined> {
	if (typeof id !== 'string' || !isSafeRecordKey(id)) {
		return undefined;
	}
	if (incognito !== true) {
		const local = await localStored();
		if (Object.hasOwn(local, id)) {
			return { installed: local[id]!, incognito: false };
		}
		if (incognito === false) {
			return undefined;
		}
	}
	const inc = await incognitoStored();
	if (Object.hasOwn(inc, id)) {
		return { installed: inc[id]!, incognito: true };
	}
	return undefined;
}

async function requireInstalled(id: string, incognito?: boolean): Promise<{ installed: Installed; incognito: boolean }> {
	const found = await findInstalled(id, incognito);
	if (!found) {
		throw new Error('No such customization.');
	}
	return found;
}

/** Removes a user-installed or site-offered customization and its preview/session/trigger state. */
async function removeUserCustomization(id: string, incognito?: boolean): Promise<void> {
	const target = await requireInstalled(id, incognito);
	await withStateLock(async (tx) => {
		if (target.incognito) {
			const latest = await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {});
			const installed = Object.hasOwn(latest, id) ? latest[id] : undefined;
			if (!installed) {
				throw new Error('No such customization.');
			}
			const { [id]: _removed, ...rest } = latest;
			await tx.writeSession('incognitoCustomizations', rest);
			const kv = await tx.readSession<Record<string, Record<string, unknown>>>('incognitoCustomizationState', {});
			if (Object.hasOwn(kv, id)) {
				const { [id]: _kvRemoved, ...kvRest } = kv;
				await tx.writeSession('incognitoCustomizationState', kvRest);
			}
			await removeGuardStateInLock(tx, `incognito:${id}:`, true);
			await clearPreviewInLock(tx, id, true);
			return;
		}
		const latest = await tx.readLocal<Record<string, Installed>>('customizations', {});
		const installed = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (!installed) {
			throw new Error('No such customization.');
		}
		if (installed.from !== USER && !isSiteFrom(installed.from)) {
			throw new Error('Customizations shipped with the extension cannot be removed; revoke them instead.');
		}
		const { [id]: _removed, ...rest } = latest;
		await tx.writeLocal('customizations', rest);
		const kv = await tx.readLocal<Record<string, Record<string, unknown>>>('customizationState', {});
		if (Object.hasOwn(kv, id)) {
			const { [id]: _kvRemoved, ...kvRest } = kv;
			await tx.writeLocal('customizationState', kvRest);
		}
		await removeGuardStateInLock(tx, `normal:${id}:`, false);
		const incInstalled = await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {});
		if (!Object.hasOwn(incInstalled, id)) {
			const incKv = await tx.readSession<Record<string, Record<string, unknown>>>('incognitoCustomizationState', {});
			if (Object.hasOwn(incKv, id)) {
				const { [id]: _incKvRemoved, ...incKvRest } = incKv;
				await tx.writeSession('incognitoCustomizationState', incKvRest);
			}
			await removeGuardStateInLock(tx, `incognito:${id}:`, true);
		}
		const sessionGrants = await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		if (Object.hasOwn(sessionGrants, id)) {
			await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'all'));
		}
		await clearPreviewInLock(tx, id, false);
		const states = await tx.readLocal<Record<string, TriggerState>>('triggers', {});
		const filtered = Object.fromEntries(Object.entries(states).filter(([key]) => !key.startsWith(`${id}/`)));
		if (Object.keys(filtered).length !== Object.keys(states).length) {
			await tx.writeLocal('triggers', filtered);
		}
	});
}

type OptionsHandlers = {
	[K in OptionsMessage['type']]: (message: Extract<OptionsMessage, { type: K }>, now: number) => Promise<OptionsReplies[K]>;
};

async function approveOrRevoke(
	action: 'approve' | 'revoke',
	message: Extract<OptionsMessage, { type: 'approve' | 'revoke' }>,
	now: number,
): Promise<null> {
	const rawId = message.id;
	const rawIncognito = message.incognito;
	const specHash = action === 'approve' ? (message as { specHash?: unknown }).specHash : undefined;
	const buildHash = action === 'approve' ? (message as { buildHash?: unknown }).buildHash : undefined;
	const persistLoopback = action === 'approve' && (message as { persistLoopback?: unknown }).persistLoopback === true;
	const { installed, incognito } = await requireInstalled(rawId, rawIncognito);
	const id = installed.id;
	const origin = siteOriginOf(installed);
	const isSite = Boolean(origin) || isSiteFrom(installed.from);
	if (action === 'approve' && isSite && (await readManagedPolicy()).disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}

	const isLoopback = Boolean(origin && isLoopbackOrigin(origin));
	const targetGrantScope: 'persistent' | 'session' =
		incognito
			? 'session'
			: isLoopback
				? action === 'approve' && persistLoopback
					? 'persistent'
					: 'session'
				: 'persistent';
	const approvedAt = new Date(now).toISOString();

	await withStateLock(async (tx) => {
		const latest = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const current = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (!current) {
			throw new Error('No such customization.');
		}
		const writePool = (next: Record<string, Installed>) =>
			incognito ? tx.writeSession('incognitoCustomizations', next) : tx.writeLocal('customizations', next);

		if (action === 'revoke') {
			const { approvedAt: _approvedAt, triggerGrants: _triggerGrants, previous: _previous, ...rest } = current;
			await writePool({ ...latest, [id]: { ...rest, grant: null } });
			if (!incognito) {
				const sessionGrants = await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
				if (Object.hasOwn(sessionGrants, id)) {
					await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'all'));
				}
			}
			await clearPreviewInLock(tx, id, incognito);
			return;
		}

		const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const currentIsSite = isSiteFrom(current.from) || current.origin !== undefined || isSiteFrom(id);
		if (currentIsSite && (await readManagedPolicy()).disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		if (
			(currentIsSite && (typeof specHash !== 'string' || typeof buildHash !== 'string')) ||
			(typeof specHash === 'string' && specHash !== current.specHash) ||
			(typeof buildHash === 'string' && buildHash !== current.verification.build)
		) {
			throw new Error('This customization changed while the page was open. Reload and review the updated permissions before approving.');
		}

		const liveSessionTriggerGrants =
			!incognito && current.grantScope === 'session' && Object.hasOwn(sessionGrants, id)
				? sessionGrants[id]?.active?.triggerGrants
				: undefined;
		const unsafeTrigger =
			findUnsafeTriggerId(current.manifest.triggers, current.build.triggers, current.triggerGrants) ??
			findUnsafeTriggerId(undefined, undefined, liveSessionTriggerGrants);
		if (unsafeTrigger !== undefined) {
			throw new Error(`Cannot approve customization: invalid trigger id "${unsafeTrigger}".`);
		}

		const grant = [...current.manifest.permissions];
		const triggerGrants = Object.fromEntries(Object.entries(current.manifest.triggers ?? {}).map(([tid, trigger]) => [tid, [...trigger.permissions]]));
		const { approvedAt: _a, triggerGrants: _t, ...rest } = current;

		if (!incognito && targetGrantScope === 'session') {
			const record: SessionGrantRecord = {
				grant,
				...(Object.keys(triggerGrants).length > 0 ? { triggerGrants } : {}),
				approvedAt,
				specHash: current.specHash,
				buildHash: current.verification.build ?? '',
			};
			await writePool({ ...latest, [id]: { ...rest, grant: null, grantScope: 'session' } });
			await tx.writeSession('sessionGrants', {
				...sessionGrants,
				[id]: { ...(Object.hasOwn(sessionGrants, id) ? sessionGrants[id] : {}), active: record },
			});
		} else {
			await writePool({
				...latest,
				[id]: {
					...rest,
					grant,
					...(Object.keys(triggerGrants).length > 0 ? { triggerGrants } : {}),
					approvedAt,
					grantScope: targetGrantScope,
				},
			});
			if (!incognito && Object.hasOwn(sessionGrants, id) && sessionGrants[id]?.active) {
				await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'active'));
			}
		}
		await clearPreviewInLock(tx, id, incognito);
	});
	return null;
}

async function commitSiteCompile(message: Extract<OptionsMessage, { type: 'commit-site-compile' }>, now: number): Promise<PanelOfferAddReply> {
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const rawToken = (message as { token?: unknown }).token;
	const token = typeof rawToken === 'string' ? rawToken : '';
	if (!token) {
		throw new OfferError('offer-not-found', 'Missing compile token.');
	}
	if (!isSafeRecordKey(token)) {
		throw new OfferError('offer-not-found', 'This build request expired or was already used. Click Build & verify in the side panel again.');
	}
	const bundle = message.bundle;
	const intents = pruneCompileIntents(await readSession<Record<string, StagedCompileIntent>>('compileIntents', {}), now);
	const intent = Object.hasOwn(intents, token) ? intents[token] : undefined;
	if (!intent) {
		throw new OfferError('offer-not-found', 'This build request expired or was already used. Click Build & verify in the side panel again.');
	}
	const surface = await browserSurface();
	if (!surface) {
		throw new OfferError('offer-invalid-spec', 'This extension has no browser surface.');
	}
	const verified = await verifySubmittedSiteBundle(bundle, intent.source, intent.specHash, surface, intent.specId);
	// Re-check policy and safe mode after async verification.
	const policyAfter = await readManagedPolicy();
	if (policyAfter.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policyAfter.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const { id, status } = await withStateLock(async (tx) => {
		// 1. Read intents, local safeMode, and live managed policy FIRST: zero burned token, zero install, zero buildCache write on refusal.
		const rawIntents = await tx.readSession<Record<string, StagedCompileIntent>>('compileIntents', {});
		const localSafeMode = await tx.readLocal('safeMode', false);
		const livePolicy = await readManagedPolicy();
		if (livePolicy.disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		if (livePolicy.safeMode || localSafeMode) {
			throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
		}
		// 2. Verify compile token is still active at `now`.
		const pruned = pruneCompileIntents(rawIntents, now);
		if (!Object.hasOwn(pruned, token)) {
			if (Object.keys(pruned).length !== Object.keys(rawIntents).length) {
				await tx.writeSession('compileIntents', pruned);
			}
			throw new OfferError('offer-not-found', 'This build request was already completed or cancelled.');
		}
		// 3. Install/stage customization first so any cap/policy error neither burns the token nor writes buildCache.
		const installedResult = await installSiteCustomizationInLock(tx, {
			origin: intent.origin,
			source: intent.source,
			spec: verified.spec,
			specHash: verified.specHash,
			build: verified.build,
			verification: verified.verification,
			buildSource: 'compiled',
			offer: intent.offer,
			surface,
			incognito: intent.incognito,
			reason: 'offer-update',
			now,
		});
		// 4. Consume the single-use compile token.
		const { [token]: _removed, ...remainingIntents } = pruned;
		await tx.writeSession('compileIntents', remainingIntents);
		// 5. Write buildCache strictly for non-incognito installs after safeMode, policy, token, and install all succeeded.
		if (!intent.incognito) {
			const key = buildCacheKey(intent.specHash, surface.hash ?? '');
			const currentCache = await tx.readLocal<Record<string, CachedBuild>>('buildCache', {});
			const cachePolicy = await readManagedPolicy();
			if (!cachePolicy.disableSiteOffers && !cachePolicy.safeMode) {
				await tx.writeLocal(
					'buildCache',
					putBuildCache(currentCache, key, { build: verified.build, verification: verified.verification, cachedAt: new Date(now).toISOString() }),
				);
			}
		}
		return installedResult;
	});
	return {
		id,
		title: verified.spec.title,
		origin: intent.origin,
		specHash: verified.specHash,
		buildSource: 'compiled',
		cached: false,
		status,
	};
}

async function rebuildSiteCustomization(
	message: Extract<OptionsMessage, { type: 'rebuild-site-customization' }>,
): Promise<{ id: string; title: string; status: 'updated' | 'staged' }> {
	const rawId = message.id;
	const rawIncognito = message.incognito;
	const useCache = message.useCache === true;
	const bundle = useCache ? undefined : message.bundle;
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const { installed, incognito } = await requireInstalled(rawId, rawIncognito);
	const origin = siteOriginOf(installed);
	if (!origin) {
		throw new Error('Only site-offered customizations can be rebuilt from their offered spec.');
	}
	const surface = await browserSurface();
	if (!surface) {
		throw new OfferError('offer-invalid-spec', 'This extension has no browser surface.');
	}
	const { spec, specHash } = await validateSiteSpec(installed.source, surface);
	if (specHash !== installed.specHash) {
		throw new OfferError('offer-invalid-spec', 'The stored spec hash does not match its source.');
	}

	let build: Build;
	let verification: Verification;
	if (useCache) {
		if (incognito) {
			throw new OfferError('offer-not-found', 'Private browsing sessions do not use the persistent build cache. Compile fresh instead.');
		}
		const cached = await lookupCachedBuild(spec, specHash, surface);
		if (!cached) {
			throw new OfferError('offer-not-found', 'No cached local build is available for this spec. Compile fresh instead.');
		}
		build = cached.build;
		verification = cached.verification;
	} else {
		const verified = await verifySubmittedSiteBundle(bundle, installed.source, installed.specHash, surface, installed.manifest.id);
		build = verified.build;
		verification = verified.verification;
	}

	// Re-check policy and safe mode BEFORE touching buildCache or customizations.
	const policyAfter = await readManagedPolicy();
	if (policyAfter.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policyAfter.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}

	const outcome = await withStateLock<'updated' | 'staged'>(async (tx) => {
		const latest = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const localSafeMode = await tx.readLocal('safeMode', false);
		const livePolicy = await readManagedPolicy();
		if (livePolicy.disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		if (livePolicy.safeMode || localSafeMode) {
			throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
		}
		const writePool = (next: Record<string, Installed>) =>
			incognito ? tx.writeSession('incognitoCustomizations', next) : tx.writeLocal('customizations', next);

		const rawCurrent = Object.hasOwn(latest, installed.id) ? latest[installed.id] : undefined;
		if (!rawCurrent || rawCurrent.specHash !== installed.specHash) {
			throw new Error('This customization changed or was removed while rebuilding.');
		}
		const hydrated = hydrateInstalled(rawCurrent, sessionGrants);
		let status: 'updated' | 'staged';
		if (hydrated.grant !== null) {
			status = 'staged';
			const staged: StagedUpdate = {
				title: installed.title,
				source: installed.source,
				manifest: spec.manifest,
				specHash,
				build,
				verification,
				buildSource: 'compiled',
				...(rawCurrent.offer ? { offer: rawCurrent.offer } : {}),
				stagedAt: new Date().toISOString(),
				reason: 'local-rebuild',
				surfaceSnapshot: surface,
			};
			await writePool({ ...latest, [installed.id]: { ...rawCurrent, staged } });
		} else {
			status = 'updated';
			const { staged: _dropped, grantScope: _droppedScope, ...rest } = rawCurrent;
			await writePool({
				...latest,
				[installed.id]: {
					...rest,
					...(incognito ? { grantScope: 'session' as const } : {}),
					grant: null,
					build,
					verification,
					buildSource: 'compiled',
					surfaceSnapshot: surface,
				},
			});
			if (!incognito && Object.hasOwn(sessionGrants, installed.id)) {
				await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, installed.id, 'all'));
			}
			await clearPreviewInLock(tx, installed.id, incognito);
		}
		// Write buildCache only after confirming the customization update succeeded under current policy/safeMode.
		if (!incognito && !useCache) {
			const key = buildCacheKey(specHash, surface.hash ?? '');
			const currentCache = await tx.readLocal<Record<string, CachedBuild>>('buildCache', {});
			const cachePolicy = await readManagedPolicy();
			if (!cachePolicy.disableSiteOffers && !cachePolicy.safeMode) {
				await tx.writeLocal('buildCache', putBuildCache(currentCache, key, { build, verification, cachedAt: new Date().toISOString() }));
			}
		}
		return status;
	});

	return { id: installed.id, title: installed.title, status: outcome };
}

async function approveStaged(message: Extract<OptionsMessage, { type: 'approve-staged' }>, now: number): Promise<null> {
	const rawId = message.id;
	const rawIncognito = message.incognito;
	const specHash = message.specHash;
	const buildHash = message.buildHash;
	const persistLoopback = message.persistLoopback === true;
	const { installed, incognito } = await requireInstalled(rawId, rawIncognito);
	const id = installed.id;
	const origin = siteOriginOf(installed);
	const isSite = Boolean(origin) || isSiteFrom(installed.from);
	if (isSite && (await readManagedPolicy()).disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (!installed.staged) {
		throw new Error('There is no staged update to approve.');
	}
	if (installed.staged.specHash !== specHash || installed.staged.verification.build !== buildHash) {
		throw new Error('The staged update changed while the page was open. Reload and review it before approving.');
	}

	const unsafeStagedTrigger = findUnsafeTriggerId(installed.staged.manifest.triggers, installed.staged.build.triggers);
	if (unsafeStagedTrigger !== undefined) {
		throw new Error(`Cannot approve update: invalid trigger id "${unsafeStagedTrigger}".`);
	}

	const candidateTriggerGrants = Object.fromEntries(
		Object.entries(installed.staged.manifest.triggers ?? {}).map(([tid, trigger]) => [tid, [...trigger.permissions]]),
	);
	const candidate: Installed = {
		...installed,
		title: installed.staged.title,
		source: installed.staged.source,
		manifest: installed.staged.manifest,
		specHash: installed.staged.specHash,
		build: installed.staged.build,
		verification: installed.staged.verification,
		buildSource: installed.staged.buildSource,
		...(installed.staged.offer ? { offer: installed.staged.offer } : {}),
		...(installed.staged.surfaceSnapshot ? { surfaceSnapshot: installed.staged.surfaceSnapshot } : {}),
		grant: [...installed.staged.manifest.permissions],
		...(Object.keys(candidateTriggerGrants).length > 0 ? { triggerGrants: candidateTriggerGrants } : {}),
	};
	const surface = await surfaceOf(candidate);
	if (!surface) {
		throw new Error('Cannot approve update: the extension does not know the surface this build targets.');
	}
	const why = await unverified(candidate, surface);
	if (why) {
		throw new Error(`Cannot approve update: ${why}`);
	}
	const whyUnservable = await unservable(candidate, surface);
	if (whyUnservable) {
		throw new Error(`Cannot approve update: ${whyUnservable}`);
	}
	for (const tid of Object.keys(candidate.build.triggers ?? {})) {
		const whyTrigger = await unrunnable(candidate, surface, tid);
		if (whyTrigger) {
			throw new Error(`Cannot approve update: ${whyTrigger}`);
		}
	}

	const isLoopback = Boolean(origin && isLoopbackOrigin(origin));
	const newGrantScope: 'persistent' | 'session' =
		incognito ? 'session' : isLoopback ? (persistLoopback ? 'persistent' : 'session') : 'persistent';
	const approvedAt = new Date(now).toISOString();

	await withStateLock(async (tx) => {
		const latest = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const writePool = (next: Record<string, Installed>) =>
			incognito ? tx.writeSession('incognitoCustomizations', next) : tx.writeLocal('customizations', next);

		const rawCurrent = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (!rawCurrent?.staged || rawCurrent.staged.specHash !== specHash || rawCurrent.staged.verification.build !== buildHash) {
			throw new Error('The staged update changed while the page was open. Reload and review it before approving.');
		}
		const currentIsSite = isSiteFrom(rawCurrent.from) || rawCurrent.origin !== undefined || isSiteFrom(id);
		if (currentIsSite && (await readManagedPolicy()).disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		const hydrated = hydrateInstalled(rawCurrent, sessionGrants);
		const unsafeCurrentTrigger =
			findUnsafeTriggerId(rawCurrent.manifest.triggers, rawCurrent.build.triggers, rawCurrent.triggerGrants) ??
			findUnsafeTriggerId(undefined, undefined, hydrated.triggerGrants);
		if (unsafeCurrentTrigger !== undefined) {
			throw new Error(`Cannot approve update: invalid trigger id "${unsafeCurrentTrigger}".`);
		}
		const staged = rawCurrent.staged;
		const unsafeLockedTrigger = findUnsafeTriggerId(staged.manifest.triggers, staged.build.triggers);
		if (unsafeLockedTrigger !== undefined) {
			throw new Error(`Cannot approve update: invalid trigger id "${unsafeLockedTrigger}".`);
		}
		let archivedPrevious: PreviousApproved | undefined = rawCurrent.previous;
		let previousSessionGrant: SessionGrantRecord | undefined = Object.hasOwn(sessionGrants, id) ? sessionGrants[id]?.previous : undefined;

		if (hydrated.grant !== null) {
			const oldGrantScope: 'persistent' | 'session' = incognito ? 'session' : (rawCurrent.grantScope ?? 'persistent');
			archivedPrevious = {
				title: rawCurrent.title,
				source: rawCurrent.source,
				manifest: rawCurrent.manifest,
				specHash: rawCurrent.specHash,
				build: rawCurrent.build,
				verification: rawCurrent.verification,
				grant: !incognito && oldGrantScope === 'session' ? [] : [...hydrated.grant],
				...(hydrated.triggerGrants && (incognito || oldGrantScope !== 'session') ? { triggerGrants: hydrated.triggerGrants } : {}),
				...(hydrated.approvedAt && (incognito || oldGrantScope !== 'session') ? { approvedAt: hydrated.approvedAt } : {}),
				...(rawCurrent.buildSource ? { buildSource: rawCurrent.buildSource } : {}),
				...(rawCurrent.offer ? { offer: rawCurrent.offer } : {}),
				...(rawCurrent.surfaceSnapshot ? { surfaceSnapshot: rawCurrent.surfaceSnapshot } : {}),
				grantScope: oldGrantScope,
			};
			if (!incognito && oldGrantScope === 'session') {
				previousSessionGrant = {
					grant: [...hydrated.grant],
					...(hydrated.triggerGrants ? { triggerGrants: hydrated.triggerGrants } : {}),
					approvedAt: hydrated.approvedAt ?? approvedAt,
					specHash: rawCurrent.specHash,
					buildHash: rawCurrent.verification.build ?? '',
				};
			} else {
				previousSessionGrant = undefined;
			}
		}

		const newGrant = [...staged.manifest.permissions];
		const newTriggerGrants = Object.fromEntries(Object.entries(staged.manifest.triggers ?? {}).map(([tid, trigger]) => [tid, [...trigger.permissions]]));
		let activeSessionGrant: SessionGrantRecord | undefined;
		if (!incognito && newGrantScope === 'session') {
			activeSessionGrant = {
				grant: newGrant,
				...(Object.keys(newTriggerGrants).length > 0 ? { triggerGrants: newTriggerGrants } : {}),
				approvedAt,
				specHash: staged.specHash,
				buildHash: staged.verification.build ?? '',
			};
		}

		const { staged: _staged, approvedAt: _oldAt, triggerGrants: _oldTrig, ...rest } = rawCurrent;
		const promoted: Installed = {
			...rest,
			title: staged.title,
			source: staged.source,
			manifest: staged.manifest,
			specHash: staged.specHash,
			build: staged.build,
			verification: staged.verification,
			buildSource: staged.buildSource,
			...(staged.offer ? { offer: staged.offer } : {}),
			surfaceSnapshot: staged.surfaceSnapshot ?? surface,
			grant: !incognito && newGrantScope === 'session' ? null : newGrant,
			...(Object.keys(newTriggerGrants).length > 0 && (incognito || newGrantScope !== 'session') ? { triggerGrants: newTriggerGrants } : {}),
			...(incognito || newGrantScope !== 'session' ? { approvedAt } : {}),
			grantScope: newGrantScope,
			...(archivedPrevious ? { previous: archivedPrevious } : {}),
		};
		await writePool({ ...latest, [id]: promoted });

		if (!incognito) {
			if (activeSessionGrant || previousSessionGrant) {
				await tx.writeSession('sessionGrants', {
					...sessionGrants,
					[id]: {
						...(activeSessionGrant ? { active: activeSessionGrant } : {}),
						...(previousSessionGrant ? { previous: previousSessionGrant } : {}),
					},
				});
			} else if (Object.hasOwn(sessionGrants, id)) {
				await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'all'));
			}
		}
		await clearPreviewInLock(tx, id, incognito);
	});
	return null;
}

async function discardStaged(message: Extract<OptionsMessage, { type: 'discard-staged' }>): Promise<null> {
	const rawId = message.id;
	const rawIncognito = message.incognito;
	const { installed, incognito } = await requireInstalled(rawId, rawIncognito);
	const id = installed.id;
	const mutate = (latest: Record<string, Installed>): Record<string, Installed> => {
		const current = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (!current || !current.staged) {
			return latest;
		}
		const { staged: _removed, ...rest } = current;
		return { ...latest, [id]: rest };
	};
	if (incognito) {
		await updateSession<Record<string, Installed>>('incognitoCustomizations', {}, mutate);
	} else {
		await update<Record<string, Installed>>('customizations', {}, mutate);
	}
	return null;
}

function buildRestoredInstalled(
	base: Installed,
	previous: PreviousApproved,
	liveSessionPrev: SessionGrantRecord | undefined,
	isIncognito: boolean,
): Installed {
	const effectiveGrantScope: 'persistent' | 'session' = previous.grantScope ?? (isIncognito ? 'session' : 'persistent');
	const grant = liveSessionPrev ? [...liveSessionPrev.grant] : [...previous.grant];
	const triggerGrants = liveSessionPrev?.triggerGrants ?? previous.triggerGrants;
	const approvedAt = liveSessionPrev?.approvedAt ?? previous.approvedAt;
	return {
		id: base.id,
		title: previous.title,
		source: previous.source,
		manifest: previous.manifest,
		specHash: previous.specHash,
		build: previous.build,
		verification: previous.verification,
		grant,
		...(triggerGrants ? { triggerGrants } : {}),
		...(approvedAt ? { approvedAt } : {}),
		from: base.from,
		...(base.origin ? { origin: base.origin } : {}),
		...(base.incognito ? { incognito: true } : {}),
		...(previous.buildSource ? { buildSource: previous.buildSource } : {}),
		...(previous.offer ? { offer: previous.offer } : {}),
		...(previous.surfaceSnapshot ? { surfaceSnapshot: previous.surfaceSnapshot } : {}),
		...(base.staged ? { staged: base.staged } : {}),
		grantScope: effectiveGrantScope,
	};
}

async function rollbackInstalled(message: Extract<OptionsMessage, { type: 'rollback' }>): Promise<null> {
	const rawId = message.id;
	const rawIncognito = message.incognito;
	const { installed, incognito } = await requireInstalled(rawId, rawIncognito);
	const id = installed.id;
	const origin = siteOriginOf(installed);
	if ((origin || isSiteFrom(installed.from)) && (await readManagedPolicy()).disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (!installed.previous) {
		throw new Error('There is no previous version to roll back to.');
	}
	const prev = installed.previous;
	const initialSessionGrants = incognito ? {} : await readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
	let initialSessionPrev: SessionGrantRecord | undefined;
	if (!incognito && prev.grantScope === 'session') {
		const livePrev = Object.hasOwn(initialSessionGrants, id) ? initialSessionGrants[id]?.previous : undefined;
		if (!livePrev || livePrev.specHash !== prev.specHash || livePrev.buildHash !== (prev.verification.build ?? '')) {
			throw new Error('Cannot roll back: the previous version’s session-only approval expired when the browser restarted.');
		}
		initialSessionPrev = livePrev;
	}

	const unsafePrevTrigger = findUnsafeTriggerId(prev.manifest.triggers, prev.build.triggers, initialSessionPrev?.triggerGrants ?? prev.triggerGrants);
	if (unsafePrevTrigger !== undefined) {
		throw new Error(`Cannot roll back: invalid trigger id "${unsafePrevTrigger}".`);
	}

	const candidateRestored = buildRestoredInstalled(installed, prev, initialSessionPrev, incognito);
	const surface = await surfaceOf(candidateRestored);
	if (!surface) {
		throw new Error('Cannot roll back: the previous version was built for an older version of the browser or app.');
	}
	const whyUnverified = await unverified(candidateRestored, surface);
	if (whyUnverified) {
		throw new Error(`Cannot roll back: ${whyUnverified}`);
	}
	const whyUnservable = await unservable(candidateRestored, surface);
	if (whyUnservable) {
		throw new Error(`Cannot roll back: ${whyUnservable}`);
	}

	await withStateLock(async (tx) => {
		const latest = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const writePool = (next: Record<string, Installed>) =>
			incognito ? tx.writeSession('incognitoCustomizations', next) : tx.writeLocal('customizations', next);

		const current = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (
			!current?.previous ||
			current.previous.specHash !== prev.specHash ||
			(current.previous.verification.build ?? '') !== (prev.verification.build ?? '')
		) {
			throw new Error('There is no previous version to roll back to.');
		}
		const currentIsSite = isSiteFrom(current.from) || current.origin !== undefined || isSiteFrom(id);
		if (currentIsSite && (await readManagedPolicy()).disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		let liveSessionPrev: SessionGrantRecord | undefined;
		if (!incognito && current.previous.grantScope === 'session') {
			const livePrev = Object.hasOwn(sessionGrants, id) ? sessionGrants[id]?.previous : undefined;
			if (!livePrev || livePrev.specHash !== current.previous.specHash || livePrev.buildHash !== (current.previous.verification.build ?? '')) {
				throw new Error('Cannot roll back: the previous version’s session-only approval expired when the browser restarted.');
			}
			liveSessionPrev = livePrev;
		}
		const unsafeLockedPrevTrigger = findUnsafeTriggerId(
			current.previous.manifest.triggers,
			current.previous.build.triggers,
			liveSessionPrev?.triggerGrants ?? current.previous.triggerGrants,
		);
		if (unsafeLockedPrevTrigger !== undefined) {
			throw new Error(`Cannot roll back: invalid trigger id "${unsafeLockedPrevTrigger}".`);
		}
		const restored = buildRestoredInstalled(current, current.previous, liveSessionPrev, incognito);
		const storedRestored = incognito ? restored : stripSessionGrantForDisk(restored);
		await writePool({ ...latest, [id]: storedRestored });
		if (!incognito) {
			if (liveSessionPrev) {
				await tx.writeSession('sessionGrants', { ...sessionGrants, [id]: { active: liveSessionPrev } });
			} else if (Object.hasOwn(sessionGrants, id)) {
				await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'all'));
			}
		}
		await clearPreviewInLock(tx, id, incognito);
	});
	return null;
}

async function checkSiteUpdate(message: Extract<OptionsMessage, { type: 'check-site-update' }>): Promise<CheckSiteUpdateReply> {
	const rawId = message.id;
	const rawIncognito = message.incognito;
	const rawStage = message.stage;
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const { installed, incognito } = await requireInstalled(rawId, rawIncognito);
	const origin = siteOriginOf(installed);
	if (!origin || !installed.offer) {
		throw new Error('Only site-offered customizations with a recorded offer link can be checked for updates.');
	}
	const surface = await browserSurface();
	if (!surface) {
		throw new OfferError('offer-invalid-spec', 'This extension has no browser surface.');
	}

	// Tier 1: inspect open tabs on `origin` matching the same incognito mode (zero <all_urls>).
	if (typeof browser.tabs?.query === 'function') {
		const allTabs = await browser.tabs.query({});
		const matchingTabs = allTabs
			.filter((t) => typeof t.id === 'number' && parseWebOrigin(t.url) === origin && Boolean(t.incognito) === incognito)
			.sort((a, b) => {
				const aExact = stripFragment(a.url!) === installed.offer!.pageUrl ? 1 : 0;
				const bExact = stripFragment(b.url!) === installed.offer!.pageUrl ? 1 : 0;
				if (aExact !== bExact) {
					return bExact - aExact;
				}
				return ((b as { lastAccessed?: number }).lastAccessed ?? 0) - ((a as { lastAccessed?: number }).lastAccessed ?? 0);
			});

		for (const tab of matchingTabs) {
			const readResult = await readOfferLinks(tab.id!, origin);
			if (readResult.status !== 'ok') {
				continue;
			}
			const normalized = normalizeOfferLinks(readResult.links, readResult.href).filter((o) => !o.error);
			const link =
				normalized.find((o) => o.kind === installed.offer!.kind && o.url === installed.offer!.url) ??
				normalized.find((o) => o.kind === installed.offer!.kind);
			if (!link) {
				continue;
			}
			if (link.url === installed.offer.url && link.integrity === installed.offer.integrity) {
				return { status: 'up-to-date', message: `Already up to date with ${origin}.` };
			}
			if (installed.staged?.offer && link.kind === installed.staged.offer.kind && link.url === installed.staged.offer.url && link.integrity === installed.staged.offer.integrity) {
				return { status: 'already-staged', message: 'The latest update from this site is already staged below for review.' };
			}
			// Zero-cost pre-built bundle updates stage directly when `stage` is omitted; spec updates stay explicit until confirmed.
			const shouldStage = rawStage === true || (rawStage === undefined && link.kind === 'bundle');
			if (!shouldStage) {
				return {
					status: 'update-available',
					message: `An updated ${link.kind === 'bundle' ? 'pre-built bundle' : 'spec'} is offered on ${origin}.`,
					offer: { kind: link.kind, url: link.url, integrity: link.integrity, ...(link.title ? { title: link.title } : {}) },
					tabId: tab.id!,
				};
			}

			// Stage the discovered update through the exact same bounded SRI + local verification pipeline.
			const maxBytes = link.kind === 'bundle' ? MAX_BUNDLE_BYTES : MAX_SPEC_BYTES;
			const bytes = await loadOfferBytes(tab.id!, link.url, origin, readResult.href, maxBytes, readResult.documentId);
			await verifyIntegrity(bytes, link.integrity);
			const text = decodeOfferText(bytes);
			const pageUrl = stripFragment(readResult.href);
			const newOffer: SiteOfferRef = { kind: link.kind, url: link.url, integrity: link.integrity, ...(pageUrl ? { pageUrl } : {}) };

			if (link.kind === 'bundle') {
				const verified = await verifySiteBundle(text, surface, (build, spec) => verifyChromeBuild(build, spec, surface));
				if (verified.spec.manifest.id !== installed.manifest.id) {
					throw new OfferError('offer-invalid-bundle', 'The offered update has a different customization ID.');
				}
				const res = await installSiteCustomization({
					origin,
					source: verified.source,
					spec: verified.spec,
					specHash: verified.specHash,
					build: verified.build,
					verification: verified.verification,
					buildSource: 'bundle',
					offer: newOffer,
					surface,
					incognito,
					reason: 'offer-update',
				});
				if (res.status === 'already-approved' || res.status === 'already-pending') {
					return { status: 'up-to-date', message: `Already up to date with ${origin}.` };
				}
				return {
					status: res.status === 'staged' ? 'staged' : 'pending',
					message: res.status === 'staged' ? 'Update verified and staged below. Review its checks and click Approve update.' : 'Updated unapproved customization.',
					id: res.id,
					title: verified.spec.title,
					cached: false,
				};
			}

			const { spec, specHash } = await validateSiteSpec(text, surface);
			if (spec.manifest.id !== installed.manifest.id) {
				throw new OfferError('offer-invalid-spec', 'The offered update has a different customization ID.');
			}
			if (!incognito) {
				const cached = await lookupCachedBuild(spec, specHash, surface);
				if (cached) {
					const res = await installSiteCustomization({
						origin,
						source: text,
						spec,
						specHash,
						build: cached.build,
						verification: cached.verification,
						buildSource: 'compiled',
						offer: newOffer,
						surface,
						incognito: false,
						reason: 'offer-update',
					});
					if (res.status === 'already-approved' || res.status === 'already-pending') {
						return { status: 'up-to-date', message: `Already up to date with ${origin}.` };
					}
					return {
						status: res.status === 'staged' ? 'staged' : 'pending',
						message: res.status === 'staged' ? 'Update staged from the cached local build. Review and click Approve update.' : 'Updated from cached local build.',
						id: res.id,
						title: spec.title,
						cached: true,
					};
				}
			}
			const intentReply = await stageCompileIntent({
				origin,
				source: text,
				spec,
				specHash,
				surface,
				offer: { ...newOffer, kind: 'spec' },
				incognito,
			});
			return {
				status: 'needs-compile',
				message: 'Confirm AI compilation below to build and stage the updated spec.',
				compileToken: intentReply.compileToken!,
				title: intentReply.title,
				origin,
			};
		}
	}

	// Tier 2: no accessible open tab, but persistent host permission exists (never bypasses SRI).
	if (await hasOriginPermission(origin)) {
		const maxBytes = installed.offer.kind === 'bundle' ? MAX_BUNDLE_BYTES : MAX_SPEC_BYTES;
		const bytes = await fetchOfferBytes(installed.offer.url, maxBytes, (input, init) => fetch(input, init));
		try {
			await verifyIntegrity(bytes, installed.offer.integrity);
			return { status: 'up-to-date', message: `Already up to date with ${origin}.` };
		} catch (error) {
			if (error instanceof OfferError && error.code === 'offer-integrity-mismatch') {
				return {
					status: 'needs-visit',
					message: `The file at ${installed.offer.url} changed on the server. Visit ${origin} and click the Graft toolbar button to verify the new integrity digest and stage the update.`,
				};
			}
			throw error;
		}
	}

	// Tier 3: no accessible open tab and no host permission (never asks for <all_urls>).
	return {
		status: 'needs-visit',
		message: `Open ${origin} in a tab and click the Graft toolbar button to check for updates (Graft does not request access to all websites).`,
	};
}

/** Propagates rename migrations in declared order (matching core's applyMigrations), retaining initial symbols. */
function expandRenames(initial: Iterable<string>, migrations: Migration[] | undefined, kind: 'scope' | 'capability'): Set<string> {
	const allowed = new Set<string>(initial);
	for (const migration of migrations ?? []) {
		if (migration.op === 'rename' && migration.kind === kind && allowed.has(migration.from)) {
			allowed.add(migration.to);
		}
	}
	return allowed;
}

/**
 * Exact viewer scopes a submitted upgrade build may reference on `targetSurface`:
 *   spec.manifest.permissions
 *   ∪ scope-rename migration targets of those scopes in `targetSurface.migrations`
 *   ∪ scopes required on `targetSurface` by viewer capabilities already used by `previousBuild`
 *     (and their capability-rename migration targets in `targetSurface.migrations`).
 */
function allowedViewerScopes(spec: Spec, previousBuild: Build, fromSurface: Surface, targetSurface: Surface): Set<string> {
	const allowed = expandRenames(spec.manifest.permissions, targetSurface.migrations, 'scope');
	const prevCaps = chromeA2UIFormat.handles(previousBuild)
		? extractRefs(previousBuild, fromSurface, chromeA2UIFormat).capabilities
		: (previousBuild.refs?.capabilities ?? []);
	const allowedCaps = expandRenames(prevCaps, targetSurface.migrations, 'capability');
	for (const cap of allowedCaps) {
		if (Object.hasOwn(targetSurface.capabilities, cap)) {
			for (const scope of targetSurface.capabilities[cap]!.scopes) {
				allowed.add(scope);
			}
		}
	}
	return allowed;
}

/**
 * Exact per-trigger scopes a submitted upgrade build may reference on `targetSurface`,
 * isolated per trigger ID `tid` (never pooled across triggers or with viewer scopes):
 *   spec.manifest.triggers[tid].permissions
 *   ∪ scope-rename migration targets of those scopes in `targetSurface.migrations`
 *   ∪ scopes required on `targetSurface` by capabilities already used by `previousBuild.triggers[tid]`
 *     (and their capability-rename migration targets in `targetSurface.migrations`).
 */
function allowedTriggerScopes(spec: Spec, previousBuild: Build, targetSurface: Surface): Map<string, Set<string>> {
	const byTrigger = new Map<string, Set<string>>();
	const declaredTriggers = spec.manifest.triggers ?? {};
	for (const [tid, specTrigger] of Object.entries(declaredTriggers)) {
		if (!Object.hasOwn(declaredTriggers, tid) || !isSafeTriggerId(tid) || !specTrigger) {
			continue;
		}
		const allowed = expandRenames(specTrigger.permissions ?? [], targetSurface.migrations, 'scope');
		const prevTrigger =
			previousBuild.triggers && Object.hasOwn(previousBuild.triggers, tid) ? previousBuild.triggers[tid] : undefined;
		const prevCaps = prevTrigger ? triggerCapabilities(prevTrigger) : [];
		const allowedCaps = expandRenames(prevCaps, targetSurface.migrations, 'capability');
		for (const cap of allowedCaps) {
			if (Object.hasOwn(targetSurface.capabilities, cap)) {
				for (const scope of targetSurface.capabilities[cap]!.scopes) {
					allowed.add(scope);
				}
			}
		}
		byTrigger.set(tid, allowed);
	}
	return byTrigger;
}

async function upgradeCustomization(
	message: Extract<OptionsMessage, { type: 'upgrade-customization' }>,
): Promise<UpgradeCustomizationReply> {
	const rawId = message.id;
	const rawIncognito = message.incognito;
	const expectedSpecHash = message.expectedSpecHash;
	const expectedBuildHash = message.expectedBuildHash;
	const rawBundle = message.bundle;
	const policy = await readManagedPolicy();
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const { installed, incognito } = await requireInstalled(rawId, rawIncognito);
	const origin = siteOriginOf(installed);
	const isSite = Boolean(origin) || isSiteFrom(installed.from);
	if (isSite && policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (installed.from === PACKAGED) {
		throw new Error('Customizations shipped with the extension are updated with the extension.');
	}
	if (expectedSpecHash !== undefined && installed.specHash !== expectedSpecHash) {
		throw new Error('This customization changed while upgrading. Reload and try again.');
	}
	if (expectedBuildHash !== undefined && (installed.verification.build ?? '') !== expectedBuildHash) {
		throw new Error('This customization changed while upgrading. Reload and try again.');
	}
	const unsafeInstalledTrigger = findUnsafeTriggerId(installed.manifest.triggers, installed.build.triggers, installed.triggerGrants);
	if (unsafeInstalledTrigger !== undefined) {
		throw new Error(`Invalid trigger id "${unsafeInstalledTrigger}".`);
	}

	const targetSurface = await targetSurfaceFor(installed);
	if (!targetSurface || targetSurface.host !== CHROME) {
		throw new Error('In-browser upgrades are only available for browser (host: chrome) customizations.');
	}
	const surfaceHistory = await read<Record<string, Surface>>('surfaceHistory', {});
	const fromSurface =
		installed.surfaceSnapshot ??
		(installed.build.surface.hash && Object.hasOwn(surfaceHistory, installed.build.surface.hash)
			? surfaceHistory[installed.build.surface.hash]
			: undefined) ??
		targetSurface;
	let specValidation = validateSpec(installed.source, { surface: targetSurface });
	if (!specValidation.ok && fromSurface.hash !== targetSurface.hash) {
		specValidation = validateSpec(installed.source, { surface: fromSurface });
	}
	if (
		!specValidation.ok ||
		!specValidation.spec ||
		specValidation.spec.manifest.host !== targetSurface.host ||
		(await hashSpec(installed.source)) !== installed.specHash
	) {
		throw new Error('The stored spec no longer validates against this browser surface.');
	}
	const spec = specValidation.spec;

	let submittedBuild: Build | undefined;
	if (rawBundle !== undefined) {
		if (typeof rawBundle !== 'object' || rawBundle === null || Array.isArray(rawBundle)) {
			throw new OfferError('offer-invalid-bundle', 'Not a customization bundle.');
		}
		const bundle = rawBundle as Partial<CustomizationBundle>;
		if (
			bundle.graft !== 1 ||
			bundle.kind !== 'customization' ||
			typeof bundle.spec?.source !== 'string' ||
			bundle.spec.source !== installed.source ||
			bundle.spec.hash !== installed.specHash ||
			!Array.isArray(bundle.builds)
		) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded bundle does not match this customization’s spec.');
		}
		const matching = bundle.builds.find(
			(entry) => typeof entry === 'object' && entry !== null && typeof entry.build === 'object' && entry.build !== null && entry.build.surface?.hash === targetSurface.hash,
		);
		if (!matching) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded bundle has no build for the current browser surface.');
		}
		submittedBuild = matching.build;
		if (
			!submittedBuild.mount ||
			typeof submittedBuild.mount !== 'object' ||
			Array.isArray(submittedBuild.mount) ||
			!submittedBuild.data ||
			typeof submittedBuild.data !== 'object' ||
			Array.isArray(submittedBuild.data) ||
			!submittedBuild.events ||
			typeof submittedBuild.events !== 'object' ||
			Array.isArray(submittedBuild.events)
		) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded build is not a valid build.');
		}
		if (!chromeA2UIFormat.handles(submittedBuild)) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded build uses an unsupported UI format.');
		}
		if (
			submittedBuild.triggers !== undefined &&
			(typeof submittedBuild.triggers !== 'object' || submittedBuild.triggers === null || Array.isArray(submittedBuild.triggers))
		) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded build has invalid triggers.');
		}
		if (isSite) {
			if (submittedBuild.mount.slot !== 'side-panel') {
				throw new OfferError('offer-invalid-bundle', 'Site-offered builds must mount in the side-panel slot.');
			}
			if (submittedBuild.triggers && Object.keys(submittedBuild.triggers).length > 0) {
				throw new OfferError('offer-invalid-bundle', 'Site-offered customizations cannot run triggers.');
			}
			checkSiteBuildBounds(submittedBuild);
		}
		if (chromeA2UIFormat.outdated?.(submittedBuild)) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded build still uses an outdated UI format.');
		}
		// ADR 0019: frozen checks MUST stay byte-for-byte identical when upgrading an existing build.
		if (canonicalJson(submittedBuild.checks) !== canonicalJson(installed.build.checks)) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded build changed the frozen checks; frozen checks must stay unchanged during an upgrade.');
		}
		// Unconditionally block viewer or trigger scope smuggling on both unchanged and changed surfaces.
		const allowedViewer = allowedViewerScopes(spec, installed.build, fromSurface, targetSurface);
		const submittedViewerScopes = extractRefs(submittedBuild, targetSurface, chromeA2UIFormat).scopes;
		if (submittedViewerScopes.some((scope) => !allowedViewer.has(scope))) {
			throw new OfferError('offer-invalid-bundle', 'Upgraded build requests permissions not in the spec.');
		}
		const allowedTriggers = allowedTriggerScopes(spec, installed.build, targetSurface);
		for (const [tid, trigger] of Object.entries(submittedBuild.triggers ?? {})) {
			if (!isSafeTriggerId(tid) || !allowedTriggers.has(tid)) {
				throw new OfferError('offer-invalid-bundle', `Upgraded build declares trigger "${tid}", which is not in the spec.`);
			}
			if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) {
				throw new OfferError('offer-invalid-bundle', `Upgraded build has an invalid trigger "${tid}".`);
			}
			const allowedForTid = allowedTriggers.get(tid)!;
			const submittedTrigScopes = triggerScopes(trigger, targetSurface);
			if (submittedTrigScopes.some((scope) => !allowedForTid.has(scope))) {
				throw new OfferError('offer-invalid-bundle', `Upgraded build requests trigger permissions not in the spec for "${tid}".`);
			}
		}
	}

	const unsafeSpecOrSubmittedTrigger = findUnsafeTriggerId(spec.manifest.triggers, submittedBuild?.triggers);
	if (unsafeSpecOrSubmittedTrigger !== undefined) {
		if (submittedBuild) {
			throw new OfferError('offer-invalid-bundle', `Invalid trigger id "${unsafeSpecOrSubmittedTrigger}".`);
		}
		throw new Error(`Invalid trigger id "${unsafeSpecOrSubmittedTrigger}".`);
	}

	const wasApproved = installed.grant !== null;
	const effectiveGrant = installed.grant ?? [...spec.manifest.permissions];
	const format = chromeA2UIFormat;
	const upgradeResult = await upgradeBuild({
		build: installed.build,
		spec,
		specHash: installed.specHash,
		grant: effectiveGrant,
		...(installed.triggerGrants ? { triggerGrant: installed.triggerGrants } : {}),
		from: fromSurface,
		to: targetSurface,
		format,
		verify: async (candidate, grant, triggerGrant) => {
			if (isSite) {
				if (candidate.mount?.slot !== 'side-panel') {
					throw new OfferError('offer-invalid-bundle', 'Site-offered builds must mount in the side-panel slot.');
				}
				if (candidate.triggers && Object.keys(candidate.triggers).length > 0) {
					throw new OfferError('offer-invalid-bundle', 'Site-offered customizations cannot run triggers.');
				}
				checkSiteBuildBounds(candidate);
			}
			const [verification] = await verifyInChrome([{ build: candidate, spec, surface: targetSurface }], {
				grant,
				...(triggerGrant ? { triggerGrant } : {}),
			});
			return verification!;
		},
		...(submittedBuild ? { regenerate: async () => submittedBuild } : {}),
	});

	const changes = upgradeResult.changes.map(describeChange);
	if (upgradeResult.outcome === 'failed' || !upgradeResult.build || !upgradeResult.verification) {
		if (submittedBuild) {
			throw new OfferError('offer-verification-failed', 'The upgraded build did not pass its frozen checks in the local sandbox.');
		}
		return {
			outcome: 'failed',
			grantPreserved: false,
			needsRegenerate: true,
			changes,
			path: upgradeResult.path,
		};
	}

	const problem = await verificationProblem(upgradeResult.verification, upgradeResult.build);
	if (!upgradeResult.verification.passed || problem) {
		throw new OfferError('offer-verification-failed', `Upgraded build verification failed${problem ? ` (${problem})` : ''}.`);
	}

	// Re-check policy & safe mode before committing.
	const policyAfter = await readManagedPolicy();
	if (isSite && policyAfter.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policyAfter.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}

	const baseManifest = wasApproved ? installed.manifest : spec.manifest;
	let upgradedManifest: SpecManifest = baseManifest;
	if (upgradeResult.outcome === 'needs_approval' && ((upgradeResult.extraScopes?.length ?? 0) > 0 || upgradeResult.extraTriggerScopes)) {
		const mergedPermissions = [...new Set([...baseManifest.permissions, ...(upgradeResult.extraScopes ?? [])])].filter((s) =>
			Object.hasOwn(targetSurface.scopes, s),
		);
		let mergedTriggers = baseManifest.triggers;
		if (upgradeResult.extraTriggerScopes && baseManifest.triggers) {
			mergedTriggers = { ...baseManifest.triggers };
			for (const [tid, extras] of Object.entries(upgradeResult.extraTriggerScopes)) {
				if (isSafeTriggerId(tid) && Object.hasOwn(mergedTriggers, tid) && mergedTriggers[tid]) {
					mergedTriggers[tid] = {
						...mergedTriggers[tid]!,
						permissions: [...new Set([...mergedTriggers[tid]!.permissions, ...extras])].filter((s) =>
							Object.hasOwn(targetSurface.scopes, s),
						),
					};
				}
			}
		}
		upgradedManifest = {
			...baseManifest,
			permissions: mergedPermissions,
			...(mergedTriggers ? { triggers: mergedTriggers } : {}),
		};
	}

	const unsafeUpgradedTrigger = findUnsafeTriggerId(upgradedManifest.triggers, upgradeResult.build.triggers);
	if (unsafeUpgradedTrigger !== undefined) {
		throw new Error(`Invalid trigger id "${unsafeUpgradedTrigger}".`);
	}

	const isOutdatedFormat = Boolean(format.outdated?.(installed.build));
	const reason: StagedUpdateReason = isOutdatedFormat ? 'format-upgrade' : 'surface-upgrade';
	const shouldStage =
		wasApproved &&
		(upgradeResult.outcome === 'needs_approval' ||
			(upgradeResult.outcome === 'regenerated' && installed.buildSource === 'bundle'));

	await withStateLock(async (tx) => {
		const latest = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const localSafeMode = await tx.readLocal('safeMode', false);
		const livePolicy = await readManagedPolicy();
		const rawCurrent = Object.hasOwn(latest, installed.id) ? latest[installed.id] : undefined;
		const currentIsSite = isSite || Boolean(rawCurrent && (isSiteFrom(rawCurrent.from) || rawCurrent.origin !== undefined));
		if (currentIsSite && livePolicy.disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		if (livePolicy.safeMode || localSafeMode) {
			throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
		}
		const writePool = (next: Record<string, Installed>) =>
			incognito ? tx.writeSession('incognitoCustomizations', next) : tx.writeLocal('customizations', next);

		// ADR 0019 race/ownership guard: refuse to clobber if revoked, approved, removed, or replaced meanwhile.
		if (
			!rawCurrent ||
			rawCurrent.specHash !== installed.specHash ||
			(rawCurrent.verification.build ?? '') !== (installed.verification.build ?? '')
		) {
			throw new Error('This customization was changed, revoked, or removed while upgrading. Reload and try again.');
		}
		const hydrated = hydrateInstalled(rawCurrent, sessionGrants);
		if (wasApproved !== (hydrated.grant !== null)) {
			throw new Error('This customization was changed, revoked, or removed while upgrading. Reload and try again.');
		}
		const unsafeCurrentTrigger =
			findUnsafeTriggerId(rawCurrent.manifest.triggers, rawCurrent.build.triggers, rawCurrent.triggerGrants) ??
			findUnsafeTriggerId(undefined, undefined, hydrated.triggerGrants);
		if (unsafeCurrentTrigger !== undefined) {
			throw new Error(`Invalid trigger id "${unsafeCurrentTrigger}".`);
		}

		if (shouldStage) {
			const staged: StagedUpdate = {
				title: rawCurrent.title,
				source: rawCurrent.source,
				manifest: upgradedManifest,
				specHash: rawCurrent.specHash,
				build: upgradeResult.build!,
				verification: upgradeResult.verification!,
				buildSource: rawCurrent.buildSource ?? 'compiled',
				...(rawCurrent.offer ? { offer: rawCurrent.offer } : {}),
				stagedAt: new Date().toISOString(),
				reason,
				surfaceSnapshot: targetSurface,
			};
			await writePool({ ...latest, [installed.id]: { ...rawCurrent, staged } });
		} else {
			const nextEntry: Installed = {
				...rawCurrent,
				manifest: upgradedManifest,
				build: upgradeResult.build!,
				verification: upgradeResult.verification!,
				surfaceSnapshot: targetSurface,
			};
			await writePool({ ...latest, [installed.id]: nextEntry });
			if (!incognito && rawCurrent.grantScope === 'session' && hydrated.grant !== null) {
				const active: SessionGrantRecord = {
					grant: [...hydrated.grant],
					...(hydrated.triggerGrants ? { triggerGrants: hydrated.triggerGrants } : {}),
					approvedAt: hydrated.approvedAt ?? new Date().toISOString(),
					specHash: rawCurrent.specHash,
					buildHash: upgradeResult.verification!.build ?? '',
				};
				await tx.writeSession('sessionGrants', {
					...sessionGrants,
					[installed.id]: { ...(Object.hasOwn(sessionGrants, installed.id) ? sessionGrants[installed.id] : {}), active },
				});
			}
			if (!wasApproved) {
				await clearPreviewInLock(tx, installed.id, incognito);
			}
		}

		if (isSite && !incognito && installed.buildSource === 'compiled' && upgradeResult.outcome === 'regenerated') {
			const key = buildCacheKey(installed.specHash, targetSurface.hash ?? '');
			const currentCache = await tx.readLocal<Record<string, CachedBuild>>('buildCache', {});
			const cachePolicy = await readManagedPolicy();
			if (!cachePolicy.disableSiteOffers && !cachePolicy.safeMode) {
				await tx.writeLocal(
					'buildCache',
					putBuildCache(currentCache, key, { build: upgradeResult.build!, verification: upgradeResult.verification!, cachedAt: new Date().toISOString() }),
				);
			}
		}
	});

	return {
		outcome: upgradeResult.outcome,
		grantPreserved: wasApproved && !shouldStage,
		...(shouldStage ? { staged: true } : {}),
		...(upgradeResult.extraScopes?.length ? { extraScopes: upgradeResult.extraScopes } : {}),
		...(upgradeResult.extraTriggerScopes && Object.keys(upgradeResult.extraTriggerScopes).length > 0
			? { extraTriggerScopes: upgradeResult.extraTriggerScopes }
			: {}),
		changes,
		path: upgradeResult.path,
	};
}

const optionsHandlers: OptionsHandlers = {
	list: () => listed(),
	surfaces: async () => (await loadPackaged()).surfaces,
	'install-bundle': (message) => installUserBundle(message.bundle),
	remove: async (message) => {
		await removeUserCustomization(message.id, message.incognito);
		return null;
	},
	'authoring-config': () => read<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING),
	'save-authoring-config': (message) => {
		const rawConfig = message.config;
		const patch = typeof rawConfig === 'object' && rawConfig !== null ? rawConfig : {};
		const provider = patch.provider;
		const rawModel = patch.model;
		const rawApiKey = patch.apiKey;
		const hasBaseUrl = Object.hasOwn(patch, 'baseUrl');
		const nextBaseUrl = hasBaseUrl ? normalizeProviderBaseUrl(typeof patch.baseUrl === 'string' ? patch.baseUrl : undefined) : undefined;
		const nextProvider = provider === 'anthropic' || provider === 'openai' || provider === 'gemini' ? provider : undefined;
		const nextModel = typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim() : undefined;
		const nextApiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : undefined;
		return update<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING, (current) => {
			const baseUrl = hasBaseUrl ? nextBaseUrl : current.baseUrl;
			return {
				provider: nextProvider ?? current.provider,
				model: nextModel ?? current.model,
				apiKey: nextApiKey !== undefined ? nextApiKey : current.apiKey,
				...(baseUrl ? { baseUrl } : {}),
			};
		});
	},
	activity: () => activity(),
	undo: async (message) => {
		// The page redraws from the log; the entry itself, with the reverse call's input, stays here.
		const entry = message.entry;
		if (typeof entry !== 'string') {
			throw new Error('There is nothing to undo there.');
		}
		await undo(entry);
		return null;
	},
	'safe-mode': async (message) => {
		const on = message.on === true;
		if (!on && (await readManagedPolicy()).safeMode) {
			throw new Error(POLICY_SAFE_MODE_REASON);
		}
		await queue.exclusive(async () => {
			if (!on && (await readManagedPolicy()).safeMode) {
				throw new Error(POLICY_SAFE_MODE_REASON);
			}
			await localStorageBackend.set({ safeMode: on });
		});
		return null;
	},
	'pause-all': async (message) => {
		const paused = message.paused === true;
		await update('triggersPaused', false, () => paused);
		return null;
	},
	trigger: async (message, now) => {
		const rawId = message.id;
		const trigger = message.trigger;
		const op = message.op;
		const { installed } = await requireInstalled(rawId, false);
		const surface = await surfaceOf(installed);
		if (typeof trigger !== 'string' || !isSafeTriggerId(trigger)) {
			throw new Error(`Invalid trigger id "${typeof trigger === 'string' ? trigger : ''}".`);
		}
		const triggers = installed.build.triggers;
		if (!surface || !triggers || !Object.hasOwn(triggers, trigger)) {
			throw new Error(`It has no trigger "${trigger}".`);
		}
		const state = stateFor(installed, trigger, await triggerStates());
		// Pause and resume change the state as it is stored when their turn in the queue comes, never a copy read
		// before: a run that saved meanwhile keeps its schedule and the targets it handled.
		if (op === 'pause' || op === 'resume') {
			await update<Record<string, TriggerState>>('triggers', {}, (states) => pauseOrResume(states, installed, trigger, op, now));
			return null;
		}
		const why = await unrunnable(installed, surface, trigger);
		if (why) {
			throw new Error(why);
		}
		if (op === 'run' && (await safeMode())) {
			throw new Error(SAFE_MODE_REASON);
		}
		if (op === 'run' && state.paused) {
			throw new Error('It is paused: resume it first, or try a dry run.');
		}
		if (op === 'run' || op === 'dry-run') {
			return runTrigger(installed, surface, trigger, op === 'run' ? 'manual' : 'dry-run', now);
		}
		throw new Error('Unknown message.');
	},
	preview: async (message, now) => {
		const rawId = message.id;
		const rawIncognito = message.incognito;
		const on = message.on === true;
		const { installed, incognito } = await requireInstalled(rawId, rawIncognito);
		const origin = siteOriginOf(installed);
		const isSite = Boolean(origin) || isSiteFrom(installed.from);
		if (on) {
			const policy = await readManagedPolicy();
			if (isSite && policy.disableSiteOffers) {
				throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
			}
			const surface = await surfaceOf(installed);
			const why = installed.grant
				? 'It is approved already.'
				: policy.safeMode || (await read('safeMode', false))
					? SAFE_MODE_REASON
					: surface
						? await unverified(installed, surface)
						: 'The extension does not know this version of the app.';
			if (why) {
				throw new Error(why);
			}
			// Re-check managed policy after async unverified() before acquiring withStateLock.
			const policyAfter = await readManagedPolicy();
			if (isSite && policyAfter.disableSiteOffers) {
				throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
			}
			if (policyAfter.safeMode) {
				throw new Error(SAFE_MODE_REASON);
			}
		}

		await withStateLock(async (tx) => {
			if (!on) {
				await clearPreviewInLock(tx, installed.id, incognito);
				return;
			}
			const latest = incognito
				? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
				: await tx.readLocal<Record<string, Installed>>('customizations', {});
			const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
			const previews = incognito
				? await tx.readSession<Record<string, Preview>>('incognitoPreviews', {})
				: await tx.readLocal<Record<string, Preview>>('previews', {});
			const localSafeMode = await tx.readLocal('safeMode', false);
			const livePolicy = await readManagedPolicy();
			const rawCurrent = Object.hasOwn(latest, installed.id) ? latest[installed.id] : undefined;
			const currentIsSite = isSite || Boolean(rawCurrent && (isSiteFrom(rawCurrent.from) || rawCurrent.origin !== undefined));
			if (currentIsSite && livePolicy.disableSiteOffers) {
				throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
			}
			if (livePolicy.safeMode || localSafeMode) {
				throw new Error(SAFE_MODE_REASON);
			}
			if (!rawCurrent) {
				throw new Error('No such customization.');
			}
			if (
				rawCurrent.specHash !== installed.specHash ||
				(rawCurrent.verification.build ?? '') !== (installed.verification.build ?? '')
			) {
				throw new Error('This customization changed while starting the preview. Reload and try again.');
			}
			const hydrated = hydrateInstalled(rawCurrent, sessionGrants);
			if (hydrated.grant !== null) {
				throw new Error('It is approved already.');
			}
			const entry: Preview = {
				until: now + PREVIEW_MINUTES * 60_000,
				specHash: rawCurrent.specHash,
				...(rawCurrent.verification.build ? { buildHash: rawCurrent.verification.build } : {}),
			};
			const { [installed.id]: _previous, ...rest } = previews;
			if (incognito) {
				await tx.writeSession('incognitoPreviews', { ...rest, [installed.id]: entry });
			} else {
				await tx.writeLocal('previews', { ...rest, [installed.id]: entry });
			}
		});
		return null;
	},
	approve: (message, now) => approveOrRevoke('approve', message, now),
	revoke: (message, now) => approveOrRevoke('revoke', message, now),
	'get-compile-intent': async (message, now) => {
		const policy = await readManagedPolicy();
		if (policy.disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		if (policy.safeMode || (await read('safeMode', false))) {
			throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
		}
		const rawToken = (message as { token?: unknown }).token;
		const token = typeof rawToken === 'string' ? rawToken : '';
		if (!token || !isSafeRecordKey(token)) {
			return null;
		}
		return withStateLock(async (tx) => {
			const current = await tx.readSession<Record<string, StagedCompileIntent>>('compileIntents', {});
			const localSafeMode = await tx.readLocal('safeMode', false);
			const livePolicy = await readManagedPolicy();
			if (livePolicy.disableSiteOffers) {
				throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
			}
			if (livePolicy.safeMode || localSafeMode) {
				throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
			}
			const pruned = pruneCompileIntents(current, now);
			if (Object.keys(pruned).length !== Object.keys(current).length) {
				await tx.writeSession('compileIntents', pruned);
			}
			return Object.hasOwn(pruned, token) ? pruned[token]! : null;
		});
	},
	'discard-compile-intent': async (message, now) => {
		const rawToken = (message as { token?: unknown }).token;
		const token = typeof rawToken === 'string' ? rawToken : '';
		if (!token || !isSafeRecordKey(token)) {
			return null;
		}
		await updateSession<Record<string, StagedCompileIntent>>('compileIntents', {}, (current) => {
			const pruned = pruneCompileIntents(current, now);
			if (!Object.hasOwn(pruned, token)) {
				return pruned;
			}
			const { [token]: _removed, ...rest } = pruned;
			return rest;
		});
		return null;
	},
	'commit-site-compile': (message, now) => commitSiteCompile(message, now),
	'get-customization-source': async (message): Promise<CustomizationSourceReply> => {
		const { installed } = await requireInstalled(message.id, message.incognito);
		const surface = await targetSurfaceFor(installed);
		const origin = siteOriginOf(installed);
		const parsed = validateSpec(installed.source).spec;
		return {
			id: installed.id,
			title: installed.title,
			source: installed.source,
			specHash: installed.specHash,
			...(installed.verification.build ? { buildHash: installed.verification.build } : {}),
			...(origin ? { origin } : {}),
			...(installed.buildSource ? { buildSource: installed.buildSource } : {}),
			...(installed.incognito ? { incognito: true } : {}),
			permissions: installed.manifest.permissions.map((scope) => ({ scope, title: surface?.scopes[scope]?.title ?? scope })),
			criteria: (parsed?.criteria ?? []).map((c) => ({ id: c.id, text: c.text })),
			checks: installed.build.checks,
			previousBuild: installed.build,
		};
	},
	'rebuild-site-customization': (message) => rebuildSiteCustomization(message),
	'approve-staged': (message, now) => approveStaged(message, now),
	'discard-staged': (message) => discardStaged(message),
	rollback: (message) => rollbackInstalled(message),
	'check-site-update': (message) => checkSiteUpdate(message),
	'upgrade-customization': (message) => upgradeCustomization(message),
	'build-cache-stats': async (): Promise<BuildCacheStats> => {
		const cache = await read<Record<string, CachedBuild>>('buildCache', {});
		const entries = Object.keys(cache).length;
		const bytes = entries === 0 ? 0 : new TextEncoder().encode(JSON.stringify(cache)).byteLength;
		return { entries, bytes, limit: BUILD_CACHE_LIMIT, maxBytes: MAX_BUILD_CACHE_BYTES };
	},
	'clear-build-cache': async () => {
		let cleared = 0;
		await update<Record<string, CachedBuild>>('buildCache', {}, (current) => {
			cleared = Object.keys(current).length;
			return {};
		});
		return { cleared };
	},
};

async function fromOptions<M extends OptionsMessage>(message: M, now: number = Date.now()): Promise<OptionsReplies[M['type']]> {
	const type = message.type;
	if (typeof type !== 'string' || !Object.hasOwn(optionsHandlers, type)) {
		throw new Error('Unknown message.');
	}
	const handler = optionsHandlers[type] as unknown as (msg: M, now: number) => Promise<OptionsReplies[M['type']]>;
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

function snapshotSenderTab(raw: unknown): chrome.tabs.Tab | undefined {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return undefined;
	}
	const tab = raw as Record<string, unknown>;
	const id = tab.id;
	const url = tab.url;
	const incognito = tab.incognito;
	const windowId = tab.windowId;
	const cookieStoreId = tab.cookieStoreId;
	return {
		...(typeof id === 'number' && Number.isInteger(id) && id >= 0 ? { id } : {}),
		...(typeof url === 'string' ? { url } : {}),
		incognito: Boolean(incognito),
		...(typeof windowId === 'number' && Number.isInteger(windowId) && windowId >= 0 ? { windowId } : {}),
		...(typeof cookieStoreId === 'string' && cookieStoreId.length > 0 ? { cookieStoreId } : {}),
	} as chrome.tabs.Tab;
}

/** Answers a message from the extension's own content scripts and pages; anything else is refused. */
async function handle(message: unknown, sender: chrome.runtime.MessageSender): Promise<Reply<unknown>> {
	try {
		await whenReady();
		if (typeof sender !== 'object' || sender === null || typeof message !== 'object' || message === null) {
			throw new Error('Refused.');
		}
		const senderId = sender.id;
		const rawSenderUrl = sender.url;
		const senderUrl = typeof rawSenderUrl === 'string' ? rawSenderUrl : undefined;
		const senderFrameId = sender.frameId;
		const rawSenderTab = sender.tab;
		if (senderId !== browser.runtime.id) {
			throw new Error('Refused.');
		}
		const own = browser.runtime.getURL('');
		if (senderUrl?.startsWith(own) && !senderFrameId) {
			if (isExtensionPage(senderUrl, 'sidepanel.html')) {
				const rawType = (message as { type?: unknown }).type;
				if (typeof rawType !== 'string' || !rawType.startsWith('panel-')) {
					throw new Error('Refused.');
				}
				const safeTab = snapshotSenderTab(rawSenderTab);
				const safeSender: chrome.runtime.MessageSender = {
					id: senderId,
					url: senderUrl,
					...(senderFrameId !== undefined ? { frameId: senderFrameId } : {}),
					...(safeTab !== undefined ? { tab: safeTab } : {}),
				};
				return { ok: true, value: await fromPanel(rawType, message as Extract<PageMessage, { type: `panel-${string}` }>, safeSender) };
			}
			if (isExtensionPage(senderUrl, 'options.html')) {
				return { ok: true, value: await fromOptions(message as OptionsMessage) };
			}
			throw new Error('Refused.');
		}
		// A content script in a top-level page; the URL is the browser's, not something the page says.
		if (!rawSenderTab || senderFrameId !== 0 || !senderUrl) {
			throw new Error('Refused.');
		}
		return { ok: true, value: await fromContent(message as ContentMessage, senderUrl) };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
			...(error instanceof OfferError ? { code: error.code } : {}),
		};
	}
}

browser.runtime.onMessage.addListener((message, sender, reply) => {
	void handle(message, sender).then(reply);
	return true;
});

// Restrict storage.local and storage.session to trusted extension contexts where supported (Chrome MV3);
// Firefox does not implement setAccessLevel, so guard with optional chaining.
type RestrictedStorageArea = {
	setAccessLevel?: (options: { accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }) => Promise<void>;
};
const localStorageArea = browser.storage.local as typeof chrome.storage.local & RestrictedStorageArea;
void Promise.resolve(localStorageArea.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })).catch(() => {});
const sessionStorageArea = browser.storage?.session as (typeof chrome.storage.session & RestrictedStorageArea) | undefined;
void Promise.resolve(sessionStorageArea?.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })).catch(() => {});

// Warm up managed storage PolicyService eagerly on SW startup so the first panel/options
// message does not block behind Chromium's cold-start PolicyService initialization.
if (hasManagedOnChanged) {
	void readManagedPolicy();
}

function nudgePanelRescan(tab?: chrome.tabs.Tab): void {
	try {
		void Promise.resolve(
			browser.runtime.sendMessage?.({ type: 'panel-rescan', ...(typeof tab?.id === 'number' ? { tabId: tab.id } : {}) }),
		).catch(() => {});
	} catch {
		// Side panel may not be open yet; it scans on load.
	}
}

// The toolbar button grants `activeTab` and opens the side panel (Chrome) or sidebar (Firefox)
// synchronously inside the user-gesture callback without closing it if already open, then nudges
// the open panel to re-scan the active tab now that `activeTab` is granted (ADR 0021).
if (typeof browser.sidePanel?.open === 'function') {
	void Promise.resolve(browser.sidePanel.setPanelBehavior?.({ openPanelOnActionClick: false })).catch(() => {});
	browser.action?.onClicked?.addListener((tab) => {
		if (typeof tab?.windowId === 'number') {
			void Promise.resolve(browser.sidePanel!.open({ windowId: tab.windowId })).catch(() => {});
		}
		nudgePanelRescan(tab);
	});
} else if (typeof browser.sidebarAction?.open === 'function') {
	browser.action?.onClicked?.addListener((tab) => {
		void Promise.resolve(browser.sidebarAction!.open()).catch(() => {});
		nudgePanelRescan(tab);
	});
} else if (browser.sidePanel?.setPanelBehavior) {
	void Promise.resolve(browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })).catch(() => {});
} else if (browser.sidebarAction?.toggle) {
	browser.action?.onClicked?.addListener(() => {
		void Promise.resolve(browser.sidebarAction?.toggle()).catch(() => {});
	});
}

/**
 * For the end-to-end tests and debugging from the service worker's own
 * console; not reachable from pages. `runTrigger`, `tick` and `fireEvent`
 * take a clock, so a test can run "a week later" without waiting a week.
 */
(globalThis as { graft?: unknown }).graft = {
	whenReady,
	readManagedPolicy,
	handle,
	stored,
	store,
	incognitoStored,
	installPackaged,
	installUserBundle,
	collectOfferLinks,
	collectPageContext,
	fetchOfferInTab,
	guardTracker: {
		...guardTracker,
		reset(key?: string) {
			guardTracker.reset(key);
			if (key === undefined) {
				guardHydrationEpoch++;
				guardsHydrating = false;
				pendingResetKeys.clear();
				guardsHydrated = Promise.resolve();
				return withStateLock(async (tx) => {
					await tx.writeLocal('guardState', {});
					await tx.writeSession('incognitoGuardState', {});
				}).catch(() => {});
			}
			if (guardsHydrating) {
				pendingResetKeys.add(key);
			}
			return withStateLock(async (tx) => {
				if (!isSafeRecordKey(key)) {
					return;
				}
				if (!key.startsWith('incognito:')) {
					const localSnap = await tx.readLocal<GuardSnapshot>('guardState', {});
					if (Object.hasOwn(localSnap, key)) {
						const { [key]: _removed, ...rest } = localSnap;
						await tx.writeLocal('guardState', rest);
					}
				}
				if (!key.startsWith('normal:')) {
					const sessionSnap = await tx.readSession<GuardSnapshot>('incognitoGuardState', {});
					if (Object.hasOwn(sessionSnap, key)) {
						const { [key]: _removed, ...rest } = sessionSnap;
						await tx.writeSession('incognitoGuardState', rest);
					}
				}
			}).catch(() => {});
		},
	},
	tick,
	fireEvent,
	runTrigger: async (id: string, trigger: string, options: { now?: number; dryRun?: boolean } = {}) => {
		const dryRun = options.dryRun === true;
		const now = options.now ?? Date.now();
		const customizations = await localStored();
		const installed = typeof id === 'string' && isSafeRecordKey(id) && Object.hasOwn(customizations, id) ? customizations[id] : undefined;
		const surface = installed ? await surfaceOf(installed) : undefined;
		if ((await safeMode()) && !dryRun) {
			throw new Error(SAFE_MODE_REASON);
		}
		if (!installed || !surface) {
			throw new Error('No such customization.');
		}
		if (typeof trigger !== 'string' || !isSafeTriggerId(trigger)) {
			throw new Error(`Invalid trigger id "${typeof trigger === 'string' ? trigger : ''}".`);
		}
		const why = await unrunnable(installed, surface, trigger);
		if (why) {
			throw new Error(why);
		}
		return runTrigger(installed, surface, trigger, dryRun ? 'dry-run' : 'manual', now);
	},
};
