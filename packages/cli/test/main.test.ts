import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/main.ts';

describe('CLI main argument parsing and exit codes', () => {
	const originalEnv = { ...process.env };

	beforeEach(() => {
		delete process.env.GRAFT_SITE;
		delete process.env.GRAFT_USER;
		delete process.env.GRAFT_APP_PASSWORD;
		delete process.env.GRAFT_TOKEN;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		process.env = { ...originalEnv };
	});

	it('prints usage with --verbose on bundle and --model on canary for subcommand --help', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		for (const argv of [
			['--help'],
			['validate', '--help'],
			['build', '--help'],
			['check', '--help'],
			['verify', '--help'],
			['bundle', '--help'],
			['compile', '--help'],
			['canary', '--help'],
			['site', '--help'],
			['site', 'verify', '--help'],
		]) {
			log.mockClear();
			expect(await main(argv)).toBe(0);
			const output = String(log.mock.calls[0]?.[0]);
			expect(output).toContain('Usage: graft <command> [options]');
			expect(output).toContain('--verbose          Show the sandbox\'s output');
			expect(output).toContain('--model <id>       Model for --regenerate');
		}
	});

	it('rejects extra positional arguments on build, compile, and site commands', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(await main(['build', 'a.json', 'b.json', '--surface', 's.json'])).toBe(2);
		expect(await main(['compile', 'a.md', 'b.md', '--surface', 's.json'])).toBe(2);
		expect(await main(['site', 'verify', 'extra', '--site', 'https://x.test', '--token', 't'])).toBe(2);
		expect(await main(['site', 'pull', 'extra', '--site', 'https://x.test', '--token', 't', '--out', '/tmp/x'])).toBe(2);
		expect(await main(['site', 'install', 'a.md', 'b.json', 'c.json', '--site', 'https://x.test', '--token', 't'])).toBe(2);
		expect(err).toHaveBeenCalled();
	});

	it('rejects mutually exclusive --to and --scenario in canary and catches modelClient errors', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(await main(['canary', '--corpus', 'c', '--from', 'a.json', '--to', 'b.json', '--scenario', 's'])).toBe(2);
		expect(String(err.mock.calls.at(-1)?.[0])).toContain('either --to or --scenario, not both');

		delete process.env.GRAFT_GEMINI_API_KEY;
		delete process.env.GEMINI_API_KEY;
		delete process.env.GOOGLE_API_KEY;
		expect(
			await main(['canary', '--corpus', 'c', '--from', 'a.json', '--scenario', 's', '--regenerate', '--model', 'gemini-2.5-flash']),
		).toBe(2);
		expect(String(err.mock.calls.at(-1)?.[0])).toContain('Missing GEMINI_API_KEY');
	});

	it('validates site action before credentials and rejects conflicting EmDash + WordPress credentials', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		delete process.env.GRAFT_SITE;
		delete process.env.GRAFT_USER;
		delete process.env.GRAFT_APP_PASSWORD;
		delete process.env.GRAFT_TOKEN;

		expect(await main(['site', 'unknown'])).toBe(2);
		expect(String(err.mock.calls.at(-1)?.[0])).toContain('use "discover", "verify", "pull" or "install"');

		expect(await main(['site', 'discover', 'extra', '--site', 'https://x.test', '--user', 'admin', '--password', 'pw'])).toBe(2);
		expect(await main(['site', 'discover', '--site', 'https://x.test', '--token', 'tok'])).toBe(2);

		expect(
			await main(['site', 'verify', '--site', 'https://x.test', '--token', 'tok', '--user', 'admin', '--password', 'pw']),
		).toBe(2);
		expect(String(err.mock.calls.at(-1)?.[0])).toContain('not both');

		const fetchSpy = vi.spyOn(globalThis, 'fetch');
		for (const extra of [['--user', 'admin'], ['--password', 'pw']]) {
			err.mockClear();
			expect(await main(['site', 'verify', '--site', 'https://x.test', '--token', 'tok', ...extra])).toBe(2);
			expect(String(err.mock.calls.at(-1)?.[0])).toContain('not both');
		}
		expect(fetchSpy).not.toHaveBeenCalled();

		expect(
			await main(['site', 'install', 'a.md', 'b.json', '--site', 'https://x.test', '--token', 'tok', '--user', 'admin', '--password', 'pw']),
		).toBe(2);
		expect(String(err.mock.calls.at(-1)?.[0])).toContain('not both');
	});

	it('exits 1 when site verify skips a build', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					data: {
						specs: [
							{
								id: 'my-spec',
								title: 'My spec',
								grant: [],
								versions: [
									{
										n: 1,
										source: '---\ngraft: "1"\n---',
										specHash: 'sha256:abc',
										state: 'draft',
										build: { surface: { hash: 'sha256:missing' }, spec: { id: 'my-spec', hash: 'sha256:abc' } },
										scopes: [],
									},
								],
							},
						],
					},
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			),
		);

		const code = await main([
			'site',
			'verify',
			'--site',
			'https://emdash.test',
			'--token',
			'tok',
			'--surfaces',
			'/nonexistent/dir/for/test',
		]);
		expect(code).toBe(1);
	});
});
