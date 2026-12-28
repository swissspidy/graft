import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGuardTracker, type CapabilityGuards, type CustomizationBundle, type Surface } from '@swissspidy/graft-core';
import { startTasklet, type TaskletServer } from '../../fixtures/tasklet/server.ts';
import { activityFrom } from '../src/host/activity.ts';
import { act, fromBundle, gatewayCall, guarded, httpPerform, mountsFor, pageContext, previewGrant, renderMount, stripUndefined, unservable, type CallRecord, type Installed, type PageContext } from '../src/host/gateway.ts';
import type { Fetch } from '../src/host/http.ts';
import type { ViewNode } from '../src/host/a2ui.ts';

const surface = JSON.parse(await readFile(new URL('../surfaces/tasklet.json', import.meta.url), 'utf8')) as Surface;
const bundle = JSON.parse(await readFile(new URL('../../../../examples/chrome-extension/bundles/my-tasks.json', import.meta.url), 'utf8')) as CustomizationBundle;

let app: TaskletServer;
beforeAll(async () => {
	app = await startTasklet();
});
afterAll(() => app.close());

/** A fetch signed in to the fixture app as a user, like the extension's with the person's cookies. */
async function session(user: string): Promise<Fetch> {
	const response = await fetch(`${app.url}/login?as=${user}`, { redirect: 'manual' });
	const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!;
	return (url, init) => fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), cookie } });
}

async function approved(): Promise<Installed> {
	const { installed, problems } = await fromBundle(bundle, surface, 'test');
	expect(problems).toEqual([]);
	return { ...installed!, grant: [...installed!.manifest.permissions] };
}

describe('the gateway', () => {
	it('installs a verified bundle waiting for approval, and serves it once approved', async () => {
		const { installed } = await fromBundle(bundle, surface, 'test');
		expect(installed?.grant).toBeNull();
		expect(await unservable(installed!, surface)).toBe('It is waiting for approval.');
		expect(await unservable(await approved(), surface)).toBeUndefined();
	});

	it('refuses bundles that are not verified for this surface', async () => {
		const other = { ...surface, hash: 'sha256:'.padEnd(71, '0') };
		expect((await fromBundle(bundle, other, 'test')).problems).toEqual(['The bundle has no build for this version of the app.']);
		const failed = { ...bundle, builds: bundle.builds.map((b) => ({ ...b, verification: { ...b.verification, passed: false } })) };
		expect((await fromBundle(failed, surface, 'test')).problems).toEqual(['Its build was not verified for this spec and this version of the app.']);
		// A build edited by hand after it was verified still validates, but is not the verified build.
		const edited = JSON.parse(JSON.stringify(bundle).replace(/("text":")([^"]+)"/, '$1$2 (edited)"')) as CustomizationBundle;
		expect(JSON.stringify(edited)).not.toBe(JSON.stringify(bundle));
		expect((await fromBundle(edited, surface, 'test')).problems).toEqual(['Its build was not verified for this spec and this version of the app.']);
	});

	it('does not serve a build made for an earlier version of Graft, until a new bundle replaces it', async () => {
		const installed = await approved();
		const outdated: Installed = { ...installed, build: { ...installed.build, ui: { ...installed.build.ui, protocol: 'a2ui/v0.9' } } };
		expect(await unservable(outdated, surface)).toBe('Its build was made for an earlier version of Graft, which drew customizations differently.');
		expect(await mountsFor([outdated], surface, `${app.url}/projects/launch`)).toHaveLength(0);
		expect(await unservable(installed, surface)).toBeUndefined();
	});

	it('mounts only on the app’s pages that have the slot', async () => {
		const installed = await approved();
		expect(await mountsFor([installed], surface, `${app.url}/projects/launch`)).toHaveLength(1);
		expect(await mountsFor([installed], surface, `${app.url}/`)).toHaveLength(0);
		expect(await mountsFor([installed], surface, 'https://example.com/projects/launch')).toHaveLength(0);
	});

	it('refuses calls the build does not make, the grant does not cover, or with invalid input', async () => {
		const installed = await approved();
		const fetch = await session('ada');
		const call = gatewayCall(installed, surface, httpPerform(app.url, fetch));
		await expect(call('members.list', {})).rejects.toMatchObject({ code: 'graft_capability_not_in_build' });
		await expect(call('tasks.list', { project: 'launch', extra: 1 })).rejects.toMatchObject({ code: 'graft_invalid_input' });
		const narrow = gatewayCall({ ...installed, grant: ['tasks:read'] }, surface, httpPerform(app.url, fetch));
		await expect(narrow('tasks.complete', { id: 't1' })).rejects.toMatchObject({ code: 'graft_not_granted' });
		// A build changed after it was verified is not served, even when it still validates.
		const widened = { ...installed, build: { ...installed.build, data: { ...installed.build.data, members: { call: 'members.list', input: {} } } } };
		expect(await unservable(widened, surface)).toBe('Its build has not passed its checks for this version of the app.');
		expect(await unservable({ ...installed, grant: ['tasks:read'] }, surface)).toBe('It needs permissions that were not approved: tasks.status:write.');
		expect(app.log().filter((line) => line.includes('/api/members') || line.startsWith('POST'))).toEqual([]);
	});

	it('renders for the viewer and acts only on buttons the render offers', async () => {
		const installed = await approved();
		const url = `${app.url}/projects/launch`;
		const [mount] = await mountsFor([installed], surface, url);
		const guest: PageContext = { surface, url, fetch: await session('grace') };
		const shown = await renderMount(guest, mount!);
		const flat = (nodes: ViewNode[]): ViewNode[] => nodes.flatMap((node) => (node.type === 'group' ? flat(node.children) : [node]));
		const table = flat(shown.view).find((node) => node.type === 'table');
		expect(table).toMatchObject({ rows: [{ cells: [{ text: 'Proofread FAQ' }, { text: '—' }], buttons: [] }] });
		expect(await act(guest, mount!, 'my-tasks:t0:0:t5')).toMatchObject({ notice: { tone: 'error', text: 'That action is not available.' } });

		const member: PageContext = { surface, url, fetch: await session('ada') };
		const rendered = await renderMount(member, mount!);
		const key = rendered.actions.find((a) => a.available && a.key.endsWith(':t2'))!.key;
		// The same shape as the guest's refused key above: only availability differs.
		expect(key).toBe('my-tasks:t0:0:t2');
		const done = await act(member, mount!, key);
		expect(done.notice).toEqual({ tone: 'success', text: 'Marked done.' });
		expect(JSON.stringify(done.view)).not.toContain('Check redirects');
		expect(app.log()).toContain('POST /api/tasks/t2/complete');
	});

	it('reports every write and refusal, and a write can be undone with the reverse its capability declares', async () => {
		const installed = await approved();
		const url = `${app.url}/projects/launch`;
		const [mount] = await mountsFor([installed], surface, url);
		const calls: CallRecord[] = [];
		const page: PageContext = { surface, url, fetch: await session('ada'), onCall: (record) => calls.push(record) };
		await act(page, mount!, 'my-tasks:t0:0:t1');
		const write = calls.find((c) => c.kind === 'write')!;
		expect(write).toMatchObject({ capability: 'tasks.complete', input: { id: 't1' }, outcome: 'ok' });
		const entry = activityFrom(write, { customization: installed.id, title: installed.title, source: { kind: 'view' }, surface, origin: app.url });
		expect(entry.undo).toEqual({ capability: 'tasks.reopen', input: { id: 't1' } });
		await guarded(entry.undo!.capability, surface.capabilities['tasks.reopen'], entry.undo!.input, undefined, httpPerform(app.url, await session('ada')));
		expect(app.log()).toContain('POST /api/tasks/t1/reopen');
		expect(JSON.stringify((await renderMount(page, mount!)).view)).toContain('Write launch post');

		const refused: CallRecord[] = [];
		const call = gatewayCall(installed, surface, httpPerform(app.url, await session('ada')), { onCall: (record) => refused.push(record) });
		await expect(call('members.list', {})).rejects.toMatchObject({ code: 'graft_capability_not_in_build' });
		expect(refused).toEqual([expect.objectContaining({ capability: 'members.list', outcome: 'refused', code: 'graft_capability_not_in_build' })]);
	});

	it('previews an unapproved customization only when asked, reading and never writing', async () => {
		const { installed } = await fromBundle(bundle, surface, 'test');
		const url = `${app.url}/projects/launch`;
		expect(await mountsFor([installed!], surface, url)).toEqual([]);
		const [mount] = await mountsFor([installed!], surface, url, new Set(['my-tasks']));
		expect(mount).toMatchObject({ preview: true, installed: { grant: ['tasks:read'] } });
		expect(previewGrant(installed!, surface)).toEqual(['tasks:read']);

		const calls: CallRecord[] = [];
		const page: PageContext = { surface, url, fetch: await session('ada'), onCall: (record) => calls.push(record) };
		const before = app.log().length;
		const shown = await renderMount(page, mount!);
		const text = JSON.stringify(shown.view);
		expect(shown.view[0]).toMatchObject({ type: 'notice', tone: 'info', text: expect.stringContaining('Preview with your data') });
		expect(text).toContain('Write launch post');
		// Ada is a member, so the build would draw "Done": the preview does not.
		expect(text).not.toContain('"Done"');
		expect(shown.actions.filter((a) => a.available)).toEqual([]);
		expect(await act(page, mount!, 'my-tasks:t0:0:t1')).toMatchObject({ notice: { tone: 'error', text: 'That action is not available.' } });
		await expect(shown.call('tasks.complete', { id: 't1' })).rejects.toMatchObject({ code: 'graft_preview_read_only' });
		expect(calls.at(-1)).toMatchObject({ capability: 'tasks.complete', outcome: 'refused', code: 'graft_preview_read_only' });
		expect(app.log().slice(before).filter((line) => line.startsWith('POST'))).toEqual([]);

		// An approved customization is served as itself, never as a preview.
		const [served] = await mountsFor([await approved()], surface, url, new Set(['my-tasks']));
		expect(served?.preview).toBeUndefined();
	});

	it('keeps a write that went through a success when reporting it fails', async () => {
		const installed = await approved();
		const call = gatewayCall(installed, surface, httpPerform(app.url, await session('ada')), {
			onCall: () => {
				throw new Error('the log is broken');
			},
		});
		await expect(call('tasks.complete', { id: 't4' })).resolves.toMatchObject({ id: 't4', status: 'done' });
		await expect(call('members.list', {})).rejects.toMatchObject({ code: 'graft_capability_not_in_build' });
	});

	it('offers no Undo for "Done" on a task that was done already: the app refuses the change', async () => {
		const installed = await approved();
		const calls: CallRecord[] = [];
		const call = gatewayCall(installed, surface, httpPerform(app.url, await session('ada')), { onCall: (record) => calls.push(record) });
		// t3 starts done.
		await expect(call('tasks.complete', { id: 't3' })).rejects.toMatchObject({ code: 'host_error' });
		const entry = activityFrom(calls.at(-1)!, { customization: installed.id, title: installed.title, source: { kind: 'view' }, surface, origin: app.url });
		expect(entry).toMatchObject({ outcome: 'failed' });
		expect(entry.undo).toBeUndefined();
	});

	it('reports answers that no longer match as drift', async () => {
		const installed = await approved();
		const url = `${app.url}/projects/launch`;
		const [mount] = await mountsFor([installed], surface, url);
		const drift: string[] = [];
		app.setVersion(3);
		try {
			const rendered = await renderMount({ surface, url, fetch: await session('ada'), onDrift: (capability, details) => drift.push(`${capability}: ${details[0]}`) }, mount!);
			expect(rendered.view[0]).toMatchObject({ type: 'notice', tone: 'error' });
			expect(drift).toEqual(['tasks.list: /tasks/0 is missing "due"']);
		} finally {
			app.setVersion(1);
		}
	});

	it('strips undefined property values from evaluated inputs before JSON Schema validation', async () => {
		expect(stripUndefined({ board: undefined, status: 'open', nested: { a: undefined, b: 1 }, list: [1, undefined, { x: undefined, y: 'ok' }] })).toEqual({
			status: 'open',
			nested: { b: 1 },
			list: [1, null, { y: 'ok' }],
		});
		const installed = await approved();
		const call = gatewayCall(installed, surface, httpPerform(app.url, await session('ada')));
		const result = (await call('tasks.list', { project: 'launch', status: undefined })) as { tasks: unknown[] };
		expect(Array.isArray(result.tasks)).toBe(true);
	});

	it('refuses site-declared app: and untrusted customizations in mountsFor unless exactOrigin matches', async () => {
		const base = await approved();
		const url = 'http://127.0.0.1/projects/launch';
		const appInstalled: Installed = {
			...base,
			id: 'app:http://127.0.0.1#site-tasklet-addon',
			from: 'app:http://127.0.0.1',
			origin: 'http://127.0.0.1',
		};
		// Without `exactOrigin` (packaged-app fallback), `app:` MUST NEVER mount or preview even when surface.hash & origin match!
		expect(await mountsFor([appInstalled], surface, url)).toEqual([]);
		expect(await mountsFor([{ ...appInstalled, grant: null }], surface, url, new Set([appInstalled.id]))).toEqual([]);
		// Mismatched `exactOrigin` MUST also refuse.
		expect(await mountsFor([appInstalled], surface, url, new Set(), { exactOrigin: 'http://127.0.0.1:4491' })).toEqual([]);
		// Matching `exactOrigin` permits mounting.
		expect(await mountsFor([appInstalled], surface, url, new Set(), { exactOrigin: 'http://127.0.0.1' })).toMatchObject([
			{ installed: { id: appInstalled.id }, slot: 'project.sidebar' },
		]);
		// Spoofed/site records with `site:` from, `app:`/`site:` id, or `origin` set are refused without matching `app:` + `exactOrigin`.
		expect(await mountsFor([{ ...base, from: 'site:http://127.0.0.1', origin: 'http://127.0.0.1' }], surface, url)).toEqual([]);
		expect(await mountsFor([{ ...base, id: 'app:http://127.0.0.1#spoof' }], surface, url)).toEqual([]);
		expect(await mountsFor([{ ...base, origin: 'http://127.0.0.1' }], surface, url)).toEqual([]);
		// Packaged customizations continue mounting cleanly on packaged fallback.
		expect(await mountsFor([base], surface, url)).toMatchObject([{ installed: { id: base.id }, slot: 'project.sidebar' }]);
	});

	it('forwards credentials, beforeGuardCheck, and onGuardAdmitted from PageContext through pageContext(), renderMount(), and act()', async () => {
		const installed = await approved();
		const url = `${app.url}/projects/launch`;
		const [mount] = await mountsFor([installed], surface, url);

		// Build a surface copy with a cooldown guard on tasks.list so both renderMount and act exercise guard hooks.
		const guardedSurface: Surface = {
			...surface,
			capabilities: {
				...surface.capabilities,
				'tasks.list': {
					...surface.capabilities['tasks.list']!,
					guards: { cooldownMs: 60_000 },
				},
			},
		};
		const events: string[] = [];
		const seenCredentials: Array<{ url: string; credentials: RequestCredentials | undefined }> = [];
		const baseFetch = await session('ada');
		const trackedFetch: Fetch = async (reqUrl, init) => {
			seenCredentials.push({ url: reqUrl, credentials: init.credentials });
			return baseFetch(reqUrl, init);
		};
		const guards = createGuardTracker();
		const page: PageContext = {
			surface: guardedSurface,
			url,
			fetch: trackedFetch,
			credentials: 'omit',
			guards,
			guardKeyPrefix: 'incognito:my-tasks',
			beforeGuardCheck: (key: string, g: CapabilityGuards) => {
				events.push(`before:${key}:${g.cooldownMs}`);
			},
			onGuardAdmitted: (key: string, g: CapabilityGuards) => {
				events.push(`admitted:${key}:${g.cooldownMs}`);
			},
		};

		const ctx = pageContext(page);
		expect(ctx.beforeGuardCheck).toBe(page.beforeGuardCheck);
		expect(ctx.onGuardAdmitted).toBe(page.onGuardAdmitted);

		const firstRender = await renderMount(page, mount!);
		expect(firstRender.view.some((n) => n.type === 'notice' && n.tone === 'error')).toBe(false);
		expect(events).toEqual(['before:incognito:my-tasks:tasks.list:60000', 'admitted:incognito:my-tasks:tasks.list:60000']);
		// Both viewerRole (/api/me) and tasks.list carried credentials: 'omit'.
		expect(seenCredentials.length).toBeGreaterThanOrEqual(2);
		expect(seenCredentials.every((c) => c.credentials === 'omit')).toBe(true);

		// Second immediate render hits the cooldown: beforeGuardCheck fires, onGuardAdmitted does NOT.
		events.length = 0;
		const secondRender = await renderMount(page, mount!);
		expect(events).toEqual(['before:incognito:my-tasks:tasks.list:60000']);
		expect(secondRender.view[0]).toMatchObject({ type: 'notice', tone: 'error', text: expect.stringMatching(/wait|cooldown/i) });

		// Now exercise act() directly with a cooldown guard on tasks.complete and credentials: 'omit'.
		const completeAction = firstRender.actions.find((a) => a.available && a.key.endsWith(':t1'));
		expect(completeAction).toBeDefined();
		const guardedWriteSurface: Surface = {
			...surface,
			capabilities: {
				...surface.capabilities,
				'tasks.complete': {
					...surface.capabilities['tasks.complete']!,
					guards: { cooldownMs: 60_000 },
				},
			},
		};
		const actEvents: string[] = [];
		const actSeenCredentials: Array<{ url: string; method: string | undefined; credentials: RequestCredentials | undefined }> = [];
		const actTrackedFetch: Fetch = async (reqUrl, init) => {
			actSeenCredentials.push({ url: reqUrl, method: init.method, credentials: init.credentials });
			return baseFetch(reqUrl, init);
		};
		const actPage: PageContext = {
			surface: guardedWriteSurface,
			url,
			fetch: actTrackedFetch,
			credentials: 'omit',
			guards: createGuardTracker(),
			guardKeyPrefix: 'incognito:my-tasks',
			beforeGuardCheck: (key: string, g: CapabilityGuards) => {
				actEvents.push(`before:${key}:${g.cooldownMs}`);
			},
			onGuardAdmitted: (key: string, g: CapabilityGuards) => {
				actEvents.push(`admitted:${key}:${g.cooldownMs}`);
			},
		};

		const firstAct = await act(actPage, mount!, completeAction!.key);
		expect(firstAct.notice).toEqual({ tone: 'success', text: 'Marked done.' });
		expect(actEvents).toEqual(['before:incognito:my-tasks:tasks.complete:60000', 'admitted:incognito:my-tasks:tasks.complete:60000']);
		expect(actSeenCredentials.some((c) => c.method === 'POST' && c.url.endsWith('/api/tasks/t1/complete'))).toBe(true);
		expect(actSeenCredentials.every((c) => c.credentials === 'omit')).toBe(true);

		// Reopen t1 so the second immediate act() reaches the tasks.complete cooldown guard rather than an unavailable button.
		await guarded('tasks.reopen', surface.capabilities['tasks.reopen'], { id: 't1' }, undefined, httpPerform(app.url, baseFetch));
		actEvents.length = 0;
		const secondAct = await act(actPage, mount!, completeAction!.key);
		expect(actEvents).toEqual(['before:incognito:my-tasks:tasks.complete:60000']);
		expect(secondAct.notice).toMatchObject({ tone: 'error', text: expect.stringMatching(/wait|cooldown/i) });
	});
});
