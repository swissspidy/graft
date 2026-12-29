import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	testMatch: '*.spec.ts',
	testIgnore: ['agency.spec.ts'],
	timeout: 60_000,
	// A file's tests run in order; files run at the same time, each worker on a site of its
	// own (fixtures.ts). One at a time in Playground, whose servers need the whole machine.
	fullyParallel: false,
	workers: process.env.GRAFT_PHP === 'native' ? 4 : 1,
	reporter: [['list']],
	globalSetup: './global-setup.ts',
	use: {
		trace: 'retain-on-failure',
		// A Chromium other than the one this Playwright version downloads, e.g. CHROMIUM=/opt/pw-browsers/chromium.
		...(process.env.CHROMIUM ? { launchOptions: { executablePath: process.env.CHROMIUM } } : {}),
	},
});
