import type { HostGuide, Surface } from '@swissspidy/graft-core';
import { a2uiNotes, chromeA2UINotes } from './a2ui.ts';

/** What the compiler needs to know about the browser host beyond the surface (for the Tasklet fixture app). */
export const hostGuide: HostGuide = {
	notes: a2uiNotes,
	fixtures: `A JSON object:
{"users": [{"as": "<alias>", "role": "owner|member|guest"}],
 "projects": [{"id": "<lowercase id>", "name": "<name>"}],
 "tasks": [{"title": "<unique title>", "project": "<project id>", "status": "open|done", "due_in_days": <days from today, negative for overdue, or null>, "assignee": "<user alias or null>"}]}
"projects" defaults to one project with id "demo"; a task's project defaults to the first project, its status to "open", its due date and assignee to none. The slot renders once per project page. view_as is a user alias from "users". App roles: guests read tasks; members and owners also mark tasks done.`,
	assertions: `{"task": {"title": "<title>", "status": "open|done"}}: the task with that title exists and has that status after the steps.`,
};

function derivedGuideRoles(surface: Surface): string[] {
	if (surface.audiences?.length) {
		return [...surface.audiences];
	}
	const roles: string[] = [];
	const seen = new Set<string>();
	for (const scope of Object.values(surface.scopes ?? {})) {
		const hostRoles = Array.isArray(scope?.host) ? scope.host : typeof scope?.host === 'string' ? [scope.host] : [];
		for (const role of hostRoles) {
			if (typeof role === 'string' && role.trim() && !seen.has(role)) {
				seen.add(role);
				roles.push(role);
			}
		}
	}
	return roles;
}

/** What the compiler needs to know about a site-declared app surface (`host: browser`), verified offline in ContractSandbox. */
export function contractHostGuide(surface: Surface): HostGuide {
	const roleList = derivedGuideRoles(surface);
	const userFixtureExample = roleList.length > 0 ? `{"users": [{"as": "<alias>", "role": "${roleList.join('|')}"}],` : `{"users": [{"as": "<alias>"}],`;
	return {
		notes: a2uiNotes,
		fixtures: `A JSON object for offline contract verification (no live server):
${userFixtureExample}
 "slots": {"<slot id>": [{"<prop>": {"id": "<id>"}}]},
 "responses": {"<capability>": <output JSON> | {"output": <output JSON>, "updates": {"<read capability>": <updated output JSON>}} | {"sequence": [<output1>, <output2>]}},
 "errors": {"<capability>": {"code": "host_forbidden|host_error", "role": "<optional role>"}}}
Or seed domain collections (arrays of objects matching capability output items, e.g. "issues": [...]) and the sandbox filters reads and applies writes automatically. view_as is a user alias from "users".`,
		assertions: `{"called": "<capability>" | {"capability": "<capability>", "input": {...}, "count": <n>}}: a matching capability call occurred.
{"not_called": "<capability>" | {"capability": "<capability>", "input": {...}}}: no matching call occurred.
{"mutations": [{"capability": "<write capability>", "input": {...}}]}: exact sequence of write calls.
{"<singular collection>": {"title": "<title>", "status": "<status>"}}: a seeded domain record matches after the steps.`,
	};
}

/** What the compiler needs to know about the browser's own surface (`host: chrome`), verified in an in-memory browser. */
export const chromeHostGuide: HostGuide = {
	notes: chromeA2UINotes,
	implicitUsers: ['you'],
	fixtures: `A JSON object:
{"tabs": [{"title": "<unique title>", "url": "<http(s) address, default https://example.com/<title>>", "pinned": <true|false, default false>, "active": <true|false, default false>, "unused_days": <days since the tab was last used, default 0>}],
 "groups": [{"title": "<title>", "color": "grey|blue|red|yellow|green|pink|purple|cyan|orange", "collapsed": <true|false>, "tabs": ["<tab title>", ...]}],
 "bookmarks": [{"title": "<title>", "url": "<http(s) address>"}],
 "idle": {"state": "active|idle|locked", "bucket": "active|1-5m|5-15m|15m+"},
 "reading_list": [{"title": "<title>", "url": "<http(s) address>", "hasBeenRead": <true|false>}],
 "history": [{"title": "<title>", "url": "<http(s) address>", "days_ago": <number>, "visitCount": <integer>}],
 "storage": {"<key>": <json value>},
 "page_context": {"title": "<title>", "url": "<http(s) address>", "description": "<text>", "selection": "<text>", "headings": ["<heading>"]},
 "ai_classify": [{"contains": "<optional substring>", "label": "<allowed label>", "reason": "<reason>"}],
 "ai_extract": [{"contains": "<optional substring>", "values": {"<field>": "<value>"}}],
 "ai_summarize": [{"contains": "<optional substring>", "summary": "<summary>", "bullets": ["<bullet>"]}]}
The person is always "you": use "view_as": "you", and no "users". The side panel renders once.`,
	assertions: `{"tabs": ["<title>", ...]}: exactly the tabs with these titles are open after the steps, in any order.
{"groups": ["<title>", ...]}: exactly the tab groups with these titles exist after the steps, in any order.
{"bookmarks": ["<title>", ...]}: exactly the bookmarks with these titles exist after the steps, in any order.
{"reading_list": ["<title>", ...]}: exactly the reading-list items with these titles exist after the steps, in any order.
{"notifications": ["<title>", ...]}: exactly the notifications with these titles were shown during the steps, in any order.
{"storage": {"<key>": <json value>}}: each named key in the customization's isolated storage has the expected JSON value after the steps.`,
};
