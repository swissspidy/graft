import {
	auditChecks,
	BridgeInvokeError,
	canonicalJson,
	compileSchema,
	createGuardTracker,
	describeChange,
	describeCheck,
	enforceCeilings,
	evaluateUndoPrecondition,
	extractRefs,
	GuardError,
	hashSpec,
	isBridgeBuild,
	scrubHealthLocation,
	staticCheck,
	triggerCapabilities,
	triggerScopes,
	undoOf,
	upgradeBuild,
	validateBuild,
	validateSpec,
	verificationProblem,
	checkBoundaryAdmission,
	type BoundaryReport,
	type BridgeBuild,
	type Build,
	type Capability,
	type CustomizationBundle,
	type CustomizationHealth,
	type EnvironmentCeilings,
	type EnvironmentKind,
	type GuardSnapshot,
	type HealthDriftEvent,
	type HealthReason,
	type HealthReport,
	type HealthTriggerFailure,
	type Migration,
	type RequiredBoundaryLevel,
	type Spec,
	type SpecManifest,
	type Surface,
	type Verification,
} from '@swissspidy/graft-core';
import { CHROME, browserModel } from '../browser/surface.ts';
import { originScopedTabs, putStorageEntry, tabJson, tabsPerform, validateChromeInput, validateStorageKey } from '../browser/tabs.ts';
import { browserA2UIFormat, chromeA2UIFormat, chromeBridgeFormat, extensionFormatForBuild } from '../host/a2ui.ts';
import { activityFrom, activityFromAsync, appendActivity, changedNothing, describeActivity, shownInput, undoRefusal, worthRecording, type Activity, type ActivitySource } from '../host/activity.ts';
import { containsUndefinedOrCycle } from '../host/bridge-keys.ts';
import { verifyInContractSandbox } from '../host/contract-sandbox.ts';
import { describersFor } from '../host/describe.ts';
import {
	assertBoundaryAdmitted,
	callHttpEnvironment,
	effectiveCeilings,
	EnvironmentError,
	environmentIdForUrl,
	isNativeEnvironmentUrl,
	normalizeEnvironmentUrl,
	normalizeNativeEnvironmentUrl,
	pairHttpEnvironment,
	probeHttpEnvironment,
	toBoundarySummary,
	validateCeilingRequest,
	verifyEnvironmentChallenge,
	type CallableHttpEnvironment,
	type EnvDescriptor,
	type EnvHandleMetadata,
	type ListedEnvironment,
	type StoredEnvironment,
} from '../host/environments.ts';
import {
	act,
	asPreview,
	fromBundle,
	gatewayCall,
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
	type Perform,
	type PreviousApproved,
	type SiteOfferRef,
	type StagedPromotionApproval,
	type StagedUpdate,
	type StagedUpdateReason,
} from '../host/gateway.ts';
import { CallError } from '../host/http.ts';
import {
	appCustomizationId,
	appFrom,
	appOriginOf,
	BRIDGE_NAMESPACE_RE,
	BUILD_CACHE_LIMIT,
	buildCacheKey,
	checkSiteBuildBounds,
	cleanOfferText,
	collectBuildLiteralUrls,
	COMPILE_INTENT_TTL_MS,
	decodeOfferText,
	fetchOfferBytes,
	hasForbiddenProtoKey,
	hasUrlCredentials,
	isAppFrom,
	isLoopbackOrigin,
	isSafeRecordKey,
	isSafeTriggerId,
	isSiteFrom,
	isTrustworthyOrigin,
	isUntrustedFrom,
	MAX_BUILD_CACHE_BYTES,
	MAX_BUNDLE_BYTES,
	MAX_INCOGNITO_SITE_INSTALLS,
	MAX_SITE_INSTALLS,
	MAX_SITE_SPEC_TITLE,
	MAX_SPEC_BYTES,
	MAX_SURFACE_BYTES,
	normalizeOfferLinks,
	OfferError,
	pruneCompileIntents,
	putBuildCache,
	putCompileIntent,
	sameOrigin,
	siteCustomizationId,
	siteFrom,
	siteOriginOf,
	untrustedOriginOf,
	validateBrowserSpecForSurface,
	validateSiteSpec,
	verifyIntegrity,
	verifySiteBundle,
	type CachedBuild,
	type RawOfferLink,
	type StagedCompileIntent,
} from '../host/offers.ts';
import { exactOriginMatches, originMatches, pathWithinBasePath } from '../host/pages.ts';
import { afterRun, describeTrigger, dueTriggers, eventTriggers, nextRun, pauseOrResume, runInstalledTrigger, SAFE_MODE_REASON, stateFor, stopReason, stoppable, triggerKey, unrunnable, type TriggerState } from '../host/runner.ts';
import {
	bridgeIsoScriptId,
	bridgeMainScriptId,
	mapOfferErrorToSurfaceError,
	MAX_INCOGNITO_SITE_SURFACES,
	MAX_SITE_SURFACES,
	originPermissionPattern,
	privateBridgeIsoScriptId,
	privateBridgeMainScriptId,
	privateSiteContentScriptId,
	siteContentScriptId,
	siteContentScriptMatches,
	SiteSurfaceError,
	validateSiteSurface,
	type StoredSiteSurface,
} from '../host/site-surfaces.ts';
import { HOST, appModel } from '../host/surface.ts';
import { validateUndoCall } from '../host/undo.ts';
import { verifyInChrome } from '../node/chrome-sandbox.ts';
import type {
	ActivityReply,
	AuthoringConfig,
	BridgeConnectReply,
	BridgeMethodDescriptor,
	BridgeNamespaceInfo,
	BuildCacheStats,
	CheckSiteSurfaceUpdateReply,
	CheckSiteUpdateReply,
	ContentMessage,
	CustomizationSourceReply,
	DriftEvent,
	Listed,
	ListedSiteSurface,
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
	PanelSurfaceEnableReply,
	Reply,
	RunRecord,
	SiteOfferInfo,
	UpgradeCustomizationReply,
} from './messages.ts';
import { checkDailyAiBudget, createAiCapabilities, redactApiKey, reserveDailyAiBudget, type AiCapabilityUsage } from './ai.ts';
import { normalizeProviderBaseUrl } from './authoring.ts';
import {
	buildListedEnvironments,
	callNativeEnvironment,
	pairNativeEnvironment,
	probeNativeEnvironment,
	runFenceOperation,
	toEnvDescriptor,
	verifyNativeEnvironmentChallenge,
} from './environments.ts';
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
const SURFACE_HISTORY_LIMIT = 24;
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
	staged?: SessionGrantRecord;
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
	writeLocalMany(items: Record<string, unknown>): Promise<void>;
	readSession<T>(key: string, fallback: T): Promise<T>;
	writeSession<T>(key: string, value: T): Promise<void>;
	writeSessionMany(items: Record<string, unknown>): Promise<void>;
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
				writeLocalMany: (items) => localStorageBackend.set(items),
				readSession: peekSession,
				writeSession: (key, value) => sessionStorageBackend.set({ [key]: value }),
				writeSessionMany: (items) => sessionStorageBackend.set(items),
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
	if (!key.startsWith(prefix)) {
		return false;
	}
	const suffix = key.slice(prefix.length);
	if (suffix.startsWith('method:')) {
		const method = suffix.slice('method:'.length);
		return method.length > 0 && !method.includes(':');
	}
	return suffix.length > 0 && !suffix.includes(':');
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

function withoutSessionGrant(
	current: Record<string, SessionGrantEntry>,
	id: string,
	which: 'all' | 'active' | 'previous' | 'staged' = 'all',
): Record<string, SessionGrantEntry> {
	if (!Object.hasOwn(current, id)) {
		return current;
	}
	if (which === 'all') {
		const { [id]: _removed, ...rest } = current;
		return rest;
	}
	const entry = current[id]!;
	const nextEntry: SessionGrantEntry = {
		...(which !== 'active' && entry.active ? { active: entry.active } : {}),
		...(which !== 'previous' && entry.previous ? { previous: entry.previous } : {}),
		...(which !== 'staged' && entry.staged ? { staged: entry.staged } : {}),
	};
	if (!nextEntry.active && !nextEntry.previous && !nextEntry.staged) {
		const { [id]: _removed, ...rest } = current;
		return rest;
	}
	return { ...current, [id]: nextEntry };
}

let managedPolicyInFlight: Promise<ManagedPolicy> | undefined;
let managedPolicyGeneration = 0;
const hasManagedOnChanged = typeof browser.storage?.onChanged?.addListener === 'function';

if (hasManagedOnChanged) {
	browser.storage.onChanged.addListener((changes, area) => {
		if (area === 'managed') {
			managedPolicyGeneration += 1;
			managedPolicyInFlight = undefined;
			const policyRestricted =
				changes?.safeMode?.newValue === true || changes?.disableSiteOffers?.newValue === true;
			if (policyRestricted) {
				clearAllEnvSessionsInMemory();
			}
			void Promise.resolve()
				.then(() => syncDynamicContentScripts())
				.catch(() => {});
			void Promise.resolve()
				.then(async () => {
					if (policyRestricted) {
						await notifyAllTabsBridgeAndEnvRevoked();
					}
					await notifyOriginTabsMountsChanged();
				})
				.catch(() => {});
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
	if (next.staged?.readyToPromote?.grantScope === 'session') {
		const { triggerGrants: _t, ...approvalRest } = next.staged.readyToPromote;
		next = { ...next, staged: { ...next.staged, readyToPromote: { ...approvalRest, grant: [] } } };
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

async function localSiteSurfaces(): Promise<Record<string, StoredSiteSurface>> {
	const raw = await read<Record<string, StoredSiteSurface>>('siteSurfaces', {});
	return Object.fromEntries(Object.entries(raw).filter(([origin]) => Object.hasOwn(raw, origin) && isSafeRecordKey(origin)));
}

async function incognitoSiteSurfaces(): Promise<Record<string, StoredSiteSurface>> {
	const raw = await readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {});
	return Object.fromEntries(Object.entries(raw).filter(([origin]) => Object.hasOwn(raw, origin) && isSafeRecordKey(origin)));
}

/** Collects every surface hash actively referenced by installed customizations in a single privacy scope. */
function referencedSurfaceHashes(pool: Record<string, Installed>): Set<string> {
	const hashes = new Set<string>();
	for (const item of Object.values(pool)) {
		for (const hash of [item.build?.surface?.hash, item.staged?.build?.surface?.hash, item.previous?.build?.surface?.hash]) {
			if (typeof hash === 'string' && hash.length > 0 && isSafeRecordKey(hash)) {
				hashes.add(hash);
			}
		}
	}
	return hashes;
}

function mergeSurfaceHistory(
	current: Record<string, Surface>,
	surfaces: Surface[],
	protectedHashes?: ReadonlySet<string>,
): Record<string, Surface> {
	const entries = Object.entries(current).filter(([hash]) => Object.hasOwn(current, hash) && isSafeRecordKey(hash));
	for (const surface of surfaces) {
		if (!surface.hash || !isSafeRecordKey(surface.hash)) {
			continue;
		}
		const existingIndex = entries.findIndex(([hash]) => hash === surface.hash);
		if (existingIndex >= 0) {
			entries.splice(existingIndex, 1);
		}
		entries.push([surface.hash, surface]);
	}
	if (entries.length <= SURFACE_HISTORY_LIMIT || !protectedHashes || protectedHashes.size === 0) {
		return Object.fromEntries(entries.slice(-SURFACE_HISTORY_LIMIT));
	}
	const protectedEntries = entries.filter(([hash]) => protectedHashes.has(hash));
	const evictableBudget = Math.max(0, SURFACE_HISTORY_LIMIT - protectedEntries.length);
	const evictableEntries = entries.filter(([hash]) => !protectedHashes.has(hash));
	const keptEvictable = evictableBudget > 0 ? evictableEntries.slice(-evictableBudget) : [];
	const keptSet = new Set<string>([...protectedEntries.map(([hash]) => hash), ...keptEvictable.map(([hash]) => hash)]);
	return Object.fromEntries(entries.filter(([hash]) => keptSet.has(hash)));
}

async function localSurfaceHistory(): Promise<Record<string, Surface>> {
	const raw = await read<Record<string, Surface>>('surfaceHistory', {});
	return Object.fromEntries(Object.entries(raw).filter(([hash]) => Object.hasOwn(raw, hash) && isSafeRecordKey(hash)));
}

async function incognitoSurfaceHistory(): Promise<Record<string, Surface>> {
	const raw = await readSession<Record<string, Surface>>('incognitoSurfaceHistory', {});
	return Object.fromEntries(Object.entries(raw).filter(([hash]) => Object.hasOwn(raw, hash) && isSafeRecordKey(hash)));
}

async function recordSurfaceHistory(surfaces: Surface[], incognito = false): Promise<void> {
	if (incognito) {
		await sessionQueue.exclusive(async (peek) => {
			const current = await peek<Record<string, Surface>>('incognitoSurfaceHistory', {});
			const needsEviction = Object.keys(current).length + surfaces.length > SURFACE_HISTORY_LIMIT;
			const protectedHashes = needsEviction
				? referencedSurfaceHashes(await peek<Record<string, Installed>>('incognitoCustomizations', {}))
				: undefined;
			await sessionStorageBackend.set({
				incognitoSurfaceHistory: mergeSurfaceHistory(current, surfaces, protectedHashes),
			});
		});
		return;
	}
	await queue.exclusive(async (peek) => {
		const current = await peek<Record<string, Surface>>('surfaceHistory', {});
		const needsEviction = Object.keys(current).length + surfaces.length > SURFACE_HISTORY_LIMIT;
		const protectedHashes = needsEviction
			? referencedSurfaceHashes(await peek<Record<string, Installed>>('customizations', {}))
			: undefined;
		await localStorageBackend.set({
			surfaceHistory: mergeSurfaceHistory(current, surfaces, protectedHashes),
		});
	});
}

/**
 * Resolves the compatible verified `host: browser` surface for an `app:` customization on an
 * origin whose site surface is stored (`storedSite`). Supports mixed-version review and rollback
 * by checking `storedSite.surface`, `storedSite.pendingUpdate.surface`, same-origin
 * same-privacy-mode surface history, and finally a canonically revalidated `installed.surfaceSnapshot`
 * without weakening origin, hash, or `storedSite.basePath` containment verification.
 */
async function resolveAppSurfaceFor(
	installed: Installed,
	storedSite: StoredSiteSurface,
	history: Record<string, Surface>,
): Promise<Surface | undefined> {
	if (appOriginOf(installed) !== storedSite.origin) {
		return undefined;
	}
	const targetHash = installed.build.surface.hash;
	if (!targetHash) {
		return undefined;
	}
	let activeBasePath = storedSite.basePath;
	if (activeBasePath === undefined) {
		try {
			activeBasePath = appModel(storedSite.surface).app.basePath;
		} catch {
			return undefined;
		}
	}
	const withinStoredBasePath = (candidate: Surface): boolean => {
		let candidateBasePath: string | undefined;
		try {
			candidateBasePath = appModel(candidate).app.basePath;
		} catch {
			return false;
		}
		if (activeBasePath === undefined) {
			return true;
		}
		return candidateBasePath !== undefined && pathWithinBasePath(candidateBasePath, activeBasePath);
	};
	if (storedSite.surface.hash === targetHash) {
		return withinStoredBasePath(storedSite.surface) ? storedSite.surface : undefined;
	}
	if (storedSite.pendingUpdate?.surface.hash === targetHash) {
		return withinStoredBasePath(storedSite.pendingUpdate.surface) ? storedSite.pendingUpdate.surface : undefined;
	}
	if (isSafeRecordKey(targetHash) && Object.hasOwn(history, targetHash)) {
		const historical = history[targetHash];
		if (historical && historical.host === HOST && historical.hash === targetHash) {
			try {
				if (appModel(historical).app.origins.includes(`${storedSite.origin}/*`) && withinStoredBasePath(historical)) {
					return historical;
				}
			} catch {
				// Fall through to revalidating the installed surfaceSnapshot if present.
			}
		}
	}
	const snapshot = installed.surfaceSnapshot;
	if (snapshot && snapshot.host === HOST && snapshot.hash === targetHash) {
		try {
			const revalidated = await validateSiteSurface(snapshot, storedSite.origin);
			if (revalidated.hash === targetHash && withinStoredBasePath(revalidated.surface)) {
				return revalidated.surface;
			}
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/**
 * Promotes `nextSurface` onto `existingSite` without discarding a newer `pendingUpdate`
 * targeting a different hash or retaining a stale `integrity` that belonged to the prior surface.
 */
function promoteSiteSurfaceEntry(
	existingSite: StoredSiteSurface,
	nextSurface: Surface,
	updatedAt: string,
): StoredSiteSurface {
	const nextBasePath = appModel(nextSurface).app.basePath;
	const matchedPending =
		existingSite.pendingUpdate?.surface.hash === nextSurface.hash ? existingSite.pendingUpdate : undefined;
	const fallbackTitle = cleanOfferText(appModel(nextSurface).app.title) ?? existingSite.title;
	const updatedSite: StoredSiteSurface = {
		...existingSite,
		surface: nextSurface,
		previousHash: existingSite.surface.hash,
		...(matchedPending
			? {
					url: matchedPending.url,
					integrity: matchedPending.integrity,
					title: matchedPending.title,
				}
			: {
					integrity: '',
					title: fallbackTitle,
				}),
		...(nextBasePath !== undefined ? { basePath: nextBasePath } : {}),
		updatedAt,
	};
	if (nextBasePath === undefined) {
		delete updatedSite.basePath;
	}
	if (matchedPending) {
		delete updatedSite.pendingUpdate;
	}
	return updatedSite;
}

let dynamicScriptSyncChain: Promise<void> = Promise.resolve();

/**
 * Reconciles MV3 dynamic content scripts (`graft-site-*` for normal persistent origins and
 * `graft-site-private-*` with `persistAcrossSessions: false` for session-only private paths)
 * with currently enabled site-declared surfaces whose host permission is granted. Serialized
 * through a single promise chain so a slower earlier sync cannot overwrite a later disable/remove
 * unregister call, and a prior rejection never wedges subsequent syncs.
 */
function syncDynamicContentScripts(): Promise<void> {
	const run = dynamicScriptSyncChain.then(() => syncDynamicContentScriptsOnce());
	dynamicScriptSyncChain = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

async function syncDynamicContentScriptsOnce(): Promise<void> {
	if (
		typeof browser.scripting?.getRegisteredContentScripts !== 'function' ||
		typeof browser.scripting?.registerContentScripts !== 'function' ||
		typeof browser.scripting?.unregisterContentScripts !== 'function'
	) {
		return;
	}
	const [policy, localMap, incMap, localPool, incPool, localHist, incHist] = await Promise.all([
		readManagedPolicy(),
		localSiteSurfaces(),
		incognitoSiteSurfaces(),
		localStored(),
		incognitoStored(),
		localSurfaceHistory(),
		incognitoSurfaceHistory(),
	]);
	const desired = new Map<string, chrome.scripting.RegisteredContentScript>();
	const normalMatches = new Set<string>();

	const collectPatterns = async (
		entry: StoredSiteSurface,
		pool: Record<string, Installed>,
		history: Record<string, Surface>,
	): Promise<string[]> => {
		const basePaths = new Set<string | undefined>([entry.basePath]);
		for (const installed of Object.values(pool)) {
			if (appOriginOf(installed) !== entry.origin) {
				continue;
			}
			const resolved = await resolveAppSurfaceFor(installed, entry, history);
			if (resolved) {
				try {
					basePaths.add(appModel(resolved).app.basePath);
				} catch {
					// Ignore malformed model.
				}
			}
		}
		const matchesSet = new Set<string>();
		for (const bp of basePaths) {
			try {
				for (const pattern of siteContentScriptMatches(entry.origin, bp)) {
					matchesSet.add(pattern);
				}
			} catch {
				continue;
			}
		}
		return [...matchesSet];
	};

	if (!policy.disableSiteOffers) {
		// 1. Normal (`storage.local`) surfaces register under `graft-site-<hash>` with `persistAcrossSessions: true`.
		for (const entry of Object.values(localMap)) {
			if (!entry?.enabled || !isTrustworthyOrigin(entry.origin)) {
				continue;
			}
			if (!(await hasOriginPermission(entry.origin))) {
				continue;
			}
			const matches = await collectPatterns(entry, localPool, localHist);
			if (matches.length === 0) {
				continue;
			}
			for (const pattern of matches) {
				normalMatches.add(pattern);
			}
			const id = siteContentScriptId(entry.origin);
			desired.set(id, {
				id,
				matches,
				js: ['content.js'],
				runAt: 'document_idle',
				allFrames: false,
				persistAcrossSessions: true,
			});
		}

		// 2. Private (`storage.session`) surfaces NEVER merge into persistent registrations; they register
		// separately under `graft-site-private-<hash>` with `persistAcrossSessions: false`, excluding patterns
		// already covered by a normal registration on the same host to avoid duplicate injection.
		for (const entry of Object.values(incMap)) {
			if (!entry?.enabled || !isTrustworthyOrigin(entry.origin)) {
				continue;
			}
			if (!(await hasOriginPermission(entry.origin))) {
				continue;
			}
			let wildcardPattern: string;
			try {
				wildcardPattern = originPermissionPattern(entry.origin);
			} catch {
				continue;
			}
			if (normalMatches.has(wildcardPattern)) {
				continue;
			}
			const matches = (await collectPatterns(entry, incPool, incHist)).filter((pattern) => !normalMatches.has(pattern));
			if (matches.length === 0) {
				continue;
			}
			const id = privateSiteContentScriptId(entry.origin);
			desired.set(id, {
				id,
				matches,
				js: ['content.js'],
				runAt: 'document_idle',
				allFrames: false,
				persistAcrossSessions: false,
			});
		}
		// 3. Approved `page-bridge` customizations register BOTH `bridge-main.js` (MAIN, document_start)
		// and `content.js` (ISOLATED, document_start), deduplicated by portless host pattern.
		const normalBridgePatterns = new Map<string, { persistent: boolean }>();
		for (const installed of Object.values(localPool)) {
			if (!installed || installed.grant === null || installed.build.mount?.slot !== 'page-bridge' || !chromeBridgeFormat.handles(installed.build)) {
				continue;
			}
			const origin = siteOriginOf(installed);
			if (!origin || !isTrustworthyOrigin(origin) || !(await hasOriginPermission(origin))) {
				continue;
			}
			let pattern: string;
			try {
				pattern = originPermissionPattern(origin);
			} catch {
				continue;
			}
			const prev = normalBridgePatterns.get(pattern);
			const isPersistent = installed.grantScope !== 'session';
			normalBridgePatterns.set(pattern, { persistent: Boolean(prev?.persistent || isPersistent) });
		}
		for (const [pattern, info] of normalBridgePatterns.entries()) {
			const mainId = bridgeMainScriptId(pattern);
			const isoId = bridgeIsoScriptId(pattern);
			desired.set(mainId, {
				id: mainId,
				matches: [pattern],
				js: ['bridge-main.js'],
				world: 'MAIN',
				runAt: 'document_start',
				allFrames: false,
				persistAcrossSessions: info.persistent,
			});
			desired.set(isoId, {
				id: isoId,
				matches: [pattern],
				js: ['content.js'],
				world: 'ISOLATED',
				runAt: 'document_start',
				allFrames: false,
				persistAcrossSessions: info.persistent,
			});
		}

		const privateBridgePatterns = new Set<string>();
		for (const installed of Object.values(incPool)) {
			if (!installed || installed.grant === null || installed.build.mount?.slot !== 'page-bridge' || !chromeBridgeFormat.handles(installed.build)) {
				continue;
			}
			const origin = siteOriginOf(installed);
			if (!origin || !isTrustworthyOrigin(origin) || !(await hasOriginPermission(origin))) {
				continue;
			}
			let pattern: string;
			try {
				pattern = originPermissionPattern(origin);
			} catch {
				continue;
			}
			if (normalBridgePatterns.has(pattern)) {
				continue;
			}
			privateBridgePatterns.add(pattern);
		}
		for (const pattern of privateBridgePatterns) {
			const mainId = privateBridgeMainScriptId(pattern);
			const isoId = privateBridgeIsoScriptId(pattern);
			desired.set(mainId, {
				id: mainId,
				matches: [pattern],
				js: ['bridge-main.js'],
				world: 'MAIN',
				runAt: 'document_start',
				allFrames: false,
				persistAcrossSessions: false,
			});
			desired.set(isoId, {
				id: isoId,
				matches: [pattern],
				js: ['content.js'],
				world: 'ISOLATED',
				runAt: 'document_start',
				allFrames: false,
				persistAcrossSessions: false,
			});
		}
	}
	let existing: chrome.scripting.RegisteredContentScript[] = [];
	try {
		existing = (await browser.scripting.getRegisteredContentScripts()) ?? [];
	} catch {
		return;
	}
	// Tracks both `graft-site-*` and `graft-bridge-*` (normal and private variants).
	const managed = existing.filter((s) => typeof s.id === 'string' && (s.id.startsWith('graft-site-') || s.id.startsWith('graft-bridge-')));
	const toUnregister: string[] = [];
	const alreadyCurrent = new Set<string>();
	for (const script of managed) {
		const target = desired.get(script.id);
		const sameScript =
			target &&
			Array.isArray(script.matches) &&
			script.matches.length === target.matches?.length &&
			script.matches.every((m, idx) => m === target.matches![idx]) &&
			Array.isArray(script.js) &&
			script.js.length === target.js?.length &&
			script.js.every((j, idx) => j === target.js![idx]) &&
			(script.world ?? 'ISOLATED') === (target.world ?? 'ISOLATED') &&
			(script.runAt ?? 'document_idle') === (target.runAt ?? 'document_idle') &&
			Boolean(script.allFrames) === Boolean(target.allFrames) &&
			Boolean(script.persistAcrossSessions) === Boolean(target.persistAcrossSessions);
		if (!target || !sameScript) {
			toUnregister.push(script.id);
		} else {
			alreadyCurrent.add(script.id);
		}
	}
	if (toUnregister.length > 0) {
		try {
			await browser.scripting.unregisterContentScripts({ ids: toUnregister });
		} catch {
			// Ignore race with browser uninstalling scripts.
		}
	}
	const toRegister = [...desired.values()].filter((s) => !alreadyCurrent.has(s.id));
	for (const script of toRegister) {
		try {
			await browser.scripting.registerContentScripts([script]);
		} catch {
			// Ignore individual registration failure if permission was concurrently revoked.
		}
	}
}

async function notifyOriginTabsMountsChanged(origin?: string): Promise<void> {
	if (typeof browser.tabs?.query !== 'function' || typeof browser.tabs?.sendMessage !== 'function') {
		return;
	}
	try {
		const tabs = await browser.tabs.query({});
		for (const tab of tabs) {
			if (typeof tab.id !== 'number' || !isWebUrl(tab.url)) {
				continue;
			}
			if (origin !== undefined && parseWebOrigin(tab.url) !== origin) {
				continue;
			}
			void Promise.resolve(browser.tabs.sendMessage(tab.id, { type: 'graft-mounts-changed' })).catch(() => {});
		}
	} catch {
		// Ignore query errors in restricted environments.
	}
}

async function injectAndNotifyOriginTabs(origin: string, basePath?: string, incognito?: boolean): Promise<void> {
	if (typeof browser.tabs?.query !== 'function') {
		return;
	}
	let allowExecuteScript: boolean | undefined;
	const canExecuteScript = async (): Promise<boolean> => {
		if (allowExecuteScript === undefined) {
			const [policy, localSafe] = await Promise.all([readManagedPolicy(), read('safeMode', false)]);
			allowExecuteScript = !policy.disableSiteOffers && !policy.safeMode && !localSafe;
		}
		return allowExecuteScript;
	};
	try {
		const tabs = await browser.tabs.query({});
		for (const tab of tabs) {
			if (typeof tab.id !== 'number' || !tab.url || !exactOriginMatches(origin, tab.url, basePath)) {
				continue;
			}
			if (incognito !== undefined && Boolean(tab.incognito) !== incognito) {
				continue;
			}
			let delivered = false;
			if (typeof browser.tabs.sendMessage === 'function') {
				try {
					await browser.tabs.sendMessage(tab.id, { type: 'graft-mounts-changed' });
					delivered = true;
				} catch {
					delivered = false;
				}
			}
			if (!delivered && typeof browser.scripting?.executeScript === 'function' && (await canExecuteScript())) {
				try {
					await browser.scripting.executeScript({
						target: { tabId: tab.id, frameIds: [0] },
						files: ['content.js'],
					});
				} catch {
					// Ignore tabs that cannot be scripted.
				}
			}
		}
	} catch {
		// Ignore query errors.
	}
}

async function injectBridgeIntoOriginTabs(origin: string, incognito?: boolean): Promise<void> {
	if (typeof browser.tabs?.query !== 'function' || typeof browser.scripting?.executeScript !== 'function') {
		return;
	}
	const [policy, localSafe] = await Promise.all([readManagedPolicy(), read('safeMode', false)]);
	if (policy.disableSiteOffers || policy.safeMode || localSafe) {
		return;
	}
	try {
		const tabs = await browser.tabs.query({});
		for (const tab of tabs) {
			if (typeof tab.id !== 'number' || !isWebUrl(tab.url) || parseWebOrigin(tab.url) !== origin) {
				continue;
			}
			if (incognito !== undefined && Boolean(tab.incognito) !== incognito) {
				continue;
			}
			try {
				await browser.scripting.executeScript({
					target: { tabId: tab.id, frameIds: [0] },
					files: ['content.js'],
					world: 'ISOLATED',
				});
			} catch {
				// Ignore tabs that cannot be scripted.
			}
			try {
				await browser.scripting.executeScript({
					target: { tabId: tab.id, frameIds: [0] },
					files: ['bridge-main.js'],
					world: 'MAIN',
				});
			} catch {
				// Ignore tabs that cannot be scripted.
			}
		}
	} catch {
		// Ignore query errors.
	}
}

async function notifyOriginTabsBridgeRevoked(origin: string, namespace?: string, incognito?: boolean): Promise<void> {
	await deleteEnvSessions(matchesBridgeSession(origin, namespace, incognito));
	if (typeof browser.tabs?.query !== 'function' || typeof browser.tabs?.sendMessage !== 'function') {
		return;
	}
	try {
		const tabs = await browser.tabs.query({});
		for (const tab of tabs) {
			if (typeof tab.id !== 'number' || !isWebUrl(tab.url) || parseWebOrigin(tab.url) !== origin) {
				continue;
			}
			if (incognito !== undefined && Boolean(tab.incognito) !== incognito) {
				continue;
			}
			void Promise.resolve(
				browser.tabs.sendMessage(tab.id, {
					type: 'graft-bridge-revoked',
					...(namespace ? { namespace } : {}),
				}),
			).catch(() => {});
		}
	} catch {
		// Ignore query errors.
	}
}

async function notifyTabsEnvRevoked(filter?: { envId?: string; namespace?: string; origin?: string }): Promise<void> {
	if (typeof browser.tabs?.query !== 'function' || typeof browser.tabs?.sendMessage !== 'function') {
		return;
	}
	try {
		const tabs = await browser.tabs.query({});
		for (const tab of tabs) {
			if (typeof tab.id !== 'number' || !isWebUrl(tab.url)) {
				continue;
			}
			if (filter?.origin && parseWebOrigin(tab.url) !== filter.origin) {
				continue;
			}
			void Promise.resolve(
				browser.tabs.sendMessage(tab.id, {
					type: 'graft-env-revoked',
					...(filter?.envId ? { envId: filter.envId } : {}),
					...(filter?.namespace ? { namespace: filter.namespace } : {}),
				}),
			).catch(() => {});
		}
	} catch {
		// Ignore query errors.
	}
}

async function notifyAllTabsBridgeAndEnvRevoked(): Promise<void> {
	await clearAllEnvSessions();
	if (typeof browser.tabs?.query !== 'function' || typeof browser.tabs?.sendMessage !== 'function') {
		return;
	}
	try {
		const tabs = await browser.tabs.query({});
		for (const tab of tabs) {
			if (typeof tab.id !== 'number' || !isWebUrl(tab.url)) {
				continue;
			}
			void Promise.resolve(browser.tabs.sendMessage(tab.id, { type: 'graft-bridge-revoked' })).catch(() => {});
			void Promise.resolve(browser.tabs.sendMessage(tab.id, { type: 'graft-env-revoked' })).catch(() => {});
		}
	} catch {
		// Ignore query errors.
	}
}

async function isOriginPatternInUse(pattern: string): Promise<boolean> {
	const [localMap, incMap, localPool, incPool, envs] = await Promise.all([
		localSiteSurfaces(),
		incognitoSiteSurfaces(),
		localStored(),
		incognitoStored(),
		localEnvironments(),
	]);
	for (const s of [...Object.values(localMap), ...Object.values(incMap)]) {
		try {
			if (s.enabled && originPermissionPattern(s.origin) === pattern) {
				return true;
			}
		} catch {
			// Ignore malformed origins.
		}
	}
	for (const item of [...Object.values(localPool), ...Object.values(incPool)]) {
		if (!item || item.grant === null || item.build.mount?.slot !== 'page-bridge') {
			continue;
		}
		const origin = siteOriginOf(item);
		if (!origin) {
			continue;
		}
		try {
			if (originPermissionPattern(origin) === pattern) {
				return true;
			}
		} catch {
			// Ignore malformed origins.
		}
	}
	for (const env of Object.values(envs)) {
		if (!env || typeof env.origin !== 'string') {
			continue;
		}
		try {
			if (originPermissionPattern(env.origin) === pattern) {
				return true;
			}
		} catch {
			// Ignore malformed origins.
		}
	}
	return false;
}

async function maybeRevokeUnusedOriginPermission(origin: string): Promise<void> {
	if (typeof browser.permissions?.remove !== 'function') {
		return;
	}
	try {
		const pattern = originPermissionPattern(origin);
		const manifest = typeof browser.runtime?.getManifest === 'function' ? browser.runtime.getManifest() : undefined;
		const staticHosts = new Set<string>(Array.isArray(manifest?.host_permissions) ? manifest.host_permissions : []);
		if (!staticHosts.has(pattern) && !(await isOriginPatternInUse(pattern))) {
			await browser.permissions.remove({ origins: [pattern] });
		}
	} catch {
		// Never fail removal if the browser refuses revoking a static or already-removed permission.
	}
}

function pruneAppCompileIntents(
	intents: Record<string, StagedCompileIntent>,
	origin: string,
	incognito: boolean,
	keepSurfaceHash?: string,
): { next: Record<string, StagedCompileIntent>; changed: boolean } {
	let changed = false;
	const next: Record<string, StagedCompileIntent> = {};
	for (const [token, intent] of Object.entries(intents)) {
		if (!Object.hasOwn(intents, token) || !isSafeRecordKey(token)) {
			continue;
		}
		if (
			intent.host === HOST &&
			intent.origin === origin &&
			intent.incognito === incognito &&
			(keepSurfaceHash === undefined || intent.surfaceHash !== keepSurfaceHash)
		) {
			changed = true;
			continue;
		}
		next[token] = intent;
	}
	return { next, changed };
}

/**
 * Installs the packaged bundles that validate for a shipped surface. A
 * customization keeps its grants while its spec version is the same;
 * a new spec version waits for approval again.
 */
async function installPackaged(): Promise<void> {
	const { surfaces, bundles } = await loadPackaged();
	// Record shipped surfaces in a bounded history so older builds without `surfaceSnapshot` can still run staticCheck/upgradeBuild.
	await recordSurfaceHistory(surfaces);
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
			if (previous?.from === USER || isUntrustedFrom(previous?.from)) {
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
	void syncDynamicContentScripts().catch(() => {});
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

async function notifyRevokedBridgeOriginPatterns(removedOrigins: string[]): Promise<void> {
	const patterns = new Set(removedOrigins);
	if (patterns.size === 0) {
		return;
	}
	await deleteEnvSessions((session) => {
		try {
			return patterns.has(originPermissionPattern(session.origin));
		} catch {
			return false;
		}
	});
	if (typeof browser.tabs?.query !== 'function' || typeof browser.tabs?.sendMessage !== 'function') {
		return;
	}
	try {
		const tabs = await browser.tabs.query({});
		for (const tab of tabs) {
			if (typeof tab.id !== 'number' || !isWebUrl(tab.url)) {
				continue;
			}
			const origin = parseWebOrigin(tab.url);
			if (!origin) {
				continue;
			}
			let pattern: string;
			try {
				pattern = originPermissionPattern(origin);
			} catch {
				continue;
			}
			if (!patterns.has(pattern)) {
				continue;
			}
			void Promise.resolve(browser.tabs.sendMessage(tab.id, { type: 'graft-bridge-revoked' })).catch(() => {});
		}
	} catch {
		// Ignore query errors in restricted environments.
	}
}

async function handlePermissionsAdded(added?: chrome.permissions.Permissions): Promise<void> {
	await syncDynamicContentScripts();
	const addedOrigins = Array.isArray(added?.origins) ? new Set(added.origins) : undefined;
	if (added !== undefined && (!addedOrigins || addedOrigins.size === 0)) {
		return;
	}
	const [policy, localSafe, surface] = await Promise.all([readManagedPolicy(), read('safeMode', false), browserSurface()]);
	if (policy.disableSiteOffers || policy.safeMode || localSafe || !surface) {
		return;
	}
	const [localPool, incPool] = await Promise.all([localStored(), incognitoStored()]);
	const injectApprovedBridges = async (pool: Record<string, Installed>, incognito: boolean): Promise<void> => {
		const injectedOrigins = new Set<string>();
		for (const installed of Object.values(pool)) {
			if (
				!installed ||
				installed.grant === null ||
				installed.build.mount?.slot !== 'page-bridge' ||
				!chromeBridgeFormat.handles(installed.build)
			) {
				continue;
			}
			const origin = siteOriginOf(installed);
			if (!origin || !isTrustworthyOrigin(origin) || injectedOrigins.has(origin)) {
				continue;
			}
			let pattern: string;
			try {
				pattern = originPermissionPattern(origin);
			} catch {
				continue;
			}
			if (addedOrigins && !addedOrigins.has(pattern)) {
				continue;
			}
			if (!(await hasOriginPermission(origin))) {
				continue;
			}
			if ((await unservable(installed, surface)) !== undefined) {
				continue;
			}
			injectedOrigins.add(origin);
			await injectBridgeIntoOriginTabs(origin, incognito);
		}
	};
	await injectApprovedBridges(localPool, false);
	await injectApprovedBridges(incPool, true);
}

browser.permissions?.onRemoved?.addListener?.((removed) => {
	void syncDynamicContentScripts().catch(() => {});
	void notifyOriginTabsMountsChanged().catch(() => {});
	if (Array.isArray(removed?.origins) && removed.origins.length > 0) {
		void notifyRevokedBridgeOriginPatterns(removed.origins).catch(() => {});
	}
});

browser.permissions?.onAdded?.addListener?.((added) => {
	void handlePermissionsAdded(added).catch(() => {});
});

const appSurfaces = async () => (await loadPackaged()).surfaces.filter((surface) => surface.host === HOST);
const browserSurface = async () => (await loadPackaged()).surfaces.find((surface) => surface.host === CHROME);

/** Resolves a packaged `host: browser` app surface matching `url`, if any. */
async function packagedAppSurfaceFor(url: string): Promise<Surface | undefined> {
	return (await appSurfaces()).find((surface) => appModel(surface).app.origins.some((origin) => originMatches(origin, url)));
}

/** Looks up any known surface (packaged, site-declared, or history) by exact content hash, preserving privacy boundaries. */
async function findSurfaceByHash(hash: string, origin?: string, incognito?: boolean): Promise<Surface | undefined> {
	if (!hash || !isSafeRecordKey(hash)) {
		return undefined;
	}
	const packaged = (await loadPackaged()).surfaces.find((s) => s.hash === hash);
	if (packaged) {
		return packaged;
	}
	const isIncognito = incognito === true;
	const siteMap = isIncognito ? await incognitoSiteSurfaces() : await localSiteSurfaces();
	if (origin && Object.hasOwn(siteMap, origin)) {
		const entry = siteMap[origin]!;
		if (entry.surface.hash === hash) {
			return entry.surface;
		}
		if (entry.pendingUpdate?.surface.hash === hash) {
			return entry.pendingUpdate.surface;
		}
	}
	for (const entry of Object.values(siteMap)) {
		if (entry.surface.hash === hash) {
			return entry.surface;
		}
		if (entry.pendingUpdate?.surface.hash === hash) {
			return entry.pendingUpdate.surface;
		}
	}
	const history = isIncognito ? await incognitoSurfaceHistory() : await localSurfaceHistory();
	if (Object.hasOwn(history, hash)) {
		return history[hash];
	}
	if (isIncognito) {
		// Allow incognito browser-surface (`host: chrome`) activity entries to resolve historical packaged chrome surfaces.
		const localHist = await localSurfaceHistory();
		const candidate = Object.hasOwn(localHist, hash) ? localHist[hash] : undefined;
		if (candidate && candidate.host === CHROME) {
			return candidate;
		}
	}
	return undefined;
}

/** Exact-hash surface lookup for fail-closed serving, preview, triggers, and rollback. */
async function surfaceOf(installed: Installed): Promise<Surface | undefined> {
	if (isAppFrom(installed.from)) {
		const origin = appOriginOf(installed);
		if (!origin) {
			return undefined;
		}
		const isIncognito = Boolean(installed.incognito);
		const [siteMap, history] = await Promise.all([
			isIncognito ? incognitoSiteSurfaces() : localSiteSurfaces(),
			isIncognito ? incognitoSurfaceHistory() : localSurfaceHistory(),
		]);
		const entry = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
		if (!entry) {
			return undefined;
		}
		return await resolveAppSurfaceFor(installed, entry, history);
	}
	return (await loadPackaged()).surfaces.find((surface) => surface.hash === installed.build.surface.hash);
}

/** Target current surface for an installed customization's host (used for upgrade detection and upgradeBuild). */
async function targetSurfaceFor(installed: Installed): Promise<Surface | undefined> {
	if (isAppFrom(installed.from)) {
		const origin = appOriginOf(installed);
		if (!origin) {
			return undefined;
		}
		const siteMap = installed.incognito ? await incognitoSiteSurfaces() : await localSiteSurfaces();
		const entry = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
		return entry?.pendingUpdate?.surface ?? entry?.surface;
	}
	const exact = await surfaceOf(installed);
	if (exact) {
		return exact;
	}
	if (installed.manifest.host === CHROME) {
		return browserSurface();
	}
	return (await appSurfaces()).find((surface) => surface.host === installed.manifest.host);
}

async function recordDrift(event: Omit<DriftEvent, 'at'>, incognito = false): Promise<void> {
	const entry: DriftEvent = { at: new Date().toISOString(), ...event };
	if (incognito) {
		await updateSession<DriftEvent[]>('incognitoDrift', [], (drift) => [...drift, entry].slice(-50));
		return;
	}
	await update<DriftEvent[]>('drift', [], (drift) => [...drift, entry].slice(-50));
}

async function recordActivity(entry: Activity): Promise<void> {
	if (entry.incognito) {
		await updateSession<Activity[]>('incognitoActivity', [], (log) => appendActivity(log, entry));
		return;
	}
	await update<Activity[]>('activity', [], (log) => appendActivity(log, entry));
}

function recordActivityPending(pendingEntry: Promise<Activity>, incognito: boolean): Promise<void> {
	// Prevent transient unhandled-rejection warnings if `pendingEntry` fails before its queue turn;
	// `await pendingEntry` inside `exclusive` still propagates the rejection to the caller's `.catch(...)`.
	pendingEntry.catch(() => {});
	if (incognito) {
		return sessionQueue.exclusive(async (peek) => {
			const entry = await pendingEntry;
			const current = await peek<Activity[]>('incognitoActivity', []);
			await sessionStorageBackend.set({ incognitoActivity: appendActivity(current, entry) });
		});
	}
	return queue.exclusive(async (peek) => {
		const entry = await pendingEntry;
		const current = await peek<Activity[]>('activity', []);
		await localStorageBackend.set({ activity: appendActivity(current, entry) });
	});
}

/** The gateway's report of a call, into the activity log when it belongs there. */
function recorder(installed: Installed, surface: Surface, source: ActivitySource, origin?: string, tabCtx?: TabContext) {
	const incognito = Boolean(tabCtx?.incognito || installed.incognito);
	const cookieStoreId = tabCtx?.cookieStoreId;
	const windowId = typeof tabCtx?.windowId === 'number' ? tabCtx.windowId : undefined;
	return (record: CallRecord) => {
		if (worthRecording(record)) {
			const where = {
				customization: installed.id,
				title: installed.title,
				source,
				surface,
				...(origin ? { origin } : {}),
				...(incognito ? { incognito: true } : {}),
				...(cookieStoreId ? { cookieStoreId } : {}),
				...(windowId !== undefined ? { windowId } : {}),
			};
			const declared = Object.hasOwn(surface.capabilities, record.capability)
				? surface.capabilities[record.capability]
				: undefined;
			const needsAsyncUndo =
				record.outcome === 'ok' &&
				record.kind === 'write' &&
				record.undo === undefined &&
				undoOf(declared)?.precondition?.mode === 'hash';
			const save = needsAsyncUndo
				? recordActivityPending(activityFromAsync(record, where), Boolean(where.incognito))
				: recordActivity(activityFrom(record, where));
			save.catch((error: unknown) => {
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
			(p.buildHash !== undefined || isUntrustedFrom(installed.from) || installed.origin !== undefined) &&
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
	// For site-offered and site-declared customizations, always use the capped spec title rather than build.mount.title.
	const base =
		isUntrustedFrom(m.installed.from) || m.installed.origin !== undefined
			? (cleanOfferText(m.installed.title, MAX_SITE_SPEC_TITLE) ?? m.installed.id)
			: ((m.installed.build.mount.title as string | undefined) ?? m.installed.title);
	return `${base}${m.preview ? ' (preview)' : ''}`;
};

interface ResolvedMount extends Mount {
	surface: Surface;
}

async function pageFor(url: string, incognito = false): Promise<{ surface: Surface; mounts: ResolvedMount[] } | undefined> {
	const policy = await readManagedPolicy();
	const isSafe = policy.safeMode || (await read('safeMode', false));
	const urlOrigin = parseWebOrigin(url);
	if (urlOrigin) {
		const siteMap = incognito ? await incognitoSiteSurfaces() : await localSiteSurfaces();
		const storedSite = Object.hasOwn(siteMap, urlOrigin) ? siteMap[urlOrigin] : undefined;
		// Only divert to a stored site surface when it is enabled, allowed by policy, permitted,
		// and covers `url` via its active basePath or an eligible customization's surface basePath.
		// Otherwise fall through cleanly to packaged apps.
		if (storedSite?.enabled && !policy.disableSiteOffers && (await hasOriginPermission(storedSite.origin))) {
			const activeMatches = exactOriginMatches(storedSite.origin, url, storedSite.basePath);
			if (isSafe) {
				if (activeMatches) {
					return { surface: storedSite.surface, mounts: [] };
				}
			} else {
				const [pool, previews, history] = await Promise.all([
					incognito ? incognitoStored() : localStored(),
					activePreviews(Date.now(), incognito),
					incognito ? incognitoSurfaceHistory() : localSurfaceHistory(),
				]);
				const previewSet = new Set(previews.keys());
				const resolvedMounts: ResolvedMount[] = [];
				let anyEligibleInstalledMatchesPath = false;
				for (const installed of Object.values(pool)) {
					if (!isAppFrom(installed.from) || appOriginOf(installed) !== storedSite.origin) {
						continue;
					}
					const compatSurface = await resolveAppSurfaceFor(installed, storedSite, history);
					if (!compatSurface) {
						continue;
					}
					let compatBasePath: string | undefined;
					try {
						compatBasePath = appModel(compatSurface).app.basePath;
					} catch {
						continue;
					}
					if (!exactOriginMatches(storedSite.origin, url, compatBasePath)) {
						continue;
					}
					const eligible =
						installed.grant !== null ||
						(previewSet.has(installed.id) && (await unverified(installed, compatSurface)) === undefined);
					if (!eligible) {
						continue;
					}
					anyEligibleInstalledMatchesPath = true;
					const mounts = await mountsFor([installed], compatSurface, url, previewSet, { exactOrigin: storedSite.origin });
					for (const mount of mounts) {
						resolvedMounts.push({ ...mount, surface: compatSurface });
					}
				}
				if (activeMatches || anyEligibleInstalledMatchesPath) {
					return { surface: storedSite.surface, mounts: resolvedMounts };
				}
			}
		}
	}
	const surface = await packagedAppSurfaceFor(url);
	if (!surface) {
		return undefined;
	}
	if (isSafe) {
		return { surface, mounts: [] };
	}
	const [pool, previews] = await Promise.all([
		incognito ? incognitoStored() : localStored(),
		activePreviews(Date.now(), incognito),
	]);
	const packagedPool = Object.values(pool).filter(
		(installed) =>
			!isUntrustedFrom(installed.from) &&
			!isUntrustedFrom(installed.id) &&
			installed.origin === undefined,
	);
	const mounts = await mountsFor(packagedPool, surface, url, new Set(previews.keys()));
	return {
		surface,
		mounts: mounts.map((mount) => ({ ...mount, surface })),
	};
}

/** An app page's context for one customization: calls to the page's origin, recorded as the person's. */
function appPage(surface: Surface, url: string, installed: Installed, incognito = false, userActivated = false): PageContext {
	const isIncognito = Boolean(incognito || installed.incognito);
	return {
		surface,
		url,
		fetch: (input, init) => fetch(input, init),
		// In Chrome spanning mode the service worker runs in the normal profile; omit cookies for private windows
		// so private-window reads/writes can never act against the normal profile's authenticated session.
		credentials: isIncognito ? 'omit' : 'include',
		guards: guardTracker,
		guardKeyPrefix: isIncognito ? `incognito:${installed.id}` : `normal:${installed.id}`,
		beforeGuardCheck: () => ensureGuardsHydrated(),
		onGuardAdmitted: () => persistGuardState(isIncognito),
		userActivated,
		onDrift: (capability, details) => void recordDrift({ kind: 'capability', symbol: capability, url, details }, isIncognito).catch(() => {}),
		onCall: recorder(installed, surface, { kind: 'view' }, parseWebOrigin(url), { incognito: isIncognito }),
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

function selectStored(map: Record<string, Installed>, targetId: string | undefined): Installed[] {
	if (targetId === undefined) {
		return Object.values(map);
	}
	if (Object.hasOwn(map, targetId) && map[targetId]!.id === targetId) {
		return [map[targetId]!];
	}
	return Object.values(map).filter((item) => item.id === targetId);
}

/** The customizations served in the side panel, filtered by incognito context and enterprise policy. */
async function panelMounts(incognito = false, targetId?: string): Promise<{ surface: Surface; mounts: Mount[] } | undefined> {
	const surface = await browserSurface();
	if (!surface) {
		return undefined;
	}
	const mounts: Mount[] = [];
	const policy = await readManagedPolicy();
	if (policy.safeMode || (await read('safeMode', false))) {
		return { surface, mounts };
	}
	const localList = selectStored(await localStored(), targetId);
	const localPreviews = localList.length > 0 ? await activePreviews(Date.now(), false) : new Map<string, Preview>();
	const incognitoList = incognito ? selectStored(await incognitoStored(), targetId) : [];
	const incognitoPreviews = incognito && incognitoList.length > 0 ? await activePreviews(Date.now(), true) : new Map<string, Preview>();

	const candidates: Array<{ installed: Installed; previews: Map<string, Preview> }> = [];
	for (const installed of localList) {
		// Site-declared app customizations (`app:`) mount in the page, never in the browser side panel.
		if (isAppFrom(installed.from)) {
			continue;
		}
		const isSite = isSiteFrom(installed.from) || installed.origin !== undefined;
		if (isSite && (incognito || policy.disableSiteOffers)) {
			continue;
		}
		candidates.push({ installed, previews: localPreviews });
	}
	if (incognito && !policy.disableSiteOffers) {
		for (const installed of incognitoList) {
			if (isAppFrom(installed.from)) {
				continue;
			}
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

const CONTENT_MESSAGES = new Set([
	'mounts',
	'render',
	'act',
	'anchor',
	'bridge-list',
	'bridge-connect',
	'bridge-call',
	'env-list',
	'env-get',
	'env-request',
	'env-call',
	'env-close',
]);
const MAX_BRIDGE_OUTPUT_BYTES = 65_536;
const ENV_METHOD_RE = /^[a-z][a-zA-Z0-9_.-]{0,63}$/;

interface EnvSession {
	sessionId: string;
	id: string;
	kind: EnvironmentKind;
	label: string;
	origin: string;
	incognito: boolean;
	namespace: string;
	ceilings: EnvironmentCeilings;
	fingerprint?: string;
	boundary: BoundaryReport;
	endpointEnv?: CallableHttpEnvironment;
}

const ENV_SESSIONS_STORAGE_KEY = 'envSessions';
const SAME_ORIGIN_PINS_STORAGE_KEY = 'sameOriginPinnedKeys';

const envSessions = new Map<string, EnvSession>();
const envSessionControllers = new Map<string, AbortController>();
const sameOriginPinnedKeys = new Map<string, string>();
const envGuardTracker = createGuardTracker();

let envStateHydrated: Promise<void> | undefined;
let envStateHydrating = false;
let envStateGeneration = 0;
let pendingEnvRevokePredicates: Array<(session: EnvSession) => boolean> = [];

interface EnvAcquisitionToken {
	generation: number;
	seq: number;
	released: boolean;
}
const MAX_ACTIVE_ENV_REVOCATION_PREDICATES = 1024;
let envAcquisitionGeneration = 0;
let envRevocationSeq = 0;
let activeEnvAcquisitions = 0;
let activeEnvRevocationPredicates: Array<{ seq: number; predicate: (session: EnvSession) => boolean }> = [];

function beginEnvAcquisition(): EnvAcquisitionToken {
	activeEnvAcquisitions += 1;
	return { generation: envAcquisitionGeneration, seq: envRevocationSeq, released: false };
}

function endEnvAcquisition(token: EnvAcquisitionToken): void {
	if (token.released) {
		return;
	}
	token.released = true;
	activeEnvAcquisitions -= 1;
	if (activeEnvAcquisitions <= 0) {
		activeEnvAcquisitions = 0;
		activeEnvRevocationPredicates = [];
	}
}

function isEnvAcquisitionInvalidated(token: EnvAcquisitionToken, session: EnvSession): boolean {
	if (token.generation !== envAcquisitionGeneration) {
		return true;
	}
	for (const entry of activeEnvRevocationPredicates) {
		if (entry.seq > token.seq && entry.predicate(session)) {
			return true;
		}
	}
	return false;
}

function canonicalEnvUrl(rawUrl: string): string {
	try {
		return normalizeEnvironmentUrl(rawUrl).baseUrl;
	} catch {
		return rawUrl;
	}
}

function getOrCreateEnvSessionController(sessionId: string): AbortController {
	let controller = envSessionControllers.get(sessionId);
	if (!controller) {
		controller = new AbortController();
		envSessionControllers.set(sessionId, controller);
	}
	return controller;
}

function abortEnvSession(sessionId: string): void {
	const controller = envSessionControllers.get(sessionId);
	if (controller) {
		envSessionControllers.delete(sessionId);
		if (!controller.signal.aborted) {
			controller.abort(new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError'));
		}
	}
}

function isValidPersistedEnvSession(value: unknown, expectedId: string): value is EnvSession {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}
	const s = value as Record<string, unknown>;
	if (
		s.sessionId !== expectedId ||
		typeof s.id !== 'string' ||
		s.id.length === 0 ||
		typeof s.kind !== 'string' ||
		typeof s.label !== 'string' ||
		typeof s.origin !== 'string' ||
		!isTrustworthyOrigin(s.origin) ||
		typeof s.incognito !== 'boolean' ||
		typeof s.namespace !== 'string' ||
		!BRIDGE_NAMESPACE_RE.test(s.namespace) ||
		!s.ceilings ||
		typeof s.ceilings !== 'object' ||
		Array.isArray(s.ceilings) ||
		!s.boundary ||
		typeof s.boundary !== 'object' ||
		Array.isArray(s.boundary)
	) {
		return false;
	}
	if (s.endpointEnv !== undefined) {
		if (!s.endpointEnv || typeof s.endpointEnv !== 'object' || Array.isArray(s.endpointEnv)) {
			return false;
		}
		const ep = s.endpointEnv as Record<string, unknown>;
		if (
			typeof ep.id !== 'string' ||
			typeof ep.url !== 'string' ||
			typeof ep.origin !== 'string' ||
			typeof ep.surfaceHash !== 'string' ||
			!ep.ceilings ||
			typeof ep.ceilings !== 'object' ||
			Array.isArray(ep.ceilings)
		) {
			return false;
		}
	}
	return true;
}

function ensureEnvStateHydrated(): Promise<void> {
	if (envStateHydrated) {
		return envStateHydrated;
	}
	const epoch = envStateGeneration;
	envStateHydrating = true;
	pendingEnvRevokePredicates = [];
	envStateHydrated = (async () => {
		const policy = await readManagedPolicy();
		await withStateLock(async (tx) => {
			const [localSafe, rawSessions, rawPins] = await Promise.all([
				tx.readLocal<boolean>('safeMode', false),
				tx.readSession<Record<string, unknown>>(ENV_SESSIONS_STORAGE_KEY, {}),
				tx.readSession<Record<string, unknown>>(SAME_ORIGIN_PINS_STORAGE_KEY, {}),
			]);
			if (rawPins && typeof rawPins === 'object' && !Array.isArray(rawPins)) {
				for (const [pinKey, pinVal] of Object.entries(rawPins)) {
					if (Object.hasOwn(rawPins, pinKey) && isSafeRecordKey(pinKey) && typeof pinVal === 'string' && pinVal.length > 0 && !sameOriginPinnedKeys.has(pinKey)) {
						sameOriginPinnedKeys.set(pinKey, pinVal);
					}
				}
			}
			if (epoch !== envStateGeneration) {
				return;
			}
			if (policy.safeMode || policy.disableSiteOffers || localSafe) {
				if (rawSessions && typeof rawSessions === 'object' && Object.keys(rawSessions).length > 0) {
					await tx.writeSession(ENV_SESSIONS_STORAGE_KEY, {});
				}
				return;
			}
			if (!rawSessions || typeof rawSessions !== 'object' || Array.isArray(rawSessions)) {
				return;
			}
			let pruned = false;
			const kept: Record<string, EnvSession> = {};
			for (const [id, raw] of Object.entries(rawSessions)) {
				if (!Object.hasOwn(rawSessions, id) || !isSafeRecordKey(id) || !isValidPersistedEnvSession(raw, id)) {
					pruned = true;
					continue;
				}
				if (pendingEnvRevokePredicates.some((pred) => pred(raw))) {
					pruned = true;
					continue;
				}
				kept[id] = raw;
				if (!envSessions.has(id)) {
					envSessions.set(id, raw);
				}
			}
			if (pruned) {
				await tx.writeSession(ENV_SESSIONS_STORAGE_KEY, kept);
			}
		});
	})()
		.catch((error) => {
			if (epoch === envStateGeneration) {
				envStateHydrated = undefined;
			}
			throw error;
		})
		.finally(() => {
			if (epoch === envStateGeneration) {
				envStateHydrating = false;
				pendingEnvRevokePredicates = [];
			}
		});
	return envStateHydrated;
}

async function setEnvSession(session: EnvSession, acquisition?: EnvAcquisitionToken): Promise<void> {
	if (acquisition && isEnvAcquisitionInvalidated(acquisition, session)) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Environment acquisition was invalidated by revocation.');
	}
	envSessions.set(session.sessionId, session);
	getOrCreateEnvSessionController(session.sessionId);
	await updateSession<Record<string, EnvSession>>(ENV_SESSIONS_STORAGE_KEY, {}, (current) => {
		if (!envSessions.has(session.sessionId)) {
			return current;
		}
		return { ...current, [session.sessionId]: session };
	});
	if (!envSessions.has(session.sessionId)) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Environment acquisition was invalidated by revocation.');
	}
}

function matchesBridgeSession(origin: string, namespace?: string, incognito?: boolean): (session: EnvSession) => boolean {
	return (session) =>
		session.origin === origin &&
		(!namespace || session.namespace === namespace) &&
		(incognito === undefined || session.incognito === incognito);
}

function removeEnvSessionsInMemory(predicate: (session: EnvSession) => boolean): void {
	for (const [sessionId, session] of envSessions) {
		if (predicate(session)) {
			envSessions.delete(sessionId);
			abortEnvSession(sessionId);
		}
	}
	if (envStateHydrating && !pendingEnvRevokePredicates.includes(predicate)) {
		pendingEnvRevokePredicates.push(predicate);
	}
	if (activeEnvAcquisitions > 0) {
		if (activeEnvRevocationPredicates.length >= MAX_ACTIVE_ENV_REVOCATION_PREDICATES) {
			envAcquisitionGeneration += 1;
			activeEnvRevocationPredicates = [];
		} else {
			envRevocationSeq += 1;
			activeEnvRevocationPredicates.push({ seq: envRevocationSeq, predicate });
		}
	}
}

function filterPersistedEnvSessions(
	current: Record<string, EnvSession> | undefined,
	predicate: (session: EnvSession) => boolean,
): { changed: boolean; next: Record<string, EnvSession> } {
	if (!current || typeof current !== 'object' || Array.isArray(current)) {
		return { changed: true, next: {} };
	}
	let changed = false;
	const next: Record<string, EnvSession> = {};
	for (const [id, raw] of Object.entries(current)) {
		if (!Object.hasOwn(current, id) || !isSafeRecordKey(id) || !isValidPersistedEnvSession(raw, id)) {
			changed = true;
			continue;
		}
		if (predicate(raw)) {
			changed = true;
			abortEnvSession(id);
			continue;
		}
		next[id] = raw;
	}
	return { changed, next };
}

async function deleteEnvSessionsInLock(tx: StateLockContext, predicate: (session: EnvSession) => boolean): Promise<void> {
	removeEnvSessionsInMemory(predicate);
	const current = await tx.readSession<Record<string, EnvSession>>(ENV_SESSIONS_STORAGE_KEY, {});
	const { changed, next } = filterPersistedEnvSessions(current, predicate);
	if (changed) {
		await tx.writeSession(ENV_SESSIONS_STORAGE_KEY, next);
	}
}

async function deleteEnvSessions(predicate: (session: EnvSession) => boolean): Promise<void> {
	removeEnvSessionsInMemory(predicate);
	await updateSession<Record<string, EnvSession>>(ENV_SESSIONS_STORAGE_KEY, {}, (current) => {
		const { changed, next } = filterPersistedEnvSessions(current, predicate);
		return changed ? next : current;
	});
}

async function deleteEnvSessionById(sessionId: string): Promise<void> {
	await deleteEnvSessions((session) => session.sessionId === sessionId);
}

function clearAllEnvSessionsInMemory(): void {
	envStateGeneration += 1;
	envAcquisitionGeneration += 1;
	envStateHydrating = false;
	pendingEnvRevokePredicates = [];
	activeEnvRevocationPredicates = [];
	envSessions.clear();
	for (const controller of envSessionControllers.values()) {
		if (!controller.signal.aborted) {
			controller.abort(new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError'));
		}
	}
	envSessionControllers.clear();
}

async function clearAllEnvSessions(): Promise<void> {
	clearAllEnvSessionsInMemory();
	await sessionQueue.exclusive(async (peek) => {
		const current = await peek<Record<string, unknown> | undefined>(ENV_SESSIONS_STORAGE_KEY, undefined);
		if (
			current === undefined ||
			(typeof current === 'object' && current !== null && !Array.isArray(current) && Object.keys(current).length === 0)
		) {
			return;
		}
		await sessionStorageBackend.set({ [ENV_SESSIONS_STORAGE_KEY]: {} });
	});
}

async function persistSameOriginPin(pinKey: string, publicKey: string): Promise<void> {
	await updateSession<Record<string, string>>(SAME_ORIGIN_PINS_STORAGE_KEY, {}, (current) => ({
		...current,
		[pinKey]: publicKey,
	}));
}

async function localEnvironments(): Promise<Record<string, StoredEnvironment>> {
	const raw = await read<Record<string, StoredEnvironment>>('environments', {});
	return Object.fromEntries(Object.entries(raw).filter(([id]) => Object.hasOwn(raw, id) && isSafeRecordKey(id)));
}

function storedToListedEnvironment(env: StoredEnvironment): ListedEnvironment {
	return {
		id: env.id,
		label: env.label,
		kind: env.kind,
		placement: env.kind,
		builtIn: false,
		url: env.url,
		origin: env.origin,
		...(env.fingerprint ? { fingerprint: env.fingerprint } : {}),
		boundary: env.boundary,
		ceilings: env.ceilings,
		...(env.tierXConfirmed !== undefined ? { tierXConfirmed: env.tierXConfirmed } : {}),
		...(env.loopback !== undefined ? { loopback: env.loopback } : {}),
		pairedAt: env.pairedAt,
		updatedAt: env.updatedAt,
	};
}

class BridgeError extends Error {
	constructor(
		readonly errorName: string,
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = 'BridgeError';
	}
}

function bridgeErrorNameForCode(code: string): string {
	switch (code) {
		case 'graft_not_allowed':
		case 'graft_safe_mode':
		case 'graft_policy_disabled':
		case 'graft_user_activation_required':
		case 'graft_not_granted':
		case 'host_permission_missing':
		case 'environment-key-mismatch':
		case 'boundary-not-earned':
		case 'boundary-unmeasured':
		case 'environment-insecure-origin':
		case 'environment-cross-origin':
		case 'tier-x-unconfirmed':
			return 'NotAllowedError';
		case 'graft_invalid_input':
		case 'graft_unknown_method':
		case 'boundary-invalid':
		case 'environment-invalid-url':
		case 'environment-invalid-surface':
		case 'environment-invalid-response':
			return 'DataError';
		case 'environment-not-found':
			return 'NotFoundError';
		case 'environment-unreachable':
			return 'NetworkError';
		case 'graft_cooldown':
		case 'graft_rate_limited':
		case 'graft_concurrency_limit':
		case 'graft_ai_budget_exceeded':
		case 'graft_output_too_large':
		case 'unbounded-executor':
			return 'QuotaExceededError';
		case 'graft_timeout':
			return 'TimeoutError';
		default:
			return 'OperationError';
	}
}

function bridgeNamespaceOf(installed: { build: Build }): string | undefined {
	if (installed.build.mount?.slot !== 'page-bridge') {
		return undefined;
	}
	const ns = (installed.build.mount as { namespace?: unknown }).namespace;
	return typeof ns === 'string' && BRIDGE_NAMESPACE_RE.test(ns) && isSafeRecordKey(ns) ? ns : undefined;
}

function assertNoBridgeNamespaceCollision(
	pool: Record<string, Installed>,
	sessionGrants: Record<string, SessionGrantEntry>,
	incognito: boolean,
	targetId: string,
	targetOrigin: string,
	targetNamespace: string,
): void {
	for (const [otherId, rawOther] of Object.entries(pool)) {
		if (otherId === targetId || !rawOther) {
			continue;
		}
		const other = incognito ? rawOther : hydrateInstalled(rawOther, sessionGrants);
		if (other.grant !== null && siteOriginOf(other) === targetOrigin && bridgeNamespaceOf(other) === targetNamespace) {
			throw new Error(`Another approved page bridge for ${targetOrigin} already uses namespace "${targetNamespace}". Revoke or remove it first.`);
		}
	}
}

async function sanitizeBridgeErrorMessage(rawMessage: string): Promise<string> {
	let apiKey: string | undefined;
	try {
		const config = await read<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING);
		apiKey = config.apiKey;
	} catch {
		apiKey = undefined;
	}
	let msg = redactApiKey(rawMessage, apiKey);
	if (msg.includes('"grant":')) {
		msg = 'Bridge call refused.';
	}
	return msg.slice(0, 500);
}

async function resolveApprovedBridges(
	origin: string,
	incognito: boolean,
): Promise<{ surface: Surface; entries: Array<{ installed: Installed; build: BridgeBuild; namespace: string }> }> {
	if (!isTrustworthyOrigin(origin)) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Page bridge requires a trustworthy origin.');
	}
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new BridgeError('NotAllowedError', 'graft_policy_disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new BridgeError('NotAllowedError', 'graft_safe_mode', SAFE_MODE_REASON);
	}
	const surface = await browserSurface();
	if (!surface) {
		return { surface: (await loadPackaged()).surfaces[0]!, entries: [] };
	}
	if (!(await hasOriginPermission(origin))) {
		return { surface, entries: [] };
	}
	const pool = incognito ? await incognitoStored() : await localStored();
	const entries: Array<{ installed: Installed; build: BridgeBuild; namespace: string }> = [];
	for (const installed of Object.values(pool)) {
		if (!installed || installed.grant === null) {
			continue;
		}
		if (siteOriginOf(installed) !== origin) {
			continue;
		}
		const namespace = bridgeNamespaceOf(installed);
		if (!namespace || !isBridgeBuild(installed.build)) {
			continue;
		}
		if ((await unservable(installed, surface)) !== undefined) {
			continue;
		}
		entries.push({ installed, build: installed.build, namespace });
	}
	return { surface, entries };
}

async function assertBridgeAuthorizedInLock(
	tx: StateLockContext,
	origin: string,
	isIncognito: boolean,
	expectedId: string,
	expectedNamespace: string,
	expectedSpecHash: string,
	expectedBuildHash: string,
	surface: Surface,
): Promise<Installed> {
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new BridgeError('NotAllowedError', 'graft_policy_disabled', POLICY_SITE_OFFERS_REASON);
	}
	const localSafe = await tx.readLocal('safeMode', false);
	if (policy.safeMode || localSafe) {
		throw new BridgeError('NotAllowedError', 'graft_safe_mode', SAFE_MODE_REASON);
	}
	if (!(await hasOriginPermission(origin))) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', `Bridge "${expectedNamespace}" is not approved for this origin.`);
	}
	let current: Installed | undefined;
	if (isIncognito) {
		const raw = await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {});
		current = Object.hasOwn(raw, expectedId) ? raw[expectedId] : undefined;
	} else {
		const [raw, sessionGrants] = await Promise.all([
			tx.readLocal<Record<string, Installed>>('customizations', {}),
			tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {}),
		]);
		current = Object.hasOwn(raw, expectedId) && raw[expectedId] ? hydrateInstalled(raw[expectedId]!, sessionGrants) : undefined;
	}
	if (
		!current ||
		current.grant === null ||
		current.specHash !== expectedSpecHash ||
		(current.verification.build ?? '') !== expectedBuildHash ||
		siteOriginOf(current) !== origin ||
		bridgeNamespaceOf(current) !== expectedNamespace ||
		!isBridgeBuild(current.build) ||
		(await unservable(current, surface)) !== undefined
	) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', `Bridge "${expectedNamespace}" is not approved for this origin.`);
	}
	return current;
}

async function bridgeList(origin: string, incognito: boolean): Promise<BridgeNamespaceInfo[]> {
	if (!isTrustworthyOrigin(origin)) {
		return [];
	}
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers || policy.safeMode || (await read('safeMode', false))) {
		return [];
	}
	const { entries } = await resolveApprovedBridges(origin, incognito);
	return entries.map(({ installed, build, namespace }) => {
		const methods: Record<string, BridgeMethodDescriptor> = {};
		for (const [name, method] of Object.entries(build.ui.methods)) {
			if (!isSafeRecordKey(name)) {
				continue;
			}
			methods[name] = {
				...(typeof method.description === 'string' && method.description ? { description: method.description } : {}),
				input: method.input,
				output: method.output,
				...(method.guards ? { guards: { ...method.guards } } : {}),
			};
		}
		return {
			namespace,
			title: installed.title,
			methods,
		};
	});
}

async function bridgeConnect(origin: string, incognito: boolean, rawNamespace: unknown): Promise<BridgeConnectReply> {
	if (typeof rawNamespace !== 'string' || !BRIDGE_NAMESPACE_RE.test(rawNamespace) || !isSafeRecordKey(rawNamespace)) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Invalid bridge namespace.');
	}
	const { entries } = await resolveApprovedBridges(origin, incognito);
	const match = entries.find((entry) => entry.namespace === rawNamespace);
	if (!match) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', `Bridge "${rawNamespace}" is not approved for this origin.`);
	}
	return {
		namespace: match.namespace,
		methods: Object.keys(match.build.ui.methods).filter(isSafeRecordKey),
	};
}

async function bridgeCall(
	origin: string,
	tabCtx: TabContext,
	rawNamespace: unknown,
	rawMethod: unknown,
	rawInput: unknown,
	userActivated: boolean,
	options?: { signal?: AbortSignal },
): Promise<unknown> {
	const signal = options?.signal;
	const throwIfAborted = () => {
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError');
		}
	};
	throwIfAborted();
	if (typeof rawNamespace !== 'string' || !BRIDGE_NAMESPACE_RE.test(rawNamespace) || !isSafeRecordKey(rawNamespace)) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Invalid bridge namespace.');
	}
	const isIncognito = Boolean(tabCtx.incognito);
	const { surface, entries } = await resolveApprovedBridges(origin, isIncognito);
	throwIfAborted();
	const match = entries.find((entry) => entry.namespace === rawNamespace);
	if (!match) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', `Bridge "${rawNamespace}" is not approved for this origin.`);
	}
	if (typeof rawMethod !== 'string' || !isSafeRecordKey(rawMethod)) {
		throw new BridgeError('DataError', 'graft_invalid_input', 'Invalid bridge method name.');
	}
	const { installed, build, namespace } = match;
	const expectedSpecHash = installed.specHash;
	const expectedBuildHash = installed.verification.build ?? '';
	if (!Object.hasOwn(build.ui.methods, rawMethod)) {
		throw new BridgeError('DataError', 'graft_unknown_method', `Unknown bridge method "${rawMethod}".`);
	}
	const methodDef = build.ui.methods[rawMethod]!;
	const expectsObject = typeof methodDef.input === 'object' && methodDef.input !== null && !Array.isArray(methodDef.input) && methodDef.input.type === 'object';
	const normalizedInput = rawInput === undefined && expectsObject ? {} : rawInput;
	// Reject undefined, sparse arrays, cyclic graphs, excessive depth, and DAG bombs BEFORE
	// prototype-key scanning, schema validation, guard checking, and capability execution.
	if (normalizedInput === undefined || containsUndefinedOrCycle(normalizedInput)) {
		throw new BridgeError('DataError', 'graft_invalid_input', `Invalid input for bridge method "${rawMethod}".`);
	}
	if (hasForbiddenProtoKey(normalizedInput)) {
		throw new BridgeError('DataError', 'graft_invalid_input', 'Input contains a forbidden prototype property.');
	}
	let inputValid = false;
	try {
		inputValid = compileSchema(methodDef.input)(normalizedInput);
	} catch {
		throw new BridgeError('DataError', 'graft_invalid_input', `Invalid input for bridge method "${rawMethod}".`);
	}
	if (!inputValid) {
		throw new BridgeError('DataError', 'graft_invalid_input', `Invalid input for bridge method "${rawMethod}".`);
	}

	const effectiveIncognito = Boolean(installed.incognito || isIncognito);
	const guardKeyPrefix = effectiveIncognito ? `incognito:${installed.id}` : `normal:${installed.id}`;
	const source: ActivitySource = { kind: 'bridge', namespace, method: rawMethod };
	const onCall = recorder(installed, surface, source, origin, tabCtx);
	const primaryCapability = methodDef.calls[0]?.call ?? `bridge:${namespace}.${rawMethod}`;

	let authRefusalRecorded = false;
	const assertStillAuthorized = async (capability: string) => {
		throwIfAborted();
		try {
			const current = await withStateLock(async (tx) => {
				throwIfAborted();
				const authed = await assertBridgeAuthorizedInLock(
					tx,
					origin,
					isIncognito,
					installed.id,
					namespace,
					expectedSpecHash,
					expectedBuildHash,
					surface,
				);
				throwIfAborted();
				return authed;
			});
			throwIfAborted();
			return current;
		} catch (error) {
			if (error instanceof BridgeError && !authRefusalRecorded) {
				authRefusalRecorded = true;
				const declared = Object.hasOwn(surface.capabilities, capability) ? surface.capabilities[capability] : undefined;
				onCall({
					capability,
					kind: declared?.kind ?? 'read',
					input: {},
					outcome: 'refused',
					code: error.code,
					error: error.message,
				});
			}
			throw error;
		}
	};

	// Enforce method-level guards ONCE before capability execution (zero double-charging in invoke()).
	// Check effective unconditional user-activation requirement BEFORE charging cooldown/rateLimit.
	const unconditionalActivatedStep = methodDef.calls.find(
		(step) =>
			step.when === undefined &&
			Object.hasOwn(surface.capabilities, step.call) &&
			surface.capabilities[step.call]?.guards?.userActivation === true,
	);
	const requiresActivation = methodDef.guards?.userActivation === true || unconditionalActivatedStep !== undefined;
	if (requiresActivation && !userActivated) {
		const capability = unconditionalActivatedStep?.call ?? primaryCapability;
		const message =
			methodDef.guards?.userActivation === true
				? `Method "${rawMethod}" requires a direct user click or gesture.`
				: `Capability "${unconditionalActivatedStep!.call}" requires a direct user click or gesture.`;
		onCall({ capability, kind: 'read', input: {}, outcome: 'refused', code: 'graft_user_activation_required', error: message });
		throw new BridgeError('NotAllowedError', 'graft_user_activation_required', message);
	}
	if (methodDef.guards && (methodDef.guards.cooldownMs !== undefined || methodDef.guards.rateLimit !== undefined)) {
		throwIfAborted();
		await ensureGuardsHydrated();
		throwIfAborted();
		const refusal = guardTracker.checkGuards(`${guardKeyPrefix}:method:${rawMethod}`, methodDef.guards, { userActivated });
		if (refusal) {
			onCall({ capability: primaryCapability, kind: 'read', input: {}, outcome: 'refused', code: refusal.code, error: refusal.message });
			throw new BridgeError(bridgeErrorNameForCode(refusal.code), refusal.code, refusal.message);
		}
		await persistGuardState(effectiveIncognito);
		throwIfAborted();
	}

	const basePerform = tabsPerform(tabsFor(installed, tabCtx));
	const livePerform: Perform = async (name, cap, val, runSignal, meta) => {
		const effectiveSignal = runSignal ?? signal;
		const dispatched = await withStateLock(async (tx) => {
			throwIfAborted();
			await assertBridgeAuthorizedInLock(
				tx,
				origin,
				isIncognito,
				installed.id,
				namespace,
				expectedSpecHash,
				expectedBuildHash,
				surface,
			);
			throwIfAborted();
			if (effectiveSignal?.aborted) {
				throw effectiveSignal.reason instanceof Error
					? effectiveSignal.reason
					: new DOMException('The operation was aborted.', 'AbortError');
			}
			// Start the capability call synchronously inside the state lock (wrapped in a
			// non-thenable object so the lock releases immediately while preventing revocation
			// or Safe Mode writes from interleaving between live authorization and dispatch).
			let op: Promise<unknown>;
			try {
				op = Promise.resolve(basePerform(name, cap, val, effectiveSignal, meta));
			} catch (syncError) {
				op = Promise.reject(syncError);
			}
			op.catch(() => {});
			return { op };
		});
		return dispatched.op;
	};

	const callGateway = gatewayCall(
		installed,
		surface,
		livePerform,
		{ onCall },
		{
			readOnly: false,
			userActivated,
			guards: guardTracker,
			guardKeyPrefix,
			beforeGuardCheck: () => ensureGuardsHydrated(),
			onGuardAdmitted: () => persistGuardState(effectiveIncognito),
			preflight: chromePreflight(installed, effectiveIncognito),
			validateInput: (name, _declared, value) => validateChromeInput(name, value),
			...(signal ? { signal } : {}),
		},
	);

	let output: unknown;
	try {
		output = await chromeBridgeFormat.invoke!(build, rawMethod, normalizedInput, {
			call: async (capability, stepInput) => {
				throwIfAborted();
				await assertStillAuthorized(capability);
				throwIfAborted();
				const stepResult = await callGateway(capability, stepInput);
				throwIfAborted();
				return stepResult;
			},
			surface,
			userActivated,
		});
	} catch (error) {
		if (error instanceof BridgeError) {
			throw error;
		}
		if (
			signal?.aborted &&
			(error === signal.reason ||
				(error instanceof DOMException && (error.name === 'AbortError' || error.name === 'NotAllowedError')))
		) {
			throw error;
		}
		const code =
			error instanceof GuardError || error instanceof BridgeInvokeError || error instanceof CallError
				? error.code
				: 'graft_bridge_error';
		const rawMessage = error instanceof Error ? error.message : String(error);
		const safeMessage = await sanitizeBridgeErrorMessage(rawMessage);
		if (error instanceof GuardError) {
			onCall({ capability: primaryCapability, kind: 'read', input: {}, outcome: 'refused', code, error: safeMessage });
		}
		throw new BridgeError(bridgeErrorNameForCode(code), code, safeMessage);
	}

	throwIfAborted();
	// Recheck live authorization right before returning protected results to the page.
	await assertStillAuthorized(primaryCapability);
	throwIfAborted();

	if (hasForbiddenProtoKey(output)) {
		throw new BridgeError('OperationError', 'graft_invalid_output', `Output of bridge method "${rawMethod}" contains a forbidden property.`);
	}
	const encodedBytes = new TextEncoder().encode(JSON.stringify(output ?? null)).byteLength;
	if (encodedBytes > MAX_BRIDGE_OUTPUT_BYTES) {
		throw new BridgeError('QuotaExceededError', 'graft_output_too_large', `Output of bridge method "${rawMethod}" exceeds ${MAX_BRIDGE_OUTPUT_BYTES} bytes.`);
	}
	return output;
}

function toEnvHandleMetadata(session: EnvSession): EnvHandleMetadata {
	return {
		sessionId: session.sessionId,
		id: session.id,
		kind: session.kind,
		placement: session.kind,
		label: session.label,
		...(session.fingerprint ? { fingerprint: session.fingerprint } : {}),
		boundary: toBoundarySummary(session.boundary),
		ceilings: { ...session.ceilings },
		namespace: session.namespace,
	};
}

async function envList(origin: string, incognito: boolean): Promise<EnvDescriptor[]> {
	if (!isTrustworthyOrigin(origin)) {
		return [];
	}
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers || policy.safeMode || (await read('safeMode', false))) {
		return [];
	}
	const { entries } = await resolveApprovedBridges(origin, incognito);
	if (entries.length === 0) {
		return [];
	}
	const listed = await buildListedEnvironments(await localEnvironments());
	return listed.map(toEnvDescriptor);
}

async function envGet(origin: string, incognito: boolean, rawEnvId: unknown, rawNamespace: unknown): Promise<EnvHandleMetadata> {
	if (typeof rawEnvId !== 'string' || rawEnvId.length === 0 || rawEnvId.length > 128 || !isSafeRecordKey(rawEnvId)) {
		throw new EnvironmentError('graft_invalid_input', 'Invalid environment id.', 'DataError');
	}
	if (typeof rawNamespace !== 'string' || !BRIDGE_NAMESPACE_RE.test(rawNamespace) || !isSafeRecordKey(rawNamespace)) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Invalid namespace.');
	}
	const acquisition = beginEnvAcquisition();
	try {
		const { entries } = await resolveApprovedBridges(origin, incognito);
		if (!entries.some((entry) => entry.namespace === rawNamespace)) {
			throw new BridgeError('NotAllowedError', 'graft_not_allowed', `Namespace "${rawNamespace}" is not approved for this origin.`);
		}
		const listed = await buildListedEnvironments(await localEnvironments());
		const match = listed.find((env) => env.id === rawEnvId);
		if (!match) {
			throw new EnvironmentError('environment-not-found', `Environment "${rawEnvId}" was not found.`, 'NotFoundError');
		}
		const session: EnvSession = {
			sessionId: globalThis.crypto.randomUUID(),
			id: match.id,
			kind: match.kind,
			label: match.label,
			origin,
			incognito,
			namespace: rawNamespace,
			ceilings: { ...match.ceilings },
			...(match.fingerprint ? { fingerprint: match.fingerprint } : {}),
			boundary: match.boundary,
		};
		await ensureEnvStateHydrated();
		await setEnvSession(session, acquisition);
		return toEnvHandleMetadata(session);
	} finally {
		endEnvAcquisition(acquisition);
	}
}

async function envRequest(
	origin: string,
	incognito: boolean,
	rawOptions: unknown,
	userActivated: boolean,
): Promise<EnvHandleMetadata> {
	const acquisition = beginEnvAcquisition();
	try {
		return await envRequestInner(origin, incognito, rawOptions, userActivated, acquisition);
	} finally {
		endEnvAcquisition(acquisition);
	}
}

async function envRequestInner(
	origin: string,
	incognito: boolean,
	rawOptions: unknown,
	userActivated: boolean,
	acquisition: EnvAcquisitionToken,
): Promise<EnvHandleMetadata> {
	// 1. Safe Mode / origin approval check.
	const { entries } = await resolveApprovedBridges(origin, incognito);
	if (entries.length === 0) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'No approved Graft bridge is available for this origin.');
	}

	const opts =
		rawOptions === undefined
			? {}
			: typeof rawOptions === 'object' && rawOptions !== null && !Array.isArray(rawOptions)
				? (rawOptions as Record<string, unknown>)
				: (() => {
						throw new EnvironmentError('graft_invalid_input', 'Environment request options must be a plain object.', 'DataError');
					})();

	// 2. Validate requested ceiling bounds BEFORE userActivation and BEFORE minBoundary.
	const requestedCeilings = validateCeilingRequest({
		...(Object.hasOwn(opts, 'maxWallTimeMs') ? { maxWallTimeMs: opts.maxWallTimeMs as number } : {}),
		...(Object.hasOwn(opts, 'timeoutMs') ? { timeoutMs: opts.timeoutMs as number } : {}),
		...(Object.hasOwn(opts, 'maxOutputBytes') ? { maxOutputBytes: opts.maxOutputBytes as number } : {}),
		...(Object.hasOwn(opts, 'maxConcurrency') ? { maxConcurrency: opts.maxConcurrency as number } : {}),
	});

	// 3. Validate isolated-world user activation.
	if (userActivated !== true) {
		throw new EnvironmentError(
			'graft_user_activation_required',
			'Requesting an environment requires transient user activation.',
			'NotAllowedError',
		);
	}

	let namespace: string;
	if (opts.namespace !== undefined) {
		if (typeof opts.namespace !== 'string' || !BRIDGE_NAMESPACE_RE.test(opts.namespace) || !isSafeRecordKey(opts.namespace)) {
			throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Invalid namespace.');
		}
		if (!entries.some((entry) => entry.namespace === opts.namespace)) {
			throw new BridgeError('NotAllowedError', 'graft_not_allowed', `Namespace "${opts.namespace}" is not approved for this origin.`);
		}
		namespace = opts.namespace;
	} else {
		namespace = (entries.find((entry) => entry.namespace === 'workbench') ?? entries[0]!).namespace;
	}

	let minBoundary: RequiredBoundaryLevel | undefined;
	if (opts.minBoundary !== undefined) {
		if (opts.minBoundary !== 'L1' && opts.minBoundary !== 'L1.5') {
			throw new EnvironmentError('boundary-invalid', 'minBoundary must be "L1" or "L1.5".', 'DataError');
		}
		minBoundary = opts.minBoundary;
	}

	// 4. Optional same-origin endpoint (strictly rejects cross-origin; pins first-seen Ed25519 key).
	if (opts.endpoint !== undefined) {
		if (typeof opts.endpoint !== 'string' || opts.endpoint.trim().length === 0) {
			throw new EnvironmentError('environment-invalid-url', 'Environment endpoint must be a non-empty string.', 'DataError');
		}
		if (hasUrlCredentials(opts.endpoint, origin)) {
			throw new EnvironmentError('environment-invalid-url', 'Environment endpoint must not contain embedded credentials.', 'DataError');
		}
		let resolved: URL;
		try {
			resolved = new URL(opts.endpoint, origin);
		} catch {
			throw new EnvironmentError('environment-invalid-url', 'Environment endpoint is not a valid URL.', 'DataError');
		}
		if (resolved.origin !== origin) {
			throw new EnvironmentError(
				'environment-cross-origin',
				'Cross-origin endpoint is not allowed in navigator.environments.request(); pair it on the options page first.',
				'NotAllowedError',
			);
		}
		await ensureEnvStateHydrated();
		const normalized = normalizeEnvironmentUrl(resolved.href);
		const pinKey = `${incognito ? '1' : '0'}\0${origin}\0${normalized.baseUrl}`;
		const pinnedKey = sameOriginPinnedKeys.get(pinKey);
		const paired = await pairHttpEnvironment(normalized.baseUrl, {
			...(pinnedKey ? { expectedPublicKey: pinnedKey } : {}),
		});
		const existing = sameOriginPinnedKeys.get(pinKey);
		if (existing !== undefined && existing !== paired.publicKey) {
			throw new EnvironmentError('environment-key-mismatch', 'Environment public key changed while pinning.', 'NotAllowedError');
		}
		if (existing === undefined && paired.publicKey) {
			sameOriginPinnedKeys.set(pinKey, paired.publicKey);
			await persistSameOriginPin(pinKey, paired.publicKey);
		}
		// 5. Boundary admission.
		if (minBoundary) {
			assertBoundaryAdmitted(paired.boundary, minBoundary);
		}
		const ceilings = effectiveCeilings(paired.ceilings, requestedCeilings);
		const session: EnvSession = {
			sessionId: globalThis.crypto.randomUUID(),
			id: paired.id,
			kind: paired.kind,
			label: paired.label,
			origin,
			incognito,
			namespace,
			ceilings,
			...(paired.fingerprint ? { fingerprint: paired.fingerprint } : {}),
			boundary: paired.boundary,
			endpointEnv: {
				id: paired.id,
				url: paired.url,
				origin: paired.origin,
				surfaceHash: paired.surfaceHash,
				...(paired.publicKey ? { publicKey: paired.publicKey } : {}),
				ceilings,
			},
		};
		await setEnvSession(session, acquisition);
		return toEnvHandleMetadata(session);
	}

	const listed = await buildListedEnvironments(await localEnvironments());
	let candidates = listed;
	if (opts.placements !== undefined) {
		if (!Array.isArray(opts.placements) || opts.placements.some((p) => typeof p !== 'string')) {
			throw new EnvironmentError('graft_invalid_input', 'placements must be an array of environment kinds.', 'DataError');
		}
		const allowed = new Set<string>(opts.placements as string[]);
		candidates = listed.filter((env) => allowed.has(env.kind));
	}
	if (candidates.length === 0) {
		throw new EnvironmentError('environment-not-found', 'No matching environment is available.', 'NotFoundError');
	}

	let chosen = candidates[0]!;
	if (minBoundary) {
		const admitted = candidates.find((candidate) => checkBoundaryAdmission(candidate.boundary, { minBoundary }).ok);
		if (!admitted) {
			assertBoundaryAdmitted(candidates[0]!.boundary, minBoundary);
		}
		chosen = admitted!;
	}

	const ceilings = effectiveCeilings(chosen.ceilings, requestedCeilings);
	const session: EnvSession = {
		sessionId: globalThis.crypto.randomUUID(),
		id: chosen.id,
		kind: chosen.kind,
		label: chosen.label,
		origin,
		incognito,
		namespace,
		ceilings,
		...(chosen.fingerprint ? { fingerprint: chosen.fingerprint } : {}),
		boundary: chosen.boundary,
	};
	await ensureEnvStateHydrated();
	await setEnvSession(session, acquisition);
	return toEnvHandleMetadata(session);
}

async function envClose(origin: string, incognito: boolean, rawSessionId: unknown): Promise<null> {
	if (typeof rawSessionId !== 'string' || rawSessionId.length === 0 || rawSessionId.length > 128) {
		return null;
	}
	await ensureEnvStateHydrated();
	await deleteEnvSessions(
		(session) => session.sessionId === rawSessionId && session.origin === origin && session.incognito === incognito,
	);
	return null;
}

async function envCall(
	origin: string,
	tabCtx: TabContext,
	rawSessionId: unknown,
	rawEnvId: unknown,
	rawNamespace: unknown,
	rawMethod: unknown,
	rawInput: unknown,
	userActivated: boolean,
): Promise<unknown> {
	const isIncognito = Boolean(tabCtx.incognito);
	await ensureEnvStateHydrated();
	const session = typeof rawSessionId === 'string' ? envSessions.get(rawSessionId) : undefined;
	if (
		!session ||
		session.origin !== origin ||
		session.incognito !== isIncognito ||
		(typeof rawEnvId === 'string' && rawEnvId !== session.id) ||
		(typeof rawNamespace === 'string' && rawNamespace !== session.namespace)
	) {
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Environment handle is closed or has been revoked.');
	}

	// Re-check live approval + Safe Mode on every call.
	const { surface, entries } = await resolveApprovedBridges(origin, isIncognito);
	const bridgeMatch = entries.find((entry) => entry.namespace === session.namespace);
	if (!bridgeMatch) {
		await deleteEnvSessionById(session.sessionId);
		throw new BridgeError('NotAllowedError', 'graft_not_allowed', `Namespace "${session.namespace}" is no longer approved for this origin.`);
	}
	if (!envSessions.has(session.sessionId)) {
		throw new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
	}

	if (typeof rawMethod !== 'string' || !ENV_METHOD_RE.test(rawMethod) || !isSafeRecordKey(rawMethod)) {
		throw new EnvironmentError('graft_invalid_input', 'Invalid environment method name.', 'DataError');
	}
	const normalizedInput = rawInput === undefined ? {} : rawInput;
	if (containsUndefinedOrCycle(normalizedInput) || hasForbiddenProtoKey(normalizedInput)) {
		throw new EnvironmentError('graft_invalid_input', 'Invalid environment input.', 'DataError');
	}

	const logEnvActivity = (outcome: 'ok' | 'refused' | 'failed', error?: unknown) => {
		const code =
			error instanceof EnvironmentError || error instanceof BridgeError || error instanceof GuardError
				? error.code
				: error instanceof DOMException && error.message.includes('graft_not_allowed')
					? 'graft_not_allowed'
					: undefined;
		const message = error instanceof Error ? error.message.slice(0, 300) : error !== undefined ? String(error).slice(0, 300) : undefined;
		const safeInput =
			typeof normalizedInput === 'object' && normalizedInput !== null && !Array.isArray(normalizedInput)
				? shownInput(normalizedInput as Record<string, unknown>)
				: {};
		void recordActivity({
			id: globalThis.crypto.randomUUID(),
			at: new Date().toISOString(),
			customization: bridgeMatch.installed.id,
			title: bridgeMatch.installed.title,
			source: { kind: 'bridge', namespace: session.namespace, method: rawMethod },
			surface: surface.hash ?? '',
			origin,
			...(isIncognito ? { incognito: true } : {}),
			...(tabCtx.cookieStoreId ? { cookieStoreId: tabCtx.cookieStoreId } : {}),
			...(typeof tabCtx.windowId === 'number' ? { windowId: tabCtx.windowId } : {}),
			capability: `env:${session.id}.${rawMethod}`,
			kind: 'read',
			description: `Environment call on ${session.label}: ${rawMethod}`,
			input: safeInput,
			outcome,
			...(code ? { code } : {}),
			...(message ? { error: message } : {}),
		}).catch(() => {});
	};

	const sessionController = getOrCreateEnvSessionController(session.sessionId);
	const callController = new AbortController();
	const onSessionAbort = () => {
		callController.abort(sessionController.signal.reason);
	};
	if (sessionController.signal.aborted) {
		throw new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
	}
	sessionController.signal.addEventListener('abort', onSessionAbort, { once: true });

	const isAuthorizedBeforeDispatch = async (): Promise<boolean> => {
		if (callController.signal.aborted || !envSessions.has(session.sessionId)) {
			return false;
		}
		try {
			return await withStateLock(async (tx) => {
				if (callController.signal.aborted || !envSessions.has(session.sessionId)) {
					return false;
				}
				try {
					await assertBridgeAuthorizedInLock(
						tx,
						origin,
						isIncognito,
						bridgeMatch.installed.id,
						session.namespace,
						bridgeMatch.installed.specHash,
						bridgeMatch.installed.verification.build ?? '',
						surface,
					);
				} catch {
					await deleteEnvSessionsInLock(tx, (entry) => entry.sessionId === session.sessionId);
					return false;
				}
				if (session.endpointEnv === undefined && session.id !== 'fence' && session.id !== 'browser') {
					const liveEnvs = await tx.readLocal<Record<string, StoredEnvironment>>('environments', {});
					if (!isSafeRecordKey(session.id) || !Object.hasOwn(liveEnvs, session.id)) {
						await deleteEnvSessionsInLock(tx, (entry) => entry.sessionId === session.sessionId);
						return false;
					}
				}
				return envSessions.has(session.sessionId) && !callController.signal.aborted;
			});
		} catch {
			return false;
		}
	};

	try {
		let result: unknown;
		if (session.endpointEnv) {
			const ep = session.endpointEnv;
			const envs = await localEnvironments();
			const epUrl = canonicalEnvUrl(ep.url);
			const matchedStored = Object.values(envs).find(
				(stored) => stored.origin === ep.origin && canonicalEnvUrl(stored.url) === epUrl,
			);
			if (session.kind === 'client-native' || session.boundary.level === 'not-earned') {
				const confirmed =
					typeof ep.publicKey === 'string' &&
					ep.publicKey.length > 0 &&
					Object.values(envs).some(
						(stored) =>
							stored.origin === ep.origin &&
							canonicalEnvUrl(stored.url) === epUrl &&
							stored.publicKey === ep.publicKey &&
							stored.tierXConfirmed === true,
					);
				if (!confirmed) {
					throw new EnvironmentError(
						'tier-x-unconfirmed',
						'This unsandboxed environment requires Tier X confirmation on the options page before running.',
						'NotAllowedError',
					);
				}
			}
			result = await callHttpEnvironment(
				ep,
				{
					method: rawMethod,
					namespace: session.namespace,
					input: normalizedInput,
					ceilings: session.ceilings,
				},
				{
					guardTracker: envGuardTracker,
					concurrencyKey: matchedStored ? `env:${matchedStored.id}` : `env-ep:${origin}:${epUrl}`,
					signal: callController.signal,
					beforeDispatch: isAuthorizedBeforeDispatch,
				},
			);
		} else if (session.id === 'fence') {
			const concurrencyKey = 'env:fence';
			const refusal = envGuardTracker.acquireConcurrency(concurrencyKey, session.ceilings.maxConcurrency);
			if (refusal) {
				throw new EnvironmentError(
					'graft_concurrency_limit',
					`Fence environment exceeded its concurrency ceiling of ${session.ceilings.maxConcurrency}.`,
					'QuotaExceededError',
				);
			}
			let released = false;
			const releaseOnce = () => {
				if (!released) {
					released = true;
					envGuardTracker.releaseConcurrency(concurrencyKey);
				}
			};
			let deferredRelease = false;
			let offscreenSettled = false;
			try {
				if (callController.signal.aborted || !envSessions.has(session.sessionId)) {
					throw new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
				}
				if (!(await isAuthorizedBeforeDispatch())) {
					throw new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
				}
				if (callController.signal.aborted || !envSessions.has(session.sessionId)) {
					throw new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
				}
				result = await runFenceOperation(
					{ op: 'call', method: rawMethod, input: normalizedInput },
					session.ceilings,
					callController.signal,
					{
						onOffscreenPending: (settled) => {
							deferredRelease = true;
							void settled.then(() => {
								offscreenSettled = true;
								releaseOnce();
							});
						},
					},
				);
				if (callController.signal.aborted || !envSessions.has(session.sessionId)) {
					throw new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
				}
			} catch (error) {
				if (callController.signal.aborted || !envSessions.has(session.sessionId)) {
					throw new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
				}
				throw error;
			} finally {
				if (!deferredRelease || offscreenSettled || !callController.signal.aborted) {
					releaseOnce();
				}
			}
		} else if (session.id === 'browser') {
			const concurrencyKey = 'env:browser';
			const refusal = envGuardTracker.acquireConcurrency(concurrencyKey, session.ceilings.maxConcurrency);
			if (refusal) {
				throw new EnvironmentError(
					'graft_concurrency_limit',
					`Browser environment exceeded its concurrency ceiling of ${session.ceilings.maxConcurrency}.`,
					'QuotaExceededError',
				);
			}
			let released = false;
			const releaseOnce = () => {
				if (!released) {
					released = true;
					envGuardTracker.releaseConcurrency(concurrencyKey);
				}
			};
			let underlyingPromise: Promise<unknown> | undefined;
			try {
				if (callController.signal.aborted) {
					throw new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
				}
				result = await enforceCeilings(
					(signal) => {
						const promise = Promise.resolve(
							bridgeCall(origin, tabCtx, session.namespace, rawMethod, normalizedInput, userActivated, { signal }),
						);
						underlyingPromise = promise;
						// Use .then(releaseOnce, releaseOnce) — NOT .finally() — so a post-timeout
						// rejection never creates an unhandled rejection, while retaining the slot
						// until the underlying bridge call settles.
						// Intentionally do not hold the global env:browser slot past bridgeCall timeout:
						// gateway.ts keeps the per-customization capability slot held until settlement,
						// avoiding permanent cross-origin DoS from hung non-abortable browser calls.
						promise.then(releaseOnce, releaseOnce);
						return promise;
					},
					{
						timeoutMs: session.ceilings.timeoutMs,
						maxOutputBytes: session.ceilings.maxOutputBytes,
						signal: callController.signal,
					},
				);
				if (callController.signal.aborted) {
					throw new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
				}
			} catch (error) {
				if (error instanceof GuardError) {
					throw new EnvironmentError(error.code, error.message, bridgeErrorNameForCode(error.code));
				}
				if (callController.signal.aborted) {
					throw new DOMException('Environment session revoked (graft_not_allowed)', 'NotAllowedError');
				}
				throw error;
			} finally {
				if (!underlyingPromise) {
					releaseOnce();
				}
			}
			return result;
		} else {
			const envs = await localEnvironments();
			const stored = Object.hasOwn(envs, session.id) ? envs[session.id] : undefined;
			if (!stored) {
				await deleteEnvSessionById(session.sessionId);
				throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Environment is no longer paired.');
			}
			if ((stored.kind === 'client-native' || stored.boundary.level === 'not-earned') && stored.tierXConfirmed !== true) {
				throw new EnvironmentError(
					'tier-x-unconfirmed',
					'This unsandboxed environment requires Tier X confirmation on the options page before running.',
					'NotAllowedError',
				);
			}
			const callFn = isNativeEnvironmentUrl(stored.url) ? callNativeEnvironment : callHttpEnvironment;
			result = await callFn(
				stored,
				{
					method: rawMethod,
					namespace: session.namespace,
					input: normalizedInput,
					ceilings: session.ceilings,
				},
				{
					guardTracker: envGuardTracker,
					concurrencyKey: `env:${stored.id}`,
					signal: callController.signal,
					beforeDispatch: isAuthorizedBeforeDispatch,
				},
			);
		}
		if (hasForbiddenProtoKey(result)) {
			throw new EnvironmentError(
				'graft_invalid_output',
				`Environment output for "${rawMethod}" contains a forbidden property.`,
				'OperationError',
			);
		}
		logEnvActivity('ok');
		return result;
	} catch (error) {
		const isRefusal =
			(error instanceof EnvironmentError && (error.errorName === 'NotAllowedError' || error.errorName === 'QuotaExceededError')) ||
			(error instanceof BridgeError && (error.errorName === 'NotAllowedError' || error.errorName === 'QuotaExceededError')) ||
			(error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'QuotaExceededError'));
		logEnvActivity(isRefusal ? 'refused' : 'failed', error);
		throw error;
	} finally {
		sessionController.signal.removeEventListener('abort', onSessionAbort);
	}
}

const stateOf = (state: unknown) => (typeof state === 'object' && state !== null && !Array.isArray(state) ? (state as Record<string, unknown>) : {});

async function fromContent(rawType: unknown, message: ContentMessage, url: string, senderTab: chrome.tabs.Tab): Promise<unknown> {
	if (typeof rawType !== 'string' || !CONTENT_MESSAGES.has(rawType)) {
		throw new Error('Unknown message.');
	}
	const type = rawType;
	const senderIncognito = Boolean(senderTab.incognito);
	if (type === 'bridge-list' || type === 'bridge-connect' || type === 'bridge-call') {
		const origin = parseWebOrigin(url);
		if (!origin) {
			throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Page bridge requires a trustworthy web origin.');
		}
		if (type === 'bridge-list') {
			return bridgeList(origin, senderIncognito);
		}
		if (type === 'bridge-connect') {
			return bridgeConnect(origin, senderIncognito, (message as { namespace?: unknown }).namespace);
		}
		const tabCtx: TabContext = {
			...(typeof senderTab.id === 'number' ? { tabId: senderTab.id } : {}),
			...(typeof senderTab.windowId === 'number' ? { windowId: senderTab.windowId } : {}),
			incognito: senderIncognito,
			...(cookieStoreIdOf(senderTab) ? { cookieStoreId: cookieStoreIdOf(senderTab) } : {}),
		};
		return bridgeCall(
			origin,
			tabCtx,
			(message as { namespace?: unknown }).namespace,
			(message as { method?: unknown }).method,
			(message as { input?: unknown }).input,
			(message as { userActivated?: unknown }).userActivated === true,
		);
	}
	if (type === 'env-list' || type === 'env-get' || type === 'env-request' || type === 'env-call' || type === 'env-close') {
		const origin = parseWebOrigin(url);
		if (!origin) {
			if (type === 'env-list') {
				return [];
			}
			throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Environments require a trustworthy web origin.');
		}
		if (type === 'env-list') {
			return envList(origin, senderIncognito);
		}
		if (type === 'env-get') {
			return envGet(origin, senderIncognito, (message as { envId?: unknown }).envId, (message as { namespace?: unknown }).namespace);
		}
		if (type === 'env-request') {
			return envRequest(
				origin,
				senderIncognito,
				(message as { options?: unknown }).options,
				(message as { userActivated?: unknown }).userActivated === true,
			);
		}
		if (type === 'env-close') {
			return envClose(origin, senderIncognito, (message as { sessionId?: unknown }).sessionId);
		}
		const tabCtx: TabContext = {
			...(typeof senderTab.id === 'number' ? { tabId: senderTab.id } : {}),
			...(typeof senderTab.windowId === 'number' ? { windowId: senderTab.windowId } : {}),
			incognito: senderIncognito,
			...(cookieStoreIdOf(senderTab) ? { cookieStoreId: cookieStoreIdOf(senderTab) } : {}),
		};
		return envCall(
			origin,
			tabCtx,
			(message as { sessionId?: unknown }).sessionId,
			(message as { envId?: unknown }).envId,
			(message as { namespace?: unknown }).namespace,
			(message as { method?: unknown }).method,
			(message as { input?: unknown }).input,
			(message as { userActivated?: unknown }).userActivated === true,
		);
	}
	const found = await pageFor(url, senderIncognito);
	if (!found) {
		return type === 'mounts' ? [] : Promise.reject(new Error('This page is not part of an app the extension knows.'));
	}
	const { mounts } = found;
	if (type === 'mounts') {
		return mounts.map(
			(m): MountInfo => ({
				id: m.installed.id,
				title: titleOf(m),
				slot: m.slot,
				anchor: m.anchor!,
				...(m.installed.verification.build ? { buildHash: m.installed.verification.build } : {}),
				...(m.preview ? { preview: true } : {}),
			}),
		);
	}
	if (type === 'anchor') {
		const slot = (message as { slot?: unknown }).slot;
		const status = (message as { status?: unknown }).status;
		const reason = (message as { reason?: unknown }).reason;
		if (typeof slot !== 'string' || !mounts.some((m) => m.slot === slot) || (status !== 'moved' && status !== 'broken')) {
			throw new Error('No customization is mounted there.');
		}
		const driftIncognito = senderIncognito || mounts.some((m) => m.slot === slot && Boolean(m.installed.incognito));
		await recordDrift(
			{
				kind: 'slot',
				symbol: slot,
				url,
				details: [status, typeof reason === 'string' ? reason.slice(0, 500) : ''],
			},
			driftIncognito,
		);
		return null;
	}
	const id = (message as { id?: unknown }).id;
	const rawState = (message as { state?: unknown }).state;
	const key = type === 'act' ? (message as { key?: unknown }).key : undefined;
	const mount = typeof id === 'string' ? mounts.find((m) => m.installed.id === id) : undefined;
	if (!mount) {
		throw new Error('That customization is not on this page.');
	}
	const userActivated = type === 'act' && (message as { userActivated?: unknown }).userActivated === true;
	const page = appPage(mount.surface, url, mount.installed, senderIncognito, userActivated);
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
	if (type === 'panel-surface-enable') {
		return enableSiteSurfaceFromPanel(message as Extract<PageMessage, { type: 'panel-surface-enable' }>, sender);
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
	const found = type === 'panel-mounts' ? await panelMounts(activeIncognito) : typeof id === 'string' ? await panelMounts(activeIncognito, id) : undefined;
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
	const buildHashValue = mount.installed.verification.build;
	if (type === 'panel-render') {
		const rendered = await renderMount(context, mount, state);
		return { view: rendered.view, state: rendered.state, ...(buildHashValue ? { buildHash: buildHashValue } : {}) };
	}
	if (type === 'panel-act' && typeof key === 'string') {
		const result = await act(context, mount, key, state);
		return { ...result, ...(buildHashValue ? { buildHash: buildHashValue } : {}) };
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
			let isSurface = false;
			let isBundle = false;
			let isSpec = false;
			for (let t = 0; t < tokens.length; t++) {
				const token = tokens[t]!.toLowerCase();
				if (token === 'graft-surface') {
					isSurface = true;
				} else if (token === 'graft-bundle') {
					isBundle = true;
				} else if (token === 'graft-spec') {
					isSpec = true;
				}
			}
			if (!isSurface && !isBundle && !isSpec) {
				continue;
			}
			const rawHref = node.getAttribute('href');
			const rawIntegrity = node.getAttribute('integrity');
			const rawTitle = node.getAttribute('title');
			const href = rawHref === null ? null : rawHref.slice(0, 4096);
			const integrity = rawIntegrity === null ? null : rawIntegrity.slice(0, 2048);
			const title = rawTitle === null ? null : rawTitle.slice(0, 512);
			if (isSurface && out.length < 50) {
				out.push({ kind: 'surface', href, integrity, title });
			}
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
	const readResult = await readOfferLinks(tab.id, origin);
	if (!isTrustworthyOrigin(origin)) {
		// Inspect `<head>` links even on insecure origins so `<link rel="graft-surface">` renders an explicit
		// `surface-insecure-origin` refusal card with no enable button; linkless pages keep `offer-insecure-origin`.
		if (readResult.status === 'ok') {
			const normalized = normalizeOfferLinks(readResult.links, readResult.href);
			if (normalized.length > 0) {
				return {
					tabId: tab.id,
					origin,
					offers: normalized,
					error: { code: 'offer-insecure-origin', message: 'Only https:// pages (or http:// on localhost) can offer customizations.' },
				};
			}
		}
		return {
			tabId: tab.id,
			origin,
			offers: [],
			error: { code: 'offer-insecure-origin', message: 'Only https:// pages (or http:// on localhost) can offer customizations.' },
		};
	}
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
	const [pool, siteSurfaceMap, config] = await Promise.all([
		activeIncognito ? incognitoStored() : localStored(),
		activeIncognito ? incognitoSiteSurfaces() : localSiteSurfaces(),
		read<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING),
	]);
	const customizations = Object.values(pool).filter((item) => untrustedOriginOf(item) === origin);
	const storedSiteSurface = Object.hasOwn(siteSurfaceMap, origin) ? siteSurfaceMap[origin] : undefined;
	const siteSurfacePermitted = storedSiteSurface?.enabled ? await hasOriginPermission(origin) : false;
	const offers: SiteOfferInfo[] = normalized.map((offer) => {
		if (offer.error) {
			return offer;
		}
		if (offer.kind === 'surface') {
			if (!storedSiteSurface) {
				return { ...offer, surfaceStatus: 'not-added' };
			}
			if (storedSiteSurface.url === offer.url && storedSiteSurface.integrity === offer.integrity) {
				return { ...offer, surfaceStatus: storedSiteSurface.enabled && siteSurfacePermitted ? 'enabled' : 'disabled' };
			}
			return { ...offer, surfaceStatus: 'update-available' };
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

async function verifyBuildForSurface(
	build: Build,
	spec: Spec,
	surface: Surface,
	options: { grant?: string[]; triggerGrant?: Record<string, string[]> } = {},
): Promise<Verification> {
	if (surface.host === HOST) {
		const [verification] = await verifyInContractSandbox([{ build, spec, surface }], options.grant ? { grant: options.grant } : {});
		return verification!;
	}
	const [verification] = await verifyInChrome([{ build, spec, surface }], options);
	return verification!;
}

function detectOfferedHost(kind: 'spec' | 'bundle', text: string): 'chrome' | 'browser' {
	let source: string | undefined;
	if (kind === 'spec') {
		source = text;
	} else {
		try {
			const parsed = JSON.parse(text) as { spec?: { source?: unknown } };
			if (typeof parsed?.spec?.source === 'string') {
				source = parsed.spec.source;
			}
		} catch {
			return CHROME;
		}
	}
	if (!source) {
		return CHROME;
	}
	const host = validateSpec(source).spec?.manifest?.host;
	return host === HOST ? HOST : CHROME;
}

function isValidSlotForSiteSurface(build: Build, spec: Spec, surface: Surface): boolean {
	if (surface.host === CHROME) {
		const slot = build.mount?.slot;
		if (slot !== spec.manifest.mount.slot || (slot !== 'side-panel' && slot !== 'page-bridge')) {
			return false;
		}
		if (slot === 'page-bridge') {
			const specNs = (spec.manifest.mount as { namespace?: unknown }).namespace;
			const buildNs = (build.mount as { namespace?: unknown }).namespace;
			return chromeBridgeFormat.handles(build) && typeof buildNs === 'string' && buildNs === specNs && BRIDGE_NAMESPACE_RE.test(buildNs) && isSafeRecordKey(buildNs);
		}
		return !chromeBridgeFormat.handles(build);
	}
	const slot = build.mount?.slot;
	return (
		typeof slot === 'string' &&
		slot === spec.manifest.mount.slot &&
		Object.hasOwn(surface.slots, slot) &&
		surface.slots[slot]!.kind === 'extension'
	);
}

/** Validates and locally re-verifies a site-offered bundle submitted from options.html; never trusts IPC verification records. */
async function verifySubmittedSiteBundle(
	rawBundle: unknown,
	expectedSource: string,
	expectedSpecHash: string,
	surface: Surface,
	expectedSpecId?: string,
	options: { allowMigrations?: boolean } = {},
): Promise<{ spec: Spec; specHash: string; build: Build; verification: Verification }> {
	if (!surface.hash) {
		throw new OfferError('offer-invalid-bundle', 'The surface has no hash.');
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
	const { spec, specHash } = await validateSiteSpec(expectedSource, surface, { allowMigrations: options.allowMigrations });
	if (specHash !== expectedSpecHash || (expectedSpecId !== undefined && spec.manifest.id !== expectedSpecId)) {
		throw new OfferError('offer-invalid-spec', 'The compiled bundle does not match the expected spec identity.');
	}
	const matching = bundle.builds.find(
		(entry) => typeof entry === 'object' && entry !== null && typeof entry.build === 'object' && entry.build !== null && entry.build.surface?.hash === surface.hash,
	);
	if (!matching) {
		throw new OfferError('offer-invalid-bundle', 'The compiled bundle has no build for this version of the surface.');
	}
	const build = matching.build;
	checkSiteBuildBounds(build);
	if (build.spec?.hash !== expectedSpecHash || build.spec?.id !== spec.manifest.id || !isValidSlotForSiteSurface(build, spec, surface)) {
		throw new OfferError('offer-invalid-bundle', 'The compiled build does not match its spec or slot.');
	}
	const format = extensionFormatForBuild(surface.host, build);
	if (format.outdated?.(build)) {
		throw new OfferError('offer-invalid-bundle', 'The compiled build uses an outdated UI format.');
	}
	const validation = await validateBuild(build, surface, { format, spec: { spec, hash: expectedSpecHash } });
	const errors = validation.diagnostics.filter((d) => d.severity === 'error');
	if (errors.length > 0) {
		const detail = errors.map((d) => `${d.path ?? ''} ${d.message}`.trim()).slice(0, 3).join(' ');
		throw new OfferError('offer-invalid-bundle', `The compiled build is not valid: ${detail}`);
	}
	// Discard any IPC verification record and re-run checks locally inside the background script.
	const verification = await verifyBuildForSurface(build, spec, surface);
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
		const format = extensionFormatForBuild(surface.host, build);
		if (!build || build.surface?.hash !== surface.hash || build.spec?.hash !== specHash || build.spec?.id !== spec.manifest.id || !isValidSlotForSiteSurface(build, spec, surface)) {
			await evict();
			return undefined;
		}
		if (format.outdated?.(build)) {
			await evict();
			return undefined;
		}
		checkSiteBuildBounds(build);
		const validation = await validateBuild(build, surface, { format, spec: { spec, hash: specHash } });
		if (validation.diagnostics.some((d) => d.severity === 'error')) {
			await evict();
			return undefined;
		}
		const verification = await verifyBuildForSurface(build, spec, surface);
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
	const isApp = input.surface.host === HOST;
	const id = isApp ? appCustomizationId(input.origin, input.spec.manifest.id) : siteCustomizationId(input.origin, input.spec.manifest.id);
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
		from: isApp ? appFrom(input.origin) : siteFrom(input.origin),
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

	let existingSite: StoredSiteSurface | undefined;
	let siteHistory: Record<string, Surface> = {};
	if (isApp) {
		const siteMap = input.incognito
			? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
			: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
		siteHistory = input.incognito
			? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
			: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
		existingSite = Object.hasOwn(siteMap, input.origin) ? siteMap[input.origin] : undefined;
		if (
			!existingSite ||
			!input.surface.hash ||
			(existingSite.surface.hash !== input.surface.hash &&
				existingSite.pendingUpdate?.surface.hash !== input.surface.hash)
		) {
			throw new OfferError(
				'offer-invalid-spec',
				'The site-declared app surface changed or was removed before the customization could be saved.',
			);
		}
	}

	const rawExisting = Object.hasOwn(latest, id) ? latest[id] : undefined;
	const existing = rawExisting ? hydrateInstalled(rawExisting, sessionGrants) : undefined;
	const existingBelongsToActiveSite =
		!isApp ||
		!existing ||
		(existingSite !== undefined &&
			((await resolveAppSurfaceFor(existing, existingSite, siteHistory)) !== undefined ||
				(existingSite.pendingUpdate?.surface.hash !== undefined &&
					existing.build.surface.hash === existingSite.pendingUpdate.surface.hash)));
	const existingOrphanedApp = isApp && existing !== undefined && !existingBelongsToActiveSite;

	if (!existingOrphanedApp && existing && existing.specHash === fresh.specHash && existing.verification.build && existing.verification.build === fresh.verification.build) {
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
			if (clearedStaged && !input.incognito && Object.hasOwn(sessionGrants, id) && sessionGrants[id]?.staged) {
				await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'staged'));
			}
		}
		return { id, status };
	}

	if (!existing) {
		const siteCount = Object.values(latest).filter((item) => isUntrustedFrom(item.from) || item.origin !== undefined).length;
		if (siteCount >= cap) {
			throw new OfferError(
				'offer-too-large',
				`You already have ${cap} site-offered customizations installed. Remove one on the options page first.`,
			);
		}
		await writePool({ ...latest, [id]: fresh });
		return { id, status: 'pending' as const };
	}

	if (existingOrphanedApp) {
		// Orphaned record from a removed or disjoint app tenant sharing this origin and specId:
		// replace cleanly without staging over it or preserving prior grants, staged updates, or rollback history.
		await writePool({ ...latest, [id]: fresh });
		if (!input.incognito && Object.hasOwn(sessionGrants, id)) {
			await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'all'));
		}
		await clearPreviewInLock(tx, id, input.incognito);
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
		if (!input.incognito && Object.hasOwn(sessionGrants, id) && sessionGrants[id]?.staged) {
			await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'staged'));
		}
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
	const host: 'chrome' | 'browser' = input.surface.host === HOST ? HOST : CHROME;
	const intent: StagedCompileIntent = {
		token,
		origin: input.origin,
		specId: input.spec.manifest.id,
		title: cleanOfferText(input.spec.title, MAX_SITE_SPEC_TITLE) ?? input.spec.manifest.id,
		source: input.source,
		specHash: input.specHash,
		host,
		slot: input.spec.manifest.mount.slot,
		...(input.surface.hash ? { surfaceHash: input.surface.hash } : {}),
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
		if (host === HOST) {
			const siteMap = input.incognito
				? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
				: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
			const existingSite = Object.hasOwn(siteMap, input.origin) ? siteMap[input.origin] : undefined;
			if (
				!existingSite ||
				!input.surface.hash ||
				(existingSite.surface.hash !== input.surface.hash &&
					existingSite.pendingUpdate?.surface.hash !== input.surface.hash)
			) {
				throw new OfferError('offer-invalid-spec', 'The site-declared app surface changed or was removed.');
			}
		}
		if (!config.apiKey.trim()) {
			throw new OfferError('offer-no-model', 'No AI provider API key is configured. Add one on the options page to build this spec.');
		}
		await tx.writeSession('compileIntents', putCompileIntent(current, intent, now));
	});
	return {
		id: host === HOST ? appCustomizationId(input.origin, input.spec.manifest.id) : siteCustomizationId(input.origin, input.spec.manifest.id),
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

/** Fetches, SRI-checks, and validates a `<link rel="graft-surface">` BEFORE persisting or registering anything. */
async function enableSiteSurfaceFromPanel(
	message: Extract<PageMessage, { type: 'panel-surface-enable' }>,
	sender: chrome.runtime.MessageSender,
): Promise<PanelSurfaceEnableReply> {
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const { tabId, url, integrity } = message;
	if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0 || typeof url !== 'string' || typeof integrity !== 'string') {
		throw new OfferError('offer-not-found', 'Invalid surface request.');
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
		throw new SiteSurfaceError('surface-insecure-origin', 'Only https:// pages (or http:// on localhost) can declare app surfaces.');
	}
	const incognito = Boolean(tab.incognito || senderIncognito);
	const readResult = await readOfferLinks(tabId, origin, tab.url);
	if (readResult.status === 'no-permission') {
		throw new OfferError('offer-fetch-failed', 'Click the Graft toolbar button on that tab to allow reading its app surface.');
	}
	if (readResult.status === 'mismatch') {
		throw new OfferError('offer-not-found', 'This app surface link is no longer declared on the page. Check the page again.');
	}
	const matched = normalizeOfferLinks(readResult.links, readResult.href).find(
		(offer) => offer.kind === 'surface' && offer.url === url && offer.integrity === integrity,
	);
	if (!matched) {
		throw new OfferError('offer-not-found', 'This app surface link is no longer declared on the page. Check the page again.');
	}
	if (matched.error) {
		throw mapOfferErrorToSurfaceError(new OfferError(matched.error.code, matched.error.message));
	}

	const lock = `${origin}\0surface\0${matched.url}\0${incognito ? '1' : '0'}`;
	if (addingOffers.has(lock)) {
		throw new OfferError('offer-in-progress', 'This app surface is already being checked.');
	}
	addingOffers.add(lock);
	try {
		let bytes: Uint8Array;
		try {
			bytes = await loadOfferBytes(tabId, matched.url, origin, readResult.href, MAX_SURFACE_BYTES, readResult.documentId);
			await verifyIntegrity(bytes, matched.integrity);
		} catch (error) {
			throw mapOfferErrorToSurfaceError(error);
		}
		const pageUrl = stripFragment(readResult.href);
		const validated = await validateSiteSurface(bytes, origin, {
			...(pageUrl ? { pageUrl } : {}),
			surfaceUrl: matched.url,
		});
		// Ensure origin can be represented as an MV3 host permission pattern before saving.
		originPermissionPattern(origin);

		const permitted = await hasOriginPermission(origin);
		const nowIso = new Date().toISOString();

		const outcome = await withStateLock<{
			status: PanelSurfaceEnableReply['status'];
			finalEnabled: boolean;
			existingSurfaceForMigration?: Surface;
		}>(async (tx) => {
			const localSafe = await tx.readLocal('safeMode', false);
			const livePolicy = await readManagedPolicy();
			if (livePolicy.disableSiteOffers) {
				throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
			}
			if (livePolicy.safeMode || localSafe) {
				throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
			}
			const current = incognito
				? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
				: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
			const cap = incognito ? MAX_INCOGNITO_SITE_SURFACES : MAX_SITE_SURFACES;
			const existing = Object.hasOwn(current, origin) ? current[origin] : undefined;
			if (!existing && Object.keys(current).length >= cap) {
				throw new SiteSurfaceError('surface-too-large', `You already have ${cap} site-declared app surfaces stored. Remove one on the options page first.`);
			}
			const writeMap = (next: Record<string, StoredSiteSurface>) =>
				incognito ? tx.writeSession('incognitoSiteSurfaces', next) : tx.writeLocal('siteSurfaces', next);

			const installedPool = incognito
				? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
				: await tx.readLocal<Record<string, Installed>>('customizations', {});
			const history = incognito
				? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
				: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
			let hasInstalledOnOldHash = false;
			if (existing !== undefined && existing.surface.hash !== validated.hash) {
				for (const item of Object.values(installedPool)) {
					if (appOriginOf(item) === origin && item.build.surface.hash !== validated.hash && (await resolveAppSurfaceFor(item, existing, history))) {
						hasInstalledOnOldHash = true;
						break;
					}
				}
			}

			if (existing && existing.surface.hash === validated.hash) {
				const finalEnabled = permitted;
				const status: PanelSurfaceEnableReply['status'] = !permitted
					? 'pending-permission'
					: existing.enabled
						? 'already-enabled'
						: 'enabled';
				const updated: StoredSiteSurface = {
					...existing,
					title: validated.title,
					url: matched.url,
					integrity: matched.integrity,
					...(pageUrl ? { pageUrl } : {}),
					...(validated.basePath ? { basePath: validated.basePath } : {}),
					enabled: finalEnabled,
					updatedAt: nowIso,
				};
				delete updated.pendingUpdate;
				await writeMap({ ...current, [origin]: updated });
				return { status, finalEnabled };
			} else if (existing && hasInstalledOnOldHash) {
				// Keep the currently active surface intact while customizations migrate to the updated surface.
				await writeMap({
					...current,
					[origin]: {
						...existing,
						pendingUpdate: {
							surface: validated.surface,
							url: matched.url,
							integrity: matched.integrity,
							title: validated.title,
							detectedAt: nowIso,
						},
						updatedAt: nowIso,
					},
				});
				return {
					status: 'update-staged',
					finalEnabled: existing.enabled && permitted,
					existingSurfaceForMigration: existing.surface,
				};
			} else {
				const finalEnabled = permitted;
				const status: PanelSurfaceEnableReply['status'] = permitted ? 'enabled' : 'pending-permission';
				const entry: StoredSiteSurface = {
					origin,
					title: validated.title,
					url: matched.url,
					integrity: matched.integrity,
					...(pageUrl ? { pageUrl } : {}),
					...(validated.basePath ? { basePath: validated.basePath } : {}),
					surface: validated.surface,
					...(existing?.surface.hash ? { previousHash: existing.surface.hash } : {}),
					enabled: finalEnabled,
					addedAt: existing?.addedAt ?? nowIso,
					updatedAt: nowIso,
					...(incognito ? { incognito: true } : {}),
				};
				const replacingDifferentHash = Boolean(existing && existing.surface.hash !== validated.hash);
				const prunedIntents = replacingDifferentHash
					? pruneAppCompileIntents(await tx.readSession<Record<string, StagedCompileIntent>>('compileIntents', {}), origin, incognito)
					: { next: {}, changed: false };
				if (incognito) {
					await tx.writeSessionMany({
						incognitoSiteSurfaces: { ...current, [origin]: entry },
						...(prunedIntents.changed ? { compileIntents: prunedIntents.next } : {}),
					});
				} else {
					await writeMap({ ...current, [origin]: entry });
					if (prunedIntents.changed) {
						await tx.writeSession('compileIntents', prunedIntents.next);
					}
				}
				return { status, finalEnabled };
			}
		});

		const { status, finalEnabled, existingSurfaceForMigration } = outcome;
		await recordSurfaceHistory(
			existingSurfaceForMigration ? [existingSurfaceForMigration, validated.surface] : [validated.surface],
			incognito,
		);
		if (status === 'update-staged' && existingSurfaceForMigration) {
			const pool = incognito ? await incognitoStored() : await localStored();
			const matchingApps = Object.values(pool).filter((item) => appOriginOf(item) === origin);
			for (const item of matchingApps) {
				if (item.build.surface.hash === validated.surface.hash) {
					continue;
				}
				const fromSurf = await surfaceOf(item);
				if (!fromSurf) {
					continue;
				}
				await stageAppSurfaceMigration(item, fromSurf, validated.surface, incognito);
			}
		} else if (finalEnabled && permitted) {
			await syncDynamicContentScripts();
			await notifyOriginTabsMountsChanged(origin);
			await injectAndNotifyOriginTabs(origin, validated.basePath, incognito);
		}
		return {
			origin,
			title: validated.title,
			hash: validated.hash,
			hostVersion: validated.surface.hostVersion,
			enabled: finalEnabled,
			needsHostPermission: !permitted,
			status,
		};
	} finally {
		addingOffers.delete(lock);
	}
}

async function addOffer(message: Extract<PageMessage, { type: 'panel-offer-add' }>, sender: chrome.runtime.MessageSender): Promise<PanelOfferAddReply> {
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const chromeSurf = await browserSurface();
	if (!chromeSurf) {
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

		const offeredHost = detectOfferedHost(kind, text);
		let surface: Surface = chromeSurf;
		if (offeredHost === HOST) {
			const siteMap = incognito ? await incognitoSiteSurfaces() : await localSiteSurfaces();
			const storedSite = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
			if (!storedSite) {
				throw new OfferError('offer-invalid-spec', 'Enable this site’s app surface first before adding app customizations.');
			}
			if (
				storedSite.basePath &&
				(!exactOriginMatches(origin, readResult.href, storedSite.basePath) || !exactOriginMatches(origin, matched.url, storedSite.basePath))
			) {
				throw new OfferError(
					'offer-invalid-spec',
					`This offer is outside the app surface’s declared basePath "${storedSite.basePath}".`,
				);
			}
			surface = storedSite.surface;
		}

		if (kind === 'bundle') {
			// Site-supplied bundles are re-verified locally and NEVER written to the shared build cache,
			// so one origin cannot supply weak checks or a deceptive build for another origin's spec.
			const verified = await verifySiteBundle(text, surface, (build, spec) => verifyBuildForSurface(build, spec, surface));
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

async function notifyOrInjectRouteChange(tabId: number, url: string, incognito: boolean): Promise<void> {
	if (typeof browser.tabs?.sendMessage === 'function') {
		try {
			await browser.tabs.sendMessage(tabId, { type: 'graft-route-change', url });
			return;
		} catch {
			// No content script listening in this tab yet (e.g. SPA navigated from outside basePath into basePath).
		}
	}
	if (typeof browser.scripting?.executeScript !== 'function') {
		return;
	}
	await whenReady();
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers || policy.safeMode || (await read('safeMode', false))) {
		return;
	}
	const origin = parseWebOrigin(url);
	if (!origin) {
		return;
	}
	const siteMap = incognito ? await incognitoSiteSurfaces() : await localSiteSurfaces();
	const storedSite = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
	if (!storedSite?.enabled || !(await hasOriginPermission(storedSite.origin))) {
		return;
	}
	// Strictly restrict injection to URLs within an active or installed surface's basePath (never an unapproved pendingUpdate).
	let loadedPoolAndHistory: [Record<string, Installed>, Record<string, Surface>] | undefined;
	const matchesEligibleBasePath = async (candidateUrl: string): Promise<boolean> => {
		if (exactOriginMatches(storedSite.origin, candidateUrl, storedSite.basePath)) {
			return true;
		}
		if (!loadedPoolAndHistory) {
			loadedPoolAndHistory = await Promise.all([
				incognito ? incognitoStored() : localStored(),
				incognito ? incognitoSurfaceHistory() : localSurfaceHistory(),
			]);
		}
		const [pool, history] = loadedPoolAndHistory;
		for (const item of Object.values(pool)) {
			if (appOriginOf(item) !== storedSite.origin) {
				continue;
			}
			const resolved = await resolveAppSurfaceFor(item, storedSite, history);
			if (!resolved) {
				continue;
			}
			try {
				if (exactOriginMatches(storedSite.origin, candidateUrl, appModel(resolved).app.basePath)) {
					return true;
				}
			} catch {
				// Ignore malformed model.
			}
		}
		return false;
	};
	if (!(await matchesEligibleBasePath(url))) {
		return;
	}
	// Re-verify the live tab immediately before injecting to close the async TOCTOU window.
	if (typeof browser.tabs?.get === 'function') {
		let currentTab: chrome.tabs.Tab | undefined;
		try {
			currentTab = await browser.tabs.get(tabId);
		} catch {
			return;
		}
		if (
			!currentTab ||
			typeof currentTab.url !== 'string' ||
			Boolean(currentTab.incognito) !== incognito ||
			parseWebOrigin(currentTab.url) !== storedSite.origin ||
			!(await matchesEligibleBasePath(currentTab.url))
		) {
			return;
		}
	}
	try {
		await browser.scripting.executeScript({
			target: { tabId, frameIds: [0] },
			files: ['content.js'],
		});
	} catch {
		// Ignore tabs that cannot be scripted (e.g. closed or permission revoked).
	}
}

browser.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
	if (changeInfo.url !== undefined && typeof tabId === 'number' && isWebUrl(changeInfo.url)) {
		void notifyOrInjectRouteChange(tabId, changeInfo.url, Boolean(tab?.incognito)).catch(() => {});
	}
	if (typeof tab.id === 'number' && (changeInfo.status === 'complete' || changeInfo.title !== undefined || changeInfo.url !== undefined || changeInfo.pinned !== undefined)) {
		void fireEvent('tabs.on_updated', tab);
	}
});

// Undo -------------------------------------------------------------------------------------------

const undoing = new Set<string>();

/** Puts back what a logged write did, with the reverse its capability declares, as the person; once, however often it is asked. */
async function undo(id: string, requestedIncognito?: boolean): Promise<Activity> {
	if (undoing.has(id)) {
		throw new Error('It is being undone.');
	}
	undoing.add(id);
	try {
		return await undoOnce(id, requestedIncognito);
	} finally {
		undoing.delete(id);
	}
}

async function undoOnce(id: string, requestedIncognito?: boolean): Promise<Activity> {
	const [localLog, incognitoLog] = await Promise.all([
		requestedIncognito === true ? Promise.resolve<Activity[]>([]) : read<Activity[]>('activity', []),
		requestedIncognito === false ? Promise.resolve<Activity[]>([]) : readSession<Activity[]>('incognitoActivity', []),
	]);
	let isIncognitoEntry = false;
	let entry: Activity | undefined;
	if (requestedIncognito === true) {
		entry = incognitoLog.find((e) => e.id === id);
		isIncognitoEntry = entry !== undefined;
	} else if (requestedIncognito === false) {
		entry = localLog.find((e) => e.id === id);
	} else {
		entry = localLog.find((e) => e.id === id);
		if (!entry) {
			entry = incognitoLog.find((e) => e.id === id);
			if (entry) {
				isIncognitoEntry = true;
			}
		}
	}
	const entryIncognito = Boolean(isIncognitoEntry || entry?.incognito);
	if (entry && requestedIncognito !== undefined && entryIncognito !== requestedIncognito) {
		throw new Error('There is nothing to undo there.');
	}
	const surface = entry ? await findSurfaceByHash(entry.surface, entry.origin, entryIncognito) : undefined;
	const refused = undoRefusal(entry, surface);
	if (refused) {
		throw new Error(refused);
	}
	const reverse = entry!.undo!;
	const declared = surface!.capabilities[reverse.capability];
	const refusal = compileSchema(declared!.input as object)(reverse.input) ? undefined : new CallError('graft_invalid_input', `Invalid input for "${reverse.capability}".`);
	let hostBasePath: string | undefined;
	if (surface!.host === HOST) {
		const model = appModel(surface!);
		hostBasePath = model.app.basePath;
		if (isAppFrom(entry!.customization)) {
			if (!entry!.origin || !model.app.origins.includes(`${entry!.origin}/*`) || !(await hasOriginPermission(entry!.origin))) {
				throw new Error('The app this was done in is no longer enabled or permitted.');
			}
		} else if (!entry!.origin || !model.app.origins.some((origin) => originMatches(origin, `${entry!.origin}/`))) {
			throw new Error('The app this was done in is not one the extension knows any more.');
		}
	}
	if (surface!.host === CHROME && isSiteFrom(entry!.customization) && !entry!.origin) {
		throw new Error('This site-offered change has no recorded origin and cannot be undone.');
	}
	let targetWindowId: number | undefined;
	if (surface!.host === CHROME) {
		const hasWindowsGetAll = typeof browser.windows?.getAll === 'function';
		const isTabWindow = (w: chrome.windows.Window): boolean => w.type === undefined || w.type === 'normal';
		const isValidWindowId = (id: unknown): id is number => typeof id === 'number' && Number.isInteger(id) && id >= 0;
		if (entryIncognito) {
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
								incognito: entryIncognito,
								...(entry!.cookieStoreId ? { cookieStoreId: entry!.cookieStoreId } : {}),
							})
						: undoTabsApi,
				)
			: httpPerform(entry!.origin!, (input, init) => fetch(input, init), hostBasePath, entryIncognito ? 'omit' : 'include');
	const installed = { id: entry!.customization, title: entry!.title, ...(entryIncognito ? { incognito: true } : {}) } as Installed;
	const originalCap = Object.hasOwn(surface!.capabilities, entry!.capability) ? surface!.capabilities[entry!.capability] : undefined;
	const declaredUndo = undoOf(originalCap);
	if (declaredUndo?.precondition || reverse.precondition !== undefined) {
		const candidate = {
			capability: reverse.capability,
			input: reverse.input,
			...(reverse.precondition !== undefined ? { precondition: reverse.precondition } : {}),
		};
		const validated = validateUndoCall(originalCap, candidate, surface!.capabilities);
		if (!validated || !validated.precondition) {
			throw new CallError(
				'undo-precondition-failed',
				declaredUndo?.precondition && !reverse.precondition
					? 'Undo precondition is required by the surface declaration but missing from the activity entry.'
					: 'Undo call or precondition does not match the surface declaration.',
			);
		}
		const pre = validated.precondition;
		const readCap = surface!.capabilities[pre.capability]!;
		let currentOutput: unknown;
		const timeoutMs = readCap.guards?.timeoutMs;
		const hasTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
		const controller = hasTimeout ? new AbortController() : undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			perform.validateInput?.(pre.capability, readCap, pre.input);
			const callPromise = perform(pre.capability, readCap, pre.input, controller?.signal);
			if (hasTimeout) {
				const timeoutPromise = new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						controller?.abort(new Error(`Timed out after ${timeoutMs}ms.`));
						reject(new Error(`Timed out after ${timeoutMs}ms.`));
					}, timeoutMs);
				});
				currentOutput = await Promise.race([callPromise, timeoutPromise]);
			} else {
				currentOutput = await callPromise;
			}
		} catch (caught) {
			const detail = caught instanceof Error ? caught.message : String(caught);
			throw new CallError('undo-precondition-failed', `Could not verify undo precondition via "${pre.capability}": ${detail}`);
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
		const check = await evaluateUndoPrecondition(pre, currentOutput);
		if (!check.ok) {
			throw new CallError(check.code ?? 'undo-precondition-failed', check.message ?? 'Undo precondition failed.');
		}
	}
	const updateLog = (fn: (current: Activity[]) => Activity[]) =>
		isIncognitoEntry ? updateSession<Activity[]>('incognitoActivity', [], fn) : update<Activity[]>('activity', [], fn);
	const scrubbedReverse = {
		...reverse,
		input: shownInput(reverse.input),
		...(reverse.precondition
			? {
					precondition: {
						...reverse.precondition,
						input: shownInput(reverse.precondition.input),
						...(reverse.precondition.mode === 'equals'
							? { expected: shownInput({ expected: reverse.precondition.expected }).expected }
							: {}),
					},
				}
			: {}),
	};
	// Marked before the reverse runs: if saving its outcome fails afterwards, the entry is not offered again.
	const started = new Date().toISOString();
	// The mark is saved with the input shortened: if the worker stops before the outcome is saved, the entry cannot be
	// undone again and needs no full address. The full input stays in memory for the call, and is saved back only
	// after a refusal that changed nothing.
	await updateLog((current) => current.map((e) => (e.id === id ? { ...e, undo: { ...scrubbedReverse, started } } : e)));
	let error: string | undefined;
	let changed = true;
	try {
		await guarded(reverse.capability, declared, reverse.input, refusal, perform, {
			onCall: recorder(installed, surface!, { kind: 'undo', of: entry!.id }, entry!.origin, {
				...(entryIncognito ? { incognito: true } : {}),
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
	const kept = error && !changed ? reverse : scrubbedReverse;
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
	const format = extensionFormatForBuild(targetSurface.host, installed.build);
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
	const surfaceLabel = targetSurface.host === HOST ? 'app surface' : 'browser surface';
	return {
		reason: 'surface-changed',
		canAutoReverify,
		changes,
		summary: canAutoReverify
			? `The ${surfaceLabel} updated compatibly. Re-verify locally (no AI call needed) to continue running.`
			: `The ${surfaceLabel} changed in a way this build depends on. Recompile to upgrade.`,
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

async function listed(now: number = Date.now(), includeIncognito = true): Promise<Listed[]> {
	const [
		localMap,
		incognitoMap,
		localSites,
		incognitoSites,
		states,
		policy,
		localSafe,
		localPreviewing,
		incognitoPreviewing,
		buildCache,
		localHist,
		incHist,
		localSessionGrants,
	] = await Promise.all([
		localStored(),
		includeIncognito ? incognitoStored() : Promise.resolve<Record<string, Installed>>({}),
		localSiteSurfaces(),
		includeIncognito ? incognitoSiteSurfaces() : Promise.resolve<Record<string, StoredSiteSurface>>({}),
		triggerStates(),
		readManagedPolicy(),
		read('safeMode', false),
		activePreviews(now, false),
		includeIncognito ? activePreviews(now, true) : Promise.resolve(new Map<string, Preview>()),
		read<Record<string, CachedBuild>>('buildCache', {}),
		localSurfaceHistory(),
		includeIncognito ? incognitoSurfaceHistory() : Promise.resolve<Record<string, Surface>>({}),
		readSession<Record<string, SessionGrantEntry>>('sessionGrants', {}),
	]);
	const safe = localSafe || policy.safeMode;
	const entries: Array<{ installed: Installed; previewing: Map<string, Preview> }> = [
		...Object.values(localMap)
			.filter((installed) => includeIncognito || !installed.incognito)
			.map((installed) => ({ installed, previewing: localPreviewing })),
		...(includeIncognito ? Object.values(incognitoMap).map((installed) => ({ installed, previewing: incognitoPreviewing })) : []),
	];
	const result: Listed[] = [];
	for (const { installed, previewing } of entries) {
		const isApp = isAppFrom(installed.from);
		const origin = untrustedOriginOf(installed);
		const isUntrusted = Boolean(origin) || isUntrustedFrom(installed.from);
		const policyBlocked = isUntrusted && policy.disableSiteOffers ? POLICY_SITE_OFFERS_REASON : undefined;
		const exactSurface = await surfaceOf(installed);
		const targetSurface = (await targetSurfaceFor(installed)) ?? exactSurface;
		const itemSurfaceHistory = installed.incognito ? incHist : localHist;
		const siteSurfaceEntry =
			isApp && origin
				? installed.incognito
					? (Object.hasOwn(incognitoSites, origin) ? incognitoSites[origin] : undefined)
					: (Object.hasOwn(localSites, origin) ? localSites[origin] : undefined)
				: undefined;
		const surfaceDisabledReason = isApp && siteSurfaceEntry && !siteSurfaceEntry.enabled ? 'The app surface for this site is disabled. Enable it above.' : undefined;
		const unserved = exactSurface ? await unservable(installed, exactSurface) : 'The extension does not know this version of the app.';
		const blocked = policyBlocked ?? surfaceDisabledReason ?? (safe && installed.grant ? (unserved ?? SAFE_MODE_REASON) : unserved);
		const isPageBridge = installed.build.mount.slot === 'page-bridge';
		const canPreview =
			!isPageBridge &&
			!policyBlocked &&
			!surfaceDisabledReason &&
			!installed.grant &&
			exactSurface !== undefined &&
			(await unverified(installed, exactSurface)) === undefined;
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
				const format = extensionFormatForBuild(targetSurface.host, cachedBuild);
				if (
					cachedBuild &&
					cachedBuild.surface?.hash === targetSurface.hash &&
					cachedBuild.spec?.hash === installed.specHash &&
					!format.outdated?.(cachedBuild)
				) {
					hasCachedCompiled = true;
				}
			}
		}

		let stagedInfo: ListedStaged | undefined;
		if (installed.staged) {
			const stagedSurface = installed.staged.surfaceSnapshot ?? targetSurface ?? exactSurface;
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
			const waitingForSiblings = isValidReadyToPromote(
				installed,
				siteSurfaceEntry?.pendingUpdate?.surface.hash,
				localSessionGrants,
				Boolean(installed.incognito),
			);
			const stagedSlotId = installed.staged.build.mount.slot;
			const stagedSlot = stagedSurface?.slots[stagedSlotId]?.title ?? stagedSlotId;
			const stagedIsPageBridge = stagedSlotId === 'page-bridge' && chromeBridgeFormat.handles(installed.staged.build);
			const stagedBridgeNamespace = bridgeNamespaceOf({ build: installed.staged.build });
			const stagedBridgeMethods = isBridgeBuild(installed.staged.build)
				? Object.entries(installed.staged.build.ui.methods)
						.filter(([name]) => isSafeRecordKey(name))
						.map(([name, m]) => ({ name, description: typeof m.description === 'string' ? m.description : '' }))
				: undefined;
			const stagedNeedsHostPermission = Boolean(stagedIsPageBridge && origin && !(await hasOriginPermission(origin)));
			stagedInfo = {
				title: installed.staged.title,
				specHash: installed.staged.specHash,
				...(installed.staged.verification.build ? { buildHash: installed.staged.verification.build } : {}),
				buildSource: installed.staged.buildSource,
				reason: installed.staged.reason,
				stagedAt: installed.staged.stagedAt,
				slot: stagedSlot,
				slotId: stagedSlotId,
				...(stagedBridgeNamespace ? { bridgeNamespace: stagedBridgeNamespace } : {}),
				...(stagedBridgeMethods && stagedBridgeMethods.length > 0 ? { bridgeMethods: stagedBridgeMethods } : {}),
				...(stagedNeedsHostPermission ? { needsHostPermission: true } : {}),
				permissions: installed.staged.manifest.permissions.map((scope) => ({
					scope,
					title: (stagedSurface && Object.hasOwn(stagedSurface.scopes, scope) ? stagedSurface.scopes[scope]?.title : undefined) ?? scope,
				})),
				...(stagedOpt.optionalPermissions.length > 0 ? { optionalPermissions: stagedOpt.optionalPermissions } : {}),
				...(stagedOpt.missingOptionalPermissions.length > 0 ? { missingOptionalPermissions: stagedOpt.missingOptionalPermissions } : {}),
				...(stagedTriggers.length > 0 ? { triggers: stagedTriggers } : {}),
				criteria: describeCriteriaFor(installed.staged.source, installed.staged.build, installed.staged.manifest.host),
				...(waitingForSiblings ? { waitingForSiblings: true } : {}),
			};
		}

		const upgrade = isApp && !exactSurface ? undefined : detectUpgrade(installed, targetSurface, itemSurfaceHistory);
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
		const namespace: Listed['namespace'] = isApp
			? 'app'
			: isSiteFrom(installed.from)
				? 'site'
				: installed.from === PACKAGED
					? 'packaged'
					: 'user';
		const host: Listed['host'] = installed.manifest.host === HOST ? HOST : CHROME;

		const slotId = installed.build.mount.slot;
		const bridgeNamespace = bridgeNamespaceOf(installed);
		const bridgeMethods =
			isBridgeBuild(installed.build)
				? Object.entries(installed.build.ui.methods)
						.filter(([name]) => isSafeRecordKey(name))
						.map(([name, m]) => ({ name, description: typeof m.description === 'string' ? m.description : '' }))
				: undefined;
		const needsHostPermission = Boolean(isPageBridge && origin && !(await hasOriginPermission(origin)));

		const auditSurface = exactSurface ?? targetSurface;
		const parsedAuditSpec = auditSurface ? validateSpec(installed.source, { surface: auditSurface }).spec : validateSpec(installed.source).spec;
		const checkAudit =
			parsedAuditSpec && Array.isArray(installed.build.checks)
				? auditChecks(parsedAuditSpec, installed.build.checks, {
						...(auditSurface ? { surface: auditSurface } : {}),
						build: installed.build,
					}).map((d) => ({ code: d.code, message: d.message }))
				: [];

		result.push({
			id: installed.id,
			specHash: installed.specHash,
			...(installed.verification.build ? { buildHash: installed.verification.build } : {}),
			title: installed.title,
			from: installed.from,
			namespace,
			host,
			...(origin ? { origin } : {}),
			...(installed.buildSource ? { buildSource: installed.buildSource } : {}),
			...(hasCachedCompiled ? { hasCachedCompiled: true } : {}),
			...(installed.grantScope ? { grantScope: installed.grantScope } : {}),
			...(installed.incognito ? { incognito: true } : {}),
			...(loopback ? { loopback: true } : {}),
			slot: auditSurface?.slots[slotId]?.title ?? slotId,
			slotId,
			...(bridgeNamespace ? { bridgeNamespace } : {}),
			...(bridgeMethods && bridgeMethods.length > 0 ? { bridgeMethods } : {}),
			...(needsHostPermission ? { needsHostPermission: true } : {}),
			permissions: installed.manifest.permissions.map((scope) => ({ scope, title: auditSurface?.scopes[scope]?.title ?? scope })),
			...(activeOpt.optionalPermissions.length > 0 ? { optionalPermissions: activeOpt.optionalPermissions } : {}),
			...(activeOpt.missingOptionalPermissions.length > 0 ? { missingOptionalPermissions: activeOpt.missingOptionalPermissions } : {}),
			criteria: describeCriteriaFor(installed.source, installed.build, installed.manifest.host),
			...(checkAudit.length > 0 ? { checkAudit } : {}),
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
	const [localLog, incognitoLog, runs, paused, localSafe, policy] = await Promise.all([
		read<Activity[]>('activity', []),
		readSession<Activity[]>('incognitoActivity', []),
		read<RunRecord[]>('runs', []),
		read('triggersPaused', false),
		read('safeMode', false),
		readManagedPolicy(),
	]);
	const merged = [...localLog, ...incognitoLog].sort((a, b) => a.at.localeCompare(b.at));
	const reversed = [...merged].reverse();
	const items = await Promise.all(
		reversed.map(async (full) => {
			const { input: _input, undo, ...entry } = full;
			const surface = await findSurfaceByHash(full.surface, full.origin, full.incognito);
			return {
				...entry,
				...(undo
					? {
							undo: {
								capability: undo.capability,
								...(undo.done ? { done: undo.done } : {}),
								...(undo.error ? { error: undo.error } : {}),
								...(undo.precondition ? { hasPrecondition: true } : {}),
							},
						}
					: {}),
				text: describeActivity(full),
				canUndo: undoRefusal(full, surface) === undefined,
			};
		}),
	);
	return {
		// What the page needs to show, not the raw inputs: those stay in the service worker, for Undo.
		activity: items,
		runs: [...runs].reverse(),
		paused,
		safeMode: localSafe || policy.safeMode,
		policy,
	};
}

function incrementRefusalCount(target: Record<string, number>, rawCode: unknown): void {
	const code = typeof rawCode === 'string' && isSafeRecordKey(rawCode) ? rawCode : 'unknown';
	target[code] = (Object.hasOwn(target, code) ? target[code]! : 0) + 1;
}

function classifyNotServedCode(item: Listed, safe: boolean, missingHostPermission = Boolean(item.needsHostPermission)): string {
	const blocked = item.blocked ?? '';
	if (!item.approved && blocked === 'It is waiting for approval.') {
		return 'not_granted';
	}
	if (blocked === SAFE_MODE_REASON || blocked === POLICY_SAFE_MODE_REASON || (safe && item.approved && !blocked)) {
		return 'safe_mode';
	}
	if (blocked === POLICY_SITE_OFFERS_REASON) {
		return 'policy_disabled';
	}
	if (blocked.includes('surface for this site is disabled')) {
		return 'surface_disabled';
	}
	if (blocked.includes('does not know this version of the app')) {
		return 'no_surface';
	}
	if (blocked.includes('permissions that were not approved')) {
		return 'not_granted';
	}
	if (blocked.includes('outdated') || item.upgrade?.reason === 'outdated-format') {
		return 'outdated_ui';
	}
	if (!item.approved) {
		return 'not_granted';
	}
	if (!blocked && missingHostPermission) {
		return 'host_permission_missing';
	}
	return 'unverified';
}

const NESTED_URL_SCHEME_RE = /^(blob|view-source|filesystem|jar):/i;
const MULTI_SLASH_AUTHORITY_CREDS_RE = /^((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?[/\\]{2,})(?:[^/?#\\][^/?#]*)?@/;
const OPAQUE_SCHEME_CREDS_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:)[^/?#\\]*@/;
const MAX_NESTED_URL_DEPTH = 5;

function normalizeDriftUrl(rawUrl: string): string {
	let start = 0;
	let end = rawUrl.length;
	while (start < end && rawUrl.charCodeAt(start) <= 0x20) {
		start++;
	}
	while (end > start && rawUrl.charCodeAt(end - 1) <= 0x20) {
		end--;
	}
	return rawUrl.slice(start, end).replace(/[\t\r\n]/g, '');
}

function scrubDriftLocation(rawUrl: string, depth = 0): string {
	const normalized = normalizeDriftUrl(rawUrl);
	if (normalized.length === 0) {
		return '';
	}
	const nested = NESTED_URL_SCHEME_RE.exec(normalized);
	if (nested) {
		if (depth >= MAX_NESTED_URL_DEPTH) {
			return '';
		}
		const prefix = `${nested[1]!.toLowerCase()}:`;
		const inner = scrubDriftLocation(normalized.slice(nested[0].length), depth + 1);
		return inner ? `${prefix}${inner}` : '';
	}
	const scrubbed = scrubHealthLocation(normalized);
	const withoutQueryOrFrag = scrubbed.split('#', 1)[0]!.split('?', 1)[0]!;
	return withoutQueryOrFrag
		.replace(MULTI_SLASH_AUTHORITY_CREDS_RE, '$1')
		.replace(OPAQUE_SCHEME_CREDS_RE, '$1');
}

function toHealthDriftEvent(event: DriftEvent): HealthDriftEvent {
	const location = typeof event.url === 'string' ? scrubDriftLocation(event.url) : '';
	return {
		at: event.at,
		kind: event.kind,
		symbol: event.symbol,
		...(location ? { location } : {}),
		details: Array.isArray(event.details) ? event.details.map(String) : [],
	};
}

/**
 * Builds a PII-scrubbed, incognito-isolated `HealthReport` from `storage.local` only.
 * Private-window customizations, activity, and drift (`storage.session`) are strictly excluded.
 */
async function healthReport(): Promise<HealthReport> {
	const [listedItems, localCustomizations, localActivity, localDrift, runs, paused, localSafe, policy, chrome] = await Promise.all([
		listed(Date.now(), false),
		localStored(),
		read<Activity[]>('activity', []),
		read<DriftEvent[]>('drift', []),
		read<RunRecord[]>('runs', []),
		read('triggersPaused', false),
		read('safeMode', false),
		readManagedPolicy(),
		browserSurface(),
	]);

	const safe = localSafe || policy.safeMode;
	const manifest = typeof browser.runtime?.getManifest === 'function' ? browser.runtime.getManifest() : undefined;
	const hostVersion = typeof manifest?.version === 'string' && manifest.version.length > 0 ? manifest.version : undefined;

	const nonIncognitoActivity = localActivity.filter((entry) => !entry.incognito);
	const aggregateRefusals: Record<string, number> = {};
	const perCustomizationRefusals = new Map<string, Record<string, number>>();
	for (const entry of nonIncognitoActivity) {
		if (entry.outcome !== 'refused') {
			continue;
		}
		incrementRefusalCount(aggregateRefusals, entry.code);
		let bag = perCustomizationRefusals.get(entry.customization);
		if (!bag) {
			bag = {};
			perCustomizationRefusals.set(entry.customization, bag);
		}
		incrementRefusalCount(bag, entry.code);
	}

	const driftEvents = localDrift
		.filter((entry) => !(entry as { incognito?: boolean }).incognito)
		.map(toHealthDriftEvent);

	const customizations: CustomizationHealth[] = await Promise.all(
		listedItems
			.filter((item) => !item.incognito)
			.map(async (item) => {
				const installed = Object.hasOwn(localCustomizations, item.id) ? localCustomizations[item.id] : undefined;
				const missingHostPermission = Boolean(
					item.needsHostPermission || (item.namespace === 'app' && item.origin && !(await hasOriginPermission(item.origin))),
				);
				const serving = item.approved && !item.blocked && !missingHostPermission && !safe;
				const status = !item.approved ? 'needs_approval' : serving ? 'active' : 'suspended';
				const notServedReason: HealthReason | null = serving
					? null
					: {
							code: classifyNotServedCode(item, safe, missingHostPermission),
							message:
								item.blocked ??
								(safe
									? SAFE_MODE_REASON
									: item.approved && missingHostPermission
										? 'Host permission for this site has not been granted.'
										: 'It is waiting for approval.'),
						};
				const refusalsByCode = perCustomizationRefusals.get(item.id) ?? {};

				const itemCapabilities = new Set([
					...(installed?.build.refs?.capabilities ?? []),
					...(installed?.build.refs?.triggers?.capabilities ?? []),
				]);
				const itemDrift = driftEvents.filter((event) => {
					if (item.origin && event.location && event.location !== item.origin && !event.location.startsWith(`${item.origin}/`)) {
						return false;
					}
					if (event.kind === 'slot') {
						return item.slotId !== undefined && event.symbol === item.slotId;
					}
					return itemCapabilities.has(event.symbol);
				});

				const pausedTriggers = new Set(item.triggers.filter((t) => Boolean(t.paused)).map((t) => t.id));
				const triggerFailures: HealthTriggerFailure[] = [];
				for (const record of runs) {
					if ((record as { incognito?: boolean }).incognito || record.customization !== item.id) {
						continue;
					}
					const isPaused = pausedTriggers.has(record.trigger);
					if (record.run.error) {
						triggerFailures.push({
							at: record.at,
							trigger: record.trigger,
							message: record.run.error,
							...(isPaused ? { paused: true } : {}),
						});
						continue;
					}
					for (const call of record.run.calls) {
						if (call.ok) {
							continue;
						}
						triggerFailures.push({
							at: record.at,
							trigger: record.trigger,
							message: call.error ?? 'Trigger call failed.',
							...(isPaused ? { paused: true } : {}),
						});
					}
				}

				const checkAuditErrors = item.checkAudit ? item.checkAudit.filter((c) => c.code === 'checks-suite-vacuous').length : 0;
				const checkAudit =
					item.checkAudit && item.checkAudit.length > 0
						? {
								errors: checkAuditErrors,
								warnings: item.checkAudit.length - checkAuditErrors,
								codes: item.checkAudit.map((c) => c.code),
							}
						: undefined;

				return {
					id: item.id,
					...(item.title ? { title: item.title } : {}),
					...(item.specHash ? { specHash: item.specHash } : {}),
					...(item.buildHash ? { buildHash: item.buildHash } : {}),
					status,
					serving,
					notServedReason,
					refusalsByCode,
					...(itemDrift.length > 0 ? { driftEvents: itemDrift } : {}),
					...(triggerFailures.length > 0 ? { triggerFailures } : {}),
					...(checkAudit ? { checkAudit } : {}),
				};
			}),
	);

	return {
		graft: 1,
		host: 'chrome-extension',
		...(hostVersion ? { hostVersion } : {}),
		generatedAt: new Date().toISOString(),
		surfaceHash: chrome?.hash ?? null,
		safeMode: safe,
		triggersPaused: paused,
		refusalsByCode: aggregateRefusals,
		driftEvents,
		customizations,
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
			if (installed.build.mount.slot === 'page-bridge' || chromeBridgeFormat.handles(installed.build)) {
				throw new Error('Page-bridge customizations must be offered by a site so they stay bound to one origin.');
			}
			if (isUntrustedFrom(installed.id)) {
				throw new Error(`"${installed.id}" uses a reserved site-offered ID prefix.`);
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
				if (existing && isUntrustedFrom(existing.from)) {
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

interface VerifiedPromotionApproval {
	grant: string[];
	triggerGrants?: Record<string, string[]>;
	grantScope: 'persistent' | 'session';
	approvedAt: string;
}

function stripStagedReadyToPromote(staged: StagedUpdate): StagedUpdate {
	if (!staged.readyToPromote) {
		return staged;
	}
	const { readyToPromote: _dropped, ...rest } = staged;
	return rest;
}

function isValidReadyToPromote(
	item: Installed,
	targetSurfaceHash: string | undefined,
	sessionGrants: Record<string, SessionGrantEntry>,
	incognito: boolean,
): boolean {
	const staged = item.staged;
	const approval = staged?.readyToPromote;
	if (!targetSurfaceHash || !staged || !approval) {
		return false;
	}
	const stagedBuildHash = staged.verification.build ?? '';
	if (
		staged.build.surface.hash !== targetSurfaceHash ||
		approval.surfaceHash !== targetSurfaceHash ||
		approval.specHash !== staged.specHash ||
		approval.buildHash !== stagedBuildHash
	) {
		return false;
	}
	if (!incognito && approval.grantScope === 'session') {
		const liveStaged = Object.hasOwn(sessionGrants, item.id) ? sessionGrants[item.id]?.staged : undefined;
		if (!liveStaged || liveStaged.specHash !== staged.specHash || liveStaged.buildHash !== stagedBuildHash) {
			return false;
		}
	}
	return true;
}

function promoteOneStagedInstalled(
	rawCurrent: Installed,
	surface: Surface,
	canArchiveRawCurrent: boolean,
	approval: VerifiedPromotionApproval,
	sessionGrants: Record<string, SessionGrantEntry>,
	incognito: boolean,
): { promoted: Installed; nextSessionEntry: SessionGrantEntry | undefined } {
	const id = rawCurrent.id;
	const staged = rawCurrent.staged!;
	const hydrated = hydrateInstalled(rawCurrent, sessionGrants);

	let archivedPrevious: PreviousApproved | undefined = canArchiveRawCurrent ? rawCurrent.previous : undefined;
	let previousSessionGrant: SessionGrantRecord | undefined =
		canArchiveRawCurrent && Object.hasOwn(sessionGrants, id) ? sessionGrants[id]?.previous : undefined;

	if (hydrated.grant !== null) {
		if (canArchiveRawCurrent) {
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
					approvedAt: hydrated.approvedAt ?? approval.approvedAt,
					specHash: rawCurrent.specHash,
					buildHash: rawCurrent.verification.build ?? '',
				};
			} else {
				previousSessionGrant = undefined;
			}
		} else {
			archivedPrevious = undefined;
			previousSessionGrant = undefined;
		}
	}

	const newGrant = [...approval.grant];
	const newTriggerGrants = approval.triggerGrants;
	const hasTriggerGrants = Boolean(newTriggerGrants && Object.keys(newTriggerGrants).length > 0);
	let activeSessionGrant: SessionGrantRecord | undefined;
	if (!incognito && approval.grantScope === 'session') {
		activeSessionGrant = {
			grant: newGrant,
			...(hasTriggerGrants ? { triggerGrants: newTriggerGrants } : {}),
			approvedAt: approval.approvedAt,
			specHash: staged.specHash,
			buildHash: staged.verification.build ?? '',
		};
	}

	const { staged: _staged, approvedAt: _oldAt, triggerGrants: _oldTrig, previous: _oldPrevious, ...rest } = rawCurrent;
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
		grant: !incognito && approval.grantScope === 'session' ? null : newGrant,
		...(hasTriggerGrants && (incognito || approval.grantScope !== 'session') ? { triggerGrants: newTriggerGrants } : {}),
		...(incognito || approval.grantScope !== 'session' ? { approvedAt: approval.approvedAt } : {}),
		grantScope: approval.grantScope,
		...(archivedPrevious ? { previous: archivedPrevious } : {}),
	};
	const nextSessionEntry: SessionGrantEntry | undefined =
		activeSessionGrant || previousSessionGrant
			? {
					...(activeSessionGrant ? { active: activeSessionGrant } : {}),
					...(previousSessionGrant ? { previous: previousSessionGrant } : {}),
				}
			: undefined;
	return { promoted, nextSessionEntry };
}

async function collectVerifiedReadySiblings(
	pool: Record<string, Installed>,
	origin: string,
	targetSurface: Surface,
	sessionGrants: Record<string, SessionGrantEntry>,
	incognito: boolean,
	excludeId?: string,
): Promise<Map<string, VerifiedPromotionApproval>> {
	const ready = new Map<string, VerifiedPromotionApproval>();
	for (const other of Object.values(pool)) {
		if (other.id === excludeId || appOriginOf(other) !== origin) {
			continue;
		}
		if (!isValidReadyToPromote(other, targetSurface.hash, sessionGrants, incognito)) {
			continue;
		}
		const staged = other.staged!;
		const approval = staged.readyToPromote!;
		const liveStaged = !incognito && approval.grantScope === 'session' ? sessionGrants[other.id]?.staged : undefined;
		const effectiveGrant = liveStaged ? [...liveStaged.grant] : [...approval.grant];
		const effectiveTriggerGrants = liveStaged ? liveStaged.triggerGrants : approval.triggerGrants;
		const effectiveApprovedAt = liveStaged?.approvedAt ?? approval.approvedAt;
		const hydratedOther = hydrateInstalled(other, sessionGrants);
		const unsafeTrigger =
			findUnsafeTriggerId(staged.manifest.triggers, staged.build.triggers, effectiveTriggerGrants) ??
			findUnsafeTriggerId(other.manifest.triggers, other.build.triggers, other.triggerGrants) ??
			findUnsafeTriggerId(undefined, undefined, hydratedOther.triggerGrants);
		if (unsafeTrigger !== undefined) {
			continue;
		}
		const candidate: Installed = {
			...other,
			title: staged.title,
			source: staged.source,
			manifest: staged.manifest,
			specHash: staged.specHash,
			build: staged.build,
			verification: staged.verification,
			buildSource: staged.buildSource,
			...(staged.offer ? { offer: staged.offer } : {}),
			surfaceSnapshot: staged.surfaceSnapshot ?? targetSurface,
			grant: effectiveGrant,
			...(effectiveTriggerGrants && Object.keys(effectiveTriggerGrants).length > 0 ? { triggerGrants: effectiveTriggerGrants } : {}),
		};
		if ((await unverified(candidate, targetSurface)) !== undefined || (await unservable(candidate, targetSurface)) !== undefined) {
			continue;
		}
		ready.set(other.id, {
			grant: effectiveGrant,
			...(effectiveTriggerGrants && Object.keys(effectiveTriggerGrants).length > 0 ? { triggerGrants: effectiveTriggerGrants } : {}),
			grantScope: approval.grantScope,
			approvedAt: effectiveApprovedAt,
		});
	}
	return ready;
}

async function applyVerifiedReadySiblings(
	verifiedReadySiblings: Map<string, VerifiedPromotionApproval>,
	sourcePool: Record<string, Installed>,
	nextPool: Record<string, Installed>,
	nextPreviews: Record<string, Preview>,
	nextSessionGrants: Record<string, SessionGrantEntry>,
	existingSite: StoredSiteSurface,
	targetSurface: Surface,
	history: Record<string, Surface>,
	incognito: boolean,
): Promise<{ previewsChanged: boolean; sessionGrantsChanged: boolean }> {
	let previewsChanged = false;
	let sessionGrantsChanged = false;
	for (const [sibId, sibApproval] of verifiedReadySiblings) {
		const sibRaw = Object.hasOwn(sourcePool, sibId) ? sourcePool[sibId] : undefined;
		if (!sibRaw?.staged) {
			continue;
		}
		const sibHydrated = hydrateInstalled(sibRaw, nextSessionGrants);
		const sibCanArchive = (await resolveAppSurfaceFor(sibHydrated, existingSite, history)) !== undefined;
		const { promoted: sibPromoted, nextSessionEntry } = promoteOneStagedInstalled(
			sibRaw,
			targetSurface,
			sibCanArchive,
			sibApproval,
			nextSessionGrants,
			incognito,
		);
		nextPool[sibId] = sibPromoted;
		if (Object.hasOwn(nextPreviews, sibId)) {
			delete nextPreviews[sibId];
			previewsChanged = true;
		}
		if (!incognito) {
			if (nextSessionEntry) {
				nextSessionGrants[sibId] = nextSessionEntry;
				sessionGrantsChanged = true;
			} else if (Object.hasOwn(nextSessionGrants, sibId)) {
				delete nextSessionGrants[sibId];
				sessionGrantsChanged = true;
			}
		}
	}
	return { previewsChanged, sessionGrantsChanged };
}

/** Removes a user-installed or site-offered customization and its preview/session/trigger state. */
async function removeUserCustomization(id: string, incognito?: boolean): Promise<void> {
	const target = await requireInstalled(id, incognito);
	let promotedOrigin: string | undefined;
	let promotedSiteBasePath: string | undefined;
	let promotedSiteEnabled = false;
	await withStateLock(async (tx) => {
		const nowIso = new Date().toISOString();
		if (target.incognito) {
			const latest = await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {});
			const installed = Object.hasOwn(latest, id) ? latest[id] : undefined;
			if (!installed) {
				throw new Error('No such customization.');
			}
			const { [id]: _removed, ...rest } = latest;
			const nextPool: Record<string, Installed> = { ...rest };
			const kv = await tx.readSession<Record<string, Record<string, unknown>>>('incognitoCustomizationState', {});
			const previews = await tx.readSession<Record<string, Preview>>('incognitoPreviews', {});
			const nextPreviews: Record<string, Preview> = { ...previews };
			let previewsChanged = false;
			if (Object.hasOwn(nextPreviews, id)) {
				delete nextPreviews[id];
				previewsChanged = true;
			}
			const sessionPatch: Record<string, unknown> = { incognitoCustomizations: nextPool };
			if (Object.hasOwn(kv, id)) {
				const { [id]: _kvRemoved, ...kvRest } = kv;
				sessionPatch.incognitoCustomizationState = kvRest;
			}
			const guardSnap = await tx.readSession<GuardSnapshot>('incognitoGuardState', {});
			const guardPrefix = `incognito:${id}:`;
			const filteredGuards = Object.fromEntries(Object.entries(guardSnap).filter(([k]) => !matchesGuardKeyPrefix(k, guardPrefix)));
			if (Object.keys(filteredGuards).length !== Object.keys(guardSnap).length) {
				sessionPatch.incognitoGuardState = filteredGuards;
			}
			const origin = appOriginOf(installed);
			if (isAppFrom(installed.from) && origin) {
				const [siteMap, history] = await Promise.all([
					tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {}),
					tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {}),
				]);
				const existingSite = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
				if (existingSite?.pendingUpdate && existingSite.pendingUpdate.surface.hash !== existingSite.surface.hash) {
					const [livePolicy, localSafe] = await Promise.all([readManagedPolicy(), tx.readLocal('safeMode', false)]);
					if (!livePolicy.disableSiteOffers && !livePolicy.safeMode && !localSafe) {
						const pendingSurface = existingSite.pendingUpdate.surface;
						const verifiedReady = await collectVerifiedReadySiblings(nextPool, origin, pendingSurface, {}, true);
						const othersStillOnActive = Object.values(nextPool).some(
							(other) =>
								appOriginOf(other) === origin &&
								other.build.surface.hash === existingSite.surface.hash &&
								!verifiedReady.has(other.id),
						);
						if (verifiedReady.size > 0 && !othersStillOnActive) {
							const sibResult = await applyVerifiedReadySiblings(
								verifiedReady,
								rest,
								nextPool,
								nextPreviews,
								{},
								existingSite,
								pendingSurface,
								history,
								true,
							);
							if (sibResult.previewsChanged) {
								previewsChanged = true;
							}
							const updatedSite = promoteSiteSurfaceEntry(existingSite, pendingSurface, nowIso);
							sessionPatch.incognitoSiteSurfaces = { ...siteMap, [origin]: updatedSite };
							sessionPatch.incognitoSurfaceHistory = mergeSurfaceHistory(
								history,
								[existingSite.surface, pendingSurface],
								referencedSurfaceHashes(nextPool),
							);
							promotedOrigin = origin;
							promotedSiteBasePath = updatedSite.basePath;
							promotedSiteEnabled = updatedSite.enabled;
						}
					}
				}
			}
			if (previewsChanged) {
				sessionPatch.incognitoPreviews = nextPreviews;
			}
			await tx.writeSessionMany(sessionPatch);
			for (const key of Object.keys(guardTracker.exportState((k) => matchesGuardKeyPrefix(k, guardPrefix)))) {
				guardTracker.clearHistory(key);
			}
			return;
		}

		const latest = await tx.readLocal<Record<string, Installed>>('customizations', {});
		const installed = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (!installed) {
			throw new Error('No such customization.');
		}
		if (installed.from !== USER && !isUntrustedFrom(installed.from)) {
			throw new Error('Customizations shipped with the extension cannot be removed; revoke them instead.');
		}
		const { [id]: _removed, ...rest } = latest;
		const nextPool: Record<string, Installed> = { ...rest };
		const localPatch: Record<string, unknown> = { customizations: nextPool };
		const rollbackLocalPatch: Record<string, unknown> = { customizations: latest };
		const sessionPatch: Record<string, unknown> = {};

		const kv = await tx.readLocal<Record<string, Record<string, unknown>>>('customizationState', {});
		if (Object.hasOwn(kv, id)) {
			const { [id]: _kvRemoved, ...kvRest } = kv;
			localPatch.customizationState = kvRest;
			rollbackLocalPatch.customizationState = kv;
		}
		const normalGuardPrefix = `normal:${id}:`;
		const normalGuardSnap = await tx.readLocal<GuardSnapshot>('guardState', {});
		const filteredNormalGuards = Object.fromEntries(Object.entries(normalGuardSnap).filter(([k]) => !matchesGuardKeyPrefix(k, normalGuardPrefix)));
		if (Object.keys(filteredNormalGuards).length !== Object.keys(normalGuardSnap).length) {
			localPatch.guardState = filteredNormalGuards;
			rollbackLocalPatch.guardState = normalGuardSnap;
		}
		const incInstalled = await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {});
		const clearIncGuardPrefix = !Object.hasOwn(incInstalled, id) ? `incognito:${id}:` : undefined;
		if (!Object.hasOwn(incInstalled, id)) {
			const incKv = await tx.readSession<Record<string, Record<string, unknown>>>('incognitoCustomizationState', {});
			if (Object.hasOwn(incKv, id)) {
				const { [id]: _incKvRemoved, ...incKvRest } = incKv;
				sessionPatch.incognitoCustomizationState = incKvRest;
			}
			const incGuardSnap = await tx.readSession<GuardSnapshot>('incognitoGuardState', {});
			const filteredIncGuards = Object.fromEntries(Object.entries(incGuardSnap).filter(([k]) => !matchesGuardKeyPrefix(k, clearIncGuardPrefix!)));
			if (Object.keys(filteredIncGuards).length !== Object.keys(incGuardSnap).length) {
				sessionPatch.incognitoGuardState = filteredIncGuards;
			}
		}
		const sessionGrants = await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const nextSessionGrants: Record<string, SessionGrantEntry> = { ...sessionGrants };
		let sessionGrantsChanged = false;
		if (Object.hasOwn(nextSessionGrants, id)) {
			delete nextSessionGrants[id];
			sessionGrantsChanged = true;
		}
		const previews = await tx.readLocal<Record<string, Preview>>('previews', {});
		const nextPreviews: Record<string, Preview> = { ...previews };
		let previewsChanged = false;
		if (Object.hasOwn(nextPreviews, id)) {
			delete nextPreviews[id];
			previewsChanged = true;
		}
		const states = await tx.readLocal<Record<string, TriggerState>>('triggers', {});
		const filteredTriggers = Object.fromEntries(Object.entries(states).filter(([key]) => !key.startsWith(`${id}/`)));
		if (Object.keys(filteredTriggers).length !== Object.keys(states).length) {
			localPatch.triggers = filteredTriggers;
			rollbackLocalPatch.triggers = states;
		}

		const origin = appOriginOf(installed);
		if (isAppFrom(installed.from) && origin) {
			const [siteMap, history] = await Promise.all([
				tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {}),
				tx.readLocal<Record<string, Surface>>('surfaceHistory', {}),
			]);
			const existingSite = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
			if (existingSite?.pendingUpdate && existingSite.pendingUpdate.surface.hash !== existingSite.surface.hash) {
				const [livePolicy, localSafe] = await Promise.all([readManagedPolicy(), tx.readLocal('safeMode', false)]);
				if (!livePolicy.disableSiteOffers && !livePolicy.safeMode && !localSafe) {
					const pendingSurface = existingSite.pendingUpdate.surface;
					const verifiedReady = await collectVerifiedReadySiblings(nextPool, origin, pendingSurface, nextSessionGrants, false);
					const othersStillOnActive = Object.values(nextPool).some(
						(other) =>
							appOriginOf(other) === origin &&
							other.build.surface.hash === existingSite.surface.hash &&
							!verifiedReady.has(other.id),
					);
					if (verifiedReady.size > 0 && !othersStillOnActive) {
						const sibResult = await applyVerifiedReadySiblings(
							verifiedReady,
							rest,
							nextPool,
							nextPreviews,
							nextSessionGrants,
							existingSite,
							pendingSurface,
							history,
							false,
						);
						if (sibResult.previewsChanged) {
							previewsChanged = true;
						}
						if (sibResult.sessionGrantsChanged) {
							sessionGrantsChanged = true;
						}
						const updatedSite = promoteSiteSurfaceEntry(existingSite, pendingSurface, nowIso);
						localPatch.siteSurfaces = { ...siteMap, [origin]: updatedSite };
						rollbackLocalPatch.siteSurfaces = siteMap;
						localPatch.surfaceHistory = mergeSurfaceHistory(
							history,
							[existingSite.surface, pendingSurface],
							referencedSurfaceHashes(nextPool),
						);
						rollbackLocalPatch.surfaceHistory = history;
						promotedOrigin = origin;
						promotedSiteBasePath = updatedSite.basePath;
						promotedSiteEnabled = updatedSite.enabled;
					}
				}
			}
		}

		if (previewsChanged) {
			localPatch.previews = nextPreviews;
			rollbackLocalPatch.previews = previews;
		}
		if (sessionGrantsChanged) {
			sessionPatch.sessionGrants = nextSessionGrants;
		}

		await tx.writeLocalMany(localPatch);
		if (Object.keys(sessionPatch).length > 0) {
			try {
				await tx.writeSessionMany(sessionPatch);
			} catch (sessionError) {
				try {
					await tx.writeLocalMany(rollbackLocalPatch);
				} catch {
					// Preserve original session write error.
				}
				throw sessionError;
			}
		}
		for (const key of Object.keys(guardTracker.exportState((k) => matchesGuardKeyPrefix(k, normalGuardPrefix)))) {
			guardTracker.clearHistory(key);
		}
		if (clearIncGuardPrefix) {
			for (const key of Object.keys(guardTracker.exportState((k) => matchesGuardKeyPrefix(k, clearIncGuardPrefix)))) {
				guardTracker.clearHistory(key);
			}
		}
	});
	const appOrigin = appOriginOf(target.installed);
	const siteOrigin = siteOriginOf(target.installed);
	const removedBridgeNs = bridgeNamespaceOf(target.installed);
	if (promotedOrigin) {
		await syncDynamicContentScripts();
		await notifyOriginTabsMountsChanged(promotedOrigin);
		if (promotedSiteEnabled && (await hasOriginPermission(promotedOrigin))) {
			await injectAndNotifyOriginTabs(promotedOrigin, promotedSiteBasePath, target.incognito);
		}
	} else if (appOrigin) {
		void notifyOriginTabsMountsChanged(appOrigin).catch(() => {});
	}
	if (removedBridgeNs && siteOrigin) {
		await syncDynamicContentScripts();
		await notifyOriginTabsBridgeRevoked(siteOrigin, removedBridgeNs, target.incognito);
		await maybeRevokeUnusedOriginPermission(siteOrigin);
	}
}

type OptionsHandlers = {
	[K in OptionsMessage['type']]: (message: Extract<OptionsMessage, { type: K }>, now: number, senderIncognito?: boolean) => Promise<OptionsReplies[K]>;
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
	const origin = untrustedOriginOf(installed);
	const isUntrusted = Boolean(origin) || isUntrustedFrom(installed.from);
	if (action === 'approve' && isUntrusted && (await readManagedPolicy()).disableSiteOffers) {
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
			const nextRevoked: Installed = {
				...rest,
				grant: null,
				...(rest.staged ? { staged: stripStagedReadyToPromote(rest.staged) } : {}),
			};
			const revokedSiteOrigin = siteOriginOf(current);
			const revokedBridgeNs = bridgeNamespaceOf(current);
			const revokePredicate =
				revokedSiteOrigin && revokedBridgeNs ? matchesBridgeSession(revokedSiteOrigin, revokedBridgeNs, incognito) : undefined;
			if (revokePredicate) {
				removeEnvSessionsInMemory(revokePredicate);
			}
			await writePool({ ...latest, [id]: nextRevoked });
			if (!incognito) {
				const sessionGrants = await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
				if (Object.hasOwn(sessionGrants, id)) {
					await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'all'));
				}
			}
			if (revokePredicate) {
				await deleteEnvSessionsInLock(tx, revokePredicate);
			}
			await clearPreviewInLock(tx, id, incognito);
			return;
		}

		const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const currentIsSite = isUntrustedFrom(current.from) || current.origin !== undefined || isUntrustedFrom(id);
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
		if (isAppFrom(current.from)) {
			const currentOrigin = appOriginOf(current);
			if (!currentOrigin) {
				throw new Error('Cannot approve customization: invalid app origin.');
			}
			const siteMap = incognito
				? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
				: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
			const history = incognito
				? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
				: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
			const existingSite = Object.hasOwn(siteMap, currentOrigin) ? siteMap[currentOrigin] : undefined;
			const resolvedSurface = existingSite ? await resolveAppSurfaceFor(current, existingSite, history) : undefined;
			if (!existingSite || !resolvedSurface) {
				throw new Error('Cannot approve customization: the site surface is no longer enabled or does not match this customization.');
			}
			const whyUnverified = await unverified(current, resolvedSurface);
			if (whyUnverified) {
				throw new Error(`Cannot approve customization: ${whyUnverified}`);
			}
		} else if (current.build.mount.slot === 'page-bridge') {
			const bridgeOrigin = siteOriginOf(current);
			const bridgeNs = bridgeNamespaceOf(current);
			if (!bridgeOrigin || !bridgeNs) {
				throw new Error('Cannot approve page-bridge customization: invalid origin or namespace.');
			}
			const chromeSurf = await browserSurface();
			const whyUnverified = chromeSurf ? await unverified(current, chromeSurf) : 'The browser surface is unavailable.';
			if (whyUnverified) {
				throw new Error(`Cannot approve customization: ${whyUnverified}`);
			}
			assertNoBridgeNamespaceCollision(latest, sessionGrants, incognito, id, bridgeOrigin, bridgeNs);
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
	const appOrigin = appOriginOf(installed);
	const siteOrigin = siteOriginOf(installed);
	const bridgeNs = bridgeNamespaceOf(installed);
	if (appOrigin) {
		if (action === 'approve') {
			const siteMap = incognito ? await incognitoSiteSurfaces() : await localSiteSurfaces();
			const entry = Object.hasOwn(siteMap, appOrigin) ? siteMap[appOrigin] : undefined;
			if (entry?.enabled) {
				await syncDynamicContentScripts();
				await injectAndNotifyOriginTabs(appOrigin, entry.basePath, incognito);
			}
		} else {
			void notifyOriginTabsMountsChanged(appOrigin).catch(() => {});
		}
	}
	if (bridgeNs && siteOrigin) {
		await syncDynamicContentScripts();
		if (action === 'approve') {
			if (await hasOriginPermission(siteOrigin)) {
				await injectBridgeIntoOriginTabs(siteOrigin, incognito);
			}
		} else {
			await notifyOriginTabsBridgeRevoked(siteOrigin, bridgeNs, incognito);
		}
	}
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
	let surface: Surface | undefined;
	if (intent.host === HOST) {
		const siteMap = intent.incognito ? await incognitoSiteSurfaces() : await localSiteSurfaces();
		const entry = Object.hasOwn(siteMap, intent.origin) ? siteMap[intent.origin] : undefined;
		surface = entry?.surface;
		if (surface && intent.surfaceHash && surface.hash !== intent.surfaceHash) {
			surface = undefined;
		}
	} else {
		surface = await browserSurface();
	}
	if (!surface) {
		throw new OfferError('offer-invalid-spec', 'The target surface is no longer available.');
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
	const origin = untrustedOriginOf(installed);
	if (!origin) {
		throw new Error('Only site-offered customizations can be rebuilt from their offered spec.');
	}
	const surface = await targetSurfaceFor(installed);
	if (!surface || (isAppFrom(installed.from) && !(await surfaceOf(installed)))) {
		throw new OfferError('offer-invalid-spec', 'The target surface for this customization is no longer available.');
	}
	const allowMigrations = surface.host === HOST;
	const { spec, specHash } = await validateSiteSpec(installed.source, surface, { allowMigrations });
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
		const verified = await verifySubmittedSiteBundle(bundle, installed.source, installed.specHash, surface, installed.manifest.id, {
			allowMigrations,
		});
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
		if (isAppFrom(rawCurrent.from)) {
			const siteMap = incognito
				? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
				: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
			const history = incognito
				? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
				: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
			const existingSite = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
			if (
				!existingSite ||
				(existingSite.surface.hash !== surface.hash && existingSite.pendingUpdate?.surface.hash !== surface.hash) ||
				!(await resolveAppSurfaceFor(rawCurrent, existingSite, history))
			) {
				throw new OfferError('offer-invalid-spec', 'The target surface for this customization is no longer available.');
			}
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
			if (!incognito && Object.hasOwn(sessionGrants, installed.id) && sessionGrants[installed.id]?.staged) {
				await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, installed.id, 'staged'));
			}
		} else {
			status = 'updated';
			const { staged: _dropped, grantScope: _droppedScope, ...rest } = rawCurrent;
			await writePool({
				...latest,
				[installed.id]: {
					...rest,
					...(incognito ? { grantScope: 'session' as const } : {}),
					grant: null,
					manifest: spec.manifest,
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
	const origin = untrustedOriginOf(installed);
	const isUntrusted = Boolean(origin) || isUntrustedFrom(installed.from);
	if (isUntrusted && (await readManagedPolicy()).disableSiteOffers) {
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
	let surface: Surface | undefined;
	if (isAppFrom(installed.from)) {
		if (origin) {
			const [siteMap, history] = await Promise.all([
				incognito ? incognitoSiteSurfaces() : localSiteSurfaces(),
				incognito ? incognitoSurfaceHistory() : localSurfaceHistory(),
			]);
			const storedSite = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
			if (storedSite) {
				surface = await resolveAppSurfaceFor(candidate, storedSite, history);
				if (
					!surface &&
					storedSite.pendingUpdate?.surface.hash === candidate.build.surface.hash &&
					installed.staged.surfaceSnapshot?.hash === candidate.build.surface.hash
				) {
					// Validate the staged surface snapshot against Contract 3 ONLY when it matches
					// an active pendingUpdate on `storedSite` (e.g. widening /issues/v1 -> /issues or root).
					const revalidated = await validateSiteSurface(installed.staged.surfaceSnapshot, origin);
					if (revalidated.hash === candidate.build.surface.hash) {
						surface = revalidated.surface;
					}
				}
			}
		}
	} else {
		surface = await surfaceOf(candidate);
	}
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
	let promotedSiteBasePath: string | undefined;
	let promotedSiteEnabled = false;
	let deferredForSiblings = false;

	await withStateLock(async (tx) => {
		const latest = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const currentPreviews = incognito
			? await tx.readSession<Record<string, Preview>>('incognitoPreviews', {})
			: await tx.readLocal<Record<string, Preview>>('previews', {});

		const rawCurrent = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (!rawCurrent?.staged || rawCurrent.staged.specHash !== specHash || rawCurrent.staged.verification.build !== buildHash) {
			throw new Error('The staged update changed while the page was open. Reload and review it before approving.');
		}
		const currentIsSite = isUntrustedFrom(rawCurrent.from) || rawCurrent.origin !== undefined || isUntrustedFrom(id);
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
		let siteMap: Record<string, StoredSiteSurface> | undefined;
		let history: Record<string, Surface> | undefined;
		let existingSite: StoredSiteSurface | undefined;
		let canArchiveRawCurrent = true;
		if (isAppFrom(rawCurrent.from)) {
			if (!origin) {
				throw new Error('Cannot approve update: invalid app origin.');
			}
			siteMap = incognito
				? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
				: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
			history = incognito
				? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
				: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
			existingSite = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
			if (!existingSite) {
				throw new Error('Cannot approve update: the site surface is no longer enabled.');
			}
			canArchiveRawCurrent = (await resolveAppSurfaceFor(hydrated, existingSite, history)) !== undefined;
		}

		const newGrant = [...staged.manifest.permissions];
		const newTriggerGrants = Object.fromEntries(Object.entries(staged.manifest.triggers ?? {}).map(([tid, trigger]) => [tid, [...trigger.permissions]]));
		const approval: VerifiedPromotionApproval = {
			grant: newGrant,
			...(Object.keys(newTriggerGrants).length > 0 ? { triggerGrants: newTriggerGrants } : {}),
			grantScope: newGrantScope,
			approvedAt,
		};
		const { promoted, nextSessionEntry } = promoteOneStagedInstalled(
			rawCurrent,
			surface,
			canArchiveRawCurrent,
			approval,
			sessionGrants,
			incognito,
		);
		const promotedBridgeNs = bridgeNamespaceOf(promoted);
		const promotedSiteOrigin = siteOriginOf(promoted);
		if (promotedBridgeNs && promotedSiteOrigin) {
			assertNoBridgeNamespaceCollision(latest, sessionGrants, incognito, id, promotedSiteOrigin, promotedBridgeNs);
		}

		const nextPool: Record<string, Installed> = { ...latest, [id]: promoted };
		const nextPreviews: Record<string, Preview> = { ...currentPreviews };
		let previewsChanged = false;
		if (Object.hasOwn(nextPreviews, id)) {
			delete nextPreviews[id];
			previewsChanged = true;
		}
		const nextSessionGrants: Record<string, SessionGrantEntry> = { ...sessionGrants };
		let sessionGrantsChanged = false;
		if (!incognito) {
			if (nextSessionEntry) {
				nextSessionGrants[id] = nextSessionEntry;
				sessionGrantsChanged = true;
			} else if (Object.hasOwn(nextSessionGrants, id)) {
				delete nextSessionGrants[id];
				sessionGrantsChanged = true;
			}
		}

		// Prepare a single atomic storage-area patch (customizations + siteSurfaces + surfaceHistory + previews).
		const areaPatch: Record<string, unknown> = {};
		const rollbackLocalPatch: Record<string, unknown> = {
			customizations: latest,
		};

		// Coordinate shared-surface promotion across all customizations on `origin` and commit atomically (ADR 0024).
		if (isAppFrom(rawCurrent.from) && origin && siteMap && history && existingSite) {
			const resolvedInLock = await resolveAppSurfaceFor(promoted, existingSite, history);
			const matchesPending = existingSite.pendingUpdate?.surface.hash === surface.hash;
			if (!resolvedInLock && !matchesPending) {
				throw new Error('Cannot approve update: the site surface changed while the page was open. Reload and review it before approving.');
			}
			const requiresSurfacePromotion = existingSite.surface.hash !== surface.hash && !resolvedInLock && matchesPending;
			const verifiedReadySiblings =
				existingSite.surface.hash !== surface.hash
					? await collectVerifiedReadySiblings(latest, origin, surface, sessionGrants, incognito, id)
					: new Map<string, VerifiedPromotionApproval>();
			const othersStillOnActiveSurface = Object.values(latest).some(
				(other) =>
					other.id !== id &&
					appOriginOf(other) === origin &&
					other.build.surface.hash === existingSite.surface.hash &&
					!verifiedReadySiblings.has(other.id),
			);

			if (requiresSurfacePromotion && othersStillOnActiveSurface) {
				// Keep the narrower build active and mounted while siblings still pin the active surface;
				// record this approval on `staged.readyToPromote` so all ready builds promote atomically together.
				deferredForSiblings = true;
				const readyToPromote: StagedPromotionApproval = {
					surfaceHash: surface.hash ?? '',
					specHash: staged.specHash,
					buildHash: staged.verification.build ?? '',
					grant: !incognito && newGrantScope === 'session' ? [] : newGrant,
					...(Object.keys(newTriggerGrants).length > 0 && (incognito || newGrantScope !== 'session') ? { triggerGrants: newTriggerGrants } : {}),
					grantScope: newGrantScope,
					approvedAt,
				};
				const deferredPool: Record<string, Installed> = {
					...latest,
					[id]: {
						...rawCurrent,
						staged: { ...staged, readyToPromote },
					},
				};
				areaPatch[incognito ? 'incognitoCustomizations' : 'customizations'] = deferredPool;
				if (!incognito) {
					const stagedSessionGrants: Record<string, SessionGrantEntry> = { ...sessionGrants };
					let stagedSessionChanged = false;
					if (newGrantScope === 'session') {
						stagedSessionGrants[id] = {
							...(Object.hasOwn(sessionGrants, id) ? sessionGrants[id] : {}),
							staged: {
								grant: newGrant,
								...(Object.keys(newTriggerGrants).length > 0 ? { triggerGrants: newTriggerGrants } : {}),
								approvedAt,
								specHash: staged.specHash,
								buildHash: staged.verification.build ?? '',
							},
						};
						stagedSessionChanged = true;
					} else if (Object.hasOwn(sessionGrants, id) && sessionGrants[id]?.staged) {
						const cleaned = withoutSessionGrant(sessionGrants, id, 'staged');
						for (const key of Object.keys(stagedSessionGrants)) {
							delete stagedSessionGrants[key];
						}
						Object.assign(stagedSessionGrants, cleaned);
						stagedSessionChanged = true;
					}
					await tx.writeLocalMany(areaPatch);
					if (stagedSessionChanged) {
						try {
							await tx.writeSession('sessionGrants', stagedSessionGrants);
						} catch (sessionError) {
							await tx.writeLocalMany(rollbackLocalPatch).catch(() => {});
							throw sessionError;
						}
					}
				} else {
					await tx.writeSessionMany(areaPatch);
				}
				return;
			}

			promotedSiteBasePath = existingSite.basePath;
			promotedSiteEnabled = existingSite.enabled;
			if (
				existingSite.surface.hash !== surface.hash &&
				(matchesPending || rawCurrent.build.surface.hash === existingSite.surface.hash) &&
				!othersStillOnActiveSurface
			) {
				if (verifiedReadySiblings.size > 0) {
					const sibResult = await applyVerifiedReadySiblings(
						verifiedReadySiblings,
						latest,
						nextPool,
						nextPreviews,
						nextSessionGrants,
						existingSite,
						surface,
						history,
						incognito,
					);
					if (sibResult.previewsChanged) {
						previewsChanged = true;
					}
					if (sibResult.sessionGrantsChanged) {
						sessionGrantsChanged = true;
					}
				}
				const updatedSite = promoteSiteSurfaceEntry(existingSite, surface, approvedAt);
				areaPatch[incognito ? 'incognitoSiteSurfaces' : 'siteSurfaces'] = { ...siteMap, [origin]: updatedSite };
				rollbackLocalPatch.siteSurfaces = siteMap;
				promotedSiteBasePath = updatedSite.basePath;
			}
			const surfacesToRecord = [existingSite.surface, surface];
			areaPatch[incognito ? 'incognitoSurfaceHistory' : 'surfaceHistory'] = mergeSurfaceHistory(
				history,
				surfacesToRecord,
				referencedSurfaceHashes(nextPool),
			);
			rollbackLocalPatch.surfaceHistory = history;
		}

		areaPatch[incognito ? 'incognitoCustomizations' : 'customizations'] = nextPool;
		if (previewsChanged) {
			areaPatch[incognito ? 'incognitoPreviews' : 'previews'] = nextPreviews;
			rollbackLocalPatch.previews = currentPreviews;
		}

		if (incognito) {
			await tx.writeSessionMany(areaPatch);
		} else {
			await tx.writeLocalMany(areaPatch);
			if (sessionGrantsChanged) {
				try {
					await tx.writeSession('sessionGrants', nextSessionGrants);
				} catch (sessionError) {
					// Best-effort restore of local storage if the paired sessionGrants write failed.
					await tx.writeLocalMany(rollbackLocalPatch).catch(() => {});
					throw sessionError;
				}
			}
		}
	});
	if (isAppFrom(installed.from) && origin && !deferredForSiblings) {
		await syncDynamicContentScripts();
		await notifyOriginTabsMountsChanged(origin);
		if (promotedSiteEnabled && (await hasOriginPermission(origin))) {
			await injectAndNotifyOriginTabs(origin, promotedSiteBasePath, incognito);
		}
	} else if (origin && (installed.build.mount.slot === 'page-bridge' || installed.staged?.build.mount.slot === 'page-bridge')) {
		const prevBridgeNs = bridgeNamespaceOf(installed);
		const nextBridgeNs = installed.staged ? bridgeNamespaceOf({ build: installed.staged.build }) : undefined;
		await syncDynamicContentScripts();
		if (prevBridgeNs && prevBridgeNs !== nextBridgeNs) {
			await notifyOriginTabsBridgeRevoked(origin, prevBridgeNs, incognito);
		}
		if (nextBridgeNs && (await hasOriginPermission(origin))) {
			await injectBridgeIntoOriginTabs(origin, incognito);
		} else if (prevBridgeNs && !nextBridgeNs) {
			await maybeRevokeUnusedOriginPermission(origin);
		}
	}
	return null;
}

async function discardStaged(message: Extract<OptionsMessage, { type: 'discard-staged' }>): Promise<null> {
	const rawId = message.id;
	const rawIncognito = message.incognito;
	const { installed, incognito } = await requireInstalled(rawId, rawIncognito);
	const id = installed.id;
	await withStateLock(async (tx) => {
		if (incognito) {
			const latest = await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {});
			const current = Object.hasOwn(latest, id) ? latest[id] : undefined;
			if (!current || !current.staged) {
				return;
			}
			const { staged: _removed, ...rest } = current;
			await tx.writeSession('incognitoCustomizations', { ...latest, [id]: rest });
			return;
		}
		const latest = await tx.readLocal<Record<string, Installed>>('customizations', {});
		const current = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (!current || !current.staged) {
			return;
		}
		const sessionGrants = await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const { staged: _removed, ...rest } = current;
		await tx.writeLocal('customizations', { ...latest, [id]: rest });
		if (Object.hasOwn(sessionGrants, id) && sessionGrants[id]?.staged) {
			try {
				await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'staged'));
			} catch (sessionError) {
				await tx.writeLocal('customizations', latest).catch(() => {});
				throw sessionError;
			}
		}
	});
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
		...(base.staged ? { staged: stripStagedReadyToPromote(base.staged) } : {}),
		grantScope: effectiveGrantScope,
	};
}

async function rollbackInstalled(message: Extract<OptionsMessage, { type: 'rollback' }>): Promise<null> {
	const rawId = message.id;
	const rawIncognito = message.incognito;
	const { installed, incognito } = await requireInstalled(rawId, rawIncognito);
	const id = installed.id;
	const origin = untrustedOriginOf(installed);
	if ((origin || isUntrustedFrom(installed.from)) && (await readManagedPolicy()).disableSiteOffers) {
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
	let surface: Surface | undefined;
	if (isAppFrom(installed.from)) {
		if (origin) {
			const [siteMap, history, pool] = await Promise.all([
				incognito ? incognitoSiteSurfaces() : localSiteSurfaces(),
				incognito ? incognitoSurfaceHistory() : localSurfaceHistory(),
				incognito ? incognitoStored() : localStored(),
			]);
			const storedSite = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
			if (storedSite) {
				surface = await resolveAppSurfaceFor(candidateRestored, storedSite, history);
				const prevTargetHash = prev.build.surface.hash;
				const prevSnapshot =
					prev.surfaceSnapshot?.hash === prevTargetHash
						? prev.surfaceSnapshot
						: prevTargetHash && isSafeRecordKey(prevTargetHash) && Object.hasOwn(history, prevTargetHash)
							? history[prevTargetHash]
							: undefined;
				if (!surface && prevSnapshot && prevSnapshot.hash === prevTargetHash && installed.build.surface.hash === storedSite.surface.hash) {
					const othersStillOnActiveSurface = Object.values(pool).some(
						(other) => other.id !== id && appOriginOf(other) === origin && other.build.surface.hash === storedSite.surface.hash,
					);
					if (othersStillOnActiveSurface) {
						throw new Error(
							'Cannot roll back: the previous version targets a broader app path while other customizations still use the current narrower surface. Remove or stay aligned with the other customizations first.',
						);
					}
					const revalidated = await validateSiteSurface(prevSnapshot, origin);
					if (revalidated.hash === prevTargetHash) {
						surface = revalidated.surface;
					}
				}
			}
		}
	} else {
		surface = await surfaceOf(candidateRestored);
	}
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

	let restoredSiteBasePath: string | undefined;
	let restoredSiteEnabled = false;
	await withStateLock(async (tx) => {
		const latest = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const currentPreviews = incognito
			? await tx.readSession<Record<string, Preview>>('incognitoPreviews', {})
			: await tx.readLocal<Record<string, Preview>>('previews', {});

		const current = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (
			!current?.previous ||
			current.previous.specHash !== prev.specHash ||
			(current.previous.verification.build ?? '') !== (prev.verification.build ?? '')
		) {
			throw new Error('There is no previous version to roll back to.');
		}
		const currentIsSite = isUntrustedFrom(current.from) || current.origin !== undefined || isUntrustedFrom(id);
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
		const restoredBridgeNs = bridgeNamespaceOf(restored);
		const restoredSiteOrigin = siteOriginOf(restored);
		if (restoredBridgeNs && restoredSiteOrigin) {
			assertNoBridgeNamespaceCollision(latest, sessionGrants, incognito, id, restoredSiteOrigin, restoredBridgeNs);
		}
		const storedRestored = incognito ? restored : stripSessionGrantForDisk(restored);
		const nextPool: Record<string, Installed> = { ...latest, [id]: storedRestored };

		// Commit customization, site surface, surface history, and preview cleanup in ONE storage-area write.
		const areaPatch: Record<string, unknown> = {
			[incognito ? 'incognitoCustomizations' : 'customizations']: nextPool,
		};
		const rollbackLocalPatch: Record<string, unknown> = {
			customizations: latest,
		};
		if (Object.hasOwn(currentPreviews, id)) {
			const { [id]: _removedPreview, ...restPreviews } = currentPreviews;
			areaPatch[incognito ? 'incognitoPreviews' : 'previews'] = restPreviews;
			rollbackLocalPatch.previews = currentPreviews;
		}

		if (isAppFrom(current.from) && origin) {
			const siteMap = incognito
				? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
				: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
			const history = incognito
				? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
				: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
			const existingSite = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
			if (!existingSite) {
				throw new Error('Cannot roll back: the site surface is no longer enabled.');
			}
			const resolvedInLock = await resolveAppSurfaceFor(restored, existingSite, history);
			const othersStillOnActiveSurface = Object.values(nextPool).some(
				(other) => other.id !== id && appOriginOf(other) === origin && other.build.surface.hash === existingSite.surface.hash,
			);
			const canRestoreOutsideBasePath =
				current.build.surface.hash === existingSite.surface.hash && !othersStillOnActiveSurface;
			if (!resolvedInLock && !canRestoreOutsideBasePath) {
				if (current.build.surface.hash === existingSite.surface.hash && othersStillOnActiveSurface) {
					throw new Error(
						'Cannot roll back: the previous version targets a broader app path while other customizations still use the current narrower surface. Remove or stay aligned with the other customizations first.',
					);
				}
				throw new Error('Cannot roll back: the site surface changed while the page was open. Reload and try again.');
			}
			const surfacesToRecord = [existingSite.surface, surface];
			areaPatch[incognito ? 'incognitoSurfaceHistory' : 'surfaceHistory'] = mergeSurfaceHistory(
				history,
				surfacesToRecord,
				referencedSurfaceHashes(nextPool),
			);
			rollbackLocalPatch.surfaceHistory = history;

			restoredSiteBasePath = existingSite.basePath;
			restoredSiteEnabled = existingSite.enabled;
			if (
				existingSite.surface.hash !== surface.hash &&
				current.build.surface.hash === existingSite.surface.hash &&
				!othersStillOnActiveSurface
			) {
				const restoredSite = promoteSiteSurfaceEntry(existingSite, surface, new Date().toISOString());
				areaPatch[incognito ? 'incognitoSiteSurfaces' : 'siteSurfaces'] = { ...siteMap, [origin]: restoredSite };
				rollbackLocalPatch.siteSurfaces = siteMap;
				restoredSiteBasePath = restoredSite.basePath;
			}
		}

		if (incognito) {
			await tx.writeSessionMany(areaPatch);
		} else {
			await tx.writeLocalMany(areaPatch);
			try {
				if (liveSessionPrev) {
					await tx.writeSession('sessionGrants', { ...sessionGrants, [id]: { active: liveSessionPrev } });
				} else if (Object.hasOwn(sessionGrants, id)) {
					await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, id, 'all'));
				}
			} catch (sessionError) {
				await tx.writeLocalMany(rollbackLocalPatch).catch(() => {});
				throw sessionError;
			}
		}
	});
	if (isAppFrom(installed.from) && origin) {
		await syncDynamicContentScripts();
		await notifyOriginTabsMountsChanged(origin);
		if (restoredSiteEnabled && (await hasOriginPermission(origin))) {
			await injectAndNotifyOriginTabs(origin, restoredSiteBasePath, incognito);
		}
	} else if (origin && (installed.build.mount.slot === 'page-bridge' || prev.build.mount.slot === 'page-bridge')) {
		const currentBridgeNs = bridgeNamespaceOf(installed);
		const restoredBridgeNs = bridgeNamespaceOf({ build: prev.build });
		await syncDynamicContentScripts();
		if (currentBridgeNs && currentBridgeNs !== restoredBridgeNs) {
			await notifyOriginTabsBridgeRevoked(origin, currentBridgeNs, incognito);
		}
		if (restoredBridgeNs && (await hasOriginPermission(origin))) {
			await injectBridgeIntoOriginTabs(origin, incognito);
		}
	}
	return null;
}

/** Extracts `<link rel="graft-surface">` tags from a fetched same-origin HTML page (strictly credential-free, SRI-checked). */
function parseSurfaceLinksFromHtml(html: string): RawOfferLink[] {
	const out: RawOfferLink[] = [];
	const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
	const slice = headMatch ? headMatch[1]! : html.slice(0, 64 * 1024);
	const linkRe = /<link\b([^>]{1,4096})>/gi;
	let match: RegExpExecArray | null;
	while ((match = linkRe.exec(slice)) !== null && out.length < 10) {
		const attrs = match[1]!;
		const readAttr = (name: string): string | null => {
			const m = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i').exec(attrs);
			return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
		};
		const rel = readAttr('rel') ?? '';
		const tokens = rel.toLowerCase().split(/[\t\n\f\r ]+/);
		if (!tokens.includes('graft-surface')) {
			continue;
		}
		out.push({
			kind: 'surface',
			href: readAttr('href'),
			integrity: readAttr('integrity'),
			title: readAttr('title'),
		});
	}
	return out;
}

/** Discovers and validates an updated `<link rel="graft-surface">` for an origin via open tabs or permitted credential-free fetch. */
async function discoverUpdatedSiteSurface(
	entry: StoredSiteSurface,
	incognito: boolean,
): Promise<{ validated: Awaited<ReturnType<typeof validateSiteSurface>>; url: string; integrity: string } | 'up-to-date' | 'needs-visit'> {
	const origin = entry.origin;
	let sawMatchingOpenTab = false;
	if (typeof browser.tabs?.query === 'function') {
		const allTabs = await browser.tabs.query({});
		const matchingTabs = allTabs
			.filter(
				(t) =>
					typeof t.id === 'number' &&
					typeof t.url === 'string' &&
					(entry.basePath ? exactOriginMatches(origin, t.url, entry.basePath) : parseWebOrigin(t.url) === origin) &&
					Boolean(t.incognito) === incognito,
			)
			.sort((a, b) => {
				const aExact = stripFragment(a.url!) === entry.pageUrl ? 1 : 0;
				const bExact = stripFragment(b.url!) === entry.pageUrl ? 1 : 0;
				return aExact !== bExact ? bExact - aExact : ((b as { lastAccessed?: number }).lastAccessed ?? 0) - ((a as { lastAccessed?: number }).lastAccessed ?? 0);
			});

		for (const tab of matchingTabs) {
			const readResult = await readOfferLinks(tab.id!, origin);
			if (readResult.status !== 'ok') {
				continue;
			}
			if (entry.basePath && !exactOriginMatches(origin, readResult.href, entry.basePath)) {
				continue;
			}
			const normalized = normalizeOfferLinks(readResult.links, readResult.href).filter(
				(o) => o.kind === 'surface' && !o.error && (!entry.basePath || exactOriginMatches(origin, o.url, entry.basePath)),
			);
			const link = normalized.find((o) => o.url === entry.url) ?? normalized[0];
			if (!link) {
				continue;
			}
			if (link.url !== entry.url || link.integrity !== entry.integrity) {
				let bytes: Uint8Array;
				try {
					bytes = await loadOfferBytes(tab.id!, link.url, origin, readResult.href, MAX_SURFACE_BYTES, readResult.documentId);
					await verifyIntegrity(bytes, link.integrity);
				} catch (error) {
					throw mapOfferErrorToSurfaceError(error);
				}
				const pageUrl = stripFragment(readResult.href);
				const validated = await validateSiteSurface(bytes, origin, { ...(pageUrl ? { pageUrl } : {}), surfaceUrl: link.url });
				return validated.hash === entry.surface.hash ? 'up-to-date' : { validated, url: link.url, integrity: link.integrity };
			}
			sawMatchingOpenTab = true;
		}
	}

	// If host permission is held, also re-check the declaring page HTML (strictly credential-free & SRI-verified)
	// so server-side v1 -> v2 updates are discovered even before the user reloads an already-open tab.
	if (await hasOriginPermission(origin)) {
		const pageUrl = entry.pageUrl ?? `${origin}${entry.basePath ?? '/'}`;
		if (!entry.basePath || exactOriginMatches(origin, pageUrl, entry.basePath)) {
			try {
				const pageBytes = await fetchOfferBytes(pageUrl, MAX_SURFACE_BYTES, (input, init) => fetch(input, init));
				const html = decodeOfferText(pageBytes);
				const normalized = normalizeOfferLinks(parseSurfaceLinksFromHtml(html), pageUrl).filter(
					(o) => o.kind === 'surface' && !o.error && (!entry.basePath || exactOriginMatches(origin, o.url, entry.basePath)),
				);
				const link = normalized.find((o) => o.url === entry.url) ?? normalized[0];
				if (link) {
					if (link.url === entry.url && link.integrity === entry.integrity) {
						return 'up-to-date';
					}
					let bytes: Uint8Array;
					try {
						bytes = await fetchOfferBytes(link.url, MAX_SURFACE_BYTES, (input, init) => fetch(input, init));
						await verifyIntegrity(bytes, link.integrity);
					} catch (error) {
						throw mapOfferErrorToSurfaceError(error);
					}
					const validated = await validateSiteSurface(bytes, origin, { pageUrl, surfaceUrl: link.url });
					return validated.hash === entry.surface.hash ? 'up-to-date' : { validated, url: link.url, integrity: link.integrity };
				}
			} catch (error) {
				if (error instanceof SiteSurfaceError) {
					throw error;
				}
			}
		}
	}

	return sawMatchingOpenTab ? 'up-to-date' : 'needs-visit';
}

/** Stages a zero-network v1 -> v2 migration of an `app:` customization onto `newSurface` using `ContractSandbox`. */
async function stageAppSurfaceMigration(
	installed: Installed,
	fromSurface: Surface,
	newSurface: Surface,
	incognito: boolean,
): Promise<{ staged: boolean; outcome: UpgradeCustomizationReply['outcome'] }> {
	const migrated = validateBrowserSpecForSurface(installed.source, newSurface);
	if (!migrated.ok && migrated.invalidMigrations) {
		return { staged: false, outcome: 'failed' };
	}
	let spec: Spec | undefined = migrated.ok ? migrated.targetSpec : undefined;
	if (!spec) {
		const fallback = validateSpec(installed.source, { surface: fromSurface });
		if (fallback.ok && fallback.spec) {
			spec = fallback.spec;
		}
	}
	if (!spec || spec.manifest.host !== HOST) {
		return { staged: false, outcome: 'failed' };
	}
	const effectiveGrant = installed.grant ?? [...spec.manifest.permissions];
	const upgradeResult = await upgradeBuild({
		build: installed.build,
		spec,
		specHash: installed.specHash,
		grant: effectiveGrant,
		from: fromSurface,
		to: newSurface,
		format: browserA2UIFormat,
		verify: async (candidate, grant) => {
			checkSiteBuildBounds(candidate);
			const [verification] = await verifyInContractSandbox([{ build: candidate, spec, surface: newSurface }], { grant });
			return verification!;
		},
	});
	if (upgradeResult.outcome === 'failed' || !upgradeResult.build || !upgradeResult.verification) {
		return { staged: false, outcome: 'failed' };
	}
	const problem = await verificationProblem(upgradeResult.verification, upgradeResult.build);
	if (!upgradeResult.verification.passed || problem) {
		return { staged: false, outcome: 'failed' };
	}
	const baseManifest = installed.grant !== null ? installed.manifest : spec.manifest;
	let upgradedManifest: SpecManifest = baseManifest;
	if (upgradeResult.outcome === 'needs_approval' && (upgradeResult.extraScopes?.length ?? 0) > 0) {
		upgradedManifest = {
			...baseManifest,
			permissions: [...new Set([...baseManifest.permissions, ...upgradeResult.extraScopes!])].filter((s) => Object.hasOwn(newSurface.scopes, s)),
		};
	}
	const staged: StagedUpdate = {
		title: installed.title,
		source: installed.source,
		manifest: upgradedManifest,
		specHash: installed.specHash,
		build: upgradeResult.build,
		verification: upgradeResult.verification,
		buildSource: installed.buildSource ?? 'bundle',
		...(installed.offer ? { offer: installed.offer } : {}),
		stagedAt: new Date().toISOString(),
		reason: 'surface-upgrade',
		surfaceSnapshot: newSurface,
	};
	let didStage = false;
	await withStateLock(async (tx) => {
		const latest = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const current = Object.hasOwn(latest, installed.id) ? latest[installed.id] : undefined;
		if (!current || current.specHash !== installed.specHash) {
			return;
		}
		const appOrigin = appOriginOf(current);
		if (appOrigin) {
			const siteMap = incognito
				? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
				: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
			const history = incognito
				? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
				: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
			const existingSite = Object.hasOwn(siteMap, appOrigin) ? siteMap[appOrigin] : undefined;
			if (
				!existingSite ||
				existingSite.pendingUpdate?.surface.hash !== newSurface.hash ||
				!(await resolveAppSurfaceFor(current, existingSite, history))
			) {
				return;
			}
		}
		if (incognito) {
			await tx.writeSession('incognitoCustomizations', { ...latest, [installed.id]: { ...current, staged } });
		} else {
			const sessionGrants = await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
			await tx.writeLocal('customizations', { ...latest, [installed.id]: { ...current, staged } });
			if (Object.hasOwn(sessionGrants, installed.id) && sessionGrants[installed.id]?.staged) {
				try {
					await tx.writeSession('sessionGrants', withoutSessionGrant(sessionGrants, installed.id, 'staged'));
				} catch (sessionError) {
					await tx.writeLocal('customizations', latest).catch(() => {});
					throw sessionError;
				}
			}
		}
		didStage = true;
	});
	return { staged: didStage, outcome: didStage ? upgradeResult.outcome : 'failed' };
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
	const origin = untrustedOriginOf(installed);
	if (!origin || !installed.offer) {
		throw new Error('Only site-offered customizations with a recorded offer link can be checked for updates.');
	}
	const isApp = isAppFrom(installed.from);
	let surface: Surface | undefined;
	let appBasePath: string | undefined;
	if (isApp) {
		const siteMap = incognito ? await incognitoSiteSurfaces() : await localSiteSurfaces();
		const storedSite = Object.hasOwn(siteMap, origin) ? siteMap[origin] : undefined;
		if (!storedSite) {
			throw new OfferError('offer-invalid-spec', 'The site-declared app surface for this origin is no longer stored.');
		}
		if (!(await surfaceOf(installed))) {
			throw new OfferError('offer-invalid-spec', 'This customization does not match the currently stored app surface.');
		}
		const discovered = await discoverUpdatedSiteSurface(storedSite, incognito);
		if (discovered !== 'up-to-date' && discovered !== 'needs-visit') {
			const newSurface = discovered.validated.surface;
			const nowIso = new Date().toISOString();
			await withStateLock(async (tx) => {
				const currentSites = incognito
					? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
					: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
				const installedPool = incognito
					? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
					: await tx.readLocal<Record<string, Installed>>('customizations', {});
				const history = incognito
					? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
					: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
				const currentEntry = Object.hasOwn(currentSites, origin) ? currentSites[origin] : undefined;
				if (!currentEntry || currentEntry.surface.hash !== storedSite.surface.hash) {
					throw new OfferError('offer-invalid-spec', 'The site-declared app surface changed or was removed while checking for updates.');
				}
				const nextEntry: StoredSiteSurface = {
					...currentEntry,
					pendingUpdate: {
						surface: newSurface,
						url: discovered.url,
						integrity: discovered.integrity,
						title: discovered.validated.title,
						detectedAt: nowIso,
					},
					updatedAt: nowIso,
				};
				const nextHistory = mergeSurfaceHistory(history, [currentEntry.surface, newSurface], referencedSurfaceHashes(installedPool));
				if (incognito) {
					await tx.writeSessionMany({
						incognitoSiteSurfaces: { ...currentSites, [origin]: nextEntry },
						incognitoSurfaceHistory: nextHistory,
					});
				} else {
					await tx.writeLocalMany({
						siteSurfaces: { ...currentSites, [origin]: nextEntry },
						surfaceHistory: nextHistory,
					});
				}
			});
			if (installed.build.surface.hash !== newSurface.hash) {
				const fromSurf = await surfaceOf(installed);
				if (fromSurf) {
					const migrated = await stageAppSurfaceMigration(installed, fromSurf, newSurface, incognito);
					if (migrated.staged) {
						return {
							status: 'staged',
							message: `App surface updated to ${newSurface.hostVersion} and migrated locally. Review and click Approve update.`,
							id: installed.id,
							title: installed.title,
							cached: false,
						};
					}
				}
			}
		}
		surface = await surfaceOf(installed);
		if (!surface) {
			throw new OfferError('offer-invalid-spec', 'This customization does not match the currently stored app surface.');
		}
		try {
			appBasePath = appModel(surface).app.basePath;
		} catch {
			appBasePath = storedSite.basePath;
		}
	} else {
		surface = await browserSurface();
	}
	if (!surface) {
		throw new OfferError('offer-invalid-spec', 'This extension has no matching surface.');
	}

	// Tier 1: inspect open tabs on `origin` matching the same incognito mode (zero <all_urls>).
	if (typeof browser.tabs?.query === 'function') {
		const allTabs = await browser.tabs.query({});
		const matchingTabs = allTabs
			.filter(
				(t) =>
					typeof t.id === 'number' &&
					typeof t.url === 'string' &&
					(appBasePath ? exactOriginMatches(origin, t.url, appBasePath) : parseWebOrigin(t.url) === origin) &&
					Boolean(t.incognito) === incognito,
			)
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
			if (appBasePath && !exactOriginMatches(origin, readResult.href, appBasePath)) {
				continue;
			}
			const normalized = normalizeOfferLinks(readResult.links, readResult.href).filter(
				(o) => !o.error && (!appBasePath || exactOriginMatches(origin, o.url, appBasePath)),
			);
			const link =
				normalized.find((o) => o.kind === installed.offer!.kind && o.url === installed.offer!.url) ??
				normalized.find((o) => o.kind === installed.offer!.kind);
			if (!link || (link.kind !== 'spec' && link.kind !== 'bundle')) {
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
				const verified = await verifySiteBundle(text, surface, (build, spec) => verifyBuildForSurface(build, spec, surface));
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
	const fromFormat = extensionFormatForBuild(fromSurface.host, previousBuild);
	const prevCaps = fromFormat.handles(previousBuild)
		? extractRefs(previousBuild, fromSurface, fromFormat).capabilities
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
	const origin = untrustedOriginOf(installed);
	const isUntrusted = Boolean(origin) || isUntrustedFrom(installed.from);
	if (isUntrusted && policy.disableSiteOffers) {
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
	if (!targetSurface || (targetSurface.host !== CHROME && targetSurface.host !== HOST)) {
		throw new Error('In-browser upgrades are only available for browser (host: chrome) or site-declared app (host: browser) customizations.');
	}
	if (targetSurface.host === HOST && !isAppFrom(installed.from)) {
		throw new Error('In-browser upgrades are only available for browser (host: chrome) or site-declared app (host: browser) customizations.');
	}
	const format = extensionFormatForBuild(targetSurface.host, installed.build);
	const surfaceHistory = incognito ? await incognitoSurfaceHistory() : await localSurfaceHistory();
	let fromSurface: Surface;
	if (isAppFrom(installed.from)) {
		const resolvedFrom = await surfaceOf(installed);
		if (!resolvedFrom) {
			throw new Error('Cannot upgrade customization: the site surface is no longer enabled or does not match this customization.');
		}
		fromSurface = resolvedFrom;
	} else {
		fromSurface =
			installed.surfaceSnapshot ??
			(installed.build.surface.hash && Object.hasOwn(surfaceHistory, installed.build.surface.hash)
				? surfaceHistory[installed.build.surface.hash]
				: undefined) ??
			targetSurface;
	}
	let spec: Spec | undefined;
	if (targetSurface.host === HOST) {
		const migrated = validateBrowserSpecForSurface(installed.source, targetSurface);
		if (migrated.ok) {
			spec = migrated.targetSpec;
		} else if (migrated.invalidMigrations) {
			throw new OfferError('offer-invalid-spec', migrated.problems.slice(0, 3).join(' '));
		}
	}
	if (!spec) {
		let specValidation = validateSpec(installed.source, { surface: targetSurface });
		if (!specValidation.ok && fromSurface.hash !== targetSurface.hash) {
			specValidation = validateSpec(installed.source, { surface: fromSurface });
		}
		if (specValidation.ok && specValidation.spec) {
			spec = specValidation.spec;
		}
	}
	if (!spec || spec.manifest.host !== targetSurface.host || (await hashSpec(installed.source)) !== installed.specHash) {
		throw new Error('The stored spec no longer validates against this surface.');
	}

	const validateUntrustedSlot = (candidate: Build): void => {
		if (targetSurface.host === CHROME) {
			const slot = candidate.mount?.slot;
			if (slot !== spec.manifest.mount.slot || (slot !== 'side-panel' && slot !== 'page-bridge')) {
				throw new OfferError('offer-invalid-bundle', 'Site-offered builds must match their spec slot (side-panel or page-bridge).');
			}
			if (slot === 'page-bridge') {
				const specNs = (spec.manifest.mount as { namespace?: unknown }).namespace;
				const buildNs = (candidate.mount as { namespace?: unknown }).namespace;
				if (!chromeBridgeFormat.handles(candidate) || typeof buildNs !== 'string' || buildNs !== specNs || !BRIDGE_NAMESPACE_RE.test(buildNs) || !isSafeRecordKey(buildNs)) {
					throw new OfferError('offer-invalid-bundle', 'Upgraded page-bridge build does not match its spec namespace or format.');
				}
			}
		} else {
			const slot = candidate.mount?.slot;
			if (typeof slot !== 'string' || !Object.hasOwn(targetSurface.slots, slot) || targetSurface.slots[slot]!.kind !== 'extension') {
				throw new OfferError('offer-invalid-bundle', 'Site-declared app builds must mount in a declared extension slot.');
			}
		}
	};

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
			throw new OfferError('offer-invalid-bundle', 'The upgraded bundle has no build for the current surface.');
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
		if (!format.handles(submittedBuild)) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded build uses an unsupported UI format.');
		}
		if (
			submittedBuild.triggers !== undefined &&
			(typeof submittedBuild.triggers !== 'object' || submittedBuild.triggers === null || Array.isArray(submittedBuild.triggers))
		) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded build has invalid triggers.');
		}
		if (isUntrusted) {
			validateUntrustedSlot(submittedBuild);
			if (submittedBuild.triggers && Object.keys(submittedBuild.triggers).length > 0) {
				throw new OfferError('offer-invalid-bundle', 'Site-offered customizations cannot run triggers.');
			}
			checkSiteBuildBounds(submittedBuild);
		}
		if (format.outdated?.(submittedBuild)) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded build still uses an outdated UI format.');
		}
		// ADR 0019: frozen checks MUST stay byte-for-byte identical when upgrading an existing build.
		if (canonicalJson(submittedBuild.checks) !== canonicalJson(installed.build.checks)) {
			throw new OfferError('offer-invalid-bundle', 'The upgraded build changed the frozen checks; frozen checks must stay unchanged during an upgrade.');
		}
		// Unconditionally block viewer or trigger scope smuggling on both unchanged and changed surfaces.
		const allowedViewer = allowedViewerScopes(spec, installed.build, fromSurface, targetSurface);
		const submittedViewerScopes = extractRefs(submittedBuild, targetSurface, format).scopes;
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
			if (isUntrusted) {
				validateUntrustedSlot(candidate);
				if (candidate.triggers && Object.keys(candidate.triggers).length > 0) {
					throw new OfferError('offer-invalid-bundle', 'Site-offered customizations cannot run triggers.');
				}
				checkSiteBuildBounds(candidate);
			}
			return verifyBuildForSurface(candidate, spec, targetSurface, {
				grant,
				...(triggerGrant ? { triggerGrant } : {}),
			});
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
	if (isUntrusted && policyAfter.disableSiteOffers) {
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
	const appSurfaceHashChanged =
		isAppFrom(installed.from) && Boolean(targetSurface.hash) && targetSurface.hash !== installed.build.surface.hash;
	const reason: StagedUpdateReason = appSurfaceHashChanged
		? 'surface-upgrade'
		: isOutdatedFormat
			? 'format-upgrade'
			: 'surface-upgrade';
	// ADR 0024: an approved site-declared `app:` customization upgrading across a surface contract hash
	// change MUST stage for separate approval (unchanged scope names do not imply unchanged bindings/coverage).
	const shouldStage =
		wasApproved &&
		(upgradeResult.outcome === 'needs_approval' ||
			appSurfaceHashChanged ||
			(upgradeResult.outcome === 'regenerated' && installed.buildSource === 'bundle'));

	let upgradedSiteBasePath: string | undefined;
	let upgradedSiteEnabled = false;
	await withStateLock(async (tx) => {
		const latest = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const currentPreviews = incognito
			? await tx.readSession<Record<string, Preview>>('incognitoPreviews', {})
			: await tx.readLocal<Record<string, Preview>>('previews', {});
		const localSafeMode = await tx.readLocal('safeMode', false);
		const livePolicy = await readManagedPolicy();
		const rawCurrent = Object.hasOwn(latest, installed.id) ? latest[installed.id] : undefined;
		const currentIsSite = isUntrusted || Boolean(rawCurrent && (isUntrustedFrom(rawCurrent.from) || rawCurrent.origin !== undefined));
		if (currentIsSite && livePolicy.disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		if (livePolicy.safeMode || localSafeMode) {
			throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
		}

		// ADR 0019 race/ownership guard: refuse to clobber if revoked, approved, removed, or replaced meanwhile.
		if (
			!rawCurrent ||
			rawCurrent.specHash !== installed.specHash ||
			(rawCurrent.verification.build ?? '') !== (installed.verification.build ?? '') ||
			(rawCurrent.build.surface.hash ?? '') !== (installed.build.surface.hash ?? '')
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

		const areaPatch: Record<string, unknown> = {};
		const rollbackLocalPatch: Record<string, unknown> = { customizations: latest };
		let nextSessionGrantActive: SessionGrantRecord | undefined;
		let lockedSiteMap: Record<string, StoredSiteSurface> | undefined;
		let lockedSiteHistory: Record<string, Surface> | undefined;
		let existingSite: StoredSiteSurface | undefined;
		if (isAppFrom(rawCurrent.from) && origin) {
			lockedSiteMap = incognito
				? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
				: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
			lockedSiteHistory = incognito
				? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
				: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
			existingSite = Object.hasOwn(lockedSiteMap, origin) ? lockedSiteMap[origin] : undefined;
			if (!existingSite) {
				throw new Error('The site surface is no longer enabled.');
			}
			if (
				existingSite.surface.hash !== targetSurface.hash &&
				existingSite.pendingUpdate?.surface.hash !== targetSurface.hash
			) {
				throw new Error('The site surface changed while upgrading. Reload and try again.');
			}
			if (!(await resolveAppSurfaceFor(rawCurrent, existingSite, lockedSiteHistory))) {
				throw new Error('Cannot upgrade customization: the site surface is no longer enabled or does not match this customization.');
			}
		}

		const nextSessionGrants: Record<string, SessionGrantEntry> = { ...sessionGrants };
		let sessionGrantsChanged = false;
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
			areaPatch[incognito ? 'incognitoCustomizations' : 'customizations'] = { ...latest, [installed.id]: { ...rawCurrent, staged } };
			if (!incognito && Object.hasOwn(nextSessionGrants, installed.id) && nextSessionGrants[installed.id]?.staged) {
				const cleaned = withoutSessionGrant(nextSessionGrants, installed.id, 'staged');
				for (const key of Object.keys(nextSessionGrants)) {
					delete nextSessionGrants[key];
				}
				Object.assign(nextSessionGrants, cleaned);
				sessionGrantsChanged = true;
			}
		} else {
			const stripSupersededStaged =
				rawCurrent.staged !== undefined &&
				(rawCurrent.staged.reason === 'format-upgrade' ||
					(rawCurrent.staged.reason === 'surface-upgrade' &&
						rawCurrent.staged.build.surface.hash === targetSurface.hash));
			const nextEntry: Installed = {
				...rawCurrent,
				manifest: upgradedManifest,
				build: upgradeResult.build!,
				verification: upgradeResult.verification!,
				surfaceSnapshot: targetSurface,
			};
			if (stripSupersededStaged) {
				delete nextEntry.staged;
			}
			const nextPool: Record<string, Installed> = { ...latest, [installed.id]: nextEntry };
			const nextPreviews: Record<string, Preview> = { ...currentPreviews };
			let previewsChanged = false;
			if (!incognito && rawCurrent.grantScope === 'session' && hydrated.grant !== null) {
				nextSessionGrantActive = {
					grant: [...hydrated.grant],
					...(hydrated.triggerGrants ? { triggerGrants: hydrated.triggerGrants } : {}),
					approvedAt: hydrated.approvedAt ?? new Date().toISOString(),
					specHash: rawCurrent.specHash,
					buildHash: upgradeResult.verification!.build ?? '',
				};
				nextSessionGrants[installed.id] = {
					...(Object.hasOwn(nextSessionGrants, installed.id) ? nextSessionGrants[installed.id] : {}),
					active: nextSessionGrantActive,
				};
				sessionGrantsChanged = true;
			}
			if (stripSupersededStaged && !incognito && Object.hasOwn(nextSessionGrants, installed.id) && nextSessionGrants[installed.id]?.staged) {
				const cleaned = withoutSessionGrant(nextSessionGrants, installed.id, 'staged');
				for (const key of Object.keys(nextSessionGrants)) {
					delete nextSessionGrants[key];
				}
				Object.assign(nextSessionGrants, cleaned);
				sessionGrantsChanged = true;
			}
			if (!wasApproved && Object.hasOwn(nextPreviews, installed.id)) {
				delete nextPreviews[installed.id];
				previewsChanged = true;
			}
			if (isAppFrom(rawCurrent.from) && origin && existingSite && lockedSiteMap && lockedSiteHistory) {
				upgradedSiteBasePath = existingSite.basePath;
				upgradedSiteEnabled = existingSite.enabled;
				if (existingSite.surface.hash !== targetSurface.hash) {
					const verifiedReadySiblings = await collectVerifiedReadySiblings(
						nextPool,
						origin,
						targetSurface,
						nextSessionGrants,
						incognito,
						installed.id,
					);
					const othersStillOnActiveSurface = Object.values(nextPool).some(
						(other) =>
							other.id !== installed.id &&
							appOriginOf(other) === origin &&
							other.build.surface.hash === existingSite.surface.hash &&
							!verifiedReadySiblings.has(other.id),
					);
					if (!othersStillOnActiveSurface) {
						if (verifiedReadySiblings.size > 0) {
							const sibResult = await applyVerifiedReadySiblings(
								verifiedReadySiblings,
								latest,
								nextPool,
								nextPreviews,
								nextSessionGrants,
								existingSite,
								targetSurface,
								lockedSiteHistory,
								incognito,
							);
							if (sibResult.previewsChanged) {
								previewsChanged = true;
							}
							if (sibResult.sessionGrantsChanged) {
								sessionGrantsChanged = true;
							}
						}
						const updatedSite = promoteSiteSurfaceEntry(existingSite, targetSurface, new Date().toISOString());
						areaPatch[incognito ? 'incognitoSiteSurfaces' : 'siteSurfaces'] = { ...lockedSiteMap, [origin]: updatedSite };
						rollbackLocalPatch.siteSurfaces = lockedSiteMap;
						upgradedSiteBasePath = updatedSite.basePath;
					}
				}
				const surfacesToRecord = [existingSite.surface, targetSurface];
				areaPatch[incognito ? 'incognitoSurfaceHistory' : 'surfaceHistory'] = mergeSurfaceHistory(
					lockedSiteHistory,
					surfacesToRecord,
					referencedSurfaceHashes(nextPool),
				);
				rollbackLocalPatch.surfaceHistory = lockedSiteHistory;
			}
			areaPatch[incognito ? 'incognitoCustomizations' : 'customizations'] = nextPool;
			if (previewsChanged) {
				areaPatch[incognito ? 'incognitoPreviews' : 'previews'] = nextPreviews;
				rollbackLocalPatch.previews = currentPreviews;
			}
		}

		if (isUntrusted && !incognito && installed.buildSource === 'compiled' && upgradeResult.outcome === 'regenerated') {
			const key = buildCacheKey(installed.specHash, targetSurface.hash ?? '');
			const currentCache = await tx.readLocal<Record<string, CachedBuild>>('buildCache', {});
			const cachePolicy = await readManagedPolicy();
			if (!cachePolicy.disableSiteOffers && !cachePolicy.safeMode) {
				areaPatch.buildCache = putBuildCache(currentCache, key, {
					build: upgradeResult.build!,
					verification: upgradeResult.verification!,
					cachedAt: new Date().toISOString(),
				});
				rollbackLocalPatch.buildCache = currentCache;
			}
		}

		if (incognito) {
			await tx.writeSessionMany(areaPatch);
		} else {
			await tx.writeLocalMany(areaPatch);
			if (sessionGrantsChanged) {
				try {
					await tx.writeSession('sessionGrants', nextSessionGrants);
				} catch (sessionError) {
					await tx.writeLocalMany(rollbackLocalPatch).catch(() => {});
					throw sessionError;
				}
			}
		}
	});

	if (isAppFrom(installed.from) && origin && !shouldStage) {
		await syncDynamicContentScripts();
		await notifyOriginTabsMountsChanged(origin);
		if (upgradedSiteEnabled && (await hasOriginPermission(origin))) {
			await injectAndNotifyOriginTabs(origin, upgradedSiteBasePath, incognito);
		}
	} else if (origin && installed.build.mount.slot === 'page-bridge' && !shouldStage) {
		await syncDynamicContentScripts();
		if (wasApproved && (await hasOriginPermission(origin))) {
			await injectBridgeIntoOriginTabs(origin, incognito);
		}
	}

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

function countBlockingSurfaceCustomizations(
	origin: string,
	pendingHash: string | undefined,
	installedPool: Record<string, Installed>,
	sessionGrants: Record<string, SessionGrantEntry> = {},
	incognito = false,
): number {
	return Object.values(installedPool).filter(
		(item) =>
			appOriginOf(item) === origin &&
			(item.build.surface.hash !== pendingHash || item.staged?.reason === 'surface-upgrade') &&
			!isValidReadyToPromote(item, pendingHash, sessionGrants, incognito),
	).length;
}

async function formatListedSiteSurface(
	entry: StoredSiteSurface,
	installedPool?: Record<string, Installed>,
	sessionGrants: Record<string, SessionGrantEntry> = {},
): Promise<ListedSiteSurface> {
	const blocking =
		entry.pendingUpdate && installedPool
			? countBlockingSurfaceCustomizations(entry.origin, entry.pendingUpdate.surface.hash, installedPool, sessionGrants, Boolean(entry.incognito))
			: 0;
	return {
		origin: entry.origin,
		title: entry.title,
		url: entry.url,
		integrity: entry.integrity,
		hash: entry.surface.hash ?? '',
		hostVersion: entry.surface.hostVersion,
		...(entry.basePath ? { basePath: entry.basePath } : {}),
		enabled: entry.enabled,
		hasHostPermission: await hasOriginPermission(entry.origin),
		loopback: isLoopbackOrigin(entry.origin),
		...(entry.incognito ? { incognito: true } : {}),
		slots: Object.entries(entry.surface.slots).map(([id, slot]) => ({ id, title: slot.title })),
		capabilitiesCount: Object.keys(entry.surface.capabilities).length,
		scopesCount: Object.keys(entry.surface.scopes).length,
		addedAt: entry.addedAt,
		updatedAt: entry.updatedAt,
		...(entry.pendingUpdate
			? {
					pendingUpdate: {
						hash: entry.pendingUpdate.surface.hash ?? '',
						hostVersion: entry.pendingUpdate.surface.hostVersion,
						title: entry.pendingUpdate.title,
						url: entry.pendingUpdate.url,
						integrity: entry.pendingUpdate.integrity,
						detectedAt: entry.pendingUpdate.detectedAt,
						...(blocking > 0 ? { blockingCustomizations: blocking } : {}),
					},
				}
			: {}),
	};
}

async function listSiteSurfaces(): Promise<ListedSiteSurface[]> {
	const [localMap, incMap, localPool, incPool, localSessionGrants] = await Promise.all([
		localSiteSurfaces(),
		incognitoSiteSurfaces(),
		localStored(),
		incognitoStored(),
		readSession<Record<string, SessionGrantEntry>>('sessionGrants', {}),
	]);
	return Promise.all([
		...Object.values(localMap).map((entry) => formatListedSiteSurface(entry, localPool, localSessionGrants)),
		...Object.values(incMap).map((entry) => formatListedSiteSurface(entry, incPool)),
	]);
}

async function setSiteSurfaceEnabled(
	origin: string,
	enabled: boolean,
	options: { expectedHash?: string; incognito?: boolean } = {},
): Promise<ListedSiteSurface> {
	if (typeof origin !== 'string' || !isSafeRecordKey(origin) || !isTrustworthyOrigin(origin)) {
		throw new SiteSurfaceError('surface-invalid', 'Invalid site origin.');
	}
	if (enabled) {
		const policy = await readManagedPolicy();
		if (policy.disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		if (!(await hasOriginPermission(origin))) {
			throw new Error(`Host permission for ${origin} was not granted.`);
		}
	}
	const incognito = options.incognito === true;
	let updatedEntry: StoredSiteSurface | undefined;
	await withStateLock(async (tx) => {
		const map = incognito
			? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
			: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
		const existing = Object.hasOwn(map, origin) ? map[origin] : undefined;
		if (!existing) {
			throw new Error(`No stored app surface for ${origin}.`);
		}
		if (options.expectedHash !== undefined && existing.surface.hash !== options.expectedHash) {
			throw new Error('This app surface changed while the page was open. Reload and review it before enabling.');
		}
		updatedEntry = { ...existing, enabled, updatedAt: new Date().toISOString() };
		if (incognito) {
			await tx.writeSession('incognitoSiteSurfaces', { ...map, [origin]: updatedEntry });
		} else {
			await tx.writeLocal('siteSurfaces', { ...map, [origin]: updatedEntry });
		}
	});
	await syncDynamicContentScripts();
	if (enabled) {
		await injectAndNotifyOriginTabs(origin, updatedEntry!.basePath, incognito);
	} else {
		await notifyOriginTabsMountsChanged(origin);
	}
	const [pool, sessionGrants] = await Promise.all([
		incognito ? incognitoStored() : localStored(),
		incognito ? Promise.resolve<Record<string, SessionGrantEntry>>({}) : readSession<Record<string, SessionGrantEntry>>('sessionGrants', {}),
	]);
	return formatListedSiteSurface(updatedEntry!, pool, sessionGrants);
}

async function removeSiteSurface(origin: string, incognito = false): Promise<null> {
	if (typeof origin !== 'string' || !isSafeRecordKey(origin)) {
		throw new SiteSurfaceError('surface-invalid', 'Invalid site origin.');
	}
	await withStateLock(async (tx) => {
		const map = incognito
			? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
			: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
		const hasExisting = Object.hasOwn(map, origin);
		const { [origin]: _removed, ...rest } = map;
		const pool = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const appIdPrefix = `app:${origin}#`;
		const revokedIds = new Set<string>();
		let poolChanged = false;
		const nextPool: Record<string, Installed> = { ...pool };
		for (const [id, item] of Object.entries(pool)) {
			if (!Object.hasOwn(pool, id) || !isSafeRecordKey(id) || appOriginOf(item) !== origin) {
				continue;
			}
			revokedIds.add(id);
			const { approvedAt: _approvedAt, triggerGrants: _triggerGrants, previous: _previous, staged: _staged, ...itemRest } = item;
			if (
				item.grant !== null ||
				item.approvedAt !== undefined ||
				item.triggerGrants !== undefined ||
				item.previous !== undefined ||
				item.staged !== undefined
			) {
				nextPool[id] = { ...itemRest, grant: null };
				poolChanged = true;
			}
		}
		const matchesOriginAppId = (id: string): boolean => revokedIds.has(id) || id.startsWith(appIdPrefix);
		const compileIntents = await tx.readSession<Record<string, StagedCompileIntent>>('compileIntents', {});
		const { next: nextCompileIntents, changed: compileIntentsChanged } = pruneAppCompileIntents(compileIntents, origin, incognito);
		if (incognito) {
			const previews = await tx.readSession<Record<string, Preview>>('incognitoPreviews', {});
			let previewsChanged = false;
			const nextPreviews: Record<string, Preview> = { ...previews };
			for (const id of Object.keys(nextPreviews)) {
				if (Object.hasOwn(nextPreviews, id) && matchesOriginAppId(id)) {
					delete nextPreviews[id];
					previewsChanged = true;
				}
			}
			const sessionPatch: Record<string, unknown> = {
				...(hasExisting ? { incognitoSiteSurfaces: rest } : {}),
				...(poolChanged ? { incognitoCustomizations: nextPool } : {}),
				...(previewsChanged ? { incognitoPreviews: nextPreviews } : {}),
				...(compileIntentsChanged ? { compileIntents: nextCompileIntents } : {}),
			};
			if (Object.keys(sessionPatch).length > 0) {
				await tx.writeSessionMany(sessionPatch);
			}
		} else {
			const previews = await tx.readLocal<Record<string, Preview>>('previews', {});
			let previewsChanged = false;
			const nextPreviews: Record<string, Preview> = { ...previews };
			for (const id of Object.keys(nextPreviews)) {
				if (Object.hasOwn(nextPreviews, id) && matchesOriginAppId(id)) {
					delete nextPreviews[id];
					previewsChanged = true;
				}
			}
			const sessionGrants = await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
			let nextSessionGrants = sessionGrants;
			let sessionGrantsChanged = false;
			for (const id of Object.keys(sessionGrants)) {
				if (Object.hasOwn(sessionGrants, id) && matchesOriginAppId(id)) {
					nextSessionGrants = withoutSessionGrant(nextSessionGrants, id, 'all');
					sessionGrantsChanged = true;
				}
			}
			const localPatch: Record<string, unknown> = {
				...(hasExisting ? { siteSurfaces: rest } : {}),
				...(poolChanged ? { customizations: nextPool } : {}),
				...(previewsChanged ? { previews: nextPreviews } : {}),
			};
			const previousLocal: Record<string, unknown> = {
				...(hasExisting ? { siteSurfaces: map } : {}),
				...(poolChanged ? { customizations: pool } : {}),
				...(previewsChanged ? { previews } : {}),
			};
			const sessionPatch: Record<string, unknown> = {
				...(sessionGrantsChanged ? { sessionGrants: nextSessionGrants } : {}),
				...(compileIntentsChanged ? { compileIntents: nextCompileIntents } : {}),
			};
			if (Object.keys(localPatch).length > 0) {
				await tx.writeLocalMany(localPatch);
			}
			if (Object.keys(sessionPatch).length > 0) {
				try {
					await tx.writeSessionMany(sessionPatch);
				} catch (sessionError) {
					if (Object.keys(previousLocal).length > 0) {
						try {
							await tx.writeLocalMany(previousLocal);
						} catch {
							// Best-effort rollback; preserve and rethrow the original session-write error.
						}
					}
					throw sessionError;
				}
			}
		}
	});
	await syncDynamicContentScripts();
	await notifyOriginTabsMountsChanged(origin);
	// Best-effort revoke optional host permission only if not statically required or shared by another enabled surface or approved page bridge.
	await maybeRevokeUnusedOriginPermission(origin);
	return null;
}

async function checkSiteSurfaceUpdate(origin: string, incognito = false): Promise<CheckSiteSurfaceUpdateReply> {
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	if (typeof origin !== 'string' || !isSafeRecordKey(origin)) {
		throw new SiteSurfaceError('surface-invalid', 'Invalid site origin.');
	}
	const map = incognito ? await incognitoSiteSurfaces() : await localSiteSurfaces();
	const entry = Object.hasOwn(map, origin) ? map[origin] : undefined;
	if (!entry) {
		throw new Error(`No stored app surface for ${origin}.`);
	}
	const discovered = await discoverUpdatedSiteSurface(entry, incognito);
	if (discovered === 'up-to-date') {
		return { status: 'up-to-date', message: `App surface for ${origin} is up to date.` };
	}
	if (discovered === 'needs-visit') {
		return { status: 'needs-visit', message: `Open ${origin} in a tab and click the Graft toolbar button to check for surface updates.` };
	}
	const newSurface = discovered.validated.surface;
	const nowIso = new Date().toISOString();
	await withStateLock(async (tx) => {
		const current = incognito
			? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
			: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
		const installedPool = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const history = incognito
			? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
			: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
		const existing = Object.hasOwn(current, origin) ? current[origin] : undefined;
		if (!existing || existing.surface.hash !== entry.surface.hash) {
			throw new OfferError('offer-invalid-spec', 'The site-declared app surface changed or was removed while checking for updates.');
		}
		const nextEntry: StoredSiteSurface = {
			...existing,
			pendingUpdate: {
				surface: newSurface,
				url: discovered.url,
				integrity: discovered.integrity,
				title: discovered.validated.title,
				detectedAt: nowIso,
			},
			updatedAt: nowIso,
		};
		const nextHistory = mergeSurfaceHistory(history, [existing.surface, newSurface], referencedSurfaceHashes(installedPool));
		if (incognito) {
			await tx.writeSessionMany({
				incognitoSiteSurfaces: { ...current, [origin]: nextEntry },
				incognitoSurfaceHistory: nextHistory,
			});
		} else {
			await tx.writeLocalMany({
				siteSurfaces: { ...current, [origin]: nextEntry },
				surfaceHistory: nextHistory,
			});
		}
	});
	const pool = incognito ? await incognitoStored() : await localStored();
	const matchingApps = Object.values(pool).filter((item) => appOriginOf(item) === origin);
	const stagedIds: string[] = [];
	const upgradedIds: string[] = [];
	for (const item of matchingApps) {
		if (item.build.surface.hash === newSurface.hash) {
			continue;
		}
		const fromSurf = await surfaceOf(item);
		if (!fromSurf) {
			continue;
		}
		const res = await stageAppSurfaceMigration(item, fromSurf, newSurface, incognito);
		if (res.staged) {
			stagedIds.push(item.id);
			upgradedIds.push(item.id);
		}
	}
	const [latestPool, sessionGrants] = await Promise.all([
		incognito ? incognitoStored() : localStored(),
		incognito ? Promise.resolve<Record<string, SessionGrantEntry>>({}) : readSession<Record<string, SessionGrantEntry>>('sessionGrants', {}),
	]);
	const blocking = countBlockingSurfaceCustomizations(origin, newSurface.hash, latestPool, sessionGrants, incognito);
	return {
		status: 'updated',
		message:
			stagedIds.length > 0
				? `Detected surface ${newSurface.hostVersion} and staged ${stagedIds.length} migrated customization(s) below. Click Approve update to promote.`
				: blocking > 0
					? `Detected updated surface ${newSurface.hostVersion}, but ${blocking} customization(s) still depend on the previous surface. Regenerate, approve, or remove them below before applying the update.`
					: `Detected updated surface ${newSurface.hostVersion}. Click Apply update to activate it.`,
		hash: discovered.validated.hash,
		hostVersion: newSurface.hostVersion,
		upgradedIds,
		stagedIds,
	};
}

async function applySiteSurfaceUpdate(origin: string, expectedHash?: string, incognito = false): Promise<ListedSiteSurface> {
	const policy = await readManagedPolicy();
	if (policy.disableSiteOffers) {
		throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
	}
	if (policy.safeMode || (await read('safeMode', false))) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	if (typeof origin !== 'string' || !isSafeRecordKey(origin)) {
		throw new SiteSurfaceError('surface-invalid', 'Invalid site origin.');
	}
	let updatedEntry: StoredSiteSurface | undefined;
	await withStateLock(async (tx) => {
		const livePolicy = await readManagedPolicy();
		const localSafe = await tx.readLocal('safeMode', false);
		if (livePolicy.disableSiteOffers) {
			throw new OfferError('offer-policy-disabled', POLICY_SITE_OFFERS_REASON);
		}
		if (livePolicy.safeMode || localSafe) {
			throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
		}
		const map = incognito
			? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
			: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
		const installedPool = incognito
			? await tx.readSession<Record<string, Installed>>('incognitoCustomizations', {})
			: await tx.readLocal<Record<string, Installed>>('customizations', {});
		const history = incognito
			? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
			: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
		const sessionGrants = incognito ? {} : await tx.readSession<Record<string, SessionGrantEntry>>('sessionGrants', {});
		const currentPreviews = incognito
			? await tx.readSession<Record<string, Preview>>('incognitoPreviews', {})
			: await tx.readLocal<Record<string, Preview>>('previews', {});
		const existing = Object.hasOwn(map, origin) ? map[origin] : undefined;
		if (!existing?.pendingUpdate) {
			throw new Error(`There is no pending surface update for ${origin}.`);
		}
		if (expectedHash !== undefined && existing.pendingUpdate.surface.hash !== expectedHash) {
			throw new Error('The pending surface update changed while the page was open. Reload and try again.');
		}
		const pending = existing.pendingUpdate;
		const verifiedReady = await collectVerifiedReadySiblings(installedPool, origin, pending.surface, sessionGrants, incognito);
		const blocking = Object.values(installedPool).filter(
			(item) =>
				appOriginOf(item) === origin &&
				(item.build.surface.hash !== pending.surface.hash || item.staged?.reason === 'surface-upgrade') &&
				!verifiedReady.has(item.id),
		).length;
		if (blocking > 0) {
			throw new Error(
				`Cannot apply surface update yet: ${blocking} customization${blocking === 1 ? '' : 's'} for ${origin} still require migration approval. Approve or remove ${blocking === 1 ? 'it' : 'them'} first.`,
			);
		}
		const nextPool: Record<string, Installed> = { ...installedPool };
		const nextPreviews: Record<string, Preview> = { ...currentPreviews };
		const nextSessionGrants: Record<string, SessionGrantEntry> = { ...sessionGrants };
		let poolChanged = false;
		let previewsChanged = false;
		let sessionGrantsChanged = false;
		if (verifiedReady.size > 0) {
			const sibResult = await applyVerifiedReadySiblings(
				verifiedReady,
				installedPool,
				nextPool,
				nextPreviews,
				nextSessionGrants,
				existing,
				pending.surface,
				history,
				incognito,
			);
			poolChanged = true;
			previewsChanged = sibResult.previewsChanged;
			sessionGrantsChanged = sibResult.sessionGrantsChanged;
		}
		updatedEntry = promoteSiteSurfaceEntry(existing, pending.surface, new Date().toISOString());
		const nextHistory = mergeSurfaceHistory(history, [existing.surface, pending.surface], referencedSurfaceHashes(nextPool));
		const prunedIntents = pruneAppCompileIntents(
			await tx.readSession<Record<string, StagedCompileIntent>>('compileIntents', {}),
			origin,
			incognito,
			pending.surface.hash,
		);
		if (incognito) {
			await tx.writeSessionMany({
				incognitoSiteSurfaces: { ...map, [origin]: updatedEntry },
				incognitoSurfaceHistory: nextHistory,
				...(poolChanged ? { incognitoCustomizations: nextPool } : {}),
				...(previewsChanged ? { incognitoPreviews: nextPreviews } : {}),
				...(prunedIntents.changed ? { compileIntents: prunedIntents.next } : {}),
			});
		} else {
			const localPatch: Record<string, unknown> = {
				siteSurfaces: { ...map, [origin]: updatedEntry },
				surfaceHistory: nextHistory,
				...(poolChanged ? { customizations: nextPool } : {}),
				...(previewsChanged ? { previews: nextPreviews } : {}),
			};
			const previousLocal: Record<string, unknown> = {
				siteSurfaces: map,
				surfaceHistory: history,
				...(poolChanged ? { customizations: installedPool } : {}),
				...(previewsChanged ? { previews: currentPreviews } : {}),
			};
			const sessionPatch: Record<string, unknown> = {
				...(sessionGrantsChanged ? { sessionGrants: nextSessionGrants } : {}),
				...(prunedIntents.changed ? { compileIntents: prunedIntents.next } : {}),
			};
			await tx.writeLocalMany(localPatch);
			if (Object.keys(sessionPatch).length > 0) {
				try {
					await tx.writeSessionMany(sessionPatch);
				} catch (sessionError) {
					try {
						await tx.writeLocalMany(previousLocal);
					} catch {
						// Preserve original session write error.
					}
					throw sessionError;
				}
			}
		}
	});
	await syncDynamicContentScripts();
	if (updatedEntry!.enabled && (await hasOriginPermission(origin))) {
		await notifyOriginTabsMountsChanged(origin);
		await injectAndNotifyOriginTabs(origin, updatedEntry!.basePath, incognito);
	}
	const [pool, sessionGrants] = await Promise.all([
		incognito ? incognitoStored() : localStored(),
		incognito ? Promise.resolve<Record<string, SessionGrantEntry>>({}) : readSession<Record<string, SessionGrantEntry>>('sessionGrants', {}),
	]);
	return formatListedSiteSurface(updatedEntry!, pool, sessionGrants);
}

const optionsHandlers: OptionsHandlers = {
	list: () => listed(),
	surfaces: async () => {
		const [{ surfaces }, localSites, incSites] = await Promise.all([loadPackaged(), localSiteSurfaces(), incognitoSiteSurfaces()]);
		const seen = new Set<string>();
		const out: Surface[] = [];
		const siteCandidates: Surface[] = [];
		for (const entry of [...Object.values(localSites), ...Object.values(incSites)]) {
			siteCandidates.push(entry.surface);
			if (entry.pendingUpdate?.surface) {
				siteCandidates.push(entry.pendingUpdate.surface);
			}
		}
		for (const s of [...surfaces, ...siteCandidates]) {
			const key = s.hash ?? JSON.stringify(s);
			if (!seen.has(key)) {
				seen.add(key);
				out.push(s);
			}
		}
		return out;
	},
	'site-surfaces': () => listSiteSurfaces(),
	'enable-site-surface': (message) => setSiteSurfaceEnabled(message.origin, true, { expectedHash: message.expectedHash, incognito: message.incognito }),
	'disable-site-surface': (message) => setSiteSurfaceEnabled(message.origin, false, { incognito: message.incognito }),
	'remove-site-surface': (message) => removeSiteSurface(message.origin, Boolean(message.incognito)),
	'check-site-surface-update': (message) => checkSiteSurfaceUpdate(message.origin, Boolean(message.incognito)),
	'apply-site-surface-update': (message) => applySiteSurfaceUpdate(message.origin, message.expectedHash, Boolean(message.incognito)),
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
	health: () => healthReport(),
	undo: async (message, _now, senderIncognito) => {
		// The page redraws from the log; the entry itself, with the reverse call's input, stays here.
		const entry = message.entry;
		if (typeof entry !== 'string') {
			throw new Error('There is nothing to undo there.');
		}
		const requestedIncognito = typeof message.incognito === 'boolean' ? message.incognito : undefined;
		if (senderIncognito && requestedIncognito === false) {
			throw new Error('There is nothing to undo there.');
		}
		await undo(entry, senderIncognito ? true : requestedIncognito);
		return null;
	},
	'safe-mode': async (message) => {
		const on = message.on === true;
		if (!on && (await readManagedPolicy()).safeMode) {
			throw new Error(POLICY_SAFE_MODE_REASON);
		}
		if (on) {
			clearAllEnvSessionsInMemory();
		}
		await queue.exclusive(async () => {
			if (!on && (await readManagedPolicy()).safeMode) {
				throw new Error(POLICY_SAFE_MODE_REASON);
			}
			if (on) {
				clearAllEnvSessionsInMemory();
			}
			await localStorageBackend.set({ safeMode: on });
		});
		void notifyOriginTabsMountsChanged().catch(() => {});
		if (on) {
			await notifyAllTabsBridgeAndEnvRevoked().catch(() => {});
		}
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
		const origin = untrustedOriginOf(installed);
		const isUntrusted = Boolean(origin) || isUntrustedFrom(installed.from);
		if (on) {
			if (installed.build.mount.slot === 'page-bridge') {
				throw new Error('Page-bridge customizations cannot be previewed before approval.');
			}
			const policy = await readManagedPolicy();
			if (isUntrusted && policy.disableSiteOffers) {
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
			if (isUntrusted && policyAfter.disableSiteOffers) {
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
			const currentIsSite = isUntrusted || Boolean(rawCurrent && (isUntrustedFrom(rawCurrent.from) || rawCurrent.origin !== undefined));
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
			if (isAppFrom(rawCurrent.from)) {
				const currentOrigin = appOriginOf(rawCurrent);
				if (!currentOrigin) {
					throw new Error('The extension does not know this version of the app.');
				}
				const siteMap = incognito
					? await tx.readSession<Record<string, StoredSiteSurface>>('incognitoSiteSurfaces', {})
					: await tx.readLocal<Record<string, StoredSiteSurface>>('siteSurfaces', {});
				const history = incognito
					? await tx.readSession<Record<string, Surface>>('incognitoSurfaceHistory', {})
					: await tx.readLocal<Record<string, Surface>>('surfaceHistory', {});
				const existingSite = Object.hasOwn(siteMap, currentOrigin) ? siteMap[currentOrigin] : undefined;
				const resolvedSurface = existingSite ? await resolveAppSurfaceFor(rawCurrent, existingSite, history) : undefined;
				if (!existingSite || !resolvedSurface) {
					throw new Error('The extension does not know this version of the app.');
				}
				const whyUnverified = await unverified(rawCurrent, resolvedSurface);
				if (whyUnverified) {
					throw new Error(whyUnverified);
				}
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
		const appOrigin = appOriginOf(installed);
		if (appOrigin) {
			if (on) {
				const siteMap = incognito ? await incognitoSiteSurfaces() : await localSiteSurfaces();
				const entry = Object.hasOwn(siteMap, appOrigin) ? siteMap[appOrigin] : undefined;
				if (entry?.enabled) {
					await injectAndNotifyOriginTabs(appOrigin, entry.basePath, incognito);
				}
			} else {
				void notifyOriginTabsMountsChanged(appOrigin).catch(() => {});
			}
		}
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
		const origin = untrustedOriginOf(installed);
		const parsed = validateSpec(installed.source).spec;
		return {
			id: installed.id,
			title: installed.title,
			source: installed.source,
			specHash: installed.specHash,
			...(installed.verification.build ? { buildHash: installed.verification.build } : {}),
			...(origin ? { origin } : {}),
			host: installed.manifest.host === HOST ? HOST : CHROME,
			...(surface?.hash ? { surfaceHash: surface.hash } : {}),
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
	environments: async (): Promise<ListedEnvironment[]> => {
		return buildListedEnvironments(await localEnvironments());
	},
	'pair-environment': async (message): Promise<ListedEnvironment> => {
		const rawUrl = (message as { url?: unknown }).url;
		if (typeof rawUrl !== 'string') {
			throw new EnvironmentError('environment-invalid-url', 'Environment URL is required.', 'DataError');
		}
		const isNative = isNativeEnvironmentUrl(rawUrl);
		const baseUrl = isNative ? normalizeNativeEnvironmentUrl(rawUrl).baseUrl : normalizeEnvironmentUrl(rawUrl).baseUrl;
		const existingMap = await localEnvironments();
		const existingId = environmentIdForUrl(baseUrl);
		const existing = Object.hasOwn(existingMap, existingId) ? existingMap[existingId] : undefined;
		const pairOptions = {
			...(existing ? { existingId: existing.id } : {}),
			...(existing?.publicKey ? { expectedPublicKey: existing.publicKey } : {}),
		};
		const paired = isNative
			? await pairNativeEnvironment(rawUrl, pairOptions)
			: await pairHttpEnvironment(rawUrl, pairOptions);
		await update<Record<string, StoredEnvironment>>('environments', {}, (current) => ({
			...current,
			[paired.id]: paired,
		}));
		return storedToListedEnvironment(paired);
	},
	'unpair-environment': async (message) => {
		const id = (message as { id?: unknown }).id;
		if (typeof id !== 'string' || !isSafeRecordKey(id)) {
			throw new EnvironmentError('environment-not-found', 'Invalid environment id.', 'DataError');
		}
		let removedOrigin: string | undefined;
		await update<Record<string, StoredEnvironment>>('environments', {}, (current) => {
			if (!Object.hasOwn(current, id)) {
				return current;
			}
			removedOrigin = current[id]?.origin;
			const next = { ...current };
			delete next[id];
			return next;
		});
		await deleteEnvSessions((session) => session.id === id);
		await notifyTabsEnvRevoked({ envId: id });
		if (removedOrigin && !isNativeEnvironmentUrl(removedOrigin)) {
			void maybeRevokeUnusedOriginPermission(removedOrigin).catch(() => {});
		}
		return null;
	},
	'probe-environment': async (message): Promise<ListedEnvironment> => {
		const id = (message as { id?: unknown }).id;
		if (typeof id !== 'string' || !isSafeRecordKey(id)) {
			throw new EnvironmentError('environment-not-found', 'Invalid environment id.', 'DataError');
		}
		if (id === 'fence') {
			const list = await buildListedEnvironments(await localEnvironments(), true);
			return list[0]!;
		}
		if (id === 'browser') {
			const list = await buildListedEnvironments(await localEnvironments());
			return list[1]!;
		}
		const envs = await localEnvironments();
		const stored = Object.hasOwn(envs, id) ? envs[id] : undefined;
		if (!stored) {
			throw new EnvironmentError('environment-not-found', `Environment "${id}" is not paired.`, 'NotFoundError');
		}
		const isNative = isNativeEnvironmentUrl(stored.url);
		if (stored.publicKey) {
			if (isNative) {
				await verifyNativeEnvironmentChallenge(stored.url, stored.origin, stored.surfaceHash, stored.publicKey);
			} else {
				await verifyEnvironmentChallenge(stored.url, stored.origin, stored.surfaceHash, stored.publicKey);
			}
		}
		const boundary = isNative ? await probeNativeEnvironment(stored.url) : await probeHttpEnvironment(stored.url);
		let committed: StoredEnvironment | undefined;
		await update<Record<string, StoredEnvironment>>('environments', {}, (current) => {
			const live = Object.hasOwn(current, id) ? current[id] : undefined;
			if (!live) {
				throw new EnvironmentError('environment-not-found', `Environment "${id}" is no longer paired.`, 'NotFoundError');
			}
			if (
				live.url !== stored.url ||
				live.origin !== stored.origin ||
				live.publicKey !== stored.publicKey ||
				live.surfaceHash !== stored.surfaceHash ||
				live.kind !== stored.kind
			) {
				throw new EnvironmentError('environment-changed', `Environment "${id}" changed while probing.`, 'InvalidStateError');
			}
			const next: StoredEnvironment = {
				...live,
				boundary,
				updatedAt: new Date().toISOString(),
				...(live.kind === 'client-native' || boundary.level === 'not-earned'
					? { tierXConfirmed: live.tierXConfirmed === true }
					: {}),
			};
			committed = next;
			return { ...current, [id]: next };
		});
		return storedToListedEnvironment(committed!);
	},
	'confirm-environment-tierx': async (message): Promise<ListedEnvironment> => {
		const id = (message as { id?: unknown }).id;
		if (typeof id !== 'string' || !isSafeRecordKey(id)) {
			throw new EnvironmentError('environment-not-found', 'Invalid environment id.', 'DataError');
		}
		let committed: StoredEnvironment | undefined;
		await update<Record<string, StoredEnvironment>>('environments', {}, (current) => {
			const live = Object.hasOwn(current, id) ? current[id] : undefined;
			if (!live) {
				throw new EnvironmentError('environment-not-found', `Environment "${id}" is not paired.`, 'NotFoundError');
			}
			const next: StoredEnvironment = {
				...live,
				tierXConfirmed: true,
				updatedAt: new Date().toISOString(),
			};
			committed = next;
			return { ...current, [id]: next };
		});
		return storedToListedEnvironment(committed!);
	},
};

async function fromOptions<M extends OptionsMessage>(
	message: M,
	now: number = Date.now(),
	senderIncognito = false,
): Promise<OptionsReplies[M['type']]> {
	const type = message.type;
	if (typeof type !== 'string' || !Object.hasOwn(optionsHandlers, type)) {
		throw new Error('Unknown message.');
	}
	const handler = optionsHandlers[type] as unknown as (msg: M, now: number, senderIncognito?: boolean) => Promise<OptionsReplies[M['type']]>;
	return handler(message, now, senderIncognito);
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
				const safeTab = snapshotSenderTab(rawSenderTab);
				return { ok: true, value: await fromOptions(message as OptionsMessage, Date.now(), Boolean(safeTab?.incognito)) };
			}
			throw new Error('Refused.');
		}
		// A content script in a top-level page; the URL is the browser's, not something the page says.
		const rawContentType = (message as { type?: unknown }).type;
		if (typeof rawContentType === 'string' && (rawContentType.startsWith('bridge-') || rawContentType.startsWith('env-')) && senderFrameId !== 0) {
			throw new BridgeError('NotAllowedError', 'graft_not_allowed', 'Page bridge is only available in top-level frames.');
		}
		if (!rawSenderTab || senderFrameId !== 0 || !senderUrl) {
			throw new Error('Refused.');
		}
		const safeContentTab = snapshotSenderTab(rawSenderTab);
		if (!safeContentTab) {
			throw new Error('Refused.');
		}
		// In Chromium MV3, `sender.tab.url` tracks same-document `history.pushState` navigations on the
		// top-level frame while `sender.url` may remain on the initial committed document URL.
		const senderOrigin = parseWebOrigin(senderUrl);
		const effectiveUrl =
			senderOrigin && typeof safeContentTab.url === 'string' && sameOrigin(safeContentTab.url, senderOrigin)
				? safeContentTab.url
				: senderUrl;
		return { ok: true, value: await fromContent(rawContentType, message as ContentMessage, effectiveUrl, safeContentTab) };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
			...(error instanceof BridgeError
				? { code: error.code, errorName: error.errorName }
				: error instanceof EnvironmentError
					? { code: error.code, errorName: error.errorName ?? bridgeErrorNameForCode(error.code) }
					: error instanceof GuardError
						? { code: error.code, errorName: bridgeErrorNameForCode(error.code) }
						: error instanceof DOMException
							? {
									...(error.message.includes('graft_not_allowed') ? { code: 'graft_not_allowed' } : {}),
									errorName: error.name,
								}
							: error instanceof OfferError
								? { code: error.code }
								: error instanceof CallError
									? { code: error.code }
									: {}),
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
	localSiteSurfaces,
	incognitoSiteSurfaces,
	syncDynamicContentScripts,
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
