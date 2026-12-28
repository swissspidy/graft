import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { extractSpec, type ExtractSpecResult, type ModelClient } from '@swissspidy/graft-core';
import { loadSurface } from './validate.ts';

export interface ExtractCommandOptions {
	surface: string;
	model: ModelClient;
	out?: string;
	notes?: string;
	attempts?: number;
}

/**
 * Extracts a validated Graft spec from a legacy source file (e.g. a WordPress
 * snippet or plugin file), reporting any persistent state contracts and
 * behaviors outside the target surface (ADR 0025).
 */
export async function extractFile(file: string, options: ExtractCommandOptions): Promise<ExtractSpecResult> {
	const surface = await loadSurface(options.surface);
	let code: string;
	try {
		code = await readFile(file, 'utf8');
	} catch (error) {
		return {
			ok: false,
			errors: [`Could not read ${file}: ${error instanceof Error ? error.message : String(error)}`],
		};
	}
	const result = await extractSpec({
		code,
		filename: basename(file),
		surface,
		model: options.model,
		...(options.notes ? { notes: options.notes } : {}),
		...(options.attempts !== undefined ? { maxAttempts: options.attempts } : {}),
	});
	if (result.ok && options.out) {
		await mkdir(dirname(options.out), { recursive: true });
		await writeFile(options.out, result.spec.endsWith('\n') ? result.spec : `${result.spec}\n`);
	}
	return result;
}

/** Formats an extraction result for plain-text terminal output. */
export function formatExtractResult(result: ExtractSpecResult, out?: string): string {
	const lines: string[] = [];
	if (!result.ok) {
		lines.push('✖ Could not extract a valid spec:', ...result.errors.map((e) => `  - ${e}`));
	} else if (out) {
		lines.push(`✔ Extracted "${result.parsed.manifest.id}" to ${out}`);
	} else {
		lines.push(result.spec);
	}
	const stateContracts = result.stateContracts ?? [];
	if (stateContracts.length > 0) {
		lines.push('', 'State contracts to preserve:');
		for (const contract of stateContracts) {
			lines.push(`  - [${contract.kind}] ${contract.name}: ${contract.format}`);
		}
	}
	const gaps = result.gaps ?? [];
	if (gaps.length > 0) {
		lines.push('', 'Behaviors outside the target surface (omitted):');
		for (const gap of gaps) {
			lines.push(`  - ${gap.behavior} — ${gap.reason}`);
		}
	}
	return lines.join('\n');
}
