import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { hashSurface, validateBuild, validateSurface, type Build, type CustomizationBundle, type Spec, type Surface } from '@swissspidy/graft-core';
import { validateSpec } from '@swissspidy/graft-core';
import { chromeSurface } from '../src/browser/surface.ts';
import { listTabs, tabsPerform, type Tab } from '../src/browser/tabs.ts';
import { extensionManifest } from '../src/extension/manifest.ts';
import { act, fromBundle, renderMount, type Context, type Installed } from '../src/host/gateway.ts';
import { FakeTabs, verifyInChrome } from '../src/node/chrome-sandbox.ts';
import { chromeA2UIFormat, type ViewNode } from '../src/host/a2ui.ts';

const surface = JSON.parse(await readFile(new URL('../surfaces/chrome.json', import.meta.url), 'utf8')) as Surface;
const tasklet = JSON.parse(await readFile(new URL('../surfaces/tasklet.json', import.meta.url), 'utf8')) as Surface;
const read = (path: string) => readFile(new URL(`../../../../examples/browser/${path}`, import.meta.url), 'utf8');

const DAY = 24 * 60 * 60 * 1000;

describe('the browser surface', () => {
	it('is generated from the extension’s code, and hashes to its hash', async () => {
		expect((await validateSurface(surface)).ok).toBe(true);
		expect(surface.hash).toBe(await hashSurface(surface));
		expect(await chromeSurface()).toEqual(surface);
	});

	it('lists tabs least recently used first, filtered by pinned and by how long they were unused', () => {
		const now = Date.now();
		const tabs: Tab[] = [
			{ id: 1, title: 'Week old', url: 'https://a.example/', pinned: false, active: false, lastAccessed: now - 8 * DAY },
			{ id: 2, title: 'Month old, pinned', url: 'https://b.example/', pinned: true, active: false, lastAccessed: now - 30 * DAY },
			{ id: 3, title: 'Now', url: 'https://c.example/', pinned: false, active: true, lastAccessed: now },
		];
		expect(listTabs(tabs, {}, now).map((t) => t.id)).toEqual([2, 1, 3]);
		expect(listTabs(tabs, { pinned: false, unusedForDays: 7 }, now).map((t) => t.id)).toEqual([1]);
		// The tab in front is in use, however long ago it was brought there (Chrome does not update lastAccessed while it stays).
		expect(listTabs(tabs, { unusedForDays: 7 }, now + 30 * DAY).map((t) => t.id)).toEqual([2, 1]);
		expect(listTabs(tabs, {}, now + 30 * DAY).map((t) => t.id)).toEqual([2, 1, 3]);
	});

	it('records the tab brought to the front as used now, and only that one', async () => {
		const tabs = new FakeTabs();
		tabs.seed([{ title: 'Old', unused_days: 10 }, { title: 'Other', unused_days: 10, active: true }], Date.now());
		const perform = tabsPerform(tabs);
		await perform('tabs.focus', surface.capabilities['tabs.focus']!, { id: 1 });
		const [old, other] = await tabs.query();
		expect(old).toMatchObject({ active: true });
		expect(Date.now() - old!.lastAccessed!).toBeLessThan(1000);
		expect(other).toMatchObject({ active: false });
		expect(Date.now() - other!.lastAccessed!).toBeGreaterThan(9 * DAY);
	});

	it('opens web pages only, and answers a closed tab with what it takes to open it again', async () => {
		const tabs = new FakeTabs();
		tabs.seed([{ title: 'Old', url: 'https://old.example/' }], Date.now());
		const perform = tabsPerform(tabs);
		await expect(perform('tabs.open', { ...surface.capabilities['tabs.open']!, input: {} }, { url: 'javascript:alert(1)' })).rejects.toMatchObject({ code: 'graft_invalid_input' });
		const closed = await perform('tabs.close', surface.capabilities['tabs.close']!, { id: 1 });
		expect(closed).toMatchObject({ title: 'Old', url: 'https://old.example/' });
		await expect(perform('tabs.close', surface.capabilities['tabs.close']!, { id: 1 })).rejects.toMatchObject({ code: 'host_not_found' });
	});
});

describe('the stale-tabs example', () => {
	it('validates, passes its checks in an in-memory browser, and installs from its bundle', async () => {
		const source = await read('specs/stale-tabs.md');
		const { spec } = validateSpec(source, { surface });
		const build = JSON.parse(await read('builds/stale-tabs.json')) as Build;
		expect((await validateBuild(build, surface, { format: chromeA2UIFormat })).diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
		const [verification] = await verifyInChrome([{ build, spec: spec as Spec, surface }]);
		// Every check ran, one result per check, and each passed.
		expect(verification!.results.map((r) => r.criterion)).toEqual(build.checks.map((c) => c.criterion));
		expect(verification!.results.length).toBe(9);
		expect(verification!.results.filter((r) => !r.passed)).toEqual([]);
		const bundle = JSON.parse(await read('bundles/stale-tabs.json')) as CustomizationBundle;
		expect((await fromBundle(bundle, surface, 'test')).problems).toEqual([]);
		// It is for the browser, not for an app.
		expect((await fromBundle(bundle, tasklet, 'test')).problems).toEqual(['The bundle’s spec does not validate against this app.']);
	});

	it('draws in the side panel and closes a tab through the gateway', async () => {
		const bundle = JSON.parse(await read('bundles/stale-tabs.json')) as CustomizationBundle;
		const { installed } = await fromBundle(bundle, surface, 'test');
		const approved: Installed = { ...installed!, grant: ['tabs:read', 'tabs:write'] };
		const tabs = new FakeTabs();
		tabs.seed([{ title: 'Old', unused_days: 10 }, { title: 'Fresh' }], Date.now());
		const writes: string[] = [];
		const context: Context = { surface, perform: tabsPerform(tabs), role: async () => undefined, onCall: (c) => c.kind === 'write' && writes.push(`${c.capability} ${c.outcome}`) };
		const mount = { installed: approved, slot: 'side-panel', props: {} };
		const flat = (nodes: ViewNode[]): ViewNode[] => nodes.flatMap((node) => (node.type === 'group' ? flat(node.children) : [node]));
		const rendered = await renderMount(context, mount);
		expect(flat(rendered.view).find((n) => n.type === 'table')).toMatchObject({ rows: [{ cells: [{ text: 'Old' }, { text: '10 days ago' }] }] });
		const key = rendered.actions.find((a) => a.available)!.key;
		const done = await act(context, mount, key);
		expect(done.notice?.tone).toBe('success');
		expect(tabs.all().map((t) => t.title)).toEqual(['Fresh']);
		expect(writes).toEqual(['tabs.close ok']);
		// Without "tabs:write" approved there is no Close button, and a forged key does nothing.
		tabs.seed([{ title: 'Older', unused_days: 20 }], Date.now());
		// The key of Older's Close button, as an approved render offers it: a real row, not one already gone.
		const olderKey = (await renderMount(context, mount)).actions.find((a) => a.available)!.key;
		const readOnly = { ...mount, installed: { ...approved, grant: ['tabs:read'] } };
		expect((await renderMount(context, readOnly)).actions.filter((a) => a.available)).toEqual([]);
		expect(await act(context, readOnly, olderKey)).toMatchObject({ notice: { tone: 'error', text: 'That action is not available.' } });
		expect(tabs.all().map((t) => t.title)).toEqual(['Fresh', 'Older']);
		expect(writes).toEqual(['tabs.close ok']);
	});
});

describe('the extension manifest with the browser surface', () => {
	it('asks for the tabs, tabGroups, bookmarks, side panel, activeTab, scripting and alarms permissions its surface needs, and the newer Chrome', () => {
		const manifest = extensionManifest([tasklet, surface], '0.0.1');
		expect(manifest.permissions).toEqual(['activeTab', 'alarms', 'bookmarks', 'offscreen', 'scripting', 'sidePanel', 'storage', 'tabGroups', 'tabs']);
		expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*']);
		expect(manifest.side_panel).toEqual({ default_path: 'sidepanel.html' });
		expect(manifest.background).toEqual({ service_worker: 'background.js', type: 'module' });
		expect(manifest.minimum_chrome_version).toBe('148');
		expect(manifest.storage).toEqual({ managed_schema: 'managed_schema.json' });
		expect(manifest).not.toHaveProperty('browser_specific_settings');
		expect(manifest).not.toHaveProperty('sidebar_action');
		expect(extensionManifest([tasklet], '0.0.1').permissions).toEqual(['storage']);
	});

	it('produces a Firefox MV3 manifest with background.scripts, sidebar_action, and gecko settings', () => {
		const manifest = extensionManifest([tasklet, surface], '0.1.350.100', {
			target: 'firefox',
			versionName: '0.1.0.20261217-abc',
			updateUrl: 'https://swissspidy.github.io/graft/firefox-extension/updates.json',
		});
		expect(manifest.permissions).toEqual(['activeTab', 'alarms', 'bookmarks', 'scripting', 'storage', 'tabGroups', 'tabs']);
		expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*']);
		expect(manifest.background).toEqual({ scripts: ['background.js'], type: 'module' });
		expect(manifest.sidebar_action).toEqual({ default_panel: 'sidepanel.html', default_title: 'Graft' });
		expect(manifest.action).toEqual({ default_title: 'Graft' });
		expect(manifest.browser_specific_settings).toEqual({
			gecko: {
				id: 'graft@swissspidy.github.io',
				strict_min_version: '140.0',
				update_url: 'https://swissspidy.github.io/graft/firefox-extension/updates.json',
				data_collection_permissions: { required: ['none'] },
			},
		});
		expect(manifest).not.toHaveProperty('side_panel');
		expect(manifest).not.toHaveProperty('minimum_chrome_version');
		expect(manifest).not.toHaveProperty('version_name');
		expect(manifest).not.toHaveProperty('storage');
		expect(() => extensionManifest([tasklet], '0.0.1', { target: 'firefox', updateUrl: 'http://example.com/updates.json' })).toThrow('https://');

		const appOnlyFirefox = extensionManifest([tasklet], '0.1.0', { target: 'firefox', geckoId: 'custom@example.com' });
		expect(appOnlyFirefox.permissions).toEqual(['storage']);
		expect(appOnlyFirefox.background).toEqual({ scripts: ['background.js'], type: 'module' });
		expect(appOnlyFirefox).not.toHaveProperty('sidebar_action');
		expect(appOnlyFirefox).not.toHaveProperty('action');
		expect(appOnlyFirefox.browser_specific_settings).toEqual({
			gecko: {
				id: 'custom@example.com',
				strict_min_version: '140.0',
				data_collection_permissions: { required: ['none'] },
			},
		});
	});
});

describe('chrome sandbox and check describer hardening', () => {
	it('rejects fixtures.users and null fixture items in the chrome sandbox, and isolates prototype trigger ids', async () => {
		const { startChromeSandbox } = await import('../src/node/chrome-sandbox.ts');
		const { FixtureError } = await import('@swissspidy/graft-core');
		const sandbox = await startChromeSandbox();
		await sandbox.prepare!(surface);
		await expect(sandbox.seed({ users: [null] })).rejects.toThrow(FixtureError);
		await expect(sandbox.seed({ users: [{ as: 'you', role: 'owner' }] })).rejects.toThrow(FixtureError);
		await expect(sandbox.seed({ tabs: [null] })).rejects.toThrow(FixtureError);
		await expect(sandbox.seed({ groups: [null] })).rejects.toThrow(FixtureError);
		await expect(sandbox.seed({ bookmarks: [null] })).rejects.toThrow(FixtureError);

		// A trigger named "constructor" must not read Object.prototype.constructor as TriggerState.
		await sandbox.reset();
		await sandbox.seed({ tabs: [{ title: 'Old', unused_days: 10 }] });
		const staleBuild = JSON.parse(await read('builds/stale-tabs.json')) as Build;
		const protoBuild: Build = {
			...staleBuild,
			triggers: {
				constructor: {
					schedule: { every: '1d' },
					targets: { call: 'tabs.list', input: { unusedForDays: 7 }, items: 'tabs' },
					call: 'tabs.close',
					input: { id: { $target: 'id' } },
				},
			},
		};
		const run = await sandbox.fire!({
			build: protoBuild,
			trigger: 'constructor',
			grant: ['tabs:read', 'tabs:write'],
			limit: 5,
			now: Date.now(),
		});
		expect(run.status).toBe('ok');
		expect(run.calls).toHaveLength(1);
	});

	it('describes chrome and tasklet checks safely without throwing on malformed fixtures', async () => {
		const { describeCheck } = await import('@swissspidy/graft-core');
		const { chromeDescribers, describers, describersFor } = await import('../src/host/describe.ts');
		expect(describersFor('chrome')).toBe(chromeDescribers);
		expect(describersFor('browser')).toBe(describers);

		for (const fixtures of [
			{},
			{ users: [null] },
			{ users: 'x' },
			{ users: 42 },
			{ tasks: [null] },
			{ tabs: [null] },
			{ groups: [null, {}] },
			{ bookmarks: [null, {}] },
		]) {
			const check = { criterion: 'c', view_as: 'you', fixtures, expect: [{ text: 'ok' }] };
			expect(() => describeCheck(check, describers)).not.toThrow();
			expect(() => describeCheck(check, chromeDescribers)).not.toThrow();
		}
		// Empty chrome fixtures must not say "no tasks".
		expect(chromeDescribers.fixtures!({})).toBeUndefined();
		expect(describers.fixtures!({})).toBeUndefined();
		expect(chromeDescribers.fixtures!({ groups: [{}] })).not.toContain('undefined');
	});
});
