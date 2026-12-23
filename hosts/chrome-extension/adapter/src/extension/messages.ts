import type { Surface, TriggerRun } from '@swissspidy/graft-core';
import type { ViewNode } from '../host/a2ui.ts';
import type { Activity } from '../host/activity.ts';
import type { OfferErrorCode, OfferKind, OfferProblem } from '../host/offers.ts';
import type { Anchor } from '../host/surface.ts';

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
	| { type: 'act'; id: string; key: string; state?: Record<string, unknown> }
	| { type: 'anchor'; slot: string; status: 'moved' | 'broken'; reason: string };

export type PanelMessage =
	| { type: 'panel-mounts' }
	| { type: 'panel-render'; id: string; state?: Record<string, unknown> }
	| { type: 'panel-act'; id: string; key: string; state?: Record<string, unknown> }
	| { type: 'panel-offers'; tabId?: number }
	| { type: 'panel-offer-add'; tabId: number; kind: OfferKind; url: string; integrity: string };

export type AuthoringProvider = 'gemini' | 'anthropic' | 'openai';

export interface AuthoringConfig {
	provider: AuthoringProvider;
	model: string;
	apiKey: string;
}

export type OptionsMessage =
	| { type: 'list' }
	| { type: 'surfaces' }
	| { type: 'install-bundle'; bundle: unknown }
	| { type: 'remove'; id: string }
	| { type: 'authoring-config' }
	| { type: 'save-authoring-config'; config: Partial<AuthoringConfig> }
	| { type: 'approve'; id: string; specHash?: string; buildHash?: string }
	| { type: 'revoke'; id: string }
	| { type: 'activity' }
	| { type: 'undo'; entry: string }
	| { type: 'trigger'; id: string; trigger: string; op: 'pause' | 'resume' | 'run' | 'dry-run' }
	| { type: 'pause-all'; paused: boolean }
	| { type: 'safe-mode'; on: boolean }
	| { type: 'preview'; id: string; on: boolean };

export type PageMessage = PanelMessage | OptionsMessage;

export interface MountInfo {
	id: string;
	title: string;
	slot: string;
	anchor: Anchor;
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
}

/** A `<link rel="graft-spec|graft-bundle">` discovered on the active page (ADR 0021). */
export interface SiteOfferInfo {
	kind: OfferKind;
	url: string;
	integrity: string;
	title?: string;
	error?: OfferProblem;
	/** Whether this exact offer is already added for this origin. */
	installed?: { id: string; status: 'pending' | 'approved' };
}

export interface PanelOffersReply {
	tabId?: number;
	origin?: string;
	offers: SiteOfferInfo[];
	/** True when safe mode suppresses site-offer discovery and installation. */
	safeMode?: boolean;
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
	status: 'pending' | 'already-pending' | 'already-approved';
}

export interface RenderReply {
	view: ViewNode[];
	state: Record<string, unknown>;
	notice?: { tone: 'success' | 'error'; text: string };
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
	/** For a site-offered customization (ADR 0021): the offering origin it is scoped to. */
	origin?: string;
	/** For a site-offered customization: compiled locally from the spec, or a site-supplied bundle. */
	buildSource?: 'compiled' | 'bundle';
	slot: string;
	permissions: Array<{ scope: string; title: string }>;
	criteria: Array<{ text: string; checks: string[] }>;
	approved: boolean;
	/** Why it is not served, if it is not. */
	blocked?: string;
	/** For a verified customization waiting for approval: what a preview would read, for how long, and until when it runs if it does. */
	preview?: { reads: string[]; minutes: number; until?: string };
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
	/** Without the raw inputs, which stay in the service worker for Undo. */
	activity: Array<Omit<Activity, 'input' | 'undo'> & { undo?: { capability: string; done?: string; error?: string }; canUndo: boolean; text: string }>;
	runs: RunRecord[];
	paused: boolean;
	safeMode: boolean;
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
	'install-bundle': { id: string; title: string };
	remove: null;
	'authoring-config': AuthoringConfig;
	'save-authoring-config': AuthoringConfig;
	approve: null;
	revoke: null;
	activity: ActivityReply;
	undo: null;
	trigger: RunRecord | null;
	'pause-all': null;
	'safe-mode': null;
	preview: null;
}

export type Reply<T> = { ok: true; value: T } | { ok: false; error: string; code?: OfferErrorCode };
