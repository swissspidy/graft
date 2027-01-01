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

function injectDiscoveryLinks(html: string, prefix: './' | '../'): string {
	const sitePrefix = prefix === './' ? '../' : '../../';
	const links = [
		`<link rel="icon" type="image/svg+xml" href="${sitePrefix}favicon.svg" />`,
		`<link rel="graft-web-surface" href="${prefix}surface.json" />`,
		`<link rel="graft-web-bundle" href="${prefix}bundles/live-task-queue.json" />`,
		`<link rel="graft-web-bundle" href="${prefix}bundles/ai-triage-brief.json" />`,
		`<link rel="describedby" type="text/plain" href="${sitePrefix}llms.txt" />`,
	].join('\n');
	return html.replace('</head>', `${links}\n</head>`);
}

async function buildSite(outDir: string): Promise<void> {
	const siteSrc = resolve(repoRoot, 'site');
	const webExamplesSrc = resolve(repoRoot, 'examples/web');
	const webOut = join(outDir, 'web');
	const webAssetsOut = join(webOut, 'assets');
	const webBundlesOut = join(webOut, 'bundles');
	const webVanillaOut = join(webOut, 'vanilla');

	await Promise.all([
		mkdir(outDir, { recursive: true }),
		mkdir(webAssetsOut, { recursive: true }),
		mkdir(webBundlesOut, { recursive: true }),
		mkdir(webVanillaOut, { recursive: true }),
	]);

	// Copy static landing page assets into outDir without wiping sibling
	// directories (such as wordpress/, chrome-extension/, firefox-extension/).
	const staticFiles = ['index.html', 'styles.css', 'app.js', 'llms.txt', 'favicon.svg', 'og-image.png'] as const;
	await Promise.all([
		...staticFiles.map((file) => copyFile(join(siteSrc, file), join(outDir, file))),
		writeFile(join(outDir, '.nojekyll'), ''),
		copyFile(join(webExamplesSrc, 'surface.json'), join(webOut, 'surface.json')),
		copyFile(join(webExamplesSrc, 'bundles/live-task-queue.json'), join(webBundlesOut, 'live-task-queue.json')),
		copyFile(join(webExamplesSrc, 'bundles/ai-triage-brief.json'), join(webBundlesOut, 'ai-triage-brief.json')),
	]);

	// Bundle the standalone @graft/web React and Vanilla Shadow DOM demos.
	const [reactJs, vanillaJs] = await Promise.all([
		bundleEntry('client-react.tsx', { minify: true }),
		bundleEntry('client-vanilla.ts', { minify: true }),
	]);

	const reactHtml = injectDiscoveryLinks(
		htmlShell('Graft Web Host — React Demo', './assets/react.js'),
		'./',
	);
	const vanillaHtml = injectDiscoveryLinks(
		htmlShell('Graft Web Host — Vanilla Shadow DOM Demo', '../assets/vanilla.js'),
		'../',
	);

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
