import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { CustomizationBundle, Surface } from '@swissspidy/graft-core';
import { tabsPerform } from '../src/browser/tabs.ts';
import { fromBundle, type CallRecord, type Installed } from '../src/host/gateway.ts';
import { afterRun, dueTriggers, eventTriggers, nextRun, PAUSE_AFTER_FAILURES, pauseOrResume, runInstalledTrigger, stateFor, stopReason, stoppable, unrunnable, type TriggerState } from '../src/host/runner.ts';
import { createQueue, type Storage } from '../src/extension/queue.ts';
import type { Tabs } from '../src/browser/tabs.ts';
import { FakeTabs } from '../src/node/chrome-sandbox.ts';

const surface = JSON.parse(await readFile(new URL('../surfaces/chrome.json', import.meta.url), 'utf8')) as Surface;
const bundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/stale-tabs.json', import.meta.url), 'utf8')) as CustomizationBundle;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const approvedAt = '2026-11-19T10:00:00.000Z';

async function approved(): Promise<Installed> {
	const { installed, problems } = await fromBundle(bundle, surface, 'test');
	expect(problems).toEqual([]);
	return { ...installed!, grant: [...installed!.manifest.permissions], triggerGrants: { 'close-stale': ['tabs:read', 'tabs:write'] }, approvedAt };
}

function browser(now: number): FakeTabs {
	const tabs = new FakeTabs();
	tabs.seed(
		[
			{ title: 'Old', unused_days: 10 },
			{ title: 'Old pinned', unused_days: 30, pinned: true },
			{ title: 'Fresh', unused_days: 1 },
		],
		now,
	);
	return tabs;
}

describe('schedules', () => {
	it('runs an interval after the last run, and days "at" a time on the day the interval lands on', () => {
		const from = new Date(2026, 10, 19, 10, 30).getTime();
		expect(nextRun({ every: '6h' }, from, true)).toBe(from + 6 * HOUR);
		expect(nextRun({ every: '1d' }, from, false)).toBe(from + DAY);
		// Never ran: the first 09:00 after it was approved, which is tomorrow's.
		expect(nextRun({ every: '1d', at: '09:00' }, from, false)).toBe(new Date(2026, 10, 20, 9, 0).getTime());
		expect(nextRun({ every: '1d', at: '11:00' }, from, false)).toBe(new Date(2026, 10, 19, 11, 0).getTime());
		// Ran late (the browser was closed at 09:00): the next one is still at 09:00, two days on.
		expect(nextRun({ every: '2d', at: '09:00' }, from, true)).toBe(new Date(2026, 10, 21, 9, 0).getTime());
	});

	it('waits for the first slot after approval, then runs once per interval', async () => {
		const installed = await approved();
		const at = Date.parse(approvedAt);
		expect(await dueTriggers([installed], () => surface, {}, at + HOUR)).toEqual([]);
		const due = await dueTriggers([installed], () => surface, {}, at + DAY);
		expect(due.map((d) => d.trigger)).toEqual(['close-stale']);
		const state = { ...stateFor(installed, 'close-stale', {}), lastRun: at + DAY, nextRun: at + 2 * DAY };
		expect(await dueTriggers([installed], () => surface, { 'stale-tabs/close-stale': state }, at + DAY + HOUR)).toEqual([]);
		expect(await dueTriggers([installed], () => surface, { 'stale-tabs/close-stale': { ...state, paused: { at: '', reason: 'Paused by you.' } } }, at + 3 * DAY)).toEqual([]);
		// A new spec version starts afresh.
		expect(stateFor({ ...installed, specHash: 'sha256:new' }, 'close-stale', { 'stale-tabs/close-stale': state })).toEqual({ specHash: 'sha256:new', failures: 0, handled: [] });
	});
});

describe('running a trigger', () => {
	it('closes what its build says through the gateway, and reports every call', async () => {
		const installed = await approved();
		const now = Date.now();
		const tabs = browser(now);
		const calls: CallRecord[] = [];
		const { run, state } = await runInstalledTrigger({ installed, surface, trigger: 'close-stale', perform: tabsPerform(tabs, () => now), state: stateFor(installed, 'close-stale', {}), now, onCall: (c) => calls.push(c) });
		expect(run).toMatchObject({ status: 'ok', targets: 1, matched: 1, calls: [{ target: { title: 'Old' }, ok: true }] });
		expect(tabs.all().map((t) => t.title)).toEqual(['Old pinned', 'Fresh']);
		expect(calls.map((c) => `${c.capability} ${c.outcome}`)).toEqual(['tabs.list ok', 'tabs.close ok']);
		expect(state).toMatchObject({ lastRun: now, nextRun: now + DAY, failures: 0 });
	});

	it('changes nothing in a dry run', async () => {
		const installed = await approved();
		const now = Date.now();
		const tabs = browser(now);
		const before = stateFor(installed, 'close-stale', {});
		const { run, state } = await runInstalledTrigger({ installed, surface, trigger: 'close-stale', perform: tabsPerform(tabs, () => now), state: before, now, dryRun: true });
		expect(run).toMatchObject({ status: 'dry-run', calls: [{ target: { title: 'Old' } }] });
		expect(tabs.all()).toHaveLength(3);
		expect(state).toBe(before);
	});

	it('does not run on a grant narrower than its build needs, and refuses its calls if asked to', async () => {
		const narrow = { ...(await approved()), triggerGrants: { 'close-stale': ['tabs:read'] } };
		expect(await unrunnable(narrow, surface, 'close-stale')).toBe('It needs permissions that were not approved for it: tabs:write.');
		expect(await unrunnable({ ...narrow, grant: null }, surface, 'close-stale')).toBe('It is waiting for approval.');
		const now = Date.now();
		const tabs = browser(now);
		const calls: CallRecord[] = [];
		const { run } = await runInstalledTrigger({ installed: narrow, surface, trigger: 'close-stale', perform: tabsPerform(tabs, () => now), state: stateFor(narrow, 'close-stale', {}), now, onCall: (c) => calls.push(c) });
		expect(run.calls[0]).toMatchObject({ ok: false });
		expect(calls.at(-1)).toMatchObject({ capability: 'tabs.close', outcome: 'refused', code: 'graft_not_granted' });
		expect(tabs.all()).toHaveLength(3);
	});

	it('keeps a pause or resume saved while it ran, and adds only a pause it set itself', async () => {
		const installed = await approved();
		const now = Date.now();
		const before = stateFor(installed, 'close-stale', {});
		const { state: ran } = await runInstalledTrigger({ installed, surface, trigger: 'close-stale', perform: tabsPerform(browser(now), () => now), state: before, now });
		// Paused by the person while the run was going on: still paused after it saves.
		const pausedMeanwhile = { ...before, paused: { at: new Date(now).toISOString(), reason: 'Paused by you.' } };
		expect(afterRun(pausedMeanwhile, ran, before)).toMatchObject({ lastRun: now, paused: { reason: 'Paused by you.' } });
		// Not paused: the run's state as it is.
		expect(afterRun(before, ran, before)).toEqual(ran);
		// Resumed meanwhile from a pause the run started under: not paused again by the save.
		const paused = { ...before, paused: { at: '', reason: 'Paused by you.' } };
		expect(afterRun(before, { ...ran, paused: paused.paused }, paused).paused).toBeUndefined();
		// Paused by the run itself after too many failures: paused, whatever was stored.
		const twice = { ...before, failures: 2 };
		const failing = { ...ran, failures: 3, paused: { at: '', reason: 'It failed 3 times in a row.' } };
		expect(afterRun(twice, failing, twice).paused?.reason).toBe('It failed 3 times in a row.');
		// Resumed while that run went on (failures back to 0): its failure counts as the first, and it does not pause.
		const resumed = { ...twice, failures: 0 };
		expect(afterRun(resumed, failing, twice)).toMatchObject({ failures: 1 });
		expect(afterRun(resumed, failing, twice).paused).toBeUndefined();
	});

	it(`pauses itself after ${PAUSE_AFTER_FAILURES} failed runs in a row`, async () => {
		const installed = await approved();
		const broken = () => Promise.reject(new Error('The browser is gone.'));
		let state = stateFor(installed, 'close-stale', {});
		for (let i = 0; i < PAUSE_AFTER_FAILURES; i++) {
			({ state } = await runInstalledTrigger({ installed, surface, trigger: 'close-stale', perform: broken, state, now: Date.now() }));
		}
		expect(state.failures).toBe(PAUSE_AFTER_FAILURES);
		expect(state.paused?.reason).toMatch(/^It failed 3 times in a row: Reading the targets failed/);
	});
});

describe('stopping a run while it goes on', () => {
	/** chrome.storage.local in memory, answering on a later tick as Chrome does. */
	const memory = (data: Record<string, unknown>): Storage => ({
		get: async (key) => (await Promise.resolve(), key in data ? { [key]: structuredClone(data[key]) } : {}),
		set: async (items) => void Object.assign(data, structuredClone(items)),
	});

	const controls: Array<[string, (data: Record<string, unknown>) => Record<string, unknown>]> = [
		['safe mode', () => ({ safeMode: true })],
		['Pause all', () => ({ triggersPaused: true })],
		['its own pause', (data) => {
			const { specHash } = (data.customizations as Record<string, Installed>)['stale-tabs']!;
			return { triggers: { 'stale-tabs/close-stale': { specHash, failures: 0, handled: [], paused: { at: '', reason: 'Paused by you.' } } } };
		}],
		['Revoke', (data) => ({ customizations: { 'stale-tabs': { ...(data.customizations as Record<string, Installed>)['stale-tabs'], grant: null } } })],
	];

	for (const [name, change] of controls) {
		it(`starts no call after ${name} is saved, through the extension's own queue and check`, async () => {
			const installed = await approved();
			const now = Date.now();
			const tabs = new FakeTabs();
			tabs.seed([1, 2, 3].map((n) => ({ title: `Old ${n}`, unused_days: 10 + n })), now);
			const data: Record<string, unknown> = { customizations: { 'stale-tabs': installed } };
			const queue = createQueue(memory(data));
			// The person saves the control while the first tab is being closed: queued behind that call.
			let saved: Promise<void> | undefined;
			const watched: Tabs = {
				query: () => tabs.query(),
				get: (id) => tabs.get(id),
				create: (url) => tabs.create(url),
				focus: (id) => tabs.focus(id),
				listGroups: () => tabs.listGroups(),
				groupTabs: (tabIds, opts) => tabs.groupTabs(tabIds, opts),
				ungroupTabs: (tabIds) => tabs.ungroupTabs(tabIds),
				listBookmarks: (opts) => tabs.listBookmarks(opts),
				getBookmark: (id) => tabs.getBookmark(id),
				createBookmark: (title, url) => tabs.createBookmark(title, url),
				removeBookmark: (id) => tabs.removeBookmark(id),
				remove: async (id) => {
					await tabs.remove(id);
					saved ??= Promise.all(Object.entries(change(data)).map(([key, value]) => queue.update(key, null, () => value))).then(() => {});
				},
			};
			const calls: CallRecord[] = [];
			const { run } = await runInstalledTrigger({
				installed,
				surface,
				trigger: 'close-stale',
				perform: stoppable(queue.exclusive, (peek) => stopReason(peek, installed, 'close-stale', 'schedule'), tabsPerform(watched, () => now)),
				state: stateFor(installed, 'close-stale', {}),
				now,
				onCall: (c) => calls.push(c),
			});
			await saved;
			expect(run.calls.map((c) => c.ok)).toEqual([true, false, false]);
			expect(calls.filter((c) => c.capability === 'tabs.close').map((c) => c.code ?? c.outcome)).toEqual(['ok', 'graft_trigger_stopped', 'graft_trigger_stopped']);
			expect(tabs.all()).toHaveLength(2);
		});
	}
});

describe('dry runs in safe mode', () => {
	it('lets a dry run read in safe mode, and stops a real run', async () => {
		const installed = await approved();
		const data: Record<string, unknown> = { safeMode: true, customizations: { 'stale-tabs': installed } };
		const peek = async <V>(key: string, fallback: V): Promise<V> => (key in data ? (data[key] as V) : fallback);
		expect(await stopReason(peek, installed, 'close-stale', 'dry-run')).toBeUndefined();
		expect(await stopReason(peek, installed, 'close-stale', 'manual')).toBe('Safe mode is on: nothing is shown or run.');
		data.customizations = { 'stale-tabs': { ...installed, grant: null } };
		expect(await stopReason(peek, installed, 'close-stale', 'dry-run')).toBe('Its approval was revoked.');
	});
});

describe('pausing and resuming', () => {
	it('applies to what a run saved after the pause or resume was asked for and before it was saved', async () => {
		const installed = await approved();
		const key = 'stale-tabs/close-stale';
		const data: Record<string, unknown> = { triggers: {} };
		const storage: Storage = {
			get: async (k) => (await Promise.resolve(), k in data ? { [k]: structuredClone(data[k]) } : {}),
			set: async (items) => void Object.assign(data, structuredClone(items)),
		};
		const queue = createQueue(storage);
		const saved: TriggerState = { specHash: installed.specHash, failures: 0, handled: ['7', '8'], lastRun: 1_000, nextRun: 2_000 };
		for (const op of ['pause', 'resume'] as const) {
			data.triggers = {};
			// The run's save is queued first, then the person's pause or resume: the second applies on top of the first.
			const run = queue.update<Record<string, TriggerState>>('triggers', {}, (states) => ({ ...states, [key]: afterRun(states[key], saved, stateFor(installed, 'close-stale', {})) }));
			const control = queue.update<Record<string, TriggerState>>('triggers', {}, (states) => pauseOrResume(states, installed, 'close-stale', op, 5_000));
			await Promise.all([run, control]);
			const state = (data.triggers as Record<string, TriggerState>)[key]!;
			expect(state).toMatchObject({ lastRun: 1_000, nextRun: 2_000, handled: ['7', '8'] });
			expect(Boolean(state.paused)).toBe(op === 'pause');
		}
	});
});

describe('prototype-chain and unsafe trigger IDs', () => {
	it('refuses __proto__, constructor, prototype, toString, valueOf, and non-schema IDs across unrunnable, dueTriggers, eventTriggers, and stopReason', async () => {
		const base = await approved();
		const origTrigger = base.build.triggers!['close-stale']!;
		const origManifest = base.manifest.triggers!['close-stale']!;
		const now = Date.parse(approvedAt) + DAY;

		for (const badId of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'toLocaleString', 'BadUpper', 'a'.repeat(42)]) {
			const triggers: Record<string, typeof origTrigger> = {};
			Object.defineProperty(triggers, badId, { value: structuredClone(origTrigger), enumerable: true, configurable: true, writable: true });
			const eventTriggerMap: Record<string, typeof origTrigger> = {};
			Object.defineProperty(eventTriggerMap, badId, {
				value: { ...structuredClone(origTrigger), schedule: undefined, event: 'tabs.on_created' },
				enumerable: true,
				configurable: true,
				writable: true,
			});
			const manifestTriggers: Record<string, typeof origManifest> = {};
			Object.defineProperty(manifestTriggers, badId, { value: structuredClone(origManifest), enumerable: true, configurable: true, writable: true });
			const triggerGrants: Record<string, string[]> = {};
			Object.defineProperty(triggerGrants, badId, { value: ['tabs:read', 'tabs:write'], enumerable: true, configurable: true, writable: true });

			const tampered: Installed = {
				...base,
				manifest: { ...base.manifest, triggers: manifestTriggers },
				build: { ...base.build, triggers },
				triggerGrants,
			};
			const tamperedEvent: Installed = {
				...tampered,
				build: { ...base.build, triggers: eventTriggerMap },
			};

			expect(await unrunnable(tampered, surface, badId)).toBe(`Invalid trigger id "${badId}".`);
			expect(await dueTriggers([tampered], () => surface, {}, now)).toEqual([]);
			expect(await eventTriggers([tamperedEvent], () => surface, {}, 'tabs.on_created', now)).toEqual([]);
			const peek = async <V>(_key: string, fallback: V): Promise<V> => fallback;
			expect(await stopReason(peek, tampered, badId, 'schedule')).toBe(`Invalid trigger id "${badId}".`);
		}
	});

	it('refuses non-string trigger IDs in unrunnable, stopReason, and runInstalledTrigger without TypeError or coercion hooks', async () => {
		const installed = await approved();
		const now = Date.now();
		const peek = async <V>(_key: string, fallback: V): Promise<V> => fallback;
		let coercions = 0;
		const badIds: unknown[] = [
			Symbol('x'),
			Object.create(null),
			['close-stale'],
			undefined,
			null,
			123,
			{
				toString() {
					coercions += 1;
					throw new Error('coerced');
				},
			},
			{
				[Symbol.toPrimitive]() {
					coercions += 1;
					return 'close-stale';
				},
			},
		];

		for (const badId of badIds) {
			const asTrigger = badId as unknown as string;
			expect(await unrunnable(installed, surface, asTrigger)).toBe('Invalid trigger id "".');
			expect(await stopReason(peek, installed, asTrigger, 'schedule')).toBe('Invalid trigger id "".');
			await expect(
				runInstalledTrigger({
					installed,
					surface,
					trigger: asTrigger,
					perform: tabsPerform(browser(now), () => now),
					state: stateFor(installed, 'close-stale', {}),
					now,
					dryRun: true,
				}),
			).rejects.toThrow('Invalid trigger id "".');
		}
		expect(coercions).toBe(0);
	});

	it('reads RunOptions fields strictly once in runInstalledTrigger so mutating getters/Proxies cannot cause TypeError or bypass dryRun', async () => {
		const installed = await approved();
		const now = Date.now();
		const fakeBrowser = browser(now);
		const initialState = stateFor(installed, 'close-stale', {});
		let triggerReads = 0;
		let dryRunReads = 0;
		const optionsWithGetters = {
			installed,
			surface,
			perform: tabsPerform(fakeBrowser, () => now),
			state: initialState,
			now,
			get trigger(): string {
				triggerReads += 1;
				return triggerReads === 1 ? 'close-stale' : (Object.create(null) as unknown as string);
			},
			get dryRun(): boolean {
				dryRunReads += 1;
				return dryRunReads === 1 ? true : false;
			},
		};
		const { run, state } = await runInstalledTrigger(optionsWithGetters);
		expect(triggerReads).toBe(1);
		expect(dryRunReads).toBe(1);
		expect(run.status).toBe('dry-run');
		expect(state).toBe(initialState);
	});
});
