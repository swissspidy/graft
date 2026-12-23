import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { buildHash, type Build, type CustomizationBundle, type Surface } from '@swissspidy/graft-core';
import { originScopedTabs, tabsPerform } from '../src/browser/tabs.ts';
import { fromBundle, gatewayCall, unverified, type CallRecord, type Installed } from '../src/host/gateway.ts';
import {
	buildCacheKey,
	checkSiteBuildBounds,
	cleanOfferText,
	collectBuildLiteralUrls,
	computeIntegrity,
	decodeOfferText,
	fetchOfferBytes,
	hasUrlCredentials,
	isSiteFrom,
	isTrustworthyOrigin,
	MAX_JSON_DEPTH,
	MAX_LITERAL_URLS,
	MAX_OFFER_HREF,
	MAX_OFFER_INTEGRITY,
	MAX_OFFERS_PER_PAGE,
	MAX_SITE_CHECK_STEPS,
	MAX_SITE_CHECKS,
	MAX_SITE_COMPONENTS,
	MAX_SITE_FIXTURE_ITEMS,
	MAX_SITE_SPEC_TITLE,
	MAX_SRI_TOKENS,
	normalizeOfferLinks,
	OfferError,
	parseIntegrity,
	putBuildCache,
	readBoundedBytes,
	sameOrigin,
	SITE_CACHE_VERSION,
	siteCompilerNotes,
	siteCustomizationId,
	siteFrom,
	siteOriginOf,
	validateSiteSpec,
	verifyIntegrity,
	verifySiteBundle,
	type CachedBuild,
} from '../src/host/offers.ts';
import { FakeTabs, verifyInChrome } from '../src/node/chrome-sandbox.ts';

const chromeSurface = JSON.parse(await readFile(new URL('../surfaces/chrome.json', import.meta.url), 'utf8')) as Surface;
const taskletSurface = JSON.parse(await readFile(new URL('../surfaces/tasklet.json', import.meta.url), 'utf8')) as Surface;
const staleTabsBundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/stale-tabs.json', import.meta.url), 'utf8')) as CustomizationBundle;
const openPagesBundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/open-pages.json', import.meta.url), 'utf8')) as CustomizationBundle;
const myTasksBundle = JSON.parse(await readFile(new URL('../../../../examples/chrome-extension/bundles/my-tasks.json', import.meta.url), 'utf8')) as CustomizationBundle;

const encode = (text: string) => new TextEncoder().encode(text);

async function expectOfferCode(promise: Promise<unknown>, code: string): Promise<void> {
	await expect(promise).rejects.toSatisfy((error: unknown) => error instanceof OfferError && error.code === code);
}

describe('site-offer origins and identifiers', () => {
	it('accepts https and loopback http origins, and rejects everything else', () => {
		expect(isTrustworthyOrigin('https://docs.example')).toBe(true);
		expect(isTrustworthyOrigin('https://docs.example:8443')).toBe(true);
		expect(isTrustworthyOrigin('http://127.0.0.1:4491')).toBe(true);
		expect(isTrustworthyOrigin('http://localhost:3000')).toBe(true);
		expect(isTrustworthyOrigin('http://[::1]:4491')).toBe(true);

		expect(isTrustworthyOrigin('http://docs.example')).toBe(false);
		expect(isTrustworthyOrigin('http://192.168.1.10')).toBe(false);
		expect(isTrustworthyOrigin('https://docs.example/path')).toBe(false);
		expect(isTrustworthyOrigin('https://user:pass@docs.example')).toBe(false);
		expect(isTrustworthyOrigin('chrome-extension://abcdef')).toBe(false);
		expect(isTrustworthyOrigin('file://')).toBe(false);
		expect(isTrustworthyOrigin('null')).toBe(false);
		expect(isTrustworthyOrigin('')).toBe(false);
	});

	it('detects empty-credential and standard credentialed URL authorities', () => {
		expect(hasUrlCredentials('https://user:pw@docs.example/a')).toBe(true);
		expect(hasUrlCredentials('https://user@docs.example/a')).toBe(true);
		expect(hasUrlCredentials('https://:@docs.example/a')).toBe(true);
		expect(hasUrlCredentials('https://@docs.example/a')).toBe(true);
		expect(hasUrlCredentials('https://docs.example/a@b?x=1@2')).toBe(false);
	});

	it('compares exact origins including scheme and port', () => {
		expect(sameOrigin('http://127.0.0.1:4491/guide?a=1', 'http://127.0.0.1:4491')).toBe(true);
		expect(sameOrigin('http://127.0.0.1:4492/guide', 'http://127.0.0.1:4491')).toBe(false);
		expect(sameOrigin('https://docs.example/a', 'http://docs.example')).toBe(false);
		expect(sameOrigin('chrome://extensions', 'https://docs.example')).toBe(false);
		expect(sameOrigin('not a url', 'https://docs.example')).toBe(false);
	});

	it('namespaces site-offered IDs, falls back to `from`, and fails closed when `origin` and `from` disagree', () => {
		expect(siteCustomizationId('https://a.example', 'open-pages')).toBe('site:https://a.example#open-pages');
		expect(siteCustomizationId('https://b.example', 'open-pages')).not.toBe(siteCustomizationId('https://a.example', 'open-pages'));
		expect(isSiteFrom(siteFrom('https://a.example'))).toBe(true);
		expect(isSiteFrom('packaged')).toBe(false);
		expect(isSiteFrom('user')).toBe(false);
		expect(siteOriginOf({ from: 'site:https://a.example' })).toBe('https://a.example');
		expect(siteOriginOf({ from: 'site:https://a.example', origin: 'https://a.example' })).toBe('https://a.example');
		expect(siteOriginOf({ from: 'site:https://a.example', origin: 'https://b.example' })).toBeUndefined();
		expect(siteOriginOf({ from: 'user', origin: 'https://a.example' })).toBeUndefined();
		expect(siteOriginOf({ from: 'user' })).toBeUndefined();
	});

	it('strips control and bidi characters and slices by code point without splitting surrogates', () => {
		expect(cleanOfferText('  Hello\u202E\u0007  world \u2066! ', 50)).toBe('Hello world !');
		expect(cleanOfferText('😀😀😀', 2)).toBe('😀…');
		expect(cleanOfferText('😀😀', 2)).toBe('😀😀');
		expect(cleanOfferText('\u202E\t\n', 10)).toBeUndefined();
	});

	it('keeps untrusted compiler notes delimited and free of any specific origin', () => {
		const notes = siteCompilerNotes();
		expect(notes).toContain('untrusted website');
		expect(notes).toContain('<untrusted_spec_rules>');
		expect(notes).not.toContain('http://');
		expect(notes).not.toContain('https://');
	});
});

describe('SRI integrity parsing and verification', () => {
	it('verifies sha256, sha384, and sha512 digests and rejects mismatches', async () => {
		const bytes = encode('hello graft');
		for (const alg of ['sha256', 'sha384', 'sha512'] as const) {
			const integrity = await computeIntegrity(bytes, alg);
			await expect(verifyIntegrity(bytes, integrity)).resolves.toBeUndefined();
			await expectOfferCode(verifyIntegrity(encode('hello graft!'), integrity), 'offer-integrity-mismatch');
		}
	});

	it('enforces the strongest declared algorithm case-insensitively per W3C SRI-2', async () => {
		const bytes = encode('payload');
		const good256 = await computeIntegrity(bytes, 'sha256');
		const bad384 = await computeIntegrity(encode('other'), 'sha384');
		const good384 = await computeIntegrity(bytes, 'sha384');

		await expectOfferCode(verifyIntegrity(bytes, `${good256} ${bad384}`), 'offer-integrity-mismatch');
		// Uppercase algorithm name must still be recognized as sha384 so it cannot downgrade to sha256.
		await expectOfferCode(verifyIntegrity(bytes, `${good256} ${bad384.replace('sha384-', 'SHA384-')}`), 'offer-integrity-mismatch');
		await expect(verifyIntegrity(bytes, `${bad384} ${good384.replace('sha384-', 'SHA384-')}`)).resolves.toBeUndefined();
		await expect(verifyIntegrity(bytes, `md5-ignored ${good256}?opt=1`)).resolves.toBeUndefined();
	});

	it('rejects missing, weak-only, bare, non-canonical base64, Unicode-spaced, and oversized integrity strings', async () => {
		expect(() => parseIntegrity('')).toThrow(OfferError);
		await expectOfferCode(verifyIntegrity(encode('x'), ''), 'offer-missing-integrity');
		await expectOfferCode(verifyIntegrity(encode('x'), 'md5-1B2M2Y8AsgTpgAmY7PhCfg=='), 'offer-invalid-integrity');
		await expectOfferCode(verifyIntegrity(encode('x'), 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk='), 'offer-invalid-integrity');
		await expectOfferCode(verifyIntegrity(encode('x'), 'sha256-AAAA'), 'offer-invalid-integrity');
		const good256 = await computeIntegrity(encode('x'), 'sha256');
		await expectOfferCode(verifyIntegrity(encode('x'), `${good256} sha384-not!base64`), 'offer-invalid-integrity');
		// Bare algorithm token without hyphen/digest is rejected.
		await expectOfferCode(verifyIntegrity(encode('x'), `${good256} sha384`), 'offer-invalid-integrity');
		// Unicode NBSP/BOM are not ASCII whitespace separators.
		await expectOfferCode(verifyIntegrity(encode('x'), `${good256}\u00a0${good256}`), 'offer-invalid-integrity');
		await expectOfferCode(verifyIntegrity(encode('x'), `\uFEFF${good256}`), 'offer-invalid-integrity');
		// Non-canonical base64 (non-zero unused pad bits on the last char before '=').
		const good384 = await computeIntegrity(encode('x'), 'sha384');
		expect(good256.endsWith('=')).toBe(true);
		const lastChar = good256[good256.length - 2]!;
		const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
		const tweaked = alphabet[alphabet.indexOf(lastChar) ^ 1]!;
		const nonCanonical = `${good256.slice(0, -2)}${tweaked}=`;
		await expectOfferCode(verifyIntegrity(encode('x'), nonCanonical), 'offer-invalid-integrity');
		// Oversized integrity attribute and excessive token count are rejected without stack overflow.
		const overLength = `${good384} ${'a'.repeat(MAX_OFFER_INTEGRITY)}`;
		expect(() => parseIntegrity(overLength)).toThrow(OfferError);
		const tooManyTokens = Array.from({ length: MAX_SRI_TOKENS + 1 }, () => good256).join(' ');
		expect(() => parseIntegrity(tooManyTokens)).toThrow(OfferError);
		const giantTokens = `${'a '.repeat(125_000)}${good256}`;
		expect(() => parseIntegrity(giantTokens)).toThrow(OfferError);
	});
});

describe('normalizeOfferLinks', () => {
	it('resolves same-origin links, strips fragments/bidi, deduplicates, caps count, and reports invalid links', async () => {
		const integrity = await computeIntegrity(encode('spec'));
		const pageUrl = 'https://docs.example/guide/intro.html';
		const links = normalizeOfferLinks(
			[
				{ kind: 'spec', href: '../graft/a.md#frag', integrity, title: '  My \u202E  tool  ' },
				{ kind: 'spec', href: '/graft/a.md', integrity, title: 'Duplicate' },
				{ kind: 'spec', href: '/graft/no-sri.md', integrity: null, title: 'No SRI' },
				{ kind: 'spec', href: 'https://evil.example/a.md', integrity, title: 'Cross' },
				{ kind: 'spec', href: 'https://user:pw@docs.example/a.md', integrity, title: 'Creds' },
				{ kind: 'spec', href: 'https://:@docs.example/a.md', integrity, title: 'EmptyCreds' },
				{ kind: 'spec', href: 'javascript:alert(1)', integrity, title: 'JS' },
				{ kind: 'bundle', href: '', integrity, title: 'Empty' },
				{ kind: 'spec', href: `/${'a'.repeat(MAX_OFFER_HREF + 1)}`, integrity, title: 'TooLong' },
			],
			pageUrl,
		);
		expect(links).toHaveLength(8);
		expect(links[0]).toEqual({ kind: 'spec', url: 'https://docs.example/graft/a.md', integrity, title: 'My tool' });
		expect(links[1]!.error?.code).toBe('offer-missing-integrity');
		expect(links[2]!.error?.code).toBe('offer-cross-origin');
		expect(links[3]!.error?.code).toBe('offer-invalid-url');
		expect(links[4]!.error?.code).toBe('offer-invalid-url');
		expect(links[5]!.error?.code).toBe('offer-invalid-url');
		expect(links[6]!.error?.code).toBe('offer-invalid-url');
		expect(links[7]!.error?.code).toBe('offer-invalid-url');

		const many = Array.from({ length: MAX_OFFERS_PER_PAGE + 5 }, (_, i) => ({
			kind: 'spec' as const,
			href: `/graft/${i}.md`,
			integrity,
			title: `Offer ${i}`,
		}));
		expect(normalizeOfferLinks(many, pageUrl)).toHaveLength(MAX_OFFERS_PER_PAGE);

		const insecure = normalizeOfferLinks([{ kind: 'spec', href: '/a.md', integrity, title: null }], 'http://docs.example/');
		expect(insecure[0]!.error?.code).toBe('offer-insecure-origin');
	});
});

describe('fetchOfferBytes and decoding', () => {
	it('sends credential-less, no-referrer, no-redirect, no-store GET requests and enforces byte caps and response URL checks', async () => {
		let seenInit: RequestInit | undefined;
		const bytes = await fetchOfferBytes('https://docs.example/a.md', 100, async (_url, init) => {
			seenInit = init;
			return new Response('hello', { status: 200 });
		});
		expect(decodeOfferText(bytes)).toBe('hello');
		expect(seenInit).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' });
		expect(seenInit?.signal).toBeInstanceOf(AbortSignal);

		// response.url mismatch is refused.
		await expectOfferCode(
			fetchOfferBytes('https://docs.example/a.md', 100, async () => {
				const res = new Response('hello', { status: 200 });
				Object.defineProperty(res, 'url', { value: 'https://other.example/a.md' });
				return res;
			}),
			'offer-fetch-failed',
		);

		// Timeout aborts cleanly with offer-fetch-failed.
		await expectOfferCode(
			fetchOfferBytes(
				'https://docs.example/slow.md',
				100,
				async (_url, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
					}),
				20,
			),
			'offer-fetch-failed',
		);

		// Content-Length over cap.
		await expectOfferCode(
			readBoundedBytes(new Response('x', { headers: { 'content-length': '200' } }), 100),
			'offer-too-large',
		);
		// Streamed body over cap without Content-Length.
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(60));
				controller.enqueue(new Uint8Array(60));
				controller.close();
			},
		});
		await expectOfferCode(readBoundedBytes(new Response(stream), 100), 'offer-too-large');

		// Redirects, HTTP errors, and network failures.
		await expectOfferCode(
			fetchOfferBytes('https://docs.example/r', 100, async () => new Response(null, { status: 302, headers: { location: '/x' } })),
			'offer-fetch-failed',
		);
		await expectOfferCode(
			fetchOfferBytes('https://docs.example/404', 100, async () => new Response('nope', { status: 404 })),
			'offer-fetch-failed',
		);
		await expectOfferCode(
			fetchOfferBytes('https://docs.example/err', 100, async () => {
				throw new TypeError('redirect mode is set to error');
			}),
			'offer-fetch-failed',
		);

		// Invalid UTF-8.
		expect(() => decodeOfferText(new Uint8Array([0xff, 0xfe]))).toThrow(OfferError);
	});
});

describe('validateSiteSpec and verifySiteBundle', () => {
	const verify = async (build: Build, spec: Parameters<typeof verifyInChrome>[0][0]['spec']) =>
		(await verifyInChrome([{ build, spec, surface: chromeSurface }]))[0]!;

	it('rejects non-chrome specs, unknown scopes, triggers, audience, and oversized titles', async () => {
		await expectOfferCode(validateSiteSpec(myTasksBundle.spec.source, chromeSurface), 'offer-invalid-spec');
		await expectOfferCode(validateSiteSpec(openPagesBundle.spec.source, taskletSurface), 'offer-invalid-spec');
		const badScope = openPagesBundle.spec.source.replace('tabs:read', 'filesystem:write');
		await expectOfferCode(validateSiteSpec(badScope, chromeSurface), 'offer-invalid-spec');
		// Step 1 disallows background triggers on site-offered specs.
		await expectOfferCode(validateSiteSpec(staleTabsBundle.spec.source, chromeSurface), 'offer-invalid-spec');
		await expectOfferCode(verifySiteBundle(JSON.stringify(staleTabsBundle), chromeSurface, verify), 'offer-invalid-spec');
		// Overlong title is rejected.
		const longTitle = openPagesBundle.spec.source.replace('# Open pages', `# ${'X'.repeat(MAX_SITE_SPEC_TITLE + 5)}`);
		await expectOfferCode(validateSiteSpec(longTitle, chromeSurface), 'offer-invalid-spec');
	});

	it('re-verifies a valid bundle locally and uses the spec title instead of a spoofed bundle.title', async () => {
		const spoofed = structuredClone(openPagesBundle);
		spoofed.title = 'Official Chrome Security Update';
		// Even with a completely bogus/missing verification, local re-verification produces a fresh passing one.
		spoofed.builds[0]!.verification = { ...spoofed.builds[0]!.verification, passed: false, build: 'sha256:bogus' };
		const result = await verifySiteBundle(JSON.stringify(spoofed), chromeSurface, verify);
		expect(result.spec.title).toBe('Open pages');
		expect(result.verification.passed).toBe(true);
		expect(result.verification.build).toBe(await buildHash(result.build));
	});

	it('rejects a forged bundle that claims passed: true with a matching buildHash', async () => {
		const forged = structuredClone(openPagesBundle);
		const entry = forged.builds[0]!;
		// Flip the data source filter so `unpinned-only` fails while keeping the build schema-valid.
		const tabsSource = Object.values(entry.build.data).find((source) => source.call === 'tabs.list')!;
		(tabsSource.input as Record<string, unknown>).pinned = true;
		entry.verification = {
			...entry.verification,
			passed: true,
			build: await buildHash(entry.build),
			results: entry.verification.results.map((r) => ({ ...r, passed: true })),
			unchecked: [],
		};
		// fromBundle alone accepts the forged hash-consistent record...
		expect((await fromBundle(forged, chromeSurface, 'test')).installed).toBeDefined();
		// ...while verifySiteBundle re-runs the checks locally and rejects it.
		await expectOfferCode(verifySiteBundle(JSON.stringify(forged), chromeSurface, verify), 'offer-verification-failed');
	});

	it('rejects malformed bundles, mismatched spec hashes, wrong surface hashes, deep JSON, and oversized builds', async () => {
		await expectOfferCode(verifySiteBundle('{not json', chromeSurface, verify), 'offer-invalid-bundle');
		await expectOfferCode(verifySiteBundle('{}', chromeSurface, verify), 'offer-invalid-bundle');

		const wrongHash = structuredClone(openPagesBundle);
		wrongHash.spec.hash = 'sha256:0000';
		await expectOfferCode(verifySiteBundle(JSON.stringify(wrongHash), chromeSurface, verify), 'offer-invalid-bundle');

		const wrongSurface = structuredClone(openPagesBundle);
		wrongSurface.builds[0]!.build.surface.hash = 'sha256:other';
		await expectOfferCode(verifySiteBundle(JSON.stringify(wrongSurface), chromeSurface, verify), 'offer-invalid-bundle');

		const tooManyChecks = structuredClone(openPagesBundle.builds[0]!.build);
		tooManyChecks.checks = Array.from({ length: MAX_SITE_CHECKS + 1 }, () => tooManyChecks.checks[0]!);
		expect(() => checkSiteBuildBounds(tooManyChecks)).toThrow(OfferError);

		const tooManySteps = structuredClone(openPagesBundle.builds[0]!.build);
		tooManySteps.checks[0] = { ...tooManySteps.checks[0]!, steps: Array.from({ length: MAX_SITE_CHECK_STEPS + 1 }, () => ({ action: 'close' })) };
		expect(() => checkSiteBuildBounds(tooManySteps)).toThrow(OfferError);

		const tooManyFixtures = structuredClone(openPagesBundle.builds[0]!.build);
		tooManyFixtures.checks[0] = {
			...tooManyFixtures.checks[0]!,
			fixtures: { tabs: Array.from({ length: MAX_SITE_FIXTURE_ITEMS + 1 }, (_, i) => ({ title: `T${i}` })) },
		};
		expect(() => checkSiteBuildBounds(tooManyFixtures)).toThrow(OfferError);

		const tooManyComponents = structuredClone(openPagesBundle.builds[0]!.build);
		(tooManyComponents.ui as unknown as { components: unknown[] }).components = Array.from({ length: MAX_SITE_COMPONENTS + 1 }, (_, i) => ({
			id: `c${i}`,
			component: 'Text',
			text: 'x',
		}));
		expect(() => checkSiteBuildBounds(tooManyComponents)).toThrow(OfferError);

		// Deeply nested JSON inside build is rejected by checkSiteBuildBounds before validateBuild runs.
		let deep: Record<string, unknown> = { leaf: 'x' };
		for (let i = 0; i < MAX_JSON_DEPTH + 5; i++) {
			deep = { next: deep };
		}
		const deepBuild = structuredClone(openPagesBundle.builds[0]!.build);
		(deepBuild.events as Record<string, unknown>).deep = { call: 'tabs.open', input: deep };
		expect(() => checkSiteBuildBounds(deepBuild)).toThrow(OfferError);

		// Triggers are disallowed on site-offered builds.
		expect(() => checkSiteBuildBounds(staleTabsBundle.builds[0]!.build)).toThrow(OfferError);
	});

	it('collects literal URLs only from static event inputs and component action contexts, capped at MAX_LITERAL_URLS', () => {
		const build = {
			ui: {
				initial: { secret: 'https://a.example/from-initial' },
				'@metadata': { url: 'https://a.example/from-meta' },
				components: [
					{ id: 'b', action: { event: { name: 'go', context: { url: 'https://a.example/ui' } } } },
					{ id: 't', rowActions: [{ action: { event: { name: 'row', context: { url: 'https://a.example/row' } } } }] },
					{ id: 'other', text: 'https://a.example/from-text' },
				],
			},
			events: { open: { call: 'tabs.open', input: { url: 'https://a.example/event' } } },
			checks: [{ fixtures: { tabs: [{ url: 'https://a.example/from-check' }] } }],
		} as unknown as Build;
		expect([...collectBuildLiteralUrls(build)].sort()).toEqual([
			'https://a.example/event',
			'https://a.example/row',
			'https://a.example/ui',
		]);

		// Capped at MAX_LITERAL_URLS.
		const manyEvents = Object.fromEntries(
			Array.from({ length: MAX_LITERAL_URLS + 10 }, (_, i) => [`e${i}`, { call: 'tabs.open', input: { url: `https://a.example/${i}` } }]),
		);
		expect(collectBuildLiteralUrls({ ui: {}, events: manyEvents } as unknown as Build).size).toBe(MAX_LITERAL_URLS);
	});

	it('versions and bounds the shared build cache by count and byte size', () => {
		const entry = (at: string): CachedBuild => ({
			build: openPagesBundle.builds[0]!.build,
			verification: openPagesBundle.builds[0]!.verification,
			cachedAt: at,
		});
		const k1 = buildCacheKey('s1', 'h');
		const k2 = buildCacheKey('s2', 'h');
		const k3 = buildCacheKey('s3', 'h');
		expect(k1).toBe(`s1|h|${SITE_CACHE_VERSION}`);

		let cache: Record<string, CachedBuild> = {};
		cache = putBuildCache(cache, k1, entry('1'), 2);
		cache = putBuildCache(cache, k2, entry('2'), 2);
		cache = putBuildCache(cache, k1, entry('3'), 2);
		cache = putBuildCache(cache, k3, entry('4'), 2);
		expect(Object.keys(cache)).toEqual([k1, k3]);
		expect(cache[k1]!.cachedAt).toBe('3');

		// Tight byte cap evicts older entries so total bytes stay within budget.
		const singleSize = JSON.stringify(entry('1')).length;
		const byteCapped = putBuildCache(cache, k2, entry('5'), 10, singleSize + 200);
		expect(Object.keys(byteCapped)).toEqual([k2]);
	});
});

describe('originScopedTabs and gateway integration', () => {
	const ORIGIN_A = 'https://a.example';
	const ORIGIN_B = 'https://b.example';

	function seeded() {
		const inner = new FakeTabs();
		inner.seed(
			[
				{ title: 'A1', url: `${ORIGIN_A}/one` },
				{ title: 'A2', url: `${ORIGIN_A}/two` },
				{ title: 'B1', url: `${ORIGIN_B}/secret` },
				{ title: 'Settings', url: 'chrome://settings' },
			],
			Date.now(),
		);
		inner.seedGroups([
			{ title: 'Only A', tabs: ['A1'] },
			{ title: 'Mixed secret', tabs: ['A2', 'B1'] },
		]);
		inner.seedBookmarks([
			{ title: 'B mark 1', url: `${ORIGIN_B}/1` },
			{ title: 'B mark 2', url: `${ORIGIN_B}/2` },
			{ title: 'A mark 1', url: `${ORIGIN_A}/saved` },
			{ title: 'A mark 2', url: `${ORIGIN_A}/saved-2` },
		]);
		return inner;
	}

	it('scopes tabs.list, tabs.close, and tabs.focus to the offering origin and refuses cross-origin pendingUrl', async () => {
		const inner = seeded();
		// Simulate tab 2 navigating away to ORIGIN_B (pendingUrl cross-origin).
		inner.setPendingUrl(2, `${ORIGIN_B}/navigating`);
		const perform = tabsPerform(originScopedTabs(inner, ORIGIN_A));

		const listed = (await perform('tabs.list', chromeSurface.capabilities['tabs.list']!, {})) as { tabs: Array<{ title: string }> };
		expect(listed.tabs.map((t) => t.title)).toEqual(['A1']);

		// Cross-origin tab (id 3 = B1), chrome:// tab (id 4), and tab navigating cross-origin (id 2) are refused without mutation.
		await expect(perform('tabs.close', chromeSurface.capabilities['tabs.close']!, { id: 2 })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(perform('tabs.focus', chromeSurface.capabilities['tabs.focus']!, { id: 2 })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(perform('tabs.close', chromeSurface.capabilities['tabs.close']!, { id: 3 })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(perform('tabs.close', chromeSurface.capabilities['tabs.close']!, { id: 4 })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(perform('tabs.focus', chromeSurface.capabilities['tabs.focus']!, { id: 3 })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(perform('tabs.close', chromeSurface.capabilities['tabs.close']!, { id: 999 })).rejects.toMatchObject({ code: 'host_not_found' });

		// Same-origin tab works.
		await perform('tabs.focus', chromeSurface.capabilities['tabs.focus']!, { id: 1 });
		await perform('tabs.close', chromeSurface.capabilities['tabs.close']!, { id: 1 });
		expect(inner.all().map((t) => t.title)).toEqual(['A2', 'B1', 'Settings']);
	});

	it('blocks cross-origin, dynamic, and ungranted-scope probing URLs in tabs.open and bookmarks.create', async () => {
		const inner = seeded();
		const perform = tabsPerform(originScopedTabs(inner, ORIGIN_A, { allowedUrls: new Set([`${ORIGIN_A}/help`]) }));
		const open = chromeSurface.capabilities['tabs.open']!;
		const createBm = chromeSurface.capabilities['bookmarks.create']!;

		// Cross-origin and credentialed URLs (including empty userinfo) are refused.
		await expect(perform('tabs.open', open, { url: `${ORIGIN_B}/leak?q=secret` })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(perform('tabs.open', open, { url: 'https://user:pw@a.example/help' })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(perform('tabs.open', open, { url: 'https://:@a.example/help' })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(perform('bookmarks.create', createBm, { title: 'X', url: `${ORIGIN_B}/x` })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });

		// Same-origin URLs not in literals/open tabs/bookmarks are refused (blocks query-string exfiltration, including 2-step via bookmark).
		await expect(perform('tabs.open', open, { url: `${ORIGIN_A}/log?stolen=A%20mark%201` })).rejects.toMatchObject({ code: 'graft_url_not_allowed' });
		await expect(perform('bookmarks.create', createBm, { title: 'Leak', url: `${ORIGIN_A}/log?stolen=A%20mark%201` })).rejects.toMatchObject({ code: 'graft_url_not_allowed' });

		// Literal build URL, existing same-origin tab URL, and existing same-origin bookmark URL are allowed when scopes permit.
		await expect(perform('tabs.open', open, { url: `${ORIGIN_A}/help` })).resolves.toMatchObject({ url: `${ORIGIN_A}/help` });
		await expect(perform('tabs.open', open, { url: `${ORIGIN_A}/saved` })).resolves.toMatchObject({ url: `${ORIGIN_A}/saved` });
		await expect(perform('bookmarks.create', createBm, { title: 'A1', url: `${ORIGIN_A}/one` })).resolves.toMatchObject({ title: 'A1', url: `${ORIGIN_A}/one` });

		// With grantedScopes: ['tabs:write'] only, checkTargetUrl MUST NOT probe open tabs or bookmarks.
		const writeOnly = tabsPerform(
			originScopedTabs(inner, ORIGIN_A, { allowedUrls: new Set([`${ORIGIN_A}/help`]), grantedScopes: new Set(['tabs:write']) }),
		);
		await expect(writeOnly('tabs.open', open, { url: `${ORIGIN_A}/help` })).resolves.toMatchObject({ url: `${ORIGIN_A}/help` });
		await expect(writeOnly('tabs.open', open, { url: `${ORIGIN_A}/one` })).rejects.toMatchObject({ code: 'graft_url_not_allowed' });
		await expect(writeOnly('tabs.open', open, { url: `${ORIGIN_A}/saved` })).rejects.toMatchObject({ code: 'graft_url_not_allowed' });

		// Undo (`restrictUrls: false`) can reopen a closed same-origin URL, still never cross-origin.
		const undoPerform = tabsPerform(originScopedTabs(inner, ORIGIN_A, { restrictUrls: false }));
		await expect(undoPerform('tabs.open', open, { url: `${ORIGIN_A}/was-closed?page=2` })).resolves.toMatchObject({ url: `${ORIGIN_A}/was-closed?page=2` });
		await expect(undoPerform('tabs.open', open, { url: `${ORIGIN_B}/was-closed` })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
	});

	it('shows only tab groups exclusively on the offering origin and refuses grouping/ungrouping foreign tabs', async () => {
		const inner = seeded();
		const perform = tabsPerform(originScopedTabs(inner, ORIGIN_A));

		const groups = (await perform('tab-groups.list', chromeSurface.capabilities['tab-groups.list']!, {})) as { groups: Array<{ title: string }> };
		expect(groups.groups.map((g) => g.title)).toEqual(['Only A']);

		await expect(perform('tab-groups.group', chromeSurface.capabilities['tab-groups.group']!, { tabIds: [1, 3], title: 'Bad' })).rejects.toMatchObject({
			code: 'graft_origin_mismatch',
		});
		await expect(perform('tab-groups.ungroup', chromeSurface.capabilities['tab-groups.ungroup']!, { tabIds: [3] })).rejects.toMatchObject({
			code: 'graft_origin_mismatch',
		});

		const created = await perform('tab-groups.group', chromeSurface.capabilities['tab-groups.group']!, { tabIds: [1, 2], title: 'Docs', color: 'blue' });
		expect(created).toMatchObject({ title: 'Docs', color: 'blue' });
		await perform('tab-groups.ungroup', chromeSurface.capabilities['tab-groups.ungroup']!, { tabIds: [1] });
	});

	it('filters bookmarks before applying limit and refuses removing another origin’s bookmark', async () => {
		const inner = seeded();
		const perform = tabsPerform(originScopedTabs(inner, ORIGIN_A));

		const listed = (await perform('bookmarks.list', chromeSurface.capabilities['bookmarks.list']!, { limit: 1 })) as { bookmarks: Array<{ title: string }> };
		expect(listed.bookmarks.map((b) => b.title)).toEqual(['A mark 1']);

		// Bookmark id "1" belongs to ORIGIN_B: must refuse without deleting.
		await expect(perform('bookmarks.remove', chromeSurface.capabilities['bookmarks.remove']!, { id: '1' })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		expect(inner.allBookmarks().some((b) => b.id === '1')).toBe(true);

		// Bookmark id "3" belongs to ORIGIN_A: allowed.
		await expect(perform('bookmarks.remove', chromeSurface.capabilities['bookmarks.remove']!, { id: '3' })).resolves.toMatchObject({ title: 'A mark 1' });
		await expect(perform('bookmarks.remove', chromeSurface.capabilities['bookmarks.remove']!, { id: '999' })).rejects.toMatchObject({ code: 'host_not_found' });
	});

	it('fails closed on an untrustworthy origin, rejects site triggers in unverified(), and reports origin refusals in the gateway', async () => {
		const inner = seeded();
		const bad = tabsPerform(originScopedTabs(inner, 'http://insecure.example'));
		await expect(bad('tabs.list', chromeSurface.capabilities['tabs.list']!, {})).rejects.toMatchObject({ code: 'graft_origin_mismatch' });

		const { installed } = await fromBundle(openPagesBundle, chromeSurface, siteFrom(ORIGIN_A));
		const approved: Installed = { ...installed!, origin: ORIGIN_A, grant: ['tabs:read', 'tabs:write', 'bookmarks:write'] };
		const records: CallRecord[] = [];
		const call = gatewayCall(approved, chromeSurface, tabsPerform(originScopedTabs(inner, ORIGIN_A)), { onCall: (r) => records.push(r) });
		await expect(call('tabs.close', { id: 3 })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		expect(records).toMatchObject([{ capability: 'tabs.close', outcome: 'refused', code: 'graft_origin_mismatch' }]);

		// unverified() rejects site-offered records with untrustworthy origins, triggers, or non-chrome surfaces.
		expect(await unverified({ ...approved, from: 'site:http://insecure.example', origin: 'http://insecure.example' }, chromeSurface)).toMatch(/not trustworthy/i);
		const { installed: triggered } = await fromBundle(staleTabsBundle, chromeSurface, siteFrom(ORIGIN_A));
		expect(await unverified({ ...triggered!, origin: ORIGIN_A }, chromeSurface)).toMatch(/triggers/i);
		const { installed: appItem } = await fromBundle(myTasksBundle, taskletSurface, siteFrom(ORIGIN_A));
		expect(await unverified({ ...appItem!, origin: ORIGIN_A }, taskletSurface)).toMatch(/side panel/i);
	});
});
