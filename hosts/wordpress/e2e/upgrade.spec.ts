import { expect, test } from './fixtures.ts';
import { login } from './login.ts';

/**
 * Check and upgrade in wp-admin, after an update of Graft (simulated by
 * playground/e2e-outdate.php) that the active builds do not survive as they
 * are. Tests run in order.
 */
test.describe.configure({ mode: 'serial' });

/** Whether wp-admin verifies builds in Playground in the browser (CI only). */
const browserVerify = process.env.GRAFT_E2E_BROWSER_VERIFY === '1';

// The seed leaves waiting-posts for site-admin.spec.ts to approve.
test.beforeAll(async ({ browser }) => {
	if (!browserVerify) {
		return;
	}
	const page = await browser.newPage();
	await login(page, 'admin');
	const specs = (await page.evaluate(() => window.wp.apiFetch({ path: '/graft/v1/specs' }))) as Array<{ spec_id: string; versions: Array<{ state: string }> }>;
	if (specs.find((s) => s.spec_id === 'waiting-posts')?.versions[0]?.state === 'needs_approval') {
		await page.evaluate(() => window.wp.apiFetch({ path: '/graft/v1/specs/waiting-posts/versions/1/approve', method: 'POST' }));
	}
	await page.close();
});

test('after an update of Graft that draws another UI protocol, admins rebuild a customization with Check and upgrade', async ({ page }) => {
	test.skip(!browserVerify, 'Verifies in Playground in the browser (needs playground.wordpress.net).');
	test.setTimeout(300_000);
	await login(page, 'admin');
	await page.goto('/wp-admin/tools.php?page=graft-customizations');
	// As if an earlier Graft had built it (playground/e2e-outdate.php).
	expect(await page.evaluate(() => window.wp.apiFetch({ path: '/graft-e2e/v1/outdate', method: 'POST', data: { spec: 'waiting-posts' } }))).toEqual({ outdated: 1 });

	await page.goto('/wp-admin/index.php');
	await expect(page.locator('#graft-waiting-posts')).toHaveCount(0);
	await expect(page.locator('.notice-warning')).toContainText('Waiting for review (upgrading)');

	await page.goto('/wp-admin/tools.php?page=graft-customizations');
	const upgrades = page.locator('[data-graft-upgrades]');
	await expect(upgrades).toContainText('One customization is not shown because Graft was updated (Waiting for review)');
	await upgrades.getByRole('button', { name: 'Check and upgrade' }).click();
	// No rewrite from the earlier protocol: the site's (scripted) model rebuilds it, and Playground verifies it.
	await expect(page.locator('[data-graft-upgrade-outcome="regenerated"]')).toHaveCount(1, { timeout: 240_000 });
	await expect(page.locator('[data-graft-spec="waiting-posts"] [data-graft-state]').first()).toHaveText('Active');

	await page.goto('/wp-admin/index.php');
	await expect(page.locator('#graft-waiting-posts')).toContainText('Waiting for review');
});

test('Check and upgrade finishes an upgrade that a cut-short request left waiting with its build saved', async ({ page }) => {
	test.skip(!browserVerify, 'Verifies in Playground in the browser (needs playground.wordpress.net).');
	test.setTimeout(300_000);
	await login(page, 'admin');
	await page.goto('/wp-admin/tools.php?page=graft-customizations');
	// Upgrading again, with its current build already stored (playground/e2e-outdate.php).
	expect(await page.evaluate(() => window.wp.apiFetch({ path: '/graft-e2e/v1/strand', method: 'POST', data: { spec: 'waiting-posts' } }))).toEqual({ state: 'upgrading' });

	await page.reload();
	const upgrades = page.locator('[data-graft-upgrades]');
	await expect(upgrades).toContainText('One customization is not shown');
	await upgrades.getByRole('button', { name: 'Check and upgrade' }).click();
	// The stored build is checked again, as it is, and puts the version back.
	await expect(page.locator('[data-graft-upgrade-outcome="survived"]')).toHaveCount(1, { timeout: 240_000 });
	await expect(page.locator('[data-graft-spec="waiting-posts"] [data-graft-state]').first()).toHaveText('Active');
});
