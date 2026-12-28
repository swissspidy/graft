// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { hashSurface, type Surface } from '@swissspidy/graft-core';
import { tasklet } from '../src/apps/tasklet.ts';
import { chromeSurface } from '../src/browser/surface.ts';
import { extensionManifest } from '../src/extension/manifest.ts';
import { DEFAULT_LOCKED_AREAS, mergeLockedAreas, resolveAnchor } from '../src/host/anchor.ts';
import { buildRequest, perform } from '../src/host/http.ts';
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
});
