import { compileSchema, type Capability, type SchemaError } from '@swissspidy/graft-core';
import { pathWithinBasePath } from './pages.ts';
import { httpBinding, type HttpBinding } from './surface.ts';

/**
 * Capability calls as requests to the app's own API, shared by the
 * extension's gateway (with the viewer's session) and the sandbox (with a
 * fixture user's). A request only ever goes to the page's own origin, to
 * the binding's path, with input fields where the binding puts them. The
 * response is cut down to the capability's declared output before
 * anything (the UI, the data model, a check) sees it, and must then match
 * it: a response that does not is drift, not data.
 */

export class CallError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly details?: string[],
	) {
		super(message);
		this.name = 'CallError';
	}
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown) => (typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value));

const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;

/** The request a binding makes for an input on an origin (and optional multi-tenant `basePath`). */
export function buildRequest(
	binding: HttpBinding,
	input: unknown,
	origin: string,
	basePath?: string,
	credentials: RequestCredentials = 'include',
): { url: string; init: RequestInit } {
	if (!binding.path.startsWith('/') || binding.path.startsWith('//') || binding.path.includes('\\') || /[?#\u0000-\u001f\u007f]/.test(binding.path)) {
		throw new CallError('graft_invalid_binding', 'The binding path must stay on the app’s origin.');
	}
	if (ENCODED_TRAVERSAL_RE.test(binding.path) || binding.path.split('/').some((part) => part === '.' || part === '..')) {
		throw new CallError('graft_invalid_binding', 'The binding path must not contain "." or ".." segments.');
	}
	if ((binding.method === 'GET' || binding.method === 'HEAD') && binding.body !== undefined) {
		throw new CallError('graft_invalid_binding', `${binding.method} bindings cannot send a request body.`);
	}
	const fields = isObject(input) ? input : {};
	const path = binding.path.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (_, name: string) => {
		const value = Object.hasOwn(fields, name) ? fields[name] : undefined;
		if (value === undefined || value === null || value === '') {
			throw new CallError('graft_invalid_input', `The input has no "${name}" for the request path.`);
		}
		const segment = text(value);
		// encodeURIComponent leaves dots alone, and URL resolves "." and "..": they would leave the binding's path.
		if (segment === '.' || segment === '..') {
			throw new CallError('graft_invalid_input', `"${name}" is not a valid path segment.`);
		}
		return encodeURIComponent(segment);
	});
	if (path.split('/').some((part) => part === '.' || part === '..')) {
		throw new CallError('graft_invalid_input', 'The request path must not contain "." or ".." segments.');
	}
	const url = new URL(path, origin);
	if (url.origin !== new URL(origin).origin || url.pathname !== path) {
		throw new CallError('graft_invalid_binding', 'The binding leaves the app.');
	}
	if (basePath !== undefined && !pathWithinBasePath(url.pathname, basePath)) {
		throw new CallError('graft_invalid_binding', `The binding leaves the app’s basePath (${basePath}).`);
	}
	for (const name of binding.query ?? []) {
		const value = Object.hasOwn(fields, name) ? fields[name] : undefined;
		if (value !== undefined && value !== null) {
			url.searchParams.set(name, text(value));
		}
	}
	const headers: Record<string, string> = { accept: 'application/json', ...binding.headers };
	const init: RequestInit = { method: binding.method, headers, credentials, redirect: 'error', cache: 'no-store' };
	if (binding.body) {
		headers['content-type'] = 'application/json';
		init.body = JSON.stringify(
			Object.fromEntries(binding.body.filter((name) => Object.hasOwn(fields, name) && fields[name] !== undefined).map((name) => [name, fields[name]])),
		);
	}
	return { url: url.href, init };
}

/**
 * A value cut down to what a schema declares: object properties it does
 * not list are dropped, recursively through `properties`, `items` and
 * `anyOf`/`oneOf` branches. Whatever the app adds to its responses never
 * reaches a build.
 */
export function project(schema: unknown, value: unknown): unknown {
	if (!isObject(schema)) {
		return value;
	}
	for (const key of ['anyOf', 'oneOf'] as const) {
		const branches = schema[key];
		if (Array.isArray(branches)) {
			for (const branch of branches) {
				const projected = project(branch, value);
				if (compileSchema(branch as object)(projected)) {
					return projected;
				}
			}
			return value;
		}
	}
	if (Array.isArray(value)) {
		return schema.items === undefined ? value : value.map((item) => project(schema.items, item));
	}
	if (isObject(value) && isObject(schema.properties)) {
		const properties = schema.properties;
		return Object.fromEntries(Object.entries(value).filter(([key]) => Object.hasOwn(properties, key)).map(([key, inner]) => [key, project(properties[key], inner)]));
	}
	return value;
}

/** Runs a capability against the app on `origin` with `fetch` (which carries the session), and returns its projected output. */
export async function perform(
	capability: Capability,
	input: unknown,
	origin: string,
	fetch: Fetch,
	basePath?: string,
	signal?: AbortSignal,
	credentials: RequestCredentials = 'include',
): Promise<unknown> {
	const binding = httpBinding(capability);
	const { url, init } = buildRequest(binding, input, origin, basePath, credentials);
	const requestInit: RequestInit = signal ? { ...init, signal } : init;
	let response: Response;
	try {
		response = await fetch(url, requestInit);
	} catch (error) {
		throw new CallError('host_unreachable', `The app did not answer: ${(error as Error).message}`);
	}
	if (response.status === 401) {
		throw new CallError('host_unauthorized', 'You are not signed in to the app.');
	}
	if (response.status === 403) {
		throw new CallError('host_forbidden', 'The app refused this for your account.');
	}
	if (!response.ok) {
		throw new CallError('host_error', `The app answered ${response.status}.`);
	}
	if (response.status === 204 || binding.method === 'HEAD') {
		const { output, problems } = checkEmptyOutput(capability);
		if (problems.length > 0) {
			throw new CallError('graft_drift', `The app's answer no longer matches what this customization expects (${problems.slice(0, 3).join('; ')}).`, problems);
		}
		return output;
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		throw new CallError('graft_drift', 'The app did not answer with JSON.');
	}
	const { output, problems } = checkOutput(capability, body);
	if (problems.length > 0) {
		throw new CallError('graft_drift', `The app's answer no longer matches what this customization expects (${problems.slice(0, 3).join('; ')}).`, problems);
	}
	return output;
}

/** A schema error in words, the same on every schema engine. */
function describeProblem(error: SchemaError): string {
	const at = error.instancePath || '/';
	const missing = error.params.missingProperty;
	return error.keyword === 'required' && typeof missing === 'string' ? `${at} is missing "${missing}"` : `${at} ${error.message ?? error.keyword}`;
}

/** A response body cut down to a capability's output, and how it fails to match it (empty when it does). */
export function checkOutput(capability: Capability, body: unknown): { output: unknown; problems: string[] } {
	const output = project(capability.output, body);
	const validate = compileSchema(capability.output as object);
	if (validate(output)) {
		return { output, problems: [] };
	}
	const problems = (validate.errors ?? []).map(describeProblem);
	// Some engines (such as cfworker on a `false` schema) can return false with no error units left.
	return { output, problems: problems.length > 0 ? problems : ['/ does not match the declared output schema'] };
}

/** An empty (HTTP 204 or HEAD) response checked against a capability's output: accepts `null`, then `{}`. */
export function checkEmptyOutput(capability: Capability): { output: unknown; problems: string[] } {
	const asNull = checkOutput(capability, null);
	if (asNull.problems.length === 0) {
		return asNull;
	}
	const asEmpty = checkOutput(capability, {});
	return asEmpty.problems.length === 0 ? asEmpty : asNull;
}

/** Resolves an RFC 6901 JSON Pointer (`""` for root, or `/seg/...` with `~1` -> `/` and `~0` -> `~`). */
function resolveJsonPointer(root: unknown, pointer: string): unknown {
	if (pointer === '') {
		return root;
	}
	if (!pointer.startsWith('/')) {
		return undefined;
	}
	return pointer
		.slice(1)
		.split('/')
		.reduce<unknown>((value, rawSegment) => {
			const key = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
			if (Array.isArray(value)) {
				if (!/^(?:0|[1-9][0-9]*)$/.test(key)) {
					return undefined;
				}
				const idx = Number(key);
				return idx < value.length ? value[idx] : undefined;
			}
			return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
		}, root);
}

/** The viewer's role from the app's "who am I" endpoint. */
export async function viewerRole(
	viewer: { binding: HttpBinding; role: string },
	origin: string,
	fetch: Fetch,
	basePath?: string,
	credentials: RequestCredentials = 'include',
): Promise<string | undefined> {
	const { url, init } = buildRequest(viewer.binding, {}, origin, basePath, credentials);
	const response = await fetch(url, init);
	if (!response.ok) {
		return undefined;
	}
	let body: unknown;
	try {
		body = (await response.json()) as unknown;
	} catch {
		return undefined;
	}
	const role = resolveJsonPointer(body, viewer.role);
	return typeof role === 'string' ? role : undefined;
}
