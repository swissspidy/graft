import type { Capability } from '@swissspidy/graft-core';
import type { Perform } from '../host/gateway.ts';
import { CallError, checkOutput } from '../host/http.ts';
import { tabsBinding } from './surface.ts';

/**
 * The browser surface's capabilities, over a small tab API: Chrome's in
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
	pinned: boolean;
	active: boolean;
	/** When it was last active, in ms since the epoch. */
	lastAccessed?: number;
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
	listBookmarks(options?: { query?: string; limit?: number }): Promise<Bookmark[]>;
	/** Creates a bookmark with title and url. */
	createBookmark(title: string, url: string): Promise<{ id: string; title: string; url: string }>;
	/** Removes a bookmark by id, returning the removed bookmark, or undefined when missing. */
	removeBookmark(id: string): Promise<{ id: string; title: string; url: string } | undefined>;
}

const DAY = 24 * 60 * 60 * 1000;
const GROUP_COLORS = new Set<string>(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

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

async function run(tabs: Tabs, capability: Capability, input: Record<string, unknown>, now: number): Promise<unknown> {
	const { api } = tabsBinding(capability);
	switch (api) {
		case 'tabs.list':
			return { tabs: listTabs(await tabs.query(), input, now).map(tabJson) };
		case 'tabs.close': {
			const tab = await existing(tabs, input.id);
			await tabs.remove(tab.id);
			return tabJson(tab);
		}
		case 'tabs.open': {
			const url = typeof input.url === 'string' ? input.url : '';
			// The schema says so too; this is the one place a page address leaves the extension, so it is checked twice.
			if (!/^https?:\/\//.test(url)) {
				throw new CallError('graft_invalid_input', 'Only web pages (http or https) can be opened.');
			}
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
			const url = typeof input.url === 'string' ? input.url : '';
			if (!title) {
				throw new CallError('graft_invalid_input', 'A bookmark needs a title.');
			}
			if (!/^https?:\/\//.test(url)) {
				throw new CallError('graft_invalid_input', 'Only web pages (http or https) can be bookmarked.');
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
		default:
			throw new CallError('graft_invalid_binding', `Unknown browser function "${String(api)}".`);
	}
}

/** Capability calls as tab functions. `now` is the clock `unusedForDays` counts to (a trigger run's, say). */
export function tabsPerform(tabs: Tabs, now: () => number = Date.now): Perform {
	return async (_name, capability, input) => {
		let body: unknown;
		try {
			body = await run(tabs, capability, isObject(input) ? input : {}, now());
		} catch (error) {
			throw error instanceof CallError ? error : new CallError('host_error', `The browser refused: ${(error as Error).message}`);
		}
		const { output, problems } = checkOutput(capability, body);
		if (problems.length > 0) {
			throw new CallError('graft_drift', `The browser's answer does not match the surface (${problems.slice(0, 3).join('; ')}).`, problems);
		}
		return output;
	};
}
