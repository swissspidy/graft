import {
	activateStagedFork,
	decodeShareableBundle,
	encodeShareableBundle,
	exportBundle,
	forkCustomization,
	importBundle,
	inspectBundle,
	mountSlot,
	SHAREABLE_BUNDLE_HASH_KEY,
	type StagedFork,
} from '../../adapter/src/index.ts';
import { createDemoRuntime, runDemoConcurrencyCheck } from './shared.ts';

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	attrs: Record<string, string> = {},
	text?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		node.setAttribute(k, v);
	}
	if (text !== undefined) {
		node.textContent = text;
	}
	return node;
}

async function boot() {
	const appRoot = document.getElementById('app');
	if (!appRoot) {
		return;
	}

	const runtime = await createDemoRuntime();
	const { host } = runtime;
	let stagedFork: StagedFork | null = null;

	const layout = el('div', { class: 'layout', 'data-testid': 'graft-host-ready' });

	// Top bar
	const topbar = el('header', { class: 'topbar' });
	const titleWrap = el('div');
	titleWrap.append(el('h1', {}, 'Graft Standalone Web Host — Vanilla Shadow DOM Demo'));
	const subtitle = el('p', { class: 'subtitle' });
	subtitle.append('Pure DOM APIs + open Shadow DOM (');
	subtitle.append(el('a', { href: '../' }, 'Open React view'));
	subtitle.append(')');
	titleWrap.append(subtitle);

	const controls = el('div', { class: 'controls' });

	const roleLabel = el('label', {}, 'Viewer role: ');
	const roleSelect = el('select', { 'data-testid': 'viewer-role-select' });
	for (const role of ['viewer', 'member', 'admin']) {
		const opt = el('option', { value: role }, role);
		if (role === (host.getViewer().roles[0] ?? 'member')) {
			opt.selected = true;
		}
		roleSelect.append(opt);
	}
	roleSelect.addEventListener('change', () => {
		host.setViewer({ id: 'demo-user', roles: [roleSelect.value] });
	});
	roleLabel.append(roleSelect);
	controls.append(roleLabel);

	const safeLabel = el('label', { class: 'toggle' });
	const safeToggle = el('input', { type: 'checkbox', 'data-testid': 'safe-mode-toggle' });
	safeToggle.checked = host.isSafeMode();
	safeToggle.addEventListener('change', () => {
		host.setSafeMode(safeToggle.checked);
	});
	safeLabel.append(safeToggle, 'Safe Mode');
	controls.append(safeLabel);

	const aiLabel = el('label', { class: 'toggle' });
	const aiToggle = el('input', { type: 'checkbox', 'data-testid': 'ai-allowance-toggle' });
	aiToggle.checked = host.getAiAllowance().enabled;
	aiToggle.addEventListener('change', () => {
		host.setAiAllowance(aiToggle.checked ? { enabled: true, maxCalls: 3 } : { enabled: false, maxCalls: 0 });
	});
	aiLabel.append(aiToggle, 'AI Allowance (max 3 calls)');
	controls.append(aiLabel);

	topbar.append(titleWrap, controls);
	layout.append(topbar);

	// In-app task controls
	const taskPanel = el('section', { class: 'panel' });
	taskPanel.append(el('h2', {}, 'In-App Task Board Controls (Cross-Tab BroadcastChannel)'));
	const taskForm = el('div', { class: 'inline-form' });
	const taskInput = el('input', {
		type: 'text',
		'data-testid': 'add-task-input',
		placeholder: 'New task title...',
	});
	const addTaskBtn = el('button', { type: 'button', 'data-testid': 'add-task-button' }, 'Add Task');
	const taskMeta = el('p', { class: 'meta' });
	const handleAddTask = async () => {
		const trimmed = taskInput.value.trim();
		if (!trimmed) {
			return;
		}
		try {
			await runtime.addTask(trimmed);
			if (taskInput.value.trim() === trimmed) {
				taskInput.value = '';
			}
		} catch {
			// Ignore transient write errors in demo controls.
		}
	};
	addTaskBtn.addEventListener('click', () => {
		void handleAddTask();
	});
	taskInput.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') {
			void handleAddTask();
		}
	});
	taskForm.append(taskInput, addTaskBtn);
	taskPanel.append(taskForm, taskMeta);
	layout.append(taskPanel);

	// Slots grid
	const slotsGrid = el('div', { class: 'grid' });
	const sidebarPanel = el('section', { class: 'panel' });
	sidebarPanel.append(el('h2', {}, 'Slot: board.sidebar (Shadow DOM)'));
	const sidebarSlotEl = el('div', { 'data-testid': 'slot-board-sidebar' });
	sidebarPanel.append(sidebarSlotEl);

	const workspacePanel = el('section', { class: 'panel' });
	workspacePanel.append(el('h2', {}, 'Slot: workspace.panel (Shadow DOM)'));
	const workspaceSlotEl = el('div', { 'data-testid': 'slot-workspace-panel' });
	workspacePanel.append(workspaceSlotEl);

	slotsGrid.append(sidebarPanel, workspacePanel);
	layout.append(slotsGrid);

	// Try & Remix panel
	const remixPanel = el('section', { class: 'panel' });
	remixPanel.append(el('h2', {}, 'Try & Remix / Fork (Zero-Network ContractSandbox)'));
	const remixButtons = el('div', { class: 'button-row' });
	const exportBtn = el('button', { type: 'button', 'data-testid': 'remix-export-button' }, 'Export Bundle');
	const forkBtn = el('button', { type: 'button', 'data-testid': 'remix-fork-button' }, 'Fork Locally');
	const verifyBtn = el('button', { type: 'button', 'data-testid': 'remix-verify-button' }, 'Verify in Sandbox');
	const activateBtn = el('button', { type: 'button', 'data-testid': 'remix-activate-button' }, 'Approve & Activate');
	const shareBtn = el('button', { type: 'button', 'data-testid': 'remix-share-link-button' }, 'Copy Fork Link');
	remixButtons.append(exportBtn, forkBtn, verifyBtn, activateBtn, shareBtn);

	const reviewCard = el('div', { 'data-testid': 'remix-review-card', class: 'status-box' });
	reviewCard.hidden = true;

	const renderReviewCard = () => {
		reviewCard.textContent = '';
		if (!stagedFork?.ok || !stagedFork.inspection) {
			reviewCard.hidden = true;
			return;
		}
		const insp = stagedFork.inspection;
		reviewCard.hidden = false;
		reviewCard.append(el('strong', {}, `Review staged bundle: ${insp.title}`), ` (${insp.specId} → `);
		reviewCard.append(el('code', {}, insp.slot), ')');
		reviewCard.append(el('br'));
		const parts = [
			`Checks: ${stagedFork.verification?.results.length ?? 0} passed in ContractSandbox`,
			`Scopes: ${insp.requestedScopes.length > 0 ? insp.requestedScopes.join(', ') : 'none'}`,
		];
		if (insp.aiCapabilities.length > 0) {
			parts.push(`AI capabilities: ${insp.aiCapabilities.join(', ')}`);
		}
		if (insp.upstream.forked) {
			parts.push(`Forked from: ${insp.upstream.forkedHash?.slice(0, 19) ?? 'unknown'}…`);
		}
		reviewCard.append(parts.join(' · '));
	};

	const setStaged = (next: StagedFork | null) => {
		stagedFork = next;
		renderReviewCard();
	};

	const remixTextarea = el('textarea', {
		'data-testid': 'remix-json-textarea',
		rows: '8',
		placeholder: 'Exported or pasted CustomizationBundle JSON...',
	});
	const remixStatus = el(
		'p',
		{ 'data-testid': 'remix-status', class: 'status-box' },
		'Ready to export, fork, verify, or activate a bundle.',
	);
	remixPanel.append(remixButtons, reviewCard, remixTextarea, remixStatus);
	layout.append(remixPanel);

	let editorRev = 0;
	remixTextarea.addEventListener('input', () => {
		editorRev += 1;
		setStaged(null);
	});

	const loadFromHash = async () => {
		const hash = window.location.hash;
		if (!hash || !hash.includes(`${SHAREABLE_BUNDLE_HASH_KEY}=`)) {
			return;
		}
		const rev = ++editorRev;
		const decoded = decodeShareableBundle(hash);
		if (!decoded.ok || !decoded.bundle || !decoded.json) {
			if (editorRev !== rev) {
				return;
			}
			setStaged(null);
			const codes = decoded.diagnostics.map((d) => d.code).join(', ');
			remixStatus.textContent = `Shared link rejected [${codes}]: ${decoded.diagnostics.map((d) => d.message).join('; ')}`;
			return;
		}
		setStaged(null);
		remixTextarea.value = JSON.stringify(decoded.bundle, null, 2);
		remixStatus.textContent = 'Verifying shared bundle in ContractSandbox...';
		try {
			const result = await importBundle(host.surface, decoded.bundle);
			if (editorRev !== rev) {
				return;
			}
			if (!result.ok || !result.bundle || !result.verification || !result.build) {
				setStaged(null);
				const codes = result.diagnostics.map((d) => d.code).join(', ');
				remixStatus.textContent = `Shared link failed sandbox verification [${codes}]: ${result.diagnostics.map((d) => d.message).join('; ')}`;
				return;
			}
			const inspection = inspectBundle(host.surface, result.bundle, host.get(result.bundle.spec.manifest.id));
			setStaged({
				ok: true,
				bundle: result.bundle,
				build: result.build,
				spec: result.spec,
				verification: result.verification,
				inspection,
				diagnostics: result.diagnostics,
				staged: true,
			});
			remixStatus.textContent = `Loaded shared bundle "${inspection.title}" from URL — verified in ContractSandbox (${result.verification.results.length} check(s) passed). Review permissions below and click Approve & Activate.`;
		} catch (error) {
			if (editorRev !== rev) {
				return;
			}
			setStaged(null);
			remixStatus.textContent = `Shared link failed inspection: ${error instanceof Error ? error.message : String(error)}`;
		}
	};
	void loadFromHash();
	window.addEventListener('hashchange', () => {
		void loadFromHash();
	});

	exportBtn.addEventListener('click', async () => {
		const rev = ++editorRev;
		setStaged(null);
		const bundle = await exportBundle(host, 'live-task-queue');
		if (editorRev !== rev) {
			return;
		}
		remixTextarea.value = JSON.stringify(bundle, null, 2);
		remixStatus.textContent = `Exported bundle for "${bundle.spec.manifest.id}" (hash: ${bundle.spec.hash.slice(0, 19)}…).`;
	});

	forkBtn.addEventListener('click', async () => {
		let sourceInput: string | Parameters<typeof forkCustomization>[1] = 'live-task-queue';
		if (remixTextarea.value.trim().length > 0) {
			try {
				sourceInput = JSON.parse(remixTextarea.value) as Parameters<typeof forkCustomization>[1];
			} catch {
				remixStatus.textContent = 'Error [bundle-invalid-json]: Cannot fork invalid JSON.';
				return;
			}
		}
		const rev = ++editorRev;
		const forked = await forkCustomization(host, sourceInput, {
			id: 'live-task-queue-remix',
			title: 'Live Task Queue (Remix)',
		});
		if (editorRev !== rev) {
			return;
		}
		setStaged(forked);
		remixTextarea.value = JSON.stringify(forked.bundle, null, 2);
		if (!forked.ok) {
			const codes = forked.diagnostics.map((d) => d.code).join(', ');
			remixStatus.textContent = `Fork failed [${codes}]: ${forked.diagnostics.map((d) => d.message).join('; ')}`;
			return;
		}
		const fromHash = forked.bundle.provenance?.forkedFrom?.hash ?? 'unknown';
		const scopes = forked.inspection?.requestedScopes.join(', ') ?? 'none';
		remixStatus.textContent = `Staged local fork "${forked.bundle.spec.manifest.id}" (not active yet). forkedFrom=${fromHash}; scopes=[${scopes}].`;
	});

	verifyBtn.addEventListener('click', async () => {
		if (!remixTextarea.value.trim()) {
			remixStatus.textContent = 'Paste or export a bundle JSON first.';
			return;
		}
		const rev = editorRev;
		try {
			const result = await importBundle(host.surface, remixTextarea.value);
			if (editorRev !== rev) {
				return;
			}
			if (!result.ok || !result.bundle || !result.verification || !result.build) {
				setStaged(null);
				const codes = result.diagnostics.map((d) => d.code).join(', ');
				remixStatus.textContent = `Verification failed [${codes}]: ${result.diagnostics.map((d) => d.message).join('; ')}`;
				return;
			}
			const inspection = inspectBundle(host.surface, result.bundle, host.get(result.bundle.spec.manifest.id));
			setStaged({
				ok: true,
				bundle: result.bundle,
				build: result.build,
				spec: result.spec,
				verification: result.verification,
				inspection,
				diagnostics: result.diagnostics,
				staged: true,
			});
			remixStatus.textContent = `Verified in ContractSandbox (${result.verification.results.length} check(s) passed). Scopes: [${inspection.requestedScopes.join(', ')}].`;
		} catch (error) {
			if (editorRev !== rev) {
				return;
			}
			setStaged(null);
			remixStatus.textContent = `Verification failed: ${error instanceof Error ? error.message : String(error)}`;
		}
	});

	activateBtn.addEventListener('click', async () => {
		if (!stagedFork || !stagedFork.ok) {
			remixStatus.textContent = 'Cannot activate [remix-not-verified]: verify or fork a valid bundle first.';
			return;
		}
		const requiredScopes = stagedFork.inspection?.requestedScopes ?? [];
		const activated = await activateStagedFork(host, stagedFork, {
			approvedScopes: requiredScopes,
		});
		if (!activated.ok || !activated.customization) {
			const codes = activated.diagnostics.map((d) => d.code).join(', ');
			remixStatus.textContent = `Activation refused [${codes}]: ${activated.diagnostics.map((d) => d.message).join('; ')}`;
			return;
		}
		remixStatus.textContent = `Activated "${activated.customization.id}" v${activated.customization.version} (provenance forkedFrom=${activated.customization.provenance?.forkedFrom?.hash ?? 'none'}).`;
	});

	shareBtn.addEventListener('click', async () => {
		const rev = ++editorRev;
		try {
			let bundleToShare = stagedFork?.ok ? stagedFork.bundle : undefined;
			if (!bundleToShare) {
				if (remixTextarea.value.trim().length > 0) {
					bundleToShare = JSON.parse(remixTextarea.value) as Parameters<typeof encodeShareableBundle>[0];
				} else {
					const forked = await forkCustomization(host, 'live-task-queue', {
						id: 'live-task-queue-remix',
						title: 'Live Task Queue (Remix)',
					});
					if (editorRev !== rev) {
						return;
					}
					if (!forked.ok) {
						remixStatus.textContent = `Cannot build share link: ${forked.diagnostics.map((d) => d.message).join('; ')}`;
						return;
					}
					setStaged(forked);
					remixTextarea.value = JSON.stringify(forked.bundle, null, 2);
					bundleToShare = forked.bundle;
				}
			}
			if (editorRev !== rev) {
				return;
			}
			const encoded = encodeShareableBundle(bundleToShare);
			const url = new URL(window.location.href);
			url.hash = `${SHAREABLE_BUNDLE_HASH_KEY}=${encoded}`;
			const shareUrl = url.toString();
			window.history.replaceState(null, '', shareUrl);
			if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
				try {
					await navigator.clipboard.writeText(shareUrl);
					if (editorRev !== rev) {
						return;
					}
					remixStatus.textContent = `Copied zero-backend shareable fork link (${encoded.length} chars) to clipboard and updated URL hash.`;
					return;
				} catch {
					// Clipboard permission unavailable; URL hash was still updated.
				}
			}
			if (editorRev !== rev) {
				return;
			}
			remixStatus.textContent = `Updated URL hash with shareable fork link (${encoded.length} chars) — copy the address bar URL to share.`;
		} catch (error) {
			if (editorRev !== rev) {
				return;
			}
			remixStatus.textContent = `Failed to create shareable fork link: ${error instanceof Error ? error.message : String(error)}`;
		}
	});

	// Concurrency + Undo grid
	const ws1Grid = el('div', { class: 'grid' });

	const concPanel = el('section', { class: 'panel' });
	concPanel.append(el('h2', {}, 'Optimistic Concurrency (WS1)'));
	const concBtn = el(
		'button',
		{ type: 'button', 'data-testid': 'concurrency-stale-test-button' },
		'Run Stale Spec Edit Check',
	);
	const concStatus = el(
		'p',
		{ 'data-testid': 'concurrency-status', class: 'status-box' },
		'Click to test stale-version write rejection.',
	);
	concBtn.addEventListener('click', async () => {
		concStatus.textContent = await runDemoConcurrencyCheck(host);
	});
	concPanel.append(concBtn, concStatus);

	const undoPanel = el('section', { class: 'panel' });
	undoPanel.append(el('h2', {}, 'Activity & Conflict-Aware Undo (WS1)'));
	const undoButtons = el('div', { class: 'button-row' });
	const undoBtn = el('button', { type: 'button', 'data-testid': 'undo-latest-button' }, 'Undo Latest Write');
	const modifyExtBtn = el(
		'button',
		{ type: 'button', 'data-testid': 'modify-latest-externally-button' },
		'Modify Latest Externally',
	);
	undoButtons.append(undoBtn, modifyExtBtn);
	const undoStatus = el(
		'p',
		{ 'data-testid': 'undo-status', class: 'status-box' },
		'Mark a task done to record an undoable write.',
	);
	const activityList = el('ul', { 'data-testid': 'activity-list', class: 'activity-list' });
	undoPanel.append(undoButtons, undoStatus, activityList);

	const findLatestUndoable = () =>
		host
			.getActivity()
			.find((a) => a.undo !== undefined && a.undo.status !== 'done' && a.undo.status !== 'applied_drift');

	modifyExtBtn.addEventListener('click', async () => {
		const latest = findLatestUndoable();
		const targetId = (latest?.undo?.call.input?.id as string | undefined) ?? runtime.getTasks()[0]?.id;
		if (!targetId) {
			undoStatus.textContent = 'No task available to modify externally.';
			return;
		}
		try {
			const updated = await runtime.modifyTaskExternally(targetId, 'in_progress');
			if (!updated) {
				undoStatus.textContent = `Task "${targetId}" not found.`;
				return;
			}
			undoStatus.textContent = `Modified task "${targetId}" externally to "in_progress" (bypassing Graft).`;
		} catch (error) {
			undoStatus.textContent = `Failed to modify task: ${error instanceof Error ? error.message : String(error)}`;
		}
	});

	undoBtn.addEventListener('click', async () => {
		const latest = findLatestUndoable();
		if (!latest) {
			undoStatus.textContent = 'No undoable write activity recorded yet.';
			return;
		}
		const result = await host.undoActivity(latest.id);
		if (result.ok) {
			undoStatus.textContent = `Undo succeeded for ${latest.capability} (${latest.id}).`;
		} else {
			undoStatus.textContent = `Undo refused [${result.code ?? 'error'}]: ${result.message ?? 'Unknown error'}`;
		}
	});

	ws1Grid.append(concPanel, undoPanel);
	layout.append(ws1Grid);

	// Health panel
	const healthPanel = el('section', { class: 'panel' });
	healthPanel.append(el('h2', {}, 'Health Report (WS1)'));
	const healthText = el('pre', { 'data-testid': 'health-report-text', class: 'code-box' });
	const healthJson = el('pre', { 'data-testid': 'health-report-json', class: 'code-box' });
	healthPanel.append(healthText, healthJson);
	layout.append(healthPanel);

	appRoot.replaceChildren(layout);

	// Mount Vanilla Shadow DOM slots
	mountSlot(sidebarSlotEl, host, 'board.sidebar', {
		props: { board: { id: 'main' } },
		shadow: true,
	});
	mountSlot(workspaceSlotEl, host, 'workspace.panel', {
		shadow: true,
	});

	const syncDiagnostics = () => {
		taskMeta.textContent = `Host store tasks: ${runtime.getTasks().length}`;
		safeToggle.checked = host.isSafeMode();
		aiToggle.checked = host.getAiAllowance().enabled;

		const entries = host.getActivity();
		activityList.replaceChildren();
		if (entries.length === 0) {
			activityList.append(el('li', {}, 'No capability activity yet.'));
		} else {
			for (const entry of entries.slice(0, 10)) {
				const li = el('li');
				const strong = el('strong', {}, entry.capability);
				const suffix =
					` — ${entry.outcome}` +
					(entry.code ? ` [${entry.code}]` : '') +
					(entry.undo ? ` (undo: ${entry.undo.status}${entry.undo.code ? ` / ${entry.undo.code}` : ''})` : '');
				li.append(strong, suffix);
				activityList.append(li);
			}
		}

		healthText.textContent = host.getFormattedHealthReport();
		healthJson.textContent = JSON.stringify(host.getHealthReport(), null, 2);
	};

	host.subscribeHost(syncDiagnostics);
	runtime.onTasksChange(syncDiagnostics);
	syncDiagnostics();
}

void boot();
