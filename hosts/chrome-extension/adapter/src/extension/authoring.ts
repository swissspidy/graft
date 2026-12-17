import {
	compileSpec,
	createBundle,
	hashSpec,
	validateSpec,
	type CompileEvent,
	type CustomizationBundle,
	type ModelClient,
	type Surface,
	type Verification,
} from '@swissspidy/graft-core';
import { chromeHostGuide } from '../host/guide.ts';
import { verifyInChrome } from '../node/chrome-sandbox.ts';
import type { AuthoringConfig, AuthoringProvider } from './messages.ts';
import '../host/a2ui.ts';

/**
 * In-extension authoring for `host: chrome`:
 * - Creates a browser-safe `ModelClient` using `fetch` (Gemini, Anthropic, or OpenAI).
 * - Drafts a Markdown spec from a plain-English description using the Chrome surface.
 * - Compiles and verifies a spec in-browser using the in-memory Chrome sandbox,
 *   returning a verified `CustomizationBundle` ready to install (unapproved).
 */

export const DEFAULT_MODELS: Record<AuthoringProvider, string> = {
	gemini: 'gemini-2.5-pro',
	anthropic: 'claude-sonnet-4-6',
	openai: 'gpt-4o',
};

export const STARTER_SPEC = `---
graft: 1
id: my-browser-tool
host: chrome
mount:
  slot: side-panel
  title: My browser tool
permissions:
  - tabs:read
---
# My browser tool

## What it does
Lists your open tabs in the side panel.

## Acceptance criteria
- Shows the title of each open tab.
- Shows a message when there are no open tabs.
`;

const DRAFT_SCHEMA: Record<string, unknown> = {
	type: 'object',
	properties: {
		markdown: {
			type: 'string',
			description: 'Complete Graft Markdown spec with YAML frontmatter, title, What it does, and objectively checkable Acceptance criteria.',
		},
	},
	required: ['markdown'],
	additionalProperties: false,
};

/** Creates a browser-safe ModelClient for the configured provider. */
export function createBrowserModel(config: AuthoringConfig, fetchFn: typeof globalThis.fetch = globalThis.fetch): ModelClient {
	const apiKey = config.apiKey.trim();
	if (!apiKey) {
		throw new Error('Configure an API key in Provider settings before drafting or compiling.');
	}
	const model = config.model.trim() || DEFAULT_MODELS[config.provider];

	if (config.provider === 'anthropic') {
		return {
			async generate({ system, prompt, schema }) {
				const response = await fetchFn('https://api.anthropic.com/v1/messages', {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						'x-api-key': apiKey,
						'anthropic-version': '2023-06-01',
						'anthropic-dangerous-direct-browser-access': 'true',
					},
					body: JSON.stringify({
						model,
						max_tokens: 64000,
						system,
						messages: [{ role: 'user', content: prompt }],
						output_config: { format: { type: 'json_schema', schema } },
					}),
				});
				if (!response.ok) {
					const text = await response.text().catch(() => '');
					throw new Error(`Anthropic API ${response.status}: ${text.slice(0, 300)}`);
				}
				const payload = (await response.json()) as {
					model?: string;
					stop_reason?: string;
					content?: Array<{ type: string; text?: string }>;
				};
				if (payload.stop_reason === 'max_tokens') {
					throw new Error('Anthropic ran out of output tokens before finishing.');
				}
				const text = (payload.content ?? [])
					.filter((b) => b.type === 'text' && typeof b.text === 'string')
					.map((b) => b.text!)
					.join('');
				if (!text.trim()) {
					throw new Error('Anthropic returned an empty response.');
				}
				return { output: JSON.parse(text) as unknown, model: payload.model ?? model };
			},
		};
	}

	const endpoint =
		config.provider === 'openai'
			? 'https://api.openai.com/v1/chat/completions'
			: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
	const maxTokens = config.provider === 'openai' ? 16384 : 65536;

	return {
		async generate({ purpose, system, prompt, schema }) {
			const response = await fetchFn(endpoint, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify({
					model,
					max_tokens: maxTokens,
					messages: [
						{ role: 'system', content: system },
						{ role: 'user', content: prompt },
					],
					response_format: {
						type: 'json_schema',
						json_schema: {
							name: `graft_${purpose}`,
							strict: true,
							schema,
						},
					},
				}),
			});
			if (!response.ok) {
				const text = await response.text().catch(() => '');
				throw new Error(`${config.provider === 'openai' ? 'OpenAI' : 'Gemini'} API ${response.status}: ${text.slice(0, 300)}`);
			}
			const payload = (await response.json()) as {
				model?: string;
				choices?: Array<{ finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }>;
			};
			const choice = payload.choices?.[0];
			if (choice?.message?.refusal) {
				throw new Error(`The model declined: ${choice.message.refusal}`);
			}
			if (choice?.finish_reason === 'length') {
				throw new Error('The model ran out of output tokens before finishing.');
			}
			if (choice?.finish_reason && choice.finish_reason !== 'stop') {
				throw new Error(`The model stopped early (${choice.finish_reason}).`);
			}
			const text = choice?.message?.content ?? '';
			if (!text.trim()) {
				throw new Error('The model returned an empty response.');
			}
			return { output: JSON.parse(text) as unknown, model: payload.model ?? model };
		},
	};
}

/** Plain-language summary of a surface's slots, scopes, capabilities, and trigger events. */
export function summarizeSurface(surface: Surface): string {
	const lines: string[] = [`Host: ${surface.host} (${surface.hostVersion})`];
	lines.push('Slots:');
	for (const [id, slot] of Object.entries(surface.slots)) {
		lines.push(`- ${id} (${slot.kind}): ${slot.title}${slot.description ? ` — ${slot.description}` : ''}`);
	}
	lines.push('Scopes:');
	for (const [id, scope] of Object.entries(surface.scopes)) {
		lines.push(`- ${id}: ${scope.title}`);
	}
	lines.push('Capabilities:');
	for (const [id, cap] of Object.entries(surface.capabilities)) {
		lines.push(`- ${id} [${cap.kind}, scopes: ${cap.scopes.join(', ')}]: ${cap.description ?? ''}`);
	}
	if (surface.triggers) {
		lines.push(`Triggers (capabilities: ${surface.triggers.capabilities.join(', ')}):`);
		for (const [id, ev] of Object.entries(surface.triggers.events)) {
			lines.push(`- event ${id}: ${ev.title}${ev.description ? ` — ${ev.description}` : ''}`);
		}
	}
	return lines.join('\n');
}

/** Drafts a Graft Markdown spec for `host: chrome` from a plain-English description. */
export async function draftSpecFromDescription(description: string, surface: Surface, model: ModelClient): Promise<string> {
	const trimmed = description.trim();
	if (!trimmed) {
		throw new Error('Describe what you want the customization to do first.');
	}
	const system = [
		'You write Graft customization specs in Markdown for the Chrome browser host (`host: chrome`).',
		'Return a JSON object `{ "markdown": "..." }` with a valid Graft Markdown spec.',
		'Frontmatter format:',
		'```yaml',
		'---',
		'graft: 1',
		'id: lowercase-kebab-id',
		'host: chrome',
		'mount:',
		'  slot: side-panel',
		'  title: Short title',
		'permissions:',
		'  - <only the scopes needed>',
		'---',
		'```',
		'Body must include `# <Title>`, `## What it does`, and `## Acceptance criteria` with bulleted, concrete, objectively verifiable criteria (never vague criteria like "looks clean").',
		'Only use slots, scopes, capabilities, and trigger events declared on this surface:',
		summarizeSurface(surface),
	].join('\n\n');

	const response = await model.generate({
		purpose: 'checks',
		system,
		prompt: `Draft a Graft spec for: ${trimmed}`,
		schema: DRAFT_SCHEMA,
	});
	const output = response.output as { markdown?: unknown } | null;
	if (!output || typeof output.markdown !== 'string' || !output.markdown.trim()) {
		throw new Error('The model did not return a Markdown spec.');
	}
	return output.markdown.trim();
}

export interface CompileInBrowserResult {
	ok: boolean;
	bundle?: CustomizationBundle;
	verification?: Verification;
	unverifiable?: Array<{ criterion: string; reason: string }>;
	problems: string[];
}

/** Compiles a `host: chrome` spec and verifies it in the in-memory Chrome sandbox. */
export async function compileAndVerifyChromeSpec(options: {
	source: string;
	surface: Surface;
	model: ModelClient;
	onEvent?: (event: CompileEvent) => void;
}): Promise<CompileInBrowserResult> {
	const { source, surface, model, onEvent } = options;
	const validation = validateSpec(source, { surface });
	if (!validation.ok || !validation.spec) {
		return {
			ok: false,
			problems: validation.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message),
		};
	}
	const spec = validation.spec;
	const specHash = await hashSpec(source);
	const problems: string[] = [];
	let lastVerification: Verification | undefined;

	const result = await compileSpec({
		spec,
		specHash,
		surface,
		model,
		host: chromeHostGuide,
		onEvent: (event) => {
			if (event.type === 'rejected') {
				problems.splice(0, problems.length, ...event.problems);
			}
			onEvent?.(event);
		},
		verify: async (build) => {
			const [verification] = await verifyInChrome([{ build, spec, surface }]);
			lastVerification = verification!;
			return verification!;
		},
	});

	if (result.unverifiable?.length) {
		return {
			ok: false,
			unverifiable: result.unverifiable,
			problems: result.unverifiable.map((u) => `"${u.criterion}": ${u.reason}`),
		};
	}
	if (!result.ok || !result.build || !lastVerification?.passed) {
		return {
			ok: false,
			problems: problems.length > 0 ? problems : ['Compilation or verification failed.'],
		};
	}

	const bundle = await createBundle(source, spec, [{ build: result.build, verification: lastVerification }]);
	return { ok: true, bundle, verification: lastVerification, problems: [] };
}
