import { hashSurface, type Capability, type JsonSchema, type Scope, type Slot, type Surface, type SurfaceTriggers } from '@swissspidy/graft-core';
import { undoProblems, type Undo } from '../host/undo.ts';

/**
 * The browser itself as a Graft host (`host: chrome`): customizations of
 * the person's browser rather than of an app in it. Where an app surface
 * (../host/surface.ts) is described from the outside and kept honest by
 * probing, this one is the extension's own code: the capabilities are
 * functions over `chrome.tabs` (./tabs.ts), the one slot is the
 * extension's side panel, and its scopes map to the Chrome permissions the
 * manifest asks for. It changes only when the extension does, so it is
 * generated like the WordPress surface, not observed.
 *
 * There are no audiences: a browser profile has one person. Triggers run
 * as that person's extension, with the grant approved for each trigger.
 */

export const CHROME = 'chrome';

/** Which browser function a capability runs. */
export interface TabsBinding {
	api:
		| 'tabs.list'
		| 'tabs.close'
		| 'tabs.open'
		| 'tabs.focus'
		| 'tab-groups.list'
		| 'tab-groups.group'
		| 'tab-groups.ungroup'
		| 'bookmarks.list'
		| 'bookmarks.create'
		| 'bookmarks.remove'
		| 'idle.state'
		| 'notifications.notify'
		| 'reading-list.list'
		| 'reading-list.add'
		| 'reading-list.remove'
		| 'history.search'
		| 'storage.get'
		| 'storage.set'
		| 'storage.delete'
		| 'page.context'
		| 'ai.classify'
		| 'ai.extract'
		| 'ai.summarize';
	undo?: Undo;
}

/** The host-defined part of the browser surface (`surface.model`). */
export interface BrowserModel {
	/** Chrome permissions each scope needs; the manifest asks for them at install time. */
	permissions: Record<string, string[]>;
	/** Optional browser permissions requested on approval and checked via permissions.contains before calling. */
	optionalPermissions?: Record<string, string[]>;
	/** The extension page each owned slot is drawn in. */
	pages: Record<string, string>;
}

const GROUP_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'] as const;
const IDLE_THRESHOLD_BUCKETS = ['1m', '5m', '15m', '60m'] as const;
const IDLE_BUCKETS = ['active', '1-5m', '5-15m', '15m+'] as const;
const HISTORY_RANGE_BUCKETS = ['today', 'week', 'month'] as const;
const HISTORY_RECENCY_BUCKETS = ['today', 'this-week', 'this-month', 'older'] as const;
const HISTORY_VISIT_BUCKETS = ['1', '2-5', '6-20', '20+'] as const;
const STORAGE_KEY_PATTERN = '^[a-zA-Z0-9._-]{1,64}$';

const tab: JsonSchema = {
	type: 'object',
	properties: {
		id: { type: 'integer' },
		title: { type: 'string' },
		url: { type: 'string' },
		pinned: { type: 'boolean' },
		active: { description: 'Whether it is the tab shown in its window.', type: 'boolean' },
		lastUsed: { description: 'When the person last had it in front of them (ISO 8601), or null when Chrome does not know.', type: ['string', 'null'] },
	},
	required: ['id', 'title', 'url', 'pinned', 'active', 'lastUsed'],
	additionalProperties: false,
};

const tabId = { type: 'object', properties: { id: { type: 'integer', minimum: 0 } }, required: ['id'], additionalProperties: false } as const;

const tabGroup: JsonSchema = {
	type: 'object',
	properties: {
		id: { type: 'integer' },
		title: { type: 'string' },
		color: { type: 'string', enum: [...GROUP_COLORS] },
		collapsed: { type: 'boolean' },
	},
	required: ['id', 'title', 'color', 'collapsed'],
	additionalProperties: false,
};

const bookmark: JsonSchema = {
	type: 'object',
	properties: {
		id: { type: 'string' },
		title: { type: 'string' },
		url: { type: 'string' },
		parentId: { type: ['string', 'null'] },
	},
	required: ['id', 'title', 'url', 'parentId'],
	additionalProperties: false,
};

const bookmarkSummary: JsonSchema = {
	type: 'object',
	properties: {
		id: { type: 'string' },
		title: { type: 'string' },
		url: { type: 'string' },
	},
	required: ['id', 'title', 'url'],
	additionalProperties: false,
};

const readingListItem: JsonSchema = {
	type: 'object',
	properties: {
		title: { type: 'string' },
		url: { type: 'string' },
		hasBeenRead: { type: 'boolean' },
	},
	required: ['title', 'url', 'hasBeenRead'],
	additionalProperties: false,
};

const historyEntry: JsonSchema = {
	type: 'object',
	properties: {
		title: { type: 'string' },
		urlPath: { type: 'string' },
		lastVisitedBucket: { type: 'string', enum: [...HISTORY_RECENCY_BUCKETS] },
		visitCountBucket: { type: 'string', enum: [...HISTORY_VISIT_BUCKETS] },
	},
	required: ['title', 'urlPath', 'lastVisitedBucket', 'visitCountBucket'],
	additionalProperties: false,
};

const AI_GUARDS = {
	userActivation: true,
	previewable: false,
	cooldownMs: 1_500,
	rateLimit: { maxCalls: 20, windowMs: 3_600_000 },
	timeoutMs: 30_000,
	maxOutputBytes: 16_384,
	maxConcurrency: 1,
} as const;

const capabilities: Record<string, Capability & { binding: TabsBinding }> = {
	'tabs.list': {
		kind: 'read',
		description: 'The open tabs of every window, least recently used first; optionally only pinned or unpinned ones, or only those not used for more than a number of days.',
		input: {
			type: 'object',
			properties: {
				pinned: { type: 'boolean' },
				unusedForDays: { description: 'Only tabs last used more than this many days ago; a tab in front of its window is in use.', type: 'integer', minimum: 1, maximum: 365 },
			},
			additionalProperties: false,
		},
		output: { type: 'object', properties: { tabs: { type: 'array', items: tab } }, required: ['tabs'], additionalProperties: false },
		scopes: ['tabs:read'],
		binding: { api: 'tabs.list' },
	},
	'tabs.close': {
		kind: 'write',
		description: 'Closes a tab. Answers with the tab as it was, so it can be opened again.',
		input: tabId,
		output: tab,
		scopes: ['tabs:write'],
		binding: { api: 'tabs.close', undo: { capability: 'tabs.open', input: { url: { output: '/url' } } } },
	},
	'tabs.open': {
		kind: 'write',
		description: 'Opens a web page (http or https) in a new tab, in the background.',
		input: {
			type: 'object',
			properties: { url: { type: 'string', pattern: '^https?://', maxLength: 2048 } },
			required: ['url'],
			additionalProperties: false,
		},
		output: tab,
		scopes: ['tabs:write'],
		binding: { api: 'tabs.open' },
	},
	'tabs.focus': {
		kind: 'write',
		description: 'Brings a tab to the front of its window.',
		input: tabId,
		output: tab,
		scopes: ['tabs:write'],
		binding: { api: 'tabs.focus' },
	},
	'tab-groups.list': {
		kind: 'read',
		description: 'The tab groups open across every window.',
		input: { type: 'object', properties: {}, additionalProperties: false },
		output: { type: 'object', properties: { groups: { type: 'array', items: tabGroup } }, required: ['groups'], additionalProperties: false },
		scopes: ['tab_groups:read'],
		binding: { api: 'tab-groups.list' },
	},
	'tab-groups.group': {
		kind: 'write',
		description: 'Groups open tabs into a titled, colored tab group.',
		input: {
			type: 'object',
			properties: {
				tabIds: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 1 },
				title: { type: 'string', maxLength: 100 },
				color: { type: 'string', enum: [...GROUP_COLORS] },
			},
			required: ['tabIds'],
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: {
				groupId: { type: 'integer' },
				title: { type: 'string' },
				color: { type: 'string', enum: [...GROUP_COLORS] },
			},
			required: ['groupId', 'title', 'color'],
			additionalProperties: false,
		},
		scopes: ['tab_groups:write'],
		binding: { api: 'tab-groups.group', undo: { capability: 'tab-groups.ungroup', input: { tabIds: { input: 'tabIds' } } } },
	},
	'tab-groups.ungroup': {
		kind: 'write',
		description: 'Removes tabs from their tab group.',
		input: {
			type: 'object',
			properties: {
				tabIds: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 1 },
			},
			required: ['tabIds'],
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: {
				tabIds: { type: 'array', items: { type: 'integer' } },
			},
			required: ['tabIds'],
			additionalProperties: false,
		},
		scopes: ['tab_groups:write'],
		binding: { api: 'tab-groups.ungroup' },
	},
	'bookmarks.list': {
		kind: 'read',
		description: 'Searches or lists your bookmarks.',
		input: {
			type: 'object',
			properties: {
				query: { type: 'string', maxLength: 200 },
				limit: { type: 'integer', minimum: 1, maximum: 500 },
			},
			additionalProperties: false,
		},
		output: { type: 'object', properties: { bookmarks: { type: 'array', items: bookmark } }, required: ['bookmarks'], additionalProperties: false },
		scopes: ['bookmarks:read'],
		binding: { api: 'bookmarks.list' },
	},
	'bookmarks.create': {
		kind: 'write',
		description: 'Creates a bookmark for a web page (http or https).',
		input: {
			type: 'object',
			properties: {
				title: { type: 'string', minLength: 1, maxLength: 200 },
				url: { type: 'string', pattern: '^https?://', maxLength: 2048 },
			},
			required: ['title', 'url'],
			additionalProperties: false,
		},
		output: bookmarkSummary,
		scopes: ['bookmarks:write'],
		binding: { api: 'bookmarks.create', undo: { capability: 'bookmarks.remove', input: { id: { output: '/id' } } } },
	},
	'bookmarks.remove': {
		kind: 'write',
		description: 'Removes a bookmark. Answers with the bookmark as it was, so it can be created again.',
		input: {
			type: 'object',
			properties: { id: { type: 'string', minLength: 1 } },
			required: ['id'],
			additionalProperties: false,
		},
		output: bookmarkSummary,
		scopes: ['bookmarks:write'],
		binding: { api: 'bookmarks.remove', undo: { capability: 'bookmarks.create', input: { title: { output: '/title' }, url: { output: '/url' } } } },
	},
	'idle.state': {
		kind: 'read',
		description: 'Reads your quantized presence state (active, idle, or locked) bucketed into coarse intervals without exposing exact idle seconds.',
		input: {
			type: 'object',
			properties: {
				thresholdBucket: { type: 'string', enum: [...IDLE_THRESHOLD_BUCKETS] },
			},
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: {
				state: { type: 'string', enum: ['active', 'idle', 'locked'] },
				bucket: { type: 'string', enum: [...IDLE_BUCKETS] },
				locked: { type: 'boolean' },
				thresholdBucket: { type: 'string', enum: [...IDLE_THRESHOLD_BUCKETS] },
			},
			required: ['state', 'bucket', 'locked', 'thresholdBucket'],
			additionalProperties: false,
		},
		scopes: ['presence:read'],
		guards: { rateLimit: { maxCalls: 60, windowMs: 60_000 } },
		binding: { api: 'idle.state' },
	},
	'notifications.notify': {
		kind: 'write',
		description: 'Shows a browser notification.',
		input: {
			type: 'object',
			properties: {
				title: { type: 'string', minLength: 1, maxLength: 80 },
				message: { type: 'string', minLength: 1, maxLength: 240 },
			},
			required: ['title', 'message'],
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: {
				id: { type: 'string' },
				title: { type: 'string' },
			},
			required: ['id', 'title'],
			additionalProperties: false,
		},
		scopes: ['notifications:write'],
		guards: { cooldownMs: 1_500, rateLimit: { maxCalls: 5, windowMs: 3_600_000 } },
		binding: { api: 'notifications.notify' },
	},
	'reading-list.list': {
		kind: 'read',
		description: 'Lists items in your reading list.',
		input: {
			type: 'object',
			properties: {
				hasBeenRead: { type: 'boolean' },
				limit: { type: 'integer', minimum: 1, maximum: 200 },
			},
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: { items: { type: 'array', items: readingListItem } },
			required: ['items'],
			additionalProperties: false,
		},
		scopes: ['reading_list:read'],
		binding: { api: 'reading-list.list' },
	},
	'reading-list.add': {
		kind: 'write',
		description: 'Adds a page to your reading list.',
		input: {
			type: 'object',
			properties: {
				title: { type: 'string', minLength: 1, maxLength: 200 },
				url: { type: 'string', pattern: '^https?://', maxLength: 2048 },
				hasBeenRead: { type: 'boolean' },
			},
			required: ['title', 'url'],
			additionalProperties: false,
		},
		output: readingListItem,
		scopes: ['reading_list:write'],
		binding: { api: 'reading-list.add', undo: { capability: 'reading-list.remove', input: { url: { output: '/url' } } } },
	},
	'reading-list.remove': {
		kind: 'write',
		description: 'Removes a page from your reading list. Answers with the entry as it was, so it can be added again.',
		input: {
			type: 'object',
			properties: {
				url: { type: 'string', pattern: '^https?://', maxLength: 2048 },
			},
			required: ['url'],
			additionalProperties: false,
		},
		output: readingListItem,
		scopes: ['reading_list:write'],
		binding: {
			api: 'reading-list.remove',
			undo: {
				capability: 'reading-list.add',
				input: { title: { output: '/title' }, url: { output: '/url' }, hasBeenRead: { output: '/hasBeenRead' } },
			},
		},
	},
	'history.search': {
		kind: 'read',
		description: 'Searches recent browsing history with URL query strings stripped and visit counts and timestamps coarsened into buckets.',
		input: {
			type: 'object',
			properties: {
				query: { type: 'string', maxLength: 100 },
				rangeBucket: { type: 'string', enum: [...HISTORY_RANGE_BUCKETS] },
				limit: { type: 'integer', minimum: 1, maximum: 50 },
			},
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: { entries: { type: 'array', items: historyEntry } },
			required: ['entries'],
			additionalProperties: false,
		},
		scopes: ['history:read'],
		guards: { rateLimit: { maxCalls: 20, windowMs: 60_000 } },
		binding: { api: 'history.search' },
	},
	'storage.get': {
		kind: 'read',
		description: 'Reads one value from this customization’s isolated key-value storage.',
		input: {
			type: 'object',
			properties: { key: { type: 'string', pattern: STORAGE_KEY_PATTERN } },
			required: ['key'],
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: {
				key: { type: 'string' },
				value: {},
				found: { type: 'boolean' },
			},
			required: ['key', 'value', 'found'],
			additionalProperties: false,
		},
		scopes: ['state:read'],
		binding: { api: 'storage.get' },
	},
	'storage.set': {
		kind: 'write',
		description: 'Saves one JSON value (up to 4 KiB) in this customization’s isolated key-value storage.',
		input: {
			type: 'object',
			properties: {
				key: { type: 'string', pattern: STORAGE_KEY_PATTERN },
				value: {},
			},
			required: ['key', 'value'],
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: {
				key: { type: 'string' },
				value: {},
			},
			required: ['key', 'value'],
			additionalProperties: false,
		},
		scopes: ['state:write'],
		binding: { api: 'storage.set' },
	},
	'storage.delete': {
		kind: 'write',
		description: 'Deletes one key from this customization’s isolated key-value storage.',
		input: {
			type: 'object',
			properties: { key: { type: 'string', pattern: STORAGE_KEY_PATTERN } },
			required: ['key'],
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: {
				key: { type: 'string' },
				deleted: { type: 'boolean' },
			},
			required: ['key', 'deleted'],
			additionalProperties: false,
		},
		scopes: ['state:write'],
		binding: { api: 'storage.delete' },
	},
	'page.context': {
		kind: 'read',
		description: 'Reads the title, URL path, description, headings, and selected text of the active page when you click.',
		input: { type: 'object', properties: {}, additionalProperties: false },
		output: {
			type: 'object',
			properties: {
				title: { type: 'string' },
				urlPath: { type: 'string' },
				description: { type: 'string' },
				selection: { type: 'string' },
				headings: { type: 'array', items: { type: 'string' } },
			},
			required: ['title', 'urlPath', 'description', 'selection', 'headings'],
			additionalProperties: false,
		},
		scopes: ['page_context:read'],
		guards: {
			userActivation: true,
			previewable: false,
			cooldownMs: 1_500,
			rateLimit: { maxCalls: 20, windowMs: 60_000 },
			timeoutMs: 10_000,
			maxOutputBytes: 16_384,
			maxConcurrency: 1,
		},
		binding: { api: 'page.context' },
	},
	'ai.classify': {
		kind: 'read',
		description: 'Classifies text into one of a fixed set of labels using your configured AI provider.',
		input: {
			type: 'object',
			properties: {
				text: { type: 'string', minLength: 1, maxLength: 8000 },
				instruction: { type: 'string', minLength: 1, maxLength: 1000 },
				labels: { type: 'array', minItems: 2, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 80 } },
			},
			required: ['text', 'instruction', 'labels'],
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: {
				label: { type: 'string' },
				reason: { type: 'string' },
			},
			required: ['label', 'reason'],
			additionalProperties: false,
		},
		scopes: ['ai:read'],
		guards: AI_GUARDS,
		binding: { api: 'ai.classify' },
	},
	'ai.extract': {
		kind: 'read',
		description: 'Extracts named string fields from text using your configured AI provider.',
		input: {
			type: 'object',
			properties: {
				text: { type: 'string', minLength: 1, maxLength: 8000 },
				instruction: { type: 'string', minLength: 1, maxLength: 1000 },
				fields: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 64 } },
			},
			required: ['text', 'instruction', 'fields'],
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: {
				values: { type: 'object', additionalProperties: { type: 'string' } },
			},
			required: ['values'],
			additionalProperties: false,
		},
		scopes: ['ai:read'],
		guards: AI_GUARDS,
		binding: { api: 'ai.extract' },
	},
	'ai.summarize': {
		kind: 'read',
		description: 'Summarizes text into a short summary and bullet points using your configured AI provider.',
		input: {
			type: 'object',
			properties: {
				text: { type: 'string', minLength: 1, maxLength: 8000 },
				instruction: { type: 'string', minLength: 1, maxLength: 500 },
				format: { type: 'string', enum: ['paragraph', 'bullets'] },
				maxBullets: { type: 'integer', minimum: 1, maximum: 7 },
			},
			required: ['text'],
			additionalProperties: false,
		},
		output: {
			type: 'object',
			properties: {
				summary: { type: 'string' },
				bullets: { type: 'array', items: { type: 'string' } },
			},
			required: ['summary', 'bullets'],
			additionalProperties: false,
		},
		scopes: ['ai:read'],
		guards: AI_GUARDS,
		binding: { api: 'ai.summarize' },
	},
};

const scopes: Record<string, Scope> = {
	'tabs:read': { title: 'See the titles and addresses of your open tabs' },
	'tabs:write': { title: 'Open, close and switch between your tabs' },
	'tab_groups:read': { title: 'See your tab groups' },
	'tab_groups:write': { title: 'Group and ungroup your tabs' },
	'bookmarks:read': { title: 'Search and read your bookmarks' },
	'bookmarks:write': { title: 'Create and remove your bookmarks' },
	'presence:read': { title: 'See roughly how long your computer has been idle' },
	'notifications:write': { title: 'Show browser notifications' },
	'reading_list:read': { title: 'See items in your reading list' },
	'reading_list:write': { title: 'Add and remove items in your reading list' },
	'history:read': { title: 'Search recent pages in your browsing history without URL parameters or exact timestamps' },
	'state:read': { title: 'Read data saved by this customization' },
	'state:write': { title: 'Save and delete data for this customization' },
	'page_context:read': { title: 'Read the title, description, headings and selected text of the active page when you click' },
	'ai:read': { title: 'Run bounded AI classification, extraction, or summarization with your configured AI provider' },
};

const slots: Record<string, Slot> = {
	'side-panel': {
		kind: 'owned',
		title: 'Side panel',
		description: "The extension's side panel, which the person opens from the toolbar next to any page.",
		anchor: 'side panel',
		options: {
			type: 'object',
			properties: { title: { type: 'string', minLength: 1, maxLength: 60 } },
			required: ['title'],
			additionalProperties: false,
		},
		provides: { type: 'object', properties: {}, additionalProperties: false },
	},
	'page-bridge': {
		kind: 'owned',
		title: 'Page bridge',
		description: 'A browser-owned declarative capability bridge exposed to the offering origin on navigator.graft without generated JavaScript.',
		anchor: 'page bridge',
		options: {
			type: 'object',
			properties: {
				title: { type: 'string', minLength: 1, maxLength: 60 },
				namespace: { type: 'string', pattern: '^[a-z][a-zA-Z0-9]{1,31}$' },
			},
			required: ['title', 'namespace'],
			additionalProperties: false,
		},
		provides: { type: 'object', properties: {}, additionalProperties: false },
	},
};

const triggers: SurfaceTriggers = {
	identity: 'the extension in your browser, with only the permissions approved for each trigger',
	minInterval: 3600,
	maxPerRun: 20,
	maxEventRunsPerHour: 60,
	capabilities: [
		'tabs.list',
		'tabs.close',
		'tab-groups.list',
		'tab-groups.group',
		'tab-groups.ungroup',
		'bookmarks.list',
		'bookmarks.create',
		'bookmarks.remove',
	],
	events: {
		'tabs.on_created': {
			title: 'A tab is created',
			description: 'Runs when a new tab is opened in any window.',
			provides: tab,
		},
		'tabs.on_updated': {
			title: 'A tab is updated',
			description: 'Runs when a tab finishes loading or changes its title, address or pinned state.',
			provides: tab,
		},
	},
};

const model: BrowserModel = {
	permissions: {
		'tabs:read': ['tabs'],
		'tabs:write': [],
		'tab_groups:read': ['tabGroups'],
		'tab_groups:write': ['tabGroups'],
		'bookmarks:read': ['bookmarks'],
		'bookmarks:write': ['bookmarks'],
		'state:read': ['storage'],
		'state:write': ['storage'],
		'page_context:read': [],
		'ai:read': [],
	},
	optionalPermissions: {
		'presence:read': ['idle'],
		'notifications:write': ['notifications'],
		'reading_list:read': ['readingList'],
		'reading_list:write': ['readingList'],
		'history:read': ['history'],
	},
	pages: { 'side-panel': 'sidepanel.html' },
};

/** The oldest Chrome whose APIs this surface describes (`chrome.sidePanel`, `tab.lastAccessed`). */
export const MINIMUM_CHROME = '121';

/** The browser surface, hashed. */
export async function chromeSurface(): Promise<Surface> {
	const problems = undoProblems(capabilities);
	if (problems.length > 0) {
		throw new Error(`The browser surface is invalid: ${problems.join(' ')}`);
	}
	const surface: Surface = {
		graft: 1,
		host: CHROME,
		hostVersion: MINIMUM_CHROME,
		slots,
		capabilities,
		scopes,
		model: model as unknown as Record<string, unknown>,
		triggers,
	};
	return { ...surface, hash: await hashSurface(surface) };
}

/** The model of the browser surface. */
export function browserModel(surface: Surface): BrowserModel {
	const found = surface.model as unknown as BrowserModel | undefined;
	if (surface.host !== CHROME || !found?.permissions || !found.pages) {
		throw new Error(`Not a browser surface: ${surface.host}.`);
	}
	return found;
}

/** The tab function of a capability. */
export function tabsBinding(capability: Capability): TabsBinding {
	const binding = capability.binding as Partial<TabsBinding> | undefined;
	if (!binding || typeof binding.api !== 'string') {
		throw new Error('The capability has no tab binding.');
	}
	return binding as TabsBinding;
}
