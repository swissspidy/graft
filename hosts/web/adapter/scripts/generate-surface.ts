import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '@swissspidy/graft-core';
import { createDemoBoardSurface } from '../src/surface.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultOut = resolve(__dirname, '../../../../examples/web/surface.json');

export async function generateDemoSurfaceJson(): Promise<string> {
	const surface = await createDemoBoardSurface();
	const parsed = JSON.parse(canonicalJson(surface)) as unknown;
	return `${JSON.stringify(parsed, null, '\t')}\n`;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const check = args.includes('--check');
	const outIndex = args.indexOf('--out');
	const outPath = outIndex !== -1 && args[outIndex + 1] ? resolve(args[outIndex + 1]!) : defaultOut;

	const expected = await generateDemoSurfaceJson();

	if (check) {
		let current: string;
		try {
			current = await readFile(outPath, 'utf8');
		} catch {
			console.error(`Surface file not found at ${outPath}. Run surface generator to create it.`);
			process.exitCode = 1;
			return;
		}
		if (current !== expected) {
			console.error(`Surface file at ${outPath} is out of date with createDemoBoardSurface(). Regenerate it.`);
			process.exitCode = 1;
			return;
		}
		console.log(`Surface ${outPath} is up to date.`);
		return;
	}

	await mkdir(dirname(outPath), { recursive: true });
	await writeFile(outPath, expected, 'utf8');
	console.log(`Wrote web surface to ${outPath}`);
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
