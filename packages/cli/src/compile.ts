import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { compileSpec, hashSpec, validateSpec, type Build, type CompileEvent, type CompileResult, type ModelClient } from '@swissspidy/graft-core';
import { hostTools } from './hosts.ts';
import { loadSurface } from './validate.ts';

export interface CompileCommandOptions {
	surface: string;
	out: string;
	model: ModelClient;
	/** Run each candidate's checks in a sandbox. Default true. */
	verify?: boolean;
	attempts?: number;
	/** A previous build of the same spec version whose checks are reused (and layout referenced). */
	previous?: string;
	log?(line: string): void;
}

function describe(event: CompileEvent): string {
	switch (event.type) {
		case 'request':
			return `→ ${event.purpose === 'checks' ? 'writing checks from the criteria' : 'building the UI'} (attempt ${event.attempt})`;
		case 'rejected':
			return `✖ ${event.purpose === 'checks' ? 'checks' : 'UI'} attempt ${event.attempt} rejected:\n${event.problems.map((p) => `    ${p}`).join('\n')}`;
		case 'verified':
			return event.passed ? `✔ verification passed (attempt ${event.attempt})` : `✖ verification failed (attempt ${event.attempt})`;
	}
}

async function loadPreviousBuild(file: string, expectedId: string, expectedHash: string): Promise<Build> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(file, 'utf8'));
	} catch (error) {
		throw new Error(`Could not read previous build ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error(`Previous build ${file} is not a valid build object.`);
	}
	const previous = parsed as Build;
	if (previous.spec?.id !== expectedId) {
		throw new Error(`Previous build ${file} is for spec "${String(previous.spec?.id)}", not "${expectedId}".`);
	}
	if (previous.spec?.hash !== expectedHash) {
		throw new Error(`Previous build ${file} was compiled from spec hash ${String(previous.spec?.hash)}, not ${expectedHash}. Compile without --previous when the spec changes.`);
	}
	return previous;
}

/**
 * Compiles a spec file into a build: checks from the criteria, then the UI
 * (an A2UI surface) verified against them in a sandbox of the host, with retries. Writes the
 * build (accepted or last candidate) and, when verified, its verification.
 */
export async function compileFile(specFile: string, options: CompileCommandOptions): Promise<CompileResult> {
	const log = options.log ?? ((line: string) => console.error(line));
	const surface = await loadSurface(options.surface);
	const source = await readFile(specFile, 'utf8');
	const parsed = validateSpec(source, { surface });
	if (!parsed.spec) {
		throw new Error(`Invalid spec ${specFile}:\n${parsed.diagnostics.map((d) => `  ${d.line ?? ''} ${d.message}`).join('\n')}`);
	}
	const spec = parsed.spec;
	const specHash = await hashSpec(source);
	const previous = options.previous ? await loadPreviousBuild(options.previous, spec.manifest.id, specHash) : undefined;
	const host = await hostTools(surface);

	const sandbox = options.verify === false ? undefined : await host.startSandbox();
	try {
		const result = await compileSpec({
			spec,
			specHash,
			surface,
			model: options.model,
			host: host.guideForSpec?.(spec) ?? host.guide,
			format: host.formatForSpec?.(spec) ?? host.format,
			maxAttempts: options.attempts ?? 3,
			...(previous ? { previous, checks: previous.checks } : {}),
			...(sandbox
				? { verify: async (build: Build) => (await host.verify([{ build, spec, surface }], sandbox))[0]! }
				: {}),
			onEvent: (event) => log(describe(event)),
		});
		if (result.unverifiable?.length) {
			log('✖ Unverifiable criteria:');
			for (const item of result.unverifiable) {
				log(`    ${item.criterion}: ${item.reason}`);
			}
		}
		if (result.checkAudit?.length) {
			log('⚠ Check audit warnings:');
			for (const diagnostic of result.checkAudit) {
				log(`    [${diagnostic.code}] ${diagnostic.message}`);
			}
		}
		if (result.build || result.verification) {
			await mkdir(dirname(options.out), { recursive: true });
		}
		if (result.build) {
			await writeFile(options.out, JSON.stringify(result.build, null, '\t') + '\n');
			log(`${result.ok ? 'Wrote' : 'Wrote the last (failing) candidate to'} ${options.out}`);
		}
		if (result.verification) {
			const file = options.out.replace(/\.json$/, '') + '.verification.json';
			await writeFile(file, JSON.stringify(result.verification, null, '\t') + '\n');
		}
		return result;
	} finally {
		await sandbox?.close();
	}
}
