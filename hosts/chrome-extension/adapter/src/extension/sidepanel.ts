import { isLoopbackOrigin } from '../host/offers.ts';
import type {
	PanelInfo,
	PanelMessage,
	PanelMountsReply,
	PanelOfferAddReply,
	PanelOffersReply,
	PanelSurfaceEnableReply,
	RenderReply,
	Reply,
	SiteOfferInfo,
} from './messages.ts';
import { reconcile } from './reconcile.ts';
import { CustomizationView, el } from './view.ts';

/**
 * The side panel (sidebar in Firefox): the slot the browser surface owns. It
 * draws global browser customizations, approved customizations offered by the
 * active tab's origin, and active previews in the primary section; approved
 * customizations for other origins stay inside a collapsed, lazy "Other sites"
 * disclosure that renders nothing until expanded (ADR 0021 Q2).
 *
 * Below the mounted customizations, it lists `<link rel="graft-spec">` and
 * `<link rel="graft-bundle">` offers declared by the active page (ADR 0021).
 * Nothing is fetched or compiled until the person clicks, and cost confirmation
 * and approval always happen on the options page.
 */

class PanelError extends Error {
	constructor(
		message: string,
		readonly code?: string,
	) {
		super(message);
		this.name = 'PanelError';
	}
}

async function send<T>(message: PanelMessage): Promise<T> {
	const reply = (await browser.runtime.sendMessage(message)) as Reply<T>;
	if (!reply.ok) {
		throw new PanelError(reply.error, reply.code);
	}
	return reply.value;
}

/** Optional `?tab=<id>` when the side panel is opened as a standalone tab. */
function pinnedTabId(): number | undefined {
	const raw = new URLSearchParams(location.search).get('tab');
	if (raw && /^\d+$/.test(raw)) {
		const parsed = Number(raw);
		return Number.isSafeInteger(parsed) ? parsed : undefined;
	}
	return undefined;
}

/** The views drawn, by customization key: kept across refreshes so each keeps its state. */
const views = new Map<string, CustomizationView>();
/** The latest draw started: an older one whose reply arrives late must not overwrite it. */
let drawing = 0;
/** Monotonic dirty markers per customization ID so ABA swaps inside the debounce window still re-render without forcing unchanged views to re-render. */
let dirtySeq = 0;
const pendingDirty = new Map<string, number>();
const markDirty = (id: string): void => {
	pendingDirty.set(id, ++dirtySeq);
};

/** Persistent containers so opening "Other sites" survives 300ms refreshes and focus stays intact. */
const primaryContainer = el('div', 'panel-primary');
primaryContainer.id = 'panel-primary';
const otherDetails = el('details', 'other-sites');
otherDetails.id = 'other-sites';
const otherSummary = el('summary', undefined, 'Other sites (0)');
const otherList = el('div', 'other-sites-list');
otherDetails.append(otherSummary, otherList);

let latestOther: PanelInfo[] = [];
let latestTabId: number | undefined;

const viewKey = (info: PanelInfo) => `${info.id}:${info.buildHash ?? ''}:${info.preview ? 'preview' : 'live'}:${info.incognito ? 'inc' : 'std'}`;

const MAX_MISMATCH_RETRIES = 3;
const mismatchRetries = new Map<string, number>();

function clearMismatchRetries(id: string): void {
	for (const key of [...mismatchRetries.keys()]) {
		const view = views.get(key);
		if (!view || view.id === id) {
			mismatchRetries.delete(key);
		}
	}
}

function acceptReply(key: string, view: CustomizationView, info: PanelInfo, reply: RenderReply, kind: 'render' | 'act'): RenderReply | undefined {
	if (views.get(key) !== view) {
		return undefined;
	}
	if ((reply.buildHash ?? '') !== (info.buildHash ?? '')) {
		const retries = (mismatchRetries.get(key) ?? 0) + 1;
		mismatchRetries.set(key, retries);
		if (retries <= MAX_MISMATCH_RETRIES) {
			markDirty(info.id);
			scheduleRefresh(false, false);
		}
		return kind === 'act' ? reply : undefined;
	}
	mismatchRetries.delete(key);
	return reply;
}

function getOrCreateView(info: PanelInfo, tabId: number | undefined): { view: CustomizationView; created: boolean } {
	const id = viewKey(info);
	let view = views.get(id);
	let created = false;
	if (!view) {
		created = true;
		view = new CustomizationView(
			info.id,
			info.title,
			{
				render: async (state) => {
					const reply = await send<RenderReply>({ type: 'panel-render', id: info.id, ...(tabId !== undefined ? { tabId } : {}), state });
					return acceptReply(id, view!, info, reply, 'render');
				},
				act: async (key, state) => {
					const ua = typeof navigator !== 'undefined' ? (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation : undefined;
					const userActivated = ua ? ua.isActive === true : true;
					const reply = await send<RenderReply>({ type: 'panel-act', id: info.id, key, ...(tabId !== undefined ? { tabId } : {}), state, userActivated });
					return acceptReply(id, view!, info, reply, 'act');
				},
			},
			info.origin ? `From ${info.origin}` : undefined,
		);
		views.set(id, view);
	}
	return { view, created };
}

function renderOtherSites(rerenderExisting = true, dirtyIds?: ReadonlyMap<string, number>): void {
	if (!otherDetails.open) {
		otherList.replaceChildren();
		return;
	}
	const hosts: HTMLElement[] = [];
	for (const info of latestOther) {
		const { view, created } = getOrCreateView(info, latestTabId);
		hosts.push(view.host);
		if (created || rerenderExisting || dirtyIds?.has(info.id)) {
			void view.render();
		}
	}
	reconcile(otherList, hosts);
}

otherDetails.addEventListener('toggle', () => {
	renderOtherSites();
});

interface OfferFeedback {
	tone: 'busy' | 'ok' | 'error';
	text: string;
	code?: string;
	openOptions?: string;
	openUrl?: string;
	installedStatus?: 'pending' | 'approved' | 'update-available' | 'staged';
}

const offerFeedback = new Map<string, OfferFeedback>();
let scanning = 0;

const offerKey = (origin: string, offer: SiteOfferInfo) => `${origin}\0${offer.kind}\0${offer.url}\0${offer.integrity}`;

function offerLabel(offer: SiteOfferInfo): string {
	if (offer.title) {
		return offer.title;
	}
	try {
		return new URL(offer.url).pathname || offer.url;
	} catch {
		return offer.url || 'Unnamed offer';
	}
}

function offerPath(offer: SiteOfferInfo): string {
	try {
		const parsed = new URL(offer.url);
		return `${parsed.pathname}${parsed.search ? '…' : ''}`;
	} catch {
		return offer.url;
	}
}

function optionsButton(label: string, secondary = true, url?: string): HTMLButtonElement {
	const btn = el('button', secondary ? 'secondary' : undefined, label);
	btn.type = 'button';
	btn.addEventListener('click', () => {
		if (url && typeof browser.tabs?.create === 'function') {
			void browser.tabs.create({ url });
			return;
		}
		void browser.runtime.openOptionsPage();
	});
	return btn;
}

function openAuthoring(): void {
	const url = browser.runtime.getURL?.('options.html#author');
	if (url && browser.tabs?.create) {
		void browser.tabs.create({ url });
	} else {
		void browser.runtime.openOptionsPage();
	}
}

function drawPanelActions(): void {
	const root = document.getElementById('panel-actions');
	if (!root) {
		return;
	}
	const newBtn = el('button', 'secondary', 'New customization');
	newBtn.type = 'button';
	newBtn.dataset.graftNewCustomization = '';
	newBtn.addEventListener('click', () => openAuthoring());
	const manageBtn = optionsButton('Manage all', true);
	manageBtn.className = 'tertiary';
	root.replaceChildren(newBtn, manageBtn);
}

function drawOfferCard(tabId: number, origin: string, offer: SiteOfferInfo): HTMLLIElement {
	const card = el('li', 'offer-card');
	card.dataset.kind = offer.kind;
	card.dataset.url = offer.url;
	const head = el('div', 'offer-head');
	head.append(el('span', 'offer-title', offerLabel(offer)));
	if (offer.error) {
		head.append(el('span', 'pill error', 'Refused'));
	} else {
		const pillText = offer.kind === 'surface' ? 'App surface' : offer.kind === 'bundle' ? 'Pre-built bundle' : 'Spec';
		head.append(el('span', 'pill', pillText));
	}
	card.append(head);
	if (offer.url) {
		const showFullUrl = offer.error?.code === 'offer-cross-origin' || offer.error?.code === 'surface-cross-origin';
		card.append(el('p', 'offer-url', showFullUrl ? offer.url : offerPath(offer)));
	}
	if (offer.error) {
		const msg = el('p', 'offer-status error', offer.error.message);
		msg.dataset.code = offer.error.code;
		card.append(msg);
		return card;
	}

	const key = offerKey(origin, offer);
	let feedback = offerFeedback.get(key);
	if (feedback?.tone === 'ok' && feedback.installedStatus !== undefined && feedback.installedStatus !== offer.installed?.status) {
		offerFeedback.delete(key);
		feedback = undefined;
	}
	const row = el('div', 'row');
	if (offer.kind === 'surface') {
		if (offer.surfaceStatus === 'enabled') {
			row.append(el('span', 'pill ok', 'Enabled'), optionsButton('Manage'));
		} else if (offer.surfaceStatus === 'update-available') {
			row.append(el('span', 'pill warn', 'Update available'));
			const btn = el('button', undefined, feedback?.tone === 'busy' ? 'Checking…' : 'Update surface');
			btn.type = 'button';
			btn.disabled = feedback?.tone === 'busy';
			btn.addEventListener('click', () => {
				void enableSurface(tabId, origin, offer);
			});
			row.append(btn);
		} else {
			if (offer.surfaceStatus === 'disabled') {
				row.append(el('span', 'pill warn', 'Disabled'));
			}
			const btn = el('button', undefined, feedback?.tone === 'busy' ? 'Checking…' : 'Enable surface');
			btn.type = 'button';
			btn.disabled = feedback?.tone === 'busy';
			btn.addEventListener('click', () => {
				void enableSurface(tabId, origin, offer);
			});
			row.append(btn);
		}
		if (feedback?.openOptions) {
			row.append(optionsButton(feedback.openOptions, true, feedback.openUrl));
		}
	} else if (offer.installed?.status === 'approved') {
		row.append(el('span', 'pill ok', 'Approved'));
		if (offer.installed.hasStaged) {
			row.append(el('span', 'pill warn', 'Update staged'), optionsButton('Review update', false));
		} else {
			row.append(optionsButton('Manage'));
		}
	} else if (offer.installed?.status === 'pending') {
		row.append(el('span', 'pill warn', 'Waiting for approval'), optionsButton('Review & approve', false));
	} else if (offer.installed?.status === 'staged') {
		row.append(el('span', 'pill warn', 'Update staged'), optionsButton('Review update', false));
	} else if (offer.installed?.status === 'update-available') {
		row.append(el('span', 'pill warn', 'Update available'));
		const updateLabel = offer.kind === 'bundle' ? 'Stage update' : 'Build update';
		const btn = el('button', undefined, feedback?.tone === 'busy' ? (offer.kind === 'bundle' ? 'Verifying…' : 'Preparing…') : updateLabel);
		btn.type = 'button';
		btn.disabled = feedback?.tone === 'busy';
		btn.addEventListener('click', () => {
			void addOffer(tabId, origin, offer);
		});
		row.append(btn);
	} else {
		const actionLabel = offer.kind === 'bundle' ? 'Verify & add' : 'Build & verify';
		const btn = el('button', undefined, feedback?.tone === 'busy' ? (offer.kind === 'bundle' ? 'Verifying…' : 'Preparing…') : actionLabel);
		btn.type = 'button';
		btn.disabled = feedback?.tone === 'busy';
		btn.addEventListener('click', () => {
			void addOffer(tabId, origin, offer);
		});
		row.append(btn);
	}
	if (offer.kind !== 'surface' && feedback?.openOptions && (!offer.installed || offer.installed.status === 'update-available')) {
		row.append(optionsButton(feedback.openOptions, true, feedback.openUrl));
	}
	card.append(row);

	if (feedback) {
		const cls = feedback.tone === 'error' ? 'offer-status error' : feedback.tone === 'ok' ? 'offer-status ok' : 'offer-status muted';
		const status = el('p', cls, feedback.text);
		status.setAttribute('role', feedback.tone === 'error' ? 'alert' : 'status');
		if (feedback.code) {
			status.dataset.code = feedback.code;
		}
		card.append(status);
	}
	return card;
}

async function enableSurface(tabId: number, origin: string, offer: SiteOfferInfo): Promise<void> {
	const key = offerKey(origin, offer);
	if (offerFeedback.get(key)?.tone === 'busy') {
		return;
	}
	offerFeedback.set(key, {
		tone: 'busy',
		text: 'Fetching and validating the site-declared app surface…',
	});
	await drawOffers();
	try {
		const result = await send<PanelSurfaceEnableReply>({
			type: 'panel-surface-enable',
			tabId,
			url: offer.url,
			integrity: offer.integrity,
		});
		if (result.needsHostPermission) {
			offerFeedback.set(key, {
				tone: 'ok',
				text: `Validated app surface "${result.title}". Grant host permission on the options page to enable it.`,
				openOptions: 'Enable in Options',
			});
		} else if (result.status === 'update-staged') {
			offerFeedback.set(key, {
				tone: 'ok',
				text: `Detected updated app surface "${result.title}" (${result.hostVersion}). Review and approve updates on the options page.`,
				openOptions: 'Review in Options',
			});
		} else {
			offerFeedback.set(key, {
				tone: 'ok',
				text: `Enabled app surface "${result.title}" (${result.hostVersion}).`,
				openOptions: 'Manage',
			});
		}
	} catch (error) {
		const code = error instanceof PanelError ? error.code : undefined;
		offerFeedback.set(key, {
			tone: 'error',
			text: error instanceof Error ? error.message : String(error),
			...(code ? { code } : {}),
		});
	}
	await drawOffers();
}

async function addOffer(tabId: number, origin: string, offer: SiteOfferInfo): Promise<void> {
	const key = offerKey(origin, offer);
	if (offerFeedback.get(key)?.tone === 'busy') {
		return;
	}
	offerFeedback.set(key, {
		tone: 'busy',
		text: offer.kind === 'bundle' ? 'Fetching and verifying in the local sandbox…' : 'Fetching spec and checking cache…',
	});
	await drawOffers();
	try {
		if (offer.kind !== 'spec' && offer.kind !== 'bundle') {
			return;
		}
		const result = await send<PanelOfferAddReply>({
			type: 'panel-offer-add',
			tabId,
			kind: offer.kind,
			url: offer.url,
			integrity: offer.integrity,
		});
		if (result.status === 'needs-compile' && result.compileToken) {
			const targetUrl = browser.runtime.getURL(`options.html?compileOffer=${encodeURIComponent(result.compileToken)}`);
			if (typeof browser.tabs?.create === 'function') {
				await browser.tabs.create({ url: targetUrl });
			}
			offerFeedback.set(key, {
				tone: 'ok',
				text: `Opened the options page to review cost and build "${result.title}".`,
				openOptions: 'Open build review',
				openUrl: targetUrl,
			});
		} else {
			const text =
				result.status === 'already-approved'
					? `"${result.title}" is already approved for this site.`
					: result.status === 'already-pending'
						? `"${result.title}" is already waiting for approval.`
						: result.status === 'staged'
							? `Staged update for "${result.title}". Your current approved version keeps running until you review and approve the update on the options page.`
							: result.cached
								? `Added "${result.title}" from the cached verified build. Review and approve it on the options page.`
								: `Verified and added "${result.title}". Review and approve it on the options page.`;
			offerFeedback.set(key, {
				tone: 'ok',
				text,
				installedStatus: result.status === 'already-approved' ? 'approved' : result.status === 'staged' ? 'staged' : 'pending',
				...(result.status !== 'already-approved'
					? { openOptions: result.status === 'staged' ? 'Review update' : 'Review & approve' }
					: {}),
			});
		}
	} catch (error) {
		const code = error instanceof PanelError ? error.code : undefined;
		offerFeedback.set(key, {
			tone: 'error',
			text: error instanceof Error ? error.message : String(error),
			...(code ? { code } : {}),
			...(code === 'offer-no-model' || code === 'offer-compile-failed' ? { openOptions: 'Open settings' } : {}),
		});
	}
	await drawOffers();
}

let lastOffersRenderKey: string | undefined;

function effectiveOfferFeedback(origin: string, offer: SiteOfferInfo): OfferFeedback | undefined {
	const key = offerKey(origin, offer);
	const feedback = offerFeedback.get(key);
	if (feedback?.tone === 'ok' && feedback.installedStatus !== undefined && feedback.installedStatus !== offer.installed?.status) {
		offerFeedback.delete(key);
		return undefined;
	}
	return feedback;
}

/** Scans the active tab's declared `<link>` offers without fetching them or calling a model. */
async function drawOffers(): Promise<void> {
	const root = document.getElementById('offers');
	if (!root) {
		return;
	}
	const mine = ++scanning;
	const tabId = pinnedTabId();
	let reply: PanelOffersReply;
	try {
		reply = await send<PanelOffersReply>({ type: 'panel-offers', ...(tabId !== undefined ? { tabId } : {}) });
	} catch {
		if (mine === scanning) {
			lastOffersRenderKey = undefined;
			root.hidden = true;
			root.replaceChildren();
		}
		return;
	}
	if (mine !== scanning) {
		return;
	}
	if (reply.policyDisabled) {
		const key = 'policyDisabled';
		if (key === lastOffersRenderKey) {
			return;
		}
		lastOffersRenderKey = key;
		root.hidden = false;
		root.replaceChildren(el('p', 'muted', 'Site-offered customizations are disabled by your organization’s policy.'));
		return;
	}
	if (reply.safeMode || !reply.origin || reply.tabId === undefined) {
		const key = 'hidden';
		if (key === lastOffersRenderKey) {
			return;
		}
		lastOffersRenderKey = key;
		root.hidden = true;
		root.replaceChildren();
		return;
	}
	if (reply.needsPermission) {
		const key = JSON.stringify(['needsPermission', reply.origin]);
		if (key === lastOffersRenderKey) {
			return;
		}
		lastOffersRenderKey = key;
		root.hidden = false;
		root.replaceChildren(
			el('p', 'muted', `To check ${reply.origin} for offered customizations, click the Graft toolbar button on that tab.`),
		);
		return;
	}
	if (reply.offers.length === 0) {
		if (reply.error) {
			const key = JSON.stringify(['error', reply.origin, reply.error]);
			if (key === lastOffersRenderKey) {
				return;
			}
			lastOffersRenderKey = key;
			root.hidden = false;
			const heading = el('h2', undefined, `Not available on ${reply.origin}`);
			const list = el('ul', 'offer-list');
			const card = el('li', 'offer-card');
			const head = el('div', 'offer-head');
			head.append(el('span', 'offer-title', reply.origin), el('span', 'pill error', 'Refused'));
			const msg = el('p', 'offer-status error', reply.error.message);
			msg.setAttribute('role', 'alert');
			msg.dataset.code = reply.error.code === 'offer-insecure-origin' ? 'surface-insecure-origin' : reply.error.code;
			card.append(head, msg);
			list.append(card);
			root.replaceChildren(heading, list);
			return;
		}
		const key = 'empty';
		if (key === lastOffersRenderKey) {
			return;
		}
		lastOffersRenderKey = key;
		root.hidden = true;
		root.replaceChildren();
		return;
	}
	const renderKey = JSON.stringify({
		tabId: reply.tabId,
		origin: reply.origin,
		offers: reply.offers,
		feedback: reply.offers.map((offer) => effectiveOfferFeedback(reply.origin!, offer) ?? null),
	});
	if (renderKey === lastOffersRenderKey) {
		return;
	}
	lastOffersRenderKey = renderKey;
	root.hidden = false;
	const heading = el('h2', undefined, `Offered by ${reply.origin}`);
	const note = el('p', 'muted', 'Nothing runs until you review and approve it. Each one is limited to this site.');
	const nodes: HTMLElement[] = [heading, note];
	if (isLoopbackOrigin(reply.origin)) {
		const warn = el(
			'p',
			'offer-warning',
			'Localhost / loopback origin: another local server later using this port shares this origin. Approvals for loopback sites clear on browser restart unless you opt in on the options page.',
		);
		warn.setAttribute('role', 'note');
		nodes.push(warn);
	}
	const list = el('ul', 'offer-list');
	for (const offer of reply.offers) {
		list.append(drawOfferCard(reply.tabId, reply.origin, offer));
	}
	const refreshBtn = el('button', 'tertiary', 'Check again');
	refreshBtn.type = 'button';
	refreshBtn.addEventListener('click', () => void drawOffers());
	const footer = el('div', 'row');
	footer.append(refreshBtn);
	nodes.push(list, footer);
	root.replaceChildren(...nodes);
}

/**
 * Draws the side panel's customizations partitioned by active tab origin:
 * global browser mounts, active-origin site offers, and active Previews appear
 * in the primary list; other-origin approved site offers stay inside a collapsed
 * lazy `<details id="other-sites">` that makes zero `panel-render` calls while closed.
 */
let pendingDrawRerender = false;
async function draw(rerenderExisting = true): Promise<void> {
	const root = document.getElementById('panel')!;
	if (rerenderExisting) {
		pendingDrawRerender = true;
	}
	const mine = ++drawing;
	const dirtySnapshot = new Map(pendingDirty);
	const tabId = pinnedTabId();
	let reply: PanelMountsReply;
	try {
		reply = await send<PanelMountsReply>({ type: 'panel-mounts', ...(tabId !== undefined ? { tabId } : {}) });
	} catch (error) {
		if (mine === drawing) {
			pendingDrawRerender = true;
			root.replaceChildren(el('p', 'error', `Could not load the customizations: ${(error as Error).message}`));
		}
		return;
	}
	if (mine !== drawing) {
		return;
	}
	const shouldRerender = pendingDrawRerender;
	pendingDrawRerender = false;
	for (const [id, seq] of dirtySnapshot) {
		if (pendingDirty.get(id) === seq) {
			pendingDirty.delete(id);
		}
	}
	latestTabId = tabId;
	const infos = reply.mounts;
	const activeOrigin = reply.activeOrigin;
	const primary = infos.filter((info) => !info.origin || info.preview === true || (activeOrigin !== undefined && info.origin === activeOrigin));
	const other = infos.filter((info) => Boolean(info.origin) && !info.preview && (activeOrigin === undefined || info.origin !== activeOrigin));
	latestOther = other;

	const keepKeys = new Set(primary.map(viewKey));
	if (otherDetails.open) {
		for (const info of other) {
			keepKeys.add(viewKey(info));
		}
	}
	for (const key of [...views.keys()].filter((k) => !keepKeys.has(k))) {
		views.delete(key);
		mismatchRetries.delete(key);
	}

	if (primary.length === 0 && other.length === 0) {
		otherDetails.open = false;
		otherList.replaceChildren();
		const empty = el('p', undefined, 'Nothing here yet. Customizations for the side panel show up here once you approve them. ');
		const link = el('button', undefined, 'Open the customizations');
		link.type = 'button';
		link.addEventListener('click', () => void browser.runtime.openOptionsPage());
		empty.append(link);
		root.replaceChildren(empty);
		return;
	}

	if (primary.length === 0) {
		const note = el('p', 'muted', activeOrigin ? 'No customizations for this site.' : 'No customizations for this tab.');
		primaryContainer.replaceChildren(note);
	} else {
		const primaryHosts: HTMLElement[] = [];
		for (const info of primary) {
			const { view, created } = getOrCreateView(info, tabId);
			primaryHosts.push(view.host);
			if (created || shouldRerender || dirtySnapshot.has(info.id)) {
				void view.render();
			}
		}
		// In place: a view that stays is never detached, so a focused button in it keeps its focus.
		reconcile(primaryContainer, primaryHosts);
	}

	const sections: HTMLElement[] = [primaryContainer];
	if (other.length > 0) {
		otherSummary.textContent = `Other sites (${other.length})`;
		if (otherDetails.open) {
			renderOtherSites(shouldRerender, dirtySnapshot);
		} else {
			otherList.replaceChildren();
		}
		sections.push(otherDetails);
	} else {
		otherDetails.open = false;
		otherList.replaceChildren();
	}
	reconcile(root, sections);
}

let timer: ReturnType<typeof setTimeout> | undefined;
let pendingOffers = false;
let pendingRerender = false;
let unloading = false;
function scheduleRefresh(includeOffers: boolean, rerenderExisting = true): void {
	if (unloading) {
		return;
	}
	if (includeOffers) {
		pendingOffers = true;
	}
	if (rerenderExisting) {
		pendingRerender = true;
	}
	clearTimeout(timer);
	timer = setTimeout(() => {
		const shouldDrawOffers = pendingOffers;
		const shouldRerender = pendingRerender;
		pendingOffers = false;
		pendingRerender = false;
		if (unloading) {
			return;
		}
		void draw(shouldRerender);
		if (shouldDrawOffers) {
			void drawOffers();
		}
	}, 300);
}
function refresh(): void {
	scheduleRefresh(true, true);
}
window.addEventListener('pagehide', () => {
	unloading = true;
	clearTimeout(timer);
});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function customizationChanged(prev: unknown, next: unknown): boolean {
	if (prev === next) {
		return false;
	}
	if (!isRecord(prev) || !isRecord(next)) {
		return true;
	}
	const sig = (entry: Record<string, unknown>): string => {
		const verification = isRecord(entry.verification) ? entry.verification : undefined;
		const build = isRecord(entry.build) ? entry.build : undefined;
		const staged = isRecord(entry.staged) ? entry.staged : undefined;
		const stagedVerification = staged && isRecord(staged.verification) ? staged.verification : undefined;
		const previous = isRecord(entry.previous) ? entry.previous : undefined;
		const previousVerification = previous && isRecord(previous.verification) ? previous.verification : undefined;
		return JSON.stringify([
			entry.title,
			entry.specHash,
			verification?.build,
			verification?.passed,
			entry.buildHash,
			build?.hash,
			entry.buildSource,
			entry.grant,
			entry.grantScope,
			entry.triggerGrants,
			entry.approvedAt,
			entry.paused,
			entry.enabled,
			entry.origin,
			staged?.specHash,
			stagedVerification?.build,
			previous?.specHash,
			previousVerification?.build,
		]);
	};
	try {
		return sig(prev) !== sig(next);
	} catch {
		return true;
	}
}

function recordEntryChanged(prev: unknown, next: unknown): boolean {
	if (prev === next) {
		return false;
	}
	try {
		return JSON.stringify(prev) !== JSON.stringify(next);
	} catch {
		return true;
	}
}

/** Marks IDs added, removed, or modified in a storage record change; returns false when a non-record forces a full rerender. */
function collectDirtyIds(change: { oldValue?: unknown; newValue?: unknown }, changed: (a: unknown, b: unknown) => boolean): boolean {
	const { oldValue, newValue } = change;
	if ((oldValue !== undefined && !isRecord(oldValue)) || (newValue !== undefined && !isRecord(newValue))) {
		return false;
	}
	const prev = oldValue ?? {};
	const next = newValue ?? {};
	for (const id of new Set([...Object.keys(prev), ...Object.keys(next)])) {
		if (!Object.hasOwn(prev, id) || !Object.hasOwn(next, id) || changed(prev[id], next[id])) {
			markDirty(id);
			clearMismatchRetries(id);
		}
	}
	return true;
}

// What is shown changes with approvals, session grants, incognito installs, previews, policy, safe mode, tabs, bookmarks, and tab groups.
browser.storage.onChanged.addListener((changes, area) => {
	const relevant =
		(area === 'local' && ['customizations', 'previews', 'safeMode', 'siteSurfaces'].some((key) => key in changes)) ||
		(area === 'session' && ['sessionGrants', 'incognitoCustomizations', 'incognitoPreviews', 'incognitoSiteSurfaces'].some((key) => key in changes)) ||
		area === 'managed';
	if (!relevant) {
		return;
	}
	let rerenderAll = false;
	if (area === 'local') {
		if ('customizations' in changes && !collectDirtyIds(changes.customizations!, customizationChanged)) {
			rerenderAll = true;
		}
		if ('previews' in changes && !collectDirtyIds(changes.previews!, recordEntryChanged)) {
			rerenderAll = true;
		}
	} else if (area === 'session') {
		if ('incognitoCustomizations' in changes && !collectDirtyIds(changes.incognitoCustomizations!, customizationChanged)) {
			rerenderAll = true;
		}
		for (const key of ['incognitoPreviews', 'sessionGrants'] as const) {
			if (key in changes && !collectDirtyIds(changes[key]!, recordEntryChanged)) {
				rerenderAll = true;
			}
		}
	}
	if (rerenderAll) {
		mismatchRetries.clear();
	}
	scheduleRefresh(true, rerenderAll);
});
browser.runtime.onMessage?.addListener((message: unknown) => {
	if (!unloading && typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'panel-rescan') {
		void draw(true);
		void drawOffers();
	}
});
browser.tabs.onCreated.addListener(refresh);
browser.tabs.onRemoved.addListener(refresh);
browser.tabs.onUpdated.addListener((_id, change) => {
	if (change.title !== undefined || change.url !== undefined || change.pinned !== undefined || change.status === 'complete') {
		refresh();
	}
});
browser.tabs.onActivated.addListener(() => {
	scheduleRefresh(pinnedTabId() === undefined, true);
});
browser.windows?.onFocusChanged?.addListener(() => {
	scheduleRefresh(pinnedTabId() === undefined, true);
});
browser.bookmarks?.onCreated?.addListener(refresh);
browser.bookmarks?.onRemoved?.addListener(refresh);
browser.bookmarks?.onChanged?.addListener(refresh);
browser.tabGroups?.onCreated?.addListener(refresh);
browser.tabGroups?.onRemoved?.addListener(refresh);
browser.tabGroups?.onUpdated?.addListener(refresh);

drawPanelActions();
void draw();
void drawOffers();
