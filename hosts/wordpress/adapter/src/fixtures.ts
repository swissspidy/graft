import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashSpec, hashSurface, validateSpec, verificationProblem, type Build, type Surface, type Verification } from '@swissspidy/graft-core';
import './a2ui.ts';
import { verifyInWordPress } from './verify.ts';

export const examplesDir = fileURLToPath(new URL('../../../../examples', import.meta.url));

export interface ExampleFixture {
	source: string;
	/** Frontmatter as parsed by the core; PHP has no YAML parser. */
	manifest: Record<string, unknown>;
	title: string;
	hash: string;
	build: Record<string, unknown> | null;
	/** Present when the fixtures were prepared with verification. */
	verification?: Verification;
}

export interface ExampleFixturesOptions {
	verifyAgainst?: Surface;
	dir?: string;
	buildsDir?: string;
	/**
	 * Directory of `<spec-id>.json` verification records produced for the
	 * current checkout (as written by `graft verify --out <dir>`). Callers are
	 * responsible for supplying records from a compatible run; a record is
	 * reused only when it passes `verificationProblem` and matches the build,
	 * spec and surface hashes, and anything missing or stale is verified in
	 * WordPress as usual.
	 */
	verificationsDir?: string;
	/** @internal Verifier override, for testing cache fallback without booting Playground. */
	verify?: typeof verifyInWordPress;
}

async function readValidVerification(dir: string, fixture: ExampleFixture, surfaceHash: string): Promise<Verification | undefined> {
	if (!fixture.build) {
		return undefined;
	}
	const id = String(fixture.manifest.id);
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(join(dir, `${id}.json`), 'utf8')) as unknown;
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return undefined;
	}
	const record = parsed as Verification;
	if (record.spec?.hash !== fixture.hash || record.surface?.hash !== surfaceHash) {
		return undefined;
	}
	if (await verificationProblem(record, fixture.build as unknown as Build)) {
		return undefined;
	}
	return record;
}

/**
 * The example specs and their hand-written builds, prepared for PHP. With a
 * surface, every build is verified in a WordPress sandbox first and the
 * verification record is included.
 */
export async function exampleFixtures(options: ExampleFixturesOptions = {}): Promise<Record<string, ExampleFixture>> {
	const dir = options.dir ?? examplesDir;
	// The builds may come from elsewhere.
	const buildsDir = options.buildsDir ?? `${dir}/builds`;
	const fixtures: Record<string, ExampleFixture> = {};
	for (const file of (await readdir(`${dir}/specs`)).filter((f) => f.endsWith('.md'))) {
		const source = await readFile(`${dir}/specs/${file}`, 'utf8');
		const { spec } = validateSpec(source);
		if (!spec) {
			throw new Error(`Invalid example spec ${file}`);
		}
		let build: Record<string, unknown> | null = null;
		try {
			build = JSON.parse(await readFile(`${buildsDir}/${file.replace(/\.md$/, '.json')}`, 'utf8')) as Record<string, unknown>;
		} catch (error) {
			// No build for this spec. One that is there but does not parse is an error, not an absence.
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw new Error(`${buildsDir}/${file.replace(/\.md$/, '.json')}: ${(error as Error).message}`);
			}
		}
		fixtures[spec.manifest.id] = {
			source,
			manifest: spec.manifest as unknown as Record<string, unknown>,
			title: spec.title,
			hash: await hashSpec(source),
			build,
		};
	}
	const surface = options.verifyAgainst;
	if (surface) {
		const surfaceHash = await hashSurface(surface);
		const unverified: ExampleFixture[] = [];
		for (const fixture of Object.values(fixtures)) {
			if (!fixture.build) {
				continue;
			}
			const reused = options.verificationsDir ? await readValidVerification(options.verificationsDir, fixture, surfaceHash) : undefined;
			if (reused) {
				fixture.verification = reused;
			} else {
				unverified.push(fixture);
			}
		}
		if (unverified.length > 0) {
			const verify = options.verify ?? verifyInWordPress;
			const verifications = await verify(
				unverified.map((f) => ({ build: f.build as unknown as Build, spec: validateSpec(f.source).spec!, surface })),
			);
			unverified.forEach((fixture, i) => {
				fixture.verification = verifications[i]!;
				if (!verifications[i]!.passed) {
					throw new Error(`The example build for ${fixture.manifest.id} does not pass verification.`);
				}
			});
		}
	}
	return fixtures;
}

export { modelAnswers } from '@swissspidy/graft-core';
