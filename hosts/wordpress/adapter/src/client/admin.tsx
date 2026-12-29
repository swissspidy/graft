import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import apiFetch from '@wordpress/api-fetch';
import { Button, Card, CardBody, CardHeader, Notice, SnackbarList, Spinner } from '@wordpress/components';
import { auditChecks, compileSpec, describeCheck, describeWhen, draftSpec, hashSpec, triggerLimit, validateSpec, verifyBuild, type Build, type DraftContext, type SpecTrigger, type Surface } from '@swissspidy/graft-core';
import { createCan } from '../can.ts';
import { hostGuide } from '../guide.ts';
import { playgroundVersion } from '../playground-version.ts';
import { wordpressA2UIFormat } from '../a2ui.ts';
import { browserSandbox, type PlaygroundOptions } from './browser-sandbox.ts';
import { parseSpec } from '@swissspidy/graft-core/parse';
import { describers } from '../describe.ts';
import { Authoring, parseAuthoringParams, restModel, type AuthoringUrlIntent, type SpecScope } from './authoring.tsx';
import { RecordSurface, Upgrades, type UpgradeCandidate } from './site-surface.tsx';
import { Automation } from './automation.tsx';
import { History } from './history.tsx';
import { AdvancedSettings } from './advanced-settings.tsx';
import { downloadBundle, ImportPanel } from './sharing.tsx';
import { forkSpecSource, ProposalsPanel, ProposeForm, SharedSpecsPanel } from './proposals.tsx';
import { registerGraftWebMcp } from './webmcp.ts';

/**
 * Tools → Customizations: every spec on the site with its state, the
 * permissions it asks for in plain language, and its checks as sentences,
 * so an administrator can judge what they approve without reading JSON.
 */

interface AdminConfig {
	scopes: Record<string, string>;
	browserVerification: boolean;
	/** Where the browser sandbox's Playground client and remote.html come from. */
	playground: PlaygroundOptions;
	surface: (Surface & { hash: string }) | null;
	policy: {
		managedBy: string | null;
		contact: string | null;
		authoring: boolean;
		imports?: boolean;
		/** Slot titles customizations may use; null for all. */
		slots: string[] | null;
		/** What administrators may allow; null for everything. */
		scopes: string[] | null;
		/** Whether customizations may act on their own: false, null (as far as the rest allows), or what they may do. */
		triggers: string[] | null | false;
	};
	/** Who triggers run as; null when the site runs none. */
	triggers: { identity: string } | null;
	/** Whether an AI text-generation connector is configured on this site. */
	ai?: { available: boolean; connectorsUrl?: string | null };
	/** GRAFT_SAFE_MODE: nothing is served and nothing runs. */
	safeMode?: boolean;
	/** Whether the viewer manages every customization; otherwise they see and write their own (ADR 0014). */
	admin?: boolean;
	/** Current WordPress user ID, so admins editing another user's personal spec can be distinguished from self-edits. */
	userId?: number;
	/** Scopes a customization of one's own may have without an administrator. */
	selfService?: string[];
	/** The viewer's roles. */
	roles?: string[];
}

interface VersionRecord {
	spec_id: string;
	version: number;
	title: string;
	state: string;
	unverified: boolean;
	/** Why it shows nowhere on this site; null when it is served. */
	not_served?: { code: string; message: string } | null;
	source: string;
	manifest: { permissions: string[]; audience?: string[]; mount: { slot: string }; triggers?: Record<string, SpecTrigger> };
	grant: { scopes: string[]; triggers?: Record<string, string[]> } | null;
	hash: string;
	builds: Record<string, { build: Build; verification: { passed: boolean; runner?: string } | null; attached: string }>;
}

interface SpecRecord {
	spec_id: string;
	title: string;
	active_version: number | null;
	/** Who ships and manages it, for customizations that come with the site's code. */
	managed_by: string | null;
	/** Who sees it: everyone in its audience (org), one role (team), or only its owner (user). */
	scope?: SpecScope | null;
	owner?: number;
	owner_name?: string;
	versions: VersionRecord[];
}

declare global {
	interface Window {
		graftAdmin?: AdminConfig;
	}
}

const stateLabels: Record<string, string> = {
	draft: 'Draft',
	building: 'Waiting for a verified build',
	needs_approval: 'Needs approval',
	active: 'Active',
	rejected: 'Rejected',
	upgrading: 'Waiting for an upgrade',
	suspended: 'Suspended',
	superseded: 'Superseded',
	archived: 'Archived',
};

const actions: Record<string, Array<{ event: string; label: string; primary?: boolean }>> = {
	needs_approval: [
		{ event: 'approve', label: 'Approve', primary: true },
		{ event: 'decline', label: 'Decline' },
	],
	active: [{ event: 'archive', label: 'Archive' }],
	upgrading: [{ event: 'upgrade_failed', label: 'Mark upgrade as failed' }],
	suspended: [
		{ event: 'retry', label: 'Retry upgrade' },
		{ event: 'archive', label: 'Archive' },
	],
};

function Version({
	version,
	config,
	onEvent,
	onEdit,
	editDisabled = false,
	onFork,
	onPropose,
	onExport,
	onPromote,
	promoteDisabled = false,
	busy,
	managed,
	own = false,
	level = 3,
	describedBy,
}: {
	version: VersionRecord;
	config: AdminConfig;
	onEvent(event: string): void;
	onEdit?: () => void;
	editDisabled?: boolean;
	onFork?: () => void;
	onPropose?: () => void;
	onExport(): void;
	onPromote?: () => void;
	promoteDisabled?: boolean;
	busy: boolean;
	managed: boolean;
	own?: boolean;
	/** The level of its section headings, one below the heading it is under. */
	level?: 3 | 4;
	/** The ids of the customization's title and spec id: every card has the same button labels, and titles can repeat. */
	describedBy?: string;
}) {
	const Heading = level === 3 ? 'h3' : 'h4';
	const current = config.surface ? version.builds[config.surface.hash] : undefined;
	const currentOutdated = Boolean(current && (!wordpressA2UIFormat.handles(current.build) || wordpressA2UIFormat.outdated?.(current.build)));
	const granted = version.grant?.scopes ?? [];
	const needed = [...new Set([...version.manifest.permissions, ...(current?.build.refs.scopes ?? [])])];
	const criteria = new Map(parseSpec(version.source).criteria.map((c) => [c.id, c.text]));
	const parsedForAudit = current && config.surface ? validateSpec(version.source, { surface: config.surface }).spec : undefined;
	const checkAudit =
		current && config.surface && parsedForAudit && Array.isArray(current.build.checks)
			? auditChecks(parsedForAudit, current.build.checks, { surface: config.surface, build: current.build })
			: [];
	const prepared = Object.entries(version.builds).filter(([hash]) => hash !== config.surface?.hash);

	return (
		<div className="graft-version" data-graft-version={version.version}>
			<p>
				<strong data-graft-state={version.state}>{stateLabels[version.state] ?? version.state}</strong>
				{` · version ${version.version}`}
				{version.unverified ? ' · not verified' : ''}
				{current
					? ` · build ${current.build.provenance.strategy ?? 'compiled'}${current.verification?.passed ? ', verified' : ', not verified yet'}${currentOutdated ? ', earlier UI protocol' : ''}`
					: ' · no build for this WordPress'}
			</p>
			{/* An active customization that shows nowhere: the other states say why themselves. */}
			{version.state === 'active' && version.not_served ? (
				<p data-graft-not-served={version.not_served.code}>
					<strong>Not showing.</strong> {version.not_served.message}
				</p>
			) : null}
			{/* Check and upgrade does not replace a build a maintainer shipped; one made on this site it does (ADR 0019). */}
			{managed && version.state === 'upgrading' && current?.verification?.runner === 'managed' ? (
				<p data-graft-managed-upgrade="">Its maintainer replaces this build with their next bundle.</p>
			) : null}
			{!managed && !own && version.state === 'building' ? (
				<p className="description" data-graft-building-help="">
					{current && !current.verification?.passed && !currentOutdated
						? 'Verify this build (for example with graft site verify) before approving it.'
						: `It stays off until version ${version.version} has a verified build for this site's current surface and UI protocol. Attach one via POST /graft/v1/specs/${version.spec_id}/versions/${version.version}/builds, then approve it.`}
				</p>
			) : null}

			<Heading>Permissions</Heading>
			<ul className="graft-permissions">
				{needed.map((scope) => (
					<li key={scope}>
						{config.scopes[scope] ?? scope}
						{granted.includes(scope) ? ' (granted)' : ' (not granted yet)'}
					</li>
				))}
			</ul>

			{version.manifest.triggers && Object.keys(version.manifest.triggers).length > 0 ? (
				<>
					<Heading>Runs on its own</Heading>
					<p className="description">
						Without anyone viewing it, as {config.triggers?.identity ?? 'the site\'s automation'}: a user with no role of its own that gets only the
						permissions below, only while it runs. You can pause it at any time.
					</p>
					<ul className="graft-trigger-grants">
						{Object.entries(version.manifest.triggers).map(([id, trigger]) => {
							const grantedTo = version.grant?.triggers?.[id] ?? [];
							const limit = config.surface ? triggerLimit(trigger, config.surface) : trigger.limit;
							return (
								<li key={id} data-graft-trigger-grant={id}>
									<strong>{describeWhen(trigger, config.surface ?? undefined)}</strong>
									{limit ? `, at most ${limit} at a time` : ''}
									{' (' + id + '), may:'}
									<ul>
										{trigger.permissions.map((scope) => (
											<li key={scope}>
												{config.scopes[scope] ?? scope}
												{grantedTo.includes(scope) ? ' (granted)' : ' (not granted yet)'}
											</li>
										))}
									</ul>
								</li>
							);
						})}
					</ul>
				</>
			) : null}

			{current ? (
				<>
					<Heading>What is checked</Heading>
					<table className="widefat striped graft-checks">
						<thead>
							<tr>
								<th scope="col">Criterion</th>
								<th scope="col">Check</th>
							</tr>
						</thead>
						<tbody>
							{current.build.checks.map((check, i) => (
								<tr key={i}>
									<td>{criteria.get(check.criterion) ?? check.criterion}</td>
									<td>{describeCheck(check, describers)}</td>
								</tr>
							))}
						</tbody>
					</table>
					{checkAudit.length > 0 ? (
						<div data-graft-check-audit="" style={{ marginTop: 8 }}>
							<Notice status="warning" isDismissible={false}>
								<strong>Check coverage warnings</strong>
								<ul style={{ margin: '6px 0 0 18px', listStyle: 'disc' }}>
									{checkAudit.map((d, i) => (
										<li key={`${d.code}-${i}`} data-graft-audit-code={d.code}>
											{d.message}
										</li>
									))}
								</ul>
							</Notice>
						</div>
					) : null}
				</>
			) : null}

			{prepared.length > 0 ? (
				<p className="description">
					Prepared for other WordPress versions:{' '}
					{prepared.map(([hash, entry]) => `${entry.build.surface.hostVersion ?? hash.slice(0, 15)}${entry.verification?.passed ? ' (verified)' : ''}`).join(', ')}
				</p>
			) : null}

			<div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
				{/* What someone wrote for themselves they may take down; approving is an administrator's. */}
				{(managed ? [] : (actions[version.state] ?? []).filter((action) => !own || action.event === 'archive')).map((action) => (
					<Button
						key={action.event}
						variant={action.primary ? 'primary' : 'secondary'}
						isBusy={busy}
						disabled={busy}
						accessibleWhenDisabled
						aria-describedby={describedBy}
						onClick={() => onEvent(action.event)}
					>
						{action.label}
					</Button>
				))}
				{onEdit ? (
					<Button variant="secondary" disabled={busy || editDisabled} accessibleWhenDisabled aria-describedby={describedBy} onClick={onEdit}>
						Edit
					</Button>
				) : null}
				{onFork ? (
					<Button variant="secondary" disabled={busy} aria-describedby={describedBy} onClick={onFork}>
						Fork
					</Button>
				) : null}
				{onPropose ? (
					<Button variant="secondary" disabled={busy} aria-describedby={describedBy} onClick={onPropose}>
						Propose for site
					</Button>
				) : null}
				{onPromote ? (
					<Button variant="secondary" isBusy={busy} disabled={busy || promoteDisabled} accessibleWhenDisabled aria-describedby={describedBy} onClick={onPromote}>
						Promote to site-wide
					</Button>
				) : null}
				{/* A managed customization belongs to whoever manages the site: no actions on it here, export included. */}
				{managed ? null : (
					<Button variant="tertiary" disabled={busy} aria-describedby={describedBy} onClick={onExport}>
						Export
					</Button>
				)}
			</div>
		</div>
	);
}

/** Notice shown after promoting a personal customization, reflecting whether it is ready to approve. */
export function promoteMessage(
	title: string,
	promoted: Pick<VersionRecord, 'spec_id' | 'version' | 'state'>,
	hasSurface: boolean,
): { message: string; ready: boolean } {
	if (promoted.state === 'needs_approval') {
		return {
			ready: true,
			message: `Promoted "${title}" to a site-wide customization. Review its permissions and approve it to put it live.`,
		};
	}
	const endpoint = `POST /graft/v1/specs/${promoted.spec_id}/versions/${promoted.version}/builds`;
	return {
		ready: false,
		message: hasSurface
			? `Promoted "${title}" to a site-wide customization. It stays off until version ${promoted.version} has a verified build for this site's current surface and UI protocol. Attach one via ${endpoint}, then approve it to put it live.`
			: `Promoted "${title}" to a site-wide customization. It stays off until this site's surface is recorded and version ${promoted.version} has a verified build for it. Attach one via ${endpoint}, then approve it to put it live.`,
	};
}

function clearAuthoringUrlParams(): void {
	if (typeof window === 'undefined' || !window.history?.replaceState) {
		return;
	}
	const url = new URL(window.location.href);
	let changed = false;
	for (const key of ['action', 'slot', 'post_type', 'parent', 'spec']) {
		if (url.searchParams.has(key)) {
			url.searchParams.delete(key);
			changed = true;
		}
	}
	if (changed) {
		window.history.replaceState(null, '', url.toString());
	}
}

function App({ config }: { config: AdminConfig }) {
	// Older plugin code sent no flag: this screen was the administrator's alone.
	const admin = config.admin !== false;
	const [initialIntent] = useState<AuthoringUrlIntent | null>(() =>
		config.policy.authoring && config.surface && typeof window !== 'undefined' ? parseAuthoringParams(window.location.search, config.surface) : null,
	);
	const [specs, setSpecs] = useState<SpecRecord[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const sessionRef = useRef(0);
	const nextSession = () => ++sessionRef.current;
	const [authoring, setAuthoring] = useState(() => initialIntent?.action === 'new');
	const [authoringHandoff, setAuthoringHandoff] = useState<
		| {
				session: number;
				source?: string;
				personal?: boolean;
				scope?: SpecScope | null;
				editingSpecId?: string;
				editingOtherOwner?: string;
				imported?: boolean;
				context?: DraftContext;
				editing?: string;
		  }
		| undefined
	>(() => (initialIntent?.action === 'new' && initialIntent.context ? { session: 0, context: initialIntent.context } : undefined));
	const [pendingEditSpec, setPendingEditSpec] = useState<string | null>(() => (initialIntent?.action === 'edit' ? initialIntent.specId : null));
	const [pendingForkSpec, setPendingForkSpec] = useState<string | null>(() => (initialIntent?.action === 'fork' ? initialIntent.specId : null));
	const [proposing, setProposing] = useState<{ session: number; source: string; heading: string; targetSpecId?: string; fromSpecId?: string } | null>(null);
	const [proposalsRefresh, setProposalsRefresh] = useState(0);
	const [importing, setImporting] = useState(false);
	const [saved, setSaved] = useState<{ message: string; status: 'success' | 'warning' } | null>(null);
	const [snackbars, setSnackbars] = useState<Array<{ id: string; content: string; status?: 'error' | 'success' | 'info' }>>([]);

	const cancelPendingFork = useCallback(() => {
		setPendingForkSpec((current) => {
			if (current !== null) {
				clearAuthoringUrlParams();
			}
			return null;
		});
	}, []);

	const openEdit = useCallback(
		(target: SpecRecord, version: VersionRecord) => {
			const otherOwner =
				target.scope?.type === 'user' && target.owner !== undefined && config.userId !== undefined && target.owner !== config.userId
					? target.owner_name || 'its owner'
					: undefined;
			cancelPendingFork();
			setImporting(false);
			setProposing(null);
			setAuthoringHandoff({
				session: nextSession(),
				source: version.source,
				personal: target.scope?.type === 'user',
				scope: target.scope ?? null,
				editingSpecId: target.spec_id,
				...(otherOwner ? { editingOtherOwner: otherOwner } : {}),
				imported: false,
				editing: target.title,
			});
			setAuthoring(true);
		},
		[cancelPendingFork, config.userId],
	);

	useEffect(() => {
		if (initialIntent?.action === 'new') {
			clearAuthoringUrlParams();
		}
	}, [initialIntent]);

	const notify = useCallback((content: string, status: 'error' | 'success' | 'info' = 'info') => {
		const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		setSnackbars((prev) => [...prev.slice(-3), { id, content, status }]);
	}, []);
	const dismissSnackbar = useCallback((id: string) => {
		setSnackbars((prev) => prev.filter((item) => item.id !== id));
	}, []);

	const openFork = useCallback(
		(source: string, personal: boolean, extraTaken: string[] = []) => {
			cancelPendingFork();
			const taken = [...(specs ?? []).map((s) => s.spec_id), ...extraTaken];
			const forked = forkSpecSource(source, taken);
			if (!forked) {
				const message = 'Could not generate a fresh id for this customization. Copy the spec into a new customization instead.';
				setError(message);
				notify(message, 'error');
				return;
			}
			setImporting(false);
			setProposing(null);
			setAuthoringHandoff({
				session: nextSession(),
				source: forked,
				personal,
				imported: false,
			});
			setAuthoring(true);
		},
		[cancelPendingFork, notify, specs],
	);

	const load = useCallback(async () => {
		try {
			setSpecs(await apiFetch<SpecRecord[]>({ path: '/graft/v1/specs' }));
		} catch (e) {
			const message = (e as { message?: string }).message ?? 'Could not load customizations.';
			setError(message);
			notify(message, 'error');
		}
	}, [notify]);
	useEffect(() => void load(), [load]);

	useEffect(() => {
		if (!pendingEditSpec || !specs) {
			return;
		}
		clearAuthoringUrlParams();
		const target = specs.find((item) => item.spec_id === pendingEditSpec);
		setPendingEditSpec(null);
		if (!target) {
			notify(`Could not open "${pendingEditSpec}" for editing: customization not found.`, 'info');
			return;
		}
		if (target.managed_by !== null) {
			notify(`Cannot edit "${target.title}": it is managed by ${target.managed_by}.`, 'info');
			return;
		}
		const version =
			target.versions.find((v) => v.version === target.active_version) ??
			target.versions.find((v) => !['archived', 'superseded'].includes(v.state)) ??
			target.versions[0];
		if (!version) {
			notify(`Could not open "${target.title}" for editing: no editable version was found.`, 'info');
			return;
		}
		openEdit(target, version);
	}, [notify, openEdit, pendingEditSpec, specs]);

	useEffect(() => {
		if (!pendingForkSpec || !specs) {
			return;
		}
		let cancelled = false;
		const startSession = sessionRef.current;
		void (async () => {
			try {
				const record = await apiFetch<{ spec_id: string; source: string; scope?: SpecScope }>({
					path: `/graft/v1/specs/${encodeURIComponent(pendingForkSpec)}/spec`,
				});
				if (cancelled || sessionRef.current !== startSession) {
					return;
				}
				clearAuthoringUrlParams();
				setPendingForkSpec(null);
				openFork(record.source, !admin || record.scope?.type === 'user', [record.spec_id]);
			} catch (e) {
				if (cancelled || sessionRef.current !== startSession) {
					return;
				}
				clearAuthoringUrlParams();
				setPendingForkSpec(null);
				const message = (e as { message?: string }).message ?? `Could not open "${pendingForkSpec}" for forking.`;
				setError(message);
				notify(message, 'error');
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [admin, notify, openFork, pendingForkSpec, specs]);

	// Starts Playground in this browser and returns a verifier for builds on this site's surface.
	const startVerifier = useCallback(async () => {
		const sandbox = await browserSandbox(playgroundVersion(config.surface!.hostVersion), config.playground);
		return (build: Build, spec: Parameters<typeof verifyBuild>[0]['spec'], grant?: string[], triggerGrant?: Record<string, string[]>) =>
			verifyBuild({
				build,
				spec,
				surface: config.surface!,
				format: wordpressA2UIFormat,
				sandbox,
				createCan,
				...(grant ? { grant } : {}),
				...(triggerGrant ? { triggerGrant } : {}),
			});
	}, [config.playground, config.surface]);

	useEffect(() => {
		if (!config.surface || !config.policy.authoring) {
			return;
		}
		const surface = config.surface;
		return registerGraftWebMcp({
			surface,
			listCustomizations: () => apiFetch<SpecRecord[]>({ path: '/graft/v1/specs' }),
			draftSpec: (request) =>
				draftSpec({
					request,
					surface,
					model: restModel,
					...(!admin ? { scope: 'user' as const, roles: config.roles ?? [] } : {}),
				}),
			saveAndBuildSpec: async (source) => {
				const parsed = validateSpec(source, { surface });
				if (!parsed.ok || !parsed.spec) {
					return { ok: false, diagnostics: parsed.diagnostics };
				}
				const spec = parsed.spec;
				const specHash = await hashSpec(source);
				let verify: ((candidate: Build) => Promise<Awaited<ReturnType<typeof verifyBuild>>>) | undefined;
				if (config.browserVerification) {
					const runVerify = await startVerifier();
					verify = (candidate) => runVerify(candidate, spec);
				} else if (!admin) {
					return { ok: false, error: 'In-browser verification is required for personal customizations.' };
				}
				const compiled = await compileSpec({
					spec,
					specHash,
					surface,
					format: wordpressA2UIFormat,
					model: restModel,
					host: hostGuide,
					...(verify ? { verify } : {}),
				});
				if (!compiled.ok || !compiled.build) {
					return { ok: false, unverifiable: compiled.unverifiable, error: 'Build did not succeed.' };
				}
				const version = await apiFetch<{ version: number }>({
					path: '/graft/v1/specs',
					method: 'POST',
					data: {
						source,
						manifest: spec.manifest,
						title: spec.title,
						...(!admin ? { scope: { type: 'user' } } : {}),
					},
				});
				const stored = await apiFetch<{ state: string }>({
					path: `/graft/v1/specs/${spec.manifest.id}/versions/${version.version}/builds`,
					method: 'POST',
					data: { build: compiled.build, verification: compiled.verification ?? null },
				});
				await load();
				return { ok: true, spec_id: spec.manifest.id, version: version.version, state: stored.state };
			},
		});
	}, [admin, config.browserVerification, config.policy.authoring, config.roles, config.surface, load, startVerifier]);

	const onEvent = async (spec: SpecRecord, version: VersionRecord, event: string) => {
		setBusy(spec.spec_id);
		setError(null);
		try {
			await apiFetch({ path: `/graft/v1/specs/${spec.spec_id}/versions/${version.version}/${event}`, method: 'POST' });
			await load();
		} catch (e) {
			const message = (e as { message?: string }).message ?? 'That did not work.';
			setError(message);
			notify(message, 'error');
		} finally {
			setBusy(null);
		}
	};

	const onExport = async (spec: SpecRecord, version: VersionRecord) => {
		setError(null);
		try {
			await downloadBundle(spec.spec_id, version.version);
		} catch (e) {
			const message = (e as { message?: string }).message ?? 'Could not export this customization.';
			setError(message);
			notify(message, 'error');
		}
	};

	const onPromote = async (spec: SpecRecord) => {
		setBusy(spec.spec_id);
		setError(null);
		try {
			const promoted = await apiFetch<VersionRecord>({ path: `/graft/v1/specs/${spec.spec_id}/promote`, method: 'POST' });
			const { message, ready } = promoteMessage(spec.title, promoted, Boolean(config.surface));
			setSaved({ message, status: ready ? 'success' : 'warning' });
			notify(message, ready ? 'success' : 'info');
			await load();
		} catch (e) {
			const message = (e as { message?: string }).message ?? 'Could not promote this customization.';
			setError(message);
			notify(message, 'error');
		} finally {
			setBusy(null);
		}
	};

	const importsAllowed = config.policy.authoring && config.policy.imports !== false;
	const [aiAvailable, setAiAvailable] = useState(config.ai?.available !== false);
	const connectorsUrl = config.ai?.connectorsUrl ?? null;

	return (
		<div className="graft-admin" style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 960 }}>
			{config.policy.managedBy || config.policy.slots || config.policy.scopes || config.policy.triggers !== null || !config.policy.authoring || config.policy.imports === false ? <PolicyNotice policy={config.policy} /> : null}
			{config.safeMode ? (
				<Notice status="warning" isDismissible={false}>
					<span data-graft-safe-mode="">
						Safe mode is on (<code>GRAFT_SAFE_MODE</code> in the site configuration): no customization is shown and none acts on its own. Archive the one that
						causes trouble here, then turn safe mode off.
					</span>
				</Notice>
			) : null}
			{config.policy.authoring && !aiAvailable && !authoring ? (
				<Notice status="warning" isDismissible={false}>
					<span data-graft-ai-unavailable="">
						No AI connector is configured on this site.{' '}
						{connectorsUrl ? (
							<>
								Configure one under <a href={connectorsUrl}>Settings → Connectors</a> to draft and build customizations.
							</>
						) : (
							'Ask an administrator to configure one under Settings → Connectors.'
						)}
					</span>
				</Notice>
			) : null}
			{admin ? null : (
				<p data-graft-mine="">
					Customizations you wrote for yourself. Nobody else sees them, and they can only do what you can do on this site.
				</p>
			)}
			{config.surface || !admin ? null : <RecordSurface />}
			{admin && config.surface && config.triggers ? <Automation surface={config.surface} scopes={config.scopes} /> : null}
			{admin && config.surface && config.browserVerification && specs ? (
				<Upgrades
					candidates={upgradeCandidates(specs, config.surface.hash)}
					surface={config.surface}
					// Rebuilding goes through the site's AI client, where the policy lets customizations be written here.
					{...(config.policy.authoring ? { model: restModel } : {})}
					startVerifier={async () => {
						const verify = await startVerifier();
						return (build, grant, spec, triggerGrant) => verify(build, spec, grant, triggerGrant);
					}}
					onDone={() => void load()}
				/>
			) : null}
			{error ? (
				<Notice status="error" onRemove={() => setError(null)}>
					{error}
				</Notice>
			) : null}
			{saved ? (
				<Notice status={saved.status} onRemove={() => setSaved(null)}>
					{saved.message}
				</Notice>
			) : null}
			{config.surface && !authoring && !importing && config.policy.authoring ? (
				<div style={{ display: 'flex', gap: 8 }}>
					<Button
						variant="primary"
						onClick={() => {
							cancelPendingFork();
							setProposing(null);
							setAuthoringHandoff({ session: nextSession() });
							setAuthoring(true);
						}}
					>
						New customization
					</Button>
					{importsAllowed ? (
						<Button
							variant="secondary"
							onClick={() => {
								cancelPendingFork();
								setImporting(true);
							}}
						>
							Import
						</Button>
					) : null}
				</div>
			) : null}
			{config.surface && importing ? (
				<Card>
					<CardHeader>
						<h2 style={{ margin: 0, fontSize: 'inherit' }}>Import customization</h2>
					</CardHeader>
					<CardBody>
						<ImportPanel
							surface={config.surface}
							existing={specs ?? []}
							personalOnly={!admin}
							selfService={config.selfService ?? []}
							roles={config.roles ?? []}
							{...(config.browserVerification ? { startVerifier } : {})}
							onOpenInEditor={(source, personal) => {
								cancelPendingFork();
								setImporting(false);
								setProposing(null);
								setAuthoringHandoff({ session: nextSession(), source, personal, imported: true });
								setAuthoring(true);
							}}
							onCancel={() => setImporting(false)}
							onImported={(message) => {
								setImporting(false);
								setSaved({ message, status: 'success' });
								notify(message, 'success');
								void load();
							}}
						/>
					</CardBody>
				</Card>
			) : null}
			{config.surface && authoring ? (
				<Card>
					<CardHeader>
						<h2 style={{ margin: 0, fontSize: 'inherit' }}>{authoringHandoff?.editing ? `Edit customization: ${authoringHandoff.editing}` : 'New customization'}</h2>
					</CardHeader>
					<CardBody>
						<Authoring
							key={authoringHandoff?.session ?? 0}
							surface={config.surface}
							scopes={config.scopes}
							aiAvailable={aiAvailable}
							connectorsUrl={connectorsUrl}
							onAiReady={() => setAiAvailable(true)}
							onNotify={notify}
							personalOnly={!admin}
							selfService={config.selfService ?? []}
							roles={config.roles ?? []}
							{...(authoringHandoff?.source !== undefined ? { initialSource: authoringHandoff.source } : {})}
							{...(authoringHandoff?.personal !== undefined ? { initialPersonal: authoringHandoff.personal } : {})}
							{...(authoringHandoff?.scope !== undefined ? { initialScope: authoringHandoff.scope } : {})}
							{...(authoringHandoff?.editingSpecId ? { editingSpecId: authoringHandoff.editingSpecId } : {})}
							{...(authoringHandoff?.editingOtherOwner ? { editingOtherOwner: authoringHandoff.editingOtherOwner } : {})}
							{...(authoringHandoff?.imported !== undefined ? { imported: authoringHandoff.imported } : {})}
							{...(authoringHandoff?.context ? { initialContext: authoringHandoff.context } : {})}
							{...(config.browserVerification
								? {
										startVerifier: async () => {
											const verify = await startVerifier();
											return (build: Build, spec: Parameters<typeof verifyBuild>[0]['spec']) => verify(build, spec);
										},
									}
								: {})}
							onCancel={() => {
								setAuthoring(false);
								setAuthoringHandoff(undefined);
							}}
							onSaved={(message) => {
								setAuthoring(false);
								setAuthoringHandoff(undefined);
								setSaved({ message, status: 'success' });
								notify(message, 'success');
								void load();
							}}
						/>
					</CardBody>
				</Card>
			) : null}
			{config.surface && proposing ? (
				<ProposeForm
					key={proposing.session}
					surface={config.surface}
					initialSource={proposing.source}
					heading={proposing.heading}
					{...(proposing.targetSpecId ? { targetSpecId: proposing.targetSpecId } : {})}
					{...(proposing.fromSpecId ? { fromSpecId: proposing.fromSpecId } : {})}
					onCancel={() => setProposing(null)}
					onSubmitted={(proposal) => {
						setProposing(null);
						setProposalsRefresh((n) => n + 1);
						const message = `Submitted proposal for "${proposal.title}". An administrator will review it.`;
						setSaved({ message, status: 'success' });
						notify(message, 'success');
					}}
				/>
			) : null}
			{config.surface && config.policy.authoring ? (
				<ProposalsPanel
					admin={admin}
					scopes={config.scopes}
					refreshKey={proposalsRefresh}
					onNotify={notify}
					onAccepted={({ version }) => {
						void load();
						if (version.state === 'draft') {
							cancelPendingFork();
							setImporting(false);
							setProposing(null);
							setAuthoringHandoff({
								session: nextSession(),
								source: version.source,
								personal: false,
								scope: version.scope ?? null,
								imported: false,
							});
							setAuthoring(true);
						}
					}}
				/>
			) : null}
			{!admin && config.surface && config.policy.authoring ? (
				<SharedSpecsPanel
					onNotify={notify}
					onFork={(shared) => openFork(shared.source, true, [shared.spec_id])}
					onProposeEdit={(shared) => {
						cancelPendingFork();
						setImporting(false);
						setAuthoring(false);
						setProposing({
							session: nextSession(),
							source: shared.source,
							heading: `Propose changes to "${shared.title}"`,
							targetSpecId: shared.spec_id,
						});
					}}
				/>
			) : null}
			{specs === null ? <Spinner /> : null}
			{specs?.length === 0 ? <p>{admin ? 'No customizations yet.' : 'You have not written any yet.'}</p> : null}
			{specs?.map((spec) => {
				// What is live, and separately the newest version waiting to
				// replace it, so a new draft never hides the live one.
				const active = spec.versions.find((v) => v.version === spec.active_version);
				const pending = spec.versions.find(
					(v) => v.version > (active?.version ?? 0) && !['superseded', 'archived', 'rejected'].includes(v.state),
				);
				const shown = [active, pending].filter((v): v is VersionRecord => Boolean(v));
				if (shown.length === 0 && spec.versions[0]) {
					shown.push(spec.versions[0]);
				}
				return (
					<div key={spec.spec_id} data-graft-spec={spec.spec_id}>
						<Card>
							<CardHeader>
								<h2 id={`graft-spec-${spec.spec_id}-title`} style={{ margin: 0, fontSize: 'inherit' }}>
									{spec.title}
								</h2>{' '}
								<code id={`graft-spec-${spec.spec_id}-id`}>{spec.spec_id}</code>
								{spec.managed_by ? <span data-graft-managed-by={spec.managed_by}> · Managed by {spec.managed_by}</span> : null}
								{spec.scope?.type === 'user' ? <span data-graft-personal=""> · Only for {spec.owner_name || 'its owner'}</span> : null}
							</CardHeader>
							<CardBody>
								{shown.map((version, i) => (
									<div key={version.version} data-graft-role={i === 0 && version === active ? 'active' : 'pending'}>
										{i > 0 ? <h3>Newer version</h3> : null}
										<Version
											version={version}
											level={i > 0 ? 4 : 3}
											describedBy={`graft-spec-${spec.spec_id}-title graft-spec-${spec.spec_id}-id`}
											config={config}
											busy={busy === spec.spec_id}
											managed={spec.managed_by !== null}
											own={!admin}
											onEvent={(event) => void onEvent(spec, version, event)}
											{...(config.surface && config.policy.authoring && spec.managed_by === null
												? {
														onEdit: () => openEdit(spec, version),
														editDisabled: authoring,
														onFork: () => openFork(version.source, !admin || spec.scope?.type === 'user'),
													}
												: {})}
											{...(!admin && config.surface && config.policy.authoring && i === 0 && spec.scope?.type === 'user' && spec.managed_by === null && !['archived', 'rejected', 'superseded'].includes(version.state)
												? {
														onPropose: () => {
															cancelPendingFork();
															setImporting(false);
															setAuthoring(false);
															setProposing({
																session: nextSession(),
																source: version.source,
																heading: `Propose "${spec.title}" for the site`,
																fromSpecId: spec.spec_id,
															});
														},
													}
												: {})}
											onExport={() => void onExport(spec, version)}
											{...(admin && i === 0 && spec.scope?.type === 'user' && spec.managed_by === null && !['archived', 'rejected', 'superseded'].includes(version.state)
												? { onPromote: () => void onPromote(spec), promoteDisabled: authoring && authoringHandoff?.editingSpecId === spec.spec_id }
												: {})}
										/>
									</div>
								))}
							</CardBody>
						</Card>
					</div>
				);
			})}
			{admin ? <History scopes={config.scopes} /> : null}
			{admin ? <AdvancedSettings connectorsUrl={connectorsUrl} onNotify={notify} /> : null}
			{SnackbarList && snackbars.length > 0 ? (
				<div
					className="graft-snackbars"
					style={{
						position: 'fixed',
						bottom: 24,
						right: 24,
						zIndex: 100000,
						maxWidth: 420,
					}}
				>
					<SnackbarList notices={snackbars} onRemove={dismissSnackbar} />
				</div>
			) : null}
		</div>
	);
}

/** Who maintains the site, and what they let customizations do. */
function PolicyNotice({ policy }: { policy: AdminConfig['policy'] }) {
	const who = policy.managedBy ?? 'Whoever maintains this site';
	return (
		<Notice status="info" isDismissible={false}>
			<div data-graft-policy="">
				<p>
					{policy.managedBy ? <>This site is maintained by <strong>{policy.managedBy}</strong>. </> : null}
					{policy.authoring ? null : `${who} does not allow new customizations here; the ones below come with the site.`}
				</p>
				{policy.authoring && policy.imports === false ? <p>{who} does not allow importing customizations from outside this site.</p> : null}
				{policy.authoring && policy.slots ? <p>Customizations can go in: {policy.slots.join(', ')}.</p> : null}
				{policy.authoring && policy.scopes ? <p>Customizations may: {policy.scopes.map((s) => s.charAt(0).toLowerCase() + s.slice(1)).join('; ')}.</p> : null}
				{policy.triggers === false ? <p>Customizations may not act on their own.</p> : null}
				{policy.triggers ? <p>On their own, customizations may only: {policy.triggers.map((s) => s.charAt(0).toLowerCase() + s.slice(1)).join('; ')}.</p> : null}
				{policy.contact ? (
					<p>
						For anything else, ask {policy.managedBy ?? 'them'}:{' '}
						<a href={policy.contact.includes('@') && !policy.contact.startsWith('http') ? `mailto:${policy.contact}` : policy.contact}>{policy.contact}</a>
					</p>
				) : null}
			</div>
		</Notice>
	);
}

/**
 * Active versions waiting for an upgrade that have a verified build: what
 * the upgrade ladder can try to carry over. That includes one whose current
 * build was saved by a request cut short before it put the version back:
 * the ladder checks that build again and attaches it.
 */
function upgradeCandidates(specs: SpecRecord[], hash: string): UpgradeCandidate[] {
	const candidates: UpgradeCandidate[] = [];
	for (const spec of specs) {
		const version = spec.versions.find((v) => v.version === spec.active_version);
		const ready = version?.builds[hash];
		if (!version || version.state !== 'upgrading') {
			continue;
		}
		// The build a maintainer shipped for this surface is replaced by their next bundle, not from here (the site refuses it).
		if (spec.managed_by && ready?.verification?.runner === 'managed') {
			continue;
		}
		// A verified build for this surface in the protocol drawn now is checked again as it is; otherwise the latest verified one is carried over.
		const current = ready?.verification?.passed && wordpressA2UIFormat.handles(ready.build) && !wordpressA2UIFormat.outdated?.(ready.build) ? ready : undefined;
		const previous =
			current ??
			Object.values(version.builds)
				.filter((entry) => entry.verification?.passed)
				.sort((a, b) => b.attached.localeCompare(a.attached))[0];
		if (previous) {
			candidates.push({ specId: spec.spec_id, title: spec.title, version: version.version, source: version.source, grant: version.grant?.scopes ?? [], ...(version.grant?.triggers ? { triggerGrant: version.grant.triggers } : {}), build: previous.build });
		}
	}
	return candidates;
}

const root = document.getElementById('graft-admin');
if (root && window.graftAdmin) {
	createRoot(root).render(<App config={window.graftAdmin} />);
}
