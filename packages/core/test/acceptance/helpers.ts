import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import * as core from '../../src/index.ts';
import * as runtime from '../../src/runtime.ts';
import type { Build, Capability, Check, Diagnostic, JsonSchema, Sandbox, Spec, Surface, UiFormat, Validator } from '../../src/index.ts';

/**
 * Shared opaque-box acceptance helpers for @swissspidy/graft-core.
 *
 * Imports strictly from public package entrypoints (`../../src/index.ts` and
 * `../../src/runtime.ts`) and `schemas/*.schema.json`.
 * Every unresolved contract export fails loudly via Vitest assertions rather
 * than substituting dummy or fake implementations.
 */

const subtle = globalThis.crypto?.subtle ?? webcrypto.subtle;

export interface CapabilityGuards {
	cooldownMs?: number;
	rateLimit?: { maxCalls: number; windowMs: number };
	userActivation?: boolean;
	previewable?: boolean;
	timeoutMs?: number;
	maxOutputBytes?: number;
	maxConcurrency?: number;
}

export interface GuardCheckContext {
	now?: number;
	userActivated?: boolean;
	preview?: boolean;
	isPreview?: boolean;
	readOnly?: boolean;
}

export interface GuardTracker {
	checkGuards(key: string, guards: CapabilityGuards | undefined, context?: GuardCheckContext): unknown;
	acquireConcurrency(key: string, maxConcurrency: number): unknown;
	releaseConcurrency(key: string): void;
}

export type CreateGuardTrackerFn = (options?: { now?: () => number }) => GuardTracker;

export type EnforceCeilingsFn = <T>(
	fn: (signal?: AbortSignal) => Promise<T> | T,
	ceilings: { timeoutMs?: number; maxOutputBytes?: number },
) => Promise<T>;

export type EnvironmentKind = 'browser' | 'fence' | 'client-native' | 'remote';

export interface SurfaceEnvironment {
	kind: EnvironmentKind;
	publicKey?: string;
	isolation?: {
		network: 'none' | 'same-origin' | 'restricted' | 'unrestricted';
		filesystem: 'none' | 'scoped' | 'unrestricted';
	};
	ceilings: {
		timeoutMs: number;
		maxOutputBytes: number;
		maxConcurrency: number;
	};
}

export interface ProbeCheck {
	name: string;
	passed: boolean;
	detail?: string;
}

export type BoundaryLevel = 'unmeasured' | 'not-earned' | 'L1' | 'L1.5';

export interface BoundaryReport {
	schema: 'sandbox-probe/1';
	level: BoundaryLevel;
	filesystem: string;
	processes: string;
	network: string;
	syscalls: string;
	measuredAt: string;
	checks: ProbeCheck[];
}

export interface VoiceboxFileEntry {
	path: string;
	bytes: number;
	sha256: string;
	content: string;
}

export interface VoiceboxBundle {
	schema: 'voicebox-transport/1';
	files: VoiceboxFileEntry[];
}

export interface BridgeCallStep {
	as: string;
	call: string;
	input?: unknown;
}

export interface BridgeMethod {
	description: string;
	input: JsonSchema;
	output: JsonSchema;
	calls: BridgeCallStep[];
	return: unknown;
	guards?: Pick<CapabilityGuards, 'cooldownMs' | 'rateLimit' | 'userActivation'>;
}

export interface BridgeBuildUi {
	protocol: 'graft-bridge/1.0';
	catalogId: 'graft:bridge';
	methods: Record<string, BridgeMethod>;
}

export interface BridgeInvokeRuntime {
	call(capability: string, input: unknown): Promise<unknown>;
	now?: () => number;
	userActivated?: boolean;
	can?: (scope: string, on?: unknown) => boolean;
}

export interface BridgeBuildFormat extends UiFormat {
	invoke?: (build: Build, method: string, input: Record<string, unknown>, rt: BridgeInvokeRuntime) => Promise<unknown>;
}

export type ExtendedCapability = Capability & { guards?: CapabilityGuards };
export type ExtendedSurface = Surface & {
	capabilities: Record<string, ExtendedCapability>;
	environment?: SurfaceEnvironment;
};

export interface TestClock {
	now(): number;
	advance(ms: number): number;
	set(ms: number): void;
}

export function createTestClock(startMs = 1_700_000_000_000): TestClock {
	let current = startMs;
	return {
		now: () => current,
		advance: (ms: number) => {
			current += ms;
			return current;
		},
		set: (ms: number) => {
			current = ms;
		},
	};
}

/** Fails loudly if an expected frozen symbol is missing from `@swissspidy/graft-core`. */
export function requireCoreExport<T>(name: string): T {
	const value = (core as Record<string, unknown>)[name];
	expect(typeof value, `Expected @swissspidy/graft-core to export function "${name}"`).toBe('function');
	return value as T;
}

/** Fails loudly if an expected frozen symbol is missing from `@swissspidy/graft-core/runtime`. */
export function requireRuntimeExport<T>(name: string): T {
	const value = (runtime as Record<string, unknown>)[name];
	expect(typeof value, `Expected @swissspidy/graft-core/runtime to export function "${name}"`).toBe('function');
	return value as T;
}

const BRIDGE_PROBE_BUILD = {
	ui: {
		protocol: 'graft-bridge/1.0',
		catalogId: 'graft:bridge',
		methods: {},
	},
};

function isBridgeFormatCandidate(value: unknown): value is BridgeBuildFormat {
	if (typeof value !== 'object' || value === null) {
		return false;
	}
	const candidate = value as Partial<BridgeBuildFormat>;
	if (typeof candidate.handles !== 'function' || typeof candidate.validate !== 'function' || typeof candidate.refs !== 'function') {
		return false;
	}
	try {
		return candidate.handles(BRIDGE_PROBE_BUILD) === true;
	} catch {
		return false;
	}
}

/**
 * Resolves the public `graft-bridge/1.0` BuildFormat from `@swissspidy/graft-core`.
 * Fails loudly when no format object or factory is exported.
 */
export function resolveBridgeFormat(host = 'chrome'): BridgeBuildFormat {
	for (const [name, exported] of Object.entries(core as Record<string, unknown>)) {
		if (isBridgeFormatCandidate(exported)) {
			return exported;
		}
		if (typeof exported === 'function' && /bridge/i.test(name) && /format/i.test(name)) {
			const fn = exported as (...args: unknown[]) => unknown;
			for (const args of [[host], [{ host }], []] as unknown[][]) {
				try {
					const produced = fn(...args);
					if (isBridgeFormatCandidate(produced)) {
						return produced;
					}
				} catch {
					// Try next calling convention.
				}
			}
		}
	}
	expect.fail('Expected @swissspidy/graft-core to export a graft-bridge/1.0 BuildFormat or format factory.');
	throw new Error('Expected @swissspidy/graft-core to export a graft-bridge/1.0 BuildFormat or format factory.');
}

/** Minimal stub UiFormat for pure Contract 1 trigger build validation (zero M4 coupling). */
export function makeMinimalUiFormat(host = 'chrome'): UiFormat {
	return {
		name: 'MinimalAcceptanceFormat',
		host,
		handles: (build: unknown) =>
			typeof build === 'object' &&
			build !== null &&
			typeof (build as { ui?: { protocol?: unknown } }).ui?.protocol === 'string',
		validate: () => [],
		refs: () => ({ capabilities: [], scopes: [], catalog: {} }),
		snapshot: () => ({ texts: [], tables: [], actions: [] }),
		migrate: () => undefined,
		slotPropsUsed: () => [],
	};
}

/** Collects all non-empty structured error codes from an Error, Diagnostic[], or result object. */
export function collectErrorCodes(value: unknown): string[] {
	const codes: string[] = [];
	const pushIfCode = (raw: unknown) => {
		if (typeof raw === 'string' && raw.length > 0 && !codes.includes(raw)) {
			codes.push(raw);
		}
	};
	if (value instanceof Error) {
		pushIfCode((value as Error & { code?: unknown }).code);
		return codes;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			for (const c of collectErrorCodes(item)) {
				pushIfCode(c);
			}
		}
		return codes;
	}
	if (typeof value === 'object' && value !== null) {
		const record = value as Record<string, unknown>;
		pushIfCode(record.code);
		if (Array.isArray(record.diagnostics)) {
			for (const diag of record.diagnostics) {
				for (const c of collectErrorCodes(diag)) {
					pushIfCode(c);
				}
			}
		}
		if (Array.isArray(record.errors)) {
			for (const err of record.errors) {
				for (const c of collectErrorCodes(err)) {
					pushIfCode(c);
				}
			}
		}
	}
	return codes;
}

/** Extracts the first refusal code from a returned refusal object, Diagnostic[], or thrown Error. */
export function extractErrorCode(value: unknown): string | undefined {
	return collectErrorCodes(value)[0];
}

function isStructuredRefusal(value: unknown): boolean {
	if (value instanceof Error) {
		return collectErrorCodes(value).length > 0;
	}
	if (Array.isArray(value)) {
		return collectErrorCodes(value).length > 0;
	}
	if (typeof value === 'object' && value !== null) {
		const record = value as Record<string, unknown>;
		if (record.ok === false || record.valid === false || record.admitted === false) {
			return true;
		}
		return collectErrorCodes(record).length > 0;
	}
	return false;
}

export type NormalizedBoundaryValidator = (report: BoundaryReport, minBoundary: 'L1' | 'L1.5') => Promise<unknown>;

/**
 * Resolves the public `sandbox-probe/1` BoundaryReport admission function from
 * `@swissspidy/graft-core`. Prioritizes admission functions ahead of schema-only
 * `validateBoundaryReport`, and probes both `(report, { minBoundary })` and
 * `(report, minBoundary)` calling conventions requiring an `L1.5` positive control
 * alongside `L1` vs `L1.5` (with `not-earned` fallback so mutants ignoring `L1.5`
 * remain killable and fail-closed rank tables bind the right signature).
 */
export async function resolveBoundaryValidator(): Promise<NormalizedBoundaryValidator> {
	const preferred = [
		'checkBoundaryAdmission',
		'admitBoundary',
		'checkBoundary',
		'evaluateBoundary',
		'verifyBoundaryAdmission',
		'validateBoundary',
		'validateBoundaryReport',
		'verifyBoundaryReport',
	];
	const exportsMap = core as Record<string, unknown>;
	const candidates: Array<(...args: unknown[]) => unknown> = [];
	const seen = new Set<unknown>();
	for (const name of preferred) {
		const fn = exportsMap[name];
		if (typeof fn === 'function' && !seen.has(fn)) {
			seen.add(fn);
			candidates.push(fn as (...args: unknown[]) => unknown);
		}
	}
	for (const [name, value] of Object.entries(exportsMap)) {
		if (typeof value === 'function' && /boundary/i.test(name) && !seen.has(value)) {
			seen.add(value);
			candidates.push(value as (...args: unknown[]) => unknown);
		}
	}
	if (candidates.length === 0) {
		expect.fail('Expected @swissspidy/graft-core to export a sandbox-probe/1 BoundaryReport validation/admission function.');
		throw new Error('Expected @swissspidy/graft-core to export a sandbox-probe/1 BoundaryReport validation/admission function.');
	}

	const probeCall = async (
		fn: (...args: unknown[]) => unknown,
		report: BoundaryReport,
		minBoundary: 'L1' | 'L1.5',
		style: 'options' | 'string',
	): Promise<'refused' | 'allowed' | 'type-error'> => {
		try {
			const res = await (style === 'options' ? fn(report, { minBoundary }) : fn(report, minBoundary));
			return isStructuredRefusal(res) ? 'refused' : 'allowed';
		} catch (error) {
			if (collectErrorCodes(error).length > 0) {
				return 'refused';
			}
			return 'type-error';
		}
	};

	const l15Report = makeBoundaryReport({ level: 'L1.5' });
	const l1Report = makeBoundaryReport({ level: 'L1' });
	const notEarnedReport = makeBoundaryReport({ level: 'not-earned' });

	// Pass 1: find an admission candidate admitting L1.5 and rejecting L1 under minBoundary 'L1.5'.
	for (const fn of candidates) {
		for (const style of ['options', 'string'] as const) {
			if (
				(await probeCall(fn, l15Report, 'L1.5', style)) === 'allowed' &&
				(await probeCall(fn, l1Report, 'L1.5', style)) === 'refused'
			) {
				return async (report, minBoundary) => (style === 'options' ? await fn(report, { minBoundary }) : await fn(report, minBoundary));
			}
		}
	}

	// Pass 2: fallback to admitting L1.5 and rejecting 'not-earned' under 'L1' (keeps L1.5-ignoring mutants killable!).
	for (const fn of candidates) {
		for (const style of ['options', 'string'] as const) {
			if (
				(await probeCall(fn, l15Report, 'L1', style)) === 'allowed' &&
				(await probeCall(fn, notEarnedReport, 'L1', style)) === 'refused'
			) {
				return async (report, minBoundary) => (style === 'options' ? await fn(report, { minBoundary }) : await fn(report, minBoundary));
			}
		}
	}

	// Pass 3: fallback to first candidate so always-allowing or always-refusing mutants fail loudly in assertions.
	const first = candidates[0]!;
	return async (report, minBoundary) => await first(report, { minBoundary });
}

/** Resolves a public `voicebox-transport/1` bundle validator from `@swissspidy/graft-core`. */
export function resolveVoiceboxValidator(): (...args: unknown[]) => unknown {
	const preferred = [
		'validateVoiceboxBundle',
		'validateTransportBundle',
		'validateTransferBundle',
		'validateFileBundle',
		'checkVoiceboxBundle',
	];
	const exportsMap = core as Record<string, unknown>;
	for (const name of preferred) {
		if (typeof exportsMap[name] === 'function') {
			return exportsMap[name] as (...args: unknown[]) => unknown;
		}
	}
	for (const [name, value] of Object.entries(exportsMap)) {
		if (typeof value === 'function' && name !== 'createBundle' && /(voicebox|transport|transfer)/i.test(name)) {
			return value as (...args: unknown[]) => unknown;
		}
	}
	expect.fail('Expected @swissspidy/graft-core to export a voicebox-transport/1 bundle validation function.');
	throw new Error('Expected @swissspidy/graft-core to export a voicebox-transport/1 bundle validation function.');
}

export interface ResolvedChallengeSigners {
	buildChallengePayload: (...args: unknown[]) => unknown;
	sign: (payload: unknown, privateKey: webcrypto.CryptoKey) => Promise<string | Uint8Array>;
	verify: (
		payload: unknown,
		signature: string | Uint8Array,
		publicKeySpkiBase64: string,
		publicKeyCryptoKey?: webcrypto.CryptoKey,
	) => Promise<boolean>;
}

/**
 * Resolves `buildChallengePayload`, `signChallenge`, and `verifyChallengeSignature`,
 * adapting both payload-first `(payload, key)` and Web Crypto key-first `(key, payload)`
 * parameter orders cleanly without masking always-true or always-false mutants.
 */
export async function resolveChallengeSigners(): Promise<ResolvedChallengeSigners> {
	const buildChallengePayload = requireCoreExport<(...args: unknown[]) => unknown>('buildChallengePayload');
	const rawSign = requireCoreExport<(...args: unknown[]) => Promise<string | Uint8Array>>('signChallenge');
	const rawVerify = requireCoreExport<(...args: unknown[]) => Promise<boolean>>('verifyChallengeSignature');

	const probePair = await generateTestEd25519KeyPair();
	const probePayload = buildChallengePayload({
		nonce: 'probe-sig-order-001',
		origin: 'http://127.0.0.1:4499',
		surfaceHash: `sha256:${'c'.repeat(64)}`,
	});

	let signOrder: 'payload-first' | 'key-first' = 'payload-first';
	let probeSig: string | Uint8Array;
	try {
		probeSig = await rawSign(probePayload, probePair.privateKey);
		signOrder = 'payload-first';
	} catch {
		probeSig = await rawSign(probePair.privateKey, probePayload);
		signOrder = 'key-first';
	}

	const sign: ResolvedChallengeSigners['sign'] = async (payload, privateKey) =>
		signOrder === 'payload-first' ? await rawSign(payload, privateKey) : await rawSign(privateKey, payload);

	type VerifyAdapter = ResolvedChallengeSigners['verify'];
	const adapters: VerifyAdapter[] =
		signOrder === 'payload-first'
			? [
					async (payload, sig, spki) => await rawVerify(payload, sig, spki),
					async (payload, sig, _spki, ck) => await rawVerify(payload, sig, ck),
					async (payload, sig, spki) => await rawVerify(spki, payload, sig),
					async (payload, sig, _spki, ck) => await rawVerify(ck, payload, sig),
				]
			: [
					async (payload, sig, spki) => await rawVerify(spki, payload, sig),
					async (payload, sig, _spki, ck) => await rawVerify(ck, payload, sig),
					async (payload, sig, spki) => await rawVerify(spki, sig, payload),
					async (payload, sig, _spki, ck) => await rawVerify(ck, sig, payload),
					async (payload, sig, spki) => await rawVerify(payload, sig, spki),
				];

	let chosenVerify: VerifyAdapter = adapters[0]!;
	for (const candidate of adapters) {
		try {
			const ok = await candidate(probePayload, probeSig, probePair.publicKeySpkiBase64, probePair.publicKey);
			if (ok === true) {
				chosenVerify = candidate;
				break;
			}
		} catch {
			// Try next parameter order / key representation.
		}
	}

	return {
		buildChallengePayload,
		sign,
		verify: chosenVerify,
	};
}

/**
 * Flips byte 0 of an Ed25519 signature while preserving exact representation:
 * `Uint8Array`, hex (preserving upper/lower case), base64url, or standard base64.
 */
export function tamperSignature(sig: string | Uint8Array): string | Uint8Array {
	if (sig instanceof Uint8Array) {
		const copy = new Uint8Array(sig);
		copy[0] = (copy[0] ?? 0) ^ 0xff;
		return copy;
	}
	if (/^[0-9a-f]+$/i.test(sig) && sig.length >= 2 && sig.length % 2 === 0) {
		const isUpper = /[A-F]/.test(sig) && !/[a-f]/.test(sig);
		const bytes = Buffer.from(sig, 'hex');
		bytes[0] = (bytes[0] ?? 0) ^ 0xff;
		const encoded = bytes.toString('hex');
		return isUpper ? encoded.toUpperCase() : encoded;
	}
	if (sig.includes('-') || sig.includes('_') || (!sig.includes('=') && sig.length % 4 !== 0)) {
		const bytes = Buffer.from(sig, 'base64url');
		bytes[0] = (bytes[0] ?? 0) ^ 0xff;
		return bytes.toString('base64url');
	}
	const bytes = Buffer.from(sig, 'base64');
	bytes[0] = (bytes[0] ?? 0) ^ 0xff;
	return bytes.toString('base64');
}

/** Loads and compiles a repository JSON Schema from `schemas/<name>.schema.json`. */
export function loadSchema(name: 'surface' | 'spec' | 'build'): { raw: Record<string, unknown>; validate: Validator } {
	const url = new URL(`../../../../schemas/${name}.schema.json`, import.meta.url);
	const raw = JSON.parse(readFileSync(url, 'utf8')) as Record<string, unknown>;
	return { raw, validate: core.compileSchema(raw) };
}

/**
 * Invokes a guard check and returns `undefined` if allowed or the refusal code string if refused.
 * Handles `undefined`/`null`/`true`, `{ ok }`, `{ allowed }`, `{ code, message }`, and thrown coded Errors.
 */
export function guardRefusalCode(fn: () => unknown): string | undefined {
	let result: unknown;
	try {
		result = fn();
	} catch (error) {
		const code = extractErrorCode(error);
		if (code) {
			return code;
		}
		throw error;
	}
	if (result === undefined || result === null || result === true) {
		return undefined;
	}
	if (typeof result === 'object' && result !== null) {
		const record = result as Record<string, unknown>;
		if (record.ok === true || record.allowed === true) {
			return undefined;
		}
		if (record.ok === false || record.allowed === false) {
			return extractErrorCode(record) ?? 'graft_refused';
		}
		const code = extractErrorCode(record);
		if (code) {
			return code;
		}
	}
	return undefined;
}

/** Asserts that a guard check or concurrency acquisition allowed execution. */
export function assertGuardAllowed(result: unknown): void {
	if (result === undefined || result === null || result === true) {
		return;
	}
	if (typeof result === 'object' && result !== null) {
		const record = result as Record<string, unknown>;
		if ('ok' in record) {
			expect(record.ok, `Expected guard to allow, got ${JSON.stringify(result)}`).toBe(true);
			return;
		}
		if ('allowed' in record) {
			expect(record.allowed, `Expected guard to allow, got ${JSON.stringify(result)}`).toBe(true);
			return;
		}
		const code = extractErrorCode(record);
		if (code !== undefined) {
			expect.fail(`Expected guard to allow, got refusal code "${code}"`);
		}
		return;
	}
	expect.fail(`Unexpected guard allow result: ${JSON.stringify(result)}`);
}

/** Asserts that invoking `fn` returns a refusal with `expectedCode` or throws an Error with `code === expectedCode`. */
export function assertGuardRefused(fn: () => unknown, expectedCode: string): void {
	let result: unknown;
	try {
		result = fn();
	} catch (error) {
		const code = extractErrorCode(error);
		expect(code, `Expected thrown refusal code "${expectedCode}", got ${String(error)}`).toBe(expectedCode);
		return;
	}
	if (typeof result === 'object' && result !== null) {
		const record = result as Record<string, unknown>;
		if ('ok' in record) {
			expect(record.ok, `Expected refusal "${expectedCode}", got ok=true`).toBe(false);
		}
		if ('allowed' in record) {
			expect(record.allowed, `Expected refusal "${expectedCode}", got allowed=true`).toBe(false);
		}
		expect(extractErrorCode(result), `Expected refusal code "${expectedCode}", got ${JSON.stringify(result)}`).toBe(expectedCode);
		return;
	}
	expect.fail(`Expected refusal "${expectedCode}", got ${JSON.stringify(result)}`);
}

/** Asserts that `enforceCeilings(...)` fails closed with the exact expected refusal code. */
export async function expectCeilingRefused(promise: Promise<unknown>, expectedCode: string): Promise<void> {
	let resolved: unknown;
	try {
		resolved = await promise;
	} catch (error) {
		const code = extractErrorCode(error);
		expect(code, `Expected ceiling rejection code "${expectedCode}", got ${String(error)}`).toBe(expectedCode);
		return;
	}
	if (typeof resolved === 'object' && resolved !== null) {
		const record = resolved as Record<string, unknown>;
		if (record.ok === false && extractErrorCode(record) === expectedCode) {
			return;
		}
	}
	expect.fail(`Expected ceiling refusal "${expectedCode}", but promise resolved with ${JSON.stringify(resolved)}`);
}

/** Asserts that a sync or async boundary/voicebox validator result passed cleanly. */
export async function assertValidatorPassed(resultOrPromise: unknown): Promise<void> {
	const result = await resultOrPromise;
	if (result === true) {
		return;
	}
	if (Array.isArray(result)) {
		expect(result, `Expected zero validation diagnostics, got ${JSON.stringify(result)}`).toEqual([]);
		return;
	}
	if (typeof result === 'object' && result !== null) {
		const record = result as Record<string, unknown>;
		if ('ok' in record) {
			expect(record.ok, `Expected validation ok=true, got ${JSON.stringify(result)}`).toBe(true);
			return;
		}
		if ('valid' in record) {
			expect(record.valid, `Expected validation valid=true, got ${JSON.stringify(result)}`).toBe(true);
			return;
		}
		if ('admitted' in record) {
			expect(record.admitted, `Expected admitted=true, got ${JSON.stringify(result)}`).toBe(true);
			return;
		}
	}
	expect.fail(`Unexpected validator pass shape: ${JSON.stringify(result)}`);
}

/**
 * Asserts that a sync or async boundary/voicebox validator failed closed with a structured error code.
 * When `expectedCode` is omitted, STILL requires a non-empty structured `.code`.
 */
export async function assertValidatorRefused(fn: () => unknown, expectedCode?: string): Promise<void> {
	let result: unknown;
	try {
		result = await fn();
	} catch (error) {
		const codes = collectErrorCodes(error);
		if (expectedCode !== undefined) {
			expect(codes, `Expected thrown code "${expectedCode}", got ${String(error)}`).toContain(expectedCode);
		} else {
			expect(codes.length, `Expected non-empty thrown error code, got ${String(error)}`).toBeGreaterThan(0);
		}
		return;
	}
	if (Array.isArray(result)) {
		const codes = collectErrorCodes(result);
		if (expectedCode !== undefined) {
			expect(codes, `Expected diagnostic code "${expectedCode}", got ${JSON.stringify(result)}`).toContain(expectedCode);
		} else {
			expect(codes.length, `Expected non-empty diagnostic code, got ${JSON.stringify(result)}`).toBeGreaterThan(0);
		}
		return;
	}
	if (typeof result === 'object' && result !== null) {
		const record = result as Record<string, unknown>;
		if ('ok' in record) {
			expect(record.ok, `Expected ok=false, got ${JSON.stringify(result)}`).toBe(false);
		}
		if ('valid' in record) {
			expect(record.valid, `Expected valid=false, got ${JSON.stringify(result)}`).toBe(false);
		}
		if ('admitted' in record) {
			expect(record.admitted, `Expected admitted=false, got ${JSON.stringify(result)}`).toBe(false);
		}
		const codes = collectErrorCodes(record);
		if (expectedCode !== undefined) {
			expect(codes, `Expected refusal code "${expectedCode}", got ${JSON.stringify(result)}`).toContain(expectedCode);
		} else {
			expect(codes.length, `Expected non-empty structured refusal code, got ${JSON.stringify(result)}`).toBeGreaterThan(0);
		}
		return;
	}
	expect.fail(`Expected validator refusal${expectedCode ? ` "${expectedCode}"` : ''}, got ${JSON.stringify(result)}`);
}

/** Invokes a `graft-bridge/1.0` build method via the public `BuildFormat.invoke` contract. */
export async function invokeBridgeMethod(
	format: BridgeBuildFormat,
	build: Build,
	method: string,
	input: Record<string, unknown>,
	rt: BridgeInvokeRuntime,
): Promise<unknown> {
	expect(typeof format.invoke, 'Expected graft-bridge/1.0 BuildFormat to implement invoke()').toBe('function');
	return await format.invoke!(build, method, input, rt);
}

/** Generates a real Web Crypto Ed25519 key pair plus 44-byte SPKI base64 public key encoding. */
export async function generateTestEd25519KeyPair(): Promise<{
	publicKey: webcrypto.CryptoKey;
	privateKey: webcrypto.CryptoKey;
	publicKeySpkiBase64: string;
}> {
	const pair = (await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as unknown as webcrypto.CryptoKeyPair;
	const spki = new Uint8Array(await subtle.exportKey('spki', pair.publicKey));
	const publicKeySpkiBase64 = Buffer.from(spki).toString('base64');
	return {
		publicKey: pair.publicKey,
		privateKey: pair.privateKey,
		publicKeySpkiBase64,
	};
}

/** Builds a valid Surface fixture with optional guards, triggers, and environment metadata. */
export function makeAcceptanceSurface(overrides: Partial<ExtendedSurface> = {}): ExtendedSurface {
	const base: ExtendedSurface = {
		graft: 1,
		host: 'chrome',
		hostVersion: '1.0.0',
		slots: {
			'side-panel': {
				kind: 'owned',
				title: 'Side panel',
				options: {
					type: 'object',
					properties: { title: { type: 'string', minLength: 1 } },
					required: ['title'],
					additionalProperties: false,
				},
			},
			'page-bridge': {
				kind: 'owned',
				title: 'Page capability bridge',
				options: {
					type: 'object',
					properties: { namespace: { type: 'string', minLength: 1 } },
					required: ['namespace'],
					additionalProperties: false,
				},
			},
		},
		capabilities: {
			'items.list': {
				kind: 'read',
				description: 'Lists items with optional filter.',
				input: {
					type: 'object',
					properties: {
						category: { type: 'string' },
						limit: { type: 'integer', minimum: 1, maximum: 500 },
					},
					additionalProperties: false,
				},
				output: {
					type: 'object',
					properties: {
						items: {
							type: 'array',
							items: {
								type: 'object',
								properties: {
									id: { type: 'string' },
									title: { type: 'string' },
									score: { type: 'number' },
									active: { type: 'boolean' },
									email: { type: 'string' },
									url: { type: 'string' },
									apiKey: { type: 'string' },
									note: { type: ['string', 'null'] },
								},
								required: ['id', 'title'],
								additionalProperties: false,
							},
						},
					},
					required: ['items'],
					additionalProperties: false,
				},
				scopes: ['items:read'],
			},
			'items.update': {
				kind: 'write',
				description: 'Updates one item.',
				input: {
					type: 'object',
					properties: { id: { type: 'string', minLength: 1 }, status: { enum: ['open', 'done'] } },
					required: ['id', 'status'],
					additionalProperties: false,
				},
				output: {
					type: 'object',
					properties: { id: { type: 'string' }, status: { enum: ['open', 'done'] } },
					required: ['id', 'status'],
					additionalProperties: false,
				},
				scopes: ['items:write'],
			},
			'telemetry.read': {
				kind: 'read',
				description: 'Reads raw environment metrics.',
				input: {
					type: 'object',
					properties: { includeDetails: { type: 'boolean' } },
					additionalProperties: false,
				},
				output: {
					type: 'object',
					properties: {
						idleSeconds: { type: 'number' },
						load: { type: 'number' },
						summary: { type: ['string', 'null'] },
						fallbackLabel: { type: 'string' },
						email: { type: 'string' },
						apiKey: { type: 'string' },
						rawPath: { type: 'string' },
					},
					required: ['idleSeconds', 'load'],
					additionalProperties: false,
				},
				scopes: ['telemetry:read'],
			},
			'ai.classify': {
				kind: 'read',
				description: 'Classifies short text into one of the caller-supplied labels.',
				input: {
					type: 'object',
					properties: {
						text: { type: 'string', minLength: 1, maxLength: 8000 },
						labels: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 20 },
					},
					required: ['text', 'labels'],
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
				scopes: ['ai:read'],
				guards: {
					userActivation: true,
					previewable: false,
					cooldownMs: 1500,
					rateLimit: { maxCalls: 5, windowMs: 60_000 },
					timeoutMs: 15_000,
					maxOutputBytes: 4096,
					maxConcurrency: 2,
				},
			},
		},
		scopes: {
			'items:read': { title: 'Read items' },
			'items:write': { title: 'Update items' },
			'telemetry:read': { title: 'Read telemetry' },
			'ai:read': { title: 'Run bounded AI analysis' },
		},
		audiences: ['you'],
	};
	return {
		...base,
		...overrides,
		slots: { ...base.slots, ...(overrides.slots ?? {}) },
		capabilities: { ...base.capabilities, ...(overrides.capabilities ?? {}) },
		scopes: { ...base.scopes, ...(overrides.scopes ?? {}) },
	};
}

/** Parses and validates a Markdown spec for a `page-bridge` build. */
export function makeBridgeSpec(options: {
	id?: string;
	namespace?: string;
	permissions?: string[];
	criteria?: Array<{ id: string; text: string }>;
	surface?: Surface;
} = {}): { source: string; spec: Spec } {
	const id = options.id ?? 'focus-bridge';
	const namespace = options.namespace ?? 'focus';
	const permissions = options.permissions ?? ['items:read', 'telemetry:read'];
	const criteria = options.criteria ?? [
		{ id: 'redacted-output', text: 'Returns projected summary without leaking raw secrets' },
	];
	const permYaml = permissions.map((p) => `  - ${p}`).join('\n');
	const criteriaMd = criteria.map((c) => `- ${c.text} {#${c.id}}`).join('\n');
	const source = `---
graft: 1
id: ${id}
host: chrome
mount:
  slot: page-bridge
  namespace: ${namespace}
permissions:
${permYaml}
---

# ${id}

Declarative non-UI capability bridge.

## Acceptance criteria

${criteriaMd}
`;
	const parsed = core.parseSpec(source);
	expect(parsed.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
	const validation = core.validateSpec(source, { surface: options.surface });
	expect(validation.ok, `Spec fixture invalid: ${JSON.stringify(validation.diagnostics)}`).toBe(true);
	expect(validation.spec).toBeDefined();
	return { source, spec: validation.spec! };
}

/** Assembles a complete `graft-bridge/1.0` Build with dynamically computed hashes and refs. */
export async function makeBridgeBuild(options: {
	surface: Surface;
	spec: Spec;
	specSource: string;
	format: BridgeBuildFormat;
	methods: Record<string, BridgeMethod>;
	checks: Check[];
	namespace?: string;
}): Promise<Build> {
	const specDigest = await core.hashSpec(options.specSource);
	const surfaceDigest = await core.hashSurface(options.surface);
	const draft: Build = {
		graft: 1,
		spec: { id: options.spec.manifest.id, hash: specDigest },
		surface: { host: options.surface.host, hostVersion: options.surface.hostVersion, hash: surfaceDigest },
		mount: { slot: 'page-bridge', namespace: options.namespace ?? 'focus' },
		ui: {
			protocol: 'graft-bridge/1.0',
			catalogId: 'graft:bridge',
			methods: options.methods,
		} as unknown as Build['ui'],
		events: {},
		data: {},
		checks: options.checks,
		refs: {
			slot: 'page-bridge',
			capabilities: [],
			scopes: [],
			catalog: {},
		},
		provenance: { compiler: 'acceptance-test', strategy: 'handwritten' },
	};
	draft.refs = core.extractRefs(draft, options.surface, options.format);
	return draft;
}

export interface MockSandboxCall {
	user: string;
	capability: string;
	input: unknown;
}

export interface MockSandboxHandle {
	sandbox: Sandbox;
	calls: MockSandboxCall[];
	clearCalls(): void;
}

/** Creates an in-memory `Sandbox` for verifier tests with deterministic call journaling. */
export function createMockSandbox(
	handlers: Record<string, (input: unknown, fixtures: Record<string, unknown>, user: string) => Promise<unknown> | unknown>,
	options: {
		usableScopes?: Record<string, Record<string, boolean>>;
		onCall?: (user: string, capability: string, input: unknown) => void;
	} = {},
): MockSandboxHandle {
	const calls: MockSandboxCall[] = [];
	let currentFixtures: Record<string, unknown> = {};
	const sandbox: Sandbox = {
		async reset() {
			currentFixtures = {};
		},
		async seed(fixtures: Record<string, unknown>) {
			currentFixtures = structuredClone(fixtures);
			const users: Record<string, string[]> = { you: ['you'] };
			const rawUsers = fixtures.users;
			if (Array.isArray(rawUsers)) {
				for (const item of rawUsers) {
					if (typeof item === 'object' && item !== null) {
						const rec = item as Record<string, unknown>;
						if (typeof rec.as === 'string') {
							users[rec.as] = typeof rec.role === 'string' ? [rec.role] : ['you'];
						}
					}
				}
			}
			return { users };
		},
		async scopes(user: string, scopes: string[]) {
			const map = options.usableScopes?.[user];
			const out: Record<string, boolean> = {};
			for (const scope of scopes) {
				out[scope] = map ? Boolean(map[scope]) : true;
			}
			return out;
		},
		async call(user: string, capability: string, input: unknown) {
			options.onCall?.(user, capability, input);
			calls.push({ user, capability, input });
			const handler = handlers[capability];
			if (!handler) {
				throw new core.SandboxCallError('graft_capability_not_in_build', `Unknown capability "${capability}"`);
			}
			return await handler(input, currentFixtures, user);
		},
		async slotInstances() {
			return [{}];
		},
		async assert(kind: string) {
			return { ok: false, actual: `Unsupported host assertion: ${kind}` };
		},
	};
	return {
		sandbox,
		calls,
		clearCalls: () => {
			calls.length = 0;
		},
	};
}

/** Builds a `sandbox-probe/1` BoundaryReport with configurable level and checks. */
export function makeBoundaryReport(overrides: Partial<BoundaryReport> = {}): BoundaryReport {
	const level = overrides.level ?? 'L1.5';
	return {
		schema: 'sandbox-probe/1',
		level,
		filesystem: level === 'not-earned' ? 'writable-root' : 'scoped-ro',
		processes: level === 'not-earned' ? 'host-visible' : 'isolated',
		network: level === 'L1.5' ? 'none' : 'restricted',
		syscalls: level === 'L1.5' ? 'seccomp-strict' : 'filtered',
		measuredAt: overrides.measuredAt ?? '2026-12-24T12:00:00.000Z',
		checks: overrides.checks ?? [
			{ name: 'fs-root-write', passed: level !== 'not-earned', detail: 'EROFS on /etc probe' },
			{ name: 'seccomp-mode', passed: level === 'L1.5', detail: 'Seccomp: 2, CapEff: 0' },
		],
		...overrides,
	};
}

/** Builds a valid `voicebox-transport/1` bundle with real UTF-8 byte lengths and SHA-256 hashes. */
export function makeVoiceboxBundle(entries: Array<{ path: string; content: string }>): VoiceboxBundle {
	return {
		schema: 'voicebox-transport/1',
		files: entries.map(({ path, content }) => {
			const buf = Buffer.from(content, 'utf8');
			return {
				path,
				bytes: buf.byteLength,
				sha256: createHash('sha256').update(buf).digest('hex'),
				content,
			};
		}),
	};
}
