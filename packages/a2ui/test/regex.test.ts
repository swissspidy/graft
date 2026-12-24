import { describe, expect, it } from 'vitest';
import { extractRefs, type Build } from '@swissspidy/graft-core';
import { format, pageBuild, surface } from '../../core/test/fixtures/acme.ts';
import { validateA2UI, type A2UIBuild, type A2UIHost } from '../src/index.ts';

const host: A2UIHost = { catalogId: 'graft:acme' };

/** An Acme page whose one text shows whether the first item's title matches `pattern`. */
async function patternBuild(pattern: string): Promise<Build> {
	const build = (await pageBuild({})) as unknown as A2UIBuild;
	build.data = { items: { call: 'items.list', input: {} } };
	build.ui = {
		protocol: 'a2ui/v1.0',
		catalogId: 'graft:acme',
		components: [
			{
				id: 'root',
				component: 'Text',
				text: { '@call': 'if', args: { condition: { '@call': 'regex', args: { value: { '@path': '/items/items/0/title' }, pattern } }, then: 'Matches', else: 'No match' } },
			},
		],
	};
	build.events = {};
	build.checks = [];
	const result = build as unknown as Build;
	result.refs = extractRefs(result, surface, format);
	return result;
}

const unsafe = (diagnostics: Array<{ code: string }>) => diagnostics.filter((d) => d.code === 'a2ui-unsafe-pattern');

describe('regex patterns', () => {
	it('refuses a pattern the renderer would refuse to run', async () => {
		// Two quantified parts that can match the same text next to each other.
		const diagnostics = unsafe(validateA2UI(await patternBuild('\\w+\\s*\\w+$'), surface, host));
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]).toMatchObject({ severity: 'error', path: '/ui/components/0/text/args/condition/args/pattern' });
	});

	it('refuses a pattern outside A2UI\'s portable regex subset', async () => {
		expect(unsafe(validateA2UI(await patternBuild('(\\w)\\1'), surface, host))).toHaveLength(1);
	});

	it('accepts an anchored pattern', async () => {
		expect(unsafe(validateA2UI(await patternBuild('^\\s*\\S+\\s+\\S+\\s+\\S'), surface, host))).toEqual([]);
		expect(unsafe(validateA2UI(await patternBuild('^[\\s\\S]{71,}$'), surface, host))).toEqual([]);
		expect(unsafe(validateA2UI(await patternBuild('^[^a-zA-Z]*[A-Z][^a-z]*$'), surface, host))).toEqual([]);
		expect(unsafe(validateA2UI(await patternBuild('^.*foo$'), surface, host))).toEqual([]);
	});

	it('refuses polynomial and large bounded-quantifier ReDoS patterns', async () => {
		for (const pattern of [
			'^.*a.*a.*a.*b$',
			'(?:.*a)(?:.*a)b',
			'a{1,65535}a{1,65535}b',
			'a{0,65535}b',
			'(a{1,100}){1,100}',
			'(a|a){1,100}',
			'.*b$',
			'a+b',
		]) {
			expect(unsafe(validateA2UI(await patternBuild(pattern), surface, host)), pattern).toHaveLength(1);
		}
	});
});
