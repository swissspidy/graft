import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { PluginContext } from 'emdash';
import { buildHash, extractRefs, hashSpec, type Build, type Surface, type Verification } from '@swissspidy/graft-core';
import type { Block } from '../src/host/blocks.ts';
import '../src/host/a2ui.ts';
import { HostError, usableScopes, type Viewer } from '../src/plugin/host.ts';
import { routePermissions } from '../src/plugin/manifest.ts';
import { GraftRouteError, graftRoutes } from '../src/plugin/routes.ts';
import { gateway, servable, serveAdmin, type Served } from '../src/plugin/serve.ts';
import {
	activeVersion,
	createStore,
	MAX_AUDIT_ENTRIES,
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
	const data = new Map<string, unknown>();
	return {
		async get<T>(k: string): Promise<T | null> {
			return data.has(k) ? (structuredClone(data.get(k)) as T) : null;
		},
		async set(k: string, value: unknown): Promise<void> {
			data.set(k, structuredClone(value));
		},
		async delete(k: string): Promise<boolean> {
			return data.delete(k);
		},
		async list(prefix?: string): Promise<Array<{ key: string; value: unknown }>> {
			return [...data.entries()]
				.filter(([k]) => !prefix || k.startsWith(prefix))
				.map(([k, v]) => ({ key: k, value: structuredClone(v) }));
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
			refs: extractRefs(readOnlyBuildBase, surface),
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

		// Re-install, approve, and archive via routes.
		await routes.install!.handler({ input: { source: publishQueueSource, build: publishQueueBuild, verification } }, ctx);
		await routes.approve!.handler({ input: { id: 'publish-queue' } }, ctx);
		const archived = await routes.archive!.handler({ input: { id: 'publish-queue' } }, ctx);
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
	it('renders Decline for pending and Archive for active customizations, and handles clicks with RBAC', async () => {
		const kv = createMemoryKV();
		const ctx = makeCtx(kv);
		const store = createStore(kv, async () => surface);
		const verification = await verificationFor(publishQueueBuild);

		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });

		// Pending customization shows Approve and Decline, not Archive.
		const pendingPage = await serveAdmin({ ctx, viewer: ADMIN, store, surface }, { type: 'page_load', page: '/customizations' }, 'admin-page');
		const pendingButtons = actionButtons(pendingPage.blocks).map((b) => b.action_id);
		expect(pendingButtons).toContain('graft:approve');
		expect(pendingButtons).toContain('graft:decline');
		expect(pendingButtons).not.toContain('graft:archive');

		// Non-admin cannot decline.
		const editorDecline = await serveAdmin(
			{ ctx, viewer: EDITOR, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:decline', value: 'publish-queue' },
			'admin-page',
		);
		expect(editorDecline.toast?.type).toBe('error');
		expect(pendingVersion((await store.read('publish-queue'))!)?.n).toBe(1);

		// Admin declines.
		const adminDecline = await serveAdmin(
			{ ctx, viewer: ADMIN, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:decline', value: 'publish-queue' },
			'admin-page',
		);
		expect(adminDecline.toast).toEqual({ message: 'Declined.', type: 'success' });
		expect(pendingVersion((await store.read('publish-queue'))!)).toBeUndefined();

		// Re-install and approve: now shows Archive button.
		await store.put({ source: publishQueueSource, build: publishQueueBuild, verification });
		await store.approve('publish-queue');
		const activePage = await serveAdmin({ ctx, viewer: ADMIN, store, surface }, { type: 'page_load', page: '/customizations' }, 'admin-page');
		const activeButtons = actionButtons(activePage.blocks).map((b) => b.action_id);
		expect(activeButtons).toContain('graft:archive');
		expect(activeButtons).not.toContain('graft:approve');
		expect(activeButtons).not.toContain('graft:decline');

		// Non-admin cannot archive.
		const editorArchive = await serveAdmin(
			{ ctx, viewer: EDITOR, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:archive', value: 'publish-queue' },
			'admin-page',
		);
		expect(editorArchive.toast?.type).toBe('error');
		expect(activeVersion((await store.read('publish-queue'))!)?.n).toBe(2);

		// Admin archives and the customization stops serving.
		const adminArchive = await serveAdmin(
			{ ctx, viewer: ADMIN, store, surface },
			{ type: 'block_action', page: '/customizations', action_id: 'graft:archive', value: 'publish-queue' },
			'admin-page',
		);
		expect(adminArchive.toast).toEqual({ message: 'Archived.', type: 'success' });
		expect(activeVersion((await store.read('publish-queue'))!)).toBeUndefined();
		expect(await servable(store, surface)).toEqual([]);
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
});
