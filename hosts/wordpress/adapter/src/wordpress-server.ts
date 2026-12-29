import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeSite, serveNativeSite, useNativePhp, type SiteStep } from './native.ts';
import { DEFAULT_PHP, PLAYGROUND_CLI } from './playground-version.ts';

export interface WordPressServerOptions {
	port: number;
	wp: string;
	/** PHP version; the engine's own (NATIVE_PHP or DEFAULT_PHP) when omitted. */
	php?: string;
	workers: number;
	/** Host path → path in the site. */
	mounts: Record<string, string>;
	/** Blueprint steps. PHP in them finds the site under getenv( 'GRAFT_ROOT' ), empty in Playground. */
	steps: SiteStep[];
	verbose?: boolean;
	/** Whether the server gets its own process group. Not when whoever runs this process stops its whole group, as Playwright does. Default true. */
	detached?: boolean;
}

export interface WordPressServer {
	/** The server, which may still be starting. */
	process: ChildProcess;
	/** Stops the server and removes its files. */
	close(): Promise<void>;
}

/** Starts a throwaway WordPress on a port of 127.0.0.1, in Playground or on native PHP. */
export async function startWordPressServer({ port, wp, php, workers, mounts, steps, verbose = false, detached = true }: WordPressServerOptions): Promise<WordPressServer> {
	const stdio = verbose ? 'inherit' : 'ignore';
	if (await useNativePhp(wp, php)) {
		const site = await createNativeSite({ wp, cli: PLAYGROUND_CLI, url: `http://127.0.0.1:${port}`, mounts, steps });
		const child = serveNativeSite(site, { port, workers, stdio, detached });
		return {
			process: child,
			close: async () => {
				await stopGroup(child);
				await site.remove();
			},
		};
	}
	const playgroundPhp = php ?? DEFAULT_PHP;
	const dir = await mkdtemp(join(tmpdir(), 'graft-server-'));
	const blueprint = join(dir, 'blueprint.json');
	await writeFile(blueprint, JSON.stringify({ preferredVersions: { php: playgroundPhp, wp }, steps }));
	const child = spawn(
		'npx',
		[
			'--yes',
			PLAYGROUND_CLI,
			'server',
			`--port=${port}`,
			`--wp=${wp}`,
			`--php=${playgroundPhp}`,
			`--workers=${workers}`,
			...Object.entries(mounts).map(([from, to]) => `--mount=${from}:${to}`),
			`--blueprint=${blueprint}`,
		],
		{ stdio, detached },
	);
	return {
		process: child,
		close: async () => {
			await stopGroup(child);
			await rm(dir, { recursive: true, force: true });
		},
	};
}

/**
 * Stops a process, with its children when it is detached, and waits for it,
 * so that nothing writes to its files afterwards. Killed when it takes longer
 * than `grace` ms.
 */
export async function stopGroup(child: ChildProcess, grace = 5_000): Promise<void> {
	const running = () => child.exitCode === null && child.signalCode === null;
	if (child.pid === undefined || !running()) {
		return;
	}
	const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
	for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
		try {
			process.kill(-child.pid, signal);
		} catch {
			child.kill(signal);
		}
		await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, grace).unref())]);
		if (!running()) {
			return;
		}
	}
	throw new Error(`Process ${child.pid} does not stop.`);
}
