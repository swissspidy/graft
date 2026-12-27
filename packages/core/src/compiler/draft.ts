import { parseSpec } from '../spec/parse.ts';
import { validateSpec } from '../spec/validate.ts';
import type { Spec } from '../spec/types.ts';
import type { Surface } from '../surface/types.ts';
import type { ModelClient } from './types.ts';

/** A structured clarifying question with optional suggested answers and freeform support. */
export interface ClarifyingQuestion {
	/** Short stable kebab-case identifier (e.g. "status-filter", "limit"). */
	id: string;
	/** The clarifying question shown to the author. */
	question: string;
	/** Concrete suggested answers the author can pick from. */
	options?: string[];
	/** Whether the author may select more than one option. Defaults to false (single choice). */
	multiple?: boolean;
	/** Whether a freeform text input is also offered. Defaults to true. */
	allowFreeform?: boolean;
	/** Optional placeholder text for the freeform input. */
	placeholder?: string;
}

/** An author's answer to a clarifying question, fed back into a follow-up draft. */
export interface DraftAnswer {
	question: string;
	answer: string;
}

/** Host screen context where the author initiated customization (ADR 0022). */
export interface DraftContext {
	/** Preferred mount slot id from the host screen (e.g. "dashboard.widget"). */
	slot?: string;
	/** Optional slot mount options implied by the host screen (e.g. { post_type: "event" }). */
	mountOptions?: Record<string, unknown>;
	/** Short plain-language label of the screen the author started on (e.g. "Dashboard"). */
	screen?: string;
}

export interface DraftSpecOptions {
	/** Plain-language description of the customization the author wants. */
	request: string;
	surface: Surface;
	model: ModelClient;
	/** Whether the customization is site-wide ('org') or personal ('user'). */
	scope?: 'org' | 'user';
	/** The author's roles on the host (checked when scope is 'user' so the audience includes them). */
	roles?: string[];
	/** Optional host screen context where authoring was started. */
	context?: DraftContext;
	/** Answers to clarifying questions from a previous draft turn. */
	answers?: DraftAnswer[];
	/** The previously drafted spec source, when refining it with clarifying answers. */
	previousSpec?: string;
	/** Maximum generation attempts. Default 2. */
	maxAttempts?: number;
}

export type DraftSpecResult =
	| {
			ok: true;
			spec: string;
			parsed: Spec;
			/** Plain question strings (kept for compatibility). */
			questions: string[];
			/** Structured clarifying questions with suggested options for interactive UI controls. */
			clarifyingQuestions: ClarifyingQuestion[];
			model: string;
	  }
	| {
			ok: false;
			errors: string[];
			spec?: string;
			questions?: string[];
			clarifyingQuestions?: ClarifyingQuestion[];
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
			description: 'Clarifying questions if the request is ambiguous or has subjective requirements; empty array when clear. Include concrete suggested options whenever helpful.',
			items: {
				type: 'object',
				required: ['id', 'question', 'options', 'multiple', 'allowFreeform', 'placeholder'],
				additionalProperties: false,
				properties: {
					id: {
						type: 'string',
						description: 'Short kebab-case identifier (e.g. "limit", "columns", "audience").',
					},
					question: {
						type: 'string',
						description: 'Short, specific clarifying question.',
					},
					options: {
						type: 'array',
						items: { type: 'string' },
						description: '2 to 5 concrete suggested answers the author can pick from, or an empty array for purely open-ended questions.',
					},
					multiple: {
						type: 'boolean',
						description: 'True when the author may select more than one option, false for a single choice or open-ended question.',
					},
					allowFreeform: {
						type: 'boolean',
						description: 'Whether to also show a freeform text field (use true unless choices are strictly closed).',
					},
					placeholder: {
						type: 'string',
						description: 'Optional short placeholder for the freeform input, or an empty string.',
					},
				},
			},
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
- "questions": an array of short clarifying question objects if the request is ambiguous or asks for subjective things ("looks clean", "feels fast"); use [] when the request is clear. Whenever there are sensible choices (e.g. which roles, how many items, which columns, which actions), provide 2-5 concise strings in "options" so the UI can render selectable controls alongside a freeform input.`,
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

function describeDraftContext(surface: Surface, context?: DraftContext): string | undefined {
	if (!context) {
		return undefined;
	}
	const parts: string[] = [];
	const screen = context.screen?.trim();
	const slot = context.slot && Object.prototype.hasOwnProperty.call(surface.slots, context.slot) ? context.slot : undefined;
	if (screen) {
		parts.push(`The author opened customization from "${screen}".`);
	}
	if (slot) {
		const slotTitle = surface.slots[slot]?.title;
		const label = slotTitle ? `"${slot}" (${slotTitle})` : `"${slot}"`;
		parts.push(`Target mount.slot ${label} unless the request explicitly asks for a different location.`);
		if (context.mountOptions && Object.keys(context.mountOptions).length > 0) {
			parts.push(`Default mount options for this screen: ${json(context.mountOptions)}.`);
		}
	}
	return parts.length > 0 ? parts.join(' ') : undefined;
}

function draftPrompt(
	request: string,
	feedback: string[],
	answers?: DraftAnswer[],
	previousSpec?: string,
	previousId?: string,
	contextNote?: string,
): string {
	const lines = ['Draft a valid Graft spec for this request:', '', request.trim()];
	if (contextNote) {
		lines.push('', `Authoring context: ${contextNote}`);
	}
	if (previousSpec && previousSpec.trim()) {
		lines.push('', 'Previous draft spec to refine:', '', previousSpec.trim());
		if (previousId && (!answers || answers.length === 0)) {
			lines.push('', `Update this spec for the request above. Keep the same frontmatter id ("${previousId}").`);
		}
	}
	if (answers && answers.length > 0) {
		lines.push(
			'',
			'The author answered your clarifying questions:',
			...answers.map((entry) => `- ${entry.question}: ${entry.answer}`),
			previousId
				? `Update the spec to incorporate every answer. Keep the same frontmatter id ("${previousId}"). Only return new questions if something important is still ambiguous.`
				: 'Update the spec to incorporate every answer. Only return new questions if something important is still ambiguous.',
		);
	}
	if (feedback.length > 0) {
		lines.push('', 'Your previous draft had validation errors:', ...feedback.map((error) => `- ${error}`), 'Fix every error and return a valid spec.');
	}
	return lines.join('\n');
}

function sanitizeId(raw: string, index: number, used: Set<string>): string {
	const base =
		raw
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, '-')
			.replace(/^-+|-+$/g, '') || `q-${index + 1}`;
	let id = base;
	let suffix = 2;
	while (used.has(id)) {
		id = `${base}-${suffix++}`;
	}
	used.add(id);
	return id;
}

function extractQuestions(output: unknown): { questions: string[]; clarifyingQuestions: ClarifyingQuestion[] } {
	const raw = (output as { questions?: unknown } | null)?.questions;
	if (!Array.isArray(raw)) {
		return { questions: [], clarifyingQuestions: [] };
	}
	const used = new Set<string>();
	const clarifyingQuestions: ClarifyingQuestion[] = [];

	raw.forEach((item, index) => {
		if (typeof item === 'string') {
			const text = item.trim();
			if (text) {
				clarifyingQuestions.push({
					id: sanitizeId(`q-${index + 1}`, index, used),
					question: text,
					allowFreeform: true,
				});
			}
			return;
		}
		if (!item || typeof item !== 'object') {
			return;
		}
		const obj = item as Record<string, unknown>;
		const question = typeof obj.question === 'string' ? obj.question.trim() : '';
		if (!question) {
			return;
		}
		const id = sanitizeId(typeof obj.id === 'string' ? obj.id : `q-${index + 1}`, index, used);
		const options = Array.isArray(obj.options)
			? [...new Set(obj.options.filter((opt): opt is string => typeof opt === 'string' && opt.trim().length > 0).map((opt) => opt.trim()))]
			: undefined;
		const entry: ClarifyingQuestion = {
			id,
			question,
			...(options && options.length > 0 ? { options } : {}),
			...(typeof obj.multiple === 'boolean' ? { multiple: obj.multiple } : {}),
			allowFreeform: typeof obj.allowFreeform === 'boolean' ? obj.allowFreeform : true,
			...(typeof obj.placeholder === 'string' && obj.placeholder.trim() ? { placeholder: obj.placeholder.trim() } : {}),
		};
		clarifyingQuestions.push(entry);
	});

	return {
		questions: clarifyingQuestions.map((q) => q.question),
		clarifyingQuestions,
	};
}

const SPEC_ID = /^[a-z0-9][a-z0-9-]{1,62}$/;

function extractPreviousId(previousSpec: string, surface: Surface): string | undefined {
	const validated = validateSpec(previousSpec, { surface }).spec?.manifest.id;
	if (validated) {
		return validated;
	}
	const frontmatter = parseSpec(previousSpec).frontmatter;
	const id = frontmatter && typeof frontmatter === 'object' && !Array.isArray(frontmatter) ? (frontmatter as { id?: unknown }).id : undefined;
	return typeof id === 'string' && SPEC_ID.test(id) ? id : undefined;
}

/**
 * Turns a plain-language request into a validated Graft Markdown spec using
 * the target host's surface. Retries when the draft fails spec validation,
 * feeding the diagnostics back to the model.
 */
export async function draftSpec(options: DraftSpecOptions): Promise<DraftSpecResult> {
	const { request, surface, model, scope, roles, context, answers, previousSpec } = options;
	const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
	const system = draftSystem(surface, scope, roles);
	const previousId = previousSpec ? extractPreviousId(previousSpec, surface) : undefined;
	const contextNote = describeDraftContext(surface, context);

	let feedback: string[] = [];
	let lastErrors: string[] = [];
	let lastSpec: string | undefined;
	let lastQuestions: string[] | undefined;
	let lastClarifyingQuestions: ClarifyingQuestion[] | undefined;
	let lastModel: string | undefined;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const response = await model.generate({
			purpose: 'draft',
			system,
			prompt: draftPrompt(request, feedback, answers, previousSpec, previousId, contextNote),
			schema: DRAFT_SCHEMA,
		});
		lastModel = response.model;
		const output = response.output;
		const extracted = extractQuestions(output);
		lastQuestions = extracted.questions;
		lastClarifyingQuestions = extracted.clarifyingQuestions;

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

		if (validation.ok && validation.spec && previousId && validation.spec.manifest.id !== previousId) {
			errors.push(`Refinement must keep the existing customization id "${previousId}" (got "${validation.spec.manifest.id}").`);
		}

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
				questions: extracted.questions,
				clarifyingQuestions: extracted.clarifyingQuestions,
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
		...(lastClarifyingQuestions !== undefined ? { clarifyingQuestions: lastClarifyingQuestions } : {}),
		...(lastModel !== undefined ? { model: lastModel } : {}),
	};
}
