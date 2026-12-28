import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashSpec, parseSpec, validateBuild, validateSpec, type Build, type Diagnostic, type Spec, type Surface, type Verification } from '@swissspidy/graft-core';
import { formatForBuild, hostTools } from './hosts.ts';
import { displayPath, formatSpecLocation } from './format.ts';
import { loadSurface } from './validate.ts';

export interface VerifyCommandOptions {
	surface: string;
	/** A spec file, or a directory of specs matched to builds by id. */
	spec: string;
	out?: string;
	verbose?: boolean;
}

export interface VerifyCommandResult {
	file: string;
	/** Present when the build could be verified at all. */
	verification?: Verification;
	/** Why it could not be verified. */
	errors: string[];
	/** The spec file the build was matched with, and the line of each of its criteria. */
	spec?: { file: string; criteria: Record<string, number> };
}

const SKIP_DIRS = new Set(['node_modules', 'test-results', 'dist', 'build']);

/** Frontmatter lines using the same `---` delimiter rules as core's `parseSpec`. */
function frontmatterLines(source: string): string[] | undefined {
	const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
	if (lines[0]?.trim() !== '---') {
		return undefined;
	}
	const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
	return end === -1 ? lines.slice(1) : lines.slice(1, end);
}

/** Whether a Markdown file starts with YAML frontmatter carrying a `graft` key. */
export function hasSpecFrontmatter(source: string): boolean {
	const lines = frontmatterLines(source);
	if (!lines) {
		return false;
	}
	const { frontmatter } = parseSpec(source);
	if (frontmatter && typeof frontmatter === 'object' && !Array.isArray(frontmatter)) {
		return Object.hasOwn(frontmatter, 'graft');
	}
	// Keep malformed or unterminated specs discoverable so their diagnostics are reported.
	return lines.some((line) => /^(?:graft|"graft"|'graft')\s*:/.test(line));
}

interface LoadedSpecs {
	singleFile: boolean;
	specs: Map<string, { spec: Spec; hash: string; file: string }>;
	duplicates: Map<string, string[]>;
	invalid: Array<{ file: string; id?: string; diagnostics: Diagnostic[] }>;
}

async function collectMarkdownFiles(dir: string): Promise<string[]> {
	const files: string[] = [];
	const walk = async (current: string) => {
		for (const entry of await readdir(current, { withFileTypes: true })) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				if (!entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) {
					await walk(full);
				}
			} else if (entry.isFile() && entry.name.endsWith('.md')) {
				files.push(full);
			}
		}
	};
	await walk(dir);
	return files.sort();
}

function extractFrontmatterId(source: string): string | undefined {
	const { frontmatter } = parseSpec(source);
	if (frontmatter && typeof frontmatter === 'object' && !Array.isArray(frontmatter)) {
		const id = (frontmatter as Record<string, unknown>).id;
		if (typeof id === 'string') {
			return id;
		}
	}
	const match = frontmatterLines(source)?.join('\n').match(/^id:\s*["']?([^\s"'\r\n]+)["']?\s*$/m);
	return match?.[1];
}

/** Valid specs in a file or directory (recursively), by id, plus duplicate and invalid diagnostics. */
async function loadSpecs(path: string, surface: Surface): Promise<LoadedSpecs> {
	const info = await stat(path);
	const singleFile = !info.isDirectory();
	const files = singleFile ? [path] : await collectMarkdownFiles(path);
	const specs = new Map<string, { spec: Spec; hash: string; file: string }>();
	const duplicates = new Map<string, string[]>();
	const invalid: Array<{ file: string; id?: string; diagnostics: Diagnostic[] }> = [];

	for (const file of files) {
		const source = await readFile(file, 'utf8');
		if (!singleFile && !hasSpecFrontmatter(source)) {
			continue;
		}
		const { spec, diagnostics } = validateSpec(source, { surface });
		if (spec) {
			const id = spec.manifest.id;
			const existing = specs.get(id);
			if (existing || duplicates.has(id)) {
				const list = duplicates.get(id) ?? [existing!.file];
				list.push(file);
				duplicates.set(id, list);
				specs.delete(id);
			} else {
				specs.set(id, { spec, hash: await hashSpec(source), file });
			}
		} else {
			const id = extractFrontmatterId(source);
			invalid.push({ file, ...(id ? { id } : {}), diagnostics });
		}
	}
	return { singleFile, specs, duplicates, invalid };
}

/**
 * Verifies build files in a sandbox of their host: every check runs against
 * synthetic fixtures through real capability calls. Builds that are not
 * valid for the surface and spec are not run.
 */
export async function verifyFiles(files: string[], options: VerifyCommandOptions): Promise<VerifyCommandResult[]> {
	const surface = await loadSurface(options.surface);
	const { singleFile, specs, duplicates, invalid } = await loadSpecs(options.spec, surface);
	const results: VerifyCommandResult[] = [];
	const targets: Array<{ file: string; build: Build; spec: Spec; specFile: string }> = [];

	for (const file of files) {
		let raw: unknown;
		try {
			raw = JSON.parse(await readFile(file, 'utf8'));
		} catch (error) {
			results.push({ file, errors: [`Could not read the build: ${(error as Error).message}`] });
			continue;
		}
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			results.push({ file, errors: ['Not a build object.'] });
			continue;
		}
		const build = raw as Build;
		const id = build.spec?.id;
		if (typeof id !== 'string' || !id) {
			results.push({ file, errors: ['Build is missing spec.id.'] });
			continue;
		}
		const duplicateFiles = duplicates.get(id);
		if (duplicateFiles) {
			results.push({ file, errors: [`Duplicate spec id "${id}" in ${options.spec}: ${duplicateFiles.join(', ')}.`] });
			continue;
		}
		const spec = specs.get(id);
		if (!spec) {
			const broken = singleFile ? invalid[0] : id ? invalid.find((entry) => entry.id === id) : undefined;
			if (broken) {
				const details = broken.diagnostics.map((d) => `${d.line !== undefined ? `line ${d.line}: ` : ''}${d.message}`).join('; ');
				results.push({ file, errors: [`Invalid spec ${broken.file}: ${details}`] });
			} else {
				results.push({ file, errors: [`No valid spec with id "${id}" in ${options.spec}.`] });
			}
			continue;
		}
		const format = await formatForBuild(surface.host, build);
		const validation = await validateBuild(build, surface, { format, spec });
		const errors = validation.diagnostics.filter((d) => d.severity === 'error').map((d) => {
			const where = formatSpecLocation(d.spec, spec.file);
			return `${d.path ?? ''} ${d.message}${where ? `  → ${where}` : ''}`;
		});
		if (errors.length > 0) {
			results.push({ file, errors, spec: specLines(spec) });
			continue;
		}
		targets.push({ file, build, spec: spec.spec, specFile: spec.file });
	}

	if (targets.length > 0) {
		const host = await hostTools(surface, { verbose: options.verbose ?? false });
		const verifications = await host.verify(targets.map(({ build, spec }) => ({ build, spec, surface })));
		targets.forEach(({ file, spec, specFile }, i) => results.push({ file, verification: verifications[i]!, errors: [], spec: specLines({ spec, file: specFile }) }));
	}

	if (options.out) {
		await mkdir(options.out, { recursive: true });
		for (const result of results) {
			if (result.verification) {
				await writeFile(join(options.out, `${result.verification.spec.id}.json`), JSON.stringify(result.verification, null, '\t') + '\n');
			}
		}
	}
	return results;
}

/** The spec file and the line of each of its criteria, for pointing at them in output. */
function specLines({ spec, file }: { spec: Spec; file: string }): { file: string; criteria: Record<string, number> } {
	return { file, criteria: Object.fromEntries(spec.criteria.map((c) => [c.id, c.line])) };
}

/** Verification results as text: each build, its checks by criterion, and the spec line of each that failed or has no check. */
export function formatVerification(results: VerifyCommandResult[]): string {
	const out: string[] = [];
	for (const { file, verification, errors, spec } of results) {
		// Each criterion with the spec line that states it, for an editor to jump to.
		const at = (id: string) => {
			const line = spec?.criteria[id];
			return spec && line !== undefined ? `  (${displayPath(spec.file)}:${line})` : '';
		};
		if (!verification) {
			out.push(`✖ ${file}  not verified`);
			errors.forEach((e) => out.push(`    ${e}`));
			continue;
		}
		const passed = verification.results.filter((r) => r.passed).length;
		out.push(`${verification.passed ? '✔' : '✖'} ${verification.spec.id}  ${passed}/${verification.results.length} checks passed  (${file})`);
		for (const result of verification.results) {
			out.push(`  ${result.passed ? '✔' : '✖'} ${result.criterion}${result.passed ? '' : at(result.criterion)}`);
			result.failures.forEach((f) => out.push(`      ${f}`));
		}
		verification.unchecked.forEach((id) => out.push(`  ✖ ${id}  (no check)${at(id)}`));
	}
	return out.join('\n');
}
