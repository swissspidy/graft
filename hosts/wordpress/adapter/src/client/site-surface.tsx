import { useEffect, useState } from 'react';
import apiFetch from '@wordpress/api-fetch';
import { Button, Notice, Spinner } from '@wordpress/components';
import { compileSpec, hasErrors, upgradeBuild, validateSpec, validateSurface, type Build, type ModelClient, type Surface, type UpgradeResult, type Verification } from '@swissspidy/graft-core';
import { wordpressA2UIFormat } from '../a2ui.ts';
import { hostGuide } from '../guide.ts';
import { assembleSurface } from '../assemble.ts';
import type { HostDump } from '../surface-types.ts';

/**
 * A site whose surface no shipped snapshot describes (its own post types,
 * fields and taxonomies, or a WordPress version the plugin does not know
 * yet) records its own: the host dump is assembled here, with the same code
 * that generates the shipped snapshots, and the plugin checks that it
 * describes this site before keeping it (store_site_surface()).
 */
export async function recordSiteSurface(): Promise<string> {
	const dump = await apiFetch<HostDump>({ path: '/graft/v1/host-surface' });
	const surface = await assembleSurface(dump);
	const { diagnostics } = await validateSurface(surface);
	if (hasErrors(diagnostics)) {
		throw new Error(`This site's surface is not valid: ${diagnostics.map((d) => d.message).join(' ')}`);
	}
	const { hash } = await apiFetch<{ hash: string }>({ path: '/graft/v1/surfaces', method: 'POST', data: { surface } });
	return hash;
}

// Notice renders its children to a string for screen readers, running their
// hooks as its own; a Button or Spinner in there breaks it when they change.
// So every Notice here with components in it is given its message as text.
const failedMessage = 'No customization is shown: this site exposes content or a version of WordPress Graft has no surface for, and recording it failed.';
const recordingMessage = 'This site exposes content Graft has not seen yet. Recording its surface…';

/** Records the site's surface as soon as the screen opens, then reloads it with the new surface. */
export function RecordSurface() {
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let stopped = false;
		recordSiteSurface().then(
			() => {
				if (!stopped) {
					window.location.reload();
				}
			},
			(e: unknown) => {
				if (!stopped) {
					setError(e instanceof Error ? e.message : ((e as { message?: string }).message ?? 'Could not record the surface.'));
				}
			},
		);
		return () => {
			stopped = true;
		};
	}, [attempt]);
	return error ? (
		<Notice status="error" isDismissible={false} spokenMessage={`${failedMessage} ${error}`}>
			<p>
				{failedMessage} {error}
			</p>
			<Button
				variant="secondary"
				onClick={() => {
					setError(null);
					setAttempt((n) => n + 1);
				}}
			>
				Try again
			</Button>
		</Notice>
	) : (
		<Notice status="info" isDismissible={false} spokenMessage={recordingMessage}>
			<span data-graft-recording-surface="">
				<Spinner /> {recordingMessage}
			</span>
		</Notice>
	);
}

/** A version that waits for a build for this site's surface, and the verified build it has for another one. */
export interface UpgradeCandidate {
	specId: string;
	title: string;
	version: number;
	source: string;
	grant: string[];
	/** What each trigger's automation was granted, when the version has triggers. */
	triggerGrant?: Record<string, string[]>;
	build: Build;
}

interface Outcome {
	title: string;
	result?: UpgradeResult;
	error?: string;
	/** The build was saved, but the version stayed hidden: another version took the slot, or the site changed again. */
	notBack?: boolean;
}

const outcomeLabels: Record<string, string> = {
	survived: 'works unchanged, and is back',
	migrated: 'was updated automatically, and is back',
	reanchored: 'moved to a new place, and is back',
	regenerated: 'was rebuilt, and is back',
	needs_approval: 'works again once you approve new permissions',
	failed: 'could not be upgraded; it needs a new build',
};

const notBack = 'was upgraded and saved, but is not shown again: another version of it is active now, or the site changed again';

/**
 * Takes customizations to the site's current surface with the upgrade
 * ladder, verified in Playground in this browser: after the site's content
 * model changed, its surface was recorded for the first time, or Graft
 * started drawing another UI protocol. Builds that pass are attached, which
 * puts each version back (or asks for the new permissions). With a model,
 * the last rung recompiles a customization nothing mechanical could carry
 * over, with its frozen checks (ADR 0019).
 */
export function Upgrades({
	candidates,
	surface,
	model,
	startVerifier,
	onDone,
}: {
	candidates: UpgradeCandidate[];
	surface: Surface & { hash: string };
	model?: ModelClient;
	startVerifier: () => Promise<(build: Build, grant: string[], spec: NonNullable<ReturnType<typeof validateSpec>['spec']>, triggerGrant?: Record<string, string[]>) => Promise<Verification>>;
	onDone(): void;
}) {
	const [running, setRunning] = useState(false);
	const [outcomes, setOutcomes] = useState<Outcome[]>([]);
	if (candidates.length === 0 && outcomes.length === 0) {
		return null;
	}

	const run = async () => {
		setRunning(true);
		setOutcomes([]);
		try {
			const verify = await startVerifier();
			for (const candidate of candidates) {
				const outcome = await upgradeOne(candidate, surface, verify, model);
				setOutcomes((current) => [...current, outcome]);
			}
		} catch (e) {
			setOutcomes((current) => [...current, { title: 'Upgrade', error: e instanceof Error ? e.message : String(e) }]);
		} finally {
			setRunning(false);
			onDone();
		}
	};

	// A candidate whose last build is for this very surface waits only because Graft draws another UI protocol now.
	const siteChanged = candidates.some((c) => c.build.surface.hash !== surface.hash);
	const graftUpdated = candidates.some((c) => c.build.surface.hash === surface.hash);
	const cause = siteChanged && graftUpdated ? 'this site changed and Graft was updated' : siteChanged ? 'this site changed' : 'Graft was updated';
	const intro =
		candidates.length > 0
			? `${candidates.length === 1 ? 'One customization is' : `${candidates.length} customizations are`} not shown because ${cause} (${candidates.map((c) => c.title).join(', ')}). Graft can check ${candidates.length === 1 ? 'it' : 'them'} against the site as it is now, in a throwaway copy of WordPress in your browser.${model ? " One that can only be rebuilt is sent to the site's AI service: its spec, its checks and its earlier build." : ''}`
			: null;
	const lines = outcomes.map(
		(o) =>
			`${o.error ?? (o.notBack ? notBack : outcomeLabels[o.result!.outcome])}${o.result && o.result.outcome !== 'survived' ? ` (${o.result.path.map((step) => step.note).join('; ')})` : ''}`,
	);
	return (
		<Notice status="warning" isDismissible={false} spokenMessage={[intro, ...outcomes.map((o, i) => `${o.title} ${lines[i]}`)].filter(Boolean).join(' ')}>
			<div data-graft-upgrades="">
				{intro ? <p>{intro}</p> : null}
				{outcomes.length > 0 ? (
					<ul>
						{outcomes.map((o, i) => (
							<li key={i} data-graft-upgrade-outcome={o.result?.outcome ?? 'error'}>
								<strong>{o.title}</strong> {lines[i]}
							</li>
						))}
					</ul>
				) : null}
				{candidates.length > 0 ? (
					<Button variant="primary" isBusy={running} disabled={running} onClick={() => void run()}>
						{running ? 'Checking…' : 'Check and upgrade'}
					</Button>
				) : null}
			</div>
		</Notice>
	);
}

async function upgradeOne(
	candidate: UpgradeCandidate,
	to: Surface & { hash: string },
	verify: (build: Build, grant: string[], spec: NonNullable<ReturnType<typeof validateSpec>['spec']>, triggerGrant?: Record<string, string[]>) => Promise<Verification>,
	model?: ModelClient,
): Promise<Outcome> {
	try {
		const from = await apiFetch<Surface>({ path: `/graft/v1/surfaces/${candidate.build.surface.hash}` });
		const { spec } = validateSpec(candidate.source);
		if (!spec) {
			return { title: candidate.title, error: 'has a spec this version of Graft cannot read.' };
		}
		const result = await upgradeBuild({
			build: candidate.build,
			spec,
			specHash: candidate.build.spec.hash,
			grant: candidate.grant,
			...(candidate.triggerGrant ? { triggerGrant: candidate.triggerGrant } : {}),
			from,
			to,
			format: wordpressA2UIFormat,
			verify: (build, grant, triggerGrant) => verify(build, grant, spec, triggerGrant),
			...(model
				? {
						regenerate: async ({ previous, checks, surface: target }: { previous: Build; checks: Build['checks']; surface: Surface }) => {
							const compiled = await compileSpec({ spec, specHash: candidate.build.spec.hash, surface: target, format: wordpressA2UIFormat, model, host: hostGuide, previous, checks });
							return compiled.ok ? compiled.build : undefined;
						},
					}
				: {}),
		});
		if (result.build && result.verification) {
			const attached = await apiFetch<{ state: string }>({
				path: `/graft/v1/specs/${candidate.specId}/versions/${candidate.version}/builds`,
				method: 'POST',
				data: { build: result.build, verification: { ...result.verification, runner: 'browser-upgrade' } },
			});
			// The site puts a version back only while it still owns the active slot (ADR 0019).
			if (attached.state === 'upgrading') {
				return { title: candidate.title, result, notBack: true };
			}
		}
		return { title: candidate.title, result };
	} catch (e) {
		return { title: candidate.title, error: e instanceof Error ? e.message : ((e as { message?: string }).message ?? String(e)) };
	}
}
