import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNativeSite, runNativeScript, useNativePhp } from './native.ts';
import { DEFAULT_PHP, PLAYGROUND_CLI } from './playground-version.ts';

export { DEFAULT_PHP, PLAYGROUND_CLI, playgroundVersion } from './playground-version.ts';

export const paths = {
	plugin: fileURLToPath(new URL('../../plugin', import.meta.url)),
	playground: fileURLToPath(new URL('../../playground', import.meta.url)),
	surfaces: fileURLToPath(new URL('../../plugin/surfaces', import.meta.url)),
};

export interface RunPhpOptions {
	/** WordPress version, e.g. 7.1, latest, beta or nightly. */
	wp: string;
	/** PHP version; the engine's own (NATIVE_PHP or DEFAULT_PHP) when omitted. */
	php?: string;
	/** Script path inside the Playground file system, under /graft-playground. */
	script: string;
	/** Extra mounts: host path → Playground path. */
	mounts?: Record<string, string>;
}

/**
 * Boots WordPress in Playground with the Graft plugin mounted and active,
 * runs one PHP script and returns its standard output. Tests may use native
 * PHP instead (see native.ts).
 */
export async function runPhp({ wp, php, script, mounts = {} }: RunPhpOptions): Promise<string> {
	if (await useNativePhp(wp, php)) {
		const site = await createNativeSite({
			wp,
			cli: PLAYGROUND_CLI,
			mounts: { [paths.plugin]: '/wordpress/wp-content/plugins/graft', [paths.playground]: '/graft-playground', ...mounts },
			steps: [{ step: 'activatePlugin', pluginPath: 'graft/graft.php' }],
		});
		try {
			return await runNativeScript(site, script);
		} finally {
			await site.remove();
		}
	}
	const playgroundPhp = php ?? DEFAULT_PHP;
	// With a blueprint, Playground takes versions from the blueprint and
	// ignores --php, so each run gets a copy with preferredVersions set.
	const blueprint = JSON.parse(await readFile(join(paths.playground, 'blueprint.json'), 'utf8')) as object;
	const dir = await mkdtemp(join(tmpdir(), 'graft-playground-'));
	const blueprintFile = join(dir, 'blueprint.json');
	await writeFile(blueprintFile, JSON.stringify({ ...blueprint, preferredVersions: { php: playgroundPhp, wp } }));
	const args = [
		'--yes',
		PLAYGROUND_CLI,
		'php',
		`--wp=${wp}`,
		`--php=${playgroundPhp}`,
		'--verbosity=quiet',
		`--mount=${paths.plugin}:/wordpress/wp-content/plugins/graft`,
		`--mount=${paths.playground}:/graft-playground`,
		...Object.entries(mounts).map(([from, to]) => `--mount=${from}:${to}`),
		`--blueprint=${blueprintFile}`,
		'--',
		script,
	];
	try {
		return await spawnOutput('npx', args, `${script} on WordPress ${wp}, PHP ${playgroundPhp}`);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function spawnOutput(command: string, args: string[], what: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		// Decoded as streams, so a character split across two chunks stays one character.
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
		child.on('error', reject);
		child.on('close', (code) => {
			if (code === 0) {
				resolve(stdout);
			} else {
				reject(new Error(`Playground exited with ${code} running ${what}:\n${stderr || stdout}`));
			}
		});
	});
}

/** Parses the last line of output that is a JSON object. */
export function lastJsonLine(output: string): unknown {
	const line = output
		.trim()
		.split('\n')
		.reverse()
		.find((l) => l.trimStart().startsWith('{'));
	if (!line) {
		throw new Error(`No JSON in output:\n${output}`);
	}
	return JSON.parse(line);
}
