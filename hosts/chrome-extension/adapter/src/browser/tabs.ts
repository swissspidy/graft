import type { Capability } from '@swissspidy/graft-core';
import type { Perform } from '../host/gateway.ts';
import { CallError, checkOutput } from '../host/http.ts';
import { hasUrlCredentials, isTrustworthyOrigin, sameOrigin } from '../host/offers.ts';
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
			if (!/^https?:\/\//.test(url) || /[\u0000-\u001f\u007f]/.test(url)) {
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
			if (!/^https?:\/\//.test(url) || /[\u0000-\u001f\u007f]/.test(url)) {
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

export interface OriginScopeOptions {
	/** Exact `http(s)://` URL literals embedded in the build's static event inputs/contexts. */
	allowedUrls?: ReadonlySet<string>;
	/**
	 * When true (default), `create` and `createBookmark` only accept URLs that
	 * are either in `allowedUrls` or already exist as an open tab or bookmark
	 * on `origin`, so a build cannot tuck read data into a fresh query string.
	 * Pass `false` only for the user's own Undo calls.
	 */
	restrictUrls?: boolean;
	/**
	 * Granted scopes for this customization. When provided, `checkTargetUrl`
	 * only checks existing tabs if `tabs:read` is granted and existing
	 * bookmarks if `bookmarks:read` is granted, preventing a `tabs:write`-only
	 * build from probing tab or bookmark existence.
	 */
	grantedScopes?: ReadonlySet<string>;
	/**
	 * When set, confines tabs and tab groups to matching private (`true`) or
	 * non-private (`false`) browsing windows (ADR 0021 Q12).
	 */
	incognito?: boolean;
	/**
	 * When set (Firefox Containers), confines tabs and tab groups to the exact
	 * `cookieStoreId` container (ADR 0021 Q12).
	 */
	cookieStoreId?: string;
}

/**
 * Wraps a `Tabs` implementation so every read and write is confined to a
 * single trustworthy `origin` (ADR 0021).
 *
 * - Tabs and bookmarks on other origins (and non-http(s) pages, or tabs
 *   currently navigating to another origin via `pendingUrl`) are hidden on
 *   list calls and refused with `graft_origin_mismatch` on targeted calls.
 * - Tab groups are listed only when they contain at least one tab and every
 *   tab in the group is on `origin`, so unrelated or mixed group titles stay
 *   hidden.
 * - `create` and `createBookmark` must target `origin` (with no credentials)
 *   and, unless `restrictUrls: false`, must match a literal URL from the build
 *   or an existing same-origin tab/bookmark URL permitted by `grantedScopes`
 *   (`graft_url_not_allowed`).
 */
export function originScopedTabs(inner: Tabs, origin: string, options: OriginScopeOptions = {}): Tabs {
	const trustworthy = isTrustworthyOrigin(origin);
	const restrictUrls = options.restrictUrls !== false;
	const allowedUrls = options.allowedUrls;
	const canReadTabs = options.grantedScopes ? options.grantedScopes.has('tabs:read') : true;
	const canReadBookmarks = options.grantedScopes ? options.grantedScopes.has('bookmarks:read') : true;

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
		if (canReadTabs) {
			const openTabs = await inner.query();
			if (openTabs.some((tab) => tabInOrigin(tab) && tab.url === url)) {
				return;
			}
		}
		if (canReadBookmarks) {
			const bookmarks = await inner.listBookmarks({ url });
			if (bookmarks.some((bookmark) => sameOrigin(bookmark.url, origin) && bookmark.url === url)) {
				return;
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
	};
}
