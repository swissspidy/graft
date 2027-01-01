import type { Build, Check, HealthReport, Surface, TriggerRun, UpgradeOutcome, UpgradeStep } from '@swissspidy/graft-core';
import type { ViewNode } from '../host/a2ui.ts';
import type { Activity } from '../host/activity.ts';
import type { StagedUpdateReason } from '../host/gateway.ts';
import type { OfferKind, OfferOrSurfaceErrorCode, OfferProblem, StagedCompileIntent } from '../host/offers.ts';
import type { Anchor } from '../host/surface.ts';
import type { EnvDescriptor, EnvHandleMetadata, EnvRequestOptions, ListedEnvironment } from '../host/environments.ts';

/**
 * Messages between the content script, the extension's pages (options,
 * side panel) and the service worker. Content scripts only ever name a
 * customization, a button key and the state they were given; the service
 * worker decides the rest. The extension's own pages may also approve,
 * undo and control triggers, which no content script can.
 */

export type ContentMessage =
	| { type: 'mounts' }
	| { type: 'render'; id: string; state?: Record<string, unknown> }
	| { type: 'act'; id: string; key: string; state?: Record<string, unknown>; userActivated?: boolean }
	| { type: 'anchor'; slot: string; status: 'moved' | 'broken'; reason: string }
	| { type: 'bridge-list' }
	| { type: 'bridge-connect'; namespace: string }
	| { type: 'bridge-call'; namespace: string; method: string; input?: unknown; userActivated: boolean }
	| { type: 'env-list' }
	| { type: 'env-get'; envId: string; namespace: string }
	| { type: 'env-request'; options?: EnvRequestOptions; userActivated: boolean }
	| { type: 'env-call'; sessionId: string; envId: string; namespace: string; method: string; input?: unknown; userActivated: boolean }
	| { type: 'env-close'; sessionId: string };

export type { EnvDescriptor, EnvHandleMetadata, EnvRequestOptions, ListedEnvironment };

/** Public descriptor for one method of an approved `page-bridge` namespace (secret-free). */
export interface BridgeMethodDescriptor {
	description?: string;
	input: unknown;
	output: unknown;
	guards?: {
		cooldownMs?: number;
		rateLimit?: { maxCalls: number; windowMs: number };
		userActivation?: boolean;
	};
}

/** Public metadata returned by `navigator.graft.list()` for one approved namespace (secret-free). */
export interface BridgeNamespaceInfo {
	namespace: string;
	title: string;
	methods: Record<string, BridgeMethodDescriptor>;
}

/** Handshake reply returned by `bridge-connect`. */
export interface BridgeConnectReply {
	namespace: string;
	methods: string[];
}

export type PanelMessage =
	| { type: 'panel-mounts'; tabId?: number }
	| { type: 'panel-render'; id: string; tabId?: number; state?: Record<string, unknown> }
	| { type: 'panel-act'; id: string; key: string; tabId?: number; state?: Record<string, unknown>; userActivated?: boolean }
	| { type: 'panel-offers'; tabId?: number }
	| { type: 'panel-offer-add'; tabId: number; kind: 'spec' | 'bundle'; url: string; integrity: string }
	| { type: 'panel-surface-enable'; tabId: number; url: string; integrity: string };

export type AuthoringProvider = 'gemini' | 'anthropic' | 'openai';

export interface AuthoringConfig {
	provider: AuthoringProvider;
	model: string;
	apiKey: string;
	/** Optional trustworthy (https or loopback http) provider API base URL override. */
	baseUrl?: string;
}

export interface ManagedPolicy {
	disableSiteOffers: boolean;
	safeMode: boolean;
}

export interface BuildCacheStats {
	entries: number;
	bytes: number;
	limit: number;
	maxBytes: number;
}

export interface CustomizationSourceReply {
	id: string;
	title: string;
	source: string;
	specHash: string;
	buildHash?: string;
	origin?: string;
	host?: 'chrome' | 'browser';
	surfaceHash?: string;
	buildSource?: 'compiled' | 'bundle';
	incognito?: boolean;
	permissions: Array<{ scope: string; title: string }>;
	criteria: Array<{ id: string; text: string }>;
	checks: Check[];
	previousBuild: Build;
}

export interface ListedSiteSurface {
	origin: string;
	title: string;
	url: string;
	integrity: string;
	hash: string;
	hostVersion: string;
	basePath?: string;
	enabled: boolean;
	hasHostPermission: boolean;
	loopback: boolean;
	incognito?: boolean;
	slots: Array<{ id: string; title: string }>;
	capabilitiesCount: number;
	scopesCount: number;
	addedAt: string;
	updatedAt: string;
	pendingUpdate?: {
		hash: string;
		hostVersion: string;
		title: string;
		url: string;
		integrity: string;
		detectedAt: string;
		/** Number of installed app: customizations on this origin that must be migrated or removed before applying directly. */
		blockingCustomizations?: number;
	};
}

export interface PanelSurfaceEnableReply {
	origin: string;
	title: string;
	hash: string;
	hostVersion: string;
	enabled: boolean;
	needsHostPermission: boolean;
	status: 'enabled' | 'pending-permission' | 'already-enabled' | 'update-staged';
}

export type CheckSiteSurfaceUpdateReply =
	| { status: 'up-to-date'; message: string }
	| { status: 'updated'; message: string; hash: string; hostVersion: string; upgradedIds: string[]; stagedIds: string[] }
	| { status: 'needs-visit'; message: string };

export type CheckSiteUpdateReply =
	| { status: 'up-to-date'; message: string }
	| { status: 'already-staged'; message: string }
	| { status: 'update-available'; message: string; offer: { kind: OfferKind; url: string; integrity: string; title?: string }; tabId: number }
	| { status: 'staged' | 'pending'; message: string; id: string; title: string; cached: boolean }
	| { status: 'needs-compile'; message: string; compileToken: string; title: string; origin: string }
	| { status: 'needs-visit'; message: string };

export interface UpgradeCustomizationReply {
	outcome: UpgradeOutcome;
	grantPreserved: boolean;
	staged?: boolean;
	needsRegenerate?: boolean;
	extraScopes?: string[];
	extraTriggerScopes?: Record<string, string[]>;
	changes: string[];
	path: UpgradeStep[];
}

export type OptionsMessage =
	| { type: 'list' }
	| { type: 'surfaces' }
	| { type: 'site-surfaces' }
	| { type: 'enable-site-surface'; origin: string; expectedHash?: string; incognito?: boolean }
	| { type: 'disable-site-surface'; origin: string; incognito?: boolean }
	| { type: 'remove-site-surface'; origin: string; incognito?: boolean }
	| { type: 'check-site-surface-update'; origin: string; incognito?: boolean }
	| { type: 'apply-site-surface-update'; origin: string; expectedHash?: string; incognito?: boolean }
	| { type: 'install-bundle'; bundle: unknown }
	| { type: 'remove'; id: string; incognito?: boolean }
	| { type: 'authoring-config' }
	| { type: 'save-authoring-config'; config: Partial<AuthoringConfig> }
	| { type: 'approve'; id: string; specHash?: string; buildHash?: string; persistLoopback?: boolean; incognito?: boolean }
	| { type: 'revoke'; id: string; incognito?: boolean }
	| { type: 'activity' }
	| { type: 'health' }
	| { type: 'undo'; entry: string; incognito?: boolean }
	| { type: 'trigger'; id: string; trigger: string; op: 'pause' | 'resume' | 'run' | 'dry-run' }
	| { type: 'pause-all'; paused: boolean }
	| { type: 'safe-mode'; on: boolean }
	| { type: 'preview'; id: string; on: boolean; incognito?: boolean }
	| { type: 'get-compile-intent'; token: string }
	| { type: 'discard-compile-intent'; token: string }
	| { type: 'commit-site-compile'; token: string; bundle: unknown }
	| { type: 'get-customization-source'; id: string; incognito?: boolean }
	| { type: 'rebuild-site-customization'; id: string; incognito?: boolean; bundle?: unknown; useCache?: boolean }
	| { type: 'approve-staged'; id: string; specHash: string; buildHash: string; persistLoopback?: boolean; incognito?: boolean }
	| { type: 'discard-staged'; id: string; incognito?: boolean }
	| { type: 'rollback'; id: string; incognito?: boolean }
	| { type: 'check-site-update'; id: string; incognito?: boolean; stage?: boolean }
	| { type: 'upgrade-customization'; id: string; incognito?: boolean; bundle?: unknown; expectedSpecHash?: string; expectedBuildHash?: string }
	| { type: 'build-cache-stats' }
	| { type: 'clear-build-cache' }
	| { type: 'environments' }
	| { type: 'pair-environment'; url: string }
	| { type: 'unpair-environment'; id: string }
	| { type: 'probe-environment'; id: string }
	| { type: 'confirm-environment-tierx'; id: string };

export type PageMessage = PanelMessage | OptionsMessage;

export interface MountInfo {
	id: string;
	title: string;
	slot: string;
	anchor: Anchor;
	/** Content hash of the verified build currently mounted, so views refresh on upgrade or rollback. */
	buildHash?: string;
	/** A preview: read-only until it is approved. */
	preview?: boolean;
}

export interface PanelInfo {
	id: string;
	title: string;
	preview?: boolean;
	/** For a site-offered customization (ADR 0021): the origin that offered it. */
	origin?: string;
	/** Content hash of the verified build currently mounted, so views reset if replaced. */
	buildHash?: string;
	/** True for ephemeral private-window site installs. */
	incognito?: boolean;
	/** Whether the grant is session-only (loopback default / incognito) or persistent. */
	grantScope?: 'persistent' | 'session';
	/** True when an update is staged waiting for review on the options page. */
	hasStagedUpdate?: boolean;
}

export interface PanelMountsReply {
	/** Origin of the active web tab, if any (for partitioning "This site" vs "Other sites"). */
	activeOrigin?: string;
	mounts: PanelInfo[];
}

/** A `<link rel="graft-surface|graft-spec|graft-bundle">` discovered on the active page (ADRs 0021 & 0024). */
export interface SiteOfferInfo {
	kind: OfferKind;
	url: string;
	integrity: string;
	title?: string;
	error?: OfferProblem;
	/** Whether this offer (or an earlier/staged version of it) is already added for this origin. */
	installed?: { id: string; status: 'pending' | 'approved' | 'update-available' | 'staged'; hasStaged?: boolean };
	/** For `kind === 'surface'`: current enablement state of the origin's declared app surface. */
	surfaceStatus?: 'not-added' | 'disabled' | 'enabled' | 'update-available';
}

export interface PanelOffersReply {
	tabId?: number;
	origin?: string;
	offers: SiteOfferInfo[];
	/** True when safe mode suppresses site-offer discovery and installation. */
	safeMode?: boolean;
	/** True when enterprise managed policy disables site-offered customizations. */
	policyDisabled?: boolean;
	/** True when the extension needs `activeTab` (toolbar click) to inspect this tab. */
	needsPermission?: boolean;
	/** Whether an AI provider API key is configured (boolean only; never the key). */
	hasModel?: boolean;
	error?: OfferProblem;
}

export interface PanelOfferAddReply {
	id: string;
	title: string;
	origin: string;
	specHash: string;
	buildSource: 'compiled' | 'bundle';
	cached: boolean;
	status: 'pending' | 'already-pending' | 'already-approved' | 'staged' | 'needs-compile';
	/** Short-lived `storage.session` token opened on `options.html?compileOffer=<token>` on cache miss. */
	compileToken?: string;
}

export interface RenderReply {
	view: ViewNode[];
	state: Record<string, unknown>;
	notice?: { tone: 'success' | 'error'; text: string };
	/** Content hash of the verified build that produced this reply, when known. */
	buildHash?: string;
}

/** A trigger as the options page lists it. */
export interface ListedTrigger {
	id: string;
	/** "every day", in words. */
	when: string;
	limit: number;
	/** The permissions approved for it, in words. */
	may: string[];
	/** Why it does not run, when it does not (waiting for approval, paused, ...). */
	blocked?: string;
	/** Safe mode is all that stops it: a dry run still works. */
	safeMode?: boolean;
	paused?: string;
	lastRun?: string;
	nextRun?: string;
}

export interface ListedStagedTrigger {
	id: string;
	/** "every day", in words. */
	when: string;
	limit: number;
	/** Scopes and plain-language descriptions that approving this staged update grants to the trigger. */
	permissions: Array<{ scope: string; title: string }>;
	/** Plain-language descriptions (matches `ListedTrigger.may`). */
	may: string[];
}

export interface ListedStaged {
	title: string;
	specHash: string;
	buildHash?: string;
	buildSource: 'compiled' | 'bundle';
	reason: StagedUpdateReason;
	stagedAt: string;
	/** Display title of the staged update's mount slot. */
	slot?: string;
	/** Raw slot id of the staged update (e.g. `'side-panel'`, `'page-bridge'`). */
	slotId?: string;
	/** For staged `page-bridge` updates: the `navigator.graft` namespace it will expose. */
	bridgeNamespace?: string;
	/** For staged `page-bridge` updates: declared method summaries exposed if approved. */
	bridgeMethods?: Array<{ name: string; description: string }>;
	/** True when the staged update targets `page-bridge` and still lacks MV3 host permission for its origin. */
	needsHostPermission?: boolean;
	permissions: Array<{ scope: string; title: string }>;
	/** Browser optional_permissions required by the staged update's scopes. */
	optionalPermissions?: string[];
	/** Subset of `optionalPermissions` not yet granted by the browser. */
	missingOptionalPermissions?: string[];
	/** Present when the staged update declares or implements any triggers, so humans review trigger permissions before approving. */
	triggers?: ListedStagedTrigger[];
	criteria: Array<{ text: string; checks: string[] }>;
	/** True when this widening staged update is approved and waiting for sibling customizations to finish updating before atomic promotion. */
	waitingForSiblings?: boolean;
}

export interface ListedUpgrade {
	reason: 'outdated-format' | 'surface-changed';
	canAutoReverify: boolean;
	changes: string[];
	summary: string;
}

/** A customization as the options page lists it. */
export interface Listed {
	id: string;
	/** Hash of the spec version currently shown on the options page (binds Approve to what was reviewed). */
	specHash: string;
	/** Content hash of the verified build currently shown (prevents approving a swapped build of the same spec). */
	buildHash?: string;
	title: string;
	/** Where it came from. */
	from: string;
	/** Namespace distinguishing site-offered (`site`), site-declared app (`app`), user, and packaged entries. */
	namespace?: 'site' | 'app' | 'user' | 'packaged';
	/** Target host of this customization (`chrome` or `browser`). */
	host?: 'chrome' | 'browser';
	/** For a site-offered or site-declared customization: the offering/declaring origin it is scoped to. */
	origin?: string;
	/** For a site-offered customization: compiled locally from the spec, or a site-supplied bundle. */
	buildSource?: 'compiled' | 'bundle';
	/** True when a matching locally compiled build already exists in `buildCache` (for explicit user choice, never silent swap). */
	hasCachedCompiled?: boolean;
	/** Whether the grant is session-only (loopback default / incognito) or persistent. */
	grantScope?: 'persistent' | 'session';
	/** True when installed inside a private/incognito window (session-only). */
	incognito?: boolean;
	/** True when `origin` is a loopback origin (`127.0.0.0/8`, `localhost`, `[::1]`). */
	loopback?: boolean;
	slot: string;
	/** Raw slot id (e.g. `'side-panel'`, `'page-bridge'`). */
	slotId?: string;
	/** For `page-bridge` customizations: the approved `navigator.graft` namespace. */
	bridgeNamespace?: string;
	/** For `page-bridge` customizations: declared method summaries shown on options.html. */
	bridgeMethods?: Array<{ name: string; description: string }>;
	/** True when an approved `page-bridge` customization still lacks MV3 host permission for its origin. */
	needsHostPermission?: boolean;
	permissions: Array<{ scope: string; title: string }>;
	/** Browser optional_permissions required by this customization's scopes. */
	optionalPermissions?: string[];
	/** Subset of `optionalPermissions` not yet granted by the browser. */
	missingOptionalPermissions?: string[];
	criteria: Array<{ text: string; checks: string[] }>;
	/** Non-blocking check-strength audit warnings surfaced to the reviewer before approval (ADR 0025). */
	checkAudit?: Array<{ code: string; message: string }>;
	approved: boolean;
	/** Why it is not served, if it is not. */
	blocked?: string;
	/** For a verified customization waiting for approval: what a preview would read, for how long, and until when it runs if it does. */
	preview?: { reads: string[]; minutes: number; until?: string };
	/** Pending update staged alongside an approved customization (ADR 0021 Q10). */
	staged?: ListedStaged;
	/** True when a previous approved version is available for one-step rollback. */
	hasPrevious?: boolean;
	previousTitle?: string;
	previousBuildSource?: 'compiled' | 'bundle';
	/** Present when the installed build needs an ADR 0019 format upgrade or surface-hash upgrade. */
	upgrade?: ListedUpgrade;
	triggers: ListedTrigger[];
	/** Who its triggers act as, in words. */
	identity?: string;
}

/** One run of a trigger, as the extension records it. */
export interface RunRecord {
	at: string;
	customization: string;
	title: string;
	trigger: string;
	how: 'schedule' | 'event' | 'manual' | 'dry-run';
	run: TriggerRun;
}

/** The activity page of the options page: newest first. */
export interface ActivityReply {
	/** Without the raw inputs or precondition payloads, which stay in the service worker for Undo. */
	activity: Array<
		Omit<Activity, 'input' | 'undo'> & {
			undo?: { capability: string; done?: string; error?: string; hasPrecondition?: boolean };
			canUndo: boolean;
			text: string;
		}
	>;
	runs: RunRecord[];
	paused: boolean;
	safeMode: boolean;
	/** Managed enterprise policy currently enforced by the browser, if any. */
	policy?: ManagedPolicy;
}

/** What the service worker noticed about the app drifting from its surface. */
export interface DriftEvent {
	at: string;
	kind: 'slot' | 'capability';
	symbol: string;
	url: string;
	details: string[];
}

export interface OptionsReplies {
	list: Listed[];
	surfaces: Surface[];
	'site-surfaces': ListedSiteSurface[];
	'enable-site-surface': ListedSiteSurface;
	'disable-site-surface': ListedSiteSurface;
	'remove-site-surface': null;
	'check-site-surface-update': CheckSiteSurfaceUpdateReply;
	'apply-site-surface-update': ListedSiteSurface;
	'install-bundle': { id: string; title: string };
	remove: null;
	'authoring-config': AuthoringConfig;
	'save-authoring-config': AuthoringConfig;
	approve: null;
	revoke: null;
	activity: ActivityReply;
	health: HealthReport;
	undo: null;
	trigger: RunRecord | null;
	'pause-all': null;
	'safe-mode': null;
	preview: null;
	'get-compile-intent': StagedCompileIntent | null;
	'discard-compile-intent': null;
	'commit-site-compile': PanelOfferAddReply;
	'get-customization-source': CustomizationSourceReply;
	'rebuild-site-customization': { id: string; title: string; status: 'updated' | 'staged' };
	'approve-staged': null;
	'discard-staged': null;
	rollback: null;
	'check-site-update': CheckSiteUpdateReply;
	'upgrade-customization': UpgradeCustomizationReply;
	'build-cache-stats': BuildCacheStats;
	'clear-build-cache': { cleared: number };
	environments: ListedEnvironment[];
	'pair-environment': ListedEnvironment;
	'unpair-environment': null;
	'probe-environment': ListedEnvironment;
	'confirm-environment-tierx': ListedEnvironment;
}

export type Reply<T> = { ok: true; value: T } | { ok: false; error: string; code?: OfferOrSurfaceErrorCode | string; errorName?: string };
