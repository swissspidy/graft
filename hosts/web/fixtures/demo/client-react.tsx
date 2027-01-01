import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
	activateStagedFork,
	decodeShareableBundle,
	encodeShareableBundle,
	exportBundle,
	forkCustomization,
	importBundle,
	inspectBundle,
	SHAREABLE_BUNDLE_HASH_KEY,
	type StagedFork,
} from '../../adapter/src/index.ts';
import { GraftSlot, GraftWebProvider, useGraftHealth } from '../../adapter/src/react/index.tsx';
import { createDemoRuntime, runDemoConcurrencyCheck, type DemoRuntime } from './shared.ts';

const BOARD_PROPS = { board: { id: 'main' } };

function HealthPanel() {
	const { report, formatted } = useGraftHealth();
	return (
		<section className="panel">
			<h2>Health Report (WS1)</h2>
			<pre data-testid="health-report-text" className="code-box">
				{formatted}
			</pre>
			<pre data-testid="health-report-json" className="code-box">
				{JSON.stringify(report, null, 2)}
			</pre>
		</section>
	);
}

function DemoApp({ runtime }: { runtime: DemoRuntime }) {
	const { host } = runtime;
	const [, setHostTick] = useState(0);
	const [taskTitle, setTaskTitle] = useState('');
	const [viewerRole, setViewerRole] = useState(host.getViewer().roles[0] ?? 'member');
	const [safeMode, setSafeMode] = useState(host.isSafeMode());
	const [aiEnabled, setAiEnabled] = useState(host.getAiAllowance().enabled);
	const [remixJson, setRemixJson] = useState('');
	const [remixStatus, setRemixStatus] = useState('Ready to export, fork, verify, or activate a bundle.');
	const [stagedFork, setStagedFork] = useState<StagedFork | null>(null);
	const editorRevRef = useRef(0);
	const [concurrencyStatus, setConcurrencyStatus] = useState('Click to test stale-version write rejection.');
	const [undoStatus, setUndoStatus] = useState('Mark a task done to record an undoable write.');

	useEffect(() => {
		const unsubHost = host.subscribeHost(() => {
			setHostTick((t) => t + 1);
			setSafeMode(host.isSafeMode());
			setAiEnabled(host.getAiAllowance().enabled);
		});
		const unsubTasks = runtime.onTasksChange(() => {
			setHostTick((t) => t + 1);
		});
		return () => {
			unsubHost();
			unsubTasks();
		};
	}, [host, runtime]);

	useEffect(() => {
		if (typeof window === 'undefined') {
			return;
		}
		const loadFromHash = async () => {
			const hash = window.location.hash;
			if (!hash || !hash.includes(`${SHAREABLE_BUNDLE_HASH_KEY}=`)) {
				return;
			}
			const rev = ++editorRevRef.current;
			const decoded = decodeShareableBundle(hash);
			if (!decoded.ok || !decoded.bundle || !decoded.json) {
				if (editorRevRef.current !== rev) {
					return;
				}
				setStagedFork(null);
				const codes = decoded.diagnostics.map((d) => d.code).join(', ');
				setRemixStatus(`Shared link rejected [${codes}]: ${decoded.diagnostics.map((d) => d.message).join('; ')}`);
				return;
			}
			const pretty = JSON.stringify(decoded.bundle, null, 2);
			setStagedFork(null);
			setRemixJson(pretty);
			setRemixStatus('Verifying shared bundle in ContractSandbox...');
			try {
				const result = await importBundle(host.surface, decoded.bundle);
				if (editorRevRef.current !== rev) {
					return;
				}
				if (!result.ok || !result.bundle || !result.verification || !result.build) {
					setStagedFork(null);
					const codes = result.diagnostics.map((d) => d.code).join(', ');
					setRemixStatus(
						`Shared link failed sandbox verification [${codes}]: ${result.diagnostics.map((d) => d.message).join('; ')}`,
					);
					return;
				}
				const inspection = inspectBundle(host.surface, result.bundle, host.get(result.bundle.spec.manifest.id));
				setStagedFork({
					ok: true,
					bundle: result.bundle,
					build: result.build,
					spec: result.spec,
					verification: result.verification,
					inspection,
					diagnostics: result.diagnostics,
					staged: true,
				});
				setRemixStatus(
					`Loaded shared bundle "${inspection.title}" from URL — verified in ContractSandbox (${result.verification.results.length} check(s) passed). Review permissions below and click Approve & Activate.`,
				);
			} catch (error) {
				if (editorRevRef.current !== rev) {
					return;
				}
				setStagedFork(null);
				setRemixStatus(
					`Shared link failed inspection: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		};
		void loadFromHash();
		const onHashChange = () => {
			void loadFromHash();
		};
		window.addEventListener('hashchange', onHashChange);
		return () => {
			window.removeEventListener('hashchange', onHashChange);
		};
	}, [host]);

	const tasks = runtime.getTasks();
	const activity = host.getActivity();
	const latestUndoable = useMemo(
		() =>
			activity.find(
				(a) => a.undo !== undefined && a.undo.status !== 'done' && a.undo.status !== 'applied_drift',
			),
		[activity],
	);

	const handleAddTask = async () => {
		const trimmed = taskTitle.trim();
		if (!trimmed) {
			return;
		}
		try {
			await runtime.addTask(trimmed);
			setTaskTitle((prev) => (prev.trim() === trimmed ? '' : prev));
		} catch (error) {
			setUndoStatus(`Failed to add task: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	const handleRoleChange = (nextRole: string) => {
		setViewerRole(nextRole);
		host.setViewer({ id: 'demo-user', roles: [nextRole] });
	};

	const handleSafeModeToggle = (enabled: boolean) => {
		setSafeMode(enabled);
		host.setSafeMode(enabled);
	};

	const handleAiAllowanceToggle = (enabled: boolean) => {
		setAiEnabled(enabled);
		host.setAiAllowance(enabled ? { enabled: true, maxCalls: 3 } : { enabled: false, maxCalls: 0 });
	};

	const handleExport = async () => {
		const rev = ++editorRevRef.current;
		setStagedFork(null);
		const bundle = await exportBundle(host, 'live-task-queue');
		if (editorRevRef.current !== rev) {
			return;
		}
		setRemixJson(JSON.stringify(bundle, null, 2));
		setRemixStatus(`Exported bundle for "${bundle.spec.manifest.id}" (hash: ${bundle.spec.hash.slice(0, 19)}…).`);
	};

	const handleFork = async () => {
		let sourceInput: string | Parameters<typeof forkCustomization>[1] = 'live-task-queue';
		if (remixJson.trim().length > 0) {
			try {
				sourceInput = JSON.parse(remixJson) as Parameters<typeof forkCustomization>[1];
			} catch {
				setRemixStatus('Error [bundle-invalid-json]: Cannot fork invalid JSON.');
				return;
			}
		}
		const rev = ++editorRevRef.current;
		const forked = await forkCustomization(host, sourceInput, {
			id: 'live-task-queue-remix',
			title: 'Live Task Queue (Remix)',
		});
		if (editorRevRef.current !== rev) {
			return;
		}
		setStagedFork(forked);
		setRemixJson(JSON.stringify(forked.bundle, null, 2));
		if (!forked.ok) {
			const codes = forked.diagnostics.map((d) => d.code).join(', ');
			setRemixStatus(`Fork failed [${codes}]: ${forked.diagnostics.map((d) => d.message).join('; ')}`);
			return;
		}
		const fromHash = forked.bundle.provenance?.forkedFrom?.hash ?? 'unknown';
		const scopes = forked.inspection?.requestedScopes.join(', ') ?? 'none';
		setRemixStatus(
			`Staged local fork "${forked.bundle.spec.manifest.id}" (not active yet). forkedFrom=${fromHash}; scopes=[${scopes}].`,
		);
	};

	const handleVerify = async () => {
		if (!remixJson.trim()) {
			setRemixStatus('Paste or export a bundle JSON first.');
			return;
		}
		const rev = editorRevRef.current;
		const result = await importBundle(host.surface, remixJson);
		if (editorRevRef.current !== rev) {
			return;
		}
		if (!result.ok || !result.bundle || !result.verification || !result.build) {
			setStagedFork(null);
			const codes = result.diagnostics.map((d) => d.code).join(', ');
			setRemixStatus(`Verification failed [${codes}]: ${result.diagnostics.map((d) => d.message).join('; ')}`);
			return;
		}
		const inspection = inspectBundle(host.surface, result.bundle, host.get(result.bundle.spec.manifest.id));
		setStagedFork({
			ok: true,
			bundle: result.bundle,
			build: result.build,
			spec: result.spec,
			verification: result.verification,
			inspection,
			diagnostics: result.diagnostics,
			staged: true,
		});
		setRemixStatus(
			`Verified in ContractSandbox (${result.verification.results.length} check(s) passed). Scopes: [${inspection.requestedScopes.join(', ')}].`,
		);
	};

	const handleActivate = async () => {
		if (!stagedFork || !stagedFork.ok) {
			setRemixStatus('Cannot activate [remix-not-verified]: verify or fork a valid bundle first.');
			return;
		}
		const requiredScopes = stagedFork.inspection?.requestedScopes ?? [];
		const activated = await activateStagedFork(host, stagedFork, {
			approvedScopes: requiredScopes,
		});
		if (!activated.ok || !activated.customization) {
			const codes = activated.diagnostics.map((d) => d.code).join(', ');
			setRemixStatus(`Activation refused [${codes}]: ${activated.diagnostics.map((d) => d.message).join('; ')}`);
			return;
		}
		setRemixStatus(
			`Activated "${activated.customization.id}" v${activated.customization.version} (provenance forkedFrom=${activated.customization.provenance?.forkedFrom?.hash ?? 'none'}).`,
		);
	};

	const handleCopyForkLink = async () => {
		const rev = ++editorRevRef.current;
		try {
			let bundleToShare = stagedFork?.ok ? stagedFork.bundle : undefined;
			if (!bundleToShare) {
				if (remixJson.trim().length > 0) {
					bundleToShare = JSON.parse(remixJson) as Parameters<typeof encodeShareableBundle>[0];
				} else {
					const forked = await forkCustomization(host, 'live-task-queue', {
						id: 'live-task-queue-remix',
						title: 'Live Task Queue (Remix)',
					});
					if (editorRevRef.current !== rev) {
						return;
					}
					if (!forked.ok) {
						setRemixStatus(`Cannot build share link: ${forked.diagnostics.map((d) => d.message).join('; ')}`);
						return;
					}
					setStagedFork(forked);
					setRemixJson(JSON.stringify(forked.bundle, null, 2));
					bundleToShare = forked.bundle;
				}
			}
			if (editorRevRef.current !== rev) {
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
					if (editorRevRef.current !== rev) {
						return;
					}
					setRemixStatus(`Copied zero-backend shareable fork link (${encoded.length} chars) to clipboard and updated URL hash.`);
					return;
				} catch {
					// Clipboard permission unavailable; URL hash was still updated.
				}
			}
			if (editorRevRef.current !== rev) {
				return;
			}
			setRemixStatus(`Updated URL hash with shareable fork link (${encoded.length} chars) — copy the address bar URL to share.`);
		} catch (error) {
			if (editorRevRef.current !== rev) {
				return;
			}
			setRemixStatus(`Failed to create shareable fork link: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	const handleConcurrencyTest = async () => {
		setConcurrencyStatus(await runDemoConcurrencyCheck(host));
	};

	const handleModifyExternally = async () => {
		const targetId =
			(latestUndoable?.undo?.call.input?.id as string | undefined) ?? tasks[0]?.id;
		if (!targetId) {
			setUndoStatus('No task available to modify externally.');
			return;
		}
		try {
			const updated = await runtime.modifyTaskExternally(targetId, 'in_progress');
			if (!updated) {
				setUndoStatus(`Task "${targetId}" not found.`);
				return;
			}
			setUndoStatus(`Modified task "${targetId}" externally to "in_progress" (bypassing Graft).`);
		} catch (error) {
			setUndoStatus(`Failed to modify task: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	const handleUndoLatest = async () => {
		if (!latestUndoable) {
			setUndoStatus('No undoable write activity recorded yet.');
			return;
		}
		const result = await host.undoActivity(latestUndoable.id);
		if (result.ok) {
			setUndoStatus(`Undo succeeded for ${latestUndoable.capability} (${latestUndoable.id}).`);
		} else {
			setUndoStatus(`Undo refused [${result.code ?? 'error'}]: ${result.message ?? 'Unknown error'}`);
		}
	};

	return (
		<GraftWebProvider host={host}>
			<div className="layout" data-testid="graft-host-ready">
				<header className="topbar">
					<div>
						<h1>Graft Standalone Web Host — React Demo</h1>
						<p className="subtitle">
							Zero-extension, zero-CMS embeddable host (<a href="./vanilla/">Open Vanilla Shadow DOM view</a>)
						</p>
					</div>
					<div className="controls">
						<label>
							Viewer role:{' '}
							<select
								data-testid="viewer-role-select"
								value={viewerRole}
								onChange={(e) => handleRoleChange(e.target.value)}
							>
								<option value="viewer">viewer</option>
								<option value="member">member</option>
								<option value="admin">admin</option>
							</select>
						</label>
						<label className="toggle">
							<input
								type="checkbox"
								data-testid="safe-mode-toggle"
								checked={safeMode}
								onChange={(e) => handleSafeModeToggle(e.target.checked)}
							/>
							Safe Mode
						</label>
						<label className="toggle">
							<input
								type="checkbox"
								data-testid="ai-allowance-toggle"
								checked={aiEnabled}
								onChange={(e) => handleAiAllowanceToggle(e.target.checked)}
							/>
							AI Allowance (max 3 calls)
						</label>
					</div>
				</header>

				<section className="panel">
					<h2>In-App Task Board Controls (Cross-Tab BroadcastChannel)</h2>
					<div className="inline-form">
						<input
							type="text"
							data-testid="add-task-input"
							placeholder="New task title..."
							value={taskTitle}
							onChange={(e) => setTaskTitle(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === 'Enter') {
									handleAddTask();
								}
							}}
						/>
						<button type="button" data-testid="add-task-button" onClick={handleAddTask}>
							Add Task
						</button>
					</div>
					<p className="meta">Host store tasks: {tasks.length}</p>
				</section>

				<div className="grid">
					<section className="panel">
						<h2>Slot: board.sidebar</h2>
						<div data-testid="slot-board-sidebar">
							<GraftSlot slot="board.sidebar" props={BOARD_PROPS} />
						</div>
					</section>

					<section className="panel">
						<h2>Slot: workspace.panel</h2>
						<div data-testid="slot-workspace-panel">
							<GraftSlot slot="workspace.panel" />
						</div>
					</section>
				</div>

				<section className="panel">
					<h2>Try &amp; Remix / Fork (Zero-Network ContractSandbox)</h2>
					<div className="button-row">
						<button type="button" data-testid="remix-export-button" onClick={() => void handleExport()}>
							Export Bundle
						</button>
						<button type="button" data-testid="remix-fork-button" onClick={() => void handleFork()}>
							Fork Locally
						</button>
						<button type="button" data-testid="remix-verify-button" onClick={() => void handleVerify()}>
							Verify in Sandbox
						</button>
						<button type="button" data-testid="remix-activate-button" onClick={() => void handleActivate()}>
							Approve &amp; Activate
						</button>
						<button type="button" data-testid="remix-share-link-button" onClick={() => void handleCopyForkLink()}>
							Copy Fork Link
						</button>
					</div>
					{stagedFork?.ok && stagedFork.inspection ? (
						<div data-testid="remix-review-card" className="status-box">
							<strong>Review staged bundle: {stagedFork.inspection.title}</strong> ({stagedFork.inspection.specId} &rarr;{' '}
							<code>{stagedFork.inspection.slot}</code>)
							<br />
							Checks: {stagedFork.verification?.results.length ?? 0} passed in ContractSandbox &middot; Scopes:{' '}
							{stagedFork.inspection.requestedScopes.length > 0
								? stagedFork.inspection.requestedScopes.join(', ')
								: 'none'}
							{stagedFork.inspection.aiCapabilities.length > 0
								? ` · AI capabilities: ${stagedFork.inspection.aiCapabilities.join(', ')}`
								: ''}
							{stagedFork.inspection.upstream.forked
								? ` · Forked from: ${stagedFork.inspection.upstream.forkedHash?.slice(0, 19) ?? 'unknown'}…`
								: ''}
						</div>
					) : null}
					<textarea
						data-testid="remix-json-textarea"
						rows={8}
						value={remixJson}
						onChange={(e) => {
							editorRevRef.current += 1;
							setStagedFork(null);
							setRemixJson(e.target.value);
						}}
						placeholder="Exported or pasted CustomizationBundle JSON..."
					/>
					<p data-testid="remix-status" className="status-box">
						{remixStatus}
					</p>
				</section>

				<div className="grid">
					<section className="panel">
						<h2>Optimistic Concurrency (WS1)</h2>
						<button
							type="button"
							data-testid="concurrency-stale-test-button"
							onClick={() => void handleConcurrencyTest()}
						>
							Run Stale Spec Edit Check
						</button>
						<p data-testid="concurrency-status" className="status-box">
							{concurrencyStatus}
						</p>
					</section>

					<section className="panel">
						<h2>Activity &amp; Conflict-Aware Undo (WS1)</h2>
						<div className="button-row">
							<button type="button" data-testid="undo-latest-button" onClick={() => void handleUndoLatest()}>
								Undo Latest Write
							</button>
							<button
								type="button"
								data-testid="modify-latest-externally-button"
								onClick={handleModifyExternally}
							>
								Modify Latest Externally
							</button>
						</div>
						<p data-testid="undo-status" className="status-box">
							{undoStatus}
						</p>
						<ul data-testid="activity-list" className="activity-list">
							{activity.length === 0 ? (
								<li>No capability activity yet.</li>
							) : (
								activity.slice(0, 10).map((entry) => (
									<li key={entry.id}>
										<strong>{entry.capability}</strong> — {entry.outcome}
										{entry.code ? ` [${entry.code}]` : ''}
										{entry.undo ? ` (undo: ${entry.undo.status}${entry.undo.code ? ` / ${entry.undo.code}` : ''})` : ''}
									</li>
								))
							)}
						</ul>
					</section>
				</div>

				<HealthPanel />
			</div>
		</GraftWebProvider>
	);
}

async function boot() {
	const rootEl = document.getElementById('app');
	if (!rootEl) {
		return;
	}
	const runtime = await createDemoRuntime();
	const root = createRoot(rootEl);
	root.render(<DemoApp runtime={runtime} />);
}

void boot();
