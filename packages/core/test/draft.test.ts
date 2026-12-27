import { describe, expect, it } from 'vitest';
import { draftSpec, type ModelClient, type ModelRequest, type Surface } from '../src/index.ts';
import { surface as acmeSurface } from './fixtures/acme.ts';

const surface: Surface = {
	...acmeSurface,
	audiences: ['manager', 'clerk'],
	triggers: {
		identity: 'Acme bot',
		minInterval: 3600,
		maxPerRun: 25,
		capabilities: ['items.list', 'items.close'],
		events: {
			'item.created': {
				title: 'Item created',
				provides: { type: 'object', properties: { id: { type: 'integer' }, title: { type: 'string' } } },
			},
		},
	},
};

const validSpec = `---
graft: 1
id: open-items
host: acme
mount: { slot: page }
audience: [manager, clerk]
permissions: [items:read]
---

# Open items

Lists open items for the team.

## Acceptance criteria

- Only open items are listed {#open-only}
- Empty state shows "All done" {#empty}
`;

function scripted(answers: unknown[]): ModelClient & { requests: ModelRequest[] } {
	const requests: ModelRequest[] = [];
	return {
		requests,
		async generate(request) {
			requests.push(request);
			const output = answers.shift();
			if (output === undefined) {
				throw new Error('No scripted answer left');
			}
			return { output, model: 'scripted-draft-model' };
		},
	};
}

describe('draftSpec', () => {
	it('drafts a valid spec on the first attempt with surface details in the system prompt', async () => {
		const model = scripted([{ spec: validSpec, questions: ['Should closed items be linked?'] }]);
		const result = await draftSpec({ request: 'Show open items on a page.', surface, model });

		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.spec).toBe(validSpec);
		expect(result.parsed.manifest.id).toBe('open-items');
		expect(result.parsed.criteria.map((c) => c.id)).toEqual(['open-only', 'empty']);
		expect(result.questions).toEqual(['Should closed items be linked?']);
		expect(result.model).toBe('scripted-draft-model');

		expect(model.requests).toHaveLength(1);
		expect(model.requests[0]!.purpose).toBe('draft');
		expect(model.requests[0]!.system).toContain('page (owned)');
		expect(model.requests[0]!.system).toContain('items.list (read');
		expect(model.requests[0]!.system).toContain('items:read: See items');
		expect(model.requests[0]!.system).toContain('Audiences (roles): manager, clerk');
		expect(model.requests[0]!.system).toContain('event item.created: Item created');

		const assertScalarTypes = (node: unknown) => {
			if (!node || typeof node !== 'object') {
				return;
			}
			const record = node as Record<string, unknown>;
			if ('type' in record) {
				expect(Array.isArray(record.type)).toBe(false);
			}
			for (const value of Object.values(record)) {
				if (Array.isArray(value)) {
					value.forEach(assertScalarTypes);
				} else {
					assertScalarTypes(value);
				}
			}
		};
		assertScalarTypes(model.requests[0]!.schema);
	});

	it('retries when the drafted spec fails validation and feeds diagnostics back', async () => {
		const invalidSpec = validSpec.replace('slot: page', 'slot: unknown-slot');
		const model = scripted([
			{ spec: invalidSpec, questions: [] },
			{ spec: validSpec, questions: [] },
		]);
		const result = await draftSpec({ request: 'Show open items.', surface, model });

		expect(result.ok).toBe(true);
		expect(model.requests).toHaveLength(2);
		expect(model.requests[1]!.prompt).toContain('unknown-slot');
		expect(model.requests[1]!.prompt).toContain('Your previous draft had validation errors');
	});

	it('checks audience against author roles when scope is user and retries until it fits', async () => {
		const wrongAudience = validSpec.replace('audience: [manager, clerk]', 'audience: [manager]');
		const rightAudience = validSpec.replace('audience: [manager, clerk]', 'audience: [clerk]');
		const model = scripted([
			{ spec: wrongAudience, questions: [] },
			{ spec: rightAudience, questions: [] },
		]);
		const result = await draftSpec({
			request: 'A personal view of open items.',
			surface,
			model,
			scope: 'user',
			roles: ['clerk'],
		});

		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.parsed.manifest.audience).toEqual(['clerk']);
		expect(model.requests).toHaveLength(2);
		expect(model.requests[0]!.system).toContain('personal customization');
		expect(model.requests[0]!.system).toContain('clerk');
		expect(model.requests[1]!.prompt).toContain('audience (manager) must include at least one of the author\'s roles (clerk)');
	});

	it('returns errors when attempts are exhausted or the model returns no spec string', async () => {
		const invalidSpec = validSpec.replace('permissions: [items:read]', 'permissions: [nope:read]');
		const model = scripted([
			{ spec: '', questions: ['What do you want?'] },
			{ spec: invalidSpec, questions: ['Which permission?'] },
		]);
		const result = await draftSpec({ request: 'Something vague', surface, model, maxAttempts: 2 });

		expect(result.ok).toBe(false);
		if (result.ok) {
			return;
		}
		expect(result.errors).toEqual([expect.stringContaining('nope:read')]);
		expect(result.spec).toBe(invalidSpec);
		expect(result.questions).toEqual(['Which permission?']);
	});

	it('normalizes structured clarifying questions with suggested options and passes follow-up answers into the prompt', async () => {
		const model = scripted([
			{
				spec: validSpec,
				questions: [
					{
						id: 'limit',
						question: 'How many items should be shown?',
						options: ['5', '10', '25', '10'],
						multiple: false,
						allowFreeform: true,
						placeholder: 'Or enter a custom number',
					},
					{
						id: 'columns',
						question: 'Which columns should appear?',
						options: ['Title', 'Author', 'Status'],
						multiple: true,
						allowFreeform: null,
						placeholder: null,
					},
					{
						id: 'notes',
						question: 'Any custom empty message?',
						options: null,
						multiple: null,
						allowFreeform: null,
						placeholder: null,
					},
				],
			},
			{ spec: validSpec, questions: [] },
		]);

		const first = await draftSpec({ request: 'Show open items.', surface, model });
		expect(first.ok).toBe(true);
		if (!first.ok) {
			return;
		}
		expect(first.questions).toEqual(['How many items should be shown?', 'Which columns should appear?', 'Any custom empty message?']);
		expect(first.clarifyingQuestions).toEqual([
			{
				id: 'limit',
				question: 'How many items should be shown?',
				options: ['5', '10', '25'],
				multiple: false,
				allowFreeform: true,
				placeholder: 'Or enter a custom number',
			},
			{
				id: 'columns',
				question: 'Which columns should appear?',
				options: ['Title', 'Author', 'Status'],
				multiple: true,
				allowFreeform: true,
			},
			{
				id: 'notes',
				question: 'Any custom empty message?',
				allowFreeform: true,
			},
		]);

		const second = await draftSpec({
			request: 'Show open items.',
			surface,
			model,
			previousSpec: first.spec,
			answers: [
				{ question: 'How many items should be shown?', answer: '10' },
				{ question: 'Which columns should appear?', answer: 'Title, Status' },
			],
		});
		expect(second.ok).toBe(true);
		expect(model.requests[1]!.prompt).toContain('Previous draft spec to refine:');
		expect(model.requests[1]!.prompt).toContain('Keep the same frontmatter id ("open-items")');
		expect(model.requests[1]!.prompt).toContain('How many items should be shown?: 10');
		expect(model.requests[1]!.prompt).toContain('Which columns should appear?: Title, Status');
	});

	it('retries when a refinement changes the originating customization id', async () => {
		const renamedSpec = validSpec.replace('id: open-items', 'id: other-items');
		const model = scripted([
			{ spec: renamedSpec, questions: [] },
			{ spec: validSpec, questions: [] },
		]);
		const result = await draftSpec({
			request: 'Show open items.',
			surface,
			model,
			previousSpec: validSpec,
			answers: [{ question: 'Limit?', answer: '10' }],
		});
		expect(result.ok).toBe(true);
		expect(model.requests).toHaveLength(2);
		expect(model.requests[1]!.prompt).toContain('Refinement must keep the existing customization id "open-items" (got "other-items")');
	});

	it('preserves previousId from frontmatter when refining a partially-invalid previousSpec', async () => {
		const invalidPrevious = validSpec.replace('permissions: [items:read]', 'permissions: [unknown:read]');
		const renamedSpec = validSpec.replace('id: open-items', 'id: other-items');
		const model = scripted([
			{ spec: renamedSpec, questions: [] },
			{ spec: validSpec, questions: [] },
		]);
		const result = await draftSpec({
			request: 'Show open items.',
			surface,
			model,
			previousSpec: invalidPrevious,
			answers: [{ question: 'Which permission?', answer: 'items:read' }],
		});
		expect(result.ok).toBe(true);
		expect(model.requests).toHaveLength(2);
		expect(model.requests[0]!.prompt).toContain('Keep the same frontmatter id ("open-items")');
		expect(model.requests[1]!.prompt).toContain('Refinement must keep the existing customization id "open-items" (got "other-items")');
	});

	it('instructs the model to keep the existing frontmatter id when re-drafting an edited spec without answers', async () => {
		const renamedSpec = validSpec.replace('id: open-items', 'id: brand-new-id');
		const model = scripted([
			{ spec: renamedSpec, questions: [] },
			{ spec: validSpec, questions: [] },
		]);
		const result = await draftSpec({
			request: 'Also show the item owner column.',
			surface,
			model,
			previousSpec: validSpec,
		});
		expect(result.ok).toBe(true);
		expect(model.requests).toHaveLength(2);
		expect(model.requests[0]!.prompt).toContain('Previous draft spec to refine:');
		expect(model.requests[0]!.prompt).toContain('Keep the same frontmatter id ("open-items")');
		expect(model.requests[1]!.prompt).toContain('Refinement must keep the existing customization id "open-items" (got "brand-new-id")');
	});

	it('includes authoring screen, slot, and mountOptions context in the prompt and ignores unknown slots', async () => {
		const model = scripted([
			{ spec: validSpec, questions: [] },
			{ spec: validSpec, questions: [] },
		]);
		const withContext = await draftSpec({
			request: 'Show open items.',
			surface,
			model,
			context: {
				screen: 'Items screen',
				slot: 'page',
				mountOptions: { tab: 'open' },
			},
		});
		expect(withContext.ok).toBe(true);
		expect(model.requests[0]!.prompt).toContain('Authoring context:');
		expect(model.requests[0]!.prompt).toContain('Items screen');
		expect(model.requests[0]!.prompt).toContain('Target mount.slot "page"');
		expect(model.requests[0]!.prompt).toContain('{"tab":"open"}');

		const unknownSlot = await draftSpec({
			request: 'Show open items.',
			surface,
			model,
			context: {
				slot: 'nonexistent.slot',
				mountOptions: { post_type: 'post' },
			},
		});
		expect(unknownSlot.ok).toBe(true);
		expect(model.requests[1]!.prompt).not.toContain('nonexistent.slot');
		expect(model.requests[1]!.prompt).not.toContain('Authoring context:');
	});
});
