import { describe, expect, it } from 'vitest';
import { headingOf, slotPropsUsedA2UI, type A2UIBuild } from '../src/index.ts';

describe('headings in Text', () => {
	it('read one Markdown heading line, with or without closing hashes', () => {
		expect(headingOf('# Open items')).toEqual({ level: 1, text: 'Open items' });
		expect(headingOf('   ### Open ###  ')).toEqual({ level: 3, text: 'Open' });
		expect(headingOf('## C#')).toEqual({ level: 2, text: 'C#' });
		expect(headingOf('#')).toBeUndefined();
		expect(headingOf('#Title')).toBeUndefined();
		expect(headingOf('####### Seven')).toBeUndefined();
		expect(headingOf('    # Indented code')).toBeUndefined();
		expect(headingOf('# Two\nlines')).toBeUndefined();
	});

	it('take linear time, however the text is spaced', () => {
		const started = performance.now();
		headingOf(`# ${' '.repeat(20000)}\nX`);
		headingOf(`# ${' \t'.repeat(20000)}x${' '.repeat(20000)}#`);
		expect(performance.now() - started).toBeLessThan(100);
	});
});

describe('slot props a surface reads', () => {
	it('include the list a child template draws', () => {
		const build = {
			ui: {
				protocol: 'a2ui/v1.0',
				catalogId: 'graft:acme',
				components: [
					{ id: 'root', component: 'Column', children: { componentId: 'item', path: '/slot/posts' } },
					{ id: 'item', component: 'Text', text: { '@path': 'title' } },
				],
			},
		} as unknown as A2UIBuild;
		expect(slotPropsUsedA2UI(build)).toEqual(['posts']);
	});
});
