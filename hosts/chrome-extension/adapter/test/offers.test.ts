import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { PROTOCOL } from '@swissspidy/graft-a2ui';
import { applyMigrations, buildHash, COMPILER_VERSION, extractRefs, hashSpec, hashSurface, upgradeBuild, validateBuild, type Build, type CustomizationBundle, type Surface } from '@swissspidy/graft-core';
import { originScopedTabs, tabsPerform } from '../src/browser/tabs.ts';
import { browserA2UIFormat } from '../src/host/a2ui.ts';
import { verifyInContractSandbox } from '../src/host/contract-sandbox.ts';
import { fromBundle, gatewayCall, unverified, type CallRecord, type Installed } from '../src/host/gateway.ts';
import { appSurface } from '../src/host/surface.ts';
import {
	buildCacheKey,
	checkSiteBuildBounds,
	cleanOfferText,
	collectBuildLiteralUrls,
	computeIntegrity,
	decodeOfferText,
	fetchOfferBytes,
	hasUrlCredentials,
	isLoopbackOrigin,
	isSafeRecordKey,
	isSafeTriggerId,
	isSiteFrom,
	isTrustworthyOrigin,
	MAX_COMPILE_INTENTS,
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
	pruneCompileIntents,
	putBuildCache,
	putCompileIntent,
	readBoundedBytes,
	resolveOfferUrl,
	sameOrigin,
	SITE_CACHE_PROMPT_HASH,
	SITE_CACHE_VERSION,
	siteCompilerNotes,
	siteCustomizationId,
	siteFrom,
	siteOriginOf,
	validateBrowserSpecForSurface,
	validateSiteSpec,
	verifyIntegrity,
	verifySiteBundle,
	type CachedBuild,
	type StagedCompileIntent,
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
		expect(isTrustworthyOrigin('http://127.0.0.2:8080')).toBe(true);
		expect(isTrustworthyOrigin('http://localhost:3000')).toBe(true);
		expect(isTrustworthyOrigin('http://app.localhost:3000')).toBe(true);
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

	it('detects loopback origins across localhost, *.localhost, 127.0.0.0/8, and [::1] while rejecting non-origins, dot-segments, backslashes, controls, and obfuscated IPv4', () => {
		for (const valid of [
			'http://localhost',
			'http://localhost:3000',
			'https://localhost:8443',
			'http://LOCALHOST:3000',
			'http://app.localhost:3000',
			'https://sub.app.localhost',
			'http://127.0.0.1:4491',
			'https://127.0.0.1:8443',
			'http://127.0.1.1:3000',
			'http://127.0.0.2:8080',
			'http://127.255.255.254',
			'http://127.255.255.254:80',
			'http://[::1]:4491',
			'https://[::1]',
			'http://[0:0:0:0:0:0:0:1]:4491',
		]) {
			expect(isLoopbackOrigin(valid), valid).toBe(true);
		}
		for (const invalid of [
			'https://example.com',
			'http://192.168.1.1',
			'http://0.0.0.0:3000',
			'http://[::]:3000',
			'http://localhost.evil.com',
			'http://127.0.0.1:4491/',
			'http://127.0.0.1:4491/path',
			'http://127.0.0.1:4491?x=1',
			'http://127.0.0.1:4491#frag',
			'http://localhost:3000/.',
			'http://localhost:3000/..',
			'http://localhost:3000/foo/..',
			'http://127.0.0.1:4491/a/b/../..',
			'http://127.0.0.1:4491/.',
			'http://[::1]:4491/x/..',
			'http://localhost:80/..',
			'http://localhost:3000\\',
			'http:\\\\localhost:3000',
			'http:\\\\:@localhost:3000',
			'http://local\nhost:3000',
			'http://local\thost:3000',
			'http://local\rhost:3000',
			'http://localhost:',
			'http://[::1]:',
			'http://127.1:3000',
			'http://2130706433:3000',
			'http://0x7f000001:3000',
			'http://0177.0.0.1:3000',
			'http://user:pw@localhost:3000',
			'http://:@localhost:3000',
			'file://localhost',
			'chrome-extension://localhost',
			'null',
			'',
			' http://localhost:3000 ',
		]) {
			expect(isLoopbackOrigin(invalid), invalid).toBe(false);
		}
	});

	it('detects empty-credential, backslash-authority, and standard credentialed URL authorities', () => {
		expect(hasUrlCredentials('https://user:pw@docs.example/a')).toBe(true);
		expect(hasUrlCredentials('https://user@docs.example/a')).toBe(true);
		expect(hasUrlCredentials('https://:@docs.example/a')).toBe(true);
		expect(hasUrlCredentials('https://@docs.example/a')).toBe(true);
		expect(hasUrlCredentials('http:\\\\:@127.0.0.1:4491/spec.md')).toBe(true);
		expect(hasUrlCredentials('http:\\\\:@127.0.0.1:4491/spec.md', 'http://127.0.0.1:4491/')).toBe(true);
		expect(hasUrlCredentials('http:///:@127.0.0.1:4491/spec.md', 'http://127.0.0.1:4491/')).toBe(true);
		expect(hasUrlCredentials('http://\\:@127.0.0.1:4491/spec.md', 'http://127.0.0.1:4491/')).toBe(true);
		expect(hasUrlCredentials('http:\n//:@127.0.0.1:4491/spec.md', 'http://127.0.0.1:4491/')).toBe(true);
		expect(hasUrlCredentials('\\\\:@127.0.0.1:4491/spec.md', 'http://127.0.0.1:4491/')).toBe(true);
		expect(hasUrlCredentials('https://docs.example/a@b?x=1@2')).toBe(false);
		expect(hasUrlCredentials('/relative/a@b', 'https://docs.example/')).toBe(false);

		expect(() => resolveOfferUrl('http:\\\\:@127.0.0.1:4491/spec.md', 'http://127.0.0.1:4491/')).toThrow(OfferError);
		try {
			resolveOfferUrl('http:\\\\:@127.0.0.1:4491/spec.md', 'http://127.0.0.1:4491/');
		} catch (error) {
			expect(error).toBeInstanceOf(OfferError);
			expect((error as OfferError).code).toBe('offer-invalid-url');
		}
	});

	it('rejects all WHATWG C0 control and space prefixes, C0-only hrefs, DEL, and control-char pageUrls while preserving HTML edge whitespace', () => {
		const templates: Array<{ suffix: string; base: string }> = [
			{ suffix: 'http://:@127.0.0.1:4491/spec.md', base: 'http://127.0.0.1:4491/' },
			{ suffix: 'https://:@a.example/bundle.json', base: 'https://a.example/' },
			{ suffix: '//:@a.example/bundle.json', base: 'https://a.example/' },
			{ suffix: '\\\\:@a.example/bundle.json', base: 'https://a.example/' },
		];
		for (let code = 0x00; code <= 0x20; code++) {
			const prefix = String.fromCharCode(code);
			for (const { suffix, base } of templates) {
				const candidate = `${prefix}${suffix}`;
				expect(hasUrlCredentials(candidate, base), `code=0x${code.toString(16)} ${suffix}`).toBe(true);
				let thrown: unknown;
				try {
					resolveOfferUrl(candidate, base);
				} catch (error) {
					thrown = error;
				}
				expect(thrown, `code=0x${code.toString(16)} ${suffix}`).toBeInstanceOf(OfferError);
				expect((thrown as OfferError).code).toBe('offer-invalid-url');
			}
		}

		// Mixed HTML whitespace + C0 control prefix.
		const mixed = ' \t\u0000\nhttp://:@127.0.0.1:4491/spec.md';
		expect(hasUrlCredentials(mixed, 'http://127.0.0.1:4491/')).toBe(true);
		expect(() => resolveOfferUrl(mixed, 'http://127.0.0.1:4491/')).toThrow(OfferError);

		// C0-only, trailing C0, internal tab, and DEL hrefs all throw offer-invalid-url.
		for (const badHref of ['\u0000', '\u0001', '\u000b', ' \u0000 ', 'https://a.example/spec.md\u0000', '/graft/\u007fspec.md', '/graft/\tspec.md']) {
			let thrown: unknown;
			try {
				resolveOfferUrl(badHref, 'https://a.example/page');
			} catch (error) {
				thrown = error;
			}
			expect(thrown, JSON.stringify(badHref)).toBeInstanceOf(OfferError);
			expect((thrown as OfferError).code).toBe('offer-invalid-url');
		}

		// C0-prefixed pageUrl throws offer-insecure-origin.
		let pageErr: unknown;
		try {
			resolveOfferUrl('/spec.md', '\u0000https://a.example/page');
		} catch (error) {
			pageErr = error;
		}
		expect(pageErr).toBeInstanceOf(OfferError);
		expect((pageErr as OfferError).code).toBe('offer-insecure-origin');

		// Legitimate HTML edge ASCII whitespace continues to resolve cleanly.
		expect(resolveOfferUrl(' \n\t/graft/a.md\r\n ', 'https://a.example/page')).toBe('https://a.example/graft/a.md');

		// Nested-origin schemes such as blob: must be rejected as insecure pageUrls even when their parsed origin is trustworthy.
		for (const [href, blobPage] of [
			['https://example.com/graft/spec.md', 'blob:https://example.com/550e8400-e29b-41d4-a716-446655440000'],
			['http://127.0.0.1:4491/graft/spec.md', 'blob:http://127.0.0.1:4491/550e8400-e29b-41d4-a716-446655440000'],
		] as const) {
			let blobErr: unknown;
			try {
				resolveOfferUrl(href, blobPage);
			} catch (error) {
				blobErr = error;
			}
			expect(blobErr, blobPage).toBeInstanceOf(OfferError);
			expect((blobErr as OfferError).code).toBe('offer-insecure-origin');
		}
	});

	it('compares exact origins including scheme and port', () => {
		expect(sameOrigin('http://127.0.0.1:4491/guide?a=1', 'http://127.0.0.1:4491')).toBe(true);
		expect(sameOrigin('http://127.0.0.1:4492/guide', 'http://127.0.0.1:4491')).toBe(false);
		expect(sameOrigin('https://docs.example/a', 'http://docs.example')).toBe(false);
		expect(sameOrigin('chrome://extensions', 'https://docs.example')).toBe(false);
		expect(sameOrigin('not a url', 'https://docs.example')).toBe(false);
		for (const bad of [
			'\u0000https://:@a.example/help',
			'\u0000https://a.example/help',
			'\u000bhttps://a.example/help',
			'https://a.example/help\u0000',
			'http:\n//a.example/help',
			' https://a.example/help',
			'https://a.example/help ',
		]) {
			expect(sameOrigin(bad, 'https://a.example'), JSON.stringify(bad)).toBe(false);
		}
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
				{ kind: 'bundle', href: '\u000bhttps://:@docs.example/a.json', integrity, title: 'C0Creds' },
				{ kind: 'spec', href: '\u0000', integrity, title: 'NulHref' },
			],
			pageUrl,
		);
		expect(links).toHaveLength(10);
		expect(links[0]).toEqual({ kind: 'spec', url: 'https://docs.example/graft/a.md', integrity, title: 'My tool' });
		expect(links[1]!.error?.code).toBe('offer-missing-integrity');
		expect(links[2]!.error?.code).toBe('offer-cross-origin');
		expect(links[3]!.error?.code).toBe('offer-invalid-url');
		expect(links[4]!.error?.code).toBe('offer-invalid-url');
		expect(links[5]!.error?.code).toBe('offer-invalid-url');
		expect(links[6]!.error?.code).toBe('offer-invalid-url');
		expect(links[7]!.error?.code).toBe('offer-invalid-url');
		expect(links[8]!.error?.code).toBe('offer-invalid-url');
		expect(links[9]!.error?.code).toBe('offer-invalid-url');

		const many = Array.from({ length: MAX_OFFERS_PER_PAGE + 5 }, (_, i) => ({
			kind: 'spec' as const,
			href: `/graft/${i}.md`,
			integrity,
			title: `Offer ${i}`,
		}));
		expect(normalizeOfferLinks(many, pageUrl)).toHaveLength(MAX_OFFERS_PER_PAGE);

		const insecure = normalizeOfferLinks([{ kind: 'spec', href: '/a.md', integrity, title: null }], 'http://docs.example/');
		expect(insecure[0]!.error?.code).toBe('offer-insecure-origin');

		// blob: pageUrls are rejected with offer-insecure-origin for both https and loopback origins.
		const blobHttps = normalizeOfferLinks(
			[{ kind: 'spec', href: 'https://docs.example/graft/a.md', integrity, title: 'Blob HTTPS' }],
			'blob:https://docs.example/550e8400-e29b-41d4-a716-446655440000',
		);
		expect(blobHttps).toHaveLength(1);
		expect(blobHttps[0]!.error?.code).toBe('offer-insecure-origin');
		const blobLoopback = normalizeOfferLinks(
			[{ kind: 'spec', href: 'http://127.0.0.1:4491/graft/a.md', integrity, title: 'Blob Loopback' }],
			'blob:http://127.0.0.1:4491/550e8400-e29b-41d4-a716-446655440000',
		);
		expect(blobLoopback).toHaveLength(1);
		expect(blobLoopback[0]!.error?.code).toBe('offer-insecure-origin');

		// An invalid link whose fallback href contains NUL cannot collide with and suppress a valid link.
		const nulCollision = normalizeOfferLinks(
			[
				{ kind: 'spec', href: `https://docs.example/spec.md\0${integrity}?x`, integrity: '', title: 'Invalid NUL' },
				{ kind: 'spec', href: 'https://docs.example/spec.md', integrity: `${integrity}?x`, title: 'Valid Spec' },
			],
			pageUrl,
		);
		expect(nulCollision).toHaveLength(2);
		expect(nulCollision[0]!.error?.code).toBe('offer-invalid-url');
		expect(nulCollision[1]!.error).toBeUndefined();
		expect(nulCollision[1]!.url).toBe('https://docs.example/spec.md');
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
		expect(SITE_CACHE_VERSION).toContain(COMPILER_VERSION);
		expect(SITE_CACHE_VERSION).toContain(PROTOCOL);
		expect(SITE_CACHE_VERSION).toContain(SITE_CACHE_PROMPT_HASH);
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

	it('prunes, deduplicates, and bounds staged compile intents', () => {
		const makeIntent = (token: string, n: number, createdAt: number, expiresAt: number, incognito = false): StagedCompileIntent => ({
			token,
			origin: `https://s${n}.example`,
			specId: 'open-pages',
			title: `Tool ${n}`,
			source: 'spec',
			specHash: `sha256:spec-${n}`,
			permissions: [],
			criteria: [],
			offer: { kind: 'spec', url: `https://s${n}.example/open.md`, integrity: 'sha384-abc' },
			incognito,
			createdAt,
			expiresAt,
		});
		let intents: Record<string, StagedCompileIntent> = {};
		intents = putCompileIntent(intents, makeIntent('t-exp', 0, 100, 500), 100);
		intents = putCompileIntent(intents, makeIntent('t1', 1, 1000, 5000), 1000);
		// Expired t-exp is dropped.
		expect(Object.keys(intents)).toEqual(['t1']);

		// Duplicate (origin, specHash, offer, incognito) replaces t1 instead of creating duplicates.
		intents = putCompileIntent(intents, makeIntent('t1-dup', 1, 1100, 6000), 1100);
		expect(Object.keys(intents)).toEqual(['t1-dup']);

		// Distinct incognito flag is NOT deduplicated against normal.
		intents = putCompileIntent(intents, makeIntent('t1-inc', 1, 1200, 6000, true), 1200);
		expect(Object.keys(intents).sort()).toEqual(['t1-dup', 't1-inc']);

		// Cap at MAX_COMPILE_INTENTS keeps the newest entries.
		for (let i = 2; i <= MAX_COMPILE_INTENTS + 3; i++) {
			intents = putCompileIntent(intents, makeIntent(`t${i}`, i, 1200 + i * 10, 9000), 1200 + i * 10);
		}
		expect(Object.keys(intents)).toHaveLength(MAX_COMPILE_INTENTS);
		expect(pruneCompileIntents(intents, 9500)).toEqual({});
	});

	it('rejects prototype-chain and Object.prototype keys in isSafeRecordKey, putCompileIntent, pruneCompileIntents, and putBuildCache', () => {
		const protoKeys = [...new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype'])];
		expect(protoKeys.length).toBeGreaterThanOrEqual(13);
		for (const badKey of ['', ...protoKeys]) {
			expect(isSafeRecordKey(badKey), badKey).toBe(false);
		}
		for (const nonString of [undefined, null, 0, 123, {}, [], Symbol('x'), true]) {
			expect(isSafeRecordKey(nonString as unknown as string), String(nonString)).toBe(false);
		}
		expect(isSafeRecordKey('valid-token')).toBe(true);
		expect(isSafeRecordKey('site:https://a.example#open-pages')).toBe(true);

		const makeIntent = (token: string): StagedCompileIntent => ({
			token,
			origin: 'https://s1.example',
			specId: 'open-pages',
			title: 'Tool',
			source: 'spec',
			specHash: 'sha256:spec-1',
			permissions: [],
			criteria: [],
			offer: { kind: 'spec', url: 'https://s1.example/open.md', integrity: 'sha384-abc' },
			incognito: false,
			createdAt: 1000,
			expiresAt: 9000,
		});

		for (const badKey of protoKeys) {
			expect(() => putCompileIntent({}, makeIntent(badKey), 1000), badKey).toThrow(OfferError);
			expect(() =>
				putBuildCache(
					{},
					badKey,
					{
						build: openPagesBundle.builds[0]!.build,
						verification: openPagesBundle.builds[0]!.verification,
						cachedAt: new Date(1000).toISOString(),
					},
				),
				badKey,
			).toThrow(OfferError);
		}

		// Even a corrupted map with own "__proto__", "toString", "valueOf", or "hasOwnProperty" keys is stripped without mutating prototype.
		const poisoned = JSON.parse(
			`{"__proto__":${JSON.stringify(makeIntent('__proto__'))},"toString":${JSON.stringify(makeIntent('toString'))},"valueOf":${JSON.stringify(makeIntent('valueOf'))},"hasOwnProperty":${JSON.stringify(makeIntent('hasOwnProperty'))},"good":${JSON.stringify(makeIntent('good'))}}`,
		) as Record<string, StagedCompileIntent>;
		const pruned = pruneCompileIntents(poisoned, 1000);
		expect(Object.getPrototypeOf(pruned)).toBe(Object.prototype);
		expect(Object.hasOwn(pruned, '__proto__')).toBe(false);
		expect(Object.hasOwn(pruned, 'toString')).toBe(false);
		expect(Object.hasOwn(pruned, 'valueOf')).toBe(false);
		expect(Object.hasOwn(pruned, 'hasOwnProperty')).toBe(false);
		expect(Object.keys(pruned)).toEqual(['good']);
		expect(String(pruned)).toBe('[object Object]');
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

		// Undo (`restrictUrls: false`) can reopen a closed same-origin URL, still never cross-origin or control-char URLs.
		const scopedUndo = originScopedTabs(inner, ORIGIN_A, { restrictUrls: false });
		const undoPerform = tabsPerform(scopedUndo);
		await expect(undoPerform('tabs.open', open, { url: `${ORIGIN_A}/was-closed?page=2` })).resolves.toMatchObject({ url: `${ORIGIN_A}/was-closed?page=2` });
		await expect(undoPerform('tabs.open', open, { url: `${ORIGIN_B}/was-closed` })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });

		// Direct originScopedTabs rejects C0-prefixed/suffixed URLs with graft_origin_mismatch.
		await expect(scopedUndo.create('\u0000https://:@a.example/help')).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(scopedUndo.create('\u0000https://a.example/help')).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(scopedUndo.create('https://a.example/help\u0000')).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(scopedUndo.createBookmark('X', '\u0000https://a.example/help')).rejects.toMatchObject({ code: 'graft_origin_mismatch' });

		// tabsPerform rejects C0 controls in tabs.open and bookmarks.create with graft_invalid_input.
		await expect(undoPerform('tabs.open', open, { url: '\u0000https://:@a.example/help' })).rejects.toMatchObject({ code: 'graft_invalid_input' });
		await expect(undoPerform('tabs.open', open, { url: 'https://a.example/help\u0000' })).rejects.toMatchObject({ code: 'graft_invalid_input' });
		await expect(undoPerform('bookmarks.create', createBm, { title: 'X', url: '\u0000https://:@a.example/help' })).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});
		await expect(undoPerform('bookmarks.create', createBm, { title: 'X', url: 'https://a.example/help\u0000' })).rejects.toMatchObject({
			code: 'graft_invalid_input',
		});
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

	it('isolates normal vs incognito tabs and Firefox Multi-Account Containers (cookieStoreId) on the same origin', async () => {
		const inner = new FakeTabs();
		inner.seed(
			[
				{ title: 'Normal A', url: `${ORIGIN_A}/normal` },
				{ title: 'Incognito A', url: `${ORIGIN_A}/private` },
				{ title: 'Container 1 A', url: `${ORIGIN_A}/c1` },
				{ title: 'Container 2 A', url: `${ORIGIN_A}/c2` },
			],
			Date.now(),
		);
		inner.setContext(1, { incognito: false, cookieStoreId: 'firefox-default' });
		inner.setContext(2, { incognito: true, cookieStoreId: 'firefox-private' });
		inner.setContext(3, { incognito: false, cookieStoreId: 'firefox-container-1' });
		inner.setContext(4, { incognito: false, cookieStoreId: 'firefox-container-2' });
		inner.seedGroups([
			{ title: 'Normal group', tabs: ['Normal A'] },
			{ title: 'Mixed private group', tabs: ['Normal A', 'Incognito A'] },
			{ title: 'C1 group', tabs: ['Container 1 A'] },
			{ title: 'Mixed container group', tabs: ['Container 1 A', 'Container 2 A'] },
		]);

		// Incognito=false hides private tab and mixed private group, refuses actions on private tab, and blocks probing private URL via tabs.open.
		const normalPerform = tabsPerform(originScopedTabs(inner, ORIGIN_A, { incognito: false }));
		const normalTabs = (await normalPerform('tabs.list', chromeSurface.capabilities['tabs.list']!, {})) as { tabs: Array<{ title: string }> };
		expect(normalTabs.tabs.map((t) => t.title)).toEqual(['Normal A', 'Container 1 A', 'Container 2 A']);
		const normalGroups = (await normalPerform('tab-groups.list', chromeSurface.capabilities['tab-groups.list']!, {})) as { groups: Array<{ title: string }> };
		expect(normalGroups.groups.map((g) => g.title)).toEqual(['Normal group', 'C1 group', 'Mixed container group']);
		await expect(normalPerform('tabs.close', chromeSurface.capabilities['tabs.close']!, { id: 2 })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(normalPerform('tabs.focus', chromeSurface.capabilities['tabs.focus']!, { id: 2 })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(normalPerform('tabs.open', chromeSurface.capabilities['tabs.open']!, { url: `${ORIGIN_A}/private` })).rejects.toMatchObject({
			code: 'graft_url_not_allowed',
		});

		// Incognito=true sees ONLY the private tab on ORIGIN_A.
		const privatePerform = tabsPerform(originScopedTabs(inner, ORIGIN_A, { incognito: true }));
		const privateTabs = (await privatePerform('tabs.list', chromeSurface.capabilities['tabs.list']!, {})) as { tabs: Array<{ title: string }> };
		expect(privateTabs.tabs.map((t) => t.title)).toEqual(['Incognito A']);
		await expect(privatePerform('tabs.close', chromeSurface.capabilities['tabs.close']!, { id: 1 })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });

		// Firefox container isolation: container 1 sees ONLY container 1 tabs and groups.
		const c1Perform = tabsPerform(originScopedTabs(inner, ORIGIN_A, { incognito: false, cookieStoreId: 'firefox-container-1' }));
		const c1Tabs = (await c1Perform('tabs.list', chromeSurface.capabilities['tabs.list']!, {})) as { tabs: Array<{ title: string }> };
		expect(c1Tabs.tabs.map((t) => t.title)).toEqual(['Container 1 A']);
		const c1Groups = (await c1Perform('tab-groups.list', chromeSurface.capabilities['tab-groups.list']!, {})) as { groups: Array<{ title: string }> };
		expect(c1Groups.groups.map((g) => g.title)).toEqual(['C1 group']);
		await expect(c1Perform('tabs.close', chromeSurface.capabilities['tabs.close']!, { id: 4 })).rejects.toMatchObject({ code: 'graft_origin_mismatch' });
		await expect(c1Perform('tab-groups.group', chromeSurface.capabilities['tab-groups.group']!, { tabIds: [3, 4], title: 'Cross' })).rejects.toMatchObject({
			code: 'graft_origin_mismatch',
		});
		await expect(c1Perform('tabs.open', chromeSurface.capabilities['tabs.open']!, { url: `${ORIGIN_A}/c2` })).rejects.toMatchObject({
			code: 'graft_url_not_allowed',
		});
	});
});

describe('isSafeTriggerId', () => {
	it('accepts valid schema trigger IDs and rejects prototype keys, Object.prototype properties, and non-matching patterns', () => {
		for (const valid of ['a', 't1', 'sweep-old', 'close-stale', 'auto-close', 'a'.repeat(41)]) {
			expect(isSafeTriggerId(valid), valid).toBe(true);
		}
		for (const invalid of [
			'',
			'__proto__',
			'constructor',
			'prototype',
			'toString',
			'valueOf',
			'hasOwnProperty',
			'toLocaleString',
			'isPrototypeOf',
			'propertyIsEnumerable',
			'__defineGetter__',
			'1bad',
			'Upper',
			'bad_id',
			'bad.id',
			'a'.repeat(42),
		]) {
			expect(isSafeTriggerId(invalid), invalid).toBe(false);
		}
	});
});

describe('validateBrowserSpecForSurface declared-order rename semantics (Finding 8)', () => {
	const makeMultiSlotSurface = async (slots: string[], migrations?: Surface['migrations']): Promise<Surface> => {
		const slotDefs = Object.fromEntries(
			slots.map((slot) => [
				slot,
				{
					kind: 'extension' as const,
					title: `Slot ${slot}`,
					provides: { type: 'object', properties: { board: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } },
					at: { pages: ['/boards/:board'], selectors: [`[data-slot="${slot}"]`], insert: 'append' as const },
				},
			]),
		);
		const raw = appSurface({
			id: 'issuedesk',
			title: 'IssueDesk',
			origins: ['https://issues.example/*'],
			roles: ['maintainer'],
			viewer: { binding: { method: 'GET', path: '/api/me' }, role: '/role' },
			slots: slotDefs,
			capabilities: {
				'issues.list': {
					kind: 'read',
					input: { type: 'object', properties: { board: { type: 'string' } }, additionalProperties: false },
					output: {
						type: 'object',
						properties: { issues: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } }, required: ['id', 'title'] } } },
						required: ['issues'],
					},
					scopes: ['issues:read'],
					binding: { method: 'GET', path: '/api/issues', query: ['board'] },
				},
			},
			scopes: { 'issues:read': { title: 'Read issues', host: ['maintainer'] } },
		});
		const surface: Surface = { ...raw, hostVersion: migrations ? '2.0' : '1.0', ...(migrations ? { migrations } : {}) };
		surface.hash = await hashSurface(surface);
		return surface;
	};

	const specOnA = `---
graft: 1
id: reverse-rename-check
host: browser
mount:
  slot: slot.a
  title: Triage
permissions:
  - issues:read
audience:
  - maintainer
---

# Triage

## Acceptance criteria

- Lists open issues {#open-issues}
`;

	it('aligns reverse-ordered [B->C, A->B] multi-slot spec validation with core applyMigrations/upgradeBuild without build-unknown-slot', async () => {
		const v1 = await makeMultiSlotSurface(['slot.a', 'slot.b']);
		const specHash = await hashSpec(specOnA);

		const buildV1: Build = {
			graft: 1,
			spec: { id: 'reverse-rename-check', hash: specHash },
			surface: { host: 'browser', hostVersion: '1.0', hash: v1.hash! },
			mount: { slot: 'slot.a', title: 'Triage' },
			data: { open: { call: 'issues.list', input: { board: { $slot: 'board.id' } } } },
			events: {},
			ui: {
				protocol: PROTOCOL,
				catalogId: 'graft:browser',
				components: [
					{ id: 'root', component: 'Column', children: ['table'] },
					{ id: 'table', component: 'Table', rows: { '@path': '/open/issues' }, empty: 'None', fields: [{ id: 'title', label: 'Issue', primary: true }] },
				],
			},
			checks: [
				{
					criterion: 'open-issues',
					fixtures: {
						users: [{ as: 'alice', role: 'maintainer' }],
						slots: { 'slot.a': [{ board: { id: 'core' } }] },
						issues: [{ id: 'i1', board: 'core', title: 'Fix reverse rename' }],
					},
					view_as: 'alice',
					expect: [{ rows: ['Fix reverse rename'] }],
				},
			],
			refs: { slot: 'slot.a', capabilities: [], scopes: [], catalog: {} },
			provenance: { compiler: 'graft-compiler/0.1.0', strategy: 'handwritten' },
		};
		buildV1.refs = extractRefs(buildV1, v1, browserA2UIFormat);

		// Case 1: Reverse-ordered [B->C, A->B] where v2 declares { C, D } (NOT B):
		// Core applyMigrations maps A -> B (undeclared), so validateBrowserSpecForSurface MUST NOT falsely map A -> C.
		const v2MissingB = await makeMultiSlotSurface(
			['slot.c', 'slot.d'],
			[
				{ op: 'rename', kind: 'slot', from: 'slot.b', to: 'slot.c' },
				{ op: 'rename', kind: 'slot', from: 'slot.a', to: 'slot.b' },
			],
		);
		const coreMigratedMissingB = applyMigrations(buildV1, v2MissingB.migrations!, browserA2UIFormat);
		expect(coreMigratedMissingB?.mount.slot).toBe('slot.b');
		const specResMissingB = validateBrowserSpecForSurface(specOnA, v2MissingB);
		expect(specResMissingB.ok).toBe(false);
		expect(!specResMissingB.ok && specResMissingB.invalidMigrations).toBeFalsy();

		// Case 2: Reverse-ordered shift [B->C, A->B] where v2 declares BOTH { B, C }:
		// Spec validation maps A -> B, core applyMigrations maps A -> B, and upgradeBuild + ContractSandbox succeed with zero build-unknown-slot!
		const v2ShiftBC = await makeMultiSlotSurface(
			['slot.b', 'slot.c'],
			[
				{ op: 'rename', kind: 'slot', from: 'slot.b', to: 'slot.c' },
				{ op: 'rename', kind: 'slot', from: 'slot.a', to: 'slot.b' },
			],
		);
		const specResShift = validateBrowserSpecForSurface(specOnA, v2ShiftBC);
		expect(specResShift.ok).toBe(true);
		expect(specResShift.ok && specResShift.targetSpec.manifest.mount.slot).toBe('slot.b');

		const migratedBuild = applyMigrations(buildV1, v2ShiftBC.migrations!, browserA2UIFormat)!;
		expect(migratedBuild.mount.slot).toBe('slot.b');
		const reStamped: Build = {
			...migratedBuild,
			surface: { host: 'browser', hostVersion: v2ShiftBC.hostVersion, hash: v2ShiftBC.hash! },
			refs: extractRefs(migratedBuild, v2ShiftBC, browserA2UIFormat),
		};
		const buildValidation = await validateBuild(reStamped, v2ShiftBC, {
			format: browserA2UIFormat,
			spec: { spec: specResShift.ok ? specResShift.targetSpec : undefined!, hash: specHash },
		});
		expect(buildValidation.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

		const upgraded = await upgradeBuild({
			build: buildV1,
			spec: specResShift.ok ? specResShift.targetSpec : undefined!,
			specHash,
			grant: ['issues:read'],
			from: v1,
			to: v2ShiftBC,
			format: browserA2UIFormat,
			verify: async (candidate, grant) => {
				const [v] = await verifyInContractSandbox(
					[{ build: candidate, spec: specResShift.ok ? specResShift.targetSpec : undefined!, surface: v2ShiftBC }],
					{ grant },
				);
				return v!;
			},
		});
		expect(upgraded.outcome).toBe('migrated');
		expect(upgraded.build?.mount.slot).toBe('slot.b');
		expect(upgraded.verification?.passed).toBe(true);

		// Case 3: Forward-ordered [A->B, B->C] with multi-slot { C, D } still resolves A -> C cleanly.
		const v2Forward = await makeMultiSlotSurface(
			['slot.c', 'slot.d'],
			[
				{ op: 'rename', kind: 'slot', from: 'slot.a', to: 'slot.b' },
				{ op: 'rename', kind: 'slot', from: 'slot.b', to: 'slot.c' },
			],
		);
		const specResForward = validateBrowserSpecForSurface(specOnA, v2Forward);
		expect(specResForward.ok).toBe(true);
		expect(specResForward.ok && specResForward.targetSpec.manifest.mount.slot).toBe('slot.c');

		// Case 4: Reverse-ordered cycles ([B->B, A->B] and [B->A, A->B]) are still rejected with invalidMigrations: true.
		for (const badMigrations of [
			[
				{ op: 'rename' as const, kind: 'slot' as const, from: 'slot.b', to: 'slot.b' },
				{ op: 'rename' as const, kind: 'slot' as const, from: 'slot.a', to: 'slot.b' },
			],
			[
				{ op: 'rename' as const, kind: 'slot' as const, from: 'slot.b', to: 'slot.a' },
				{ op: 'rename' as const, kind: 'slot' as const, from: 'slot.a', to: 'slot.b' },
			],
		]) {
			const badSurface = await makeMultiSlotSurface(['slot.b', 'slot.c'], badMigrations);
			const res = validateBrowserSpecForSurface(specOnA, badSurface);
			expect(res.ok).toBe(false);
			expect(!res.ok && res.invalidMigrations).toBe(true);
		}
	});
});
