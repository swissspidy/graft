import { describe, expect, it } from 'vitest';
import type { Surface } from '@swissspidy/graft-core';
import { registerGraftWebMcp, type WebMcpTool } from '../src/client/webmcp.ts';

const surface: Surface = {
	graft: 1,
	host: 'wordpress',
	hostVersion: '7.1',
	hash: 'sha256:test',
	slots: {},
	capabilities: {},
	scopes: { 'posts:read': { title: 'Read posts' } },
	audiences: ['editor'],
};

describe('registerGraftWebMcp', () => {
	it('registers surface, list, draft, and compile tools and unregisters them on cleanup', async () => {
		const registered = new Map<string, WebMcpTool>();
		const cleanup = registerGraftWebMcp(
			{
				surface,
				listCustomizations: async () => [{ spec_id: 'review-queue' }],
				draftSpec: async (request) => ({ ok: true, request }),
				saveAndBuildSpec: async (source) => ({ ok: true, source }),
			},
			{
				registerTool: (tool) => registered.set(tool.name, tool),
				unregisterTool: (name) => registered.delete(name),
			},
		);

		expect([...registered.keys()]).toEqual([
			'graft_describe_surface',
			'graft_list_customizations',
			'graft_draft_spec',
			'graft_compile_and_verify',
		]);
		// Approval is intentionally never exposed over WebMCP.
		expect(registered.has('graft_approve')).toBe(false);

		const described = (await registered.get('graft_describe_surface')!.execute({})) as { host: string; hash: string };
		expect(described.host).toBe('wordpress');
		expect(described.hash).toBe('sha256:test');

		expect(await registered.get('graft_list_customizations')!.execute({})).toEqual([{ spec_id: 'review-queue' }]);
		expect(await registered.get('graft_draft_spec')!.execute({ request: 'Pending posts widget' })).toEqual({
			ok: true,
			request: 'Pending posts widget',
		});

		cleanup();
		expect(registered.size).toBe(0);
	});

	it('is a no-op when navigator.modelContext is absent', () => {
		const cleanup = registerGraftWebMcp(
			{
				surface,
				listCustomizations: async () => [],
				draftSpec: async () => ({}),
				saveAndBuildSpec: async () => ({}),
			},
			null,
		);
		expect(() => cleanup()).not.toThrow();
	});
});
