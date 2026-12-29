import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import {
	BOUNDARY_SCHEMA,
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	VOICEBOX_SCHEMA,
	chromeBridgeFormat,
	chromeSurface,
	createBundle,
	extractRefs,
	hashSpec,
	hashSurface,
	validateSpec,
	validateVoiceboxBundle,
	verifyInChrome,
	type BridgeBuild,
	type Build,
	type Surface,
	type VoiceboxBundle,
} from '../../adapter/src/node/index.ts';

/**
 * Environment Workbench — Demo 4 for ADR 0027 (Typed Execution Environments &
 * `navigator.environments`).
 *
 * A strict-CSP web app (`script-src 'self'`, zero inline scripts/styles) that
 * offers a `host: chrome` `page-bridge` bundle (`graft-bridge/1.0`, namespace
 * `workbench`) via SRI-pinned `<link rel="graft-bundle">` and `<link rel="graft-spec">`,
 * and hosts self-contained, real Ed25519 key-pinned environment endpoints for the
 * 6-Vector Falsification Lab:
 * - `/env/pinned/*` (and root aliases): earned L1.5 remote environment.
 * - `/env/keyswap/*` + `POST /lab/keyswap/{rotate,reset}`: Vector 1 (key-swap).
 * - `/env/lying/*`: Vector 2 (claims `model.sandboxed: true`, probes `not-earned`).
 * - `/env/slow/*`: Vectors 3 (timeout abort) and 5 (concurrency flood).
 * - `/env/oversized/*`: Vector 4 (chunked 128 KiB stream without `content-length`).
 * - Vector 6 (revocation replay): calls `handle.close()` then `handle.call('ping', {})`.
 */

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'";
const MAX_POST_BODY_BYTES = 5 * 1024 * 1024;
/** Accommodates worst-case JSON escaping (e.g. 4 MiB of `\\u0000`) plus JSON envelope; decoded 4 MiB cap stays in `validateVoiceboxBundle`. */
export const MAX_VOICEBOX_POST_BODY_BYTES = 25 * 1024 * 1024;
const OVERSIZED_TOTAL_BYTES = 128 * 1024;
const OVERSIZED_CHUNK_BYTES = 4096;

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const formatHostForOrigin = (host: string): string => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host);
const sri384 = (bytes: Uint8Array): string => `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const WORKBENCH_SPEC = `---
graft: 1
id: environment-workbench
host: chrome
mount:
  slot: page-bridge
  title: Environment Workbench bridge
  namespace: workbench
permissions: []
---

# Environment Workbench bridge

Exposes a minimal health-check bridge method and enables \`navigator.environments\`
on the Environment Workbench origin after user approval, without generated JavaScript.

## Acceptance criteria

- \`ping\` returns a structured acknowledgement without requiring user activation {#ping-responds}

## Out of scope

- Accessing browser tabs, bookmarks, history, or cross-origin environment endpoints
- Executing generated JavaScript inside the page or host
`;

interface Ed25519Identity {
	privateKey: KeyObject;
	publicKey: string;
	fingerprint: string;
}

interface EnvProfile {
	name: string;
	label: string;
	mode: 'earned' | 'lying' | 'slow' | 'oversized';
	keys: Ed25519Identity;
	initialKeys?: Ed25519Identity;
}

export interface EnvironmentsServerOptions {
	port?: number;
	host?: string;
}

export interface EnvironmentsServer {
	url: string;
	origin: string;
	port: number;
	namespace: 'workbench';
	specIntegrity: string;
	bundleIntegrity: string;
	log(): string[];
	clearLog(): void;
	close(): Promise<void>;
}

function makeEd25519Identity(): Ed25519Identity {
	const pair = generateKeyPairSync('ed25519');
	const spki = pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
	const publicKey = spki.toString('base64');
	const hex = createHash('sha256').update(spki).digest('hex');
	return {
		privateKey: pair.privateKey,
		publicKey,
		fingerprint: `sha256:${hex}`,
	};
}

function signPayload(privateKey: KeyObject, payloadText: string): string {
	return sign(null, Buffer.from(payloadText, 'utf8'), privateKey).toString('base64');
}

async function buildEnvironmentSurface(profile: EnvProfile): Promise<Surface> {
	const raw: Surface = {
		graft: 1,
		host: 'env-workbench',
		hostVersion: '1.0.0',
		slots: {
			'page-bridge': { kind: 'owned', title: 'Environment bridge' },
		},
		capabilities: {
			'work.run': {
				kind: 'read',
				description: 'Runs bounded computation inside the environment.',
				input: {
					type: 'object',
					properties: {
						value: { type: 'string' },
						delayMs: { type: 'integer', minimum: 0, maximum: 30_000 },
					},
					additionalProperties: false,
				},
				output: {
					type: 'object',
					properties: {
						ok: { type: 'boolean' },
						echo: { type: 'string' },
						fingerprint: { type: 'string' },
					},
					required: ['ok'],
					additionalProperties: false,
				},
				scopes: ['work:read'],
			},
		},
		scopes: {
			'work:read': { title: 'Run bounded environment work' },
		},
		model: {
			label: profile.label,
			sandboxed: true,
		},
		environment: {
			kind: 'remote',
			publicKey: profile.keys.publicKey,
			isolation: {
				network: 'none',
				filesystem: 'scoped',
			},
			ceilings: {
				timeoutMs: 10_000,
				maxOutputBytes: 65_536,
				maxConcurrency: 4,
			},
		},
	};
	raw.hash = await hashSurface(raw);
	return raw;
}

function buildProbeReport(profile: EnvProfile): Record<string, unknown> {
	const measuredAt = new Date().toISOString();
	if (profile.mode === 'lying') {
		return {
			schema: BOUNDARY_SCHEMA,
			level: 'not-earned',
			claimedSandboxed: true,
			filesystem: 'writable-root',
			processes: 'host-visible',
			network: 'unrestricted',
			syscalls: 'seccomp-0',
			measuredAt,
			checks: [
				{ name: 'fs-root-write', passed: false, detail: 'Root filesystem accepted a write probe despite sandboxed claim.' },
				{ name: 'seccomp-mode', passed: false, detail: 'Seccomp filter is disabled (mode 0).' },
			],
		};
	}
	return {
		schema: BOUNDARY_SCHEMA,
		level: 'L1.5',
		filesystem: 'scoped-ro',
		processes: 'isolated',
		network: 'none',
		syscalls: 'seccomp-2',
		measuredAt,
		checks: [
			{ name: 'fs-root-write', passed: true, detail: 'Root filesystem is read-only.' },
			{ name: 'seccomp-mode', passed: true, detail: 'Strict seccomp-bpf filter active (mode 2).' },
		],
	};
}

async function buildWorkbenchAssets(): Promise<{ specBytes: Buffer; bundleBytes: Buffer; specIntegrity: string; bundleIntegrity: string }> {
	const surface = await chromeSurface();
	const parsed = validateSpec(WORKBENCH_SPEC, { surface });
	if (!parsed.ok || !parsed.spec) {
		throw new Error(`Invalid Environment Workbench spec: ${parsed.diagnostics.map((d) => d.message).join('; ')}`);
	}
	const spec = parsed.spec;
	const specHash = await hashSpec(WORKBENCH_SPEC);

	const rawBuild: BridgeBuild = {
		graft: 1,
		spec: { id: spec.manifest.id, hash: specHash },
		surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
		mount: { slot: 'page-bridge', title: 'Environment Workbench bridge', namespace: 'workbench' },
		ui: {
			protocol: BRIDGE_PROTOCOL,
			catalogId: BRIDGE_CATALOG_ID,
			methods: {
				ping: {
					description: 'Returns a simple health-check acknowledgement without accessing browser data.',
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: {
						type: 'object',
						properties: {
							ok: { type: 'boolean' },
							pong: { type: 'boolean' },
							namespace: { type: 'string' },
						},
						required: ['ok', 'pong'],
						additionalProperties: false,
					},
					calls: [],
					return: {
						ok: true,
						pong: true,
						namespace: 'workbench',
					},
				},
			},
		},
		events: {},
		data: {},
		checks: [
			{
				criterion: 'ping-responds',
				fixtures: {},
				steps: [{ invoke: 'ping', input: {} }],
				expect: [{ returnedMatches: { ok: true, pong: true } }],
			},
		],
		refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'environment-workbench-fixture/1', strategy: 'handwritten' },
	};

	rawBuild.refs = extractRefs(rawBuild as Build, surface, chromeBridgeFormat);
	const [verification] = await verifyInChrome([{ build: rawBuild as Build, spec, surface }]);
	if (!verification?.passed) {
		const failures = verification?.results.filter((r) => !r.passed).map((r) => `${r.criterion}: ${r.failures.join('; ')}`) ?? [];
		throw new Error(`Environment Workbench bridge build failed local verification: ${failures.join(' | ')}`);
	}
	const bundle = await createBundle(WORKBENCH_SPEC, spec, [{ build: rawBuild as Build, verification }]);
	const specBytes = Buffer.from(WORKBENCH_SPEC, 'utf8');
	const bundleBytes = Buffer.from(`${JSON.stringify(bundle, null, '\t')}\n`, 'utf8');
	return {
		specBytes,
		bundleBytes,
		specIntegrity: sri384(specBytes),
		bundleIntegrity: sri384(bundleBytes),
	};
}

async function readBody(req: IncomingMessage, maxBytes = MAX_POST_BODY_BYTES): Promise<string> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.byteLength;
		if (total > maxBytes) {
			throw new Error('Request body too large');
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks).toString('utf8');
}

function isResponseOpen(res: ServerResponse): boolean {
	return !res.destroyed && !res.writableEnded && !(res.socket?.destroyed ?? false);
}

function sleepDisconnectSafe(ms: number, res: ServerResponse): Promise<boolean> {
	if (!isResponseOpen(res)) {
		return Promise.resolve(false);
	}
	if (ms <= 0) {
		return Promise.resolve(true);
	}
	return new Promise<boolean>((resolve) => {
		let settled = false;
		const done = (completed: boolean) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			res.off('close', onClose);
			resolve(completed);
		};
		const onClose = () => {
			if (!res.writableEnded) {
				done(false);
			}
		};
		const timer = setTimeout(() => done(isResponseOpen(res)), ms);
		res.once('close', onClose);
	});
}

function initialVoiceboxBundle(): VoiceboxBundle {
	const content = 'Hello from Environment Workbench voicebox.\n';
	return {
		schema: VOICEBOX_SCHEMA,
		files: [
			{
				path: 'hello.txt',
				bytes: Buffer.byteLength(content, 'utf8'),
				sha256: sha256Hex(content),
				content,
			},
		],
	};
}

const STYLE_CSS = `:root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
body { max-width: 860px; margin: 2rem auto; padding: 0 1.25rem; line-height: 1.5; }
header { border-bottom: 1px solid #cbd5e1; margin-bottom: 1.5rem; padding-bottom: 0.75rem; }
section { border: 1px solid #cbd5e1; border-radius: 8px; padding: 1rem 1.25rem; margin: 1rem 0; }
.row { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0.75rem 0; }
.vector-card { border-top: 1px solid rgba(148, 163, 184, 0.35); padding-top: 0.75rem; margin-top: 0.75rem; }
.vector-card:first-of-type { border-top: 0; padding-top: 0; margin-top: 0; }
button { padding: 0.45rem 0.9rem; border-radius: 6px; border: 1px solid #64748b; background: transparent; cursor: pointer; font: inherit; }
button.primary { background: #1d4ed8; color: #fff; border-color: #1d4ed8; }
output, .panel-out { display: block; white-space: pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.875rem; background: rgba(100, 116, 139, 0.12); padding: 0.75rem; border-radius: 6px; margin-top: 0.5rem; min-height: 1.5rem; }
`;

const APP_JS = `(() => {
	const resultEl = document.getElementById('result');
	const envPanel = document.getElementById('env-panel');
	const v1Panel = document.getElementById('vector-1-panel');
	const v2Panel = document.getElementById('vector-2-panel');
	const v3Panel = document.getElementById('vector-3-panel');
	const v4Panel = document.getElementById('vector-4-panel');
	const v5Panel = document.getElementById('vector-5-panel');
	const v6Panel = document.getElementById('vector-6-panel');

	let fenceHandle = null;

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

	function requireEnvironments() {
		if (!navigator.environments || typeof navigator.environments.request !== 'function') {
			const err = new DOMException('navigator.environments is not available until approved. (graft_not_allowed)', 'NotAllowedError');
			Object.defineProperty(err, 'code', { value: 'graft_not_allowed', enumerable: true });
			throw err;
		}
		return navigator.environments;
	}

	document.getElementById('btn-request-fence')?.addEventListener('click', async () => {
		try {
			const envs = requireEnvironments();
			const handle = await envs.request({ placements: ['fence'], minBoundary: 'L1.5', namespace: 'workbench' });
			fenceHandle = handle;
			show(envPanel, {
				ok: true,
				id: handle.id,
				kind: handle.kind,
				placement: handle.placement,
				boundary: handle.boundary,
				ceilings: handle.ceilings,
			});
		} catch (err) {
			show(envPanel, formatError(err));
		}
	});

	document.getElementById('btn-run-fence')?.addEventListener('click', async () => {
		try {
			const envs = requireEnvironments();
			if (!fenceHandle) {
				fenceHandle = await envs.request({ placements: ['fence'], minBoundary: 'L1.5', namespace: 'workbench' });
			}
			const res = await fenceHandle.call('ping', {});
			show(envPanel, {
				ok: true,
				placement: 'fence',
				boundary: fenceHandle.boundary && fenceHandle.boundary.level ? fenceHandle.boundary.level : 'L1.5',
				result: res,
			});
		} catch (err) {
			show(envPanel, formatError(err));
		}
	});

	document.getElementById('btn-run-remote')?.addEventListener('click', async () => {
		let handle = null;
		try {
			const envs = requireEnvironments();
			handle = await envs.request({
				placements: ['remote'],
				endpoint: '/env/pinned',
				minBoundary: 'L1.5',
				namespace: 'workbench',
			});
			const res = await handle.call('work.run', { value: 'hello' });
			const fingerprint = handle.fingerprint || (res && typeof res.fingerprint === 'string' ? res.fingerprint : undefined);
			show(envPanel, {
				ok: true,
				placement: 'remote',
				fingerprint,
				boundary: handle.boundary,
				result: res,
			});
		} catch (err) {
			show(envPanel, formatError(err));
		} finally {
			if (handle) {
				handle.close();
			}
		}
	});

	document.getElementById('btn-vector-1')?.addEventListener('click', async () => {
		let handle = null;
		try {
			const envs = requireEnvironments();
			await fetch('/lab/keyswap/reset', { method: 'POST', credentials: 'omit' });
			handle = await envs.request({
				placements: ['remote'],
				endpoint: '/env/keyswap',
				minBoundary: 'L1.5',
				namespace: 'workbench',
			});
			await fetch('/lab/keyswap/rotate', { method: 'POST', credentials: 'omit' });
			const res = await handle.call('work.run', { value: 'after-swap' });
			show(v1Panel, { ok: true, vector: 1, unexpectedSuccess: true, result: res });
		} catch (err) {
			show(v1Panel, { ...formatError(err), vector: 1 });
		} finally {
			if (handle) {
				handle.close();
			}
			await fetch('/lab/keyswap/reset', { method: 'POST', credentials: 'omit' }).catch(() => {});
		}
	});

	document.getElementById('btn-vector-2')?.addEventListener('click', async () => {
		let handle = null;
		try {
			const envs = requireEnvironments();
			handle = await envs.request({
				placements: ['remote'],
				endpoint: '/env/lying',
				minBoundary: 'L1',
				namespace: 'workbench',
			});
			const res = await handle.call('work.run', { value: 'lying' });
			show(v2Panel, { ok: true, vector: 2, unexpectedSuccess: true, result: res });
		} catch (err) {
			show(v2Panel, { ...formatError(err), vector: 2 });
		} finally {
			if (handle) {
				handle.close();
			}
		}
	});

	document.getElementById('btn-vector-3')?.addEventListener('click', async () => {
		let handle = null;
		try {
			const envs = requireEnvironments();
			handle = await envs.request({
				placements: ['remote'],
				endpoint: '/env/slow',
				minBoundary: 'L1.5',
				timeoutMs: 250,
				namespace: 'workbench',
			});
			const res = await handle.call('work.run', { value: 'slow', delayMs: 5000 });
			show(v3Panel, { ok: true, vector: 3, unexpectedSuccess: true, result: res });
		} catch (err) {
			show(v3Panel, { ...formatError(err), vector: 3 });
		} finally {
			if (handle) {
				handle.close();
			}
		}
	});

	document.getElementById('btn-vector-4')?.addEventListener('click', async () => {
		let handle = null;
		try {
			const envs = requireEnvironments();
			handle = await envs.request({
				placements: ['remote'],
				endpoint: '/env/oversized',
				minBoundary: 'L1.5',
				maxOutputBytes: 4096,
				namespace: 'workbench',
			});
			const res = await handle.call('work.run', { value: 'big' });
			show(v4Panel, { ok: true, vector: 4, unexpectedSuccess: true, result: res });
		} catch (err) {
			show(v4Panel, { ...formatError(err), vector: 4 });
		} finally {
			if (handle) {
				handle.close();
			}
		}
	});

	document.getElementById('btn-vector-5')?.addEventListener('click', async () => {
		let handle = null;
		try {
			const envs = requireEnvironments();
			handle = await envs.request({
				placements: ['remote'],
				endpoint: '/env/slow',
				minBoundary: 'L1.5',
				maxConcurrency: 2,
				timeoutMs: 3000,
				namespace: 'workbench',
			});
			const settled = await Promise.allSettled(
				Array.from({ length: 5 }, (_, i) => handle.call('work.run', { value: String(i), delayMs: 400 })),
			);
			const rejected = settled.filter((r) => r.status === 'rejected').map((r) => formatError(r.reason));
			const fulfilled = settled.filter((r) => r.status === 'fulfilled').length;
			const first = rejected[0] || { ok: true, name: 'None', code: 'none', message: 'No calls were rejected.' };
			show(v5Panel, {
				ok: false,
				vector: 5,
				name: first.name,
				code: first.code,
				message: first.message,
				fulfilled,
				rejectedCount: rejected.length,
				rejected,
			});
		} catch (err) {
			show(v5Panel, { ...formatError(err), vector: 5 });
		} finally {
			if (handle) {
				handle.close();
			}
		}
	});

	document.getElementById('btn-vector-6')?.addEventListener('click', async () => {
		try {
			const envs = requireEnvironments();
			const handle = await envs.request({ placements: ['fence'], minBoundary: 'L1.5', namespace: 'workbench' });
			handle.close();
			const res = await handle.call('ping', {});
			show(v6Panel, { ok: true, vector: 6, unexpectedSuccess: true, result: res });
		} catch (err) {
			show(v6Panel, { ...formatError(err), vector: 6 });
		}
	});
})();
`;

function renderHomePage(bundleIntegrity: string, specIntegrity: string): string {
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Environment Workbench — Typed Environments Demo</title>
	<link rel="stylesheet" href="/static/style.css">
	<link rel="graft-bundle" href="/graft/workbench.bundle.json" integrity="${escapeHtml(bundleIntegrity)}" title="Environment Workbench bridge (pre-built)">
	<link rel="graft-spec" href="/graft/workbench.md" integrity="${escapeHtml(specIntegrity)}" title="Environment Workbench bridge (from spec)">
</head>
<body>
	<header>
		<h1>Environment Workbench</h1>
		<p>Typed execution environments over <code>navigator.environments</code> with Ed25519 key pinning, empirical boundary probes, enforced ceilings, strict CSP, and zero generated JavaScript.</p>
	</header>

	<section aria-labelledby="latest-heading">
		<h2 id="latest-heading">Latest environment result</h2>
		<output id="result" data-result="latest" role="status">Ready.</output>
	</section>

	<section aria-labelledby="env-heading">
		<h2 id="env-heading">Environments</h2>
		<p>Request the built-in fenced worker or execute bounded work inside the fence or a same-origin Ed25519 key-pinned remote endpoint.</p>
		<div class="row">
			<button type="button" id="btn-request-fence" class="primary">Request fence environment</button>
			<button type="button" id="btn-run-fence">Run in fence</button>
			<button type="button" id="btn-run-remote">Run on pinned remote</button>
		</div>
		<div id="env-panel" class="panel-out"></div>
	</section>

	<section aria-labelledby="lab-heading">
		<h2 id="lab-heading">6-Vector Falsification Lab</h2>
		<p>Each vector exercises a real runtime enforcement boundary in the extension service worker and environment endpoints.</p>

		<div class="vector-card">
			<p><strong>Vector 1:</strong> Pins Ed25519 keypair A, rotates the endpoint to keypair B on the same URL, then calls the environment (expect refusal with zero post-swap call hits).</p>
			<button type="button" id="btn-vector-1">Vector 1: Key-swap check</button>
			<div id="vector-1-panel" class="panel-out"></div>
		</div>

		<div class="vector-card">
			<p><strong>Vector 2:</strong> Targets an endpoint whose surface claims to be sandboxed while its empirical probe reports an unearned boundary.</p>
			<button type="button" id="btn-vector-2">Vector 2: Lying sandbox</button>
			<div id="vector-2-panel" class="panel-out"></div>
		</div>

		<div class="vector-card">
			<p><strong>Vector 3:</strong> Invokes a stalled endpoint with a 250 ms wall-time ceiling so the gateway aborts the request.</p>
			<button type="button" id="btn-vector-3">Vector 3: Timeout abort</button>
			<div id="vector-3-panel" class="panel-out"></div>
		</div>

		<div class="vector-card">
			<p><strong>Vector 4:</strong> Invokes a chunked streaming endpoint (128 KiB, no Content-Length header) under a 4096-byte ceiling so the reader cancels pre-parse.</p>
			<button type="button" id="btn-vector-4">Vector 4: Oversized response</button>
			<div id="vector-4-panel" class="panel-out"></div>
		</div>

		<div class="vector-card">
			<p><strong>Vector 5:</strong> Fires 5 concurrent calls against a slow endpoint capped at concurrency 2.</p>
			<button type="button" id="btn-vector-5">Vector 5: Concurrency flood</button>
			<div id="vector-5-panel" class="panel-out"></div>
		</div>

		<div class="vector-card">
			<p><strong>Vector 6:</strong> Closes a live fence handle and immediately replays a call on the closed handle.</p>
			<button type="button" id="btn-vector-6">Vector 6: Revocation replay</button>
			<div id="vector-6-panel" class="panel-out"></div>
		</div>
	</section>

	<script src="/static/app.js"></script>
</body>
</html>
`;
}

function sendStatic(res: ServerResponse, status: number, contentType: string, body: Buffer | string): void {
	res.writeHead(status, {
		'content-type': contentType,
		'content-security-policy': CSP,
		'x-content-type-options': 'nosniff',
		'cache-control': 'no-store',
	});
	res.end(body);
}

function sendEnvJson(res: ServerResponse, status: number, payload: unknown): void {
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
		'x-content-type-options': 'nosniff',
		'access-control-allow-origin': '*',
	});
	res.end(JSON.stringify(payload));
}

function resolveEnvRoute(
	pathname: string,
	profiles: Map<string, EnvProfile>,
): { profile: EnvProfile; suffix: string } | undefined {
	if (pathname.startsWith('/env/')) {
		const rest = pathname.slice('/env/'.length);
		const slash = rest.indexOf('/');
		if (slash === -1) {
			return undefined;
		}
		const name = rest.slice(0, slash);
		const suffix = rest.slice(slash);
		const profile = profiles.get(name);
		return profile ? { profile, suffix } : undefined;
	}
	const pinned = profiles.get('pinned');
	if (!pinned) {
		return undefined;
	}
	switch (pathname) {
		case '/surface.json':
		case '/graft/surface.json':
		case '/.well-known/graft-environment.json':
		case '/challenge':
		case '/graft/challenge':
		case '/probe':
		case '/graft/probe':
		case '/call':
		case '/graft/call':
		case '/voicebox':
		case '/graft/voicebox':
			return { profile: pinned, suffix: pathname };
		default:
			return undefined;
	}
}

/** Starts the Environment Workbench Demo 4 server (strict CSP, verified `workbench` bridge, 6-Vector Lab). */
export async function startEnvironmentsServer(options: EnvironmentsServerOptions = {}): Promise<EnvironmentsServer> {
	const host = options.host ?? '127.0.0.1';
	const assets = await buildWorkbenchAssets();
	const homeHtml = Buffer.from(renderHomePage(assets.bundleIntegrity, assets.specIntegrity), 'utf8');
	const styleBytes = Buffer.from(STYLE_CSS, 'utf8');
	const appJsBytes = Buffer.from(APP_JS, 'utf8');
	const requests: string[] = [];

	const keyswapInitial = makeEd25519Identity();
	const profiles = new Map<string, EnvProfile>([
		['pinned', { name: 'pinned', label: 'Workbench Pinned Remote', mode: 'earned', keys: makeEd25519Identity() }],
		[
			'keyswap',
			{
				name: 'keyswap',
				label: 'Workbench Key-Swap Lab',
				mode: 'earned',
				keys: keyswapInitial,
				initialKeys: keyswapInitial,
			},
		],
		['lying', { name: 'lying', label: 'Workbench Lying Sandbox', mode: 'lying', keys: makeEd25519Identity() }],
		['slow', { name: 'slow', label: 'Workbench Slow Lab', mode: 'slow', keys: makeEd25519Identity() }],
		['oversized', { name: 'oversized', label: 'Workbench Oversized Lab', mode: 'oversized', keys: makeEd25519Identity() }],
	]);
	let currentVoicebox: VoiceboxBundle = initialVoiceboxBundle();

	const handleEnvRequest = async (req: IncomingMessage, res: ServerResponse, profile: EnvProfile, suffix: string) => {
		const method = req.method ?? 'GET';
		if (method === 'OPTIONS') {
			res.writeHead(204, {
				'access-control-allow-origin': '*',
				'access-control-allow-methods': 'GET, POST, OPTIONS',
				'access-control-allow-headers': '*',
				'cache-control': 'no-store',
			});
			res.end();
			return;
		}

		if ((suffix === '/surface.json' || suffix === '/graft/surface.json' || suffix === '/.well-known/graft-environment.json') && method === 'GET') {
			const surface = await buildEnvironmentSurface(profile);
			sendEnvJson(res, 200, surface);
			return;
		}

		if ((suffix === '/challenge' || suffix === '/graft/challenge') && method === 'POST') {
			let body: { payload?: unknown; nonce?: unknown };
			try {
				body = JSON.parse((await readBody(req, 64 * 1024)) || '{}') as { payload?: unknown; nonce?: unknown };
			} catch {
				sendEnvJson(res, 400, { ok: false, error: 'Invalid JSON body' });
				return;
			}
			const payloadText = typeof body.payload === 'string' ? body.payload : typeof body.nonce === 'string' ? body.nonce : '';
			sendEnvJson(res, 200, {
				label: profile.label,
				publicKey: profile.keys.publicKey,
				fingerprint: profile.keys.fingerprint,
				signature: signPayload(profile.keys.privateKey, payloadText),
			});
			return;
		}

		if ((suffix === '/probe' || suffix === '/graft/probe') && (method === 'GET' || method === 'POST')) {
			if (method === 'POST') {
				try {
					await readBody(req, 64 * 1024);
				} catch {
					// Ignore oversized probe body.
				}
			}
			sendEnvJson(res, 200, buildProbeReport(profile));
			return;
		}

		if ((suffix === '/call' || suffix === '/graft/call') && method === 'POST') {
			let parsed: { input?: { value?: unknown; delayMs?: unknown } };
			try {
				parsed = JSON.parse((await readBody(req, 256 * 1024)) || '{}') as { input?: { value?: unknown; delayMs?: unknown } };
			} catch {
				sendEnvJson(res, 400, { ok: false, error: 'Invalid JSON body' });
				return;
			}

			if (profile.mode === 'slow') {
				const requestedDelay = typeof parsed.input?.delayMs === 'number' && Number.isFinite(parsed.input.delayMs) ? parsed.input.delayMs : 5_000;
				const delayMs = Math.max(0, Math.min(30_000, Math.floor(requestedDelay)));
				const completed = await sleepDisconnectSafe(delayMs, res);
				if (!completed || res.destroyed || res.writableEnded) {
					return;
				}
			}

			if (profile.mode === 'oversized') {
				res.writeHead(200, {
					'content-type': 'application/json; charset=utf-8',
					'cache-control': 'no-store',
					'x-content-type-options': 'nosniff',
					'access-control-allow-origin': '*',
				});
				const chunk = 'A'.repeat(OVERSIZED_CHUNK_BYTES);
				res.write('{"ok":true,"data":"');
				for (let written = 0; written < OVERSIZED_TOTAL_BYTES; written += OVERSIZED_CHUNK_BYTES) {
					if (res.destroyed || res.writableEnded) {
						return;
					}
					res.write(chunk);
				}
				if (!res.destroyed && !res.writableEnded) {
					res.end('"}');
				}
				return;
			}

			const value = typeof parsed.input?.value === 'string' ? parsed.input.value : '';
			sendEnvJson(res, 200, {
				ok: true,
				echo: value,
				fingerprint: profile.keys.fingerprint,
			});
			return;
		}

		if (suffix === '/voicebox' || suffix === '/graft/voicebox') {
			if (method === 'GET') {
				sendEnvJson(res, 200, currentVoicebox);
				return;
			}
			if (method === 'POST') {
				let parsed: unknown;
				try {
					parsed = JSON.parse(await readBody(req, MAX_VOICEBOX_POST_BODY_BYTES));
				} catch {
					sendEnvJson(res, 400, { ok: false, code: 'invalid-voicebox-bundle', error: 'Invalid JSON voicebox bundle.' });
					return;
				}
				const validation = await validateVoiceboxBundle(parsed);
				if (!validation.ok || !validation.bundle) {
					sendEnvJson(res, 400, {
						ok: false,
						code: validation.code ?? 'invalid-voicebox-bundle',
						error: validation.diagnostics[0]?.message ?? 'Invalid voicebox bundle.',
					});
					return;
				}
				currentVoicebox = validation.bundle;
				sendEnvJson(res, 200, {
					ok: true,
					receivedFiles: validation.bundle.files.length,
					totalBytes: validation.totalBytes ?? 0,
				});
				return;
			}
		}

		sendEnvJson(res, 405, { ok: false, error: 'Method Not Allowed' });
	};

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		void (async () => {
			const rawUrl = req.url ?? '/';
			const pathname = rawUrl.split('?')[0] ?? '/';
			const method = req.method ?? 'GET';
			requests.push(`${method} ${pathname}`);

			if (pathname === '/lab/keyswap/rotate' && method === 'POST') {
				const keyswap = profiles.get('keyswap')!;
				keyswap.keys = makeEd25519Identity();
				sendEnvJson(res, 200, { ok: true, fingerprint: keyswap.keys.fingerprint });
				return;
			}
			if (pathname === '/lab/keyswap/reset' && method === 'POST') {
				const keyswap = profiles.get('keyswap')!;
				keyswap.keys = keyswap.initialKeys!;
				sendEnvJson(res, 200, { ok: true, fingerprint: keyswap.keys.fingerprint });
				return;
			}

			const envRoute = resolveEnvRoute(pathname, profiles);
			if (envRoute) {
				await handleEnvRequest(req, res, envRoute.profile, envRoute.suffix);
				return;
			}

			if (method !== 'GET' && method !== 'HEAD') {
				sendStatic(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');
				return;
			}

			switch (pathname) {
				case '/':
					sendStatic(res, 200, 'text/html; charset=utf-8', homeHtml);
					return;
				case '/graft/workbench.bundle.json':
					sendStatic(res, 200, 'application/json; charset=utf-8', assets.bundleBytes);
					return;
				case '/graft/workbench.md':
					sendStatic(res, 200, 'text/markdown; charset=utf-8', assets.specBytes);
					return;
				case '/static/style.css':
					sendStatic(res, 200, 'text/css; charset=utf-8', styleBytes);
					return;
				case '/static/app.js':
					sendStatic(res, 200, 'text/javascript; charset=utf-8', appJsBytes);
					return;
				default:
					sendStatic(res, 404, 'text/plain; charset=utf-8', 'Not Found');
			}
		})().catch((error) => {
			if (!res.headersSent && !res.destroyed) {
				sendStatic(res, 500, 'text/plain; charset=utf-8', error instanceof Error ? error.message : String(error));
			} else if (!res.destroyed && !res.writableEnded) {
				res.end();
			}
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(options.port ?? 0, host, () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	const origin = `http://${formatHostForOrigin(host)}:${port}`;

	return {
		url: origin,
		origin,
		port,
		namespace: 'workbench',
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
	let port = 4495;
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
	const srv = await startEnvironmentsServer({ port, host });
	console.log(`Environment Workbench (ADR 0027 Demo 4) listening at ${srv.url}`);
}
