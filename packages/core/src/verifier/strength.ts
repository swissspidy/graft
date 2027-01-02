import type { Build, Check } from '../build/types.ts';
import type { Diagnostic } from '../diagnostics.ts';
import type { Spec } from '../spec/types.ts';
import type { Surface } from '../surface/types.ts';

const VIEW_EXPECTATION_KEYS = new Set([
	'rows',
	'columns',
	'text',
	'cell',
	'input',
	'action',
	'run',
	'refused',
	'returned',
	'returnedMatches',
	'returnedExcludesKeys',
	'invokeRefused',
]);

export interface AuditChecksOptions {
	/** Target surface, used to tell read scopes/capabilities from write ones. */
	surface?: Surface;
	/** Optional compiled build, used to inspect actually referenced write capabilities. */
	build?: Build;
}

/**
 * Whether a single expectation is trivially satisfied by an empty/unmounted
 * snapshot (`texts: []`, `tables: []`, `actions: []`), matches any text,
 * or makes an empty/no-op bridge assertion (`returnedMatches: {}`,
 * `returnedExcludesKeys: []`).
 */
function isEmptySatisfiedExpectation(expectation: Record<string, unknown>): boolean {
	if (Object.hasOwn(expectation, 'rows')) {
		return Array.isArray(expectation.rows) && expectation.rows.length === 0;
	}
	if (Object.hasOwn(expectation, 'columns')) {
		return Array.isArray(expectation.columns) && expectation.columns.length === 0;
	}
	if (Object.hasOwn(expectation, 'text')) {
		return typeof expectation.text === 'string' && expectation.text.trim() === '';
	}
	if (Object.hasOwn(expectation, 'action')) {
		return expectation.available === false;
	}
	if (Object.hasOwn(expectation, 'returnedMatches')) {
		const matcher = expectation.returnedMatches;
		return typeof matcher === 'object' && matcher !== null && !Array.isArray(matcher) && Object.keys(matcher).length === 0;
	}
	if (Object.hasOwn(expectation, 'returnedExcludesKeys')) {
		return Array.isArray(expectation.returnedExcludesKeys) && expectation.returnedExcludesKeys.length === 0;
	}
	if (Object.hasOwn(expectation, 'invokeRefused')) {
		return typeof expectation.invokeRefused !== 'string' || expectation.invokeRefused.trim() === '';
	}
	return Object.keys(expectation).length === 0;
}

function isStepObject(step: unknown): step is Record<string, unknown> {
	return typeof step === 'object' && step !== null && !Array.isArray(step);
}

function hasNonInvokeStep(check: Check): boolean {
	return Array.isArray(check.steps) && check.steps.some((step) => isStepObject(step) && !Object.hasOwn(step, 'invoke'));
}

function hasInvokeStep(check: Check): boolean {
	return Array.isArray(check.steps) && check.steps.some((step) => isStepObject(step) && Object.hasOwn(step, 'invoke'));
}

/**
 * Whether a check would pass trivially on an empty/no-op build: it performs
 * no UI/trigger steps and either has no expectations or every expectation
 * only asserts emptiness, absence, or a trivial bridge matcher.
 */
export function isVacuousCheck(check: Check): boolean {
	if (hasNonInvokeStep(check)) {
		return false;
	}
	if (check.expect.length === 0) {
		return true;
	}
	return check.expect.every((expectation) => isEmptySatisfiedExpectation(expectation));
}

function isWriteScope(scope: string, surface?: Surface): boolean {
	if (surface) {
		return Object.values(surface.capabilities).some((cap) => cap.kind === 'write' && cap.scopes.includes(scope));
	}
	return scope.endsWith(':write') || scope.endsWith(':delete');
}

function hasWritePermissions(spec: Spec, options?: AuditChecksOptions): boolean {
	const { surface, build } = options ?? {};
	if (build && surface) {
		const used = new Set<string>([
			...build.refs.capabilities,
			...Object.values(build.refs.triggers ?? {}).flatMap((t) => t.capabilities),
		]);
		for (const cap of used) {
			if (Object.hasOwn(surface.capabilities, cap) && surface.capabilities[cap]?.kind === 'write') {
				return true;
			}
		}
	}
	const scopes = [
		...spec.manifest.permissions,
		...Object.values(spec.manifest.triggers ?? {}).flatMap((t) => t.permissions),
	];
	return scopes.some((scope) => isWriteScope(scope, surface));
}

function extractRolesFromEntry(entry: unknown): string[] {
	if (typeof entry === 'string') {
		return entry.trim() ? [entry.trim()] : [];
	}
	if (Array.isArray(entry)) {
		return entry.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim());
	}
	if (typeof entry === 'object' && entry !== null) {
		const user = entry as { role?: unknown; roles?: unknown };
		if (typeof user.role === 'string' && user.role.trim()) {
			return [user.role.trim()];
		}
		if (Array.isArray(user.roles)) {
			return user.roles.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim());
		}
	}
	return [];
}

function extractViewedRoles(check: Check): string[] {
	const users = (check.fixtures as { users?: unknown } | undefined)?.users;
	if (Array.isArray(users)) {
		if (users.length === 0) {
			return [];
		}
		const targetAlias = check.view_as ?? (users[0] as { as?: unknown } | null)?.as;
		if (typeof targetAlias !== 'string') {
			return [];
		}
		const user = users.find(
			(entry) => typeof entry === 'object' && entry !== null && (entry as { as?: unknown }).as === targetAlias,
		);
		return extractRolesFromEntry(user);
	}
	if (typeof users === 'object' && users !== null) {
		const map = users as Record<string, unknown>;
		const aliases = Object.keys(map);
		if (aliases.length === 0) {
			return [];
		}
		const targetAlias = check.view_as ?? aliases[0];
		if (typeof targetAlias !== 'string' || !Object.hasOwn(map, targetAlias)) {
			return [];
		}
		return extractRolesFromEntry(map[targetAlias]);
	}
	return [];
}

function hasHostStateExpectation(check: Check): boolean {
	return check.expect.some((expectation) => {
		const keys = Object.keys(expectation);
		return keys.length > 0 && !keys.some((key) => VIEW_EXPECTATION_KEYS.has(key));
	});
}

/**
 * Audits a spec's checks for common verification blind spots (ADR 0025):
 *
 * - `checks-suite-vacuous` (error): every check in the suite passes trivially
 *   on an empty/unmounted surface, so a blank build would pass verification.
 * - `check-vacuous` (warning): a criterion only has checks that pass trivially
 *   on an empty/unmounted surface.
 * - `check-audience-gap` (warning): a multi-role spec with write permissions
 *   only tests one audience role across its checks.
 * - `check-write-state-unverified` (warning): a write-capable customization
 *   has no host-state expectation (e.g. `post`, `entry`, `record`) asserting
 *   its persisted data contract.
 */
export function auditChecks(spec: Spec, checks: Check[], options?: AuditChecksOptions): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	if (checks.length === 0) {
		return diagnostics;
	}

	const vacuousFlags = checks.map((check) => isVacuousCheck(check));
	if (vacuousFlags.every(Boolean)) {
		const bridgeSuite = checks.some(hasInvokeStep);
		diagnostics.push({
			severity: 'error',
			code: 'checks-suite-vacuous',
			path: '/checks',
			message: bridgeSuite
				? 'Every check in the suite has only empty or trivial expectations, so a blank or unmounted build (or no-op bridge) would pass all checks. Add positive return, refusal, or host-state expectations.'
				: 'Every check in the suite has no steps and only asserts empty or absent UI, so a blank or unmounted build would pass all checks. Add positive rendering or host-state expectations.',
		});
	} else {
		// Group checks by criterion so a negative/empty check paired with a positive check for the same criterion does not warn.
		const byCriterion = new Map<string, number[]>();
		checks.forEach((check, index) => {
			const list = byCriterion.get(check.criterion) ?? [];
			list.push(index);
			byCriterion.set(check.criterion, list);
		});
		for (const [criterion, indices] of byCriterion) {
			if (indices.every((index) => vacuousFlags[index])) {
				const bridgeCriterion = indices.some((index) => hasInvokeStep(checks[index]!));
				diagnostics.push({
					severity: 'warning',
					code: 'check-vacuous',
					path: `/checks/${indices[0]}`,
					message: bridgeCriterion
						? `Criterion "${criterion}" only has vacuous bridge checks (empty or trivial expectations), so a no-op bridge would pass it. Add a non-empty return, refusal, or host-state expectation.`
						: `Criterion "${criterion}" only has vacuous checks (no steps and only empty/absent UI expectations), so an unmounted build would pass it. Pair it with a positive expectation when the customization should still render.`,
				});
			}
		}
	}

	const writes = hasWritePermissions(spec, options);
	const audience = [...new Set(spec.manifest.audience ?? [])];
	if (writes && audience.length >= 2) {
		const testedRoles = new Set<string>();
		for (const check of checks) {
			for (const role of extractViewedRoles(check)) {
				if (audience.includes(role)) {
					testedRoles.add(role);
				}
			}
		}
		if (testedRoles.size < 2) {
			const untested = audience.filter((role) => !testedRoles.has(role));
			diagnostics.push({
				severity: 'warning',
				code: 'check-audience-gap',
				path: '/checks',
				message: `This write-capable spec targets multiple audience roles (${audience.join(', ')}), but its checks do not test ${untested.join(', ')}. Add a check viewing as each restricted role to verify permission boundaries.`,
			});
		}
	}

	if (writes && !checks.some((check) => hasHostStateExpectation(check))) {
		diagnostics.push({
			severity: 'warning',
			code: 'check-write-state-unverified',
			path: '/checks',
			message:
				'This customization uses write capabilities, but no check asserts persisted host state (such as a post, meta, or terms expectation). Add a host-state check so regenerated builds preserve the same stored data contract.',
		});
	}

	return diagnostics;
}
