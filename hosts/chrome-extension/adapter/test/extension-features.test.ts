import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { lintTools } from '@swissspidy/webmcp-lint';
import { buildHash, draftSpec, formatHealthReport, hashSpec, validateSpec, type Build, type CustomizationBundle, type HealthReport, type ModelClient, type Surface } from '@swissspidy/graft-core';
import { tabJson, tabsPerform } from '../src/browser/tabs.ts';
import { createBrowserModel, listProviderModels, STARTER_SPEC } from '../src/extension/authoring.ts';
import { registerWebMcpTools, type WebMcpTool } from '../src/extension/webmcp.ts';
import { fromBundle, type Installed } from '../src/host/gateway.ts';
import { eventTriggers, runInstalledTrigger, stateFor, stopReason, unrunnable } from '../src/host/runner.ts';
import { undoCall } from '../src/host/undo.ts';
import { FakeTabs, startChromeSandbox } from '../src/node/chrome-sandbox.ts';

const surface = JSON.parse(await readFile(new URL('../surfaces/chrome.json', import.meta.url), 'utf8')) as Surface;
const staleTabsBundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/stale-tabs.json', import.meta.url), 'utf8')) as CustomizationBundle;

describe('tab groups capabilities and undo', () => {
	it('lists, groups, ungroups tabs, and computes undo for tab-groups.group', async () => {
		const tabs = new FakeTabs();
		tabs.seed(
			[
				{ title: 'Docs', url: 'https://docs.example/a' },
				{ title: 'API', url: 'https://docs.example/b' },
			],
			Date.now(),
		);
		const perform = tabsPerform(tabs);

		expect(await perform('tab-groups.list', surface.capabilities['tab-groups.list']!, {})).toEqual({ groups: [] });

		const grouped = (await perform('tab-groups.group', surface.capabilities['tab-groups.group']!, {
			tabIds: [1, 2],
			title: 'Docs',
			color: 'blue',
		})) as { groupId: number; title: string; color: string };
		expect(grouped).toMatchObject({ title: 'Docs', color: 'blue' });

		const listed = (await perform('tab-groups.list', surface.capabilities['tab-groups.list']!, {})) as {
			groups: Array<{ id: number; title: string; color: string; collapsed: boolean }>;
		};
		expect(listed.groups).toEqual([{ id: grouped.groupId, title: 'Docs', color: 'blue', collapsed: false }]);

		// Undo of tab-groups.group is tab-groups.ungroup with the same tabIds.
		const reverse = undoCall(surface.capabilities['tab-groups.group'], { tabIds: [1, 2], title: 'Docs', color: 'blue' }, grouped, surface.capabilities);
		expect(reverse).toEqual({ capability: 'tab-groups.ungroup', input: { tabIds: [1, 2] } });

		await perform(reverse!.capability, surface.capabilities[reverse!.capability]!, reverse!.input);
		expect(await perform('tab-groups.list', surface.capabilities['tab-groups.list']!, {})).toEqual({ groups: [] });

		// Grouping a non-existent tab fails with host_not_found.
		await expect(perform('tab-groups.group', surface.capabilities['tab-groups.group']!, { tabIds: [999] })).rejects.toMatchObject({ code: 'host_not_found' });
	});
});

describe('bookmarks capabilities and undo', () => {
	it('creates, lists/searches, removes bookmarks, and computes reversible undos', async () => {
		const tabs = new FakeTabs();
		const perform = tabsPerform(tabs);

		// Rejects non-http(s) URLs.
		await expect(
			perform('bookmarks.create', { ...surface.capabilities['bookmarks.create']!, input: {} }, { title: 'Bad', url: 'javascript:alert(1)' }),
		).rejects.toMatchObject({ code: 'graft_invalid_input' });

		const created1 = (await perform('bookmarks.create', surface.capabilities['bookmarks.create']!, {
			title: 'Graft Docs',
			url: 'https://graft.example/docs',
		})) as { id: string; title: string; url: string };
		const created2 = (await perform('bookmarks.create', surface.capabilities['bookmarks.create']!, {
			title: 'News',
			url: 'https://news.example/',
		})) as { id: string; title: string; url: string };

		const all = (await perform('bookmarks.list', surface.capabilities['bookmarks.list']!, {})) as { bookmarks: Array<{ title: string }> };
		expect(all.bookmarks.map((b) => b.title)).toEqual(['Graft Docs', 'News']);

		const filtered = (await perform('bookmarks.list', surface.capabilities['bookmarks.list']!, { query: 'graft' })) as {
			bookmarks: Array<{ id: string; title: string; url: string; parentId: string | null }>;
		};
		expect(filtered.bookmarks).toEqual([{ id: created1.id, title: 'Graft Docs', url: 'https://graft.example/docs', parentId: '1' }]);

		const limited = (await perform('bookmarks.list', surface.capabilities['bookmarks.list']!, { limit: 1 })) as { bookmarks: Array<{ title: string }> };
		expect(limited.bookmarks).toHaveLength(1);

		// Undo of bookmarks.create is bookmarks.remove with { id }.
		const undoCreate = undoCall(surface.capabilities['bookmarks.create'], { title: 'Graft Docs', url: 'https://graft.example/docs' }, created1, surface.capabilities);
		expect(undoCreate).toEqual({ capability: 'bookmarks.remove', input: { id: created1.id } });

		const removed = (await perform(undoCreate!.capability, surface.capabilities[undoCreate!.capability]!, undoCreate!.input)) as {
			id: string;
			title: string;
			url: string;
		};
		expect(removed).toEqual(created1);

		// Undo of bookmarks.remove is bookmarks.create with { title, url }.
		const undoRemove = undoCall(surface.capabilities['bookmarks.remove'], { id: created1.id }, removed, surface.capabilities);
		expect(undoRemove).toEqual({ capability: 'bookmarks.create', input: { title: 'Graft Docs', url: 'https://graft.example/docs' } });

		await perform(undoRemove!.capability, surface.capabilities[undoRemove!.capability]!, undoRemove!.input);
		expect(tabs.allBookmarks().map((b) => b.title)).toEqual([created2.title, 'Graft Docs']);

		await expect(perform('bookmarks.remove', surface.capabilities['bookmarks.remove']!, { id: 'missing' })).rejects.toMatchObject({ code: 'host_not_found' });
	});
});

describe('chrome event triggers', () => {
	const eventSpec = `---
graft: 1
id: auto-bookmark
host: chrome
mount:
  slot: side-panel
  title: Auto bookmark
permissions:
  - tabs:read
triggers:
  bookmark-docs:
    event: tabs.on_created
    permissions:
      - bookmarks:write
    limit: 5
---
# Auto bookmark

## What it does
Bookmarks tabs whose title is "Save me" when created.

## Acceptance criteria
- Bookmarks matching tabs on creation.
`;

	async function makeInstalledEventTrigger(): Promise<Installed> {
		const { spec } = validateSpec(eventSpec, { surface });
		const specHash = await hashSpec(eventSpec);
		const build: Build = {
			graft: 1,
			spec: { id: 'auto-bookmark', hash: specHash },
			surface: { host: 'chrome', hash: surface.hash! },
			mount: { slot: 'side-panel', title: 'Auto bookmark' },
			data: {},
			events: {},
			ui: { format: 'a2ui', protocol: '0.9', catalogId: 'graft:basic@1', messages: [] },
			triggers: {
				'bookmark-docs': {
					event: 'tabs.on_created',
					where: { $eq: [{ $target: 'title' }, 'Save me'] },
					call: 'bookmarks.create',
					input: { title: { $target: 'title' }, url: { $target: 'url' } },
				},
			},
			checks: [],
			provenance: { compiler: 'test', compiledAt: new Date().toISOString() },
			refs: {
				slot: 'side-panel',
				catalog: {},
				capabilities: [],
				scopes: [],
				triggers: { events: ['tabs.on_created'], capabilities: ['bookmarks.create'], scopes: ['bookmarks:write'] },
			},
		};
		return {
			id: 'auto-bookmark',
			title: 'Auto bookmark',
			source: eventSpec,
			manifest: spec!.manifest,
			specHash,
			build,
			verification: {
				passed: true,
				verifiedAt: new Date().toISOString(),
				build: await buildHash(build),
				spec: { id: 'auto-bookmark', hash: specHash },
				surface: { host: 'chrome', hostVersion: surface.hostVersion, hash: surface.hash! },
				results: [],
				unchecked: [],
			},
			grant: ['tabs:read'],
			triggerGrants: { 'bookmark-docs': ['bookmarks:write'] },
			approvedAt: new Date().toISOString(),
			from: 'user',
		};
	}

	it('matches approved event triggers, runs with the tab subject, and enforces hourly bounds and stop controls', async () => {
		const installed = await makeInstalledEventTrigger();
		const now = Date.now();
		const tabs = new FakeTabs();
		tabs.seed([{ title: 'Save me', url: 'https://docs.example/guide' }], now);
		const subject = tabJson(tabs.all()[0]!);

		// Run directly through runInstalledTrigger with subject.
		const { run, state } = await runInstalledTrigger({
			installed,
			surface,
			trigger: 'bookmark-docs',
			perform: tabsPerform(tabs, () => now),
			state: stateFor(installed, 'bookmark-docs', {}),
			now,
			subject,
		});
		expect(run).toMatchObject({ status: 'ok', targets: 1, matched: 1, calls: [{ ok: true }] });
		expect(tabs.allBookmarks().map((b) => b.title)).toEqual(['Save me']);
		expect(state.eventRuns).toEqual([now]);

		// stopReason respects safeMode and triggersPaused for 'event' runs.
		const data: Record<string, unknown> = { safeMode: false, triggersPaused: true, customizations: { 'auto-bookmark': installed }, triggers: {} };
		const peek = async <V>(key: string, fallback: V): Promise<V> => (key in data ? (data[key] as V) : fallback);
		expect(await stopReason(peek, installed, 'bookmark-docs', 'event')).toBe('It was paused.');
		data.triggersPaused = false;
		data.safeMode = true;
		expect(await stopReason(peek, installed, 'bookmark-docs', 'event')).toBe('Safe mode is on: nothing is shown or run.');

		// Sandbox fire() resolves target to tab subject and asserts bookmarks.
		const sandbox = await startChromeSandbox();
		await sandbox.prepare!(surface);
		await sandbox.seed({ tabs: [{ title: 'Save me', url: 'https://docs.example/guide' }] });
		const fired = await sandbox.fire!({
			build: installed.build,
			trigger: 'bookmark-docs',
			grant: ['bookmarks:write'],
			limit: 5,
			now,
			target: { title: 'Save me' },
		});
		expect(fired.status).toBe('ok');
		expect(await sandbox.assert('bookmarks', ['Save me'])).toEqual({ ok: true, actual: ['Save me'] });

		// Unrunnable rejects unknown events.
		const badEvent = {
			...installed,
			build: {
				...installed.build,
				triggers: { 'bookmark-docs': { ...installed.build.triggers!['bookmark-docs']!, event: 'tabs.unknown' } },
			},
		};
		// Note: unservable checks verification first; test eventTriggers hourly limit directly with a surface whose maxEventRunsPerHour is 1.
		const cappedSurface: Surface = { ...surface, triggers: { ...surface.triggers!, maxEventRunsPerHour: 1 } };
		expect(await eventTriggers([badEvent], () => cappedSurface, {}, 'tabs.unknown', now)).toEqual([]);
		expect(await unrunnable({ ...installed, grant: null }, surface, 'bookmark-docs')).toBe('It is waiting for approval.');
		expect(state.eventRuns?.length).toBe(1);
		expect(
			await eventTriggers([installed], () => cappedSurface, { 'auto-bookmark/bookmark-docs': state }, 'tabs.on_created', now + 1000),
		).toEqual([]);
	});
});

describe('user-installed bundles, authoring, and WebMCP', () => {
	it('validates user-installed bundles with from: "user" and grant: null', async () => {
		const { installed, problems } = await fromBundle(staleTabsBundle, surface, 'user');
		expect(problems).toEqual([]);
		expect(installed?.from).toBe('user');
		expect(installed?.grant).toBeNull();
	});

	it('drafts a spec from plain English using a scripted ModelClient', async () => {
		const model: ModelClient = {
			async generate() {
				return { output: { spec: STARTER_SPEC, questions: [] }, model: 'test-model' };
			},
		};
		const drafted = await draftSpec({ request: 'Show my open tabs', surface, model });
		expect(drafted.ok).toBe(true);
		expect(drafted.ok && validateSpec(drafted.spec, { surface }).ok).toBe(true);
		expect(() => createBrowserModel({ provider: 'gemini', model: 'gemini-2.5-pro', apiKey: '' })).toThrow(/API key/);
	});

	it('formats 503, 504, 429, 401, and timeout errors cleanly in createBrowserModel', async () => {
		const req = { purpose: 'draft' as const, system: 's', prompt: 'p', schema: { type: 'object' } };

		const overloaded = createBrowserModel(
			{ provider: 'gemini', model: 'gemini-4-neon', apiKey: 'k' },
			async () => new Response(JSON.stringify({ error: { message: 'The model is overloaded.' } }), { status: 503 }),
		);
		await expect(overloaded.generate(req)).rejects.toThrow(/Gemini is temporarily overloaded or unavailable \(HTTP 503\)/);

		const timedOut = createBrowserModel(
			{ provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'k' },
			async () => {
				const err = new Error('signal timed out');
				err.name = 'TimeoutError';
				throw err;
			},
			120_000,
		);
		await expect(timedOut.generate(req)).rejects.toThrow(/Anthropic timed out after 120s/);

		const rateLimited = createBrowserModel(
			{ provider: 'openai', model: 'gpt-4o', apiKey: 'k' },
			async () => new Response('', { status: 429 }),
		);
		await expect(rateLimited.generate(req)).rejects.toThrow(/OpenAI rate limit reached \(HTTP 429\)/);

		const unauthorized = createBrowserModel(
			{ provider: 'gemini', model: 'gemini-2.5-pro', apiKey: 'bad' },
			async () => new Response('', { status: 401 }),
		);
		await expect(unauthorized.generate(req)).rejects.toThrow(/rejected the API key \(HTTP 401\)/);

		const bodyTimedOut = createBrowserModel(
			{ provider: 'gemini', model: 'gemini-4-neon', apiKey: 'k' },
			async () =>
				({
					ok: true,
					status: 200,
					json: async () => {
						const err = new Error('body timed out');
						err.name = 'TimeoutError';
						throw err;
					},
				}) as unknown as Response,
			60_000,
		);
		await expect(bodyTimedOut.generate(req)).rejects.toThrow(/Gemini timed out after 60s/);
	});

	it('lists provider models and filters Gemini LEGACY/RETIRED stages and non-generateContent models', async () => {
		const geminiModels = await listProviderModels(
			'gemini',
			'k',
			async () =>
				new Response(
					JSON.stringify({
						models: [
							{ name: 'models/gemini-4-argon', displayName: 'Gemini 4 Argon', modelStage: 'RETIRED', supportedGenerationMethods: ['generateContent'] },
							{ name: 'models/gemini-old', displayName: 'Gemini Old', modelStage: 'LEGACY', supportedGenerationMethods: ['generateContent'] },
							{ name: 'models/text-embedding-004', displayName: 'Embedding', modelStage: 'STABLE', supportedGenerationMethods: ['embedContent'] },
							{ name: 'models/gemini-4-carbon', displayName: 'Gemini 4 Carbon', modelStage: 'STABLE', supportedGenerationMethods: ['generateContent'] },
							{ name: 'models/gemini-4-neon', displayName: 'Gemini 4 Neon', modelStage: 'PREVIEW', supportedGenerationMethods: ['generateContent'] },
							{ name: 'models/gemini-custom', supportedGenerationMethods: ['generateContent'] },
						],
					}),
					{ status: 200 },
				),
		);
		expect(geminiModels).toEqual([
			{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
			{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
			{ id: 'gemini-custom', name: 'gemini-custom' },
		]);

		const anthropicModels = await listProviderModels(
			'anthropic',
			'k',
			async () =>
				new Response(
					JSON.stringify({ data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' }] }),
					{ status: 200 },
				),
		);
		expect(anthropicModels).toEqual([{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }]);

		const openaiModels = await listProviderModels(
			'openai',
			'k',
			async () => new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'gpt-4o' }] }), { status: 200 }),
		);
		expect(openaiModels).toEqual([
			{ id: 'gpt-4o', name: 'gpt-4o' },
			{ id: 'gpt-5.4', name: 'gpt-5.4' },
		]);
	});

	it('sends max_tokens 65536 for Gemini and reports finish_reason=length clearly', async () => {
		let sentBody: Record<string, unknown> | undefined;
		const fakeFetch: typeof globalThis.fetch = async (_input, init) => {
			sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response(
				JSON.stringify({
					model: 'gemini-4-neon',
					choices: [{ finish_reason: 'length', index: 0, message: { role: 'assistant' } }],
					usage: { prompt_tokens: 5326, completion_tokens: 0, total_tokens: 21710 },
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			);
		};
		const model = createBrowserModel({ provider: 'gemini', model: 'gemini-4-neon', apiKey: 'test-key' }, fakeFetch);
		await expect(model.generate({ purpose: 'checks', system: 'sys', prompt: 'p', schema: {} })).rejects.toThrow('ran out of output tokens');
		expect(sentBody?.max_tokens).toBe(65536);
	});

	it('registers all five WebMCP tools when navigator.modelContext is present, and never auto-approves', async () => {
		const registered = new Map<string, WebMcpTool>();
		const mockModelContext = {
			registerTool(tool: WebMcpTool) {
				registered.set(tool.name, tool);
			},
		};
		let installedCount = 0;
		let redrawCount = 0;
		const names = registerWebMcpTools(mockModelContext, {
			getChromeSurface: async () => surface,
			listCustomizations: async () => [
				{
					id: 'stale-tabs',
					specHash: 'sha256:1',
					title: 'Stale tabs',
					from: 'packaged',
					slot: 'Side panel',
					permissions: [],
					criteria: [],
					approved: true,
					triggers: [],
				},
				{
					id: 'site:https://docs.example#open-pages',
					specHash: 'sha256:2',
					title: 'Open pages',
					from: 'site:https://docs.example',
					origin: 'https://docs.example',
					buildSource: 'bundle',
					slot: 'Side panel',
					permissions: [],
					criteria: [],
					approved: false,
					triggers: [],
				},
			],
			getHealth: async (): Promise<HealthReport> => ({
				graft: 1,
				host: 'chrome-extension',
				hostVersion: '0.1.0',
				generatedAt: '2026-12-30T00:00:00.000Z',
				surfaceHash: surface.hash ?? null,
				safeMode: false,
				triggersPaused: false,
				refusalsByCode: { graft_not_granted: 1 },
				driftEvents: [
					{
						at: '2026-12-30T00:00:00.000Z',
						kind: 'slot',
						symbol: 'side-panel',
						location: 'https://docs.example/page',
						details: ['Anchor moved'],
					},
				],
				customizations: [
					{
						id: 'stale-tabs',
						title: 'Stale tabs',
						specHash: 'sha256:1',
						status: 'active',
						serving: true,
						notServedReason: null,
						refusalsByCode: {},
					},
				],
			}),
			installBundle: async (bundle) => {
				const { installed, problems } = await fromBundle(bundle as CustomizationBundle, surface, 'user');
				if (!installed) {
					throw new Error(problems.join(' '));
				}
				installedCount++;
				return { id: installed.id, title: installed.title };
			},
			onChanged: async () => {
				redrawCount++;
			},
		});

		expect(names).toEqual([
			'graft_chrome_describe_surface',
			'graft_chrome_list_customizations',
			'graft_chrome_install_bundle',
			'graft_chrome_validate_spec',
			'graft_read_health',
		]);

		const lint = lintTools(
			[...registered.values()].map(({ name, description, inputSchema, annotations }) => ({
				name,
				description,
				inputSchema,
				...(annotations ? { annotations } : {}),
			})),
		);
		expect(lint.counts.error, JSON.stringify(lint.findings)).toBe(0);
		expect(lint.counts.warning, JSON.stringify(lint.findings)).toBe(0);

		const described = (await registered.get('graft_chrome_describe_surface')!.execute({ format: 'text' })) as {
			hash: string;
			description: string;
		};
		expect(described.hash).toBe(surface.hash);
		expect(described.description).toContain('tab-groups.group');
		expect(described.description).toContain('bookmarks.create');
		expect(described.description).toContain('tabs.on_created');

		const listed = (await registered.get('graft_chrome_list_customizations')!.execute({})) as {
			customizations: Array<{ id: string; untrusted?: boolean; provenanceWarning?: string }>;
		};
		expect(listed.customizations).toHaveLength(2);
		expect(listed.customizations[0]).not.toHaveProperty('untrusted');
		expect(listed.customizations[1]).toMatchObject({
			id: 'site:https://docs.example#open-pages',
			untrusted: true,
			provenanceWarning: expect.stringContaining('https://docs.example'),
		});

		const valid = (await registered.get('graft_chrome_validate_spec')!.execute({ source: STARTER_SPEC })) as { ok: boolean; spec: { id: string } };
		expect(valid.ok).toBe(true);
		expect(valid.spec.id).toBe('my-browser-tool');

		const healthTool = registered.get('graft_read_health')!;
		expect(healthTool.annotations).toEqual({ readOnlyHint: true });
		const healthJson = (await healthTool.execute({})) as { report: HealthReport; text?: string };
		expect(healthJson.report.host).toBe('chrome-extension');
		expect(healthJson.report.refusalsByCode).toEqual({ graft_not_granted: 1 });
		expect(healthJson.text).toBeUndefined();

		const healthJsonExplicit = (await healthTool.execute({ format: 'json' })) as { report: HealthReport; text?: string };
		expect(healthJsonExplicit.report).toEqual(healthJson.report);
		expect(healthJsonExplicit.text).toBeUndefined();

		const healthText = (await healthTool.execute({ format: 'text' })) as { report: HealthReport; text: string };
		expect(healthText.report).toEqual(healthJson.report);
		expect(healthText.text).toBe(formatHealthReport(healthJson.report));
		expect(healthText.text).toContain('Graft health on chrome-extension 0.1.0');
		expect(healthText.text).toContain('graft_not_granted=1');

		await expect(healthTool.execute({ format: 'xml' })).rejects.toThrow(/Invalid format/);
		await expect(healthTool.execute({ format: 42 as unknown as string })).rejects.toThrow(/Invalid format/);
		await expect(healthTool.execute({ format: 'json', extra: true })).rejects.toThrow(/Unexpected input property/);
		await expect(healthTool.execute('text' as unknown as Record<string, unknown>)).rejects.toThrow(/Invalid input/);
		await expect(healthTool.execute(42 as unknown as Record<string, unknown>)).rejects.toThrow(/Invalid input/);
		await expect(healthTool.execute([] as unknown as Record<string, unknown>)).rejects.toThrow(/Invalid input/);
		await expect(
			healthTool.execute(Object.assign([], { format: 'text' }) as unknown as Record<string, unknown>),
		).rejects.toThrow(/Invalid input/);
		// Non-plain built-in and custom-prototype objects are rejected.
		await expect(healthTool.execute(new Date() as unknown as Record<string, unknown>)).rejects.toThrow(/expected a plain object/);
		await expect(healthTool.execute(new Map() as unknown as Record<string, unknown>)).rejects.toThrow(/expected a plain object/);
		await expect(healthTool.execute(new RegExp('a') as unknown as Record<string, unknown>)).rejects.toThrow(/expected a plain object/);
		await expect(healthTool.execute(Object.create({ format: 'text' }) as Record<string, unknown>)).rejects.toThrow(/expected a plain object/);
		// Non-enumerable own properties (both unknown and `format`) and symbol own properties are rejected consistently.
		await expect(
			healthTool.execute(Object.defineProperty({}, 'extra', { value: 1, enumerable: false }) as Record<string, unknown>),
		).rejects.toThrow(/Unexpected input property/);
		await expect(
			healthTool.execute(Object.defineProperty({}, 'format', { value: 'text', enumerable: false }) as Record<string, unknown>),
		).rejects.toThrow(/Unexpected input property/);
		await expect(
			healthTool.execute({ [Symbol('extra')]: 1 } as unknown as Record<string, unknown>),
		).rejects.toThrow(/Unexpected symbol input property/);
		// Null-prototype plain objects still pass cleanly.
		const nullProtoText = (await healthTool.execute(
			Object.assign(Object.create(null) as Record<string, unknown>, { format: 'text' }),
		)) as {
			report: HealthReport;
			text?: string;
		};
		expect(nullProtoText.report).toEqual(healthJson.report);
		expect(nullProtoText.text).toBe(formatHealthReport(healthJson.report));
		// Undefined / null inputs are accepted as empty `{}`.
		const undefinedResult = (await healthTool.execute(undefined as unknown as Record<string, unknown>)) as {
			report: HealthReport;
			text?: string;
		};
		expect(undefinedResult.report).toEqual(healthJson.report);
		expect(undefinedResult.text).toBeUndefined();
		const nullResult = (await healthTool.execute(null as unknown as Record<string, unknown>)) as {
			report: HealthReport;
			text?: string;
		};
		expect(nullResult.report).toEqual(healthJson.report);
		expect(nullResult.text).toBeUndefined();

		const installResult = (await registered.get('graft_chrome_install_bundle')!.execute({ bundle: staleTabsBundle })) as {
			installed: { id: string; title: string };
			approved: boolean;
		};
		expect(installResult.installed.id).toBe('stale-tabs');
		expect(installResult.approved).toBe(false);
		expect(installedCount).toBe(1);
		expect(redrawCount).toBe(1);

		// No-op when modelContext is absent.
		expect(
			registerWebMcpTools(undefined, {
				getChromeSurface: async () => surface,
				listCustomizations: async () => [],
				getHealth: async () => healthJson.report,
				installBundle: async () => ({ id: '', title: '' }),
			}),
		).toEqual([]);
	});
});
