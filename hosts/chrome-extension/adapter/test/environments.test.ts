import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	canonicalJson,
	createBundle,
	createGuardTracker,
	extractRefs,
	hashSpec,
	hashSurface,
	validateBoundaryReport,
	validateSpec,
	validateSurface,
	verifyChallengeSignature,
	VOICEBOX_SCHEMA,
	type BridgeBuild,
	type Build,
	type EnvironmentKind,
	type Surface,
} from '@swissspidy/graft-core';
import { extensionManifest } from '../src/extension/manifest.ts';
import {
	callHttpEnvironment,
	EnvironmentError,
	environmentIdForUrl,
	fetchEnvironmentJson,
	fetchVoicebox,
	MAX_ENV_CONCURRENCY,
	MAX_ENV_OUTPUT_BYTES,
	MAX_ENV_TIMEOUT_MS,
	MAX_VOICEBOX_RESPONSE_BYTES,
	normalizeEnvironmentUrl,
	pairHttpEnvironment,
	pushVoicebox,
	validateCeilingRequest,
} from '../src/host/environments.ts';
import { chromeBridgeFormat } from '../src/host/a2ui.ts';
import { fromBundle } from '../src/host/gateway.ts';
import { hasUrlCredentials } from '../src/host/offers.ts';
import { verifyInChrome } from '../src/node/chrome-sandbox.ts';
import { createNativeHostHandler } from '../src/node/native-host.ts';
import { formatHostForOrigin, MAX_VOICEBOX_POST_BODY_BYTES, startEnvironmentsServer } from '../../fixtures/environments/server.ts';

const tasklet = JSON.parse(await readFile(new URL('../surfaces/tasklet.json', import.meta.url), 'utf8')) as Surface;
const chrome = JSON.parse(await readFile(new URL('../surfaces/chrome.json', import.meta.url), 'utf8')) as Surface;

function hashSurfaceSync(surface: Record<string, unknown>): string {
	const contract: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(surface)) {
		if (k === 'hash' || k === 'hostVersion' || k === 'fingerprint' || k === 'previous' || k === 'migrations') {
			continue;
		}
		contract[k] = v;
	}
	return `sha256:${createHash('sha256').update(canonicalJson(contract), 'utf8').digest('hex')}`;
}

function makeKeypair() {
	const pair = generateKeyPairSync('ed25519');
	const spki = pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
	const publicKey = spki.toString('base64');
	const hex = createHash('sha256').update(spki).digest('hex');
	return { ...pair, publicKey, hex, fingerprint: `sha256:${hex}` };
}

interface MockEnvServerOptions {
	label?: string;
	kind?: EnvironmentKind;
	surfacePath?: '/surface.json' | '/graft/surface.json' | '/.well-known/graft-environment.json';
	basePath?: string;
	sandboxedClaim?: boolean;
	probeMode?: 'earned' | 'not-earned' | 'unmeasured' | 'missing';
	badSignature?: boolean;
	slowMs?: number;
	oversizedBytes?: number;
	maxConcurrency?: number;
	maxOutputBytes?: number;
	timeoutMs?: number;
	omitPublicKey?: boolean;
}

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString('utf8');
}

async function startMockEnvServer(opts: MockEnvServerOptions = {}) {
	let keys = makeKeypair();
	const basePath = (opts.basePath ?? '').replace(/\/+$/, '');
	const surfacePath = opts.surfacePath ?? '/surface.json';
	const label = opts.label ?? 'TestRemoteEnv';
	const kind = opts.kind ?? 'remote';
	let callHits = 0;
	let inFlight = 0;
	let peakConcurrency = 0;
	let currentSlowMs = opts.slowMs ?? 0;
	let currentOversizedBytes = opts.oversizedBytes ?? 0;

	const buildSurface = () => {
		const raw: Record<string, unknown> = {
			graft: 1,
			host: 'env-test',
			hostVersion: '1.0.0',
			slots: { 'page-bridge': { kind: 'owned', title: 'Bridge' } },
			capabilities: {
				'work.run': {
					kind: 'read',
					description: 'Run work',
					input: { type: 'object', additionalProperties: true },
					output: { type: 'object', additionalProperties: true },
					scopes: ['work:read'],
				},
			},
			scopes: { 'work:read': { title: 'Run work' } },
			model: { label, sandboxed: opts.sandboxedClaim ?? kind !== 'client-native' },
			environment: {
				kind,
				...(opts.omitPublicKey ? {} : { publicKey: keys.publicKey }),
				isolation: { network: kind === 'client-native' ? 'restricted' : 'none', filesystem: kind === 'client-native' ? 'unrestricted' : 'scoped' },
				ceilings: {
					timeoutMs: opts.timeoutMs ?? 5_000,
					maxOutputBytes: opts.maxOutputBytes ?? 16_384,
					maxConcurrency: opts.maxConcurrency ?? 4,
				},
			},
		};
		raw.hash = hashSurfaceSync(raw);
		return raw;
	};

	const handler = async (req: IncomingMessage, res: ServerResponse) => {
		const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
		const rel = basePath && pathname.startsWith(basePath) ? pathname.slice(basePath.length) || '/' : basePath ? '' : pathname;
		const sendJson = (status: number, body: unknown) => {
			res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
			res.end(JSON.stringify(body));
		};

		if (req.method === 'GET' && rel === surfacePath) {
			sendJson(200, buildSurface());
			return;
		}
		if (req.method === 'POST' && rel === '/challenge') {
			const parsed = JSON.parse(await readBody(req)) as { payload?: string; nonce?: string };
			const text = parsed.payload ?? parsed.nonce ?? '';
			const sigBuf = sign(null, Buffer.from(text, 'utf8'), keys.privateKey);
			if (opts.badSignature) {
				sigBuf[0] = sigBuf[0]! ^ 0xff;
			}
			sendJson(200, { label, publicKey: keys.publicKey, fingerprint: keys.fingerprint, signature: sigBuf.toString('base64') });
			return;
		}
		if ((req.method === 'GET' || req.method === 'POST') && rel === '/probe') {
			const mode = opts.probeMode ?? (kind === 'client-native' ? 'not-earned' : 'earned');
			if (mode === 'missing') {
				sendJson(404, { error: 'not found' });
				return;
			}
			if (mode === 'unmeasured') {
				sendJson(200, {
					schema: 'sandbox-probe/1',
					level: 'unmeasured',
					filesystem: 'unknown',
					processes: 'unknown',
					network: 'unknown',
					syscalls: 'unknown',
					measuredAt: new Date().toISOString(),
					checks: [],
				});
				return;
			}
			if (mode === 'not-earned') {
				sendJson(200, {
					schema: 'sandbox-probe/1',
					level: 'not-earned',
					filesystem: 'writable-root',
					processes: 'host-visible',
					network: 'unrestricted',
					syscalls: 'seccomp-0',
					measuredAt: new Date().toISOString(),
					checks: [{ name: 'fs-root-write', passed: false, detail: 'writable' }],
				});
				return;
			}
			sendJson(200, {
				schema: 'sandbox-probe/1',
				level: 'L1.5',
				filesystem: 'scoped-ro',
				processes: 'isolated',
				network: 'none',
				syscalls: 'seccomp-2',
				measuredAt: new Date().toISOString(),
				checks: [{ name: 'seccomp-mode', passed: true, detail: 'filter' }],
			});
			return;
		}
		if (req.method === 'POST' && rel === '/call') {
			callHits++;
			inFlight++;
			peakConcurrency = Math.max(peakConcurrency, inFlight);
			try {
				const parsed = JSON.parse(await readBody(req)) as { input?: { value?: string } };
				if (currentSlowMs > 0) {
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, currentSlowMs);
						const done = () => {
							clearTimeout(timer);
							resolve();
						};
						req.once('close', done);
						res.once('close', done);
					});
					if (res.destroyed) {
						return;
					}
				}
				if (currentOversizedBytes > 0) {
					res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'transfer-encoding': 'chunked' });
					res.write('{"ok":true,"data":"');
					const chunk = 'A'.repeat(4096);
					let written = 0;
					while (written < currentOversizedBytes && !res.destroyed) {
						res.write(chunk);
						written += chunk.length;
					}
					if (!res.destroyed) {
						res.end('"}');
					}
					return;
				}
				sendJson(200, { ok: true, echo: parsed.input?.value ?? 'ok', fingerprint: keys.fingerprint });
			} finally {
				inFlight--;
			}
			return;
		}
		sendJson(404, { error: 'not found' });
	};

	let server = createServer((req, res) => {
		void handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address() as { port: number };
	const port = address.port;
	const url = `http://127.0.0.1:${port}${basePath}`;

	const close = async () => {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	};

	const swapKeyOnSamePort = async () => {
		await close();
		keys = makeKeypair();
		server = createServer((req, res) => {
			void handler(req, res);
		});
		await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
	};

	return {
		url,
		port,
		get keys() {
			return keys;
		},
		get callHits() {
			return callHits;
		},
		get peakConcurrency() {
			return peakConcurrency;
		},
		resetCallHits() {
			callHits = 0;
		},
		setSlowMs(ms: number) {
			currentSlowMs = ms;
		},
		setOversizedBytes(bytes: number) {
			currentOversizedBytes = bytes;
		},
		swapKeyOnSamePort,
		close,
	};
}

const servers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
	vi.unstubAllGlobals();
	while (servers.length > 0) {
		await servers.pop()!.close();
	}
});

async function expectEnvError(promise: Promise<unknown>, expectedCode: string): Promise<EnvironmentError> {
	try {
		await promise;
		throw new Error(`Expected EnvironmentError(${expectedCode}), but resolved.`);
	} catch (error) {
		expect(error).toBeInstanceOf(EnvironmentError);
		expect((error as EnvironmentError).code).toBe(expectedCode);
		return error as EnvironmentError;
	}
}

describe('pairHttpEnvironment', () => {
	it('pairs an L1.5 remote environment and pins its Ed25519 fingerprint', async () => {
		const srv = await startMockEnvServer({ label: 'PinnedRemote', kind: 'remote' });
		servers.push(srv);
		const paired = await pairHttpEnvironment(srv.url);
		expect(paired.label).toBe('PinnedRemote');
		expect(paired.kind).toBe('remote');
		expect(paired.fingerprint).toBe(`sha256:${srv.keys.hex}`);
		expect(paired.publicKey).toBe(srv.keys.publicKey);
		expect(paired.boundary.level).toBe('L1.5');
		expect(paired.tierXConfirmed).toBeUndefined();
	});

	it('pairs a client-native environment with not-earned boundary and tierXConfirmed: false without throwing', async () => {
		const srv = await startMockEnvServer({ label: 'LocalNativeHost', kind: 'client-native' });
		servers.push(srv);
		const paired = await pairHttpEnvironment(srv.url);
		expect(paired.kind).toBe('client-native');
		expect(paired.boundary.level).toBe('not-earned');
		expect(paired.tierXConfirmed).toBe(false);
	});

	it('records unmeasured when /probe is missing or returns unmeasured', async () => {
		const missing = await startMockEnvServer({ label: 'MissingProbe', probeMode: 'missing' });
		const unmeasured = await startMockEnvServer({ label: 'UnprobedEnv', probeMode: 'unmeasured' });
		servers.push(missing, unmeasured);
		expect((await pairHttpEnvironment(missing.url)).boundary.level).toBe('unmeasured');
		expect((await pairHttpEnvironment(unmeasured.url)).boundary.level).toBe('unmeasured');
	});

	it('never trusts lying model.sandboxed: true over /probe not-earned', async () => {
		const srv = await startMockEnvServer({ label: 'LyingSandbox', sandboxedClaim: true, probeMode: 'not-earned' });
		servers.push(srv);
		const paired = await pairHttpEnvironment(srv.url);
		expect(paired.boundary.level).toBe('not-earned');
		expect(paired.tierXConfirmed).toBe(false);
	});

	it('returns environment-unreachable for a closed loopback port', async () => {
		const srv = await startMockEnvServer();
		const closedUrl = srv.url;
		await srv.close();
		await expectEnvError(pairHttpEnvironment(closedUrl, { timeoutMs: 1_500 }), 'environment-unreachable');
	});

	it('rejects bad challenge signature and expectedPublicKey mismatch with environment-key-mismatch', async () => {
		const badSig = await startMockEnvServer({ badSignature: true });
		const good = await startMockEnvServer();
		servers.push(badSig, good);
		await expectEnvError(pairHttpEnvironment(badSig.url), 'environment-key-mismatch');
		const otherKey = makeKeypair().publicKey;
		await expectEnvError(pairHttpEnvironment(good.url, { expectedPublicKey: otherKey }), 'environment-key-mismatch');
	});

	it('discovers fallback surface paths and supports base paths with trailing slashes', async () => {
		const graft = await startMockEnvServer({ surfacePath: '/graft/surface.json', label: 'GraftPath' });
		const wellKnown = await startMockEnvServer({ surfacePath: '/.well-known/graft-environment.json', label: 'WellKnownPath' });
		const sub = await startMockEnvServer({ basePath: '/env/pinned', label: 'SubPath' });
		servers.push(graft, wellKnown, sub);

		expect((await pairHttpEnvironment(graft.url)).label).toBe('GraftPath');
		expect((await pairHttpEnvironment(wellKnown.url)).label).toBe('WellKnownPath');
		const subPaired = await pairHttpEnvironment(`${sub.url}/`);
		expect(subPaired.label).toBe('SubPath');
		expect(subPaired.url).toBe(sub.url);
	});

	it('rejects insecure non-loopback http:// and credentialed URLs', async () => {
		await expectEnvError(pairHttpEnvironment('http://example.com'), 'environment-insecure-origin');
		await expectEnvError(pairHttpEnvironment('http://user:pass@127.0.0.1:4495'), 'environment-invalid-url');
		await expectEnvError(pairHttpEnvironment('https://token@example.com'), 'environment-invalid-url');
	});
});

describe('callHttpEnvironment', () => {
	it('detects key-swap on the same port with 0 /call hits', async () => {
		const srv = await startMockEnvServer();
		servers.push(srv);
		const paired = await pairHttpEnvironment(srv.url);
		const ok = await callHttpEnvironment(paired, { method: 'work.run', namespace: 'workbench', input: { value: 'hello' } });
		expect(ok).toMatchObject({ ok: true, echo: 'hello' });
		srv.resetCallHits();

		await srv.swapKeyOnSamePort();
		await expectEnvError(
			callHttpEnvironment(paired, { method: 'work.run', namespace: 'workbench', input: { value: 'after-swap' } }),
			'environment-key-mismatch',
		);
		expect(srv.callHits).toBe(0);
	});

	it('aborts slow responses with graft_timeout', async () => {
		const srv = await startMockEnvServer({ slowMs: 5_000 });
		servers.push(srv);
		const paired = await pairHttpEnvironment(srv.url);
		await expectEnvError(
			callHttpEnvironment(paired, { method: 'work.run', namespace: 'workbench', ceilings: { timeoutMs: 200 } }),
			'graft_timeout',
		);
	});

	it('aborts chunked oversized streams without content-length with graft_output_too_large', async () => {
		const srv = await startMockEnvServer({ oversizedBytes: 128 * 1024 });
		servers.push(srv);
		const paired = await pairHttpEnvironment(srv.url);
		await expectEnvError(
			callHttpEnvironment(paired, { method: 'work.run', namespace: 'workbench', ceilings: { maxOutputBytes: 4096 } }),
			'graft_output_too_large',
		);
	});

	it('enforces concurrency ceiling with graft_concurrency_limit before fetch', async () => {
		const srv = await startMockEnvServer({ slowMs: 250, maxConcurrency: 2 });
		servers.push(srv);
		const paired = await pairHttpEnvironment(srv.url);
		const tracker = createGuardTracker();

		const results = await Promise.allSettled(
			Array.from({ length: 5 }, () =>
				callHttpEnvironment(
					paired,
					{ method: 'work.run', namespace: 'workbench', ceilings: { maxConcurrency: 2, timeoutMs: 3_000 } },
					{ guardTracker: tracker, concurrencyKey: 'test-flood' },
				),
			),
		);
		const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
		expect(rejected.length).toBeGreaterThanOrEqual(3);
		for (const r of rejected) {
			expect(r.reason).toBeInstanceOf(EnvironmentError);
			expect((r.reason as EnvironmentError).code).toBe('graft_concurrency_limit');
		}
		expect(srv.peakConcurrency).toBeLessThanOrEqual(2);
	});
});

describe('validateCeilingRequest', () => {
	it('accepts bounded positive values and rejects > max, 0, negative, NaN, and Infinity with unbounded-executor', () => {
		expect(validateCeilingRequest({ maxWallTimeMs: 500, maxOutputBytes: 4096, maxConcurrency: 2 })).toEqual({
			timeoutMs: 500,
			maxOutputBytes: 4096,
			maxConcurrency: 2,
		});
		expect(() => validateCeilingRequest({ maxWallTimeMs: MAX_ENV_TIMEOUT_MS + 1 })).toThrow(/unbounded-executor/);
		expect(() => validateCeilingRequest({ maxOutputBytes: MAX_ENV_OUTPUT_BYTES + 1 })).toThrow(/unbounded-executor/);
		expect(() => validateCeilingRequest({ maxConcurrency: MAX_ENV_CONCURRENCY + 1 })).toThrow(/unbounded-executor/);
		expect(() => validateCeilingRequest({ maxWallTimeMs: 0 })).toThrow(/unbounded-executor/);
		expect(() => validateCeilingRequest({ timeoutMs: -1 })).toThrow(/unbounded-executor/);
		expect(() => validateCeilingRequest({ maxOutputBytes: Number.NaN })).toThrow(/unbounded-executor/);
		expect(() => validateCeilingRequest({ maxWallTimeMs: Number.POSITIVE_INFINITY })).toThrow(/unbounded-executor/);
	});
});

describe('manifest invariants for typed environments', () => {
	it('enables offscreen and graft-fence Trusted Types policy only on Chrome with browser surface', () => {
		const chromeFull = extensionManifest([tasklet, chrome], '0.1.0', { target: 'chrome' });
		expect(chromeFull.permissions as string[]).toContain('offscreen');
		expect((chromeFull.content_security_policy as { extension_pages: string }).extension_pages).toBe(
			"script-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; require-trusted-types-for 'script'; trusted-types graft-fence",
		);
		expect(chromeFull).not.toHaveProperty('externally_connectable');
		expect(chromeFull).not.toHaveProperty('web_accessible_resources');
		expect(JSON.stringify(chromeFull)).not.toContain('<all_urls>');
		expect(chromeFull.optional_permissions as string[]).toContain('nativeMessaging');

		const firefoxFull = extensionManifest([tasklet, chrome], '0.1.0', { target: 'firefox' });
		expect(firefoxFull.permissions as string[]).not.toContain('offscreen');
		expect((firefoxFull.content_security_policy as { extension_pages: string }).extension_pages).toContain("trusted-types 'none'");

		const appOnly = extensionManifest([tasklet], '0.1.0', { target: 'chrome' });
		expect(appOnly.permissions as string[]).not.toContain('offscreen');
		expect((appOnly.content_security_policy as { extension_pages: string }).extension_pages).toContain("trusted-types 'none'");
	});
});

describe('reference native messaging host handler', () => {
	it('serves a signed client-native challenge and not-earned sandbox-probe/1 report', async () => {
		const handle = createNativeHostHandler('LocalNativeHost');
		const surfaceReply = handle({ id: 1, op: 'surface' }) as { ok: boolean; value: Surface };
		expect(surfaceReply.ok).toBe(true);
		expect(surfaceReply.value.environment?.kind).toBe('client-native');
		const pub = surfaceReply.value.environment!.publicKey!;

		const challengeReply = handle({ id: 2, op: 'challenge', payload: 'test-payload' }) as {
			ok: boolean;
			value: { signature: string; fingerprint: string };
		};
		expect(challengeReply.ok).toBe(true);
		expect(await verifyChallengeSignature('test-payload', challengeReply.value.signature, pub)).toBe(true);

		const probeReply = handle({ id: 3, op: 'probe' }) as { ok: boolean; value: unknown };
		const validated = validateBoundaryReport(probeReply.value);
		expect(validated.ok).toBe(true);
		expect(validated.report?.level).toBe('not-earned');

		const pingReply = handle({ id: 4, op: 'call', method: 'ping' }) as { ok: boolean; value: { ok: boolean; pong: boolean } };
		expect(pingReply.ok).toBe(true);
		expect(pingReply.value.pong).toBe(true);
	});

	it('emits a surface that passes validateSurface() and matches native.ping output schema', async () => {
		const handle = createNativeHostHandler('LocalNativeHost');
		const surfaceReply = handle({ id: 1, op: 'surface' }) as { ok: boolean; value: Surface };
		expect(surfaceReply.ok).toBe(true);
		const surface = surfaceReply.value;

		const validation = await validateSurface(surface);
		expect(validation.ok, validation.ok ? undefined : JSON.stringify(validation.diagnostics)).toBe(true);
		expect(surface.hash).toBe(await hashSurface(surface));
		expect(Object.keys(surface.scopes)).toContain('native:read');
		expect(Object.keys(surface.scopes)).not.toContain('native:ping');
		expect(surface.capabilities['native.ping']?.scopes).toEqual(['native:read']);

		const outputSchema = surface.capabilities['native.ping']?.output as {
			properties?: Record<string, { type?: string }>;
			additionalProperties?: boolean;
		};
		expect(outputSchema.additionalProperties).toBe(false);
		expect(outputSchema.properties?.placement).toEqual({ type: 'string' });

		const pingReply = handle({ id: 2, op: 'call', method: 'native.ping' }) as { ok: boolean; value: Record<string, unknown> };
		expect(pingReply.ok).toBe(true);
		expect(pingReply.value.placement).toBe('client-native');
		for (const key of Object.keys(pingReply.value)) {
			expect(Object.hasOwn(outputSchema.properties ?? {}, key), `unexpected ping property "${key}"`).toBe(true);
		}
	});
});

describe('fetchEnvironmentJson transport hardening', () => {
	it('classifies mid-body stream errors under a long timeout as environment-unreachable, not graft_timeout', async () => {
		let abortedByClient = false;
		const fetchFn: typeof fetch = async (_input, init) => {
			init?.signal?.addEventListener('abort', () => {
				abortedByClient = true;
			});
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('{"ok":'));
					queueMicrotask(() => controller.error(new TypeError('terminated: connection reset')));
				},
			});
			return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
		};

		const err = await expectEnvError(
			fetchEnvironmentJson('http://127.0.0.1:4495/call', { timeoutMs: 30_000, maxBytes: 4096, fetchFn }),
			'environment-unreachable',
		);
		expect(err.errorName).toBe('NetworkError');
		expect(abortedByClient).toBe(true);
	});

	it('rejects synthetic opaqueredirect responses with environment-unreachable and cancels the body', async () => {
		let cancelled = false;
		const fetchFn: typeof fetch = async () =>
			({
				type: 'opaqueredirect',
				redirected: false,
				status: 0,
				ok: false,
				body: {
					cancel: async () => {
						cancelled = true;
					},
				},
			}) as unknown as Response;

		const err = await expectEnvError(
			fetchEnvironmentJson('http://127.0.0.1:4495/surface.json', { timeoutMs: 5_000, maxBytes: 4096, fetchFn }),
			'environment-unreachable',
		);
		expect(err.errorName).toBe('NetworkError');
		expect(cancelled).toBe(true);
	});
});

describe('raw endpoint URL credential rejection', () => {
	it('rejects raw empty-@ credential URLs that new URL() would strip while allowing @ in paths', async () => {
		const origin = 'http://127.0.0.1:4495';
		expect(new URL('http://@127.0.0.1:4495/env/pinned', origin).href).toBe('http://127.0.0.1:4495/env/pinned');
		expect(hasUrlCredentials('http://@127.0.0.1:4495/env/pinned', origin)).toBe(true);
		expect(hasUrlCredentials('//@127.0.0.1:4495/env/pinned', origin)).toBe(true);
		expect(hasUrlCredentials('https://:@example.com/env', 'https://example.com')).toBe(true);
		expect(hasUrlCredentials('/env/pinned', origin)).toBe(false);
		expect(hasUrlCredentials('http://127.0.0.1:4495/env/@pinned', origin)).toBe(false);

		expect(() => normalizeEnvironmentUrl('http://@127.0.0.1:4495/env/pinned')).toThrow(/environment-invalid-url/);
		await expectEnvError(pairHttpEnvironment('http://@127.0.0.1:4495/env/pinned'), 'environment-invalid-url');
	});
});

describe('CodeRabbit PR #130 remediation regressions', () => {
	it('rejects keyless HTTP environments in pairHttpEnvironment and callHttpEnvironment', async () => {
		const srv = await startMockEnvServer({ omitPublicKey: true });
		servers.push(srv);
		await expectEnvError(pairHttpEnvironment(srv.url), 'environment-key-mismatch');
		await expectEnvError(
			callHttpEnvironment(
				{
					id: 'env-keyless',
					url: srv.url,
					origin: srv.url,
					surfaceHash: 'sha256:abc',
					ceilings: { timeoutMs: 2_000, maxOutputBytes: 4096, maxConcurrency: 2 },
				},
				{ method: 'work.run', namespace: 'workbench' },
			),
			'environment-key-mismatch',
		);
		expect(srv.callHits).toBe(0);
	});

	it('enforces a single wall-time deadline across /challenge, /call 404, and /graft/call', async () => {
		const keys = makeKeypair();
		let graftCallHits = 0;
		const server = createServer((req, res) => {
			void (async () => {
				const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
				if (req.method === 'POST' && pathname === '/challenge') {
					const parsed = JSON.parse(await readBody(req)) as { payload?: string };
					await new Promise((r) => setTimeout(r, 35));
					const sig = sign(null, Buffer.from(parsed.payload ?? '', 'utf8'), keys.privateKey).toString('base64');
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ publicKey: keys.publicKey, fingerprint: keys.fingerprint, signature: sig }));
					return;
				}
				if (req.method === 'POST' && pathname === '/call') {
					await new Promise((r) => setTimeout(r, 55));
					res.writeHead(404, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ error: 'not found' }));
					return;
				}
				if (req.method === 'POST' && pathname === '/graft/call') {
					graftCallHits += 1;
					await new Promise((r) => setTimeout(r, 55));
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ ok: true }));
					return;
				}
				res.writeHead(404).end();
			})();
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as { port: number };
		const url = `http://127.0.0.1:${port}`;
		servers.push({
			close: () =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		});

		await expectEnvError(
			callHttpEnvironment(
				{
					id: 'env-deadline',
					url,
					origin: url,
					surfaceHash: 'sha256:deadline',
					publicKey: keys.publicKey,
					ceilings: { timeoutMs: 80, maxOutputBytes: 4096, maxConcurrency: 2 },
				},
				{ method: 'work.run', namespace: 'workbench' },
			),
			'graft_timeout',
		);
		expect(graftCallHits).toBe(0);
	});

	it('does not dispatch /call when signal aborts or beforeDispatch returns false after /challenge', async () => {
		const srv = await startMockEnvServer();
		servers.push(srv);
		const paired = await pairHttpEnvironment(srv.url);

		const controller = new AbortController();
		const callPromise = callHttpEnvironment(
			paired,
			{ method: 'work.run', namespace: 'workbench' },
			{
				signal: controller.signal,
				beforeDispatch: () => {
					controller.abort(new DOMException('revoked', 'NotAllowedError'));
					return true;
				},
			},
		);
		await expect(callPromise).rejects.toSatisfy(
			(err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError' && err.message.includes('graft_not_allowed'),
		);
		expect(srv.callHits).toBe(0);

		const deniedPromise = callHttpEnvironment(
			paired,
			{ method: 'work.run', namespace: 'workbench' },
			{ beforeDispatch: async () => false },
		);
		await expect(deniedPromise).rejects.toSatisfy(
			(err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError' && err.message.includes('graft_not_allowed'),
		);
		expect(srv.callHits).toBe(0);
	});

	it('clears cached fence probe on failed forced refresh and counts offscreen startup against timeoutMs', async () => {
		vi.resetModules();
		let createDelayMs = 0;
		let probeShouldSucceed = true;
		let probeCalls = 0;
		let lastSentTimeoutMs = -1;

		const offscreen = {
			createDocument: vi.fn(async () => {
				if (createDelayMs > 0) {
					await new Promise((r) => setTimeout(r, createDelayMs));
				}
			}),
		};
		vi.stubGlobal('Worker', undefined);
		vi.stubGlobal('chrome', { offscreen });
		vi.stubGlobal('browser', {
			offscreen,
			runtime: {
				getURL: (p: string) => `chrome-extension://test/${p}`,
				sendMessage: vi.fn(async (msg: { op?: string; timeoutMs?: number }) => {
					lastSentTimeoutMs = msg.timeoutMs ?? -1;
					if (msg.op === 'probe') {
						probeCalls += 1;
						if (!probeShouldSucceed) {
							throw new Error('offscreen unavailable');
						}
						return {
							ok: true,
							value: {
								schema: 'sandbox-probe/1',
								level: 'L1.5',
								filesystem: 'none',
								processes: 'isolated',
								network: 'none',
								syscalls: 'browser-sandbox',
								measuredAt: new Date().toISOString(),
								checks: [{ name: 'fetch-locked', passed: true, detail: 'undefined' }],
							},
						};
					}
					return { ok: true, value: { ran: true } };
				}),
			},
		});

		const extEnv = await import('../src/extension/environments.ts');

		// 1. Initial probe caches L1.5.
		expect((await extEnv.probeFenceEnvironment()).level).toBe('L1.5');
		expect(probeCalls).toBe(1);

		// 2. Failed forced refresh returns unmeasured AND clears cache (no L1.5 bounce).
		probeShouldSucceed = false;
		expect((await extEnv.probeFenceEnvironment(true)).level).toBe('unmeasured');
		expect(probeCalls).toBe(2);
		expect((await extEnv.probeFenceEnvironment(false)).level).toBe('unmeasured');
		expect(probeCalls).toBe(3);

		// 3. Offscreen startup delay exceeding timeoutMs rejects with graft_timeout before dispatch.
		createDelayMs = 60;
		lastSentTimeoutMs = -1;
		const { EnvironmentError: FreshEnvError } = await import('../src/host/environments.ts');
		const timeoutErr = await extEnv.runFenceOperation({ op: 'call', method: 'echo' }, { timeoutMs: 10 }).catch((e: unknown) => e);
		expect(timeoutErr).toBeInstanceOf(FreshEnvError);
		expect((timeoutErr as EnvironmentError).code).toBe('graft_timeout');
		expect(lastSentTimeoutMs).toBe(-1);

		// Wait for in-flight createDocument to clear its singleton promise.
		await new Promise((r) => setTimeout(r, 70));

		// 4. Offscreen startup delay within timeoutMs subtracts elapsed time from dispatched timeoutMs.
		createDelayMs = 30;
		const res = await extEnv.runFenceOperation({ op: 'call', method: 'echo' }, { timeoutMs: 120 });
		expect(res).toEqual({ ran: true });
		expect(lastSentTimeoutMs).toBeGreaterThan(0);
		expect(lastSentTimeoutMs).toBeLessThanOrEqual(100);
	});

	it('handles Demo 4 /env/slow with delayMs: 0, IPv6 host bracketing, and Voicebox wire-size cap', async () => {
		expect(formatHostForOrigin('::1')).toBe('[::1]');
		expect(formatHostForOrigin('[::1]')).toBe('[::1]');
		expect(formatHostForOrigin('127.0.0.1')).toBe('127.0.0.1');
		expect(MAX_VOICEBOX_POST_BODY_BYTES).toBeGreaterThanOrEqual(25 * 1024 * 1024);

		const srv = await startEnvironmentsServer({ port: 0, host: '127.0.0.1' });
		servers.push(srv);
		const res = await fetch(`${srv.url}/env/slow/call`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ input: { delayMs: 0, value: 'instant' } }),
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as { ok?: boolean; echo?: string };
		expect(json.ok).toBe(true);
		expect(json.echo).toBe('instant');
	});

	it('persists envSessions across restart, releases via env-close, and prevents probe/confirm resurrection after unpair', async () => {
		const realFetch = globalThis.fetch.bind(globalThis);
		const localData: Record<string, unknown> = {};
		const sessionData: Record<string, unknown> = {};
		const extId = 'test-env-bg';
		const extOrigin = `chrome-extension://${extId}`;
		const optionsSender = { id: extId, url: `${extOrigin}/options.html` } as chrome.runtime.MessageSender;

		let releaseProbe: (() => void) | undefined;
		let probeStarted: (() => void) | undefined;
		const probeStartedPromise = new Promise<void>((r) => {
			probeStarted = r;
		});
		const keys = makeKeypair();
		const surfaceObj: Record<string, unknown> = {
			graft: 1,
			host: 'env-bg-test',
			hostVersion: '1.0.0',
			slots: { 'page-bridge': { kind: 'owned', title: 'Bridge' } },
			capabilities: {},
			scopes: {},
			model: { label: 'BgRaceEnv', sandboxed: true },
			environment: {
				kind: 'remote',
				publicKey: keys.publicKey,
				isolation: { network: 'none', filesystem: 'scoped' },
				ceilings: { timeoutMs: 5_000, maxOutputBytes: 4096, maxConcurrency: 2 },
			},
		};
		surfaceObj.hash = hashSurfaceSync(surfaceObj);

		const server = createServer((req, res) => {
			void (async () => {
				const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
				if (req.method === 'GET' && pathname === '/surface.json') {
					res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(surfaceObj));
					return;
				}
				if (req.method === 'POST' && pathname === '/challenge') {
					const parsed = JSON.parse(await readBody(req)) as { payload?: string };
					const sig = sign(null, Buffer.from(parsed.payload ?? '', 'utf8'), keys.privateKey).toString('base64');
					res.writeHead(200, { 'content-type': 'application/json' }).end(
						JSON.stringify({ publicKey: keys.publicKey, fingerprint: keys.fingerprint, signature: sig }),
					);
					return;
				}
				if (req.method === 'GET' && pathname === '/probe') {
					if (releaseProbe) {
						probeStarted?.();
						await new Promise<void>((r) => {
							const prev = releaseProbe;
							releaseProbe = () => {
								prev?.();
								r();
							};
						});
					}
					res.writeHead(200, { 'content-type': 'application/json' }).end(
						JSON.stringify({
							schema: 'sandbox-probe/1',
							level: 'L1.5',
							filesystem: 'scoped-ro',
							processes: 'isolated',
							network: 'none',
							syscalls: 'seccomp-2',
							measuredAt: new Date().toISOString(),
							checks: [{ name: 'ok', passed: true, detail: 'ok' }],
						}),
					);
					return;
				}
				res.writeHead(404).end();
			})();
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as { port: number };
		const envUrl = `http://127.0.0.1:${port}`;
		servers.push({
			close: () =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		});

		const bootBg = async () => {
			vi.resetModules();
			vi.stubGlobal('browser', {
				runtime: {
					id: extId,
					getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
					sendMessage: vi.fn(async () => undefined),
					onInstalled: { addListener: vi.fn() },
					onMessage: { addListener: vi.fn() },
				},
				storage: {
					local: {
						get: vi.fn(async (key: string) => (key in localData ? { [key]: structuredClone(localData[key]) } : {})),
						set: vi.fn(async (items: Record<string, unknown>) => {
							for (const [k, v] of Object.entries(items)) {
								localData[k] = structuredClone(v);
							}
						}),
					},
					session: {
						get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
						set: vi.fn(async (items: Record<string, unknown>) => {
							for (const [k, v] of Object.entries(items)) {
								sessionData[k] = structuredClone(v);
							}
						}),
					},
				},
				alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
				tabs: { query: vi.fn(async () => []), sendMessage: vi.fn(async () => undefined) },
				permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
				scripting: { getRegisteredContentScripts: vi.fn(async () => []), registerContentScripts: vi.fn(async () => {}), unregisterContentScripts: vi.fn(async () => {}) },
			});
			vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
				const u = String(input);
				if (u === `${extOrigin}/graft/surfaces.json`) {
					return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
				}
				if (u === `${extOrigin}/graft/customizations.json`) {
					return new Response(JSON.stringify([]), { status: 200 });
				}
				return realFetch(input, init);
			});
			delete (globalThis as { graft?: unknown }).graft;
			await import('../src/extension/background.ts');
			return (globalThis as unknown as { graft: { handle: (m: unknown, s: chrome.runtime.MessageSender) => Promise<{ ok: boolean; value?: unknown; code?: string }> } }).graft;
		};

		const bg = await bootBg();
		const pairedReply = await bg.handle({ type: 'pair-environment', url: envUrl }, optionsSender);
		expect(pairedReply.ok).toBe(true);
		const envId = (pairedReply.value as { id: string }).id;

		// Pause the next /probe, unpair while it is in flight, then resume probe.
		releaseProbe = () => {};
		const probePromise = bg.handle({ type: 'probe-environment', id: envId }, optionsSender);
		await probeStartedPromise;
		const unpairReply = await bg.handle({ type: 'unpair-environment', id: envId }, optionsSender);
		expect(unpairReply.ok).toBe(true);
		releaseProbe();
		const probeReply = await probePromise;
		expect(probeReply.ok).toBe(false);
		expect(probeReply.code).toBe('environment-not-found');
		expect((localData.environments as Record<string, unknown>)[envId]).toBeUndefined();

		// confirm-environment-tierx on missing/unpaired record does not resurrect it.
		const confirmReply = await bg.handle({ type: 'confirm-environment-tierx', id: envId }, optionsSender);
		expect(confirmReply.ok).toBe(false);
		expect(confirmReply.code).toBe('environment-not-found');

		// env-close is origin-checked and clears persisted envSessions across SW restart.
		const sid = 'sess-test-123';
		sessionData.envSessions = {
			[sid]: {
				sessionId: sid,
				id: 'fence',
				kind: 'fence',
				label: 'Fence',
				origin: 'https://good.example',
				incognito: false,
				namespace: 'workbench',
				ceilings: { timeoutMs: 5000, maxOutputBytes: 4096, maxConcurrency: 2 },
				boundary: { schema: 'sandbox-probe/1', level: 'L1.5', filesystem: 'none', processes: 'isolated', network: 'none', syscalls: 'browser-sandbox', checks: [] },
			},
		};
		const bg2 = await bootBg();
		// Cross-origin env-close must NOT delete the session.
		await bg2.handle(
			{ type: 'env-close', sessionId: sid },
			{ id: extId, frameId: 0, url: 'https://evil.example/', tab: { id: 1, url: 'https://evil.example/', incognito: false } } as chrome.runtime.MessageSender,
		);
		expect((sessionData.envSessions as Record<string, unknown>)[sid]).toBeDefined();

		// Same-origin env-close deletes the session.
		await bg2.handle(
			{ type: 'env-close', sessionId: sid },
			{ id: extId, frameId: 0, url: 'https://good.example/', tab: { id: 2, url: 'https://good.example/', incognito: false } } as chrome.runtime.MessageSender,
		);
		expect((sessionData.envSessions as Record<string, unknown>)[sid]).toBeUndefined();
	});

	it('skips session writes in clearAllEnvSessions when empty and clears pre-hydration sessions on managed safeMode', async () => {
		const extId = 'test-env-managed-clear';
		const extOrigin = `chrome-extension://${extId}`;
		const localData: Record<string, unknown> = {};
		const sessionData: Record<string, unknown> = {};
		const managedData: Record<string, unknown> = { safeMode: false, disableSiteOffers: false };
		const listeners: Array<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void> = [];
		const managedGet = vi.fn(async () => ({ ...managedData }));
		const sessionSet = vi.fn(async (items: Record<string, unknown>) => {
			for (const [k, v] of Object.entries(items)) {
				sessionData[k] = structuredClone(v);
			}
		});
		const boot = async () => {
			listeners.length = 0;
			vi.resetModules();
			vi.stubGlobal('browser', {
				runtime: {
					id: extId,
					getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
					sendMessage: vi.fn(async () => undefined),
					onInstalled: { addListener: vi.fn() },
					onMessage: { addListener: vi.fn() },
				},
				storage: {
					local: {
						get: vi.fn(async (key: string) => (key in localData ? { [key]: structuredClone(localData[key]) } : {})),
						set: vi.fn(async (items: Record<string, unknown>) => {
							for (const [k, v] of Object.entries(items)) {
								localData[k] = structuredClone(v);
							}
						}),
					},
					session: {
						get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
						set: sessionSet,
					},
					managed: { get: managedGet },
					onChanged: {
						addListener: (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void) => {
							listeners.push(fn);
						},
					},
				},
				alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
				tabs: { query: vi.fn(async () => []), sendMessage: vi.fn(async () => undefined) },
				permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
			});
			vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
				const u = String(input);
				if (u === `${extOrigin}/graft/surfaces.json`) {
					return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
				}
				return new Response(JSON.stringify([]), { status: 200 });
			});
			delete (globalThis as { graft?: unknown }).graft;
			await import('../src/extension/background.ts');
		};
		const flush = async () => {
			for (let i = 0; i < 12; i += 1) {
				await Promise.resolve();
			}
		};

		await boot();
		await flush();
		managedGet.mockClear();
		sessionSet.mockClear();

		// No-op safeMode: false -> false must neither fetch managed policy nor write session storage.
		for (const fn of listeners) {
			fn({ safeMode: { oldValue: false, newValue: false } }, 'managed');
		}
		await flush();
		expect(managedGet).not.toHaveBeenCalled();
		expect(sessionSet).not.toHaveBeenCalled();

		// Enabling safeMode when envSessions is absent or already empty must not write session storage.
		managedData.safeMode = true;
		for (const fn of listeners) {
			fn({ safeMode: { oldValue: false, newValue: true } }, 'managed');
		}
		await flush();
		expect(sessionSet).not.toHaveBeenCalled();

		sessionData.envSessions = {};
		for (const fn of listeners) {
			fn({ disableSiteOffers: { oldValue: false, newValue: true } }, 'managed');
		}
		await flush();
		expect(sessionSet).not.toHaveBeenCalled();

		// Pre-hydration restart with persisted envSessions must clear them when managed safeMode flips true.
		const sid = 'sess-pre-hydration';
		sessionData.envSessions = {
			[sid]: {
				sessionId: sid,
				id: 'fence',
				kind: 'fence',
				label: 'Fence',
				origin: 'https://good.example',
				incognito: false,
				namespace: 'workbench',
				ceilings: { timeoutMs: 5000, maxOutputBytes: 4096, maxConcurrency: 2 },
				boundary: { schema: 'sandbox-probe/1', level: 'L1.5', filesystem: 'none', processes: 'isolated', network: 'none', syscalls: 'browser-sandbox', checks: [] },
			},
		};
		await boot();
		sessionSet.mockClear();
		for (const fn of listeners) {
			fn({ safeMode: { oldValue: false, newValue: true } }, 'managed');
		}
		await flush();
		expect(sessionSet).toHaveBeenCalledTimes(1);
		expect(sessionData.envSessions).toEqual({});
	});

	async function makeApprovedBridgeInstalled(origin: string, specId: string, namespace: string) {
		const specSource = `---
graft: 1
id: ${specId}
host: chrome
mount:
  slot: page-bridge
  title: Test bridge (${namespace})
  namespace: ${namespace}
permissions:
  - tabs:read
  - ai:read
---

# Test bridge (${namespace})

Minimal verified page bridge for environment regression tests.

## Acceptance criteria

- Ping returns tab count {#ping}
- Classify requires user activation {#classify}
`;
		const parsed = validateSpec(specSource, { surface: chrome });
		if (!parsed.spec) {
			throw new Error(parsed.diagnostics.map((d) => d.message).join('; '));
		}
		const spec = parsed.spec;
		const specHash = await hashSpec(specSource);
		const rawBuild: BridgeBuild = {
			graft: 1,
			spec: { id: spec.manifest.id, hash: specHash },
			surface: { host: chrome.host, hostVersion: chrome.hostVersion, hash: chrome.hash! },
			mount: { slot: 'page-bridge', title: `Test bridge (${namespace})`, namespace },
			ui: {
				protocol: BRIDGE_PROTOCOL,
				catalogId: BRIDGE_CATALOG_ID,
				methods: {
					ping: {
						description: 'Count same-origin tabs without method guards.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: {
							type: 'object',
							properties: { count: { type: 'integer' } },
							required: ['count'],
							additionalProperties: false,
						},
						calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
						return: { count: { $count: { $call: 'tabs.tabs' } } },
					},
					classify: {
						description: 'User-activated classify.',
						input: {
							type: 'object',
							properties: { text: { type: 'string', minLength: 1 } },
							required: ['text'],
							additionalProperties: false,
						},
						output: {
							type: 'object',
							properties: { label: { type: 'string' } },
							required: ['label'],
							additionalProperties: false,
						},
						guards: { userActivation: true },
						calls: [
							{
								as: 'ai',
								call: 'ai.classify',
								input: { text: { $input: 'text' }, instruction: 'Classify.', labels: ['action', 'note'] },
							},
						],
						return: { label: { $call: 'ai.label' } },
					},
				},
			},
			events: {},
			data: {},
			checks: [
				{
					criterion: 'ping',
					fixtures: { tabs: [{ title: 'App', url: `${origin}/`, active: true }] },
					steps: [{ invoke: 'ping', input: {} }],
					expect: [{ returnedMatches: { count: 1 } }],
				},
				{
					criterion: 'classify',
					fixtures: { ai_classify: [{ contains: 'hi', label: 'note', reason: 'test' }] },
					steps: [{ invoke: 'classify', input: { text: 'hi' }, userActivation: false }],
					expect: [{ invokeRefused: 'classify', code: 'graft_user_activation_required' }],
				},
			],
			refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'test', strategy: 'handwritten' },
		};
		rawBuild.refs = extractRefs(rawBuild as Build, chrome, chromeBridgeFormat);
		const [verification] = await verifyInChrome([{ build: rawBuild as Build, spec, surface: chrome }]);
		expect(verification?.passed).toBe(true);
		const bundle = await createBundle(specSource, spec, [{ build: rawBuild as Build, verification: verification! }]);
		const bundleResult = await fromBundle(bundle, chrome, `site:${origin}`);
		expect(bundleResult.problems).toEqual([]);
		if (!bundleResult.installed) {
			throw new Error(bundleResult.problems.join('; '));
		}
		const id = `site:${origin}#${specId}`;
		return {
			id,
			record: {
				...bundleResult.installed,
				id,
				from: `site:${origin}`,
				origin,
				grant: ['tabs:read', 'ai:read'],
				approvedAt: new Date().toISOString(),
				grantScope: 'persistent' as const,
			},
		};
	}

	it('aborts and blocks HTTP env-call while bridge revocation waits on syncDynamicContentScripts', async () => {
		const extId = 'test-env-revoke-race';
		const extOrigin = `chrome-extension://${extId}`;
		const siteOrigin = 'https://app.example';
		const namespace = 'envRace';
		const envUrl = 'https://env-race.example';
		const keys = makeKeypair();
		const bridge = await makeApprovedBridgeInstalled(siteOrigin, 'env-race-bridge', namespace);
		const sid = 'sess-revoke-race';
		const localData: Record<string, unknown> = {
			customizations: { [bridge.id]: bridge.record },
		};
		const sessionData: Record<string, unknown> = {
			envSessions: {
				[sid]: {
					sessionId: sid,
					id: 'ep:envRace',
					kind: 'remote',
					label: 'Race Remote',
					origin: siteOrigin,
					incognito: false,
					namespace,
					ceilings: { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 2 },
					boundary: {
						schema: 'sandbox-probe/1',
						level: 'L1.5',
						filesystem: 'scoped-ro',
						processes: 'isolated',
						network: 'none',
						syscalls: 'seccomp-2',
						checks: [],
					},
					endpointEnv: {
						id: 'ep:envRace',
						url: envUrl,
						origin: envUrl,
						surfaceHash: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
						publicKey: keys.publicKey,
						ceilings: { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 2 },
					},
				},
			},
		};

		let challengeStarted!: () => void;
		const challengeStartedPromise = new Promise<void>((r) => {
			challengeStarted = r;
		});
		let releaseChallenge!: () => void;
		const releaseChallengePromise = new Promise<void>((r) => {
			releaseChallenge = r;
		});
		let challengeSignal: AbortSignal | undefined;
		let callDispatches = 0;

		let syncStarted!: () => void;
		const syncStartedPromise = new Promise<void>((r) => {
			syncStarted = r;
		});
		let releaseSync!: () => void;
		const releaseSyncPromise = new Promise<void>((r) => {
			releaseSync = r;
		});
		let pauseNextSync = false;

		vi.resetModules();
		vi.stubGlobal('browser', {
			runtime: {
				id: extId,
				getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
				sendMessage: vi.fn(async () => undefined),
				onInstalled: { addListener: vi.fn() },
				onMessage: { addListener: vi.fn() },
			},
			storage: {
				local: {
					get: vi.fn(async (key: string) => (key in localData ? { [key]: structuredClone(localData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							localData[k] = structuredClone(v);
						}
					}),
				},
				session: {
					get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							sessionData[k] = structuredClone(v);
						}
					}),
				},
			},
			alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
			tabs: { query: vi.fn(async () => []), sendMessage: vi.fn(async () => undefined) },
			permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
			scripting: {
				getRegisteredContentScripts: vi.fn(async () => {
					if (pauseNextSync) {
						pauseNextSync = false;
						syncStarted();
						await releaseSyncPromise;
					}
					return [];
				}),
				registerContentScripts: vi.fn(async () => {}),
				unregisterContentScripts: vi.fn(async () => {}),
			},
		});
		vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
			const u = String(input);
			if (u === `${extOrigin}/graft/surfaces.json`) {
				return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
			}
			if (u === `${extOrigin}/graft/customizations.json`) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			if (u === `${envUrl}/challenge`) {
				challengeSignal = init?.signal ?? undefined;
				const parsed = JSON.parse(String(init?.body ?? '{}')) as { payload?: string };
				const sig = sign(null, Buffer.from(parsed.payload ?? '', 'utf8'), keys.privateKey).toString('base64');
				challengeStarted();
				await releaseChallengePromise;
				return new Response(JSON.stringify({ publicKey: keys.publicKey, fingerprint: keys.fingerprint, signature: sig }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			if (u === `${envUrl}/call` || u === `${envUrl}/graft/call`) {
				callDispatches += 1;
				return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response('', { status: 404 });
		});
		delete (globalThis as { graft?: unknown }).graft;
		await import('../src/extension/background.ts');
		const bg = (
			globalThis as unknown as {
				graft: {
					handle: (
						m: unknown,
						s: chrome.runtime.MessageSender,
					) => Promise<{ ok: boolean; value?: unknown; code?: string; error?: string; errorName?: string }>;
				};
			}
		).graft;

		const optionsSender = { id: extId, url: `${extOrigin}/options.html` } as chrome.runtime.MessageSender;
		const pageSender = {
			id: extId,
			frameId: 0,
			url: `${siteOrigin}/`,
			tab: { id: 10, url: `${siteOrigin}/`, incognito: false },
		} as chrome.runtime.MessageSender;

		// Start env-call and pause after resolveApprovedBridges holds an approved snapshot (mid-/challenge).
		const envCallPromise = bg.handle(
			{ type: 'env-call', sessionId: sid, envId: 'ep:envRace', namespace, method: 'ping', input: {} },
			pageSender,
		);
		await challengeStartedPromise;

		// Revoke the bridge while pausing syncDynamicContentScripts().
		pauseNextSync = true;
		const revokePromise = bg.handle({ type: 'revoke', id: bridge.id }, optionsSender);
		await syncStartedPromise;

		// Even while syncDynamicContentScripts() is still pending, grant is null and session is already aborted/removed.
		expect(((localData.customizations as Record<string, { grant: unknown }>)[bridge.id])?.grant).toBeNull();
		expect((sessionData.envSessions as Record<string, unknown>)[sid]).toBeUndefined();
		expect(challengeSignal?.aborted).toBe(true);

		// Resume /challenge during the syncDynamicContentScripts() wait: /call must NEVER be dispatched.
		releaseChallenge();
		const callReply = await envCallPromise;
		expect(callReply.ok).toBe(false);
		expect(callDispatches).toBe(0);
		expect(
			callReply.code === 'graft_not_allowed' ||
				callReply.errorName === 'NotAllowedError' ||
				Boolean(callReply.error?.includes('graft_not_allowed')),
		).toBe(true);

		// A new env-call fired during the same syncDynamicContentScripts() wait is also rejected without dispatching /call.
		const lateReply = await bg.handle(
			{ type: 'env-call', sessionId: sid, envId: 'ep:envRace', namespace, method: 'ping', input: {} },
			pageSender,
		);
		expect(lateReply.ok).toBe(false);
		expect(callDispatches).toBe(0);

		releaseSync();
		expect((await revokePromise).ok).toBe(true);
	});

	it('propagates AbortSignal through bridgeCall and retains env:browser concurrency slot until settlement', async () => {
		const extId = 'test-env-browser-slot';
		const extOrigin = `chrome-extension://${extId}`;
		const siteOrigin = 'https://app.example';
		const namespace = 'envBrowser';
		const bridge = await makeApprovedBridgeInstalled(siteOrigin, 'env-browser-slot', namespace);
		const sid = 'sess-browser-slot';
		const localData: Record<string, unknown> = {
			customizations: { [bridge.id]: bridge.record },
		};
		const sessionData: Record<string, unknown> = {
			envSessions: {
				[sid]: {
					sessionId: sid,
					id: 'browser',
					kind: 'browser',
					label: 'Browser',
					origin: siteOrigin,
					incognito: false,
					namespace,
					ceilings: { timeoutMs: 80, maxOutputBytes: 4_096, maxConcurrency: 1 },
					boundary: {
						schema: 'sandbox-probe/1',
						level: 'L2',
						filesystem: 'none',
						processes: 'isolated',
						network: 'none',
						syscalls: 'browser-sandbox',
						checks: [],
					},
				},
			},
		};

		let aiFetchStarted!: () => void;
		const aiFetchStartedPromise = new Promise<void>((r) => {
			aiFetchStarted = r;
		});
		let rejectAiFetch!: (err: Error) => void;
		let capturedAiSignal: AbortSignal | undefined;

		vi.resetModules();
		vi.stubGlobal('browser', {
			runtime: {
				id: extId,
				getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
				sendMessage: vi.fn(async () => undefined),
				onInstalled: { addListener: vi.fn() },
				onMessage: { addListener: vi.fn() },
			},
			storage: {
				local: {
					get: vi.fn(async (key: string) => (key in localData ? { [key]: structuredClone(localData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							localData[k] = structuredClone(v);
						}
					}),
				},
				session: {
					get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							sessionData[k] = structuredClone(v);
						}
					}),
				},
			},
			alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
			tabs: {
				query: vi.fn(async () => [{ id: 10, url: `${siteOrigin}/`, active: true, title: 'App', pinned: false, windowId: 1, incognito: false }]),
				sendMessage: vi.fn(async () => undefined),
			},
			tabGroups: { query: vi.fn(async () => []) },
			permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
			scripting: {
				getRegisteredContentScripts: vi.fn(async () => []),
				registerContentScripts: vi.fn(async () => {}),
				unregisterContentScripts: vi.fn(async () => {}),
			},
		});
		vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
			const u = String(input);
			if (u === `${extOrigin}/graft/surfaces.json`) {
				return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
			}
			if (u === `${extOrigin}/graft/customizations.json`) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			if (u.startsWith('http://127.0.0.1:4499/')) {
				capturedAiSignal = init?.signal ?? undefined;
				aiFetchStarted();
				return new Promise<Response>((_, reject) => {
					rejectAiFetch = reject;
				});
			}
			return new Response('', { status: 404 });
		});
		delete (globalThis as { graft?: unknown }).graft;
		await import('../src/extension/background.ts');
		const bg = (
			globalThis as unknown as {
				graft: {
					handle: (
						m: unknown,
						s: chrome.runtime.MessageSender,
					) => Promise<{ ok: boolean; value?: unknown; code?: string; error?: string; errorName?: string }>;
				};
			}
		).graft;

		const optionsSender = { id: extId, url: `${extOrigin}/options.html` } as chrome.runtime.MessageSender;
		const pageSender = {
			id: extId,
			frameId: 0,
			url: `${siteOrigin}/`,
			tab: { id: 10, url: `${siteOrigin}/`, incognito: false },
		} as chrome.runtime.MessageSender;

		const savedAi = await bg.handle(
			{
				type: 'save-authoring-config',
				config: { provider: 'openai', model: 'mock-gpt', apiKey: 'sk-test-slot', baseUrl: 'http://127.0.0.1:4499' },
			},
			optionsSender,
		);
		expect(savedAi.ok).toBe(true);

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on('unhandledRejection', onUnhandled);
		try {
			// Call 1 hangs past timeoutMs (40ms) and ignores abort until we manually reject the underlying fetch.
			const call1Promise = bg.handle(
				{
					type: 'env-call',
					sessionId: sid,
					envId: 'browser',
					namespace,
					method: 'classify',
					input: { text: 'hello' },
					userActivated: true,
				},
				pageSender,
			);
			await aiFetchStartedPromise;
			const call1Reply = await call1Promise;
			expect(call1Reply.ok).toBe(false);
			expect(call1Reply.code).toBe('graft_timeout');
			expect(capturedAiSignal?.aborted).toBe(true);

			// While Call 1's underlying bridgeCall promise is still unsettled, env:browser slot remains held.
			// Use `ping` (tabs.list, no capability-level concurrency limit or cooldown) to prove the env:browser slot blocks it.
			const call2Reply = await bg.handle(
				{ type: 'env-call', sessionId: sid, envId: 'browser', namespace, method: 'ping', input: {} },
				pageSender,
			);
			expect(call2Reply.ok).toBe(false);
			expect(call2Reply.code).toBe('graft_concurrency_limit');

			// Settle the underlying promise (with a rejection to ensure no unhandled rejection) and verify slot release.
			rejectAiFetch(new Error('late downstream failure'));
			await new Promise((r) => setTimeout(r, 15));

			const call3Reply = await bg.handle(
				{ type: 'env-call', sessionId: sid, envId: 'browser', namespace, method: 'ping', input: {} },
				pageSender,
			);
			expect(call3Reply).toEqual({ ok: true, value: { count: 1 } });
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});
	it('bounds beforeDispatch by remaining deadline and AbortSignal without leaking slots or unhandled rejections', async () => {
		const srv = await startMockEnvServer();
		servers.push(srv);
		const paired = await pairHttpEnvironment(srv.url);
		const tracker = createGuardTracker();
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on('unhandledRejection', onUnhandled);
		try {
			// 1. Timeout while beforeDispatch is pending releases concurrency slot promptly and never dispatches /call.
			let resolveLateTimeout!: (v: boolean) => void;
			const t0 = Date.now();
			const timeoutPromise = callHttpEnvironment(
				paired,
				{ method: 'work.run', namespace: 'workbench', ceilings: { timeoutMs: 50, maxConcurrency: 1 } },
				{
					guardTracker: tracker,
					concurrencyKey: 'test-bd-timeout',
					beforeDispatch: () =>
						new Promise<boolean>((resolve) => {
							resolveLateTimeout = resolve;
						}),
				},
			);
			const timeoutErr = await timeoutPromise.catch((e: unknown) => e);
			expect(Date.now() - t0).toBeLessThan(1_000);
			expect(timeoutErr).toBeInstanceOf(EnvironmentError);
			expect((timeoutErr as EnvironmentError).code).toBe('graft_timeout');
			expect(srv.callHits).toBe(0);

			// Slot is immediately reusable even before the old beforeDispatch settles.
			const followUp = await callHttpEnvironment(
				paired,
				{ method: 'work.run', namespace: 'workbench', ceilings: { timeoutMs: 2_000, maxConcurrency: 1 } },
				{ guardTracker: tracker, concurrencyKey: 'test-bd-timeout' },
			);
			expect(followUp).toBeDefined();
			expect(srv.callHits).toBe(1);

			// Late resolution must not trigger an extra /call.
			resolveLateTimeout(true);
			await new Promise((r) => setTimeout(r, 15));
			expect(srv.callHits).toBe(1);

			// 2. Abort while beforeDispatch is pending rejects immediately, releases slot, and suppresses late rejection.
			let rejectLateAbort!: (err: Error) => void;
			let enteredBeforeDispatch!: () => void;
			const beforeDispatchEntered = new Promise<void>((resolve) => {
				enteredBeforeDispatch = resolve;
			});
			const controller = new AbortController();
			const abortPromise = callHttpEnvironment(
				paired,
				{ method: 'work.run', namespace: 'workbench', ceilings: { timeoutMs: 5_000, maxConcurrency: 1 } },
				{
					guardTracker: tracker,
					concurrencyKey: 'test-bd-abort',
					signal: controller.signal,
					beforeDispatch: () =>
						new Promise<boolean>((_, reject) => {
							rejectLateAbort = reject;
							enteredBeforeDispatch();
						}),
				},
			);
			await Promise.race([
				beforeDispatchEntered,
				abortPromise.then(
					() => {
						throw new Error('callHttpEnvironment resolved before beforeDispatch was entered');
					},
					(err) => {
						throw err;
					},
				),
			]);
			controller.abort(new DOMException('revoked', 'NotAllowedError'));
			const abortErr = await abortPromise.catch((e: unknown) => e);
			expect(abortErr).toBeInstanceOf(DOMException);
			expect((abortErr as DOMException).name).toBe('NotAllowedError');
			expect((abortErr as DOMException).message).toContain('graft_not_allowed');
			expect(srv.callHits).toBe(1);

			rejectLateAbort(new Error('late beforeDispatch failure'));
			await new Promise((r) => setTimeout(r, 15));
			expect(unhandled).toEqual([]);

			// Slot is immediately reusable after abort.
			await expect(
				callHttpEnvironment(
					paired,
					{ method: 'work.run', namespace: 'workbench', ceilings: { timeoutMs: 2_000, maxConcurrency: 1 } },
					{ guardTracker: tracker, concurrencyKey: 'test-bd-abort' },
				),
			).resolves.toBeDefined();

			// 3. When remaining budget is already exhausted after /challenge, beforeDispatch is skipped.
			let beforeDispatchCalled = false;
			const keys = makeKeypair();
			const slowChallengeEnv = {
				id: 'env-slow-chal',
				url: 'https://slow-chal.example',
				origin: 'https://slow-chal.example',
				surfaceHash: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
				publicKey: keys.publicKey,
				ceilings: { timeoutMs: 25, maxOutputBytes: 4_096, maxConcurrency: 1 },
			};
			const exhaustedErr = await callHttpEnvironment(
				slowChallengeEnv,
				{ method: 'work.run', namespace: 'workbench' },
				{
					guardTracker: tracker,
					concurrencyKey: 'test-bd-exhausted',
					fetchFn: async (input, init) => {
						const u = String(input);
						if (u.endsWith('/challenge')) {
							const parsed = JSON.parse(String(init?.body ?? '{}')) as { payload?: string };
							const sig = sign(null, Buffer.from(parsed.payload ?? '', 'utf8'), keys.privateKey).toString('base64');
							await new Promise((r) => setTimeout(r, 40));
							return new Response(JSON.stringify({ publicKey: keys.publicKey, fingerprint: keys.fingerprint, signature: sig }), {
								status: 200,
								headers: { 'content-type': 'application/json' },
							});
						}
						return new Response('', { status: 404 });
					},
					beforeDispatch: () => {
						beforeDispatchCalled = true;
						return true;
					},
				},
			).catch((e: unknown) => e);
			expect(exhaustedErr).toBeInstanceOf(EnvironmentError);
			expect((exhaustedErr as EnvironmentError).code).toBe('graft_timeout');
			expect(beforeDispatchCalled).toBe(false);
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});

	it('allows 4 MiB newline-heavy Voicebox bundles up to 25 MiB raw while rejecting >25 MiB raw and >4 MiB decoded', async () => {
		expect(MAX_VOICEBOX_RESPONSE_BYTES).toBe(25 * 1024 * 1024);
		expect(MAX_VOICEBOX_RESPONSE_BYTES).toBe(MAX_VOICEBOX_POST_BODY_BYTES);

		const fourMiBNewlines = '\n'.repeat(4 * 1024 * 1024);
		const sha = createHash('sha256').update(fourMiBNewlines, 'utf8').digest('hex');
		const bundle = {
			schema: VOICEBOX_SCHEMA,
			files: [{ path: 'notes.txt', bytes: 4 * 1024 * 1024, sha256: sha, content: fourMiBNewlines }],
		};
		const serialized = JSON.stringify(bundle);
		expect(Buffer.byteLength(serialized, 'utf8')).toBeGreaterThan(6 * 1024 * 1024);

		const fetched = await fetchVoicebox('https://vb.example', {
			fetchFn: async () => new Response(serialized, { status: 200, headers: { 'content-type': 'application/json' } }),
		});
		expect(fetched.files[0]?.bytes).toBe(4 * 1024 * 1024);
		expect(fetched.files[0]?.content.length).toBe(4 * 1024 * 1024);

		// Raw response > 25 MiB is rejected with graft_output_too_large.
		const overWire = new Uint8Array(MAX_VOICEBOX_RESPONSE_BYTES + 1);
		overWire.fill(0x20);
		const wireErr = await fetchVoicebox('https://vb.example', {
			fetchFn: async () => new Response(overWire, { status: 200, headers: { 'content-type': 'application/json' } }),
		}).catch((e: unknown) => e);
		expect(wireErr).toBeInstanceOf(EnvironmentError);
		expect((wireErr as EnvironmentError).code).toBe('graft_output_too_large');

		// Decoded content > 4 MiB is still rejected by validateVoiceboxBundle.
		const overDecoded = 'a'.repeat(4 * 1024 * 1024 + 1);
		const overBundle = {
			schema: VOICEBOX_SCHEMA,
			files: [
				{
					path: 'big.txt',
					bytes: overDecoded.length,
					sha256: createHash('sha256').update(overDecoded, 'utf8').digest('hex'),
					content: overDecoded,
				},
			],
		};
		const decodedErr = await fetchVoicebox('https://vb.example', {
			fetchFn: async () => new Response(JSON.stringify(overBundle), { status: 200, headers: { 'content-type': 'application/json' } }),
		}).catch((e: unknown) => e);
		expect(decodedErr).toBeInstanceOf(EnvironmentError);
	});

	it('validates Voicebox push receipt shape and rejects malformed receipts with EnvironmentError', async () => {
		const content = 'hello';
		const validBundle = {
			schema: VOICEBOX_SCHEMA,
			files: [
				{
					path: 'a.txt',
					bytes: 5,
					sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
					content,
				},
			],
		};

		const okReceipt = await pushVoicebox('https://vb.example', validBundle, {
			fetchFn: async () =>
				new Response(JSON.stringify({ ok: true, receivedFiles: 1, totalBytes: 5, extra: 'ignored' }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
		});
		expect(okReceipt).toEqual({ ok: true, receivedFiles: 1, totalBytes: 5 });

		const invalidPayloads: Array<{ body: unknown; expectedDetail?: string }> = [
			{ body: null },
			{ body: [] },
			{ body: {} },
			{ body: { ok: false, error: 'not stored' }, expectedDetail: 'not stored' },
			{ body: { ok: 'true', receivedFiles: 1, totalBytes: 5 } },
			{ body: { ok: true, receivedFiles: -1, totalBytes: 5 } },
			{ body: { ok: true, receivedFiles: 1.5, totalBytes: 5 } },
			{ body: { ok: true, receivedFiles: '1', totalBytes: 5 } },
			{ body: { ok: true, receivedFiles: 1 } },
			{ body: { ok: true, receivedFiles: 1, totalBytes: -2 } },
			{ body: { ok: true, receivedFiles: 1, totalBytes: Number.MAX_SAFE_INTEGER + 1 } },
		];
		for (const { body, expectedDetail } of invalidPayloads) {
			const err = await pushVoicebox('https://vb.example', validBundle, {
				fetchFn: async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }),
			}).catch((e: unknown) => e);
			expect(err).toBeInstanceOf(EnvironmentError);
			expect((err as EnvironmentError).code).toBe('environment-invalid-response');
			expect((err as EnvironmentError).errorName).toBe('DataError');
			if (expectedDetail) {
				expect((err as EnvironmentError).message).toContain(expectedDetail);
			}
		}
	});

	it('shares concurrency counter between get() and request({ endpoint }) when addressing the same paired environment', async () => {
		const extId = 'test-env-shared-conc';
		const extOrigin = `chrome-extension://${extId}`;
		const siteOrigin = 'https://app.example';
		const envUrl = `${siteOrigin}/env`;
		const envId = environmentIdForUrl(envUrl);
		const unpairedUrl = `${siteOrigin}/other-env`;
		const namespace = 'sharedConc';
		const keys = makeKeypair();
		const bridge = await makeApprovedBridgeInstalled(siteOrigin, 'shared-conc-bridge', namespace);
		const boundary = {
			schema: 'sandbox-probe/1',
			level: 'L1.5',
			filesystem: 'scoped-ro',
			processes: 'isolated',
			network: 'none',
			syscalls: 'seccomp-2',
			checks: [],
		};
		const ceilings = { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 1 };
		const surfaceHash = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

		const localData: Record<string, unknown> = {
			customizations: { [bridge.id]: bridge.record },
			environments: {
				[envId]: {
					id: envId,
					url: envUrl,
					origin: siteOrigin,
					label: 'Paired Env',
					kind: 'remote',
					publicKey: keys.publicKey,
					fingerprint: keys.fingerprint,
					surfaceHash,
					ceilings,
					boundary,
					pairedAt: '2026-01-01T00:00:00.000Z',
					updatedAt: '2026-01-01T00:00:00.000Z',
				},
			},
		};
		const sessionData: Record<string, unknown> = {
			envSessions: {
				'sess-paired': {
					sessionId: 'sess-paired',
					id: envId,
					kind: 'remote',
					label: 'Paired Env',
					origin: siteOrigin,
					incognito: false,
					namespace,
					ceilings,
					boundary,
				},
				'sess-endpoint': {
					sessionId: 'sess-endpoint',
					id: envId,
					kind: 'remote',
					label: 'Paired Env (Endpoint)',
					origin: siteOrigin,
					incognito: false,
					namespace,
					ceilings,
					boundary,
					endpointEnv: {
						id: envId,
						url: `${envUrl}/`,
						origin: siteOrigin,
						surfaceHash,
						publicKey: keys.publicKey,
						ceilings,
					},
				},
				'sess-unpaired': {
					sessionId: 'sess-unpaired',
					id: environmentIdForUrl(unpairedUrl),
					kind: 'remote',
					label: 'Unpaired Env',
					origin: siteOrigin,
					incognito: false,
					namespace,
					ceilings,
					boundary,
					endpointEnv: {
						id: environmentIdForUrl(unpairedUrl),
						url: unpairedUrl,
						origin: siteOrigin,
						surfaceHash,
						publicKey: keys.publicKey,
						ceilings,
					},
				},
			},
		};

		let callStarted!: () => void;
		const callStartedPromise = new Promise<void>((r) => {
			callStarted = r;
		});
		let releaseCall!: () => void;
		const releaseCallPromise = new Promise<void>((r) => {
			releaseCall = r;
		});
		let envCallCount = 0;

		vi.resetModules();
		vi.stubGlobal('browser', {
			runtime: {
				id: extId,
				getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
				sendMessage: vi.fn(async () => undefined),
				onInstalled: { addListener: vi.fn() },
				onMessage: { addListener: vi.fn() },
			},
			storage: {
				local: {
					get: vi.fn(async (key: string) => (key in localData ? { [key]: structuredClone(localData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							localData[k] = structuredClone(v);
						}
					}),
				},
				session: {
					get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							sessionData[k] = structuredClone(v);
						}
					}),
				},
			},
			alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
			tabs: { query: vi.fn(async () => []), sendMessage: vi.fn(async () => undefined) },
			permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
			scripting: {
				getRegisteredContentScripts: vi.fn(async () => []),
				registerContentScripts: vi.fn(async () => {}),
				unregisterContentScripts: vi.fn(async () => {}),
			},
		});
		vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
			const u = String(input);
			if (u === `${extOrigin}/graft/surfaces.json`) {
				return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
			}
			if (u === `${extOrigin}/graft/customizations.json`) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			if (u.endsWith('/challenge')) {
				const parsed = JSON.parse(String(init?.body ?? '{}')) as { payload?: string };
				const sig = sign(null, Buffer.from(parsed.payload ?? '', 'utf8'), keys.privateKey).toString('base64');
				return new Response(JSON.stringify({ publicKey: keys.publicKey, fingerprint: keys.fingerprint, signature: sig }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			if (u === `${envUrl}/call`) {
				envCallCount += 1;
				if (envCallCount === 1) {
					callStarted();
					await releaseCallPromise;
				}
				return new Response(JSON.stringify({ ok: true, count: envCallCount }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			if (u === `${unpairedUrl}/call`) {
				return new Response(JSON.stringify({ ok: true, unpaired: true }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			return new Response('', { status: 404 });
		});
		delete (globalThis as { graft?: unknown }).graft;
		await import('../src/extension/background.ts');
		const bg = (
			globalThis as unknown as {
				graft: {
					handle: (
						m: unknown,
						s: chrome.runtime.MessageSender,
					) => Promise<{ ok: boolean; value?: unknown; code?: string; error?: string }>;
				};
			}
		).graft;

		const pageSender = {
			id: extId,
			frameId: 0,
			url: `${siteOrigin}/`,
			tab: { id: 10, url: `${siteOrigin}/`, incognito: false },
		} as chrome.runtime.MessageSender;

		// Hold the single concurrency slot via the paired session.
		const firstCall = bg.handle(
			{ type: 'env-call', sessionId: 'sess-paired', envId, namespace, method: 'ping', input: {} },
			pageSender,
		);
		await callStartedPromise;

		// Concurrent call via the endpoint session (with trailing slash) targeting the same paired environment is blocked.
		const secondCall = await bg.handle(
			{ type: 'env-call', sessionId: 'sess-endpoint', envId, namespace, method: 'ping', input: {} },
			pageSender,
		);
		expect(secondCall.ok).toBe(false);
		expect(secondCall.code).toBe('graft_concurrency_limit');

		// An unpaired endpoint still gets its own env-ep:* concurrency key and succeeds.
		const unpairedCall = await bg.handle(
			{
				type: 'env-call',
				sessionId: 'sess-unpaired',
				envId: environmentIdForUrl(unpairedUrl),
				namespace,
				method: 'ping',
				input: {},
			},
			pageSender,
		);
		expect(unpairedCall.ok).toBe(true);

		releaseCall();
		expect((await firstCall).ok).toBe(true);
	});

	it('rejects invalidated envGet and envRequest acquisitions before inserting or persisting sessions', async () => {
		const extId = 'test-env-acq-race';
		const extOrigin = `chrome-extension://${extId}`;
		const siteOrigin = 'https://app.example';
		const envUrl = 'https://remote-a.example';
		const envId = environmentIdForUrl(envUrl);
		const namespace = 'acqRace';
		const keys = makeKeypair();
		const bridge = await makeApprovedBridgeInstalled(siteOrigin, 'acq-race-bridge', namespace);
		const boundary = {
			schema: 'sandbox-probe/1',
			level: 'L1.5',
			filesystem: 'scoped-ro',
			processes: 'isolated',
			network: 'none',
			syscalls: 'seccomp-2',
			checks: [],
		};
		const localData: Record<string, unknown> = {
			customizations: { [bridge.id]: bridge.record },
			environments: {
				[envId]: {
					id: envId,
					url: envUrl,
					origin: envUrl,
					label: 'Remote A',
					kind: 'remote',
					publicKey: keys.publicKey,
					fingerprint: keys.fingerprint,
					surfaceHash: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
					ceilings: { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 2 },
					boundary,
					pairedAt: '2026-01-01T00:00:00.000Z',
					updatedAt: '2026-01-01T00:00:00.000Z',
				},
			},
		};
		const sessionData: Record<string, unknown> = {};

		const pendingEnvReads: Array<() => void> = [];
		let onEnvReadPaused: (() => void) | undefined;
		let pauseEnvReads = 0;

		vi.resetModules();
		vi.stubGlobal('browser', {
			runtime: {
				id: extId,
				getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
				sendMessage: vi.fn(async () => undefined),
				onInstalled: { addListener: vi.fn() },
				onMessage: { addListener: vi.fn() },
			},
			storage: {
				local: {
					get: vi.fn(async (key: string) => {
						const snapshot = key in localData ? { [key]: structuredClone(localData[key]) } : {};
						if (key === 'environments' && pauseEnvReads > 0) {
							pauseEnvReads -= 1;
							await new Promise<void>((resolve) => {
								pendingEnvReads.push(resolve);
								onEnvReadPaused?.();
							});
						}
						return snapshot;
					}),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							localData[k] = structuredClone(v);
						}
					}),
				},
				session: {
					get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							sessionData[k] = structuredClone(v);
						}
					}),
				},
			},
			alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
			tabs: { query: vi.fn(async () => []), sendMessage: vi.fn(async () => undefined) },
			permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
			scripting: {
				getRegisteredContentScripts: vi.fn(async () => []),
				registerContentScripts: vi.fn(async () => {}),
				unregisterContentScripts: vi.fn(async () => {}),
			},
		});
		vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
			const u = String(input);
			if (u === `${extOrigin}/graft/surfaces.json`) {
				return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
			}
			if (u === `${extOrigin}/graft/customizations.json`) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			return new Response('', { status: 404 });
		});
		delete (globalThis as { graft?: unknown }).graft;
		await import('../src/extension/background.ts');
		const bg = (
			globalThis as unknown as {
				graft: {
					handle: (
						m: unknown,
						s: chrome.runtime.MessageSender,
					) => Promise<{ ok: boolean; value?: { sessionId?: string }; code?: string; error?: string }>;
				};
			}
		).graft;

		const optionsSender = { id: extId, url: `${extOrigin}/options.html` } as chrome.runtime.MessageSender;
		const pageSender = {
			id: extId,
			frameId: 0,
			url: `${siteOrigin}/`,
			tab: { id: 10, url: `${siteOrigin}/`, incognito: false },
		} as chrome.runtime.MessageSender;

		const waitForPaused = (count: number) =>
			new Promise<void>((resolve) => {
				const check = () => {
					if (pendingEnvReads.length >= count) {
						onEnvReadPaused = undefined;
						resolve();
					}
				};
				onEnvReadPaused = check;
				check();
			});

		// 1. Safe Mode clears sessions while both env-get and env-request are awaiting environment listing.
		pauseEnvReads = 2;
		const pausedTwo = waitForPaused(2);
		const getDuringSafe = bg.handle({ type: 'env-get', envId: 'browser', namespace }, pageSender);
		const reqDuringSafe = bg.handle({ type: 'env-request', options: { placements: ['browser'] }, userActivated: true }, pageSender);
		await pausedTwo;

		expect((await bg.handle({ type: 'safe-mode', on: true }, optionsSender)).ok).toBe(true);
		while (pendingEnvReads.length > 0) {
			pendingEnvReads.shift()!();
		}
		const getRes = await getDuringSafe;
		const reqRes = await reqDuringSafe;
		expect(getRes.ok).toBe(false);
		expect(getRes.code).toBe('graft_not_allowed');
		expect(reqRes.ok).toBe(false);
		expect(reqRes.code).toBe('graft_not_allowed');
		expect(Object.keys((sessionData.envSessions as Record<string, unknown> | undefined) ?? {})).toEqual([]);

		// 2. Scoped unpair-environment rejects the matching env-get while allowing an unrelated browser env-get.
		expect((await bg.handle({ type: 'safe-mode', on: false }, optionsSender)).ok).toBe(true);
		pauseEnvReads = 2;
		const pausedScoped = waitForPaused(2);
		const getRemote = bg.handle({ type: 'env-get', envId, namespace }, pageSender);
		const getBrowser = bg.handle({ type: 'env-get', envId: 'browser', namespace }, pageSender);
		await pausedScoped;

		expect((await bg.handle({ type: 'unpair-environment', id: envId }, optionsSender)).ok).toBe(true);
		while (pendingEnvReads.length > 0) {
			pendingEnvReads.shift()!();
		}
		const remoteRes = await getRemote;
		const browserRes = await getBrowser;
		expect(remoteRes.ok).toBe(false);
		expect(remoteRes.code).toBe('graft_not_allowed');
		expect(browserRes.ok).toBe(true);
		const persistedIds = Object.keys((sessionData.envSessions as Record<string, unknown> | undefined) ?? {});
		expect(persistedIds).toEqual([browserRes.value?.sessionId]);
	});

	it('content.ts keeps unrelated pending env acquisitions alive on scoped revocation and sends env-close on discard', async () => {
		vi.resetModules();
		const windowListeners = new Map<string, Array<(e: unknown) => void>>();
		let runtimeOnMessageListener: ((msg: unknown) => void) | undefined;
		const sentMessages: unknown[] = [];
		const pendingReplies = new Map<string, Array<(reply: unknown) => void>>();

		const mockWindow = {
			location: { origin: 'https://notes.example', href: 'https://notes.example/' },
			addEventListener: (type: string, fn: (e: unknown) => void) => {
				const list = windowListeners.get(type) ?? [];
				list.push(fn);
				windowListeners.set(type, list);
			},
			postMessage: vi.fn(),
		} as unknown as Window & typeof globalThis;
		(mockWindow as unknown as { top: unknown }).top = mockWindow;

		vi.stubGlobal('window', mockWindow);
		vi.stubGlobal('location', mockWindow.location);
		vi.stubGlobal('document', { documentElement: null, addEventListener: vi.fn() });
		vi.stubGlobal(
			'MutationObserver',
			class {
				observe() {}
			},
		);
		vi.stubGlobal('navigator', { userActivation: { isActive: true } });
		vi.stubGlobal('browser', {
			runtime: {
				sendMessage: vi.fn((msg: { type?: string }) => {
					sentMessages.push(msg);
					if (msg.type === 'env-get' || msg.type === 'env-request') {
						return new Promise((resolve) => {
							const list = pendingReplies.get(msg.type!) ?? [];
							list.push(resolve);
							pendingReplies.set(msg.type!, list);
						});
					}
					return Promise.resolve({ ok: true, value: null });
				}),
				onMessage: {
					addListener: (fn: (msg: unknown) => void) => {
						runtimeOnMessageListener = fn;
					},
				},
			},
		});

		const makeMockPort = () => {
			const posted: unknown[] = [];
			let closed = false;
			const port = {
				onmessage: null as ((ev: { data: unknown }) => void) | null,
				start: vi.fn(),
				postMessage: vi.fn((m: unknown) => {
					posted.push(m);
				}),
				close: vi.fn(() => {
					closed = true;
				}),
			};
			return { port, posted, isClosed: () => closed };
		};
		const makeMeta = (id: string, namespace: string, sessionId: string) => ({
			sessionId,
			id,
			kind: 'browser',
			placement: 'browser',
			label: id,
			boundary: { level: 'L2', schema: 'sandbox-probe/1', status: 'L2' },
			ceilings: { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 2 },
			namespace,
		});
		const flush = async () => {
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		};

		delete (globalThis as { __graftContentActive?: unknown }).__graftContentActive;
		await import('../src/extension/content.ts');
		const onWindowMessage = windowListeners.get('message')![0]!;

		// 1. Scoped envId revocation does not reject an unrelated pending browser acquisition.
		const browserPort = makeMockPort();
		onWindowMessage({
			origin: 'https://notes.example',
			source: mockWindow,
			data: { __graftEnv: 'get', envId: 'browser', namespace: 'app' },
			ports: [browserPort.port],
		});
		runtimeOnMessageListener?.({ type: 'graft-env-revoked', envId: 'remote-1' });
		pendingReplies.get('env-get')!.shift()!({ ok: true, value: makeMeta('browser', 'app', 's-browser') });
		await flush();
		expect((browserPort.posted[0] as { __graftEnv?: string })?.__graftEnv).toBe('connected');
		expect(browserPort.isClosed()).toBe(false);
		expect(sentMessages.some((m) => (m as { type?: string }).type === 'env-close')).toBe(false);

		// 2. Matching scoped envId revocation rejects pending acquisition and sends env-close.
		const remotePort = makeMockPort();
		onWindowMessage({
			origin: 'https://notes.example',
			source: mockWindow,
			data: { __graftEnv: 'get', envId: 'remote-1', namespace: 'app' },
			ports: [remotePort.port],
		});
		runtimeOnMessageListener?.({ type: 'graft-env-revoked', envId: 'remote-1' });
		pendingReplies.get('env-get')!.shift()!({ ok: true, value: makeMeta('remote-1', 'app', 's-remote-1') });
		await flush();
		expect(remotePort.posted).toEqual([
			{ __graftEnv: 'error', name: 'NotAllowedError', code: 'graft_not_allowed', message: 'This environment handle has been revoked.' },
		]);
		expect(remotePort.isClosed()).toBe(true);
		expect(sentMessages).toContainEqual({ type: 'env-close', sessionId: 's-remote-1' });

		// 3. Combined filter with non-matching namespace does not reject pending acquisition.
		const combinedPort = makeMockPort();
		onWindowMessage({
			origin: 'https://notes.example',
			source: mockWindow,
			data: { __graftEnv: 'get', envId: 'remote-1', namespace: 'app' },
			ports: [combinedPort.port],
		});
		runtimeOnMessageListener?.({ type: 'graft-env-revoked', envId: 'remote-1', namespace: 'other' });
		pendingReplies.get('env-get')!.shift()!({ ok: true, value: makeMeta('remote-1', 'app', 's-combined') });
		await flush();
		expect((combinedPort.posted[0] as { __graftEnv?: string })?.__graftEnv).toBe('connected');

		// 4. Scoped graft-bridge-revoked rejects matching namespace and preserves unrelated namespace.
		const nsKeepPort = makeMockPort();
		const nsDropPort = makeMockPort();
		onWindowMessage({
			origin: 'https://notes.example',
			source: mockWindow,
			data: { __graftEnv: 'get', envId: 'browser', namespace: 'keepNs' },
			ports: [nsKeepPort.port],
		});
		onWindowMessage({
			origin: 'https://notes.example',
			source: mockWindow,
			data: { __graftEnv: 'get', envId: 'browser', namespace: 'dropNs' },
			ports: [nsDropPort.port],
		});
		runtimeOnMessageListener?.({ type: 'graft-bridge-revoked', namespace: 'dropNs' });
		pendingReplies.get('env-get')!.shift()!({ ok: true, value: makeMeta('browser', 'keepNs', 's-keep') });
		pendingReplies.get('env-get')!.shift()!({ ok: true, value: makeMeta('browser', 'dropNs', 's-drop') });
		await flush();
		expect((nsKeepPort.posted[0] as { __graftEnv?: string })?.__graftEnv).toBe('connected');
		expect((nsDropPort.posted[0] as { __graftEnv?: string })?.__graftEnv).toBe('error');
		expect(sentMessages).toContainEqual({ type: 'env-close', sessionId: 's-drop' });

		// 5. Global (unfiltered) revocation rejects pending env-request and sends env-close.
		const reqPort = makeMockPort();
		onWindowMessage({
			origin: 'https://notes.example',
			source: mockWindow,
			data: { __graftEnv: 'request', options: { placements: ['browser'] } },
			ports: [reqPort.port],
		});
		runtimeOnMessageListener?.({ type: 'graft-env-revoked' });
		pendingReplies.get('env-request')!.shift()!({ ok: true, value: makeMeta('browser', 'app', 's-req-global') });
		await flush();
		expect((reqPort.posted[0] as { __graftEnv?: string })?.__graftEnv).toBe('error');
		expect(reqPort.isClosed()).toBe(true);
		expect(sentMessages).toContainEqual({ type: 'env-close', sessionId: 's-req-global' });
	});

	it('F1: safe-mode and managed storage.onChanged clear and abort env sessions synchronously before storage.local.set settles', async () => {
		const extId = 'test-env-f1-safe';
		const extOrigin = `chrome-extension://${extId}`;
		const siteOrigin = 'https://app.example';
		const namespace = 'f1Safe';
		const envUrl = 'https://env-f1.example';
		const keys = makeKeypair();
		const bridge = await makeApprovedBridgeInstalled(siteOrigin, 'f1-safe-bridge', namespace);
		const sid = 'sess-f1';
		const localData: Record<string, unknown> = {
			customizations: { [bridge.id]: bridge.record },
		};
		const makeSessionEntry = (sessionId: string) => ({
			sessionId,
			id: 'ep:f1',
			kind: 'remote',
			label: 'F1 Remote',
			origin: siteOrigin,
			incognito: false,
			namespace,
			ceilings: { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 2 },
			boundary: {
				schema: 'sandbox-probe/1',
				level: 'L1.5',
				filesystem: 'scoped-ro',
				processes: 'isolated',
				network: 'none',
				syscalls: 'seccomp-2',
				checks: [],
			},
			endpointEnv: {
				id: 'ep:f1',
				url: envUrl,
				origin: envUrl,
				surfaceHash: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
				publicKey: keys.publicKey,
				ceilings: { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 2 },
			},
		});
		const sessionData: Record<string, unknown> = {
			envSessions: { [sid]: makeSessionEntry(sid) },
		};

		let storageChangedListener: ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void) | undefined;
		let pauseSafeSet = false;
		let safeSetStarted!: () => void;
		let releaseSafeSet!: () => void;
		const resetSafeSetGate = () => {
			safeSetStartedPromise = new Promise<void>((r) => {
				safeSetStarted = r;
			});
			releaseSafeSetPromise = new Promise<void>((r) => {
				releaseSafeSet = r;
			});
		};
		let safeSetStartedPromise = Promise.resolve();
		let releaseSafeSetPromise = Promise.resolve();
		resetSafeSetGate();

		let challengeStarted!: () => void;
		let releaseChallenge!: () => void;
		let challengeStartedPromise = Promise.resolve();
		let releaseChallengePromise = Promise.resolve();
		const resetChallengeGate = () => {
			challengeStartedPromise = new Promise<void>((r) => {
				challengeStarted = r;
			});
			releaseChallengePromise = new Promise<void>((r) => {
				releaseChallenge = r;
			});
		};
		resetChallengeGate();

		let challengeSignal: AbortSignal | undefined;
		let callDispatches = 0;

		vi.resetModules();
		vi.stubGlobal('browser', {
			runtime: {
				id: extId,
				getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
				sendMessage: vi.fn(async () => undefined),
				onInstalled: { addListener: vi.fn() },
				onMessage: { addListener: vi.fn() },
			},
			storage: {
				onChanged: {
					addListener: (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void) => {
						storageChangedListener = fn;
					},
				},
				local: {
					get: vi.fn(async (key: string) => (key in localData ? { [key]: structuredClone(localData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						if (pauseSafeSet && items.safeMode === true) {
							pauseSafeSet = false;
							safeSetStarted();
							await releaseSafeSetPromise;
						}
						for (const [k, v] of Object.entries(items)) {
							localData[k] = structuredClone(v);
						}
					}),
				},
				session: {
					get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							sessionData[k] = structuredClone(v);
						}
					}),
				},
			},
			alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
			tabs: { query: vi.fn(async () => []), sendMessage: vi.fn(async () => undefined) },
			permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
			scripting: {
				getRegisteredContentScripts: vi.fn(async () => []),
				registerContentScripts: vi.fn(async () => {}),
				unregisterContentScripts: vi.fn(async () => {}),
			},
		});
		vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
			const u = String(input);
			if (u === `${extOrigin}/graft/surfaces.json`) {
				return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
			}
			if (u === `${extOrigin}/graft/customizations.json`) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			if (u === `${envUrl}/challenge`) {
				challengeSignal = init?.signal ?? undefined;
				const parsed = JSON.parse(String(init?.body ?? '{}')) as { payload?: string };
				const sig = sign(null, Buffer.from(parsed.payload ?? '', 'utf8'), keys.privateKey).toString('base64');
				challengeStarted();
				await releaseChallengePromise;
				return new Response(JSON.stringify({ publicKey: keys.publicKey, fingerprint: keys.fingerprint, signature: sig }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			if (u === `${envUrl}/call` || u === `${envUrl}/graft/call`) {
				callDispatches += 1;
				return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response('', { status: 404 });
		});
		delete (globalThis as { graft?: unknown }).graft;
		await import('../src/extension/background.ts');
		const bg = (
			globalThis as unknown as {
				graft: {
					handle: (
						m: unknown,
						s: chrome.runtime.MessageSender,
					) => Promise<{ ok: boolean; value?: unknown; code?: string; error?: string }>;
				};
			}
		).graft;
		const optionsSender = { id: extId, url: `${extOrigin}/options.html` } as chrome.runtime.MessageSender;
		const pageSender = {
			id: extId,
			frameId: 0,
			url: `${siteOrigin}/`,
			tab: { id: 10, url: `${siteOrigin}/`, incognito: false },
		} as chrome.runtime.MessageSender;

		// 1. Trigger safe-mode while storage.local.set({ safeMode: true }) is paused mid-write:
		// in-flight /challenge signal must already be aborted before set() completes, and /call never dispatches.
		pauseSafeSet = true;
		const callPromise = bg.handle({ type: 'env-call', sessionId: sid, method: 'ping', input: {} }, pageSender);
		await challengeStartedPromise;
		const safePromise = bg.handle({ type: 'safe-mode', on: true }, optionsSender);
		await safeSetStartedPromise;
		expect(challengeSignal?.aborted).toBe(true);
		releaseSafeSet();
		releaseChallenge();
		expect((await safePromise).ok).toBe(true);
		const callRes = await callPromise;
		expect(callRes.ok).toBe(false);
		expect(callRes.code).toBe('graft_not_allowed');
		expect(callDispatches).toBe(0);

		// 2. Managed storage.onChanged with safeMode: true aborts synchronously before any microtask.
		expect((await bg.handle({ type: 'safe-mode', on: false }, optionsSender)).ok).toBe(true);
		const sid2 = 'sess-f1-managed';
		sessionData.envSessions = { [sid2]: makeSessionEntry(sid2) };
		// Re-hydrate env sessions via a fresh module import with sid2 persisted.
		resetChallengeGate();
		challengeSignal = undefined;
		vi.resetModules();
		delete (globalThis as { graft?: unknown }).graft;
		await import('../src/extension/background.ts');
		const bg2 = (globalThis as unknown as { graft: typeof bg }).graft;
		const call2Promise = bg2.handle({ type: 'env-call', sessionId: sid2, method: 'ping', input: {} }, pageSender);
		await challengeStartedPromise;
		expect((challengeSignal as AbortSignal | undefined)?.aborted).toBe(false);
		storageChangedListener!({ safeMode: { oldValue: false, newValue: true } }, 'managed');
		expect((challengeSignal as AbortSignal | undefined)?.aborted).toBe(true);
		releaseChallenge();
		const call2Res = await call2Promise;
		expect(call2Res.ok).toBe(false);
		expect(call2Res.code).toBe('graft_not_allowed');
		expect(callDispatches).toBe(0);
	});

	it('F2: env-call on fence terminates Worker immediately and rejects on Safe Mode', async () => {
		const extId = 'test-env-f2-fence';
		const extOrigin = `chrome-extension://${extId}`;
		const siteOrigin = 'https://app.example';
		const namespace = 'f2Fence';
		const bridge = await makeApprovedBridgeInstalled(siteOrigin, 'f2-fence-bridge', namespace);
		const sid = 'sess-f2-fence';
		const localData: Record<string, unknown> = {
			customizations: { [bridge.id]: bridge.record },
		};
		const sessionData: Record<string, unknown> = {
			envSessions: {
				[sid]: {
					sessionId: sid,
					id: 'fence',
					kind: 'fence',
					label: 'Fence',
					origin: siteOrigin,
					incognito: false,
					namespace,
					ceilings: { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 2 },
					boundary: {
						schema: 'sandbox-probe/1',
						level: 'L1',
						filesystem: 'none',
						processes: 'isolated',
						network: 'none',
						syscalls: 'wasm',
						checks: [],
					},
				},
			},
		};

		let workerStarted!: () => void;
		const workerStartedPromise = new Promise<void>((r) => {
			workerStarted = r;
		});
		let workerTerminated = false;
		class FakeFenceWorker {
			onmessage: ((ev: MessageEvent) => void) | null = null;
			onerror: ((ev: ErrorEvent) => void) | null = null;
			onmessageerror: (() => void) | null = null;
			postMessage() {
				workerStarted();
			}
			terminate() {
				workerTerminated = true;
			}
		}

		vi.resetModules();
		vi.stubGlobal('Worker', FakeFenceWorker);
		vi.stubGlobal('browser', {
			runtime: {
				id: extId,
				getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
				sendMessage: vi.fn(async () => undefined),
				onInstalled: { addListener: vi.fn() },
				onMessage: { addListener: vi.fn() },
			},
			storage: {
				local: {
					get: vi.fn(async (key: string) => (key in localData ? { [key]: structuredClone(localData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							localData[k] = structuredClone(v);
						}
					}),
				},
				session: {
					get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							sessionData[k] = structuredClone(v);
						}
					}),
				},
			},
			alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
			tabs: { query: vi.fn(async () => []), sendMessage: vi.fn(async () => undefined) },
			permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
			scripting: {
				getRegisteredContentScripts: vi.fn(async () => []),
				registerContentScripts: vi.fn(async () => {}),
				unregisterContentScripts: vi.fn(async () => {}),
			},
		});
		vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
			const u = String(input);
			if (u === `${extOrigin}/graft/surfaces.json`) {
				return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
			}
			if (u === `${extOrigin}/graft/customizations.json`) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			return new Response('', { status: 404 });
		});
		delete (globalThis as { graft?: unknown }).graft;
		await import('../src/extension/background.ts');
		const bg = (
			globalThis as unknown as {
				graft: {
					handle: (
						m: unknown,
						s: chrome.runtime.MessageSender,
					) => Promise<{ ok: boolean; value?: unknown; code?: string; error?: string }>;
				};
			}
		).graft;
		const optionsSender = { id: extId, url: `${extOrigin}/options.html` } as chrome.runtime.MessageSender;
		const pageSender = {
			id: extId,
			frameId: 0,
			url: `${siteOrigin}/`,
			tab: { id: 10, url: `${siteOrigin}/`, incognito: false },
		} as chrome.runtime.MessageSender;

		const callPromise = bg.handle({ type: 'env-call', sessionId: sid, method: 'ping', input: {} }, pageSender);
		await workerStartedPromise;
		expect(workerTerminated).toBe(false);

		const safeRes = await bg.handle({ type: 'safe-mode', on: true }, optionsSender);
		expect(safeRes.ok).toBe(true);
		expect(workerTerminated).toBe(true);

		const callRes = await callPromise;
		expect(callRes.ok).toBe(false);
		expect(callRes.code).toBe('graft_not_allowed');
	});

	it('F6: rejects HTTP environment responses containing forbidden prototype keys', async () => {
		const extId = 'test-env-f6-proto';
		const extOrigin = `chrome-extension://${extId}`;
		const siteOrigin = 'https://app.example';
		const namespace = 'f6Proto';
		const envUrl = 'https://env-f6.example';
		const keys = makeKeypair();
		const bridge = await makeApprovedBridgeInstalled(siteOrigin, 'f6-proto-bridge', namespace);
		const sid = 'sess-f6-proto';
		const localData: Record<string, unknown> = {
			customizations: { [bridge.id]: bridge.record },
		};
		const sessionData: Record<string, unknown> = {
			envSessions: {
				[sid]: {
					sessionId: sid,
					id: 'ep:f6',
					kind: 'remote',
					label: 'F6 Remote',
					origin: siteOrigin,
					incognito: false,
					namespace,
					ceilings: { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 2 },
					boundary: {
						schema: 'sandbox-probe/1',
						level: 'L1.5',
						filesystem: 'scoped-ro',
						processes: 'isolated',
						network: 'none',
						syscalls: 'seccomp-2',
						checks: [],
					},
					endpointEnv: {
						id: 'ep:f6',
						url: envUrl,
						origin: envUrl,
						surfaceHash: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
						publicKey: keys.publicKey,
						ceilings: { timeoutMs: 5_000, maxOutputBytes: 4_096, maxConcurrency: 2 },
					},
				},
			},
		};

		vi.resetModules();
		vi.stubGlobal('browser', {
			runtime: {
				id: extId,
				getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
				sendMessage: vi.fn(async () => undefined),
				onInstalled: { addListener: vi.fn() },
				onMessage: { addListener: vi.fn() },
			},
			storage: {
				local: {
					get: vi.fn(async (key: string) => (key in localData ? { [key]: structuredClone(localData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							localData[k] = structuredClone(v);
						}
					}),
				},
				session: {
					get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							sessionData[k] = structuredClone(v);
						}
					}),
				},
			},
			alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
			tabs: { query: vi.fn(async () => []), sendMessage: vi.fn(async () => undefined) },
			permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
			scripting: {
				getRegisteredContentScripts: vi.fn(async () => []),
				registerContentScripts: vi.fn(async () => {}),
				unregisterContentScripts: vi.fn(async () => {}),
			},
		});
		vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
			const u = String(input);
			if (u === `${extOrigin}/graft/surfaces.json`) {
				return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
			}
			if (u === `${extOrigin}/graft/customizations.json`) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			if (u === `${envUrl}/challenge`) {
				const parsed = JSON.parse(String(init?.body ?? '{}')) as { payload?: string };
				const sig = sign(null, Buffer.from(parsed.payload ?? '', 'utf8'), keys.privateKey).toString('base64');
				return new Response(JSON.stringify({ publicKey: keys.publicKey, fingerprint: keys.fingerprint, signature: sig }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			if (u === `${envUrl}/call` || u === `${envUrl}/graft/call`) {
				return new Response('{"ok":true,"__proto__":{"polluted":true}}', {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}
			return new Response('', { status: 404 });
		});
		delete (globalThis as { graft?: unknown }).graft;
		await import('../src/extension/background.ts');
		const bg = (
			globalThis as unknown as {
				graft: {
					handle: (
						m: unknown,
						s: chrome.runtime.MessageSender,
					) => Promise<{ ok: boolean; value?: unknown; code?: string; error?: string }>;
				};
			}
		).graft;
		const pageSender = {
			id: extId,
			frameId: 0,
			url: `${siteOrigin}/`,
			tab: { id: 10, url: `${siteOrigin}/`, incognito: false },
		} as chrome.runtime.MessageSender;

		const res = await bg.handle({ type: 'env-call', sessionId: sid, method: 'ping', input: {} }, pageSender);
		expect(res.ok).toBe(false);
		expect(res.code).toBe('graft_invalid_output');
	});

	it('C1: releases global env:browser slot when bridgeCall times out while retaining per-customization page.context slot until settlement', async () => {
		const extId = 'test-env-c1-slot';
		const extOrigin = `chrome-extension://${extId}`;
		const siteOrigin = 'https://app.example';
		const namespace = 'c1Slot';
		const specSource = `---
graft: 1
id: c1-slot-bridge
host: chrome
mount:
  slot: page-bridge
  title: C1 Slot Bridge
  namespace: ${namespace}
permissions:
  - tabs:read
  - page_context:read
---

# C1 Slot Bridge

Test bridge for env:browser vs page.context slot lifecycle.

## Acceptance criteria

- Ping returns tab count {#ping}
- Read page returns title {#read-page}
`;
		const parsed = validateSpec(specSource, { surface: chrome });
		if (!parsed.spec) {
			throw new Error(parsed.diagnostics.map((d) => d.message).join('; '));
		}
		const spec = parsed.spec!;
		const specHash = await hashSpec(specSource);
		const rawBuild: BridgeBuild = {
			graft: 1,
			spec: { id: spec.manifest.id, hash: specHash },
			surface: { host: chrome.host, hostVersion: chrome.hostVersion, hash: chrome.hash! },
			mount: { slot: 'page-bridge', title: 'C1 Slot Bridge', namespace },
			ui: {
				protocol: BRIDGE_PROTOCOL,
				catalogId: BRIDGE_CATALOG_ID,
				methods: {
					ping: {
						description: 'Count same-origin tabs.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false },
						calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
						return: { count: { $count: { $call: 'tabs.tabs' } } },
					},
					readPage: {
						description: 'Read active page context.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false },
						guards: { userActivation: true },
						calls: [{ as: 'ctx', call: 'page.context', input: {} }],
						return: { title: { $call: 'ctx.title' } },
					},
				},
			},
			events: {},
			data: {},
			checks: [
				{
					criterion: 'ping',
					fixtures: { tabs: [{ title: 'App', url: `${siteOrigin}/`, active: true }] },
					steps: [{ invoke: 'ping', input: {} }],
					expect: [{ returnedMatches: { count: 1 } }],
				},
				{
					criterion: 'read-page',
					fixtures: {
						tabs: [{ title: 'App', url: `${siteOrigin}/`, active: true }],
						page_context: { title: 'App', url: `${siteOrigin}/`, description: '', selection: '', headings: [] },
					},
					steps: [{ invoke: 'readPage', input: {}, userActivation: true }],
					expect: [{ returnedMatches: { title: 'App' } }],
				},
			],
			refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'test', strategy: 'handwritten' },
		};
		rawBuild.refs = extractRefs(rawBuild as Build, chrome, chromeBridgeFormat);
		const [verification] = await verifyInChrome([{ build: rawBuild as Build, spec, surface: chrome }]);
		expect(verification?.passed).toBe(true);
		const bundle = await createBundle(specSource, spec, [{ build: rawBuild as Build, verification: verification! }]);
		const bundleResult = await fromBundle(bundle, chrome, `site:${siteOrigin}`);
		expect(bundleResult.problems).toEqual([]);
		const bridgeId = `site:${siteOrigin}#c1-slot-bridge`;
		const sid = 'sess-c1-browser';
		const localData: Record<string, unknown> = {
			customizations: {
				[bridgeId]: {
					...bundleResult.installed!,
					id: bridgeId,
					from: `site:${siteOrigin}`,
					origin: siteOrigin,
					grant: ['tabs:read', 'page_context:read'],
					approvedAt: new Date().toISOString(),
					grantScope: 'persistent' as const,
				},
			},
		};
		const sessionData: Record<string, unknown> = {
			envSessions: {
				[sid]: {
					sessionId: sid,
					id: 'browser',
					kind: 'browser',
					label: 'Browser',
					origin: siteOrigin,
					incognito: false,
					namespace,
					ceilings: { timeoutMs: 5_000, maxOutputBytes: 65_536, maxConcurrency: 1 },
					boundary: {
						schema: 'sandbox-probe/1',
						level: 'L2',
						filesystem: 'none',
						processes: 'isolated',
						network: 'none',
						syscalls: 'browser',
						checks: [],
					},
				},
			},
		};

		let scriptStarted!: () => void;
		const scriptStartedPromise = new Promise<void>((r) => {
			scriptStarted = r;
		});
		let resolveScript!: (value: unknown) => void;
		const scriptPromise = new Promise<unknown>((r) => {
			resolveScript = r;
		});
		const activeTab = {
			id: 10,
			url: `${siteOrigin}/`,
			title: 'App',
			active: true,
			incognito: false,
			windowId: 1,
			pinned: false,
			groupId: -1,
			lastAccessed: 1,
		};

		vi.useFakeTimers();
		try {
			vi.resetModules();
			vi.stubGlobal('browser', {
				runtime: {
					id: extId,
					getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
					sendMessage: vi.fn(async () => undefined),
					onInstalled: { addListener: vi.fn() },
					onMessage: { addListener: vi.fn() },
				},
				storage: {
					local: {
						get: vi.fn(async (key: string) => (key in localData ? { [key]: structuredClone(localData[key]) } : {})),
						set: vi.fn(async (items: Record<string, unknown>) => {
							for (const [k, v] of Object.entries(items)) {
								localData[k] = structuredClone(v);
							}
						}),
					},
					session: {
						get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
						set: vi.fn(async (items: Record<string, unknown>) => {
							for (const [k, v] of Object.entries(items)) {
								sessionData[k] = structuredClone(v);
							}
						}),
					},
				},
				alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
				tabs: {
					query: vi.fn(async () => [activeTab]),
					get: vi.fn(async () => activeTab),
					sendMessage: vi.fn(async () => undefined),
				},
				permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
				scripting: {
					executeScript: vi.fn(() => {
						scriptStarted();
						return scriptPromise;
					}),
					getRegisteredContentScripts: vi.fn(async () => []),
					registerContentScripts: vi.fn(async () => {}),
					unregisterContentScripts: vi.fn(async () => {}),
				},
			});
			vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
				const u = String(input);
				if (u === `${extOrigin}/graft/surfaces.json`) {
					return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
				}
				if (u === `${extOrigin}/graft/customizations.json`) {
					return new Response(JSON.stringify([]), { status: 200 });
				}
				return new Response('', { status: 404 });
			});
			delete (globalThis as { graft?: unknown }).graft;
			await import('../src/extension/background.ts');
			const bg = (
				globalThis as unknown as {
					graft: {
						handle: (
							m: unknown,
							s: chrome.runtime.MessageSender,
						) => Promise<{ ok: boolean; value?: unknown; code?: string; error?: string }>;
						guardTracker: { activeConcurrency: (key: string) => number };
					};
				}
			).graft;
			const pageSender = {
				id: extId,
				frameId: 0,
				url: `${siteOrigin}/`,
				tab: activeTab,
			} as chrome.runtime.MessageSender;

			const capKey = `normal:${bridgeId}:page.context`;
			const readPromise = bg.handle({ type: 'env-call', sessionId: sid, method: 'readPage', input: {}, userActivated: true }, pageSender);
			await scriptStartedPromise;
			expect(bg.guardTracker.activeConcurrency(capKey)).toBe(1);

			// At 5s outer env:browser timeout, readPage rejects with graft_timeout,
			// but env:browser (1/1) stays held while bridgeCall awaits inner 10s capability timeout.
			await vi.advanceTimersByTimeAsync(5_000);
			const readRes = await readPromise;
			expect(readRes.ok).toBe(false);
			expect(readRes.code).toBe('graft_timeout');
			const blockedPing = await bg.handle({ type: 'env-call', sessionId: sid, method: 'ping', input: {} }, pageSender);
			expect(blockedPing.ok).toBe(false);
			expect(blockedPing.code).toBe('graft_concurrency_limit');

			// At 10s inner page.context timeout, bridgeCall settles and releases env:browser,
			// so ping succeeds, while page.context's per-customization slot remains held until executeScript settles.
			await vi.advanceTimersByTimeAsync(5_000);
			const okPing = await bg.handle({ type: 'env-call', sessionId: sid, method: 'ping', input: {} }, pageSender);
			expect(okPing).toEqual({ ok: true, value: { count: 1 } });
			expect(bg.guardTracker.activeConcurrency(capKey)).toBe(1);

			// Once executeScript finally settles, the per-customization capability slot is released.
			resolveScript([{ result: { title: 'App', description: '', selection: '', headings: [] } }]);
			await vi.advanceTimersByTimeAsync(10);
			expect(bg.guardTracker.activeConcurrency(capKey)).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('CR-T1: retains env:fence concurrency slot after offscreen abort until the underlying offscreen reply settles', async () => {
		const extId = 'test-env-fence-abort';
		const extOrigin = `chrome-extension://${extId}`;
		const siteOrigin = 'https://app.example';
		const namespace = 'fenceAbort';
		const specSource = `---
graft: 1
id: fence-abort-bridge
host: chrome
mount:
  slot: page-bridge
  title: Fence Abort Bridge
  namespace: ${namespace}
permissions:
  - tabs:read
---

# Fence Abort Bridge

Test bridge for offscreen fence abort slot retention.

## Acceptance criteria

- Ping returns tab count {#ping}
`;
		const parsed = validateSpec(specSource, { surface: chrome });
		if (!parsed.spec) {
			throw new Error(parsed.diagnostics.map((d) => d.message).join('; '));
		}
		const spec = parsed.spec!;
		const specHash = await hashSpec(specSource);
		const rawBuild: BridgeBuild = {
			graft: 1,
			spec: { id: spec.manifest.id, hash: specHash },
			surface: { host: chrome.host, hostVersion: chrome.hostVersion, hash: chrome.hash! },
			mount: { slot: 'page-bridge', title: 'Fence Abort Bridge', namespace },
			ui: {
				protocol: BRIDGE_PROTOCOL,
				catalogId: BRIDGE_CATALOG_ID,
				methods: {
					ping: {
						description: 'Count same-origin tabs.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false },
						calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
						return: { count: { $count: { $call: 'tabs.tabs' } } },
					},
				},
			},
			events: {},
			data: {},
			checks: [
				{
					criterion: 'ping',
					fixtures: { tabs: [{ title: 'App', url: `${siteOrigin}/`, active: true }] },
					steps: [{ invoke: 'ping', input: {} }],
					expect: [{ returnedMatches: { count: 1 } }],
				},
			],
			refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'test', strategy: 'handwritten' },
		};
		rawBuild.refs = extractRefs(rawBuild as Build, chrome, chromeBridgeFormat);
		const [verification] = await verifyInChrome([{ build: rawBuild as Build, spec, surface: chrome }]);
		expect(verification?.passed).toBe(true);
		const bundle = await createBundle(specSource, spec, [{ build: rawBuild as Build, verification: verification! }]);
		const bundleResult = await fromBundle(bundle, chrome, `site:${siteOrigin}`);
		expect(bundleResult.problems).toEqual([]);
		const bridgeId = `site:${siteOrigin}#fence-abort-bridge`;
		const sid1 = 'sess-fence-1';
		const sid2 = 'sess-fence-2';
		const makeFenceSession = (sessionId: string) => ({
			sessionId,
			id: 'fence',
			kind: 'fence',
			label: 'Fence',
			origin: siteOrigin,
			incognito: false,
			namespace,
			ceilings: { timeoutMs: 5_000, maxOutputBytes: 65_536, maxConcurrency: 1 },
			boundary: {
				schema: 'sandbox-probe/1',
				level: 'L1.5',
				filesystem: 'none',
				processes: 'isolated',
				network: 'none',
				syscalls: 'browser-sandbox',
				checks: [],
			},
		});
		const localData: Record<string, unknown> = {
			customizations: {
				[bridgeId]: {
					...bundleResult.installed!,
					id: bridgeId,
					from: `site:${siteOrigin}`,
					origin: siteOrigin,
					grant: ['tabs:read'],
					approvedAt: new Date().toISOString(),
					grantScope: 'persistent' as const,
				},
			},
		};
		const sessionData: Record<string, unknown> = {
			envSessions: {
				[sid1]: makeFenceSession(sid1),
				[sid2]: makeFenceSession(sid2),
			},
		};
		const offscreenResolvers: Array<(reply: unknown) => void> = [];
		let firstDispatched!: () => void;
		const firstDispatchedPromise = new Promise<void>((r) => {
			firstDispatched = r;
		});
		const offscreen = { createDocument: vi.fn(async () => {}) };
		const activeTab = {
			id: 10,
			url: `${siteOrigin}/`,
			title: 'App',
			active: true,
			incognito: false,
			windowId: 1,
			pinned: false,
			groupId: -1,
			lastAccessed: 1,
		};

		vi.resetModules();
		vi.stubGlobal('Worker', undefined);
		vi.stubGlobal('chrome', { offscreen });
		vi.stubGlobal('browser', {
			offscreen,
			runtime: {
				id: extId,
				getURL: (p: string) => `${extOrigin}/${p.replace(/^\/+/, '')}`,
				sendMessage: vi.fn((msg: { target?: string; op?: string }) => {
					if (msg?.target === 'fence-offscreen' && msg.op === 'probe') {
						return Promise.resolve({
							ok: true,
							value: {
								schema: 'sandbox-probe/1',
								level: 'L1.5',
								filesystem: 'none',
								processes: 'isolated',
								network: 'none',
								syscalls: 'browser-sandbox',
								checks: [{ name: 'fetch-locked', passed: true, detail: 'undefined' }],
							},
						});
					}
					if (msg?.target === 'fence-offscreen' && msg.op === 'call') {
						return new Promise((resolve) => {
							offscreenResolvers.push(resolve);
							if (offscreenResolvers.length === 1) {
								firstDispatched();
							}
						});
					}
					return Promise.resolve(undefined);
				}),
				onInstalled: { addListener: vi.fn() },
				onMessage: { addListener: vi.fn() },
			},
			storage: {
				local: {
					get: vi.fn(async (key: string) => (key in localData ? { [key]: structuredClone(localData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							localData[k] = structuredClone(v);
						}
					}),
				},
				session: {
					get: vi.fn(async (key: string) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})),
					set: vi.fn(async (items: Record<string, unknown>) => {
						for (const [k, v] of Object.entries(items)) {
							sessionData[k] = structuredClone(v);
						}
					}),
				},
			},
			alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), onAlarm: { addListener: vi.fn() } },
			tabs: {
				query: vi.fn(async () => [activeTab]),
				get: vi.fn(async () => activeTab),
				sendMessage: vi.fn(async () => undefined),
			},
			permissions: { contains: vi.fn(async () => true), onRemoved: { addListener: vi.fn() }, onAdded: { addListener: vi.fn() } },
			scripting: {
				executeScript: vi.fn(async () => []),
				getRegisteredContentScripts: vi.fn(async () => []),
				registerContentScripts: vi.fn(async () => {}),
				unregisterContentScripts: vi.fn(async () => {}),
			},
		});
		vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
			const u = String(input);
			if (u === `${extOrigin}/graft/surfaces.json`) {
				return new Response(JSON.stringify([chrome, tasklet]), { status: 200 });
			}
			if (u === `${extOrigin}/graft/customizations.json`) {
				return new Response(JSON.stringify([]), { status: 200 });
			}
			return new Response('', { status: 404 });
		});
		delete (globalThis as { graft?: unknown }).graft;
		await import('../src/extension/background.ts');
		const bg = (
			globalThis as unknown as {
				graft: {
					handle: (
						m: unknown,
						s: chrome.runtime.MessageSender,
					) => Promise<{ ok: boolean; value?: unknown; code?: string; error?: string }>;
					guardTracker: { activeConcurrency: (key: string) => number };
				};
			}
		).graft;
		const pageSender = {
			id: extId,
			frameId: 0,
			url: `${siteOrigin}/`,
			tab: activeTab,
		} as chrome.runtime.MessageSender;

		// Start first offscreen fence call (fills maxConcurrency: 1).
		const call1Promise = bg.handle({ type: 'env-call', sessionId: sid1, method: 'echo', input: { n: 1 } }, pageSender);
		await firstDispatchedPromise;

		// Close session 1 -> aborts and rejects caller immediately, while offscreen Worker is still pending.
		await bg.handle({ type: 'env-close', sessionId: sid1 }, pageSender);
		const call1Res = await call1Promise;
		expect(call1Res.ok).toBe(false);

		// Second session is blocked with graft_concurrency_limit until the original offscreen reply settles.
		const blockedRes = await bg.handle({ type: 'env-call', sessionId: sid2, method: 'echo', input: { n: 2 } }, pageSender);
		expect(blockedRes.ok).toBe(false);
		expect(blockedRes.code).toBe('graft_concurrency_limit');
		expect(offscreenResolvers.length).toBe(1);

		// Once the underlying offscreen operation settles (even with a late timeout/reply), the slot releases.
		offscreenResolvers[0]!({ ok: false, code: 'graft_timeout', error: 'timed out' });
		await Promise.resolve();
		await Promise.resolve();

		// Subsequent call on session 2 can now dispatch and succeed, then releases the slot synchronously for a follow-up call.
		const call2Promise = bg.handle({ type: 'env-call', sessionId: sid2, method: 'echo', input: { n: 3 } }, pageSender);
		await vi.waitFor(() => {
			expect(offscreenResolvers.length).toBe(2);
		});
		offscreenResolvers[1]!({ ok: true, value: { n: 3 } });
		expect(await call2Promise).toEqual({ ok: true, value: { n: 3 } });

		const call3Promise = bg.handle({ type: 'env-call', sessionId: sid2, method: 'echo', input: { n: 4 } }, pageSender);
		await vi.waitFor(() => {
			expect(offscreenResolvers.length).toBe(3);
		});
		offscreenResolvers[2]!({ ok: true, value: { n: 4 } });
		expect(await call3Promise).toEqual({ ok: true, value: { n: 4 } });
	});
});

describe('client-native Native Messaging transport', () => {
	const originalBrowser = (globalThis as { browser?: unknown }).browser;

	afterEach(() => {
		if (originalBrowser === undefined) {
			delete (globalThis as { browser?: unknown }).browser;
		} else {
			(globalThis as { browser?: unknown }).browser = originalBrowser;
		}
	});

	function installMockNativeBrowser(
		handler: (msg: Record<string, unknown>, port: { emitMessage: (v: unknown) => void; emitDisconnect: () => void }) => void,
		options: { granted?: boolean } = {},
	) {
		const granted = options.granted ?? true;
		const connectedHosts: string[] = [];
		const mockBrowser = {
			permissions: {
				contains: vi.fn(async ({ permissions }: { permissions?: string[] }) =>
					Boolean(granted && permissions?.includes('nativeMessaging')),
				),
			},
			runtime: {
				connectNative: vi.fn((hostName: string) => {
					connectedHosts.push(hostName);
					const msgListeners = new Set<(value: unknown) => void>();
					const discListeners = new Set<() => void>();
					let disconnected = false;
					const emitMessage = (value: unknown) => {
						if (disconnected) return;
						for (const fn of [...msgListeners]) fn(value);
					};
					const emitDisconnect = () => {
						if (disconnected) return;
						disconnected = true;
						for (const fn of [...discListeners]) fn();
					};
					return {
						name: hostName,
						disconnect: () => {
							disconnected = true;
						},
						postMessage: (msg: Record<string, unknown>) => {
							queueMicrotask(() => handler(msg, { emitMessage, emitDisconnect }));
						},
						onMessage: {
							addListener: (fn: (value: unknown) => void) => msgListeners.add(fn),
							removeListener: (fn: (value: unknown) => void) => msgListeners.delete(fn),
						},
						onDisconnect: {
							addListener: (fn: () => void) => discListeners.add(fn),
							removeListener: (fn: () => void) => discListeners.delete(fn),
						},
					} as unknown as chrome.runtime.Port;
				}),
			},
		};
		(globalThis as { browser?: unknown }).browser = mockBrowser;
		return { mockBrowser, connectedHosts };
	}

	it('validates and normalizes native://<hostName> URLs per Chrome host-name rules', async () => {
		const { isNativeEnvironmentUrl, normalizeNativeEnvironmentUrl, parseNativeHostUrl } = await import(
			'../src/host/environments.ts'
		);
		expect(isNativeEnvironmentUrl('native://com.example.graft_host')).toBe(true);
		expect(isNativeEnvironmentUrl('https://example.com')).toBe(false);
		expect(normalizeNativeEnvironmentUrl('NATIVE://_com.example.graft_host')).toEqual({
			hostName: '_com.example.graft_host',
			baseUrl: 'native://_com.example.graft_host',
			origin: 'native://_com.example.graft_host',
		});
		expect(parseNativeHostUrl('native://com.example.graft-host')).toBeUndefined();
		expect(parseNativeHostUrl('native://Com.Example.Graft')).toBeUndefined();
		expect(parseNativeHostUrl('native://bad/path')).toBeUndefined();
		expect(parseNativeHostUrl('native://bad..host')).toBeUndefined();
		expect(() => normalizeNativeEnvironmentUrl('native://')).toThrow(/environment-invalid-url/);
	});

	it('pairs over a single native port (supporting fresh-process ephemeral hosts), probes, verifies Ed25519 challenges, and calls createNativeHostHandler end-to-end', async () => {
		const { callNativeEnvironment, pairNativeEnvironment, probeNativeEnvironment } = await import(
			'../src/extension/environments.ts'
		);
		// Simulate Chrome launching a fresh process per connectNative() during pairing:
		// a new ephemeral createNativeHostHandler() is created on every connectNative() call.
		let freshProcesses = 0;
		const freshPortHandlers = new WeakMap<object, ReturnType<typeof createNativeHostHandler>>();
		const mockFreshBrowser = {
			permissions: {
				contains: vi.fn(async ({ permissions }: { permissions?: string[] }) => Boolean(permissions?.includes('nativeMessaging'))),
			},
			runtime: {
				connectNative: vi.fn((hostName: string) => {
					freshProcesses++;
					const handle = createNativeHostHandler(`EphemeralHost-${freshProcesses}`);
					const msgListeners = new Set<(value: unknown) => void>();
					const discListeners = new Set<() => void>();
					let disconnected = false;
					const port = {
						name: hostName,
						disconnect: () => {
							disconnected = true;
						},
						postMessage: (msg: Record<string, unknown>) => {
							queueMicrotask(() => {
								if (disconnected) return;
								const reply = handle(msg);
								for (const fn of [...msgListeners]) fn(reply);
							});
						},
						onMessage: {
							addListener: (fn: (value: unknown) => void) => msgListeners.add(fn),
							removeListener: (fn: (value: unknown) => void) => msgListeners.delete(fn),
						},
						onDisconnect: {
							addListener: (fn: () => void) => discListeners.add(fn),
							removeListener: (fn: () => void) => discListeners.delete(fn),
						},
					};
					freshPortHandlers.set(port, handle);
					return port as unknown as chrome.runtime.Port;
				}),
			},
		};
		(globalThis as { browser?: unknown }).browser = mockFreshBrowser;
		const freshPaired = await pairNativeEnvironment('native://com.example.ephemeral');
		expect(freshProcesses).toBe(1);
		expect(freshPaired.kind).toBe('client-native');
		expect(freshPaired.boundary.level).toBe('not-earned');

		// Persistent-key host across pair -> probe -> call.
		const nativeHandle = createNativeHostHandler('DevNativeHost');
		const { connectedHosts } = installMockNativeBrowser((msg, { emitMessage }) => {
			emitMessage(nativeHandle(msg));
		});

		const paired = await pairNativeEnvironment('native://com.example.graft');
		expect(paired.url).toBe('native://com.example.graft');
		expect(paired.origin).toBe('native://com.example.graft');
		expect(paired.kind).toBe('client-native');
		expect(paired.label).toBe('DevNativeHost');
		expect(paired.boundary.level).toBe('not-earned');
		expect(paired.tierXConfirmed).toBe(false);
		expect(paired.publicKey).toBeTruthy();
		expect(paired.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(connectedHosts).toEqual(['com.example.graft']);

		const reprobed = await probeNativeEnvironment(paired.url);
		expect(reprobed.level).toBe('not-earned');

		const res = await callNativeEnvironment(paired, {
			method: 'native.ping',
			namespace: 'focusNote',
			input: {},
		});
		expect(res).toEqual({
			ok: true,
			pong: true,
			placement: 'client-native',
			fingerprint: paired.fingerprint,
		});
		// 1 port for pair + 1 port for probe + 1 port for challenge+call.
		expect(connectedHosts).toEqual(['com.example.graft', 'com.example.graft', 'com.example.graft']);
	});

	it('refuses native operations when nativeMessaging permission is not granted, host disconnects, key swaps, output exceeds ceiling, or host times out', async () => {
		const { callNativeEnvironment, pairNativeEnvironment } = await import('../src/extension/environments.ts');
		const nativeHandle = createNativeHostHandler('PermHost');

		installMockNativeBrowser((msg, { emitMessage }) => emitMessage(nativeHandle(msg)), { granted: false });
		await expect(pairNativeEnvironment('native://com.example.graft')).rejects.toMatchObject({
			code: 'host_permission_missing',
		});

		// Pair with key A, then verify disconnect during challenge surfaces environment-unreachable (not key mismatch).
		installMockNativeBrowser((msg, { emitMessage }) => emitMessage(nativeHandle(msg)), { granted: true });
		const paired = await pairNativeEnvironment('native://com.example.graft');
		installMockNativeBrowser((_msg, { emitDisconnect }) => emitDisconnect(), { granted: true });
		await expect(
			callNativeEnvironment(paired, { method: 'native.ping', namespace: 'focusNote', input: {} }),
		).rejects.toMatchObject({ code: 'environment-unreachable' });

		// Swap to host with key B on call -> environment-key-mismatch.
		const swappedHandle = createNativeHostHandler('SwappedHost');
		installMockNativeBrowser((msg, { emitMessage }) => emitMessage(swappedHandle(msg)), { granted: true });
		await expect(
			callNativeEnvironment(paired, { method: 'native.ping', namespace: 'focusNote', input: {} }),
		).rejects.toMatchObject({ code: 'environment-key-mismatch' });

		// Oversized output ceiling -> graft_output_too_large.
		installMockNativeBrowser((msg, { emitMessage }) => {
			if (msg.op === 'call') {
				emitMessage({ id: msg.id, ok: true, value: { data: 'x'.repeat(2048) } });
				return;
			}
			emitMessage(nativeHandle(msg));
		});
		await expect(
			callNativeEnvironment(paired, {
				method: 'native.ping',
				namespace: 'focusNote',
				input: {},
				ceilings: { maxOutputBytes: 128 },
			}),
		).rejects.toMatchObject({ code: 'graft_output_too_large' });

		// Non-responding host -> graft_timeout.
		installMockNativeBrowser((msg, { emitMessage }) => {
			if (msg.op === 'call') {
				return; // intentionally hang
			}
			emitMessage(nativeHandle(msg));
		});
		await expect(
			callNativeEnvironment(paired, {
				method: 'native.ping',
				namespace: 'focusNote',
				input: {},
				ceilings: { timeoutMs: 80 },
			}),
		).rejects.toMatchObject({ code: 'graft_timeout' });
	});
});
