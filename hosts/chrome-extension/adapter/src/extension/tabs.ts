import type { Bookmark, Tab, TabGroupColor, Tabs } from '../browser/tabs.ts';
import { webext } from './webext.ts';

/**
 * The browser surface's browser APIs over `tabs`, `tabGroups` and `bookmarks`
 * (via `browser` in Firefox or `chrome` in Chromium), in the background script.
 * Only what ../browser/tabs.ts asks for.
 */

export function toTab(tab: chrome.tabs.Tab): Tab {
	return {
		id: tab.id ?? -1,
		title: tab.title ?? '',
		url: tab.url ?? '',
		pinned: tab.pinned,
		active: tab.active,
		...(typeof (tab as { lastAccessed?: number }).lastAccessed === 'number' ? { lastAccessed: (tab as { lastAccessed?: number }).lastAccessed! } : {}),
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

export function chromeTabs(): Tabs {
	return {
		async query() {
			return (await webext.tabs.query({})).filter((tab) => typeof tab.id === 'number').map(toTab);
		},
		async get(id) {
			try {
				return toTab(await webext.tabs.get(id));
			} catch {
				return undefined;
			}
		},
		async remove(id) {
			await webext.tabs.remove(id);
		},
		async create(url) {
			return toTab(await webext.tabs.create({ url, active: false }));
		},
		async focus(id) {
			const tab = await webext.tabs.update(id, { active: true });
			if (tab?.windowId !== undefined) {
				await webext.windows.update(tab.windowId, { focused: true });
			}
			return toTab(tab!);
		},
		async listGroups() {
			const groups = await webext.tabGroups.query({});
			return groups.map((g) => ({
				id: g.id,
				title: g.title ?? '',
				color: g.color as TabGroupColor,
				collapsed: g.collapsed,
			}));
		},
		async groupTabs(tabIds, options) {
			const groupId = await webext.tabs.group({ tabIds: tabIds as [number, ...number[]] });
			const updated = await webext.tabGroups.update(groupId, {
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
			await webext.tabs.ungroup(tabIds as [number, ...number[]]);
		},
		async listBookmarks(options) {
			const nodes = options?.query ? await webext.bookmarks.search(options.query) : flattenBookmarks(await webext.bookmarks.getTree());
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
		async createBookmark(title, url) {
			const created = await webext.bookmarks.create({ title, url });
			return { id: created.id, title: created.title, url: created.url ?? url };
		},
		async removeBookmark(id) {
			let existing: chrome.bookmarks.BookmarkTreeNode | undefined;
			try {
				[existing] = await webext.bookmarks.get(id);
			} catch {
				return undefined;
			}
			if (!existing || !existing.url) {
				return undefined;
			}
			await webext.bookmarks.remove(id);
			return { id: existing.id, title: existing.title, url: existing.url };
		},
	};
}
