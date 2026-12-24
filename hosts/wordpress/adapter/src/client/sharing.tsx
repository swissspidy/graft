import { Fragment, useMemo, useRef, useState } from 'react';
import apiFetch from '@wordpress/api-fetch';
import { Button, CheckboxControl, Notice } from '@wordpress/components';
import {
	extractRefs,
	hashSpec,
	upgradeBuild,
	validateBuild,
	validateSpec,
	type Build,
	type CustomizationBundle,
	type Spec,
	type Surface,
	type Verification,
} from '@swissspidy/graft-core';
import { wordpressA2UIFormat } from '../a2ui.ts';

export interface ParsedImport {
	kind: 'bundle' | 'spec';
	source: string;
	builds: Array<{ build: Build; verification?: Verification | null }>;
}

/**
 * Parses pasted or uploaded text as either a CustomizationBundle JSON file
 * (.graft.json) or a raw Markdown spec (.md). Never trusts the bundle's
 * stored manifest, hash, refs or verification.
 */
export function parseImportText(raw: string): { ok: true; value: ParsedImport } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (!trimmed) {
		return { ok: false, error: 'Paste or choose a .graft.json bundle or a .md spec file.' };
	}
	if (trimmed.startsWith('{')) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch (e) {
			return { ok: false, error: `That JSON could not be parsed: ${e instanceof Error ? e.message : String(e)}` };
		}
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			return { ok: false, error: 'Expected a customization bundle object.' };
		}
		const obj = parsed as Partial<CustomizationBundle>;
		if (obj.graft !== 1 || obj.kind !== 'customization' || typeof obj.spec?.source !== 'string') {
			return { ok: false, error: 'Not a Graft v1 customization bundle (expected graft: 1, kind: "customization", and spec.source).' };
		}
		const builds = Array.isArray(obj.builds)
			? obj.builds.filter((entry): entry is { build: Build; verification: Verification } => Boolean(entry && typeof entry === 'object' && entry.build && typeof entry.build === 'object'))
			: [];
		return { ok: true, value: { kind: 'bundle', source: obj.spec.source, builds } };
	}
	return { ok: true, value: { kind: 'spec', source: raw, builds: [] } };
}

/** Picks the best bundled build for a target surface: exact hash match first, else any build for the same host. */
export function pickBundledBuild(
	builds: Array<{ build: Build; verification?: Verification | null }>,
	surface: Surface & { hash: string },
): { build: Build; exact: boolean } | null {
	const exact = builds.find((entry) => entry.build.surface?.hash === surface.hash);
	if (exact) {
		return { build: exact.build, exact: true };
	}
	const sameHost = builds.find((entry) => entry.build.surface?.host === surface.host);
	if (sameHost) {
		return { build: sameHost.build, exact: false };
	}
	return null;
}

/** Downloads one customization version as a portable <spec-id>.graft.json bundle. */
export async function downloadBundle(specId: string, version?: number): Promise<void> {
	const query = version ? `?version=${version}` : '';
	const bundle = await apiFetch<CustomizationBundle>({ path: `/graft/v1/specs/${specId}/export${query}` });
	const blob = new Blob([JSON.stringify(bundle, null, '\t') + '\n'], { type: 'application/json' });
	const url = URL.createObjectURL(blob);
	try {
		const link = document.createElement('a');
		link.href = url;
		link.download = `${specId}.graft.json`;
		document.body.appendChild(link);
		link.click();
		link.remove();
	} finally {
		URL.revokeObjectURL(url);
	}
}

export interface ExistingSpecSummary {
	spec_id: string;
	managed_by: string | null;
	scope?: { type: 'org' | 'team' | 'user'; role?: string } | null;
}

export interface ImportPanelProps {
	surface: Surface & { hash: string };
	existing: ExistingSpecSummary[];
	personalOnly?: boolean;
	selfService?: string[];
	roles?: string[];
	startVerifier?: () => Promise<(build: Build, spec: Spec, grant?: string[], triggerGrant?: Record<string, string[]>) => Promise<Verification>>;
	onOpenInEditor(source: string, personal: boolean): void;
	onCancel(): void;
	onImported(message: string): void;
}

export function ImportPanel({
	surface,
	existing,
	personalOnly = false,
	selfService = [],
	roles = [],
	startVerifier,
	onOpenInEditor,
	onCancel,
	onImported,
}: ImportPanelProps) {
	const [text, setText] = useState('');
	const [chosePersonal, setPersonal] = useState(false);
	const [busy, setBusy] = useState(false);
	const [reading, setReading] = useState(false);
	const [log, setLog] = useState<string[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [fallbackSource, setFallbackSource] = useState<string | null>(null);
	const inputVersion = useRef(0);

	const personal = personalOnly || chosePersonal;
	const parsed = useMemo(() => (text.trim() ? parseImportText(text) : null), [text]);
	const validation = useMemo(() => (parsed?.ok ? validateSpec(parsed.value.source, { surface }) : null), [parsed, surface]);
	const bundled = useMemo(() => (parsed?.ok ? pickBundledBuild(parsed.value.builds, surface) : null), [parsed, surface]);

	const specId = validation?.spec?.manifest.id;
	const match = specId ? existing.find((item) => item.spec_id === specId) : undefined;
	const scopeType = personal ? 'user' : 'org';
	const conflict = match
		? match.managed_by !== null
			? `"${specId}" is managed by ${match.managed_by} and cannot be overwritten.`
			: (match.scope?.type ?? 'org') !== scopeType
				? `"${specId}" already exists with another scope (${match.scope?.type ?? 'org'}).`
				: null
		: null;

	const audience = validation?.spec?.manifest.audience ?? [];
	const notForMe = personal && audience.length > 0 && !audience.some((role) => roles.includes(role));

	const onFile = async (file: File | undefined) => {
		if (!file) {
			return;
		}
		const token = ++inputVersion.current;
		setReading(true);
		setError(null);
		setFallbackSource(null);
		try {
			const contents = await file.text();
			if (inputVersion.current === token) {
				setText(contents);
			}
		} catch (e) {
			if (inputVersion.current === token) {
				setError(e instanceof Error ? e.message : String(e));
			}
		} finally {
			if (inputVersion.current === token) {
				setReading(false);
			}
		}
	};

	const runImport = async () => {
		if (!parsed?.ok || !validation?.spec || conflict || reading) {
			return;
		}
		const spec = validation.spec;
		const source = parsed.value.source;
		if (!bundled) {
			onOpenInEditor(source, personal);
			return;
		}

		setBusy(true);
		setError(null);
		setFallbackSource(null);
		setLog([]);
		try {
			const specHash = await hashSpec(source);
			// Recompute refs and re-stamp spec hash from the imported source; never trust sender claims.
			let candidate: Build = structuredClone(bundled.build);
			candidate.spec = { id: spec.manifest.id, hash: specHash };

			let verify: ((build: Build, spec: Spec, grant?: string[], triggerGrant?: Record<string, string[]>) => Promise<Verification>) | undefined;
			let sandboxFailed: string | null = null;
			if (personalOnly && !startVerifier) {
				setError('This site does not check customizations in the browser, so you cannot import your own here. Ask an administrator.');
				return;
			}
			if (startVerifier) {
				setLog(['Starting a private WordPress in this browser to re-verify the imported build…']);
				try {
					verify = await startVerifier();
				} catch (e) {
					sandboxFailed = (e as { message?: string }).message ?? 'it did not start';
					if (personalOnly) {
						setError(`The private WordPress that runs the checks could not start in this browser (${sandboxFailed}), and your customization can only be saved once its checks pass.`);
						return;
					}
					setLog((lines) => [...lines, `The private WordPress could not start (${sandboxFailed}); saving as an unverified draft.`]);
				}
			}

			let verification: Verification | null = null;

			try {
				if (!bundled.exact && verify) {
					// Try the upgrade ladder if this site knows the source surface; otherwise re-verify directly against this surface.
					let fromSurface: Surface | null = null;
					try {
						fromSurface = await apiFetch<Surface>({ path: `/graft/v1/surfaces/${candidate.surface.hash}` });
					} catch {
						fromSurface = null;
					}
					if (fromSurface) {
						// Recompute refs against the source surface so sender-provided refs cannot steer staticCheck().
						candidate.refs = extractRefs(candidate, fromSurface, wordpressA2UIFormat);
						setLog((lines) => [...lines, 'The bundle was built for another surface; trying the upgrade ladder…']);
						const upgraded = await upgradeBuild({
							build: candidate,
							spec,
							specHash,
							grant: spec.manifest.permissions,
							from: fromSurface,
							to: surface,
							format: wordpressA2UIFormat,
							verify: (b, g, tg) => verify!(b, spec, g, tg),
						});
						const upgradedBuild = upgraded.build;
						// A brand-new imported version must match its spec's mount slot and requested permissions;
						// reanchored or needs_approval upgrades require updating the spec in the editor first.
						const strictCheck =
							upgradedBuild && upgraded.verification?.passed && (upgraded.outcome === 'survived' || upgraded.outcome === 'migrated')
								? await validateBuild(upgradedBuild, surface, { format: wordpressA2UIFormat, spec: { spec, hash: specHash } })
								: null;
						const strictErrors = strictCheck?.diagnostics.filter((d) => d.severity === 'error') ?? [];
						if (upgradedBuild && upgraded.verification?.passed && strictCheck && strictErrors.length === 0) {
							candidate = upgradedBuild;
							verification = upgraded.verification;
							setLog((lines) => [...lines, `Upgraded (${upgraded.outcome}) and all checks pass on this site.`]);
						} else {
							const detail =
								upgraded.outcome === 'needs_approval'
									? 'the upgraded build needs permissions the imported spec does not request'
									: upgraded.outcome === 'reanchored'
										? 'the upgraded build mounts in a different slot than the imported spec'
										: strictErrors.length > 0
											? strictErrors.map((d) => d.message).join(' ')
											: upgraded.outcome;
							setError(`The bundled build could not be imported directly for this site (${detail}). Open its spec in the editor to update and compile a fresh build.`);
							setFallbackSource(source);
							return;
						}
					}
				}

				if (!verification) {
					candidate = {
						...candidate,
						surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash },
					};
					candidate.refs = extractRefs(candidate, surface, wordpressA2UIFormat);
					const check = await validateBuild(candidate, surface, { format: wordpressA2UIFormat, spec: { spec, hash: specHash } });
					const errors = check.diagnostics.filter((d) => d.severity === 'error');
					if (errors.length > 0) {
						setError(`The bundled build does not fit this site's surface: ${errors.map((d) => d.message).join(' ')}`);
						setFallbackSource(source);
						return;
					}
					if (verify) {
						setLog((lines) => [...lines, 'Running the build\'s checks against this site…']);
						verification = await verify(candidate, spec);
						if (!verification.passed) {
							const failed = verification.results.filter((r) => !r.passed).map((r) => r.criterion);
							setError(`Checks failed on this site (${failed.join(', ') || 'unchecked criteria'}). You can open its spec in the editor to recompile.`);
							setFallbackSource(source);
							return;
						}
						setLog((lines) => [...lines, 'All checks pass on this site.']);
					}
				}
			} catch (e) {
				const detail = e instanceof Error ? e.message : ((e as { message?: string }).message ?? String(e));
				setError(`The bundled build could not be verified on this site (${detail}). Open its spec in the editor to compile a fresh build.`);
				setFallbackSource(source);
				return;
			}

			const version = await apiFetch<{ version: number; state: string }>({
				path: '/graft/v1/specs',
				method: 'POST',
				data: {
					source,
					manifest: spec.manifest,
					title: spec.title,
					scope: { type: scopeType },
					imported: true,
				},
			});
			const attached = await apiFetch<{ state: string }>({
				path: `/graft/v1/specs/${spec.manifest.id}/versions/${version.version}/builds`,
				method: 'POST',
				data: {
					build: candidate,
					verification: verification ? { ...verification, runner: 'browser-import' } : null,
				},
			});

			const msg =
				attached.state === 'active'
					? `Imported "${spec.title}" (version ${version.version}) and put it live.`
					: verification
						? `Imported "${spec.title}" (version ${version.version}): its checks passed on this site and it is ready for approval.`
						: `Imported "${spec.title}" (version ${version.version}) as an unverified draft${sandboxFailed ? ` (${sandboxFailed})` : ''}.`;
			onImported(msg);
		} catch (e) {
			setError(e instanceof Error ? e.message : ((e as { message?: string }).message ?? String(e)));
		} finally {
			setBusy(false);
		}
	};

	const specErrors = validation?.diagnostics.filter((d) => d.severity === 'error') ?? [];
	const specWarnings = validation?.diagnostics.filter((d) => d.severity === 'warning') ?? [];
	const canSubmit = Boolean(parsed?.ok && validation?.spec && specErrors.length === 0 && !conflict && !notForMe && !busy && !reading);
	const needsAdmin =
		personal &&
		Boolean(
			validation?.spec &&
				(Object.keys(validation.spec.manifest.triggers ?? {}).length > 0 ||
					validation.spec.manifest.permissions.some((scope) => !selfService.includes(scope))),
		);

	return (
		<div className="graft-import" data-graft-import="" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
			<p style={{ margin: 0 }}>
				Choose a <code>.graft.json</code> customization bundle or a <code>.md</code> spec file, or paste its contents below.
				Bundled builds are always re-verified against this site before anything can be approved.
			</p>
			<div>
				<input
					type="file"
					accept=".json,.md,.markdown,application/json,text/markdown,text/plain"
					disabled={busy}
					aria-label="Choose customization file"
					onChange={(e) => void onFile(e.target.files?.[0])}
				/>
			</div>
			<textarea
				value={text}
				onChange={(e) => {
					inputVersion.current++;
					setReading(false);
					setText(e.target.value);
					setError(null);
					setFallbackSource(null);
				}}
				rows={10}
				disabled={busy}
				placeholder="Paste a .graft.json bundle or a Markdown spec…"
				aria-label="Customization bundle or spec"
				style={{ width: '100%', fontFamily: 'monospace', fontSize: 13 }}
			/>

			{parsed && !parsed.ok ? (
				<Notice status="error" isDismissible={false}>
					{parsed.error}
				</Notice>
			) : null}

			{specErrors.length > 0 ? (
				<Notice status="error" isDismissible={false}>
					<ul style={{ margin: 0, paddingLeft: 18 }}>
						{specErrors.map((d, i) => (
							<li key={i}>
								{d.line ? `Line ${d.line}: ` : ''}
								{d.message}
							</li>
						))}
					</ul>
				</Notice>
			) : null}

			{specWarnings.length > 0 ? (
				<Notice status="warning" isDismissible={false}>
					<ul style={{ margin: 0, paddingLeft: 18 }}>
						{specWarnings.map((d, i) => (
							<li key={i}>
								{d.line ? `Line ${d.line}: ` : ''}
								{d.message}
							</li>
						))}
					</ul>
				</Notice>
			) : null}

			{conflict ? (
				<Notice status="error" isDismissible={false}>
					{conflict}
				</Notice>
			) : null}

			{notForMe ? (
				<Notice status="error" isDismissible={false}>
					This customization is for {audience.join(', ')}, which does not include your role ({roles.join(', ') || 'none'}).
				</Notice>
			) : null}

			{parsed?.ok && validation?.spec && !conflict ? (
				<div data-graft-import-preview="">
					<p style={{ margin: 0 }}>
						<strong>{validation.spec.title}</strong> (<code>{validation.spec.manifest.id}</code>)
						{match ? ' · will be imported as a new version' : ''}
					</p>
					<p className="description" style={{ margin: '4px 0 0' }}>
						{bundled?.exact
							? 'Includes a build for this site\'s surface. Its checks will be re-verified in your browser before saving.'
							: bundled
								? 'Includes a build for another WordPress surface. Graft will try to verify or upgrade it for this site.'
								: 'Spec only (no build attached). Clicking continue opens it in the editor so you can build it for this site.'}
					</p>
					{needsAdmin ? (
						<p className="description" style={{ margin: '4px 0 0' }}>
							This customization writes data or acts on its own, so an administrator will still need to approve it.
						</p>
					) : null}
				</div>
			) : null}

			{!personalOnly ? (
				<CheckboxControl
					label="Only for me"
					help="Keep this imported customization visible only to you."
					checked={chosePersonal}
					onChange={(checked) => {
						if (!busy) {
							setPersonal(checked);
						}
					}}
				/>
			) : null}

			{log.length > 0 ? (
				<ul style={{ margin: 0, paddingLeft: 18 }}>
					{log.map((line, i) => (
						<li key={i}>{line}</li>
					))}
				</ul>
			) : null}

			{error ? (
				<Notice status="error" isDismissible={false}>
					<Fragment>
						{error}
						{fallbackSource ? (
							<div style={{ marginTop: 8 }}>
								<Button variant="secondary" onClick={() => onOpenInEditor(fallbackSource, personal)}>
									Open in editor to compile
								</Button>
							</div>
						) : null}
					</Fragment>
				</Notice>
			) : null}

			<div style={{ display: 'flex', gap: 8 }}>
				<Button variant="primary" isBusy={busy} disabled={!canSubmit} onClick={() => void runImport()}>
					{bundled ? 'Import and verify' : 'Open in editor'}
				</Button>
				<Button variant="secondary" disabled={busy} onClick={onCancel}>
					Cancel
				</Button>
			</div>
		</div>
	);
}
