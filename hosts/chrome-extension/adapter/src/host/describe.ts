import type { CheckDescribers } from '@swissspidy/graft-core/runtime';

/** Plain-language describers for Tasklet and browser fixtures and host assertions. */

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const article = (word: string) => (/^[aeiou]/i.test(word) ? 'an' : 'a');
const list = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? ''));

function describeTabs(tabs: unknown[]): string {
	const items = tabs.filter(isRecord);
	if (items.length === 0) {
		return 'no open tabs';
	}
	return list(
		items.map((tab) => {
			const kind = [tab.pinned === true ? 'pinned' : '', tab.active === true ? 'active' : ''].filter(Boolean).join(', ');
			const days = typeof tab.unused_days === 'number' && Number.isFinite(tab.unused_days) && tab.unused_days !== 0 ? `, unused for ${tab.unused_days} days` : '';
			const title = typeof tab.title === 'string' && tab.title !== '' ? `"${tab.title}"` : '(untitled)';
			return `${kind ? `a ${kind}` : 'a'} tab ${title}${days}`;
		}),
	);
}

function describeChromeFixtures(fixtures: Record<string, unknown>): string | undefined {
	const parts: string[] = [];
	if (Array.isArray(fixtures.tabs)) {
		parts.push(describeTabs(fixtures.tabs));
	}
	if (Array.isArray(fixtures.groups)) {
		const groups = fixtures.groups.filter(isRecord);
		if (groups.length > 0) {
			parts.push(
				list(
					groups.map((group) => {
						const title = typeof group.title === 'string' && group.title !== '' ? `"${group.title}"` : '(unnamed)';
						return `a tab group ${title}`;
					}),
				),
			);
		}
	}
	if (Array.isArray(fixtures.bookmarks)) {
		const bookmarks = fixtures.bookmarks.filter(isRecord);
		if (bookmarks.length > 0) {
			parts.push(
				list(
					bookmarks.map((bookmark) => {
						const title = typeof bookmark.title === 'string' && bookmark.title !== '' ? `"${bookmark.title}"` : '(untitled)';
						return `a bookmark ${title}`;
					}),
				),
			);
		}
	}
	if (Array.isArray(fixtures.reading_list)) {
		const items = fixtures.reading_list.filter(isRecord);
		parts.push(
			items.length === 0
				? 'an empty reading list'
				: list(items.map((item) => `a reading-list item "${typeof item.title === 'string' && item.title ? item.title : '(untitled)'}"`)),
		);
	}
	if (Array.isArray(fixtures.history)) {
		const entries = fixtures.history.filter(isRecord);
		parts.push(entries.length === 0 ? 'no browsing history' : `${entries.length} history ${entries.length === 1 ? 'entry' : 'entries'}`);
	}
	if (isRecord(fixtures.idle) && typeof fixtures.idle.state === 'string') {
		parts.push(`presence state "${fixtures.idle.state}"`);
	}
	if (isRecord(fixtures.page_context) && typeof fixtures.page_context.title === 'string') {
		parts.push(`active page "${fixtures.page_context.title}"`);
	}
	if (isRecord(fixtures.storage)) {
		const count = Object.keys(fixtures.storage).length;
		parts.push(count === 0 ? 'empty saved state' : `${count} saved ${count === 1 ? 'entry' : 'entries'}`);
	}
	if (Array.isArray(fixtures.ai_summarize) && fixtures.ai_summarize.length > 0) {
		parts.push('a stubbed AI summary');
	}
	if (Array.isArray(fixtures.ai_classify) && fixtures.ai_classify.length > 0) {
		parts.push('a stubbed AI classification');
	}
	if (Array.isArray(fixtures.ai_extract) && fixtures.ai_extract.length > 0) {
		parts.push('a stubbed AI extraction');
	}
	return parts.length > 0 ? list(parts) : undefined;
}

function describeChromeAssertion(kind: string, expected: unknown): string | undefined {
	if (kind === 'storage' && isRecord(expected)) {
		const entries = Object.entries(expected).map(([k, v]) => `"${k}" = ${JSON.stringify(v)}`);
		return entries.length === 0 ? 'no saved-state keys are checked' : `saved state has ${list(entries)}`;
	}
	if (!Array.isArray(expected)) {
		return undefined;
	}
	if (kind === 'tabs') {
		return expected.length === 0 ? 'no tabs are open' : `exactly ${list(expected.map((title) => `"${String(title)}"`))} ${expected.length === 1 ? 'is' : 'are'} open`;
	}
	if (kind === 'groups') {
		return expected.length === 0 ? 'no tab groups exist' : `the tab groups are ${list(expected.map((title) => `"${String(title)}"`))}`;
	}
	if (kind === 'bookmarks') {
		return expected.length === 0 ? 'no bookmarks exist' : `the bookmarks are ${list(expected.map((title) => `"${String(title)}"`))}`;
	}
	if (kind === 'reading_list') {
		return expected.length === 0 ? 'the reading list is empty' : `the reading list contains ${list(expected.map((title) => `"${String(title)}"`))}`;
	}
	if (kind === 'notifications') {
		return expected.length === 0 ? 'no notifications were shown' : `notifications ${list(expected.map((title) => `"${String(title)}"`))} were shown`;
	}
	return undefined;
}

function describeTaskletFixtures(fixtures: Record<string, unknown>): string | undefined {
	const hasUsers = Array.isArray(fixtures.users);
	const hasTasks = Array.isArray(fixtures.tasks);
	if (!hasUsers && !hasTasks) {
		return undefined;
	}
	const users = hasUsers ? (fixtures.users as unknown[]).filter(isRecord) : [];
	const tasks = hasTasks ? (fixtures.tasks as unknown[]).filter(isRecord) : [];
	const parts: string[] = [];
	for (const user of users) {
		const role = typeof user.role === 'string' && user.role !== '' ? user.role : 'user';
		const alias = typeof user.as === 'string' ? user.as : String(user.as ?? '');
		parts.push(`${article(role)} ${role} "${alias}"`);
	}
	if (tasks.length === 0) {
		parts.push('no tasks');
	}
	for (const task of tasks) {
		const status = typeof task.status === 'string' && task.status !== '' ? task.status : 'open';
		const title = typeof task.title === 'string' ? task.title : String(task.title ?? '');
		const due =
			typeof task.due_in_days !== 'number' || !Number.isFinite(task.due_in_days)
				? ''
				: task.due_in_days < 0
					? `, ${-task.due_in_days} days overdue`
					: `, due in ${task.due_in_days} days`;
		const assignee = typeof task.assignee === 'string' && task.assignee !== '' ? ` for "${task.assignee}"` : '';
		parts.push(`${article(status)} ${status} task "${title}"${assignee}${due}`);
	}
	return parts.length > 0 ? list(parts) : undefined;
}

function describeContractFixtures(fixtures: Record<string, unknown>): string | undefined {
	const parts: string[] = [];
	if (Array.isArray(fixtures.users)) {
		for (const user of (fixtures.users as unknown[]).filter(isRecord)) {
			const role = typeof user.role === 'string' && user.role !== '' ? user.role : 'user';
			const alias = typeof user.as === 'string' ? user.as : String(user.as ?? '');
			parts.push(`${article(role)} ${role} "${alias}"`);
		}
	}
	if (isRecord(fixtures.responses)) {
		const caps = Object.keys(fixtures.responses);
		if (caps.length > 0) {
			parts.push(`fixture responses for ${list(caps.map((c) => `"${c}"`))}`);
		}
	}
	for (const [key, value] of Object.entries(fixtures)) {
		if (['users', 'tasks', 'slots', 'slot', 'instances', 'responses', 'errors', 'mutations'].includes(key)) {
			continue;
		}
		if (Array.isArray(value)) {
			const items = value.filter(isRecord);
			if (items.length === 0) {
				parts.push(`no ${key}`);
			} else {
				parts.push(`${items.length} ${key}`);
			}
		}
	}
	return parts.length > 0 ? list(parts) : undefined;
}

function describeContractAssertion(kind: string, expected: unknown): string | undefined {
	if (kind === 'called') {
		if (typeof expected === 'string') {
			return `"${expected}" was called`;
		}
		if (isRecord(expected) && typeof expected.capability === 'string') {
			if (typeof expected.count === 'number' && Number.isFinite(expected.count)) {
				return `"${expected.capability}" was called ${expected.count} ${expected.count === 1 ? 'time' : 'times'}`;
			}
			return `"${expected.capability}" was called`;
		}
	}
	if (kind === 'not_called' || kind === 'notCalled') {
		if (typeof expected === 'string') {
			return `"${expected}" was not called`;
		}
		if (isRecord(expected) && typeof expected.capability === 'string') {
			return `"${expected.capability}" was not called`;
		}
	}
	if (kind === 'mutations' && Array.isArray(expected)) {
		const names = expected.map((entry) => (typeof entry === 'string' ? `"${entry}"` : isRecord(entry) && typeof entry.capability === 'string' ? `"${entry.capability}"` : 'a write'));
		return names.length === 0 ? 'no writes were made' : `writes ${list(names)} were made`;
	}
	if (kind === 'calls' && typeof expected === 'number') {
		return `${expected} ${expected === 1 ? 'call was' : 'calls were'} made`;
	}
	if (isRecord(expected) && typeof expected.title === 'string' && typeof expected.status === 'string') {
		return `the ${kind} "${expected.title}" is ${expected.status}`;
	}
	return undefined;
}

export const chromeDescribers: CheckDescribers = {
	fixtures(fixtures) {
		return isRecord(fixtures) ? describeChromeFixtures(fixtures) : undefined;
	},
	assertion: describeChromeAssertion,
};

export const describers: CheckDescribers = {
	fixtures(fixtures) {
		if (!isRecord(fixtures)) {
			return undefined;
		}
		if (
			Array.isArray(fixtures.tabs) ||
			Array.isArray(fixtures.groups) ||
			Array.isArray(fixtures.bookmarks) ||
			Array.isArray(fixtures.reading_list) ||
			Array.isArray(fixtures.history) ||
			isRecord(fixtures.idle) ||
			isRecord(fixtures.page_context) ||
			isRecord(fixtures.storage)
		) {
			return describeChromeFixtures(fixtures);
		}
		if (Array.isArray(fixtures.tasks)) {
			return describeTaskletFixtures(fixtures);
		}
		return describeContractFixtures(fixtures) ?? describeTaskletFixtures(fixtures);
	},
	assertion(kind, expected) {
		const chrome = describeChromeAssertion(kind, expected);
		if (chrome !== undefined) {
			return chrome;
		}
		if (kind === 'task' && isRecord(expected)) {
			const title = typeof expected.title === 'string' ? expected.title : String(expected.title ?? '');
			const status = typeof expected.status === 'string' ? expected.status : String(expected.status ?? '');
			return `the task "${title}" is ${status}`;
		}
		return describeContractAssertion(kind, expected);
	},
};

export function describersFor(host: string): CheckDescribers {
	return host === 'chrome' ? chromeDescribers : describers;
}
