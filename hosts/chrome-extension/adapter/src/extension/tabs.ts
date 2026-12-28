import {
	IDLE_THRESHOLD_SECONDS,
	stripUrlToPath,
	type AiClassifyInput,
	type AiClassifyOutput,
	type AiExtractInput,
	type AiExtractOutput,
	type AiSummarizeInput,
	type AiSummarizeOutput,
	type Bookmark,
	type IdleBucket,
	type PageContextData,
	type RawHistoryItem,
	type ReadingListItem,
	type Tab,
	type TabGroupColor,
	type Tabs,
} from '../browser/tabs.ts';
import { CallError } from '../host/http.ts';
import { sameOrigin } from '../host/offers.ts';

/**
 * The browser surface's browser APIs over WebExtension APIs (`browser.tabs`,
 * `browser.tabGroups`, `browser.bookmarks`, `browser.idle`, `browser.notifications`,
 * `browser.readingList`, `browser.history`, `browser.scripting`), in the
 * background script. Only what ../browser/tabs.ts asks for.
 */

export interface ChromeTabsStorageHooks {
	get(key: string): Promise<{ key: string; value: unknown; found: boolean }>;
	set(key: string, value: unknown): Promise<{ key: string; value: unknown }>;
	delete(key: string): Promise<{ key: string; deleted: boolean }>;
}

export interface ChromeTabsAiHooks {
	aiClassify(input: AiClassifyInput, signal?: AbortSignal): Promise<AiClassifyOutput>;
	aiExtract(input: AiExtractInput, signal?: AbortSignal): Promise<AiExtractOutput>;
	aiSummarize(input: AiSummarizeInput, signal?: AbortSignal): Promise<AiSummarizeOutput>;
}

export interface ChromeTabsContext {
	tabId?: number;
	windowId?: number;
	incognito?: boolean;
	cookieStoreId?: string;
	origin?: string;
	storage?: ChromeTabsStorageHooks;
	ai?: ChromeTabsAiHooks;
}

/** Inline 1x1 transparent PNG data URL for Chrome notifications (avoids web_accessible_resources). */
export const NOTIFICATION_ICON_DATA_URL =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export interface RawCollectedPageContext {
	origin: string;
	href: string;
	title: string;
	description: string;
	selection: string;
	headings: string[];
}

/**
 * Injected into a tab's top-level frame (ISOLATED world) via
 * `browser.scripting.executeScript`. Keep it completely self-contained with NO
 * inner functions, arrow functions, or outer references: esbuild's `keepNames`
 * injects a module-level helper around nested functions, which does not exist
 * after `func.toString()`. Never reads password or form inputs.
 */
export function collectPageContext(): RawCollectedPageContext {
	const formSel = 'form, input, textarea, select, [contenteditable]';
	const title = (document.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
	let description = '';
	const metaDesc =
		document.querySelector('meta[name="description"]') ||
		document.querySelector('meta[property="og:description"]');
	if (metaDesc) {
		const content = metaDesc.getAttribute('content');
		if (content) {
			description = content.replace(/\s+/g, ' ').trim().slice(0, 500);
		}
	}
	if (!description) {
		const paragraphs = document.querySelectorAll('article p, main p, p');
		let acc = '';
		for (let i = 0; i < paragraphs.length && acc.length < 500; i++) {
			const node = paragraphs[i];
			if (!node || node.closest(formSel) || node.querySelector(formSel)) {
				continue;
			}
			const raw = (node.textContent || '').replace(/\s+/g, ' ').trim();
			if (!raw) {
				continue;
			}
			acc = acc ? `${acc} ${raw}` : raw;
		}
		description = acc.slice(0, 500);
	}
	if (!description && title) {
		description = title;
	}
	let selection = '';
	const activeEl = document.activeElement;
	const inFormControl =
		activeEl instanceof HTMLInputElement ||
		activeEl instanceof HTMLTextAreaElement ||
		activeEl instanceof HTMLSelectElement ||
		(activeEl instanceof HTMLElement && activeEl.isContentEditable);
	if (!inFormControl && typeof window.getSelection === 'function') {
		const sel = window.getSelection();
		if (sel) {
			const anchorNode = sel.anchorNode;
			const focusNode = sel.focusNode;
			const anchorEl = anchorNode && anchorNode.nodeType === 1 ? (anchorNode as Element) : anchorNode ? anchorNode.parentElement : null;
			const focusEl = focusNode && focusNode.nodeType === 1 ? (focusNode as Element) : focusNode ? focusNode.parentElement : null;
			let touchesForm = Boolean((anchorEl && anchorEl.closest(formSel)) || (focusEl && focusEl.closest(formSel)));
			if (!touchesForm && sel.rangeCount > 0) {
				for (let r = 0; r < sel.rangeCount && !touchesForm; r++) {
					const range = sel.getRangeAt(r);
					const ancestor = range.commonAncestorContainer;
					const containerEl = ancestor && ancestor.nodeType === 1 ? (ancestor as Element) : ancestor ? ancestor.parentElement : null;
					if (containerEl) {
						if (containerEl.closest(formSel)) {
							touchesForm = true;
						} else if (typeof sel.containsNode === 'function') {
							const controls = containerEl.querySelectorAll(formSel);
							for (let c = 0; c < controls.length; c++) {
								if (sel.containsNode(controls[c]!, true)) {
									touchesForm = true;
									break;
								}
							}
						} else if (containerEl.querySelector(formSel)) {
							touchesForm = true;
						}
					}
				}
			}
			if (!touchesForm) {
				selection = sel.toString().replace(/\s+/g, ' ').trim().slice(0, 2000);
			}
		}
	}
	const headings: string[] = [];
	const seenHeadings: Record<string, boolean> = {};
	const headingNodes = document.querySelectorAll('h1, h2, h3');
	for (let i = 0; i < headingNodes.length && headings.length < 10; i++) {
		const h = headingNodes[i];
		if (!h || h.closest(formSel) || h.querySelector(formSel)) {
			continue;
		}
		const text = (h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
		if (text && !Object.prototype.hasOwnProperty.call(seenHeadings, text)) {
			seenHeadings[text] = true;
			headings.push(text);
		}
	}
	return {
		origin: self.origin,
		href: location.href,
		title,
		description,
		selection,
		headings,
	};
}

/**
 * Checks whether an optional browser permission is supported by this browser's
 * manifest and currently granted via `browser.permissions.contains`, BEFORE
 * checking API object presence (in Chrome MV3, namespaces for ungranted
 * optional permissions are `undefined` until granted).
 */
export async function checkOptionalPermission(permission: string, apiAvailable: boolean, featureName: string): Promise<void> {
	const manifest = typeof browser.runtime?.getManifest === 'function' ? browser.runtime.getManifest() : undefined;
	const declaredOptional = manifest?.optional_permissions as readonly string[] | undefined;
	if (Array.isArray(declaredOptional) && !declaredOptional.includes(permission)) {
		throw new CallError('host_unsupported', `${featureName} is not supported in this browser.`);
	}
	if (typeof browser.permissions?.contains === 'function') {
		let granted = false;
		try {
			granted = await browser.permissions.contains({ permissions: [permission as chrome.runtime.ManifestPermission] });
		} catch {
			throw new CallError('host_unsupported', `${featureName} is not supported in this browser.`);
		}
		if (!granted) {
			throw new CallError('host_permission_missing', `Grant the "${permission}" browser permission in Graft Options to use ${featureName}.`);
		}
	}
	if (!apiAvailable) {
		throw new CallError('host_unsupported', `${featureName} is not supported in this browser.`);
	}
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
		async queryIdleState(thresholdBucket) {
			await checkOptionalPermission('idle', typeof browser.idle?.queryState === 'function', 'Idle state');
			const thresholdSec = IDLE_THRESHOLD_SECONDS[thresholdBucket];
			const [state, s60, s300, s900] = await Promise.all([
				browser.idle.queryState(thresholdSec),
				browser.idle.queryState(60),
				browser.idle.queryState(300),
				browser.idle.queryState(900),
			]);
			const locked = state === 'locked' || s60 === 'locked';
			const bucket: IdleBucket =
				locked
					? '15m+'
					: s60 === 'active'
						? 'active'
						: s300 === 'active'
							? '1-5m'
							: s900 === 'active'
								? '5-15m'
								: '15m+';
			return { state, bucket, locked, thresholdBucket };
		},
		async notify(title, message) {
			await checkOptionalPermission('notifications', typeof browser.notifications?.create === 'function', 'Browser notifications');
			const id = await browser.notifications.create({
				type: 'basic',
				iconUrl: NOTIFICATION_ICON_DATA_URL,
				title,
				message,
			});
			return { id: id || `graft-${Date.now()}`, title };
		},
		async listReadingList(options) {
			await checkOptionalPermission('readingList', typeof browser.readingList?.query === 'function', 'Reading list');
			const items = await browser.readingList.query({
				...(options?.hasBeenRead !== undefined ? { hasBeenRead: options.hasBeenRead } : {}),
			});
			const mapped: ReadingListItem[] = items.map((item) => ({
				title: item.title,
				url: item.url,
				hasBeenRead: Boolean(item.hasBeenRead),
			}));
			return options?.limit !== undefined ? mapped.slice(0, options.limit) : mapped;
		},
		async addReadingList(title, url, hasBeenRead = false) {
			await checkOptionalPermission('readingList', typeof browser.readingList?.addEntry === 'function', 'Reading list');
			const existing = typeof browser.readingList.query === 'function' ? await browser.readingList.query({ url }) : [];
			const found = existing.find((item) => item.url === url);
			const previous: ReadingListItem | undefined = found
				? { title: found.title, url: found.url, hasBeenRead: Boolean(found.hasBeenRead) }
				: undefined;
			if (found && typeof browser.readingList.updateEntry === 'function') {
				await browser.readingList.updateEntry({ url, title, hasBeenRead });
			} else {
				await browser.readingList.addEntry({ title, url, hasBeenRead });
			}
			return previous ? { title, url, hasBeenRead, previous } : { title, url, hasBeenRead };
		},
		async removeReadingList(url) {
			await checkOptionalPermission('readingList', typeof browser.readingList?.removeEntry === 'function', 'Reading list');
			const existing = typeof browser.readingList.query === 'function' ? await browser.readingList.query({ url }) : [];
			const found = existing.find((item) => item.url === url);
			if (!found) {
				return undefined;
			}
			await browser.readingList.removeEntry({ url });
			return { title: found.title, url: found.url, hasBeenRead: Boolean(found.hasBeenRead) };
		},
		async searchHistory(options) {
			await checkOptionalPermission('history', typeof browser.history?.search === 'function', 'Browsing history');
			if (context?.incognito === true) {
				return [];
			}
			const targetOrigin = options.origin ?? context?.origin;
			const queryText = options.query?.trim() ? options.query : (targetOrigin ?? '');
			const pageSize = 500;
			const maxPages = 20;
			const seen = new Set<string>();
			const mapped: RawHistoryItem[] = [];
			let endTime: number | undefined;

			for (let page = 0; page < maxPages; page++) {
				const results = await browser.history.search({
					text: queryText,
					startTime: options.startTime,
					...(endTime !== undefined ? { endTime } : {}),
					maxResults: pageSize,
				});
				let addedNew = 0;
				let minTime: number | undefined;
				for (const item of results) {
					if (typeof item.lastVisitTime === 'number' && Number.isFinite(item.lastVisitTime)) {
						if (minTime === undefined || item.lastVisitTime < minTime) {
							minTime = item.lastVisitTime;
						}
					}
					if (typeof item.url !== 'string' || item.url.length === 0 || seen.has(item.url)) {
						continue;
					}
					seen.add(item.url);
					addedNew++;
					if (!/^https?:\/\//.test(item.url)) {
						continue;
					}
					if (targetOrigin && !sameOrigin(item.url, targetOrigin)) {
						continue;
					}
					mapped.push({
						...(typeof item.title === 'string' ? { title: item.title } : {}),
						url: item.url,
						...(typeof item.lastVisitTime === 'number' ? { lastVisitTime: item.lastVisitTime } : {}),
						...(typeof item.visitCount === 'number' ? { visitCount: item.visitCount } : {}),
					});
				}
				if (options.limit !== undefined && mapped.length >= options.limit) {
					break;
				}
				if (results.length < pageSize || addedNew === 0 || minTime === undefined || minTime <= options.startTime) {
					break;
				}
				if (endTime !== undefined && minTime >= endTime) {
					break;
				}
				endTime = minTime;
			}
			return options.limit !== undefined ? mapped.slice(0, options.limit) : mapped;
		},
		async storageGet(key) {
			if (!context?.storage) {
				throw new CallError('host_unsupported', 'Customization storage is not available.');
			}
			return context.storage.get(key);
		},
		async storageSet(key, value) {
			if (!context?.storage) {
				throw new CallError('host_unsupported', 'Customization storage is not available.');
			}
			return context.storage.set(key, value);
		},
		async storageDelete(key) {
			if (!context?.storage) {
				throw new CallError('host_unsupported', 'Customization storage is not available.');
			}
			return context.storage.delete(key);
		},
		async readPageContext() {
			if (typeof browser.scripting?.executeScript !== 'function') {
				throw new CallError('host_unsupported', 'Reading active page context is not supported in this browser.');
			}
			let targetTab: chrome.tabs.Tab | undefined;
			if (typeof context?.tabId === 'number') {
				try {
					targetTab = await browser.tabs.get(context.tabId);
				} catch {
					targetTab = undefined;
				}
			} else if (typeof browser.tabs?.query === 'function') {
				const query: chrome.tabs.QueryInfo =
					typeof context?.windowId === 'number'
						? { active: true, windowId: context.windowId }
						: { active: true, lastFocusedWindow: true };
				const [active] = await browser.tabs.query(query);
				targetTab = active;
			}
			if (!targetTab || typeof targetTab.id !== 'number' || typeof targetTab.url !== 'string' || !/^https?:\/\//.test(targetTab.url)) {
				throw new CallError('host_not_found', 'Open a web page tab before reading page context.');
			}
			if (context?.incognito !== undefined && Boolean(targetTab.incognito) !== context.incognito) {
				throw new CallError('graft_origin_mismatch', 'Cannot read page context across private and normal windows.');
			}
			const tabStoreId = cookieStoreIdOf(targetTab);
			if (context?.cookieStoreId !== undefined && tabStoreId !== context.cookieStoreId) {
				throw new CallError('graft_origin_mismatch', 'Cannot read page context across browser containers.');
			}
			if (context?.origin) {
				if (!sameOrigin(targetTab.url, context.origin) || (targetTab.pendingUrl && !sameOrigin(targetTab.pendingUrl, context.origin))) {
					throw new CallError('graft_origin_mismatch', `A customization offered by ${context.origin} may only read page context on that site.`);
				}
			}
			let results: chrome.scripting.InjectionResult<RawCollectedPageContext>[];
			try {
				results = await browser.scripting.executeScript({
					target: { tabId: targetTab.id, frameIds: [0] },
					world: 'ISOLATED',
					func: collectPageContext,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (/cannot access|permission|activeTab|host/i.test(message)) {
					throw new CallError('host_permission_missing', 'Click the Graft toolbar button on this tab to allow reading the active page.');
				}
				throw new CallError('host_error', `Could not read active page context: ${message}`);
			}
			const raw = results[0]?.result;
			if (!raw || typeof raw.href !== 'string' || raw.origin === 'null' || !/^https?:\/\//.test(raw.href)) {
				throw new CallError('host_error', 'Could not read context from the active page.');
			}
			if (context?.origin && (!sameOrigin(raw.origin, context.origin) || !sameOrigin(raw.href, context.origin))) {
				throw new CallError('graft_origin_mismatch', `A customization offered by ${context.origin} may only read page context on that site.`);
			}
			const out: PageContextData = {
				title: raw.title,
				urlPath: stripUrlToPath(raw.href),
				description: raw.description,
				selection: raw.selection,
				headings: raw.headings,
				origin: raw.origin,
			};
			return out;
		},
		async aiClassify(input, signal) {
			if (!context?.ai) {
				throw new CallError('graft_ai_not_configured', 'Configure an AI provider API key in Graft Options before using AI capabilities.');
			}
			return context.ai.aiClassify(input, signal);
		},
		async aiExtract(input, signal) {
			if (!context?.ai) {
				throw new CallError('graft_ai_not_configured', 'Configure an AI provider API key in Graft Options before using AI capabilities.');
			}
			return context.ai.aiExtract(input, signal);
		},
		async aiSummarize(input, signal) {
			if (!context?.ai) {
				throw new CallError('graft_ai_not_configured', 'Configure an AI provider API key in Graft Options before using AI capabilities.');
			}
			return context.ai.aiSummarize(input, signal);
		},
	};
}
