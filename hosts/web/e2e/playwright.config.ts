import { existsSync } from 'node:fs';
import { chromium, defineConfig } from '@playwright/test';

function resolveChromiumExecutable(): string | undefined {
	const explicit = process.env.CHROMIUM?.trim();
	if (explicit) {
		return explicit;
	}

	try {
		const defaultPath = chromium.executablePath();
		if (defaultPath && existsSync(defaultPath)) {
			return undefined;
		}
	} catch {
		// Fall through to offline system/container fallbacks.
	}

	const preinstalledFallback = '/opt/ms-playwright/chromium-1255/chrome-linux64/chrome';
	if (existsSync(preinstalledFallback)) {
		return preinstalledFallback;
	}

	const chromeEnv = process.env.CHROME_EXECUTABLE?.trim();
	if (chromeEnv && existsSync(chromeEnv)) {
		return chromeEnv;
	}

	const systemChrome = '/usr/bin/google-chrome';
	if (existsSync(systemChrome)) {
		return systemChrome;
	}

	return undefined;
}

function parseValidPort(raw: string | undefined): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed || !/^\d+$/.test(trimmed)) {
		return undefined;
	}
	const value = Number(trimmed);
	return Number.isInteger(value) && value > 0 && value <= 65535 ? value : undefined;
}

const port =
	parseValidPort(process.env.GRAFT_WEB_E2E_PORT) ??
	parseValidPort(process.env.PORT) ??
	4495;
const executablePath = resolveChromiumExecutable();

export default defineConfig({
	testDir: '.',
	testMatch: '*.spec.ts',
	timeout: 60_000,
	expect: { timeout: 10_000 },
	fullyParallel: false,
	workers: 1,
	reporter: [['list']],
	use: {
		baseURL: `http://127.0.0.1:${port}`,
		trace: 'retain-on-failure',
		viewport: { width: 1400, height: 1000 },
		...(executablePath ? { launchOptions: { executablePath } } : {}),
	},
	webServer: {
		command: 'pnpm exec tsx hosts/web/fixtures/demo/server.ts',
		cwd: '../../..',
		env: { PORT: String(port) },
		url: `http://127.0.0.1:${port}/`,
		wait: { stdout: /READY http:\/\/127\.0\.0\.1:\d+/ },
		timeout: 60_000,
		reuseExistingServer: !process.env.CI,
		stdout: 'pipe',
		gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
	},
});
