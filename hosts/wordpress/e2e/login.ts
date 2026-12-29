import { expect, type Page } from '@playwright/test';

/**
 * Logs in as `user` (password "password") and opens the Dashboard. The
 * form is posted rather than filled in: WordPress's login scripts can reset
 * the password field just after it is filled (user-profile.js, once zxcvbn
 * loads), and nothing is submitted then.
 */
export async function login(page: Page, user: string): Promise<void> {
	const response = await page.request.post('/wp-login.php', { form: { log: user, pwd: 'password' }, maxRedirects: 0 });
	expect(response.status(), `logging in as ${user}`).toBe(302);
	// The admin page's DOM is enough: its images and feeds may be slow to finish loading.
	await page.goto('/wp-admin/', { waitUntil: 'domcontentloaded' });
	await expect(page).toHaveURL(/\/wp-admin\//);
}
