import { UNSAFE_KEYS } from './build/expressions.ts';
import type { Build } from './build/types.ts';
import type { Diagnostic } from './diagnostics.ts';
import { hashSpec } from './spec/hash.ts';
import type { SpecManifest } from './spec/types.ts';
import type { Verification } from './verifier/run.ts';

/**
 * Upstream source recorded when a customization bundle is forked or remixed.
 */
export interface BundleForkSource {
	/** Optional upstream URL (http/https; credentials forbidden). */
	url?: string;
	/** Optional upstream spec id. */
	specId?: string;
	/** Upstream spec or bundle content hash (`sha256:<64-hex>`). */
	hash: string;
	/** Optional human-readable title of the upstream customization. */
	title?: string;
}

/**
 * Optional provenance metadata attached to a CustomizationBundle.
 */
export interface BundleProvenance {
	forkedFrom?: BundleForkSource;
	/** ISO-8601 timestamp when this bundle was created/forked. */
	createdAt?: string;
}

export interface CreateBundleOptions {
	provenance?: BundleProvenance;
}

/**
 * One customization as a file: its spec (the source, and the manifest the
 * core parsed from it, because hosts cannot all parse YAML) and verified
 * builds for one or more surfaces. Written by `graft bundle`.
 *
 * On WordPress, bundles in the policy's managed directory are
 * customizations the site's maintainer ships with its code. They are also
 * the unit for sharing a customization with another site.
 */
export interface CustomizationBundle {
	graft: 1;
	kind: 'customization';
	title: string;
	spec: { source: string; manifest: SpecManifest; hash: string };
	builds: Array<{ build: Build; verification: Verification }>;
	/** Optional provenance metadata; omitted when absent to preserve existing bundle output. */
	provenance?: BundleProvenance;
}

const SHA256_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ISO_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/;
const ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const HTTP_SCHEME_PREFIX = /^https?:\/\//i;
const ALLOWED_PROVENANCE_KEYS = new Set(['forkedFrom', 'createdAt']);
const ALLOWED_FORK_SOURCE_KEYS = new Set(['url', 'specId', 'hash', 'title']);

function isValidIsoTimestamp(value: string): boolean {
	const match = ISO_TIMESTAMP_PATTERN.exec(value);
	if (!match) {
		return false;
	}
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = Number(match[6]);
	if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
		return false;
	}
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
		return false;
	}
	if (match[7] !== 'Z') {
		const offsetHour = Number(match[8]);
		const offsetMinute = Number(match[9]);
		if (offsetHour > 23 || offsetMinute > 59) {
			return false;
		}
	}
	return !Number.isNaN(Date.parse(value));
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

function hasUnsafeOwnKey(obj: object): string | undefined {
	for (const key of Object.getOwnPropertyNames(obj)) {
		if (UNSAFE_KEYS.has(key)) {
			return key;
		}
	}
	return undefined;
}

function normalizeForkSource(source: BundleForkSource): BundleForkSource {
	return {
		hash: source.hash,
		...(source.url !== undefined ? { url: source.url } : {}),
		...(source.specId !== undefined ? { specId: source.specId } : {}),
		...(source.title !== undefined ? { title: source.title } : {}),
	};
}

function normalizeProvenance(provenance: BundleProvenance | undefined): BundleProvenance | undefined {
	if (!provenance) {
		return undefined;
	}
	const normalized: BundleProvenance = {};
	if (provenance.forkedFrom !== undefined) {
		normalized.forkedFrom = normalizeForkSource(provenance.forkedFrom);
	}
	if (provenance.createdAt !== undefined) {
		normalized.createdAt = provenance.createdAt;
	}
	return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export async function createBundle(
	source: string,
	spec: { title: string; manifest: SpecManifest },
	builds: Array<{ build: Build; verification: Verification }>,
	options?: CreateBundleOptions,
): Promise<CustomizationBundle> {
	const provenance = normalizeProvenance(options?.provenance);
	const bundle: CustomizationBundle = {
		graft: 1,
		kind: 'customization',
		title: spec.title,
		spec: { source, manifest: spec.manifest, hash: await hashSpec(source) },
		builds,
	};
	if (provenance !== undefined) {
		bundle.provenance = provenance;
	}
	return bundle;
}

/**
 * Creates a forked bundle recording `provenance.forkedFrom` pointing to `upstream`.
 */
export async function forkBundle(
	upstream: CustomizationBundle | { spec: { hash: string; manifest?: { id?: string } }; title?: string; url?: string },
	next: {
		source: string;
		spec: { title: string; manifest: SpecManifest };
		builds: Array<{ build: Build; verification: Verification }>;
		createdAt?: string;
	},
): Promise<CustomizationBundle> {
	const url = 'url' in upstream ? upstream.url : undefined;
	const specId = upstream.spec.manifest?.id;
	const title = upstream.title;
	const forkedFrom: BundleForkSource = {
		hash: upstream.spec.hash,
		...(url !== undefined ? { url } : {}),
		...(specId !== undefined ? { specId } : {}),
		...(title !== undefined ? { title } : {}),
	};
	return createBundle(next.source, next.spec, next.builds, {
		provenance: {
			forkedFrom,
			createdAt: next.createdAt ?? new Date().toISOString(),
		},
	});
}

/**
 * Validates optional `bundle.provenance` metadata (hash format, HTTP(S) URL
 * without credentials, non-empty strings, ISO-8601 timestamp, and safe keys).
 */
export function validateBundleProvenance(provenance: unknown): Diagnostic[] {
	if (provenance === undefined) {
		return [];
	}
	const diagnostics: Diagnostic[] = [];
	const pushError = (message: string, path = '/provenance'): void => {
		diagnostics.push({ severity: 'error', code: 'bundle-invalid-provenance', message, path });
	};

	if (!isPlainObject(provenance)) {
		pushError('Bundle provenance must be an object.');
		return diagnostics;
	}

	const unsafeTop = hasUnsafeOwnKey(provenance);
	if (unsafeTop !== undefined) {
		pushError(`Bundle provenance contains unsafe key "${unsafeTop}".`, `/provenance/${unsafeTop}`);
	}

	for (const key of Object.keys(provenance)) {
		if (!ALLOWED_PROVENANCE_KEYS.has(key)) {
			pushError(`Unknown provenance field "${key}".`, `/provenance/${key}`);
		}
	}

	if (Object.hasOwn(provenance, 'createdAt') && provenance.createdAt !== undefined) {
		const createdAt = provenance.createdAt;
		if (typeof createdAt !== 'string' || !isValidIsoTimestamp(createdAt)) {
			pushError('provenance.createdAt must be a valid ISO-8601 timestamp.', '/provenance/createdAt');
		}
	}

	if (Object.hasOwn(provenance, 'forkedFrom') && provenance.forkedFrom !== undefined) {
		const forkedFrom = provenance.forkedFrom;
		if (!isPlainObject(forkedFrom)) {
			pushError('provenance.forkedFrom must be an object.', '/provenance/forkedFrom');
		} else {
			const unsafeFork = hasUnsafeOwnKey(forkedFrom);
			if (unsafeFork !== undefined) {
				pushError(`provenance.forkedFrom contains unsafe key "${unsafeFork}".`, `/provenance/forkedFrom/${unsafeFork}`);
			}

			for (const key of Object.keys(forkedFrom)) {
				if (!ALLOWED_FORK_SOURCE_KEYS.has(key)) {
					pushError(`Unknown provenance.forkedFrom field "${key}".`, `/provenance/forkedFrom/${key}`);
				}
			}

			const hash = forkedFrom.hash;
			if (typeof hash !== 'string' || !SHA256_HASH_PATTERN.test(hash)) {
				pushError('provenance.forkedFrom.hash must match "sha256:<64-hex>".', '/provenance/forkedFrom/hash');
			}

			if (Object.hasOwn(forkedFrom, 'url') && forkedFrom.url !== undefined) {
				const rawUrl = forkedFrom.url;
				if (
					typeof rawUrl !== 'string' ||
					rawUrl.length === 0 ||
					rawUrl !== rawUrl.trim() ||
					ASCII_CONTROL_CHARS.test(rawUrl)
				) {
					pushError(
						'provenance.forkedFrom.url must be a non-empty http(s) URL without control characters or leading/trailing whitespace.',
						'/provenance/forkedFrom/url',
					);
				} else if (!HTTP_SCHEME_PREFIX.test(rawUrl)) {
					pushError('provenance.forkedFrom.url must use http:// or https://.', '/provenance/forkedFrom/url');
				} else {
					try {
						const parsed = new URL(rawUrl);
						const hasCredentials = parsed.username !== '' || parsed.password !== '' || /^https?:\/\/[^/?#\\]*@/i.test(rawUrl);
						if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
							pushError('provenance.forkedFrom.url must use http: or https:.', '/provenance/forkedFrom/url');
						} else if (hasCredentials) {
							pushError('provenance.forkedFrom.url must not contain embedded credentials.', '/provenance/forkedFrom/url');
						}
					} catch {
						pushError('provenance.forkedFrom.url must be a valid http(s) URL.', '/provenance/forkedFrom/url');
					}
				}
			}

			if (Object.hasOwn(forkedFrom, 'specId') && forkedFrom.specId !== undefined) {
				if (typeof forkedFrom.specId !== 'string' || forkedFrom.specId.trim().length === 0) {
					pushError('provenance.forkedFrom.specId must be a non-empty string.', '/provenance/forkedFrom/specId');
				}
			}

			if (Object.hasOwn(forkedFrom, 'title') && forkedFrom.title !== undefined) {
				if (typeof forkedFrom.title !== 'string' || forkedFrom.title.trim().length === 0) {
					pushError('provenance.forkedFrom.title must be a non-empty string.', '/provenance/forkedFrom/title');
				}
			}
		}
	}

	return diagnostics;
}

/**
 * Checks whether a forked bundle's recorded `forkedFrom.hash` differs from a
 * current upstream spec/bundle hash.
 */
export function hasUpstreamChanged(
	bundle: Pick<CustomizationBundle, 'provenance'>,
	upstreamHash: string,
): { forked: boolean; changed: boolean; forkedHash?: string; upstreamHash: string } {
	const forkedHash = bundle.provenance?.forkedFrom?.hash;
	if (typeof forkedHash !== 'string' || forkedHash.length === 0) {
		return { forked: false, changed: false, upstreamHash };
	}
	return {
		forked: true,
		changed: forkedHash !== upstreamHash,
		forkedHash,
		upstreamHash,
	};
}
