import { compileSchema, FixtureError, SandboxCallError, verifyBuild, type Sandbox, type Surface, type Verification } from '@swissspidy/graft-core';
import { tabJson, tabsPerform, type Bookmark, type Tab, type TabGroup, type TabGroupColor, type Tabs } from '../browser/tabs.ts';
import { createCan } from '../host/can.ts';
import { CallError } from '../host/http.ts';
import { runInstalledTrigger, type TriggerState } from '../host/runner.ts';
import type { Installed } from '../host/gateway.ts';
import type { VerifyTarget } from './sandbox.ts';
import { chromeA2UIFormat } from '../host/a2ui.ts';

/**
 * The verification sandbox of the browser surface: an in-memory browser
 * with the tabs, groups and bookmarks a check's fixtures describe, never
 * the person's own. Capability calls run the same functions as the
 * extension (../browser/tabs.ts), and triggers run with the extension's
 * runner and gateway checks (../host/runner.ts), so a check proves the
 * code the extension runs, apart from Chrome itself (the end-to-end tests
 * cover that).
 */

const DAY = 24 * 60 * 60 * 1000;
const GROUP_COLORS = new Set<string>(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);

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

interface StoredGroup extends TabGroup {
	tabIds: number[];
}

/** An in-memory browser. */
export class FakeTabs implements Tabs {
	private tabs: Tab[] = [];
	private groups: StoredGroup[] = [];
	private bookmarks: Bookmark[] = [];
	private next = 1;
	private nextGroup = 1;
	private nextBookmark = 1;

	reset(): void {
		this.tabs = [];
		this.groups = [];
		this.bookmarks = [];
		this.next = 1;
		this.nextGroup = 1;
		this.nextBookmark = 1;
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
}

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
			const { tabs: tabList = [], groups: groupList = [], bookmarks: bookmarkList = [], ...rest } = fixtures as {
				tabs?: unknown;
				groups?: unknown;
				bookmarks?: unknown;
			};
			const unknown = Object.keys(rest);
			if (unknown.length > 0) {
				throw new FixtureError(`The browser has no fixtures called ${unknown.map((k) => `"${k}"`).join(', ')}: only "tabs", "groups", and "bookmarks".`);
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
			tabs.seed(tabList as TabFixture[], Date.now());
			tabs.seedGroups(groupList as GroupFixture[]);
			tabs.seedBookmarks(bookmarkList as BookmarkFixture[]);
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
			return { ok: false, actual: `The browser has no assertion "${kind}" of that shape: use {"tabs": [...]}, {"groups": [...]}, or {"bookmarks": [...]}.` };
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
				format: chromeA2UIFormat,
				sandbox,
				createCan,
				...(options.grant ? { grant: options.grant } : {}),
				...(options.triggerGrant ? { triggerGrant: options.triggerGrant } : {}),
			}),
		);
	}
	return results;
}
