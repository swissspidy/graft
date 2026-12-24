import { describe, expect, it } from 'vitest';
import { createA2UIFormat, isA2UIBuild, pureFunctions, readPointer, tableField, withContext } from '../src/index.ts';

describe('readPointer', () => {
	it('returns the root value for empty or slash pointers', () => {
		const data = { a: 1 };
		expect(readPointer(data, '')).toBe(data);
		expect(readPointer(data, '/')).toBe(data);
	});

	it('traverses nested objects, arrays, and RFC 6901 escaped segments', () => {
		const data = {
			author: { name: 'Ada' },
			items: [{ title: 'First' }, { title: 'Second' }],
			'a/b': { 'c~d': 'escaped' },
		};
		expect(readPointer(data, 'author/name')).toBe('Ada');
		expect(readPointer(data, '/author/name')).toBe('Ada');
		expect(readPointer(data, 'items/1/title')).toBe('Second');
		expect(readPointer(data, 'a~1b/c~0d')).toBe('escaped');
		expect(readPointer(data, 'author/missing/deep')).toBeUndefined();
		expect(readPointer(null, 'a')).toBeUndefined();
		expect(readPointer('scalar', 'a')).toBeUndefined();
		expect(readPointer(data, 'constructor')).toBeUndefined();
		expect(readPointer(data, '__proto__/toString')).toBeUndefined();
		expect(readPointer(data, 'toString')).toBeUndefined();
	});
});

describe('pureFunctions', () => {
	const now = new Date('2026-11-15T12:00:00Z');
	const fns = pureFunctions(now);

	it('handles comparisons, arithmetic, divide by zero, and if', () => {
		expect(fns.equals!({ a: { x: 1 }, b: { x: 1 } })).toBe(true);
		expect(fns.equals!({ a: undefined, b: null })).toBe(true);
		expect(fns.notEquals!({ a: 1, b: 2 })).toBe(true);
		expect(fns.greaterThan!({ a: 5, b: 3 })).toBe(true);
		expect(fns.lessThan!({ a: 2, b: 3 })).toBe(true);
		expect(fns.add!({ a: '2', b: 3 })).toBe(5);
		expect(fns.subtract!({ a: 10, b: 4 })).toBe(6);
		expect(fns.multiply!({ a: 3, b: 4 })).toBe(12);
		expect(fns.divide!({ a: 10, b: 2 })).toBe(5);
		expect(fns.divide!({ a: 10, b: 0 })).toBeNull();
		expect(fns.if!({ condition: true, then: 'yes', else: 'no' })).toBe('yes');
		expect(fns.if!({ condition: 0, then: 'yes', else: 'no' })).toBe('no');
	});

	it('handles string functions and guards replace and join against ReDoS and blowup', () => {
		expect(fns.contains!({ string: 'hello world', substring: 'world' })).toBe(true);
		expect(fns.startsWith!({ string: 'hello', prefix: 'he' })).toBe(true);
		expect(fns.endsWith!({ string: 'hello', suffix: 'lo' })).toBe(true);
		expect(fns.lower!({ value: 'AbC' })).toBe('abc');
		expect(fns.upper!({ value: 'AbC' })).toBe('ABC');
		expect(fns.replace!({ value: 'foo-bar-foo', pattern: 'foo', with: 'baz' })).toBe('baz-bar-baz');
		// Replacement is literal (no $& amplification).
		expect(fns.replace!({ value: 'foo', pattern: 'foo', with: '$&$&' })).toBe('$&$&');
		// Unsafe ReDoS or invalid pattern leaves text unchanged.
		expect(fns.replace!({ value: 'aaaaaa!', pattern: '(a+)+$', with: 'x' })).toBe('aaaaaa!');
		expect(fns.replace!({ value: 'a'.repeat(700), pattern: '^.*a.*a.*a.*b$', with: 'x' })).toBe('a'.repeat(700));
		expect(fns.replace!({ value: 'a'.repeat(2_000), pattern: 'a{1,65535}a{1,65535}b', with: 'x' })).toBe('a'.repeat(2_000));
		expect(fns.replace!({ value: 'abc', pattern: '(', with: 'x' })).toBe('abc');
		// Inputs longer than MAX_REGEX_VALUE_CODE_POINTS are returned unchanged.
		const overLimit = 'a'.repeat(4_097);
		expect(fns.replace!({ value: overLimit, pattern: 'a', with: 'b' })).toBe(overLimit);
		// Output growth in replace and join is capped.
		expect((fns.replace!({ value: 'a'.repeat(1_000), pattern: 'a', with: 'b'.repeat(200) }) as string).length).toBeLessThanOrEqual(65_536);
		expect((fns.join!({ values: Array.from({ length: 1_000 }, () => 'x'.repeat(200)), separator: '' }) as string).length).toBeLessThanOrEqual(65_536);
		// Non-string pattern must not coerce to "undefined" and replace it.
		expect(fns.replace!({ value: 'value is undefined here', pattern: undefined, with: 'X' })).toBe('value is undefined here');
		expect(fns.replace!({ value: 'value is null here', pattern: null, with: 'X' })).toBe('value is null here');
		expect(fns.replace!({ value: '123', pattern: 123, with: 'X' })).toBe('123');
	});

	it('handles count, join, filter, map, distinct, sort, and slice', () => {
		expect(fns.count!({ value: 'abc' })).toBe(3);
		expect(fns.count!({ value: [1, 2] })).toBe(2);
		expect(fns.count!({ value: 42 })).toBe(0);
		expect(fns.join!({ values: ['a', '', null, 'b', undefined] })).toBe('a, b');
		expect(fns.join!({ values: ['a', 'b'], separator: ' / ' })).toBe('a / b');

		const rows = [
			{ id: 2, status: 'open', name: 'Beta' },
			{ id: 1, status: 'done', name: 'Alpha' },
			{ id: 3, status: 'open', name: 'Alpha' },
		];
		expect(fns.filter!({ items: rows, by: 'status', equals: 'open' })).toEqual([rows[0], rows[2]]);
		expect(fns.map!({ items: rows, by: 'id' })).toEqual([2, 1, 3]);
		expect(fns.map!({ items: [{}], by: 'missing' })).toEqual([null]);
		expect(fns.distinct!({ items: rows, by: 'name' })).toEqual([rows[0], rows[1]]);
		expect(fns.sort!({ items: rows, by: 'id' })).toEqual([rows[1], rows[0], rows[2]]);
		expect(fns.sort!({ items: rows, by: 'id', descending: true })).toEqual([rows[2], rows[0], rows[1]]);
		expect((fns.sort!({ items: rows, by: 'name' }) as Array<{ name: string }>).map((r) => r.name)).toEqual(['Alpha', 'Alpha', 'Beta']);
		expect(fns.slice!({ items: [10, 20, 30, 40], start: 1, end: 3 })).toEqual([20, 30]);
		expect(fns.slice!({ items: [10, 20, 30], start: 1, end: null })).toEqual([20, 30]);
		expect(fns.slice!({ items: [10, 20, 30] })).toEqual([10, 20, 30]);
	});

	it('computes daysSince and returns null for invalid or non-date values', () => {
		expect(fns.daysSince!({ value: '2026-11-10T12:00:00Z' })).toBe(5);
		expect(fns.daysSince!({ value: now.getTime() - 2 * 86_400_000 })).toBe(2);
		expect(fns.daysSince!({ value: 'not-a-date' })).toBeNull();
		expect(fns.daysSince!({ value: null })).toBeNull();
		expect(fns.daysSince!({ value: {} })).toBeNull();
	});
});

describe('withContext', () => {
	it('replaces {$context} placeholders recursively and leaves other objects intact', () => {
		const input = {
			id: { $context: 'id' },
			missing: { $context: 'absent' },
			nested: [{ note: { $context: 'note' } }, 'literal'],
			notPlaceholder: { $context: 'id', extra: true },
		};
		expect(withContext(input, { id: 42, note: 'hi' })).toEqual({
			id: 42,
			missing: null,
			nested: [{ note: 'hi' }, 'literal'],
			notPlaceholder: { $context: 'id', extra: true },
		});
		expect(withContext('plain', { id: 1 })).toBe('plain');
	});
});

describe('tableField', () => {
	it('defaults value to a relative @path binding when omitted and preserves explicit values', () => {
		expect(tableField({ id: 'author/name', label: 'Author' })).toEqual({
			id: 'author/name',
			label: 'Author',
			value: { '@path': 'author/name' },
		});
		const explicit = { id: 'status', label: 'Status', value: { '@call': 'upper', args: { value: { '@path': 'status' } } } };
		expect(tableField(explicit)).toBe(explicit);
	});
});

describe('isA2UIBuild', () => {
	it('returns false for null, primitives, arrays, missing ui, and non-object ui', () => {
		expect(isA2UIBuild(null)).toBe(false);
		expect(isA2UIBuild(undefined)).toBe(false);
		expect(isA2UIBuild('build')).toBe(false);
		expect(isA2UIBuild([])).toBe(false);
		expect(isA2UIBuild({})).toBe(false);
		expect(isA2UIBuild({ ui: null })).toBe(false);
		expect(isA2UIBuild({ ui: [] })).toBe(false);
		expect(isA2UIBuild({ ui: 'a2ui/v1.0' })).toBe(false);
		const format = createA2UIFormat({ host: 'acme', catalogId: 'graft:acme' });
		expect(format.handles({ ui: null })).toBe(false);
		expect(format.handles({ ui: [] })).toBe(false);
		expect(isA2UIBuild({ ui: { protocol: 'a2ui/v1.0', catalogId: 'graft:acme', components: [] } })).toBe(true);
	});
});
