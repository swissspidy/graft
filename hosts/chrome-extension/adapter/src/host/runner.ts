import {
	compileSchema,
	describeWhen,
	extractRefs,
	intervalSeconds,
	runTrigger,
	triggerCallRefusal,
	triggerLimit,
	triggerScopes,
	type Schedule,
	type Surface,
	type TriggerRun,
} from '@swissspidy/graft-core';
import { extensionFormatForBuild } from './a2ui.ts';
import { guarded, unservable, type GatewayHooks, type Installed, type Perform } from './gateway.ts';
import { CallError } from './http.ts';
import { isSafeTriggerId } from './offers.ts';

/**
 * Triggers in the extension (ADR 0010, ADR 0017): a build's scheduled
 * triggers run from the service worker, woken by `chrome.alarms`. There
 * is no other identity in a browser profile than the person's, so a
 * trigger acts with the extension's access, but only as far as the grant
 * approved for that trigger, through the same gateway checks as on
 * WordPress: the trigger uses the capability, the surface lets triggers
 * use it, the grant covers its scopes, the input matches.
 *
 * Everything here is pure or takes its I/O as arguments, so the schedule
 * and the bounds are unit-tested without Chrome.
 */

/** What the extension keeps per trigger. */
export interface TriggerState {
	/** The spec version the state is for: a new version starts afresh. */
	specHash: string;
	lastRun?: number;
	nextRun?: number;
	/** Failed runs in a row. */
	failures: number;
	paused?: { at: string; reason: string };
	/** Ids of targets acted on, for `once`. */
	handled: string[];
	/** Timestamps (ms) of recent event-triggered runs, for `maxEventRunsPerHour`. */
	eventRuns?: number[];
}

/** Failed runs in a row after which a trigger pauses itself. */
export const PAUSE_AFTER_FAILURES = 3;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** The key of a customization's trigger in the extension's state. */
export const triggerKey = (customization: string, trigger: string) => `${customization}/${trigger}`;

/**
 * When a schedule next runs after `from`: an interval later; for days `at`
 * a time (the browser's time zone), that time on the day the interval
 * lands on, or the first such time after `from` when it never ran.
 */
export function nextRun(schedule: Schedule, from: number, ranBefore: boolean): number {
	const seconds = intervalSeconds(schedule);
	if (!schedule.at) {
		return from + seconds * 1000;
	}
	const [hours, minutes] = schedule.at.split(':').map(Number) as [number, number];
	const at = new Date(from);
	at.setHours(hours, minutes, 0, 0);
	if (ranBefore) {
		at.setDate(at.getDate() + Math.max(1, Math.round((seconds * 1000) / DAY)));
	} else if (at.getTime() <= from) {
		at.setDate(at.getDate() + 1);
	}
	return at.getTime();
}

/** A trigger's state, fresh or carried over from the same spec version. */
export function stateFor(installed: Installed, trigger: string, states: Record<string, TriggerState>): TriggerState {
	const key = triggerKey(installed.id, trigger);
	const previous = Object.hasOwn(states, key) ? states[key] : undefined;
	return previous && previous.specHash === installed.specHash ? previous : { specHash: installed.specHash, failures: 0, handled: [] };
}

/** Why a customization's trigger may not run on this surface now, or undefined when it may. */
export async function unrunnable(installed: Installed, surface: Surface, id: string): Promise<string | undefined> {
	if (!isSafeTriggerId(id)) {
		return `Invalid trigger id "${typeof id === 'string' ? id : ''}".`;
	}
	if (!surface.triggers) {
		return 'This app does not run customizations on their own.';
	}
	const trigger = installed.build.triggers && Object.hasOwn(installed.build.triggers, id) ? installed.build.triggers[id] : undefined;
	if (!trigger || !installed.manifest.triggers || !Object.hasOwn(installed.manifest.triggers, id)) {
		return `It has no trigger "${id}".`;
	}
	const blocked = await unservable(installed, surface);
	if (blocked) {
		return blocked;
	}
	if (!trigger.schedule && !trigger.event) {
		return 'This trigger has neither a schedule nor an event.';
	}
	if (trigger.event && !Object.hasOwn(surface.triggers.events, trigger.event)) {
		return `This host does not fire "${trigger.event}".`;
	}
	const grant = installed.triggerGrants && Object.hasOwn(installed.triggerGrants, id) ? (installed.triggerGrants[id] ?? []) : [];
	const missing = triggerScopes(trigger, surface).filter((scope) => !grant.includes(scope));
	if (missing.length > 0) {
		return `It needs permissions that were not approved for it: ${missing.join(', ')}.`;
	}
	const refs = extractRefs(installed.build, surface, extensionFormatForBuild(surface.host, installed.build)).triggers;
	const unattended = (refs?.capabilities ?? []).filter((name) => !surface.triggers!.capabilities.includes(name));
	if (unattended.length > 0) {
		return `It calls what may not run on its own: ${unattended.join(', ')}.`;
	}
	return undefined;
}

/** The scheduled triggers that are due at `now`, with the state each runs from. */
export async function dueTriggers(
	list: Installed[],
	surfaceFor: (installed: Installed) => Surface | undefined,
	states: Record<string, TriggerState>,
	now: number,
): Promise<Array<{ installed: Installed; surface: Surface; trigger: string; state: TriggerState }>> {
	const due = [];
	for (const installed of list) {
		const surface = surfaceFor(installed);
		for (const [trigger, declared] of Object.entries(installed.build.triggers ?? {})) {
			if (!surface || !declared.schedule || (await unrunnable(installed, surface, trigger))) {
				continue;
			}
			const state = stateFor(installed, trigger, states);
			if (state.paused) {
				continue;
			}
			// A new trigger waits for its first slot after it was approved, instead of running at once.
			const next = state.nextRun ?? nextRun(declared.schedule, Date.parse(installed.approvedAt ?? new Date(now).toISOString()), false);
			if (next <= now) {
				due.push({ installed, surface, trigger, state });
			}
		}
	}
	return due;
}

/** The approved, unpaused event triggers matching `eventName` that are within their hourly run limit. */
export async function eventTriggers(
	list: Installed[],
	surfaceFor: (installed: Installed) => Surface | undefined,
	states: Record<string, TriggerState>,
	eventName: string,
	now: number,
): Promise<Array<{ installed: Installed; surface: Surface; trigger: string; state: TriggerState }>> {
	const matching = [];
	for (const installed of list) {
		const surface = surfaceFor(installed);
		for (const [trigger, declared] of Object.entries(installed.build.triggers ?? {})) {
			if (!surface || declared.event !== eventName || (await unrunnable(installed, surface, trigger))) {
				continue;
			}
			const state = stateFor(installed, trigger, states);
			if (state.paused) {
				continue;
			}
			const maxPerHour = surface.triggers?.maxEventRunsPerHour;
			if (typeof maxPerHour === 'number') {
				const recent = (state.eventRuns ?? []).filter((t) => now - t < HOUR);
				if (recent.length >= maxPerHour) {
					continue;
				}
			}
			matching.push({ installed, surface, trigger, state });
		}
	}
	return matching;
}

export interface RunOptions extends GatewayHooks {
	installed: Installed;
	surface: Surface;
	trigger: string;
	perform: Perform;
	state: TriggerState;
	now: number;
	subject?: unknown;
	dryRun?: boolean;
}

/** Runs a trigger once through the gateway, and returns the run with the trigger's state after it. */
export async function runInstalledTrigger(options: RunOptions): Promise<{ run: TriggerRun; state: TriggerState }> {
	const { installed, surface, now, trigger: triggerId, perform, state: initialState, subject, dryRun, onDrift, onCall } = options;
	if (typeof triggerId !== 'string') {
		throw new Error('Invalid trigger id "".');
	}
	const trigger = installed.build.triggers && Object.hasOwn(installed.build.triggers, triggerId) ? installed.build.triggers[triggerId]! : undefined;
	if (!trigger) {
		throw new Error(`It has no trigger "${triggerId}".`);
	}
	const grant = installed.triggerGrants && Object.hasOwn(installed.triggerGrants, triggerId) ? (installed.triggerGrants[triggerId] ?? []) : [];
	const declaredManifest =
		installed.manifest.triggers && Object.hasOwn(installed.manifest.triggers, triggerId) ? installed.manifest.triggers[triggerId] : undefined;
	const hooks: GatewayHooks = { ...(onDrift ? { onDrift } : {}), ...(onCall ? { onCall } : {}) };
	const handled = new Set(initialState.handled);
	const run = await runTrigger({
		id: triggerId,
		trigger,
		limit: triggerLimit(declaredManifest, surface),
		now,
		...(subject !== undefined ? { subject } : {}),
		handled,
		...(dryRun ? { dryRun: true } : {}),
		call: (capability, input) => {
			const declared = Object.hasOwn(surface.capabilities, capability) ? surface.capabilities[capability] : undefined;
			const value = input ?? {};
			const code = triggerCallRefusal(trigger, capability, surface, grant);
			const refusal = code
				? new CallError(code, `"${triggerId}" may not call "${capability}".`)
				: declared && !compileSchema(declared.input as object)(value)
					? new CallError('graft_invalid_input', `Invalid input for "${capability}".`)
					: undefined;
			return guarded(capability, declared, value, refusal, perform, hooks);
		},
	});
	if (dryRun) {
		return { run, state: initialState };
	}
	const failures = run.status === 'failed' ? initialState.failures + 1 : 0;
	const eventRuns = trigger.event ? [...(initialState.eventRuns ?? []).filter((t) => now - t < HOUR), now] : initialState.eventRuns;
	const state: TriggerState = {
		...initialState,
		lastRun: now,
		...(trigger.schedule ? { nextRun: nextRun(trigger.schedule, now, true) } : {}),
		...(eventRuns ? { eventRuns } : {}),
		failures,
		handled: [...handled],
		...(failures >= PAUSE_AFTER_FAILURES ? { paused: { at: new Date(now).toISOString(), reason: `It failed ${failures} times in a row: ${run.error ?? run.calls.find((c) => !c.ok)?.error ?? 'see its runs'}` } } : {}),
	};
	return { run, state };
}

/** A trigger as the options page shows it, in plain language. */
export function describeTrigger(installed: Pick<Installed, 'build' | 'manifest'>, surface: Surface | undefined, id: string): { when: string; limit: number; may: string[] } {
	const trigger = installed.build.triggers && Object.hasOwn(installed.build.triggers, id) ? installed.build.triggers[id] : undefined;
	const declared = installed.manifest.triggers && Object.hasOwn(installed.manifest.triggers, id) ? installed.manifest.triggers[id] : undefined;
	return {
		when: trigger ? describeWhen(trigger, surface) : 'never',
		limit: surface ? triggerLimit(declared, surface) : (declared?.limit ?? 0),
		may: (declared?.permissions ?? []).map((scope) => (surface && Object.hasOwn(surface.scopes, scope) ? surface.scopes[scope]?.title : undefined) ?? scope),
	};
}

/**
 * The state to save after a run, given the state stored now: the run's
 * schedule, failures and handled targets, with any pause or resume saved
 * while it ran kept. Only a pause the run itself set (after too many
 * failures) is added.
 */
export function afterRun(stored: TriggerState | undefined, ran: TriggerState, before: TriggerState): TriggerState {
	const { paused: runPaused, ...rest } = ran;
	const current = stored?.specHash === ran.specHash ? stored : undefined;
	// The run failed if it counted a failure; it counts on the stored count, which a Resume meanwhile set back to 0.
	const failed = ran.failures > 0;
	const failures = failed ? (current?.failures ?? before.failures) + 1 : 0;
	// A pause the run set is new, and only when the count it builds on reaches the limit; any other pause or resume
	// saved while it ran is kept.
	const setByRun = runPaused !== undefined && runPaused !== before.paused && failures >= PAUSE_AFTER_FAILURES;
	const paused = setByRun ? runPaused : current?.paused;
	return { ...rest, failures, ...(paused ? { paused } : {}) };
}

/** Reads a stored value now, from inside a step of the storage queue. */
export type Peek = <V>(key: string, fallback: V) => Promise<V>;

export const SAFE_MODE_REASON = 'Safe mode is on: nothing is shown or run.';

/**
 * Why a trigger run must stop before its next call, from what is stored
 * now: safe mode, the approval or this trigger's grant revoked since the
 * run started, and for a scheduled or event run, Pause all or its own pause.
 */
export async function stopReason(peek: Peek, installed: Installed, trigger: string, how: 'schedule' | 'event' | 'manual' | 'dry-run'): Promise<string | undefined> {
	if (!isSafeTriggerId(trigger)) {
		return `Invalid trigger id "${typeof trigger === 'string' ? trigger : ''}".`;
	}
	// A dry run makes no write, and safe mode leaves dry runs working (ADR 0018); a revocation still stops it.
	if (how !== 'dry-run' && (await peek('safeMode', false))) {
		return SAFE_MODE_REASON;
	}
	const granted = installed.triggerGrants && Object.hasOwn(installed.triggerGrants, trigger) ? (installed.triggerGrants[trigger] ?? []) : [];
	const currentMap = await peek<Record<string, Installed>>('customizations', {});
	const current = Object.hasOwn(currentMap, installed.id) ? currentMap[installed.id] : undefined;
	const currentGranted =
		current?.triggerGrants && Object.hasOwn(current.triggerGrants, trigger) ? current.triggerGrants[trigger] : undefined;
	if (!current?.grant || current.specHash !== installed.specHash || !granted.every((scope) => currentGranted?.includes(scope))) {
		return 'Its approval was revoked.';
	}
	if ((how === 'schedule' || how === 'event') && ((await peek('triggersPaused', false)) || stateFor(current, trigger, await peek<Record<string, TriggerState>>('triggers', {})).paused)) {
		return 'It was paused.';
	}
	return undefined;
}

/**
 * A trigger's calls, each checked and started in one step of the storage
 * queue (`exclusive`): nothing starts after safe mode, a pause or a
 * revocation is saved, and none of them is saved while a call is starting.
 */
export function stoppable(exclusive: <T>(step: (peek: Peek) => Promise<T>) => Promise<T>, check: (peek: Peek) => Promise<string | undefined>, perform: Perform): Perform {
	return (name, capability, input, signal, meta) =>
		exclusive(async (peek) => {
			const why = await check(peek);
			if (why) {
				throw new CallError('graft_trigger_stopped', why);
			}
			return perform(name, capability, input, signal, meta);
		});
}

/**
 * Pause or resume a trigger in the stored states, as they are when the
 * change gets its turn in the storage queue: whatever a run saved before
 * (its schedule, the targets it handled) is kept.
 */
export function pauseOrResume(states: Record<string, TriggerState>, installed: Installed, trigger: string, op: 'pause' | 'resume', now: number): Record<string, TriggerState> {
	const { paused: _paused, ...latest } = stateFor(installed, trigger, states);
	const changed: TriggerState = op === 'pause' ? { ...latest, paused: { at: new Date(now).toISOString(), reason: 'Paused by you.' } } : { ...latest, failures: 0 };
	return { ...states, [triggerKey(installed.id, trigger)]: changed };
}
