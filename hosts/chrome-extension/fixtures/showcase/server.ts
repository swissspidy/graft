import { realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo, isIPv4 } from 'node:net';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { formatHostForOrigin, startEnvironmentsServer } from '../environments/server.ts';
import { startPageBridgeServer } from '../page-bridge/server.ts';
import { startSiteOffers } from '../site-offers/server.ts';
import { startSiteSurfaceServer } from '../site-surface/server.ts';

export interface ShowcaseServerOptions {
	port?: number;
	host?: string;
}

export interface ShowcaseDemoInfo {
	id: 'fieldnotes' | 'issuedesk' | 'focusnote' | 'environments';
	name: string;
	url: string;
	origin: string;
	port: number;
	adr: string;
	summary: string;
}

export interface ShowcaseServer {
	url: string;
	origin: string;
	port: number;
	demos: ShowcaseDemoInfo[];
	urls: Record<ShowcaseDemoInfo['id'], string>;
	close(): Promise<void>;
}

interface CloseableServer {
	close(): Promise<void>;
}

interface DemoCardDetails {
	number: number;
	linkLabel: string;
	whatToTry: string;
}

const CSP =
	"default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SECURITY_HEADERS: Record<string, string> = {
	'content-security-policy': CSP,
	'x-content-type-options': 'nosniff',
	'cache-control': 'no-store',
	'referrer-policy': 'no-referrer',
};

const DEMO_CARD_DETAILS: Record<ShowcaseDemoInfo['id'], DemoCardDetails> = {
	fieldnotes: {
		number: 1,
		linkLabel: 'Fieldnotes — Adaptive Reading Digest',
		whatToTry:
			'Open the Graft side panel, click Verify & add on Reading digest, and approve it on the options page to try quantized browser capabilities and bounded user AI. Note: / serves the simpler open-pages offer, and /bad-offers lists rejected offers.',
	},
	issuedesk: {
		number: 2,
		linkLabel: 'IssueDesk — Site-Declared App Surface',
		whatToTry:
			'Open the Graft side panel, click Enable surface, then Verify & add on Open issue triage. Approve it to mount directly in IssueDesk, test SPA board switching, undoable closes, /bad-surfaces refusals, and /app1 vs /app2 basePath isolation.',
	},
	focusnote: {
		number: 3,
		linkLabel: 'FocusNote — Page-Consumable Capabilities',
		whatToTry:
			'Verify & add and approve the FocusNote bridge, then call presence, classifyNote, and summarizeNote over navigator.graft. Use the built-in Bypass Lab and /iframe-probe to inspect cooldowns, redaction, and subframe isolation.',
	},
	environments: {
		number: 4,
		linkLabel: 'Environment Workbench — Typed Environments',
		whatToTry:
			'Verify & add and approve the workbench bridge, pair the Ed25519 key-pinned /env/pinned/ environment on the options page, and run the 6-Vector Falsification Lab against key swaps, lying sandboxes, timeouts, oversized streams, concurrency, and revocation.',
	},
};

const STYLESHEET = `:root {
	color-scheme: light dark;
	--bg: #f6f7f9;
	--surface: #ffffff;
	--text: #14181f;
	--muted: #4b5563;
	--border: #d8dee6;
	--accent: #0f52ba;
	--accent-hover: #0a3c8a;
	--code-bg: #eef1f5;
	--badge-bg: #e7eef9;
	--badge-text: #0f3d8a;
}

@media (prefers-color-scheme: dark) {
	:root {
		--bg: #0f131a;
		--surface: #161b24;
		--text: #e9edf3;
		--muted: #a1aab8;
		--border: #2a3240;
		--accent: #5b9bff;
		--accent-hover: #85b5ff;
		--code-bg: #1f2633;
		--badge-bg: #1b2a44;
		--badge-text: #9ec2ff;
	}
}

* {
	box-sizing: border-box;
}

body {
	margin: 0;
	font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
	line-height: 1.55;
	background: var(--bg);
	color: var(--text);
}

main {
	max-width: 68rem;
	margin: 0 auto;
	padding: 2.5rem 1.25rem 3.5rem;
}

header {
	margin-bottom: 2rem;
}

h1 {
	margin: 0 0 0.5rem;
	font-size: 1.9rem;
	line-height: 1.2;
}

h2 {
	margin: 0 0 0.5rem;
	font-size: 1.15rem;
	line-height: 1.3;
}

p {
	margin: 0 0 0.75rem;
}

.lead {
	max-width: 52rem;
	color: var(--muted);
}

.setup {
	background: var(--surface);
	border: 1px solid var(--border);
	border-radius: 10px;
	padding: 1.1rem 1.25rem;
	margin-bottom: 2rem;
}

.setup ol {
	margin: 0.4rem 0 0;
	padding-left: 1.35rem;
}

.setup li + li {
	margin-top: 0.3rem;
}

.grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(19rem, 1fr));
	gap: 1.1rem;
}

.card {
	display: flex;
	flex-direction: column;
	background: var(--surface);
	border: 1px solid var(--border);
	border-radius: 10px;
	padding: 1.25rem;
}

.card-meta {
	display: flex;
	flex-wrap: wrap;
	gap: 0.45rem;
	align-items: center;
	margin-bottom: 0.65rem;
	font-size: 0.8rem;
}

.badge {
	display: inline-block;
	padding: 0.15rem 0.5rem;
	border-radius: 999px;
	background: var(--badge-bg);
	color: var(--badge-text);
	font-weight: 600;
}

.card-title {
	margin: 0 0 0.55rem;
	font-size: 1.12rem;
	line-height: 1.3;
}

.card-title a {
	color: var(--accent);
	text-decoration: none;
}

.card-title a:hover,
.card-title a:focus-visible {
	color: var(--accent-hover);
	text-decoration: underline;
}

.summary {
	font-size: 0.95rem;
}

.try {
	font-size: 0.9rem;
	color: var(--muted);
	margin-bottom: 1rem;
}

.url {
	margin-top: auto;
	font-size: 0.84rem;
	color: var(--muted);
	word-break: break-all;
}

code {
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-size: 0.88em;
	background: var(--code-bg);
	padding: 0.1rem 0.3rem;
	border-radius: 4px;
}
`;

function escapeHtml(text: string): string {
	return text
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');
}

function assertValidPort(port: number): void {
	if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
		throw new RangeError(`Invalid port ${String(port)}: expected an integer between 0 and 65535.`);
	}
}

function isLoopbackHost(host: string): boolean {
	const normalized = host.toLowerCase();
	return (
		normalized === 'localhost' ||
		normalized === '::1' ||
		(isIPv4(normalized) && normalized.startsWith('127.'))
	);
}

function renderHubHtml(demos: ShowcaseDemoInfo[]): string {
	const cards = demos
		.map((demo) => {
			const details = DEMO_CARD_DETAILS[demo.id];
			return `<article class="card">
	<div class="card-meta">
		<span class="badge">Demo ${escapeHtml(String(details.number))}</span>
		<span class="badge">${escapeHtml(demo.adr)}</span>
	</div>
	<h2 class="card-title"><a href="${escapeHtml(demo.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(details.linkLabel)}</a></h2>
	<p class="summary">${escapeHtml(demo.summary)}</p>
	<p class="try">${escapeHtml(details.whatToTry)}</p>
	<p class="url">URL: <code>${escapeHtml(demo.url)}</code></p>
</article>`;
		})
		.join('\n');

	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Graft Runtime Demo Showcase</title>
	<link rel="stylesheet" href="/static/style.css">
</head>
<body>
<main>
	<header>
		<h1>Graft Runtime Demo Showcase</h1>
		<p class="lead">Four isolated local demos showing the Graft browser-at-runtime host: declarative customizations and capabilities with zero generated JavaScript and zero CSP rewriting. Each demo runs on its own loopback origin so approvals, storage, and capability grants stay isolated.</p>
	</header>
	<section class="setup" aria-labelledby="setup-heading">
		<h2 id="setup-heading">How to try them</h2>
		<ol>
			<li>Build the extension with <code>pnpm build:extension</code>.</li>
			<li>In Chrome, open <code>chrome://extensions</code>, enable Developer mode, and load <code>hosts/chrome-extension/adapter/dist/extension</code> unpacked.</li>
			<li>Open any demo below, click the Graft toolbar icon to inspect or verify its offer, and approve or manage it on the extension Options page.</li>
		</ol>
	</section>
	<section class="grid" aria-label="Runtime demos">
${cards}
	</section>
</main>
</body>
</html>
`;
}

function sendResponse(
	req: IncomingMessage,
	res: ServerResponse,
	status: number,
	contentType: string,
	body: string,
	extraHeaders: Record<string, string> = {},
): void {
	const headers: Record<string, string> = {
		...SECURITY_HEADERS,
		'content-type': contentType,
		...extraHeaders,
	};
	res.writeHead(status, headers);
	if (req.method === 'HEAD') {
		res.end();
		return;
	}
	res.end(body);
}

function listenServer(server: Server, port: number, host: string): Promise<number> {
	return new Promise<number>((resolve, reject) => {
		const onError = (error: Error): void => {
			server.off('listening', onListening);
			reject(error);
		};
		const onListening = (): void => {
			server.off('error', onError);
			const address = server.address() as AddressInfo | null;
			if (!address || typeof address.port !== 'number') {
				reject(new Error('Failed to determine bound address for showcase server.'));
				return;
			}
			resolve(address.port);
		};
		server.once('error', onError);
		server.once('listening', onListening);
		server.listen(port, host);
	});
}

async function closeServers(hub: Server, children: CloseableServer[]): Promise<void> {
	const hubClose = new Promise<void>((resolve, reject) => {
		hub.close((err) => (err ? reject(err) : resolve()));
		hub.closeAllConnections();
	});
	const results = await Promise.allSettled([hubClose, ...children.map((child) => child.close())]);
	const failures = results
		.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
		.map((result) => result.reason);
	if (failures.length === 1) {
		throw failures[0];
	}
	if (failures.length > 1) {
		throw new AggregateError(failures, 'Failed to close showcase servers cleanly.');
	}
}

export async function startShowcaseServer(options: ShowcaseServerOptions = {}): Promise<ShowcaseServer> {
	const host = options.host ?? '127.0.0.1';
	const port = options.port ?? 0;
	if (!isLoopbackHost(host)) {
		throw new RangeError(
			`Invalid host "${host}": showcase only binds to loopback addresses because child demos listen on 127.0.0.1.`,
		);
	}
	assertValidPort(port);

	const childResults = await Promise.allSettled([
		startSiteOffers({ port: 0, name: 'Fieldnotes' }),
		startSiteSurfaceServer({ port: 0 }),
		startPageBridgeServer({ port: 0 }),
		startEnvironmentsServer({ port: 0 }),
	]);

	const [fieldnotesRes, issuedeskRes, focusnoteRes, environmentsRes] = childResults;
	if (
		fieldnotesRes.status === 'rejected' ||
		issuedeskRes.status === 'rejected' ||
		focusnoteRes.status === 'rejected' ||
		environmentsRes.status === 'rejected'
	) {
		const closeOps: Array<Promise<void>> = [];
		let firstError: unknown;
		for (const result of childResults) {
			if (result.status === 'fulfilled') {
				closeOps.push(result.value.close());
			} else if (firstError === undefined) {
				firstError = result.reason;
			}
		}
		await Promise.allSettled(closeOps);
		throw firstError;
	}

	const fieldnotes = fieldnotesRes.value;
	const issuedesk = issuedeskRes.value;
	const focusnote = focusnoteRes.value;
	const environments = environmentsRes.value;

	const children: CloseableServer[] = [fieldnotes, issuedesk, focusnote, environments];

	const demos: ShowcaseDemoInfo[] = [
		{
			id: 'fieldnotes',
			name: 'Fieldnotes',
			url: `${fieldnotes.url}/digest`,
			origin: fieldnotes.origin,
			port: fieldnotes.port,
			adr: 'ADR 0021 & 0023',
			summary:
				'Site-offered host: chrome customization demonstrating quantized browser capabilities, capability guards, and bounded user AI.',
		},
		{
			id: 'issuedesk',
			name: 'IssueDesk',
			url: `${issuedesk.url}/`,
			origin: issuedesk.origin,
			port: issuedesk.port,
			adr: 'ADR 0024',
			summary:
				'Cooperating issue tracker declaring its own host: browser slots, API bindings, roles, and v1/v2 migrations via <link rel="graft-surface">.',
		},
		{
			id: 'focusnote',
			name: 'FocusNote',
			url: `${focusnote.url}/`,
			origin: focusnote.origin,
			port: focusnote.port,
			adr: 'ADR 0026',
			summary:
				'Strict-CSP note workspace calling a non-UI graft-bridge/1.0 build on navigator.graft over a browser-owned MessagePort, with a Bypass Lab.',
		},
		{
			id: 'environments',
			name: 'Environment Workbench',
			url: `${environments.url}/`,
			origin: environments.origin,
			port: environments.port,
			adr: 'ADR 0027',
			summary:
				'Ed25519 key-pinned execution environments, empirical sandbox probes, and a 6-Vector Falsification Lab on navigator.environments.',
		},
	];

	const urls: Record<ShowcaseDemoInfo['id'], string> = {
		fieldnotes: `${fieldnotes.url}/digest`,
		issuedesk: `${issuedesk.url}/`,
		focusnote: `${focusnote.url}/`,
		environments: `${environments.url}/`,
	};

	const hubHtml = renderHubHtml(demos);

	const server = createServer((req, res) => {
		const method = req.method ?? 'GET';
		if (method !== 'GET' && method !== 'HEAD') {
			sendResponse(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed', {
				allow: 'GET, HEAD',
			});
			return;
		}

		let pathname: string;
		try {
			pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
		} catch {
			sendResponse(req, res, 400, 'text/plain; charset=utf-8', 'Bad request');
			return;
		}

		if (pathname === '/') {
			sendResponse(req, res, 200, 'text/html; charset=utf-8', hubHtml);
			return;
		}
		if (pathname === '/static/style.css') {
			sendResponse(req, res, 200, 'text/css; charset=utf-8', STYLESHEET);
			return;
		}
		if (pathname === '/favicon.ico') {
			res.writeHead(204, SECURITY_HEADERS);
			res.end();
			return;
		}
		sendResponse(req, res, 404, 'text/plain; charset=utf-8', 'Not found');
	});

	let boundPort: number;
	try {
		boundPort = await listenServer(server, port, host);
	} catch (error) {
		await Promise.allSettled(children.map((child) => child.close()));
		throw error;
	}

	const origin = `http://${formatHostForOrigin(host)}:${boundPort}`;
	let closePromise: Promise<void> | undefined;

	return {
		url: origin,
		origin,
		port: boundPort,
		demos,
		urls,
		close: () => {
			if (!closePromise) {
				closePromise = closeServers(server, children);
			}
			return closePromise;
		},
	};
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (!entry) {
		return false;
	}
	try {
		return import.meta.url === pathToFileURL(realpathSync(entry)).href;
	} catch {
		return import.meta.url === pathToFileURL(entry).href;
	}
}

async function runCli(): Promise<void> {
	const rawArgs = process.argv.slice(2);
	const cliArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
	const { values } = parseArgs({
		args: cliArgs,
		strict: true,
		options: {
			port: { type: 'string' },
			host: { type: 'string' },
		},
	});

	const rawPort = values.port ?? process.env.PORT ?? '4492';
	if (!/^\d+$/.test(rawPort)) {
		throw new RangeError(`Invalid port "${rawPort}": expected an integer between 0 and 65535.`);
	}
	const port = Number(rawPort);
	assertValidPort(port);
	const host = values.host ?? '127.0.0.1';

	const showcase = await startShowcaseServer({ port, host });
	console.log(`Graft runtime demo showcase: ${showcase.url}`);
	for (const demo of showcase.demos) {
		console.log(`  - ${demo.name} (${demo.adr}): ${demo.url}`);
	}
	console.log('Press Ctrl+C to stop.');

	let shuttingDown = false;
	const shutdown = async (): Promise<void> => {
		if (shuttingDown) {
			return;
		}
		shuttingDown = true;
		try {
			await showcase.close();
			process.exit(0);
		} catch (error) {
			console.error(error instanceof Error ? error.message : String(error));
			process.exit(1);
		}
	};

	process.on('SIGINT', () => {
		void shutdown();
	});
	process.on('SIGTERM', () => {
		void shutdown();
	});
}

if (isMainModule()) {
	void runCli().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
