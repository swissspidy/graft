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
		let child: ChildProcess;
		try {
			child = serveNativeSite(site, { port, workers, stdio, detached });
		} catch (error) {
			await site.remove();
			throw error;
		}
		return {
			process: child,
			close: async () => {
				await stopGroup(child, 5_000, detached);
				await site.remove();
			},
		};
	}
	const playgroundPhp = php ?? DEFAULT_PHP;
	const dir = await mkdtemp(join(tmpdir(), 'graft-server-'));
	let child: ChildProcess;
	try {
		const blueprint = join(dir, 'blueprint.json');
		await writeFile(blueprint, JSON.stringify({ preferredVersions: { php: playgroundPhp, wp }, steps }));
		child = spawn(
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
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
	return {
		process: child,
		close: async () => {
			await stopGroup(child, 5_000, detached);
			await rm(dir, { recursive: true, force: true });
		},
	};
}

/**
 * Stops a process, with its children when `detached` is true, and waits for it,
 * so that nothing writes to its files afterwards. Killed when it takes longer
 * than `grace` ms.
 */
export async function stopGroup(child: ChildProcess, grace = 5_000, detached = true): Promise<void> {
	const running = () => child.exitCode === null && child.signalCode === null;
	if (child.pid === undefined || !running()) {
		return;
	}
	const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
	for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
		if (detached) {
			try {
				process.kill(-child.pid, signal);
			} catch {
				child.kill(signal);
			}
		} else {
			child.kill(signal);
		}
		await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, grace).unref())]);
		if (!running()) {
			return;
		}
	}
	throw new Error(`Process ${child.pid} does not stop.`);
}

/** Polls `ready` until it returns true while `child` stays alive, or throws on exit/error/timeout. */
export async function waitUntil(ready: () => Promise<boolean>, timeout: number, child: ChildProcess, label = 'WordPress'): Promise<void> {
	const start = Date.now();
	let spawnError: Error | undefined;
	const onError = (error: Error) => {
		spawnError = error;
	};
	const checkAlive = () => {
		if (spawnError) {
			throw new Error(`${label} failed to start: ${spawnError.message}`);
		}
		if (child.exitCode !== null || child.signalCode !== null) {
			throw new Error(`${label} exited with ${child.exitCode ?? child.signalCode} before it was ready.`);
		}
	};
	child.once('error', onError);
	let last: unknown;
	try {
		while (Date.now() - start < timeout) {
			checkAlive();
			let ok = false;
			try {
				ok = await ready();
			} catch (error) {
				last = error;
			}
			// Also when something answers: it would not be this server.
			checkAlive();
			if (ok) {
				return;
			}
			await new Promise((r) => setTimeout(r, 100));
		}
		throw new Error(`${label} did not start within ${timeout / 1000}s${last ? `: ${last instanceof Error ? last.message : String(last)}` : ''}.`);
	} finally {
		child.off('error', onError);
	}
}
