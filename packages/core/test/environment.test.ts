import { describe, expect, it, vi } from 'vitest';
import {
	BOUNDARY_SCHEMA,
	buildChallengePayload,
	checkBoundaryAdmission,
	fingerprintPublicKey,
	hashSurface,
	MAX_TIMEOUT_MS,
	MAX_VOICEBOX_FILES,
	MAX_VOICEBOX_TOTAL_BYTES,
	signChallenge,
	validateBoundaryReport,
	validateSurface,
	validateVoiceboxBundle,
	verifyChallengeSignature,
	VOICEBOX_SCHEMA,
	type BoundaryReport,
	type EnvironmentKind,
	type Surface,
	type SurfaceEnvironment,
	type VoiceboxFileEntry,
} from '../src/index.ts';
import * as runtime from '../src/runtime.ts';

function toBase64(bytes: Uint8Array): string {
	let binary = '';
	for (const b of bytes) {
		binary += String.fromCharCode(b);
	}
	return btoa(binary);
}

function toBase64Url(bytes: Uint8Array): string {
	return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function generateEd25519KeyPair(): Promise<{
	publicKey: CryptoKey;
	privateKey: CryptoKey;
	spkiBytes: Uint8Array;
	spkiBase64: string;
	spkiBase64Url: string;
}> {
	const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as unknown as {
		publicKey: CryptoKey;
		privateKey: CryptoKey;
	};
	const spkiBytes = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
	return {
		publicKey: pair.publicKey,
		privateKey: pair.privateKey,
		spkiBytes,
		spkiBase64: toBase64(spkiBytes),
		spkiBase64Url: toBase64Url(spkiBytes),
	};
}

async function sha256Hex(content: string): Promise<string> {
	const bytes = new TextEncoder().encode(content);
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function makeFile(path: string, content: string): Promise<VoiceboxFileEntry> {
	const bytes = new TextEncoder().encode(content).byteLength;
	return {
		path,
		bytes,
		sha256: await sha256Hex(content),
		content,
	};
}

async function makeSurface(environment?: SurfaceEnvironment): Promise<Surface> {
	const base: Surface = {
		graft: 1,
		host: 'env-test',
		hostVersion: '1.0.0',
		slots: {
			main: { kind: 'owned', title: 'Main' },
		},
		scopes: {
			'data:read': { title: 'Read data' },
		},
		capabilities: {
			'data.get': {
				kind: 'read',
				input: { type: 'object', additionalProperties: false },
				output: { type: 'object', additionalProperties: true },
				scopes: ['data:read'],
			},
		},
		...(environment !== undefined ? { environment } : {}),
	};
	return { ...base, hash: await hashSurface(base) };
}

function makeBoundaryReport(overrides: Partial<BoundaryReport> = {}): BoundaryReport {
	const level = overrides.level ?? 'L1.5';
	return {
		schema: BOUNDARY_SCHEMA,
		level,
		filesystem: 'none',
		processes: 'isolated',
		network: 'none',
		syscalls: level === 'L1.5' ? 'seccomp' : 'default',
		measuredAt: '2026-12-29T12:00:00.000Z',
		checks: [
			{ name: 'network-blocked', passed: true },
			{ name: 'seccomp-mode', passed: level === 'L1.5', detail: level === 'L1.5' ? 'strict' : 'unavailable' },
		],
		...overrides,
	};
}

describe('runtime entrypoint re-exports', () => {
	it('re-exports all environment helpers and constants', () => {
		expect(runtime.fingerprintPublicKey).toBe(fingerprintPublicKey);
		expect(runtime.buildChallengePayload).toBe(buildChallengePayload);
		expect(runtime.signChallenge).toBe(signChallenge);
		expect(runtime.verifyChallengeSignature).toBe(verifyChallengeSignature);
		expect(runtime.BOUNDARY_SCHEMA).toBe(BOUNDARY_SCHEMA);
		expect(runtime.validateBoundaryReport).toBe(validateBoundaryReport);
		expect(runtime.checkBoundaryAdmission).toBe(checkBoundaryAdmission);
		expect(runtime.VOICEBOX_SCHEMA).toBe(VOICEBOX_SCHEMA);
		expect(runtime.MAX_VOICEBOX_FILES).toBe(MAX_VOICEBOX_FILES);
		expect(runtime.MAX_VOICEBOX_TOTAL_BYTES).toBe(MAX_VOICEBOX_TOTAL_BYTES);
		expect(runtime.validateVoiceboxBundle).toBe(validateVoiceboxBundle);
	});
});

describe('Surface.environment schema, validation, and hashing', () => {
	it('accepts all four placement kinds with optional publicKey and optional isolation', async () => {
		const { spkiBase64 } = await generateEd25519KeyPair();
		const kinds: EnvironmentKind[] = ['browser', 'fence', 'client-native', 'remote'];

		for (const kind of kinds) {
			const minimal = await makeSurface({
				kind,
				ceilings: { timeoutMs: 5000, maxOutputBytes: 65536, maxConcurrency: 2 },
			});
			expect((await validateSurface(minimal)).ok).toBe(true);

			const full = await makeSurface({
				kind,
				publicKey: spkiBase64,
				isolation: { network: 'none', filesystem: 'none' },
				ceilings: { timeoutMs: MAX_TIMEOUT_MS, maxOutputBytes: 1, maxConcurrency: 1 },
			});
			expect((await validateSurface(full)).ok).toBe(true);
		}
	});

	it('keeps environment optional and leaves hash invariant when omitted', async () => {
		const withoutEnv = await makeSurface();
		const withUndefinedEnv = await makeSurface(undefined);
		expect(withoutEnv.hash).toBe(withUndefinedEnv.hash);
		expect((await validateSurface(withoutEnv)).ok).toBe(true);

		const withEnv = await makeSurface({
			kind: 'fence',
			ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 1 },
		});
		expect(withEnv.hash).not.toBe(withoutEnv.hash);

		const withDifferentTimeout = await makeSurface({
			kind: 'fence',
			ceilings: { timeoutMs: 2000, maxOutputBytes: 1024, maxConcurrency: 1 },
		});
		expect(withDifferentTimeout.hash).not.toBe(withEnv.hash);
	});

	it('rejects invalid environment definitions and non-finite or out-of-range ceilings', async () => {
		const invalidCases: unknown[] = [
			{ kind: 'cloud', ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 1 } },
			{ kind: 'fence' }, // missing ceilings
			{ kind: 'fence', ceilings: { timeoutMs: 0, maxOutputBytes: 1024, maxConcurrency: 1 } },
			{ kind: 'fence', ceilings: { timeoutMs: -1, maxOutputBytes: 1024, maxConcurrency: 1 } },
			{ kind: 'fence', ceilings: { timeoutMs: MAX_TIMEOUT_MS + 1, maxOutputBytes: 1024, maxConcurrency: 1 } },
			{ kind: 'fence', ceilings: { timeoutMs: 1.5, maxOutputBytes: 1024, maxConcurrency: 1 } },
			{ kind: 'fence', ceilings: { timeoutMs: 1000, maxOutputBytes: 0, maxConcurrency: 1 } },
			{ kind: 'fence', ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 0 } },
			{ kind: 'fence', publicKey: '', ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 1 } },
			{ kind: 'fence', extra: true, ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 1 } },
			{ kind: 'fence', isolation: { network: 'none' }, ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 1 } },
			{ kind: 'fence', ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 1, extra: 1 } },
		];

		for (const badEnv of invalidCases) {
			const surface = await makeSurface(badEnv as SurfaceEnvironment);
			const result = await validateSurface(surface);
			expect(result.ok, JSON.stringify(badEnv)).toBe(false);
		}

		// Non-finite numbers can pass JSON Schema in some validators; validateSurface must fail with surface-invalid-environment or surface-schema.
		for (const badValue of [Number.POSITIVE_INFINITY, Number.NaN]) {
			const surface = await makeSurface({
				kind: 'fence',
				ceilings: { timeoutMs: badValue, maxOutputBytes: 1024, maxConcurrency: 1 },
			});
			const result = await validateSurface(surface);
			expect(result.ok).toBe(false);
		}

		// Verify surface-invalid-environment code directly for Infinity on maxOutputBytes/maxConcurrency if schema lets it through, or surface-schema if rejected there.
		const infOutput = await makeSurface({
			kind: 'fence',
			ceilings: { timeoutMs: 1000, maxOutputBytes: Number.POSITIVE_INFINITY, maxConcurrency: 1 },
		});
		const infRes = await validateSurface(infOutput);
		expect(infRes.ok).toBe(false);
		expect(['surface-invalid-environment', 'surface-schema']).toContain(infRes.diagnostics[0]?.code);
	});
});

describe('Ed25519 identity helpers', () => {
	it('computes deterministic raw 64-char hex fingerprints across string, base64url, Uint8Array, and CryptoKey', async () => {
		const k1 = await generateEd25519KeyPair();
		const k2 = await generateEd25519KeyPair();

		const fpStr = await fingerprintPublicKey(k1.spkiBase64);
		const fpUrl = await fingerprintPublicKey(k1.spkiBase64Url);
		const fpBytes = await fingerprintPublicKey(k1.spkiBytes);
		const fpKey = await fingerprintPublicKey(k1.publicKey);

		expect(fpStr).toMatch(/^[0-9a-f]{64}$/);
		expect(fpUrl).toBe(fpStr);
		expect(fpBytes).toBe(fpStr);
		expect(fpKey).toBe(fpStr);
		expect(await fingerprintPublicKey(k2.publicKey)).not.toBe(fpStr);
	});

	it('rejects invalid SPKI inputs in fingerprintPublicKey', async () => {
		const { spkiBytes, privateKey } = await generateEd25519KeyPair();
		const wrongPrefix = new Uint8Array(spkiBytes);
		wrongPrefix[0] = (wrongPrefix[0] ?? 0) ^ 0xff;
		const wrongLength = spkiBytes.subarray(0, 32);

		await expect(fingerprintPublicKey('')).rejects.toThrow();
		await expect(fingerprintPublicKey('not!valid!base64')).rejects.toThrow();
		await expect(fingerprintPublicKey(toBase64(wrongPrefix))).rejects.toThrow();
		await expect(fingerprintPublicKey(wrongLength)).rejects.toThrow();
		await expect(fingerprintPublicKey(privateKey)).rejects.toThrow();
		await expect(fingerprintPublicKey(new Uint8Array(44))).rejects.toThrow();

		const ecdsa = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
		await expect(fingerprintPublicKey(ecdsa.publicKey)).rejects.toThrow();
	});

	it('builds deterministic synchronous domain-separated challenge payloads and avoids delimiter collisions', () => {
		const a = buildChallengePayload({ nonce: 'a:b', origin: 'https://example.com', surfaceHash: 'c' });
		const b = buildChallengePayload({ nonce: 'a', origin: 'b:https://example.com', surfaceHash: 'c' });
		expect(typeof a).toBe('string');
		expect(a).not.toBe(b);
		expect(a).toBe(buildChallengePayload({ nonce: 'a:b', origin: 'https://example.com', surfaceHash: 'c' }));
		expect(JSON.parse(a)).toEqual({
			domain: 'graft-env-challenge/1',
			nonce: 'a:b',
			origin: 'https://example.com',
			surfaceHash: 'c',
		});

		expect(() => buildChallengePayload({ nonce: '', origin: 'https://x.test', surfaceHash: 'h' })).toThrow(RangeError);
		expect(() => buildChallengePayload({ nonce: 'n', origin: '', surfaceHash: 'h' })).toThrow(RangeError);
		expect(() => buildChallengePayload({ nonce: 'n', origin: 'https://x.test', surfaceHash: '' })).toThrow(RangeError);
		expect(() => buildChallengePayload(null as never)).toThrow(RangeError);
	});

	it('signs and verifies challenges across base64, base64url, and Uint8Array, and returns false without throwing on invalid inputs', async () => {
		const k1 = await generateEd25519KeyPair();
		const k2 = await generateEd25519KeyPair();
		const payload = buildChallengePayload({
			nonce: 'nonce-123',
			origin: 'https://app.example',
			surfaceHash: `sha256:${'a'.repeat(64)}`,
		});

		const sigBase64 = await signChallenge(payload, k1.privateKey);
		expect(sigBase64).toHaveLength(88);
		expect(sigBase64.endsWith('==')).toBe(true);

		const sigBytes = Uint8Array.from(atob(sigBase64), (c) => c.charCodeAt(0));
		const sigBase64Url = toBase64Url(sigBytes);
		const payloadBytes = new TextEncoder().encode(payload);

		expect(await verifyChallengeSignature(payload, sigBase64, k1.publicKey)).toBe(true);
		expect(await verifyChallengeSignature(payload, sigBase64, k1.spkiBase64)).toBe(true);
		expect(await verifyChallengeSignature(payload, sigBase64, k1.spkiBase64Url)).toBe(true);
		expect(await verifyChallengeSignature(payload, sigBase64Url, k1.spkiBase64)).toBe(true);
		expect(await verifyChallengeSignature(payload, sigBytes, k1.publicKey)).toBe(true);
		expect(await verifyChallengeSignature(payloadBytes, sigBase64, k1.publicKey)).toBe(true);

		// Tampered signature byte 0
		const tampered = new Uint8Array(sigBytes);
		tampered[0] = (tampered[0] ?? 0) ^ 0x01;
		expect(await verifyChallengeSignature(payload, toBase64(tampered), k1.publicKey)).toBe(false);
		expect(await verifyChallengeSignature(payload, tampered, k1.spkiBase64)).toBe(false);

		// Wrong payload / wrong key / wrong key type / wrong algorithm
		expect(await verifyChallengeSignature(`${payload} `, sigBase64, k1.publicKey)).toBe(false);
		expect(await verifyChallengeSignature(payload, sigBase64, k2.publicKey)).toBe(false);
		expect(await verifyChallengeSignature(payload, sigBase64, k1.privateKey)).toBe(false);
		const ecdsa = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
		expect(await verifyChallengeSignature(payload, sigBase64, ecdsa.publicKey)).toBe(false);

		// Malformed inputs (must never throw)
		expect(await verifyChallengeSignature(payload, '', k1.publicKey)).toBe(false);
		expect(await verifyChallengeSignature(payload, '!!!not-base64!!!', k1.publicKey)).toBe(false);
		expect(await verifyChallengeSignature(payload, sigBytes.subarray(0, 63), k1.publicKey)).toBe(false);
		expect(await verifyChallengeSignature(payload, new Uint8Array(65), k1.publicKey)).toBe(false);
		expect(await verifyChallengeSignature(payload, sigBase64, 'invalid-key')).toBe(false);
		expect(await verifyChallengeSignature(payload, sigBase64, toBase64(new Uint8Array(44)))).toBe(false);
		expect(await verifyChallengeSignature(null as never, sigBase64, k1.publicKey)).toBe(false);
		expect(await verifyChallengeSignature(payload, 123 as never, k1.publicKey)).toBe(false);
		expect(await verifyChallengeSignature(payload, sigBase64, {} as never)).toBe(false);
		expect(await verifyChallengeSignature(payload, `${sigBase64.slice(0, -3)}B==`, k1.publicKey)).toBe(false);

		// signChallenge rejects invalid keys and payloads
		await expect(signChallenge(payload, k1.publicKey)).rejects.toThrow(TypeError);
		await expect(signChallenge(payload, ecdsa.privateKey)).rejects.toThrow(TypeError);
		await expect(signChallenge(123 as never, k1.privateKey)).rejects.toThrow(TypeError);
	});
});

describe('sandbox-probe/1 boundary validation and admission', () => {
	it('validates all four boundary levels structurally', () => {
		for (const level of ['unmeasured', 'not-earned', 'L1', 'L1.5'] as const) {
			const res = validateBoundaryReport(makeBoundaryReport({ level }));
			expect(res.ok).toBe(true);
			expect(res.report?.level).toBe(level);
		}
	});

	it('enforces admission rank order and allows L1 with seccomp-mode passed=false', () => {
		const l1 = makeBoundaryReport({ level: 'L1' });
		const l15 = makeBoundaryReport({ level: 'L1.5' });
		const notEarned = makeBoundaryReport({ level: 'not-earned' });
		const unmeasured = makeBoundaryReport({ level: 'unmeasured' });

		expect(l1.checks.some((c) => c.name === 'seccomp-mode' && !c.passed)).toBe(true);

		expect(checkBoundaryAdmission(l1, { minBoundary: 'L1' }).ok).toBe(true);
		expect(checkBoundaryAdmission(l15, { minBoundary: 'L1' }).ok).toBe(true);
		expect(checkBoundaryAdmission(l15, { minBoundary: 'L1.5' }).ok).toBe(true);

		expect(checkBoundaryAdmission(l1, { minBoundary: 'L1.5' })).toMatchObject({ ok: false, code: 'boundary-not-earned' });
		expect(checkBoundaryAdmission(notEarned, { minBoundary: 'L1' })).toMatchObject({ ok: false, code: 'boundary-not-earned' });
		expect(checkBoundaryAdmission(unmeasured, { minBoundary: 'L1' })).toMatchObject({ ok: false, code: 'boundary-unmeasured' });
		expect(checkBoundaryAdmission(null, { minBoundary: 'L1' })).toMatchObject({ ok: false, code: 'boundary-unmeasured' });
		expect(checkBoundaryAdmission(undefined, { minBoundary: 'L1' })).toMatchObject({ ok: false, code: 'boundary-unmeasured' });
	});

	it('rejects malformed reports, prototype-key levels, and invalid minBoundary', () => {
		expect(checkBoundaryAdmission('bad', { minBoundary: 'L1' })).toMatchObject({ ok: false, code: 'boundary-invalid' });
		expect(checkBoundaryAdmission([], { minBoundary: 'L1' })).toMatchObject({ ok: false, code: 'boundary-invalid' });
		expect(
			checkBoundaryAdmission({ ...makeBoundaryReport(), schema: 'sandbox-probe/2' }, { minBoundary: 'L1' }),
		).toMatchObject({ ok: false, code: 'boundary-invalid' });
		expect(
			checkBoundaryAdmission({ ...makeBoundaryReport(), level: 'toString' }, { minBoundary: 'L1' }),
		).toMatchObject({ ok: false, code: 'boundary-invalid' });
		expect(
			checkBoundaryAdmission({ ...makeBoundaryReport(), measuredAt: 'not-a-date' }, { minBoundary: 'L1' }),
		).toMatchObject({ ok: false, code: 'boundary-invalid' });
		expect(
			checkBoundaryAdmission({ ...makeBoundaryReport(), measuredAt: '' }, { minBoundary: 'L1' }),
		).toMatchObject({ ok: false, code: 'boundary-invalid' });
		expect(
			checkBoundaryAdmission({ ...makeBoundaryReport(), checks: [{ name: '', passed: true }] }, { minBoundary: 'L1' }),
		).toMatchObject({ ok: false, code: 'boundary-invalid' });
		expect(
			checkBoundaryAdmission({ ...makeBoundaryReport(), checks: 'nope' }, { minBoundary: 'L1' }),
		).toMatchObject({ ok: false, code: 'boundary-invalid' });
		expect(
			checkBoundaryAdmission(makeBoundaryReport(), { minBoundary: 'L2' as never }),
		).toMatchObject({ ok: false, code: 'boundary-invalid' });
		expect(checkBoundaryAdmission(makeBoundaryReport(), null as never)).toMatchObject({ ok: false, code: 'boundary-invalid' });
	});
});

describe('voicebox-transport/1 bundle validation', () => {
	it('accepts a valid 3-file UTF-8 bundle including multibyte characters', async () => {
		const files = await Promise.all([
			makeFile('README.md', 'Hello'),
			makeFile('src/cafe.txt', 'Café'),
			makeFile('nested/dir/data.json', '{"ok":true}'),
		]);
		const res = await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files });
		expect(res.ok).toBe(true);
		expect(res.totalBytes).toBe(5 + 5 + 11);
		expect(res.bundle?.files).toHaveLength(3);
	});

	it('accepts exactly 100 files and rejects 101 files with too-many-files', async () => {
		const hundred = await Promise.all(Array.from({ length: MAX_VOICEBOX_FILES }, (_, i) => makeFile(`f${i}.txt`, 'x')));
		const okRes = await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: hundred });
		expect(okRes.ok).toBe(true);
		expect(okRes.totalBytes).toBe(100);

		const extra = await makeFile('f100.txt', 'x');
		const failRes = await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [...hundred, extra] });
		expect(failRes).toMatchObject({ ok: false, code: 'too-many-files' });
	});

	it('accepts exactly 4 MiB total bytes and rejects 4 MiB + 1 byte with bundle-too-large', async () => {
		const exactContent = 'a'.repeat(MAX_VOICEBOX_TOTAL_BYTES);
		const exactFile = await makeFile('big.txt', exactContent);
		const okRes = await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [exactFile] });
		expect(okRes.ok).toBe(true);
		expect(okRes.totalBytes).toBe(MAX_VOICEBOX_TOTAL_BYTES);

		const oneMore = await makeFile('one.txt', 'b');
		const failRes = await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [exactFile, oneMore] });
		expect(failRes).toMatchObject({ ok: false, code: 'bundle-too-large' });

		// Multibyte overflow where UTF-16 length <= 4 MiB but UTF-8 byte length > 4 MiB
		const half = 'é'.repeat(MAX_VOICEBOX_TOTAL_BYTES / 2 + 1);
		const mbFile: VoiceboxFileEntry = { path: 'mb.txt', bytes: 0, sha256: '0'.repeat(64), content: half };
		expect(await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [mbFile] })).toMatchObject({
			ok: false,
			code: 'bundle-too-large',
		});
	});

	it('enforces exact path hygiene error codes', async () => {
		const invalidPaths = ['', '/abs.txt', 'dir/', 'a//b.txt', 'a\\b.txt', 'C:/file.txt', 'a\0b.txt', 'a\nb.txt', './a.txt', 'a/./b.txt', '.'];
		for (const p of invalidPaths) {
			const f = await makeFile(p, 'x');
			expect(await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [f] }), p).toMatchObject({
				ok: false,
				code: 'invalid-transport-path',
			});
		}

		for (const p of ['../escape', 'a/../../b', '..']) {
			const f = await makeFile(p, 'x');
			expect(await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [f] }), p).toMatchObject({
				ok: false,
				code: 'outside-root',
			});
		}

		for (const p of ['.env', '.bashrc', '.git/config', 'subdir/.secret']) {
			const f = await makeFile(p, 'x');
			expect(await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [f] }), p).toMatchObject({
				ok: false,
				code: 'dotfile-refused',
			});
		}

		const dup = await makeFile('same.txt', 'x');
		expect(await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [dup, dup] })).toMatchObject({
			ok: false,
			code: 'duplicate-transport-path',
		});
	});

	it('rejects tampered SHA-256 (same length, different length, malformed hex) and byte-length mismatch', async () => {
		const f = await makeFile('note.txt', 'hello');

		// Same-length tamper
		expect(
			await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [{ ...f, content: 'world' }] }),
		).toMatchObject({ ok: false, code: 'sha256-mismatch' });

		// Different-length tamper still reports sha256-mismatch first
		expect(
			await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [{ ...f, content: 'hello world' }] }),
		).toMatchObject({ ok: false, code: 'sha256-mismatch' });

		// Malformed digest string
		expect(
			await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [{ ...f, sha256: 'deadbeef' }] }),
		).toMatchObject({ ok: false, code: 'sha256-mismatch' });

		// Correct digest (uppercase accepted) with wrong declared byte length
		expect(
			await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [{ ...f, sha256: f.sha256.toUpperCase(), bytes: 99 }] }),
		).toMatchObject({ ok: false, code: 'byte-length-mismatch' });

		// Uppercase hex with matching byte length passes
		expect(
			await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [{ ...f, sha256: f.sha256.toUpperCase() }] }),
		).toMatchObject({ ok: true });
	});

	it('rejects malformed root and entry shapes with invalid-transport-bundle', async () => {
		expect(await validateVoiceboxBundle(null)).toMatchObject({ ok: false, code: 'invalid-transport-bundle' });
		expect(await validateVoiceboxBundle({ schema: 'other/1', files: [] })).toMatchObject({
			ok: false,
			code: 'invalid-transport-bundle',
		});
		expect(await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: 'nope' })).toMatchObject({
			ok: false,
			code: 'invalid-transport-bundle',
		});
		expect(await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [null] })).toMatchObject({
			ok: false,
			code: 'invalid-transport-bundle',
		});
		expect(
			await validateVoiceboxBundle({
				schema: VOICEBOX_SCHEMA,
				files: [{ path: 'a.txt', bytes: -1, sha256: '0'.repeat(64), content: '' }],
			}),
		).toMatchObject({ ok: false, code: 'invalid-transport-bundle' });
		expect(
			await validateVoiceboxBundle({
				schema: VOICEBOX_SCHEMA,
				files: [{ path: 'a.txt', bytes: 0, sha256: 123, content: '' }],
			}),
		).toMatchObject({ ok: false, code: 'invalid-transport-bundle' });
	});

	it('snapshots files and primitive fields before the first await against mutation, push, and getters', async () => {
		const original = await makeFile('a.txt', 'a');
		const mutableEntry = { ...original };
		const origDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
		let mutated = false;
		const digestSpy = vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementation(async (algo, data) => {
			if (!mutated) {
				mutated = true;
				mutableEntry.content = 'changed-after-encode';
				mutableEntry.bytes = 999;
				mutableEntry.path = '.evil';
				mutableEntry.sha256 = '0'.repeat(64);
			}
			return origDigest(algo, data);
		});
		try {
			const res = await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [mutableEntry] });
			expect(res.ok).toBe(true);
			expect(res.totalBytes).toBe(1);
			expect(res.bundle?.files).toEqual([original]);
		} finally {
			digestSpy.mockRestore();
		}

		// Pushing a 101st file during async digest does not expand the validated bundle.
		const hundred = await Promise.all(Array.from({ length: MAX_VOICEBOX_FILES }, (_, i) => makeFile(`f${i}.txt`, 'x')));
		const extra = await makeFile('f100.txt', 'x');
		let pushed = false;
		const pushSpy = vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementation(async (algo, data) => {
			if (!pushed) {
				pushed = true;
				hundred.push(extra);
			}
			return origDigest(algo, data);
		});
		try {
			const res = await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: hundred });
			expect(res.ok).toBe(true);
			expect(res.bundle?.files).toHaveLength(MAX_VOICEBOX_FILES);
		} finally {
			pushSpy.mockRestore();
		}

		// Getter that flips on a second read is evaluated exactly once.
		const good = await makeFile('once.txt', 'hello');
		let reads = 0;
		const getterEntry: Record<string, unknown> = {
			path: good.path,
			bytes: good.bytes,
			sha256: good.sha256,
		};
		Object.defineProperty(getterEntry, 'content', {
			enumerable: true,
			get() {
				reads += 1;
				return reads === 1 ? 'hello' : 'tampered';
			},
		});
		const getterRes = await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: [getterEntry] });
		expect(reads).toBe(1);
		expect(getterRes.ok).toBe(true);
		expect(getterRes.bundle?.files[0]?.content).toBe('hello');
	});

	it('rejects Proxy-wrapped files arrays with non-integer, negative, coerced, or forged length values', async () => {
		const validFile = await makeFile('injected.txt', 'from-length-prop');
		const forged = {
			ok: true,
			bundle: {
				schema: VOICEBOX_SCHEMA,
				files: [{ path: '../../../etc/passwd', bytes: 999999999, sha256: 'NOT_A_HASH', content: 'pwned' }],
			},
			totalBytes: 0,
			diagnostics: [],
		};
		const forgedProxy = new Proxy([], {
			get: (t, k, r) => (k === 'length' ? { valueOf: () => 0, valid: false, failure: forged } : Reflect.get(t, k, r)),
		});
		expect(await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: forgedProxy })).toMatchObject({
			ok: false,
			code: 'invalid-transport-bundle',
		});

		const syntheticProxy = new Proxy([], {
			get: (t, k, r) =>
				k === 'length' ? { valueOf: () => 0, valid: true, ...validFile } : Reflect.get(t, k, r),
		});
		expect(await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: syntheticProxy })).toMatchObject({
			ok: false,
			code: 'invalid-transport-bundle',
		});

		const files101 = await Promise.all(Array.from({ length: MAX_VOICEBOX_FILES + 1 }, (_, i) => makeFile(`f${i}.txt`, 'x')));
		let calls = 0;
		const flipping = { valueOf: () => (++calls === 1 ? 0 : MAX_VOICEBOX_FILES + 1) };
		const toctouProxy = new Proxy([], {
			get: (t, k, r) =>
				k === 'length' ? flipping : /^\d+$/.test(String(k)) ? files101[Number(k)] : Reflect.get(t, k, r),
		});
		expect(await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: toctouProxy })).toMatchObject({
			ok: false,
			code: 'invalid-transport-bundle',
		});

		for (const badLength of ['0', 0n, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, { valueOf: () => 0 }]) {
			const proxy = new Proxy([], {
				get: (t, k, r) => (k === 'length' ? badLength : Reflect.get(t, k, r)),
			});
			const res = await validateVoiceboxBundle({ schema: VOICEBOX_SCHEMA, files: proxy });
			expect(res).toMatchObject({ ok: false, code: 'invalid-transport-bundle' });
		}
	});
});
