import { draftSpec, validateSpec, type ClarifyingQuestion, type DraftAnswer, type Spec, type Surface } from '@swissspidy/graft-core';
import { CHROME } from '../browser/surface.ts';
import { mountClarifyingQuestions, type ClarifyingQuestionsHandle } from './clarify.ts';
import { compileAndVerifyChromeSpec, createBrowserModel, DEFAULT_MODELS, listProviderModels, STARTER_SPEC } from './authoring.ts';
import type { ActivityReply, AuthoringConfig, AuthoringProvider, Listed, ListedTrigger, OptionsMessage, OptionsReplies, Reply, RunRecord } from './messages.ts';
import { registerWebMcpTools, type ModelContext } from './webmcp.ts';

/**
 * The options page: every customization the extension has, what it may do
 * in plain language (its permissions, and each check next to its
 * criterion), what it does on its own and when, and approving or revoking
 * it. Nothing is served or run before someone approves it here. Below,
 * installing verified bundles, writing and compiling new `host: chrome`
 * specs in-browser, and the activity log.
 */

async function send<M extends OptionsMessage>(message: M): Promise<OptionsReplies[M['type']]> {
	const reply = (await browser.runtime.sendMessage(message)) as Reply<OptionsReplies[M['type']]>;
	if (!reply.ok) {
		throw new Error(reply.error);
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
		try {
			await onClick();
		} catch (error) {
			message.textContent = (error as Error).message;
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
	const key = `${item.id}/preview`;
	box.append(
		preview.until
			? button('Stop the preview', key, () => send({ type: 'preview', id: item.id, on: false }), { secondary: true, describedBy: `customization-${index} ${text.id}` })
			: button('Preview', key, () => send({ type: 'preview', id: item.id, on: true }), { secondary: true, describedBy: `customization-${index} ${text.id}` }),
	);
	return box;
}

function drawSafeMode(on: boolean): void {
	const root = document.getElementById('safe-mode')!;
	const text = el(
		'p',
		on
			? 'Safe mode is on: no customization is shown, previewed or run. You can still approve, revoke and undo here.'
			: 'If a customization gets in your way, safe mode stops all of them at once, until you turn it off.',
		on ? 'status error' : 'muted',
	);
	text.id = 'safe-mode-status';
	root.replaceChildren(text, button(on ? 'Turn off safe mode' : 'Turn on safe mode', 'safe-mode', () => send({ type: 'safe-mode', on: !on }), { secondary: !on, describedBy: text.id }));
}

function drawCustomizations(loaded: Listed[] | Error): void {
	const root = document.getElementById('customizations')!;
	if (loaded instanceof Error) {
		root.replaceChildren(el('p', `Could not load the customizations: ${loaded.message}`, 'error'));
		root.firstElementChild!.setAttribute('role', 'alert');
		return;
	}
	const list = loaded;
	root.replaceChildren();
	if (list.length === 0) {
		root.append(el('p', 'No customizations.'));
		return;
	}
	list.forEach((item, index) => {
		const section = el('section');
		section.dataset.id = item.id;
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
		section.append(el('h3', 'It may'));
		if (item.origin) {
			section.append(
				el(
					'p',
					`Limited to ${item.origin}: it cannot see or change tabs, tab groups or bookmarks on other sites, and the site cannot read what is shown in the side panel.`,
					'muted',
				),
			);
		}
		const permissions = el('ul');
		item.permissions.forEach((p) => permissions.append(el('li', p.title)));
		section.append(permissions);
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
		const criteria = el('ul');
		for (const criterion of item.criteria) {
			const li = el('li', criterion.text);
			const checks = el('ul');
			criterion.checks.forEach((check) => checks.append(el('li', check)));
			li.append(checks);
			criteria.append(li);
		}
		section.append(criteria);
		if (item.preview) {
			section.append(drawPreview(item, index));
		}
		const approvedText = item.origin ? `Approved: shown in the side panel for ${item.origin}.` : 'Approved: shown in the app.';
		const status = el('p', item.approved ? (item.blocked ? `Approved, but not shown: ${item.blocked}` : approvedText) : 'Waiting for approval.', 'status');
		status.id = `customization-${index}-status`;
		// Every section has the same button labels: which customization it is for, and its state, describe it.
		section.append(
			status,
			button(
				item.approved ? 'Revoke' : 'Approve',
				`${item.id}/approval`,
				() =>
					send(
						item.approved
							? { type: 'revoke', id: item.id }
							: { type: 'approve', id: item.id, specHash: item.specHash, ...(item.buildHash ? { buildHash: item.buildHash } : {}) },
					),
				{ describedBy: `${heading.id} ${status.id}` },
			),
		);
		if (item.from !== 'packaged') {
			section.append(
				button('Remove', `${item.id}/remove`, () => send({ type: 'remove', id: item.id }), { secondary: true, describedBy: heading.id }),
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
	drawSafeMode(reply.safeMode);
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
		const who = entry.source.kind === 'trigger' ? `on its own (${entry.source.trigger})` : entry.source.kind === 'undo' ? 'undone by you' : 'by you';
		const outcome = entry.outcome === 'ok' ? '' : entry.outcome === 'refused' ? ` Refused: ${entry.error ?? entry.code}` : ` Failed: ${entry.error ?? entry.code}`;
		const siteNote = entry.customization.startsWith('site:') && entry.origin ? ` On ${entry.origin}.` : '';
		const text = el('span', `${time(entry.at)}, ${entry.title}, ${who}: ${entry.text}.${siteNote}${outcome}`);
		text.id = `entry-${entry.id}`;
		li.append(text);
		if (entry.undo?.done) {
			li.append(el('span', ` Undone ${time(entry.undo.done)}.`, 'muted'));
		} else if (entry.undo?.error) {
			li.append(el('span', ` Undoing it failed: ${entry.undo.error}`, 'error'));
		}
		if (entry.canUndo) {
			li.append(' ', button('Undo', `undo/${entry.id}`, () => send({ type: 'undo', entry: entry.id }), { secondary: true, describedBy: text.id }));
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

	const configStatus = el('span', '', 'muted');
	const loadModelsBtn = el('button', 'Load models', 'secondary');
	loadModelsBtn.type = 'button';
	const saveConfigBtn = el('button', 'Save provider', 'secondary');
	saveConfigBtn.type = 'button';
	const clearKeyBtn = el('button', 'Clear key', 'secondary');
	clearKeyBtn.type = 'button';

	let currentConfig: AuthoringConfig = { provider: 'gemini', model: DEFAULT_MODELS.gemini, apiKey: '' };
	let loadedModelsForProvider: AuthoringProvider | null = null;
	let modelLoadToken = 0;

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
			const models = await listProviderModels(provider, apiKey);
			if (token !== modelLoadToken || providerSelect.value !== provider) {
				return;
			}
			populateModelList(models);
			loadedModelsForProvider = provider;
			if (!silent) {
				configStatus.textContent = models.length > 0 ? `Loaded ${models.length} models.` : 'No models returned.';
			}
		} catch (error) {
			if (token !== modelLoadToken || providerSelect.value !== provider) {
				return;
			}
			if (!silent) {
				const msg = error instanceof Error ? error.message : String(error);
				configStatus.textContent = msg;
				showToast(msg, 'error');
			}
		} finally {
			if (token === modelLoadToken && providerSelect.value === provider) {
				loadModelsBtn.disabled = false;
			}
		}
	};

	const refreshProviderBadge = () => {
		const hasKey = Boolean((keyInput.value || currentConfig.apiKey).trim());
		providerBadge.className = hasKey ? 'pill ok' : 'pill warn';
		providerBadge.textContent = hasKey ? `${providerSelect.value} · configured` : 'API key needed for AI drafting';
	};
	keyInput.addEventListener('input', refreshProviderBadge);

	providerSelect.addEventListener('change', () => {
		const p = providerSelect.value as AuthoringProvider;
		modelLoadToken++;
		loadModelsBtn.disabled = false;
		configStatus.textContent = '';
		modelInput.placeholder = DEFAULT_MODELS[p];
		if (!modelInput.value || Object.values(DEFAULT_MODELS).includes(modelInput.value)) {
			modelInput.value = DEFAULT_MODELS[p];
		}
		if (loadedModelsForProvider !== p) {
			loadedModelsForProvider = null;
			populateModelList([]);
		}
		refreshProviderBadge();
	});

	settings.addEventListener('toggle', () => {
		const p = providerSelect.value as AuthoringProvider;
		if (settings.open && loadedModelsForProvider !== p && (keyInput.value || currentConfig.apiKey).trim()) {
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
				},
			});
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
		keyInput.value = '';
		currentConfig = await send({ type: 'save-authoring-config', config: { apiKey: '' } });
		configStatus.textContent = 'API key cleared.';
		refreshProviderBadge();
	});

	const providerRow = el('div', undefined, 'row');
	providerRow.append(providerSelect, modelInput, modelList, keyInput, loadModelsBtn, saveConfigBtn, clearKeyBtn, configStatus);
	settings.append(providerRow);

	// Load saved provider config.
	void send({ type: 'authoring-config' })
		.then((loaded) => {
			currentConfig = loaded;
			providerSelect.value = loaded.provider;
			modelInput.value = loaded.model;
			keyInput.value = loaded.apiKey;
			refreshProviderBadge();
			if (settings.open && loaded.apiKey.trim()) {
				void loadModels(true);
			}
		})
		.catch(() => {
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
			const model = createBrowserModel({
				provider: providerSelect.value as AuthoringProvider,
				model: modelInput.value || currentConfig.model,
				apiKey: keyInput.value || currentConfig.apiKey,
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
			const model = createBrowserModel({
				provider: providerSelect.value as AuthoringProvider,
				model: modelInput.value || currentConfig.model,
				apiKey: keyInput.value || currentConfig.apiKey,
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

async function draw(fallback?: string): Promise<void> {
	clearTimeout(storageTimer);
	const mine = ++drawSeq;
	const [list, activity] = await Promise.all([load({ type: 'list' }), load({ type: 'activity' })]);
	if (mine !== drawSeq) {
		return;
	}
	// Read focus just before the controls are replaced, not before the replies were asked for: the person may have
	// moved it meanwhile. It stays on whichever button has it now; the pressed one gets it back only if focus is on
	// the page itself.
	const active = document.activeElement;
	const wanted = active instanceof HTMLButtonElement && active.dataset.key ? active.dataset.key : active === null || active === document.body ? fallback : undefined;
	drawCustomizations(list);
	drawActivity(activity);
	const now = document.activeElement;
	if (wanted && (now === null || now === document.body || !now.isConnected)) {
		[...document.querySelectorAll<HTMLButtonElement>('button[data-key]')].find((b) => b.dataset.key === wanted)?.focus();
	}
}

browser.storage?.onChanged?.addListener((changes, area) => {
	if (area === 'local' && ['customizations', 'previews', 'safeMode', 'activity', 'runs'].some((key) => key in changes)) {
		clearTimeout(storageTimer);
		storageTimer = setTimeout(() => {
			void draw();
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
	installBundle: (bundle) => send({ type: 'install-bundle', bundle }),
	onChanged: () => draw(),
});

setupInstallBundle();
setupAuthoring();
void draw();
