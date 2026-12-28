import { resolveAnchor } from '../host/anchor.ts';
import type { ContentMessage, MountInfo, RenderReply, Reply } from './messages.ts';
import { CustomizationView } from './view.ts';

/**
 * The content script: runs in the app's pages, in the extension's isolated world.
 * It finds each customization's anchor, inserts an element of its own
 * there with a shadow root (so the app's styles and the customization's
 * do not mix) and draws the view the background script renders (./view.ts).
 *
 * It holds no data and no capabilities. It guards against duplicate injection
 * (static + dynamic content scripts or active-tab nudges), keeps running when
 * an SPA lands on a route with no mounts yet, and tears down and remounts
 * views cleanly across client-side `pushState`/`replaceState`/`popstate` route
 * transitions without touching the page's MAIN world.
 */

const ANCHOR_TIMEOUT = 5_000;

interface GraftContentGlobal {
	__graftContentActive?: boolean;
	__graftContentRefresh?: (resetViews?: boolean) => void;
}

const g = globalThis as unknown as GraftContentGlobal;

if (g.__graftContentActive) {
	g.__graftContentRefresh?.(false);
} else {
	g.__graftContentActive = true;

	const send = async <T>(message: ContentMessage): Promise<T> => {
		const reply = (await browser.runtime.sendMessage(message)) as Reply<T> | undefined;
		if (!reply) {
			throw new Error('The extension did not answer.');
		}
		if (!reply.ok) {
			throw new Error(reply.error);
		}
		return reply.value;
	};

	const mounted = new Map<string, { info: MountInfo; view: CustomizationView }>();
	let infos: MountInfo[] = [];
	const waitingSince = new Map<string, number>();
	const reported = new Set<string>();
	let lastHref = location.href;
	let syncGeneration = 0;
	let retryTimer: ReturnType<typeof setInterval> | undefined;

	const infoSignature = (info: MountInfo): string =>
		JSON.stringify([info.id, info.title, info.slot, info.buildHash ?? '', info.preview === true, info.anchor]);

	const anchorReportKey = (info: MountInfo): string => JSON.stringify([info.slot, info.anchor]);

	const mountedView = (info: MountInfo): CustomizationView =>
		new CustomizationView(info.id, info.title, {
			render: (state) => send<RenderReply>({ type: 'render', id: info.id, state }),
			act: (key, state) => {
				const ua = typeof navigator !== 'undefined' ? (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation : undefined;
				const userActivated = ua ? ua.isActive === true : true;
				return send<RenderReply>({ type: 'act', id: info.id, key, state, userActivated });
			},
		});

	const clearAllMounted = (): void => {
		infos = [];
		for (const entry of mounted.values()) {
			entry.view.host.remove();
		}
		mounted.clear();
		waitingSince.clear();
		reported.clear();
		if (retryTimer !== undefined) {
			clearInterval(retryTimer);
			retryTimer = undefined;
		}
	};

	const place = (info: MountInfo): void => {
		const existing = mounted.get(info.id);
		if (existing?.view.host.isConnected) {
			return;
		}
		const resolved = resolveAnchor(info.anchor, document);
		const reportKey = anchorReportKey(info);
		const report = (status: 'moved' | 'broken') => {
			if (!reported.has(reportKey)) {
				reported.add(reportKey);
				void send({ type: 'anchor', slot: info.slot, status, reason: resolved.reason ?? 'not found' }).catch(() => {});
			}
		};
		if (!resolved.element) {
			const since = waitingSince.get(info.id) ?? Date.now();
			waitingSince.set(info.id, since);
			if (Date.now() - since > ANCHOR_TIMEOUT) {
				report('broken');
			}
			return;
		}
		waitingSince.delete(info.id);
		if (resolved.status === 'moved') {
			// Found again by a later selector or by its landmark alone: shown, and reported as drift.
			report('moved');
		}
		const view = existing?.view ?? mountedView(info);
		mounted.set(info.id, { info, view });
		const target = resolved.element;
		switch (info.anchor.insert) {
			case 'prepend':
				target.prepend(view.host);
				break;
			case 'before':
				target.before(view.host);
				break;
			case 'after':
				target.after(view.host);
				break;
			default:
				target.append(view.host);
		}
		if (!existing) {
			void view.render();
		}
	};

	const placeAll = (): void => {
		for (const info of infos) {
			place(info);
		}
	};

	const ensureRetryTimer = (): void => {
		if (retryTimer !== undefined) {
			clearInterval(retryTimer);
			retryTimer = undefined;
		}
		if (infos.length === 0) {
			return;
		}
		retryTimer = setInterval(() => {
			if (location.href !== lastHref) {
				onRouteChange();
				return;
			}
			placeAll();
			if (infos.every((info) => mounted.get(info.id)?.view.host.isConnected || reported.has(anchorReportKey(info)))) {
				if (retryTimer !== undefined) {
					clearInterval(retryTimer);
					retryTimer = undefined;
				}
			}
		}, 1_000);
	};

	const syncMounts = async (resetViews: boolean): Promise<void> => {
		const gen = ++syncGeneration;
		if (resetViews) {
			clearAllMounted();
		}
		let nextInfos: MountInfo[];
		try {
			nextInfos = await send<MountInfo[]>({ type: 'mounts' });
		} catch {
			return;
		}
		if (gen !== syncGeneration) {
			return;
		}
		const prevById = new Map(infos.map((info) => [info.id, info]));
		const nextById = new Map(nextInfos.map((info) => [info.id, info]));
		const activeReportKeys = new Set(nextInfos.map(anchorReportKey));
		for (const key of [...reported]) {
			if (!activeReportKeys.has(key)) {
				reported.delete(key);
			}
		}
		for (const [id, entry] of [...mounted.entries()]) {
			const next = nextById.get(id);
			if (!next || infoSignature(entry.info) !== infoSignature(next)) {
				entry.view.host.remove();
				mounted.delete(id);
				waitingSince.delete(id);
			}
		}
		for (const id of [...waitingSince.keys()]) {
			const prev = prevById.get(id);
			const next = nextById.get(id);
			if (!next || !prev || anchorReportKey(prev) !== anchorReportKey(next)) {
				waitingSince.delete(id);
			}
		}
		infos = nextInfos;
		placeAll();
		ensureRetryTimer();
	};

	const onRouteChange = (): void => {
		const href = location.href;
		if (href === lastHref) {
			return;
		}
		lastHref = href;
		void syncMounts(true);
	};

	g.__graftContentRefresh = (resetViews = false) => {
		lastHref = location.href;
		void syncMounts(resetViews);
	};

	// Always attach lightweight SPA route listeners even if initial `infos.length === 0`,
	// because an SPA may start on `/` and navigate via `pushState` to a slotted page.
	window.addEventListener('popstate', onRouteChange);
	window.addEventListener('hashchange', onRouteChange);
	const navApi = (window as unknown as { navigation?: EventTarget }).navigation;
	navApi?.addEventListener?.('currententrychange', onRouteChange);

	browser.runtime?.onMessage?.addListener((message: unknown) => {
		if (!message || typeof message !== 'object') {
			return;
		}
		const type = (message as { type?: unknown }).type;
		if (type === 'graft-route-change') {
			if (location.href !== lastHref) {
				onRouteChange();
			} else {
				void syncMounts(true);
			}
		} else if (type === 'graft-mounts-changed') {
			void syncMounts(false);
		}
	});

	// Apps draw late, redraw, and mutate the DOM on client-side route transitions.
	const observer = new MutationObserver(() => {
		if (location.href !== lastHref) {
			onRouteChange();
			return;
		}
		if (infos.length > 0) {
			placeAll();
		}
	});
	if (document.documentElement) {
		observer.observe(document.documentElement, { childList: true, subtree: true });
	}

	void syncMounts(false);
}
