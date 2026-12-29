import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { expect, test, type Site } from './fixtures.ts';
import { login } from './login.ts';

/**
 * What administrators do with customizations in wp-admin and with `graft
 * site`: review and approve one, write one, verify it from the command line
 * and pull them all. Tests run in order: each goes on with the last one's.
 */
test.describe.configure({ mode: 'serial' });

// The customizations approved here list pending posts, and are expected to be empty.
test.beforeAll(async ({ browser }) => {
	const page = await browser.newPage();
	await login(page, 'editor');
	const pending = (await page.evaluate(() => window.wp.apiFetch({ path: '/wp/v2/posts?status=pending' }))) as Array<{ id: number }>;
	for (const { id } of pending) {
		await page.evaluate((path) => window.wp.apiFetch({ path, method: 'POST', data: { status: 'publish' } }), `/wp/v2/posts/${id}`);
	}
	await page.close();
});

test('admins review a customization in plain language, approve it, and it appears', async ({ page }) => {
	await login(page, 'admin');
	await page.goto('/wp-admin/index.php');
	await expect(page.locator('#graft-waiting-posts')).toHaveCount(0);

	await page.goto('/wp-admin/tools.php?page=graft-customizations');
	const card = page.locator('[data-graft-spec="waiting-posts"]');
	await expect(card.locator('[data-graft-state]')).toHaveText('Needs approval');
	await expect(card.locator('.graft-permissions')).toContainText('See posts you can edit, including drafts and pending posts (not granted yet)');
	await expect(card.locator('.graft-checks')).toContainText('Shows at most five posts');
	await expect(card.locator('.graft-checks')).toContainText(
		'Given an editor "e" and no posts, when "e" opens it, then the list is empty and the page says "Nothing is waiting".',
	);
	await page.screenshot({ path: 'test-results/customizations.png', fullPage: true });

	await card.getByRole('button', { name: 'Approve' }).click();
	await expect(card.locator('[data-graft-state]')).toHaveText('Active');
	await expect(card.locator('.graft-permissions')).toContainText('(granted)');

	await page.goto('/wp-admin/index.php');
	const widget = page.locator('#graft-waiting-posts');
	await expect(widget).toContainText('Waiting for review');
	await expect(widget.locator('[data-graft-empty]')).toHaveText('Nothing is waiting');
});

/** Whether wp-admin verifies builds in Playground in the browser (CI only). */
const browserVerify = process.env.GRAFT_E2E_BROWSER_VERIFY === '1';

const copySource = readFileSync(new URL('../../../examples/specs/waiting-posts.md', import.meta.url), 'utf8')
	.replace('id: waiting-posts', 'id: waiting-copy')
	.replace('# Waiting for review', '# Waiting (copy)');

test('admins write a spec in wp-admin, see it validated, and build it', async ({ page }) => {
	test.setTimeout(240_000);
	await login(page, 'admin');
	await page.goto('/wp-admin/tools.php?page=graft-customizations');
	await page.getByRole('button', { name: 'New customization' }).click();
	const editor = page.locator('#graft-spec-source');
	await expect(editor).toHaveCount(0);
	await page.getByRole('button', { name: 'Write spec manually' }).click();
	await expect(editor).toBeVisible();

	await editor.fill(copySource.replace('posts:read', 'posts:delete'));
	await expect(page.locator('.graft-diagnostics')).toContainText('Line 10:');
	await expect(page.getByRole('button', { name: 'Build it' })).toBeDisabled();

	await editor.fill(copySource);
	await expect(page.locator('.graft-diagnostics')).toContainText('Valid for this site.');
	await page.getByRole('button', { name: 'Build it' }).click();
	const card = page.locator('[data-graft-spec="waiting-copy"]');
	if (browserVerify) {
		// Checks ran in a private WordPress in this browser. The notice says why when they could not.
		const notice = page.locator('.components-notice__content', { hasText: '"Waiting (copy)" was built' });
		await expect(notice).toBeVisible({ timeout: 180_000 });
		await expect(notice).toContainText('"Waiting (copy)" was built and verified.');
		await expect(card.locator('[data-graft-state]').first()).toHaveText('Needs approval');
		await expect(card).toContainText('verified');
	} else {
		await expect(page.locator('.components-notice__content', { hasText: '"Waiting (copy)" was built.' })).toBeVisible({ timeout: 30_000 });
		await expect(card.locator('[data-graft-state]')).toHaveText('Draft');
		await expect(card).toContainText('not verified yet');
	}
	await expect(page.locator('.graft-build-log')).toHaveCount(0);
	await expect(card.locator('.graft-checks')).toContainText('Shows at most five posts');
});

test('the customizations screen says who changed what, and offers a customization for one person', async ({ page }) => {
	await login(page, 'admin');
	await page.goto('/wp-admin/tools.php?page=graft-customizations');
	const history = page.locator('[data-graft-history]');
	await history.getByRole('button', { name: 'Show what changed' }).click();
	// The seed approved the examples; every approval says what it allowed.
	await expect(history.locator('[data-graft-change="approve"]').first()).toContainText('approved');
	await expect(history.locator('[data-graft-change="approve"]').first()).toContainText('allowing:');
	await expect(page.locator('[data-graft-not-served]')).toHaveCount(0);
	await expect(page.locator('[data-graft-safe-mode]')).toHaveCount(0);

	await page.getByRole('button', { name: 'New customization' }).click();
	await expect(page.getByRole('checkbox', { name: 'Only for me' })).not.toBeChecked();
});

const graft = async (site: Site, ...args: string[]) => {
	const { stdout } = await promisify(execFile)(
		'npx',
		['tsx', 'packages/cli/src/main.ts', ...args, '--site', site.url, '--user', 'admin', '--password', site.appPassword],
		{ cwd: new URL('../../..', import.meta.url).pathname, timeout: 300_000 },
	);
	return stdout;
};

test('graft site verify verifies the draft built in wp-admin, and the admin approves it', async ({ page, site }) => {
	test.setTimeout(360_000);
	const output = await graft(site, 'site', 'verify');
	expect(output).toContain(
		browserVerify ? 'Nothing to verify: every build on the site has a passing verification.' : 'waiting-copy v1  ✔ verified → needs approval',
	);

	await login(page, 'admin');
	await page.goto('/wp-admin/tools.php?page=graft-customizations');
	const card = page.locator('[data-graft-spec="waiting-copy"]');
	await expect(card.locator('[data-graft-state]')).toHaveText('Needs approval');
	await card.getByRole('button', { name: 'Approve' }).click();
	await expect(card.locator('[data-graft-state]')).toHaveText('Active');
	await page.goto('/wp-admin/index.php');
	await expect(page.locator('#graft-waiting-copy [data-graft-empty]')).toHaveText('Nothing is waiting');
});

test('graft site pull exports the active customizations as a canary corpus', async ({ site }) => {
	const out = new URL('../../../test-results/pulled/e2e-site', import.meta.url).pathname;
	const output = await graft(site, 'site', 'pull', '--out', out);
	expect(output).toContain('Wrote 10 customization(s)');
	for (const spec of ['review-queue', 'quick-approve', 'stale-drafts', 'headline-check', 'pending-by-author', 'publish-checklist', 'kanban-board', 'waiting-too-long', 'waiting-posts', 'waiting-copy']) {
		expect(existsSync(`${out}/${spec}.md`) && existsSync(`${out}/${spec}.json`) && existsSync(`${out}/${spec}.grant.json`)).toBe(true);
	}
	expect(JSON.parse(readFileSync(`${out}/review-queue.grant.json`, 'utf8'))).toEqual({ scopes: ['posts:read', 'posts.status:write'] });
});
