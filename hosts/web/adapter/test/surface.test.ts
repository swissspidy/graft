import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateSurface } from '@swissspidy/graft-core';
import {
	createDemoBoardSurface,
	defineWebSurface,
	usableWebScopes,
	WEB_HOST,
	webA2UIFormat,
	webHostGuide,
} from '../src/index.ts';
import { generateDemoSurfaceJson } from '../scripts/generate-surface.ts';

describe('web surface & A2UI format', () => {
	it('defines, content-hashes, and validates a host: web surface while omitting undefined optional fields', async () => {
		const surface = await defineWebSurface({
			hostVersion: '1.0.0',
			slots: {
				'main.panel': { kind: 'owned', title: 'Main panel' },
			},
			scopes: {
				'items:read': { title: 'Read items', host: ['viewer', 'member'] },
			},
			capabilities: {
				'items.list': {
					kind: 'read',
					scopes: ['items:read'],
					input: { type: 'object', additionalProperties: false },
					output: { type: 'array', items: { type: 'string' } },
				},
			},
			audiences: undefined,
			migrations: undefined,
		});

		expect(surface.host).toBe(WEB_HOST);
		expect(surface.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect('audiences' in surface).toBe(false);
		expect('migrations' in surface).toBe(false);

		const check = await validateSurface(surface);
		expect(check.ok).toBe(true);
		expect(check.hash).toBe(surface.hash);
	});

	it('rejects surfaces with undeclared scopes or invalid undo bindings', async () => {
		await expect(
			defineWebSurface({
				hostVersion: '1.0.0',
				slots: { panel: { kind: 'owned', title: 'Panel' } },
				scopes: {},
				capabilities: {
					'bad.read': {
						kind: 'read',
						scopes: ['missing:read'],
						input: { type: 'object' },
						output: { type: 'object' },
					},
				},
			}),
		).rejects.toThrow(/surface-unknown-scope/);

		await expect(
			defineWebSurface({
				hostVersion: '1.0.0',
				slots: { panel: { kind: 'owned', title: 'Panel' } },
				scopes: { 'items:write': { title: 'Write items' } },
				capabilities: {
					'items.update': {
						kind: 'write',
						scopes: ['items:write'],
						input: { type: 'object', properties: { id: { type: 'string' } } },
						output: { type: 'object' },
						binding: {
							undo: {
								capability: 'nonexistent.write',
								input: { id: { input: 'id' } },
							},
						},
					},
				},
			}),
		).rejects.toThrow(/surface-invalid-undo/);
	});

	it('builds the canonical demo board surface with subscribable read, precondition undo, and AI capability', async () => {
		const surface = await createDemoBoardSurface();
		expect(surface.host).toBe('web');
		expect(surface.audiences).toEqual(['viewer', 'member', 'admin']);
		expect(Object.keys(surface.slots).sort()).toEqual(['board.header', 'board.sidebar', 'workspace.panel']);
		expect(surface.capabilities['tasks.list']?.subscription).toEqual({
			modes: ['snapshot', 'patch', 'invalidate'],
			minIntervalMs: 50,
		});
		expect(surface.capabilities['tasks.update_status']?.binding).toHaveProperty('undo.precondition.capability', 'tasks.get');
		expect(surface.capabilities['ai.summarize_tasks']?.guards).toMatchObject({
			userActivation: true,
			previewable: false,
		});

		const guide = webHostGuide(surface);
		expect(guide.notes).toContain('tasks.list');
		expect(guide.notes).toContain('ai.summarize_tasks');
		expect(guide.notes).toContain('tasks.update_status');
		expect(webA2UIFormat.host).toBe('web');
	});

	it('computes usableWebScopes across single and multiple viewer roles', async () => {
		const surface = await createDemoBoardSurface();
		const viewerScopes = usableWebScopes(surface, ['viewer'], ['tasks:read', 'tasks:write', 'ai.triage:read']);
		expect(viewerScopes).toEqual({
			'tasks:read': true,
			'tasks:write': false,
			'ai.triage:read': false,
		});

		const multiRoleScopes = usableWebScopes(surface, ['viewer', 'member'], ['tasks:read', 'tasks:write', 'ai.triage:read']);
		expect(multiRoleScopes).toEqual({
			'tasks:read': true,
			'tasks:write': true,
			'ai.triage:read': true,
		});
	});

	it('generates deterministic canonical surface JSON with trailing newline', async () => {
		const json1 = await generateDemoSurfaceJson();
		const json2 = await generateDemoSurfaceJson();
		expect(json1).toBe(json2);
		expect(json1.endsWith('\n')).toBe(true);
		const parsed = JSON.parse(json1) as { host: string; hash: string };
		expect(parsed.host).toBe('web');
		expect(parsed.hash).toMatch(/^sha256:[0-9a-f]{64}$/);

		// Ensure temp dir helper test cleans up
		const dir = await mkdtemp(join(tmpdir(), 'graft-web-surface-'));
		await rm(dir, { recursive: true, force: true });
	});
});
