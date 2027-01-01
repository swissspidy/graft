// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { hashSurface, type Surface } from '@swissspidy/graft-core';
import { tasklet } from '../src/apps/tasklet.ts';
import { chromeSurface } from '../src/browser/surface.ts';
import { extensionManifest } from '../src/extension/manifest.ts';
import { DEFAULT_LOCKED_AREAS, mergeLockedAreas, resolveAnchor } from '../src/host/anchor.ts';
import { describers } from '../src/host/describe.ts';
import { contractHostGuide } from '../src/host/guide.ts';
import { buildRequest, perform, project, viewerRole } from '../src/host/http.ts';
import { computeIntegrity, normalizeOfferLinks, verifyIntegrity } from '../src/host/offers.ts';
import { exactOriginMatches, pathWithinBasePath, slotProps } from '../src/host/pages.ts';
import {
	mapOfferErrorToSurfaceError,
	originPermissionPattern,
	siteContentScriptId,
	siteContentScriptMatches,
	SiteSurfaceError,
	validateSiteSurface,
} from '../src/host/site-surfaces.ts';
import { appSurface, type Anchor, type AppDescription } from '../src/host/surface.ts';

const ORIGIN = 'https://issues.example';

function makeValidDescription(origin: string = ORIGIN, extra: Partial<AppDescription> = {}): AppDescription {
	const prefix = extra.basePath ?? '';
	return {
		id: 'issuedesk',
		title: 'IssueDesk',
		origins: [`${origin}/*`],
		roles: ['viewer', 'maintainer'],
		viewer: {
			binding: { method: 'GET', path: `${prefix}/api/me` },
			role: '/role',
		},
		slots: {
			'board.sidebar': {
				kind: 'extension',
				title: 'Board sidebar',
				at: {
					pages: [`${prefix || '/'}`, `${prefix}/boards/:board`],
					selectors: ['[data-testid="board-sidebar"]'],
					landmark: { role: 'complementary', name: 'Board sidebar' },
					insert: 'append',
				},
			},
		},
		capabilities: {
			'issues.list': {
				kind: 'read',
				input: { type: 'object', properties: { status: { type: 'string' } }, additionalProperties: false },
				output: { type: 'object', properties: { issues: { type: 'array', items: { type: 'object' } } }, required: ['issues'] },
				scopes: ['issues:read'],
				binding: { method: 'GET', path: `${prefix}/api/issues`, query: ['status'] },
			},
			'issues.close': {
				kind: 'write',
				input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
				output: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } }, required: ['id', 'status'] },
				scopes: ['issues:write'],
				binding: {
					method: 'POST',
					path: `${prefix}/api/issues/{id}/close`,
					headers: { 'X-IssueDesk-Csrf': '1' },
					undo: { capability: 'issues.reopen', input: { id: { input: 'id' } } },
				},
			},
			'issues.reopen': {
				kind: 'write',
				input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
				output: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } }, required: ['id', 'status'] },
				scopes: ['issues:write'],
				binding: { method: 'POST', path: `${prefix}/api/issues/{id}/reopen`, headers: { 'X-IssueDesk-Csrf': '1' } },
			},
		},
		scopes: {
			'issues:read': { title: 'Read issues', host: ['viewer', 'maintainer'] },
			'issues:write': { title: 'Close and reopen issues', host: ['maintainer'] },
		},
		...extra,
	};
}

async function makeValidSurface(origin: string = ORIGIN, extra: Partial<AppDescription> = {}): Promise<Surface> {
	const raw = appSurface(makeValidDescription(origin, extra));
	const hash = await hashSurface(raw);
	return { ...raw, hash };
}

describe('site-declared app surface boundary validation (Contract 3)', () => {
	it('accepts a valid surface, computes its canonical hash locally, and preserves contract hash purity', async () => {
		const surface = await makeValidSurface();
		const originalHash = surface.hash!;
		const validated = await validateSiteSurface(JSON.stringify(surface), ORIGIN, {
			pageUrl: `${ORIGIN}/boards/core`,
			surfaceUrl: `${ORIGIN}/graft/surface.json`,
		});

		expect(validated.hash).toBe(originalHash);
		expect(validated.surface.hash).toBe(originalHash);
		expect(await hashSurface(validated.surface)).toBe(originalHash);
		expect(validated.title).toBe('IssueDesk');
		// Must NOT mutate hashed model.anchors[*].locked when validating.
		const model = validated.surface.model as { anchors: Record<string, Anchor> };
		expect(model.anchors['board.sidebar']!.locked).toBeUndefined();
	});

	it('accepts HEAD read bindings and omits body', async () => {
		const surface = await makeValidSurface();
		delete surface.hash;
		(surface.capabilities['issues.list']!.binding as Record<string, unknown>).method = 'HEAD';
		const validated = await validateSiteSurface(JSON.stringify(surface), ORIGIN);
		expect(validated.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	it('emits all 12 Contract 3 refusal codes across discovery, integrity, and surface validation', async () => {
		const valid = await makeValidSurface();
		const validBytes = new TextEncoder().encode(JSON.stringify(valid));
		const validSri = await computeIntegrity(validBytes);

		// 1. surface-insecure-origin (both normalizeOfferLinks and validateSiteSurface)
		const insecureLinks = normalizeOfferLinks(
			[{ kind: 'surface', href: '/graft/surface.json', integrity: validSri, title: 'Insecure' }],
			'http://plain.example/',
		);
		expect(insecureLinks[0]?.error?.code).toBe('surface-insecure-origin');
		await expect(validateSiteSurface(validBytes, 'http://plain.example')).rejects.toMatchObject({
			code: 'surface-insecure-origin',
		});

		// 2. surface-cross-origin
		const crossLinks = normalizeOfferLinks(
			[{ kind: 'surface', href: 'https://evil.example/surface.json', integrity: validSri, title: 'Cross' }],
			`${ORIGIN}/`,
		);
		expect(crossLinks[0]?.error?.code).toBe('surface-cross-origin');

		// 3. surface-missing-integrity
		const missingSriLinks = normalizeOfferLinks(
			[{ kind: 'surface', href: '/graft/surface.json', integrity: null, title: 'No SRI' }],
			`${ORIGIN}/`,
		);
		expect(missingSriLinks[0]?.error?.code).toBe('surface-missing-integrity');

		// 4. surface-integrity-mismatch (via verifyIntegrity + mapOfferErrorToSurfaceError)
		const wrongSri = await computeIntegrity(new TextEncoder().encode('tampered'));
		await expect(verifyIntegrity(validBytes, wrongSri).catch((e) => Promise.reject(mapOfferErrorToSurfaceError(e)))).rejects.toMatchObject({
			code: 'surface-integrity-mismatch',
		});

		// 5. surface-too-large (> 256 KiB)
		const huge = new Uint8Array(256 * 1024 + 1);
		await expect(validateSiteSurface(huge, ORIGIN)).rejects.toMatchObject({ code: 'surface-too-large' });

		// 6. surface-hash-mismatch
		const wrongHash = structuredClone(valid);
		wrongHash.hash = `sha256:${'a'.repeat(64)}`;
		await expect(validateSiteSurface(JSON.stringify(wrongHash), ORIGIN)).rejects.toMatchObject({ code: 'surface-hash-mismatch' });

		// 7. surface-invalid (bad JSON, wrong host, triggers declared, control chars in title)
		await expect(validateSiteSurface('{not json', ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });
		const wrongHost = structuredClone(valid);
		delete wrongHost.hash;
		wrongHost.host = 'chrome';
		await expect(validateSiteSurface(JSON.stringify(wrongHost), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });
		const withTriggers = structuredClone(valid) as unknown as Record<string, unknown>;
		delete withTriggers.hash;
		withTriggers.triggers = { minInterval: 60, maxPerRun: 5, capabilities: [], events: {} };
		await expect(validateSiteSurface(JSON.stringify(withTriggers), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		// 8. surface-unsafe-read-method (POST read, GET read with body, POST viewer)
		const postRead = structuredClone(valid);
		delete postRead.hash;
		(postRead.capabilities['issues.list']!.binding as Record<string, unknown>).method = 'POST';
		await expect(validateSiteSurface(JSON.stringify(postRead), ORIGIN)).rejects.toMatchObject({ code: 'surface-unsafe-read-method' });

		const getWithBody = structuredClone(valid);
		delete getWithBody.hash;
		(getWithBody.capabilities['issues.list']!.binding as Record<string, unknown>).body = ['status'];
		await expect(validateSiteSurface(JSON.stringify(getWithBody), ORIGIN)).rejects.toMatchObject({ code: 'surface-unsafe-read-method' });

		const postViewer = structuredClone(valid);
		delete postViewer.hash;
		((postViewer.model as Record<string, unknown>).viewer as { binding: Record<string, unknown> }).binding.method = 'POST';
		await expect(validateSiteSurface(JSON.stringify(postViewer), ORIGIN)).rejects.toMatchObject({ code: 'surface-unsafe-read-method' });

		// 9. surface-cross-origin-binding (model.app.origins mismatch, absolute URL path, protocol-relative, .., %2e%2e, backslash, basePath escape)
		const badOrigin = structuredClone(valid);
		delete badOrigin.hash;
		((badOrigin.model as Record<string, unknown>).app as { origins: string[] }).origins = ['https://evil.example/*'];
		await expect(validateSiteSurface(JSON.stringify(badOrigin), ORIGIN)).rejects.toMatchObject({ code: 'surface-cross-origin-binding' });

		for (const badPath of ['https://evil.example/api', '//evil.example/api', '/api/../secret', '/api/%2e%2e/secret', '/api\\secret', '/api/issues?a=1']) {
			const badBinding = structuredClone(valid);
			delete badBinding.hash;
			(badBinding.capabilities['issues.list']!.binding as Record<string, unknown>).path = badPath;
			await expect(validateSiteSurface(JSON.stringify(badBinding), ORIGIN)).rejects.toMatchObject({ code: 'surface-cross-origin-binding' });
		}

		// 10. surface-forbidden-header (Authorization, Cookie, method overrides, X-Forwarded-*, CRLF, C1/bidi, >5 headers)
		for (const badHeaders of [
			{ Authorization: 'Bearer tok' },
			{ Cookie: 'sid=1' },
			{ 'X-HTTP-Method': 'DELETE' },
			{ 'X-HTTP-Method-Override': 'DELETE' },
			{ 'X-Override-Method': 'DELETE' },
			{ 'X-Original-Host': 'evil.example' },
			{ 'X-Forwarded-For': '1.2.3.4' },
			{ 'X-Forwarded-Prefix': '/app2' },
			{ 'X-Forwarded-Port': '8080' },
			{ 'X-Forwarded-By': 'proxy' },
			{ 'X-Ok': 'bad\r\nvalue' },
			{ 'X-Ok': 'bad\u0085value' },
			{ 'X-Ok': 'bad\u202evalue' },
			{ 'X-A': '1', 'X-B': '2', 'X-C': '3', 'X-D': '4', 'X-E': '5', 'X-F': '6' },
		]) {
			const badHdr = structuredClone(valid);
			delete badHdr.hash;
			(badHdr.capabilities['issues.list']!.binding as Record<string, unknown>).headers = badHeaders;
			await expect(validateSiteSurface(JSON.stringify(badHdr), ORIGIN)).rejects.toMatchObject({ code: 'surface-forbidden-header' });
		}

		// 11. surface-invalid-undo (undo targeting read capability, unknown capability, wider scope, malformed shape)
		const undoRead = structuredClone(valid);
		delete undoRead.hash;
		(undoRead.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
			capability: 'issues.list',
			input: { status: { input: 'id' } },
		};
		await expect(validateSiteSurface(JSON.stringify(undoRead), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid-undo' });

		// 12. surface-invalid-slot (kind === 'owned', kind === 'side-panel', missing anchor, orphan anchor)
		const ownedSlot = structuredClone(valid);
		delete ownedSlot.hash;
		ownedSlot.slots['board.sidebar']!.kind = 'owned';
		await expect(validateSiteSurface(JSON.stringify(ownedSlot), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid-slot' });

		const sidePanelSlot = structuredClone(valid) as unknown as {
			hash?: string;
			slots: Record<string, { kind: string }>;
		};
		delete sidePanelSlot.hash;
		sidePanelSlot.slots['board.sidebar']!.kind = 'side-panel';
		await expect(validateSiteSurface(JSON.stringify(sidePanelSlot), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid-slot' });

		const orphanAnchor = structuredClone(valid);
		delete orphanAnchor.hash;
		((orphanAnchor.model as Record<string, unknown>).anchors as Record<string, unknown>)['ghost.slot'] = {
			pages: ['/'],
			selectors: ['#ghost'],
			insert: 'append',
		};
		await expect(validateSiteSurface(JSON.stringify(orphanAnchor), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid-slot' });
	});

	it('enforces multi-tenant basePath boundaries strictly on bindings, pages, and URL matching', async () => {
		const app1Surface = await makeValidSurface(ORIGIN, { basePath: '/app1' });
		const validated = await validateSiteSurface(JSON.stringify(app1Surface), ORIGIN, {
			pageUrl: `${ORIGIN}/app1/boards/core`,
			surfaceUrl: `${ORIGIN}/app1/graft/surface.json`,
		});
		expect(validated.basePath).toBe('/app1');

		// Page outside /app1 or sibling /app10 is rejected.
		await expect(
			validateSiteSurface(JSON.stringify(app1Surface), ORIGIN, { pageUrl: `${ORIGIN}/app10/boards/core` }),
		).rejects.toMatchObject({ code: 'surface-cross-origin-binding' });

		// Binding escaping /app1 is rejected.
		const escaped = structuredClone(app1Surface);
		delete escaped.hash;
		(escaped.capabilities['issues.list']!.binding as Record<string, unknown>).path = '/app2/api/issues';
		await expect(validateSiteSurface(JSON.stringify(escaped), ORIGIN)).rejects.toMatchObject({ code: 'surface-cross-origin-binding' });

		// Segment-boundary checks.
		expect(pathWithinBasePath('/app1', '/app1')).toBe(true);
		expect(pathWithinBasePath('/app1/boards/core', '/app1')).toBe(true);
		expect(pathWithinBasePath('/app10/boards/core', '/app1')).toBe(false);
		expect(pathWithinBasePath('/app2', '/app1')).toBe(false);
		expect(exactOriginMatches('http://127.0.0.1:4493', 'http://127.0.0.1:4493/app1/boards/core', '/app1')).toBe(true);
		expect(exactOriginMatches('http://127.0.0.1:4493', 'http://127.0.0.1:4490/app1/boards/core', '/app1')).toBe(false);
		expect(exactOriginMatches('http://127.0.0.1:4493', 'http://127.0.0.1:4493/app10', '/app1')).toBe(false);

		const anchor: Anchor = { pages: ['/app1/boards/:board'], selectors: ['#s'], insert: 'append' };
		expect(slotProps(anchor, `${ORIGIN}/app1/boards/core`, '/app1')).toEqual({ board: { id: 'core' } });
		expect(slotProps(anchor, `${ORIGIN}/app10/boards/core`, '/app1')).toBeUndefined();
	});

	it('generates portless MV3 patterns, rejects IPv6 [::1], and emits optional_host_permissions for Chrome and Firefox', async () => {
		expect(originPermissionPattern('http://127.0.0.1:4493')).toBe('http://127.0.0.1/*');
		expect(originPermissionPattern('https://app.example:8443')).toBe('https://app.example/*');
		expect(() => originPermissionPattern('http://[::1]:4493')).toThrow(SiteSurfaceError);

		expect(siteContentScriptMatches('http://127.0.0.1:4493')).toEqual(['http://127.0.0.1/*']);
		expect(siteContentScriptMatches('http://127.0.0.1:4493', '/app1')).toEqual(['http://127.0.0.1/app1', 'http://127.0.0.1/app1/*']);
		expect(siteContentScriptId('http://127.0.0.1:4493')).toMatch(/^graft-site-[0-9a-f]{16}$/);
		expect(siteContentScriptId('http://127.0.0.1:4493')).not.toBe(siteContentScriptId('http://127.0.0.1:4494'));

		const taskletSurf = appSurface(tasklet);
		const chromeSurf = await chromeSurface();
		const chromeManifest = extensionManifest([taskletSurf, chromeSurf], '0.1.0', { target: 'chrome' });
		const firefoxManifest = extensionManifest([taskletSurf, chromeSurf], '0.1.0', { target: 'firefox' });
		expect(chromeManifest.optional_host_permissions).toEqual(['http://127.0.0.1/*', 'http://localhost/*', 'https://*/*']);
		expect(firefoxManifest.optional_host_permissions).toEqual(['http://127.0.0.1/*', 'http://localhost/*', 'https://*/*']);
		expect(chromeManifest.host_permissions).not.toContain('<all_urls>');
		// App-only manifest (no browser surface) does not add optional_host_permissions.
		expect(extensionManifest([taskletSurf], '0.1.0')).not.toHaveProperty('optional_host_permissions');
	});

	it('enforces DEFAULT_LOCKED_AREAS on password inputs, data-graft-locked, and parentless before/after anchors', () => {
		expect(mergeLockedAreas(['.payment-form'])).toEqual(['.payment-form', ...DEFAULT_LOCKED_AREAS]);

		const anchorNoLocked: Anchor = { pages: ['/'], selectors: ['#target'], insert: 'append' };
		document.body.innerHTML = '<div data-graft-locked="true"><div id="target"></div></div>';
		expect(resolveAnchor(anchorNoLocked, document)).toMatchObject({ status: 'broken' });

		// Password input targeted via before/after or sibling inside form is always blocked.
		document.body.innerHTML = '<form><input id="pwd" type="password"><div id="target"></div></form>';
		expect(resolveAnchor({ ...anchorNoLocked, selectors: ['#pwd'], insert: 'after' }, document)).toMatchObject({ status: 'broken' });
		expect(resolveAnchor({ ...anchorNoLocked, selectors: ['#target'], insert: 'append' }, document)).toMatchObject({ status: 'broken' });

		// Normal non-locked sidebar outside the password form resolves fine.
		document.body.innerHTML = '<main><aside id="sidebar"></aside><form><input type="password"></form></main>';
		expect(resolveAnchor({ ...anchorNoLocked, selectors: ['#sidebar'], insert: 'append' }, document)).toMatchObject({ status: 'ok' });

		// Anchor with insert: 'before' on documentElement (no parentElement) is broken.
		expect(resolveAnchor({ pages: ['/'], selectors: ['html'], insert: 'before' }, document)).toMatchObject({ status: 'broken' });
	});

	it('hardens buildRequest and perform for HEAD, GET/HEAD bodies, traversal, and basePath boundaries', async () => {
		expect(() => buildRequest({ method: 'GET', path: '/api/x', body: ['a'] }, { a: 1 }, ORIGIN)).toThrow(/cannot send a request body/i);
		expect(() => buildRequest({ method: 'HEAD', path: '/api/x', body: ['a'] }, { a: 1 }, ORIGIN)).toThrow(/cannot send a request body/i);
		expect(() => buildRequest({ method: 'GET', path: '/api/../secret' }, {}, ORIGIN)).toThrow(/must not contain/i);
		expect(() => buildRequest({ method: 'GET', path: '/app2/api/issues' }, {}, ORIGIN, '/app1')).toThrow(/basePath/i);
		expect(buildRequest({ method: 'HEAD', path: '/app1/api/ping' }, {}, ORIGIN, '/app1').url).toBe(`${ORIGIN}/app1/api/ping`);

		const cap = {
			kind: 'read' as const,
			input: { type: 'object', additionalProperties: false },
			output: { type: 'null' },
			scopes: ['issues:read'],
			binding: { method: 'HEAD' as const, path: '/api/ping' },
		};
		const out = await perform(cap, {}, ORIGIN, async () => new Response(null, { status: 200 }));
		expect(out).toBeNull();
	});

	it('bounds untrusted schema complexity in validateSiteSurface and avoids exponential anyOf work in project() (Finding 19)', async () => {
		const makeNestedAnyOf = (depth: number): Record<string, unknown> => {
			let schema: Record<string, unknown> = { type: 'string' };
			for (let i = 0; i < depth; i++) {
				schema = { anyOf: [schema] };
			}
			return schema;
		};

		// Untrusted site surface with deeply nested anyOf is rejected with surface-invalid before compilation/projection.
		const valid = await makeValidSurface();
		const deepAnyOf = structuredClone(valid);
		delete deepAnyOf.hash;
		deepAnyOf.capabilities['issues.list']!.output = makeNestedAnyOf(12);
		await expect(validateSiteSurface(JSON.stringify(deepAnyOf), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		// Excessive combinator branches (>16) and excessive total schema nodes (>200) are also rejected.
		const wideAnyOf = structuredClone(valid);
		delete wideAnyOf.hash;
		wideAnyOf.capabilities['issues.list']!.output = {
			anyOf: Array.from({ length: 17 }, () => ({ type: 'string' })),
		};
		await expect(validateSiteSurface(JSON.stringify(wideAnyOf), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		const manyNodes = structuredClone(valid);
		delete manyNodes.hash;
		manyNodes.capabilities['issues.list']!.output = {
			type: 'object',
			properties: Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`f${i}`, { type: 'string' }])),
		};
		await expect(validateSiteSurface(JSON.stringify(manyNodes), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		// Direct project() / perform() on 30 nested single-branch anyOf wrappers runs linearly (no 2^N blowup).
		const nested30 = makeNestedAnyOf(30);
		const start = performance.now();
		expect(project(nested30, 'ok')).toBe('ok');
		const elapsed = performance.now() - start;
		expect(elapsed).toBeLessThan(500);
	});

	it('rejects $ref/$dynamicRef/$recursiveRef schemas and bounds unevaluatedProperties/unevaluatedItems complexity (Defect E)', async () => {
		const valid = await makeValidSurface();

		// 1. $defs/$ref DAG ("billion laughs") is rejected immediately with surface-invalid.
		const refDag = structuredClone(valid);
		delete refDag.hash;
		const defs: Record<string, unknown> = { d6: { type: 'string' } };
		for (let i = 5; i >= 0; i--) {
			defs[`d${i}`] = { anyOf: Array.from({ length: 8 }, () => ({ $ref: `#/$defs/d${i + 1}` })) };
		}
		refDag.capabilities['issues.list']!.output = { $defs: defs, anyOf: [{ $ref: '#/$defs/d0' }] };
		await expect(validateSiteSurface(JSON.stringify(refDag), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		// 2. Cyclic $ref is rejected immediately with surface-invalid (never reaches validator stack overflow).
		const cyclicRef = structuredClone(valid);
		delete cyclicRef.hash;
		cyclicRef.capabilities['issues.list']!.output = { $defs: { a: { $ref: '#/$defs/a' } }, $ref: '#/$defs/a' };
		await expect(validateSiteSurface(JSON.stringify(cyclicRef), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		// 3. $dynamicRef and $recursiveRef are rejected too.
		for (const refKey of ['$dynamicRef', '$recursiveRef'] as const) {
			const withRef = structuredClone(valid);
			delete withRef.hash;
			withRef.capabilities['issues.list']!.output = { [refKey]: '#node' };
			await expect(validateSiteSurface(JSON.stringify(withRef), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });
		}

		// 4. Deep combinator nesting inside unevaluatedProperties and excessive nodes inside unevaluatedItems are rejected.
		let deepAnyOf: Record<string, unknown> = { type: 'string' };
		for (let i = 0; i < 8; i++) {
			deepAnyOf = { anyOf: [deepAnyOf] };
		}
		const unevalProps = structuredClone(valid);
		delete unevalProps.hash;
		unevalProps.capabilities['issues.list']!.output = { type: 'object', unevaluatedProperties: deepAnyOf };
		await expect(validateSiteSurface(JSON.stringify(unevalProps), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		const unevalItems = structuredClone(valid);
		delete unevalItems.hash;
		unevalItems.capabilities['issues.list']!.output = {
			type: 'array',
			unevaluatedItems: {
				type: 'object',
				properties: Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`p${i}`, { type: 'string' }])),
			},
		};
		await expect(validateSiteSurface(JSON.stringify(unevalItems), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		// 5. A normal JSON object property literally named "$ref" under `properties` is NOT a schema reference and stays valid.
		const literalRefProp = structuredClone(valid);
		delete literalRefProp.hash;
		literalRefProp.capabilities['issues.list']!.output = {
			type: 'object',
			properties: { $ref: { type: 'string' } },
			additionalProperties: false,
		};
		const validated = await validateSiteSurface(JSON.stringify(literalRefProp), ORIGIN);
		expect(validated.hash).toMatch(/^sha256:/);
	});

	it('counts boolean subschemas against schema complexity and nesting limits while allowing normal boolean schemas', async () => {
		const valid = await makeValidSurface();

		// >200 boolean subschemas in patternProperties is rejected with surface-invalid.
		const manyBoolPatterns = structuredClone(valid);
		delete manyBoolPatterns.hash;
		manyBoolPatterns.capabilities['issues.list']!.output = {
			type: 'array',
			items: {
				type: 'object',
				patternProperties: Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`^p${i}$`, true])),
			},
		};
		await expect(validateSiteSurface(JSON.stringify(manyBoolPatterns), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		// >200 boolean subschemas in properties is also rejected with surface-invalid.
		const manyBoolProps = structuredClone(valid);
		delete manyBoolProps.hash;
		manyBoolProps.capabilities['issues.list']!.output = {
			type: 'object',
			properties: Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`k${i}`, false])),
		};
		await expect(validateSiteSurface(JSON.stringify(manyBoolProps), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		// Deeply nested boolean subschema (> MAX_SCHEMA_DEPTH = 12) is rejected with surface-invalid.
		let deepBool: unknown = true;
		for (let i = 0; i < 13; i++) {
			deepBool = { not: deepBool };
		}
		const nestedBool = structuredClone(valid);
		delete nestedBool.hash;
		nestedBool.capabilities['issues.list']!.output = deepBool as Record<string, unknown>;
		await expect(validateSiteSurface(JSON.stringify(nestedBool), ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid' });

		// Normal schemas using `additionalProperties: false`, small boolean `patternProperties`, and top-level `true` still pass.
		const normalBool = structuredClone(valid);
		delete normalBool.hash;
		normalBool.capabilities['issues.list']!.output = {
			type: 'object',
			properties: { issues: { type: 'array', items: { type: 'object', additionalProperties: false } } },
			patternProperties: { '^x-': true },
			additionalProperties: false,
		};
		expect((await validateSiteSurface(JSON.stringify(normalBool), ORIGIN)).hash).toMatch(/^sha256:/);

		const topLevelTrue = structuredClone(valid);
		delete topLevelTrue.hash;
		(topLevelTrue.capabilities['issues.list'] as unknown as { output: unknown }).output = true;
		expect((await validateSiteSurface(JSON.stringify(topLevelTrue), ORIGIN)).hash).toMatch(/^sha256:/);
	});

	it('resolves RFC 6901 JSON Pointers (including ~1, ~0, ~01 order, and root "") consistently in viewerRole() (Finding 20)', async () => {
		const respond = (body: unknown) => async () =>
			new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
		const binding = { method: 'GET' as const, path: '/api/me' };

		expect(await viewerRole({ binding, role: '/role' }, ORIGIN, respond({ role: 'member' }))).toBe('member');
		expect(await viewerRole({ binding, role: '/a~1b' }, ORIGIN, respond({ 'a/b': 'member' }))).toBe('member');
		expect(await viewerRole({ binding, role: '/a~0b' }, ORIGIN, respond({ 'a~b': 'member' }))).toBe('member');
		expect(await viewerRole({ binding, role: '/a~01b' }, ORIGIN, respond({ 'a~1b': 'member' }))).toBe('member');
		expect(await viewerRole({ binding, role: '' }, ORIGIN, respond('member'))).toBe('member');
		expect(await viewerRole({ binding, role: '/roles/0' }, ORIGIN, respond({ roles: ['member'] }))).toBe('member');
		expect(await viewerRole({ binding, role: 'role' }, ORIGIN, respond({ role: 'member' }))).toBeUndefined();

		// Both escaped and root pointers are also accepted by validateSiteSurface().
		for (const pointer of ['/a~1b', '']) {
			const surface = await makeValidSurface();
			delete surface.hash;
			((surface.model as Record<string, unknown>).viewer as { role: string }).role = pointer;
			const validated = await validateSiteSurface(JSON.stringify(surface), ORIGIN);
			expect((validated.surface.model as { viewer: { role: string } }).viewer.role).toBe(pointer);
		}
	});

	it('includes expected call count (including 0) in describe.ts and derives roles from scope mappings in guide.ts (Findings 16 & 17)', async () => {
		expect(describers.assertion?.('called', { capability: 'ping', count: 0 })).toBe('"ping" was called 0 times');
		expect(describers.assertion?.('called', { capability: 'ping', count: 1 })).toBe('"ping" was called 1 time');
		expect(describers.assertion?.('called', { capability: 'ping', count: 3 })).toBe('"ping" was called 3 times');
		expect(describers.assertion?.('called', { capability: 'ping' })).toBe('"ping" was called');

		// When surface.audiences is omitted, contractHostGuide derives roles from scope.host mappings instead of inventing 'viewer'.
		const noAudience = await makeValidSurface();
		delete noAudience.audiences;
		noAudience.scopes = {
			'items:read': { title: 'Read items', host: ['member'] },
			'items:write': { title: 'Write items', host: ['member', 'admin'] },
		};
		const guideWithScopeRoles = contractHostGuide(noAudience);
		expect(guideWithScopeRoles.fixtures).toContain('"role": "member|admin"');
		expect(guideWithScopeRoles.fixtures).not.toContain('"viewer"');

		// When neither audiences nor scope.host declares roles, do not invent 'viewer'.
		const unrestricted = await makeValidSurface();
		delete unrestricted.audiences;
		unrestricted.scopes = { 'items:read': { title: 'Read items' } };
		const guideUnrestricted = contractHostGuide(unrestricted);
		expect(guideUnrestricted.fixtures).not.toContain('"role": "viewer"');
		expect(guideUnrestricted.fixtures).toContain('{"users": [{"as": "<alias>"}],');
	});

	it('validates optional binding.undo.precondition shapes and rejects adversarial declarations (F11)', async () => {
		const desc = makeValidDescription();
		desc.capabilities['issues.get'] = {
			kind: 'read',
			input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
			output: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } }, required: ['id', 'status'] },
			scopes: ['issues:read'],
			binding: { method: 'GET', path: '/api/issues/{id}' },
		};
		const base = appSurface(desc);

		// Valid equals precondition with output expect.
		const validEquals = structuredClone(base);
		(validEquals.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
			capability: 'issues.reopen',
			input: { id: { input: 'id' } },
			precondition: {
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: { output: '/status' },
				mode: 'equals',
			},
		};
		expect((await validateSiteSurface(JSON.stringify(validEquals), ORIGIN)).hash).toMatch(/^sha256:/);

		// Valid hash precondition with literal value expect and RFC 6901 root "" and "/" pointers.
		for (const pointer of ['', '/', '/a~1b', '/a~0b']) {
			const validHash = structuredClone(base);
			(validHash.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
				capability: 'issues.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'issues.get',
					input: { id: { input: 'id' } },
					pointer,
					expect: { value: { status: 'closed', rev: 2 } },
					mode: 'hash',
				},
			};
			expect((await validateSiteSurface(JSON.stringify(validHash), ORIGIN)).hash).toMatch(/^sha256:/);
		}

		// Valid precondition with expect: { input } and omitted mode.
		const validInputExpect = structuredClone(base);
		(validInputExpect.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
			capability: 'issues.reopen',
			input: { id: { input: 'id' } },
			precondition: {
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/id',
				expect: { input: 'id' },
			},
		};
		expect((await validateSiteSurface(JSON.stringify(validInputExpect), ORIGIN)).hash).toMatch(/^sha256:/);

		// Reject invalid/adversarial precondition declarations with `surface-invalid-undo`.
		const invalidPreconditions: Array<Record<string, unknown>> = [
			// Unknown key on precondition
			{
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: { value: 'closed' },
				extra: true,
			},
			// Non-read capability target (write capability)
			{
				capability: 'issues.reopen',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: { value: 'closed' },
			},
			// Missing capability target
			{
				capability: 'issues.missing',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: { value: 'closed' },
			},
			// Read capability does not declare input field
			{
				capability: 'issues.get',
				input: { unknownField: { input: 'id' } },
				pointer: '/status',
				expect: { value: 'closed' },
			},
			// Control / bidi chars in capability or pointer or expect
			{
				capability: 'issues.get\u202e',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: { value: 'closed' },
			},
			{
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status\n',
				expect: { value: 'closed' },
			},
			{
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: { input: 'id\u0007' },
			},
			// Invalid RFC 6901 pointer (missing leading slash, invalid tilde escape, unsafe segment)
			{
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: 'status',
				expect: { value: 'closed' },
			},
			{
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/bad~2escape',
				expect: { value: 'closed' },
			},
			{
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/__proto__/polluted',
				expect: { value: 'closed' },
			},
			// Invalid mode
			{
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: { value: 'closed' },
				mode: 'regex',
			},
			// Ambiguous / empty expect
			{
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: {},
			},
			{
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: { input: 'id', value: 'closed' },
			},
			// Too many fields (> MAX_BINDING_FIELDS = 30)
			{
				capability: 'issues.get',
				input: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`f${i}`, { input: 'id' }])),
				pointer: '/status',
				expect: { value: 'closed' },
			},
		];

		for (const badPre of invalidPreconditions) {
			const candidate = structuredClone(base);
			(candidate.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
				capability: 'issues.reopen',
				input: { id: { input: 'id' } },
				precondition: badPre,
			};
			await expect(validateSiteSurface(JSON.stringify(candidate), ORIGIN), JSON.stringify(badPre)).rejects.toMatchObject({
				code: 'surface-invalid-undo',
			});
		}

		// Prototype-polluting key inside JSON string `expect.value` and `precondition`.
		const protoValueJson = JSON.stringify(base).replace(
			'"undo":{"capability":"issues.reopen","input":{"id":{"input":"id"}}}',
			'"undo":{"capability":"issues.reopen","input":{"id":{"input":"id"}},"precondition":{"capability":"issues.get","input":{"id":{"input":"id"}},"pointer":"/status","expect":{"value":{"__proto__":{"admin":true}}}}}',
		);
		await expect(validateSiteSurface(protoValueJson, ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid-undo' });

		// Non-finite numbers, nested undefined, and cycles in JS object `expect.value` are rejected before JSON.stringify coerces/strips them.
		const cyclic: Record<string, unknown> = { status: 'closed' };
		cyclic.self = cyclic;
		for (const badValue of [
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			undefined,
			{ a: undefined },
			[1, undefined, 3],
			cyclic,
		]) {
			const badSurface = structuredClone(base);
			(badSurface.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
				capability: 'issues.reopen',
				input: { id: { input: 'id' } },
				precondition: {
					capability: 'issues.get',
					input: { id: { input: 'id' } },
					pointer: '/status',
					expect: { value: badValue },
				},
			};
			await expect(validateSiteSurface(badSurface, ORIGIN)).rejects.toMatchObject({ code: 'surface-invalid-undo' });
		}
		// Throwing getters and hostile Proxy traps on JS object inputs must fail cleanly with SiteSurfaceError('surface-invalid'), never uncaught raw Errors.
		const expectSiteSurfaceInvalid = async (candidate: unknown, label: string): Promise<void> => {
			let caught: unknown;
			try {
				await validateSiteSurface(candidate, ORIGIN);
			} catch (error) {
				caught = error;
			}
			expect(caught, label).toBeInstanceOf(SiteSurfaceError);
			expect((caught as SiteSurfaceError).code, label).toBe('surface-invalid');
		};

		// 1. Throwing getter inside expect.value
		const nestedGetterSurface = structuredClone(base);
		(nestedGetterSurface.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
			capability: 'issues.reopen',
			input: { id: { input: 'id' } },
			precondition: {
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: {
					value: {
						get boom() {
							throw new Error('getter-boom');
						},
					},
				},
			},
		};
		await expectSiteSurfaceInvalid(nestedGetterSurface, 'throwing getter inside expect.value');

		// 2. toJSON()-masked throwing getter inside expect.value
		const maskedGetterSurface = structuredClone(base);
		(maskedGetterSurface.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
			capability: 'issues.reopen',
			input: { id: { input: 'id' } },
			precondition: {
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: {
					value: {
						toJSON() {
							return 'innocent';
						},
						get boom() {
							throw new Error('getter-boom-masked');
						},
					},
				},
			},
		};
		await expectSiteSurfaceInvalid(maskedGetterSurface, 'toJSON-masked throwing getter inside expect.value');

		// 3. Hostile Proxy throwing in ownKeys() inside expect.value
		const proxySurface = structuredClone(base);
		(proxySurface.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
			capability: 'issues.reopen',
			input: { id: { input: 'id' } },
			precondition: {
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: {
					value: new Proxy(
						{},
						{
							ownKeys() {
								throw new Error('proxy-ownKeys-boom');
							},
						},
					),
				},
			},
		};
		await expectSiteSurfaceInvalid(proxySurface, 'hostile Proxy ownKeys in expect.value');

		// 4. Direct throwing getter on expect.value
		const directGetterSurface = structuredClone(base);
		(directGetterSurface.capabilities['issues.close']!.binding as Record<string, unknown>).undo = {
			capability: 'issues.reopen',
			input: { id: { input: 'id' } },
			precondition: {
				capability: 'issues.get',
				input: { id: { input: 'id' } },
				pointer: '/status',
				expect: {
					get value() {
						throw new Error('expect-value-getter-boom');
					},
				},
			},
		};
		await expectSiteSurfaceInvalid(directGetterSurface, 'direct throwing getter on expect.value');

		// 5. Throwing getter on raw.capabilities
		const capsGetterSurface = structuredClone(base) as unknown as Record<string, unknown>;
		Object.defineProperty(capsGetterSurface, 'capabilities', {
			enumerable: true,
			get() {
				throw new Error('caps-getter-boom');
			},
		});
		await expectSiteSurfaceInvalid(capsGetterSurface, 'throwing getter on raw.capabilities');

		// 6a & 6b. hasNonFinite (NaN) + getter on binding.undo throwing on 2nd read (checkRawUndoExpectValues) or 3rd read (hasNonFinite loop)
		for (const throwOnRead of [2, 3]) {
			const nonFiniteTrapSurface = structuredClone(base) as unknown as Record<string, unknown>;
			nonFiniteTrapSurface.extra = Number.NaN;
			const closeBinding = (nonFiniteTrapSurface.capabilities as Record<string, { binding: Record<string, unknown> }>)['issues.close']!.binding;
			let reads = 0;
			Object.defineProperty(closeBinding, 'undo', {
				enumerable: true,
				get() {
					reads++;
					if (reads >= throwOnRead) {
						throw new Error(`undo-getter-boom-read-${throwOnRead}`);
					}
					return { capability: 'issues.reopen', input: { id: { input: 'id' } } };
				},
			});
			await expectSiteSurfaceInvalid(nonFiniteTrapSurface, `hasNonFinite + throwing getter on binding.undo read #${throwOnRead}`);
		}
	});
});
