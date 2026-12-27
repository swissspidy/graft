import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Build, Surface, Verification } from '@swissspidy/graft-core';

const verifyInWordPressMock = vi.fn();
const verifyInEmDashMock = vi.fn();

vi.mock('@graft/wordpress-adapter', async (importOriginal) => {
	const original = await importOriginal<typeof import('@graft/wordpress-adapter')>();
	return {
		...original,
		verifyInWordPress: verifyInWordPressMock,
	};
});

vi.mock('@graft/emdash/node', async (importOriginal) => {
	const original = await importOriginal<typeof import('@graft/emdash/node')>();
	return {
		...original,
		verifyInEmDash: verifyInEmDashMock,
	};
});

const { siteDiscover, siteFetch, sitePull, siteVerify } = await import('../src/site.ts');
const { emdashRoute, emdashSiteInstall, emdashSitePull, emdashSiteVerify } = await import('../src/site-emdash.ts');

const root = join(import.meta.dirname, '../../..');
const wpSurface = JSON.parse(readFileSync(join(root, 'hosts/wordpress/plugin/surfaces/7.1.json'), 'utf8')) as Surface;
const wpSpecSource = readFileSync(join(root, 'examples/specs/review-queue.md'), 'utf8');
const wpBuild = JSON.parse(readFileSync(join(root, 'examples/builds/review-queue.json'), 'utf8')) as Build;

const emdashSurface = JSON.parse(readFileSync(join(root, 'hosts/emdash/adapter/surfaces/1.7.json'), 'utf8')) as Surface;
const emdashSpecFile = join(root, 'examples/emdash/specs/publish-queue.md');
const emdashBuildFile = join(root, 'examples/emdash/builds/publish-queue.json');
const emdashSpecSource = readFileSync(emdashSpecFile, 'utf8');
const emdashBuild = JSON.parse(readFileSync(emdashBuildFile, 'utf8')) as Build;

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('site commands (WordPress)', () => {
	const site = { url: 'https://example.test', user: 'admin', password: 'app-password' };

	afterEach(() => {
		vi.restoreAllMocks();
		vi.clearAllMocks();
	});

	it('siteFetch sets a timeout AbortSignal and reports HTTP errors', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ ok: true }));
		await expect(siteFetch(site, '/graft/v1/specs')).resolves.toEqual({ ok: true });
		const init = fetchMock.mock.calls[0]?.[1];
		expect(init?.signal).toBeInstanceOf(AbortSignal);

		fetchMock.mockResolvedValueOnce(jsonResponse({ code: 'forbidden', message: 'Denied' }, 403));
		await expect(siteFetch(site, '/graft/v1/specs')).rejects.toThrow('403 forbidden Denied');

		fetchMock.mockResolvedValueOnce(new Response('not json', { status: 502 }));
		await expect(siteFetch(site, '/graft/v1/specs')).rejects.toThrow('502');

		const aborted = new Response(
			new ReadableStream({
				start(controller) {
					controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
				},
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } },
		);
		fetchMock.mockResolvedValueOnce(aborted);
		await expect(siteFetch(site, '/graft/v1/specs')).rejects.toThrow('timeout');
	});

	it('siteDiscover fetches /graft/v1/discover with Basic auth', async () => {
		const doc = {
			graft: 1,
			host: 'wordpress',
			hostVersion: '7.1.5',
			policy: { authoring: true },
			endpoints: [{ method: 'GET', path: '/graft/v1/discover', description: 'Discovery guide' }],
			help: 'Graft on wordpress 7.1.5\n',
		};
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(doc));
		await expect(siteDiscover(site)).resolves.toEqual(doc);
		expect(String(fetchMock.mock.calls[0]?.[0])).toContain(encodeURIComponent('/graft/v1/discover'));
	});

	it('siteFetch and siteDiscover refuse remote http:// URLs before sending credentials while allowing loopback http://', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ ok: true }));

		for (const insecureUrl of ['http://example.test', 'http://localhost.evil.test', 'http://127.0.0.1.evil.test', 'ftp://example.test']) {
			await expect(siteDiscover({ ...site, url: insecureUrl })).rejects.toThrow('insecure URL');
		}
		expect(fetchMock).not.toHaveBeenCalled();

		for (const localUrl of ['http://localhost:8888', 'http://127.0.0.1:9400', 'http://[::1]:9400']) {
			await expect(siteFetch({ ...site, url: localUrl }, '/graft/v1/discover')).resolves.toEqual({ ok: true });
		}
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it('siteVerify handles missing surfacesDir (ENOENT), validates builds before sandbox boot, and encodes spec_id', async () => {
		const missingDir = join(tmpdir(), `graft-missing-surfaces-${Date.now()}`);
		const badBuild = { ...wpBuild, refs: { ...wpBuild.refs, capabilities: ['core/nonexistent'] } };

		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = String(input);
			if (init?.method === 'POST' && url.includes(encodeURIComponent('/graft/v1/specs/review-queue%2Fweird/versions/1/builds'))) {
				return jsonResponse({ state: 'pending_approval' });
			}
			if (url.endsWith(`rest_route=${encodeURIComponent('/graft/v1/specs')}`)) {
				return jsonResponse([
					{
						spec_id: 'review-queue/weird',
						active_version: null,
						versions: [
							{
								spec_id: 'review-queue/weird',
								version: 1,
								state: 'draft',
								source: wpSpecSource,
								grant: null,
								builds: {
									[wpSurface.hash!]: { build: wpBuild, verification: null },
								},
							},
						],
					},
					{
						spec_id: 'broken-build',
						active_version: null,
						versions: [
							{
								spec_id: 'broken-build',
								version: 1,
								state: 'draft',
								source: wpSpecSource,
								grant: null,
								builds: {
									[wpSurface.hash!]: { build: badBuild, verification: null },
								},
							},
						],
					},
				]);
			}
			if (url.endsWith(`rest_route=${encodeURIComponent('/graft/v1/surfaces')}`)) {
				return jsonResponse([wpSurface]);
			}
			throw new Error(`Unexpected fetch URL: ${url}`);
		});

		verifyInWordPressMock.mockResolvedValueOnce([
			{
				passed: true,
				spec: wpBuild.spec,
				surface: wpBuild.surface,
				results: [{ criterion: 'c1', check: 0, passed: true, failures: [] }],
				unchecked: [],
				verifiedAt: '2026-01-01T00:00:00.000Z',
			} as unknown as Verification,
		]);

		const results = await siteVerify(site, missingDir);

		// Only the statically valid build went to the sandbox.
		expect(verifyInWordPressMock).toHaveBeenCalledOnce();
		expect(verifyInWordPressMock.mock.calls[0]?.[0]).toHaveLength(1);
		expect(results).toHaveLength(2);
		expect(results.find((r) => r.spec === 'broken-build')).toMatchObject({ skipped: 'build failed static validation' });
		expect(results.find((r) => r.spec === 'review-queue/weird')).toMatchObject({ passed: true, state: 'pending_approval' });
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining(encodeURIComponent('/graft/v1/specs/review-queue%2Fweird/versions/1/builds')),
			expect.objectContaining({ method: 'POST' }),
		);
	});

	it('sitePull exports active customizations and rejects unsafe spec IDs', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-site-pull-'));
		vi.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(jsonResponse({ hash: wpSurface.hash }))
			.mockResolvedValueOnce(
				jsonResponse([
					{
						spec_id: 'review-queue',
						active_version: 2,
						versions: [
							{
								spec_id: 'review-queue',
								version: 2,
								state: 'active',
								source: wpSpecSource,
								grant: { scopes: ['posts:read'] },
								builds: { [wpSurface.hash!]: { build: wpBuild, verification: { passed: true } } },
							},
						],
					},
				]),
			);

		const written = await sitePull(site, dir);
		expect(written).toEqual(['review-queue']);
		expect(existsSync(join(dir, 'review-queue.md'))).toBe(true);
		expect(existsSync(join(dir, 'review-queue.json'))).toBe(true);
		expect(JSON.parse(readFileSync(join(dir, 'review-queue.grant.json'), 'utf8'))).toEqual({ scopes: ['posts:read'] });

		vi.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(jsonResponse({ hash: wpSurface.hash }))
			.mockResolvedValueOnce(
				jsonResponse([
					{
						spec_id: '../escape',
						active_version: 1,
						versions: [
							{
								spec_id: '../escape',
								version: 1,
								state: 'active',
								source: wpSpecSource,
								grant: null,
								builds: { [wpSurface.hash!]: { build: wpBuild, verification: { passed: true } } },
							},
						],
					},
				]),
			);
		await expect(sitePull(site, dir)).rejects.toThrow('not a valid spec id');
	});
});

describe('site commands (EmDash)', () => {
	const site = { url: 'https://emdash.test', token: 'secret-token' };

	afterEach(() => {
		vi.restoreAllMocks();
		vi.clearAllMocks();
	});

	it('emdashRoute passes a timeout AbortSignal and propagates 200 body-read errors', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ data: { ok: true } }));
		await expect(emdashRoute(site, 'surface')).resolves.toEqual({ ok: true });
		expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

		fetchMock.mockResolvedValueOnce(new Response('not json', { status: 502 }));
		await expect(emdashRoute(site, 'surface')).rejects.toThrow('502');

		const aborted = new Response(
			new ReadableStream({
				start(controller) {
					controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
				},
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } },
		);
		fetchMock.mockResolvedValueOnce(aborted);
		await expect(emdashRoute(site, 'install', {})).rejects.toThrow('timeout');
	});

	it('emdashSiteVerify handles missing surfacesDir (ENOENT) and skips invalid builds without booting sandbox', async () => {
		const missingDir = join(tmpdir(), `graft-emdash-missing-${Date.now()}`);
		vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			jsonResponse({
				data: {
					specs: [
						{
							id: 'publish-queue',
							title: 'Publish queue',
							grant: [],
							versions: [
								{
									n: 1,
									source: emdashSpecSource,
									specHash: emdashBuild.spec.hash,
									state: 'draft',
									build: emdashBuild,
									scopes: [],
								},
							],
						},
					],
				},
			}),
		);

		const missingResults = await emdashSiteVerify(site, missingDir);
		expect(missingResults).toEqual([
			{ spec: 'publish-queue', version: 1, surface: emdashBuild.surface.hash, skipped: 'no local snapshot for this surface' },
		]);
		expect(verifyInEmDashMock).not.toHaveBeenCalled();

		const badBuild = { ...emdashBuild, refs: { ...emdashBuild.refs, capabilities: ['missing/cap'] } };
		vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			jsonResponse({
				data: {
					specs: [
						{
							id: 'publish-queue',
							title: 'Publish queue',
							grant: [],
							versions: [
								{
									n: 1,
									source: emdashSpecSource,
									specHash: emdashBuild.spec.hash,
									state: 'draft',
									build: badBuild,
									scopes: [],
								},
							],
						},
					],
				},
			}),
		);

		const invalidResults = await emdashSiteVerify(site, join(root, 'hosts/emdash/adapter/surfaces'));
		expect(invalidResults[0]).toMatchObject({ spec: 'publish-queue', skipped: 'build failed static validation' });
		expect(verifyInEmDashMock).not.toHaveBeenCalled();
	});

	it('emdashSitePull exports active customizations and emdashSiteInstall supports verify: false', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'graft-emdash-pull-'));
		vi.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(jsonResponse({ data: { hash: emdashSurface.hash } }))
			.mockResolvedValueOnce(
				jsonResponse({
					data: {
						specs: [
							{
								id: 'publish-queue',
								title: 'Publish queue',
								grant: ['content:read'],
								versions: [
									{
										n: 1,
										source: emdashSpecSource,
										specHash: emdashBuild.spec.hash,
										state: 'active',
										build: emdashBuild,
										scopes: ['content:read'],
									},
								],
							},
						],
					},
				}),
			);

		const written = await emdashSitePull(site, dir);
		expect(written).toEqual(['publish-queue']);
		expect(existsSync(join(dir, 'publish-queue.json'))).toBe(true);

		vi.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(jsonResponse({ data: emdashSurface }))
			.mockResolvedValueOnce(jsonResponse({ data: { id: 'publish-queue', version: 1, state: 'draft', scopes: [] } }));

		const installed = await emdashSiteInstall(site, emdashSpecFile, emdashBuildFile, { verify: false });
		expect(installed).toEqual({ id: 'publish-queue', version: 1, state: 'draft', scopes: [] });
		expect(verifyInEmDashMock).not.toHaveBeenCalled();
	});
});
