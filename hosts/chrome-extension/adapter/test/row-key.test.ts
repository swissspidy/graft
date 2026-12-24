import { describe, expect, it } from 'vitest';
import { rowKey } from '@swissspidy/graft-core/runtime';
import { rowKey as browserRowKey } from '../src/host/a2ui.ts';
import { rowKey as emdashRowKey } from '../../../emdash/adapter/src/host/blocks.ts';

describe('what identifies a row in a click', () => {
	it('is shared across core, browser, and EmDash hosts', () => {
		expect(browserRowKey).toBe(rowKey);
		expect(emdashRowKey).toBe(rowKey);
	});

	it('is its id, else what it holds, never its position', () => {
		expect(rowKey({ id: 7, title: 'A' })).toBe('7');
		// An id is never mistaken for the content of a row without one.
		expect(rowKey({ id: '~{"name":"B"}' })).not.toBe(rowKey({ name: 'B' }));
		expect(rowKey({ id: '=~x' })).not.toBe(rowKey({ id: '~x' }));
		const b = { title: 'B' };
		expect(rowKey(b)).toBe(rowKey({ title: 'B' }));
		expect(rowKey({ title: 'C' })).not.toBe(rowKey(b));
		expect(rowKey(b)).not.toContain('#');
		// Two rows a single 32-bit FNV-1a hash cannot tell apart are told apart.
		expect(rowKey({ name: 'ae60045d38674386' })).not.toBe(rowKey({ name: 'afaebb77f983fdc4' }));
		const long = (name: string) => ({ name, note: 'x'.repeat(80) });
		expect(rowKey(long('ae60045d38674386'))).not.toBe(rowKey(long('afaebb77f983fdc4')));
		expect(rowKey(long('a'))).toBe(rowKey(long('a')));
	});
});
