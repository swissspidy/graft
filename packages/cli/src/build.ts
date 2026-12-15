import { readFile, writeFile } from 'node:fs/promises';
import { hashSpec, uiFormatOf, validateBuild, validateSpec, type Build, type Diagnostic } from '@swissspidy/graft-core';
import { loadHostFormats } from './hosts.ts';
import { loadSurface } from './validate.ts';

export interface BuildCommandOptions {
	surface: string;
	spec?: string;
	fixRefs?: boolean;
	/** Bring the UI up to the current version of its format, then recompute refs. */
	upgrade?: boolean;
}

export interface BuildCommandResult {
	ok: boolean;
	diagnostics: Diagnostic[];
	fixed: boolean;
	/** Whether the UI was upgraded (and the file rewritten). */
	upgraded?: boolean;
}

/**
 * Validates a build file against a surface and optionally its spec. With
 * fixRefs, recomputes the stored refs (and the spec and surface hashes)
 * and rewrites the file, which is how hand-written builds are maintained.
 * With upgrade, first brings the UI up to the current version of its
 * format (refs are recomputed too). A build that is still invalid
 * afterwards is left as it was.
 */
export async function checkBuildFile(file: string, options: BuildCommandOptions): Promise<BuildCommandResult> {
	const surface = await loadSurface(options.surface);
	let build = JSON.parse(await readFile(file, 'utf8')) as Build;
	await loadHostFormats(surface.host);

	let spec: Parameters<typeof validateBuild>[2] = {};
	if (options.spec) {
		const source = await readFile(options.spec, 'utf8');
		const parsed = validateSpec(source, { surface });
		if (!parsed.spec) {
			return { ok: false, fixed: false, diagnostics: parsed.diagnostics };
		}
		spec = { spec: { spec: parsed.spec, hash: await hashSpec(source) } };
	}

	let upgraded = false;
	if (options.upgrade) {
		const format = uiFormatOf(build);
		const result = format?.upgrade?.(build);
		if (!format || !result) {
			return { ok: false, fixed: false, diagnostics: [{ severity: 'error', code: 'build-no-upgrade', path: '/ui', message: format ? `The ${format.name} format has no upgrade.` : 'No registered UI format handles this build.' }] };
		}
		if (!result.build) {
			return { ok: false, fixed: false, diagnostics: result.problems.map((message) => ({ severity: 'error' as const, code: 'build-upgrade-failed', path: '/ui', message })) };
		}
		upgraded = result.build !== build;
		build = result.build;
	}

	let result = await validateBuild(build, surface, spec);
	let fixed = false;
	if ((options.fixRefs || upgraded) && result.refs) {
		// An upgrade alone changes the UI and what it refers to; re-stamping the spec and surface is --fix-refs.
		build = options.fixRefs
			? {
					...build,
					spec: spec.spec ? { id: spec.spec.spec.manifest.id, hash: spec.spec.hash } : build.spec,
					surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash ?? build.surface.hash },
					refs: result.refs,
				}
			: { ...build, refs: result.refs };
		result = await validateBuild(build, surface, spec);
		// Only a build that is valid once re-stamped is written: stamping a broken one would hide that its spec moved on.
		if (result.ok) {
			await writeFile(file, JSON.stringify(build, null, '\t') + '\n');
			fixed = true;
		}
	}
	return { ok: result.ok, diagnostics: result.diagnostics, fixed, ...(upgraded ? { upgraded: fixed } : {}) };
}
