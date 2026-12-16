import { setSchemaEngine, validateSpec, type Surface } from '@swissspidy/graft-core';
import { cfworkerEngine } from '@swissspidy/graft-core/cfworker';
import { CHROME } from '../browser/surface.ts';
import { compileAndVerifyChromeSpec, createBrowserModel, DEFAULT_MODELS, draftSpecFromDescription, STARTER_SPEC } from './authoring.ts';
import type { ActivityReply, AuthoringConfig, AuthoringProvider, Listed, ListedTrigger, OptionsMessage, Reply, RunRecord } from './messages.ts';
import { registerWebMcpTools, type ModelContext } from './webmcp.ts';

/**
 * The options page: every customization the extension has, what it may do
 * in plain language (its permissions, and each check next to its
 * criterion), what it does on its own and when, and approving or revoking
 * it. Nothing is served or run before someone approves it here. Below,
 * installing verified bundles, writing and compiling new `host: chrome`
 * specs in-browser, and the activity log.
 */

setSchemaEngine(cfworkerEngine());

async function send<T>(message: OptionsMessage): Promise<T> {
	const reply = (await chrome.runtime.sendMessage(message)) as Reply<T>;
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
		const fromLabel = item.from === 'packaged' ? 'shipped with the extension' : item.from === 'user' ? 'installed by you' : item.from;
		section.append(heading, el('p', `In ${item.slot}. From: ${fromLabel}.`));
		section.append(el('h3', 'It may'));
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
		section.append(el('h3', 'Checked before it was shipped'));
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
		const status = el('p', item.approved ? (item.blocked ? `Approved, but not shown: ${item.blocked}` : 'Approved: shown in the app.') : 'Waiting for approval.', 'status');
		status.id = `customization-${index}-status`;
		// Every section has the same button labels: which customization it is for, and its state, describe it.
		section.append(
			status,
			button(
				item.approved ? 'Revoke' : 'Approve',
				`${item.id}/approval`,
				() => send(item.approved ? { type: 'revoke', id: item.id } : { type: 'approve', id: item.id, specHash: item.specHash }),
				{ describedBy: `${heading.id} ${status.id}` },
			),
		);
		if (item.from === 'user') {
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
		const text = el('span', `${time(entry.at)}, ${entry.title}, ${who}: ${entry.text}.${outcome}`);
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
		const surfaces = await send<Surface[]>({ type: 'surfaces' });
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
			const installed = await send<{ id: string; title: string }>({ type: 'install-bundle', bundle: input.value });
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

function setupAuthoring(): void {
	const root = document.getElementById('authoring');
	if (!root) {
		return;
	}
	const section = el('section');
	section.append(
		el('h2', 'Write a customization'),
		el('p', 'Write a Markdown spec for your browser (host: chrome), validate it live, or configure an AI provider key to draft and compile it in-browser.', 'muted'),
	);

	// Provider settings (stored in chrome.storage.local, never exposed to web pages).
	const settings = el('details');
	settings.append(el('summary', 'Provider settings (API key stays in local extension storage)'));
	const providerSelect = el('select');
	providerSelect.id = 'authoring-provider';
	for (const p of ['gemini', 'anthropic', 'openai'] as const) {
		const opt = el('option', p);
		opt.value = p;
		providerSelect.append(opt);
	}
	const modelInput = el('input');
	modelInput.id = 'authoring-model';
	modelInput.type = 'text';
	modelInput.placeholder = DEFAULT_MODELS.gemini;
	const keyInput = el('input');
	keyInput.id = 'authoring-key';
	keyInput.type = 'password';
	keyInput.placeholder = 'API key';
	keyInput.autocomplete = 'off';

	const configStatus = el('span', '', 'muted');
	const saveConfigBtn = el('button', 'Save provider', 'secondary');
	saveConfigBtn.type = 'button';
	const clearKeyBtn = el('button', 'Clear key', 'secondary');
	clearKeyBtn.type = 'button';

	let currentConfig: AuthoringConfig = { provider: 'gemini', model: DEFAULT_MODELS.gemini, apiKey: '' };

	providerSelect.addEventListener('change', () => {
		const p = providerSelect.value as AuthoringProvider;
		modelInput.placeholder = DEFAULT_MODELS[p];
		if (!modelInput.value || Object.values(DEFAULT_MODELS).includes(modelInput.value)) {
			modelInput.value = DEFAULT_MODELS[p];
		}
	});

	saveConfigBtn.addEventListener('click', async () => {
		try {
			currentConfig = await send<AuthoringConfig>({
				type: 'save-authoring-config',
				config: {
					provider: providerSelect.value as AuthoringProvider,
					model: modelInput.value,
					apiKey: keyInput.value,
				},
			});
			configStatus.textContent = currentConfig.apiKey ? 'Saved.' : 'Saved (no API key set).';
		} catch (error) {
			configStatus.textContent = error instanceof Error ? error.message : String(error);
		}
	});

	clearKeyBtn.addEventListener('click', async () => {
		keyInput.value = '';
		currentConfig = await send<AuthoringConfig>({ type: 'save-authoring-config', config: { apiKey: '' } });
		configStatus.textContent = 'API key cleared.';
	});

	const providerRow = el('div', undefined, 'row');
	providerRow.append(providerSelect, modelInput, keyInput, saveConfigBtn, clearKeyBtn, configStatus);
	settings.append(providerRow);

	// Load saved provider config.
	void send<AuthoringConfig>({ type: 'authoring-config' })
		.then((loaded) => {
			currentConfig = loaded;
			providerSelect.value = loaded.provider;
			modelInput.value = loaded.model;
			keyInput.value = loaded.apiKey;
		})
		.catch(() => {});

	// Plain-English drafting.
	const draftField = el('div', undefined, 'field');
	const draftLabel = el('label', 'Describe what you want');
	draftLabel.htmlFor = 'authoring-prompt';
	const draftInput = el('textarea');
	draftInput.id = 'authoring-prompt';
	draftInput.rows = 2;
	draftInput.placeholder = 'Example: Group open tabs by site or list my bookmarks matching a search query in the side panel.';
	draftField.append(draftLabel, draftInput);

	const draftBtn = el('button', 'Draft from plain English', 'secondary');
	draftBtn.type = 'button';

	// Spec Markdown editor + live validation.
	const specField = el('div', undefined, 'field');
	const specLabel = el('label', 'Spec Markdown (host: chrome)');
	specLabel.htmlFor = 'authoring-spec';
	const specInput = el('textarea');
	specInput.id = 'authoring-spec';
	specInput.rows = 12;
	specInput.value = STARTER_SPEC;
	specField.append(specLabel, specInput);

	const validationBox = el('div');
	const compileStatus = el('p', '', 'status');
	compileStatus.setAttribute('role', 'status');

	const runValidation = async () => {
		try {
			const surface = await getChromeSurface();
			const result = validateSpec(specInput.value, { surface });
			if (result.ok) {
				validationBox.replaceChildren(el('p', `Valid spec (${result.spec?.manifest.id ?? ''}).`, 'ok'));
			} else {
				const list = el('ul', undefined, 'error');
				for (const d of result.diagnostics) {
					list.append(el('li', `${d.severity}: ${d.message}`));
				}
				validationBox.replaceChildren(list);
			}
		} catch (error) {
			validationBox.replaceChildren(el('p', error instanceof Error ? error.message : String(error), 'error'));
		}
	};

	specInput.addEventListener('input', () => {
		void runValidation();
	});

	draftBtn.addEventListener('click', async () => {
		compileStatus.className = 'status';
		compileStatus.textContent = 'Drafting spec…';
		try {
			const surface = await getChromeSurface();
			const model = createBrowserModel({
				provider: providerSelect.value as AuthoringProvider,
				model: modelInput.value || currentConfig.model,
				apiKey: keyInput.value || currentConfig.apiKey,
			});
			const markdown = await draftSpecFromDescription(draftInput.value, surface, model);
			specInput.value = markdown;
			await runValidation();
			compileStatus.className = 'status ok';
			compileStatus.textContent = 'Drafted. Review the spec and criteria below, then click Compile & verify.';
		} catch (error) {
			compileStatus.className = 'status error';
			compileStatus.textContent = error instanceof Error ? error.message : String(error);
		}
	});

	const compileBtn = el('button', 'Compile & verify');
	compileBtn.type = 'button';
	compileBtn.addEventListener('click', async () => {
		compileStatus.className = 'status';
		compileStatus.textContent = 'Compiling and verifying in the in-memory Chrome sandbox…';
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
				compileStatus.className = 'status error';
				compileStatus.textContent = result.problems.join(' ');
				return;
			}
			const installed = await send<{ id: string; title: string }>({ type: 'install-bundle', bundle: result.bundle });
			compileStatus.className = 'status ok';
			compileStatus.textContent = `Verified and installed "${installed.title}" (${installed.id}). Review its checks above and click Approve.`;
			await draw();
		} catch (error) {
			compileStatus.className = 'status error';
			compileStatus.textContent = error instanceof Error ? error.message : String(error);
		}
	});

	const actions = el('div', undefined, 'row');
	actions.append(draftBtn, compileBtn);

	section.append(settings, draftField, specField, validationBox, actions, compileStatus);
	root.replaceChildren(section);
	void runValidation();
}

/**
 * Redraws the page. Focus stays on whichever button has it when the
 * controls are replaced (read then, not before the replies came: it may have
 * moved meanwhile); `fallback` is the button that was pressed, focused again
 * only if focus fell to the page itself.
 */
const load = <T>(message: OptionsMessage): Promise<T | Error> => send<T>(message).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));

async function draw(fallback?: string): Promise<void> {
	const [list, activity] = await Promise.all([load<Listed[]>({ type: 'list' }), load<ActivityReply>({ type: 'activity' })]);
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

// Register WebMCP tools when document.modelContext (or navigator.modelContext) is available.
const modelContext =
	(document as unknown as { modelContext?: ModelContext }).modelContext ??
	(navigator as unknown as { modelContext?: ModelContext }).modelContext;
registerWebMcpTools(modelContext, {
	getChromeSurface,
	listCustomizations: () => send<Listed[]>({ type: 'list' }),
	installBundle: (bundle) => send<{ id: string; title: string }>({ type: 'install-bundle', bundle }),
	onChanged: () => draw(),
});

setupInstallBundle();
setupAuthoring();
void draw();
