import type { Bookmark, Tab, TabGroupColor, Tabs } from '../browser/tabs.ts';

/**
 * The browser surface's browser APIs over `browser.tabs`, `browser.tabGroups`
 * and `browser.bookmarks`, in the background script. Only what ../browser/tabs.ts
 * asks for.
 */

export interface ChromeTabsContext {
	windowId?: number;
	cookieStoreId?: string;
}

export function cookieStoreIdOf(tab: chrome.tabs.Tab | undefined): string | undefined {
	const raw = (tab as { cookieStoreId?: unknown } | undefined)?.cookieStoreId;
	return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

export function toTab(tab: chrome.tabs.Tab): Tab {
	const cookieStoreId = cookieStoreIdOf(tab);
	return {
		id: tab.id ?? -1,
		title: tab.title ?? '',
		url: tab.url ?? '',
		...(typeof tab.pendingUrl === 'string' && tab.pendingUrl.length > 0 ? { pendingUrl: tab.pendingUrl } : {}),
		pinned: tab.pinned,
		active: tab.active,
		...(typeof (tab as { lastAccessed?: number }).lastAccessed === 'number' ? { lastAccessed: (tab as { lastAccessed?: number }).lastAccessed! } : {}),
		...(typeof tab.groupId === 'number' && tab.groupId >= 0 ? { groupId: tab.groupId } : {}),
		...(typeof tab.incognito === 'boolean' ? { incognito: tab.incognito } : {}),
		...(cookieStoreId ? { cookieStoreId } : {}),
		...(typeof tab.windowId === 'number' ? { windowId: tab.windowId } : {}),
	};
}

function flattenBookmarks(nodes: chrome.bookmarks.BookmarkTreeNode[]): chrome.bookmarks.BookmarkTreeNode[] {
	const out: chrome.bookmarks.BookmarkTreeNode[] = [];
	const visit = (list: chrome.bookmarks.BookmarkTreeNode[]) => {
		for (const node of list) {
			if (typeof node.url === 'string' && node.url.length > 0) {
				out.push(node);
			}
			if (node.children) {
				visit(node.children);
			}
		}
	};
	visit(nodes);
	return out;
}

export function chromeTabs(context?: ChromeTabsContext): Tabs {
	return {
		async query() {
			return (await browser.tabs.query({})).filter((tab) => typeof tab.id === 'number').map(toTab);
		},
		async get(id) {
			try {
				return toTab(await browser.tabs.get(id));
			} catch {
				return undefined;
			}
		},
		async remove(id) {
			await browser.tabs.remove(id);
		},
		async create(url) {
			const createProperties: chrome.tabs.CreateProperties & { cookieStoreId?: string } = {
				url,
				active: false,
				...(typeof context?.windowId === 'number' ? { windowId: context.windowId } : {}),
				...(typeof context?.cookieStoreId === 'string' && context.cookieStoreId.length > 0 ? { cookieStoreId: context.cookieStoreId } : {}),
			};
			return toTab(await browser.tabs.create(createProperties));
		},
		async focus(id) {
			const tab = await browser.tabs.update(id, { active: true });
			if (tab?.windowId !== undefined) {
				await browser.windows.update(tab.windowId, { focused: true });
			}
			return toTab(tab!);
		},
		async listGroups() {
			const groups = await browser.tabGroups.query({});
			return groups.map((g) => ({
				id: g.id,
				title: g.title ?? '',
				color: g.color as TabGroupColor,
				collapsed: g.collapsed,
			}));
		},
		async groupTabs(tabIds, options) {
			const groupId = await browser.tabs.group({ tabIds: tabIds as [number, ...number[]] });
			const updated = await browser.tabGroups.update(groupId, {
				...(options?.title !== undefined ? { title: options.title } : {}),
				...(options?.color !== undefined ? { color: options.color } : {}),
			});
			return {
				groupId: updated?.id ?? groupId,
				title: updated?.title ?? options?.title ?? '',
				color: (updated?.color ?? options?.color ?? 'grey') as TabGroupColor,
			};
		},
		async ungroupTabs(tabIds) {
			await browser.tabs.ungroup(tabIds as [number, ...number[]]);
		},
		async listBookmarks(options) {
			const nodes = options?.url
				? await browser.bookmarks.search({ url: options.url })
				: options?.query
					? await browser.bookmarks.search(options.query)
					: flattenBookmarks(await browser.bookmarks.getTree());
			const bookmarks: Bookmark[] = nodes
				.filter((n): n is chrome.bookmarks.BookmarkTreeNode & { url: string } => typeof n.url === 'string' && n.url.length > 0)
				.map((n) => ({
					id: n.id,
					title: n.title,
					url: n.url,
					parentId: n.parentId ?? null,
				}));
			return options?.limit !== undefined ? bookmarks.slice(0, options.limit) : bookmarks;
		},
		async getBookmark(id) {
			let existing: chrome.bookmarks.BookmarkTreeNode | undefined;
			try {
				[existing] = await browser.bookmarks.get(id);
			} catch {
				return undefined;
			}
			if (!existing || !existing.url) {
				return undefined;
			}
			return { id: existing.id, title: existing.title, url: existing.url, parentId: existing.parentId ?? null };
		},
		async createBookmark(title, url) {
			const created = await browser.bookmarks.create({ title, url });
			return { id: created.id, title: created.title, url: created.url ?? url };
		},
		async removeBookmark(id) {
			let existing: chrome.bookmarks.BookmarkTreeNode | undefined;
			try {
				[existing] = await browser.bookmarks.get(id);
			} catch {
				return undefined;
			}
			if (!existing || !existing.url) {
				return undefined;
			}
			await browser.bookmarks.remove(id);
			return { id: existing.id, title: existing.title, url: existing.url };
		},
	};
}
