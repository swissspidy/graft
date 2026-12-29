import type { Capability } from '@swissspidy/graft-core';
import type { Perform } from '../host/gateway.ts';
import { CallError, checkOutput } from '../host/http.ts';
import { cleanOfferText, hasUrlCredentials, isSafeRecordKey, isTrustworthyOrigin, sameOrigin } from '../host/offers.ts';
import { tabsBinding, type TabsBinding } from './surface.ts';

/**
 * The browser surface's capabilities, over a small browser API: Chrome's in
 * the extension (../extension/tabs.ts), an in-memory browser in the
 * verification sandbox (../node/chrome-sandbox.ts). The same functions
 * run in both, so a check proves the filtering, ordering and answers the
 * extension will give. Answers are cut down to the declared output and
 * checked against it, as an app's are.
 */

/** A tab, as the API reports it. */
export interface Tab {
	id: number;
	title: string;
	url: string;
	/** In-flight navigation URL when the tab is navigating (internal; not exposed in `tabJson`). */
	pendingUrl?: string;
	pinned: boolean;
	active: boolean;
	/** When it was last active, in ms since the epoch. */
	lastAccessed?: number;
	/** The tab group this tab belongs to, when grouped (internal; not exposed in `tabJson`). */
	groupId?: number;
	/** Whether the tab is in a private/incognito window (internal; not exposed in `tabJson`). */
	incognito?: boolean;
	/** Firefox Multi-Account Container cookie store ID, when present (internal; not exposed in `tabJson`). */
	cookieStoreId?: string;
	/** Browser window ID containing this tab (internal; not exposed in `tabJson`). */
	windowId?: number;
}

/** A Chrome tab group color. */
export type TabGroupColor = 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange';

/** A tab group, as the API reports it. */
export interface TabGroup {
	id: number;
	title: string;
	color: TabGroupColor;
	collapsed: boolean;
}

/** A bookmark, as the API reports it. */
export interface Bookmark {
	id: string;
	title: string;
	url: string;
	parentId: string | null;
}

export type IdleThresholdBucket = '1m' | '5m' | '15m' | '60m';
export type IdleBucket = 'active' | '1-5m' | '5-15m' | '15m+';

export interface IdleStateResult {
	state: 'active' | 'idle' | 'locked';
	bucket: IdleBucket;
	locked: boolean;
	thresholdBucket: IdleThresholdBucket;
}

export interface NotificationResult {
	id: string;
	title: string;
}

export interface ReadingListItem {
	title: string;
	url: string;
	hasBeenRead: boolean;
}

export interface ReadingListAddResult extends ReadingListItem {
	/** Previous entry when an existing URL was updated in place (internal; stripped before returning to builds). */
	previous?: ReadingListItem;
}

export type HistoryRangeBucket = 'today' | 'week' | 'month';
export type HistoryRecencyBucket = 'today' | 'this-week' | 'this-month' | 'older';
export type HistoryVisitCountBucket = '1' | '2-5' | '6-20' | '20+';

export interface RawHistoryItem {
	title?: string;
	url: string;
	lastVisitTime?: number;
	visitCount?: number;
}

export interface HistoryEntry {
	title: string;
	urlPath: string;
	lastVisitedBucket: HistoryRecencyBucket;
	visitCountBucket: HistoryVisitCountBucket;
}

export interface PageContextData {
	title: string;
	urlPath: string;
	description: string;
	selection: string;
	headings: string[];
	/** Internal origin verification metadata stripped before returning to builds. */
	origin?: string;
}

export interface AiClassifyInput {
	text: string;
	instruction: string;
	labels: string[];
}

export interface AiClassifyOutput {
	label: string;
	reason: string;
}

export interface AiExtractInput {
	text: string;
	instruction: string;
	fields: string[];
}

export interface AiExtractOutput {
	values: Record<string, string>;
}

export interface AiSummarizeInput {
	text: string;
	instruction?: string;
	format?: 'paragraph' | 'bullets';
	maxBullets?: number;
}

export interface AiSummarizeOutput {
	summary: string;
	bullets: string[];
}

export interface Tabs {
	query(): Promise<Tab[]>;
	get(id: number): Promise<Tab | undefined>;
	remove(id: number): Promise<void>;
	/** Opens a tab in the background. */
	create(url: string): Promise<Tab>;
	focus(id: number): Promise<Tab>;
	/** Lists all open tab groups. */
	listGroups(): Promise<TabGroup[]>;
	/** Groups tab IDs into a group with optional title and color. */
	groupTabs(tabIds: number[], options?: { title?: string; color?: TabGroupColor }): Promise<{ groupId: number; title: string; color: TabGroupColor }>;
	/** Ungroups tab IDs. */
	ungroupTabs(tabIds: number[]): Promise<void>;
	/** Lists or searches bookmarks (URL nodes only). */
	listBookmarks(options?: { query?: string; url?: string; limit?: number }): Promise<Bookmark[]>;
	/** Reads a single bookmark (URL node only) by id, or undefined when missing. */
	getBookmark(id: string): Promise<Bookmark | undefined>;
	/** Creates a bookmark with title and url. */
	createBookmark(title: string, url: string): Promise<{ id: string; title: string; url: string }>;
	/** Removes a bookmark by id, returning the removed bookmark, or undefined when missing. */
	removeBookmark(id: string): Promise<{ id: string; title: string; url: string } | undefined>;
	/** Reads quantized idle/presence state (optional permission: `idle`). */
	queryIdleState?(thresholdBucket: IdleThresholdBucket): Promise<IdleStateResult>;
	/** Shows a browser notification (optional permission: `notifications`). */
	notify?(title: string, message: string): Promise<NotificationResult>;
	/** Lists Chrome reading-list items (Chrome-only optional permission: `readingList`). */
	listReadingList?(options?: { hasBeenRead?: boolean; limit?: number }): Promise<ReadingListItem[]>;
	/** Adds or updates a reading-list entry (Chrome-only optional permission: `readingList`). */
	addReadingList?(title: string, url: string, hasBeenRead?: boolean): Promise<ReadingListAddResult>;
	/** Removes a reading-list entry by URL, returning the previous entry (Chrome-only optional permission: `readingList`). */
	removeReadingList?(url: string): Promise<ReadingListItem | undefined>;
	/** Searches raw browsing history entries before quantization (optional permission: `history`). */
	searchHistory?(options: { query?: string; startTime: number; limit?: number; origin?: string }): Promise<RawHistoryItem[]>;
	/** Reads one value from the customization's isolated KV store. */
	storageGet?(key: string): Promise<{ key: string; value: unknown; found: boolean }>;
	/** Saves one JSON value into the customization's isolated KV store. */
	storageSet?(key: string, value: unknown): Promise<{ key: string; value: unknown }>;
	/** Deletes one key from the customization's isolated KV store. */
	storageDelete?(key: string): Promise<{ key: string; deleted: boolean }>;
	/** Reads active-page metadata, headings, and selection (user-activated, non-previewable). */
	readPageContext?(signal?: AbortSignal): Promise<PageContextData>;
	/** Runs bounded AI classification (user-activated, non-previewable). */
	aiClassify?(input: AiClassifyInput, signal?: AbortSignal): Promise<AiClassifyOutput>;
	/** Runs bounded AI field extraction (user-activated, non-previewable). */
	aiExtract?(input: AiExtractInput, signal?: AbortSignal): Promise<AiExtractOutput>;
	/** Runs bounded AI summarization (user-activated, non-previewable). */
	aiSummarize?(input: AiSummarizeInput, signal?: AbortSignal): Promise<AiSummarizeOutput>;
}

const DAY = 24 * 60 * 60 * 1000;
const GROUP_COLORS = new Set<string>(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);
const encoder = new TextEncoder();

export const IDLE_THRESHOLD_SECONDS: Record<IdleThresholdBucket, number> = {
	'1m': 60,
	'5m': 300,
	'15m': 900,
	'60m': 3600,
};

export const STORAGE_KEY_REGEX = /^[a-zA-Z0-9._-]{1,64}$/;
export const MAX_STORAGE_KEYS = 50;
export const MAX_STORAGE_VALUE_BYTES = 4096;
export const MAX_STORAGE_TOTAL_BYTES = 32_768;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Quantizes a raw idle state for a given threshold bucket without exposing exact idle seconds. */
export function quantizeIdle(state: 'active' | 'idle' | 'locked', thresholdBucket: IdleThresholdBucket): IdleStateResult {
	const locked = state === 'locked';
	if (state === 'active') {
		return { state, bucket: 'active', locked: false, thresholdBucket };
	}
	const bucket: IdleBucket = thresholdBucket === '1m' ? '1-5m' : thresholdBucket === '5m' ? '5-15m' : '15m+';
	return { state, bucket, locked, thresholdBucket };
}

/** Strips query parameters, fragments, and credentials from an http(s) URL, keeping origin + pathname. */
export function stripUrlToPath(rawUrl: string): string {
	const parsed = new URL(rawUrl);
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new CallError('graft_invalid_input', 'Only http(s) URLs are supported.');
	}
	return `${parsed.origin}${parsed.pathname}`;
}

/** Coarsens a visit timestamp (ms since epoch) into a privacy-quantized recency bucket. */
export function bucketLastVisited(lastVisitTime: number | undefined, now: number): HistoryRecencyBucket {
	if (typeof lastVisitTime !== 'number' || !Number.isFinite(lastVisitTime)) {
		return 'older';
	}
	const elapsed = Math.max(0, now - lastVisitTime);
	if (elapsed < DAY) {
		return 'today';
	}
	if (elapsed < 7 * DAY) {
		return 'this-week';
	}
	if (elapsed < 30 * DAY) {
		return 'this-month';
	}
	return 'older';
}

/** Coarsens an exact visit count into a privacy-quantized bucket. */
export function bucketVisitCount(visitCount: number | undefined): HistoryVisitCountBucket {
	const count = typeof visitCount === 'number' && Number.isFinite(visitCount) ? Math.floor(visitCount) : 1;
	if (count <= 1) {
		return '1';
	}
	if (count <= 5) {
		return '2-5';
	}
	if (count <= 20) {
		return '6-20';
	}
	return '20+';
}

/** Start timestamp (ms since epoch) for a history range bucket. */
export function historyStartTime(rangeBucket: HistoryRangeBucket, now: number): number {
	if (rangeBucket === 'today') {
		return now - DAY;
	}
	if (rangeBucket === 'week') {
		return now - 7 * DAY;
	}
	return now - 30 * DAY;
}

/** Filters to http(s) URLs, strips query/hash/credentials, and coarsens timestamps and visit counts. */
export function quantizeHistory(items: RawHistoryItem[], now: number, limit?: number): HistoryEntry[] {
	const entries: Array<{ sortTime: number; entry: HistoryEntry }> = [];
	for (const item of items) {
		if (typeof item.url !== 'string' || !/^https?:\/\//.test(item.url)) {
			continue;
		}
		let urlPath: string;
		try {
			urlPath = stripUrlToPath(item.url);
		} catch {
			continue;
		}
		const title = cleanOfferText(item.title, 200) ?? '';
		entries.push({
			sortTime: typeof item.lastVisitTime === 'number' && Number.isFinite(item.lastVisitTime) ? item.lastVisitTime : 0,
			entry: {
				title,
				urlPath,
				lastVisitedBucket: bucketLastVisited(item.lastVisitTime, now),
				visitCountBucket: bucketVisitCount(item.visitCount),
			},
		});
	}
	entries.sort((a, b) => b.sortTime - a.sortTime);
	const sliced = limit !== undefined ? entries.slice(0, limit) : entries;
	return sliced.map((item) => item.entry);
}

/** Validates a customization KV storage key against regex and prototype-key restrictions. */
export function validateStorageKey(key: unknown): string {
	if (typeof key !== 'string' || !STORAGE_KEY_REGEX.test(key) || !isSafeRecordKey(key)) {
		throw new CallError('graft_invalid_input', 'Storage keys must match ^[a-zA-Z0-9._-]{1,64}$ and cannot be reserved prototype names.');
	}
	return key;
}

/** Validates JSON-serializability and the 4 KiB per-value UTF-8 byte cap for customization KV storage. */
export function validateStorageValue(value: unknown): { normalized: unknown; bytes: number } {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value ?? null);
	} catch {
		throw new CallError('graft_invalid_input', 'Storage values must be JSON-serializable.');
	}
	if (serialized === undefined) {
		serialized = 'null';
	}
	const bytes = encoder.encode(serialized).byteLength;
	if (bytes > MAX_STORAGE_VALUE_BYTES) {
		throw new CallError('graft_invalid_input', `Storage value exceeds the ${MAX_STORAGE_VALUE_BYTES}-byte limit.`);
	}
	return { normalized: JSON.parse(serialized) as unknown, bytes };
}

/** Applies key count (50) and total byte size (32 KiB) caps to a customization KV record. */
export function putStorageEntry(current: Record<string, unknown>, rawKey: unknown, rawValue: unknown): { next: Record<string, unknown>; key: string; value: unknown } {
	const key = validateStorageKey(rawKey);
	const { normalized } = validateStorageValue(rawValue);
	const next: Record<string, unknown> = Object.create(null);
	for (const [k, v] of Object.entries(current)) {
		if (isSafeRecordKey(k)) {
			next[k] = v;
		}
	}
	if (!Object.hasOwn(next, key) && Object.keys(next).length >= MAX_STORAGE_KEYS) {
		throw new CallError('graft_invalid_input', `Storage limit reached: at most ${MAX_STORAGE_KEYS} keys per customization.`);
	}
	next[key] = normalized;
	const plain = Object.fromEntries(Object.entries(next));
	const totalBytes = encoder.encode(JSON.stringify(plain)).byteLength;
	if (totalBytes > MAX_STORAGE_TOTAL_BYTES) {
		throw new CallError('graft_invalid_input', `Total storage size exceeds the ${MAX_STORAGE_TOTAL_BYTES}-byte limit.`);
	}
	return { next: plain, key, value: normalized };
}

/** A tab as capabilities answer with it. */
export function tabJson(tab: Tab): Record<string, unknown> {
	return {
		id: tab.id,
		title: tab.title,
		url: tab.url,
		pinned: tab.pinned,
		active: tab.active,
		lastUsed: typeof tab.lastAccessed === 'number' && Number.isFinite(tab.lastAccessed) ? new Date(tab.lastAccessed).toISOString() : null,
	};
}

/** The tabs `tabs.list` answers with for an input, at a time. */
export function listTabs(tabs: Tab[], input: Record<string, unknown>, now: number): Tab[] {
	const days = typeof input.unusedForDays === 'number' ? input.unusedForDays : undefined;
	return tabs
		.filter((tab) => typeof input.pinned !== 'boolean' || tab.pinned === input.pinned)
		// Chrome sets lastAccessed when a tab is brought to the front, and not while it stays there: a tab in front is in use, however old that is.
		.filter((tab) => days === undefined || (!tab.active && typeof tab.lastAccessed === 'number' && now - tab.lastAccessed > days * DAY))
		.sort((a, b) => (a.lastAccessed ?? 0) - (b.lastAccessed ?? 0) || a.id - b.id);
}

async function existing(tabs: Tabs, id: unknown): Promise<Tab> {
	const tab = typeof id === 'number' ? await tabs.get(id) : undefined;
	if (!tab) {
		throw new CallError('host_not_found', 'That tab is not open any more.');
	}
	return tab;
}

async function existingTabIds(tabs: Tabs, raw: unknown): Promise<number[]> {
	if (!Array.isArray(raw) || raw.length === 0 || !raw.every((id) => typeof id === 'number' && Number.isInteger(id) && id >= 0)) {
		throw new CallError('graft_invalid_input', 'tabIds must be a non-empty list of tab ids.');
	}
	const ids: number[] = [];
	for (const id of raw as number[]) {
		await existing(tabs, id);
		ids.push(id);
	}
	return ids;
}

function requireWebUrl(raw: unknown, what: string): string {
	const url = typeof raw === 'string' ? raw : '';
	if (!/^https?:\/\//.test(url) || /[\u0000-\u001f\u007f]/.test(url)) {
		throw new CallError('graft_invalid_input', `Only web pages (http or https) can be ${what}.`);
	}
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			throw new CallError('graft_invalid_input', `Only web pages (http or https) can be ${what}.`);
		}
	} catch {
		throw new CallError('graft_invalid_input', `Only web pages (http or https) can be ${what}.`);
	}
	return url;
}

/**
 * Pure semantic input validation for `host: chrome` capabilities. Executed at
 * gateway Step 5 (before `userActivation`, preflight, cooldown, rateLimit, and
 * AI budget reservation) as well as inside `run()` for direct `tabsPerform` callers.
 */
export function validateChromeInput(name: string, input: unknown): void {
	const rec = isObject(input) ? input : {};
	switch (name) {
		case 'tabs.open':
			requireWebUrl(rec.url, 'opened');
			return;
		case 'tab-groups.group':
		case 'tab-groups.ungroup':
			if (!Array.isArray(rec.tabIds) || rec.tabIds.length === 0 || !rec.tabIds.every((id) => typeof id === 'number' && Number.isInteger(id) && id >= 0)) {
				throw new CallError('graft_invalid_input', 'tabIds must be a non-empty list of tab ids.');
			}
			return;
		case 'bookmarks.create':
			requireWebUrl(rec.url, 'bookmarked');
			if (typeof rec.title !== 'string' || !rec.title) {
				throw new CallError('graft_invalid_input', 'A bookmark needs a title.');
			}
			return;
		case 'bookmarks.remove':
			if (typeof rec.id !== 'string' || !rec.id) {
				throw new CallError('graft_invalid_input', 'A bookmark id is required.');
			}
			return;
		case 'notifications.notify': {
			const title = cleanOfferText(typeof rec.title === 'string' ? rec.title : undefined, 80);
			const message = cleanOfferText(typeof rec.message === 'string' ? rec.message : undefined, 240);
			if (!title || !message) {
				throw new CallError('graft_invalid_input', 'A notification needs a non-empty title and message.');
			}
			return;
		}
		case 'reading-list.add': {
			requireWebUrl(rec.url, 'added to your reading list');
			const title = typeof rec.title === 'string' ? rec.title.trim() : '';
			if (!title) {
				throw new CallError('graft_invalid_input', 'A reading list entry needs a title.');
			}
			return;
		}
		case 'reading-list.remove':
			requireWebUrl(rec.url, 'removed from your reading list');
			return;
		case 'storage.get':
		case 'storage.delete':
			validateStorageKey(rec.key);
			return;
		case 'storage.set':
			validateStorageKey(rec.key);
			validateStorageValue(rec.value);
			return;
		case 'ai.classify': {
			const text = typeof rec.text === 'string' ? rec.text : '';
			const instruction = typeof rec.instruction === 'string' ? rec.instruction.trim() : '';
			if (!text.trim() || text.length > 8000 || !instruction || instruction.length > 1000 || !Array.isArray(rec.labels)) {
				throw new CallError('graft_invalid_input', 'ai.classify requires non-empty text (<=8000 chars), instruction (<=1000 chars), and 2..20 distinct non-empty labels.');
			}
			const trimmedLabels: string[] = [];
			for (const entry of rec.labels) {
				if (typeof entry !== 'string') {
					throw new CallError('graft_invalid_input', 'ai.classify labels must be non-empty strings (<=80 chars).');
				}
				const trimmed = entry.trim();
				if (!trimmed || trimmed.length > 80) {
					throw new CallError('graft_invalid_input', 'ai.classify labels must be non-empty strings (<=80 chars).');
				}
				trimmedLabels.push(trimmed);
			}
			const distinct = new Set(trimmedLabels);
			if (distinct.size < 2 || distinct.size > 20) {
				throw new CallError('graft_invalid_input', 'ai.classify requires at least 2 distinct non-empty labels (max 20).');
			}
			return;
		}
		case 'ai.extract': {
			const text = typeof rec.text === 'string' ? rec.text : '';
			const instruction = typeof rec.instruction === 'string' ? rec.instruction.trim() : '';
			if (!text.trim() || text.length > 8000 || !instruction || instruction.length > 1000 || !Array.isArray(rec.fields)) {
				throw new CallError('graft_invalid_input', 'ai.extract requires non-empty text (<=8000 chars), instruction (<=1000 chars), and 1..10 valid non-reserved field names.');
			}
			const trimmedFields: string[] = [];
			for (const entry of rec.fields) {
				if (typeof entry !== 'string') {
					throw new CallError('graft_invalid_input', 'ai.extract fields must be non-empty non-reserved strings (<=64 chars).');
				}
				const trimmed = entry.trim();
				if (!trimmed || trimmed.length > 64 || !isSafeRecordKey(trimmed)) {
					throw new CallError('graft_invalid_input', 'ai.extract requires at least 1 valid non-reserved field name (<=64 chars).');
				}
				trimmedFields.push(trimmed);
			}
			const distinct = new Set(trimmedFields);
			if (distinct.size < 1 || distinct.size > 10) {
				throw new CallError('graft_invalid_input', 'ai.extract requires 1..10 distinct non-reserved field names.');
			}
			return;
		}
		case 'ai.summarize': {
			const text = typeof rec.text === 'string' ? rec.text : '';
			if (!text.trim() || text.length > 8000) {
				throw new CallError('graft_invalid_input', 'ai.summarize requires non-empty text (<=8000 chars).');
			}
			if (rec.instruction !== undefined) {
				if (typeof rec.instruction !== 'string' || !rec.instruction.trim() || rec.instruction.trim().length > 500) {
					throw new CallError('graft_invalid_input', 'ai.summarize instruction must be a non-empty string (<=500 chars) when provided.');
				}
			}
			if (rec.format !== undefined && rec.format !== 'paragraph' && rec.format !== 'bullets') {
				throw new CallError('graft_invalid_input', 'ai.summarize format must be "paragraph" or "bullets".');
			}
			if (rec.maxBullets !== undefined && (typeof rec.maxBullets !== 'number' || !Number.isInteger(rec.maxBullets) || rec.maxBullets < 1 || rec.maxBullets > 7)) {
				throw new CallError('graft_invalid_input', 'ai.summarize maxBullets must be an integer between 1 and 7.');
			}
			return;
		}
	}
}

async function run(tabs: Tabs, capability: Capability, input: Record<string, unknown>, now: number, signal?: AbortSignal): Promise<unknown> {
	const { api } = tabsBinding(capability);
	validateChromeInput(api, input);
	switch (api) {
		case 'tabs.list':
			return { tabs: listTabs(await tabs.query(), input, now).map(tabJson) };
		case 'tabs.close': {
			const tab = await existing(tabs, input.id);
			await tabs.remove(tab.id);
			return tabJson(tab);
		}
		case 'tabs.open': {
			const url = requireWebUrl(input.url, 'opened');
			return tabJson(await tabs.create(url));
		}
		case 'tabs.focus':
			return tabJson(await tabs.focus((await existing(tabs, input.id)).id));
		case 'tab-groups.list': {
			const groups = await tabs.listGroups();
			return { groups: groups.map((g) => ({ id: g.id, title: g.title, color: g.color, collapsed: g.collapsed })) };
		}
		case 'tab-groups.group': {
			const tabIds = await existingTabIds(tabs, input.tabIds);
			const title = typeof input.title === 'string' ? input.title : undefined;
			const color = typeof input.color === 'string' && GROUP_COLORS.has(input.color) ? (input.color as TabGroupColor) : undefined;
			return tabs.groupTabs(tabIds, { ...(title !== undefined ? { title } : {}), ...(color !== undefined ? { color } : {}) });
		}
		case 'tab-groups.ungroup': {
			const tabIds = await existingTabIds(tabs, input.tabIds);
			await tabs.ungroupTabs(tabIds);
			return { tabIds };
		}
		case 'bookmarks.list': {
			const query = typeof input.query === 'string' ? input.query : undefined;
			const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit >= 1 ? input.limit : undefined;
			const bookmarks = await tabs.listBookmarks({ ...(query !== undefined ? { query } : {}), ...(limit !== undefined ? { limit } : {}) });
			return { bookmarks: bookmarks.map((b) => ({ id: b.id, title: b.title, url: b.url, parentId: b.parentId })) };
		}
		case 'bookmarks.create': {
			const title = typeof input.title === 'string' ? input.title : '';
			const url = requireWebUrl(input.url, 'bookmarked');
			if (!title) {
				throw new CallError('graft_invalid_input', 'A bookmark needs a title.');
			}
			return tabs.createBookmark(title, url);
		}
		case 'bookmarks.remove': {
			const id = typeof input.id === 'string' ? input.id : '';
			if (!id) {
				throw new CallError('graft_invalid_input', 'A bookmark id is required.');
			}
			const removed = await tabs.removeBookmark(id);
			if (!removed) {
				throw new CallError('host_not_found', 'That bookmark does not exist any more.');
			}
			return removed;
		}
		case 'idle.state': {
			if (!tabs.queryIdleState) {
				throw new CallError('host_unsupported', 'Idle state is not supported in this browser.');
			}
			const rawBucket = input.thresholdBucket;
			const thresholdBucket: IdleThresholdBucket =
				rawBucket === '1m' || rawBucket === '5m' || rawBucket === '15m' || rawBucket === '60m' ? rawBucket : '5m';
			return tabs.queryIdleState(thresholdBucket);
		}
		case 'notifications.notify': {
			if (!tabs.notify) {
				throw new CallError('host_unsupported', 'Browser notifications are not supported in this browser.');
			}
			const title = cleanOfferText(typeof input.title === 'string' ? input.title : undefined, 80);
			const message = cleanOfferText(typeof input.message === 'string' ? input.message : undefined, 240);
			if (!title || !message) {
				throw new CallError('graft_invalid_input', 'A notification needs a non-empty title and message.');
			}
			return tabs.notify(title, message);
		}
		case 'reading-list.list': {
			if (!tabs.listReadingList) {
				throw new CallError('host_unsupported', 'Reading list is not supported in this browser.');
			}
			const hasBeenRead = typeof input.hasBeenRead === 'boolean' ? input.hasBeenRead : undefined;
			const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit >= 1 ? input.limit : undefined;
			const items = await tabs.listReadingList({ ...(hasBeenRead !== undefined ? { hasBeenRead } : {}), ...(limit !== undefined ? { limit } : {}) });
			return { items: items.map((item) => ({ title: item.title, url: item.url, hasBeenRead: Boolean(item.hasBeenRead) })) };
		}
		case 'reading-list.add': {
			if (!tabs.addReadingList) {
				throw new CallError('host_unsupported', 'Reading list is not supported in this browser.');
			}
			const title = typeof input.title === 'string' ? input.title.trim() : '';
			const url = requireWebUrl(input.url, 'added to your reading list');
			if (!title) {
				throw new CallError('graft_invalid_input', 'A reading list entry needs a title.');
			}
			const hasBeenRead = typeof input.hasBeenRead === 'boolean' ? input.hasBeenRead : false;
			return tabs.addReadingList(title, url, hasBeenRead);
		}
		case 'reading-list.remove': {
			if (!tabs.removeReadingList) {
				throw new CallError('host_unsupported', 'Reading list is not supported in this browser.');
			}
			const url = requireWebUrl(input.url, 'removed from your reading list');
			const removed = await tabs.removeReadingList(url);
			if (!removed) {
				throw new CallError('host_not_found', 'That page is not in your reading list any more.');
			}
			return removed;
		}
		case 'history.search': {
			if (!tabs.searchHistory) {
				throw new CallError('host_unsupported', 'Browsing history search is not supported in this browser.');
			}
			const query = typeof input.query === 'string' ? input.query : undefined;
			const rangeBucket: HistoryRangeBucket =
				input.rangeBucket === 'today' || input.rangeBucket === 'week' || input.rangeBucket === 'month' ? input.rangeBucket : 'week';
			const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit >= 1 ? Math.min(input.limit, 50) : 20;
			const rawItems = await tabs.searchHistory({
				...(query !== undefined ? { query } : {}),
				startTime: historyStartTime(rangeBucket, now),
				limit,
			});
			return { entries: quantizeHistory(rawItems, now, limit) };
		}
		case 'storage.get': {
			if (!tabs.storageGet) {
				throw new CallError('host_unsupported', 'Customization storage is not available.');
			}
			const key = validateStorageKey(input.key);
			return tabs.storageGet(key);
		}
		case 'storage.set': {
			if (!tabs.storageSet) {
				throw new CallError('host_unsupported', 'Customization storage is not available.');
			}
			const key = validateStorageKey(input.key);
			const { normalized } = validateStorageValue(input.value);
			return tabs.storageSet(key, normalized);
		}
		case 'storage.delete': {
			if (!tabs.storageDelete) {
				throw new CallError('host_unsupported', 'Customization storage is not available.');
			}
			const key = validateStorageKey(input.key);
			return tabs.storageDelete(key);
		}
		case 'page.context': {
			if (!tabs.readPageContext) {
				throw new CallError('host_unsupported', 'Active page context is not available.');
			}
			const ctx = await tabs.readPageContext(signal);
			return {
				title: ctx.title,
				urlPath: ctx.urlPath,
				description: ctx.description,
				selection: ctx.selection,
				headings: ctx.headings,
			};
		}
		case 'ai.classify': {
			if (!tabs.aiClassify) {
				throw new CallError('graft_ai_not_configured', 'No AI provider is configured.');
			}
			const labels = Array.isArray(input.labels) ? input.labels.map((l) => String(l).trim()).filter(Boolean) : [];
			const distinct = [...new Set(labels)];
			if (distinct.length < 2) {
				throw new CallError('graft_invalid_input', 'ai.classify requires at least 2 distinct non-empty labels.');
			}
			return tabs.aiClassify(
				{
					text: String(input.text ?? ''),
					instruction: String(input.instruction ?? ''),
					labels: distinct,
				},
				signal,
			);
		}
		case 'ai.extract': {
			if (!tabs.aiExtract) {
				throw new CallError('graft_ai_not_configured', 'No AI provider is configured.');
			}
			const fields = Array.isArray(input.fields) ? input.fields.map((f) => String(f).trim()).filter(Boolean) : [];
			const distinct = [...new Set(fields)];
			if (distinct.length < 1 || distinct.some((f) => !isSafeRecordKey(f))) {
				throw new CallError('graft_invalid_input', 'ai.extract requires at least 1 valid non-reserved field name.');
			}
			return tabs.aiExtract(
				{
					text: String(input.text ?? ''),
					instruction: String(input.instruction ?? ''),
					fields: distinct,
				},
				signal,
			);
		}
		case 'ai.summarize': {
			if (!tabs.aiSummarize) {
				throw new CallError('graft_ai_not_configured', 'No AI provider is configured.');
			}
			return tabs.aiSummarize(
				{
					text: String(input.text ?? ''),
					...(typeof input.instruction === 'string' ? { instruction: input.instruction } : {}),
					...(input.format === 'paragraph' || input.format === 'bullets' ? { format: input.format } : {}),
					...(typeof input.maxBullets === 'number' ? { maxBullets: input.maxBullets } : {}),
				},
				signal,
			);
		}
		default:
			throw new CallError('graft_invalid_binding', `Unknown browser function "${String(api)}".`);
	}
}

/** Capability calls as browser functions. `now` is the clock `unusedForDays` / `history.search` counts to. */
export function tabsPerform(tabs: Tabs, now: () => number = Date.now): Perform {
	const perform: Perform = async (_name, capability, input, signal, meta) => {
		let body: unknown;
		try {
			body = await run(tabs, capability, isObject(input) ? input : {}, now(), signal);
		} catch (error) {
			throw error instanceof CallError ? error : new CallError('host_error', `The browser refused: ${(error as Error).message}`);
		}
		const { output, problems } = checkOutput(capability, body);
		if (problems.length > 0) {
			throw new CallError('graft_drift', `The browser's answer does not match the surface (${problems.slice(0, 3).join('; ')}).`, problems);
		}
		if (tabsBinding(capability).api === 'reading-list.add' && isObject(body) && 'previous' in body && body.previous !== undefined) {
			const prev = body.previous;
			if (
				isObject(prev) &&
				typeof prev.title === 'string' &&
				prev.title.trim().length > 0 &&
				typeof prev.url === 'string' &&
				typeof prev.hasBeenRead === 'boolean'
			) {
				meta?.setUndo?.({
					capability: 'reading-list.add',
					input: { title: prev.title, url: prev.url, hasBeenRead: prev.hasBeenRead },
				});
			} else {
				meta?.setUndo?.(null);
			}
		}
		return output;
	};
	perform.validateInput = (name, declared, input) => {
		const api = (declared.binding as Partial<TabsBinding> | undefined)?.api ?? name;
		validateChromeInput(api, input);
	};
	return perform;
}

export interface OriginScopeOptions {
	/** Exact `http(s)://` URL literals embedded in the build's static event inputs/contexts. */
	allowedUrls?: ReadonlySet<string>;
	/**
	 * When true (default), `create`, `createBookmark`, and `addReadingList` only accept URLs that
	 * are either in `allowedUrls` or already exist as an open tab, bookmark, or reading-list entry
	 * on `origin`, so a build cannot tuck read data into a fresh query string.
	 * Pass `false` only for the user's own Undo calls.
	 */
	restrictUrls?: boolean;
	/**
	 * Granted scopes for this customization. When provided, `checkTargetUrl`
	 * only checks existing tabs if `tabs:read` is granted, bookmarks if
	 * `bookmarks:read` is granted, and reading-list items if `reading_list:read` is granted.
	 */
	grantedScopes?: ReadonlySet<string>;
	/**
	 * When set, confines tabs, tab groups, history, and page context to matching private (`true`) or
	 * non-private (`false`) browsing windows (ADR 0021 Q12).
	 */
	incognito?: boolean;
	/**
	 * When set (Firefox Containers), confines tabs, tab groups, and page context to the exact
	 * `cookieStoreId` container (ADR 0021 Q12).
	 */
	cookieStoreId?: string;
}

/**
 * Wraps a `Tabs` implementation so every read and write is confined to a
 * single trustworthy `origin` (ADR 0021).
 */
export function originScopedTabs(inner: Tabs, origin: string, options: OriginScopeOptions = {}): Tabs {
	const trustworthy = isTrustworthyOrigin(origin);
	const restrictUrls = options.restrictUrls !== false;
	const allowedUrls = options.allowedUrls;
	const canReadTabs = options.grantedScopes ? options.grantedScopes.has('tabs:read') : true;
	const canReadBookmarks = options.grantedScopes ? options.grantedScopes.has('bookmarks:read') : true;
	const canReadReadingList = options.grantedScopes ? options.grantedScopes.has('reading_list:read') : true;
	const canReadPageContext = options.grantedScopes ? options.grantedScopes.has('page_context:read') : false;

	const requireOrigin = (what: string): void => {
		if (!trustworthy) {
			throw new CallError('graft_origin_mismatch', `This site-offered customization has no trustworthy origin and cannot access ${what}.`);
		}
	};

	const refuse = (what: string): never => {
		throw new CallError('graft_origin_mismatch', `A customization offered by ${origin} may only access ${what} on that site.`);
	};

	const tabInOrigin = (tab: Tab): boolean => {
		if (!sameOrigin(tab.url, origin) || (tab.pendingUrl !== undefined && !sameOrigin(tab.pendingUrl, origin))) {
			return false;
		}
		if (options.incognito !== undefined && Boolean(tab.incognito) !== options.incognito) {
			return false;
		}
		if (options.cookieStoreId !== undefined && tab.cookieStoreId !== options.cookieStoreId) {
			return false;
		}
		return true;
	};

	const getScopedTab = async (id: number): Promise<Tab | undefined> => {
		requireOrigin('tabs');
		const tab = await inner.get(id);
		if (!tab) {
			return undefined;
		}
		if (!tabInOrigin(tab)) {
			refuse('tabs');
		}
		return tab;
	};

	const requireScopedTab = async (id: number): Promise<Tab> => {
		const tab = await getScopedTab(id);
		if (!tab) {
			throw new CallError('host_not_found', 'That tab is not open any more.');
		}
		return tab;
	};

	const getScopedBookmark = async (id: string): Promise<Bookmark | undefined> => {
		requireOrigin('bookmarks');
		const bookmark = await inner.getBookmark(id);
		if (!bookmark) {
			return undefined;
		}
		if (!sameOrigin(bookmark.url, origin)) {
			refuse('bookmarks');
		}
		return bookmark;
	};

	const checkTargetUrl = async (url: string, action: string): Promise<void> => {
		requireOrigin('pages');
		if (!sameOrigin(url, origin) || hasUrlCredentials(url)) {
			throw new CallError('graft_origin_mismatch', `A customization offered by ${origin} may only ${action} pages on that site.`);
		}
		if (!restrictUrls || allowedUrls?.has(url)) {
			return;
		}
		if (canReadTabs || canReadPageContext) {
			const openTabs = await inner.query();
			if (
				openTabs.some(
					(tab) =>
						tabInOrigin(tab) &&
						((canReadTabs && tab.url === url) || (canReadPageContext && (() => { try { return stripUrlToPath(tab.url) === url; } catch { return false; } })())),
				)
			) {
				return;
			}
		}
		if (canReadBookmarks) {
			const bookmarks = await inner.listBookmarks({ url });
			if (bookmarks.some((bookmark) => sameOrigin(bookmark.url, origin) && bookmark.url === url)) {
				return;
			}
		}
		if (canReadReadingList && inner.listReadingList) {
			try {
				const items = await inner.listReadingList({});
				if (items.some((item) => sameOrigin(item.url, origin) && item.url === url)) {
					return;
				}
			} catch (error) {
				if (!(error instanceof CallError && (error.code === 'host_unsupported' || error.code === 'host_permission_missing'))) {
					throw error;
				}
			}
		}
		throw new CallError(
			'graft_url_not_allowed',
			`A customization offered by ${origin} may only ${action} its own fixed links or an existing tab or bookmark on that site.`,
		);
	};

	return {
		async query() {
			requireOrigin('tabs');
			return (await inner.query()).filter(tabInOrigin);
		},
		get: getScopedTab,
		async remove(id) {
			await requireScopedTab(id);
			await inner.remove(id);
		},
		async create(url) {
			await checkTargetUrl(url, 'open');
			return inner.create(url);
		},
		async focus(id) {
			await requireScopedTab(id);
			const focused = await inner.focus(id);
			if (!tabInOrigin(focused)) {
				refuse('tabs');
			}
			return focused;
		},
		async listGroups() {
			requireOrigin('tab groups');
			const [allTabs, groups] = await Promise.all([inner.query(), inner.listGroups()]);
			const own = new Set<number>();
			const foreign = new Set<number>();
			for (const tab of allTabs) {
				if (typeof tab.groupId !== 'number' || tab.groupId < 0) {
					continue;
				}
				if (tabInOrigin(tab)) {
					own.add(tab.groupId);
				} else {
					foreign.add(tab.groupId);
				}
			}
			return groups.filter((group) => own.has(group.id) && !foreign.has(group.id));
		},
		async groupTabs(tabIds, groupOptions) {
			requireOrigin('tab groups');
			for (const id of tabIds) {
				await requireScopedTab(id);
			}
			return inner.groupTabs(tabIds, groupOptions);
		},
		async ungroupTabs(tabIds) {
			requireOrigin('tab groups');
			for (const id of tabIds) {
				await requireScopedTab(id);
			}
			await inner.ungroupTabs(tabIds);
		},
		async listBookmarks(listOptions) {
			requireOrigin('bookmarks');
			// Filter before applying `limit` so bookmarks on other sites cannot crowd out this site's.
			const all = await inner.listBookmarks({
				...(listOptions?.url !== undefined ? { url: listOptions.url } : {}),
				...(listOptions?.query !== undefined ? { query: listOptions.query } : {}),
			});
			const scoped = all.filter((bookmark) => sameOrigin(bookmark.url, origin));
			return listOptions?.limit !== undefined ? scoped.slice(0, listOptions.limit) : scoped;
		},
		getBookmark: getScopedBookmark,
		async createBookmark(title, url) {
			await checkTargetUrl(url, 'bookmark');
			return inner.createBookmark(title, url);
		},
		async removeBookmark(id) {
			const existing = await getScopedBookmark(id);
			if (!existing) {
				return undefined;
			}
			const removed = await inner.removeBookmark(id);
			if (removed && !sameOrigin(removed.url, origin)) {
				refuse('bookmarks');
			}
			return removed;
		},
		async queryIdleState(thresholdBucket) {
			requireOrigin('idle state');
			if (!inner.queryIdleState) {
				throw new CallError('host_unsupported', 'Idle state is not supported in this browser.');
			}
			return inner.queryIdleState(thresholdBucket);
		},
		async notify(title, message) {
			requireOrigin('notifications');
			if (!inner.notify) {
				throw new CallError('host_unsupported', 'Browser notifications are not supported in this browser.');
			}
			const cleanTitle = cleanOfferText(title, 80) ?? title;
			const prefixed = cleanTitle.startsWith(`[${origin}] `) ? cleanTitle : `[${origin}] ${cleanTitle}`;
			return inner.notify(prefixed.slice(0, 160), cleanOfferText(message, 240) ?? message);
		},
		async listReadingList(listOptions) {
			requireOrigin('reading list');
			if (!inner.listReadingList) {
				throw new CallError('host_unsupported', 'Reading list is not supported in this browser.');
			}
			const all = await inner.listReadingList({
				...(listOptions?.hasBeenRead !== undefined ? { hasBeenRead: listOptions.hasBeenRead } : {}),
			});
			const scoped = all.filter((item) => sameOrigin(item.url, origin));
			return listOptions?.limit !== undefined ? scoped.slice(0, listOptions.limit) : scoped;
		},
		async addReadingList(title, url, hasBeenRead) {
			if (!inner.addReadingList) {
				throw new CallError('host_unsupported', 'Reading list is not supported in this browser.');
			}
			await checkTargetUrl(url, 'add to your reading list');
			return inner.addReadingList(title, url, hasBeenRead);
		},
		async removeReadingList(url) {
			requireOrigin('reading list');
			if (!inner.removeReadingList) {
				throw new CallError('host_unsupported', 'Reading list is not supported in this browser.');
			}
			if (!sameOrigin(url, origin)) {
				refuse('reading list items');
			}
			return inner.removeReadingList(url);
		},
		async searchHistory(searchOptions) {
			requireOrigin('history');
			if (!inner.searchHistory) {
				throw new CallError('host_unsupported', 'Browsing history search is not supported in this browser.');
			}
			if (options.incognito === true) {
				return [];
			}
			// Filter by origin BEFORE applying limit so other sites cannot crowd out this site's entries.
			const all = await inner.searchHistory({
				...(searchOptions.query !== undefined ? { query: searchOptions.query } : {}),
				startTime: searchOptions.startTime,
				origin,
			});
			const scoped = all.filter((item) => sameOrigin(item.url, origin));
			return searchOptions.limit !== undefined ? scoped.slice(0, searchOptions.limit) : scoped;
		},
		async storageGet(key) {
			requireOrigin('storage');
			if (!inner.storageGet) {
				throw new CallError('host_unsupported', 'Customization storage is not available.');
			}
			return inner.storageGet(key);
		},
		async storageSet(key, value) {
			requireOrigin('storage');
			if (!inner.storageSet) {
				throw new CallError('host_unsupported', 'Customization storage is not available.');
			}
			return inner.storageSet(key, value);
		},
		async storageDelete(key) {
			requireOrigin('storage');
			if (!inner.storageDelete) {
				throw new CallError('host_unsupported', 'Customization storage is not available.');
			}
			return inner.storageDelete(key);
		},
		async readPageContext(signal) {
			requireOrigin('page context');
			if (!inner.readPageContext) {
				throw new CallError('host_unsupported', 'Active page context is not available.');
			}
			const ctx = await inner.readPageContext(signal);
			const checkUrl = ctx.origin ?? ctx.urlPath;
			if (!checkUrl || !sameOrigin(checkUrl, origin)) {
				refuse('page context');
			}
			return ctx;
		},
		async aiClassify(input, signal) {
			requireOrigin('AI capabilities');
			if (!inner.aiClassify) {
				throw new CallError('graft_ai_not_configured', 'No AI provider is configured.');
			}
			return inner.aiClassify(input, signal);
		},
		async aiExtract(input, signal) {
			requireOrigin('AI capabilities');
			if (!inner.aiExtract) {
				throw new CallError('graft_ai_not_configured', 'No AI provider is configured.');
			}
			return inner.aiExtract(input, signal);
		},
		async aiSummarize(input, signal) {
			requireOrigin('AI capabilities');
			if (!inner.aiSummarize) {
				throw new CallError('graft_ai_not_configured', 'No AI provider is configured.');
			}
			return inner.aiSummarize(input, signal);
		},
	};
}
