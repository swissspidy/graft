import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	createBundle,
	extractRefs,
	hashSpec,
	validateSpec,
	type BridgeBuild,
	type Build,
	type CustomizationBundle,
	type Surface,
} from '@swissspidy/graft-core';
import { browserModel, chromeSurface } from '../src/browser/surface.ts';
import type { ActivityReply, BridgeConnectReply, BridgeNamespaceInfo, Listed, PanelOfferAddReply, Reply } from '../src/extension/messages.ts';
import { chromeBridgeFormat } from '../src/host/a2ui.ts';
import { containsUndefinedOrCycle, hasForbiddenProtoKey } from '../src/host/bridge-keys.ts';
import { fromBundle } from '../src/host/gateway.ts';
import { checkSchemaComplexity, checkSiteBuildBounds, computeIntegrity, verifySiteBundle } from '../src/host/offers.ts';
import { verifyInChrome } from '../src/node/chrome-sandbox.ts';

const chromeSurfaceJson = JSON.parse(await readFile(new URL('../surfaces/chrome.json', import.meta.url), 'utf8')) as Surface;
const taskletSurfaceJson = JSON.parse(await readFile(new URL('../surfaces/tasklet.json', import.meta.url), 'utf8')) as Surface;
const staleTabsBundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/stale-tabs.json', import.meta.url), 'utf8')) as CustomizationBundle;
const openPagesBundle = JSON.parse(await readFile(new URL('../../../../examples/browser/bundles/open-pages.json', import.meta.url), 'utf8')) as CustomizationBundle;
const myTasksBundle = JSON.parse(await readFile(new URL('../../../../examples/chrome-extension/bundles/my-tasks.json', import.meta.url), 'utf8')) as CustomizationBundle;

const EXT_ID = 'test-ext-page-bridge';
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const encode = (text: string) => new TextEncoder().encode(text);

function makeBridgeSpec(namespace = 'focusNote', extraPerm = '', idOverride?: string): string {
	const perms = ['tabs:read', 'ai:read', ...(extraPerm ? [extraPerm] : [])].map((p) => `  - ${p}`).join('\n');
	return `---
graft: 1
id: ${idOverride ?? `test-bridge-${namespace.toLowerCase()}`}
host: chrome
mount:
  slot: page-bridge
  title: Test bridge (${namespace})
  namespace: ${namespace}
permissions:
${perms}
---

# Test bridge (${namespace})

Declarative page bridge for testing.

## Acceptance criteria

- Presence returns quantized count without raw URLs {#presence}
- Classify requires user activation {#classify-gated}
`;
}

async function makeVerifiedBridgeBundle(
	options: {
		id?: string;
		namespace?: string;
		extraPerm?: string;
		withIdle?: boolean;
		withMultiStep?: boolean;
		withOmittedActivationCooldown?: boolean;
		withOpenInputMethod?: boolean;
	} = {},
): Promise<{
	specSource: string;
	bundle: CustomizationBundle;
	bundleText: string;
	integrity: string;
}> {
	const ns = options.namespace ?? 'focusNote';
	const specSource = makeBridgeSpec(
		ns,
		options.extraPerm ?? (options.withIdle || options.withMultiStep ? 'presence:read' : ''),
		options.id,
	);
	const parsed = validateSpec(specSource, { surface: chromeSurfaceJson });
	if (!parsed.spec) {
		throw new Error(parsed.diagnostics.map((d) => d.message).join('; '));
	}
	const spec = parsed.spec;
	const specHash = await hashSpec(specSource);

	const methods: BridgeBuild['ui']['methods'] = {
		presence: {
			description: 'Quantized tab presence.',
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: {
				type: 'object',
				properties: {
					tabBucket: { type: 'string' },
					count: { type: 'integer' },
				},
				required: ['tabBucket', 'count'],
				additionalProperties: false,
			},
			guards: { cooldownMs: 1_500 },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: {
				tabBucket: { $bucket: [{ $count: { $call: 'tabs.tabs' } }, [1, 4, 10], ['none', '1-3', '4-9', '10+']] },
				count: { $clamp: [{ $count: { $call: 'tabs.tabs' } }, 0, 50] },
			},
		},
		classify: {
			description: 'User-activated classify.',
			input: {
				type: 'object',
				properties: { text: { type: 'string', minLength: 1 } },
				required: ['text'],
				additionalProperties: false,
			},
			output: {
				type: 'object',
				properties: { label: { type: 'string' } },
				required: ['label'],
				additionalProperties: false,
			},
			guards: { userActivation: true },
			calls: [
				{
					as: 'ai',
					call: 'ai.classify',
					input: { text: { $input: 'text' }, instruction: 'Classify.', labels: ['action', 'note'] },
				},
			],
			return: { label: { $call: 'ai.label' } },
		},
	};
	if (options.withIdle) {
		methods.idleBucket = {
			description: 'Reads optional idle state.',
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: {
				type: 'object',
				properties: { state: { type: 'string' }, bucket: { type: 'string' } },
				required: ['state', 'bucket'],
				additionalProperties: false,
			},
			calls: [{ as: 'idle', call: 'idle.state', input: { thresholdBucket: '5m' } }],
			return: { state: { $call: 'idle.state' }, bucket: { $call: 'idle.bucket' } },
		};
	}
	if (options.withMultiStep) {
		methods.tabsThenIdle = {
			description: 'Reads tabs then idle state across two capability steps.',
			input: { type: 'object', properties: {}, additionalProperties: false },
			output: {
				type: 'object',
				properties: { count: { type: 'integer' }, state: { type: 'string' } },
				required: ['count', 'state'],
				additionalProperties: false,
			},
			calls: [
				{ as: 'tabs', call: 'tabs.list', input: {} },
				{ as: 'idle', call: 'idle.state', input: { thresholdBucket: '5m' } },
			],
			return: { count: { $count: { $call: 'tabs.tabs' } }, state: { $call: 'idle.state' } },
		};
	}
	if (options.withOmittedActivationCooldown) {
		methods.classifyNoExplicitActivation = {
			description: 'Calls ai.classify unconditionally with cooldownMs but omits method guards.userActivation.',
			input: {
				type: 'object',
				properties: { text: { type: 'string', minLength: 1 } },
				required: ['text'],
				additionalProperties: false,
			},
			output: {
				type: 'object',
				properties: { label: { type: 'string' } },
				required: ['label'],
				additionalProperties: false,
			},
			guards: { cooldownMs: 5_000 },
			calls: [
				{
					as: 'ai',
					call: 'ai.classify',
					input: { text: { $input: 'text' }, instruction: 'Classify.', labels: ['action', 'note'] },
				},
			],
			return: { label: { $call: 'ai.label' } },
		};
		methods.classifyConditional = {
			description: 'Calls ai.classify behind a when condition.',
			input: {
				type: 'object',
				properties: { text: { type: 'string', minLength: 1 }, runAi: { type: 'boolean' } },
				required: ['text', 'runAi'],
				additionalProperties: false,
			},
			output: {
				type: 'object',
				properties: { label: { type: 'string' } },
				required: ['label'],
				additionalProperties: false,
			},
			calls: [
				{
					as: 'ai',
					call: 'ai.classify',
					when: { $eq: [{ $input: 'runAi' }, true] },
					input: { text: { $input: 'text' }, instruction: 'Classify.', labels: ['action', 'note'] },
				},
			],
			return: { label: { $coalesce: [{ $call: 'ai.label' }, 'skipped'] } },
		};
	}
	if (options.withOpenInputMethod) {
		methods.echoOpen = {
			description: 'Echoes open object input alongside quantized tab count with cooldown.',
			input: { type: 'object', additionalProperties: true },
			output: { type: 'object', additionalProperties: true },
			guards: { cooldownMs: 5_000 },
			calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
			return: { echoed: { $input: '' }, count: { $count: { $call: 'tabs.tabs' } } },
		};
	}

	const rawBuild: BridgeBuild = {
		graft: 1,
		spec: { id: spec.manifest.id, hash: specHash },
		surface: { host: chromeSurfaceJson.host, hostVersion: chromeSurfaceJson.hostVersion, hash: chromeSurfaceJson.hash! },
		mount: { slot: 'page-bridge', title: `Test bridge (${ns})`, namespace: ns },
		ui: { protocol: BRIDGE_PROTOCOL, catalogId: BRIDGE_CATALOG_ID, methods },
		events: {},
		data: {},
		checks: [
			{
				criterion: 'presence',
				fixtures: { tabs: [{ title: 'FocusNote', url: 'https://a.example/?token=abc', active: true }] },
				steps: [{ invoke: 'presence', input: {} }],
				expect: [{ returnedMatches: { tabBucket: '1-3', count: 1 } }, { returnedExcludesKeys: ['url'] }],
			},
			{
				criterion: 'classify-gated',
				fixtures: { ai_classify: [{ contains: 'hi', label: 'note', reason: 'test' }] },
				steps: [{ invoke: 'classify', input: { text: 'hi' }, userActivation: false }],
				expect: [{ invokeRefused: 'classify', code: 'graft_user_activation_required' }],
			},
		],
		refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'test', strategy: 'handwritten' },
	};
	rawBuild.refs = extractRefs(rawBuild as Build, chromeSurfaceJson, chromeBridgeFormat);
	const [verification] = await verifyInChrome([{ build: rawBuild as Build, spec, surface: chromeSurfaceJson }]);
	expect(verification?.passed).toBe(true);
	const bundle = await createBundle(specSource, spec, [{ build: rawBuild as Build, verification: verification! }]);
	const bundleText = JSON.stringify(bundle);
	const integrity = await computeIntegrity(encode(bundleText), 'sha384');
	return { specSource, bundle, bundleText, integrity };
}

async function loadBridgeHarness(options: {
	files?: Record<string, string>;
	hostPermissions?: string[];
	optionalPermissions?: string[];
	idleState?: 'active' | 'idle' | 'locked';
	tabs?: Array<{
		id: number;
		url: string;
		title: string;
		active: boolean;
		pinned?: boolean;
		windowId?: number;
		incognito?: boolean;
		links?: Array<{ kind: 'bundle' | 'spec' | 'surface'; href: string | null; integrity: string | null; title: string | null }>;
	}>;
} = {}) {
	vi.resetModules();
	const localStore: Record<string, unknown> = {};
	const sessionStore: Record<string, unknown> = {};
	const registeredScripts = new Map<string, chrome.scripting.RegisteredContentScript>();
	const tabMessages: Array<{ tabId: number; message: unknown }> = [];
	const executeScriptCalls: Array<{ tabId: number; files?: string[]; world?: string }> = [];
	const grantedOrigins = new Set(options.hostPermissions ?? ['https://notes.example/*']);
	const grantedPermissions = new Set(options.optionalPermissions ?? []);
	const tabs = (options.tabs ?? [{ id: 10, url: 'https://notes.example/', title: 'Notes', active: true, windowId: 1 }]).map((t) => ({
		pinned: false,
		windowId: 1,
		incognito: false,
		...t,
	}));
	const files = new Map<string, string>(Object.entries(options.files ?? {}));

	const makeArea = (store: Record<string, unknown>) => ({
		async get(keys?: string | string[] | Record<string, unknown> | null) {
			if (keys === null || keys === undefined) {
				return { ...store };
			}
			const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
			const out: Record<string, unknown> = {};
			for (const k of list) {
				if (Object.hasOwn(store, k)) {
					out[k] = structuredClone(store[k]);
				}
			}
			return out;
		},
		async set(items: Record<string, unknown>) {
			for (const [k, v] of Object.entries(items)) {
				store[k] = structuredClone(v);
			}
		},
		async remove(keys: string | string[]) {
			for (const k of Array.isArray(keys) ? keys : [keys]) {
				delete store[k];
			}
		},
	});

	const origFetch = globalThis.fetch;
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: string | URL) => {
			const url = String(input);
			if (url.endsWith('/graft/surfaces.json')) {
				return new Response(JSON.stringify([taskletSurfaceJson, chromeSurfaceJson]), { status: 200 });
			}
			if (url.endsWith('/graft/customizations.json')) {
				return new Response(JSON.stringify([myTasksBundle, staleTabsBundle]), { status: 200 });
			}
			if (url.startsWith('http://127.0.0.1:4499/')) {
				return new Response(
					JSON.stringify({
						model: 'mock-gpt',
						choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ label: 'action', reason: 'Mocked.' }) } }],
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } },
				);
			}
			if (files.has(url)) {
				return new Response(files.get(url)!, { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response('not found', { status: 404 });
		}),
	);

	const tabsQuery = vi.fn(async () => tabs);
	const idleQueryState = vi.fn(async () => options.idleState ?? 'active');
	const permissionsAddedListeners: Array<(added?: chrome.permissions.Permissions) => void> = [];
	const permissionsRemovedListeners: Array<(removed?: chrome.permissions.Permissions) => void> = [];
	vi.stubGlobal('browser', {
		runtime: {
			id: EXT_ID,
			getURL: (path: string) => `${EXT_ORIGIN}/${path.replace(/^\//, '')}`,
			getManifest: () => ({
				host_permissions: ['http://127.0.0.1/*'],
				optional_permissions: ['history', 'idle', 'nativeMessaging', 'notifications', 'readingList'],
			}),
			onInstalled: { addListener: vi.fn() },
			onMessage: { addListener: vi.fn() },
		},
		storage: {
			local: makeArea(localStore),
			session: makeArea(sessionStore),
			managed: { get: vi.fn(async () => ({})) },
			onChanged: { addListener: vi.fn() },
		},
		alarms: {
			get: vi.fn(async () => undefined),
			create: vi.fn(async () => undefined),
			onAlarm: { addListener: vi.fn() },
		},
		permissions: {
			contains: vi.fn(async (query: { origins?: string[]; permissions?: string[] }) => {
				const originsOk = (query.origins ?? []).every((o) => grantedOrigins.has(o));
				const permsOk = (query.permissions ?? []).every((p) => grantedPermissions.has(p));
				return originsOk && permsOk;
			}),
			remove: vi.fn(async (query: { origins?: string[] }) => {
				for (const o of query.origins ?? []) {
					grantedOrigins.delete(o);
				}
				return true;
			}),
			onRemoved: {
				addListener: vi.fn((fn: (removed?: chrome.permissions.Permissions) => void) => {
					permissionsRemovedListeners.push(fn);
				}),
			},
			onAdded: {
				addListener: vi.fn((fn: (added?: chrome.permissions.Permissions) => void) => {
					permissionsAddedListeners.push(fn);
				}),
			},
		},
		scripting: {
			getRegisteredContentScripts: vi.fn(async () => [...registeredScripts.values()]),
			registerContentScripts: vi.fn(async (scripts: chrome.scripting.RegisteredContentScript[]) => {
				for (const s of scripts) {
					registeredScripts.set(s.id, s);
				}
			}),
			unregisterContentScripts: vi.fn(async ({ ids }: { ids?: string[] }) => {
				for (const id of ids ?? []) {
					registeredScripts.delete(id);
				}
			}),
			executeScript: vi.fn(async (inj: { target: { tabId: number }; files?: string[]; world?: string; args?: unknown[] }) => {
				executeScriptCalls.push({ tabId: inj.target.tabId, files: inj.files, world: inj.world });
				if (inj.files) {
					return [{ result: null }];
				}
				const tab = tabs.find((t) => t.id === inj.target.tabId);
				if (!tab) {
					return [{ result: null }];
				}
				if (inj.args && inj.args.length === 4) {
					const [url] = inj.args as [string, number, string, string];
					const content = files.get(url);
					if (!content) {
						return [{ result: { ok: false, code: 'offer-fetch-failed', status: 404 } }];
					}
					return [{ result: { ok: true, base64: Buffer.from(content, 'utf8').toString('base64') } }];
				}
				return [{ result: { origin: new URL(tab.url).origin, href: tab.url, links: tab.links ?? [] } }];
			}),
		},
		tabs: {
			query: tabsQuery,
			get: vi.fn(async (id: number) => tabs.find((t) => t.id === id)),
			sendMessage: vi.fn(async (tabId: number, message: unknown) => {
				tabMessages.push({ tabId, message });
				return null;
			}),
			onCreated: { addListener: vi.fn() },
			onUpdated: { addListener: vi.fn() },
		},
		idle: {
			queryState: idleQueryState,
		},
		sidePanel: { setPanelBehavior: vi.fn(async () => undefined) },
		action: { onClicked: { addListener: vi.fn() } },
	});

	await import('../src/extension/background.ts');
	const api = (globalThis as unknown as { graft: { whenReady(): Promise<void>; handle(msg: unknown, sender: chrome.runtime.MessageSender): Promise<Reply<unknown>> } }).graft;
	await api.whenReady();

	const optionsSender: chrome.runtime.MessageSender = { id: EXT_ID, url: `${EXT_ORIGIN}/options.html` };
	const panelSender: chrome.runtime.MessageSender = { id: EXT_ID, url: `${EXT_ORIGIN}/sidepanel.html` };
	const contentSender = (url: string, frameId = 0, tabId = 10, incognito = false): chrome.runtime.MessageSender => ({
		id: EXT_ID,
		url,
		frameId,
		tab: { id: tabId, url, windowId: 1, incognito } as chrome.tabs.Tab,
	});

	return {
		api,
		optionsSender,
		panelSender,
		contentSender,
		registeredScripts,
		tabMessages,
		executeScriptCalls,
		grantedOrigins,
		grantedPermissions,
		permissionsAddedListeners,
		permissionsRemovedListeners,
		files,
		tabs,
		tabsQuery,
		idleQueryState,
		restore: () => {
			vi.stubGlobal('fetch', origFetch);
			vi.unstubAllGlobals();
		},
	};
}

describe('page-bridge surface, bundle validation & background gateway', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('declares page-bridge on chromeSurface() while keeping browserModel.pages limited to side-panel', async () => {
		const surface = await chromeSurface();
		expect(Object.hasOwn(surface.slots, 'page-bridge')).toBe(true);
		expect(surface.slots['page-bridge']?.kind).toBe('owned');
		expect(browserModel(surface).pages).toEqual({ 'side-panel': 'sidepanel.html' });
	});

	it('validates good page-bridge bundles and rejects bad namespaces, triggers, and $ref DoS schemas', async () => {
		const { bundle, bundleText } = await makeVerifiedBridgeBundle();
		const ok = await verifySiteBundle(bundleText, chromeSurfaceJson, async (b, s) => (await verifyInChrome([{ build: b, spec: s, surface: chromeSurfaceJson }]))[0]!);
		expect(ok.verification.passed).toBe(true);

		// Reject unsafe namespace (`constructor`)
		const badNsSource = makeBridgeSpec('constructor');
		const badNsBundle = structuredClone(bundle);
		badNsBundle.spec.source = badNsSource;
		badNsBundle.spec.hash = await hashSpec(badNsSource);
		await expect(
			verifySiteBundle(JSON.stringify(badNsBundle), chromeSurfaceJson, async () => {
				throw new Error('should not verify');
			}),
		).rejects.toMatchObject({ code: 'offer-invalid-spec' });

		// Reject $ref schema DoS in untrusted bridge bundle
		const dosBundle = structuredClone(bundle);
		((dosBundle.builds[0]!.build.ui as unknown as { methods: Record<string, { input: unknown }> }).methods.presence!.input) = {
			$ref: '#/$defs/loop',
		};
		await expect(
			verifySiteBundle(JSON.stringify(dosBundle), chromeSurfaceJson, async () => {
				throw new Error('should not verify');
			}),
		).rejects.toMatchObject({ code: 'offer-invalid-bundle' });

		// Reject triggers on page-bridge
		const triggerBundle = structuredClone(bundle);
		triggerBundle.builds[0]!.build.triggers = { daily: { schedule: { every: '1d' }, targets: { call: 'tabs.list' }, call: 'tabs.close' } };
		await expect(
			verifySiteBundle(JSON.stringify(triggerBundle), chromeSurfaceJson, async () => {
				throw new Error('should not verify');
			}),
		).rejects.toMatchObject({ code: 'offer-invalid-bundle' });
	});

	it('enforces full background bridge lifecycle: non-previewable, approval script sync, origin/frame/activation/cooldown/proto-key/Safe Mode/revocation', async () => {
		const offerUrl = 'https://notes.example/graft/focus-note.bundle.json';
		const { bundleText, integrity } = await makeVerifiedBridgeBundle({ namespace: 'focusNote', withIdle: true });
		const harness = await loadBridgeHarness({
			files: { [offerUrl]: bundleText },
			tabs: [
				{
					id: 10,
					url: 'https://notes.example/',
					title: 'Notes home',
					active: true,
					links: [{ kind: 'bundle', href: '/graft/focus-note.bundle.json', integrity, title: 'FocusNote bridge' }],
				},
				{ id: 11, url: 'https://notes.example/secret?token=xyz', title: 'Secret note', active: false },
				{ id: 12, url: 'https://other.example/private', title: 'Foreign tab', active: false },
			],
		});
		try {
			const { api, optionsSender, panelSender, contentSender, registeredScripts, tabMessages, grantedPermissions } = harness;

			// Reject global user install of page-bridge
			const userInstall = await api.handle({ type: 'install-bundle', bundle: bundleText }, optionsSender);
			expect(userInstall.ok).toBe(false);

			// Add site-offered page-bridge bundle via panel
			const added = (await api.handle(
				{ type: 'panel-offer-add', tabId: 10, kind: 'bundle', url: offerUrl, integrity },
				panelSender,
			)) as Reply<PanelOfferAddReply>;
			expect(added.ok).toBe(true);
			if (!added.ok) return;
			const id = added.value.id;

			// Listed metadata: page-bridge is non-previewable and exposes bridgeNamespace/bridgeMethods
			const listBefore = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
			expect(listBefore.ok).toBe(true);
			const item = listBefore.ok ? listBefore.value.find((entry) => entry.id === id) : undefined;
			expect(item?.slotId).toBe('page-bridge');
			expect(item?.bridgeNamespace).toBe('focusNote');
			expect(item?.preview).toBeUndefined();

			// Preview must be rejected for page-bridge
			const previewRes = await api.handle({ type: 'preview', id, on: true }, optionsSender);
			expect(previewRes.ok).toBe(false);

			// Before approval: no dynamic bridge scripts, connect fails with NotAllowedError
			expect([...registeredScripts.keys()].filter((k) => k.startsWith('graft-bridge-'))).toEqual([]);
			const preConnect = await api.handle({ type: 'bridge-connect', namespace: 'focusNote' }, contentSender('https://notes.example/'));
			expect(preConnect.ok).toBe(false);
			if (!preConnect.ok) {
				expect(preConnect.errorName).toBe('NotAllowedError');
			}

			// Approve! Registers MAIN + ISOLATED document_start scripts and injects into open tab
			const approved = await api.handle(
				{ type: 'approve', id, specHash: item!.specHash, buildHash: item!.buildHash },
				optionsSender,
			);
			expect(approved.ok).toBe(true);
			const bridgeScripts = [...registeredScripts.values()].filter((s) => s.id.startsWith('graft-bridge-'));
			expect(bridgeScripts).toHaveLength(2);
			expect(bridgeScripts.some((s) => s.world === 'MAIN' && s.js?.[0] === 'bridge-main.js' && s.runAt === 'document_start' && s.allFrames === false)).toBe(true);
			expect(bridgeScripts.some((s) => s.world === 'ISOLATED' && s.js?.[0] === 'content.js' && s.runAt === 'document_start' && s.allFrames === false)).toBe(true);

			// bridge-list returns clean metadata with zero grant/apiKey leaks
			const listed = (await api.handle({ type: 'bridge-list' }, contentSender('https://notes.example/'))) as Reply<BridgeNamespaceInfo[]>;
			expect(listed.ok).toBe(true);
			if (listed.ok) {
				expect(listed.value).toHaveLength(1);
				expect(listed.value[0]!.namespace).toBe('focusNote');
				expect(JSON.stringify(listed.value)).not.toContain('"grant":');
			}

			// Direct connect succeeds on approved origin, fails on sibling port / foreign origin / subframe (frameId !== 0)
			const connected = (await api.handle({ type: 'bridge-connect', namespace: 'focusNote' }, contentSender('https://notes.example/'))) as Reply<BridgeConnectReply>;
			expect(connected.ok).toBe(true);
			const badPort = await api.handle({ type: 'bridge-connect', namespace: 'focusNote' }, contentSender('https://notes.example:8443/'));
			expect(badPort.ok).toBe(false);
			const iframeCall = await api.handle(
				{ type: 'bridge-call', namespace: 'focusNote', method: 'presence', input: {}, userActivated: true },
				contentSender('https://notes.example/', 7),
			);
			expect(iframeCall.ok).toBe(false);
			if (!iframeCall.ok) {
				expect(iframeCall.errorName).toBe('NotAllowedError');
				expect(iframeCall.code).toBe('graft_not_allowed');
			}

			// Call presence: origin-scoped (2 notes.example tabs, excludes foreign tab) and zero URL leakage
			const presenceRes = await api.handle(
				{ type: 'bridge-call', namespace: 'focusNote', method: 'presence', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(presenceRes).toEqual({ ok: true, value: { tabBucket: '1-3', count: 2 } });

			// Cooldown refusal on immediate 2nd presence call + Activity Log entry
			const spamRes = await api.handle(
				{ type: 'bridge-call', namespace: 'focusNote', method: 'presence', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(spamRes.ok).toBe(false);
			if (!spamRes.ok) {
				expect(spamRes.code).toBe('graft_cooldown');
				expect(spamRes.errorName).toBe('QuotaExceededError');
			}

			// Unactivated classify refused with graft_user_activation_required
			const unact = await api.handle(
				{ type: 'bridge-call', namespace: 'focusNote', method: 'classify', input: { text: 'hello' }, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(unact.ok).toBe(false);
			if (!unact.ok) {
				expect(unact.code).toBe('graft_user_activation_required');
				expect(unact.errorName).toBe('NotAllowedError');
			}

			// Prototype-key input rejected before execution
			const protoRes = await api.handle(
				{ type: 'bridge-call', namespace: 'focusNote', method: 'presence', input: JSON.parse('{"__proto__":{"x":1}}'), userActivated: true },
				contentSender('https://notes.example/'),
			);
			expect(protoRes.ok).toBe(false);
			if (!protoRes.ok) {
				expect(protoRes.code).toBe('graft_invalid_input');
			}

			// Optional permission `idle.state`: refused when ungranted, succeeds when granted
			const idleDenied = await api.handle(
				{ type: 'bridge-call', namespace: 'focusNote', method: 'idleBucket', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(idleDenied.ok).toBe(false);
			if (!idleDenied.ok) {
				expect(idleDenied.code).toBe('host_permission_missing');
			}
			grantedPermissions.add('idle');
			const idleOk = await api.handle(
				{ type: 'bridge-call', namespace: 'focusNote', method: 'idleBucket', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(idleOk).toEqual({ ok: true, value: { state: 'active', bucket: 'active' } });

			// Activity log captured bridge refusals with bridge source
			const actLog = (await api.handle({ type: 'activity' }, optionsSender)) as Reply<ActivityReply>;
			expect(actLog.ok).toBe(true);
			if (actLog.ok) {
				expect(actLog.value.activity.some((e) => e.source.kind === 'bridge' && e.code === 'graft_cooldown')).toBe(true);
				expect(actLog.value.activity.some((e) => e.source.kind === 'bridge' && e.code === 'graft_user_activation_required')).toBe(true);
			}

			// Live Safe Mode: refuses calls & connect with NotAllowedError, bridge-list returns []
			await api.handle({ type: 'safe-mode', on: true }, optionsSender);
			const safeList = await api.handle({ type: 'bridge-list' }, contentSender('https://notes.example/'));
			expect(safeList).toEqual({ ok: true, value: [] });
			const safeCall = await api.handle(
				{ type: 'bridge-call', namespace: 'focusNote', method: 'idleBucket', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(safeCall.ok).toBe(false);
			if (!safeCall.ok) {
				expect(safeCall.errorName).toBe('NotAllowedError');
				expect(safeCall.code).toBe('graft_safe_mode');
			}
			await api.handle({ type: 'safe-mode', on: false }, optionsSender);

			// Live revocation unregisters bridge scripts, notifies tabs, and blocks subsequent calls
			await api.handle({ type: 'revoke', id }, optionsSender);
			expect([...registeredScripts.keys()].filter((k) => k.startsWith('graft-bridge-'))).toEqual([]);
			expect(tabMessages.some((m) => (m.message as { type?: string }).type === 'graft-bridge-revoked')).toBe(true);
			const afterRevoke = await api.handle(
				{ type: 'bridge-call', namespace: 'focusNote', method: 'idleBucket', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(afterRevoke.ok).toBe(false);
			if (!afterRevoke.ok) {
				expect(afterRevoke.errorName).toBe('NotAllowedError');
			}
		} finally {
			harness.restore();
		}
	});

	it('preserves cooldown on unactivated refusal, logs GuardError refusals in Activity Log, and rejects undefined inputs cleanly', async () => {
		const offerUrl = 'https://notes.example/graft/guard-check.bundle.json';
		const { bundleText, integrity } = await makeVerifiedBridgeBundle({
			namespace: 'guardCheck',
			withOmittedActivationCooldown: true,
		});
		const harness = await loadBridgeHarness({
			files: { [offerUrl]: bundleText },
			tabs: [
				{
					id: 10,
					url: 'https://notes.example/',
					title: 'Notes home',
					active: true,
					links: [{ kind: 'bundle', href: '/graft/guard-check.bundle.json', integrity, title: 'Guard check bridge' }],
				},
			],
		});
		try {
			const { api, optionsSender, panelSender, contentSender } = harness;
			const savedAi = await api.handle(
				{
					type: 'save-authoring-config',
					config: { provider: 'openai', model: 'mock-gpt', apiKey: 'sk-test-1234', baseUrl: 'http://127.0.0.1:4499' },
				},
				optionsSender,
			);
			expect(savedAi.ok).toBe(true);

			const added = (await api.handle(
				{ type: 'panel-offer-add', tabId: 10, kind: 'bundle', url: offerUrl, integrity },
				panelSender,
			)) as Reply<PanelOfferAddReply>;
			expect(added.ok).toBe(true);
			if (!added.ok) return;
			const id = added.value.id;

			const listed = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
			const item = listed.ok ? listed.value.find((e) => e.id === id) : undefined;
			const approved = await api.handle(
				{ type: 'approve', id, specHash: item!.specHash, buildHash: item!.buildHash },
				optionsSender,
			);
			expect(approved.ok).toBe(true);

			// 1. { text: undefined } returns clean DataError / graft_invalid_input (not an untyped schema crash)
			const undefInput = await api.handle(
				{ type: 'bridge-call', namespace: 'guardCheck', method: 'classifyNoExplicitActivation', input: { text: undefined }, userActivated: true },
				contentSender('https://notes.example/'),
			);
			expect(undefInput.ok).toBe(false);
			if (!undefInput.ok) {
				expect(undefInput.errorName).toBe('DataError');
				expect(undefInput.code).toBe('graft_invalid_input');
			}

			// 2. Unactivated call on method omitting guards.userActivation must NOT burn its 5000ms cooldown
			const unact = await api.handle(
				{ type: 'bridge-call', namespace: 'guardCheck', method: 'classifyNoExplicitActivation', input: { text: 'hello' }, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(unact.ok).toBe(false);
			if (!unact.ok) {
				expect(unact.errorName).toBe('NotAllowedError');
				expect(unact.code).toBe('graft_user_activation_required');
			}

			// Immediate follow-up with userActivated: true MUST succeed (0 cooldown burned)
			const act = await api.handle(
				{ type: 'bridge-call', namespace: 'guardCheck', method: 'classifyNoExplicitActivation', input: { text: 'hello' }, userActivated: true },
				contentSender('https://notes.example/'),
			);
			expect(act).toEqual({ ok: true, value: { label: 'action' } });

			// 3. Conditional when-gated ai.classify hitting invoke.ts GuardError must also be recorded in Activity Log
			const condUnact = await api.handle(
				{ type: 'bridge-call', namespace: 'guardCheck', method: 'classifyConditional', input: { text: 'hello', runAi: true }, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(condUnact.ok).toBe(false);
			if (!condUnact.ok) {
				expect(condUnact.errorName).toBe('NotAllowedError');
				expect(condUnact.code).toBe('graft_user_activation_required');
			}

			const actLog = (await api.handle({ type: 'activity' }, optionsSender)) as Reply<ActivityReply>;
			expect(actLog.ok).toBe(true);
			if (actLog.ok) {
				expect(
					actLog.value.activity.some(
						(e) => e.source.kind === 'bridge' && e.source.method === 'classifyNoExplicitActivation' && e.code === 'graft_user_activation_required',
					),
				).toBe(true);
				expect(
					actLog.value.activity.some(
						(e) => e.source.kind === 'bridge' && e.source.method === 'classifyConditional' && e.code === 'graft_user_activation_required',
					),
				).toBe(true);
			}
		} finally {
			harness.restore();
		}
	});

	it('rejects cyclic inputs and binary DAG bombs on bridge-call with 0 capability calls and 0 guard burn while allowing shared sibling refs', async () => {
		const offerUrl = 'https://notes.example/graft/cycle-check.bundle.json';
		const { bundleText, integrity } = await makeVerifiedBridgeBundle({
			namespace: 'cycleCheck',
			withOpenInputMethod: true,
		});
		const harness = await loadBridgeHarness({
			files: { [offerUrl]: bundleText },
			tabs: [
				{
					id: 10,
					url: 'https://notes.example/',
					title: 'Notes home',
					active: true,
					links: [{ kind: 'bundle', href: '/graft/cycle-check.bundle.json', integrity, title: 'Cycle check bridge' }],
				},
			],
		});
		try {
			const { api, optionsSender, panelSender, contentSender, tabsQuery } = harness;
			const added = (await api.handle(
				{ type: 'panel-offer-add', tabId: 10, kind: 'bundle', url: offerUrl, integrity },
				panelSender,
			)) as Reply<PanelOfferAddReply>;
			expect(added.ok).toBe(true);
			if (!added.ok) return;
			const id = added.value.id;

			const listed = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
			const item = listed.ok ? listed.value.find((e) => e.id === id) : undefined;
			const approved = await api.handle(
				{ type: 'approve', id, specHash: item!.specHash, buildHash: item!.buildHash },
				optionsSender,
			);
			expect(approved.ok).toBe(true);
			tabsQuery.mockClear();

			// 1. Single-branch cyclic object
			const singleCycle: Record<string, unknown> = { x: 1 };
			singleCycle.self = singleCycle;
			const singleRes = await api.handle(
				{ type: 'bridge-call', namespace: 'cycleCheck', method: 'echoOpen', input: singleCycle, userActivated: true },
				contentSender('https://notes.example/'),
			);
			expect(singleRes.ok).toBe(false);
			if (!singleRes.ok) {
				expect(singleRes.errorName).toBe('DataError');
				expect(singleRes.code).toBe('graft_invalid_input');
			}

			// 2. Two-branch cyclic object (would trigger 2^65 recursion without cycle guard)
			const twoBranch: Record<string, unknown> = {};
			twoBranch.a = twoBranch;
			twoBranch.b = twoBranch;
			const tStart = performance.now();
			const twoRes = await api.handle(
				{ type: 'bridge-call', namespace: 'cycleCheck', method: 'echoOpen', input: twoBranch, userActivated: true },
				contentSender('https://notes.example/'),
			);
			expect(twoRes.ok).toBe(false);
			if (!twoRes.ok) {
				expect(twoRes.errorName).toBe('DataError');
				expect(twoRes.code).toBe('graft_invalid_input');
			}

			// 3. Non-cyclic exponential binary DAG bomb (depth 25)
			let dagBomb: Record<string, unknown> = { leaf: 1 };
			for (let i = 0; i < 25; i++) {
				dagBomb = { a: dagBomb, b: dagBomb };
			}
			const dagRes = await api.handle(
				{ type: 'bridge-call', namespace: 'cycleCheck', method: 'echoOpen', input: dagBomb, userActivated: true },
				contentSender('https://notes.example/'),
			);
			expect(dagRes.ok).toBe(false);
			if (!dagRes.ok) {
				expect(dagRes.errorName).toBe('DataError');
				expect(dagRes.code).toBe('graft_invalid_input');
			}
			expect(performance.now() - tStart).toBeLessThan(200);

			// Zero capability calls occurred across all invalid inputs
			expect(tabsQuery).toHaveBeenCalledTimes(0);

			// 4. Valid small non-cyclic shared sibling reference succeeds immediately (proving 0 cooldown burn too)
			const shared = { k: 1 };
			const okRes = await api.handle(
				{ type: 'bridge-call', namespace: 'cycleCheck', method: 'echoOpen', input: { left: shared, right: shared }, userActivated: true },
				contentSender('https://notes.example/'),
			);
			expect(okRes).toEqual({ ok: true, value: { echoed: { left: { k: 1 }, right: { k: 1 } }, count: 1 } });
			expect(tabsQuery).toHaveBeenCalledTimes(1);

			// Follow-up immediately hits the 5000ms cooldown now that the valid call succeeded
			const cooldownRes = await api.handle(
				{ type: 'bridge-call', namespace: 'cycleCheck', method: 'echoOpen', input: { ok: true }, userActivated: true },
				contentSender('https://notes.example/'),
			);
			expect(cooldownRes.ok).toBe(false);
			if (!cooldownRes.ok) {
				expect(cooldownRes.errorName).toBe('QuotaExceededError');
				expect(cooldownRes.code).toBe('graft_cooldown');
			}
		} finally {
			harness.restore();
		}
	});

	it('rejects non-plain objects, quadratic edge-push bombs, BigInt, and non-finite numbers with 0 calls and 0 guard burn', async () => {
		// 1. Direct hasForbiddenProtoKey checks: Uint8Array(10M), boxed String(5M), and 500x4900 quadratic shared-leaf array -> fail closed in < 50ms
		const bigBytes = new Uint8Array(10_000_000);
		// eslint-disable-next-line no-new-wrappers
		const bigBoxedStr = new String('a'.repeat(5_000_000));
		const sharedLeaf = {};
		const quadArr = Array.from({ length: 500 }, () => new Array<object>(4_900).fill(sharedLeaf));
		const tKeyStart = performance.now();
		expect(hasForbiddenProtoKey(bigBytes)).toBe(true);
		expect(hasForbiddenProtoKey(bigBoxedStr)).toBe(true);
		expect(hasForbiddenProtoKey(new Date())).toBe(true);
		expect(hasForbiddenProtoKey(quadArr)).toBe(true);
		expect(performance.now() - tKeyStart).toBeLessThan(50);

		// 2. bridge-call rejects Uint8Array, Date, BigInt, NaN, Infinity with DataError / graft_invalid_input, 0 calls, 0 guard burn
		const offerUrl = 'https://notes.example/graft/json-strict.bundle.json';
		const { bundleText, integrity } = await makeVerifiedBridgeBundle({
			namespace: 'jsonStrict',
			withOpenInputMethod: true,
		});
		const harness = await loadBridgeHarness({
			files: { [offerUrl]: bundleText },
			tabs: [
				{
					id: 10,
					url: 'https://notes.example/',
					title: 'Notes home',
					active: true,
					links: [{ kind: 'bundle', href: '/graft/json-strict.bundle.json', integrity, title: 'JSON strict bridge' }],
				},
			],
		});
		try {
			const { api, optionsSender, panelSender, contentSender, tabsQuery } = harness;
			const added = (await api.handle(
				{ type: 'panel-offer-add', tabId: 10, kind: 'bundle', url: offerUrl, integrity },
				panelSender,
			)) as Reply<PanelOfferAddReply>;
			expect(added.ok).toBe(true);
			if (!added.ok) return;
			const id = added.value.id;

			const listed = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
			const item = listed.ok ? listed.value.find((e) => e.id === id) : undefined;
			const approved = await api.handle(
				{ type: 'approve', id, specHash: item!.specHash, buildHash: item!.buildHash },
				optionsSender,
			);
			expect(approved.ok).toBe(true);
			tabsQuery.mockClear();

			const invalidPayloads: unknown[] = [
				bigBytes,
				new Date(),
				{ x: 1n },
				{ n: Number.NaN },
				{ n: Number.POSITIVE_INFINITY },
				{ n: Number.NEGATIVE_INFINITY },
			];
			const tCallStart = performance.now();
			for (const payload of invalidPayloads) {
				const res = await api.handle(
					{ type: 'bridge-call', namespace: 'jsonStrict', method: 'echoOpen', input: payload, userActivated: true },
					contentSender('https://notes.example/'),
				);
				expect(res.ok).toBe(false);
				if (!res.ok) {
					expect(res.errorName).toBe('DataError');
					expect(res.code).toBe('graft_invalid_input');
				}
			}
			expect(performance.now() - tCallStart).toBeLessThan(200);
			expect(tabsQuery).toHaveBeenCalledTimes(0);

			// Valid shared sibling reference still succeeds immediately (proving 0 guard burn)
			const shared = { k: 7 };
			const okRes = await api.handle(
				{ type: 'bridge-call', namespace: 'jsonStrict', method: 'echoOpen', input: { left: shared, right: shared }, userActivated: true },
				contentSender('https://notes.example/'),
			);
			expect(okRes).toEqual({ ok: true, value: { echoed: { left: { k: 7 }, right: { k: 7 } }, count: 1 } });
			expect(tabsQuery).toHaveBeenCalledTimes(1);
		} finally {
			harness.restore();
		}
	});

	it('requires site host permission in resolveApprovedBridges and injects bridges on later permissions.onAdded', async () => {
		const offerUrl = 'https://notes.example/graft/perm-bridge.bundle.json';
		const { bundleText, integrity } = await makeVerifiedBridgeBundle({ namespace: 'permBridge' });
		const harness = await loadBridgeHarness({
			files: { [offerUrl]: bundleText },
			hostPermissions: [],
			tabs: [
				{
					id: 10,
					url: 'https://notes.example/',
					title: 'Notes home',
					active: true,
					links: [{ kind: 'bundle', href: '/graft/perm-bridge.bundle.json', integrity, title: 'Perm bridge' }],
				},
			],
		});
		try {
			const {
				api,
				optionsSender,
				panelSender,
				contentSender,
				grantedOrigins,
				registeredScripts,
				executeScriptCalls,
				tabMessages,
				permissionsAddedListeners,
				permissionsRemovedListeners,
				tabsQuery,
			} = harness;

			const added = (await api.handle(
				{ type: 'panel-offer-add', tabId: 10, kind: 'bundle', url: offerUrl, integrity },
				panelSender,
			)) as Reply<PanelOfferAddReply>;
			expect(added.ok).toBe(true);
			if (!added.ok) return;
			const id = added.value.id;

			const listed = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
			const item = listed.ok ? listed.value.find((e) => e.id === id) : undefined;
			expect(item?.needsHostPermission).toBe(true);
			expect((await api.handle({ type: 'approve', id, specHash: item!.specHash, buildHash: item!.buildHash }, optionsSender)).ok).toBe(true);

			// Without host permission: 0 script injections, bridge-list returns [], bridge-connect and bridge-call refuse with NotAllowedError
			expect(executeScriptCalls.filter((c) => c.files?.includes('bridge-main.js'))).toHaveLength(0);
			const noPermList = await api.handle({ type: 'bridge-list' }, contentSender('https://notes.example/'));
			expect(noPermList).toEqual({ ok: true, value: [] });
			const noPermConnect = await api.handle({ type: 'bridge-connect', namespace: 'permBridge' }, contentSender('https://notes.example/'));
			expect(noPermConnect).toMatchObject({ ok: false, errorName: 'NotAllowedError', code: 'graft_not_allowed' });
			tabsQuery.mockClear();
			const noPermCall = await api.handle(
				{ type: 'bridge-call', namespace: 'permBridge', method: 'presence', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(noPermCall).toMatchObject({ ok: false, errorName: 'NotAllowedError', code: 'graft_not_allowed' });
			expect(tabsQuery).toHaveBeenCalledTimes(0);

			// Later site-permission grant fires permissions.onAdded -> registers BOTH dynamic scripts AND injects into open tab immediately!
			executeScriptCalls.length = 0;
			grantedOrigins.add('https://notes.example/*');
			for (const listener of permissionsAddedListeners) {
				listener({ origins: ['https://notes.example/*'] });
			}
			await vi.waitFor(() => {
				expect(registeredScripts.size).toBeGreaterThanOrEqual(2);
				expect(executeScriptCalls.some((c) => c.tabId === 10 && c.files?.includes('content.js') && c.world === 'ISOLATED')).toBe(true);
				expect(executeScriptCalls.some((c) => c.tabId === 10 && c.files?.includes('bridge-main.js') && c.world === 'MAIN')).toBe(true);
			});

			// Now bridge-list, bridge-connect, and bridge-call succeed
			const permList = (await api.handle({ type: 'bridge-list' }, contentSender('https://notes.example/'))) as Reply<BridgeNamespaceInfo[]>;
			expect(permList.ok && permList.value.map((v) => v.namespace)).toEqual(['permBridge']);
			const okCall = await api.handle(
				{ type: 'bridge-call', namespace: 'permBridge', method: 'presence', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(okCall).toEqual({ ok: true, value: { tabBucket: '1-3', count: 1 } });

			// Revoking host permission immediately stops held-port bridge-call and notifies tabs via permissions.onRemoved
			grantedOrigins.delete('https://notes.example/*');
			tabMessages.length = 0;
			for (const listener of permissionsRemovedListeners) {
				listener({ origins: ['https://notes.example/*'] });
			}
			await vi.waitFor(() => {
				expect(tabMessages.some((m) => m.tabId === 10 && (m.message as { type?: string }).type === 'graft-bridge-revoked')).toBe(true);
			});
			const postRemoveList = await api.handle({ type: 'bridge-list' }, contentSender('https://notes.example/'));
			expect(postRemoveList).toEqual({ ok: true, value: [] });
			tabsQuery.mockClear();
			const postRemoveCall = await api.handle(
				{ type: 'bridge-call', namespace: 'permBridge', method: 'presence', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(postRemoveCall).toMatchObject({ ok: false, errorName: 'NotAllowedError', code: 'graft_not_allowed' });
			expect(tabsQuery).toHaveBeenCalledTimes(0);
		} finally {
			harness.restore();
		}
	});

	it('rechecks live authorization before each capability step and before returning results when revoked or Safe Mode enabled mid-invocation', async () => {
		const offerUrl = 'https://notes.example/graft/mid-revoke.bundle.json';
		const { bundleText, integrity } = await makeVerifiedBridgeBundle({
			namespace: 'midRevoke',
			withMultiStep: true,
		});
		const harness = await loadBridgeHarness({
			files: { [offerUrl]: bundleText },
			optionalPermissions: ['idle'],
			tabs: [
				{
					id: 10,
					url: 'https://notes.example/',
					title: 'Notes home',
					active: true,
					links: [{ kind: 'bundle', href: '/graft/mid-revoke.bundle.json', integrity, title: 'Mid-revoke bridge' }],
				},
			],
		});
		try {
			const { api, optionsSender, panelSender, contentSender, tabsQuery, idleQueryState, tabs } = harness;
			const added = (await api.handle(
				{ type: 'panel-offer-add', tabId: 10, kind: 'bundle', url: offerUrl, integrity },
				panelSender,
			)) as Reply<PanelOfferAddReply>;
			expect(added.ok).toBe(true);
			if (!added.ok) return;
			const id = added.value.id;

			const listed = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
			const item = listed.ok ? listed.value.find((e) => e.id === id) : undefined;
			expect((await api.handle({ type: 'approve', id, specHash: item!.specHash, buildHash: item!.buildHash }, optionsSender)).ok).toBe(true);

			// Case 1: Pause step 1 (tabs.list), complete REVOKE, release step 1 -> step 2 (idle.state) MUST NOT run & result MUST be refused
			let releaseStep1!: () => void;
			let enteredStep1!: () => void;
			const step1Entered = new Promise<void>((r) => {
				enteredStep1 = r;
			});
			tabsQuery.mockImplementationOnce(() => {
				enteredStep1();
				return new Promise((resolve) => {
					releaseStep1 = () => resolve(tabs);
				});
			});
			idleQueryState.mockClear();

			const inFlightRevoke = api.handle(
				{ type: 'bridge-call', namespace: 'midRevoke', method: 'tabsThenIdle', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			await step1Entered;
			expect((await api.handle({ type: 'revoke', id }, optionsSender)).ok).toBe(true);
			releaseStep1();
			const revokeRes = await inFlightRevoke;
			expect(revokeRes).toMatchObject({ ok: false, errorName: 'NotAllowedError', code: 'graft_not_allowed' });
			expect(idleQueryState).toHaveBeenCalledTimes(0);

			// Re-approve for Case 2: Pause step 1 (tabs.list), turn on SAFE MODE, release step 1 -> step 2 MUST NOT run & result MUST be refused
			expect((await api.handle({ type: 'approve', id, specHash: item!.specHash, buildHash: item!.buildHash }, optionsSender)).ok).toBe(true);
			let releaseStep1Safe!: () => void;
			let enteredStep1Safe!: () => void;
			const step1SafeEntered = new Promise<void>((r) => {
				enteredStep1Safe = r;
			});
			tabsQuery.mockImplementationOnce(() => {
				enteredStep1Safe();
				return new Promise((resolve) => {
					releaseStep1Safe = () => resolve(tabs);
				});
			});
			idleQueryState.mockClear();

			const inFlightSafe = api.handle(
				{ type: 'bridge-call', namespace: 'midRevoke', method: 'tabsThenIdle', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			await step1SafeEntered;
			expect((await api.handle({ type: 'safe-mode', on: true }, optionsSender)).ok).toBe(true);
			releaseStep1Safe();
			const safeRes = await inFlightSafe;
			expect(safeRes).toMatchObject({ ok: false, errorName: 'NotAllowedError', code: 'graft_safe_mode' });
			expect(idleQueryState).toHaveBeenCalledTimes(0);

			// Turn Safe Mode off for Case 3: Single-step method (`presence`) revoked while in flight -> protected result NOT returned!
			expect((await api.handle({ type: 'safe-mode', on: false }, optionsSender)).ok).toBe(true);
			let releaseSingle!: () => void;
			let enteredSingle!: () => void;
			const singleEntered = new Promise<void>((r) => {
				enteredSingle = r;
			});
			tabsQuery.mockImplementationOnce(() => {
				enteredSingle();
				return new Promise((resolve) => {
					releaseSingle = () => resolve(tabs);
				});
			});
			const inFlightSingle = api.handle(
				{ type: 'bridge-call', namespace: 'midRevoke', method: 'presence', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			await singleEntered;
			expect((await api.handle({ type: 'revoke', id }, optionsSender)).ok).toBe(true);
			releaseSingle();
			const singleRes = await inFlightSingle;
			expect(singleRes).toMatchObject({ ok: false, errorName: 'NotAllowedError', code: 'graft_not_allowed' });
		} finally {
			harness.restore();
		}
	});

	it('clears :method:<name> guard history on customization removal in both normal and incognito modes without touching sibling IDs', async () => {
		const urlA = 'https://notes.example/graft/cleanup-a.bundle.json';
		const urlB = 'https://notes.example/graft/cleanup-b.bundle.json';
		const bundleA = await makeVerifiedBridgeBundle({ namespace: 'cleanA' });
		const bundleB = await makeVerifiedBridgeBundle({ namespace: 'cleanB' });
		const harness = await loadBridgeHarness({
			files: { [urlA]: bundleA.bundleText, [urlB]: bundleB.bundleText },
			tabs: [
				{
					id: 10,
					url: 'https://notes.example/',
					title: 'Normal Notes',
					active: true,
					incognito: false,
					links: [
						{ kind: 'bundle', href: '/graft/cleanup-a.bundle.json', integrity: bundleA.integrity, title: 'Clean A' },
						{ kind: 'bundle', href: '/graft/cleanup-b.bundle.json', integrity: bundleB.integrity, title: 'Clean B' },
					],
				},
				{
					id: 20,
					url: 'https://notes.example/',
					title: 'Incognito Notes',
					active: true,
					incognito: true,
					links: [{ kind: 'bundle', href: '/graft/cleanup-a.bundle.json', integrity: bundleA.integrity, title: 'Clean A' }],
				},
			],
		});
		try {
			const { api, optionsSender, panelSender, contentSender } = harness;
			const installAndApprove = async (tabId: number, url: string, integrity: string, incognito: boolean) => {
				const add = (await api.handle({ type: 'panel-offer-add', tabId, kind: 'bundle', url, integrity }, panelSender)) as Reply<PanelOfferAddReply>;
				expect(add.ok).toBe(true);
				if (!add.ok) throw new Error(add.error);
				const list = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
				const item = list.ok ? list.value.find((e) => e.id === add.value.id && Boolean(e.incognito) === incognito) : undefined;
				expect(item).toBeDefined();
				expect(
					(await api.handle({ type: 'approve', id: add.value.id, specHash: item!.specHash, buildHash: item!.buildHash, incognito }, optionsSender))
						.ok,
				).toBe(true);
				return add.value.id;
			};

			// Normal mode: install A and B, burn cooldown on both, remove A -> B stays on cooldown, reinstalled A runs cleanly on first call!
			const idA = await installAndApprove(10, urlA, bundleA.integrity, false);
			const idB = await installAndApprove(10, urlB, bundleB.integrity, false);
			expect(
				(await api.handle({ type: 'bridge-call', namespace: 'cleanA', method: 'presence', input: {}, userActivated: false }, contentSender('https://notes.example/')))
					.ok,
			).toBe(true);
			expect(
				(await api.handle({ type: 'bridge-call', namespace: 'cleanB', method: 'presence', input: {}, userActivated: false }, contentSender('https://notes.example/')))
					.ok,
			).toBe(true);

			expect((await api.handle({ type: 'remove', id: idA, incognito: false }, optionsSender)).ok).toBe(true);

			// Sibling B's cooldown must remain intact
			const siblingRes = await api.handle(
				{ type: 'bridge-call', namespace: 'cleanB', method: 'presence', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(siblingRes).toMatchObject({ ok: false, code: 'graft_cooldown' });

			// Reinstall A -> first call succeeds without stale graft_cooldown!
			await installAndApprove(10, urlA, bundleA.integrity, false);
			const reinstalledNormal = await api.handle(
				{ type: 'bridge-call', namespace: 'cleanA', method: 'presence', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			expect(reinstalledNormal).toEqual({ ok: true, value: { tabBucket: '1-3', count: 1 } });

			// Incognito removal branch: install A in incognito, burn cooldown, remove, reinstall -> first call succeeds!
			const incIdA = await installAndApprove(20, urlA, bundleA.integrity, true);
			expect(
				(
					await api.handle(
						{ type: 'bridge-call', namespace: 'cleanA', method: 'presence', input: {}, userActivated: false },
						contentSender('https://notes.example/', 0, 20, true),
					)
				).ok,
			).toBe(true);
			expect((await api.handle({ type: 'remove', id: incIdA, incognito: true }, optionsSender)).ok).toBe(true);
			await installAndApprove(20, urlA, bundleA.integrity, true);
			const reinstalledIncognito = await api.handle(
				{ type: 'bridge-call', namespace: 'cleanA', method: 'presence', input: {}, userActivated: false },
				contentSender('https://notes.example/', 0, 20, true),
			);
			expect(reinstalledIncognito).toEqual({ ok: true, value: { tabBucket: '1-3', count: 1 } });
		} finally {
			harness.restore();
		}
	});

	it('includes staged slot, namespace, methods, and needsHostPermission when a side-panel customization stages a page-bridge update', async () => {
		const sidePanelUrl = 'https://notes.example/graft/v1-panel.bundle.json';
		const bridgeUrl = 'https://notes.example/graft/v2-bridge.bundle.json';
		const v1Text = JSON.stringify(openPagesBundle);
		const v1Integrity = await computeIntegrity(encode(v1Text), 'sha384');
		const v2Bridge = await makeVerifiedBridgeBundle({ id: openPagesBundle.spec.manifest.id, namespace: 'upgradedBridge' });

		const harness = await loadBridgeHarness({
			files: { [sidePanelUrl]: v1Text, [bridgeUrl]: v2Bridge.bundleText },
			hostPermissions: [],
			tabs: [
				{
					id: 10,
					url: 'https://notes.example/',
					title: 'Notes home',
					active: true,
					links: [
						{ kind: 'bundle', href: '/graft/v1-panel.bundle.json', integrity: v1Integrity, title: 'Stale tabs v1' },
						{ kind: 'bundle', href: '/graft/v2-bridge.bundle.json', integrity: v2Bridge.integrity, title: 'Bridge v2' },
					],
				},
			],
		});
		try {
			const { api, optionsSender, panelSender } = harness;
			const addedV1 = (await api.handle(
				{ type: 'panel-offer-add', tabId: 10, kind: 'bundle', url: sidePanelUrl, integrity: v1Integrity },
				panelSender,
			)) as Reply<PanelOfferAddReply>;
			expect(addedV1.ok).toBe(true);
			if (!addedV1.ok) return;
			const id = addedV1.value.id;

			const list1 = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
			const v1Item = list1.ok ? list1.value.find((e) => e.id === id) : undefined;
			expect(v1Item?.slotId).toBe('side-panel');
			expect((await api.handle({ type: 'approve', id, specHash: v1Item!.specHash, buildHash: v1Item!.buildHash }, optionsSender)).ok).toBe(true);

			// Stage v2 page-bridge replacement under the same customization ID
			const stagedAdd = (await api.handle(
				{ type: 'panel-offer-add', tabId: 10, kind: 'bundle', url: bridgeUrl, integrity: v2Bridge.integrity },
				panelSender,
			)) as Reply<PanelOfferAddReply>;
			expect(stagedAdd).toMatchObject({ ok: true, value: { id, status: 'staged' } });

			const list2 = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
			const itemWithStaged = list2.ok ? list2.value.find((e) => e.id === id) : undefined;
			expect(itemWithStaged?.slotId).toBe('side-panel');
			expect(itemWithStaged?.needsHostPermission).toBeUndefined();
			expect(itemWithStaged?.staged?.slotId).toBe('page-bridge');
			expect(itemWithStaged?.staged?.bridgeNamespace).toBe('upgradedBridge');
			expect(itemWithStaged?.staged?.bridgeMethods?.map((m) => m.name)).toEqual(['presence', 'classify']);
			expect(itemWithStaged?.staged?.needsHostPermission).toBe(true);
		} finally {
			harness.restore();
		}
	});

	it('content.ts rejects stale in-flight bridge-connect after revocation and rejects non-JSON / expanded-DAG inputs before sendMessage', async () => {
		vi.resetModules();
		const windowListeners = new Map<string, Array<(e: unknown) => void>>();
		let runtimeOnMessageListener: ((msg: unknown) => void) | undefined;
		let resolveConnectReply!: (reply: Reply<BridgeConnectReply>) => void;
		const sentMessages: unknown[] = [];

		const mockWindow = {
			location: { origin: 'https://notes.example', href: 'https://notes.example/' },
			addEventListener: (type: string, fn: (e: unknown) => void) => {
				const list = windowListeners.get(type) ?? [];
				list.push(fn);
				windowListeners.set(type, list);
			},
			postMessage: vi.fn(),
		} as unknown as Window & typeof globalThis;
		(mockWindow as unknown as { top: unknown }).top = mockWindow;

		vi.stubGlobal('window', mockWindow);
		vi.stubGlobal('location', mockWindow.location);
		vi.stubGlobal('document', { documentElement: null, addEventListener: vi.fn() });
		vi.stubGlobal('MutationObserver', class {
			observe() {}
		});
		vi.stubGlobal('navigator', { userActivation: { isActive: false } });
		vi.stubGlobal('browser', {
			runtime: {
				sendMessage: vi.fn((msg: { type?: string }) => {
					sentMessages.push(msg);
					if (msg.type === 'bridge-connect') {
						return new Promise<Reply<BridgeConnectReply>>((resolve) => {
							resolveConnectReply = resolve;
						});
					}
					return Promise.resolve({ ok: true, value: { echoed: true } });
				}),
				onMessage: {
					addListener: (fn: (msg: unknown) => void) => {
						runtimeOnMessageListener = fn;
					},
				},
			},
		});

		try {
			delete (globalThis as { __graftContentActive?: unknown }).__graftContentActive;
			await import('../src/extension/content.ts');
			const onWindowMessage = windowListeners.get('message')![0]!;

			const makeMockPort = () => {
				const posted: unknown[] = [];
				let closed = false;
				const port = {
					onmessage: null as ((ev: { data: unknown }) => void) | null,
					start: vi.fn(),
					postMessage: vi.fn((m: unknown) => {
						posted.push(m);
					}),
					close: vi.fn(() => {
						closed = true;
					}),
				};
				return { port, posted, isClosed: () => closed };
			};

			// 1. In-flight connect races with graft-bridge-revoked -> MUST reject with NotAllowedError & close port without registering
			const racePort = makeMockPort();
			onWindowMessage({
				origin: 'https://notes.example',
				source: mockWindow,
				data: { __graftBridge: 'connect', namespace: 'focusNote' },
				ports: [racePort.port],
			});
			runtimeOnMessageListener?.({ type: 'graft-bridge-revoked', namespace: 'focusNote' });
			resolveConnectReply({ ok: true, value: { namespace: 'focusNote', methods: ['presence'] } });
			await Promise.resolve();
			await Promise.resolve();
			expect(racePort.posted).toEqual([
				{
					__graftBridge: 'error',
					name: 'NotAllowedError',
					code: 'graft_not_allowed',
					message: 'This bridge is no longer approved.',
				},
			]);
			expect(racePort.isClosed()).toBe(true);

			// 2. Clean connect -> non-JSON inputs and 14-level shared DAG bomb rejected BEFORE browser.runtime.sendMessage!
			const livePort = makeMockPort();
			onWindowMessage({
				origin: 'https://notes.example',
				source: mockWindow,
				data: { __graftBridge: 'connect', namespace: 'focusNote' },
				ports: [livePort.port],
			});
			resolveConnectReply({ ok: true, value: { namespace: 'focusNote', methods: ['echoOpen'] } });
			await Promise.resolve();
			await Promise.resolve();
			expect(livePort.posted[0]).toEqual({ __graftBridge: 'connected', namespace: 'focusNote', methods: ['echoOpen'] });

			sentMessages.length = 0;
			livePort.posted.length = 0;

			// 14-level shared-reference binary DAG (2^14 = 16,384 expanded nodes > 10,000 budget)
			let dagNode: Record<string, unknown> = { leaf: 1 };
			for (let i = 0; i < 14; i++) {
				dagNode = { a: dagNode, b: dagNode };
			}
			expect(containsUndefinedOrCycle(dagNode)).toBe(true);

			const badRelayInputs: unknown[] = [
				{ value: [undefined] },
				{ a: Number.NaN },
				{ a: Number.POSITIVE_INFINITY },
				{ a: Number.NEGATIVE_INFINITY },
				{ d: new Date() },
				dagNode,
			];
			for (const [idx, badInput] of badRelayInputs.entries()) {
				livePort.port.onmessage?.({
					data: { __graftBridge: 'call', id: idx + 1, method: 'echoOpen', input: badInput },
				});
			}
			expect(sentMessages).toHaveLength(0);
			expect(livePort.posted).toHaveLength(badRelayInputs.length);
			for (const msg of livePort.posted) {
				expect(msg).toMatchObject({ __graftBridge: 'error', name: 'DataError', code: 'graft_invalid_input' });
			}

			// Small shared sibling references and omitted input (normalized to {}) pass through to sendMessage
			const shared = { k: 1 };
			livePort.port.onmessage?.({
				data: { __graftBridge: 'call', id: 100, method: 'echoOpen', input: { left: shared, right: shared } },
			});
			livePort.port.onmessage?.({
				data: { __graftBridge: 'call', id: 101, method: 'echoOpen', input: undefined },
			});
			expect(sentMessages).toHaveLength(2);
			expect(sentMessages[1]).toMatchObject({ type: 'bridge-call', method: 'echoOpen', input: {} });
		} finally {
			delete (globalThis as { __graftContentActive?: unknown }).__graftContentActive;
			vi.unstubAllGlobals();
		}
	});

	it('fromBundle guards missing mount and continues to later valid builds, and schema complexity traverses unevaluatedProperties/unevaluatedItems', async () => {
		// 1. Prepending a matching-surface build missing `mount` before valid stale-tabs must not throw TypeError and must install the valid build
		const badFirst = structuredClone(staleTabsBundle);
		const brokenEntry = structuredClone(badFirst.builds[0]!);
		delete (brokenEntry.build as unknown as Record<string, unknown>).mount;
		badFirst.builds = [brokenEntry, badFirst.builds[0]!];
		const res = await fromBundle(badFirst, chromeSurfaceJson, 'user');
		expect(res.problems).toEqual([]);
		expect(res.installed?.id).toBe(staleTabsBundle.spec.manifest.id);

		// When only the missing-mount build exists, fromBundle returns validation problems instead of throwing
		const onlyBroken = structuredClone(staleTabsBundle);
		onlyBroken.builds = [brokenEntry];
		const brokenRes = await fromBundle(onlyBroken, chromeSurfaceJson, 'user');
		expect(brokenRes.installed).toBeUndefined();
		expect(brokenRes.problems.length).toBeGreaterThan(0);

		// 2. checkSchemaComplexity and checkSiteBuildBounds reject $ref and complexity bombs under unevaluatedProperties / unevaluatedItems
		expect(checkSchemaComplexity({ type: 'object', unevaluatedProperties: { $ref: '#' } }, 'Input')).toContain('$ref');
		expect(checkSchemaComplexity({ type: 'array', unevaluatedItems: { $ref: '#' } }, 'Output')).toContain('$ref');
		const deepUneval: Record<string, unknown> = { type: 'object', unevaluatedProperties: { type: 'object' } };
		let cur = deepUneval.unevaluatedProperties as Record<string, unknown>;
		for (let i = 0; i < 15; i++) {
			cur.unevaluatedProperties = { type: 'object' };
			cur = cur.unevaluatedProperties as Record<string, unknown>;
		}
		expect(checkSchemaComplexity(deepUneval, 'Input')).toContain('depth');

		const { bundle } = await makeVerifiedBridgeBundle({ namespace: 'unevalCheck' });
		const badBuild = structuredClone(bundle.builds[0]!.build);
		((badBuild.ui as unknown as { methods: Record<string, { input: unknown }> }).methods.presence!.input) = {
			type: 'object',
			unevaluatedProperties: { $ref: '#' },
		};
		expect(() => checkSiteBuildBounds(badBuild)).toThrow(/\$ref/);
	});

	it('does not dispatch basePerform when the capability ceiling aborts during live authorization', async () => {
		const offerUrl = 'https://notes.example/graft/abort-auth.bundle.json';
		const { bundleText, integrity } = await makeVerifiedBridgeBundle({
			namespace: 'abortAuth',
			withOmittedActivationCooldown: true,
		});
		const harness = await loadBridgeHarness({
			files: { [offerUrl]: bundleText },
			tabs: [
				{
					id: 10,
					url: 'https://notes.example/',
					title: 'Notes home',
					active: true,
					links: [{ kind: 'bundle', href: '/graft/abort-auth.bundle.json', integrity, title: 'Abort auth bridge' }],
				},
			],
		});
		let releaseAuth: (() => void) | undefined;
		try {
			const { api, optionsSender, panelSender, contentSender } = harness;
			expect(
				(
					await api.handle(
						{
							type: 'save-authoring-config',
							config: { provider: 'openai', model: 'mock-gpt', apiKey: 'sk-test-abort', baseUrl: 'http://127.0.0.1:4499' },
						},
						optionsSender,
					)
				).ok,
			).toBe(true);

			const added = (await api.handle(
				{ type: 'panel-offer-add', tabId: 10, kind: 'bundle', url: offerUrl, integrity },
				panelSender,
			)) as Reply<PanelOfferAddReply>;
			expect(added.ok).toBe(true);
			if (!added.ok) return;
			const id = added.value.id;
			const listed = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
			const item = listed.ok ? listed.value.find((e) => e.id === id) : undefined;
			expect((await api.handle({ type: 'approve', id, specHash: item!.specHash, buildHash: item!.buildHash }, optionsSender)).ok).toBe(true);

			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockClear();

			// Pause the livePerform authorization check right after the capability guard admission persists
			// (immediately before enforceCeilings runs).
			const browserMock = (globalThis as unknown as {
				browser: {
					storage: { local: { set: (items: Record<string, unknown>) => Promise<void> } };
					permissions: { contains: ReturnType<typeof vi.fn<(query: { origins?: string[]; permissions?: string[] }) => Promise<boolean>>> };
				};
			}).browser;
			const origSet = browserMock.storage.local.set.bind(browserMock.storage.local);
			let guardPersists = 0;
			let armed = false;
			browserMock.storage.local.set = async (items: Record<string, unknown>) => {
				if (Object.hasOwn(items, 'guardState')) {
					guardPersists += 1;
					// 1st guardState write is method-level cooldown; 2nd is ai.classify onGuardAdmitted.
					if (guardPersists === 2) {
						armed = true;
					}
				}
				return origSet(items);
			};
			let paused = false;
			let enteredLiveAuth!: () => void;
			const liveAuthEntered = new Promise<void>((resolve) => {
				enteredLiveAuth = resolve;
			});
			const origContains = browserMock.permissions.contains.getMockImplementation()!;
			browserMock.permissions.contains.mockImplementation(async (query: { origins?: string[]; permissions?: string[] }) => {
				if (armed && !paused && query.origins?.includes('https://notes.example/*')) {
					paused = true;
					enteredLiveAuth();
					await new Promise<void>((resolve) => {
						releaseAuth = resolve;
					});
				}
				return origContains(query);
			});

			vi.useFakeTimers();
			const callPromise = api.handle(
				{
					type: 'bridge-call',
					namespace: 'abortAuth',
					method: 'classifyNoExplicitActivation',
					input: { text: 'hello' },
					userActivated: true,
				},
				contentSender('https://notes.example/'),
			);
			await liveAuthEntered;
			// Advance past ai.classify's 30s ceiling so enforceCeilings aborts the signal while auth is waiting.
			await vi.advanceTimersByTimeAsync(31_000);
			// Release the delayed authorization check (unblocking withStateLock) and verify the call
			// timed out without dispatching basePerform (fetch to the AI endpoint).
			releaseAuth?.();
			releaseAuth = undefined;
			const res = await callPromise;
			expect(res).toMatchObject({ ok: false, code: 'graft_timeout' });
			await vi.runAllTimersAsync();
			const aiCalls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('http://127.0.0.1:4499/'));
			expect(aiCalls).toHaveLength(0);
		} finally {
			releaseAuth?.();
			vi.useRealTimers();
			harness.restore();
		}
	});

	it('records live assertStillAuthorized refusals in Activity exactly once without leaking step input', async () => {
		const offerUrl = 'https://notes.example/graft/auth-activity.bundle.json';
		const { bundleText, integrity } = await makeVerifiedBridgeBundle({
			namespace: 'authActivity',
			withMultiStep: true,
		});
		const harness = await loadBridgeHarness({
			files: { [offerUrl]: bundleText },
			optionalPermissions: ['idle'],
			tabs: [
				{
					id: 10,
					url: 'https://notes.example/',
					title: 'Notes home',
					active: true,
					links: [{ kind: 'bundle', href: '/graft/auth-activity.bundle.json', integrity, title: 'Auth activity bridge' }],
				},
			],
		});
		try {
			const { api, optionsSender, panelSender, contentSender, tabsQuery, idleQueryState, tabs } = harness;
			const added = (await api.handle(
				{ type: 'panel-offer-add', tabId: 10, kind: 'bundle', url: offerUrl, integrity },
				panelSender,
			)) as Reply<PanelOfferAddReply>;
			expect(added.ok).toBe(true);
			if (!added.ok) return;
			const id = added.value.id;
			const listed = (await api.handle({ type: 'list' }, optionsSender)) as Reply<Listed[]>;
			const item = listed.ok ? listed.value.find((e) => e.id === id) : undefined;
			expect((await api.handle({ type: 'approve', id, specHash: item!.specHash, buildHash: item!.buildHash }, optionsSender)).ok).toBe(true);

			// 1. Mid-invocation revocation between step 1 (tabs.list) and step 2 (idle.state)
			let releaseStep1!: () => void;
			let enteredStep1!: () => void;
			const step1Entered = new Promise<void>((resolve) => {
				enteredStep1 = resolve;
			});
			tabsQuery.mockImplementationOnce(() => {
				enteredStep1();
				return new Promise((resolve) => {
					releaseStep1 = () => resolve(tabs);
				});
			});
			idleQueryState.mockClear();

			const multiPromise = api.handle(
				{ type: 'bridge-call', namespace: 'authActivity', method: 'tabsThenIdle', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			await step1Entered;
			expect((await api.handle({ type: 'revoke', id }, optionsSender)).ok).toBe(true);
			releaseStep1();
			expect(await multiPromise).toMatchObject({ ok: false, errorName: 'NotAllowedError', code: 'graft_not_allowed' });
			expect(idleQueryState).toHaveBeenCalledTimes(0);

			// 2. Post-call revocation right before returning a single-step read (presence)
			expect((await api.handle({ type: 'approve', id, specHash: item!.specHash, buildHash: item!.buildHash }, optionsSender)).ok).toBe(true);
			let releaseSingle!: () => void;
			let enteredSingle!: () => void;
			const singleEntered = new Promise<void>((resolve) => {
				enteredSingle = resolve;
			});
			tabsQuery.mockImplementationOnce(() => {
				enteredSingle();
				return new Promise((resolve) => {
					releaseSingle = () => resolve(tabs);
				});
			});
			const singlePromise = api.handle(
				{ type: 'bridge-call', namespace: 'authActivity', method: 'presence', input: {}, userActivated: false },
				contentSender('https://notes.example/'),
			);
			await singleEntered;
			expect((await api.handle({ type: 'revoke', id }, optionsSender)).ok).toBe(true);
			releaseSingle();
			expect(await singlePromise).toMatchObject({ ok: false, errorName: 'NotAllowedError', code: 'graft_not_allowed' });

			const actLog = (await api.handle({ type: 'activity' }, optionsSender)) as Reply<ActivityReply>;
			expect(actLog.ok).toBe(true);
			if (actLog.ok) {
				const multiRefusals = actLog.value.activity.filter(
					(e) => e.source.kind === 'bridge' && e.source.namespace === 'authActivity' && e.source.method === 'tabsThenIdle',
				);
				expect(multiRefusals).toHaveLength(1);
				expect(multiRefusals[0]).toMatchObject({
					capability: 'idle.state',
					outcome: 'refused',
					code: 'graft_not_allowed',
				});
				expect(Object.hasOwn(multiRefusals[0]!, 'input')).toBe(false);

				const singleRefusals = actLog.value.activity.filter(
					(e) => e.source.kind === 'bridge' && e.source.namespace === 'authActivity' && e.source.method === 'presence',
				);
				expect(singleRefusals).toHaveLength(1);
				expect(singleRefusals[0]).toMatchObject({
					capability: 'tabs.list',
					outcome: 'refused',
					code: 'graft_not_allowed',
				});
				expect(Object.hasOwn(singleRefusals[0]!, 'input')).toBe(false);
			}
		} finally {
			harness.restore();
		}
	});
});
