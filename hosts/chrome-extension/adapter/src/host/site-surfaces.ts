import { hashSurface, validateSurface, type Capability, type Surface } from '@swissspidy/graft-core';
import { DEFAULT_LOCKED_AREAS, mergeLockedAreas } from './anchor.ts';
import { containsUndefinedOrCycle } from './bridge-keys.ts';
import {
	APP_PREFIX,
	appCustomizationId,
	appFrom,
	appOriginOf,
	checkJsonDepth,
	checkSchemaComplexity,
	cleanOfferText,
	fnv1aHex,
	hasForbiddenProtoKey,
	isAppFrom,
	isSafeRecordKey,
	isTrustworthyOrigin,
	MAX_JSON_DEPTH,
	MAX_OFFER_TITLE,
	MAX_SURFACE_BYTES,
	OfferError,
	type SurfaceErrorCode,
} from './offers.ts';
import { exactOriginMatches, pathWithinBasePath } from './pages.ts';
import { HOST, type Anchor, type AppModel, type HttpBinding } from './surface.ts';
import { undoProblems } from './undo.ts';

/**
 * Site-declared app surfaces (ADR 0024): a cooperating web app publishes a
 * `<link rel="graft-surface" href="..." integrity="sha384-...">` pointing to a
 * `host: browser` Surface document describing its own DOM anchors, API
 * bindings, and roles.
 *
 * Because the surface document comes from an untrusted website, the extension
 * validates every boundary before storing or enabling it, computes the surface
 * hash locally without mutating the contract, and enforces mandatory locked
 * areas at runtime.
 */

export {
	APP_PREFIX,
	appCustomizationId,
	appFrom,
	appOriginOf,
	DEFAULT_LOCKED_AREAS,
	exactOriginMatches,
	isAppFrom,
	MAX_SURFACE_BYTES,
	mergeLockedAreas,
	pathWithinBasePath,
	type SurfaceErrorCode,
};

export const MAX_SITE_SURFACES = 30;
export const MAX_INCOGNITO_SITE_SURFACES = 10;
export const MAX_SURFACE_SLOTS = 30;
export const MAX_SURFACE_CAPABILITIES = 50;
export const MAX_SURFACE_SCOPES = 50;
export const MAX_SURFACE_AUDIENCES = 20;
export const MAX_BINDING_HEADERS = 5;
export const MAX_HEADER_NAME_LEN = 64;
export const MAX_HEADER_VALUE_LEN = 256;
export const MAX_ANCHOR_SELECTORS = 10;
export const MAX_ANCHOR_PAGES = 20;
export const MAX_LOCKED_AREAS = 20;
export const MAX_PATH_LEN = 1_024;
export const MAX_BASEPATH_LEN = 256;
export const MAX_BINDING_FIELDS = 30;
export const MAX_SCHEMA_DEPTH = 12;
export const MAX_SCHEMA_NODES = 200;
export const MAX_SCHEMA_COMBINATOR_DEPTH = 4;
export const MAX_SCHEMA_COMBINATOR_BRANCHES = 16;

const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const PRINTABLE_ASCII_RE = /^[\u0020-\u007e]+$/;
const PATH_CONTROL = /[\u0000-\u001f\u007f]/;
const APP_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;
const BASE_PATH_RE = /^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;
const X_HEADER_RE = /^x-[a-z0-9-]+$/i;
const PLACEHOLDER_RE = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;
const VALID_INSERT = new Set(['append', 'prepend', 'before', 'after']);
const VALID_READ_METHODS = new Set(['GET', 'HEAD']);
const VALID_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const FORBIDDEN_X_HEADERS = new Set([
	'x-http-method',
	'x-http-method-override',
	'x-method-override',
	'x-override-method',
	'x-original-method',
	'x-original-host',
	'x-real-ip',
	'x-original-url',
	'x-rewrite-url',
	'x-custom-ip-authorization',
	'x-host',
]);

export class SiteSurfaceError extends OfferError {
	override readonly code: SurfaceErrorCode;

	constructor(code: SurfaceErrorCode, message: string) {
		super(code, message);
		this.code = code;
		this.name = 'SiteSurfaceError';
	}
}

export interface PendingSiteSurfaceUpdate {
	surface: Surface;
	url: string;
	integrity: string;
	title: string;
	detectedAt: string;
}

export interface StoredSiteSurface {
	origin: string;
	title: string;
	url: string;
	integrity: string;
	pageUrl?: string;
	basePath?: string;
	surface: Surface;
	previousHash?: string;
	pendingUpdate?: PendingSiteSurfaceUpdate;
	enabled: boolean;
	addedAt: string;
	updatedAt: string;
	incognito?: boolean;
}

export interface ValidatedSiteSurface {
	surface: Surface;
	hash: string;
	origin: string;
	title: string;
	basePath?: string;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Maps a low-level offer fetch/SRI/URL error to the matching `surface-*` Contract 3 error code. */
export function mapOfferErrorToSurfaceError(error: unknown): SiteSurfaceError {
	if (error instanceof SiteSurfaceError) {
		return error;
	}
	if (error instanceof OfferError) {
		switch (error.code) {
			case 'offer-insecure-origin':
			case 'surface-insecure-origin':
				return new SiteSurfaceError('surface-insecure-origin', error.message);
			case 'offer-cross-origin':
			case 'surface-cross-origin':
				return new SiteSurfaceError('surface-cross-origin', error.message);
			case 'offer-missing-integrity':
			case 'surface-missing-integrity':
				return new SiteSurfaceError('surface-missing-integrity', error.message);
			case 'offer-integrity-mismatch':
			case 'surface-integrity-mismatch':
				return new SiteSurfaceError('surface-integrity-mismatch', error.message);
			case 'offer-too-large':
			case 'surface-too-large':
				return new SiteSurfaceError('surface-too-large', error.message);
			case 'surface-hash-mismatch':
			case 'surface-invalid':
			case 'surface-unsafe-read-method':
			case 'surface-cross-origin-binding':
			case 'surface-forbidden-header':
			case 'surface-invalid-undo':
			case 'surface-invalid-slot':
				return new SiteSurfaceError(error.code, error.message);
			default:
				return new SiteSurfaceError('surface-invalid', error.message);
		}
	}
	return new SiteSurfaceError('surface-invalid', error instanceof Error ? error.message : String(error));
}

/**
 * Returns the MV3 host permission pattern for a trustworthy origin (scheme +
 * hostname + `/*`, without a port). Rejects bracketed IPv6 `[::1]` because
 * Chrome MV3 match patterns forbid IPv6 brackets.
 */
export function originPermissionPattern(origin: string): string {
	if (!isTrustworthyOrigin(origin)) {
		throw new SiteSurfaceError('surface-insecure-origin', 'Only https:// origins (or http:// on loopback) can declare app surfaces.');
	}
	const parsed = new URL(origin);
	if (parsed.hostname.includes(':')) {
		throw new SiteSurfaceError('surface-invalid', 'IPv6 literal origins are not supported in browser extension host match patterns.');
	}
	return `${parsed.protocol}//${parsed.hostname}/*`;
}

/** Deterministic MV3 dynamic content script ID for an origin. */
export function siteContentScriptId(origin: string): string {
	return `graft-site-${fnv1aHex(origin)}`;
}

/** Deterministic MV3 dynamic content script ID for an origin in private/incognito sessions. */
export function privateSiteContentScriptId(origin: string): string {
	return `graft-site-private-${fnv1aHex(origin)}`;
}

/** Deterministic MV3 dynamic MAIN-world bridge script ID for a portless origin pattern. */
export function bridgeMainScriptId(pattern: string): string {
	return `graft-bridge-main-${fnv1aHex(pattern)}`;
}

/** Deterministic MV3 dynamic ISOLATED-world bridge content script ID for a portless origin pattern. */
export function bridgeIsoScriptId(pattern: string): string {
	return `graft-bridge-iso-${fnv1aHex(pattern)}`;
}

/** Deterministic MV3 dynamic MAIN-world bridge script ID for private/incognito sessions. */
export function privateBridgeMainScriptId(pattern: string): string {
	return `graft-bridge-main-private-${fnv1aHex(pattern)}`;
}

/** Deterministic MV3 dynamic ISOLATED-world bridge content script ID for private/incognito sessions. */
export function privateBridgeIsoScriptId(pattern: string): string {
	return `graft-bridge-iso-private-${fnv1aHex(pattern)}`;
}

/**
 * Portless MV3 content script match patterns for a site-declared surface,
 * narrowed to `basePath` when the app declares one.
 */
export function siteContentScriptMatches(origin: string, basePath?: string): string[] {
	const pattern = originPermissionPattern(origin);
	if (!basePath || basePath === '/') {
		return [pattern];
	}
	const base = pattern.replace(/\/\*$/, '');
	const normalized = basePath.replace(/\/+$/, '');
	return [`${base}${normalized}`, `${base}${normalized}/*`];
}

function validateSafeTitle(raw: unknown, label: string): string {
	if (typeof raw !== 'string') {
		throw new SiteSurfaceError('surface-invalid', `${label} must be a non-empty string.`);
	}
	if (CONTROL_OR_BIDI.test(raw)) {
		throw new SiteSurfaceError('surface-invalid', `${label} must not contain control or bidirectional formatting characters.`);
	}
	const trimmed = raw.trim();
	const chars = [...trimmed];
	if (chars.length === 0 || chars.length > MAX_OFFER_TITLE) {
		throw new SiteSurfaceError('surface-invalid', `${label} must be between 1 and ${MAX_OFFER_TITLE} characters.`);
	}
	return cleanOfferText(trimmed, MAX_OFFER_TITLE) ?? trimmed;
}

function validateBasePath(raw: unknown): string | undefined {
	if (raw === undefined) {
		return undefined;
	}
	if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_BASEPATH_LEN) {
		throw new SiteSurfaceError('surface-invalid', 'model.app.basePath must be a bounded path starting with "/".');
	}
	if (!BASE_PATH_RE.test(raw)) {
		throw new SiteSurfaceError('surface-invalid', `Invalid model.app.basePath "${raw}". Use a clean path prefix like "/app1".`);
	}
	if (raw.split('/').some((seg) => seg === '.' || seg === '..')) {
		throw new SiteSurfaceError('surface-cross-origin-binding', 'model.app.basePath must not contain "." or ".." segments.');
	}
	return raw;
}

function validateBindingHeaders(headers: unknown, context: string): void {
	if (headers === undefined) {
		return;
	}
	if (!isPlainObject(headers)) {
		throw new SiteSurfaceError('surface-forbidden-header', `${context} headers must be an object.`);
	}
	const entries = Object.entries(headers);
	if (entries.length > MAX_BINDING_HEADERS) {
		throw new SiteSurfaceError('surface-forbidden-header', `${context} declares more than ${MAX_BINDING_HEADERS} headers.`);
	}
	for (const [name, value] of entries) {
		const lower = name.toLowerCase();
		if (
			!isSafeRecordKey(name) ||
			name.length > MAX_HEADER_NAME_LEN ||
			!X_HEADER_RE.test(name) ||
			lower.startsWith('x-forwarded-') ||
			FORBIDDEN_X_HEADERS.has(lower)
		) {
			throw new SiteSurfaceError('surface-forbidden-header', `${context} header "${name}" is forbidden; only safe X-* headers are allowed.`);
		}
		if (typeof value !== 'string' || value.length === 0 || value.length > MAX_HEADER_VALUE_LEN || !PRINTABLE_ASCII_RE.test(value)) {
			throw new SiteSurfaceError('surface-forbidden-header', `${context} header "${name}" has an invalid value.`);
		}
	}
}

function validateBindingPath(rawPath: unknown, origin: string, basePath: string | undefined, context: string): void {
	if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > MAX_PATH_LEN) {
		throw new SiteSurfaceError('surface-cross-origin-binding', `${context} path must be a non-empty on-origin path starting with "/".`);
	}
	if (!rawPath.startsWith('/') || rawPath.startsWith('//') || rawPath.includes('\\') || rawPath.includes('?') || rawPath.includes('#') || PATH_CONTROL.test(rawPath)) {
		throw new SiteSurfaceError('surface-cross-origin-binding', `${context} path "${rawPath}" must stay on ${origin} without protocol-relative URLs, backslashes, queries, or fragments.`);
	}
	if (ENCODED_TRAVERSAL_RE.test(rawPath) || rawPath.split('/').some((seg) => seg === '.' || seg === '..')) {
		throw new SiteSurfaceError('surface-cross-origin-binding', `${context} path "${rawPath}" must not contain path traversal segments.`);
	}
	const substituted = rawPath.replace(PLACEHOLDER_RE, 'sample');
	if (substituted.includes('{') || substituted.includes('}')) {
		throw new SiteSurfaceError('surface-invalid', `${context} path "${rawPath}" has a malformed placeholder.`);
	}
	let resolved: URL;
	try {
		resolved = new URL(substituted, origin);
	} catch {
		throw new SiteSurfaceError('surface-cross-origin-binding', `${context} path "${rawPath}" is not a valid URL path.`);
	}
	if (resolved.origin !== origin || resolved.pathname !== substituted) {
		throw new SiteSurfaceError('surface-cross-origin-binding', `${context} path "${rawPath}" escapes ${origin}.`);
	}
	if (basePath !== undefined && !pathWithinBasePath(resolved.pathname, basePath)) {
		throw new SiteSurfaceError('surface-cross-origin-binding', `${context} path "${rawPath}" escapes basePath "${basePath}".`);
	}
}

function validateFieldList(fields: unknown, context: string): void {
	if (fields === undefined) {
		return;
	}
	if (!Array.isArray(fields) || fields.length > MAX_BINDING_FIELDS) {
		throw new SiteSurfaceError('surface-invalid', `${context} must be an array of at most ${MAX_BINDING_FIELDS} field names.`);
	}
	for (const field of fields) {
		if (typeof field !== 'string' || !isSafeRecordKey(field) || field.length > 64 || CONTROL_OR_BIDI.test(field)) {
			throw new SiteSurfaceError('surface-invalid', `${context} contains an invalid field name.`);
		}
	}
}

export function validateSchemaComplexity(schema: unknown, context: string): void {
	const err = checkSchemaComplexity(schema, context, {
		maxDepth: MAX_SCHEMA_DEPTH,
		maxNodes: MAX_SCHEMA_NODES,
		maxCombinatorDepth: MAX_SCHEMA_COMBINATOR_DEPTH,
		maxCombinatorBranches: MAX_SCHEMA_COMBINATOR_BRANCHES,
	});
	if (err) {
		throw new SiteSurfaceError('surface-invalid', err);
	}
}

const INVALID_TILDE_ESCAPE = /~(?![01])/;
const ALLOWED_UNDO_KEYS = new Set(['capability', 'input', 'precondition']);
const ALLOWED_UNDO_PRECONDITION_KEYS = new Set(['capability', 'input', 'pointer', 'expect', 'mode']);

function hasUnsafeOwnKey(obj: Record<string, unknown>): boolean {
	return Object.getOwnPropertyNames(obj).some((key) => !isSafeRecordKey(key));
}

function validateUndoPointerShape(pointer: unknown, context: string): void {
	if (typeof pointer !== 'string' || pointer.length > 128 || CONTROL_OR_BIDI.test(pointer)) {
		throw new SiteSurfaceError('surface-invalid-undo', `${context} must be a valid RFC 6901 JSON Pointer.`);
	}
	if (pointer === '') {
		return;
	}
	if (!pointer.startsWith('/') || INVALID_TILDE_ESCAPE.test(pointer)) {
		throw new SiteSurfaceError('surface-invalid-undo', `${context} must be a valid RFC 6901 JSON Pointer starting with "/".`);
	}
	for (const seg of pointer.slice(1).split('/')) {
		const decoded = seg.replace(/~1/g, '/').replace(/~0/g, '~');
		if (decoded.length > 0 && !isSafeRecordKey(decoded)) {
			throw new SiteSurfaceError('surface-invalid-undo', `${context} references an unsafe property key.`);
		}
	}
}

function validateUndoInputShape(rawInput: unknown, context: string): void {
	if (!isPlainObject(rawInput) || hasUnsafeOwnKey(rawInput)) {
		throw new SiteSurfaceError('surface-invalid-undo', `${context} must be an object with safe keys.`);
	}
	const inputEntries = Object.entries(rawInput);
	if (inputEntries.length > MAX_BINDING_FIELDS) {
		throw new SiteSurfaceError('surface-invalid-undo', `${context} declares too many input mappings.`);
	}
	for (const [field, mapping] of inputEntries) {
		if (!isSafeRecordKey(field) || field.length > 64 || CONTROL_OR_BIDI.test(field) || !isPlainObject(mapping) || hasUnsafeOwnKey(mapping)) {
			throw new SiteSurfaceError('surface-invalid-undo', `${context} has an invalid input mapping for "${field}".`);
		}
		const keys = Object.keys(mapping);
		if (keys.length !== 1 || (keys[0] !== 'input' && keys[0] !== 'output')) {
			throw new SiteSurfaceError('surface-invalid-undo', `${context} mapping for "${field}" must specify either "input" or "output".`);
		}
		const target = mapping[keys[0]!];
		if (typeof target !== 'string' || target.length > 128 || CONTROL_OR_BIDI.test(target)) {
			throw new SiteSurfaceError('surface-invalid-undo', `${context} mapping for "${field}" must be a valid string.`);
		}
		if (keys[0] === 'input') {
			if (target.length === 0 || !isSafeRecordKey(target)) {
				throw new SiteSurfaceError('surface-invalid-undo', `${context} mapping for "${field}" uses an unsafe input key.`);
			}
		} else {
			validateUndoPointerShape(target, `${context} output pointer for "${field}"`);
		}
	}
}

function validateUndoPreconditionShape(rawPre: unknown, capName: string): void {
	const context = `Capability "${capName}" undo precondition`;
	if (!isPlainObject(rawPre) || hasUnsafeOwnKey(rawPre)) {
		throw new SiteSurfaceError('surface-invalid-undo', `${context} must be an object with safe keys.`);
	}
	for (const key of Object.keys(rawPre)) {
		if (!ALLOWED_UNDO_PRECONDITION_KEYS.has(key)) {
			throw new SiteSurfaceError('surface-invalid-undo', `${context} has an unknown field "${key}".`);
		}
	}
	if (
		typeof rawPre.capability !== 'string' ||
		rawPre.capability.length === 0 ||
		rawPre.capability.length > 128 ||
		!isSafeRecordKey(rawPre.capability) ||
		CONTROL_OR_BIDI.test(rawPre.capability)
	) {
		throw new SiteSurfaceError('surface-invalid-undo', `${context} must name a valid read capability.`);
	}
	validateUndoInputShape(rawPre.input, `${context} input`);
	validateUndoPointerShape(rawPre.pointer, `${context} pointer`);
	if (!isPlainObject(rawPre.expect) || hasUnsafeOwnKey(rawPre.expect)) {
		throw new SiteSurfaceError('surface-invalid-undo', `${context} expect must be an object with safe keys.`);
	}
	const expectKeys = Object.keys(rawPre.expect);
	if (expectKeys.length !== 1 || (expectKeys[0] !== 'input' && expectKeys[0] !== 'output' && expectKeys[0] !== 'value')) {
		throw new SiteSurfaceError('surface-invalid-undo', `${context} expect must specify exactly one of "input", "output", or "value".`);
	}
	const expectKey = expectKeys[0]!;
	const expectTarget = rawPre.expect[expectKey];
	if (expectKey === 'input') {
		if (
			typeof expectTarget !== 'string' ||
			expectTarget.length === 0 ||
			expectTarget.length > 128 ||
			!isSafeRecordKey(expectTarget) ||
			CONTROL_OR_BIDI.test(expectTarget)
		) {
			throw new SiteSurfaceError('surface-invalid-undo', `${context} expect.input must be a valid safe field name.`);
		}
	} else if (expectKey === 'output') {
		validateUndoPointerShape(expectTarget, `${context} expect.output`);
	} else if (containsUndefinedOrCycle(expectTarget, MAX_JSON_DEPTH) || hasForbiddenProtoKey(expectTarget, MAX_JSON_DEPTH)) {
		throw new SiteSurfaceError('surface-invalid-undo', `${context} expect.value must be a valid prototype-safe finite JSON value.`);
	}
	if (rawPre.mode !== undefined && rawPre.mode !== 'equals' && rawPre.mode !== 'hash') {
		throw new SiteSurfaceError('surface-invalid-undo', `${context} mode must be "equals" or "hash".`);
	}
}

function validateBindingUndoShape(rawUndo: unknown, capName: string): void {
	if (rawUndo === undefined) {
		return;
	}
	if (
		!isPlainObject(rawUndo) ||
		hasUnsafeOwnKey(rawUndo) ||
		typeof rawUndo.capability !== 'string' ||
		rawUndo.capability.length === 0 ||
		rawUndo.capability.length > 128 ||
		!isSafeRecordKey(rawUndo.capability) ||
		CONTROL_OR_BIDI.test(rawUndo.capability) ||
		!isPlainObject(rawUndo.input)
	) {
		throw new SiteSurfaceError('surface-invalid-undo', `Capability "${capName}" has a malformed undo declaration.`);
	}
	for (const key of Object.keys(rawUndo)) {
		if (!ALLOWED_UNDO_KEYS.has(key)) {
			throw new SiteSurfaceError('surface-invalid-undo', `Capability "${capName}" has an unknown undo field "${key}".`);
		}
	}
	validateUndoInputShape(rawUndo.input, `Capability "${capName}" undo`);
	if (rawUndo.precondition !== undefined) {
		validateUndoPreconditionShape(rawUndo.precondition, capName);
	}
}

function validateAnchor(slotId: string, raw: unknown, basePath: string | undefined): void {
	if (!isPlainObject(raw)) {
		throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" is missing a valid anchor in model.anchors.`);
	}
	const anchor = raw as Partial<Anchor>;
	if (!Array.isArray(anchor.pages) || anchor.pages.length === 0 || anchor.pages.length > MAX_ANCHOR_PAGES) {
		throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" anchor must declare 1 to ${MAX_ANCHOR_PAGES} page patterns.`);
	}
	for (const page of anchor.pages) {
		if (typeof page !== 'string' || page.length === 0 || page.length > MAX_PATH_LEN) {
			throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" anchor has an invalid page pattern.`);
		}
		if (!page.startsWith('/') || page.startsWith('//') || page.includes('\\') || page.includes('?') || page.includes('#') || PATH_CONTROL.test(page)) {
			throw new SiteSurfaceError('surface-cross-origin-binding', `Slot "${slotId}" page pattern "${page}" must be a clean on-origin path.`);
		}
		if (ENCODED_TRAVERSAL_RE.test(page) || page.split('/').some((seg) => seg === '.' || seg === '..')) {
			throw new SiteSurfaceError('surface-cross-origin-binding', `Slot "${slotId}" page pattern "${page}" must not contain "." or ".." segments.`);
		}
		const samplePage = page.replace(/:[a-z][a-z0-9_]*/g, 'sample');
		if (basePath !== undefined && !pathWithinBasePath(samplePage, basePath)) {
			throw new SiteSurfaceError('surface-cross-origin-binding', `Slot "${slotId}" page pattern "${page}" escapes basePath "${basePath}".`);
		}
	}
	if (!Array.isArray(anchor.selectors) || anchor.selectors.length === 0 || anchor.selectors.length > MAX_ANCHOR_SELECTORS) {
		throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" anchor must declare 1 to ${MAX_ANCHOR_SELECTORS} CSS selectors.`);
	}
	for (const selector of anchor.selectors) {
		if (typeof selector !== 'string' || selector.trim().length === 0 || selector.length > 256 || PATH_CONTROL.test(selector)) {
			throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" anchor has an invalid CSS selector.`);
		}
	}
	if (typeof anchor.insert !== 'string' || !VALID_INSERT.has(anchor.insert)) {
		throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" anchor has an unsupported insert mode.`);
	}
	if (anchor.landmark !== undefined) {
		if (!isPlainObject(anchor.landmark) || typeof anchor.landmark.role !== 'string' || anchor.landmark.role.trim().length === 0 || anchor.landmark.role.length > 64) {
			throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" anchor landmark must have a valid role.`);
		}
		if (anchor.landmark.name !== undefined && (typeof anchor.landmark.name !== 'string' || anchor.landmark.name.length > MAX_OFFER_TITLE || CONTROL_OR_BIDI.test(anchor.landmark.name))) {
			throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" anchor landmark name is invalid.`);
		}
	}
	if (anchor.locked !== undefined) {
		if (!Array.isArray(anchor.locked) || anchor.locked.length > MAX_LOCKED_AREAS) {
			throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" anchor locked areas must be an array of at most ${MAX_LOCKED_AREAS} selectors.`);
		}
		for (const selector of anchor.locked) {
			if (typeof selector !== 'string' || selector.length > 256 || PATH_CONTROL.test(selector)) {
				throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" anchor has an invalid locked selector.`);
			}
		}
	}
}

/**
 * Validates an untrusted site-declared `host: browser` surface document against
 * all ADR 0024 security boundaries and computes its canonical `surface.hash`
 * locally without mutating any hashed contract field.
 */
export async function validateSiteSurface(
	raw: string | Uint8Array | unknown,
	pageOrigin: string,
	options: { pageUrl?: string; surfaceUrl?: string } = {},
): Promise<ValidatedSiteSurface> {
	if (!isTrustworthyOrigin(pageOrigin)) {
		throw new SiteSurfaceError('surface-insecure-origin', 'Only https:// pages (or http:// on localhost) can declare app surfaces.');
	}

	let parsed: unknown;
	if (raw instanceof Uint8Array) {
		if (raw.byteLength > MAX_SURFACE_BYTES) {
			throw new SiteSurfaceError('surface-too-large', `The declared surface exceeds the ${Math.round(MAX_SURFACE_BYTES / 1024)} KiB limit.`);
		}
		let text: string;
		try {
			text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
		} catch {
			throw new SiteSurfaceError('surface-invalid', 'The declared surface is not valid UTF-8 text.');
		}
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new SiteSurfaceError('surface-invalid', 'The declared surface is not valid JSON.');
		}
	} else if (typeof raw === 'string') {
		if (new TextEncoder().encode(raw).byteLength > MAX_SURFACE_BYTES) {
			throw new SiteSurfaceError('surface-too-large', `The declared surface exceeds the ${Math.round(MAX_SURFACE_BYTES / 1024)} KiB limit.`);
		}
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new SiteSurfaceError('surface-invalid', 'The declared surface is not valid JSON.');
		}
	} else {
		const checkRawUndoExpectValues = (): void => {
			try {
				if (!isPlainObject(raw) || !isPlainObject(raw.capabilities)) {
					return;
				}
				const entries = Object.entries(raw.capabilities);
				if (entries.length > MAX_SURFACE_CAPABILITIES) {
					return;
				}
				for (const [capName, rawCap] of entries) {
					if (!isPlainObject(rawCap) || !isPlainObject(rawCap.binding)) {
						continue;
					}
					const rawUndo = rawCap.binding.undo;
					if (!isPlainObject(rawUndo) || !isPlainObject(rawUndo.precondition)) {
						continue;
					}
					const rawExpect = rawUndo.precondition.expect;
					if (isPlainObject(rawExpect) && Object.hasOwn(rawExpect, 'value') && containsUndefinedOrCycle(rawExpect.value, MAX_JSON_DEPTH)) {
						throw new SiteSurfaceError(
							'surface-invalid-undo',
							`Capability "${capName}" undo precondition expect.value must be a valid prototype-safe finite JSON value.`,
						);
					}
				}
			} catch (error) {
				if (error instanceof SiteSurfaceError) {
					throw error;
				}
				throw new SiteSurfaceError('surface-invalid', 'The declared surface is not serializable JSON.');
			}
		};
		let serialized: string;
		let hasNonFinite = false;
		try {
			serialized = JSON.stringify(raw, (_key, value) => {
				if (typeof value === 'number' && !Number.isFinite(value)) {
					hasNonFinite = true;
				}
				return value;
			});
		} catch {
			checkRawUndoExpectValues();
			throw new SiteSurfaceError('surface-invalid', 'The declared surface is not serializable JSON.');
		}
		if (typeof serialized !== 'string') {
			throw new SiteSurfaceError('surface-invalid', 'The declared surface must be a JSON object.');
		}
		if (new TextEncoder().encode(serialized).byteLength > MAX_SURFACE_BYTES) {
			throw new SiteSurfaceError('surface-too-large', `The declared surface exceeds the ${Math.round(MAX_SURFACE_BYTES / 1024)} KiB limit.`);
		}
		checkRawUndoExpectValues();
		if (hasNonFinite) {
			try {
				if (isPlainObject(raw) && isPlainObject(raw.capabilities)) {
					const entries = Object.entries(raw.capabilities);
					if (entries.length <= MAX_SURFACE_CAPABILITIES) {
						for (const [capName, rawCap] of entries) {
							if (isPlainObject(rawCap) && isPlainObject(rawCap.binding) && rawCap.binding.undo !== undefined) {
								validateBindingUndoShape(rawCap.binding.undo, capName);
							}
						}
					}
				}
			} catch (error) {
				if (error instanceof SiteSurfaceError) {
					throw error;
				}
				throw new SiteSurfaceError('surface-invalid', 'The declared surface contains a non-finite number.');
			}
			throw new SiteSurfaceError('surface-invalid', 'The declared surface contains a non-finite number.');
		}
		parsed = JSON.parse(serialized);
	}

	try {
		checkJsonDepth(parsed, MAX_JSON_DEPTH, 'surface-invalid');
	} catch (err) {
		throw mapOfferErrorToSurfaceError(err);
	}

	if (!isPlainObject(parsed)) {
		throw new SiteSurfaceError('surface-invalid', 'The declared surface must be a JSON object.');
	}
	if (parsed.host !== HOST) {
		throw new SiteSurfaceError('surface-invalid', `Site-declared app surfaces must declare host: "${HOST}".`);
	}
	if (parsed.triggers !== undefined) {
		throw new SiteSurfaceError('surface-invalid', 'Site-declared app surfaces cannot declare unattended triggers.');
	}

	// Enforce structural bounds and safe keys before full schema compilation.
	for (const [field, limit] of [
		['slots', MAX_SURFACE_SLOTS],
		['capabilities', MAX_SURFACE_CAPABILITIES],
		['scopes', MAX_SURFACE_SCOPES],
	] as const) {
		const bag = parsed[field];
		if (!isPlainObject(bag)) {
			throw new SiteSurfaceError('surface-invalid', `Surface "${field}" must be an object.`);
		}
		const keys = Object.keys(bag);
		if (keys.length > limit) {
			throw new SiteSurfaceError('surface-invalid', `Surface "${field}" exceeds the ${limit}-entry limit.`);
		}
		if (keys.some((k) => !isSafeRecordKey(k))) {
			throw new SiteSurfaceError('surface-invalid', `Surface "${field}" contains an unsafe property name.`);
		}
	}
	if (parsed.audiences !== undefined) {
		if (!Array.isArray(parsed.audiences) || parsed.audiences.length > MAX_SURFACE_AUDIENCES) {
			throw new SiteSurfaceError('surface-invalid', `Surface audiences must be an array of at most ${MAX_SURFACE_AUDIENCES} roles.`);
		}
	}

	// Check declared hash explicitly if present, even if it has a non-sha256 format.
	if (parsed.hash !== undefined) {
		if (typeof parsed.hash !== 'string') {
			throw new SiteSurfaceError('surface-hash-mismatch', 'Surface hash must be a sha256:<hex> string.');
		}
		const computed = await hashSurface(parsed as unknown as Surface);
		if (parsed.hash !== computed) {
			throw new SiteSurfaceError('surface-hash-mismatch', `Declared surface hash (${parsed.hash}) does not match computed hash (${computed}).`);
		}
	}

	// Enforce extension-only slots before core schema validation so non-extension kinds
	// (e.g. `side-panel` or `owned`) always report `surface-invalid-slot` (Contract 3).
	const rawSlots = parsed.slots as Record<string, unknown>;
	const rawSlotEntries = Object.entries(rawSlots);
	if (rawSlotEntries.length === 0) {
		throw new SiteSurfaceError('surface-invalid-slot', 'Site-declared app surface must declare at least one extension slot.');
	}
	for (const [slotId, rawSlot] of rawSlotEntries) {
		if (!isPlainObject(rawSlot) || rawSlot.kind !== 'extension') {
			const kind = isPlainObject(rawSlot) ? String(rawSlot.kind) : typeof rawSlot;
			throw new SiteSurfaceError(
				'surface-invalid-slot',
				`Slot "${slotId}" has kind "${kind}"; site-declared app surfaces may only declare "extension" slots.`,
			);
		}
		if (rawSlot.provides !== undefined) {
			validateSchemaComplexity(rawSlot.provides, `Slot "${slotId}" provides schema`);
		}
		if (rawSlot.options !== undefined) {
			validateSchemaComplexity(rawSlot.options, `Slot "${slotId}" options schema`);
		}
	}

	// Enforce schema complexity bounds on capability input/output schemas before compilation or projection.
	const rawCaps = parsed.capabilities as Record<string, unknown>;
	for (const [capName, rawCap] of Object.entries(rawCaps)) {
		if (!isPlainObject(rawCap)) {
			continue;
		}
		if (rawCap.input !== undefined) {
			validateSchemaComplexity(rawCap.input, `Capability "${capName}" input schema`);
		}
		if (rawCap.output !== undefined) {
			validateSchemaComplexity(rawCap.output, `Capability "${capName}" output schema`);
		}
	}

	const coreResult = await validateSurface(parsed);
	if (!coreResult.ok || !coreResult.surface) {
		const hashDiag = coreResult.diagnostics.find((d) => d.code === 'surface-hash-mismatch');
		if (hashDiag) {
			throw new SiteSurfaceError('surface-hash-mismatch', hashDiag.message);
		}
		const detail = coreResult.diagnostics
			.filter((d) => d.severity === 'error')
			.map((d) => d.message)
			.slice(0, 3)
			.join(' ');
		throw new SiteSurfaceError('surface-invalid', detail ? `Invalid surface: ${detail}` : 'Invalid surface document.');
	}

	const surface = coreResult.surface;
	const computedHash = coreResult.hash!;

	// Validate model (`AppModel`).
	if (!isPlainObject(surface.model)) {
		throw new SiteSurfaceError('surface-invalid', 'Browser surface is missing model.');
	}
	const rawModel = surface.model as Partial<AppModel>;
	if (!isPlainObject(rawModel.app) || !isPlainObject(rawModel.viewer) || !isPlainObject(rawModel.anchors)) {
		throw new SiteSurfaceError('surface-invalid', 'Browser surface model must define app, viewer, and anchors.');
	}
	const app = rawModel.app as Partial<AppModel['app']>;
	if (typeof app.id !== 'string' || !APP_ID_RE.test(app.id)) {
		throw new SiteSurfaceError('surface-invalid', 'model.app.id must be a lowercase identifier (e.g. "issuedesk").');
	}
	const appTitle = validateSafeTitle(app.title, 'model.app.title');
	if (!Array.isArray(app.origins) || app.origins.length === 0 || app.origins.length > 4) {
		throw new SiteSurfaceError('surface-cross-origin-binding', 'model.app.origins must list the declaring origin.');
	}
	const expectedOriginPattern = `${pageOrigin}/*`;
	for (const declaredOrigin of app.origins) {
		if (typeof declaredOrigin !== 'string' || declaredOrigin !== expectedOriginPattern) {
			throw new SiteSurfaceError(
				'surface-cross-origin-binding',
				`model.app.origins must be locked strictly to "${expectedOriginPattern}" (got "${String(declaredOrigin)}").`,
			);
		}
	}
	const basePath = validateBasePath(app.basePath);
	if (basePath !== undefined) {
		if (options.pageUrl !== undefined && !exactOriginMatches(pageOrigin, options.pageUrl, basePath)) {
			throw new SiteSurfaceError('surface-cross-origin-binding', `The page URL is outside the surface’s declared basePath "${basePath}".`);
		}
		if (options.surfaceUrl !== undefined && !exactOriginMatches(pageOrigin, options.surfaceUrl, basePath)) {
			throw new SiteSurfaceError('surface-cross-origin-binding', `The surface URL is outside the surface’s declared basePath "${basePath}".`);
		}
	}

	// Validate scopes titles.
	for (const [scopeName, scope] of Object.entries(surface.scopes)) {
		validateSafeTitle(scope.title, `scope "${scopeName}" title`);
	}

	// Validate slots and 1:1 model.anchors mapping (`extension` slots only).
	const slotEntries = Object.entries(surface.slots);
	if (slotEntries.length === 0) {
		throw new SiteSurfaceError('surface-invalid-slot', 'Site-declared app surface must declare at least one extension slot.');
	}
	const rawAnchors = rawModel.anchors as Record<string, unknown>;
	for (const anchorKey of Object.keys(rawAnchors)) {
		if (!isSafeRecordKey(anchorKey) || !Object.hasOwn(surface.slots, anchorKey)) {
			throw new SiteSurfaceError('surface-invalid-slot', `model.anchors declares anchor "${anchorKey}" with no matching slot.`);
		}
	}
	for (const [slotId, slot] of slotEntries) {
		if (slot.kind !== 'extension') {
			throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" has kind "${slot.kind}"; site-declared app surfaces may only declare "extension" slots.`);
		}
		validateSafeTitle(slot.title, `slot "${slotId}" title`);
		if (!Object.hasOwn(rawAnchors, slotId)) {
			throw new SiteSurfaceError('surface-invalid-slot', `Slot "${slotId}" has no anchor in model.anchors.`);
		}
		validateAnchor(slotId, rawAnchors[slotId], basePath);
	}

	// Validate viewer binding (must be GET/HEAD without body, on-origin, safe X-* headers).
	const rawViewer = rawModel.viewer as Partial<AppModel['viewer']>;
	if (typeof rawViewer.role !== 'string' || rawViewer.role.length > 128 || CONTROL_OR_BIDI.test(rawViewer.role) || (rawViewer.role !== '' && !rawViewer.role.startsWith('/'))) {
		throw new SiteSurfaceError('surface-invalid', 'model.viewer.role must be a valid JSON Pointer starting with "/".');
	}
	if (rawViewer.role !== '') {
		for (const seg of rawViewer.role.slice(1).split('/')) {
			const decoded = seg.replace(/~1/g, '/').replace(/~0/g, '~');
			if (!isSafeRecordKey(decoded)) {
				throw new SiteSurfaceError('surface-invalid', 'model.viewer.role references an unsafe property key.');
			}
		}
	}
	if (!isPlainObject(rawViewer.binding)) {
		throw new SiteSurfaceError('surface-invalid', 'model.viewer.binding must be an HTTP binding object.');
	}
	const viewerBinding = rawViewer.binding as Partial<HttpBinding>;
	if (typeof viewerBinding.method !== 'string' || !VALID_READ_METHODS.has(viewerBinding.method)) {
		throw new SiteSurfaceError('surface-unsafe-read-method', `model.viewer.binding must use GET or HEAD (got "${String(viewerBinding.method)}").`);
	}
	if (viewerBinding.body !== undefined) {
		throw new SiteSurfaceError('surface-unsafe-read-method', 'model.viewer.binding cannot declare a request body.');
	}
	validateBindingPath(viewerBinding.path, pageOrigin, basePath, 'model.viewer.binding');
	validateBindingHeaders(viewerBinding.headers, 'model.viewer.binding');
	validateFieldList(viewerBinding.query, 'model.viewer.binding.query');

	// Validate every capability HTTP binding.
	for (const [capName, cap] of Object.entries(surface.capabilities)) {
		validateCapabilityBinding(capName, cap, pageOrigin, basePath);
	}

	// Validate undo graph invariants.
	const undoErrors = undoProblems(surface.capabilities);
	if (undoErrors.length > 0) {
		throw new SiteSurfaceError('surface-invalid-undo', undoErrors.join(' '));
	}

	// Stamp computed hash without mutating any hashed fields (preserves contract hash purity).
	const stamped: Surface = { ...surface, hash: computedHash };
	return {
		surface: stamped,
		hash: computedHash,
		origin: pageOrigin,
		title: appTitle,
		...(basePath !== undefined ? { basePath } : {}),
	};
}

function validateCapabilityBinding(capName: string, cap: Capability, origin: string, basePath: string | undefined): void {
	if (!isPlainObject(cap.binding)) {
		throw new SiteSurfaceError('surface-invalid', `Capability "${capName}" is missing an HTTP binding.`);
	}
	const binding = cap.binding as Record<string, unknown>;
	const method = binding.method;
	if (cap.kind === 'read') {
		if (typeof method !== 'string' || !VALID_READ_METHODS.has(method)) {
			throw new SiteSurfaceError('surface-unsafe-read-method', `Read capability "${capName}" must use GET or HEAD (got "${String(method)}").`);
		}
		if (binding.body !== undefined) {
			throw new SiteSurfaceError('surface-unsafe-read-method', `Read capability "${capName}" cannot declare a request body.`);
		}
	} else {
		if (typeof method !== 'string' || !VALID_WRITE_METHODS.has(method)) {
			throw new SiteSurfaceError('surface-invalid', `Write capability "${capName}" must use POST, PUT, PATCH, or DELETE (got "${String(method)}").`);
		}
	}
	validateBindingPath(binding.path, origin, basePath, `Capability "${capName}"`);
	validateBindingHeaders(binding.headers, `Capability "${capName}"`);
	validateFieldList(binding.query, `Capability "${capName}" binding.query`);
	validateFieldList(binding.body, `Capability "${capName}" binding.body`);
	validateBindingUndoShape(binding.undo, capName);
}
