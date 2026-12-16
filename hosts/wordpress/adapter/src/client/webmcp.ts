/**
 * WebMCP registration for Tools → Customizations (navigator.modelContext).
 *
 * When a browser exposes `navigator.modelContext`, Graft registers its
 * surface inspection, customization listing, spec drafting, and compile/verify
 * tools so a user's browser agent can author customizations on their behalf.
 *
 * Approval is intentionally NOT registered as a WebMCP tool: granting scopes
 * and activating customizations stays a human click on the screen.
 */

import type { Surface } from '@swissspidy/graft-core';

export interface WebMcpTool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	execute: (input: Record<string, unknown>) => Promise<unknown>;
}

export interface ModelContext {
	registerTool?: (tool: WebMcpTool) => void;
	unregisterTool?: (name: string) => void;
}

export interface WebMcpHandlers {
	surface: Surface;
	listCustomizations: () => Promise<unknown>;
	draftSpec: (request: string) => Promise<unknown>;
	saveAndBuildSpec: (source: string) => Promise<unknown>;
}

export function registerGraftWebMcp(handlers: WebMcpHandlers, modelContext?: ModelContext | null): () => void {
	const ctx = modelContext ?? (typeof navigator !== 'undefined' ? (navigator as Navigator & { modelContext?: ModelContext }).modelContext : undefined);
	if (!ctx?.registerTool) {
		return () => {};
	}

	const tools: WebMcpTool[] = [
		{
			name: 'graft_describe_surface',
			description: 'Return the WordPress site Graft surface: slots, capabilities, permission scopes, audiences, and trigger bounds.',
			inputSchema: { type: 'object', properties: {}, additionalProperties: false },
			execute: async () => ({
				host: handlers.surface.host,
				hostVersion: handlers.surface.hostVersion,
				hash: handlers.surface.hash,
				slots: handlers.surface.slots,
				capabilities: handlers.surface.capabilities,
				scopes: handlers.surface.scopes,
				audiences: handlers.surface.audiences,
				triggers: handlers.surface.triggers,
			}),
		},
		{
			name: 'graft_list_customizations',
			description: 'List existing Graft customizations on this site with their versions, lifecycle states, and permissions.',
			inputSchema: { type: 'object', properties: {}, additionalProperties: false },
			execute: async () => handlers.listCustomizations(),
		},
		{
			name: 'graft_draft_spec',
			description: 'Draft a valid Graft Markdown spec from a plain-English request describing the customization.',
			inputSchema: {
				type: 'object',
				properties: {
					request: { type: 'string', minLength: 1, description: 'Plain-English description of what the customization should do.' },
				},
				required: ['request'],
				additionalProperties: false,
			},
			execute: async (input) => handlers.draftSpec(String(input.request ?? '')),
		},
		{
			name: 'graft_compile_and_verify',
			description: 'Validate, compile, sandbox-verify, and save a Graft Markdown spec as a draft awaiting human approval.',
			inputSchema: {
				type: 'object',
				properties: {
					source: { type: 'string', minLength: 1, description: 'Full Graft Markdown spec with YAML frontmatter and acceptance criteria.' },
				},
				required: ['source'],
				additionalProperties: false,
			},
			execute: async (input) => handlers.saveAndBuildSpec(String(input.source ?? '')),
		},
	];

	for (const tool of tools) {
		ctx.registerTool(tool);
	}

	return () => {
		for (const tool of tools) {
			ctx.unregisterTool?.(tool.name);
		}
	};
}
