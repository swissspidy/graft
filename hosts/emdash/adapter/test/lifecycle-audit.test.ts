import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { emdashSiteVerify } from '../../../../packages/cli/src/site-emdash.ts';
import type { PluginContext } from 'emdash';
import { buildHash, extractRefs, hashSpec, type Build, type Surface, type Verification } from '@swissspidy/graft-core';
import type { Block } from '../src/host/blocks.ts';
import { emdashA2UIFormat } from '../src/host/a2ui.ts';
import { describeVersion } from '../src/plugin/describe.ts';
import { HostError, usableScopes, type Viewer } from '../src/plugin/host.ts';
import { routePermissions } from '../src/plugin/manifest.ts';
import { GraftRouteError, graftRoutes } from '../src/plugin/routes.ts';
import { gateway, servable, serveAdmin, type Served } from '../src/plugin/serve.ts';
import {
	activeVersion,
	createStore,
	MAX_AUDIT_ENTRIES,
	MAX_VERSIONS,
	pendingVersion,
	readAuditLog,
	recordAuditRefusal,
	StoreError,
	type KV,
	type SpecRecord,
} from '../src/plugin/store.ts';

// Tests run from the repository root.
const read = (path: string) => readFileSync(`${process.cwd()}/${path}`, 'utf8');
const surface = JSON.parse(read('hosts/emdash/adapter/surfaces/1.7.json')) as Surface;
const publishQueueSource = read('examples/emdash/specs/publish-queue.md');
const publishQueueBuild = JSON.parse(read('examples/emdash/builds/publish-queue.json')) as Build;

const ADMIN: Viewer = { id: 'user-admin', role: 100 };
const EDITOR: Viewer = { id: 'user-editor', role: 40 };
const CONTRIBUTOR: Viewer = { id: 'user-contributor', role: 20 };

function createMemoryKV(): KV {
	const data = new Map<string, { value: unknown; revision: string }>();
	let seq = 0;
	const nextRevision = () => `rev-${++seq}`;
	return {
		async get<T>(k: string): Promise<T | null> {
			const entry = data.get(k);
			return entry ? (structuredClone(entry.value) as T) : null;
		},
		async getVersioned<T>(k: string): Promise<{ value: T; revision: string } | null> {
			const entry = data.get(k);
			return entry ? { value: structuredClone(entry.value) as T, revision: entry.revision } : null;
		},
		async compareAndSet(k: string, expectedRevision: string | null, value: unknown) {
			const current = data.get(k);
			if ((current?.revision ?? null) !== expectedRevision) {
				return { applied: false as const };
			}
			const revision = nextRevision();
			data.set(k, { value: structuredClone(value), revision });
			return { applied: true as const, revision };
		},
		async set(k: string, value: unknown): Promise<void> {
			data.set(k, { value: structuredClone(value), revision: nextRevision() });
		},
		async delete(k: string): Promise<boolean> {
			return data.delete(k);
		},
		async list(prefix?: string): Promise<Array<{ key: string; value: unknown }>> {
			return [...data.entries()]
				.filter(([k]) => !prefix || k.startsWith(prefix))
				.map(([k, entry]) => ({ key: k, value: structuredClone(entry.value) }));
		},
	};
}

async function verificationFor(build: Build, target: Surface = surface): Promise<Verification> {
	return {
		passed: true,
		build: await buildHash(build),
		spec: build.spec,
		surface: { host: target.host, hostVersion: target.hostVersion, hash: target.hash! },
		results: build.checks.map((c, i) => ({ check: i, criterion: c.criterion, passed: true, failures: [] })),
		unchecked: [],
		verifiedAt: '2026-12-01T00:00:00Z',
	};
}

function makeCtx(kv: KV): PluginContext {
	return {
		kv,
		content: {
			async list() {
				return { items: [], hasMore: false };
			},
			async get() {
				return null;
			},
		},
	} as unknown as PluginContext;
}

function flattenBlocks(blocks: Block[] = []): Block[] {
	return blocks.flatMap((block) => [
		block,
		...(block.type === 'tab' ? (block.panels as Array<{ blocks: Block[] }>).flatMap((p) => flattenBlocks(p.blocks)) : []),
	]);
}

function actionButtons(blocks: Block[]): Block[] {
	return flattenBlocks(blocks).flatMap((b) => (b.type === 'actions' ? ((b.elements as Block[]) ?? []) : []));
}

describe('EmDash store lifecycle: decline and archive', () => {
	it('declines the only pending version back to draft and serves nothing', async () => {
		const kv = createMemoryKV();
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);
		const installed = await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		expect(installed.version.state).toBe('needs_approval');

		const declined = await store.decline('publish-queue');
		expect(declined.versions[0]!.state).toBe('draft');
		expect(pendingVersion(declined)).toBeUndefined();
		expect(activeVersion(declined)).toBeUndefined();
		expect(await servable(store, surface)).toEqual([]);
	});

	it('declines a pending v2 without affecting an already-active v1', async () => {
		const kv = createMemoryKV();
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		await store.approve('publish-queue');

		// Simulate a second version waiting for approval (e.g. needs a new scope).
		const record = (await store.read('publish-queue'))!;
		record.versions.push({
			...structuredClone(record.versions[0]!),
			n: 2,
			state: 'needs_approval',
			scopes: ['content:read', 'content.status:write', 'extra:scope'],
		});
		await kv.set('spec:publish-queue', record);

		const declined = await store.decline('publish-queue', 2);
		expect(declined.versions[0]!.state).toBe('active');
		expect(declined.versions[1]!.state).toBe('draft');
		expect(activeVersion(declined)?.n).toBe(1);
		expect(declined.grant).toEqual(['content.status:write', 'content:read']);
		expect((await servable(store, surface)).map((s) => s.record.id)).toEqual(['publish-queue']);
	});

	it('rejects invalid decline calls with StoreError', async () => {
		const kv = createMemoryKV();
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		await expect(store.decline('missing')).rejects.toThrow(StoreError);

		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		await store.approve('publish-queue');

		await expect(store.decline('publish-queue')).rejects.toThrow(StoreError);
		await expect(store.decline('publish-queue', 1)).rejects.toThrow(StoreError);
		await expect(store.decline('publish-queue', 99)).rejects.toThrow(StoreError);
	});

	it('keeps a declined version declined: attach refuses it and emdashSiteVerify skips it', async () => {
		const kv = createMemoryKV();
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		const installed = await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		expect(installed.version.state).toBe('needs_approval');

		const declined = await store.decline('publish-queue', 1);
		expect(declined.versions[0]!.state).toBe('draft');
		expect(declined.versions[0]!.verification?.passed).toBe(true);

		await expect(store.attach('publish-queue', 1, verification)).rejects.toThrow(StoreError);
		const afterAttach = (await store.read('publish-queue'))!;
		expect(afterAttach.versions[0]!.state).toBe('draft');
		expect(pendingVersion(afterAttach)).toBeUndefined();

		const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			new Response(JSON.stringify({ data: { specs: await store.list() } }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			}),
		);
		try {
			const results = await emdashSiteVerify({ url: 'https://emdash.test', token: 'tok' }, `${process.cwd()}/hosts/emdash/adapter/surfaces`);
			expect(results).toEqual([]);
			expect(fetchSpy).toHaveBeenCalledOnce();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it('archives an active customization and stops serving it', async () => {
		const kv = createMemoryKV();
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		await store.approve('publish-queue');
		expect((await servable(store, surface)).map((s) => s.record.id)).toEqual(['publish-queue']);

		const archived = await store.archive('publish-queue');
		expect(archived.versions[0]!.state).toBe('archived');
		expect(activeVersion(archived)).toBeUndefined();
		expect(await servable(store, surface)).toEqual([]);

		// Already archived or missing specs cannot be archived again.
		await expect(store.archive('publish-queue')).rejects.toThrow(StoreError);
		await expect(store.archive('missing')).rejects.toThrow(StoreError);
	});

	it('archives a suspended version', async () => {
		const kv = createMemoryKV();
		const store = createStore(kv, async () => surface);
		const record: SpecRecord = {
			id: 'publish-queue',
			title: 'Publish queue',
			grant: ['content:read'],
			versions: [
				{
					n: 1,
					source: publishQueueSource,
					specHash: await hashSpec(publishQueueSource),
					state: 'suspended',
					build: publishQueueBuild,
					scopes: ['content:read'],
					createdAt: '2026-12-01T00:00:00Z',
				},
			],
		};
		await kv.set('spec:publish-queue', record);

		const archived = await store.archive('publish-queue');
		expect(archived.versions[0]!.state).toBe('archived');
		expect(archived.grant).toEqual([]);
	});

	it('clears record.grant on archive so a subsequent version with previously granted scopes requires fresh approval', async () => {
		const kv = createMemoryKV();
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		const approved = await store.approve('publish-queue');
		expect(approved.grant).toEqual(['content.status:write', 'content:read']);

		const archived = await store.archive('publish-queue');
		expect(archived.versions[0]!.state).toBe('archived');
		expect(archived.grant).toEqual([]);

		// Re-submitting a verified version with the previously granted scopes must not auto-activate.
		const resubmitted = await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		expect(resubmitted.version.n).toBe(2);
		expect(resubmitted.version.state).toBe('needs_approval');
		expect(resubmitted.record.grant).toEqual([]);
		expect(activeVersion(resubmitted.record)).toBeUndefined();
		expect(await servable(store, surface)).toEqual([]);
	});
});

describe('EmDash grant narrowing on approval', () => {
	it('replaces record.grant with the approved version scopes instead of monotonic union', async () => {
		const kv = createMemoryKV();
		const store = createStore(kv, async () => surface);
		const record: SpecRecord = {
			id: 'publish-queue',
			title: 'Publish queue',
			grant: ['content.status:write', 'content:read'],
			versions: [
				{
					n: 1,
					source: publishQueueSource,
					specHash: await hashSpec(publishQueueSource),
					state: 'active',
					build: publishQueueBuild,
					scopes: ['content.status:write', 'content:read'],
					createdAt: '2026-12-01T00:00:00Z',
				},
				{
					n: 2,
					source: publishQueueSource,
					specHash: await hashSpec(publishQueueSource),
					state: 'needs_approval',
					build: publishQueueBuild,
					scopes: ['content:read', 'content:read'],
					createdAt: '2026-12-02T00:00:00Z',
				},
			],
		};
		await kv.set('spec:publish-queue', record);

		const approved = await store.approve('publish-queue');
		expect(approved.grant).toEqual(['content:read']);
		expect(approved.versions[0]!.state).toBe('superseded');
		expect(approved.versions[1]!.state).toBe('active');

		// Calling a capability that needs the dropped scope is refused by the gateway.
		const ctx = makeCtx(kv);
		const served: Served = {
			record: approved,
			version: approved.versions[1]!,
			build: publishQueueBuild,
			audience: ['editor', 'admin'],
			title: 'Publish queue',
		};
		const call = gateway(ctx, EDITOR, served, surface);
		await expect(call('content.publish', { collection: 'posts', id: 'p1' })).rejects.toMatchObject({
			name: 'HostError',
			code: 'graft_not_granted',
		});

		const entries = await store.auditLog();
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			user: EDITOR.id,
			role: EDITOR.role,
			spec: 'publish-queue',
			capability: 'content.publish',
			code: 'graft_not_granted',
		});
	});

	it('narrows record.grant on verified_within_grant auto-activation so dropped scopes are refused and require re-approval', async () => {
		const kv = createMemoryKV();
		const ctx = makeCtx(kv);
		const store = createStore(kv, async () => surface);

		// v1 requires content:read and content.status:write; admin approves it.
		const v1Verification = await verificationFor(publishQueueBuild);
		const v1 = await store.put({ source: publishQueueSource, build: publishQueueBuild, verification: v1Verification });
		expect(v1.version.state).toBe('needs_approval');
		const approvedV1 = await store.approve('publish-queue');
		expect(approvedV1.grant).toEqual(['content.status:write', 'content:read']);

		// v2 narrows the customization to read-only (only content.list / content:read).
		const readOnlySource = `---
graft: 1
id: publish-queue
host: emdash
mount:
  slot: admin.page
  title: Publish queue
audience: [editor, admin, contributor]
permissions:
  - content:read
---

# Publish queue

Editors see the posts that are still drafts, oldest first.

## Acceptance criteria

- Only draft posts are listed {#drafts-only}
`;
		const readOnlySpecHash = await hashSpec(readOnlySource);
		const readOnlyBuildBase: Build = {
			...structuredClone(publishQueueBuild),
			spec: { id: 'publish-queue', hash: readOnlySpecHash },
			ui: {
				protocol: 'a2ui/v1.0',
				catalogId: 'graft:emdash',
				components: [
					{ id: 'root', component: 'Column', children: ['title', 'queue_table'] },
					{ id: 'title', component: 'Text', text: '# Publish queue' },
					{
						id: 'queue_table',
						component: 'Table',
						rows: { '@path': '/queue/items' },
						fields: [{ id: 'title', label: 'Title', primary: true }],
						empty: 'Nothing waiting',
					},
				],
			},
			events: {},
			checks: [structuredClone(publishQueueBuild.checks[0]!)],
		};
		const readOnlyBuild: Build = {
			...readOnlyBuildBase,
			refs: extractRefs(readOnlyBuildBase, surface, emdashA2UIFormat),
		};
		const v2Verification = await verificationFor(readOnlyBuild);

		// Install v2 as a built draft, then attach its verification; it auto-activates via verified_within_grant.
		const v2Draft = await store.put({ source: readOnlySource, build: readOnlyBuild });
		expect(v2Draft.version.n).toBe(2);
		expect(v2Draft.version.state).toBe('draft');

		const v2Activated = await store.attach('publish-queue', 2, v2Verification);
		expect(v2Activated.version.state).toBe('active');
		expect(v2Activated.record.versions[0]!.state).toBe('superseded');
		expect(v2Activated.record.grant).toEqual(['content:read']);

		// Effective scopes for an editor no longer include the dropped scope.
		expect(usableScopes(EDITOR, v2Activated.record.grant)).toEqual({ 'content:read': true });

		// Gateway refuses the dropped scope on the narrowed grant.
		const narrowedServed: Served = {
			record: v2Activated.record,
			version: v2Activated.version,
			build: publishQueueBuild,
			audience: ['editor', 'admin', 'contributor'],
			title: 'Publish queue',
		};
		const call = gateway(ctx, EDITOR, narrowedServed, surface);
		await expect(call('content.publish', { collection: 'posts', id: 'p1' })).rejects.toMatchObject({
			name: 'HostError',
			code: 'graft_not_granted',
		});

		// v3 re-requesting content.status:write must enter needs_approval instead of auto-activating.
		const v3 = await store.put({ source: publishQueueSource, build: publishQueueBuild, verification: v1Verification });
		expect(v3.version.n).toBe(3);
		expect(v3.version.state).toBe('needs_approval');
		expect(v3.record.grant).toEqual(['content:read']);
		expect(activeVersion(v3.record)?.n).toBe(2);
	});
});

describe('EmDash routes: decline, archive, and audit', () => {
	it('declares decline, archive, and audit routes with plugins:manage permission', () => {
		expect(routePermissions.decline).toBe('plugins:manage');
		expect(routePermissions.archive).toBe('plugins:manage');
		expect(routePermissions.audit).toBe('plugins:manage');

		const routes = graftRoutes({ emdashVersion: surface.hostVersion });
		expect(routes.decline?.permission).toBe('plugins:manage');
		expect(routes.archive?.permission).toBe('plugins:manage');
		expect(routes.audit?.permission).toBe('plugins:manage');
	});

	it('handles decline, archive, and audit route requests and validates inputs', async () => {
		const kv = createMemoryKV();
		const ctx = makeCtx(kv);
		const routes = graftRoutes({ emdashVersion: surface.hostVersion });
		const verification = await verificationFor(publishQueueBuild);

		await expect(routes.decline!.handler({ input: {} }, ctx)).rejects.toMatchObject({
			name: 'GraftRouteError',
			code: 'BAD_REQUEST',
			status: 400,
		});
		await expect(routes.decline!.handler({ input: { id: 'publish-queue', version: 1.5 } }, ctx)).rejects.toMatchObject({
			name: 'GraftRouteError',
			code: 'BAD_REQUEST',
			status: 400,
		});
		await expect(routes.archive!.handler({ input: {} }, ctx)).rejects.toMatchObject({
			name: 'GraftRouteError',
			code: 'BAD_REQUEST',
			status: 400,
		});

		await routes.install!.handler({ input: { source: publishQueueSource, build: publishQueueBuild, verification } }, ctx);
		const declined = await routes.decline!.handler({ input: { id: 'publish-queue' } }, ctx);
		expect(declined).toEqual({ id: 'publish-queue', state: 'draft' });

		// Re-install, approve, and verify declining a pending v3 while v2 is live returns state: 'draft'.
		await routes.install!.handler({ input: { source: publishQueueSource, build: publishQueueBuild, verification } }, ctx);
		await expect(routes.approve!.handler({ input: { id: 'publish-queue', version: '2' } }, ctx)).rejects.toMatchObject({
			name: 'GraftRouteError',
			code: 'BAD_REQUEST',
			status: 400,
		});
		await expect(routes.approve!.handler({ input: { id: 'publish-queue', version: 1 } }, ctx)).rejects.toBeInstanceOf(GraftRouteError);
		await routes.approve!.handler({ input: { id: 'publish-queue', version: 2 } }, ctx);

		const withPending = (await kv.get<SpecRecord>('spec:publish-queue'))!;
		withPending.versions.push({
			...structuredClone(withPending.versions[1]!),
			n: 3,
			state: 'needs_approval',
			scopes: ['content:read', 'content.status:write', 'extra:scope'],
		});
		await kv.set('spec:publish-queue', withPending);
		const declinedV3 = await routes.decline!.handler({ input: { id: 'publish-queue', version: 3 } }, ctx);
		expect(declinedV3).toEqual({ id: 'publish-queue', state: 'draft' });
		expect(activeVersion((await kv.get<SpecRecord>('spec:publish-queue'))!)?.n).toBe(2);

		await expect(routes.archive!.handler({ input: { id: 'publish-queue', version: 1 } }, ctx)).rejects.toBeInstanceOf(GraftRouteError);
		await expect(routes.archive!.handler({ input: { id: 'publish-queue', version: 1.5 } }, ctx)).rejects.toMatchObject({
			name: 'GraftRouteError',
			code: 'BAD_REQUEST',
			status: 400,
		});
		const archived = await routes.archive!.handler({ input: { id: 'publish-queue', version: 2 } }, ctx);
		expect(archived).toEqual({ id: 'publish-queue', state: 'archived' });

		// Archiving again returns a 400 GraftRouteError.
		await expect(routes.archive!.handler({ input: { id: 'publish-queue' } }, ctx)).rejects.toBeInstanceOf(GraftRouteError);

		// Audit route returns recorded refusals.
		await recordAuditRefusal(kv, {
			user: EDITOR.id,
			role: EDITOR.role,
			spec: 'publish-queue',
			capability: 'content.publish',
			code: 'graft_not_granted',
		});
		const audit = (await routes.audit!.handler({}, ctx)) as { entries: Array<{ code: string }> };
		expect(audit.entries).toHaveLength(1);
		expect(audit.entries[0]!.code).toBe('graft_not_granted');
	});
});

describe('EmDash Manage tab UI: approve, decline, and archive actions', () => {
	it('renders versioned Approve, Decline, and Archive buttons, and handles clicks with RBAC', async () => {
		const kv = createMemoryKV();
		const ctx = makeCtx(kv);
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });

		// Pending customization shows Approve and Decline, not Archive, each carrying id:version.
		const pendingPage = await serveAdmin({ ctx, viewer: ADMIN, store, surface }, { type: 'page_load', page: '/customizations' }, 'admin-page');
		const pendingButtons = actionButtons(pendingPage.blocks);
		expect(pendingButtons.map((b) => [b.action_id, b.label, b.value])).toEqual([
			['graft:approve', 'Approve version 1', 'publish-queue:1'],
			['graft:decline', 'Decline version 1', 'publish-queue:1'],
		]);

		// Non-admin cannot decline.
		const editorDecline = await serveAdmin(
			{ ctx, viewer: EDITOR, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:decline', value: 'publish-queue:1' },
			'admin-page',
		);
		expect(editorDecline.toast?.type).toBe('error');
		expect(pendingVersion((await store.read('publish-queue'))!)?.n).toBe(1);

		// Versionless button values are rejected.
		const missingVersion = await serveAdmin(
			{ ctx, viewer: ADMIN, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:decline', value: 'publish-queue' },
			'admin-page',
		);
		expect(missingVersion.toast?.type).toBe('error');
		expect(pendingVersion((await store.read('publish-queue'))!)?.n).toBe(1);

		// Admin declines.
		const adminDecline = await serveAdmin(
			{ ctx, viewer: ADMIN, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:decline', value: 'publish-queue:1' },
			'admin-page',
		);
		expect(adminDecline.toast).toEqual({ message: 'Declined.', type: 'success' });
		expect(pendingVersion((await store.read('publish-queue'))!)).toBeUndefined();

		// Re-install and approve: now shows Archive version 2 button.
		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		await store.approve('publish-queue');
		const activePage = await serveAdmin({ ctx, viewer: ADMIN, store, surface }, { type: 'page_load', page: '/customizations' }, 'admin-page');
		const activeButtons = actionButtons(activePage.blocks);
		expect(activeButtons.map((b) => [b.action_id, b.label, b.value])).toEqual([
			['graft:archive', 'Archive version 2', 'publish-queue:2'],
		]);

		// Non-admin cannot archive.
		const editorArchive = await serveAdmin(
			{ ctx, viewer: EDITOR, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:archive', value: 'publish-queue:2' },
			'admin-page',
		);
		expect(editorArchive.toast?.type).toBe('error');
		expect(activeVersion((await store.read('publish-queue'))!)?.n).toBe(2);

		// Admin archives and the customization stops serving.
		const adminArchive = await serveAdmin(
			{ ctx, viewer: ADMIN, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:archive', value: 'publish-queue:2' },
			'admin-page',
		);
		expect(adminArchive.toast).toEqual({ message: 'Archived.', type: 'success' });
		expect(activeVersion((await store.read('publish-queue'))!)).toBeUndefined();
		expect(await servable(store, surface)).toEqual([]);
	});

	it('labels Archive with the live version when a newer version is pending and refuses stale version clicks', async () => {
		const kv = createMemoryKV();
		const ctx = makeCtx(kv);
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		await store.approve('publish-queue', 1);

		// Add pending v2 while v1 is live.
		const record = (await store.read('publish-queue'))!;
		record.versions.push({
			...structuredClone(record.versions[0]!),
			n: 2,
			state: 'needs_approval',
			scopes: ['content:read', 'content.status:write', 'extra:scope'],
		});
		await kv.set('spec:publish-queue', record);

		const page = await serveAdmin({ ctx, viewer: ADMIN, store, surface }, { type: 'page_load', page: '/customizations' }, 'admin-page');
		expect(actionButtons(page.blocks).map((b) => [b.action_id, b.label, b.value])).toEqual([
			['graft:approve', 'Approve version 2', 'publish-queue:2'],
			['graft:decline', 'Decline version 2', 'publish-queue:2'],
			['graft:archive', 'Archive version 1', 'publish-queue:1'],
		]);
		expect(JSON.stringify(page.blocks)).toContain('"label":"Live","value":"Version 1"');

		// A newer pending v3 arrives before the admin clicks the rendered v2 buttons.
		record.versions.push({
			...structuredClone(record.versions[1]!),
			n: 3,
			state: 'needs_approval',
		});
		await kv.set('spec:publish-queue', record);

		const staleDecline = await serveAdmin(
			{ ctx, viewer: ADMIN, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:decline', value: 'publish-queue:2' },
			'admin-page',
		);
		expect(staleDecline.toast?.type).toBe('error');
		expect(pendingVersion((await store.read('publish-queue'))!)?.n).toBe(3);

		const staleApprove = await serveAdmin(
			{ ctx, viewer: ADMIN, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:approve', value: 'publish-queue:2' },
			'admin-page',
		);
		expect(staleApprove.toast?.type).toBe('error');
		expect(activeVersion((await store.read('publish-queue'))!)?.n).toBe(1);
		expect(pendingVersion((await store.read('publish-queue'))!)?.n).toBe(3);

		// Once v3 is approved, a stale Archive version 1 click cannot archive v3.
		await store.approve('publish-queue', 3);
		const staleArchive = await serveAdmin(
			{ ctx, viewer: ADMIN, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:archive', value: 'publish-queue:1' },
			'admin-page',
		);
		expect(staleArchive.toast?.type).toBe('error');
		expect(activeVersion((await store.read('publish-queue'))!)?.n).toBe(3);
	});
});

describe('EmDash bounded KV gateway refusal audit log', () => {
	async function makeServed(grant: string[]): Promise<Served> {
		const record: SpecRecord = {
			id: 'publish-queue',
			title: 'Publish queue',
			grant,
			versions: [
				{
					n: 1,
					source: publishQueueSource,
					specHash: await hashSpec(publishQueueSource),
					state: 'active',
					build: publishQueueBuild,
					scopes: grant,
					createdAt: '2026-12-01T00:00:00Z',
				},
			],
		};
		return { record, version: record.versions[0]!, build: publishQueueBuild, audience: ['editor', 'admin', 'contributor'], title: 'Publish queue' };
	}

	it('records capability-not-in-build, prototype names, invalid input (without leaking payloads), and role refusals', async () => {
		const kv = createMemoryKV();
		const ctx = makeCtx(kv);
		const served = await makeServed(['content:read', 'content.status:write']);

		const editorCall = gateway(ctx, EDITOR, served, surface);
		await expect(editorCall('content.unpublish', { id: 'p1' })).rejects.toMatchObject({ code: 'graft_capability_not_in_build' });
		await expect(editorCall('toString', {})).rejects.toMatchObject({ code: 'graft_capability_not_in_build' });
		await expect(editorCall('constructor', {})).rejects.toMatchObject({ code: 'graft_capability_not_in_build' });
		await expect(editorCall('__proto__', {})).rejects.toMatchObject({ code: 'graft_capability_not_in_build' });

		// Invalid input must be recorded without leaking the untrusted input payload.
		await expect(editorCall('content.publish', { id: 12345, secret: 'TOP-SECRET-TOKEN' })).rejects.toMatchObject({ code: 'graft_invalid_input' });

		// Role/permission refusal from runCapability.
		const contributorCall = gateway(ctx, CONTRIBUTOR, served, surface);
		await expect(contributorCall('content.publish', { collection: 'posts', id: 'p1' })).rejects.toMatchObject({ code: 'graft_forbidden' });

		const entries = await readAuditLog(kv);
		expect(entries.map((e) => [e.capability, e.code, e.user])).toEqual([
			['content.unpublish', 'graft_capability_not_in_build', EDITOR.id],
			['toString', 'graft_capability_not_in_build', EDITOR.id],
			['constructor', 'graft_capability_not_in_build', EDITOR.id],
			['__proto__', 'graft_capability_not_in_build', EDITOR.id],
			['content.publish', 'graft_invalid_input', EDITOR.id],
			['content.publish', 'graft_forbidden', CONTRIBUTOR.id],
		]);
		expect(JSON.stringify(entries)).not.toContain('TOP-SECRET-TOKEN');
	});

	it('enforces strict upper bound with FIFO eviction', async () => {
		const kv = createMemoryKV();
		const total = MAX_AUDIT_ENTRIES + 15;
		for (let i = 0; i < total; i++) {
			await recordAuditRefusal(kv, {
				user: `u-${i}`,
				role: EDITOR.role,
				spec: 'publish-queue',
				capability: 'content.publish',
				code: 'graft_not_granted',
			});
		}
		const entries = await readAuditLog(kv);
		expect(entries).toHaveLength(MAX_AUDIT_ENTRIES);
		expect(entries[0]!.user).toBe('u-15');
		expect(entries.at(-1)!.user).toBe(`u-${total - 1}`);
	});

	it('does not mask the original HostError when KV audit persistence fails', async () => {
		const failingKv: KV = {
			async get() {
				throw new Error('KV read failure');
			},
			async getVersioned() {
				throw new Error('KV read failure');
			},
			async compareAndSet() {
				throw new Error('KV write failure');
			},
			async set() {
				throw new Error('KV write failure');
			},
			async delete() {
				return false;
			},
			async list() {
				return [];
			},
		};
		const ctx = makeCtx(failingKv);
		const served = await makeServed(['content:read']);
		const call = gateway(ctx, EDITOR, served, surface);

		await expect(call('content.publish', { collection: 'posts', id: 'p1' })).rejects.toThrow(HostError);
		await expect(call('content.publish', { collection: 'posts', id: 'p1' })).rejects.toMatchObject({
			name: 'HostError',
			code: 'graft_not_granted',
		});
	});

	it('ignores malformed or non-own-property audit entries in KV', async () => {
		const kv = createMemoryKV();
		const inherited = Object.create({ time: 't', user: 'u', role: 1, spec: 's', capability: 'c', code: 'x' });
		await kv.set('audit:refusals', [
			null,
			'bad',
			inherited,
			{ time: '2026-12-01T00:00:00Z', user: 'u1', role: 40, spec: 's1', capability: 'content.publish', code: 'graft_not_granted' },
		]);
		const entries = await readAuditLog(kv);
		expect(entries).toHaveLength(1);
		expect(entries[0]!.user).toBe('u1');
	});

	it('enforces MAX_AUDIT_ENTRIES when maxEntries is NaN or non-finite', async () => {
		const kv = createMemoryKV();
		const total = MAX_AUDIT_ENTRIES + 5;
		for (let i = 0; i < total; i++) {
			await recordAuditRefusal(
				kv,
				{
					user: `u-${i}`,
					role: EDITOR.role,
					spec: 'publish-queue',
					capability: 'content.publish',
					code: 'graft_not_granted',
				},
				Number.NaN,
			);
		}
		const entries = await readAuditLog(kv);
		expect(entries).toHaveLength(MAX_AUDIT_ENTRIES);
		expect(entries[0]!.user).toBe('u-5');
		expect(entries.at(-1)!.user).toBe(`u-${total - 1}`);
	});

	it('strips extra own keys including __proto__ when reading audit entries from KV', async () => {
		const rawStore = new Map<string, unknown>();
		const rawKv: KV = {
			async get<T>(k: string): Promise<T | null> {
				return (rawStore.get(k) as T) ?? null;
			},
			async getVersioned<T>(k: string) {
				return rawStore.has(k) ? { value: rawStore.get(k) as T, revision: 'rev-1' } : null;
			},
			async compareAndSet(k: string, _expected: string | null, value: unknown) {
				rawStore.set(k, value);
				return { applied: true as const, revision: 'rev-2' };
			},
			async set(k: string, value: unknown): Promise<void> {
				rawStore.set(k, value);
			},
			async delete(k: string): Promise<boolean> {
				return rawStore.delete(k);
			},
			async list(): Promise<Array<{ key: string; value: unknown }>> {
				return [];
			},
		};
		const corrupted = JSON.parse(
			'{"time":"2026-12-01T00:00:00Z","user":"u1","role":40,"spec":"s1","capability":"content.publish","code":"graft_not_granted","extra":"leak","__proto__":{"polluted":true}}',
		) as Record<string, unknown>;
		expect(Object.hasOwn(corrupted, '__proto__')).toBe(true);
		expect(Object.hasOwn(corrupted, 'extra')).toBe(true);

		await rawKv.set('audit:refusals', [corrupted]);
		const entries = await readAuditLog(rawKv);
		expect(entries).toHaveLength(1);
		expect(Object.keys(entries[0]!).sort()).toEqual(['capability', 'code', 'role', 'spec', 'time', 'user']);
		expect(Object.hasOwn(entries[0]!, '__proto__')).toBe(false);
		expect(Object.hasOwn(entries[0]!, 'extra')).toBe(false);
		expect((entries[0] as unknown as Record<string, unknown>).polluted).toBeUndefined();
	});

	it('keeps every refusal when writes overlap concurrently', async () => {
		const base = createMemoryKV();
		const kv: KV = {
			...base,
			async getVersioned<T>(k: string) {
				const value = await base.getVersioned<T>(k);
				// Yield so concurrent callers observe the same revision and trigger CAS retries.
				await Promise.resolve();
				return value;
			},
		};
		const users = Array.from({ length: 8 }, (_, i) => `u-${i}`);
		await Promise.all(
			users.map((user) =>
				recordAuditRefusal(kv, {
					user,
					role: EDITOR.role,
					spec: 'publish-queue',
					capability: 'content.publish',
					code: 'graft_not_granted',
				}),
			),
		);
		const entries = await readAuditLog(kv);
		expect(entries.map((e) => e.user).sort()).toEqual(users);
	});
});

describe('EmDash store concurrency, version cap, and declined-draft labels', () => {
	it('does not lose a concurrent approve or archive when put retries on CAS conflict', async () => {
		const base = createMemoryKV();
		const verification = await verificationFor(publishQueueBuild);
		const seedStore = createStore(base, async () => surface);
		await seedStore.put({ source: publishQueueSource, build: publishQueueBuild, verification });

		// Inject a concurrent approve(1) right before put's first compareAndSet.
		let injectedApprove = false;
		const racingApproveKv: KV = {
			...base,
			async compareAndSet(k, expected, value) {
				if (!injectedApprove && k === 'spec:publish-queue') {
					injectedApprove = true;
					await seedStore.approve('publish-queue', 1);
				}
				return base.compareAndSet(k, expected, value);
			},
		};
		const racingStore = createStore(racingApproveKv, async () => surface);
		const { record: afterPut, version: v2 } = await racingStore.put({ source: publishQueueSource });
		expect(v2.n).toBe(2);
		expect(activeVersion(afterPut)?.n).toBe(1);
		expect(afterPut.versions.map((v) => v.n)).toEqual([1, 2]);

		// Inject a concurrent archive(1) right before a verified put's first compareAndSet:
		// v3 must not auto-activate under the revoked grant.
		let injectedArchive = false;
		const racingArchiveKv: KV = {
			...base,
			async compareAndSet(k, expected, value) {
				if (!injectedArchive && k === 'spec:publish-queue') {
					injectedArchive = true;
					await seedStore.archive('publish-queue', 1);
				}
				return base.compareAndSet(k, expected, value);
			},
		};
		const archiveRaceStore = createStore(racingArchiveKv, async () => surface);
		const { record: afterArchiveRace, version: v3 } = await archiveRaceStore.put({
			source: publishQueueSource,
			build: publishQueueBuild,
			verification,
		});
		expect(v3.n).toBe(3);
		expect(v3.state).toBe('needs_approval');
		expect(afterArchiveRace.grant).toEqual([]);
		expect(activeVersion(afterArchiveRace)).toBeUndefined();
	});

	it('allocates distinct version numbers for overlapping puts and lets only one of approve/decline win', async () => {
		const base = createMemoryKV();
		const kv: KV = {
			...base,
			async getVersioned<T>(k: string) {
				const value = await base.getVersioned<T>(k);
				await Promise.resolve();
				return value;
			},
		};
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		const [first, second] = await Promise.all([
			store.put({ source: publishQueueSource }),
			store.put({ source: publishQueueSource }),
		]);
		expect([first.version.n, second.version.n].sort((a, b) => a - b)).toEqual([1, 2]);

		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		const outcomes = await Promise.allSettled([store.approve('publish-queue', 3), store.decline('publish-queue', 3)]);
		expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
		expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(1);
	});

	it('pins the first observed version on unversioned approve and returns 409 CONFLICT when CAS retries exhaust', async () => {
		const base = createMemoryKV();
		const verification = await verificationFor(publishQueueBuild);
		const seedStore = createStore(base, async () => surface);
		await seedStore.put({ source: publishQueueSource, build: publishQueueBuild, verification });

		// A newer pending v2 lands between approve()'s first read and its compareAndSet.
		let injectedV2 = false;
		const racingKv: KV = {
			...base,
			async compareAndSet(k, expected, value) {
				if (!injectedV2 && k === 'spec:publish-queue') {
					injectedV2 = true;
					await seedStore.put({ source: publishQueueSource, build: publishQueueBuild, verification });
				}
				return base.compareAndSet(k, expected, value);
			},
		};
		await expect(createStore(racingKv, async () => surface).approve('publish-queue')).rejects.toThrow(
			/Version 1 of "publish-queue" is no longer the version waiting for approval \(version 2 is\)/,
		);
		expect(activeVersion((await seedStore.read('publish-queue'))!)).toBeUndefined();

		// Persistent CAS conflicts surface as 409 CONFLICT on the route.
		const conflictingKv: KV = {
			...base,
			async compareAndSet() {
				return { applied: false as const };
			},
		};
		const routes = graftRoutes({ emdashVersion: surface.hostVersion });
		await expect(routes.approve!.handler({ input: { id: 'publish-queue', version: 2 }, user: ADMIN }, makeCtx(conflictingKv))).rejects.toMatchObject({
			name: 'GraftRouteError',
			code: 'CONFLICT',
			status: 409,
		});
	});

	it('evicts the oldest inactive version at MAX_VERSIONS so a declined version can be reinstalled', async () => {
		const kv = createMemoryKV();
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		// Keep v1 active, fill v2..v25 with declined drafts.
		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		await store.approve('publish-queue', 1);
		const record = (await store.read('publish-queue'))!;
		const template = record.versions[0]!;
		for (let n = 2; n <= MAX_VERSIONS; n++) {
			record.versions.push({ ...structuredClone(template), n, state: n === MAX_VERSIONS ? 'needs_approval' : 'draft' });
		}
		await kv.set('spec:publish-queue', record);

		await store.decline('publish-queue', MAX_VERSIONS);
		const { record: updated, version: next } = await store.put({ source: publishQueueSource });
		expect(next.n).toBe(MAX_VERSIONS + 1);
		expect(updated.versions).toHaveLength(MAX_VERSIONS);
		expect(activeVersion(updated)?.n).toBe(1);
		expect(updated.versions.some((v) => v.n === 2)).toBe(false);

		// When all MAX_VERSIONS are pending, put refuses until one is declined, then allocates n + 1 without reuse.
		const allPending: SpecRecord = {
			...structuredClone(record),
			grant: [],
			versions: Array.from({ length: MAX_VERSIONS }, (_, i) => ({
				...structuredClone(template),
				n: i + 1,
				state: 'needs_approval',
			})),
		};
		await kv.set('spec:publish-queue', allPending);
		await expect(store.put({ source: publishQueueSource })).rejects.toThrow(`at most ${MAX_VERSIONS} versions`);

		await store.decline('publish-queue', MAX_VERSIONS);
		const { record: recovered, version: v26 } = await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		expect(v26.n).toBe(MAX_VERSIONS + 1);
		expect(v26.state).toBe('needs_approval');
		expect(recovered.versions).toHaveLength(MAX_VERSIONS);
		expect(recovered.versions.some((v) => v.n === MAX_VERSIONS)).toBe(false);
	});

	it('distinguishes a declined verified draft from an unverified draft in describeVersion', async () => {
		const kv = createMemoryKV();
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		const { record: unverified } = await store.put({ source: publishQueueSource, build: publishQueueBuild });
		expect(JSON.stringify(describeVersion(unverified, surface))).toContain('"Draft (not verified)"');

		await store.attach('publish-queue', 1, verification);
		const declined = await store.decline('publish-queue', 1);
		const rendered = JSON.stringify(describeVersion(declined, surface));
		expect(rendered).toContain('"Draft (declined; install a new version)"');
		expect(rendered).not.toContain('"Draft (not verified)"');
	});
});
