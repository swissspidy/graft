import { readFile, writeFile } from 'node:fs/promises';
import { auditChecks, hashSpec, validateBuild, validateSpec, type Build, type Diagnostic, type ValidateBuildOptions } from '@swissspidy/graft-core';
import { formatForBuild } from './hosts.ts';
import { loadSurface } from './validate.ts';

export interface BuildCommandOptions {
	surface: string;
	spec?: string;
	fixRefs?: boolean;
	/** Also audit the build's checks for vacuity, audience gaps, and missing host-state assertions (ADR 0025). */
	audit?: boolean;
}

export interface BuildCommandResult {
	ok: boolean;
	diagnostics: Diagnostic[];
	fixed: boolean;
}

/**
 * Validates a build file against a surface and optionally its spec. With
 * fixRefs, recomputes the stored refs (and the spec and surface hashes)
 * and rewrites the file, which is how hand-written builds are maintained.
 * A build that is still invalid afterwards is left as it was.
 */
export async function checkBuildFile(file: string, options: BuildCommandOptions): Promise<BuildCommandResult> {
	const surface = await loadSurface(options.surface);
	let raw: string;
	try {
		raw = await readFile(file, 'utf8');
	} catch (error) {
		return {
			ok: false,
			fixed: false,
			diagnostics: [{ severity: 'error', code: 'build-read', path: '/', message: `Could not read the build: ${error instanceof Error ? error.message : String(error)}` }],
		};
	}
	let build: Build;
	try {
		build = JSON.parse(raw) as Build;
	} catch (error) {
		return {
			ok: false,
			fixed: false,
			diagnostics: [{ severity: 'error', code: 'build-json', path: '/', message: `Not valid JSON: ${error instanceof Error ? error.message : String(error)}` }],
		};
	}
	const format = await formatForBuild(surface.host, build);

	let validateOptions: ValidateBuildOptions = { format };
	if (options.spec) {
		const source = await readFile(options.spec, 'utf8');
		const parsed = validateSpec(source, { surface });
		if (!parsed.spec) {
			return { ok: false, fixed: false, diagnostics: parsed.diagnostics };
		}
		validateOptions = { format, spec: { spec: parsed.spec, hash: await hashSpec(source) } };
	}

	let result = await validateBuild(build, surface, validateOptions);
	let fixed = false;
	if (options.fixRefs && result.refs) {
		build = {
			...build,
			spec: validateOptions.spec ? { id: validateOptions.spec.spec.manifest.id, hash: validateOptions.spec.hash } : build.spec,
			surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash ?? build.surface.hash },
			refs: result.refs,
		};
		result = await validateBuild(build, surface, validateOptions);
		const updated = JSON.stringify(build, null, '\t') + '\n';
		// Only a build that is valid once re-stamped is written: stamping a broken one would hide that its spec moved on.
		if (result.ok && updated !== raw) {
			await writeFile(file, updated);
			fixed = true;
		}
	}
	let diagnostics = [...result.diagnostics];
	let ok = result.ok;
	if (options.audit) {
		if (!validateOptions.spec) {
			diagnostics.push({
				severity: 'error',
				code: 'build-audit-requires-spec',
				path: '/checks',
				message: 'Pass --spec alongside --audit so check strength can be audited against the spec.',
			});
			ok = false;
		} else if (result.refs && Array.isArray(build.checks)) {
			const audit = auditChecks(validateOptions.spec.spec, build.checks, { surface, build });
			diagnostics = [...diagnostics, ...audit];
			if (audit.some((d) => d.severity === 'error')) {
				ok = false;
			}
		}
	}
	return { ok, diagnostics, fixed };
}
