import { expect, type Page } from '@playwright/test';

/**
 * Closes the block editor's welcome guide whenever it is in the way of a
 * test. Tries until it is gone: a click while the editor still starts can
 * have no effect, and Playwright runs the handler only once, then waits for
 * the guide to go until the test's own step times out.
 */
export async function closeWelcomeGuide(page: Page): Promise<void> {
	const guide = page.getByRole('dialog', { name: /welcome/i });
	await page.addLocatorHandler(guide, () =>
		expect(async () => {
			if (await guide.isVisible()) {
				await guide.getByRole('button', { name: /close/i }).click({ timeout: 2_000 });
			}
			await expect(guide).toBeHidden({ timeout: 2_000 });
		}).toPass({ timeout: 30_000 }),
	);
}
