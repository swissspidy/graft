import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildHash, type CustomizationBundle } from '../../adapter/src/node/index.ts';

/**
 * Fieldnotes: a tiny static docs/reading site that offers Graft customizations
 * through `<link rel="graft-spec">` and `<link rel="graft-bundle">` (ADR 0021).
 *
 * It serves:
 * - `/`, `/guide`, `/reference`: pages declaring both a pre-built bundle and a
 *   raw spec for `examples/browser/specs/open-pages.md`, pinned with `sha384-`
 *   Subresource Integrity digests.
 * - `/spec-only`: declares only `<link rel="graft-spec">` (to test compiling on
 *   demand, the missing-API-key refusal, and cross-origin cache hits).
 * - `/bad-offers`: declares six invalid or hostile offers (missing integrity,
 *   cross-origin URL, SRI mismatch, unsupported scope, a forged bundle whose
 *   `verification.passed` is `true` for a tampered build, and a 302 redirect).
 *
 * Start two instances on different ports to demonstrate two distinct origins.
 */

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const sri384 = (bytes: Uint8Array) => `sha384-${createHash('sha384').update(bytes).digest('base64')}`;

const UNSUPPORTED_SPEC = `---
graft: 1
id: host-shell
host: chrome
mount:
  slot: side-panel
  title: Host files
permissions:
  - filesystem:write
---

# Host files

Asks for a permission the browser surface does not have.

## Acceptance criteria

- Lists local files {#files}
`;

export interface SiteOffersServer {
	url: string;
	origin: string;
	port: number;
	name: string;
	specIntegrity: string;
	bundleIntegrity: string;
	bundleV2Integrity: string;
	digestSpecIntegrity: string;
	digestBundleIntegrity: string;
	/** Switches the served bundle between v1 (default) and v2 (a second valid build with a different buildHash and SRI). */
	setBundleVariant(variant: 'v1' | 'v2'): void;
	/** Requests received, oldest first: e.g. `"GET /graft/open-pages.md"`. */
	log(): string[];
	clearLog(): void;
	close(): Promise<void>;
}

export interface SiteOffersOptions {
	port?: number;
	name?: string;
}

/**
 * Builds a structurally valid bundle whose build violates its own `empty`
 * check, with a forged `verification` record claiming `passed: true` and
 * matching the tampered build's `buildHash`. Only local re-verification
 * catches it.
 */
async function makeForgedBundle(valid: CustomizationBundle): Promise<Uint8Array> {
	const forged = structuredClone(valid);
	const entry = forged.builds[0]!;
	const ui = entry.build.ui as { components?: Array<Record<string, unknown>> } | undefined;
	const table = ui?.components?.find((c) => c.component === 'Table');
	if (table) {
		table.empty = 'Tampered empty state';
	}
	// Also flip the data source's `pinned` filter if present so `unpinned-only` fails too.
	for (const source of Object.values(entry.build.data)) {
		if (source.call === 'tabs.list' && typeof source.input === 'object' && source.input !== null) {
			(source.input as Record<string, unknown>).pinned = true;
		}
	}
	entry.verification = {
		...entry.verification,
		passed: true,
		build: await buildHash(entry.build),
		results: entry.verification.results.map((r) => ({ ...r, passed: true })),
		unchecked: [],
		verifiedAt: new Date().toISOString(),
	};
	return Buffer.from(JSON.stringify(forged, null, 2), 'utf8');
}

/**
 * Builds a second valid, passing bundle of the same spec (distinct notice text
 * -> distinct buildHash and SRI) to exercise staged updates and rollback.
 */
async function makeBundleV2(valid: CustomizationBundle): Promise<Uint8Array> {
	const v2 = structuredClone(valid);
	const entry = v2.builds[0]!;
	const events = entry.build.events as Record<string, { notice?: string }>;
	if (events.bookmark_tab) {
		events.bookmark_tab.notice = 'Saved to bookmarks (v2)';
	}
	entry.verification = {
		...entry.verification,
		build: await buildHash(entry.build),
		verifiedAt: new Date().toISOString(),
	};
	return Buffer.from(JSON.stringify(v2, null, 2), 'utf8');
}

function htmlPage(title: string, headLinks: string, body: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
${headLinks}
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

export async function startSiteOffers(options: SiteOffersOptions = {}): Promise<SiteOffersServer> {
	const name = options.name ?? 'Fieldnotes';
	const specBytes = await readFile(`${repo}examples/browser/specs/open-pages.md`);
	const bundleBytes = await readFile(`${repo}examples/browser/bundles/open-pages.json`);
	const digestSpecBytes = await readFile(`${repo}examples/browser/specs/reading-digest.md`);
	const digestBundleBytes = await readFile(`${repo}examples/browser/bundles/reading-digest.json`);
	const validBundle = JSON.parse(bundleBytes.toString('utf8')) as CustomizationBundle;
	const bundleV2Bytes = await makeBundleV2(validBundle);
	const forgedBytes = await makeForgedBundle(validBundle);
	const unsupportedBytes = Buffer.from(UNSUPPORTED_SPEC, 'utf8');

	const specIntegrity = sri384(specBytes);
	const bundleIntegrity = sri384(bundleBytes);
	const bundleV2Integrity = sri384(bundleV2Bytes);
	const digestSpecIntegrity = sri384(digestSpecBytes);
	const digestBundleIntegrity = sri384(digestBundleBytes);
	const forgedIntegrity = sri384(forgedBytes);
	const unsupportedIntegrity = sri384(unsupportedBytes);
	const wrongIntegrity = sri384(Buffer.from('not the real file', 'utf8'));

	let variant: 'v1' | 'v2' = 'v1';
	const activeBundleBytes = () => (variant === 'v2' ? bundleV2Bytes : bundleBytes);
	const activeBundleIntegrity = () => (variant === 'v2' ? bundleV2Integrity : bundleIntegrity);

	const bothLinks = () =>
		[
			`<link rel="graft-bundle" href="/graft/open-pages.bundle.json" integrity="${activeBundleIntegrity()}" title="Open pages (pre-built)">`,
			`<link rel="graft-spec" href="/graft/open-pages.md" integrity="${specIntegrity}" title="Open pages (from spec)">`,
		].join('\n');

	const digestLinks = [
		`<meta name="description" content="Fieldnotes explains how Graft runs declarative customizations through guarded browser capabilities and bounded AI without generated JavaScript.">`,
		`<link rel="graft-bundle" href="/graft/reading-digest.bundle.json" integrity="${digestBundleIntegrity}" title="Reading digest (pre-built)">`,
		`<link rel="graft-spec" href="/graft/reading-digest.md" integrity="${digestSpecIntegrity}" title="Reading digest (from spec)">`,
	].join('\n');

	const specOnlyLinks = `<link rel="graft-spec" href="/graft/open-pages.md" integrity="${specIntegrity}" title="Open pages">`;

	const badLinks = [
		`<link rel="graft-spec" href="/graft/open-pages.md" title="Missing integrity">`,
		`<link rel="graft-spec" href="https://other.example/graft/open-pages.md" integrity="${specIntegrity}" title="Cross-origin spec">`,
		`<link rel="graft-spec" href="/graft/open-pages.md" integrity="${wrongIntegrity}" title="Wrong integrity">`,
		`<link rel="graft-spec" href="/graft/unsupported.md" integrity="${unsupportedIntegrity}" title="Unsupported scope">`,
		`<link rel="graft-bundle" href="/graft/forged.bundle.json" integrity="${forgedIntegrity}" title="Forged bundle">`,
		`<link rel="graft-spec" href="/graft/redirect.md" integrity="${specIntegrity}" title="Redirecting spec">`,
	].join('\n');

	const nav = `<nav><a href="/">Home</a> · <a href="/guide">Guide</a> · <a href="/reference">Reference</a> · <a href="/digest">Reading digest</a> · <a href="/spec-only">Spec only</a> · <a href="/bad-offers">Bad offers</a></nav>`;
	const requests: string[] = [];
	const MAX_REQUEST_LOG = 500;

	const send = (res: ServerResponse, status: number, type: string, body: string | Uint8Array) => {
		res.writeHead(status, {
			'content-type': type,
			'content-security-policy': CSP,
			'x-content-type-options': 'nosniff',
			'cache-control': 'no-store',
		});
		res.end(body);
	};

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const method = req.method ?? 'GET';
		let url: URL;
		try {
			url = new URL(req.url ?? '/', 'http://127.0.0.1');
		} catch {
			send(res, 400, 'text/plain; charset=utf-8', 'Bad request');
			return;
		}
		if (requests.length >= MAX_REQUEST_LOG) {
			requests.shift();
		}
		requests.push(`${method} ${url.pathname}`);
		if (method !== 'GET' && method !== 'HEAD') {
			send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed');
			return;
		}
		switch (url.pathname) {
			case '/':
				send(
					res,
					200,
					'text/html; charset=utf-8',
					htmlPage(
						`${name} — Home`,
						bothLinks(),
						`<h1>${escapeHtml(name)}</h1>${nav}<p>This site offers a Graft side-panel customization in its <code>&lt;head&gt;</code>. Open the Graft side panel to inspect, verify, preview, and approve it.</p>`,
					),
				);
				return;
			case '/guide':
				send(
					res,
					200,
					'text/html; charset=utf-8',
					htmlPage(`${name} — Guide`, bothLinks(), `<h1>${escapeHtml(name)} Guide</h1>${nav}<p>A sample documentation page.</p>`),
				);
				return;
			case '/reference':
				send(
					res,
					200,
					'text/html; charset=utf-8',
					htmlPage(`${name} — Reference`, bothLinks(), `<h1>${escapeHtml(name)} Reference</h1>${nav}<p>Another sample documentation page.</p>`),
				);
				return;
			case '/digest':
				send(
					res,
					200,
					'text/html; charset=utf-8',
					htmlPage(
						`${name} — Adaptive Reading Digest`,
						digestLinks,
						`<article><h1>${escapeHtml(name)} Reading Digest</h1>${nav}<h2>Capability Gateways</h2><p>Graft runs declarative customizations behind guarded capability gateways without arbitrary generated JavaScript.</p><h2>Bounded User AI</h2><p>Summarization runs only on user click, wraps untrusted text in randomized tags, and enforces daily quotas.</p></article><form aria-label="Private notes"><input type="password" value="never-read-this-secret" aria-label="Secret"></form>`,
					),
				);
				return;
			case '/spec-only':
				send(
					res,
					200,
					'text/html; charset=utf-8',
					htmlPage(`${name} — Spec only`, specOnlyLinks, `<h1>${escapeHtml(name)} (spec only)</h1>${nav}<p>Offers only <code>&lt;link rel="graft-spec"&gt;</code>, with no pre-built bundle.</p>`),
				);
				return;
			case '/bad-offers':
				send(
					res,
					200,
					'text/html; charset=utf-8',
					htmlPage(`${name} — Bad offers`, badLinks, `<h1>${escapeHtml(name)} (bad offers)</h1>${nav}<p>Every offer on this page should be refused by the Graft extension.</p>`),
				);
				return;
			case '/graft/open-pages.md':
				send(res, 200, 'text/markdown; charset=utf-8', specBytes);
				return;
			case '/graft/open-pages.bundle.json':
				send(res, 200, 'application/json; charset=utf-8', activeBundleBytes());
				return;
			case '/graft/reading-digest.md':
				send(res, 200, 'text/markdown; charset=utf-8', digestSpecBytes);
				return;
			case '/graft/reading-digest.bundle.json':
				send(res, 200, 'application/json; charset=utf-8', digestBundleBytes);
				return;
			case '/graft/unsupported.md':
				send(res, 200, 'text/markdown; charset=utf-8', unsupportedBytes);
				return;
			case '/graft/forged.bundle.json':
				send(res, 200, 'application/json; charset=utf-8', forgedBytes);
				return;
			case '/graft/redirect.md':
				res.writeHead(302, {
					location: '/graft/open-pages.md',
					'x-content-type-options': 'nosniff',
					'cache-control': 'no-store',
				});
				res.end();
				return;
			default:
				send(res, 404, 'text/plain; charset=utf-8', 'Not found');
		}
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(options.port ?? 0, '127.0.0.1', () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	const origin = `http://127.0.0.1:${port}`;
	return {
		url: origin,
		origin,
		port,
		name,
		specIntegrity,
		bundleIntegrity,
		bundleV2Integrity,
		digestSpecIntegrity,
		digestBundleIntegrity,
		setBundleVariant: (next) => {
			variant = next;
		},
		log: () => [...requests],
		clearLog: () => {
			requests.length = 0;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values } = parseArgs({
		options: {
			port: { type: 'string' },
			name: { type: 'string' },
		},
	});
	const port = values.port !== undefined ? Number(values.port) : 4491;
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		console.error(`Invalid --port "${values.port}": expected an integer between 0 and 65535.`);
		process.exit(1);
	}
	const started = await startSiteOffers({ port, ...(values.name ? { name: values.name } : {}) });
	console.log(`${started.name} listening on ${started.url}`);
}
