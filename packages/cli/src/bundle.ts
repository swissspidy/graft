import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createBundle, hashSpec, validateBuild, validateSpec, type Build, type CustomizationBundle, type Spec, type Surface, type Verification } from '@swissspidy/graft-core';
import { formatForBuild, hostTools } from './hosts.ts';
import { loadSurface } from './validate.ts';

export interface BundleOptions {
	spec: string;
	builds: string[];
	/** Surface files; each build is verified against the one with its hash. */
	surfaces: string[];
	out: string;
	verbose?: boolean;
}

export interface BundleResult {
	bundle?: CustomizationBundle;
	/** Why a build was left out, by file. */
	problems: string[];
}

/**
 * Writes a customization bundle: the spec with its parsed manifest, and each
 * build verified against its surface in a sandbox. Only writes the bundle
 * when every build verifies without problems.
 */
export async function bundleFiles(options: BundleOptions): Promise<BundleResult> {
	const source = await readFile(options.spec, 'utf8');
	const surfaces = new Map<string, Surface>();
	for (const file of options.surfaces) {
		const surface = await loadSurface(file);
		surfaces.set(surface.hash!, surface);
	}
	const hash = await hashSpec(source);
	const problems: string[] = [];
	const builds: Array<{ build: Build; verification: Verification }> = [];
	const bySurface = new Map<string, Array<{ file: string; build: Build; spec: Spec; surface: Surface }>>();
	let parsed: ReturnType<typeof validateSpec>['spec'];

	for (const file of options.builds) {
		let raw: unknown;
		try {
			raw = JSON.parse(await readFile(file, 'utf8'));
		} catch (error) {
			problems.push(`${file}: could not read build (${error instanceof Error ? error.message : String(error)}).`);
			continue;
		}
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			problems.push(`${file}: not a build object.`);
			continue;
		}
		const build = raw as Build;
		const surface = surfaces.get(build.surface?.hash);
		if (!surface) {
			problems.push(`${file}: no surface given with hash ${build.surface?.hash}.`);
			continue;
		}
		const { spec, diagnostics } = validateSpec(source, { surface });
		if (!spec) {
			problems.push(`${options.spec}: ${diagnostics.map((d) => d.message).join(' ')}`);
			continue;
		}
		parsed = spec;
		if (build.spec?.hash !== hash) {
			problems.push(`${file}: built from another version of the spec.`);
			continue;
		}
		const format = await formatForBuild(surface.host, build);
		const errors = (await validateBuild(build, surface, { format, spec: { spec, hash } })).diagnostics.filter((d) => d.severity === 'error');
		if (errors.length > 0) {
			problems.push(`${file}: ${errors.map((d) => `${d.path ?? ''} ${d.message}`).join('; ')}`);
			continue;
		}
		const surfaceHash = surface.hash!;
		bySurface.set(surfaceHash, [...(bySurface.get(surfaceHash) ?? []), { file, build, spec, surface }]);
	}

	for (const group of bySurface.values()) {
		const host = await hostTools(group[0]!.surface, { verbose: options.verbose ?? false });
		const verifications = await host.verify(group.map(({ build, spec, surface }) => ({ build, spec, surface })));
		for (const [i, item] of group.entries()) {
			const verification = verifications[i];
			if (!verification?.passed) {
				const failed = verification?.results.filter((r) => !r.passed).map((r) => `${r.criterion}: ${r.failures.join(' ')}`) ?? [];
				problems.push(`${item.file}: checks fail (${failed.join('; ') || 'unchecked criteria'}).`);
				continue;
			}
			builds.push({ build: item.build, verification });
		}
	}

	if (problems.length > 0) {
		return { problems };
	}
	if (!parsed || builds.length === 0) {
		return { problems: ['No verified build: nothing written.'] };
	}
	const bundle = await createBundle(source, parsed, builds);
	await mkdir(dirname(options.out), { recursive: true });
	await writeFile(options.out, JSON.stringify(bundle, null, '\t') + '\n');
	return { bundle, problems };
}
