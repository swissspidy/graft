import type { PanelInfo, PanelMessage, PanelOfferAddReply, PanelOffersReply, RenderReply, Reply, SiteOfferInfo } from './messages.ts';
import { reconcile } from './reconcile.ts';
import { CustomizationView, el } from './view.ts';

/**
 * The side panel (sidebar in Firefox): the slot the browser surface owns. It
 * draws every approved customization for it, as the content script does in an
 * app's page, and draws them again when tabs change, since what they show is
 * the person's tabs.
 *
 * Below the mounted customizations, it lists `<link rel="graft-spec">` and
 * `<link rel="graft-bundle">` offers declared by the active page (ADR 0021).
 * Nothing is fetched or compiled until the person clicks, and approval always
 * happens on the options page.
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

/** The views drawn, by customization id: kept across refreshes so each keeps its state. */
const views = new Map<string, CustomizationView>();
/** The latest draw started: an older one whose reply arrives late must not overwrite it. */
let drawing = 0;

interface OfferFeedback {
	tone: 'busy' | 'ok' | 'error';
	text: string;
	code?: string;
	openOptions?: string;
	installedStatus?: 'pending' | 'approved';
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

function optionsButton(label: string, secondary = true): HTMLButtonElement {
	const btn = el('button', secondary ? 'secondary' : undefined, label);
	btn.type = 'button';
	btn.addEventListener('click', () => void browser.runtime.openOptionsPage());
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
		head.append(el('span', 'pill', offer.kind === 'bundle' ? 'Pre-built bundle' : 'Spec'));
	}
	card.append(head);
	if (offer.url) {
		card.append(el('p', 'offer-url', offer.error?.code === 'offer-cross-origin' ? offer.url : offerPath(offer)));
	}
	if (offer.error) {
		card.dataset.code = offer.error.code;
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
	if (offer.installed?.status === 'approved') {
		row.append(el('span', 'pill ok', 'Approved'), optionsButton('Manage'));
	} else if (offer.installed?.status === 'pending') {
		row.append(el('span', 'pill warn', 'Waiting for approval'), optionsButton('Review & approve', false));
	} else {
		const actionLabel = offer.kind === 'bundle' ? 'Verify & add' : 'Build & verify';
		const btn = el('button', undefined, feedback?.tone === 'busy' ? (offer.kind === 'bundle' ? 'Verifying…' : 'Building…') : actionLabel);
		btn.type = 'button';
		btn.disabled = feedback?.tone === 'busy';
		btn.addEventListener('click', () => {
			void addOffer(tabId, origin, offer);
		});
		row.append(btn);
	}
	if (feedback?.openOptions && !offer.installed) {
		row.append(optionsButton(feedback.openOptions));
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

async function addOffer(tabId: number, origin: string, offer: SiteOfferInfo): Promise<void> {
	const key = offerKey(origin, offer);
	if (offerFeedback.get(key)?.tone === 'busy') {
		return;
	}
	offerFeedback.set(key, {
		tone: 'busy',
		text: offer.kind === 'bundle' ? 'Fetching and verifying in the local sandbox…' : 'Fetching spec and checking cache or building…',
	});
	await drawOffers();
	try {
		const result = await send<PanelOfferAddReply>({
			type: 'panel-offer-add',
			tabId,
			kind: offer.kind,
			url: offer.url,
			integrity: offer.integrity,
		});
		const text =
			result.status === 'already-approved'
				? `"${result.title}" is already approved for this site.`
				: result.status === 'already-pending'
					? `"${result.title}" is already waiting for approval.`
					: result.cached
						? `Added "${result.title}" from the cached verified build. Review and approve it on the options page.`
						: `Verified and added "${result.title}". Review and approve it on the options page.`;
		offerFeedback.set(key, {
			tone: 'ok',
			text,
			installedStatus: result.status === 'already-approved' ? 'approved' : 'pending',
			...(result.status !== 'already-approved' ? { openOptions: 'Review & approve' } : {}),
		});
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
			root.hidden = true;
			root.replaceChildren();
		}
		return;
	}
	if (mine !== scanning) {
		return;
	}
	if (reply.safeMode || !reply.origin || reply.tabId === undefined) {
		root.hidden = true;
		root.replaceChildren();
		return;
	}
	if (reply.needsPermission) {
		root.hidden = false;
		root.replaceChildren(
			el('p', 'muted', `To check ${reply.origin} for offered customizations, click the Graft toolbar button on that tab.`),
		);
		return;
	}
	if (reply.offers.length === 0) {
		root.hidden = true;
		root.replaceChildren();
		return;
	}
	root.hidden = false;
	const heading = el('h2', undefined, `Offered by ${reply.origin}`);
	const note = el('p', 'muted', 'Nothing runs until you review and approve it. Each one is limited to this site.');
	const list = el('ul', 'offer-list');
	for (const offer of reply.offers) {
		list.append(drawOfferCard(reply.tabId, reply.origin, offer));
	}
	const refreshBtn = el('button', 'tertiary', 'Check again');
	refreshBtn.type = 'button';
	refreshBtn.addEventListener('click', () => void drawOffers());
	const footer = el('div', 'row');
	footer.append(refreshBtn);
	root.replaceChildren(heading, note, list, footer);
}

/**
 * Draws the side panel's customizations as the background script lists them
 * now: one approved, revoked, previewed or stopped by safe mode since the
 * last time appears or goes, and the others draw again.
 */
async function draw(): Promise<void> {
	const root = document.getElementById('panel')!;
	const mine = ++drawing;
	let infos: PanelInfo[];
	try {
		infos = await send<PanelInfo[]>({ type: 'panel-mounts' });
	} catch (error) {
		if (mine === drawing) {
			root.replaceChildren(el('p', 'error', `Could not load the customizations: ${(error as Error).message}`));
		}
		return;
	}
	if (mine !== drawing) {
		return;
	}
	const viewKey = (info: PanelInfo) => `${info.id}:${info.buildHash ?? ''}:${info.preview ? 'preview' : 'live'}`;
	const ids = new Set(infos.map(viewKey));
	for (const id of [...views.keys()].filter((id) => !ids.has(id))) {
		views.delete(id);
	}
	if (infos.length === 0) {
		const empty = el('p', undefined, 'Nothing here yet. Customizations for the side panel show up here once you approve them. ');
		const link = el('button', undefined, 'Open the customizations');
		link.type = 'button';
		link.addEventListener('click', () => void browser.runtime.openOptionsPage());
		empty.append(link);
		root.replaceChildren(empty);
		return;
	}
	const hosts: HTMLElement[] = [];
	for (const info of infos) {
		const id = viewKey(info);
		let view = views.get(id);
		if (!view) {
			view = new CustomizationView(
				info.id,
				info.title,
				{
					render: (state) => send<RenderReply>({ type: 'panel-render', id: info.id, state }),
					act: (key, state) => send<RenderReply>({ type: 'panel-act', id: info.id, key, state }),
				},
				info.origin ? `From ${info.origin}` : undefined,
			);
			views.set(id, view);
		}
		hosts.push(view.host);
		void view.render();
	}
	// In place: a view that stays is never detached, so a focused button in it keeps its focus.
	reconcile(root, hosts);
}

let timer: ReturnType<typeof setTimeout> | undefined;
function refresh(): void {
	clearTimeout(timer);
	timer = setTimeout(() => {
		void draw();
		void drawOffers();
	}, 300);
}

// What is shown changes with approvals, previews and safe mode, as well as with tabs, bookmarks and tab groups.
browser.storage.onChanged.addListener((changes, area) => {
	if (area === 'local' && ['customizations', 'previews', 'safeMode'].some((key) => key in changes)) {
		refresh();
	}
});
browser.runtime.onMessage?.addListener((message: unknown) => {
	if (typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'panel-rescan') {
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
browser.tabs.onActivated.addListener(refresh);
browser.bookmarks?.onCreated?.addListener(refresh);
browser.bookmarks?.onRemoved?.addListener(refresh);
browser.bookmarks?.onChanged?.addListener(refresh);
browser.tabGroups?.onCreated?.addListener(refresh);
browser.tabGroups?.onRemoved?.addListener(refresh);
browser.tabGroups?.onUpdated?.addListener(refresh);

drawPanelActions();
void draw();
void drawOffers();
