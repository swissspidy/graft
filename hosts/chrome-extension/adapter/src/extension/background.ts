import { compileSchema, describeCheck, validateBuild, validateSpec, verificationProblem, type Build, type CustomizationBundle, type Spec, type Surface, type Verification } from '@swissspidy/graft-core';
import { CHROME, browserModel } from '../browser/surface.ts';
import { originScopedTabs, tabJson, tabsPerform } from '../browser/tabs.ts';
import { chromeA2UIFormat } from '../host/a2ui.ts';
import { activityFrom, appendActivity, changedNothing, describeActivity, shownInput, undoRefusal, worthRecording, type Activity, type ActivitySource } from '../host/activity.ts';
import { describersFor } from '../host/describe.ts';
import { act, asPreview, fromBundle, guarded, httpPerform, mountsFor, previewGrant, renderMount, unservable, unverified, type CallRecord, type Context, type Installed, type Mount, type PageContext } from '../host/gateway.ts';
import { CallError } from '../host/http.ts';
import {
	buildCacheKey,
	checkSiteBuildBounds,
	cleanOfferText,
	collectBuildLiteralUrls,
	decodeOfferText,
	fetchOfferBytes,
	isSiteFrom,
	isTrustworthyOrigin,
	MAX_BUNDLE_BYTES,
	MAX_SITE_INSTALLS,
	MAX_SITE_SPEC_TITLE,
	MAX_SPEC_BYTES,
	normalizeOfferLinks,
	OfferError,
	putBuildCache,
	sameOrigin,
	siteCustomizationId,
	siteFrom,
	siteOriginOf,
	validateSiteSpec,
	verifyIntegrity,
	verifySiteBundle,
	type CachedBuild,
	type OfferKind,
	type RawOfferLink,
} from '../host/offers.ts';
import { originMatches } from '../host/pages.ts';
import { afterRun, describeTrigger, dueTriggers, eventTriggers, nextRun, pauseOrResume, runInstalledTrigger, SAFE_MODE_REASON, stateFor, stopReason, stoppable, triggerKey, unrunnable, type TriggerState } from '../host/runner.ts';
import { HOST, appModel } from '../host/surface.ts';
import { verifyInChrome } from '../node/chrome-sandbox.ts';
import { compileAndVerifyChromeSpec, createBrowserModel } from './authoring.ts';
import type { ActivityReply, AuthoringConfig, ContentMessage, DriftEvent, Listed, MountInfo, OptionsMessage, OptionsReplies, PageMessage, PanelInfo, PanelOfferAddReply, PanelOffersReply, Reply, RunRecord, SiteOfferInfo } from './messages.ts';
import { createQueue } from './queue.ts';
import { chromeTabs, toTab } from './tabs.ts';

/**
 * The background script (service worker in Chrome, event page in Firefox):
 * the extension's gateway and store. It holds the surfaces (the apps', and
 * the browser's own) and the customizations the extension ships with, which
 * the options page approves, and answers the content scripts and the side
 * panel. It also keeps the activity log (every write and refusal, with undo),
 * and runs triggers when `alarms` or `tabs` events wake it. Nothing here
 * listens to web pages: the manifest has no externally_connectable and no
 * web-accessible resources, so only the extension's own content scripts
 * and pages reach it.
 */

const PACKAGED = 'packaged';
const USER = 'user';
const ALARM = 'graft-triggers';
const RUNS_LIMIT = 100;

interface Packaged {
	surfaces: Surface[];
	bundles: CustomizationBundle[];
}

let packaged: Promise<Packaged> | undefined;

/** The surfaces and bundles shipped in the extension package (written by scripts/build-extension.ts). */
function loadPackaged(): Promise<Packaged> {
	packaged ??= (async () => {
		const read = async <T>(file: string) => (await (await fetch(browser.runtime.getURL(file))).json()) as T;
		return { surfaces: await read<Surface[]>('graft/surfaces.json'), bundles: await read<CustomizationBundle[]>('graft/customizations.json') };
	})();
	return packaged;
}

// Storage in order (./queue.ts): two changes at once never drop each other.
const queue = createQueue({ get: (key) => browser.storage.local.get(key), set: (items) => browser.storage.local.set(items) });
const { update, read } = queue;

async function stored(): Promise<Record<string, Installed>> {
	return read<Record<string, Installed>>('customizations', {});
}

async function store(customizations: Record<string, Installed>): Promise<void> {
	await update<Record<string, Installed>>('customizations', {}, () => customizations);
}

/**
 * Installs the packaged bundles that validate for a shipped surface. A
 * customization keeps its grants while its spec version is the same;
 * a new spec version waits for approval again.
 */
async function installPackaged(): Promise<void> {
	const { surfaces, bundles } = await loadPackaged();
	const candidates: Installed[] = [];
	for (const bundle of bundles) {
		for (const surface of surfaces) {
			const { installed, problems } = await fromBundle(bundle, surface, PACKAGED);
			if (!installed) {
				if (bundle.builds.some((b) => b.build.surface.hash === surface.hash)) {
					console.warn(`Graft: not installing "${bundle.title}":`, problems.join(' '));
				}
				continue;
			}
			candidates.push(installed);
		}
	}
	await update<Record<string, Installed>>('customizations', {}, (current) => {
		const next: Record<string, Installed> = { ...current };
		const shipped = new Set<string>();
		for (const installed of candidates) {
			shipped.add(installed.id);
			const previous = Object.hasOwn(next, installed.id) ? next[installed.id] : undefined;
			if (previous?.from === USER || isSiteFrom(previous?.from)) {
				continue;
			}
			const keep = previous && previous.specHash === installed.specHash && previous.grant;
			next[installed.id] = keep
				? {
						...installed,
						grant: previous.grant,
						...(previous.triggerGrants ? { triggerGrants: previous.triggerGrants } : {}),
						...(previous.approvedAt ? { approvedAt: previous.approvedAt } : {}),
					}
				: installed;
		}
		// What an update of the extension withdrew, or ships in a form that no longer installs, goes with its grant.
		// User-installed customizations (`from: 'user'`) are never deleted by extension updates.
		for (const [id, installed] of Object.entries(next)) {
			if (installed.from === PACKAGED && !shipped.has(id)) {
				delete next[id];
			}
		}
		return next;
	});
	// Woken every 15 minutes to start the triggers that are due; schedules are at least an hour apart. Created
	// once: creating it again on every start of the service worker would push it back each time, and a busy
	// browser would never let it fire.
	if (surfaces.some((surface) => surface.triggers)) {
		// Apart from readiness: a scheduling failure must not stop the views and the options page from working.
		void scheduleTriggers();
	}
}

/** The alarm that starts due triggers; retried on the next start of the service worker if setting it failed. */
async function scheduleTriggers(): Promise<void> {
	try {
		if (!(await browser.alarms.get(ALARM))) {
			await browser.alarms.create(ALARM, { periodInMinutes: 15 });
		}
	} catch (error) {
		console.error('Graft: triggers cannot be scheduled:', error);
	}
}

let ready: Promise<void> | undefined;
const whenReady = () => (ready ??= installPackaged());

browser.runtime.onInstalled.addListener(() => {
	ready = installPackaged();
});

const appSurfaces = async () => (await loadPackaged()).surfaces.filter((surface) => surface.host === HOST);
const browserSurface = async () => (await loadPackaged()).surfaces.find((surface) => surface.host === CHROME);

async function surfaceFor(url: string): Promise<Surface | undefined> {
	return (await appSurfaces()).find((surface) => appModel(surface).app.origins.some((origin) => originMatches(origin, url)));
}

async function surfaceOf(installed: Installed): Promise<Surface | undefined> {
	return (await loadPackaged()).surfaces.find((surface) => surface.hash === installed.build.surface.hash);
}

async function recordDrift(event: Omit<DriftEvent, 'at'>): Promise<void> {
	await update<DriftEvent[]>('drift', [], (drift) => [...drift, { at: new Date().toISOString(), ...event }].slice(-50));
}

async function recordActivity(entry: Activity): Promise<void> {
	await update<Activity[]>('activity', [], (log) => appendActivity(log, entry));
}

/** The gateway's report of a call, into the activity log when it belongs there. */
function recorder(installed: Installed, surface: Surface, source: ActivitySource, origin?: string) {
	return (record: CallRecord) => {
		if (worthRecording(record)) {
			recordActivity(activityFrom(record, { customization: installed.id, title: installed.title, source, surface, ...(origin ? { origin } : {}) })).catch((error: unknown) => {
				// The call is done and is not repeated; what is lost is its entry (and its Undo), which is said here.
				console.error(`Graft: "${record.capability}" by ${installed.id} could not be added to the activity log:`, error);
			});
		}
	};
}

// Safe mode and previews -------------------------------------------------------------------------

/** How long a preview lasts once the person asks for it. */
const PREVIEW_MINUTES = 10;


/** Safe mode: nothing is served, previewed or run; the options page, approval and undo still work. */
const safeMode = () => read('safeMode', false);

interface Preview {
	/** When it ends, in ms since the epoch. */
	until: number;
	/** The spec version it was asked for: a new version needs asking again. */
	specHash: string;
	/** The verified build hash it was asked for: a swapped build of the same spec needs asking again. */
	buildHash?: string;
}

/** The customizations the person asked to preview, and that are still being previewed. */
async function activePreviews(now: number = Date.now()): Promise<Map<string, Preview>> {
	const previews = await read<Record<string, Preview>>('previews', {});
	const customizations = await stored();
	// One read, kept with its entries: eligibility and the expiry shown come from the same snapshot.
	return new Map(
		Object.entries(previews).filter(([id, p]) => {
			const installed = Object.hasOwn(customizations, id) ? customizations[id] : undefined;
			if (!installed || p.until <= now || installed.specHash !== p.specHash || installed.grant) {
				return false;
			}
			if (
				(p.buildHash !== undefined || isSiteFrom(installed.from) || installed.origin !== undefined) &&
				installed.verification.build !== p.buildHash
			) {
				return false;
			}
			return true;
		}),
	);
}

const titleOf = (m: Mount) => {
	// For site-offered customizations, always use the capped spec title rather than build.mount.title (ADR 0021).
	const base =
		isSiteFrom(m.installed.from) || m.installed.origin !== undefined
			? (cleanOfferText(m.installed.title, MAX_SITE_SPEC_TITLE) ?? m.installed.id)
			: ((m.installed.build.mount.title as string | undefined) ?? m.installed.title);
	return `${base}${m.preview ? ' (preview)' : ''}`;
};

async function pageFor(url: string): Promise<{ surface: Surface; mounts: Mount[] } | undefined> {
	const surface = await surfaceFor(url);
	if (!surface) {
		return undefined;
	}
	if (await safeMode()) {
		return { surface, mounts: [] };
	}
	return { surface, mounts: await mountsFor(Object.values(await stored()), surface, url, new Set((await activePreviews()).keys())) };
}

/** An app page's context for one customization: calls to the page's origin, recorded as the person's. */
function appPage(surface: Surface, url: string, installed: Installed): PageContext {
	return {
		surface,
		url,
		fetch: (input, init) => fetch(input, init),
		onDrift: (capability, details) => void recordDrift({ kind: 'capability', symbol: capability, url, details }),
		onCall: recorder(installed, surface, { kind: 'view' }, new URL(url).origin),
	};
}

/** The browser's tab API for one customization: scoped to its offering origin when site-offered (ADR 0021). */
function tabsFor(installed: Installed) {
	if (isSiteFrom(installed.from) || installed.origin !== undefined) {
		const origin = siteOriginOf(installed) ?? '';
		return originScopedTabs(chromeTabs(), origin, {
			allowedUrls: collectBuildLiteralUrls(installed.build),
			grantedScopes: new Set(installed.grant ?? []),
		});
	}
	return chromeTabs();
}

/** The side panel's context for one customization: the browser's tab functions. */
function panelContext(surface: Surface, installed: Installed): Context {
	const origin = siteOriginOf(installed);
	return {
		surface,
		perform: tabsPerform(tabsFor(installed)),
		role: async () => undefined,
		onCall: recorder(installed, surface, { kind: 'view' }, origin),
	};
}

/** The customizations served in the side panel. */
async function panelMounts(): Promise<{ surface: Surface; mounts: Mount[] } | undefined> {
	const surface = await browserSurface();
	if (!surface) {
		return undefined;
	}
	const mounts: Mount[] = [];
	if (await safeMode()) {
		return { surface, mounts };
	}
	const previews = await activePreviews();
	for (const installed of Object.values(await stored())) {
		const slot = installed.build.mount.slot;
		if (installed.build.surface.hash !== surface.hash || browserModel(surface).pages[slot] !== 'sidepanel.html') {
			continue;
		}
		if ((await unservable(installed, surface)) === undefined) {
			mounts.push({ installed, slot, props: {} });
		} else if (!installed.grant && previews.has(installed.id) && (await unverified(installed, surface)) === undefined) {
			mounts.push({ installed: asPreview(installed, surface), slot, props: {}, preview: true });
		}
	}
	return { surface, mounts };
}

const CONTENT_MESSAGES = new Set(['mounts', 'render', 'act', 'anchor']);

const stateOf = (state: unknown) => (typeof state === 'object' && state !== null && !Array.isArray(state) ? (state as Record<string, unknown>) : {});

async function fromContent(message: ContentMessage, url: string): Promise<unknown> {
	if (!CONTENT_MESSAGES.has(message.type)) {
		throw new Error('Unknown message.');
	}
	const found = await pageFor(url);
	if (!found) {
		return message.type === 'mounts' ? [] : Promise.reject(new Error('This page is not part of an app the extension knows.'));
	}
	const { surface, mounts } = found;
	if (message.type === 'mounts') {
		return mounts.map((m): MountInfo => ({ id: m.installed.id, title: titleOf(m), slot: m.slot, anchor: m.anchor!, ...(m.preview ? { preview: true } : {}) }));
	}
	if (message.type === 'anchor') {
		if (!mounts.some((m) => m.slot === message.slot) || (message.status !== 'moved' && message.status !== 'broken')) {
			throw new Error('No customization is mounted there.');
		}
		await recordDrift({ kind: 'slot', symbol: message.slot, url, details: [message.status, String(message.reason).slice(0, 500)] });
		return null;
	}
	const mount = mounts.find((m) => m.installed.id === message.id);
	if (!mount) {
		throw new Error('That customization is not on this page.');
	}
	const page = appPage(surface, url, mount.installed);
	const state = stateOf(message.state);
	if (message.type === 'render') {
		const rendered = await renderMount(page, mount, state);
		return { view: rendered.view, state: rendered.state };
	}
	if (message.type === 'act' && typeof message.key === 'string') {
		return act(page, mount, message.key, state);
	}
	throw new Error('Unknown message.');
}

async function fromPanel(message: Extract<PageMessage, { type: `panel-${string}` }>, sender: chrome.runtime.MessageSender): Promise<unknown> {
	if (message.type === 'panel-offers') {
		return scanOffers(message.tabId, sender);
	}
	if (message.type === 'panel-offer-add') {
		return addOffer(message);
	}
	const found = await panelMounts();
	if (message.type === 'panel-mounts') {
		return (found?.mounts ?? []).map((m): PanelInfo => {
			const origin = siteOriginOf(m.installed);
			const buildHashValue = m.installed.verification.build;
			return {
				id: m.installed.id,
				title: titleOf(m),
				...(m.preview ? { preview: true } : {}),
				...(origin ? { origin } : {}),
				...(buildHashValue ? { buildHash: buildHashValue } : {}),
			};
		});
	}
	const mount = found?.mounts.find((m) => m.installed.id === message.id);
	if (!found || !mount) {
		throw new Error('That customization is not in the side panel.');
	}
	const context = panelContext(found.surface, mount.installed);
	const state = stateOf(message.state);
	if (message.type === 'panel-render') {
		const rendered = await renderMount(context, mount, state);
		return { view: rendered.view, state: rendered.state };
	}
	if (message.type === 'panel-act' && typeof message.key === 'string') {
		return act(context, mount, message.key, state);
	}
	throw new Error('Unknown message.');
}

// Site-offered customizations (ADR 0021) ---------------------------------------------------------

interface CollectedOffers {
	origin: string;
	href: string;
	links: RawOfferLink[];
}

/**
 * Injected into a tab's top-level frame (ISOLATED world) via
 * `browser.scripting.executeScript`. Keep it completely self-contained with NO
 * inner functions, arrow functions, or outer references: esbuild's `keepNames`
 * injects a module-level helper around nested functions, which does not exist
 * after `func.toString()`.
 */
function collectOfferLinks(): CollectedOffers {
	const out: RawOfferLink[] = [];
	const head = document.head;
	if (head) {
		const nodes = head.querySelectorAll('link[rel]');
		for (let i = 0; i < nodes.length && out.length < 50; i++) {
			const node = nodes[i];
			if (!(node instanceof HTMLLinkElement)) {
				continue;
			}
			const relAttr = node.getAttribute('rel') || '';
			const tokens = relAttr.split(/[\t\n\f\r ]+/);
			let isBundle = false;
			let isSpec = false;
			for (let t = 0; t < tokens.length; t++) {
				const token = tokens[t]!.toLowerCase();
				if (token === 'graft-bundle') {
					isBundle = true;
				} else if (token === 'graft-spec') {
					isSpec = true;
				}
			}
			if (!isBundle && !isSpec) {
				continue;
			}
			const rawHref = node.getAttribute('href');
			const rawIntegrity = node.getAttribute('integrity');
			const rawTitle = node.getAttribute('title');
			const href = rawHref === null ? null : rawHref.slice(0, 4096);
			const integrity = rawIntegrity === null ? null : rawIntegrity.slice(0, 2048);
			const title = rawTitle === null ? null : rawTitle.slice(0, 512);
			if (isBundle && out.length < 50) {
				out.push({ kind: 'bundle', href, integrity, title });
			}
			if (isSpec && out.length < 50) {
				out.push({ kind: 'spec', href, integrity, title });
			}
		}
	}
	return { origin: self.origin, href: location.href, links: out };
}

type TabFetchResult =
	| { ok: true; base64: string }
	| {
			ok: false;
			code: 'offer-cross-origin' | 'offer-too-large' | 'offer-fetch-failed' | 'offer-not-found';
			status?: number;
			redirected?: boolean;
			timedOut?: boolean;
	  };

/**
 * Same-origin fallback fetch inside a tab's ISOLATED world for sites reached
 * only through `activeTab` (no persistent host permission and no CORS header).
 * The background script still checks the byte cap and SRI digest on the
 * returned bytes. Keep completely self-contained with NO inner/arrow functions.
 */
async function fetchOfferInTab(url: string, maxBytes: number, expectedOrigin: string, expectedHref: string): Promise<TabFetchResult> {
	if (self.origin === 'null' || self.origin !== expectedOrigin || location.href !== expectedHref) {
		return { ok: false, code: 'offer-not-found' };
	}
	try {
		if (new URL(url).origin !== expectedOrigin) {
			return { ok: false, code: 'offer-cross-origin' };
		}
	} catch {
		return { ok: false, code: 'offer-fetch-failed' };
	}
	const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(15000) : undefined;
	let response: Response;
	try {
		response = await fetch(url, {
			method: 'GET',
			credentials: 'omit',
			redirect: 'error',
			cache: 'no-store',
			referrerPolicy: 'no-referrer',
			...(signal ? { signal } : {}),
		});
	} catch (error) {
		const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
		return { ok: false, code: 'offer-fetch-failed', ...(timedOut ? { timedOut: true } : {}) };
	}
	if (response.redirected || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
		if (response.body) {
			try {
				await response.body.cancel();
			} catch {
				// Ignore cancel errors.
			}
		}
		return { ok: false, code: 'offer-fetch-failed', redirected: true };
	}
	if (response.url && response.url !== url) {
		if (response.body) {
			try {
				await response.body.cancel();
			} catch {
				// Ignore cancel errors.
			}
		}
		return { ok: false, code: 'offer-fetch-failed', redirected: true };
	}
	if (!response.ok) {
		if (response.body) {
			try {
				await response.body.cancel();
			} catch {
				// Ignore cancel errors.
			}
		}
		return { ok: false, code: 'offer-fetch-failed', status: response.status };
	}
	const declared = response.headers.get('content-length');
	if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
		if (response.body) {
			try {
				await response.body.cancel();
			} catch {
				// Ignore cancel errors.
			}
		}
		return { ok: false, code: 'offer-too-large' };
	}
	let bytes: Uint8Array;
	try {
		if (!response.body) {
			bytes = new Uint8Array(await response.arrayBuffer());
			if (bytes.byteLength > maxBytes) {
				return { ok: false, code: 'offer-too-large' };
			}
		} else {
			const reader = response.body.getReader();
			const chunks: Uint8Array[] = [];
			let total = 0;
			try {
				while (true) {
					const step = await reader.read();
					if (step.done) {
						break;
					}
					if (!step.value) {
						continue;
					}
					total += step.value.byteLength;
					if (total > maxBytes) {
						try {
							await reader.cancel();
						} catch {
							// Ignore cancel errors.
						}
						return { ok: false, code: 'offer-too-large' };
					}
					chunks.push(step.value);
				}
			} finally {
				reader.releaseLock();
			}
			bytes = new Uint8Array(total);
			let offset = 0;
			for (let i = 0; i < chunks.length; i++) {
				const chunk = chunks[i]!;
				bytes.set(chunk, offset);
				offset += chunk.byteLength;
			}
		}
	} catch {
		return { ok: false, code: 'offer-fetch-failed' };
	}
	let binary = '';
	for (let i = 0; i < bytes.byteLength; i++) {
		binary += String.fromCharCode(bytes[i]!);
	}
	return { ok: true, base64: btoa(binary) };
}

function base64ToBytes(base64: unknown, maxBytes: number): Uint8Array {
	const maxBase64 = Math.ceil(maxBytes / 3) * 4 + 4;
	if (typeof base64 !== 'string' || base64.length > maxBase64) {
		throw new OfferError('offer-too-large', `The offered file is larger than the ${Math.round(maxBytes / 1024)} KiB limit.`);
	}
	let binary: string;
	try {
		binary = atob(base64);
	} catch {
		throw new OfferError('offer-fetch-failed', 'Could not decode the fetched offer bytes.');
	}
	if (binary.length > maxBytes) {
		throw new OfferError('offer-too-large', `The offered file is larger than the ${Math.round(maxBytes / 1024)} KiB limit.`);
	}
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

async function hasOriginPermission(origin: string): Promise<boolean> {
	// Fail closed when permissions.contains is unavailable so callers fall back to activeTab-scoped execution.
	if (typeof browser.permissions?.contains !== 'function') {
		return false;
	}
	try {
		// MV3 match patterns forbid port numbers.
		const parsed = new URL(origin);
		return await browser.permissions.contains({ origins: [`${parsed.protocol}//${parsed.hostname}/*`] });
	} catch {
		return false;
	}
}

type ReadOffersOutcome =
	| { status: 'ok'; links: RawOfferLink[]; href: string; documentId?: string }
	| { status: 'no-permission' }
	| { status: 'mismatch' };

async function readOfferLinks(tabId: number, expectedOrigin: string, expectedHref?: string): Promise<ReadOffersOutcome> {
	if (typeof browser.scripting?.executeScript !== 'function') {
		return { status: 'no-permission' };
	}
	try {
		const results = await browser.scripting.executeScript({
			target: { tabId, frameIds: [0] },
			world: 'ISOLATED',
			func: collectOfferLinks,
		});
		const first = results?.[0] as ({ result?: unknown; documentId?: string } | undefined);
		const value = first?.result;
		if (!value || typeof value !== 'object' || Array.isArray(value)) {
			return { status: 'mismatch' };
		}
		const collected = value as Partial<CollectedOffers>;
		if (
			typeof collected.origin !== 'string' ||
			collected.origin === 'null' ||
			collected.origin !== expectedOrigin ||
			typeof collected.href !== 'string' ||
			!Array.isArray(collected.links)
		) {
			return { status: 'mismatch' };
		}
		if (expectedHref !== undefined && collected.href !== expectedHref) {
			return { status: 'mismatch' };
		}
		return {
			status: 'ok',
			links: collected.links as RawOfferLink[],
			href: collected.href,
			...(typeof first?.documentId === 'string' && first.documentId.length > 0 ? { documentId: first.documentId } : {}),
		};
	} catch {
		return { status: 'no-permission' };
	}
}

async function loadOfferBytes(
	tabId: number,
	url: string,
	origin: string,
	pageHref: string,
	maxBytes: number,
	documentId?: string,
): Promise<Uint8Array> {
	if (await hasOriginPermission(origin)) {
		return fetchOfferBytes(url, maxBytes, (input, init) => fetch(input, init));
	}
	if (typeof browser.scripting?.executeScript !== 'function') {
		throw new OfferError('offer-fetch-failed', 'Could not fetch the offered file without permission for this site.');
	}
	let result: TabFetchResult | undefined;
	try {
		const target: chrome.scripting.InjectionTarget = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] };
		const injected = await browser.scripting.executeScript({
			target,
			world: 'ISOLATED',
			func: fetchOfferInTab,
			args: [url, maxBytes, origin, pageHref],
		});
		result = injected?.[0]?.result as TabFetchResult | undefined;
	} catch {
		throw new OfferError('offer-fetch-failed', 'Could not fetch the offered file. Click the Graft toolbar button on that tab and try again.');
	}
	if (!result) {
		throw new OfferError('offer-fetch-failed', 'Could not fetch the offered file.');
	}
	if (!result.ok) {
		if (result.code === 'offer-not-found') {
			throw new OfferError('offer-not-found', 'The page changed before the offer could be fetched. Check the page again.');
		}
		if (result.code === 'offer-too-large') {
			throw new OfferError('offer-too-large', `The offered file is larger than the ${Math.round(maxBytes / 1024)} KiB limit.`);
		}
		if (result.code === 'offer-cross-origin') {
			throw new OfferError('offer-cross-origin', `Offer links must be on the same origin as the page (${origin}).`);
		}
		if (result.redirected) {
			throw new OfferError('offer-fetch-failed', 'The offered file redirected; redirects are refused.');
		}
		// Firefox enforces page CSP `connect-src 'none'` inside isolated worlds: fall back to a credential-less
		// background fetch so sites serving CORS headers on `/graft/*` can still work when isolated fetch is blocked.
		if (!result.status && !result.timedOut) {
			try {
				return await fetchOfferBytes(url, maxBytes, (input, init) => fetch(input, init));
			} catch {
				// Keep the primary fetch failure message below.
			}
		}
		throw new OfferError(
			'offer-fetch-failed',
			result.status ? `Could not fetch the offered file (HTTP ${result.status}).` : 'Could not fetch the offered file (network error, CSP, timeout, or redirect refused).',
		);
	}
	return base64ToBytes(result.base64, maxBytes);
}

const isWebUrl = (url: string | undefined): url is string => typeof url === 'string' && /^https?:\/\//.test(url);

async function resolveOfferTab(requestedTabId: number | undefined, sender: chrome.runtime.MessageSender): Promise<chrome.tabs.Tab | undefined> {
	if (requestedTabId !== undefined) {
		if (typeof requestedTabId !== 'number' || !Number.isInteger(requestedTabId) || requestedTabId < 0) {
			return undefined;
		}
		try {
			return await browser.tabs.get(requestedTabId);
		} catch {
			return undefined;
		}
	}
	if (typeof browser.tabs?.query !== 'function') {
		return undefined;
	}
	const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
	if (active && isWebUrl(active.url)) {
		return active;
	}
	// When sidepanel.html is opened as a standalone tab, look at the most recently used web tab in the same window.
	if (sender.tab && active?.id === sender.tab.id && typeof sender.tab.windowId === 'number') {
		const tabs = await browser.tabs.query({ windowId: sender.tab.windowId });
		const web = tabs
			.filter((t) => typeof t.id === 'number' && isWebUrl(t.url))
			.sort((a, b) => ((b as { lastAccessed?: number }).lastAccessed ?? 0) - ((a as { lastAccessed?: number }).lastAccessed ?? 0));
		return web[0];
	}
	return undefined;
}

async function scanOffers(requestedTabId: number | undefined, sender: chrome.runtime.MessageSender): Promise<PanelOffersReply> {
	if (await safeMode()) {
		return { offers: [], safeMode: true };
	}
	if (!(await browserSurface())) {
		return { offers: [] };
	}
	const tab = await resolveOfferTab(requestedTabId, sender);
	if (!tab || typeof tab.id !== 'number' || !isWebUrl(tab.url)) {
		return { offers: [] };
	}
	const origin = new URL(tab.url).origin;
	if (!isTrustworthyOrigin(origin)) {
		return {
			tabId: tab.id,
			origin,
			offers: [],
			error: { code: 'offer-insecure-origin', message: 'Only https:// pages (or http:// on localhost) can offer customizations.' },
		};
	}
	const readResult = await readOfferLinks(tab.id, origin);
	if (readResult.status === 'no-permission') {
		return { tabId: tab.id, origin, offers: [], needsPermission: true };
	}
	if (readResult.status === 'mismatch') {
		return { tabId: tab.id, origin, offers: [] };
	}
	const normalized = normalizeOfferLinks(readResult.links, readResult.href);
	if (normalized.length === 0) {
		return { tabId: tab.id, origin, offers: [] };
	}
	const customizations = Object.values(await stored()).filter((item) => siteOriginOf(item) === origin);
	const config = await read<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING);
	const offers: SiteOfferInfo[] = normalized.map((offer) => {
		if (offer.error) {
			return offer;
		}
		const match = customizations.find((item) => item.offer?.kind === offer.kind && item.offer.url === offer.url && item.offer.integrity === offer.integrity);
		return match ? { ...offer, installed: { id: match.id, status: match.grant ? 'approved' : 'pending' } } : offer;
	});
	return { tabId: tab.id, origin, offers, hasModel: config.apiKey.trim().length > 0 };
}

async function verifyChromeBuild(build: Build, spec: Spec, surface: Surface): Promise<Verification> {
	const [verification] = await verifyInChrome([{ build, spec, surface }]);
	return verification!;
}

/** Looks up a locally compiled build in the shared cross-origin cache and re-verifies it before reuse. */
async function lookupCachedBuild(spec: Spec, specHash: string, surface: Surface): Promise<{ build: Build; verification: Verification } | undefined> {
	const key = buildCacheKey(specHash, surface.hash ?? '');
	const cache = await read<Record<string, CachedBuild>>('buildCache', {});
	if (!Object.hasOwn(cache, key)) {
		return undefined;
	}
	const evict = async () => {
		await update<Record<string, CachedBuild>>('buildCache', {}, (current) => {
			if (!Object.hasOwn(current, key)) {
				return current;
			}
			const { [key]: _removed, ...rest } = current;
			return rest;
		});
	};
	try {
		const entry = cache[key];
		const build = entry?.build;
		if (!build || build.surface?.hash !== surface.hash || build.spec?.hash !== specHash || build.spec?.id !== spec.manifest.id || build.mount?.slot !== 'side-panel') {
			await evict();
			return undefined;
		}
		if (chromeA2UIFormat.outdated?.(build)) {
			await evict();
			return undefined;
		}
		checkSiteBuildBounds(build);
		const validation = await validateBuild(build, surface, { format: chromeA2UIFormat, spec: { spec, hash: specHash } });
		if (validation.diagnostics.some((d) => d.severity === 'error')) {
			await evict();
			return undefined;
		}
		const verification = await verifyChromeBuild(build, spec, surface);
		if (!verification.passed || (await verificationProblem(verification, build))) {
			await evict();
			return undefined;
		}
		// Refresh LRU recency on hit (skip if safe mode was enabled meanwhile).
		if (!(await safeMode())) {
			await update<Record<string, CachedBuild>>('buildCache', {}, (current) =>
				putBuildCache(current, key, { build, verification, cachedAt: new Date().toISOString() }),
			);
		}
		return { build, verification };
	} catch {
		await evict();
		return undefined;
	}
}

async function installSiteCustomization(input: {
	origin: string;
	source: string;
	spec: Spec;
	specHash: string;
	build: Build;
	verification: Verification;
	buildSource: 'compiled' | 'bundle';
	offer: { kind: OfferKind; url: string; integrity: string };
}): Promise<{ id: string; status: PanelOfferAddReply['status'] }> {
	if (await safeMode()) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const id = siteCustomizationId(input.origin, input.spec.manifest.id);
	const title = cleanOfferText(input.spec.title, MAX_SITE_SPEC_TITLE) ?? input.spec.manifest.id;
	const fresh: Installed = {
		id,
		title,
		source: input.source,
		manifest: input.spec.manifest,
		specHash: input.specHash,
		build: input.build,
		verification: input.verification,
		grant: null,
		from: siteFrom(input.origin),
		origin: input.origin,
		buildSource: input.buildSource,
		offer: input.offer,
	};
	let status: PanelOfferAddReply['status'] = 'pending';
	let replaced = false;
	let refusedReason: OfferError | undefined;
	await update<Record<string, Installed>>('customizations', {}, (latest) => {
		const existing = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (existing && existing.specHash === fresh.specHash && existing.verification.build && existing.verification.build === fresh.verification.build) {
			status = existing.grant ? 'already-approved' : 'already-pending';
			// Same exact build (and checks): keep any existing grant; record `compiled` if freshly compiled locally.
			if (existing.buildSource === 'bundle' && fresh.buildSource === 'compiled') {
				return { ...latest, [id]: { ...existing, buildSource: 'compiled', offer: fresh.offer } };
			}
			return latest;
		}
		if (!existing) {
			const siteCount = Object.values(latest).filter((item) => isSiteFrom(item.from) || item.origin !== undefined).length;
			if (siteCount >= MAX_SITE_INSTALLS) {
				refusedReason = new OfferError(
					'offer-too-large',
					`You already have ${MAX_SITE_INSTALLS} site-offered customizations installed. Remove one on the options page first.`,
				);
				return latest;
			}
		}
		replaced = existing !== undefined;
		status = 'pending';
		return { ...latest, [id]: fresh };
	});
	if (refusedReason) {
		throw refusedReason;
	}
	if (replaced) {
		await update<Record<string, Preview>>('previews', {}, (previews) => {
			const { [id]: _previous, ...rest } = previews;
			return rest;
		});
	}
	return { id, status };
}

const addingOffers = new Set<string>();
let compilingOffer = false;

async function addOffer(message: Extract<PageMessage, { type: 'panel-offer-add' }>): Promise<PanelOfferAddReply> {
	if (await safeMode()) {
		throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
	}
	const surface = await browserSurface();
	if (!surface) {
		throw new OfferError('offer-invalid-spec', 'This extension has no browser surface.');
	}
	const { tabId, kind, url, integrity } = message;
	if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0 || (kind !== 'spec' && kind !== 'bundle') || typeof url !== 'string' || typeof integrity !== 'string') {
		throw new OfferError('offer-not-found', 'Invalid offer request.');
	}
	let tab: chrome.tabs.Tab | undefined;
	try {
		tab = await browser.tabs.get(tabId);
	} catch {
		tab = undefined;
	}
	if (!tab || !isWebUrl(tab.url)) {
		throw new OfferError('offer-not-found', 'That page is no longer open.');
	}
	const origin = new URL(tab.url).origin;
	if (!isTrustworthyOrigin(origin)) {
		throw new OfferError('offer-insecure-origin', 'Only https:// pages (or http:// on localhost) can offer customizations.');
	}
	// Confirm the offer is still declared on this exact document so a stale click cannot fetch an arbitrary URL.
	const readResult = await readOfferLinks(tabId, origin, tab.url);
	if (readResult.status === 'no-permission') {
		throw new OfferError('offer-fetch-failed', 'Click the Graft toolbar button on that tab to allow reading its offers.');
	}
	if (readResult.status === 'mismatch') {
		throw new OfferError('offer-not-found', 'This offer is no longer declared on the page. Check the page again.');
	}
	const matched = normalizeOfferLinks(readResult.links, readResult.href).find((offer) => offer.kind === kind && offer.url === url && offer.integrity === integrity);
	if (!matched) {
		throw new OfferError('offer-not-found', 'This offer is no longer declared on the page. Check the page again.');
	}
	if (matched.error) {
		throw new OfferError(matched.error.code, matched.error.message);
	}

	// Lock by canonical (origin, kind, url) so non-canonical SRI variations cannot launch parallel work.
	const lock = `${origin}\0${kind}\0${matched.url}`;
	if (addingOffers.has(lock)) {
		throw new OfferError('offer-in-progress', 'This offer is already being checked or built.');
	}
	addingOffers.add(lock);
	try {
		const maxBytes = kind === 'bundle' ? MAX_BUNDLE_BYTES : MAX_SPEC_BYTES;
		const bytes = await loadOfferBytes(tabId, matched.url, origin, readResult.href, maxBytes, readResult.documentId);
		await verifyIntegrity(bytes, matched.integrity);
		const text = decodeOfferText(bytes);
		const offer = { kind, url: matched.url, integrity: matched.integrity };

		if (kind === 'bundle') {
			// Site-supplied bundles are re-verified locally and NEVER written to the shared build cache,
			// so one origin cannot supply weak checks or a deceptive build for another origin's spec.
			const verified = await verifySiteBundle(text, surface, (build, spec) => verifyChromeBuild(build, spec, surface));
			const { id, status } = await installSiteCustomization({
				origin,
				source: verified.source,
				spec: verified.spec,
				specHash: verified.specHash,
				build: verified.build,
				verification: verified.verification,
				buildSource: 'bundle',
				offer,
			});
			return { id, title: verified.spec.title, origin, specHash: verified.specHash, buildSource: 'bundle', cached: false, status };
		}

		const { spec, specHash } = await validateSiteSpec(text, surface);
		const cached = await lookupCachedBuild(spec, specHash, surface);
		if (cached) {
			const { id, status } = await installSiteCustomization({
				origin,
				source: text,
				spec,
				specHash,
				build: cached.build,
				verification: cached.verification,
				buildSource: 'compiled',
				offer,
			});
			return { id, title: spec.title, origin, specHash, buildSource: 'compiled', cached: true, status };
		}

		if (compilingOffer) {
			throw new OfferError('offer-in-progress', 'Another site-offered spec is already being built. Wait for it to finish.');
		}
		const config = await read<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING);
		if (!config.apiKey.trim()) {
			throw new OfferError('offer-no-model', 'No AI provider API key is configured. Add one on the options page to build this spec.');
		}
		compilingOffer = true;
		let compiled: Awaited<ReturnType<typeof compileAndVerifyChromeSpec>>;
		try {
			compiled = await compileAndVerifyChromeSpec({
				source: text,
				surface,
				model: createBrowserModel(config),
				untrusted: true,
			});
		} catch (error) {
			throw new OfferError('offer-compile-failed', error instanceof Error ? error.message : String(error));
		} finally {
			compilingOffer = false;
		}
		if (!compiled.ok || !compiled.bundle || !compiled.verification?.passed) {
			throw new OfferError('offer-compile-failed', compiled.problems.join(' ') || 'Could not build a verified customization from this spec.');
		}
		const build = compiled.bundle.builds[0]!.build;
		const verification = compiled.verification;
		if (build.mount?.slot !== 'side-panel' || (await verificationProblem(verification, build))) {
			throw new OfferError('offer-compile-failed', 'The compiled build did not match the side-panel slot or its verification record.');
		}
		checkSiteBuildBounds(build);
		if (await safeMode()) {
			throw new OfferError('offer-safe-mode', SAFE_MODE_REASON);
		}
		const key = buildCacheKey(specHash, surface.hash ?? '');
		await update<Record<string, CachedBuild>>('buildCache', {}, (current) =>
			putBuildCache(current, key, { build, verification, cachedAt: new Date().toISOString() }),
		);
		const { id, status } = await installSiteCustomization({
			origin,
			source: text,
			spec,
			specHash,
			build,
			verification,
			buildSource: 'compiled',
			offer,
		});
		return { id, title: spec.title, origin, specHash, buildSource: 'compiled', cached: false, status };
	} finally {
		addingOffers.delete(lock);
	}
}

// Triggers ---------------------------------------------------------------------------------------

async function triggerStates(): Promise<Record<string, TriggerState>> {
	return read<Record<string, TriggerState>>('triggers', {});
}

async function recordRun(record: RunRecord): Promise<void> {
	await update<RunRecord[]>('runs', [], (runs) => [...runs, record].slice(-RUNS_LIMIT));
}

/** Runs one trigger now: on its schedule, because someone asked, or as a dry run that changes nothing. */
/** Triggers running now, by key: a trigger runs once at a time. */
const running = new Set<string>();

async function runTrigger(installed: Installed, surface: Surface, trigger: string, how: RunRecord['how'], now: number, subject?: unknown): Promise<RunRecord> {
	const key = triggerKey(installed.id, trigger);
	if (running.has(key)) {
		throw new Error('It is running already.');
	}
	running.add(key);
	try {
		return await runTriggerOnce(installed, surface, trigger, how, now, subject);
	} finally {
		running.delete(key);
	}
}

async function runTriggerOnce(installed: Installed, surface: Surface, trigger: string, how: RunRecord['how'], now: number, subject?: unknown): Promise<RunRecord> {
	const states = await triggerStates();
	const before = stateFor(installed, trigger, states);
	// Tabs "unused for more than N days" count to the run's clock.
	const origin = siteOriginOf(installed);
	const tabs = tabsPerform(tabsFor(installed), () => now);
	const { run, state } = await runInstalledTrigger({
		installed,
		surface,
		trigger,
		perform: stoppable(queue.exclusive, (peek) => stopReason(peek, installed, trigger, how), tabs),
		state: before,
		now,
		...(subject !== undefined ? { subject } : {}),
		dryRun: how === 'dry-run',
		onCall: recorder(installed, surface, { kind: 'trigger', trigger }, origin),
	});
	if (how !== 'dry-run') {
		// Against the state stored now: a pause or resume saved while the run went on is kept.
		const key = triggerKey(installed.id, trigger);
		await update<Record<string, TriggerState>>('triggers', {}, (stored) => ({
			...stored,
			[key]: afterRun(Object.hasOwn(stored, key) ? stored[key] : undefined, state, before),
		}));
	}
	const record: RunRecord = { at: new Date(now).toISOString(), customization: installed.id, title: installed.title, trigger, how, run };
	await recordRun(record);
	return record;
}

/** Starts the triggers that are due; what an alarm does. */
async function tick(now: number = Date.now()): Promise<RunRecord[]> {
	await whenReady();
	if ((await read('triggersPaused', false)) || (await safeMode())) {
		return [];
	}
	const { surfaces } = await loadPackaged();
	const list = Object.values(await stored());
	const due = await dueTriggers(list, (installed) => surfaces.find((s) => s.hash === installed.build.surface.hash), await triggerStates(), now);
	const records: RunRecord[] = [];
	for (const { installed, surface, trigger } of due) {
		try {
			records.push(await runTrigger(installed, surface, trigger, 'schedule', now));
		} catch (error) {
			// Running already (started by hand): this tick leaves it alone.
			console.warn(`Graft: "${trigger}" of ${installed.id} not started:`, (error as Error).message);
		}
	}
	return records;
}

const pendingEvents = new Map<string, Array<{ eventName: 'tabs.on_created' | 'tabs.on_updated'; subject: Record<string, unknown>; now: number }>>();
const MAX_PENDING_EVENTS = 20;

/** Runs approved, unpaused event triggers matching a Chrome tab event, queueing events that arrive while a trigger is already running. */
async function fireEvent(eventName: 'tabs.on_created' | 'tabs.on_updated', tab: chrome.tabs.Tab, now: number = Date.now()): Promise<RunRecord[]> {
	await whenReady();
	if ((await read('triggersPaused', false)) || (await safeMode())) {
		return [];
	}
	const { surfaces } = await loadPackaged();
	const list = Object.values(await stored());
	const matching = await eventTriggers(list, (installed) => surfaces.find((s) => s.hash === installed.build.surface.hash), await triggerStates(), eventName, now);
	const subject = tabJson(toTab(tab));
	const records: RunRecord[] = [];
	for (const { installed, surface, trigger } of matching) {
		const origin = siteOriginOf(installed);
		if ((isSiteFrom(installed.from) || installed.origin !== undefined) && (!origin || !sameOrigin(tab.url ?? '', origin))) {
			continue;
		}
		const key = `${installed.id}/${trigger}`;
		if (running.has(key)) {
			const queued = pendingEvents.get(key) ?? [];
			if (queued.length < MAX_PENDING_EVENTS) {
				queued.push({ eventName, subject, now });
				pendingEvents.set(key, queued);
			}
			continue;
		}
		await runEventAndDrain(installed, surface, trigger, eventName, now, subject, records);
	}
	return records;
}

async function runEventAndDrain(
	installed: Installed,
	surface: Surface,
	trigger: string,
	eventName: 'tabs.on_created' | 'tabs.on_updated',
	now: number,
	subject: Record<string, unknown>,
	records: RunRecord[],
): Promise<void> {
	const key = `${installed.id}/${trigger}`;
	let next: { eventName: 'tabs.on_created' | 'tabs.on_updated'; subject: Record<string, unknown>; now: number } | undefined = { eventName, subject, now };
	while (next) {
		try {
			records.push(await runTrigger(installed, surface, trigger, 'event', next.now, next.subject));
		} catch (error) {
			console.warn(`Graft: "${trigger}" of ${installed.id} on ${next.eventName} not started:`, (error as Error).message);
		}
		const queued = pendingEvents.get(key);
		if (!queued || queued.length === 0) {
			pendingEvents.delete(key);
			break;
		}
		if ((await read('triggersPaused', false)) || (await safeMode())) {
			pendingEvents.delete(key);
			break;
		}
		next = queued.shift();
	}
}

browser.alarms?.onAlarm.addListener((alarm) => {
	if (alarm.name === ALARM) {
		void tick();
	}
});

browser.tabs?.onCreated?.addListener((tab) => {
	if (typeof tab.id === 'number') {
		void fireEvent('tabs.on_created', tab);
	}
});

browser.tabs?.onUpdated?.addListener((_tabId, changeInfo, tab) => {
	if (typeof tab.id === 'number' && (changeInfo.status === 'complete' || changeInfo.title !== undefined || changeInfo.url !== undefined || changeInfo.pinned !== undefined)) {
		void fireEvent('tabs.on_updated', tab);
	}
});

// Undo -------------------------------------------------------------------------------------------

const undoing = new Set<string>();

/** Puts back what a logged write did, with the reverse its capability declares, as the person; once, however often it is asked. */
async function undo(id: string): Promise<Activity> {
	if (undoing.has(id)) {
		throw new Error('It is being undone.');
	}
	undoing.add(id);
	try {
		return await undoOnce(id);
	} finally {
		undoing.delete(id);
	}
}

async function undoOnce(id: string): Promise<Activity> {
	const log = await read<Activity[]>('activity', []);
	const entry = log.find((e) => e.id === id);
	const surface = entry ? (await loadPackaged()).surfaces.find((s) => s.hash === entry.surface) : undefined;
	const refused = undoRefusal(entry, surface);
	if (refused) {
		throw new Error(refused);
	}
	const reverse = entry!.undo!;
	const declared = surface!.capabilities[reverse.capability];
	const refusal = compileSchema(declared!.input as object)(reverse.input) ? undefined : new CallError('graft_invalid_input', `Invalid input for "${reverse.capability}".`);
	if (surface!.host === HOST && (!entry!.origin || !appModel(surface!).app.origins.some((origin) => originMatches(origin, `${entry!.origin}/`)))) {
		throw new Error('The app this was done in is not one the extension knows any more.');
	}
	if (surface!.host === CHROME && isSiteFrom(entry!.customization) && !entry!.origin) {
		throw new Error('This site-offered change has no recorded origin and cannot be undone.');
	}
	const perform =
		surface!.host === CHROME
			? tabsPerform(
					entry!.origin || isSiteFrom(entry!.customization)
						? originScopedTabs(chromeTabs(), entry!.origin ?? '', { restrictUrls: false })
						: chromeTabs(),
				)
			: httpPerform(entry!.origin!, (input, init) => fetch(input, init));
	const installed = { id: entry!.customization, title: entry!.title } as Installed;
	// Marked before the reverse runs: if saving its outcome fails afterwards, the entry is not offered again.
	const started = new Date().toISOString();
	// The mark is saved with the input shortened: if the worker stops before the outcome is saved, the entry cannot be
	// undone again and needs no full address. The full input stays in memory for the call, and is saved back only
	// after a refusal that changed nothing.
	await update<Activity[]>('activity', [], (current) => current.map((e) => (e.id === id ? { ...e, undo: { ...reverse, input: shownInput(reverse.input), started } } : e)));
	let error: string | undefined;
	let changed = true;
	try {
		await guarded(reverse.capability, declared, reverse.input, refusal, perform, { onCall: recorder(installed, surface!, { kind: 'undo', of: entry!.id }, entry!.origin) });
	} catch (caught) {
		error = (caught as Error).message;
		// Only a refusal known to change nothing lets it be tried again; anything else may have taken effect.
		changed = !changedNothing(caught);
	}
	// The full reverse input is kept only while the entry can still be undone: after a refusal that changed nothing.
	const kept = error && !changed ? reverse : { ...reverse, input: shownInput(reverse.input) };
	const done: Activity = { ...entry!, undo: { ...kept, ...(error ? { error, ...(changed ? { started } : {}) } : { done: new Date().toISOString() }) } };
	await update<Activity[]>('activity', [], (current) => current.map((e) => (e.id === id ? done : e)));
	if (error) {
		throw new Error(`It could not be undone: ${error}`);
	}
	return done;
}

// The options page -------------------------------------------------------------------------------

async function listed(now: number = Date.now()): Promise<Listed[]> {
	const customizations = await stored();
	const states = await triggerStates();
	const safe = await safeMode();
	const previewing = await activePreviews(now);
	const result: Listed[] = [];
	for (const installed of Object.values(customizations)) {
		const surface = await surfaceOf(installed);
		const unserved = surface ? await unservable(installed, surface) : 'The extension does not know this version of the app.';
		const blocked = safe && installed.grant ? (unserved ?? SAFE_MODE_REASON) : unserved;
		const canPreview = !installed.grant && surface !== undefined && (await unverified(installed, surface)) === undefined;
		const triggers = [];
		for (const id of Object.keys(installed.build.triggers ?? {})) {
			const described = describeTrigger(installed, surface, id);
			const state = stateFor(installed, id, states);
			const unrun = surface ? await unrunnable(installed, surface, id) : blocked;
			// Safe mode stops runs, not dry runs: the options page keeps Dry run when safe mode is all that blocks it.
			const why = unrun ?? (safe ? SAFE_MODE_REASON : undefined);
			const schedule = installed.build.triggers?.[id]?.schedule;
			const next = state.nextRun ?? (schedule && installed.approvedAt ? nextRun(schedule, Date.parse(installed.approvedAt), false) : undefined);
			triggers.push({
				id,
				...described,
				...(why ? { blocked: why } : {}),
				...(!unrun && safe ? { safeMode: true } : {}),
				...(state.paused ? { paused: state.paused.reason } : {}),
				...(state.lastRun ? { lastRun: new Date(state.lastRun).toISOString() } : {}),
				...(next && !why && !state.paused ? { nextRun: new Date(next).toISOString() } : {}),
			});
		}
		const origin = siteOriginOf(installed);
		const hostDescribers = describersFor(installed.manifest.host);
		const describeOneCheck = (check: Installed['build']['checks'][number]): string => {
			try {
				return describeCheck(check, hostDescribers);
			} catch {
				return check.criterion ? `Check for "${check.criterion}" (could not be described).` : 'Check (could not be described).';
			}
		};
		result.push({
			id: installed.id,
			specHash: installed.specHash,
			...(installed.verification.build ? { buildHash: installed.verification.build } : {}),
			title: installed.title,
			from: installed.from,
			...(origin ? { origin } : {}),
			...(installed.buildSource ? { buildSource: installed.buildSource } : {}),
			slot: surface?.slots[installed.build.mount.slot]?.title ?? installed.build.mount.slot,
			permissions: installed.manifest.permissions.map((scope) => ({ scope, title: surface?.scopes[scope]?.title ?? scope })),
			criteria: (validateSpec(installed.source).spec?.criteria ?? []).map((criterion) => ({
				text: criterion.text,
				checks: installed.build.checks.filter((c) => c.criterion === criterion.id).map(describeOneCheck),
			})),
			approved: installed.grant !== null,
			...(blocked ? { blocked } : {}),
			...(canPreview && !safe
				? {
						preview: {
							reads: previewGrant(installed, surface!).map((scope) => surface!.scopes[scope]?.title ?? scope),
							minutes: PREVIEW_MINUTES,
							...(previewing.has(installed.id) ? { until: new Date(previewing.get(installed.id)!.until).toISOString() } : {}),
						},
					}
				: {}),
			triggers,
			...(triggers.length > 0 && surface?.triggers?.identity ? { identity: surface.triggers.identity } : {}),
		});
	}
	return result;
}

async function activity(): Promise<ActivityReply> {
	const { surfaces } = await loadPackaged();
	const log = await read<Activity[]>('activity', []);
	return {
		// What the page needs to show, not the raw inputs: those stay in the service worker, for Undo.
		activity: [...log].reverse().map((full) => {
			const { input: _input, undo, ...entry } = full;
			return {
				...entry,
				...(undo ? { undo: { capability: undo.capability, ...(undo.done ? { done: undo.done } : {}), ...(undo.error ? { error: undo.error } : {}) } } : {}),
				text: describeActivity(full),
				canUndo: undoRefusal(full, surfaces.find((s) => s.hash === full.surface)) === undefined,
			};
		}),
		runs: [...(await read<RunRecord[]>('runs', []))].reverse(),
		paused: await read('triggersPaused', false),
		safeMode: await safeMode(),
	};
}

const DEFAULT_AUTHORING: AuthoringConfig = { provider: 'gemini', model: 'gemini-2.5-pro', apiKey: '' };

/** Validates a user-provided CustomizationBundle against installed surfaces and stores it unapproved (`from: 'user'`). */
async function installUserBundle(raw: unknown): Promise<{ id: string; title: string }> {
	let parsed: unknown = raw;
	if (typeof raw === 'string') {
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new Error('The bundle is not valid JSON.');
		}
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new Error('Not a customization bundle.');
	}
	const bundle = parsed as CustomizationBundle;
	const { surfaces } = await loadPackaged();
	const allProblems: string[] = [];
	for (const surface of surfaces) {
		const { installed, problems } = await fromBundle(bundle, surface, USER);
		if (installed) {
			if (isSiteFrom(installed.id)) {
				throw new Error(`"${installed.id}" uses the reserved site-offered ID prefix.`);
			}
			// Always unapproved on install: human approval happens on the options page.
			const fresh: Installed = { ...installed, grant: null };
			let refusal: string | undefined;
			await update<Record<string, Installed>>('customizations', {}, (latest) => {
				const existing = Object.hasOwn(latest, fresh.id) ? latest[fresh.id] : undefined;
				if (existing?.from === PACKAGED) {
					refusal = `"${fresh.id}" is shipped with the extension and cannot be replaced by a user bundle.`;
					return latest;
				}
				if (existing && isSiteFrom(existing.from)) {
					refusal = `"${fresh.id}" is a site-offered customization and cannot be replaced by a user bundle.`;
					return latest;
				}
				return { ...latest, [fresh.id]: fresh };
			});
			if (refusal) {
				throw new Error(refusal);
			}
			return { id: fresh.id, title: fresh.title };
		}
		allProblems.push(...problems);
	}
	const unique = [...new Set(allProblems)];
	throw new Error(unique.length > 0 ? unique.join(' ') : 'The bundle does not match any surface in this extension.');
}

/** Removes a user-installed customization and its preview/trigger state. */
async function removeUserCustomization(id: string): Promise<void> {
	let refusal: string | undefined;
	await update<Record<string, Installed>>('customizations', {}, (latest) => {
		const installed = Object.hasOwn(latest, id) ? latest[id] : undefined;
		if (!installed) {
			refusal = 'No such customization.';
			return latest;
		}
		if (installed.from !== USER && !isSiteFrom(installed.from)) {
			refusal = 'Customizations shipped with the extension cannot be removed; revoke them instead.';
			return latest;
		}
		const { [id]: _removed, ...rest } = latest;
		return rest;
	});
	if (refusal) {
		throw new Error(refusal);
	}
	await update<Record<string, Preview>>('previews', {}, (previews) => {
		const { [id]: _removed, ...rest } = previews;
		return rest;
	});
	await update<Record<string, TriggerState>>('triggers', {}, (states) =>
		Object.fromEntries(Object.entries(states).filter(([key]) => !key.startsWith(`${id}/`))),
	);
}

type OptionsHandlers = {
	[K in OptionsMessage['type']]: (message: Extract<OptionsMessage, { type: K }>, now: number) => Promise<OptionsReplies[K]>;
};

async function requireInstalled(id: string): Promise<Installed> {
	const customizations = await stored();
	const installed = Object.hasOwn(customizations, id) ? customizations[id] : undefined;
	if (!installed) {
		throw new Error('No such customization.');
	}
	return installed;
}

async function approveOrRevoke(message: Extract<OptionsMessage, { type: 'approve' | 'revoke' }>, now: number): Promise<null> {
	const installed = await requireInstalled(message.id);
	// In the storage queue, on the map as it is then: two approvals at once must not drop each other.
	let staleApproval = false;
	await update<Record<string, Installed>>('customizations', {}, (latest) => {
		const current = Object.hasOwn(latest, message.id) ? latest[message.id] : undefined;
		if (!current) {
			return latest;
		}
		if (message.type === 'revoke') {
			const { approvedAt: _approvedAt, triggerGrants: _triggerGrants, ...rest } = current;
			return { ...latest, [message.id]: { ...rest, grant: null } };
		}
		const isSite = isSiteFrom(current.from) || current.origin !== undefined;
		if (
			(isSite && (typeof message.specHash !== 'string' || typeof message.buildHash !== 'string')) ||
			(typeof message.specHash === 'string' && message.specHash !== current.specHash) ||
			(typeof message.buildHash === 'string' && message.buildHash !== current.verification.build)
		) {
			staleApproval = true;
			return latest;
		}
		// The grants are what the spec asks for, as the person read it on the page: for its views, and for each trigger apart.
		const triggerGrants = Object.fromEntries(Object.entries(current.manifest.triggers ?? {}).map(([id, trigger]) => [id, [...trigger.permissions]]));
		return {
			...latest,
			[message.id]: { ...current, grant: [...current.manifest.permissions], ...(Object.keys(triggerGrants).length > 0 ? { triggerGrants } : {}), approvedAt: new Date(now).toISOString() },
		};
	});
	if (staleApproval) {
		throw new Error('This customization changed while the page was open. Reload and review the updated permissions before approving.');
	}
	if (message.type === 'approve') {
		// Approving ends its preview, once the approval is saved.
		await update<Record<string, Preview>>('previews', {}, (previews) => {
			const { [installed.id]: _previous, ...rest } = previews;
			return rest;
		});
	}
	return null;
}

const optionsHandlers: OptionsHandlers = {
	list: () => listed(),
	surfaces: async () => (await loadPackaged()).surfaces,
	'install-bundle': (message) => installUserBundle(message.bundle),
	remove: async (message) => {
		await removeUserCustomization(String(message.id));
		return null;
	},
	'authoring-config': () => read<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING),
	'save-authoring-config': (message) => {
		const patch = message.config ?? {};
		return update<AuthoringConfig>('authoringConfig', DEFAULT_AUTHORING, (current) => ({
			provider: patch.provider === 'anthropic' || patch.provider === 'openai' || patch.provider === 'gemini' ? patch.provider : current.provider,
			model: typeof patch.model === 'string' && patch.model.trim() ? patch.model.trim() : current.model,
			apiKey: typeof patch.apiKey === 'string' ? patch.apiKey.trim() : current.apiKey,
		}));
	},
	activity: () => activity(),
	undo: async (message) => {
		// The page redraws from the log; the entry itself, with the reverse call's input, stays here.
		await undo(String(message.entry));
		return null;
	},
	'safe-mode': async (message) => {
		await update('safeMode', false, () => message.on === true);
		return null;
	},
	'pause-all': async (message) => {
		await update('triggersPaused', false, () => message.paused === true);
		return null;
	},
	trigger: async (message, now) => {
		const installed = await requireInstalled(message.id);
		const surface = await surfaceOf(installed);
		const trigger = String(message.trigger);
		const triggers = installed.build.triggers;
		if (!surface || !triggers || !Object.hasOwn(triggers, trigger)) {
			throw new Error(`It has no trigger "${trigger}".`);
		}
		const state = stateFor(installed, trigger, await triggerStates());
		// Pause and resume change the state as it is stored when their turn in the queue comes, never a copy read
		// before: a run that saved meanwhile keeps its schedule and the targets it handled.
		if (message.op === 'pause' || message.op === 'resume') {
			const op = message.op;
			await update<Record<string, TriggerState>>('triggers', {}, (states) => pauseOrResume(states, installed, trigger, op, now));
			return null;
		}
		const why = await unrunnable(installed, surface, trigger);
		if (why) {
			throw new Error(why);
		}
		if (message.op === 'run' && (await safeMode())) {
			throw new Error(SAFE_MODE_REASON);
		}
		if (message.op === 'run' && state.paused) {
			throw new Error('It is paused: resume it first, or try a dry run.');
		}
		if (message.op === 'run' || message.op === 'dry-run') {
			return runTrigger(installed, surface, trigger, message.op === 'run' ? 'manual' : 'dry-run', now);
		}
		throw new Error('Unknown message.');
	},
	preview: async (message, now) => {
		const installed = await requireInstalled(message.id);
		if (message.on === true) {
			const surface = await surfaceOf(installed);
			const why = installed.grant ? 'It is approved already.' : (await safeMode()) ? SAFE_MODE_REASON : surface ? await unverified(installed, surface) : 'The extension does not know this version of the app.';
			if (why) {
				throw new Error(why);
			}
		}
		await update<Record<string, Preview>>('previews', {}, (previews) => {
			const { [installed.id]: _previous, ...rest } = previews;
			return message.on === true
				? {
						...rest,
						[installed.id]: {
							until: now + PREVIEW_MINUTES * 60_000,
							specHash: installed.specHash,
							...(installed.verification.build ? { buildHash: installed.verification.build } : {}),
						},
					}
				: rest;
		});
		return null;
	},
	approve: approveOrRevoke,
	revoke: approveOrRevoke,
};

async function fromOptions<M extends OptionsMessage>(message: M, now: number = Date.now()): Promise<OptionsReplies[M['type']]> {
	if (!Object.hasOwn(optionsHandlers, message.type)) {
		throw new Error('Unknown message.');
	}
	const handler = optionsHandlers[message.type] as unknown as (msg: M, now: number) => Promise<OptionsReplies[M['type']]>;
	return handler(message, now);
}

function isExtensionPage(senderUrl: string, page: 'options.html' | 'sidepanel.html'): boolean {
	try {
		const actual = new URL(senderUrl);
		const expected = new URL(browser.runtime.getURL(page));
		return (
			actual.origin === expected.origin &&
			actual.protocol === expected.protocol &&
			actual.host !== '' &&
			actual.host === expected.host &&
			actual.pathname === expected.pathname
		);
	} catch {
		return false;
	}
}

/** Answers a message from the extension's own content scripts and pages; anything else is refused. */
async function handle(message: unknown, sender: chrome.runtime.MessageSender): Promise<Reply<unknown>> {
	try {
		await whenReady();
		if (sender.id !== browser.runtime.id || typeof message !== 'object' || message === null) {
			throw new Error('Refused.');
		}
		const own = browser.runtime.getURL('');
		if (sender.url?.startsWith(own) && !sender.frameId) {
			if (isExtensionPage(sender.url, 'sidepanel.html')) {
				const type = String((message as { type?: unknown }).type);
				if (!type.startsWith('panel-')) {
					throw new Error('Refused.');
				}
				return { ok: true, value: await fromPanel(message as Extract<PageMessage, { type: `panel-${string}` }>, sender) };
			}
			if (isExtensionPage(sender.url, 'options.html')) {
				return { ok: true, value: await fromOptions(message as OptionsMessage) };
			}
			throw new Error('Refused.');
		}
		// A content script in a top-level page; the URL is the browser's, not something the page says.
		if (!sender.tab || sender.frameId !== 0 || !sender.url) {
			throw new Error('Refused.');
		}
		return { ok: true, value: await fromContent(message as ContentMessage, sender.url) };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
			...(error instanceof OfferError ? { code: error.code } : {}),
		};
	}
}

browser.runtime.onMessage.addListener((message, sender, reply) => {
	void handle(message, sender).then(reply);
	return true;
});

// Restrict storage.local to trusted extension contexts where supported (Chrome MV3);
// Firefox does not implement setAccessLevel, so guard with optional chaining.
const localStorageArea = browser.storage.local as typeof chrome.storage.local & {
	setAccessLevel?: (options: { accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }) => Promise<void>;
};
void Promise.resolve(localStorageArea.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })).catch(() => {});

function nudgePanelRescan(tab?: chrome.tabs.Tab): void {
	try {
		void Promise.resolve(
			browser.runtime.sendMessage?.({ type: 'panel-rescan', ...(typeof tab?.id === 'number' ? { tabId: tab.id } : {}) }),
		).catch(() => {});
	} catch {
		// Side panel may not be open yet; it scans on load.
	}
}

// The toolbar button grants `activeTab` and opens the side panel (Chrome) or sidebar (Firefox)
// synchronously inside the user-gesture callback without closing it if already open, then nudges
// the open panel to re-scan the active tab now that `activeTab` is granted (ADR 0021).
if (typeof browser.sidePanel?.open === 'function') {
	void Promise.resolve(browser.sidePanel.setPanelBehavior?.({ openPanelOnActionClick: false })).catch(() => {});
	browser.action?.onClicked?.addListener((tab) => {
		if (typeof tab?.windowId === 'number') {
			void Promise.resolve(browser.sidePanel!.open({ windowId: tab.windowId })).catch(() => {});
		}
		nudgePanelRescan(tab);
	});
} else if (typeof browser.sidebarAction?.open === 'function') {
	browser.action?.onClicked?.addListener((tab) => {
		void Promise.resolve(browser.sidebarAction!.open()).catch(() => {});
		nudgePanelRescan(tab);
	});
} else if (browser.sidePanel?.setPanelBehavior) {
	void Promise.resolve(browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })).catch(() => {});
} else if (browser.sidebarAction?.toggle) {
	browser.action?.onClicked?.addListener(() => {
		void Promise.resolve(browser.sidebarAction?.toggle()).catch(() => {});
	});
}

/**
 * For the end-to-end tests and debugging from the service worker's own
 * console; not reachable from pages. `runTrigger`, `tick` and `fireEvent`
 * take a clock, so a test can run "a week later" without waiting a week.
 */
(globalThis as { graft?: unknown }).graft = {
	handle,
	stored,
	store,
	installPackaged,
	installUserBundle,
	collectOfferLinks,
	fetchOfferInTab,
	tick,
	fireEvent,
	runTrigger: async (id: string, trigger: string, options: { now?: number; dryRun?: boolean } = {}) => {
		const customizations = await stored();
		const installed = Object.hasOwn(customizations, id) ? customizations[id] : undefined;
		const surface = installed ? await surfaceOf(installed) : undefined;
		const why = (await safeMode()) && !options.dryRun ? SAFE_MODE_REASON : installed && surface ? await unrunnable(installed, surface, trigger) : 'No such customization.';
		if (why) {
			throw new Error(why);
		}
		return runTrigger(installed!, surface!, trigger, options.dryRun ? 'dry-run' : 'manual', options.now ?? Date.now());
	},
};
