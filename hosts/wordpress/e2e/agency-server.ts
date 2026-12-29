import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exampleFixtures, examplesDir } from '../adapter/src/fixtures.ts';
import { paths } from '../adapter/src/playground.ts';
import { startWordPressServer } from '../adapter/src/wordpress-server.ts';

/**
 * Serves the Riverside Arts Centre, a client site an agency built
 * (playground/sites/riverside.php), for the agency end-to-end tests on port
 * 9402: events with custom fields and types, the agency's policy, its
 * managed customizations (examples/agency/managed) and the centre's own
 * Family friendly action waiting for approval.
 * Run `pnpm build` first so the plugin has its client bundle.
 */

const port = process.env.GRAFT_E2E_AGENCY_PORT ?? '9402';
const agencyDir = join(examplesDir, 'agency');
const dir = fileURLToPath(new URL('../../../test-results/e2e-agency', import.meta.url));
await rm(dir, { recursive: true, force: true });
await mkdir(dir, { recursive: true });
const surface = JSON.parse(await readFile(join(agencyDir, 'surface.json'), 'utf8'));
const verificationsDir = process.env.GRAFT_AGENCY_VERIFICATIONS_DIR ?? process.env.GRAFT_VERIFICATIONS_DIR;
await writeFile(
	join(dir, 'examples.json'),
	JSON.stringify(await exampleFixtures({ dir: agencyDir, verifyAgainst: surface, ...(verificationsDir ? { verificationsDir } : {}) })),
);
const server = await startWordPressServer({
	port: Number(port),
	wp: '7.1',
	workers: 6,
	mounts: {
		[paths.plugin]: '/wordpress/wp-content/plugins/graft',
		[paths.playground]: '/graft-playground',
		[agencyDir]: '/graft-agency',
		[join(agencyDir, 'managed')]: '/wordpress/wp-content/graft-managed',
		[dir]: '/graft-fixtures',
	},
	steps: [
		{
			step: 'defineWpConfigConsts',
			// No server-side requests to wordpress.org (see e2e/server.ts).
			consts: { WP_ENVIRONMENT_TYPE: 'local', WP_HTTP_BLOCK_EXTERNAL: true, GRAFT_BROWSER_VERIFICATION: process.env.GRAFT_E2E_BROWSER_VERIFY === '1' },
		},
		{
			step: 'writeFile',
			path: '/wordpress/wp-content/mu-plugins/riverside.php',
			data: "<?php require getenv( 'GRAFT_ROOT' ) . '/graft-playground/sites/riverside.php';",
		},
		{ step: 'activatePlugin', pluginPath: 'graft/graft.php' },
		{ step: 'runPHP', code: "<?php require getenv( 'GRAFT_ROOT' ) . '/graft-playground/seed-agency.php';" },
	],
	verbose: true,
	detached: false,
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => void server.close().then(() => process.exit(0)));
}
server.process.on('exit', (code) => void server.close().then(() => process.exit(code ?? 0)));
