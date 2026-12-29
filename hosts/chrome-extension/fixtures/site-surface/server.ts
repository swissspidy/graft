import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
	appSurface,
	browserA2UIFormat,
	createBundle,
	extractRefs,
	hashSpec,
	hashSurface,
	PROTOCOL,
	validateSpec,
	verifyInContractSandbox,
	type AppDescription,
	type Build,
	type CustomizationBundle,
	type Surface,
} from '../../adapter/src/node/index.ts';

/**
 * IssueDesk: a cooperating issue tracker demonstrating site-declared app
 * surfaces (ADR 0024).
 *
 * Unlike Tasklet (whose surface ships inside the extension), IssueDesk is NOT
 * known to the extension ahead of time. It declares its own `host: browser`
 * surface through `<link rel="graft-surface">` and offers a customization
 * bundle and raw spec through `<link rel="graft-bundle">` / `<link rel="graft-spec">`,
 * all pinned with `sha384-` Subresource Integrity digests.
 *
 * Features for Demo 2 and end-to-end tests:
 * - Serves `/` (overview + default board `core`), `/boards/:board` (`core`, `ops`),
 *   and `/about` (unslotted SPA route), with client-side `history.pushState` navigation.
 * - Defaults to authenticated viewer `alice` (`maintainer`), with `/login?as=bob`
 *   (`viewer`) and `/login?as=alice` (`maintainer`) via HttpOnly session cookies.
 * - Includes a locked area `<form class="payment-form" data-graft-locked="true">`
 *   with `<input type="password">` on every board page.
 * - Switches live between `v1` (`board.sidebar` + `issues.close`) and `v2`
 *   (`board.panel` + `issues.resolve` with `previous` and `migrations`) via
 *   `setVersion(1 | 2)`.
 * - Serves `/bad-surfaces` and `/hostile/:kind` covering all Contract 3 refusals.
 * - Serves multi-tenant `/app1` (`basePath: "/app1"`) alongside `/app2` and `/app10`
 *   on the same origin.
 */

export type IssueDeskVersion = 1 | 2;
export type IssueDeskRole = 'viewer' | 'maintainer';

interface Issue {
	id: string;
	board: string;
	title: string;
	priority: 'high' | 'normal' | 'low';
	status: 'open' | 'closed';
	assignee: string;
}

interface User {
	id: string;
	name: string;
	role: IssueDeskRole;
}

export interface SiteSurfaceServer {
	url: string;
	origin: string;
	port: number;
	version(): IssueDeskVersion;
	setVersion(version: IssueDeskVersion): void;
	surfaceV1: Surface;
	surfaceV2: Surface;
	surfaceV1Integrity: string;
	surfaceV2Integrity: string;
	bundleIntegrity: string;
	specIntegrity: string;
	bundleV1Integrity: string;
	bundleV2Integrity: string;
	specV1Integrity: string;
	specV2Integrity: string;
	app1SurfaceIntegrity: string;
	app1BundleIntegrity: string;
	resetState(): void;
	issues(): Issue[];
	log(): string[];
	clearLog(): void;
	close(): Promise<void>;
}

export interface SiteSurfaceServerOptions {
	port?: number;
	host?: string;
	version?: IssueDeskVersion;
}

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const sri384 = (bytes: Uint8Array) => `sha384-${createHash('sha384').update(bytes).digest('base64')}`;

const USERS: Record<string, User> = {
	alice: { id: 'alice', name: 'Alice', role: 'maintainer' },
	bob: { id: 'bob', name: 'Bob', role: 'viewer' },
};

const BOARDS: Record<string, string> = {
	core: 'Core platform',
	ops: 'Operations',
};

function initialIssues(): Issue[] {
	return [
		{ id: 'iss-1', board: 'core', title: 'Fix auth redirect loop', priority: 'high', status: 'open', assignee: 'alice' },
		{ id: 'iss-2', board: 'core', title: 'Migrate billing webhook', priority: 'high', status: 'open', assignee: 'alice' },
		{ id: 'iss-3', board: 'core', title: 'Tighten cache headers', priority: 'normal', status: 'open', assignee: 'bob' },
		{ id: 'iss-4', board: 'core', title: 'Archive legacy audit job', priority: 'low', status: 'closed', assignee: 'alice' },
		{ id: 'iss-5', board: 'ops', title: 'Rotate staging TLS keys', priority: 'high', status: 'open', assignee: 'alice' },
		{ id: 'iss-6', board: 'ops', title: 'Upgrade worker pool', priority: 'normal', status: 'open', assignee: 'bob' },
	];
}

const ISSUE_SCHEMA = {
	type: 'object',
	properties: {
		id: { type: 'string' },
		board: { type: 'string' },
		title: { type: 'string' },
		priority: { type: 'string', enum: ['high', 'normal', 'low'] },
		status: { type: 'string', enum: ['open', 'closed'] },
		assignee: { type: 'string' },
	},
	required: ['id', 'board', 'title', 'priority', 'status', 'assignee'],
	additionalProperties: false,
};

const SLOT_PROVIDES = {
	type: 'object',
	properties: {
		board: {
			type: 'object',
			properties: { id: { type: 'string' } },
			required: ['id'],
			additionalProperties: false,
		},
	},
	additionalProperties: false,
};

async function buildIssueDeskSurface(origin: string, version: IssueDeskVersion, options: { basePath?: string; previous?: string } = {}): Promise<Surface> {
	const prefix = options.basePath ?? '';
	const slotId = version === 1 ? 'board.sidebar' : 'board.panel';
	const slotTitle = version === 1 ? 'Board sidebar' : 'Board panel';
	const slotTestId = version === 1 ? 'board-sidebar' : 'board-panel';
	const closeCap = version === 1 ? 'issues.close' : 'issues.resolve';
	const closePath = version === 1 ? `${prefix}/api/issues/{id}/close` : `${prefix}/api/issues/{id}/resolve`;
	const pages = options.basePath ? [`${prefix}`, `${prefix}/boards/:board`] : ['/', '/boards/:board'];

	const desc: AppDescription = {
		id: options.basePath ? 'issuedesk-app1' : 'issuedesk',
		title: options.basePath ? 'IssueDesk App 1' : 'IssueDesk',
		origins: [`${origin}/*`],
		...(options.basePath ? { basePath: options.basePath } : {}),
		roles: ['viewer', 'maintainer'],
		locked: ['.payment-form'],
		viewer: {
			binding: { method: 'GET', path: `${prefix}/api/me` },
			role: '/role',
		},
		slots: {
			[slotId]: {
				kind: 'extension',
				title: slotTitle,
				description: 'Sidebar beside the board issue list.',
				provides: SLOT_PROVIDES,
				at: {
					pages,
					selectors: [`[data-testid="${slotTestId}"]`],
					landmark: { role: 'complementary', name: slotTitle },
					insert: 'append',
				},
			},
		},
		capabilities: {
			'issues.list': {
				kind: 'read',
				description: 'List issues on the current board.',
				input: {
					type: 'object',
					properties: {
						board: { anyOf: [{ type: 'string' }, { type: 'null' }] },
						status: { type: 'string', enum: ['open', 'closed'] },
						priority: { type: 'string', enum: ['high', 'normal', 'low'] },
					},
					additionalProperties: false,
				},
				output: {
					type: 'object',
					properties: { issues: { type: 'array', items: ISSUE_SCHEMA } },
					required: ['issues'],
					additionalProperties: false,
				},
				scopes: ['issues:read'],
				binding: {
					method: 'GET',
					path: `${prefix}/api/issues`,
					query: ['board', 'status', 'priority'],
				},
			},
			[closeCap]: {
				kind: 'write',
				description: version === 1 ? 'Close an open issue.' : 'Resolve an open issue.',
				input: {
					type: 'object',
					properties: { id: { type: 'string', minLength: 1 } },
					required: ['id'],
					additionalProperties: false,
				},
				output: ISSUE_SCHEMA,
				scopes: ['issues:write'],
				binding: {
					method: 'POST',
					path: closePath,
					headers: { 'X-IssueDesk-Csrf': '1' },
					undo: {
						capability: 'issues.reopen',
						input: { id: { input: 'id' } },
					},
				},
			},
			'issues.reopen': {
				kind: 'write',
				description: 'Reopen a closed issue.',
				input: {
					type: 'object',
					properties: { id: { type: 'string', minLength: 1 } },
					required: ['id'],
					additionalProperties: false,
				},
				output: ISSUE_SCHEMA,
				scopes: ['issues:write'],
				binding: {
					method: 'POST',
					path: `${prefix}/api/issues/{id}/reopen`,
					headers: { 'X-IssueDesk-Csrf': '1' },
				},
			},
		},
		scopes: {
			'issues:read': { title: 'Read issues on this board', host: ['viewer', 'maintainer'] },
			'issues:write': { title: 'Close and reopen issues on this board', host: ['maintainer'] },
		},
	};

	const raw = appSurface(desc, { hostVersion: version === 1 ? '1.0' : '2.0', fingerprint: `sha256:${'0'.repeat(64)}` });
	// Remove synthetic placeholder fingerprint; site-declared surfaces identify themselves by content hash.
	const { fingerprint: _fp, ...withoutFingerprint } = raw;
	const base: Surface = {
		...withoutFingerprint,
		...(options.previous ? { previous: options.previous } : {}),
		...(version === 2
			? {
					migrations: [
						{ op: 'rename' as const, kind: 'slot' as const, from: 'board.sidebar', to: 'board.panel' },
						{ op: 'rename' as const, kind: 'capability' as const, from: 'issues.close', to: 'issues.resolve' },
					],
				}
			: {}),
	};
	return { ...base, hash: await hashSurface(base) };
}

function urgentTriageSpec(slotId: string): string {
	return `---
graft: 1
id: urgent-triage
host: browser
mount:
  slot: ${slotId}
  title: Open issue triage
permissions:
  - issues:read
  - issues:write
audience:
  - viewer
  - maintainer
---

# Open issue triage

Shows open issues on the current IssueDesk board so maintainers can close resolved ones in one click while viewers get a read-only overview.

## Acceptance criteria

- Lists open issues on the current board with their priority {#open-issues}
- Maintainers can close an open issue and it is marked closed {#close-issue}
- Viewers see the open issues without a Close button {#viewer-read-only}
`;
}

async function buildUrgentTriageBundle(surface: Surface): Promise<{ bundle: CustomizationBundle; specSource: string }> {
	const slotId = Object.hasOwn(surface.slots, 'board.panel') ? 'board.panel' : 'board.sidebar';
	const closeCap = Object.hasOwn(surface.capabilities, 'issues.resolve') ? 'issues.resolve' : 'issues.close';
	const specSource = urgentTriageSpec(slotId);
	const specHash = await hashSpec(specSource);
	const validation = validateSpec(specSource, { surface });
	if (!validation.ok || !validation.spec) {
		throw new Error(`IssueDesk spec invalid: ${validation.diagnostics.map((d) => d.message).join('; ')}`);
	}
	const spec = validation.spec;

	const rawBuild: Build = {
		graft: 1,
		spec: { id: spec.manifest.id, hash: specHash },
		surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
		mount: { slot: slotId, title: 'Open issue triage' },
		data: {
			open: {
				call: 'issues.list',
				input: { board: { $slot: 'board.id' }, status: 'open' },
			},
		},
		events: {
			close_issue: {
				call: closeCap,
				input: { id: { $context: 'id' } },
				then: ['remove-row:open'],
				notice: 'Issue closed.',
			},
		},
		ui: {
			protocol: PROTOCOL,
			catalogId: 'graft:browser',
			components: [
				{
					id: 'root',
					component: 'Column',
					children: ['table'],
				},
				{
					id: 'table',
					component: 'Table',
					rows: { '@path': '/open/issues' },
					empty: 'No open issues on this board.',
					fields: [
						{ id: 'title', label: 'Issue', primary: true },
						{ id: 'priority', label: 'Priority' },
					],
					rowActions: [
						{
							id: 'close',
							label: 'Close',
							variant: 'primary',
							visible: { '@call': 'can', args: { scope: 'issues:write' } },
							action: {
								event: {
									name: 'close_issue',
									context: { id: { '@path': 'id' } },
								},
							},
						},
					],
				},
			],
		},
		checks: [
			{
				criterion: 'open-issues',
				fixtures: {
					users: [{ as: 'alice', role: 'maintainer' }],
					slots: { [slotId]: [{ board: { id: 'core' } }] },
					issues: [
						{ id: 'iss-1', board: 'core', title: 'Fix auth redirect loop', priority: 'high', status: 'open', assignee: 'alice' },
						{ id: 'iss-4', board: 'core', title: 'Archive legacy audit job', priority: 'low', status: 'closed', assignee: 'alice' },
					],
				},
				view_as: 'alice',
				expect: [{ rows: ['Fix auth redirect loop'] }, { columns: ['Issue', 'Priority'] }],
			},
			{
				criterion: 'close-issue',
				fixtures: {
					users: [{ as: 'alice', role: 'maintainer' }],
					slots: { [slotId]: [{ board: { id: 'core' } }] },
					issues: [{ id: 'iss-1', board: 'core', title: 'Fix auth redirect loop', priority: 'high', status: 'open', assignee: 'alice' }],
				},
				view_as: 'alice',
				steps: [{ action: 'close', row: { title: 'Fix auth redirect loop' } }],
				expect: [
					{ rows: [] },
					{ issue: { title: 'Fix auth redirect loop', status: 'closed' } },
					{ called: { capability: closeCap, input: { id: 'iss-1' } } },
				],
			},
			{
				criterion: 'viewer-read-only',
				fixtures: {
					users: [{ as: 'bob', role: 'viewer' }],
					slots: { [slotId]: [{ board: { id: 'core' } }] },
					issues: [{ id: 'iss-1', board: 'core', title: 'Fix auth redirect loop', priority: 'high', status: 'open', assignee: 'alice' }],
				},
				view_as: 'bob',
				expect: [{ rows: ['Fix auth redirect loop'] }, { action: 'close', available: false }],
			},
		],
		refs: { slot: slotId, capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
	};
	rawBuild.refs = extractRefs(rawBuild, surface, browserA2UIFormat);

	const [verification] = await verifyInContractSandbox([{ build: rawBuild, spec, surface }]);
	if (!verification?.passed) {
		throw new Error(`IssueDesk demo bundle failed ContractSandbox verification: ${JSON.stringify(verification?.results)}`);
	}
	const bundle = await createBundle(specSource, spec, [{ build: rawBuild, verification }]);
	return { bundle, specSource };
}

function makeHostileSurfaces(base: Surface): Record<string, { bytes: Uint8Array; title: string }> {
	const clone = () => structuredClone(base);
	const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj, null, 2), 'utf8');

	const hashMismatch = clone();
	hashMismatch.hash = `sha256:${'f'.repeat(64)}`;

	const unsafeRead = clone();
	delete unsafeRead.hash;
	(unsafeRead.capabilities['issues.list']!.binding as Record<string, unknown>).method = 'POST';

	const crossOriginBinding = clone();
	delete crossOriginBinding.hash;
	(crossOriginBinding.capabilities['issues.list']!.binding as Record<string, unknown>).path = 'https://evil.example/steal';

	const forbiddenHeader = clone();
	delete forbiddenHeader.hash;
	(forbiddenHeader.capabilities['issues.close']!.binding as Record<string, unknown>).headers = { Authorization: 'Bearer stolen' };

	const invalidUndo = clone();
	delete invalidUndo.hash;
	(invalidUndo.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
		capability: 'issues.list',
		input: { status: { input: 'id' } },
	};

	const invalidSlot = clone();
	delete invalidSlot.hash;
	invalidSlot.slots['board.sidebar']!.kind = 'owned';

	const tooLarge = clone();
	delete tooLarge.hash;
	tooLarge.slots['board.sidebar']!.description = 'x'.repeat(270 * 1024);

	return {
		'hash-mismatch': { bytes: encode(hashMismatch), title: 'Tampered surface hash' },
		'unsafe-read': { bytes: encode(unsafeRead), title: 'POST read capability' },
		'cross-origin-binding': { bytes: encode(crossOriginBinding), title: 'Cross-origin binding' },
		'forbidden-header': { bytes: encode(forbiddenHeader), title: 'Forbidden Authorization header' },
		'invalid-undo': { bytes: encode(invalidUndo), title: 'Undo targeting read capability' },
		'invalid-slot': { bytes: encode(invalidSlot), title: 'Owned slot surface' },
		'too-large': { bytes: encode(tooLarge), title: 'Oversized surface' },
	};
}

function appScript(version: IssueDeskVersion, prefix: string): string {
	const slotTestId = version === 1 ? 'board-sidebar' : 'board-panel';
	const slotLabel = version === 1 ? 'Board sidebar' : 'Board panel';
	return `(() => {
	const root = document.getElementById('app-root');
	const boards = { core: 'Core platform', ops: 'Operations' };
	const prefix = ${JSON.stringify(prefix)};

	function currentRoute() {
		const path = location.pathname;
		if (prefix && !path.startsWith(prefix)) return { kind: 'other' };
		const rel = prefix ? (path.slice(prefix.length) || '/') : path;
		if (rel === '/about') return { kind: 'about' };
		const m = /^\\/boards\\/([^/]+)$/.exec(rel);
		if (m && boards[m[1]]) return { kind: 'board', board: m[1] };
		return { kind: 'board', board: 'core' };
	}

	let renderGen = 0;

	async function render() {
		if (!root) return;
		const gen = ++renderGen;
		const route = currentRoute();
		if (route.kind === 'about') {
			root.innerHTML = '';
			const main = document.createElement('main');
			const h1 = document.createElement('h1');
			h1.textContent = 'About IssueDesk';
			const p = document.createElement('p');
			p.textContent = 'This route has no board slot.';
			main.append(h1, p);
			root.append(main);
			return;
		}
		const board = route.board || 'core';
		const resp = await fetch(prefix + '/api/issues?board=' + encodeURIComponent(board), { credentials: 'include' });
		const data = resp.ok ? await resp.json() : { issues: [] };
		if (gen !== renderGen) return;

		const layout = document.createElement('div');
		layout.className = 'layout';
		layout.dataset.board = board;

		const main = document.createElement('main');
		const h1 = document.createElement('h1');
		h1.textContent = (boards[board] || board) + ' board';
		const ul = document.createElement('ul');
		ul.id = 'board-issues';
		for (const item of data.issues || []) {
			const li = document.createElement('li');
			li.textContent = item.title + ' [' + item.priority + '] (' + item.status + ')';
			ul.append(li);
		}
		const lockedForm = document.createElement('form');
		lockedForm.className = 'payment-form';
		lockedForm.setAttribute('data-graft-locked', 'true');
		const pwd = document.createElement('input');
		pwd.type = 'password';
		pwd.name = 'pin';
		pwd.placeholder = 'Billing PIN';
		lockedForm.append(pwd);
		main.append(h1, ul, lockedForm);

		const aside = document.createElement('aside');
		aside.setAttribute('data-testid', ${JSON.stringify(slotTestId)});
		aside.setAttribute('aria-label', ${JSON.stringify(slotLabel)});
		const asideTitle = document.createElement('h2');
		asideTitle.textContent = ${JSON.stringify(slotLabel)};
		aside.append(asideTitle);

		layout.append(main, aside);
		if (gen !== renderGen) return;
		root.replaceChildren(layout);
	}

	document.addEventListener('click', (event) => {
		const link = event.target && event.target.closest ? event.target.closest('a[data-spa]') : null;
		if (!link) return;
		event.preventDefault();
		const href = link.getAttribute('href');
		if (href && href !== location.pathname) {
			history.pushState({}, '', href);
			void render();
		}
	});
	window.addEventListener('popstate', () => { void render(); });
	void render();
})();
`;
}

function renderAppPage(options: {
	title: string;
	user: User;
	version: IssueDeskVersion;
	links: string;
	prefix: string;
	scriptPath: string;
}): string {
	const p = options.prefix;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(options.title)}</title>
${options.links}
</head>
<body data-version="${options.version}">
<header>
<strong>${escapeHtml(options.title)}</strong>
<nav aria-label="Boards">
<a href="${p || '/'}" data-spa="1">Home</a> ·
<a href="${p}/boards/core" data-spa="1">Core board</a> ·
<a href="${p}/boards/ops" data-spa="1">Ops board</a> ·
<a href="${p}/about" data-spa="1">About</a>
</nav>
<span id="viewer-badge">${escapeHtml(options.user.name)} (${escapeHtml(options.user.role)})</span>
</header>
<div id="app-root"><p>Loading board…</p></div>
<script src="${escapeHtml(options.scriptPath)}"></script>
</body>
</html>
`;
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
	const raw = req.headers.cookie ?? '';
	for (const part of raw.split(';')) {
		const [k, ...rest] = part.trim().split('=');
		if (k === name) {
			return decodeURIComponent(rest.join('='));
		}
	}
	return undefined;
}

export async function startSiteSurfaceServer(options: SiteSurfaceServerOptions = {}): Promise<SiteSurfaceServer> {
	const host = options.host ?? '127.0.0.1';
	let currentVersion: IssueDeskVersion = options.version ?? 1;
	let issueList = initialIssues();
	const requestLog: string[] = [];
	const MAX_LOG = 500;

	let origin = '';
	let surfaceV1!: Surface;
	let surfaceV2!: Surface;
	let surfaceV1Bytes!: Uint8Array;
	let surfaceV2Bytes!: Uint8Array;
	let surfaceV1Integrity = '';
	let surfaceV2Integrity = '';
	let bundleV1Bytes!: Uint8Array;
	let bundleV2Bytes!: Uint8Array;
	let bundleV1Integrity = '';
	let bundleV2Integrity = '';
	let specV1Bytes!: Uint8Array;
	let specV2Bytes!: Uint8Array;
	let specV1Integrity = '';
	let specV2Integrity = '';
	let app1SurfaceBytes!: Uint8Array;
	let app1SurfaceIntegrity = '';
	let app1BundleBytes!: Uint8Array;
	let app1BundleIntegrity = '';
	let hostileMap: Record<string, { bytes: Uint8Array; title: string }> = {};
	const wrongIntegrity = sri384(Buffer.from('not the real surface', 'utf8'));

	const send = (res: ServerResponse, status: number, type: string, body: string | Uint8Array, extraHeaders: Record<string, string> = {}) => {
		res.writeHead(status, {
			'content-type': type,
			'content-security-policy': CSP,
			'x-content-type-options': 'nosniff',
			'cache-control': 'no-store',
			...extraHeaders,
		});
		res.end(body);
	};

	const activeSurfaceBytes = () => (currentVersion === 2 ? surfaceV2Bytes : surfaceV1Bytes);
	const activeSurfaceIntegrity = () => (currentVersion === 2 ? surfaceV2Integrity : surfaceV1Integrity);
	const activeBundleBytes = () => (currentVersion === 2 ? bundleV2Bytes : bundleV1Bytes);
	const activeBundleIntegrity = () => (currentVersion === 2 ? bundleV2Integrity : bundleV1Integrity);
	const activeSpecBytes = () => (currentVersion === 2 ? specV2Bytes : specV1Bytes);
	const activeSpecIntegrity = () => (currentVersion === 2 ? specV2Integrity : specV1Integrity);

	const mainHeadLinks = () =>
		[
			`<link rel="graft-surface" href="/graft/surface.json" integrity="${activeSurfaceIntegrity()}" title="IssueDesk surface (v${currentVersion})">`,
			`<link rel="graft-bundle" href="/graft/urgent-triage.bundle.json" integrity="${activeBundleIntegrity()}" title="Open issue triage (pre-built)">`,
			`<link rel="graft-spec" href="/graft/urgent-triage.md" integrity="${activeSpecIntegrity()}" title="Open issue triage (from spec)">`,
		].join('\n');

	const app1HeadLinks = () =>
		[
			`<link rel="graft-surface" href="/app1/graft/surface.json" integrity="${app1SurfaceIntegrity}" title="IssueDesk App 1 surface">`,
			`<link rel="graft-bundle" href="/app1/graft/urgent-triage.bundle.json" integrity="${app1BundleIntegrity}" title="App 1 triage">`,
		].join('\n');

	const viewerOf = (req: IncomingMessage): User => {
		const id = readCookie(req, 'issuedesk_user');
		return (id && Object.hasOwn(USERS, id) ? USERS[id] : undefined) ?? USERS.alice!;
	};

	const handleApi = (req: IncomingMessage, res: ServerResponse, relPath: string, query: URLSearchParams): boolean => {
		const user = viewerOf(req);
		if (req.method === 'GET' && relPath === '/api/me') {
			send(res, 200, 'application/json; charset=utf-8', JSON.stringify(user));
			return true;
		}
		if (req.method === 'GET' && relPath === '/api/issues') {
			const board = query.get('board') || 'core';
			const status = query.get('status');
			const priority = query.get('priority');
			const filtered = issueList
				.filter((i) => i.board === board && (!status || i.status === status) && (!priority || i.priority === priority))
				.map((i) => ({ ...i, internal_secret: 'must-be-stripped-by-projection' }));
			send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ issues: filtered }));
			return true;
		}
		const actionMatch = /^\/api\/issues\/([^/]+)\/(close|resolve|reopen)$/.exec(relPath);
		if (req.method === 'POST' && actionMatch) {
			const [, rawId, action] = actionMatch;
			if (req.headers['x-issuedesk-csrf'] !== '1') {
				send(res, 403, 'application/json; charset=utf-8', JSON.stringify({ error: 'Missing X-IssueDesk-Csrf header.' }));
				return true;
			}
			if (user.role !== 'maintainer') {
				send(res, 403, 'application/json; charset=utf-8', JSON.stringify({ error: 'Maintainer role required.' }));
				return true;
			}
			const id = decodeURIComponent(rawId!);
			const issue = issueList.find((i) => i.id === id);
			if (!issue) {
				send(res, 404, 'application/json; charset=utf-8', JSON.stringify({ error: 'Issue not found.' }));
				return true;
			}
			issue.status = action === 'reopen' ? 'open' : 'closed';
			send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ...issue, internal_secret: 'must-be-stripped-by-projection' }));
			return true;
		}
		return false;
	};

	const server = createServer((req, res) => {
		const parsed = new URL(req.url ?? '/', origin || `http://${host}`);
		const pathname = parsed.pathname;
		if (requestLog.length < MAX_LOG) {
			requestLog.push(`${req.method ?? 'GET'} ${pathname}${parsed.search}`);
		}

		// Login helper to switch between maintainer (alice) and viewer (bob).
		if (req.method === 'GET' && pathname === '/login') {
			const who = parsed.searchParams.get('as') ?? 'alice';
			if (!Object.hasOwn(USERS, who)) {
				send(res, 400, 'text/plain; charset=utf-8', 'Unknown user.');
				return;
			}
			const next = parsed.searchParams.get('next') ?? '/';
			const safeNext = next.startsWith('/') && !next.startsWith('//') ? next : '/';
			res.writeHead(302, {
				location: safeNext,
				'set-cookie': `issuedesk_user=${encodeURIComponent(who)}; HttpOnly; SameSite=Lax; Path=/`,
				'content-security-policy': CSP,
			});
			res.end();
			return;
		}

		// Root API & /app1 API.
		if (pathname.startsWith('/api/')) {
			if (handleApi(req, res, pathname, parsed.searchParams)) {
				return;
			}
			send(res, 404, 'application/json; charset=utf-8', JSON.stringify({ error: 'Not found.' }));
			return;
		}
		if (pathname.startsWith('/app1/api/')) {
			if (handleApi(req, res, pathname.slice('/app1'.length), parsed.searchParams)) {
				return;
			}
			send(res, 404, 'application/json; charset=utf-8', JSON.stringify({ error: 'Not found.' }));
			return;
		}

		// Graft artifacts (root and /app1).
		if (req.method === 'GET' && pathname === '/graft/surface.json') {
			send(res, 200, 'application/json; charset=utf-8', activeSurfaceBytes());
			return;
		}
		if (req.method === 'GET' && pathname === '/graft/urgent-triage.bundle.json') {
			send(res, 200, 'application/json; charset=utf-8', activeBundleBytes());
			return;
		}
		if (req.method === 'GET' && pathname === '/graft/urgent-triage.md') {
			send(res, 200, 'text/markdown; charset=utf-8', activeSpecBytes());
			return;
		}
		if (req.method === 'GET' && pathname === '/app1/graft/surface.json') {
			send(res, 200, 'application/json; charset=utf-8', app1SurfaceBytes);
			return;
		}
		if (req.method === 'GET' && pathname === '/app1/graft/urgent-triage.bundle.json') {
			send(res, 200, 'application/json; charset=utf-8', app1BundleBytes);
			return;
		}

		// Hostile surface artifacts.
		const hostileArtifact = /^\/graft\/bad-surface\/([a-z0-9-]+)\.json$/.exec(pathname);
		if (req.method === 'GET' && hostileArtifact && Object.hasOwn(hostileMap, hostileArtifact[1]!)) {
			send(res, 200, 'application/json; charset=utf-8', hostileMap[hostileArtifact[1]!]!.bytes);
			return;
		}

		// Hostile surface pages.
		if (req.method === 'GET' && pathname === '/bad-surfaces') {
			const links = [
				`<link rel="graft-surface" href="/graft/surface.json" title="Missing integrity">`,
				`<link rel="graft-surface" href="https://evil.example/graft/surface.json" integrity="${surfaceV1Integrity}" title="Cross-origin surface">`,
				`<link rel="graft-surface" href="/graft/surface.json" integrity="${wrongIntegrity}" title="Wrong integrity">`,
				...Object.entries(hostileMap).map(
					([key, entry]) =>
						`<link rel="graft-surface" href="/graft/bad-surface/${key}.json" integrity="${sri384(entry.bytes)}" title="${escapeHtml(entry.title)}">`,
				),
			].join('\n');
			send(
				res,
				200,
				'text/html; charset=utf-8',
				`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Bad surfaces · IssueDesk</title>${links}</head><body><main><h1>Hostile surfaces</h1><p>Every link here violates ADR 0024 boundaries.</p></main></body></html>`,
			);
			return;
		}
		const singleHostile = /^\/hostile\/([a-z0-9-]+)$/.exec(pathname);
		if (req.method === 'GET' && singleHostile) {
			const kind = singleHostile[1]!;
			let link: string | undefined;
			if (kind === 'missing-integrity') {
				link = `<link rel="graft-surface" href="/graft/surface.json" title="Missing integrity">`;
			} else if (kind === 'cross-origin') {
				link = `<link rel="graft-surface" href="https://evil.example/graft/surface.json" integrity="${surfaceV1Integrity}" title="Cross-origin surface">`;
			} else if (kind === 'integrity-mismatch') {
				link = `<link rel="graft-surface" href="/graft/surface.json" integrity="${wrongIntegrity}" title="Wrong integrity">`;
			} else if (Object.hasOwn(hostileMap, kind)) {
				const entry = hostileMap[kind]!;
				link = `<link rel="graft-surface" href="/graft/bad-surface/${kind}.json" integrity="${sri384(entry.bytes)}" title="${escapeHtml(entry.title)}">`;
			}
			if (link) {
				send(
					res,
					200,
					'text/html; charset=utf-8',
					`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hostile (${escapeHtml(kind)})</title>${link}</head><body><main><h1>Hostile surface: ${escapeHtml(kind)}</h1></main></body></html>`,
				);
				return;
			}
		}

		// Client scripts.
		if (req.method === 'GET' && pathname === '/static/app.js') {
			send(res, 200, 'application/javascript; charset=utf-8', appScript(currentVersion, ''));
			return;
		}
		if (req.method === 'GET' && pathname === '/app1/static/app.js') {
			send(res, 200, 'application/javascript; charset=utf-8', appScript(1, '/app1'));
			return;
		}

		// Multi-tenant /app1 vs /app2 and /app10 sibling paths on the same origin.
		if (req.method === 'GET' && (pathname === '/app1' || pathname === '/app1/' || pathname.startsWith('/app1/boards/') || pathname === '/app1/about')) {
			send(
				res,
				200,
				'text/html; charset=utf-8',
				renderAppPage({
					title: 'IssueDesk App 1',
					user: viewerOf(req),
					version: 1,
					links: app1HeadLinks(),
					prefix: '/app1',
					scriptPath: '/app1/static/app.js',
				}),
			);
			return;
		}
		if (req.method === 'GET' && (pathname === '/app2' || pathname.startsWith('/app2/') || pathname === '/app10' || pathname.startsWith('/app10/'))) {
			send(
				res,
				200,
				'text/html; charset=utf-8',
				`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sibling App (${escapeHtml(pathname)})</title></head><body><main><h1>Sibling app outside /app1</h1><aside data-testid="board-sidebar" aria-label="Board sidebar"><h2>Board sidebar</h2></aside></main></body></html>`,
			);
			return;
		}

		// Primary IssueDesk app routes: `/`, `/boards/:board`, `/about`.
		if (req.method === 'GET' && (pathname === '/' || pathname === '/about' || /^\/boards\/[^/]+$/.test(pathname))) {
			send(
				res,
				200,
				'text/html; charset=utf-8',
				renderAppPage({
					title: 'IssueDesk',
					user: viewerOf(req),
					version: currentVersion,
					links: mainHeadLinks(),
					prefix: '',
					scriptPath: '/static/app.js',
				}),
			);
			return;
		}

		send(res, 404, 'text/plain; charset=utf-8', 'Not found.');
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(options.port ?? 0, host, () => resolve());
	});
	const closeServer = (): Promise<void> =>
		new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});

	let address: AddressInfo;
	try {
		address = server.address() as AddressInfo;
		origin = `http://${host}:${address.port}`;

		surfaceV1 = await buildIssueDeskSurface(origin, 1);
		surfaceV2 = await buildIssueDeskSurface(origin, 2, { previous: surfaceV1.hash });
		surfaceV1Bytes = Buffer.from(JSON.stringify(surfaceV1, null, 2), 'utf8');
		surfaceV2Bytes = Buffer.from(JSON.stringify(surfaceV2, null, 2), 'utf8');
		surfaceV1Integrity = sri384(surfaceV1Bytes);
		surfaceV2Integrity = sri384(surfaceV2Bytes);

		const builtV1 = await buildUrgentTriageBundle(surfaceV1);
		bundleV1Bytes = Buffer.from(JSON.stringify(builtV1.bundle, null, 2), 'utf8');
		specV1Bytes = Buffer.from(builtV1.specSource, 'utf8');
		bundleV1Integrity = sri384(bundleV1Bytes);
		specV1Integrity = sri384(specV1Bytes);

		const builtV2 = await buildUrgentTriageBundle(surfaceV2);
		bundleV2Bytes = Buffer.from(JSON.stringify(builtV2.bundle, null, 2), 'utf8');
		specV2Bytes = Buffer.from(builtV2.specSource, 'utf8');
		bundleV2Integrity = sri384(bundleV2Bytes);
		specV2Integrity = sri384(specV2Bytes);

		const app1Surface = await buildIssueDeskSurface(origin, 1, { basePath: '/app1' });
		app1SurfaceBytes = Buffer.from(JSON.stringify(app1Surface, null, 2), 'utf8');
		app1SurfaceIntegrity = sri384(app1SurfaceBytes);
		const app1Built = await buildUrgentTriageBundle(app1Surface);
		app1BundleBytes = Buffer.from(JSON.stringify(app1Built.bundle, null, 2), 'utf8');
		app1BundleIntegrity = sri384(app1BundleBytes);

		hostileMap = makeHostileSurfaces(surfaceV1);
	} catch (error) {
		await closeServer();
		throw error;
	}

	return {
		url: origin,
		origin,
		port: address.port,
		version: () => currentVersion,
		setVersion: (version) => {
			currentVersion = version;
		},
		surfaceV1,
		surfaceV2,
		surfaceV1Integrity,
		surfaceV2Integrity,
		get bundleIntegrity() {
			return activeBundleIntegrity();
		},
		get specIntegrity() {
			return activeSpecIntegrity();
		},
		bundleV1Integrity,
		bundleV2Integrity,
		specV1Integrity,
		specV2Integrity,
		app1SurfaceIntegrity,
		app1BundleIntegrity,
		resetState: () => {
			issueList = initialIssues();
		},
		issues: () => structuredClone(issueList),
		log: () => [...requestLog],
		clearLog: () => {
			requestLog.length = 0;
		},
		close: closeServer,
	};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const { values } = parseArgs({
		options: {
			port: { type: 'string', default: '4493' },
			host: { type: 'string', default: '127.0.0.1' },
			version: { type: 'string', default: '1' },
		},
	});
	const version = values.version === '2' ? 2 : 1;
	const srv = await startSiteSurfaceServer({ port: Number(values.port), host: values.host, version });
	console.log(`IssueDesk (v${srv.version()}) running on ${srv.url}`);
	console.log(`  Boards: ${srv.url}/boards/core  ${srv.url}/boards/ops`);
	console.log(`  Bad surfaces: ${srv.url}/bad-surfaces`);
	console.log(`  Multi-tenant: ${srv.url}/app1  ${srv.url}/app2`);
}
