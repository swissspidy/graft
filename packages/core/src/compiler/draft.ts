import { validateSpec } from '../spec/validate.ts';
import type { Spec } from '../spec/types.ts';
import type { Surface } from '../surface/types.ts';
import type { ModelClient } from './types.ts';

export interface DraftSpecOptions {
	/** Plain-language description of the customization the author wants. */
	request: string;
	surface: Surface;
	model: ModelClient;
	/** Whether the customization is site-wide ('org') or personal ('user'). */
	scope?: 'org' | 'user';
	/** The author's roles on the host (checked when scope is 'user' so the audience includes them). */
	roles?: string[];
	/** Maximum generation attempts. Default 2. */
	maxAttempts?: number;
}

export type DraftSpecResult =
	| {
			ok: true;
			spec: string;
			parsed: Spec;
			questions: string[];
			model: string;
	  }
	| {
			ok: false;
			errors: string[];
			spec?: string;
			questions?: string[];
			model?: string;
	  };

const DRAFT_SCHEMA: Record<string, unknown> = {
	type: 'object',
	required: ['spec', 'questions'],
	additionalProperties: false,
	properties: {
		spec: {
			type: 'string',
			description: 'Complete Graft spec in Markdown with YAML frontmatter and objective {#id} acceptance criteria.',
		},
		questions: {
			type: 'array',
			items: { type: 'string' },
			description: 'Clarifying questions if the request is ambiguous or has subjective requirements; empty array when clear.',
		},
	},
};

function json(value: unknown): string {
	return JSON.stringify(value);
}

/** Describes the entire surface for drafting a new spec: slots, capabilities, scopes, audiences, triggers and content model. */
export function describeSurfaceForDraft(surface: Surface): string {
	const lines: string[] = [`Host: ${surface.host} ${surface.hostVersion}`];

	lines.push('\nSlots (choose one for mount.slot):');
	for (const [id, slot] of Object.entries(surface.slots)) {
		const status = slot.deprecated ? ` [deprecated${slot.successor ? `, use "${slot.successor}"` : ''}]` : '';
		lines.push(`- ${id} (${slot.kind})${status}: ${slot.description ?? slot.title}`);
		if (slot.options !== undefined) {
			lines.push(`  mount options schema: ${json(slot.options)}`);
		}
		if (slot.provides !== undefined) {
			lines.push(`  provides: ${json(slot.provides)}`);
		}
	}

	lines.push('\nCapabilities:');
	for (const [name, capability] of Object.entries(surface.capabilities)) {
		lines.push(`- ${name} (${capability.kind}, scopes ${capability.scopes.join(', ')}): ${capability.description ?? ''}`);
	}

	lines.push('\nPermission scopes (list only what the customization needs in permissions):');
	for (const [name, scope] of Object.entries(surface.scopes)) {
		lines.push(`- ${name}: ${scope.title}`);
	}

	if (surface.audiences && surface.audiences.length > 0) {
		lines.push(`\nAudiences (roles): ${surface.audiences.join(', ')}`);
	}

	if (surface.triggers) {
		const host = surface.triggers;
		lines.push(`\nTriggers (optional, only if the request asks for background or event-driven automation; minInterval ${host.minInterval}s, maxPerRun ${host.maxPerRun}):`);
		lines.push(`  trigger capabilities: ${host.capabilities.join(', ') || 'none'}`);
		for (const [name, event] of Object.entries(host.events)) {
			lines.push(`  - event ${name}: ${event.title}${event.description ? ` — ${event.description}` : ''}`);
		}
	}

	if (surface.model) {
		lines.push("\nThe host's content model:", json(surface.model));
	}

	return lines.join('\n');
}

function draftSystem(surface: Surface, scope?: 'org' | 'user', roles?: string[]): string {
	const rules = [
		'You draft Graft customization specs from a plain-language request.',
		`Output a JSON object with:
- "spec": a complete Graft Markdown spec with YAML frontmatter between --- lines and a Markdown body.
- "questions": an array of short clarifying questions if the request is ambiguous or asks for subjective things ("looks clean", "feels fast"); use [] when the request is clear.`,
		`Spec format:
- YAML frontmatter keys (and no others):
  - graft: 1
  - id: lowercase kebab-case slug (2-63 chars, e.g. "review-queue")
  - host: "${surface.host}"
  - mount: { slot: "<slot id>", ...slot options matching the slot's mount options schema }
  - audience: optional array of roles from the surface
  - permissions: array of scopes from the surface, minimal for what the spec asks
  - triggers: optional object of scheduled or event triggers (only when the request asks for automation without a viewer)
- Markdown body:
  - # <Title>
  - One short paragraph describing what the customization does.
  - ## Acceptance criteria
  - Bullet list of concrete, objectively checkable criteria, each ending with a stable kebab-case id like {#open-only}.
  - Never write subjective criteria ("looks clean", "is fast", "easy to use"). Turn them into observable behavior or put a question in "questions".
  - Optional ## Out of scope section.`,
	];
	if (scope === 'user') {
		const roleNote =
			roles && roles.length > 0
				? `The author's roles are: ${roles.join(', ')}. Include at least one of those roles in "audience" (or omit "audience").`
				: 'Omit "audience" or include a role the author has.';
		rules.push(
			`This is a personal customization (stored with scope: user by the host; do NOT add a "scope" key to the YAML frontmatter). ${roleNote} Prefer read-only permissions and no triggers unless the request asks for changes or automation.`,
		);
	}
	rules.push(describeSurfaceForDraft(surface));
	return rules.join('\n\n');
}

function draftPrompt(request: string, feedback: string[]): string {
	const lines = ['Draft a valid Graft spec for this request:', '', request.trim()];
	if (feedback.length > 0) {
		lines.push('', 'Your previous draft had validation errors:', ...feedback.map((error) => `- ${error}`), 'Fix every error and return a valid spec.');
	}
	return lines.join('\n');
}

function extractQuestions(output: unknown): string[] {
	const raw = (output as { questions?: unknown } | null)?.questions;
	if (!Array.isArray(raw)) {
		return [];
	}
	return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/**
 * Turns a plain-language request into a validated Graft Markdown spec using
 * the target host's surface. Retries when the draft fails spec validation,
 * feeding the diagnostics back to the model.
 */
export async function draftSpec(options: DraftSpecOptions): Promise<DraftSpecResult> {
	const { request, surface, model, scope, roles } = options;
	const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
	const system = draftSystem(surface, scope, roles);

	let feedback: string[] = [];
	let lastErrors: string[] = [];
	let lastSpec: string | undefined;
	let lastQuestions: string[] | undefined;
	let lastModel: string | undefined;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const response = await model.generate({
			purpose: 'draft',
			system,
			prompt: draftPrompt(request, feedback),
			schema: DRAFT_SCHEMA,
		});
		lastModel = response.model;
		const output = response.output;
		const questions = extractQuestions(output);
		lastQuestions = questions;

		const spec = typeof (output as { spec?: unknown } | null)?.spec === 'string' ? (output as { spec: string }).spec : undefined;
		if (!spec || spec.trim() === '') {
			lastErrors = ['The model did not return a spec string.'];
			feedback = lastErrors;
			continue;
		}
		lastSpec = spec;

		const validation = validateSpec(spec, { surface });
		const errors = validation.diagnostics
			.filter((d) => d.severity === 'error')
			.map((d) => (d.path ? `${d.path}: ${d.message}` : d.message));

		if (validation.ok && validation.spec && scope === 'user' && roles && roles.length > 0) {
			const audience = validation.spec.manifest.audience ?? [];
			if (audience.length > 0 && !audience.some((role) => roles.includes(role))) {
				errors.push(
					`This customization is personal (scope: user), so its audience (${audience.join(', ')}) must include at least one of the author's roles (${roles.join(', ')}) or be omitted.`,
				);
			}
		}

		if (errors.length === 0 && validation.spec) {
			return {
				ok: true,
				spec,
				parsed: validation.spec,
				questions,
				model: response.model,
			};
		}

		lastErrors = errors.length > 0 ? errors : ['The drafted spec did not validate.'];
		feedback = lastErrors;
	}

	return {
		ok: false,
		errors: lastErrors,
		...(lastSpec !== undefined ? { spec: lastSpec } : {}),
		...(lastQuestions !== undefined ? { questions: lastQuestions } : {}),
		...(lastModel !== undefined ? { model: lastModel } : {}),
	};
}
