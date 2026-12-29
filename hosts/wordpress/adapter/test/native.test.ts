import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNativePhp } from '../src/native.ts';
import { DEFAULT_PHP, NATIVE_PHP } from '../src/playground-version.ts';

describe('useNativePhp', () => {
	afterEach(() => vi.unstubAllEnvs());

	it('is off unless asked for', async () => {
		vi.stubEnv('GRAFT_PHP', '');
		expect(await useNativePhp('7.1')).toBe(false);
		vi.stubEnv('GRAFT_PHP', 'playground');
		expect(await useNativePhp('7.1')).toBe(false);
	});

	it('rejects unknown GRAFT_PHP values', async () => {
		vi.stubEnv('GRAFT_PHP', '1');
		await expect(useNativePhp('7.1')).rejects.toThrow('Unknown GRAFT_PHP="1"');
	});

	it('leaves other PHP versions and unreleased WordPress to Playground', async () => {
		vi.stubEnv('GRAFT_PHP', 'native');
		expect(await useNativePhp('7.1', '7.4')).toBe(false);
		expect(await useNativePhp('7.1', DEFAULT_PHP)).toBe(false);
		expect(await useNativePhp('nightly')).toBe(false);
		expect(await useNativePhp('beta')).toBe(false);
	});

	it('fails rather than falling back when the PHP it needs is not installed', async () => {
		vi.stubEnv('GRAFT_PHP', 'native');
		vi.stubEnv('PATH', '/nonexistent');
		await expect(useNativePhp('7.1')).rejects.toThrow(`needs PHP ${NATIVE_PHP}`);
	});
});
