import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PHP, paths } from './playground.ts';
import { protocolSandbox, type ProtocolSandbox } from './sandbox-protocol.ts';
import { startWordPressServer } from './wordpress-server.ts';

export interface WordPressSandbox extends ProtocolSandbox {
	readonly url: string;
	close(): Promise<void>;
}

export interface SandboxOptions {
	wp?: string;
	php?: string;
	/** Log Playground output. */
	verbose?: boolean;
}

const sandboxDir = fileURLToPath(new URL('../../playground/sandbox', import.meta.url));

/**
 * Boots a throwaway WordPress with the Graft plugin and the sandbox
 * endpoint, for the verifier: in Playground, or on native PHP for tests (see
 * native.ts). Nothing in it is tenant data; every check resets it and seeds
 * its own fixtures.
 */
export async function startSandbox({ wp = '7.1', php = DEFAULT_PHP, verbose = false }: SandboxOptions = {}): Promise<WordPressSandbox> {
	const port = await freePort();
	const token = randomBytes(24).toString('hex');
	const server = await startWordPressServer({
		port,
		wp,
		php,
		workers: 1,
		mounts: { [paths.plugin]: '/wordpress/wp-content/plugins/graft', [sandboxDir]: '/wordpress/graft-sandbox' },
		steps: [
			{ step: 'defineWpConfigConsts', consts: { GRAFT_SANDBOX_TOKEN: token } },
			{ step: 'activatePlugin', pluginPath: 'graft/graft.php' },
			{
				step: 'writeFile',
				path: '/wordpress/wp-content/mu-plugins/graft-canary.php',
				data: "<?php require ABSPATH . 'graft-sandbox/canary.php'; require ABSPATH . 'graft-sandbox/model.php';",
			},
		],
		verbose,
	});
	const url = `http://127.0.0.1:${port}/graft-sandbox/`;

	const op = async <T>(body: Record<string, unknown>): Promise<T> => {
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-Graft-Sandbox': token },
			body: JSON.stringify(body),
		});
		const text = await response.text();
		let data: unknown;
		try {
			data = JSON.parse(text);
		} catch {
			throw new Error(`Sandbox answered ${body.op} with non-JSON (${response.status}): ${text.slice(0, 500)}`);
		}
		if (!response.ok) {
			throw new Error(`Sandbox ${body.op} failed (${response.status}): ${JSON.stringify(data)}`);
		}
		return data as T;
	};

	try {
		await waitUntil(async () => (await op<{ ok?: boolean }>({})).ok === true, 240_000, server.process);
	} catch (error) {
		await server.close();
		throw error;
	}

	return { ...protocolSandbox((body) => op(body)), url, close: server.close };
}

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('No port'))));
		});
	});
}

async function waitUntil(ready: () => Promise<boolean>, timeout: number, child: ChildProcess): Promise<void> {
	const start = Date.now();
	let last: unknown;
	while (Date.now() - start < timeout) {
		if (child.exitCode !== null) {
			throw new Error(`WordPress exited with ${child.exitCode} before the sandbox was ready.`);
		}
		try {
			if (await ready()) {
				return;
			}
		} catch (error) {
			last = error;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`The sandbox did not start within ${timeout / 1000}s: ${last instanceof Error ? last.message : String(last)}`);
}
