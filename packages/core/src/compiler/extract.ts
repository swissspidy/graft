import { parseSpec } from '../spec/parse.ts';
import type { Spec } from '../spec/types.ts';
import { validateSpec } from '../spec/validate.ts';
import type { Surface } from '../surface/types.ts';
import { describeSurfaceForDraft } from './draft.ts';
import type { ModelClient } from './types.ts';

/** A behavior in legacy code that falls outside the target host surface. */
export interface SurfaceGap {
	/** Plain-language summary of the legacy behavior. */
	behavior: string;
	/** Why it cannot be represented on the target surface. */
	reason: string;
}

/** A persistent data contract discovered in legacy code (meta key, taxonomy, status, etc.). */
export interface StateContract {
	/** Kind of stored state (e.g. "meta", "taxonomy", "post_status", "option"). */
	kind: string;
	/** Identifier in the host database (e.g. "_event_venue", "post_tag", "pending"). */
	name: string;
	/** Expected value shape or format that regenerated builds must preserve. */
	format: string;
}

export interface ExtractSpecOptions {
	/** Legacy source code (for example a WordPress plugin file or functions.php snippet). */
	code: string;
	/** Optional filename hint (for example "pending-review-widget.php"). */
	filename?: string;
	/** Target host surface the extracted spec must validate against. */
	surface: Surface;
	/** Model client used for structured extraction. */
	model: ModelClient;
	/** Optional operator notes (e.g. preferred slot, audience, or behaviors to ignore). */
	notes?: string;
	/** Maximum extraction attempts. Default 2. */
	maxAttempts?: number;
}

export type ExtractSpecResult =
	| {
			ok: true;
			spec: string;
			parsed: Spec;
			gaps: SurfaceGap[];
			stateContracts: StateContract[];
			model: string;
	  }
	| {
			ok: false;
			errors: string[];
			spec?: string;
			gaps?: SurfaceGap[];
			stateContracts?: StateContract[];
			model?: string;
	  };

const EXTRACT_SCHEMA: Record<string, unknown> = {
	type: 'object',
	required: ['spec', 'gaps', 'stateContracts'],
	additionalProperties: false,
	properties: {
		spec: {
			type: 'string',
			description: 'Complete Graft spec in Markdown with YAML frontmatter and objective {#id} acceptance criteria.',
		},
		gaps: {
			type: 'array',
			description: 'Behaviors in the legacy code that fall outside the target surface and were intentionally omitted.',
			items: {
				type: 'object',
				required: ['behavior', 'reason'],
				additionalProperties: false,
				properties: {
					behavior: { type: 'string', description: 'Short summary of the legacy behavior.' },
					reason: { type: 'string', description: 'Why the target surface cannot represent it safely.' },
				},
			},
		},
		stateContracts: {
			type: 'array',
			description: 'Persistent host data contracts (meta keys, taxonomy slugs, post statuses, value formats) read or written by the legacy code.',
			items: {
				type: 'object',
				required: ['kind', 'name', 'format'],
				additionalProperties: false,
				properties: {
					kind: { type: 'string', description: 'State kind (e.g. meta, taxonomy, post_status, post_type).' },
					name: { type: 'string', description: 'Stored key, slug, or status identifier.' },
					format: { type: 'string', description: 'Value type, allowed values, or formatting contract.' },
				},
			},
		},
	},
};

function extractSystem(surface: Surface): string {
	return [
		'You extract a valid Graft customization spec from existing legacy host code (ADR 0025).',
		'',
		'Read the legacy code carefully and translate the parts that fit the target surface into a clean, minimal Graft spec in Markdown.',
		'',
		'Spec format:',
		'```markdown',
		'---',
		'graft: 1',
		'id: short-kebab-id',
		`host: ${surface.host}`,
		'mount:',
		'  slot: <slot id from the surface>',
		'  # include only mount options allowed by that slot',
		'audience: [<role>, ...]  # only roles listed on the surface',
		'permissions:',
		'  - <scope id from the surface>',
		'---',
		'',
		'# Short title',
		'',
		'One or two plain-English sentences describing what the customization shows and lets users do.',
		'',
		'## Acceptance criteria',
		'',
		'- Objective, observable behavior {#kebab-id}',
		'```',
		'',
		'Rules:',
		'- Use ONLY slots, mount options, scopes, capabilities, audiences, triggers, post types, meta keys, and taxonomies present on the target surface below.',
		'- NEVER invent unsupported slots, capabilities, or hooks. If part of the legacy code falls outside the surface (for example direct SQL queries, arbitrary external HTTP calls, frontend theme hooks, custom wp-admin settings pages, or unexposed meta keys), omit it from the spec and record it in `gaps` with a concrete reason.',
		'- Request the minimum scopes needed for the extracted behavior.',
		'- Preserve persistent data contracts: if the legacy code reads or writes specific post statuses, exposed meta keys, taxonomy slugs, or exact values, name them explicitly in the spec prose and acceptance criteria AND list them in `stateContracts` so future regenerated builds keep stored data compatible.',
		'- Every acceptance criterion must be objectively testable (observable rows, columns, labels, actions, permission differences, or persisted post/meta/term state) with a unique {#kebab-id} anchor. Never write subjective criteria like "looks clean".',
		'- Never include PHP/JS code snippets, hook names, or SQL queries inside the extracted spec.',
		'',
		describeSurfaceForDraft(surface),
	].join('\n');
}

function extractPrompt(options: ExtractSpecOptions, feedback: string[]): string {
	const parts: string[] = [];
	if (options.filename) {
		parts.push(`Legacy source file: ${options.filename}`);
	}
	parts.push('Legacy code:', '```', options.code.trim(), '```');
	if (options.notes?.trim()) {
		parts.push(`Operator notes: ${options.notes.trim()}`);
	}
	if (feedback.length > 0) {
		parts.push('The previous extracted spec failed validation against the surface. Fix every issue and return a valid spec:');
		parts.push(...feedback.map((line) => `- ${line}`));
	}
	return parts.join('\n\n');
}

function parseGaps(raw: unknown): { value: SurfaceGap[]; problems: string[] } {
	if (!Array.isArray(raw)) {
		return { value: [], problems: ['"gaps" must be an array.'] };
	}
	const value: SurfaceGap[] = [];
	const problems: string[] = [];
	raw.forEach((item, index) => {
		if (!item || typeof item !== 'object') {
			problems.push(`gaps[${index}] must be an object with non-empty "behavior" and "reason".`);
			return;
		}
		const behavior = typeof (item as { behavior?: unknown }).behavior === 'string' ? (item as { behavior: string }).behavior.trim() : '';
		const reason = typeof (item as { reason?: unknown }).reason === 'string' ? (item as { reason: string }).reason.trim() : '';
		if (!behavior || !reason) {
			problems.push(`gaps[${index}] must include non-empty "behavior" and "reason".`);
			return;
		}
		value.push({ behavior, reason });
	});
	return { value, problems };
}

function parseStateContracts(raw: unknown): { value: StateContract[]; problems: string[] } {
	if (!Array.isArray(raw)) {
		return { value: [], problems: ['"stateContracts" must be an array.'] };
	}
	const value: StateContract[] = [];
	const problems: string[] = [];
	raw.forEach((item, index) => {
		if (!item || typeof item !== 'object') {
			problems.push(`stateContracts[${index}] must be an object with non-empty "kind", "name", and "format".`);
			return;
		}
		const kind = typeof (item as { kind?: unknown }).kind === 'string' ? (item as { kind: string }).kind.trim() : '';
		const name = typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name.trim() : '';
		const format = typeof (item as { format?: unknown }).format === 'string' ? (item as { format: string }).format.trim() : '';
		if (!kind || !name || !format) {
			problems.push(`stateContracts[${index}] must include non-empty "kind", "name", and "format".`);
			return;
		}
		value.push({ kind, name, format });
	});
	return { value, problems };
}

/**
 * Extracts a validated Graft spec from legacy host code (e.g. a WordPress
 * snippet or utility plugin), explicitly reporting any behaviors that fall
 * outside the target surface (`gaps`) and persistent data contracts
 * (`stateContracts`) that regenerated builds must preserve (ADR 0025).
 */
export async function extractSpec(options: ExtractSpecOptions): Promise<ExtractSpecResult> {
	if (!options.code.trim()) {
		return { ok: false, errors: ['Source code to extract is empty.'] };
	}

	const system = extractSystem(options.surface);
	const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
	let feedback: string[] = [];
	let lastSpec: string | undefined;
	let lastGaps: SurfaceGap[] | undefined;
	let lastContracts: StateContract[] | undefined;
	let lastModel: string | undefined;
	let lastErrors: string[] = [];

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const response = await options.model.generate({
			purpose: 'extract',
			system,
			prompt: extractPrompt(options, feedback),
			schema: EXTRACT_SCHEMA,
		});
		lastModel = response.model;
		const output = response.output as { spec?: unknown; gaps?: unknown; stateContracts?: unknown } | null;
		const specText = typeof output?.spec === 'string' ? output.spec.trim() : '';
		const parsedGaps = parseGaps(output?.gaps);
		const parsedContracts = parseStateContracts(output?.stateContracts);
		const metadataProblems = [...parsedGaps.problems, ...parsedContracts.problems];
		// Keep spec and metadata from the same attempt so failures never mix fields across retries.
		lastSpec = specText || undefined;
		lastGaps = parsedGaps.value;
		lastContracts = parsedContracts.value;

		if (!specText) {
			lastErrors = ['Model returned an empty spec.', ...metadataProblems];
			feedback = lastErrors;
			continue;
		}

		const validation = validateSpec(specText, { surface: options.surface });
		const errors = validation.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.path ?? ''}: ${d.message}`.replace(/^:\s*/, ''));
		if (validation.ok && validation.spec && metadataProblems.length === 0) {
			return {
				ok: true,
				spec: specText,
				parsed: validation.spec,
				gaps: parsedGaps.value,
				stateContracts: parsedContracts.value,
				model: response.model,
			};
		}

		// Surface parse/validation/metadata diagnostics back to the model for the next attempt.
		const specErrors = validation.ok ? [] : errors.length > 0 ? errors : parseSpec(specText).diagnostics.map((d) => d.message);
		lastErrors = [...specErrors, ...metadataProblems];
		feedback = lastErrors;
	}

	return {
		ok: false,
		errors: lastErrors.length > 0 ? lastErrors : ['Could not extract a valid spec from the legacy code.'],
		...(lastSpec !== undefined ? { spec: lastSpec } : {}),
		...(lastGaps !== undefined ? { gaps: lastGaps } : {}),
		...(lastContracts !== undefined ? { stateContracts: lastContracts } : {}),
		...(lastModel !== undefined ? { model: lastModel } : {}),
	};
}
