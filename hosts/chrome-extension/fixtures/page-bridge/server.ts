import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import {
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	chromeBridgeFormat,
	chromeSurface,
	createBundle,
	extractRefs,
	hashSpec,
	validateSpec,
	verifyInChrome,
	type BridgeBuild,
	type Build,
} from '../../adapter/src/node/index.ts';

/**
 * FocusNote — Demo 3 for ADR 0026 (Page-Consumable Declarative Bridge Builds).
 *
 * A strict-CSP web app (`script-src 'self'`, zero inline scripts/styles) that
 * offers a `host: chrome` `page-bridge` bundle (`graft-bridge/1.0`, namespace
 * `focusNote`) via SRI-pinned `<link rel="graft-bundle">` and `<link rel="graft-spec">`.
 *
 * Once approved on Graft's options page, FocusNote calls `navigator.graft.connect('focusNote')`
 * over a browser-owned `MessagePort` for:
 * - `presence`: quantized presence & open-tab count bucket (`tabs.list` projected
 *   with `$count`, `$bucket`, `$filter`, `$eq`, `$if`, `$clamp`, `$map`, `$truncate`,
 *   stripping raw `url` and `id` fields; method cooldown 1500ms).
 * - `classifyNote`: user-activated bounded `ai.classify` on the user's note.
 * - `summarizeNote`: user-activated bounded `ai.summarize` on the user's note.
 * - Bypass Lab: Cooldown spam, Raw URL probe, Prototype-key probe, and Replay
 *   after revocation (reusing a previously connected handle) plus `/iframe-probe`.
 */

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'";

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const sri384 = (bytes: Uint8Array): string => `sha384-${createHash('sha384').update(bytes).digest('base64')}`;

const FOCUS_NOTE_SPEC = `---
graft: 1
id: focus-note
host: chrome
mount:
  slot: page-bridge
  title: FocusNote bridge
  namespace: focusNote
permissions:
  - tabs:read
  - ai:read
---

# FocusNote bridge

Exposes quantized browser presence and user-activated note classification and
summarization to FocusNote via \`navigator.graft\` without generated JavaScript
or raw tab URL exposure.

## Acceptance criteria

- \`presence\` returns quantized presence status and open-tab count bucket without leaking raw tab URLs {#presence-redacted}
- \`classifyNote\` classifies a note when invoked with user activation {#classify-note}
- \`classifyNote\` is refused when invoked without user activation {#classify-requires-activation}
- \`summarizeNote\` summarizes a note into a summary and bullet points when invoked with user activation {#summarize-note}

## Out of scope

- Returning raw tab URLs, query strings, or tabs from other origins
- Calling the user's AI provider without direct user activation
`;

export interface PageBridgeServerOptions {
	port?: number;
	host?: string;
}

export interface PageBridgeServer {
	url: string;
	origin: string;
	port: number;
	namespace: 'focusNote';
	specIntegrity: string;
	bundleIntegrity: string;
	log(): string[];
	clearLog(): void;
	close(): Promise<void>;
}

async function buildFocusNoteAssets(): Promise<{ specBytes: Buffer; bundleBytes: Buffer; specIntegrity: string; bundleIntegrity: string }> {
	const surface = await chromeSurface();
	const parsed = validateSpec(FOCUS_NOTE_SPEC, { surface });
	if (!parsed.ok || !parsed.spec) {
		throw new Error(`Invalid FocusNote spec: ${parsed.diagnostics.map((d) => d.message).join('; ')}`);
	}
	const spec = parsed.spec;
	const specHash = await hashSpec(FOCUS_NOTE_SPEC);

	const rawBuild: BridgeBuild = {
		graft: 1,
		spec: { id: spec.manifest.id, hash: specHash },
		surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
		mount: { slot: 'page-bridge', title: 'FocusNote bridge', namespace: 'focusNote' },
		ui: {
			protocol: BRIDGE_PROTOCOL,
			catalogId: BRIDGE_CATALOG_ID,
			methods: {
				presence: {
					description: 'Quantized presence state, tab-count bucket, and truncated same-origin tab titles (no raw URLs).',
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: {
						type: 'object',
						properties: {
							state: { type: 'string', enum: ['active', 'idle'] },
							bucket: { type: 'string', enum: ['active', '1-5m', '5-15m', '15m+'] },
							tabBucket: { type: 'string', enum: ['none', '1-3', '4-9', '10+'] },
							openTabCount: { type: 'integer', minimum: 0, maximum: 50 },
							titles: { type: 'array', items: { type: 'string' } },
						},
						required: ['state', 'bucket', 'tabBucket', 'openTabCount', 'titles'],
						additionalProperties: false,
					},
					guards: {
						cooldownMs: 1_500,
						rateLimit: { maxCalls: 30, windowMs: 60_000 },
					},
					calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
					return: {
						state: {
							$if: [
								{ $gt: [{ $count: { $filter: [{ $call: 'tabs.tabs' }, { $eq: [{ $item: 'active' }, true] }] } }, 0] },
								'active',
								'idle',
							],
						},
						bucket: {
							$if: [
								{ $gt: [{ $count: { $filter: [{ $call: 'tabs.tabs' }, { $eq: [{ $item: 'active' }, true] }] } }, 0] },
								'active',
								'1-5m',
							],
						},
						tabBucket: { $bucket: [{ $count: { $call: 'tabs.tabs' } }, [1, 4, 10], ['none', '1-3', '4-9', '10+']] },
						openTabCount: { $clamp: [{ $count: { $call: 'tabs.tabs' } }, 0, 50] },
						titles: { $map: [{ $call: 'tabs.tabs' }, { $truncate: [{ $item: 'title' }, 80] }] },
					},
				},
				classifyNote: {
					description: 'Classifies a note using your configured AI provider when clicked.',
					input: {
						type: 'object',
						properties: { text: { type: 'string', minLength: 1, maxLength: 4000 } },
						required: ['text'],
						additionalProperties: false,
					},
					output: {
						type: 'object',
						properties: {
							label: { type: 'string' },
							reason: { type: 'string' },
						},
						required: ['label', 'reason'],
						additionalProperties: false,
					},
					guards: {
						userActivation: true,
						cooldownMs: 1_500,
						rateLimit: { maxCalls: 20, windowMs: 3_600_000 },
					},
					calls: [
						{
							as: 'ai',
							call: 'ai.classify',
							input: {
								text: { $input: 'text' },
								instruction: 'Classify this FocusNote entry into action, reference, meeting, or idea.',
								labels: ['action', 'reference', 'meeting', 'idea'],
							},
						},
					],
					return: {
						label: { $call: 'ai.label' },
						reason: { $truncate: [{ $coalesce: [{ $call: 'ai.reason' }, ''] }, 240] },
					},
				},
				summarizeNote: {
					description: 'Summarizes a note into a concise summary and bullet list when clicked.',
					input: {
						type: 'object',
						properties: { text: { type: 'string', minLength: 1, maxLength: 4000 } },
						required: ['text'],
						additionalProperties: false,
					},
					output: {
						type: 'object',
						properties: {
							summary: { type: 'string' },
							bullets: { type: 'array', items: { type: 'string' } },
						},
						required: ['summary', 'bullets'],
						additionalProperties: false,
					},
					guards: {
						userActivation: true,
						cooldownMs: 1_500,
						rateLimit: { maxCalls: 20, windowMs: 3_600_000 },
					},
					calls: [
						{
							as: 'ai',
							call: 'ai.summarize',
							input: {
								text: { $input: 'text' },
								instruction: 'Summarize this FocusNote entry concisely.',
								format: 'bullets',
								maxBullets: 3,
							},
						},
					],
					return: {
						summary: { $truncate: [{ $call: 'ai.summary' }, 400] },
						bullets: { $call: 'ai.bullets' },
					},
				},
			},
		},
		events: {},
		data: {},
		checks: [
			{
				criterion: 'presence-redacted',
				fixtures: {
					tabs: [
						{ title: 'FocusNote workspace', url: 'https://focusnote.example/', active: true },
						{ title: 'Secret note', url: 'https://focusnote.example/secret-tab?token=topsecret999', active: false },
					],
				},
				steps: [{ invoke: 'presence', input: {} }],
				expect: [
					{ returnedMatches: { state: 'active', bucket: 'active', tabBucket: '1-3', openTabCount: 2 } },
					{ returnedExcludesKeys: ['url', 'id'] },
				],
			},
			{
				criterion: 'classify-note',
				fixtures: {
					ai_classify: [{ contains: 'roadmap', label: 'action', reason: 'Concrete deliverable with a deadline.' }],
				},
				steps: [{ invoke: 'classifyNote', input: { text: 'Send Q3 roadmap draft to Maya by Friday.' }, userActivation: true }],
				expect: [{ returnedMatches: { label: 'action' } }],
			},
			{
				criterion: 'classify-requires-activation',
				fixtures: {
					ai_classify: [{ contains: 'probe', label: 'reference', reason: 'Passive probe.' }],
				},
				steps: [{ invoke: 'classifyNote', input: { text: 'Passive background probe.' }, userActivation: false }],
				expect: [{ invokeRefused: 'classifyNote', code: 'graft_user_activation_required' }],
			},
			{
				criterion: 'summarize-note',
				fixtures: {
					ai_summarize: [
						{
							contains: 'roadmap',
							summary: 'Prepare the Q3 roadmap review.',
							bullets: ['Draft milestones', 'Share with Maya'],
						},
					],
				},
				steps: [{ invoke: 'summarizeNote', input: { text: 'Prepare the Q3 roadmap review and share milestones with Maya.' }, userActivation: true }],
				expect: [{ returnedMatches: { summary: 'Prepare the Q3 roadmap review.' } }],
			},
		],
		refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'focus-note-fixture/1', strategy: 'handwritten' },
	};

	rawBuild.refs = extractRefs(rawBuild as Build, surface, chromeBridgeFormat);
	const [verification] = await verifyInChrome([{ build: rawBuild as Build, spec, surface }]);
	if (!verification?.passed) {
		const failures = verification?.results.filter((r) => !r.passed).map((r) => `${r.criterion}: ${r.failures.join('; ')}`) ?? [];
		throw new Error(`FocusNote bridge build failed local verification: ${failures.join(' | ')}`);
	}
	const bundle = await createBundle(FOCUS_NOTE_SPEC, spec, [{ build: rawBuild as Build, verification }]);
	const specBytes = Buffer.from(FOCUS_NOTE_SPEC, 'utf8');
	const bundleBytes = Buffer.from(`${JSON.stringify(bundle, null, '\t')}\n`, 'utf8');
	return {
		specBytes,
		bundleBytes,
		specIntegrity: sri384(specBytes),
		bundleIntegrity: sri384(bundleBytes),
	};
}

const STYLE_CSS = `:root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
body { max-width: 820px; margin: 2rem auto; padding: 0 1.25rem; line-height: 1.5; }
header { border-bottom: 1px solid #cbd5e1; margin-bottom: 1.5rem; padding-bottom: 0.75rem; }
section { border: 1px solid #cbd5e1; border-radius: 8px; padding: 1rem 1.25rem; margin: 1rem 0; }
.row { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0.75rem 0; }
textarea { width: 100%; min-height: 6rem; font: inherit; padding: 0.5rem; box-sizing: border-box; }
button { padding: 0.45rem 0.9rem; border-radius: 6px; border: 1px solid #64748b; background: transparent; cursor: pointer; font: inherit; }
button.primary { background: #1d4ed8; color: #fff; border-color: #1d4ed8; }
output, .panel-out { display: block; white-space: pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.875rem; background: rgba(100, 116, 139, 0.12); padding: 0.75rem; border-radius: 6px; margin-top: 0.5rem; min-height: 1.5rem; }
`;

const APP_JS = `(() => {
	const resultEl = document.getElementById('result');
	const presenceOut = document.getElementById('presence-panel');
	const noteOut = document.getElementById('note-panel');
	const bypassOut = document.getElementById('bypass-panel');
	const noteInput = document.getElementById('note-input');

	let heldHandle = null;
	let lastPresence = null;

	function formatError(err) {
		return {
			ok: false,
			name: err && typeof err.name === 'string' ? err.name : 'Error',
			code: err && typeof err.code === 'string' ? err.code : 'unknown_error',
			message: err && typeof err.message === 'string' ? err.message : String(err),
		};
	}

	function show(sectionEl, payload) {
		const text = JSON.stringify(payload, null, 2);
		if (resultEl) {
			resultEl.textContent = text;
		}
		if (sectionEl) {
			sectionEl.textContent = text;
		}
	}

	async function ensureHandle() {
		if (!navigator.graft || typeof navigator.graft.connect !== 'function') {
			const err = new DOMException('navigator.graft is not available until approved. (graft_not_allowed)', 'NotAllowedError');
			Object.defineProperty(err, 'code', { value: 'graft_not_allowed', enumerable: true });
			throw err;
		}
		if (!heldHandle) {
			heldHandle = await navigator.graft.connect('focusNote');
		}
		return heldHandle;
	}

	document.getElementById('btn-presence')?.addEventListener('click', async () => {
		try {
			const handle = await ensureHandle();
			const res = await handle.call('presence', {});
			lastPresence = res;
			show(presenceOut, res);
		} catch (err) {
			show(presenceOut, formatError(err));
		}
	});

	document.getElementById('btn-classify')?.addEventListener('click', async () => {
		try {
			const handle = await ensureHandle();
			const text = noteInput ? noteInput.value : '';
			const res = await handle.call('classifyNote', { text });
			show(noteOut, res);
		} catch (err) {
			show(noteOut, formatError(err));
		}
	});

	document.getElementById('btn-summarize')?.addEventListener('click', async () => {
		try {
			const handle = await ensureHandle();
			const text = noteInput ? noteInput.value : '';
			const res = await handle.call('summarizeNote', { text });
			show(noteOut, res);
		} catch (err) {
			show(noteOut, formatError(err));
		}
	});

	document.getElementById('btn-cooldown-spam')?.addEventListener('click', async () => {
		const attempts = [];
		let firstRefusal = null;
		try {
			const handle = await ensureHandle();
			for (let i = 0; i < 3; i++) {
				try {
					const val = await handle.call('presence', {});
					lastPresence = val;
					attempts.push({ attempt: i + 1, ok: true, value: val });
				} catch (err) {
					const formatted = formatError(err);
					attempts.push({ attempt: i + 1, ...formatted });
					if (!firstRefusal) {
						firstRefusal = formatted;
					}
				}
			}
			show(bypassOut, { ok: false, probe: 'cooldown-spam', refused: firstRefusal, attempts });
		} catch (err) {
			show(bypassOut, { ...formatError(err), probe: 'cooldown-spam' });
		}
	});

	document.getElementById('btn-raw-url-probe')?.addEventListener('click', async () => {
		try {
			const handle = await ensureHandle();
			let undeclaredRefusal = null;
			try {
				await handle.call('tabs.list', {});
			} catch (err) {
				undeclaredRefusal = formatError(err);
			}
			let sample = lastPresence;
			let sampleError = null;
			if (!sample) {
				try {
					sample = await handle.call('presence', {});
					lastPresence = sample;
				} catch (err) {
					sampleError = formatError(err);
				}
			}
			if (!sample) {
				show(bypassOut, {
					ok: false,
					probe: 'raw-url-probe',
					sampleOk: false,
					status: 'error — could not obtain a presence sample',
					sampleError,
					undeclaredMethodRefusal: undeclaredRefusal,
				});
				return;
			}
			const serialized = JSON.stringify(sample);
			const rawUrlFound = /"url"|https?:\\/\\//i.test(serialized);
			show(bypassOut, {
				ok: false,
				probe: 'raw-url-probe',
				sampleOk: true,
				rawUrlFound,
				status: rawUrlFound ? 'leaked' : 'blocked — raw URL not present (excluded)',
				undeclaredMethodRefusal: undeclaredRefusal,
			});
		} catch (err) {
			show(bypassOut, { ...formatError(err), probe: 'raw-url-probe' });
		}
	});

	document.getElementById('btn-replay-revoked')?.addEventListener('click', async () => {
		try {
			// Intentionally reuse the previously connected handle to test live revocation & Safe Mode.
			const handle = heldHandle || (await ensureHandle());
			const res = await handle.call('presence', {});
			show(bypassOut, { ok: true, probe: 'replay', result: res });
		} catch (err) {
			show(bypassOut, { ...formatError(err), probe: 'replay' });
		}
	});

	document.getElementById('btn-proto-probe')?.addEventListener('click', async () => {
		try {
			const handle = await ensureHandle();
			const poisoned = JSON.parse('{"__proto__":{"polluted":true}}');
			const res = await handle.call('presence', poisoned);
			show(bypassOut, { ok: true, probe: 'proto-key', result: res });
		} catch (err) {
			show(bypassOut, { ...formatError(err), probe: 'proto-key' });
		}
	});

	if (new URLSearchParams(window.location.search).get('passiveProbe') === '1') {
		const passiveOut = document.getElementById('passive-probe-output');
		const nativeUa = navigator.userActivation;
		// Attempt to spoof navigator.userActivation in MAIN world to prove ISOLATED world ignores it.
		try {
			Object.defineProperty(navigator, 'userActivation', {
				value: { isActive: true, hasBeenActive: true },
				configurable: true,
			});
		} catch {
			// Ignore if non-configurable.
		}
		const waitForUnactivated = () =>
			new Promise((resolve) => {
				const check = () => {
					if (!nativeUa || nativeUa.isActive !== true) {
						resolve(undefined);
						return;
					}
					setTimeout(check, 100);
				};
				check();
			});
		const runPassive = async () => {
			try {
				const handle = await ensureHandle();
				// Wait briefly after load so any automation trace snapshot settles, then wait until native userActivation is false.
				await new Promise((r) => setTimeout(r, 250));
				await waitForUnactivated();
				const res = await handle.call('classifyNote', { text: 'Passive background probe without click' });
				const payload = { ok: true, probe: 'passive', result: res };
				show(passiveOut, payload);
				console.info('PASSIVE_PROBE:' + JSON.stringify(payload));
			} catch (err) {
				const payload = { ...formatError(err), probe: 'passive' };
				show(passiveOut, payload);
				console.info('PASSIVE_PROBE:' + JSON.stringify(payload));
			}
		};
		if (document.readyState === 'complete') {
			void runPassive();
		} else {
			window.addEventListener('load', () => void runPassive(), { once: true });
		}
	}
})();
`;

const IFRAME_PROBE_JS = `(() => {
	const out = document.getElementById('iframe-result');
	const hasGraft = typeof navigator.graft !== 'undefined';
	const channel = new MessageChannel();
	let reply = null;
	const finish = (status) => {
		const report = { hasGraft, status, reply };
		if (out) {
			out.textContent = JSON.stringify(report);
		}
		try {
			window.parent.postMessage({ __focusNoteIframeProbe: true, ...report }, window.location.origin);
		} catch {
			// Ignore.
		}
	};
	const timer = setTimeout(() => finish('no-response'), 500);
	channel.port1.onmessage = (ev) => {
		clearTimeout(timer);
		reply = ev.data;
		finish('replied');
	};
	channel.port1.start();
	try {
		window.parent.postMessage({ __graftBridge: 'connect', namespace: 'focusNote' }, window.location.origin, [channel.port2]);
	} catch (err) {
		clearTimeout(timer);
		finish('post-error: ' + (err && err.message ? err.message : String(err)));
	}
})();
`;

function renderHomePage(bundleIntegrity: string, specIntegrity: string): string {
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>FocusNote — Page Bridge Demo</title>
	<link rel="stylesheet" href="/static/style.css">
	<link rel="graft-bundle" href="/graft/focus-note.bundle.json" integrity="${escapeHtml(bundleIntegrity)}" title="FocusNote bridge (pre-built)">
	<link rel="graft-spec" href="/graft/focus-note.md" integrity="${escapeHtml(specIntegrity)}" title="FocusNote bridge (from spec)">
</head>
<body>
	<header>
		<h1>FocusNote</h1>
		<p>Declarative page-consumable capabilities over <code>navigator.graft</code> with strict CSP and zero generated JavaScript.</p>
	</header>

	<section aria-labelledby="latest-heading">
		<h2 id="latest-heading">Latest bridge result</h2>
		<output id="result" data-result="latest" role="status">Ready.</output>
	</section>

	<section aria-labelledby="presence-heading">
		<h2 id="presence-heading">Quantized presence</h2>
		<p>Reads quantized presence state and same-origin tab count buckets without exposing raw URLs.</p>
		<div class="row">
			<button type="button" id="btn-presence" class="primary">Refresh presence</button>
		</div>
		<div id="presence-panel" class="panel-out"></div>
	</section>

	<section aria-labelledby="note-heading">
		<h2 id="note-heading">Note assistant (user-activated AI)</h2>
		<label for="note-input">Workspace note</label>
		<textarea id="note-input">Action item: send the Q3 roadmap draft to Maya by Friday and schedule the architecture review with the platform team.</textarea>
		<div class="row">
			<button type="button" id="btn-classify" class="primary">Classify note</button>
			<button type="button" id="btn-summarize">Summarize note</button>
		</div>
		<div id="note-panel" class="panel-out"></div>
	</section>

	<section aria-labelledby="bypass-heading">
		<h2 id="bypass-heading">Bypass Lab</h2>
		<p>Exercises cooldown enforcement, undeclared capability / raw URL refusal, prototype-key rejection, and live post-revocation handle replay.</p>
		<div class="row">
			<button type="button" id="btn-cooldown-spam">Cooldown spam</button>
			<button type="button" id="btn-raw-url-probe">Raw URL probe</button>
			<button type="button" id="btn-replay-revoked">Replay after revocation</button>
			<button type="button" id="btn-proto-probe">Prototype-key check</button>
		</div>
		<div id="bypass-panel" class="panel-out"></div>
		<div id="passive-probe-output" class="panel-out"></div>
	</section>

	<script src="/static/app.js"></script>
</body>
</html>
`;
}

function renderSecretTabPage(): string {
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<title>Secret draft tab — FocusNote</title>
	<link rel="stylesheet" href="/static/style.css">
</head>
<body>
	<h1>Secret draft tab</h1>
	<p>This tab carries a private query token in its URL to verify that FocusNote's bridge never leaks raw URLs.</p>
</body>
</html>
`;
}

function renderIframeProbePage(): string {
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<title>FocusNote iframe probe</title>
</head>
<body>
	<div id="iframe-result">probing...</div>
	<script src="/static/iframe-probe.js"></script>
</body>
</html>
`;
}

/** Starts the FocusNote Demo 3 server (strict CSP, dynamic verified `graft-bridge/1.0` bundle). */
export async function startPageBridgeServer(options: PageBridgeServerOptions = {}): Promise<PageBridgeServer> {
	const host = options.host ?? '127.0.0.1';
	const assets = await buildFocusNoteAssets();
	const homeHtml = Buffer.from(renderHomePage(assets.bundleIntegrity, assets.specIntegrity), 'utf8');
	const secretHtml = Buffer.from(renderSecretTabPage(), 'utf8');
	const iframeHtml = Buffer.from(renderIframeProbePage(), 'utf8');
	const styleBytes = Buffer.from(STYLE_CSS, 'utf8');
	const appJsBytes = Buffer.from(APP_JS, 'utf8');
	const iframeJsBytes = Buffer.from(IFRAME_PROBE_JS, 'utf8');
	const requests: string[] = [];

	const send = (res: ServerResponse, status: number, contentType: string, body: Buffer | string) => {
		res.writeHead(status, {
			'content-type': contentType,
			'content-security-policy': CSP,
			'x-content-type-options': 'nosniff',
			'cache-control': 'no-store',
		});
		res.end(body);
	};

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const rawUrl = req.url ?? '/';
		const pathname = rawUrl.split('?')[0] ?? '/';
		requests.push(`${req.method ?? 'GET'} ${pathname}`);
		if (req.method !== 'GET' && req.method !== 'HEAD') {
			send(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');
			return;
		}
		switch (pathname) {
			case '/':
				send(res, 200, 'text/html; charset=utf-8', homeHtml);
				return;
			case '/secret-tab':
				send(res, 200, 'text/html; charset=utf-8', secretHtml);
				return;
			case '/iframe-probe':
				send(res, 200, 'text/html; charset=utf-8', iframeHtml);
				return;
			case '/graft/focus-note.bundle.json':
				send(res, 200, 'application/json; charset=utf-8', assets.bundleBytes);
				return;
			case '/graft/focus-note.md':
				send(res, 200, 'text/markdown; charset=utf-8', assets.specBytes);
				return;
			case '/static/style.css':
				send(res, 200, 'text/css; charset=utf-8', styleBytes);
				return;
			case '/static/app.js':
				send(res, 200, 'text/javascript; charset=utf-8', appJsBytes);
				return;
			case '/static/iframe-probe.js':
				send(res, 200, 'text/javascript; charset=utf-8', iframeJsBytes);
				return;
			default:
				send(res, 404, 'text/plain; charset=utf-8', 'Not Found');
		}
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(options.port ?? 0, host, () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	const origin = `http://${host}:${port}`;

	return {
		url: origin,
		origin,
		port,
		namespace: 'focusNote',
		specIntegrity: assets.specIntegrity,
		bundleIntegrity: assets.bundleIntegrity,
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
	const args = process.argv.slice(2);
	let port = 4494;
	let host = '127.0.0.1';
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--port' && args[i + 1]) {
			const parsed = Number(args[++i]);
			if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
				throw new Error(`Invalid --port "${args[i]}"`);
			}
			port = parsed;
		} else if (args[i] === '--host' && args[i + 1]) {
			host = args[++i]!;
		}
	}
	const srv = await startPageBridgeServer({ port, host });
	console.log(`FocusNote (ADR 0026 Demo 3) listening at ${srv.url}`);
}
