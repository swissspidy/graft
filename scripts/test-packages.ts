import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PUBLISHED } from './build-packages.ts';

/**
 * Packs the published packages as npm would get them, installs the
 * tarballs into an empty project outside the workspace and imports every
 * export, so a package that would not work once published fails here.
 *
 *   tsx scripts/test-packages.ts
 */

const root = fileURLToPath(new URL('..', import.meta.url));
const work = await mkdtemp(join(tmpdir(), 'graft-packages-'));
try {
	const packs = join(work, 'packs');
	const imports: string[] = [];
	for (const dir of PUBLISHED) {
		execFileSync('pnpm', ['pack', '--pack-destination', packs], { cwd: join(root, dir), stdio: ['ignore', 'ignore', 'inherit'] });
		const manifest = JSON.parse(await readFile(join(root, dir, 'package.json'), 'utf8')) as { name: string; exports: Record<string, string> };
		imports.push(...Object.keys(manifest.exports).map((path) => manifest.name + path.slice(1)));
	}
	const project = join(work, 'project');
	await mkdir(project);
	await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
	const tarballs = (await readdir(packs)).map((file) => join(packs, file));
	execFileSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', ...tarballs], { cwd: project, stdio: 'inherit' });

	const script = `${imports.map((name, i) => `import * as m${i} from '${name}';`).join('\n')}
const modules = { ${imports.map((name, i) => `'${name}': m${i}`).join(', ')} };
for (const [name, module] of Object.entries(modules)) {
	if (Object.keys(module).length === 0) throw new Error(name + ' exports nothing');
	console.log('✔ ' + name + ' (' + Object.keys(module).length + ' exports)');
}
// The A2UI format conforms to core's UiFormat contract without global registration.
const { extractRefs } = modules['@swissspidy/graft-core'];
const { createA2UIFormat } = modules['@swissspidy/graft-a2ui'];
const format = createA2UIFormat({ host: 'acme', catalogId: 'graft:acme' });
if (format.name !== 'A2UI' || format.host !== 'acme') throw new Error('the A2UI format did not initialize');
if (typeof extractRefs !== 'function') throw new Error('core did not export extractRefs');
console.log('✔ the A2UI format works with core');
`;
	await writeFile(join(project, 'check.mjs'), script);
	execFileSync('node', ['check.mjs'], { cwd: project, stdio: 'inherit' });

	// Published declarations must not keep relative .ts import specifiers.
	for (const dir of PUBLISHED) {
		const manifest = JSON.parse(await readFile(join(root, dir, 'package.json'), 'utf8')) as { name: string };
		const distDir = join(project, 'node_modules', ...manifest.name.split('/'), 'dist');
		const entries = await readdir(distDir, { recursive: true, withFileTypes: true });
		for (const entry of entries) {
			if (entry.isFile() && entry.name.endsWith('.d.ts')) {
				const dtsPath = join(entry.parentPath, entry.name);
				const dts = await readFile(dtsPath, 'utf8');
				if (/['"]\.{1,2}\/[^'"]+\.ts['"]/.test(dts)) {
					throw new Error(`${manifest.name}: ${entry.name} still contains a relative .ts import specifier`);
				}
			}
		}
	}

	// TypeScript consumer check: verify published .d.ts declarations resolve cleanly under NodeNext.
	await writeFile(
		join(project, 'tsconfig.json'),
		JSON.stringify({
			compilerOptions: {
				target: 'ES2022',
				module: 'NodeNext',
				moduleResolution: 'NodeNext',
				strict: true,
				skipLibCheck: true,
				noEmit: true,
			},
			include: ['check.ts'],
		}),
	);
	const tsCheck = `${imports.map((name, i) => `import * as m${i} from '${name}';`).join('\n')}
import { type Build, type Spec, type Surface, type UiFormat } from '@swissspidy/graft-core';
import { createA2UIFormat } from '@swissspidy/graft-a2ui';

export const loaded = [${imports.map((_, i) => `m${i}`).join(', ')}];
export type ConsumerTypes = { build: Build; spec: Spec; surface: Surface };
export const format: UiFormat = createA2UIFormat({ host: 'acme', catalogId: 'graft:acme' });
`;
	await writeFile(join(project, 'check.ts'), tsCheck);
	execFileSync(join(root, 'node_modules/.bin/tsc'), ['--noEmit'], { cwd: project, stdio: 'inherit' });
	console.log('✔ TypeScript consumer typecheck passes');
} finally {
	await rm(work, { recursive: true, force: true });
}
