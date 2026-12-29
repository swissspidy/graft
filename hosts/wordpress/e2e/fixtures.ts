import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test as base } from '@playwright/test';
import { siteFiles, startSite } from './site.ts';

/**
 * Each worker has a WordPress of its own, so spec files run at the same
 * time without seeing each other's posts. A file still cannot assume a
 * fresh one: a worker may run several, in alphabetical order when it is
 * the only one.
 */

export interface Site {
	url: string;
	/** An application password of the admin, for `graft site`. */
	appPassword: string;
}

export const test = base.extend<object, { site: Site }>({
	site: [
		// eslint-disable-next-line no-empty-pattern
		async ({}, use, { parallelIndex }) => {
			const port = 9400 + parallelIndex;
			const url = `http://127.0.0.1:${port}`;
			// Refuse to test another process's site.
			if (await answers(url)) {
				throw new Error(`Port ${port} is in use: stop what is running there (server.ts?) first.`);
			}
			const server = await startSite(port);
			try {
				while (!(await answers(`${url}/wp-login.php`))) {
					if (server.process.exitCode !== null) {
						throw new Error(`WordPress exited with ${server.process.exitCode}. Set GRAFT_E2E_VERBOSE=1 for its output.`);
					}
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				await use({ url, appPassword: (await readFile(join(siteFiles(port), 'app-password.txt'), 'utf8')).trim() });
			} finally {
				await server.close();
			}
		},
		{ scope: 'worker', timeout: 300_000 },
	],
	baseURL: async ({ site }, use) => {
		await use(site.url);
	},
});

/** Whether a page is served; Playground answers 502 while it boots. */
async function answers(url: string): Promise<boolean> {
	try {
		return (await fetch(url, { redirect: 'manual' })).status < 500;
	} catch {
		return false;
	}
}

export { expect } from '@playwright/test';
