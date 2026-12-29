import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { build } from 'esbuild';
import type { CustomizationBundle, Surface } from '@swissspidy/graft-core';
import { extensionManifest, type ExtensionTarget } from '../src/extension/manifest.ts';

/**
 * Builds the unpacked extension into dist/extension (Chrome) or
 * dist/firefox-extension (Firefox): the background script, content script,
 * options page and side panel/sidebar bundled (no code is fetched at run
 * time), the manifest derived from the app surfaces, and the surfaces and
 * customization bundles it ships with under graft/.
 *
 *   tsx scripts/build-extension.ts [--target chrome|firefox] [--surface <file>]... [--bundle <file>]... [--out <dir>] [--version <ver>] [--version-name <name>] [--gecko-id <id>] [--update-url <url>] [--zip <file>]
 *
 * Defaults: Chrome target, the Tasklet and browser surfaces, and the example bundles for them.
 */

const root = fileURLToPath(new URL('..', import.meta.url));
const repo = fileURLToPath(new URL('../../../../', import.meta.url));

const { values } = parseArgs({
	options: {
		target: { type: 'string' },
		surface: { type: 'string', multiple: true },
		bundle: { type: 'string', multiple: true },
		out: { type: 'string' },
		version: { type: 'string' },
		'version-name': { type: 'string' },
		'gecko-id': { type: 'string' },
		'update-url': { type: 'string' },
		zip: { type: 'string' },
	},
});
const target: ExtensionTarget = (values.target ?? 'chrome') as ExtensionTarget;
if (target !== 'chrome' && target !== 'firefox') {
	throw new Error(`Invalid --target "${values.target}" (expected "chrome" or "firefox").`);
}
if (values.version !== undefined) {
	const parts = values.version.split('.');
	if (parts.length < 1 || parts.length > 4 || parts.some((p) => !/^\d+$/.test(p) || Number(p) > 65535)) {
		throw new Error(`Invalid extension --version "${values.version}" (expected 1-4 dot-separated integers 0-65535).`);
	}
}
const defaultOut = target === 'firefox' ? `${root}dist/firefox-extension` : `${root}dist/extension`;
const out = resolve(values.out ?? defaultOut);
const surfaces = values.surface ?? [`${root}surfaces/tasklet.json`, `${root}surfaces/chrome.json`];
const bundles = values.bundle ?? [`${repo}examples/chrome-extension/bundles/my-tasks.json`, `${repo}examples/browser/bundles/stale-tabs.json`];

await rm(out, { recursive: true, force: true });
await mkdir(`${out}/graft`, { recursive: true });

const common = {
	bundle: true,
	platform: 'browser' as const,
	target: target === 'firefox' ? 'firefox140' : 'chrome148',
	mainFields: ['module', 'main'],
	conditions: ['worker', 'browser', 'import'],
	legalComments: 'none' as const,
	minify: true,
	keepNames: true,
	metafile: true,
	logLevel: 'warning' as const,
};
const results = await Promise.all([
	build({ ...common, entryPoints: [`${root}src/extension/background.ts`], outfile: `${out}/background.js`, format: 'esm' }),
	build({ ...common, entryPoints: [`${root}src/extension/content.ts`], outfile: `${out}/content.js`, format: 'iife' }),
	build({ ...common, entryPoints: [`${root}src/extension/bridge-main.ts`], outfile: `${out}/bridge-main.js`, format: 'iife' }),
	build({ ...common, entryPoints: [`${root}src/extension/options.ts`], outfile: `${out}/options.js`, format: 'iife' }),
	build({ ...common, entryPoints: [`${root}src/extension/sidepanel.ts`], outfile: `${out}/sidepanel.js`, format: 'iife' }),
	build({ ...common, entryPoints: [`${root}src/extension/fence-worker.ts`], outfile: `${out}/fence-worker.js`, format: 'iife' }),
	...(target === 'chrome'
		? [build({ ...common, entryPoints: [`${root}src/extension/fence-offscreen.ts`], outfile: `${out}/fence-offscreen.js`, format: 'iife' })]
		: []),
]);
await copyFile(`${root}src/extension/options.html`, `${out}/options.html`);
await copyFile(`${root}src/extension/sidepanel.html`, `${out}/sidepanel.html`);
await copyFile(`${root}src/extension/options.css`, `${out}/options.css`);
if (target === 'chrome') {
	await copyFile(`${root}src/extension/managed_schema.json`, `${out}/managed_schema.json`);
	await copyFile(`${root}src/extension/fence-offscreen.html`, `${out}/fence-offscreen.html`);
}

const loaded = await Promise.all(surfaces.map(async (file) => JSON.parse(await readFile(file, 'utf8')) as Surface));
const loadedBundles = await Promise.all(bundles.map(async (file) => JSON.parse(await readFile(file, 'utf8')) as CustomizationBundle));
await writeFile(`${out}/graft/surfaces.json`, JSON.stringify(loaded));
await writeFile(`${out}/graft/customizations.json`, JSON.stringify(loadedBundles));
const { version: pkgVersion } = JSON.parse(await readFile(`${root}package.json`, 'utf8')) as { version: string };
const version = values.version ?? (pkgVersion === '0.0.0' ? '0.0.1' : pkgVersion);
const manifest = extensionManifest(loaded, version, {
	target,
	...(values['version-name'] ? { versionName: values['version-name'] } : {}),
	...(values['gecko-id'] ? { geckoId: values['gecko-id'] } : {}),
	...(values['update-url'] ? { updateUrl: values['update-url'] } : {}),
});
await writeFile(`${out}/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
await mkdir(`${root}dist`, { recursive: true });
await writeFile(`${root}dist/.gitignore`, '*\n');

// Manifest V3 refuses generated code: make sure none slipped into a bundle through a dependency.
const jsOutputs = [
	'background.js',
	'content.js',
	'bridge-main.js',
	'options.js',
	'sidepanel.js',
	'fence-worker.js',
	...(target === 'chrome' ? ['fence-offscreen.js'] : []),
];
for (const file of jsOutputs) {
	const code = await readFile(`${out}/${file}`, 'utf8');
	if (/\bnew\s+Function\s*\(|\beval\s*\(/.test(code)) {
		throw new Error(`${file} contains generated code (eval or new Function), which Manifest V3 refuses.`);
	}
	if (
		file === 'fence-worker.js' &&
		/\bfetch\s*\(|\bnew\s+XMLHttpRequest\b|\bnew\s+WebSocket\b|\bnew\s+EventSource\b|\bimportScripts\s*\(/.test(code)
	) {
		throw new Error(`${file} contains a forbidden network or dynamic import call.`);
	}
}

if (values.zip) {
	const destZip = resolve(values.zip);
	await mkdir(dirname(destZip), { recursive: true });
	await rm(destZip, { force: true });
	await promisify(execFile)('zip', ['-qr', destZip, '.'], { cwd: out });
	console.log(`Zipped ${target} extension archive to ${destZip.replace(repo, '')}`);
}

for (const result of results) {
	for (const [file, output] of Object.entries(result.metafile?.outputs ?? {})) {
		console.log(`${file.replace(repo, '')} ${Math.round(output.bytes / 1024)} KB`);
	}
}
console.log(`Wrote the unpacked ${target} extension to ${out.replace(repo, '')}: ${loaded.length} surface(s), ${loadedBundles.length} customization(s).`);
