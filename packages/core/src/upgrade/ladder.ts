import type { UiFormat } from '../build/format.ts';
import { extractRefs } from '../build/refs.ts';
import { triggerScopes } from '../build/triggers.ts';
import type { Build, Check } from '../build/types.ts';
import { validateBuild } from '../build/validate.ts';
import { buildHash } from '../compiler/compile.ts';
import type { Spec } from '../spec/types.ts';
import { canonicalJson, hashSurface } from '../surface/hash.ts';
import type { Surface } from '../surface/types.ts';
import { diffVerifications, type UpgradeDrift } from '../verifier/diff.ts';
import type { Verification } from '../verifier/run.ts';
import { applyMigrations } from './migrate.ts';
import { reanchor } from './reanchor.ts';
import { staticCheck, type LadderStart, type RefChange } from './static-check.ts';

export type UpgradeOutcome = 'survived' | 'migrated' | 'reanchored' | 'regenerated' | 'needs_approval' | 'failed';

/**
 * The upgrade ladder (ADR 0001, section 7) as data: rungs in order of
 * increasing cost and decreasing fidelity to the accepted build, each with
 * the state its candidate is verified in and the outcome when it passes.
 */
export const UPGRADE_LADDER: ReadonlyArray<{ rung: LadderStart; verify: string; outcome: UpgradeOutcome }> = [
	{ rung: 'reverify', verify: 'reverify', outcome: 'survived' },
	{ rung: 'migrate', verify: 'verify_migrated', outcome: 'migrated' },
	{ rung: 'reanchor', verify: 'verify_reanchored', outcome: 'reanchored' },
	{ rung: 'regenerate', verify: 'verify_regenerated', outcome: 'regenerated' },
];

export interface UpgradeStep {
	state: string;
	note: string;
}

export interface UpgradeOptions {
	build: Build;
	spec: Spec;
	specHash: string;
	/** Scopes currently granted to the spec version. */
	grant: string[];
	from: Surface;
	to: Surface;
	/** The UI format of the host (e.g. its A2UI format). */
	format: UiFormat;
	/** Scopes currently granted to each trigger's service identity. Default: what the spec lists for each. */
	triggerGrant?: Record<string, string[]>;
	/** Runs a candidate's frozen checks on the new host, simulating `grant` (and `triggerGrant` for its triggers). */
	verify(build: Build, grant: string[], triggerGrant?: Record<string, string[]>): Promise<Verification>;
	/**
	 * Optional baseline verification captured from the incumbent build on `from`
	 * with `captureSnapshots: true`. When provided alongside a snapshot-capturing
	 * `verify`, semantic snapshot drift is attached to the upgrade result (ADR 0024).
	 */
	baseline?: Verification;
	/** Compiles the spec anew for `to`, reusing the frozen checks. Without it the rung does not apply. */
	regenerate?(args: { previous: Build; checks: Check[]; surface: Surface }): Promise<Build | undefined>;
	/** Picks a slot when re-anchoring has several candidates. */
	chooseSlot?(candidates: string[], build: Build): Promise<string | undefined>;
}

export interface UpgradeResult {
	outcome: UpgradeOutcome;
	/** The build to serve on the new surface (or to approve). */
	build?: Build;
	verification?: Verification;
	/** Semantic snapshot diff against `options.baseline`, when both captured snapshots (ADR 0024). */
	drift?: UpgradeDrift;
	changes: RefChange[];
	/** Scopes the new build needs beyond the grant (needs_approval). */
	extraScopes?: string[];
	/** Scopes the new build's triggers need beyond their grants, by trigger (needs_approval). */
	extraTriggerScopes?: Record<string, string[]>;
	/** Every state the ladder went through, with what happened. */
	path: UpgradeStep[];
}

/**
 * Takes an active build from one surface to another: static check, then
 * rungs from the first applicable one, each candidate validated and
 * verified with the frozen checks. A failing rung escalates to the next.
 * A candidate that needs scopes outside the grant exits as needs_approval
 * (verified with the widened grant, so it is known to work once approved).
 *
 * The same ladder takes a build whose UI is in an earlier version of its
 * format (the host's renderer moved on, with or without a surface change)
 * to the current one: the format's mechanical rewrite is part of the
 * migrate rung, and without one the build is regenerated. `from` and `to`
 * may then be the same surface.
 */
export async function upgradeBuild(options: UpgradeOptions): Promise<UpgradeResult> {
	const { build, spec, from, to, grant, format } = options;
	const target: Surface = { ...to, hash: to.hash ?? (await hashSurface(to)) };
	const check = staticCheck(build, from, target);
	const outdated = format.handles(build) ? format.outdated?.(build) : undefined;
	const notes = [check.changes.length === 0 ? 'no referenced symbol changed' : check.changes.map(describeChange).join('; ')];
	let start = check.start;
	// An outdated UI is never served as it is: the ladder starts at the rewrite.
	let rewritten: Build | undefined;
	if (outdated) {
		notes.push(outdated);
		start = start === 'reverify' ? 'migrate' : start;
		rewritten = upgradeFormat(format, build);
	}
	const path: UpgradeStep[] = [{ state: 'static_check', note: notes.join('; ') }];
	const slotAffected = check.changes.some((c) => c.kind === 'slot');
	const replaces = await buildHash(build);
	const frozenChecks = canonicalJson(build.checks);

	let base = outdated ? rewritten : build;
	const tried = new Set<string>();
	let lastVerification: Verification | undefined;

	for (let i = UPGRADE_LADDER.findIndex((r) => r.rung === start); i < UPGRADE_LADDER.length; i++) {
		const { rung, verify, outcome } = UPGRADE_LADDER[i]!;
		if (rung === 'reanchor' && !slotAffected) {
			continue;
		}

		let candidate: Build | undefined;
		if (rung === 'reverify') {
			candidate = structuredClone(build);
		} else if (rung === 'migrate') {
			if (outdated && !rewritten) {
				path.push({ state: rung, note: `no rewrite of the UI into the current ${format.name}` });
				continue;
			}
			const source = rewritten ?? build;
			if (!format.handles(source)) {
				path.push({ state: rung, note: `unsupported UI format (${source.ui?.protocol ?? 'unknown'})` });
				continue;
			}
			candidate = applyMigrations(source, target.migrations ?? [], format);
		} else if (rung === 'reanchor') {
			if (!base) {
				path.push({ state: rung, note: 'does not apply' });
				continue;
			}
			if (!format.handles(base)) {
				path.push({ state: rung, note: `unsupported UI format (${base.ui?.protocol ?? 'unknown'})` });
				continue;
			}
			const anchored = base;
			candidate = await reanchor(anchored, from, target, format, options.chooseSlot ? (c) => options.chooseSlot!(c, anchored) : undefined);
		} else {
			candidate = options.regenerate
				? await options.regenerate({ previous: structuredClone(build), checks: structuredClone(build.checks), surface: target })
				: undefined;
		}
		if (!candidate) {
			path.push({ state: rung, note: rung === 'regenerate' ? 'no compiler available' : 'does not apply' });
			continue;
		}
		if (canonicalJson(candidate.checks) !== frozenChecks) {
			path.push({ state: rung, note: 'checks changed; frozen checks must stay unchanged' });
			continue;
		}
		if (!format.handles(candidate)) {
			path.push({ state: rung, note: `unsupported UI format (${candidate.ui?.protocol ?? 'unknown'})` });
			continue;
		}

		candidate = rebase(candidate, target, format, rung, replaces);
		const key = canonicalJson({ ui: candidate.ui, events: candidate.events, data: candidate.data, mount: candidate.mount, triggers: candidate.triggers ?? null });
		if (tried.has(key)) {
			path.push({ state: rung, note: 'same candidate as before' });
			continue;
		}
		tried.add(key);
		if (rung !== 'regenerate') {
			base = candidate;
		}

		const validation = await validateBuild(candidate, target, { format, spec: { spec, hash: options.specHash }, upgrade: true });
		const errors = validation.diagnostics.filter((d) => d.severity === 'error');
		if (errors.length > 0) {
			path.push({ state: rung, note: `invalid for the new surface: ${errors.map((d) => d.message).join(' ')}` });
			continue;
		}

		const extraScopes = candidate.refs.scopes.filter((scope) => !grant.includes(scope));
		// Each trigger's grant is its own: widened only by the scopes that trigger needs.
		const triggerGrant: Record<string, string[]> = {};
		const extraTriggerScopes: Record<string, string[]> = {};
		for (const [id, trigger] of Object.entries(candidate.triggers ?? {})) {
			const granted =
				(options.triggerGrant && Object.hasOwn(options.triggerGrant, id) ? options.triggerGrant[id] : undefined) ??
				(spec.manifest.triggers && Object.hasOwn(spec.manifest.triggers, id) ? spec.manifest.triggers[id]?.permissions : undefined) ??
				[];
			const extra = triggerScopes(trigger, target).filter((scope) => !granted.includes(scope));
			triggerGrant[id] = [...granted, ...extra];
			if (extra.length > 0) {
				extraTriggerScopes[id] = extra;
			}
		}
		const verification = await options.verify(candidate, [...grant, ...extraScopes], triggerGrant);
		lastVerification = verification;
		const failed = verification.results.filter((r) => !r.passed).map((r) => r.criterion);
		path.push({ state: verify, note: verification.passed ? 'checks pass' : `checks fail: ${failed.join(', ') || 'unchecked criteria'}` });
		if (!verification.passed) {
			continue;
		}
		const drift = options.baseline ? diffVerifications(options.baseline, verification) : undefined;
		const withDrift = drift && drift.compared > 0 ? { drift } : {};
		if (extraScopes.length > 0 || Object.keys(extraTriggerScopes).length > 0) {
			const result: UpgradeResult = { outcome: 'needs_approval', build: candidate, verification, ...withDrift, changes: check.changes, extraScopes, path };
			if (Object.keys(extraTriggerScopes).length > 0) {
				result.extraTriggerScopes = extraTriggerScopes;
			}
			return result;
		}
		return { outcome, build: candidate, verification, ...withDrift, changes: check.changes, path };
	}

	const result: UpgradeResult = { outcome: 'failed', changes: check.changes, path };
	if (lastVerification) {
		result.verification = lastVerification;
	}
	return result;
}

/** The format's rewrite of an outdated build, or undefined when it has none or it fails. */
function upgradeFormat(format: UiFormat, build: Build): Build | undefined {
	try {
		return format.upgrade?.(structuredClone(build));
	} catch {
		return undefined;
	}
}

function rebase(candidate: Build, to: Surface, format: UiFormat, rung: LadderStart, replaces: string): Build {
	const rebased: Build = {
		...candidate,
		surface: { host: to.host, hostVersion: to.hostVersion, hash: to.hash ?? '' },
	};
	rebased.refs = extractRefs(rebased, to, format);
	if (rung === 'migrate' || rung === 'reanchor') {
		rebased.provenance = { ...candidate.provenance, strategy: rung === 'migrate' ? 'migrated' : 'reanchored', replaces };
	}
	return rebased;
}

export function describeChange(change: RefChange): string {
	const label = `${change.kind} ${change.symbol}`;
	const how = change.migration
		? change.migration.op === 'remove'
			? 'removed'
			: `renamed to ${change.migration.to}`
		: change.refsOnly
			? 'permissions changed'
			: change.compatible
				? 'changed compatibly'
				: change.change;
	return `${label} ${how}`;
}
