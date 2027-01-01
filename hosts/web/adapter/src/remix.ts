import {
	auditChecks,
	createBundle,
	extractRefs,
	forkBundle,
	hashSpec,
	hasUpstreamChanged,
	validateBuild,
	validateBundleProvenance,
	validateSpec,
	type Build,
	type CustomizationBundle,
	type Diagnostic,
	type HealthCheckAuditSummary,
	type Spec,
	type Surface,
	type Verification,
} from '@swissspidy/graft-core';
import { webA2UIFormat } from './a2ui.ts';
import { isAiCapability, type AiAllowance } from './gateway.ts';
import type { InstalledWebCustomization, WebHost } from './host.ts';
import { verifyBundleInBrowser, verifyInWebSandbox } from './sandbox.ts';

/**
 * Browser-local "Try & Remix / Fork" flow (zero backend, zero extension):
 * - export installed customizations as `CustomizationBundle` JSON (preserving provenance)
 * - import & verify bundles in zero-network `ContractSandbox`
 * - inspect requested permissions diff, AI allowance requirements, upstream hash diff, and check-audit summary
 * - fork locally with `provenance.forkedFrom`, stage a preview (never auto-activating), and activate only on explicit approval + passing sandbox verification
 */

export interface ImportBundleResult {
	ok: boolean;
	bundle?: CustomizationBundle;
	build?: Build;
	spec?: Spec;
	verification?: Verification;
	diagnostics: Diagnostic[];
}

export interface BundleInspection {
	specId: string;
	title: string;
	slot: string;
	requestedScopes: string[];
	requestedCapabilities: string[];
	addedScopes: string[];
	removedScopes: string[];
	addedCapabilities: string[];
	removedCapabilities: string[];
	aiCapabilities: string[];
	upstream: {
		forked: boolean;
		changed: boolean;
		forkedHash?: string;
		upstreamHash: string;
	};
	checkAudit: HealthCheckAuditSummary;
	provenance?: CustomizationBundle['provenance'];
}

export interface ForkEdits {
	/** New spec id (rewrites frontmatter `id:` when `source` is not explicitly provided). */
	id?: string;
	/** New title (rewrites H1 heading when `source` is not explicitly provided). */
	title?: string;
	/** Full replacement spec Markdown source. */
	source?: string;
	/** Optional upstream HTTP(S) URL recorded in `provenance.forkedFrom.url`. */
	upstreamUrl?: string;
	/** Optional custom replacement build (defaults to upstream build updated with the new spec id/hash). */
	build?: Build;
	/** Optional ISO-8601 timestamp override for deterministic tests. */
	createdAt?: string;
}

export interface StagedFork {
	ok: boolean;
	bundle: CustomizationBundle;
	build?: Build;
	spec?: Spec;
	verification?: Verification;
	inspection?: BundleInspection;
	diagnostics: Diagnostic[];
	staged: true;
}

export interface ForkApproval {
	approvedScopes: string[];
	enableAiAllowance?: AiAllowance;
}

export interface ActivateForkResult {
	ok: boolean;
	customization?: InstalledWebCustomization;
	diagnostics: Diagnostic[];
}

function cloneJson<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function rewriteSpecIdAndTitle(source: string, nextId?: string, nextTitle?: string): string {
	let updated = source;
	if (nextId !== undefined) {
		const fmMatch = updated.match(/^---\r?\n([\s\S]*?)\r?\n---/);
		if (fmMatch && fmMatch[1] !== undefined) {
			const rewrittenFm = fmMatch[1].replace(/^(['"]?)id\1\s*:\s*.+$/m, () => `id: ${nextId}`);
			updated = updated.replace(fmMatch[0], () => `---\n${rewrittenFm}\n---`);
		} else {
			updated = updated.replace(/^(['"]?)id\1\s*:\s*.+$/m, () => `id: ${nextId}`);
		}
	}
	if (nextTitle !== undefined) {
		updated = updated.replace(/^#\s+.+$/m, () => `# ${nextTitle}`);
	}
	return updated;
}

/** Exports an installed customization as a canonical `CustomizationBundle` (preserving provenance if forked). */
export async function exportBundle(host: WebHost, id: string): Promise<CustomizationBundle> {
	const item = host.get(id);
	if (!item) {
		throw new Error(`Customization "${id}" is not installed on this host.`);
	}
	if (item.staleBuild || item.specHash !== item.build.spec.hash) {
		throw new Error(
			`Cannot export customization "${id}": spec source has uncompiled draft edits that do not match the verified build.`,
		);
	}
	return createBundle(
		item.source,
		{ title: item.title, manifest: item.manifest },
		[{ build: item.build, verification: item.verification }],
		item.provenance ? { provenance: item.provenance } : undefined,
	);
}

/**
 * Parses and validates a `CustomizationBundle` (JSON string or object) and
 * re-verifies every matching build locally in zero-network `ContractSandbox`.
 */
export async function importBundle(
	surface: Surface,
	jsonOrBundle: string | CustomizationBundle,
): Promise<ImportBundleResult> {
	let parsed: unknown;
	if (typeof jsonOrBundle === 'string') {
		try {
			parsed = JSON.parse(jsonOrBundle);
		} catch (error) {
			return {
				ok: false,
				diagnostics: [
					{
						severity: 'error',
						code: 'bundle-invalid-json',
						message: `Invalid bundle JSON: ${error instanceof Error ? error.message : String(error)}`,
					},
				],
			};
		}
	} else {
		parsed = jsonOrBundle;
	}

	const bundle = parsed as CustomizationBundle;
	const verified = await verifyBundleInBrowser(bundle, surface);
	return {
		ok: verified.ok,
		...(verified.ok ? { bundle } : {}),
		...(verified.build ? { build: verified.build } : {}),
		...(verified.spec ? { spec: verified.spec } : {}),
		...(verified.verification ? { verification: verified.verification } : {}),
		diagnostics: verified.diagnostics,
	};
}

/**
 * Inspects a bundle against `surface` (and an optional existing customization):
 * computes live scope/capability diffs, identifies AI-billed capabilities
 * requiring explicit allowance, checks upstream hash drift, and summarizes
 * check-audit findings.
 */
export function inspectBundle(
	surface: Surface,
	bundle: CustomizationBundle,
	existing?: InstalledWebCustomization,
	options?: { upstreamHash?: string },
): BundleInspection {
	const builds = Array.isArray(bundle.builds) ? bundle.builds : [];
	const matching =
		builds.find((entry) => entry?.build?.surface?.hash === surface.hash) ??
		builds.find((entry) => Boolean(entry?.build));
	if (!matching?.build) {
		throw new Error('Bundle does not contain any build to inspect.');
	}
	const build = matching.build;
	const liveRefs = extractRefs(build, surface, webA2UIFormat);
	const existingRefs = existing ? extractRefs(existing.build, surface, webA2UIFormat) : undefined;
	const prevScopes = new Set(existingRefs?.scopes ?? []);
	const prevCaps = new Set(existingRefs?.capabilities ?? []);
	const nextScopes = new Set(liveRefs.scopes);
	const nextCaps = new Set(liveRefs.capabilities);

	const addedScopes = liveRefs.scopes.filter((s) => !prevScopes.has(s));
	const removedScopes = (existingRefs?.scopes ?? []).filter((s) => !nextScopes.has(s));
	const addedCapabilities = liveRefs.capabilities.filter((c) => !prevCaps.has(c));
	const removedCapabilities = (existingRefs?.capabilities ?? []).filter((c) => !nextCaps.has(c));

	const aiCapabilities = liveRefs.capabilities.filter((cap) =>
		isAiCapability(cap, Object.hasOwn(surface.capabilities, cap) ? surface.capabilities[cap] : undefined),
	);

	const upstream = hasUpstreamChanged(bundle, options?.upstreamHash ?? existing?.specHash ?? bundle.spec.hash);

	const parsedSpec = validateSpec(bundle.spec.source, { surface });
	const safeTitle =
		typeof bundle.title === 'string' && bundle.title.trim().length > 0
			? bundle.title
			: (parsedSpec.spec?.title ?? bundle.spec.manifest.id);
	const spec: Spec = parsedSpec.spec ?? {
		title: safeTitle,
		manifest: bundle.spec.manifest,
		description: '',
		criteria: [],
		outOfScope: [],
		sections: [],
	};
	const auditDiagnostics = auditChecks(spec, build.checks, { surface, build });
	let errors = 0;
	let warnings = 0;
	const codes = new Set<string>();
	for (const d of auditDiagnostics) {
		codes.add(d.code);
		if (d.severity === 'error') {
			errors += 1;
		} else if (d.severity === 'warning') {
			warnings += 1;
		}
	}

	return {
		specId: bundle.spec.manifest.id,
		title: safeTitle,
		slot: liveRefs.slot,
		requestedScopes: liveRefs.scopes,
		requestedCapabilities: liveRefs.capabilities,
		addedScopes,
		removedScopes,
		addedCapabilities,
		removedCapabilities,
		aiCapabilities,
		upstream,
		checkAudit: { errors, warnings, codes: [...codes].sort() },
		...(bundle.provenance ? { provenance: bundle.provenance } : {}),
	};
}

/**
 * Forks an installed customization or imported bundle locally in the browser:
 * attaches `provenance.forkedFrom`, verifies in zero-network `ContractSandbox`,
 * and returns a staged preview (NEVER auto-activating!).
 */
export async function forkCustomization(
	host: WebHost,
	bundleOrId: string | CustomizationBundle,
	edits: ForkEdits = {},
): Promise<StagedFork> {
	const upstreamBundle = typeof bundleOrId === 'string' ? await exportBundle(host, bundleOrId) : bundleOrId;
	if (
		!upstreamBundle ||
		typeof upstreamBundle !== 'object' ||
		!Array.isArray(upstreamBundle.builds) ||
		!upstreamBundle.spec ||
		typeof upstreamBundle.spec !== 'object' ||
		typeof upstreamBundle.spec.source !== 'string' ||
		!upstreamBundle.spec.manifest ||
		typeof upstreamBundle.spec.manifest.id !== 'string'
	) {
		return {
			ok: false,
			bundle: upstreamBundle,
			diagnostics: [
				{
					severity: 'error',
					code: 'bundle-invalid',
					message: 'Invalid customization bundle: expected a bundle object with spec and builds.',
				},
			],
			staged: true,
		};
	}
	const upstreamMatch =
		upstreamBundle.builds.find((entry) => entry.build?.surface?.hash === host.surface.hash) ?? upstreamBundle.builds[0];
	if (!upstreamMatch?.build) {
		return {
			ok: false,
			bundle: upstreamBundle,
			diagnostics: [
				{
					severity: 'error',
					code: 'remix-missing-build',
					message: 'Upstream bundle has no matching build for this surface.',
				},
			],
			staged: true,
		};
	}

	const defaultForkId = edits.id ?? `${upstreamBundle.spec.manifest.id}-remix`;
	const defaultForkTitle = edits.title ?? `${upstreamBundle.title} (Remix)`;
	const nextSource =
		edits.source !== undefined
			? edits.source
			: rewriteSpecIdAndTitle(upstreamBundle.spec.source, defaultForkId, defaultForkTitle);

	const specValidation = validateSpec(nextSource, { surface: host.surface });
	const specErrors = specValidation.diagnostics.filter((d) => d.severity === 'error');
	if (!specValidation.spec || specErrors.length > 0) {
		return {
			ok: false,
			bundle: upstreamBundle,
			diagnostics: specErrors.length > 0 ? specErrors : specValidation.diagnostics,
			staged: true,
		};
	}
	if (edits.source === undefined && specValidation.spec.manifest.id !== defaultForkId) {
		return {
			ok: false,
			bundle: upstreamBundle,
			diagnostics: [
				{
					severity: 'error',
					code: 'remix-id-rewrite-failed',
					message: `Failed to rewrite forked spec ID to "${defaultForkId}" (parsed "${specValidation.spec.manifest.id}").`,
				},
			],
			staged: true,
		};
	}

	const createdAt = edits.createdAt ?? new Date().toISOString();
	const candidateProvenance = {
		forkedFrom: {
			hash: upstreamBundle.spec.hash,
			...(edits.upstreamUrl !== undefined ? { url: edits.upstreamUrl } : {}),
			...(upstreamBundle.spec.manifest?.id !== undefined ? { specId: upstreamBundle.spec.manifest.id } : {}),
			...(upstreamBundle.title !== undefined ? { title: upstreamBundle.title } : {}),
		},
		createdAt,
	};
	const provenanceDiagnostics = validateBundleProvenance(candidateProvenance);
	if (provenanceDiagnostics.some((d) => d.severity === 'error')) {
		return {
			ok: false,
			bundle: upstreamBundle,
			diagnostics: provenanceDiagnostics,
			staged: true,
		};
	}

	const nextSpecHash = await hashSpec(nextSource);
	const nextBuild: Build = cloneJson(edits.build ?? upstreamMatch.build);
	nextBuild.spec = {
		id: specValidation.spec.manifest.id,
		hash: nextSpecHash,
	};
	nextBuild.refs = extractRefs(nextBuild, host.surface, webA2UIFormat);

	const buildValidation = await validateBuild(nextBuild, host.surface, {
		format: webA2UIFormat,
		spec: { spec: specValidation.spec, hash: nextSpecHash },
	});
	const buildErrors = buildValidation.diagnostics.filter((d) => d.severity === 'error');
	if (buildErrors.length > 0) {
		return {
			ok: false,
			bundle: upstreamBundle,
			diagnostics: buildValidation.diagnostics,
			staged: true,
		};
	}

	// Verify the forked build directly in zero-network ContractSandbox before stamping the bundle
	const [verification] = await verifyInWebSandbox([
		{ build: nextBuild, spec: specValidation.spec, surface: host.surface },
	]);
	if (!verification || !verification.passed) {
		const failures = (verification?.results ?? [])
			.filter((r) => !r.passed)
			.flatMap((r) => r.failures.map((f) => `${r.criterion}: ${f}`));
		const failureDiagnostics: Diagnostic[] = [
			...buildValidation.diagnostics,
			{
				severity: 'error',
				code: 'bundle-verification-failed',
				message: failures.length > 0 ? `Sandbox verification failed: ${failures.join('; ')}` : 'Sandbox verification failed.',
			},
		];
		const failedBundle = verification
			? await forkBundle(
					{
						spec: upstreamBundle.spec,
						title: upstreamBundle.title,
						...(edits.upstreamUrl !== undefined ? { url: edits.upstreamUrl } : {}),
					},
					{
						source: nextSource,
						spec: {
							title: edits.title ?? specValidation.spec.title,
							manifest: specValidation.spec.manifest,
						},
						builds: [{ build: nextBuild, verification }],
						createdAt,
					},
				)
			: upstreamBundle;
		return {
			ok: false,
			bundle: failedBundle,
			diagnostics: failureDiagnostics,
			staged: true,
		};
	}

	// Stamp fresh ContractSandbox verification record into the forked bundle
	const verifiedBundle = await forkBundle(
		{
			spec: upstreamBundle.spec,
			title: upstreamBundle.title,
			...(edits.upstreamUrl !== undefined ? { url: edits.upstreamUrl } : {}),
		},
		{
			source: nextSource,
			spec: {
				title: edits.title ?? specValidation.spec.title,
				manifest: specValidation.spec.manifest,
			},
			builds: [{ build: nextBuild, verification }],
			createdAt,
		},
	);

	const existing = host.get(upstreamBundle.spec.manifest.id);
	const inspection = inspectBundle(host.surface, verifiedBundle, existing, {
		upstreamHash: upstreamBundle.spec.hash,
	});

	return {
		ok: true,
		bundle: verifiedBundle,
		build: nextBuild,
		spec: specValidation.spec,
		verification,
		inspection,
		diagnostics: buildValidation.diagnostics,
		staged: true,
	};
}

/**
 * Activates a staged fork ONLY when ContractSandbox verification passes AND
 * the caller explicitly approves every required scope.
 */
export async function activateStagedFork(
	host: WebHost,
	staged: StagedFork,
	approval: ForkApproval,
): Promise<ActivateForkResult> {
	if (!staged.ok || !staged.verification?.passed) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'remix-not-verified',
					message: 'Cannot activate a staged fork that has not passed ContractSandbox verification.',
				},
			],
		};
	}

	// Snapshot caller-owned inputs before verification so mutations or host listeners cannot skew verification vs installation.
	const snapshotBundle = cloneJson(staged.bundle);
	const expectedBuildHash = staged.verification.build;
	const approvedScopesSnapshot = [...approval.approvedScopes];
	const aiAllowanceSnapshot = approval.enableAiAllowance ? { ...approval.enableAiAllowance } : undefined;

	// Re-verify right before activation so tampered staged forks cannot slip through.
	const recheck = await verifyBundleInBrowser(snapshotBundle, host.surface);
	if (!recheck.ok || !recheck.build || !recheck.verification || !recheck.spec) {
		return {
			ok: false,
			diagnostics: recheck.diagnostics,
		};
	}
	if (recheck.verification.build !== expectedBuildHash) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'bundle-build-hash-mismatch',
					message: `Staged fork build hash changed after verification (${recheck.verification.build} !== ${expectedBuildHash}).`,
				},
			],
		};
	}

	const requiredScopes = extractRefs(recheck.build, host.surface, webA2UIFormat).scopes;
	const missingScopes = requiredScopes.filter((s) => !approvedScopesSnapshot.includes(s));
	if (missingScopes.length > 0) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'remix-scopes-not-approved',
					message: `Explicit approval is required for scope(s): ${missingScopes.join(', ')}.`,
				},
			],
		};
	}

	const installed = await host.install({
		id: recheck.spec.manifest.id,
		title: snapshotBundle.title,
		source: snapshotBundle.spec.source,
		manifest: recheck.spec.manifest,
		specHash: snapshotBundle.spec.hash,
		build: recheck.build,
		verification: recheck.verification,
		grant: approvedScopesSnapshot,
		status: 'active',
		provenance: snapshotBundle.provenance,
		...(aiAllowanceSnapshot ? { aiAllowance: aiAllowanceSnapshot } : {}),
	});

	return {
		ok: true,
		customization: installed,
		diagnostics: [],
	};
}

/** Default URL hash prefix used for zero-backend shareable fork links (`#graft-bundle=<payload>`). */
export const SHAREABLE_BUNDLE_HASH_KEY = 'graft-bundle';

/** Maximum UTF-8 byte size accepted when encoding or decoding a URL-shared bundle (64 KiB). */
export const MAX_SHAREABLE_BUNDLE_BYTES = 64 * 1024;

export interface DecodeShareableBundleResult {
	ok: boolean;
	json?: string;
	bundle?: CustomizationBundle;
	diagnostics: Diagnostic[];
}

function bytesToBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 1) {
		binary += String.fromCharCode(bytes[i]!);
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(encoded: string): Uint8Array {
	const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
	const padLen = (4 - (normalized.length % 4)) % 4;
	const padded = normalized + '='.repeat(padLen);
	const binary = atob(padded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

/**
 * Encodes a `CustomizationBundle` as a URL-safe base64url payload for zero-backend
 * fork sharing (`#graft-bundle=<payload>`). Enforces `MAX_SHAREABLE_BUNDLE_BYTES`.
 */
export function encodeShareableBundle(bundle: CustomizationBundle): string {
	const json = JSON.stringify(bundle);
	const bytes = new TextEncoder().encode(json);
	if (bytes.byteLength > MAX_SHAREABLE_BUNDLE_BYTES) {
		throw new Error(
			`Bundle exceeds shareable URL limit (${bytes.byteLength} > ${MAX_SHAREABLE_BUNDLE_BYTES} bytes).`,
		);
	}
	return bytesToBase64Url(bytes);
}

/**
 * Decodes a base64url payload (or full URL / `#graft-bundle=...` hash fragment)
 * into a parsed `CustomizationBundle` candidate. Always pass the decoded bundle
 * through `importBundle()` / `ContractSandbox` before staging or activation.
 */
export function decodeShareableBundle(input: string): DecodeShareableBundleResult {
	let raw = input.trim();
	const hashIdx = raw.indexOf('#');
	if (hashIdx !== -1) {
		raw = raw.slice(hashIdx + 1);
	}
	const prefix = `${SHAREABLE_BUNDLE_HASH_KEY}=`;
	if (raw.startsWith(prefix)) {
		raw = raw.slice(prefix.length);
	} else {
		const params = new URLSearchParams(raw);
		const fromParam = params.get(SHAREABLE_BUNDLE_HASH_KEY);
		if (fromParam !== null) {
			raw = fromParam;
		}
	}
	if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw)) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'bundle-share-invalid-encoding',
					message: 'Shareable bundle payload is missing or contains invalid base64url characters.',
				},
			],
		};
	}
	// Quick upper bound before decoding: 4 base64 chars encode at most 3 bytes.
	const maxEncodedChars = Math.ceil((MAX_SHAREABLE_BUNDLE_BYTES * 4) / 3) + 4;
	if (raw.length > maxEncodedChars) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'bundle-share-too-large',
					message: `Shareable bundle payload exceeds the ${MAX_SHAREABLE_BUNDLE_BYTES}-byte limit.`,
				},
			],
		};
	}
	let bytes: Uint8Array;
	try {
		bytes = base64UrlToBytes(raw);
	} catch (error) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'bundle-share-invalid-encoding',
					message: `Failed to decode base64url bundle: ${error instanceof Error ? error.message : String(error)}`,
				},
			],
		};
	}
	if (bytes.byteLength > MAX_SHAREABLE_BUNDLE_BYTES) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'bundle-share-too-large',
					message: `Decoded bundle (${bytes.byteLength} bytes) exceeds the ${MAX_SHAREABLE_BUNDLE_BYTES}-byte limit.`,
				},
			],
		};
	}
	let json: string;
	try {
		json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'bundle-share-invalid-encoding',
					message: 'Shareable bundle payload is not valid UTF-8.',
				},
			],
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch (error) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'bundle-invalid-json',
					message: `Decoded shareable bundle is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
				},
			],
		};
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'bundle-invalid-json',
					message: 'Decoded shareable bundle must be a JSON object.',
				},
			],
		};
	}
	const record = parsed as Record<string, unknown>;
	if (typeof record.title !== 'string' || record.title.trim().length === 0) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'bundle-invalid-title',
					message: 'Decoded shareable bundle must include a non-empty string title.',
				},
			],
		};
	}
	return {
		ok: true,
		json,
		bundle: parsed as CustomizationBundle,
		diagnostics: [],
	};
}

