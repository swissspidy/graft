import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deriveCriterionId, parseSpec, validateSpec } from '../src/index.ts';

const examplesDir = join(import.meta.dirname, '../../../examples/specs');

const valid = `---
graft: 1
id: review-queue
host: wordpress
mount:
  slot: admin.page
  menu: { parent: posts, title: Review queue }
audience: [editor]
permissions: [posts:read, posts.status:write]
---

# Review queue

Editors see pending posts.

## Acceptance criteria

- Only posts with status "pending" are listed {#pending-only}
- "Approve" sets status to "publish"
  and removes the row {#approve}

## Out of scope

- Rejecting posts

## Notes

Keep it simple.

## Background

Asked for by the editorial team.
`;

function codes(source: string) {
	return validateSpec(source).diagnostics.map((d) => d.code);
}

describe('validateSpec', () => {
	it('accepts every example spec without warnings', () => {
		for (const file of readdirSync(examplesDir)) {
			const result = validateSpec(readFileSync(join(examplesDir, file), 'utf8'));
			expect(result.diagnostics, file).toEqual([]);
			expect(result.ok, file).toBe(true);
		}
	});

	it('parses every part of a spec', () => {
		// A criterion's id marker ends its first line even when the criterion goes on.
		const wrapped = validateSpec(valid.replace('are listed {#pending-only}', 'are listed {#pending-only}\n  and nothing else'));
		expect(wrapped.spec?.criteria[0]).toMatchObject({ id: 'pending-only', text: 'Only posts with status "pending" are listed and nothing else', explicitId: true });
		// Closing #s are not part of a heading, and a long run of spaces does not stall the parser.
		expect(validateSpec(valid.replace('# Review queue', '# Review queue ##')).spec?.title).toBe('Review queue');
		const started = Date.now();
		validateSpec(valid.replace('# Review queue', `# Review${' '.repeat(20000)}queue`));
		// Nor in a criterion that goes on over lines.
		validateSpec(valid.replace('are listed {#pending-only}', `are listed${' '.repeat(20000)}x\n  and nothing else\n  at all`));
		expect(Date.now() - started).toBeLessThan(500);

		const { ok, spec } = validateSpec(valid);
		expect(ok).toBe(true);
		expect(spec?.manifest.mount).toEqual({ slot: 'admin.page', menu: { parent: 'posts', title: 'Review queue' } });
		expect(spec?.title).toBe('Review queue');
		expect(spec?.description).toBe('Editors see pending posts.');
		expect(spec?.criteria).toEqual([
			{ id: 'pending-only', text: 'Only posts with status "pending" are listed', explicitId: true, line: 18 },
			{ id: 'approve', text: '"Approve" sets status to "publish" and removes the row', explicitId: true, line: 19 },
		]);
		expect(spec?.outOfScope).toEqual(['Rejecting posts']);
		expect(spec?.notes).toBe('Keep it simple.');
		expect(spec?.sections).toEqual([{ heading: 'Background', content: 'Asked for by the editorial team.', line: 30 }]);
	});

	it('reports schema errors on the offending frontmatter line', () => {
		const source = valid.replace('posts.status:write', 'posts.status:delete').replace('host: wordpress', 'host: wordpress\ncolor: red');
		const result = validateSpec(source);
		expect(result.ok).toBe(false);
		expect(result.spec).toBeUndefined();
		expect(result.diagnostics).toEqual([
			expect.objectContaining({ code: 'frontmatter-schema', path: '/color', line: 5 }),
			expect.objectContaining({ code: 'frontmatter-schema', path: '/permissions/1', line: 10 }),
		]);
	});

	it('requires the manifest fields', () => {
		const source = valid.replace(/^id: .*\n/m, '').replace(/^graft: 1\n/m, 'graft: 2\n');
		const messages = validateSpec(source).diagnostics.map((d) => d.message);
		expect(messages).toContain('The frontmatter is missing required field "id".');
		expect(messages).toContain('"graft" must be 1.');
	});

	it('rejects missing or broken frontmatter', () => {
		expect(codes('# Title\n')).toContain('frontmatter-missing');
		expect(codes('---\nid: x\n# Title\n')).toContain('frontmatter-unterminated');
		expect(codes('---\nid: [x\n---\n')).toContain('frontmatter-yaml');
		expect(codes('---\n- a\n---\n')).toContain('frontmatter-not-object');
	});

	it('keeps the line of every frontmatter key, on the key', () => {
		const { spec } = validateSpec(valid);
		const lines = valid.split('\n');
		for (const key of ['id', 'mount', 'slot', 'menu', 'permissions']) {
			const pointer = key === 'slot' || key === 'menu' ? `/mount/${key}` : `/${key}`;
			expect(lines[spec!.lines![pointer]! - 1], pointer).toMatch(new RegExp(`^\\s*${key}:`));
		}
		// An item of a list written on one line is on that line.
		expect(spec!.lines!['/permissions/1']).toBe(spec!.lines!['/permissions']);
	});

	it('rejects YAML aliases (cyclic and amplifying) as frontmatter-yaml without throwing', () => {
		const cyclic = valid.replace('mount:\n  slot: admin.page\n', 'mount: &m\n  slot: admin.page\n  extra: *m\n');
		const cyclicResult = validateSpec(cyclic);
		expect(cyclicResult.ok).toBe(false);
		expect(cyclicResult.spec).toBeUndefined();
		expect(cyclicResult.diagnostics.map((d) => d.code)).toContain('frontmatter-yaml');

		const aliases = Array.from({ length: 105 }, () => '*a').join(', ');
		const bomb = valid.replace('permissions: [posts:read, posts.status:write]', `permissions: [&a posts:read, ${aliases}]`);
		expect(() => parseSpec(bomb)).not.toThrow();
		const bombResult = validateSpec(bomb);
		expect(bombResult.ok).toBe(false);
		expect(bombResult.diagnostics.map((d) => d.code)).toContain('frontmatter-yaml');
	});

	it('derives ids for thousands of identical unmarked criteria in linear time', () => {
		const many = Array.from({ length: 2_000 }, () => '- a').join('\n');
		const source = valid.replace(/- Only[^\n]*\n- "Approve"[^\n]*\n[^\n]*\n/, `${many}\n`);
		const start = performance.now();
		const parsed = parseSpec(source);
		expect(parsed.criteria).toHaveLength(2_000);
		expect(parsed.criteria[0]!.id).toBe('a');
		expect(parsed.criteria[1]!.id).toBe('a-2');
		expect(parsed.criteria[1_999]!.id).toBe('a-2000');
		expect(performance.now() - start).toBeLessThan(2_000);
	});

	it('puts a missing title and description on a line', () => {
		const title = validateSpec(valid.replace(/^# Review queue.*$/m, '')).diagnostics.find((d) => d.code === 'title-missing');
		// The first line after the frontmatter, where the title goes.
		expect(title?.line).toBe(11);
		const description = validateSpec(valid.replace(/(^# Review queue.*\n)[\s\S]*?(?=^## )/m, '$1\n')).diagnostics.find((d) => d.code === 'description-missing');
		expect(valid.split('\n')[description!.line! - 1]).toMatch(/^# Review queue/);
	});

	it('requires a title and acceptance criteria', () => {
		expect(codes(valid.replace('# Review queue', ''))).toContain('title-missing');
		expect(codes(valid.replace('## Acceptance criteria', '## Criteria'))).toContain('criteria-missing');
		expect(codes(valid.replace(/- Only[^\n]*\n- "Approve"[^\n]*\n[^\n]*\n/, 'Nothing listed.\n'))).toContain(
			'criteria-empty',
		);
		const emptyThenDuplicate = valid.replace('## Acceptance criteria\n', '## Acceptance criteria\n\n## Acceptance criteria\n');
		expect(codes(emptyThenDuplicate)).toEqual(expect.arrayContaining(['criteria-empty', 'criteria-duplicate-section']));
	});

	it('rejects duplicate and invalid criterion ids', () => {
		expect(codes(valid.replace('{#approve}', '{#pending-only}'))).toContain('criterion-id-duplicate');
		expect(codes(valid.replace('{#approve}', '{#Approve_It}'))).toContain('criterion-id-invalid');
	});

	it('derives ids for unmarked criteria with a warning', () => {
		const result = validateSpec(valid.replace(' {#approve}', '').replace(' {#pending-only}', ''));
		expect(result.ok).toBe(true);
		expect(result.spec?.criteria.map((c) => [c.id, c.explicitId])).toEqual([
			['only-posts-with-status-pending-are-listed', false],
			['approve-sets-status-to-publish-and-removes-the', false],
		]);
		expect(result.diagnostics.map((d) => d.code)).toEqual(['criterion-id-derived', 'criterion-id-derived']);
	});

	it('ignores headings inside code fences', () => {
		const source = valid.replace('Editors see pending posts.', 'Editors see pending posts.\n\n```\n## Acceptance criteria\n```');
		expect(validateSpec(source).ok).toBe(true);
	});
});

describe('deriveCriterionId', () => {
	it('normalizes accents and punctuation and cuts at a word boundary', () => {
		expect(deriveCriterionId('Éditeurs voient « Approuver »')).toBe('editeurs-voient-approuver');
		expect(deriveCriterionId('a'.repeat(60))).toHaveLength(48);
	});
});

describe('parseSpec', () => {
	it('never throws on garbage', () => {
		expect(() => parseSpec('\u0000---\n:::\n')).not.toThrow();
	});
});
