import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareFixtures } from './site.ts';

/** Builds the plugin's client and prepares the fixtures, once for all workers. */
export default async function setup(): Promise<void> {
	execFileSync('pnpm', ['build'], { cwd: fileURLToPath(new URL('../../..', import.meta.url)), stdio: ['ignore', 'ignore', 'inherit'] });
	await prepareFixtures();
}
