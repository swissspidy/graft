import type { Check } from '../build/types.ts';

/**
 * Renders a check as plain language, so an owner can confirm it matches
 * the criterion without reading JSON (ADR 0001, open question 1). Host
 * fixtures and assertions are described generically; hosts may pass
 * describers for their own kinds.
 */
export interface CheckDescribers {
	fixtures?(fixtures: Record<string, unknown>): string | undefined;
	assertion?(kind: string, expected: unknown): string | undefined;
}

function quote(value: unknown): string {
	return typeof value === 'string' ? `"${value}"` : JSON.stringify(value);
}

function list(items: string[]): string {
	if (items.length <= 1) {
		return items.join('');
	}
	return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function row(matcher: unknown): string {
	if (!matcher || typeof matcher !== 'object') {
		return '';
	}
	const entries = Object.entries(matcher as Record<string, unknown>);
	return entries.length ? ` on ${list(entries.map(([k, v]) => (k === 'title' ? quote(v) : `${k} ${quote(v)}`)))}` : '';
}

export function describeCheck(check: Check, describers: CheckDescribers = {}): string {
	const parts: string[] = [];
	const given = check.fixtures ? describers.fixtures?.(check.fixtures) : undefined;
	if (given) {
		parts.push(`Given ${given}`);
	}
	const later = check.clock?.advanceDays ? ` ${check.clock.advanceDays} day${check.clock.advanceDays === 1 ? '' : 's'} later` : '';
	parts.push(`${parts.length ? 'when' : 'When'} ${check.view_as ? `"${check.view_as}"` : 'the viewer'} opens it${later}`);
	for (const step of check.steps ?? []) {
		if ('invoke' in step) {
			const gesture = step.userActivation ? ' with user activation' : '';
			const arg = step.input !== undefined ? ` with ${JSON.stringify(step.input)}` : '';
			parts.push(`and invokes "${step.invoke}"${arg}${gesture}`);
			continue;
		}
		if ('push' in step) {
			const mode = step.mode ?? (step.ops !== undefined ? 'patch' : step.data !== undefined ? 'snapshot' : 'invalidate');
			const filter = step.input !== undefined ? ` for ${JSON.stringify(step.input)}` : '';
			parts.push(`and "${step.push}" pushes a live ${mode} update${filter}`);
			continue;
		}
		if ('trigger' in step) {
			parts.push(`and "${step.trigger}" runs on its own${row(step.target)}`);
			continue;
		}
		parts.push(
			'drop' in step
				? `and drags${row(step.drop).replace(/^ on /, ' ')} onto "${step.on}"`
				: 'fill' in step
				? `and types ${quote(step.value)} into "${step.fill}"${row(step.row)}`
				: step.direct
					? `and calls "${step.action}"${row(step.row)} directly, without the button`
					: `and uses "${step.action}"${row(step.row)}`,
		);
	}
	const outcomes = check.expect.map((e) => {
		if ('rows' in e) {
			const rows = e.rows as string[];
			const which = typeof e.in === 'string' ? `the ${quote(e.in)} list` : 'the list';
			return rows.length ? `${which} shows exactly ${list(rows.map(quote))}` : `${which} is empty`;
		}
		if ('columns' in e) {
			return `the columns are ${list((e.columns as string[]).map(quote))}`;
		}
		if ('text' in e) {
			return `the page says ${quote(e.text)}`;
		}
		if ('cell' in e) {
			const cell = e.cell as { row?: Record<string, unknown>; column?: string; text?: string; tone?: string };
			const shows = [cell.text !== undefined ? `shows ${quote(cell.text)}` : '', cell.tone !== undefined ? `is marked ${quote(cell.tone)}` : ''].filter(Boolean);
			return `the ${quote(cell.column)} cell${row(cell.row)} ${list(shows)}`;
		}
		if ('input' in e) {
			return `the "${String(e.input)}" field${row(e.row as Record<string, unknown> | undefined)} shows ${quote(e.value)}`;
		}
		if ('refused' in e) {
			return `calling "${String(e.refused)}"${row(e.row)} is refused`;
		}
		if ('run' in e) {
			const run = (e.run ?? {}) as Record<string, unknown>;
			const counts = [
				run.matched !== undefined ? `finds ${run.matched} target${run.matched === 1 ? '' : 's'} to act on` : '',
				run.calls !== undefined ? `acts on ${run.calls} target${run.calls === 1 ? '' : 's'}` : '',
				run.failed !== undefined ? `has ${run.failed} failed call${run.failed === 1 ? '' : 's'}` : '',
				run.skipped !== undefined ? `leaves ${run.skipped} for the next run` : '',
				run.status !== undefined ? `ends ${quote(run.status)}` : '',
			].filter(Boolean);
			return `${run.trigger ? `the run of "${String(run.trigger)}"` : 'the run'} ${list(counts) || 'happens'}`;
		}
		if ('action' in e) {
			return `"${String(e.action)}"${row(e.row)} is ${e.available === false ? 'not available' : 'available'}`;
		}
		if ('returned' in e) {
			return `it returns ${JSON.stringify(e.returned)}`;
		}
		if ('returnedMatches' in e) {
			return `it returns an object matching ${JSON.stringify(e.returnedMatches)}`;
		}
		if ('returnedExcludesKeys' in e) {
			return `the returned value excludes keys ${list((e.returnedExcludesKeys as string[]).map(quote))}`;
		}
		if ('invokeRefused' in e) {
			return `invoking "${String(e.invokeRefused)}" is refused${typeof e.code === 'string' ? ` with "${e.code}"` : ''}`;
		}
		const [kind] = Object.keys(e);
		return (kind && describers.assertion?.(kind, e[kind])) ?? `${kind} matches ${JSON.stringify(e[kind!])}`;
	});
	return `${parts.join(', ')}, then ${list(outcomes)}.`;
}
