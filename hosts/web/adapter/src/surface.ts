import {
	hashSurface,
	undoProblems,
	validateSurface,
	type Capability,
	type Migration,
	type Scope,
	type Slot,
	type Surface,
	type SurfaceEnvironment,
	type SurfaceTriggers,
} from '@swissspidy/graft-core';
import { createCan } from '@swissspidy/graft-core/runtime';

/** Host identifier for the standalone embeddable web-app host. */
export const WEB_HOST = 'web';

export interface WebSurfaceConfig {
	hostVersion: string;
	slots: Record<string, Slot>;
	capabilities: Record<string, Capability>;
	scopes: Record<string, Scope>;
	audiences?: string[];
	migrations?: Migration[];
	model?: Record<string, unknown>;
	triggers?: SurfaceTriggers;
	environment?: SurfaceEnvironment;
	fingerprint?: string;
	previous?: string;
}

/**
 * Defines, content-hashes, and validates a `host: 'web'` surface.
 * Omits undefined optional fields to preserve canonical surface hashes.
 */
export async function defineWebSurface(config: WebSurfaceConfig): Promise<Surface> {
	const base: Surface = {
		graft: 1,
		host: WEB_HOST,
		hostVersion: config.hostVersion,
		slots: config.slots,
		capabilities: config.capabilities,
		scopes: config.scopes,
		...(config.audiences !== undefined ? { audiences: config.audiences } : {}),
		...(config.migrations !== undefined ? { migrations: config.migrations } : {}),
		...(config.model !== undefined ? { model: config.model } : {}),
		...(config.triggers !== undefined ? { triggers: config.triggers } : {}),
		...(config.environment !== undefined ? { environment: config.environment } : {}),
		...(config.fingerprint !== undefined ? { fingerprint: config.fingerprint } : {}),
		...(config.previous !== undefined ? { previous: config.previous } : {}),
	};

	const hash = await hashSurface(base);
	const surface: Surface = { ...base, hash };

	const validation = await validateSurface(surface);
	const errors = validation.diagnostics.filter((d) => d.severity === 'error');
	const undoErrors = undoProblems(surface.capabilities);
	if (!validation.ok || errors.length > 0 || undoErrors.length > 0) {
		const messages = [
			...errors.map((d) => `[${d.code}] ${d.path ? `${d.path}: ` : ''}${d.message}`),
			...undoErrors.map((msg) => `[surface-invalid-undo] ${msg}`),
		];
		throw new Error(`Invalid web surface:\n- ${messages.join('\n- ')}`);
	}

	return surface;
}

/**
 * Computes which scopes are usable by a viewer with `viewerRoles` under a
 * customization's `granted` scopes. A scope is usable when declared on the
 * surface, included in `granted`, and (if `scope.host` specifies roles) at
 * least one of `viewerRoles` matches `scope.host`.
 */
export function usableWebScopes(
	surface: Surface,
	viewerRoles: readonly string[] | undefined,
	granted: readonly string[] | null,
	scopes: readonly string[] = Object.keys(surface.scopes),
): Record<string, boolean> {
	const grantSet = new Set(granted ?? []);
	const roleSet = new Set(viewerRoles ?? []);
	const out: Record<string, boolean> = Object.create(null);
	for (const scope of scopes) {
		const declared = Object.hasOwn(surface.scopes, scope) ? surface.scopes[scope] : undefined;
		if (!declared || !grantSet.has(scope)) {
			out[scope] = false;
			continue;
		}
		if (declared.host === undefined) {
			out[scope] = true;
			continue;
		}
		out[scope] = declared.host.some((role) => roleSet.has(role));
	}
	return out;
}

/** Builds a Graft `$can` evaluator from a surface, viewer roles, and granted scopes. */
export function createWebCan(surface: Surface, viewerRoles: readonly string[] | undefined, granted: readonly string[] | null) {
	return createCan(usableWebScopes(surface, viewerRoles, granted));
}

/**
 * Canonical Team Board demo `Surface` showcasing:
 * - extension slots (`board.sidebar` with `provides`, `board.header`) and owned slot (`workspace.panel`)
 * - role-mapped scopes (`viewer`, `member`, `admin`)
 * - WS2 subscribable read capability (`tasks.list`)
 * - WS1 conflict-aware undo with precondition (`tasks.update_status` + `tasks.get`)
 * - zero-spend AI-gated capability (`ai.summarize_tasks` with `userActivation`, `cooldownMs`, `rateLimit`, `previewable: false`, `binding.ai: true`)
 */
export async function createDemoBoardSurface(): Promise<Surface> {
	const taskSchema = {
		type: 'object',
		properties: {
			id: { type: 'string' },
			title: { type: 'string' },
			status: { type: 'string', enum: ['open', 'in_progress', 'done'] },
			priority: { type: 'string', enum: ['low', 'medium', 'high'] },
			assignee: { type: 'string' },
		},
		required: ['id', 'title', 'status'],
		additionalProperties: false,
	};

	return defineWebSurface({
		hostVersion: '1.0.0',
		audiences: ['viewer', 'member', 'admin'],
		slots: {
			'board.sidebar': {
				kind: 'extension',
				title: 'Board sidebar',
				description: 'Sidebar mounted next to the task board.',
				provides: {
					type: 'object',
					properties: {
						board: {
							type: 'object',
							properties: {
								id: { type: 'string' },
							},
							required: ['id'],
							additionalProperties: false,
						},
					},
					required: ['board'],
					additionalProperties: false,
				},
			},
			'board.header': {
				kind: 'extension',
				title: 'Board header',
				description: 'Header bar above the task board.',
			},
			'workspace.panel': {
				kind: 'owned',
				title: 'Workspace panel',
				description: 'Dedicated panel in the workspace for triage and summaries.',
			},
		},
		scopes: {
			'tasks:read': {
				title: 'Read tasks on the board',
				host: ['viewer', 'member', 'admin'],
			},
			'tasks:write': {
				title: 'Create and update tasks on the board',
				host: ['member', 'admin'],
			},
			'ai.triage:read': {
				title: 'Summarize tasks with AI (explicitly enabled)',
				host: ['member', 'admin'],
			},
		},
		capabilities: {
			'tasks.list': {
				kind: 'read',
				description: 'List tasks on the board with optional status filter.',
				scopes: ['tasks:read'],
				subscription: {
					modes: ['snapshot', 'patch', 'invalidate'],
					minIntervalMs: 50,
				},
				input: {
					type: 'object',
					properties: {
						boardId: { type: 'string' },
						status: { type: 'string', enum: ['open', 'in_progress', 'done'] },
					},
					additionalProperties: false,
				},
				output: {
					type: 'object',
					properties: {
						tasks: {
							type: 'array',
							items: taskSchema,
						},
					},
					required: ['tasks'],
					additionalProperties: false,
				},
			},
			'tasks.get': {
				kind: 'read',
				description: 'Fetch a single task by id.',
				scopes: ['tasks:read'],
				input: {
					type: 'object',
					properties: {
						id: { type: 'string', minLength: 1 },
					},
					required: ['id'],
					additionalProperties: false,
				},
				output: taskSchema,
			},
			'tasks.create': {
				kind: 'write',
				description: 'Create a new task on the board.',
				scopes: ['tasks:write'],
				input: {
					type: 'object',
					properties: {
						title: { type: 'string', minLength: 1 },
						priority: { type: 'string', enum: ['low', 'medium', 'high'] },
						assignee: { type: 'string' },
					},
					required: ['title'],
					additionalProperties: false,
				},
				output: taskSchema,
			},
			'tasks.update_status': {
				kind: 'write',
				description: 'Update a task status and return the previous status for conflict-aware undo.',
				scopes: ['tasks:write'],
				input: {
					type: 'object',
					properties: {
						id: { type: 'string', minLength: 1 },
						status: { type: 'string', enum: ['open', 'in_progress', 'done'] },
					},
					required: ['id', 'status'],
					additionalProperties: false,
				},
				output: {
					type: 'object',
					properties: {
						id: { type: 'string' },
						status: { type: 'string', enum: ['open', 'in_progress', 'done'] },
						previous_status: { type: 'string', enum: ['open', 'in_progress', 'done'] },
					},
					required: ['id', 'status', 'previous_status'],
					additionalProperties: false,
				},
				binding: {
					undo: {
						capability: 'tasks.update_status',
						input: {
							id: { input: 'id' },
							status: { output: '/previous_status' },
						},
						precondition: {
							capability: 'tasks.get',
							input: {
								id: { input: 'id' },
							},
							pointer: '/status',
							expect: { input: 'status' },
							mode: 'equals',
						},
					},
				},
			},
			'ai.summarize_tasks': {
				kind: 'read',
				description: 'Summarize open tasks with AI (requires explicit AI allowance and direct user click).',
				scopes: ['ai.triage:read'],
				guards: {
					userActivation: true,
					cooldownMs: 1000,
					rateLimit: { maxCalls: 5, windowMs: 60000 },
					previewable: false,
				},
				binding: {
					ai: true,
				},
				input: {
					type: 'object',
					properties: {
						focus: { type: 'string' },
					},
					additionalProperties: false,
				},
				output: {
					type: 'object',
					properties: {
						summary: { type: 'string' },
						count: { type: 'integer', minimum: 0 },
						generatedAt: { type: 'string' },
					},
					required: ['summary', 'count'],
					additionalProperties: false,
				},
			},
		},
	});
}
