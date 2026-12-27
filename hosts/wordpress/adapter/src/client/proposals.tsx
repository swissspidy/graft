import { useCallback, useEffect, useMemo, useState } from 'react';
import apiFetch from '@wordpress/api-fetch';
import { Button, Card, CardBody, CardHeader, Notice } from '@wordpress/components';
import { validateSpec, type Surface } from '@swissspidy/graft-core';

export interface DiffLine {
	kind: 'same' | 'add' | 'remove';
	text: string;
}

/**
 * Computes a minimal line-by-line diff between two spec strings using LCS,
 * capped so pathological inputs fall back cleanly to remove+add.
 */
export function diffSpecLines(before: string, after: string): DiffLine[] {
	const a = before.replace(/\r\n?/g, '\n').split('\n');
	const b = after.replace(/\r\n?/g, '\n').split('\n');
	if (a.length * b.length > 250_000) {
		return [...a.map((text): DiffLine => ({ kind: 'remove', text })), ...b.map((text): DiffLine => ({ kind: 'add', text }))];
	}
	const m = a.length;
	const n = b.length;
	const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (a[i] === b[j]) {
			out.push({ kind: 'same', text: a[i]! });
			i++;
			j++;
		} else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
			out.push({ kind: 'remove', text: a[i]! });
			i++;
		} else {
			out.push({ kind: 'add', text: b[j]! });
			j++;
		}
	}
	while (i < m) {
		out.push({ kind: 'remove', text: a[i++]! });
	}
	while (j < n) {
		out.push({ kind: 'add', text: b[j++]! });
	}
	return out;
}

/**
 * Produces a forked copy of a Markdown spec with a fresh frontmatter id
 * (`<id>-fork`, or `<id>-fork-2`, ...) that does not collide with `takenIds`.
 * Returns null if the spec has no valid frontmatter id to rewrite.
 */
export function forkSpecSource(source: string, takenIds: Iterable<string> = []): string | null {
	const normalized = source.replace(/^\uFEFF/, '');
	const taken = new Set(takenIds);
	const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!match) {
		return null;
	}
	const frontmatter = match[1]!;
	const idLine = /^(id:\s*)(?:(["'])([a-z0-9][a-z0-9-]*)\2|([a-z0-9][a-z0-9-]*))(\s*(?:#.*)?)$/m;
	const idMatch = frontmatter.match(idLine);
	if (!idMatch) {
		return null;
	}
	const original = (idMatch[3] ?? idMatch[4])!;
	taken.add(original);
	const base = `${original.slice(0, 54).replace(/-+$/, '')}-fork`;
	let candidate = base;
	let n = 2;
	while (taken.has(candidate)) {
		const suffix = `-${n++}`;
		candidate = `${base.slice(0, 63 - suffix.length).replace(/-+$/, '')}${suffix}`;
	}
	const updatedFrontmatter = frontmatter.replace(idLine, `$1${candidate}$5`);
	if (updatedFrontmatter === frontmatter) {
		return null;
	}
	return normalized.replace(match[0], `---\n${updatedFrontmatter}\n---`);
}

export interface ProposalRecord {
	id: number;
	status: 'open' | 'accepted' | 'declined' | 'withdrawn';
	title: string;
	spec_id: string;
	target_spec_id: string | null;
	from_spec_id: string | null;
	note: string;
	source: string;
	manifest: { id: string; permissions: string[]; mount: { slot: string } };
	hash: string;
	base_version: number;
	base_source: string;
	base_permissions: string[];
	new_scopes: string[];
	author: number;
	author_name: string;
	created_at: string;
	decided_at: string | null;
	decided_by: number | null;
	decided_by_name: string;
	decision_note: string | null;
	created_version: number | null;
}

const statusLabels: Record<ProposalRecord['status'], string> = {
	open: 'Open',
	accepted: 'Accepted',
	declined: 'Declined',
	withdrawn: 'Withdrawn',
};

export interface ProposeFormProps {
	surface: Surface;
	initialSource: string;
	targetSpecId?: string;
	fromSpecId?: string;
	heading: string;
	onSubmitted(proposal: ProposalRecord): void;
	onCancel(): void;
}

export function ProposeForm({ surface, initialSource, targetSpecId, fromSpecId, heading, onSubmitted, onCancel }: ProposeFormProps) {
	const [note, setNote] = useState('');
	const [source, setSource] = useState(initialSource);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const validation = useMemo(() => validateSpec(source, { surface }), [source, surface]);
	const errors = validation.diagnostics.filter((d) => d.severity === 'error');

	const submit = async () => {
		if (busy || !validation.ok || !validation.spec || note.trim().length === 0) {
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const proposal = await apiFetch<ProposalRecord>({
				path: '/graft/v1/proposals',
				method: 'POST',
				data: {
					source,
					manifest: validation.spec.manifest,
					title: validation.spec.title,
					note: note.trim(),
					...(targetSpecId ? { target_spec_id: targetSpecId } : {}),
					...(fromSpecId ? { from_spec_id: fromSpecId } : {}),
				},
			});
			onSubmitted(proposal);
		} catch (e) {
			setError((e as { message?: string }).message ?? 'Could not submit this proposal.');
		} finally {
			setBusy(false);
		}
	};

	return (
		<Card data-graft-propose-form="">
			<CardHeader>
				<h2 style={{ margin: 0, fontSize: 'inherit' }}>{heading}</h2>
			</CardHeader>
			<CardBody>
				<div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
					<p className="description" style={{ margin: 0 }}>
						Nothing runs or changes until an administrator reviews, compiles, verifies, and approves your proposal.
					</p>
					{error ? (
						<Notice status="error" onRemove={() => setError(null)}>
							{error}
						</Notice>
					) : null}
					<div>
						<label htmlFor="graft-proposal-note" style={{ display: 'block', fontWeight: 600, marginBottom: 4 }}>
							What does this change and why?
						</label>
						<textarea
							id="graft-proposal-note"
							rows={3}
							value={note}
							onChange={(e) => setNote(e.target.value)}
							disabled={busy}
							placeholder="Describe why this customization should be shared or updated for the site."
							style={{ width: '100%', padding: '8px 10px', boxSizing: 'border-box' }}
						/>
					</div>
					<div>
						<label htmlFor="graft-proposal-source" style={{ display: 'block', fontWeight: 600, marginBottom: 4 }}>
							Proposed spec
						</label>
						<textarea
							id="graft-proposal-source"
							rows={10}
							value={source}
							onChange={(e) => setSource(e.target.value)}
							disabled={busy}
							style={{ width: '100%', fontFamily: 'monospace', fontSize: 12, padding: '8px 10px', boxSizing: 'border-box' }}
						/>
						{errors.length > 0 ? (
							<ul style={{ margin: '6px 0 0', paddingLeft: 18, color: '#8a1c1c', fontSize: 12 }}>
								{errors.map((d, i) => (
									<li key={i}>{d.message}</li>
								))}
							</ul>
						) : null}
					</div>
					<div style={{ display: 'flex', gap: 8 }}>
						<Button
							variant="primary"
							isBusy={busy}
							disabled={busy || !validation.ok || note.trim().length === 0}
							onClick={() => void submit()}
						>
							Submit proposal
						</Button>
						<Button variant="tertiary" disabled={busy} onClick={onCancel}>
							Cancel
						</Button>
					</div>
				</div>
			</CardBody>
		</Card>
	);
}

export interface AcceptedProposalVersion {
	spec_id: string;
	version: number;
	state: string;
	source: string;
	scope?: { type: 'org' | 'team' | 'user'; role?: string } | null;
}

export interface ProposalsPanelProps {
	admin: boolean;
	scopes: Record<string, string>;
	refreshKey?: number;
	fetchProposals?: () => Promise<ProposalRecord[]>;
	onAcceptProposal?: (id: number) => Promise<{ proposal: ProposalRecord; version: AcceptedProposalVersion }>;
	onDeclineProposal?: (id: number, reason: string) => Promise<ProposalRecord>;
	onWithdrawProposal?: (id: number) => Promise<ProposalRecord>;
	onAccepted?: (result: { proposal: ProposalRecord; version: AcceptedProposalVersion }) => void;
	onNotify?: (message: string, status?: 'error' | 'success' | 'info') => void;
}

export function ProposalsPanel({
	admin,
	scopes,
	refreshKey = 0,
	fetchProposals,
	onAcceptProposal,
	onDeclineProposal,
	onWithdrawProposal,
	onAccepted,
	onNotify,
}: ProposalsPanelProps) {
	const [proposals, setProposals] = useState<ProposalRecord[] | null>(null);
	const [showResolved, setShowResolved] = useState(false);
	const [busyId, setBusyId] = useState<number | null>(null);
	const [decliningId, setDecliningId] = useState<number | null>(null);
	const [declineReason, setDeclineReason] = useState('');
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			const list = fetchProposals ? await fetchProposals() : await apiFetch<ProposalRecord[]>({ path: '/graft/v1/proposals' });
			setProposals(list);
			setError(null);
		} catch (e) {
			setError((e as { message?: string }).message ?? 'Could not load proposals.');
		}
	}, [fetchProposals]);

	useEffect(() => {
		void load();
	}, [load, refreshKey]);

	const open = (proposals ?? []).filter((p) => p.status === 'open');
	const resolved = (proposals ?? []).filter((p) => p.status !== 'open');
	if (!error && (!proposals || (open.length === 0 && resolved.length === 0))) {
		return null;
	}

	const accept = async (proposal: ProposalRecord) => {
		setBusyId(proposal.id);
		setError(null);
		try {
			const result = onAcceptProposal
				? await onAcceptProposal(proposal.id)
				: await apiFetch<{ proposal: ProposalRecord; version: AcceptedProposalVersion }>({
						path: `/graft/v1/proposals/${proposal.id}/accept`,
						method: 'POST',
					});
			onNotify?.(`Accepted proposal for "${proposal.title}". Compile, verify, and approve version ${result.version.version} to put it live.`, 'success');
			onAccepted?.(result);
			await load();
		} catch (e) {
			const msg = (e as { message?: string }).message ?? 'Could not accept proposal.';
			setError(msg);
			onNotify?.(msg, 'error');
		} finally {
			setBusyId(null);
		}
	};

	const decline = async (proposal: ProposalRecord) => {
		setBusyId(proposal.id);
		setError(null);
		try {
			if (onDeclineProposal) {
				await onDeclineProposal(proposal.id, declineReason.trim());
			} else {
				await apiFetch<ProposalRecord>({
					path: `/graft/v1/proposals/${proposal.id}/decline`,
					method: 'POST',
					data: { reason: declineReason.trim() },
				});
			}
			setDecliningId(null);
			setDeclineReason('');
			onNotify?.(`Declined proposal for "${proposal.title}".`, 'info');
			await load();
		} catch (e) {
			const msg = (e as { message?: string }).message ?? 'Could not decline proposal.';
			setError(msg);
			onNotify?.(msg, 'error');
		} finally {
			setBusyId(null);
		}
	};

	const withdraw = async (proposal: ProposalRecord) => {
		setBusyId(proposal.id);
		setError(null);
		try {
			if (onWithdrawProposal) {
				await onWithdrawProposal(proposal.id);
			} else {
				await apiFetch<ProposalRecord>({ path: `/graft/v1/proposals/${proposal.id}/withdraw`, method: 'POST' });
			}
			onNotify?.(`Withdrew proposal for "${proposal.title}".`, 'info');
			await load();
		} catch (e) {
			const msg = (e as { message?: string }).message ?? 'Could not withdraw proposal.';
			setError(msg);
			onNotify?.(msg, 'error');
		} finally {
			setBusyId(null);
		}
	};

	const visible = showResolved ? [...open, ...resolved] : open;

	return (
		<Card data-graft-proposals="">
			<CardHeader>
				<h2 style={{ margin: 0, fontSize: 'inherit' }}>
					{admin ? `Proposals (${open.length} open)` : `Your proposals (${open.length} open)`}
				</h2>
				{resolved.length > 0 ? (
					<Button variant="tertiary" size="compact" onClick={() => setShowResolved((v) => !v)}>
						{showResolved ? 'Hide resolved' : `Show ${resolved.length} resolved`}
					</Button>
				) : null}
			</CardHeader>
			<CardBody>
				{error ? (
					<Notice status="error" onRemove={() => setError(null)}>
						{error}
					</Notice>
				) : null}
				{proposals && visible.length === 0 ? <p className="description">No open proposals.</p> : null}
				<div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
					{visible.map((proposal) => {
						const diff = proposal.base_source ? diffSpecLines(proposal.base_source, proposal.source) : null;
						const busy = busyId === proposal.id;
						return (
							<div
								key={proposal.id}
								data-graft-proposal={proposal.id}
								data-graft-proposal-status={proposal.status}
								style={{ border: '1px solid #dcdcde', borderRadius: 6, padding: 12, background: '#fff' }}
							>
								<div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
									<div>
										<strong>{proposal.title}</strong> <code>{proposal.spec_id}</code>
										{' · '}
										<span>{statusLabels[proposal.status]}</span>
										{proposal.author_name ? ` · by ${proposal.author_name}` : ''}
										{proposal.target_spec_id ? ` · edit to v${proposal.base_version}` : proposal.from_spec_id ? ' · promote personal' : ' · new site-wide'}
									</div>
								</div>
								<p style={{ margin: '8px 0' }}>{proposal.note}</p>
								{proposal.new_scopes.length > 0 ? (
									<p data-graft-proposal-new-scopes="" style={{ margin: '6px 0', fontSize: 12, color: '#614200' }}>
										<strong>New permissions requested:</strong>{' '}
										{proposal.new_scopes.map((s) => scopes[s] ?? s).join('; ')}
									</p>
								) : null}
								{proposal.decision_note ? (
									<p className="description" style={{ margin: '4px 0' }}>
										Decision note: {proposal.decision_note}
									</p>
								) : null}
								<details style={{ marginTop: 8 }}>
									<summary style={{ cursor: 'pointer', fontSize: 12 }}>{diff ? 'View spec diff' : 'View proposed spec'}</summary>
									{diff ? (
										<pre
											data-graft-proposal-diff=""
											style={{
												margin: '8px 0 0',
												padding: 10,
												background: '#f6f7f7',
												borderRadius: 4,
												fontSize: 12,
												overflowX: 'auto',
											}}
										>
											{diff.map((line, i) => (
												<div
													key={i}
													style={{
														background: line.kind === 'add' ? '#edfaef' : line.kind === 'remove' ? '#fcf0f1' : 'transparent',
														color: line.kind === 'add' ? '#005c12' : line.kind === 'remove' ? '#8a1c1c' : '#1d2327',
													}}
												>
													{line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '  '}
													{line.text}
												</div>
											))}
										</pre>
									) : (
										<pre style={{ margin: '8px 0 0', padding: 10, background: '#f6f7f7', borderRadius: 4, fontSize: 12, overflowX: 'auto' }}>
											{proposal.source}
										</pre>
									)}
								</details>
								{proposal.status === 'open' ? (
									<div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
										{admin ? (
											<>
												<Button variant="primary" isBusy={busy} disabled={busy} onClick={() => void accept(proposal)}>
													Accept as draft
												</Button>
												{decliningId === proposal.id ? (
													<>
														<input
															type="text"
															value={declineReason}
															onChange={(e) => setDeclineReason(e.target.value)}
															placeholder="Optional reason"
															disabled={busy}
														/>
														<Button variant="secondary" isBusy={busy} disabled={busy} onClick={() => void decline(proposal)}>
															Confirm decline
														</Button>
														<Button variant="tertiary" disabled={busy} onClick={() => setDecliningId(null)}>
															Cancel
														</Button>
													</>
												) : (
													<Button variant="secondary" disabled={busy} onClick={() => setDecliningId(proposal.id)}>
														Decline
													</Button>
												)}
											</>
										) : (
											<Button variant="secondary" isBusy={busy} disabled={busy} onClick={() => void withdraw(proposal)}>
												Withdraw
											</Button>
										)}
									</div>
								) : null}
							</div>
						);
					})}
				</div>
			</CardBody>
		</Card>
	);
}

export interface ReadableSpecSummary {
	spec_id: string;
	version: number;
	title: string;
	scope?: { type: 'org' | 'team' | 'user'; role?: string } | null;
	managed_by: string | null;
}

export interface ReadableSpecDetail extends ReadableSpecSummary {
	source: string;
}

export interface SharedSpecsPanelProps {
	fetchReadableSpecs?: () => Promise<ReadableSpecSummary[]>;
	fetchSpecSource?: (specId: string) => Promise<ReadableSpecDetail>;
	onFork(spec: ReadableSpecDetail): void;
	onProposeEdit(spec: ReadableSpecDetail): void;
	onNotify?: (message: string, status?: 'error' | 'success' | 'info') => void;
}

/**
 * Lists active shared customizations visible to a non-administrator so they
 * can fork a personal copy or propose edits via the restricted readable-spec
 * endpoints without exposing builds, grants, or other users' personal specs.
 */
export function SharedSpecsPanel({ fetchReadableSpecs, fetchSpecSource, onFork, onProposeEdit, onNotify }: SharedSpecsPanelProps) {
	const [items, setItems] = useState<ReadableSpecSummary[] | null>(null);
	const [busyId, setBusyId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		const load = async () => {
			try {
				const list = fetchReadableSpecs ? await fetchReadableSpecs() : await apiFetch<ReadableSpecSummary[]>({ path: '/graft/v1/specs/readable' });
				if (!cancelled) {
					setItems(list);
					setError(null);
				}
			} catch (e) {
				if (!cancelled) {
					setError((e as { message?: string }).message ?? 'Could not load shared customizations.');
				}
			}
		};
		void load();
		return () => {
			cancelled = true;
		};
	}, [fetchReadableSpecs]);

	const openAction = async (item: ReadableSpecSummary, action: 'fork' | 'propose') => {
		setBusyId(item.spec_id);
		setError(null);
		try {
			const detail = fetchSpecSource
				? await fetchSpecSource(item.spec_id)
				: await apiFetch<ReadableSpecDetail>({ path: `/graft/v1/specs/${encodeURIComponent(item.spec_id)}/spec` });
			if (action === 'fork') {
				onFork(detail);
			} else {
				onProposeEdit(detail);
			}
		} catch (e) {
			const msg = (e as { message?: string }).message ?? 'Could not load this customization spec.';
			setError(msg);
			onNotify?.(msg, 'error');
		} finally {
			setBusyId(null);
		}
	};

	if (!error && (!items || items.length === 0)) {
		return null;
	}

	return (
		<Card data-graft-shared-specs="">
			<CardHeader>
				<h2 style={{ margin: 0, fontSize: 'inherit' }}>Shared customizations</h2>
			</CardHeader>
			<CardBody>
				<p className="description" style={{ marginTop: 0 }}>
					Fork a shared customization into a personal copy, or propose an edit for an administrator to review.
				</p>
				{error ? (
					<Notice status="error" onRemove={() => setError(null)}>
						{error}
					</Notice>
				) : null}
				{items && items.length > 0 ? (
					<div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
						{items.map((item) => {
							const busy = busyId === item.spec_id;
							return (
								<div
									key={item.spec_id}
									data-graft-shared-spec={item.spec_id}
									style={{
										display: 'flex',
										alignItems: 'center',
										justifyContent: 'space-between',
										gap: 12,
										flexWrap: 'wrap',
										border: '1px solid #dcdcde',
										borderRadius: 6,
										padding: '10px 12px',
										background: '#fff',
									}}
								>
									<div>
										<strong>{item.title}</strong> <code>{item.spec_id}</code> · v{item.version}
										{item.managed_by ? ` · Managed by ${item.managed_by}` : ''}
									</div>
									<div style={{ display: 'flex', gap: 8 }}>
										<Button variant="secondary" size="compact" isBusy={busy} disabled={busy} onClick={() => void openAction(item, 'fork')}>
											Fork
										</Button>
										{item.managed_by === null ? (
											<Button variant="tertiary" size="compact" disabled={busy} onClick={() => void openAction(item, 'propose')}>
												Propose edit
											</Button>
										) : null}
									</div>
								</div>
							);
						})}
					</div>
				) : null}
			</CardBody>
		</Card>
	);
}
