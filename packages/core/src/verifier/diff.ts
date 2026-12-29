import { canonicalJson } from '../surface/hash.ts';
import type { InvokeRecord, Verification } from './run.ts';
import type { Snapshot, SnapshotAction, SnapshotRow } from './snapshot.ts';

export type SnapshotChangeKind =
	| 'instance-count-changed'
	| 'table-count-changed'
	| 'columns-changed'
	| 'rows-changed'
	| 'cells-changed'
	| 'actions-changed'
	| 'inputs-changed'
	| 'texts-changed'
	| 'invocations-changed';

export interface SnapshotChange {
	kind: SnapshotChangeKind;
	/** Slot instance index when the build mounts multiple instances (e.g. row actions). */
	instance?: number;
	/** Plain-language description of what changed between incumbent and candidate. */
	detail: string;
}

export interface CheckDrift {
	criterion: string;
	check: number;
	changes: SnapshotChange[];
}

export interface UpgradeDrift {
	/** Number of checks compared (both baseline and candidate captured snapshots). */
	compared: number;
	/** Checks whose rendered snapshot differed despite passing frozen checks. */
	checks: CheckDrift[];
	hasDrift: boolean;
	/** Concise plain-language lines summarizing every detected change. */
	summary: string[];
}

function list(items: readonly string[]): string {
	return items.length === 0 ? '(none)' : items.map((item) => `"${item}"`).join(', ');
}

function formatAction(action: SnapshotAction): string {
	return action.label && action.label !== action.id ? `${action.id} (${action.label})` : action.id;
}

/**
 * Lists every available action with its row/table location and multiplicity so
 * moving an action from one row to another (or losing a duplicate row action)
 * is reported as drift.
 */
function actionEntries(snapshot: Snapshot): string[] {
	const entries: string[] = [];
	for (const action of snapshot.actions) {
		if (action.available) {
			entries.push(formatAction(action));
		}
	}
	for (const [t, table] of snapshot.tables.entries()) {
		const scope = table.zone ? `in "${table.zone}"` : snapshot.tables.length > 1 ? `in table ${t + 1}` : '';
		for (const row of table.rows) {
			for (const action of row.actions) {
				if (action.available) {
					const target = scope ? `"${row.label}" ${scope}` : `"${row.label}"`;
					entries.push(`${formatAction(action)} on ${target}`);
				}
			}
		}
	}
	return entries.sort();
}

function multisetDiff(before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } {
	const counts = new Map<string, number>();
	for (const item of before) {
		counts.set(item, (counts.get(item) ?? 0) + 1);
	}
	const added: string[] = [];
	for (const item of after) {
		const remaining = counts.get(item) ?? 0;
		if (remaining > 0) {
			counts.set(item, remaining - 1);
		} else {
			added.push(item);
		}
	}
	const removed: string[] = [];
	for (const [item, remaining] of counts) {
		for (let i = 0; i < remaining; i++) {
			removed.push(item);
		}
	}
	return { added, removed };
}

function inputEntries(snapshot: Snapshot): Map<string, string> {
	const entries = new Map<string, string>();
	for (const input of snapshot.inputs ?? []) {
		entries.set(`${input.group}/${input.id}`, canonicalJson({ label: input.label ?? null, value: input.value ?? null }));
	}
	return entries;
}

function uniqueTexts(snapshot: Snapshot): string[] {
	return [...new Set(snapshot.texts.map((text) => text.trim()).filter(Boolean))].sort();
}

/**
 * Compares the semantic snapshots rendered by an incumbent build against a
 * candidate build on the same fixtures (ADR 0025). Captures unasserted visual
 * and behavioral drift (column changes, row ordering, cell formatting, added
 * or removed actions, inputs, and visible text) even when frozen checks pass.
 */
export function diffSnapshots(before: Snapshot[], after: Snapshot[]): SnapshotChange[] {
	const changes: SnapshotChange[] = [];
	if (before.length !== after.length) {
		changes.push({
			kind: 'instance-count-changed',
			detail: `rendered ${after.length} slot instance(s) instead of ${before.length}`,
		});
	}

	const count = Math.min(before.length, after.length);
	for (let i = 0; i < count; i++) {
		const prev = before[i]!;
		const next = after[i]!;
		const at = count > 1 ? { instance: i } : {};

		if (prev.tables.length !== next.tables.length) {
			changes.push({
				kind: 'table-count-changed',
				...at,
				detail: `rendered ${next.tables.length} table(s) instead of ${prev.tables.length}`,
			});
		}

		const tables = Math.min(prev.tables.length, next.tables.length);
		for (let t = 0; t < tables; t++) {
			const bt = prev.tables[t]!;
			const atTable = next.tables[t]!;
			const zone = atTable.zone ?? bt.zone;
			const where = zone ? ` in "${zone}"` : tables > 1 ? ` in table ${t + 1}` : '';

			if (canonicalJson(bt.columns) !== canonicalJson(atTable.columns)) {
				changes.push({
					kind: 'columns-changed',
					...at,
					detail: `columns${where} changed from [${list(bt.columns)}] to [${list(atTable.columns)}]`,
				});
			}

			const beforeRows = bt.rows.map((r) => r.label);
			const afterRows = atTable.rows.map((r) => r.label);
			if (canonicalJson(beforeRows) !== canonicalJson(afterRows)) {
				changes.push({
					kind: 'rows-changed',
					...at,
					detail: `rows${where} changed from [${list(beforeRows)}] to [${list(afterRows)}]`,
				});
			}

			// Match rows without collapsing duplicate labels: consume exact cell matches first, then pair remaining same-label rows in order.
			const afterByLabel = new Map<string, SnapshotRow[]>();
			for (const row of atTable.rows) {
				const bucket = afterByLabel.get(row.label) ?? [];
				bucket.push(row);
				afterByLabel.set(row.label, bucket);
			}
			const unmatched: SnapshotRow[] = [];
			for (const row of bt.rows) {
				const bucket = afterByLabel.get(row.label);
				if (!bucket || bucket.length === 0) {
					continue;
				}
				const targetCells = canonicalJson(row.cells ?? {});
				const exactIndex = bucket.findIndex((candidate) => canonicalJson(candidate.cells ?? {}) === targetCells);
				if (exactIndex !== -1) {
					bucket.splice(exactIndex, 1);
				} else {
					unmatched.push(row);
				}
			}
			const cellDiffs: string[] = [];
			for (const row of unmatched) {
				const matched = afterByLabel.get(row.label)?.shift();
				if (!matched) {
					continue;
				}
				const cols = new Set([...Object.keys(row.cells ?? {}), ...Object.keys(matched.cells ?? {})]);
				for (const col of cols) {
					const bCell = row.cells?.[col];
					const aCell = matched.cells?.[col];
					if (canonicalJson(bCell ?? null) !== canonicalJson(aCell ?? null)) {
						cellDiffs.push(
							`"${row.label}"/${col}: ${bCell ? `"${bCell.text}"${bCell.tone ? ` (${bCell.tone})` : ''}` : '(missing)'} -> ${aCell ? `"${aCell.text}"${aCell.tone ? ` (${aCell.tone})` : ''}` : '(missing)'}`,
						);
					}
				}
			}
			if (cellDiffs.length > 0) {
				changes.push({
					kind: 'cells-changed',
					...at,
					detail: `cells${where} changed (${cellDiffs.slice(0, 3).join('; ')}${cellDiffs.length > 3 ? `; +${cellDiffs.length - 3} more` : ''})`,
				});
			}
		}

		const beforeActions = actionEntries(prev);
		const afterActions = actionEntries(next);
		if (canonicalJson(beforeActions) !== canonicalJson(afterActions)) {
			const { added, removed } = multisetDiff(beforeActions, afterActions);
			const parts = [
				...(added.length > 0 ? [`added ${list(added)}`] : []),
				...(removed.length > 0 ? [`removed ${list(removed)}`] : []),
			];
			changes.push({
				kind: 'actions-changed',
				...at,
				detail: `available actions changed (${parts.join('; ')})`,
			});
		}

		const beforeInputs = inputEntries(prev);
		const afterInputs = inputEntries(next);
		const inputKeys = new Set([...beforeInputs.keys(), ...afterInputs.keys()]);
		const changedInputs = [...inputKeys].filter((key) => beforeInputs.get(key) !== afterInputs.get(key)).sort();
		if (changedInputs.length > 0) {
			changes.push({
				kind: 'inputs-changed',
				...at,
				detail: `inputs changed (${list(changedInputs)})`,
			});
		}

		const beforeTexts = uniqueTexts(prev);
		const afterTexts = uniqueTexts(next);
		if (canonicalJson(beforeTexts) !== canonicalJson(afterTexts)) {
			const added = afterTexts.filter((t) => !beforeTexts.includes(t));
			const removed = beforeTexts.filter((t) => !afterTexts.includes(t));
			const parts = [
				...(added.length > 0 ? [`added ${list(added.slice(0, 3))}${added.length > 3 ? ` (+${added.length - 3} more)` : ''}`] : []),
				...(removed.length > 0 ? [`removed ${list(removed.slice(0, 3))}${removed.length > 3 ? ` (+${removed.length - 3} more)` : ''}`] : []),
			];
			changes.push({
				kind: 'texts-changed',
				...at,
				detail: `visible text changed (${parts.join('; ')})`,
			});
		}
	}

	return changes;
}

/**
 * Compares bridge method invocation records (`graft-bridge/1.0`) rendered by
 * an incumbent build against a candidate build on the same check steps.
 */
export function diffInvocations(before: InvokeRecord[], after: InvokeRecord[]): SnapshotChange[] {
	const changes: SnapshotChange[] = [];
	if (before.length !== after.length) {
		changes.push({
			kind: 'invocations-changed',
			detail: `invoked ${after.length} bridge call(s) instead of ${before.length}`,
		});
	}
	const count = Math.min(before.length, after.length);
	for (let i = 0; i < count; i++) {
		const prev = before[i]!;
		const next = after[i]!;
		if (prev.method !== next.method) {
			changes.push({
				kind: 'invocations-changed',
				detail: `step ${next.step} invoked "${next.method}" instead of "${prev.method}"`,
			});
			continue;
		}
		if (Boolean(prev.refused) !== Boolean(next.refused)) {
			changes.push({
				kind: 'invocations-changed',
				detail: next.refused
					? `"${next.method}" (step ${next.step}) was refused (${next.refused.code ?? next.refused.message}) instead of returning a value`
					: `"${next.method}" (step ${next.step}) returned a value instead of being refused (${prev.refused?.code ?? prev.refused?.message})`,
			});
			continue;
		}
		if (prev.refused && next.refused) {
			if ((prev.refused.code ?? '') !== (next.refused.code ?? '')) {
				changes.push({
					kind: 'invocations-changed',
					detail: `"${next.method}" (step ${next.step}) refusal code changed from "${prev.refused.code ?? '(none)'}" to "${next.refused.code ?? '(none)'}"`,
				});
			}
			continue;
		}
		if (canonicalJson(prev.returned ?? null) !== canonicalJson(next.returned ?? null)) {
			changes.push({
				kind: 'invocations-changed',
				detail: `"${next.method}" (step ${next.step}) return payload changed from ${canonicalJson(prev.returned ?? null)} to ${canonicalJson(next.returned ?? null)}`,
			});
		}
	}
	return changes;
}

/**
 * Compares baseline verification snapshots and bridge invocation records (from
 * an incumbent build) against a candidate verification (from an upgraded build)
 * for every shared check that captured them (ADR 0025, ADR 0026).
 */
export function diffVerifications(baseline: Verification, candidate: Verification): UpgradeDrift {
	const baselineByKey = new Map(baseline.results.map((r) => [`${r.criterion}#${r.check}`, r]));
	const checks: CheckDrift[] = [];
	const summary: string[] = [];
	let compared = 0;

	for (const result of candidate.results) {
		const prev = baselineByKey.get(`${result.criterion}#${result.check}`);
		const hasSnapshots = Boolean(prev?.snapshots && result.snapshots);
		const hasInvocations = Boolean(prev?.invocations && result.invocations);
		if (!hasSnapshots && !hasInvocations) {
			continue;
		}
		compared++;
		const changes: SnapshotChange[] = [
			...(hasSnapshots ? diffSnapshots(prev!.snapshots!, result.snapshots!) : []),
			...(hasInvocations ? diffInvocations(prev!.invocations!, result.invocations!) : []),
		];
		if (changes.length > 0) {
			checks.push({ criterion: result.criterion, check: result.check, changes });
			for (const change of changes) {
				summary.push(`${result.criterion} (check ${result.check + 1}): ${change.detail}`);
			}
		}
	}

	return {
		compared,
		checks,
		hasDrift: checks.length > 0,
		summary,
	};
}

/** Formats an UpgradeDrift report as concise plain-text lines. */
export function formatUpgradeDrift(drift: UpgradeDrift): string {
	if (!drift.hasDrift) {
		return drift.compared === 0
			? 'No baseline snapshots were captured to compare.'
			: `No snapshot drift across ${drift.compared} compared check(s).`;
	}
	return [
		`Detected snapshot drift in ${drift.checks.length} of ${drift.compared} check(s):`,
		...drift.summary.map((line) => `  - ${line}`),
	].join('\n');
}
