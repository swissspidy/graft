import { draftSpec, formatHealthReport, validateSpec, type ClarifyingQuestion, type DraftAnswer, type HealthReport, type Spec, type Surface } from '@swissspidy/graft-core';
import { CHROME } from '../browser/surface.ts';
import { isNativeEnvironmentUrl } from '../host/environments.ts';
import { isLoopbackOrigin, type StagedCompileIntent } from '../host/offers.ts';
import { originPermissionPattern } from '../host/site-surfaces.ts';
import { HOST } from '../host/surface.ts';
import { mountClarifyingQuestions, type ClarifyingQuestionsHandle } from './clarify.ts';
import { compileAndVerifyBrowserSpec, compileAndVerifyChromeSpec, createBrowserModel, DEFAULT_MODELS, listProviderModels, STARTER_SPEC } from './authoring.ts';
import type {
	ActivityReply,
	AuthoringConfig,
	AuthoringProvider,
	BuildCacheStats,
	CheckSiteSurfaceUpdateReply,
	CheckSiteUpdateReply,
	CustomizationSourceReply,
	Listed,
	ListedEnvironment,
	ListedSiteSurface,
	ListedTrigger,
	ManagedPolicy,
	OptionsMessage,
	OptionsReplies,
	Reply,
	RunRecord,
} from './messages.ts';
import { registerWebMcpTools, type ModelContext } from './webmcp.ts';

/**
 * The options page: every customization the extension has, what it may do
 * in plain language (its permissions, and each check next to its
 * criterion), what it does on its own and when, and approving or revoking
 * it. Nothing is served or run before someone approves it here. Below,
 * installing verified bundles, writing and compiling new `host: chrome`
 * specs in-browser, and the activity log.
 */

class UiError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

async function send<M extends OptionsMessage>(message: M): Promise<OptionsReplies[M['type']]> {
	const reply = (await browser.runtime.sendMessage(message)) as Reply<OptionsReplies[M['type']]>;
	if (!reply.ok) {
		throw reply.code ? new UiError(reply.code, reply.error) : new Error(reply.error);
	}
	return reply.value;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) {
		node.textContent = text;
	}
	if (className) {
		node.className = className;
	}
	return node;
}

/**
 * A button that sends something and redraws the page. `key` names it across
 * redraws, so focus can go to its replacement; `describedBy` says what it
 * acts on, since many buttons share a label.
 */
function button(label: string, key: string, onClick: () => Promise<unknown>, options: { secondary?: boolean; describedBy?: string } = {}): HTMLButtonElement {
	const node = el('button', label, options.secondary ? 'secondary' : undefined);
	node.type = 'button';
	node.dataset.key = key;
	if (options.describedBy) {
		node.setAttribute('aria-describedby', options.describedBy);
	}
	let busy = false;
	node.addEventListener('click', async () => {
		// Not disabled while it waits: a disabled button drops focus.
		if (busy) {
			return;
		}
		busy = true;
		const message = document.getElementById('message')!;
		message.textContent = '';
		delete message.dataset.code;
		try {
			await onClick();
		} catch (error) {
			message.textContent = (error as Error).message;
			if (error instanceof UiError) {
				message.dataset.code = error.code;
			}
		}
		busy = false;
		await draw(key);
	});
	return node;
}

const time = (iso: string) => new Date(iso).toLocaleString();

function runText(record: RunRecord): string {
	const { run } = record;
	const how = record.how === 'dry-run' ? 'Dry run' : record.how === 'manual' ? 'Run by you' : record.how === 'event' ? 'Ran on event' : 'Ran on schedule';
	if (run.error) {
		return `${how}: ${run.error}`;
	}
	const verb = record.how === 'dry-run' ? 'would act on' : 'acted on';
	const failed = run.calls.filter((c) => !c.ok).length;
	const names = run.calls.map((c) => c.target.title ?? String(c.target.id ?? '')).filter(Boolean);
	return `${how}: ${verb} ${run.calls.length} of ${run.matched}${names.length ? ` (${names.join(', ')})` : ''}${run.skipped ? `, ${run.skipped} left for the next run` : ''}${failed ? `, ${failed} failed` : ''}.`;
}

function drawTrigger(item: Listed, trigger: ListedTrigger, index: number): HTMLLIElement {
	const li = el('li');
	li.dataset.trigger = trigger.id;
	const what = el('span', `${trigger.when.charAt(0).toUpperCase()}${trigger.when.slice(1)}, at most ${trigger.limit} at a time (${trigger.id}). It may: ${trigger.may.join('; ')}.`);
	what.id = `customization-${index}-trigger-${trigger.id}`;
	li.append(what);
	const state = trigger.blocked
		? `Not running: ${trigger.blocked}`
		: trigger.paused
			? `Paused: ${trigger.paused}`
			: `Running${trigger.nextRun ? `; next run ${time(trigger.nextRun)}` : ''}${trigger.lastRun ? `; last run ${time(trigger.lastRun)}` : ''}.`;
	li.append(el('p', state, 'status trigger-state'));
	const op = (name: 'pause' | 'resume' | 'run' | 'dry-run') => () => send({ type: 'trigger', id: item.id, trigger: trigger.id, op: name });
	const key = (name: string) => `${item.id}/${trigger.id}/${name}`;
	const options = { secondary: true, describedBy: what.id };
	if (trigger.safeMode) {
		li.append(button('Dry run', key('dry-run'), op('dry-run'), options));
	}
	if (!trigger.blocked) {
		li.append(
			trigger.paused ? button('Resume', key('pause'), op('resume'), options) : button('Pause', key('pause'), op('pause'), options),
			button('Dry run', key('dry-run'), op('dry-run'), options),
		);
		if (!trigger.paused) {
			li.append(button('Run now', key('run'), op('run'), options));
		}
	}
	return li;
}

const itemDomKey = (item: Pick<Listed, 'id' | 'incognito'>) => `${item.id}${item.incognito ? ':incognito' : ''}`;

function drawPreview(item: Listed, index: number): HTMLElement {
	const preview = item.preview!;
	const box = el('div', undefined, 'preview');
	const text = el(
		'p',
		preview.until
			? `Previewing in ${item.slot} until ${new Date(preview.until).toLocaleTimeString()}: it reads with your account and changes nothing.`
			: `Try it with your data before you approve it: for ${preview.minutes} minutes, it is shown in ${item.slot} without its buttons that change anything. ${preview.reads.length ? `It may read: ${preview.reads.join('; ')}.` : 'It reads nothing.'}`,
	);
	text.id = `customization-${index}-preview`;
	box.append(text);
	const key = `${itemDomKey(item)}/preview`;
	const incognito = Boolean(item.incognito);
	box.append(
		preview.until
			? button('Stop the preview', key, () => send({ type: 'preview', id: item.id, on: false, incognito }), { secondary: true, describedBy: `customization-${index} ${text.id}` })
			: button('Preview', key, () => send({ type: 'preview', id: item.id, on: true, incognito }), { secondary: true, describedBy: `customization-${index} ${text.id}` }),
	);
	return box;
}

const PROVIDER_LABELS: Record<AuthoringProvider, string> = {
	gemini: 'Gemini',
	anthropic: 'Anthropic',
	openai: 'OpenAI',
};

const STAGED_REASON_LABELS: Record<NonNullable<Listed['staged']>['reason'], string> = {
	'offer-update': 'Site update',
	'local-rebuild': 'Local rebuild',
	'format-upgrade': 'Format upgrade',
	'surface-upgrade': 'Surface upgrade',
};

const openRebuildChoiceKeys = new Set<string>();
const updateCheckFeedback = new Map<string, CheckSiteUpdateReply | { status: 'error'; message: string }>();
const siteSurfaceFeedback = new Map<string, CheckSiteSurfaceUpdateReply | { status: 'error'; message: string }>();
const loopbackPersistChoices = new Map<string, boolean>();
let authoringSpecLoader: ((source: string, fromOrigin?: string) => void) | undefined;

/**
 * Requests missing optional MV3 browser permissions synchronously inside a
 * click handler (before any `await`) so Firefox and Chrome preserve user activation.
 * Never throws or blocks approval indefinitely if the user declines.
 */
function requestOptionalPermissionsInGesture(permissions: string[] | undefined): Promise<{ granted: boolean; denied: string[] }> {
	if (!permissions || permissions.length === 0 || typeof browser.permissions?.request !== 'function') {
		return Promise.resolve({ granted: true, denied: [] });
	}
	try {
		return Promise.resolve(browser.permissions.request({ permissions: permissions as chrome.runtime.ManifestPermission[] }))
			.then((granted) => ({ granted: Boolean(granted), denied: granted ? [] : permissions }))
			.catch(() => ({ granted: false, denied: permissions }));
	} catch {
		return Promise.resolve({ granted: false, denied: permissions });
	}
}

/**
 * Requests MV3 optional host permission for an origin synchronously inside a
 * click handler (before any `await`) so Chrome and Firefox preserve user activation.
 */
function requestHostPermissionInGesture(origin: string): Promise<boolean> {
	if (typeof browser.permissions?.request !== 'function') {
		return Promise.resolve(false);
	}
	let pattern: string;
	try {
		pattern = originPermissionPattern(origin);
	} catch {
		return Promise.resolve(false);
	}
	try {
		return Promise.resolve(browser.permissions.request({ origins: [pattern] }))
			.then((granted) => Boolean(granted))
			.catch(() => false);
	} catch {
		return Promise.resolve(false);
	}
}

/**
 * Requests missing optional API permissions and an optional host origin
 * together in ONE synchronous `browser.permissions.request` call inside the
 * click handler so Chrome and Firefox preserve transient user activation.
 */
function requestApprovalPermissionsInGesture(
	permissions: string[] | undefined,
	hostOrigin?: string,
): Promise<{ granted: boolean; denied: string[]; hostGranted: boolean }> {
	const perms = permissions && permissions.length > 0 ? permissions : [];
	let pattern: string | undefined;
	if (hostOrigin) {
		try {
			pattern = originPermissionPattern(hostOrigin);
		} catch {
			pattern = undefined;
		}
	}
	if ((perms.length === 0 && !pattern) || typeof browser.permissions?.request !== 'function') {
		return Promise.resolve({ granted: true, denied: [], hostGranted: !hostOrigin });
	}
	const req: chrome.permissions.Permissions = {};
	if (perms.length > 0) {
		req.permissions = perms as chrome.runtime.ManifestPermission[];
	}
	if (pattern) {
		req.origins = [pattern];
	}
	try {
		return Promise.resolve(browser.permissions.request(req))
			.then((granted) => ({ granted: Boolean(granted), denied: granted ? [] : perms, hostGranted: Boolean(granted) }))
			.catch(() => ({ granted: false, denied: perms, hostGranted: false }));
	} catch {
		return Promise.resolve({ granted: false, denied: perms, hostGranted: false });
	}
}

function clearCompileOfferParam(): void {
	try {
		const url = new URL(location.href);
		if (url.searchParams.has('compileOffer')) {
			url.searchParams.delete('compileOffer');
			history.replaceState(null, '', url.pathname + url.search + url.hash);
		}
	} catch {
		// Ignore history errors in non-standard test environments.
	}
}

type CompileCardJob =
	| { mode: 'offer'; intent: StagedCompileIntent }
	| { mode: 'rebuild'; source: CustomizationSourceReply }
	| { mode: 'upgrade'; source: CustomizationSourceReply };

async function openCompileConfirmCard(job: CompileCardJob): Promise<void> {
	const host = document.getElementById('compile-offer');
	if (!host) {
		return;
	}
	let config: AuthoringConfig;
	try {
		config = await send({ type: 'authoring-config' });
	} catch {
		config = { provider: 'gemini', model: DEFAULT_MODELS.gemini, apiKey: '' };
	}

	const title = job.mode === 'offer' ? job.intent.title : job.source.title;
	const origin = job.mode === 'offer' ? job.intent.origin : job.source.origin;
	const sourceText = job.mode === 'offer' ? job.intent.source : job.source.source;
	const incognito = job.mode === 'offer' ? job.intent.incognito : Boolean(job.source.incognito);
	const permissions = job.mode === 'offer' ? job.intent.permissions : job.source.permissions;
	const criteria = job.mode === 'offer' ? job.intent.criteria : job.source.criteria;
	const targetHost = job.mode === 'offer' ? (job.intent.host ?? CHROME) : (job.source.host ?? CHROME);
	const targetSlot = job.mode === 'offer' ? job.intent.slot : job.source.previousBuild?.mount?.slot;

	const card = el('section', undefined, 'compile-offer-card');
	card.dataset.mode = job.mode;
	if (job.mode === 'offer') {
		card.dataset.token = job.intent.token;
	} else {
		card.dataset.targetId = job.source.id;
	}

	const headingText =
		job.mode === 'offer'
			? `Build offered customization: ${title}`
			: job.mode === 'rebuild'
				? `Rebuild checks and UI locally: ${title}`
				: `Upgrade customization: ${title}`;
	card.append(el('h2', headingText));

	if (origin) {
		const badgeRow = el('div', undefined, 'row');
		const badge = el('span', `From ${origin}`, 'origin-badge');
		badge.dir = 'ltr';
		const pillText =
			targetHost === HOST
				? 'App surface · scoped to this site'
				: targetSlot === 'page-bridge'
					? 'Page bridge · callable by this site'
					: 'Side panel · limited to this site';
		badgeRow.append(badge, el('span', pillText, 'pill'));
		if (incognito) {
			badgeRow.append(el('span', 'Private window · session only', 'pill warn'));
		}
		card.append(badgeRow);
		if (isLoopbackOrigin(origin)) {
			const warn = el(
				'p',
				'Localhost / loopback origin: another local server later started on this port shares this origin. Approvals for loopback origins default to session-only.',
				'offer-warning',
			);
			warn.setAttribute('role', 'note');
			card.append(warn);
		}
	}
	if (incognito) {
		const incWarn = el(
			'p',
			'Private browsing: this build will stay in session storage only and will not be saved to disk or to the shared build cache.',
			'offer-warning',
		);
		incWarn.setAttribute('role', 'note');
		card.append(incWarn);
	}
	if (job.mode === 'rebuild') {
		card.append(
			el(
				'p',
				'Rebuilding replaces both the site-supplied verification checks and the UI with ones compiled locally by this extension from the spec.',
				'muted',
			),
		);
	} else if (job.mode === 'upgrade') {
		card.append(
			el(
				'p',
				'Upgrading regenerates the UI for the current browser surface / A2UI format while keeping the customization’s frozen checks unchanged (ADR 0019).',
				'muted',
			),
		);
	}

	if (permissions.length > 0) {
		card.append(el('h3', 'Requested permissions'));
		const permList = el('ul');
		for (const perm of permissions) {
			permList.append(el('li', perm.title));
		}
		card.append(permList);
	}

	if (criteria.length > 0) {
		card.append(el('h3', 'Acceptance criteria'));
		const critList = el('ul');
		for (const criterion of criteria) {
			critList.append(el('li', criterion.text));
		}
		card.append(critList);
	}

	const specDetails = el('details');
	specDetails.append(el('summary', 'Inspect spec source'));
	const pre = el('pre', sourceText, 'spec-preview');
	specDetails.append(pre);
	card.append(specDetails);

	const kib = (new TextEncoder().encode(sourceText).byteLength / 1024).toFixed(1);
	const providerLabel = PROVIDER_LABELS[config.provider];
	const modelName = config.model.trim() || DEFAULT_MODELS[config.provider];
	const requestRange = job.mode === 'upgrade' ? '1–3 model requests (UI regeneration with frozen checks)' : '2–6 model requests (frozen checks + UI + retries)';
	const payloadDesc = job.mode === 'upgrade' ? 'this customization’s spec, frozen checks, and earlier build' : `this spec (${kib} KiB)`;
	const confirmLabel = job.mode === 'upgrade' ? 'Upgrade & verify' : job.mode === 'rebuild' ? 'Confirm rebuild' : 'Build & verify';
	const costBox = el('div', undefined, 'cost-disclosure');
	costBox.append(
		el(
			'p',
			`AI cost disclosure: clicking ${confirmLabel} sends ${payloadDesc} to ${providerLabel} (${modelName}) — typically ${requestRange}, billed to your API key. Nothing is sent until you click below.`,
		),
	);
	if (!config.apiKey.trim()) {
		costBox.append(el('p', 'No AI provider API key is configured yet. Add one under Write a customization → AI provider below.', 'error'));
	}
	card.append(costBox);

	const statusLine = el('p', '', 'status');
	statusLine.setAttribute('role', 'status');
	card.append(statusLine);

	const confirmBtn = el('button', confirmLabel);
	confirmBtn.type = 'button';
	confirmBtn.disabled = !config.apiKey.trim();
	const cancelBtn = el('button', 'Cancel', 'secondary');
	cancelBtn.type = 'button';

	let busy = false;
	const closeCard = () => {
		host.replaceChildren();
		if (job.mode === 'offer') {
			clearCompileOfferParam();
		}
	};

	cancelBtn.addEventListener('click', async () => {
		if (busy) {
			return;
		}
		if (job.mode === 'offer') {
			try {
				await send({ type: 'discard-compile-intent', token: job.intent.token });
			} catch {
				// Ignore cleanup errors on cancel.
			}
		}
		closeCard();
	});

	confirmBtn.addEventListener('click', async () => {
		if (busy) {
			return;
		}
		busy = true;
		confirmBtn.disabled = true;
		cancelBtn.disabled = true;
		statusLine.className = 'status';
		statusLine.textContent = 'Starting local compilation and sandbox verification…';
		try {
			const freshConfig = await send({ type: 'authoring-config' });
			if (!freshConfig.apiKey.trim()) {
				throw new Error('Configure an AI provider API key under AI provider settings before building.');
			}
			const targetSurfaceHash = job.mode === 'offer' ? job.intent.surfaceHash : job.source.surfaceHash;
			const model = createBrowserModel(freshConfig);
			const onEvent = (event: { type: string; attempt?: number; purpose?: string; passed?: boolean }) => {
				if (event.type === 'request') {
					statusLine.textContent = `Attempt ${event.attempt}: generating ${event.purpose}…`;
				} else if (event.type === 'verified') {
					statusLine.textContent = event.passed
						? `Attempt ${event.attempt}: sandbox checks passed.`
						: `Attempt ${event.attempt}: sandbox checks failed, retrying…`;
				}
			};
			const result =
				targetHost === HOST
					? await (async () => {
							const allSurfaces = await send({ type: 'surfaces' });
							const appSurf = allSurfaces.find((s) => s.host === HOST && (!targetSurfaceHash || s.hash === targetSurfaceHash));
							if (!appSurf) {
								throw new Error('The site-declared app surface is no longer available.');
							}
							return compileAndVerifyBrowserSpec({
								source: sourceText,
								surface: appSurf,
								model,
								untrusted: Boolean(origin),
								...(job.mode === 'upgrade' ? { checks: job.source.checks, previous: job.source.previousBuild } : {}),
								onEvent,
							});
						})()
					: await compileAndVerifyChromeSpec({
							source: sourceText,
							surface: await getChromeSurface(),
							model,
							untrusted: Boolean(origin),
							...(job.mode === 'upgrade' ? { checks: job.source.checks, previous: job.source.previousBuild } : {}),
							onEvent,
						});
			if (!result.ok || !result.bundle) {
				throw new Error(result.problems.join(' ') || 'Compilation or verification failed.');
			}
			statusLine.textContent = 'Re-verifying in the background script and saving…';
			if (job.mode === 'offer') {
				const committed = await send({ type: 'commit-site-compile', token: job.intent.token, bundle: result.bundle });
				closeCard();
				const msg =
					committed.status === 'staged'
						? `Verified and staged update for "${committed.title}". Review and click Approve update below.`
						: `Verified and added "${committed.title}". Review its checks below and click Approve.`;
				showToast(msg, 'ok');
			} else if (job.mode === 'rebuild') {
				const rebuilt = await send({
					type: 'rebuild-site-customization',
					id: job.source.id,
					incognito: Boolean(job.source.incognito),
					bundle: result.bundle,
				});
				openRebuildChoiceKeys.delete(itemDomKey({ id: job.source.id, ...(job.source.incognito ? { incognito: true } : {}) }));
				closeCard();
				const msg =
					rebuilt.status === 'staged'
						? `Rebuilt "${rebuilt.title}" locally and staged the update. Review the new checks and click Approve update.`
						: `Rebuilt "${rebuilt.title}" locally with extension-authored checks.`;
				showToast(msg, 'ok');
			} else {
				const upgraded = await send({
					type: 'upgrade-customization',
					id: job.source.id,
					incognito: Boolean(job.source.incognito),
					bundle: result.bundle,
					expectedSpecHash: job.source.specHash,
					...(job.source.buildHash ? { expectedBuildHash: job.source.buildHash } : {}),
				});
				closeCard();
				const msg = upgraded.staged
					? `Upgraded "${title}" and staged it for approval.`
					: upgraded.grantPreserved
						? `Upgraded "${title}" while keeping your existing approval.`
						: `Upgraded "${title}".`;
				showToast(msg, 'ok');
			}
			await draw();
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			statusLine.className = 'status error';
			statusLine.textContent = msg;
			showToast(msg, 'error');
			confirmBtn.disabled = false;
			cancelBtn.disabled = false;
		} finally {
			busy = false;
		}
	});

	const row = el('div', undefined, 'row');
	row.append(confirmBtn, cancelBtn);
	card.append(row);
	host.replaceChildren(card);
	card.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
}

async function loadCompileOfferFromQuery(): Promise<void> {
	const token = new URLSearchParams(location.search).get('compileOffer');
	if (!token) {
		return;
	}
	const host = document.getElementById('compile-offer');
	if (!host) {
		return;
	}
	try {
		const intent = await send({ type: 'get-compile-intent', token });
		if (!intent) {
			clearCompileOfferParam();
			const notice = el('section', undefined, 'compile-offer-card');
			notice.append(
				el('p', 'That build request expired or was already used. Click Build & verify in the side panel again.', 'status error'),
			);
			host.replaceChildren(notice);
			return;
		}
		await openCompileConfirmCard({ mode: 'offer', intent });
	} catch (error) {
		const notice = el('section', undefined, 'compile-offer-card');
		notice.append(el('p', error instanceof Error ? error.message : String(error), 'status error'));
		host.replaceChildren(notice);
	}
}

function drawSafeMode(on: boolean, policy?: ManagedPolicy): void {
	const root = document.getElementById('safe-mode')!;
	const lockedByPolicy = Boolean(policy?.safeMode);
	const text = el(
		'p',
		lockedByPolicy
			? 'Safe mode is enforced by your organization’s policy: no customization is shown, previewed or run.'
			: on
				? 'Safe mode is on: no customization is shown, previewed or run. You can still approve, revoke and undo here.'
				: 'If a customization gets in your way, safe mode stops all of them at once, until you turn it off.',
		on ? 'status error' : 'muted',
	);
	text.id = 'safe-mode-status';
	const toggleBtn = button(on ? 'Turn off safe mode' : 'Turn on safe mode', 'safe-mode', () => send({ type: 'safe-mode', on: !on }), {
		secondary: !on,
		describedBy: text.id,
	});
	if (lockedByPolicy) {
		toggleBtn.disabled = true;
	}
	const nodes: HTMLElement[] = [text, toggleBtn];
	if (policy?.disableSiteOffers) {
		const banner = el('p', 'Site-offered customizations are disabled by your organization’s policy.', 'policy-banner');
		banner.setAttribute('role', 'note');
		nodes.push(banner);
	}
	root.replaceChildren(...nodes);
}

function drawStorageCache(loaded: BuildCacheStats | Error): void {
	const root = document.getElementById('storage-cache');
	if (!root) {
		return;
	}
	const section = el('section');
	section.append(el('h2', 'Build cache'));
	if (loaded instanceof Error) {
		section.append(el('p', `Could not read build cache: ${loaded.message}`, 'error'));
		root.replaceChildren(section);
		return;
	}
	const kib = (loaded.bytes / 1024).toFixed(1);
	const maxKib = Math.round(loaded.maxBytes / 1024);
	section.append(
		el(
			'p',
			`Locally compiled site-offered builds shared across origins: ${loaded.entries} of ${loaded.limit} entries (${kib} KiB of ${maxKib} KiB). Private-window builds are never cached.`,
			'muted',
		),
	);
	const clearBtn = button(
		'Clear build cache',
		'clear-build-cache',
		async () => {
			const res = await send({ type: 'clear-build-cache' });
			showToast(res.cleared > 0 ? `Cleared ${res.cleared} cached build${res.cleared === 1 ? '' : 's'}.` : 'Build cache is already empty.', 'ok');
		},
		{ secondary: true },
	);
	clearBtn.disabled = loaded.entries === 0;
	section.append(clearBtn);
	root.replaceChildren(section);
}

function drawHealth(loaded: HealthReport | Error): void {
	const root = document.getElementById('health');
	if (!root) {
		return;
	}
	const section = el('section');
	section.append(el('h2', 'Health'));
	if (loaded instanceof Error) {
		const err = el('p', `Could not read health report: ${loaded.message}`, 'error');
		err.setAttribute('role', 'alert');
		section.append(err);
		root.replaceChildren(section);
		return;
	}
	const servingCount = loaded.customizations.filter((c) => c.serving).length;
	const totalRefusals = Object.values(loaded.refusalsByCode).reduce((sum, count) => sum + (Number.isFinite(count) ? count : 0), 0);
	const totalTriggerFailures = loaded.customizations.reduce((sum, item) => sum + (item.triggerFailures?.length ?? 0), 0);
	const summaryParts = [
		`${servingCount} of ${loaded.customizations.length} serving`,
		`Safe mode: ${loaded.safeMode ? 'ON' : 'off'}`,
		...(loaded.triggersPaused !== undefined ? [`Triggers: ${loaded.triggersPaused ? 'paused' : 'active'}`] : []),
		`${totalRefusals} refusal${totalRefusals === 1 ? '' : 's'}`,
		`${loaded.driftEvents.length} drift event${loaded.driftEvents.length === 1 ? '' : 's'}`,
		...(totalTriggerFailures > 0 ? [`${totalTriggerFailures} trigger failure${totalTriggerFailures === 1 ? '' : 's'}`] : []),
	];
	section.append(el('p', summaryParts.join(' · '), 'muted'));

	const details = el('details');
	details.append(el('summary', 'Plain-English health report'));
	const pre = el('pre');
	pre.textContent = formatHealthReport(loaded);
	details.append(pre);
	section.append(details);
	root.replaceChildren(section);
}

function drawCriteriaList(criteriaList: Array<{ text: string; checks: string[] }>): HTMLUListElement {
	const criteria = el('ul');
	for (const criterion of criteriaList) {
		const li = el('li', criterion.text);
		const checks = el('ul');
		criterion.checks.forEach((check) => checks.append(el('li', check)));
		li.append(checks);
		criteria.append(li);
	}
	return criteria;
}

function drawSiteSurfaces(loaded: ListedSiteSurface[] | Error): void {
	const root = document.getElementById('site-surfaces');
	if (!root) {
		return;
	}
	if (loaded instanceof Error) {
		root.replaceChildren(el('p', `Could not load site-declared app surfaces: ${loaded.message}`, 'error'));
		root.firstElementChild!.setAttribute('role', 'alert');
		return;
	}
	if (loaded.length === 0) {
		root.replaceChildren();
		return;
	}
	const section = el('section', undefined, 'site-surfaces-section');
	section.append(
		el('h2', 'Site-declared app surfaces'),
		el('p', 'Web apps that declared their own DOM anchors, API bindings, and roles. Enabling an app surface requests host permission for that site only.', 'muted'),
	);
	loaded.forEach((item, index) => {
		const card = el('article', undefined, 'site-surface-card');
		const domKey = `site-surface:${item.origin}${item.incognito ? ':incognito' : ''}`;
		card.dataset.siteSurface = item.origin;
		if (item.incognito) {
			card.dataset.incognito = 'true';
		}
		const heading = el('h3', item.title);
		heading.id = `site-surface-${index}`;
		const badges = el('div', undefined, 'row');
		const originBadge = el('span', item.origin, 'origin-badge');
		originBadge.dir = 'ltr';
		badges.append(originBadge, el('span', `v${item.hostVersion}`, 'pill'));
		if (item.basePath) {
			badges.append(el('span', `basePath ${item.basePath}`, 'pill'));
		}
		if (item.enabled && item.hasHostPermission) {
			badges.append(el('span', 'Enabled', 'pill ok'));
		} else if (!item.hasHostPermission) {
			badges.append(el('span', 'Host permission required', 'pill warn'));
		} else {
			badges.append(el('span', 'Disabled', 'pill warn'));
		}
		if (item.incognito) {
			badges.append(el('span', 'Private window · session only', 'pill warn'));
		}
		card.append(heading, badges);
		const slotNames = item.slots.map((s) => `${s.title} (${s.id})`).join(', ');
		card.append(
			el(
				'p',
				`Slots: ${slotNames || 'none'}. ${item.capabilitiesCount} capabilities, ${item.scopesCount} scopes.`,
				'muted',
			),
		);
		if (item.loopback) {
			const warn = el(
				'p',
				'Localhost / loopback origin: another local server later started on this port shares this origin.',
				'offer-warning',
			);
			warn.setAttribute('role', 'note');
			card.append(warn);
		}
		if (item.pendingUpdate) {
			const pendingBox = el('div', undefined, 'staged-update');
			const blocking = item.pendingUpdate.blockingCustomizations ?? 0;
			if (blocking > 0) {
				pendingBox.append(
					el(
						'p',
						`Updated surface available: ${item.pendingUpdate.title} (v${item.pendingUpdate.hostVersion}). Approve or remove the ${blocking} affected customization${blocking === 1 ? '' : 's'} below before applying this surface update.`,
						'status',
					),
				);
			} else {
				pendingBox.append(
					el('p', `Updated surface available: ${item.pendingUpdate.title} (v${item.pendingUpdate.hostVersion}).`, 'status'),
					button(
						'Apply update',
						`${domKey}/apply-update`,
						() =>
							send({
								type: 'apply-site-surface-update',
								origin: item.origin,
								expectedHash: item.pendingUpdate!.hash,
								incognito: Boolean(item.incognito),
							}),
						{ describedBy: heading.id },
					),
				);
			}
			card.append(pendingBox);
		}
		const row = el('div', undefined, 'row');
		if (!item.enabled || !item.hasHostPermission) {
			row.append(
				button(
					'Enable surface',
					`${domKey}/enable`,
					() => {
						// Synchronous request inside click handler preserves browser user activation.
						const permReq = item.hasHostPermission ? Promise.resolve(true) : requestHostPermissionInGesture(item.origin);
						return permReq.then(async (granted) => {
							if (!granted) {
								throw new Error(`Host permission for ${item.origin} was denied.`);
							}
							await send({
								type: 'enable-site-surface',
								origin: item.origin,
								expectedHash: item.hash,
								incognito: Boolean(item.incognito),
							});
							showToast(`Enabled app surface "${item.title}" for ${item.origin}.`, 'ok');
						});
					},
					{ describedBy: heading.id },
				),
			);
		} else {
			row.append(
				button(
					'Disable',
					`${domKey}/disable`,
					() => send({ type: 'disable-site-surface', origin: item.origin, incognito: Boolean(item.incognito) }),
					{ secondary: true, describedBy: heading.id },
				),
			);
		}
		row.append(
			button(
				'Check for update',
				`${domKey}/check-update`,
				async () => {
					try {
						const res = await send({ type: 'check-site-surface-update', origin: item.origin, incognito: Boolean(item.incognito) });
						siteSurfaceFeedback.set(domKey, res);
					} catch (error) {
						siteSurfaceFeedback.set(domKey, { status: 'error', message: error instanceof Error ? error.message : String(error) });
					}
				},
				{ secondary: true, describedBy: heading.id },
			),
			button(
				'Remove',
				`${domKey}/remove`,
				() => send({ type: 'remove-site-surface', origin: item.origin, incognito: Boolean(item.incognito) }),
				{ secondary: true, describedBy: heading.id },
			),
		);
		card.append(row);
		const fb = siteSurfaceFeedback.get(domKey);
		if (fb) {
			const note = el('p', fb.message, fb.status === 'error' ? 'status error' : 'muted');
			note.setAttribute('role', fb.status === 'error' ? 'alert' : 'status');
			card.append(note);
		}
		section.append(card);
	});
	root.replaceChildren(section);
}

let lastCustomizationsRenderKey: string | undefined;

function drawCustomizations(loaded: Listed[] | Error): void {
	const root = document.getElementById('customizations')!;
	if (loaded instanceof Error) {
		lastCustomizationsRenderKey = undefined;
		root.replaceChildren(el('p', `Could not load the customizations: ${loaded.message}`, 'error'));
		root.firstElementChild!.setAttribute('role', 'alert');
		return;
	}
	const list = loaded;
	const renderKey = JSON.stringify({
		list,
		rebuild: [...openRebuildChoiceKeys].sort(),
		feedback: [...updateCheckFeedback.entries()],
		persist: [...loopbackPersistChoices.entries()],
	});
	if (renderKey === lastCustomizationsRenderKey) {
		return;
	}
	lastCustomizationsRenderKey = renderKey;
	root.replaceChildren();
	if (list.length === 0) {
		root.append(el('p', 'No customizations.'));
		return;
	}
	list.forEach((item, index) => {
		const domKey = itemDomKey(item);
		const incArg = { incognito: Boolean(item.incognito) };
		const section = el('section');
		section.dataset.id = item.id;
		if (item.incognito) {
			section.dataset.incognito = 'true';
		}
		const heading = el('h2', item.title);
		heading.id = `customization-${index}`;
		const fromLabel = item.origin
			? `offered by ${item.origin}`
			: item.from === 'packaged'
				? 'shipped with the extension'
				: item.from === 'user'
					? 'installed by you'
					: item.from;
		section.append(heading, el('p', `In ${item.slot}. From: ${fromLabel}.`));
		if (item.incognito || (item.approved && item.grantScope === 'session')) {
			const badges = el('div', undefined, 'row');
			if (item.incognito) {
				badges.append(el('span', 'Private window · session only', 'pill warn'));
			} else if (item.grantScope === 'session') {
				badges.append(el('span', 'Session only', 'pill warn'));
			}
			section.append(badges);
		}
		if (item.loopback) {
			const warn = el(
				'p',
				'Localhost / loopback origin: another local server later started on this port shares this origin. Approvals clear on browser restart unless you opt in below.',
				'offer-warning',
			);
			warn.setAttribute('role', 'note');
			section.append(warn);
		}
		section.append(el('h3', 'It may'));
		if (item.origin) {
			const scopeCopy =
				item.namespace === 'app'
					? `Scoped to ${item.origin}: calls go only to this app’s declared API with your session, and it cannot mount inside locked areas.`
					: item.slotId === 'page-bridge'
						? `Limited to ${item.origin}: exposes declared methods on navigator.graft${item.bridgeNamespace ? ` (${item.bridgeNamespace})` : ''} over a browser-owned MessagePort with zero generated JavaScript. It cannot see tabs or data on other sites.`
						: `Limited to ${item.origin}: it cannot see or change tabs, tab groups or bookmarks on other sites, and the site cannot read what is shown in the side panel.`;
			section.append(el('p', scopeCopy, 'muted'));
		}
		const permissions = el('ul');
		item.permissions.forEach((p) => permissions.append(el('li', p.title)));
		section.append(permissions);
		if (item.slotId === 'page-bridge' && item.bridgeMethods && item.bridgeMethods.length > 0) {
			section.append(el('h3', `Page bridge methods (${item.bridgeNamespace ?? 'bridge'})`));
			const methodList = el('ul');
			item.bridgeMethods.forEach((m) =>
				methodList.append(el('li', m.description ? `${m.name}: ${m.description}` : m.name)),
			);
			section.append(methodList);
		}
		if (item.triggers.length > 0) {
			section.append(el('h3', 'Runs on its own'));
			if (item.identity) {
				section.append(el('p', `As ${item.identity}. You can pause it at any time, and undo what it did below.`, 'muted'));
			}
			const triggers = el('ul');
			item.triggers.forEach((trigger) => triggers.append(drawTrigger(item, trigger, index)));
			section.append(triggers);
		}
		section.append(el('h3', item.from === 'packaged' ? 'Checked before it was shipped' : 'Verification checks'));
		if (item.origin && item.buildSource === 'bundle') {
			section.append(el('p', 'The site supplied this build and its checks. This extension re-ran the checks in its own sandbox; review them before approving.', 'muted'));
		} else if (item.origin && item.buildSource === 'compiled') {
			section.append(el('p', 'This extension built this and wrote its checks from the site’s spec, then ran them in its own sandbox.', 'muted'));
		}
		section.append(drawCriteriaList(item.criteria));
		if (item.checkAudit && item.checkAudit.length > 0) {
			const auditBox = el('div', undefined, 'upgrade-banner');
			auditBox.dataset.graftCheckAudit = 'true';
			auditBox.append(el('p', 'Check coverage warnings:', 'status'));
			const ul = el('ul');
			item.checkAudit.forEach((warning) => ul.append(el('li', `[${warning.code}] ${warning.message}`)));
			auditBox.append(ul);
			section.append(auditBox);
		}

		// ADR 0019 / surface-hash upgrade banner.
		if (item.upgrade) {
			const banner = el('div', undefined, 'upgrade-banner');
			banner.append(el('p', item.upgrade.summary, 'status'));
			if (item.upgrade.changes.length > 0) {
				const ul = el('ul');
				item.upgrade.changes.forEach((c) => ul.append(el('li', c)));
				banner.append(ul);
			}
			const upgradeRow = el('div', undefined, 'row');
			if (item.upgrade.canAutoReverify) {
				upgradeRow.append(
					button(
						'Upgrade & re-verify',
						`${domKey}/upgrade-reverify`,
						async () => {
							const res = await send({
								type: 'upgrade-customization',
								id: item.id,
								...incArg,
								expectedSpecHash: item.specHash,
								...(item.buildHash ? { expectedBuildHash: item.buildHash } : {}),
							});
							if (res.needsRegenerate) {
								const src = await send({ type: 'get-customization-source', id: item.id, ...incArg });
								await openCompileConfirmCard({ mode: 'upgrade', source: src });
							} else {
								showToast(res.staged ? 'Upgrade verified and staged for approval.' : 'Re-verified for the updated browser surface.', 'ok');
							}
						},
						{ describedBy: heading.id },
					),
				);
			} else {
				if (item.origin && item.buildSource === 'bundle') {
					banner.append(
						el(
							'p',
							'This customization’s checks were supplied by the site. Rebuilding checks and UI locally is recommended when upgrading.',
							'muted',
						),
					);
				}
				upgradeRow.append(
					button(
						'Upgrade & recompile',
						`${domKey}/upgrade-recompile`,
						async () => {
							const src = await send({ type: 'get-customization-source', id: item.id, ...incArg });
							await openCompileConfirmCard({ mode: 'upgrade', source: src });
						},
						{ describedBy: heading.id },
					),
				);
			}
			banner.append(upgradeRow);
			section.append(banner);
		}

		// F3: Bundle trust upgrade ("Rebuild checks and UI locally") & Copy spec to user customizations.
		if (item.origin) {
			const siteRow = el('div', undefined, 'row');
			if (item.buildSource === 'bundle') {
				siteRow.append(
					button(
						'Rebuild checks and UI locally',
						`${domKey}/rebuild`,
						async () => {
							if (item.hasCachedCompiled) {
								if (openRebuildChoiceKeys.has(domKey)) {
									openRebuildChoiceKeys.delete(domKey);
								} else {
									openRebuildChoiceKeys.add(domKey);
								}
								return;
							}
							const config = await send({ type: 'authoring-config' });
							if (!config.apiKey.trim()) {
								throw new UiError(
									'offer-no-model',
									'No AI provider API key is configured (offer-no-model). Add an API key under Write a customization → AI provider to rebuild checks and UI locally.',
								);
							}
							const src = await send({ type: 'get-customization-source', id: item.id, ...incArg });
							await openCompileConfirmCard({ mode: 'rebuild', source: src });
						},
						{ secondary: true, describedBy: heading.id },
					),
				);
			}
			if (item.namespace !== 'app' && item.slotId !== 'page-bridge') {
				siteRow.append(
					button(
						'Copy spec to user customizations',
						`${domKey}/copy-to-user`,
						async () => {
							const src = await send({ type: 'get-customization-source', id: item.id, ...incArg });
							authoringSpecLoader?.(src.source, item.origin);
						},
						{ secondary: true, describedBy: heading.id },
					),
				);
			}
			siteRow.append(
				button(
					'Check for update',
					`${domKey}/check-update`,
					async () => {
						try {
							const res = await send({ type: 'check-site-update', id: item.id, ...incArg });
							updateCheckFeedback.set(domKey, res);
						} catch (error) {
							updateCheckFeedback.set(domKey, { status: 'error', message: error instanceof Error ? error.message : String(error) });
						}
					},
					{ secondary: true, describedBy: heading.id },
				),
			);
			section.append(siteRow);

			if (item.buildSource === 'bundle' && item.hasCachedCompiled && openRebuildChoiceKeys.has(domKey)) {
				const choiceBox = el('div', undefined, 'rebuild-choice');
				choiceBox.append(
					el(
						'p',
						'A locally compiled build for this exact spec already exists in your build cache. Choose whether to reuse that cached local build (zero AI calls) or compile a fresh one:',
						'muted',
					),
				);
				const choiceRow = el('div', undefined, 'row');
				choiceRow.append(
					button(
						'Use cached local build',
						`${domKey}/rebuild-use-cache`,
						async () => {
							const res = await send({ type: 'rebuild-site-customization', id: item.id, ...incArg, useCache: true });
							openRebuildChoiceKeys.delete(domKey);
							showToast(
								res.status === 'staged'
									? `Staged cached local build for "${res.title}". Review and click Approve update.`
									: `Replaced "${res.title}" with the cached local build.`,
								'ok',
							);
						},
						{ describedBy: heading.id },
					),
					button(
						'Compile fresh',
						`${domKey}/rebuild-compile-fresh`,
						async () => {
							openRebuildChoiceKeys.delete(domKey);
							const config = await send({ type: 'authoring-config' });
							if (!config.apiKey.trim()) {
								throw new UiError(
									'offer-no-model',
									'No AI provider API key is configured (offer-no-model). Add an API key under Write a customization → AI provider to rebuild checks and UI locally.',
								);
							}
							const src = await send({ type: 'get-customization-source', id: item.id, ...incArg });
							await openCompileConfirmCard({ mode: 'rebuild', source: src });
						},
						{ secondary: true, describedBy: heading.id },
					),
					button(
						'Cancel',
						`${domKey}/rebuild-cancel`,
						async () => {
							openRebuildChoiceKeys.delete(domKey);
						},
						{ secondary: true, describedBy: heading.id },
					),
				);
				choiceBox.append(choiceRow);
				section.append(choiceBox);
			}

			const checkState = updateCheckFeedback.get(domKey);
			if (checkState) {
				const note = el('p', checkState.message, checkState.status === 'error' ? 'status error' : 'muted');
				note.setAttribute('role', checkState.status === 'error' ? 'alert' : 'status');
				section.append(note);
				if (checkState.status === 'update-available') {
					const stageRow = el('div', undefined, 'row');
					stageRow.append(
						button(
							checkState.offer.kind === 'bundle' ? 'Stage update' : 'Build update',
							`${domKey}/stage-update`,
							async () => {
								const res = await send({ type: 'check-site-update', id: item.id, ...incArg, stage: true });
								updateCheckFeedback.set(domKey, res);
								if (res.status === 'needs-compile') {
									const intent = await send({ type: 'get-compile-intent', token: res.compileToken });
									if (intent) {
										await openCompileConfirmCard({ mode: 'offer', intent });
									}
								}
							},
							{ describedBy: heading.id },
						),
					);
					section.append(stageRow);
				}
			}
		}

		// F4: Staged update box alongside active running customization.
		if (item.staged) {
			const staged = item.staged;
			const stagedBox = el('div', undefined, 'staged-update');
			const stagedHead = el('div', undefined, 'row');
			stagedHead.append(el('h3', 'Staged update waiting for review'), el('span', STAGED_REASON_LABELS[staged.reason], 'pill warn'));
			stagedBox.append(stagedHead);
			stagedBox.append(
				el(
					'p',
					staged.waitingForSiblings
						? 'Approved — waiting for other customizations on this site to update before activating. Your current version stays active until they update.'
						: staged.buildSource === 'bundle'
							? 'The site supplied this updated build and its checks (re-verified locally). Your current approved version stays active until you approve.'
							: 'This extension built this update and its checks locally. Your current approved version stays active until you approve.',
					'muted',
				),
			);
			const stagedIsBridge = staged.slotId === 'page-bridge';
			const slotChanged = Boolean(staged.slotId && staged.slotId !== item.slotId);
			if (stagedIsBridge) {
				const accessCopy = slotChanged
					? `Access change: moves from ${item.slot} to ${staged.slot ?? 'Page bridge'}. Approving will expose declared methods directly to ${item.origin ?? 'this site'} on navigator.graft${staged.bridgeNamespace ? ` (${staged.bridgeNamespace})` : ''} over a browser-owned MessagePort.`
					: staged.bridgeNamespace && staged.bridgeNamespace !== item.bridgeNamespace
						? `Page bridge namespace changes from ${item.bridgeNamespace ?? 'bridge'} to ${staged.bridgeNamespace} on ${item.origin ?? 'this site'}.`
						: `Exposes declared methods to ${item.origin ?? 'this site'} on navigator.graft${staged.bridgeNamespace ? ` (${staged.bridgeNamespace})` : ''} over a browser-owned MessagePort.`;
				const accessNote = el('p', accessCopy, slotChanged ? 'offer-warning' : 'muted');
				if (slotChanged) {
					accessNote.setAttribute('role', 'note');
				}
				stagedBox.append(accessNote);
				if (staged.bridgeMethods && staged.bridgeMethods.length > 0) {
					stagedBox.append(el('h3', `Updated page bridge methods (${staged.bridgeNamespace ?? 'bridge'})`));
					const stagedMethodList = el('ul');
					staged.bridgeMethods.forEach((m) =>
						stagedMethodList.append(el('li', m.description ? `${m.name}: ${m.description}` : m.name)),
					);
					stagedBox.append(stagedMethodList);
				}
			} else if (slotChanged) {
				const accessNote = el('p', `Access change: moves from ${item.slot} to ${staged.slot ?? staged.slotId}.`, 'offer-warning');
				accessNote.setAttribute('role', 'note');
				stagedBox.append(accessNote);
			}
			const stagedPerms = el('ul');
			staged.permissions.forEach((p) => stagedPerms.append(el('li', p.title)));
			stagedBox.append(el('h3', 'Updated permissions'), stagedPerms);
			if (staged.triggers && staged.triggers.length > 0) {
				stagedBox.append(el('h3', 'Updated triggers (runs on its own)'));
				const stagedTriggers = el('ul', undefined, 'staged-triggers');
				for (const trigger of staged.triggers) {
					const li = el('li');
					li.dataset.trigger = trigger.id;
					const whenText = trigger.when ? `${trigger.when.charAt(0).toUpperCase()}${trigger.when.slice(1)}` : 'Never';
					const mayText = trigger.may.length > 0 ? trigger.may.join('; ') : 'no permissions';
					li.textContent = `${whenText}, at most ${trigger.limit} at a time (${trigger.id}). It may: ${mayText}.`;
					stagedTriggers.append(li);
				}
				stagedBox.append(stagedTriggers);
			}
			stagedBox.append(el('h3', 'Updated verification checks'), drawCriteriaList(staged.criteria));

			const stagedPersistKey = `${domKey}/staged-persist`;
			let stagedPersistCheckbox: HTMLInputElement | undefined;
			if (item.loopback && !item.incognito) {
				const label = el('label', undefined, 'loopback-persist');
				stagedPersistCheckbox = document.createElement('input');
				stagedPersistCheckbox.type = 'checkbox';
				stagedPersistCheckbox.checked = loopbackPersistChoices.get(stagedPersistKey) === true;
				stagedPersistCheckbox.addEventListener('change', () => {
					loopbackPersistChoices.set(stagedPersistKey, stagedPersistCheckbox!.checked);
				});
				label.append(stagedPersistCheckbox, document.createTextNode('Keep approval after browser restarts'));
				stagedBox.append(label);
			}

			const stagedActions = el('div', undefined, 'row');
			stagedActions.append(
				button(
					'Approve update',
					`${domKey}/approve-staged`,
					() => {
						const hostOrigin = stagedIsBridge && staged.needsHostPermission ? item.origin : undefined;
						const permReq = requestApprovalPermissionsInGesture(staged.missingOptionalPermissions, hostOrigin);
						return permReq.then(async ({ granted, denied, hostGranted }) => {
							await send({
								type: 'approve-staged',
								id: item.id,
								specHash: staged.specHash,
								buildHash: staged.buildHash ?? '',
								...(stagedPersistCheckbox?.checked ? { persistLoopback: true } : {}),
								...incArg,
							});
							if (!granted && denied.length > 0) {
								showToast(`Update approved, but optional browser permission(s) (${denied.join(', ')}) were not granted.`, 'error');
							} else if (hostOrigin && !hostGranted) {
								showToast(`Update approved, but site permission for ${hostOrigin} was not granted yet.`, 'error');
							}
						});
					},
					{ describedBy: heading.id },
				),
				button('Discard update', `${domKey}/discard-staged`, () => send({ type: 'discard-staged', id: item.id, ...incArg }), {
					secondary: true,
					describedBy: heading.id,
				}),
			);
			stagedBox.append(stagedActions);
			section.append(stagedBox);
		}

		if (item.preview) {
			section.append(drawPreview(item, index));
		}
		const approvedText =
			item.namespace === 'app' && item.origin
				? `Approved: shown in ${item.origin} (${item.slot}).`
				: item.slotId === 'page-bridge' && item.origin
					? `Approved: exposed to ${item.origin} on navigator.graft (${item.bridgeNamespace ?? 'bridge'}).`
					: item.origin
						? `Approved: shown in the side panel for ${item.origin}.`
						: 'Approved: shown in the app.';
		const status = el('p', item.approved ? (item.blocked ? `Approved, but not shown: ${item.blocked}` : approvedText) : 'Waiting for approval.', 'status');
		status.id = `customization-${index}-status`;
		section.append(status);

		if (item.approved && item.missingOptionalPermissions && item.missingOptionalPermissions.length > 0) {
			const missing = item.missingOptionalPermissions;
			section.append(
				el('p', `Optional browser permissions not yet granted (${missing.join(', ')}): features needing them will be refused until granted.`, 'muted'),
			);
		}
		if (item.approved && item.slotId === 'page-bridge' && item.needsHostPermission && item.origin) {
			section.append(
				el('p', `Site permission for ${item.origin} is not yet granted: navigator.graft cannot be attached on this site until granted.`, 'muted'),
			);
		}

		if (item.approved && item.grantScope === 'session' && !item.incognito) {
			section.append(el('p', 'Session-only approval (loopback origin): clears when the browser restarts.', 'muted'));
		}

		const approvePersistKey = `${domKey}/approve-persist`;
		let approvePersistCheckbox: HTMLInputElement | undefined;
		if (!item.approved && item.loopback && !item.incognito) {
			const label = el('label', undefined, 'loopback-persist');
			approvePersistCheckbox = document.createElement('input');
			approvePersistCheckbox.type = 'checkbox';
			approvePersistCheckbox.checked = loopbackPersistChoices.get(approvePersistKey) === true;
			approvePersistCheckbox.addEventListener('change', () => {
				loopbackPersistChoices.set(approvePersistKey, approvePersistCheckbox!.checked);
			});
			label.append(approvePersistCheckbox, document.createTextNode('Keep approval after browser restarts'));
			section.append(label);
		}

		// Every section has the same button labels: which customization it is for, and its state, describe it.
		section.append(
			button(
				item.approved ? 'Revoke' : 'Approve',
				`${domKey}/approval`,
				() => {
					if (item.approved) {
						return send({ type: 'revoke', id: item.id, ...incArg });
					}
					const hostOrigin = item.slotId === 'page-bridge' && item.needsHostPermission ? item.origin : undefined;
					const permReq = requestApprovalPermissionsInGesture(item.missingOptionalPermissions, hostOrigin);
					return permReq.then(async ({ granted, denied, hostGranted }) => {
						await send({
							type: 'approve',
							id: item.id,
							specHash: item.specHash,
							...(item.buildHash ? { buildHash: item.buildHash } : {}),
							...(approvePersistCheckbox?.checked ? { persistLoopback: true } : {}),
							...incArg,
						});
						if (!granted && denied.length > 0) {
							showToast(`Approved, but optional browser permission(s) (${denied.join(', ')}) were not granted.`, 'error');
						} else if (hostOrigin && !hostGranted) {
							showToast(`Approved, but site permission for ${hostOrigin} was not granted yet.`, 'error');
						}
					});
				},
				{ describedBy: `${heading.id} ${status.id}` },
			),
		);
		if (item.approved && item.missingOptionalPermissions && item.missingOptionalPermissions.length > 0) {
			const missing = item.missingOptionalPermissions;
			section.append(
				button(
					'Grant browser permissions',
					`${domKey}/grant-optional`,
					() =>
						requestOptionalPermissionsInGesture(missing).then(({ granted, denied }) => {
							if (granted) {
								showToast(`Granted browser permission(s): ${missing.join(', ')}.`, 'ok');
							} else {
								showToast(`Browser permission(s) still denied: ${denied.join(', ')}.`, 'error');
							}
						}),
					{ secondary: true, describedBy: heading.id },
				),
			);
		}
		if (item.approved && item.slotId === 'page-bridge' && item.needsHostPermission && item.origin) {
			const targetOrigin = item.origin;
			section.append(
				button(
					'Grant site permission',
					`${domKey}/grant-site-host`,
					() =>
						requestHostPermissionInGesture(targetOrigin).then((granted) => {
							if (granted) {
								showToast(`Granted site permission for ${targetOrigin}.`, 'ok');
							} else {
								showToast(`Site permission for ${targetOrigin} was not granted.`, 'error');
							}
						}),
					{ secondary: true, describedBy: heading.id },
				),
			);
		}
		if (item.hasPrevious) {
			section.append(
				button('Rollback to previous version', `${domKey}/rollback`, () => send({ type: 'rollback', id: item.id, ...incArg }), {
					secondary: true,
					describedBy: heading.id,
				}),
			);
		}
		if (item.from !== 'packaged') {
			section.append(
				button('Remove', `${domKey}/remove`, () => send({ type: 'remove', id: item.id, ...incArg }), { secondary: true, describedBy: heading.id }),
			);
		}
		root.append(section);
	});
}

function drawActivity(loaded: ActivityReply | Error): void {
	const root = document.getElementById('activity')!;
	if (loaded instanceof Error) {
		root.replaceChildren(el('p', `Could not load the activity: ${loaded.message}`, 'error'));
		root.firstElementChild!.setAttribute('role', 'alert');
		return;
	}
	const reply = loaded;
	const { activity, runs, paused } = reply;
	drawSafeMode(reply.safeMode, reply.policy);
	root.replaceChildren();
	const all = el('p', paused ? 'Nothing runs on its own: you paused every customization’s triggers. ' : 'Customizations may run on their own as approved. ', 'status');
	all.append(button(paused ? 'Resume all' : 'Pause all', 'pause-all', () => send({ type: 'pause-all', paused: !paused }), { secondary: true }));
	root.append(all);

	root.append(el('h3', 'Changes and refusals'));
	if (activity.length === 0) {
		root.append(el('p', 'Nothing yet.', 'muted'));
	}
	const list = el('ul', undefined, 'activity');
	for (const entry of activity) {
		const li = el('li');
		li.dataset.entry = entry.id;
		const who =
			entry.source.kind === 'trigger'
				? `on its own (${entry.source.trigger})`
				: entry.source.kind === 'bridge'
					? `via page bridge (${entry.source.namespace}.${entry.source.method})`
					: entry.source.kind === 'undo'
						? 'undone by you'
						: 'by you';
		const detail = entry.error && entry.code && !entry.error.includes(entry.code) ? `${entry.error} (${entry.code})` : (entry.error ?? entry.code);
		const outcome = entry.outcome === 'ok' ? '' : entry.outcome === 'refused' ? ` Refused: ${detail}` : ` Failed: ${detail}`;
		const siteNote =
			(entry.customization.startsWith('site:') || entry.customization.startsWith('app:')) && entry.origin ? ` On ${entry.origin}.` : '';
		const text = el('span', `${time(entry.at)}, ${entry.title}, ${who}: ${entry.text}.${siteNote}${outcome}`);
		text.id = `entry-${entry.id}`;
		li.append(text);
		if (entry.undo?.done) {
			li.append(el('span', ` Undone ${time(entry.undo.done)}.`, 'muted'));
		} else if (entry.undo?.error) {
			li.append(el('span', ` Undoing it failed: ${entry.undo.error}`, 'error'));
		}
		if (entry.canUndo) {
			li.append(' ', button('Undo', `undo/${entry.id}`, () => send({ type: 'undo', entry: entry.id, incognito: Boolean(entry.incognito) }), { secondary: true, describedBy: text.id }));
		}
		list.append(li);
	}
	root.append(list);

	root.append(el('h3', 'Runs'));
	if (runs.length === 0) {
		root.append(el('p', 'No customization has run on its own yet.', 'muted'));
	}
	const runList = el('ul', undefined, 'runs');
	runs.forEach((record) => runList.append(el('li', `${time(record.at)}, ${record.title} (${record.trigger}): ${runText(record)}`)));
	root.append(runList);
}

// Install bundle & In-extension authoring --------------------------------------------------------

let cachedChromeSurface: Promise<Surface> | undefined;

function getChromeSurface(): Promise<Surface> {
	cachedChromeSurface ??= (async () => {
		const surfaces = await send({ type: 'surfaces' });
		const found = surfaces.find((s) => s.host === CHROME);
		if (!found) {
			throw new Error('This extension has no Chrome browser surface.');
		}
		return found;
	})();
	return cachedChromeSurface;
}

function setupInstallBundle(): void {
	const root = document.getElementById('install-bundle');
	if (!root) {
		return;
	}
	const section = el('section');
	section.append(
		el('h2', 'Install bundle'),
		el('p', 'Paste a verified customization bundle (JSON). It is checked against the extension’s surfaces and waits for your approval above.', 'muted'),
	);
	const field = el('div', undefined, 'field');
	const label = el('label', 'CustomizationBundle JSON');
	label.htmlFor = 'bundle-json';
	const input = el('textarea');
	input.id = 'bundle-json';
	input.rows = 6;
	input.placeholder = '{"graft": 1, "kind": "customization", ...}';
	field.append(label, input);

	const feedback = el('p', '', 'status');
	feedback.setAttribute('role', 'status');

	const installBtn = el('button', 'Install bundle');
	installBtn.type = 'button';
	installBtn.addEventListener('click', async () => {
		feedback.className = 'status';
		feedback.textContent = 'Checking bundle…';
		try {
			const installed = await send({ type: 'install-bundle', bundle: input.value });
			input.value = '';
			feedback.className = 'status ok';
			feedback.textContent = `Installed "${installed.title}" (${installed.id}). Review its permissions above and approve it to enable it.`;
			await draw();
		} catch (error) {
			feedback.className = 'status error';
			feedback.textContent = error instanceof Error ? error.message : String(error);
		}
	});

	section.append(field, installBtn, feedback);
	root.replaceChildren(section);
}

function showToast(text: string, kind: 'info' | 'ok' | 'error' = 'info'): void {
	let stack = document.querySelector<HTMLElement>('.toast-stack');
	if (!stack) {
		stack = el('div', undefined, 'toast-stack');
		stack.setAttribute('aria-live', 'polite');
		document.body.append(stack);
	}
	const toast = el('div', undefined, kind === 'info' ? 'toast' : `toast ${kind}`);
	toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
	const body = el('span', text);
	const close = el('button', '×');
	close.type = 'button';
	close.setAttribute('aria-label', 'Dismiss');
	close.addEventListener('click', () => toast.remove());
	toast.append(body, close);
	stack.append(toast);
	while (stack.children.length > 4) {
		stack.firstElementChild?.remove();
	}
	setTimeout(() => toast.remove(), kind === 'error' ? 8000 : 5000);
}

const BROWSER_IDEAS = [
	{ label: 'Group tabs by site', prompt: 'A side panel listing open tabs grouped by hostname, with buttons to focus or close a tab.' },
	{ label: 'Stale tabs cleaner', prompt: 'A side panel showing open tabs that are not pinned, with a quick button to close each tab.' },
	{ label: 'Bookmark finder', prompt: 'A side panel to search my bookmarks by title or URL and open a match in a new tab.' },
	{ label: 'Pinned tabs overview', prompt: 'A side panel showing all my pinned tabs with quick switch and unpin actions.' },
];

function setupAuthoring(): void {
	const root = document.getElementById('authoring');
	if (!root) {
		return;
	}
	const section = el('section');
	section.append(
		el('h2', 'Write a customization'),
		el('p', 'Describe what you want in plain English, review what it asks to do, and compile & verify it right in your browser.', 'muted'),
	);

	// Provider settings (stored in chrome.storage.local, never exposed to web pages).
	const settings = el('details');
	const summary = el('summary');
	summary.append(document.createTextNode('AI provider '));
	const providerBadge = el('span', 'Checking…', 'pill');
	summary.append(providerBadge);
	settings.append(summary);

	const providerSelect = el('select');
	providerSelect.id = 'authoring-provider';
	for (const p of ['gemini', 'anthropic', 'openai'] as const) {
		const opt = el('option', p);
		opt.value = p;
		providerSelect.append(opt);
	}
	const modelList = document.createElement('datalist');
	modelList.id = 'authoring-models';
	const modelInput = el('input');
	modelInput.id = 'authoring-model';
	modelInput.type = 'text';
	modelInput.setAttribute('list', modelList.id);
	modelInput.placeholder = DEFAULT_MODELS.gemini;
	const keyInput = el('input');
	keyInput.id = 'authoring-key';
	keyInput.type = 'password';
	keyInput.placeholder = 'API key (stays in local extension storage)';
	keyInput.autocomplete = 'off';
	const baseUrlInput = el('input');
	baseUrlInput.id = 'authoring-base-url';
	baseUrlInput.type = 'url';
	baseUrlInput.placeholder = 'Optional API base URL (default provider endpoint)';
	baseUrlInput.autocomplete = 'off';

	const configStatus = el('span', '', 'muted');
	const loadModelsBtn = el('button', 'Load models', 'secondary');
	loadModelsBtn.type = 'button';
	const saveConfigBtn = el('button', 'Save provider', 'secondary');
	saveConfigBtn.type = 'button';
	const clearKeyBtn = el('button', 'Clear key', 'secondary');
	clearKeyBtn.type = 'button';

	let currentConfig: AuthoringConfig = { provider: 'gemini', model: DEFAULT_MODELS.gemini, apiKey: '' };
	let loadedModelsKey: string | null = null;
	let configLoaded = false;
	let configSaved = false;
	const dirty = { provider: false, model: false, apiKey: false, baseUrl: false };
	let apiKeyEditGen = 0;
	let modelLoadToken = 0;
	const currentBaseUrl = (): string | undefined => baseUrlInput.value.trim() || undefined;

	const populateModelList = (models: Array<{ id: string; name: string }>) => {
		modelList.replaceChildren();
		for (const m of models) {
			const opt = document.createElement('option');
			opt.value = m.id;
			if (m.name && m.name !== m.id) {
				opt.label = m.name;
			}
			modelList.append(opt);
		}
	};

	const loadModels = async (silent: boolean) => {
		const provider = providerSelect.value as AuthoringProvider;
		const apiKey = (keyInput.value || currentConfig.apiKey).trim();
		const baseUrl = currentBaseUrl();
		const loadKey = `${provider}|${baseUrl ?? ''}`;
		if (!apiKey) {
			if (!silent) {
				configStatus.textContent = 'Enter an API key first to load models.';
			}
			return;
		}
		const token = ++modelLoadToken;
		loadModelsBtn.disabled = true;
		if (!silent) {
			configStatus.textContent = 'Loading models…';
		}
		try {
			const models = await listProviderModels(provider, apiKey, baseUrl);
			if (token !== modelLoadToken || providerSelect.value !== provider || currentBaseUrl() !== baseUrl) {
				return;
			}
			populateModelList(models);
			loadedModelsKey = loadKey;
			if (!silent) {
				configStatus.textContent = models.length > 0 ? `Loaded ${models.length} models.` : 'No models returned.';
			}
		} catch (error) {
			if (token !== modelLoadToken || providerSelect.value !== provider || currentBaseUrl() !== baseUrl) {
				return;
			}
			if (!silent) {
				const msg = error instanceof Error ? error.message : String(error);
				configStatus.textContent = msg;
				showToast(msg, 'error');
			}
		} finally {
			if (token === modelLoadToken) {
				loadModelsBtn.disabled = false;
			}
		}
	};

	const refreshProviderBadge = () => {
		const hasKey = Boolean((keyInput.value || currentConfig.apiKey).trim());
		providerBadge.className = hasKey ? 'pill ok' : 'pill warn';
		providerBadge.textContent = hasKey ? `${providerSelect.value} · configured` : 'API key needed for AI drafting';
	};
	keyInput.addEventListener('input', () => {
		dirty.apiKey = true;
		apiKeyEditGen++;
		refreshProviderBadge();
	});
	modelInput.addEventListener('input', () => {
		dirty.model = true;
	});
	baseUrlInput.addEventListener('input', () => {
		dirty.baseUrl = true;
		modelLoadToken++;
		loadModelsBtn.disabled = false;
		loadedModelsKey = null;
	});

	providerSelect.addEventListener('change', () => {
		const p = providerSelect.value as AuthoringProvider;
		dirty.provider = true;
		modelLoadToken++;
		loadModelsBtn.disabled = false;
		configStatus.textContent = '';
		modelInput.placeholder = DEFAULT_MODELS[p];
		if (!modelInput.value || Object.values(DEFAULT_MODELS).includes(modelInput.value)) {
			modelInput.value = DEFAULT_MODELS[p];
			dirty.model = true;
		}
		if (!loadedModelsKey?.startsWith(`${p}|`)) {
			loadedModelsKey = null;
			populateModelList([]);
		}
		refreshProviderBadge();
	});

	settings.addEventListener('toggle', () => {
		const p = providerSelect.value as AuthoringProvider;
		const loadKey = `${p}|${currentBaseUrl() ?? ''}`;
		if (settings.open && configLoaded && loadedModelsKey !== loadKey && (keyInput.value || currentConfig.apiKey).trim()) {
			void loadModels(true);
		}
	});

	loadModelsBtn.addEventListener('click', () => void loadModels(false));

	saveConfigBtn.addEventListener('click', async () => {
		try {
			currentConfig = await send({
				type: 'save-authoring-config',
				config: {
					provider: providerSelect.value as AuthoringProvider,
					model: modelInput.value,
					apiKey: keyInput.value,
					baseUrl: baseUrlInput.value,
				},
			});
			configSaved = true;
			dirty.provider = true;
			dirty.model = true;
			dirty.apiKey = true;
			dirty.baseUrl = true;
			baseUrlInput.value = currentConfig.baseUrl ?? '';
			configStatus.textContent = currentConfig.apiKey ? 'Saved.' : 'Saved (no API key set).';
			refreshProviderBadge();
			if (currentConfig.apiKey) {
				settings.open = false;
				showToast(`Saved ${currentConfig.provider} provider settings.`, 'ok');
			}
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			configStatus.textContent = msg;
			showToast(msg, 'error');
		}
	});

	clearKeyBtn.addEventListener('click', async () => {
		const editGen = apiKeyEditGen;
		try {
			currentConfig = await send({ type: 'save-authoring-config', config: { apiKey: '' } });
			configSaved = true;
			dirty.apiKey = true;
			if (apiKeyEditGen === editGen) {
				keyInput.value = '';
			}
			configStatus.textContent = 'API key cleared.';
			refreshProviderBadge();
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			configStatus.textContent = msg;
			showToast(msg, 'error');
		}
	});

	const providerRow = el('div', undefined, 'row');
	providerRow.append(providerSelect, modelInput, modelList, keyInput, baseUrlInput, loadModelsBtn, saveConfigBtn, clearKeyBtn, configStatus);
	settings.append(providerRow);

	// Load saved provider config without clobbering fields already edited or saved by the user.
	void send({ type: 'authoring-config' })
		.then((loaded) => {
			if (!configSaved) {
				currentConfig = loaded;
			}
			if (!dirty.provider) {
				providerSelect.value = loaded.provider;
			}
			if (!dirty.model) {
				modelInput.value = loaded.model;
			}
			if (!dirty.apiKey) {
				keyInput.value = loaded.apiKey;
			}
			if (!dirty.baseUrl) {
				baseUrlInput.value = loaded.baseUrl ?? '';
			}
			configLoaded = true;
			refreshProviderBadge();
			if (settings.open && (keyInput.value || currentConfig.apiKey).trim()) {
				void loadModels(true);
			}
		})
		.catch(() => {
			configLoaded = true;
			refreshProviderBadge();
		});

	// Plain-English drafting composer + idea chips.
	const describeBox = el('div', undefined, 'describe-box');
	const draftLabel = el('label', 'Describe what you want');
	draftLabel.htmlFor = 'authoring-prompt';
	const draftHint = el('p', 'Plain English; Graft drafts a spec with objective checks you can review before building.', 'muted');
	draftHint.style.margin = '0 0 8px';

	const ideasRow = el('div', undefined, 'ideas');
	ideasRow.append(el('span', 'Try an idea:', 'muted'));
	const draftInput = el('textarea');
	draftInput.id = 'authoring-prompt';
	draftInput.rows = 3;
	draftInput.placeholder = 'Example: Group open tabs by site or list my bookmarks matching a search query in the side panel.';
	const ideaChips: HTMLButtonElement[] = [];
	for (const idea of BROWSER_IDEAS) {
		const chip = el('button', idea.label, 'idea-chip');
		chip.type = 'button';
		chip.addEventListener('click', () => {
			draftInput.value = idea.prompt;
			draftInput.dispatchEvent(new Event('input'));
			draftInput.focus();
		});
		ideaChips.push(chip);
		ideasRow.append(chip);
	}

	const draftBtn = el('button', 'Draft spec');
	draftBtn.type = 'button';
	const openManualBtn = el('button', 'Write spec manually', 'secondary');
	openManualBtn.type = 'button';
	const shortcutHint = el('span', 'Ctrl/⌘ + Enter to draft', 'muted');

	const describeActions = el('div', undefined, 'row');
	describeActions.style.justifyContent = 'space-between';
	const describeLeft = el('div', undefined, 'row');
	describeLeft.style.margin = '0';
	describeLeft.append(draftBtn, openManualBtn);
	describeActions.append(describeLeft, shortcutHint);

	describeBox.append(draftLabel, draftHint, ideasRow, draftInput, describeActions);

	const compileStatus = el('p', '', 'status');
	compileStatus.setAttribute('role', 'status');

	const clarifyHost = el('div');

	// Review area: hidden until drafted or opened manually.
	const reviewArea = el('div');
	reviewArea.hidden = true;

	const summaryCard = el('div', undefined, 'spec-summary');
	summaryCard.hidden = true;

	const editorWrap = el('div');
	editorWrap.hidden = true;

	const specEditorBox = el('div', undefined, 'spec-editor');
	const editorBar = el('div', undefined, 'spec-editor-bar');
	const specLabel = el('label', 'Spec (Markdown + YAML frontmatter)');
	specLabel.htmlFor = 'authoring-spec';
	specLabel.style.fontWeight = '600';
	const editorBadge = el('span', '', 'pill');
	editorBar.append(specLabel, editorBadge);

	const specInput = el('textarea', undefined, 'spec-textarea');
	specInput.id = 'authoring-spec';
	specInput.rows = 14;
	specInput.spellcheck = false;
	specInput.value = STARTER_SPEC;
	specEditorBox.append(editorBar, specInput);

	const validationBox = el('div', undefined, 'diagnostics-panel');
	editorWrap.append(specEditorBox, validationBox);

	const compileBtn = el('button', 'Compile & verify');
	compileBtn.type = 'button';
	const reviewActions = el('div', undefined, 'row');
	reviewActions.append(compileBtn);
	reviewArea.append(summaryCard, editorWrap, reviewActions);

	let hasSpec = false;
	let sourceVisible = false;
	let specValid = false;
	let compiling = false;
	let drafting = false;
	let draftGeneration = 0;
	let questionContext: { request: string; spec?: string } | null = null;
	let clarifyHandle: ClarifyingQuestionsHandle | null = null;

	const syncActionButtons = () => {
		const working = compiling || drafting;
		compileBtn.disabled = working || !specValid;
		draftBtn.disabled = working;
		openManualBtn.disabled = working;
		draftInput.disabled = working;
		specInput.disabled = working;
		for (const chip of ideaChips) {
			chip.disabled = working;
		}
		clarifyHandle?.setDisabled(working);
	};

	const clearQuestions = () => {
		clarifyHandle?.unmount();
		clarifyHandle = null;
		questionContext = null;
	};

	const showQuestions = (questions: ClarifyingQuestion[], context: { request: string; spec?: string }) => {
		clearQuestions();
		if (questions.length === 0) {
			return;
		}
		questionContext = context;
		clarifyHandle = mountClarifyingQuestions(clarifyHost, questions, {
			onSubmit: (answers) => void doDraft(answers),
			onDismiss: () => clearQuestions(),
		});
		clarifyHandle.setDisabled(compiling || drafting);
	};

	const updateVisibility = () => {
		reviewArea.hidden = !hasSpec;
		openManualBtn.hidden = hasSpec;
		ideasRow.hidden = hasSpec;
		draftBtn.className = hasSpec ? 'secondary' : '';
		draftBtn.textContent = hasSpec ? 'Re-draft spec' : 'Draft spec';
		editorWrap.hidden = !sourceVisible;
	};

	const renderSummary = (spec: Spec | undefined, surface: Surface) => {
		if (!spec) {
			summaryCard.hidden = true;
			return;
		}
		summaryCard.hidden = false;
		const head = el('div', undefined, 'spec-summary-head');
		const info = el('div');
		info.append(el('div', spec.title, 'spec-summary-title'));
		const slotTitle = surface.slots[spec.manifest.mount.slot]?.title ?? spec.manifest.mount.slot;
		info.append(el('div', `In ${slotTitle} · ${spec.manifest.id}`, 'muted'));
		const toggleBtn = el('button', sourceVisible ? 'Hide spec source' : 'Edit spec source', 'tertiary');
		toggleBtn.type = 'button';
		toggleBtn.addEventListener('click', () => {
			sourceVisible = !sourceVisible;
			updateVisibility();
			toggleBtn.textContent = sourceVisible ? 'Hide spec source' : 'Edit spec source';
		});
		head.append(info, toggleBtn);

		const parts: HTMLElement[] = [head];
		if (spec.manifest.permissions.length > 0) {
			const perms = el('div', undefined, 'spec-summary-perms');
			perms.append(el('span', 'Permissions:', 'muted'));
			for (const scope of spec.manifest.permissions) {
				perms.append(el('span', surface.scopes[scope]?.title ?? scope, 'pill'));
			}
			parts.push(perms);
		}
		if (spec.criteria.length > 0) {
			const critWrap = el('div');
			critWrap.append(el('div', 'What Graft will verify:', 'muted'));
			const ul = el('ul');
			for (const c of spec.criteria) {
				ul.append(el('li', c.text));
			}
			critWrap.append(ul);
			parts.push(critWrap);
		}
		summaryCard.replaceChildren(...parts);
	};

	const runValidation = async () => {
		try {
			const surface = await getChromeSurface();
			const result = validateSpec(specInput.value, { surface });
			renderSummary(result.spec, surface);
			const errorCount = result.diagnostics.filter((d) => d.severity === 'error').length;
			specEditorBox.className = errorCount > 0 ? 'spec-editor has-error' : 'spec-editor';
			specValid = result.ok;
			syncActionButtons();

			if (result.ok) {
				editorBadge.className = 'pill ok';
				editorBadge.textContent = 'Valid';
				validationBox.className = 'diagnostics-panel ok';
				validationBox.replaceChildren(el('span', `Valid spec (${result.spec?.manifest.id ?? ''}).`));
			} else {
				editorBadge.className = 'pill error';
				editorBadge.textContent = `${errorCount} ${errorCount === 1 ? 'error' : 'errors'}`;
				validationBox.className = 'diagnostics-panel error';
				const list = el('ul');
				for (const d of result.diagnostics) {
					list.append(el('li', `${d.line ? `Line ${d.line}: ` : ''}${d.message}`));
				}
				validationBox.replaceChildren(list);
			}
		} catch (error) {
			specValid = false;
			syncActionButtons();
			validationBox.className = 'diagnostics-panel error';
			validationBox.replaceChildren(el('span', error instanceof Error ? error.message : String(error)));
		}
	};

	draftInput.addEventListener('input', () => {
		draftGeneration++;
		clearQuestions();
	});

	specInput.addEventListener('input', () => {
		draftGeneration++;
		clearQuestions();
		void runValidation();
	});

	openManualBtn.addEventListener('click', () => {
		hasSpec = true;
		sourceVisible = true;
		updateVisibility();
		void runValidation();
		specInput.focus();
	});

	const doDraft = async (answers?: DraftAnswer[]) => {
		const isRefinement = Boolean(answers && answers.length > 0);
		const bound = isRefinement ? questionContext : null;
		const activeRequest = (bound?.request ?? draftInput.value).trim();
		if (!activeRequest && !isRefinement) {
			return;
		}
		if (!(keyInput.value || currentConfig.apiKey).trim()) {
			settings.open = true;
			const msg = 'Set an AI provider API key above before drafting.';
			compileStatus.className = 'status error';
			compileStatus.textContent = msg;
			showToast(msg, 'error');
			keyInput.focus();
			return;
		}
		const myGen = ++draftGeneration;
		const previousSource = bound?.spec;
		compileStatus.className = 'status';
		compileStatus.textContent = isRefinement ? 'Refining spec with your answers…' : 'Drafting spec…';
		drafting = true;
		if (!isRefinement) {
			clearQuestions();
		}
		syncActionButtons();
		try {
			const surface = await getChromeSurface();
			const baseUrl = currentBaseUrl();
			const model = createBrowserModel({
				provider: providerSelect.value as AuthoringProvider,
				model: modelInput.value || currentConfig.model,
				apiKey: keyInput.value || currentConfig.apiKey,
				...(baseUrl ? { baseUrl } : {}),
			});
			const drafted = await draftSpec({
				request: activeRequest || 'Refine the customization spec based on the clarifying answers.',
				surface,
				model,
				...(isRefinement ? { answers, ...(previousSource ? { previousSpec: previousSource } : {}) } : {}),
			});
			// Discard stale responses if the author edited inputs or started another draft while waiting.
			if (myGen !== draftGeneration) {
				compileStatus.className = 'status';
				compileStatus.textContent = '';
				return;
			}
			if (!drafted.ok) {
				const msg = drafted.errors.join(' ') || 'Could not draft a valid spec from that description.';
				if (!isRefinement) {
					if (drafted.spec) {
						specInput.value = drafted.spec;
						hasSpec = true;
						sourceVisible = true;
						updateVisibility();
						await runValidation();
					}
					showQuestions(drafted.clarifyingQuestions ?? [], {
						request: activeRequest,
						...(drafted.spec ? { spec: drafted.spec } : {}),
					});
				}
				compileStatus.className = 'status error';
				compileStatus.textContent = msg;
				showToast(msg, 'error');
				return;
			}
			const unchanged = isRefinement && Boolean(previousSource) && drafted.spec.trim() === previousSource!.trim();
			specInput.value = drafted.spec;
			hasSpec = true;
			sourceVisible = unchanged;
			updateVisibility();
			await runValidation();
			showQuestions(drafted.clarifyingQuestions, { request: activeRequest, spec: drafted.spec });
			if (unchanged) {
				const msg = 'The model returned the same spec unchanged. Review the spec source or edit your description if your answers were not applied.';
				compileStatus.className = 'status error';
				compileStatus.textContent = msg;
				showToast(msg, 'info');
			} else if (isRefinement) {
				const msg = 'Revised spec ready — review the summary below to confirm your answers before compiling.';
				compileStatus.className = 'status ok';
				compileStatus.textContent = msg;
				showToast(msg, 'ok');
			} else {
				compileStatus.className = 'status ok';
				compileStatus.textContent = 'Drafted. Review the summary below, then click Compile & verify.';
			}
		} catch (error) {
			if (myGen !== draftGeneration) {
				compileStatus.className = 'status';
				compileStatus.textContent = '';
				return;
			}
			const msg = error instanceof Error ? error.message : String(error);
			compileStatus.className = 'status error';
			compileStatus.textContent = msg;
			showToast(msg, 'error');
		} finally {
			drafting = false;
			syncActionButtons();
		}
	};

	draftBtn.addEventListener('click', () => void doDraft());
	draftInput.addEventListener('keydown', (event) => {
		if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !draftBtn.disabled) {
			event.preventDefault();
			void doDraft();
		}
	});

	compileBtn.addEventListener('click', async () => {
		if (compiling || drafting) {
			return;
		}
		if (!(keyInput.value || currentConfig.apiKey).trim()) {
			settings.open = true;
			const msg = 'Set an AI provider API key above before compiling.';
			compileStatus.className = 'status error';
			compileStatus.textContent = msg;
			showToast(msg, 'error');
			keyInput.focus();
			return;
		}
		compileStatus.className = 'status';
		compileStatus.textContent = 'Compiling and verifying in the in-memory Chrome sandbox…';
		compiling = true;
		syncActionButtons();
		try {
			const surface = await getChromeSurface();
			const baseUrl = currentBaseUrl();
			const model = createBrowserModel({
				provider: providerSelect.value as AuthoringProvider,
				model: modelInput.value || currentConfig.model,
				apiKey: keyInput.value || currentConfig.apiKey,
				...(baseUrl ? { baseUrl } : {}),
			});
			const result = await compileAndVerifyChromeSpec({
				source: specInput.value,
				surface,
				model,
				onEvent: (event) => {
					if (event.type === 'request') {
						compileStatus.textContent = `Attempt ${event.attempt}: generating ${event.purpose}…`;
					}
				},
			});
			if (!result.ok || !result.bundle) {
				const msg = result.problems.join(' ');
				compileStatus.className = 'status error';
				compileStatus.textContent = msg;
				showToast(msg, 'error');
				sourceVisible = true;
				updateVisibility();
				return;
			}
			const installed = await send({ type: 'install-bundle', bundle: result.bundle });
			const msg = `Verified and installed "${installed.title}" (${installed.id}). Review its checks above and click Approve.`;
			compileStatus.className = 'status ok';
			compileStatus.textContent = msg;
			showToast(msg, 'ok');
			await draw();
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			compileStatus.className = 'status error';
			compileStatus.textContent = msg;
			showToast(msg, 'error');
		} finally {
			compiling = false;
			syncActionButtons();
		}
	});

	authoringSpecLoader = (source: string, fromOrigin?: string) => {
		draftGeneration++;
		clearQuestions();
		specInput.value = source;
		hasSpec = true;
		sourceVisible = true;
		updateVisibility();
		void runValidation();
		const warn = fromOrigin
			? `Copied spec from ${fromOrigin}. Warning: user customizations compiled here apply across all tabs (not limited to ${fromOrigin}) and must be compiled and approved locally before running.`
			: 'Copied spec into the user customization editor. Review, compile, and approve it locally before running.';
		compileStatus.className = 'status';
		compileStatus.textContent = warn;
		showToast(warn, 'info');
		section.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
		specInput.focus();
	};

	section.append(settings, describeBox, clarifyHost, compileStatus, reviewArea);
	root.replaceChildren(section);
	updateVisibility();

	const focusAuthoring = () => {
		if (location.hash === '#author') {
			section.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
			draftInput.focus();
		}
	};
	focusAuthoring();
	window.addEventListener('hashchange', focusAuthoring);
}

function setupEnvironments(): void {
	const root = document.getElementById('environments');
	if (!root) {
		return;
	}
	const section = el('section');
	section.append(
		el('h2', 'Environments'),
		el('p', 'Typed execution environments available to approved page bridges. External environments are verified by Ed25519 challenge-response and empirical sandbox probes.', 'muted'),
	);

	const form = el('form');
	form.className = 'field';
	const label = el('label', 'Environment URL');
	label.htmlFor = 'env-pair-url';
	const row = el('div', undefined, 'row');
	const input = el('input');
	input.id = 'env-pair-url';
	input.type = 'url';
	input.required = true;
	input.placeholder = 'https://env.example.com, http://127.0.0.1:4495, or native://com.example.graft';
	input.style.flex = '1 1 280px';
	const submit = el('button', 'Pair environment');
	submit.type = 'submit';
	row.append(input, submit);
	form.append(label, row);

	let busy = false;
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		if (busy) {
			return;
		}
		const url = input.value.trim();
		if (!url) {
			return;
		}
		busy = true;
		const message = document.getElementById('message');
		if (message) {
			message.textContent = '';
			delete message.dataset.code;
		}
		const isNative = isNativeEnvironmentUrl(url);
		let parsedOrigin: string | undefined;
		if (!isNative) {
			try {
				parsedOrigin = new URL(url).origin;
			} catch {
				// Let background validation report the invalid URL.
			}
		}
		// Request optional permission synchronously before the first await to preserve user activation.
		const permReq = isNative
			? typeof browser.permissions?.request === 'function'
				? browser.permissions.request({ permissions: ['nativeMessaging'] })
				: Promise.resolve(false)
			: parsedOrigin
				? requestHostPermissionInGesture(parsedOrigin)
				: Promise.resolve(false);
		try {
			try {
				await permReq;
			} catch {
				// Proceed even if denied; CORS-enabled endpoints do not require host permission.
			}
			await send({ type: 'pair-environment', url });
			input.value = '';
			await draw();
		} catch (error) {
			if (message) {
				message.textContent = error instanceof Error ? error.message : String(error);
				if (error instanceof UiError) {
					message.dataset.code = error.code;
				}
			}
		} finally {
			busy = false;
		}
	});

	const list = el('div');
	list.id = 'environments-list';
	list.className = 'offer-list';
	list.append(el('p', 'Loading…', 'muted'));

	section.append(form, list);
	root.replaceChildren(section);
}

function boundaryPillClass(level: string): string {
	if (level === 'L1.5' || level === 'L1') {
		return 'pill ok';
	}
	if (level === 'not-earned') {
		return 'pill warn';
	}
	return 'pill error';
}

function drawEnvironments(loaded: ListedEnvironment[] | Error): void {
	const list = document.getElementById('environments-list');
	if (!list) {
		return;
	}
	if (loaded instanceof Error) {
		list.replaceChildren(el('p', loaded.message, 'error'));
		return;
	}
	if (loaded.length === 0) {
		list.replaceChildren(el('p', 'No environments available.', 'muted'));
		return;
	}

	const cards = loaded.map((env) => {
		const card = el('article', undefined, 'offer-card');
		card.dataset.environmentId = env.id;
		card.dataset.placement = env.kind;

		const head = el('div', undefined, 'offer-head');
		const title = el('span', env.label, 'offer-title');
		title.id = `env-title-${env.id}`;
		const badges = el('span', undefined, 'row');
		badges.style.margin = '0';
		badges.append(el('span', env.kind, 'pill'), ' ', el('span', env.boundary.level, boundaryPillClass(env.boundary.level)));
		head.append(title, ' ', badges);
		card.append(head, ' ');

		if (env.kind === 'fence') {
			card.append(el('p', 'Measured via sandbox-probe/1', 'muted'), ' ');
		} else if (env.builtIn) {
			card.append(el('p', 'Built-in browser extension capability gateway.', 'muted'), ' ');
		} else if (env.url) {
			card.append(el('p', env.url, 'offer-url'), ' ');
		}

		if (env.fingerprint) {
			// Render fingerprint exactly once on options.html (no duplicate in toast/#message/title).
			const fpRow = el('p', undefined, 'muted');
			fpRow.style.margin = '4px 0';
			const fpLabel = el('span', 'Fingerprint: ');
			const fpCode = el('code', env.fingerprint);
			fpRow.append(fpLabel, fpCode);
			card.append(fpRow);
		}

		const isTierX = env.kind === 'client-native' || env.boundary.level === 'not-earned';
		if (isTierX) {
			card.append(
				el(
					'p',
					`Warning: not-earned boundary (unsandboxed ${env.kind}, Tier X). This environment is not isolated by a verified sandbox.`,
					'offer-warning',
				),
			);
			if (env.tierXConfirmed) {
				card.append(el('p', 'Tier X execution confirmed.', 'muted'));
			}
		}

		const actions = el('div', undefined, 'row');
		if (isTierX && !env.builtIn && !env.tierXConfirmed) {
			actions.append(
				button('Confirm Tier X', `env-confirm-${env.id}`, () => send({ type: 'confirm-environment-tierx', id: env.id }), {
					describedBy: title.id,
				}),
			);
		}
		if (env.kind === 'fence' || !env.builtIn) {
			actions.append(
				button('Re-probe', `env-probe-${env.id}`, () => send({ type: 'probe-environment', id: env.id }), {
					secondary: true,
					describedBy: title.id,
				}),
			);
		}
		if (!env.builtIn) {
			actions.append(
				button('Remove', `env-remove-${env.id}`, () => send({ type: 'unpair-environment', id: env.id }), {
					secondary: true,
					describedBy: title.id,
				}),
			);
		}
		if (actions.childElementCount > 0) {
			card.append(actions);
		}
		return card;
	});

	list.replaceChildren(...cards);
}

/**
 * Redraws the page. Focus stays on whichever button has it when the
 * controls are replaced (read then, not before the replies came: it may have
 * moved meanwhile); `fallback` is the button that was pressed, focused again
 * only if focus fell to the page itself.
 */
const load = <M extends OptionsMessage>(message: M): Promise<OptionsReplies[M['type']] | Error> =>
	send(message).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));

let drawSeq = 0;
let storageTimer: ReturnType<typeof setTimeout> | undefined;
let unloading = false;
window.addEventListener('pagehide', () => {
	unloading = true;
	clearTimeout(storageTimer);
});

async function draw(fallback?: string): Promise<void> {
	if (unloading) {
		return;
	}
	clearTimeout(storageTimer);
	const mine = ++drawSeq;
	const hasSiteSurfacesHost = document.getElementById('site-surfaces') !== null;
	const hasEnvironmentsHost = document.getElementById('environments') !== null;
	const hasHealthHost = document.getElementById('health') !== null;
	const [list, activity, cacheStats, siteSurfaces, environments, health] = await Promise.all([
		load({ type: 'list' }),
		load({ type: 'activity' }),
		load({ type: 'build-cache-stats' }),
		hasSiteSurfacesHost ? load({ type: 'site-surfaces' }) : Promise.resolve<ListedSiteSurface[]>([]),
		hasEnvironmentsHost ? load({ type: 'environments' }) : Promise.resolve<ListedEnvironment[]>([]),
		hasHealthHost ? load({ type: 'health' }) : Promise.resolve<HealthReport | null>(null),
	]);
	if (unloading || mine !== drawSeq) {
		return;
	}
	// Read focus just before the controls are replaced, not before the replies were asked for: the person may have
	// moved it meanwhile. It stays on whichever button has it now; the pressed one gets it back only if focus is on
	// the page itself.
	const active = document.activeElement;
	const wanted = active instanceof HTMLButtonElement && active.dataset.key ? active.dataset.key : active === null || active === document.body ? fallback : undefined;
	drawSiteSurfaces(siteSurfaces);
	drawEnvironments(environments);
	drawCustomizations(list);
	drawActivity(activity);
	drawStorageCache(cacheStats);
	if (health !== null) {
		drawHealth(health);
	}
	const now = document.activeElement;
	if (wanted && (now === null || now === document.body || !now.isConnected)) {
		[...document.querySelectorAll<HTMLButtonElement>('button[data-key]')].find((b) => b.dataset.key === wanted)?.focus();
	}
}

browser.storage?.onChanged?.addListener((changes, area) => {
	if (unloading) {
		return;
	}
	if (
		(area === 'local' &&
			['customizations', 'previews', 'safeMode', 'triggers', 'triggersPaused', 'activity', 'runs', 'drift', 'buildCache', 'siteSurfaces', 'environments'].some((key) => key in changes)) ||
		(area === 'session' && ['sessionGrants', 'incognitoCustomizations', 'incognitoPreviews', 'incognitoActivity', 'incognitoSiteSurfaces'].some((key) => key in changes)) ||
		area === 'managed'
	) {
		clearTimeout(storageTimer);
		storageTimer = setTimeout(() => {
			if (!unloading) {
				void draw();
			}
		}, 150);
	}
});

// Register WebMCP tools when document.modelContext (or navigator.modelContext) is available.
const modelContext =
	(document as unknown as { modelContext?: ModelContext }).modelContext ??
	(navigator as unknown as { modelContext?: ModelContext }).modelContext;
registerWebMcpTools(modelContext, {
	getChromeSurface,
	listCustomizations: () => send({ type: 'list' }),
	getHealth: () => send({ type: 'health' }),
	installBundle: (bundle) => send({ type: 'install-bundle', bundle }),
	onChanged: () => draw(),
});

setupEnvironments();
setupInstallBundle();
setupAuthoring();
void draw();
void loadCompileOfferFromQuery();
