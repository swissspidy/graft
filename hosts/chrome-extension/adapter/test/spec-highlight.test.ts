import { describe, expect, it } from 'vitest';
import { STARTER_SPEC } from '../src/extension/authoring.ts';
import { tokenizeSpecLines } from '../src/extension/spec-highlight.ts';

describe('tokenizeSpecLines (Chrome extension)', () => {
	it('highlights YAML frontmatter, Markdown headings, and criterion anchors', () => {
		const lines = tokenizeSpecLines(`${STARTER_SPEC}- Shows open tabs {#open-tabs}\n`);
		expect(lines[0]).toEqual([{ kind: 'delimiter', text: '---' }]);
		expect(lines.some((l) => l.some((t) => t.kind === 'key' && t.text === 'host'))).toBe(true);
		expect(lines.some((l) => l.some((t) => t.kind === 'heading'))).toBe(true);
		expect(lines.some((l) => l.some((t) => t.kind === 'criterion' && t.text === '{#open-tabs}'))).toBe(true);
	});

	it('stays linear on long whitespace runs and repeated escaped quotes', () => {
		const spec = `---\ntitle: a${' '.repeat(20000)}\nnote: "${'\\"'.repeat(2000)}\ninline: foo  # comment\n---\n`;
		const start = performance.now();
		const lines = tokenizeSpecLines(spec);
		expect(performance.now() - start).toBeLessThan(100);
		expect(lines[3]?.some((t) => t.kind === 'comment' && t.text === '  # comment')).toBe(true);
	});
});
