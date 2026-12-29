import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
	canonicalJson,
	createGuardTracker,
	hashSurface,
	validateBoundaryReport,
	validateSurface,
	verifyChallengeSignature,
	type EnvironmentKind,
	type Surface,
} from '@swissspidy/graft-core';
import { extensionManifest } from '../src/extension/manifest.ts';
import {
	callHttpEnvironment,
	EnvironmentError,
	fetchEnvironmentJson,
	MAX_ENV_CONCURRENCY,
	MAX_ENV_OUTPUT_BYTES,
	MAX_ENV_TIMEOUT_MS,
	normalizeEnvironmentUrl,
	pairHttpEnvironment,
	validateCeilingRequest,
} from '../src/host/environments.ts';
import { hasUrlCredentials } from '../src/host/offers.ts';
import { createNativeHostHandler } from '../src/node/native-host.ts';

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
				publicKey: keys.publicKey,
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
