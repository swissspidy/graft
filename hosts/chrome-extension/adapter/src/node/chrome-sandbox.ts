import { canonicalJson, compileSchema, FixtureError, SandboxCallError, verifyBuild, type Sandbox, type Surface, type Verification } from '@swissspidy/graft-core';
import {
	putStorageEntry,
	quantizeIdle,
	stripUrlToPath,
	tabJson,
	tabsPerform,
	validateStorageKey,
	type AiClassifyInput,
	type AiClassifyOutput,
	type AiExtractInput,
	type AiExtractOutput,
	type AiSummarizeInput,
	type AiSummarizeOutput,
	type Bookmark,
	type IdleBucket,
	type IdleStateResult,
	type IdleThresholdBucket,
	type NotificationResult,
	type PageContextData,
	type RawHistoryItem,
	type ReadingListAddResult,
	type ReadingListItem,
	type Tab,
	type TabGroup,
	type TabGroupColor,
	type Tabs,
} from '../browser/tabs.ts';
import { createCan } from '../host/can.ts';
import { CallError } from '../host/http.ts';
import { isSafeRecordKey, sameOrigin } from '../host/offers.ts';
import { runInstalledTrigger, type TriggerState } from '../host/runner.ts';
import type { Installed } from '../host/gateway.ts';
import type { VerifyTarget } from './sandbox.ts';
import { extensionFormatForBuild } from '../host/a2ui.ts';

/**
 * The verification sandbox of the browser surface: an in-memory browser
 * with the tabs, groups, bookmarks, presence, reading list, history, storage,
 * page context, and deterministic AI fixtures a check describes, never the
 * person's own. Capability calls run the same functions as the extension
 * (../browser/tabs.ts), and triggers run with the extension's runner and
 * gateway checks (../host/runner.ts).
 */

const DAY = 24 * 60 * 60 * 1000;
const GROUP_COLORS = new Set<string>(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);
const IDLE_STATES = new Set<string>(['active', 'idle', 'locked']);
const IDLE_BUCKETS = new Set<string>(['active', '1-5m', '5-15m', '15m+']);

/** The person: the only viewer there is. */
export const PERSON = 'you';

interface TabFixture {
	title?: unknown;
	url?: unknown;
	pinned?: unknown;
	active?: unknown;
	unused_days?: unknown;
}

interface GroupFixture {
	title?: unknown;
	color?: unknown;
	collapsed?: unknown;
	tabs?: unknown;
}

interface BookmarkFixture {
	title?: unknown;
	url?: unknown;
	parentId?: unknown;
}

interface IdleFixture {
	state?: unknown;
	bucket?: unknown;
}

interface ReadingListFixture {
	title?: unknown;
	url?: unknown;
	hasBeenRead?: unknown;
}

interface HistoryFixture {
	title?: unknown;
	url?: unknown;
	days_ago?: unknown;
	visitCount?: unknown;
}

interface PageContextFixture {
	title?: unknown;
	url?: unknown;
	urlPath?: unknown;
	description?: unknown;
	selection?: unknown;
	headings?: unknown;
}

interface AiClassifyFixture {
	contains?: unknown;
	label?: unknown;
	reason?: unknown;
}

interface AiExtractFixture {
	contains?: unknown;
	values?: unknown;
}

interface AiSummarizeFixture {
	contains?: unknown;
	summary?: unknown;
	bullets?: unknown;
}

interface StoredGroup extends TabGroup {
	tabIds: number[];
}

export interface FakeNotification {
	id: string;
	title: string;
	message: string;
}

/** An in-memory browser used for deterministic verification and unit testing. */
export class FakeTabs implements Tabs {
	private tabs: Tab[] = [];
	private groups: StoredGroup[] = [];
	private bookmarks: Bookmark[] = [];
	private idleState: { state: 'active' | 'idle' | 'locked'; bucket?: IdleBucket } = { state: 'active', bucket: 'active' };
	private notifications: FakeNotification[] = [];
	private readingList: ReadingListItem[] = [];
	private history: RawHistoryItem[] = [];
	private kv: Record<string, unknown> = {};
	private pageContext: PageContextData | undefined;
	private aiClassifyFixtures: Array<{ contains?: string; label: string; reason: string }> = [];
	private aiExtractFixtures: Array<{ contains?: string; values: Record<string, string> }> = [];
	private aiSummarizeFixtures: Array<{ contains?: string; summary: string; bullets: string[] }> = [];
	private next = 1;
	private nextGroup = 1;
	private nextBookmark = 1;
	private nextNotification = 1;

	reset(): void {
		this.tabs = [];
		this.groups = [];
		this.bookmarks = [];
		this.idleState = { state: 'active', bucket: 'active' };
		this.notifications = [];
		this.readingList = [];
		this.history = [];
		this.kv = {};
		this.pageContext = undefined;
		this.aiClassifyFixtures = [];
		this.aiExtractFixtures = [];
		this.aiSummarizeFixtures = [];
		this.next = 1;
		this.nextGroup = 1;
		this.nextBookmark = 1;
		this.nextNotification = 1;
	}

	seed(fixtures: TabFixture[], now: number): void {
		const titles = new Set<string>();
		for (const fixture of fixtures) {
			if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
				throw new FixtureError('Every tab must be an object with a "title".');
			}
			if (typeof fixture.title !== 'string' || fixture.title === '') {
				throw new FixtureError('Every tab needs a "title".');
			}
			if (titles.has(fixture.title)) {
				throw new FixtureError(`Two tabs are called "${fixture.title}"; titles must be unique.`);
			}
			titles.add(fixture.title);
			const days = fixture.unused_days ?? 0;
			if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) {
				throw new FixtureError(`"unused_days" of "${fixture.title}" must be a number of days, 0 or more.`);
			}
			const url = fixture.url ?? `https://example.com/${encodeURIComponent(fixture.title.toLowerCase().replace(/\s+/g, '-'))}`;
			if (typeof url !== 'string') {
				throw new FixtureError(`"url" of "${fixture.title}" must be a string.`);
			}
			this.tabs.push({ id: this.next++, title: fixture.title, url, pinned: fixture.pinned === true, active: fixture.active === true, lastAccessed: now - days * DAY });
		}
	}

	seedGroups(fixtures: GroupFixture[]): void {
		for (const fixture of fixtures) {
			if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
				throw new FixtureError('Every tab group must be an object.');
			}
			const title = typeof fixture.title === 'string' ? fixture.title : '';
			const color = typeof fixture.color === 'string' && GROUP_COLORS.has(fixture.color) ? (fixture.color as TabGroupColor) : 'grey';
			const collapsed = fixture.collapsed === true;
			const tabIds: number[] = [];
			if (Array.isArray(fixture.tabs)) {
				for (const ref of fixture.tabs) {
					const found = typeof ref === 'string' ? this.tabs.find((t) => t.title === ref) : typeof ref === 'number' ? this.tabs.find((t) => t.id === ref) : undefined;
					if (!found) {
						throw new FixtureError(`Group "${title}" names unknown tab "${String(ref)}".`);
					}
					tabIds.push(found.id);
				}
			}
			this.groups.push({ id: this.nextGroup++, title, color, collapsed, tabIds });
		}
	}

	seedBookmarks(fixtures: BookmarkFixture[]): void {
		for (const fixture of fixtures) {
			if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
				throw new FixtureError('Every bookmark must be an object with a "title".');
			}
			if (typeof fixture.title !== 'string' || fixture.title === '') {
				throw new FixtureError('Every bookmark needs a "title".');
			}
			const url = fixture.url ?? `https://example.com/${encodeURIComponent(fixture.title.toLowerCase().replace(/\s+/g, '-'))}`;
			if (typeof url !== 'string') {
				throw new FixtureError(`"url" of bookmark "${fixture.title}" must be a string.`);
			}
			const parentId = typeof fixture.parentId === 'string' ? fixture.parentId : '1';
			this.bookmarks.push({ id: String(this.nextBookmark++), title: fixture.title, url, parentId });
		}
	}

	seedIdle(fixture: IdleFixture | undefined): void {
		if (fixture === undefined) {
			return;
		}
		if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
			throw new FixtureError('"idle" must be an object with "state" (active|idle|locked).');
		}
		const state = fixture.state === undefined ? 'active' : fixture.state;
		if (typeof state !== 'string' || !IDLE_STATES.has(state)) {
			throw new FixtureError(`"idle.state" must be "active", "idle", or "locked".`);
		}
		const bucket = fixture.bucket;
		if (bucket !== undefined && (typeof bucket !== 'string' || !IDLE_BUCKETS.has(bucket))) {
			throw new FixtureError(`"idle.bucket" must be "active", "1-5m", "5-15m", or "15m+".`);
		}
		this.idleState = {
			state: state as 'active' | 'idle' | 'locked',
			...(bucket ? { bucket: bucket as IdleBucket } : {}),
		};
	}

	seedReadingList(fixtures: ReadingListFixture[]): void {
		for (const fixture of fixtures) {
			if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
				throw new FixtureError('Every reading_list item must be an object with a "title".');
			}
			if (typeof fixture.title !== 'string' || fixture.title === '') {
				throw new FixtureError('Every reading_list item needs a "title".');
			}
			const url = fixture.url ?? `https://example.com/${encodeURIComponent(fixture.title.toLowerCase().replace(/\s+/g, '-'))}`;
			if (typeof url !== 'string') {
				throw new FixtureError(`"url" of reading_list item "${fixture.title}" must be a string.`);
			}
			this.readingList.push({ title: fixture.title, url, hasBeenRead: fixture.hasBeenRead === true });
		}
	}

	seedHistory(fixtures: HistoryFixture[], now: number): void {
		for (const fixture of fixtures) {
			if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
				throw new FixtureError('Every history entry must be an object with a "url".');
			}
			if (typeof fixture.url !== 'string' || !/^https?:\/\//.test(fixture.url)) {
				throw new FixtureError('Every history entry needs an http(s) "url".');
			}
			const daysAgo = fixture.days_ago ?? 0;
			if (typeof daysAgo !== 'number' || !Number.isFinite(daysAgo) || daysAgo < 0) {
				throw new FixtureError('"history[].days_ago" must be a non-negative number.');
			}
			const visitCount = fixture.visitCount ?? 1;
			if (typeof visitCount !== 'number' || !Number.isFinite(visitCount) || visitCount < 1) {
				throw new FixtureError('"history[].visitCount" must be a positive number.');
			}
			this.history.push({
				title: typeof fixture.title === 'string' ? fixture.title : '',
				url: fixture.url,
				lastVisitTime: now - daysAgo * DAY,
				visitCount: Math.floor(visitCount),
			});
		}
	}

	seedStorage(fixture: Record<string, unknown> | undefined): void {
		if (fixture === undefined) {
			return;
		}
		if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
			throw new FixtureError('"storage" must be a plain object of key-value pairs.');
		}
		let current: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(fixture)) {
			try {
				current = putStorageEntry(current, key, value).next;
			} catch (error) {
				throw new FixtureError(error instanceof Error ? error.message : String(error));
			}
		}
		this.kv = current;
	}

	seedPageContext(fixture: PageContextFixture | undefined): void {
		if (fixture === undefined) {
			return;
		}
		if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
			throw new FixtureError('"page_context" must be an object.');
		}
		const rawUrl = typeof fixture.url === 'string' ? fixture.url : typeof fixture.urlPath === 'string' ? fixture.urlPath : 'https://example.com/';
		let urlPath = rawUrl;
		let origin: string | undefined;
		try {
			const parsed = new URL(rawUrl);
			urlPath = stripUrlToPath(rawUrl);
			origin = parsed.origin;
		} catch {
			// Keep provided urlPath if relative.
		}
		this.pageContext = {
			title: typeof fixture.title === 'string' ? fixture.title : '',
			urlPath,
			description: typeof fixture.description === 'string' ? fixture.description : '',
			selection: typeof fixture.selection === 'string' ? fixture.selection : '',
			headings: Array.isArray(fixture.headings) ? fixture.headings.map(String) : [],
			...(origin ? { origin } : {}),
		};
	}

	seedAiClassify(fixtures: AiClassifyFixture[]): void {
		for (const fixture of fixtures) {
			if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture) || typeof fixture.label !== 'string') {
				throw new FixtureError('Every ai_classify fixture must be an object with a string "label".');
			}
			this.aiClassifyFixtures.push({
				...(typeof fixture.contains === 'string' ? { contains: fixture.contains } : {}),
				label: fixture.label,
				reason: typeof fixture.reason === 'string' ? fixture.reason : '',
			});
		}
	}

	seedAiExtract(fixtures: AiExtractFixture[]): void {
		for (const fixture of fixtures) {
			if (
				!fixture ||
				typeof fixture !== 'object' ||
				Array.isArray(fixture) ||
				!fixture.values ||
				typeof fixture.values !== 'object' ||
				Array.isArray(fixture.values)
			) {
				throw new FixtureError('Every ai_extract fixture must be an object with a "values" map.');
			}
			const values: Record<string, string> = {};
			for (const [k, v] of Object.entries(fixture.values as Record<string, unknown>)) {
				if (isSafeRecordKey(k)) {
					values[k] = String(v ?? '');
				}
			}
			this.aiExtractFixtures.push({
				...(typeof fixture.contains === 'string' ? { contains: fixture.contains } : {}),
				values,
			});
		}
	}

	seedAiSummarize(fixtures: AiSummarizeFixture[]): void {
		for (const fixture of fixtures) {
			if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture) || typeof fixture.summary !== 'string') {
				throw new FixtureError('Every ai_summarize fixture must be an object with a string "summary".');
			}
			this.aiSummarizeFixtures.push({
				...(typeof fixture.contains === 'string' ? { contains: fixture.contains } : {}),
				summary: fixture.summary,
				bullets: Array.isArray(fixture.bullets) ? fixture.bullets.map(String) : [],
			});
		}
	}

	private withGroup(tab: Tab): Tab {
		const group = this.groups.find((g) => g.tabIds.includes(tab.id));
		return group ? { ...tab, groupId: group.id } : { ...tab };
	}

	setPendingUrl(id: number, pendingUrl: string | undefined): void {
		const tab = this.tabs.find((t) => t.id === id);
		if (!tab) {
			return;
		}
		if (pendingUrl === undefined) {
			delete tab.pendingUrl;
		} else {
			tab.pendingUrl = pendingUrl;
		}
	}

	/** Internal test helper for incognito / Firefox container isolation (not part of check fixtures). */
	setContext(id: number, context: { incognito?: boolean; cookieStoreId?: string; windowId?: number }): void {
		const tab = this.tabs.find((t) => t.id === id);
		if (!tab) {
			return;
		}
		if ('incognito' in context) {
			if (context.incognito === undefined) {
				delete tab.incognito;
			} else {
				tab.incognito = context.incognito;
			}
		}
		if ('cookieStoreId' in context) {
			if (context.cookieStoreId === undefined) {
				delete tab.cookieStoreId;
			} else {
				tab.cookieStoreId = context.cookieStoreId;
			}
		}
		if ('windowId' in context) {
			if (context.windowId === undefined) {
				delete tab.windowId;
			} else {
				tab.windowId = context.windowId;
			}
		}
	}

	all(): Tab[] {
		return this.tabs.map((tab) => this.withGroup(tab));
	}

	allGroups(): StoredGroup[] {
		return this.groups.map((g) => ({ ...g, tabIds: [...g.tabIds] }));
	}

	allBookmarks(): Bookmark[] {
		return [...this.bookmarks];
	}

	allNotifications(): FakeNotification[] {
		return [...this.notifications];
	}

	allReadingList(): ReadingListItem[] {
		return this.readingList.map((item) => ({ ...item }));
	}

	allStorage(): Record<string, unknown> {
		return structuredClone(this.kv);
	}

	async query(): Promise<Tab[]> {
		return this.all();
	}

	async get(id: number): Promise<Tab | undefined> {
		const found = this.tabs.find((tab) => tab.id === id);
		return found ? this.withGroup(found) : undefined;
	}

	async remove(id: number): Promise<void> {
		this.tabs = this.tabs.filter((tab) => tab.id !== id);
		for (const group of this.groups) {
			group.tabIds = group.tabIds.filter((tid) => tid !== id);
		}
		this.groups = this.groups.filter((g) => g.tabIds.length > 0);
	}

	async create(url: string): Promise<Tab> {
		const tab: Tab = { id: this.next++, title: url, url, pinned: false, active: false, lastAccessed: Date.now() };
		this.tabs.push(tab);
		return tab;
	}

	async focus(id: number): Promise<Tab> {
		// The tab brought to the front is the one used now; the others keep when they were last used.
		const now = Date.now();
		this.tabs = this.tabs.map((t) => (t.id === id ? { ...t, active: true, lastAccessed: now } : { ...t, active: false }));
		return { ...this.tabs.find((t) => t.id === id)! };
	}

	async listGroups(): Promise<TabGroup[]> {
		return this.groups.map(({ id, title, color, collapsed }) => ({ id, title, color, collapsed }));
	}

	async groupTabs(tabIds: number[], options?: { title?: string; color?: TabGroupColor }): Promise<{ groupId: number; title: string; color: TabGroupColor }> {
		const idSet = new Set(tabIds);
		for (const group of this.groups) {
			group.tabIds = group.tabIds.filter((tid) => !idSet.has(tid));
		}
		this.groups = this.groups.filter((g) => g.tabIds.length > 0);
		const group: StoredGroup = {
			id: this.nextGroup++,
			title: options?.title ?? '',
			color: options?.color ?? 'grey',
			collapsed: false,
			tabIds: [...tabIds],
		};
		this.groups.push(group);
		return { groupId: group.id, title: group.title, color: group.color };
	}

	async ungroupTabs(tabIds: number[]): Promise<void> {
		const idSet = new Set(tabIds);
		for (const group of this.groups) {
			group.tabIds = group.tabIds.filter((tid) => !idSet.has(tid));
		}
		this.groups = this.groups.filter((g) => g.tabIds.length > 0);
	}

	async listBookmarks(options?: { query?: string; url?: string; limit?: number }): Promise<Bookmark[]> {
		const q = options?.query?.toLowerCase();
		const filtered = options?.url !== undefined
			? this.bookmarks.filter((b) => b.url === options.url)
			: q
				? this.bookmarks.filter((b) => b.title.toLowerCase().includes(q) || b.url.toLowerCase().includes(q))
				: this.bookmarks;
		return options?.limit !== undefined ? filtered.slice(0, options.limit) : [...filtered];
	}

	async getBookmark(id: string): Promise<Bookmark | undefined> {
		const found = this.bookmarks.find((b) => b.id === id);
		return found ? { ...found } : undefined;
	}

	async createBookmark(title: string, url: string): Promise<{ id: string; title: string; url: string }> {
		const created: Bookmark = { id: String(this.nextBookmark++), title, url, parentId: '1' };
		this.bookmarks.push(created);
		return { id: created.id, title: created.title, url: created.url };
	}

	async removeBookmark(id: string): Promise<{ id: string; title: string; url: string } | undefined> {
		const index = this.bookmarks.findIndex((b) => b.id === id);
		if (index < 0) {
			return undefined;
		}
		const [removed] = this.bookmarks.splice(index, 1);
		return { id: removed!.id, title: removed!.title, url: removed!.url };
	}

	async queryIdleState(thresholdBucket: IdleThresholdBucket): Promise<IdleStateResult> {
		const base = quantizeIdle(this.idleState.state, thresholdBucket);
		return {
			...base,
			...(this.idleState.bucket ? { bucket: this.idleState.bucket } : {}),
		};
	}

	async notify(title: string, message: string): Promise<NotificationResult> {
		const id = `notif-${this.nextNotification++}`;
		this.notifications.push({ id, title, message });
		return { id, title };
	}

	async listReadingList(options?: { hasBeenRead?: boolean; limit?: number }): Promise<ReadingListItem[]> {
		const filtered =
			options?.hasBeenRead === undefined
				? this.readingList
				: this.readingList.filter((item) => item.hasBeenRead === options.hasBeenRead);
		const copy = filtered.map((item) => ({ ...item }));
		return options?.limit !== undefined ? copy.slice(0, options.limit) : copy;
	}

	async addReadingList(title: string, url: string, hasBeenRead = false): Promise<ReadingListAddResult> {
		const existingIndex = this.readingList.findIndex((item) => item.url === url);
		const previous = existingIndex >= 0 ? { ...this.readingList[existingIndex]! } : undefined;
		const entry: ReadingListItem = { title, url, hasBeenRead };
		if (existingIndex >= 0) {
			this.readingList[existingIndex] = entry;
		} else {
			this.readingList.push(entry);
		}
		return previous ? { ...entry, previous } : { ...entry };
	}

	async removeReadingList(url: string): Promise<ReadingListItem | undefined> {
		const index = this.readingList.findIndex((item) => item.url === url);
		if (index < 0) {
			return undefined;
		}
		const [removed] = this.readingList.splice(index, 1);
		return { ...removed! };
	}

	async searchHistory(options: { query?: string; startTime: number; limit?: number; origin?: string }): Promise<RawHistoryItem[]> {
		const q = options.query?.toLowerCase();
		const filtered = this.history
			.filter((item) => {
				if (options.origin && !sameOrigin(item.url, options.origin)) {
					return false;
				}
				if (typeof item.lastVisitTime === 'number' && item.lastVisitTime < options.startTime) {
					return false;
				}
				if (q && !(item.title ?? '').toLowerCase().includes(q) && !item.url.toLowerCase().includes(q)) {
					return false;
				}
				return true;
			})
			.sort((a, b) => {
				const ta = typeof a.lastVisitTime === 'number' && Number.isFinite(a.lastVisitTime) ? a.lastVisitTime : 0;
				const tb = typeof b.lastVisitTime === 'number' && Number.isFinite(b.lastVisitTime) ? b.lastVisitTime : 0;
				return tb - ta;
			});
		return options.limit !== undefined ? filtered.slice(0, options.limit) : filtered;
	}

	async storageGet(key: string): Promise<{ key: string; value: unknown; found: boolean }> {
		const safeKey = validateStorageKey(key);
		if (!Object.hasOwn(this.kv, safeKey)) {
			return { key: safeKey, value: null, found: false };
		}
		return { key: safeKey, value: structuredClone(this.kv[safeKey] ?? null), found: true };
	}

	async storageSet(key: string, value: unknown): Promise<{ key: string; value: unknown }> {
		const updated = putStorageEntry(this.kv, key, value);
		this.kv = updated.next;
		return { key: updated.key, value: structuredClone(updated.value) };
	}

	async storageDelete(key: string): Promise<{ key: string; deleted: boolean }> {
		const safeKey = validateStorageKey(key);
		if (!Object.hasOwn(this.kv, safeKey)) {
			return { key: safeKey, deleted: false };
		}
		const { [safeKey]: _removed, ...rest } = this.kv;
		this.kv = rest;
		return { key: safeKey, deleted: true };
	}

	async readPageContext(): Promise<PageContextData> {
		if (this.pageContext) {
			return structuredClone(this.pageContext);
		}
		const target = this.tabs.find((t) => t.active) ?? this.tabs.at(-1);
		if (!target) {
			throw new CallError('host_not_found', 'No active web page is open.');
		}
		const parsed = new URL(target.url);
		return {
			title: target.title,
			urlPath: stripUrlToPath(target.url),
			description: target.title,
			selection: '',
			headings: [target.title],
			origin: parsed.origin,
		};
	}

	async aiClassify(input: AiClassifyInput): Promise<AiClassifyOutput> {
		const lower = input.text.toLowerCase();
		const matched = this.aiClassifyFixtures.find((f) => !f.contains || lower.includes(f.contains.toLowerCase()));
		if (matched) {
			const label = input.labels.includes(matched.label) ? matched.label : input.labels[0]!;
			return { label, reason: matched.reason };
		}
		return { label: input.labels[0]!, reason: 'Default sandbox classification.' };
	}

	async aiExtract(input: AiExtractInput): Promise<AiExtractOutput> {
		const lower = input.text.toLowerCase();
		const matched = this.aiExtractFixtures.find((f) => !f.contains || lower.includes(f.contains.toLowerCase()));
		const values: Record<string, string> = {};
		for (const field of input.fields) {
			values[field] = matched && Object.hasOwn(matched.values, field) ? matched.values[field]! : '';
		}
		return { values };
	}

	async aiSummarize(input: AiSummarizeInput): Promise<AiSummarizeOutput> {
		const lower = input.text.toLowerCase();
		const maxBullets = input.maxBullets ?? 5;
		const matched = this.aiSummarizeFixtures.find((f) => !f.contains || lower.includes(f.contains.toLowerCase()));
		if (matched) {
			return {
				summary: matched.summary,
				bullets: matched.bullets.slice(0, maxBullets),
			};
		}
		return {
			summary: input.text.slice(0, 140),
			bullets: [input.text.slice(0, 80)].slice(0, maxBullets),
		};
	}
}

export { FakeTabs as FakeBrowser };

export interface ChromeSandbox extends Sandbox {
	tabs: FakeTabs;
	close(): Promise<void>;
}

/** A sandbox on a fresh in-memory browser. */
export async function startChromeSandbox(): Promise<ChromeSandbox> {
	const tabs = new FakeTabs();
	let surface: Surface | undefined;
	// What each trigger acted on (`once`), until the next reset.
	const states = new Map<string, TriggerState>();
	const current = () => {
		if (!surface) {
			throw new Error('The sandbox was not prepared with a surface.');
		}
		return surface;
	};
	return {
		tabs,
		async prepare(next) {
			surface = next;
		},
		async reset() {
			tabs.reset();
			states.clear();
		},
		async seed(fixtures) {
			const {
				tabs: tabList = [],
				groups: groupList = [],
				bookmarks: bookmarkList = [],
				idle,
				reading_list: readingList = [],
				history: historyList = [],
				storage,
				page_context: pageContext,
				ai_classify: aiClassifyList = [],
				ai_extract: aiExtractList = [],
				ai_summarize: aiSummarizeList = [],
				...rest
			} = fixtures as Record<string, unknown>;
			const unknown = Object.keys(rest);
			if (unknown.length > 0) {
				throw new FixtureError(
					`The browser has no fixtures called ${unknown.map((k) => `"${k}"`).join(', ')}: only "tabs", "groups", "bookmarks", "idle", "reading_list", "history", "storage", "page_context", "ai_classify", "ai_extract", and "ai_summarize".`,
				);
			}
			if (!Array.isArray(tabList)) {
				throw new FixtureError('"tabs" must be a list.');
			}
			if (!Array.isArray(groupList)) {
				throw new FixtureError('"groups" must be a list.');
			}
			if (!Array.isArray(bookmarkList)) {
				throw new FixtureError('"bookmarks" must be a list.');
			}
			if (!Array.isArray(readingList)) {
				throw new FixtureError('"reading_list" must be a list.');
			}
			if (!Array.isArray(historyList)) {
				throw new FixtureError('"history" must be a list.');
			}
			if (!Array.isArray(aiClassifyList)) {
				throw new FixtureError('"ai_classify" must be a list.');
			}
			if (!Array.isArray(aiExtractList)) {
				throw new FixtureError('"ai_extract" must be a list.');
			}
			if (!Array.isArray(aiSummarizeList)) {
				throw new FixtureError('"ai_summarize" must be a list.');
			}
			const now = Date.now();
			tabs.seed(tabList as TabFixture[], now);
			tabs.seedGroups(groupList as GroupFixture[]);
			tabs.seedBookmarks(bookmarkList as BookmarkFixture[]);
			tabs.seedIdle(idle as IdleFixture | undefined);
			tabs.seedReadingList(readingList as ReadingListFixture[]);
			tabs.seedHistory(historyList as HistoryFixture[], now);
			tabs.seedStorage(storage as Record<string, unknown> | undefined);
			tabs.seedPageContext(pageContext as PageContextFixture | undefined);
			tabs.seedAiClassify(aiClassifyList as AiClassifyFixture[]);
			tabs.seedAiExtract(aiExtractList as AiExtractFixture[]);
			tabs.seedAiSummarize(aiSummarizeList as AiSummarizeFixture[]);
			return { users: { [PERSON]: [] } };
		},
		async scopes(_user, scopes) {
			// No roles: what the person approved is all there is.
			return Object.fromEntries(scopes.map((scope) => [scope, current().scopes[scope] !== undefined]));
		},
		async call(user, capability, input) {
			if (user !== PERSON) {
				throw new SandboxCallError('sandbox_no_user', `The browser has one person, "${PERSON}", not "${user}".`);
			}
			const declared = current().capabilities[capability];
			if (!declared) {
				throw new SandboxCallError('graft_unknown_capability', `The browser has no "${capability}".`);
			}
			if (!compileSchema(declared.input as object)(input ?? {})) {
				throw new SandboxCallError('graft_invalid_input', `Invalid input for "${capability}".`);
			}
			try {
				return await tabsPerform(tabs)(capability, declared, input ?? {});
			} catch (error) {
				throw error instanceof CallError ? new SandboxCallError(error.code, error.message) : error;
			}
		},
		async slotInstances(_user, slot) {
			return current().slots[slot] ? [{}] : [];
		},
		async assert(kind, expected) {
			if (kind === 'tabs' && Array.isArray(expected)) {
				const open = tabs
					.all()
					.map((tab) => tab.title)
					.sort();
				const want = expected.map(String).sort();
				return { ok: JSON.stringify(open) === JSON.stringify(want), actual: open };
			}
			if (kind === 'groups' && Array.isArray(expected)) {
				const open = tabs
					.allGroups()
					.map((g) => g.title)
					.sort();
				const want = expected.map(String).sort();
				return { ok: JSON.stringify(open) === JSON.stringify(want), actual: open };
			}
			if (kind === 'bookmarks' && Array.isArray(expected)) {
				const open = tabs
					.allBookmarks()
					.map((b) => b.title)
					.sort();
				const want = expected.map(String).sort();
				return { ok: JSON.stringify(open) === JSON.stringify(want), actual: open };
			}
			if (kind === 'reading_list' && Array.isArray(expected)) {
				const open = tabs
					.allReadingList()
					.map((item) => item.title)
					.sort();
				const want = expected.map(String).sort();
				return { ok: JSON.stringify(open) === JSON.stringify(want), actual: open };
			}
			if (kind === 'notifications' && Array.isArray(expected)) {
				const sent = tabs
					.allNotifications()
					.map((n) => n.title)
					.sort();
				const want = expected.map(String).sort();
				return { ok: JSON.stringify(sent) === JSON.stringify(want), actual: sent };
			}
			if (kind === 'storage' && typeof expected === 'object' && expected !== null && !Array.isArray(expected)) {
				const actual = tabs.allStorage();
				const ok = Object.entries(expected as Record<string, unknown>).every(
					([k, v]) => Object.hasOwn(actual, k) && canonicalJson(actual[k] ?? null) === canonicalJson(v ?? null),
				);
				return { ok, actual };
			}
			return {
				ok: false,
				actual: `The browser has no assertion "${kind}" of that shape: use {"tabs": [...]}, {"groups": [...]}, {"bookmarks": [...]}, {"reading_list": [...]}, {"notifications": [...]}, or {"storage": {...}}.`,
			};
		},
		async fire(options) {
			const key = options.trigger;
			const installed = {
				id: options.build.spec.id,
				build: options.build,
				specHash: options.build.spec.hash,
				triggerGrants: { [options.trigger]: options.grant },
				manifest: { triggers: { [options.trigger]: { limit: options.limit } } },
			} as unknown as Installed;
			const declared = options.build.triggers?.[options.trigger];
			let subject: unknown;
			if (declared?.event && options.target) {
				const found = tabs.all().find((t) => {
					if (typeof options.target!.title === 'string' && t.title !== options.target!.title) {
						return false;
					}
					if (typeof options.target!.url === 'string' && t.url !== options.target!.url) {
						return false;
					}
					if (typeof options.target!.id === 'number' && t.id !== options.target!.id) {
						return false;
					}
					return true;
				});
				if (!found) {
					throw new FixtureError(`No tab matches event target ${JSON.stringify(options.target)}.`);
				}
				subject = tabJson(found);
			}
			const { run, state } = await runInstalledTrigger({
				installed,
				surface: current(),
				trigger: options.trigger,
				perform: tabsPerform(tabs, () => options.now),
				state: states.get(key) ?? { specHash: options.build.spec.hash, failures: 0, handled: [] },
				now: options.now,
				...(subject !== undefined ? { subject } : {}),
			});
			states.set(key, state);
			return run;
		},
		close: async () => {},
	};
}

/** Verifies builds for the browser surface in one in-memory browser. */
export async function verifyInChrome(
	targets: VerifyTarget[],
	options: { sandbox?: ChromeSandbox; grant?: string[]; triggerGrant?: Record<string, string[]> } = {},
): Promise<Verification[]> {
	const sandbox = options.sandbox ?? (await startChromeSandbox());
	const results: Verification[] = [];
	for (const target of targets) {
		results.push(
			await verifyBuild({
				...target,
				format: extensionFormatForBuild(target.surface.host, target.build),
				sandbox,
				createCan,
				...(options.grant ? { grant: options.grant } : {}),
				...(options.triggerGrant ? { triggerGrant: options.triggerGrant } : {}),
			}),
		);
	}
	return results;
}
