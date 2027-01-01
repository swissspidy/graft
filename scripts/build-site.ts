import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleEntry, htmlShell } from '../hosts/web/fixtures/demo/server.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

function parseOutDir(argv: string[]): string {
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--out') {
			const next = argv[i + 1];
			if (!next) {
				throw new Error('Missing value for --out');
			}
			return resolve(next);
		}
		if (arg?.startsWith('--out=')) {
			return resolve(arg.slice('--out='.length));
		}
	}
	return resolve(repoRoot, 'dist/site');
}

async function buildSite(outDir: string): Promise<void> {
	const siteSrc = resolve(repoRoot, 'site');
	const webOut = join(outDir, 'web');
	const webAssetsOut = join(webOut, 'assets');
	const webVanillaOut = join(webOut, 'vanilla');

	await Promise.all([
		mkdir(outDir, { recursive: true }),
		mkdir(webAssetsOut, { recursive: true }),
		mkdir(webVanillaOut, { recursive: true }),
	]);

	// Copy static landing page assets into outDir without wiping sibling
	// directories (such as wordpress/, chrome-extension/, firefox-extension/).
	const staticFiles = ['index.html', 'styles.css', 'app.js'] as const;
	await Promise.all([
		...staticFiles.map((file) => copyFile(join(siteSrc, file), join(outDir, file))),
		writeFile(join(outDir, '.nojekyll'), ''),
	]);

	// Bundle the standalone @graft/web React and Vanilla Shadow DOM demos.
	const [reactJs, vanillaJs] = await Promise.all([
		bundleEntry('client-react.tsx', { minify: true }),
		bundleEntry('client-vanilla.ts', { minify: true }),
	]);

	const reactHtml = htmlShell('Graft Web Host — React Demo', './assets/react.js');
	const vanillaHtml = htmlShell('Graft Web Host — Vanilla Shadow DOM Demo', '../assets/vanilla.js');

	await Promise.all([
		writeFile(join(webAssetsOut, 'react.js'), reactJs),
		writeFile(join(webAssetsOut, 'vanilla.js'), vanillaJs),
		writeFile(join(webOut, 'index.html'), reactHtml),
		writeFile(join(webVanillaOut, 'index.html'), vanillaHtml),
	]);

	console.log(`Built GitHub Pages site and @graft/web demo into ${outDir}`);
}

buildSite(parseOutDir(process.argv.slice(2))).catch((error) => {
	console.error(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exit(1);
});
