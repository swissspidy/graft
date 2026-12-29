import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { DEFAULT_PHP, PLAYGROUND_CLI } from './playground.ts';

/**
 * Builds the Playground demo, serves it locally, boots WordPress from its
 * blueprint the way playground.wordpress.net would (installing the plugin
 * from the zip, seeding, logging in), and checks the customizations appear
 * in wp-admin. Run `pnpm build` first.
 */

const files = 9500;
const site = 9401;
const out = await mkdtemp(join(tmpdir(), 'graft-demo-'));
const base = `http://127.0.0.1:${files}/`;

// Installs Playground's CLI meanwhile, for the server below. Both finish before a failure of either ends the test.
const prepared = await Promise.allSettled([
	run('npx', ['tsx', new URL('./demo.ts', import.meta.url).pathname, '--out', out, '--base-url', base]),
	run('npx', ['--yes', '--package', PLAYGROUND_CLI, '--', 'node', '--version']),
]);
for (const result of prepared) {
	if (result.status === 'rejected') {
		throw result.reason;
	}
}

const types: Record<string, string> = { '.json': 'application/json', '.zip': 'application/zip', '.php': 'text/plain', '.html': 'text/html' };
const server = createServer(async (req, res) => {
	try {
		const body = await readFile(join(out, (req.url ?? '/').replace(/^\//, '').replace(/\.\./g, '')));
		res.setHeader('content-type', types[extname(req.url ?? '')] ?? 'application/octet-stream');
		res.setHeader('access-control-allow-origin', '*');
		res.end(body);
	} catch {
		res.statusCode = 404;
		res.end();
	}
}).listen(files);

// The CLI does not apply the blueprint's preferredVersions; the web Playground does. Six
// workers, as in the e2e server: fewer can deadlock on file locks.
const playground = spawn('npx', ['--yes', PLAYGROUND_CLI, 'server', `--port=${site}`, '--wp=7.1', `--php=${DEFAULT_PHP}`, '--workers=6', `--blueprint=${join(out, 'blueprint.json')}`], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
const failures: string[] = [];
try {
	await new Promise<void>((resolve, reject) => {
		playground.stdout.on('data', (chunk: Buffer) => {
			process.stdout.write(chunk);
			if (chunk.toString().includes('Ready!')) {
				resolve();
			}
		});
		playground.on('exit', (code) => reject(new Error(`Playground exited with ${code}`)));
	});

	const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
	const page = await browser.newPage();
	const login = async (user: string) => {
		await page.context().clearCookies();
		await page.goto(`http://127.0.0.1:${site}/wp-login.php`);
		// WordPress can reset the password field just after it is filled (see e2e/login.ts): retry until the admin is reached.
		await expect(async () => {
			if (/\/wp-admin\//.test(page.url())) {
				return;
			}
			await page.fill('#user_login', user, { timeout: 5_000 });
			await page.fill('#user_pass', 'password', { timeout: 5_000 });
			await page.click('#wp-submit', { timeout: 5_000 });
			await page.waitForURL(/wp-admin/, { waitUntil: 'domcontentloaded', timeout: 20_000 });
		}).toPass({ timeout: 90_000 });
	};
	await login('admin');
	await page.goto(`http://127.0.0.1:${site}/wp-admin/index.php`);

	const check = async (what: string, run: () => Promise<unknown>) => {
		try {
			await run();
			console.log(`✔ ${what}`);
		} catch (error) {
			failures.push(what);
			console.log(`✖ ${what}: ${(error as Error).message.split('\n')[0]}`);
			// What the page showed, for the CI artifact: a screenshot, and any open dialogs with their buttons.
			await page.screenshot({ path: `test-results/demo-failure-${failures.length}.png` }).catch(() => {});
			const dialogs = await page
				.evaluate(() =>
					[...document.querySelectorAll('[role="dialog"]')].map(
						(d) => `${d.getAttribute('aria-label') ?? d.textContent?.trim().slice(0, 60)} [${[...d.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? b.textContent?.trim()).join(', ')}]`,
					),
				)
				.catch(() => []);
			console.log(`  at ${page.url()}${dialogs.length ? `, dialogs: ${dialogs.join('; ')}` : ''}`);
		}
	};
	const widget = (id: string) => page.locator(`#graft-${id}`);
	await check('the headline check flags a shouting headline', () =>
		widget('headline-check').locator('tbody tr', { hasText: 'BUDGET SHOWDOWN TONIGHT' }).getByText('All caps').waitFor({ timeout: 30_000 }),
	);
	await check('stale drafts shows a draft untouched for 45 days', () => widget('stale-drafts').getByText('45', { exact: true }).waitFor({ timeout: 30_000 }));
	await check('pending by author filters by author', async () => {
		// Author buttons' action ids are "author-" and the lowercased display name.
		await widget('pending-by-author').locator('[data-graft-action="author-grace hopper"]').click({ timeout: 30_000 });
		// The list filters locally: wait for Ada's post to go.
		await widget('pending-by-author').locator('tbody tr', { hasText: 'BUDGET SHOWDOWN' }).waitFor({ state: 'detached', timeout: 30_000 });
		await widget('pending-by-author').locator('tbody tr', { hasText: 'Library hours' }).waitFor();
	});
	await page.goto(`http://127.0.0.1:${site}/wp-admin/tools.php?page=graft-customizations`);
	await check('waiting-posts waits for approval', () => page.locator('[data-graft-spec="waiting-posts"] [data-graft-state]', { hasText: 'Needs approval' }).waitFor({ timeout: 30_000 }));
	await check('a dry run of waiting-too-long finds the post left in review for nine days', async () => {
		await page.locator('[data-graft-trigger="waiting-too-long/flag-stale"]').getByRole('button', { name: 'Dry run' }).click({ timeout: 30_000 });
		await page.locator('[data-graft-trigger-message]', { hasText: 'Parking fees' }).waitFor({ timeout: 30_000 });
	});
	// The review queue is for editors and contributors.
	await login('edna');
	await page.goto(`http://127.0.0.1:${site}/wp-admin/admin.php?page=graft-review-queue`);
	await check('the review queue lists pending posts for the editor', () => page.locator('.graft-page table tbody tr', { hasText: 'Library hours' }).waitFor({ timeout: 30_000 }));
	await page.screenshot({ path: 'test-results/demo-review-queue.png' });
	await page.goto(`http://127.0.0.1:${site}/wp-admin/admin.php?page=graft-kanban-board`);
	await check('the board shows pending posts in their column, with Publish for the editor', () =>
		page.locator('[data-graft-drop-target="pending"] [data-graft-draggable]', { hasText: 'Library hours' }).locator('[data-graft-action="publish"]').waitFor({ timeout: 30_000 }),
	);
	await page.screenshot({ path: 'test-results/demo-board.png', fullPage: true });
	await check('the publish checklist shows in the block editor', async () => {
		const guide = page.getByRole('dialog', { name: /welcome/i });
		await page.addLocatorHandler(guide, () => guide.getByRole('button', { name: /close/i }).click());
		await page.goto(`http://127.0.0.1:${site}/wp-admin/edit.php`);
		await page.locator('#the-list').getByRole('link', { name: 'Year in review (outline)', exact: true }).first().click();
		const toggle = page.getByRole('button', { name: 'Publish checklist' });
		await toggle.waitFor({ timeout: 60_000 });
		const panel = page.locator('.graft-editor-panel');
		// Not toggle.getAttribute('aria-expanded'): it does not run the handler, and the guide can
		// open after the toggle shows, hiding it from getByRole, so it waits out its timeout.
		if (!(await panel.isVisible())) {
			await toggle.click();
		}
		await panel.getByText('✗ Excerpt of at least 50 characters (0 now)').waitFor({ timeout: 30_000 });
		await panel.getByLabel('Excerpt').fill('Twelve months of council votes, storms and a new school, in one look back.');
		await panel.getByText('✓ Excerpt of at least 50 characters').waitFor();
		await page.screenshot({ path: 'test-results/demo-publish-checklist.png' });
	});
	await browser.close();
} finally {
	// npx starts the server as a child: stop the whole group.
	try {
		process.kill(-playground.pid!, 'SIGTERM');
	} catch {
		// Already gone.
	}
	server.close();
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nThe demo works.');
process.exit(failures.length ? 1 : 0);

function run(command: string, args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: 'inherit' });
		child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`))));
	});
}
