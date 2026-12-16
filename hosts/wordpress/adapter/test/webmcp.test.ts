import { describe, expect, it } from 'vitest';
import { lintTools } from '@swissspidy/webmcp-lint';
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
	it('registers lint-clean tools with AbortSignal cleanup and never exposes approval', async () => {
		const registered = new Map<string, WebMcpTool>();
		const signals: AbortSignal[] = [];
		const cleanup = registerGraftWebMcp(
			{
				surface,
				listCustomizations: async () => [{ spec_id: 'review-queue' }],
				draftSpec: async (request) => ({ ok: true, request }),
				saveAndBuildSpec: async (source) => ({ ok: true, source }),
			},
			{
				registerTool: (tool, options) => {
					registered.set(tool.name, tool);
					if (options?.signal) {
						signals.push(options.signal);
					}
				},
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
		expect(signals.length).toBe(4);
		expect(signals.every((s) => s.aborted)).toBe(true);
	});

	it('is a no-op when modelContext is absent', () => {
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
