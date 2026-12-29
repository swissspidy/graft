import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wordpressA2UIFormat } from '../adapter/src/a2ui.ts';
import { exampleFixtures, examplesDir, modelAnswers } from '../adapter/src/fixtures.ts';
import { paths } from '../adapter/src/playground.ts';
import { startWordPressServer, type WordPressServer } from '../adapter/src/wordpress-server.ts';

/**
 * The seeded WordPress of the end-to-end tests: the plugin active, test
 * users and posts, and the example specs verified, attached and approved.
 * Run `pnpm build` first so the plugin has its client bundle.
 */

const wp = process.env.GRAFT_E2E_WP ?? '7.1';
const results = (name: string) => fileURLToPath(new URL(`../../../test-results/${name}`, import.meta.url));
const prepared = results('e2e-fixtures');

/** Files the seed of the site on `port` writes, such as the admin's application password. */
export const siteFiles = (port: number) => results(`e2e-site-${port}`);

/** Verifies the example builds (a site only serves verified ones) and writes what every site is seeded from. */
export async function prepareFixtures(): Promise<void> {
	await rm(prepared, { recursive: true, force: true });
	await mkdir(prepared, { recursive: true });
	const surface = JSON.parse(await readFile(join(paths.surfaces, `${wp}.json`), 'utf8'));
	const verificationsDir = process.env.GRAFT_VERIFICATIONS_DIR;
	await writeFile(
		join(prepared, 'examples.json'),
		JSON.stringify(await exampleFixtures({ verifyAgainst: surface, ...(verificationsDir ? { verificationsDir } : {}) })),
	);
	// The scripted model answers with the waiting-posts build, for authoring tests:
	// an A2UI surface, the format wp-admin builds new customizations in.
	await writeFile(join(prepared, 'model.json'), JSON.stringify(modelAnswers(JSON.parse(await readFile(join(examplesDir, 'builds/waiting-posts.json'), 'utf8')), wordpressA2UIFormat)));
}

/** Starts a site of its own on `port`; it may still be booting. Needs prepareFixtures(). */
export async function startSite(port: number): Promise<WordPressServer> {
	const dir = siteFiles(port);
	await rm(dir, { recursive: true, force: true });
	await cp(prepared, dir, { recursive: true });
	return startWordPressServer({
		port,
		wp,
		// The CLI drops to cpus-1 workers on small runners (3 on CI) and warns that fewer than
		// 6 can deadlock on file locks; the dashboard's parallel requests hung a login there.
		workers: 6,
		mounts: {
			[paths.plugin]: '/wordpress/wp-content/plugins/graft',
			[paths.playground]: '/graft-playground',
			[dir]: '/graft-fixtures',
		},
		steps: [
			// Application passwords need HTTPS or a local environment.
			{
				step: 'defineWpConfigConsts',
				consts: {
					WP_ENVIRONMENT_TYPE: 'local',
					// No update checks or other requests to wordpress.org from the server: the first
					// admin page after login makes them inline, which can take over a minute on CI.
					WP_HTTP_BLOCK_EXTERNAL: true,
					// A spawn of WP-Cron that never arrives holds a lock this long, 60 seconds by default.
					WP_CRON_LOCK_TIMEOUT: 2,
					// Verifying in the admin's browser needs playground.wordpress.net;
					// CI turns it on with GRAFT_E2E_BROWSER_VERIFY=1.
					GRAFT_BROWSER_VERIFICATION: process.env.GRAFT_E2E_BROWSER_VERIFY === '1',
				},
			},
			{ step: 'activatePlugin', pluginPath: 'graft/graft.php' },
			{ step: 'runPHP', code: "<?php require getenv( 'GRAFT_ROOT' ) . '/graft-playground/seed-e2e.php';" },
			{
				step: 'writeFile',
				path: '/wordpress/wp-content/mu-plugins/graft-e2e-model.php',
				data: "<?php require getenv( 'GRAFT_ROOT' ) . '/graft-playground/e2e-model.php';",
			},
			{
				step: 'writeFile',
				path: '/wordpress/wp-content/mu-plugins/graft-e2e-outdate.php',
				data: "<?php require getenv( 'GRAFT_ROOT' ) . '/graft-playground/e2e-outdate.php';",
			},
		],
		verbose: process.env.GRAFT_E2E_VERBOSE === '1',
		// Playwright stops its whole process group.
		detached: false,
	});
}
