import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateSpec, type Build, type CorpusEntry } from '@swissspidy/graft-core';

interface CorpusManifestEntry {
	spec: string;
	build: string;
	grant?: string[];
}

type CorpusManifest = Record<string, CorpusManifestEntry[]>;

/**
 * Loads a canary corpus directory:
 * - An optional `corpus.json` mapping tenant names to `{ spec, build, grant? }`
 *   paths resolved relative to `dir` (so tenants can reference shared examples
 *   without duplicating them).
 * - One subdirectory per tenant with `<name>.md` next to `<name>.json`, and
 *   optionally `<name>.grant.json` (as written by `graft site pull`).
 *
 * When no grant is stored, the permissions the spec requests are used, as if
 * approved.
 */
export async function loadCorpus(dir: string): Promise<CorpusEntry[]> {
	const entries: CorpusEntry[] = [];

	let rawManifest: string | undefined;
	try {
		rawManifest = await readFile(join(dir, 'corpus.json'), 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw new Error(`${join(dir, 'corpus.json')}: ${(error as Error).message}`);
		}
	}
	if (rawManifest !== undefined) {
		let manifest: CorpusManifest;
		try {
			manifest = JSON.parse(rawManifest) as CorpusManifest;
		} catch (error) {
			throw new Error(`${join(dir, 'corpus.json')}: ${(error as Error).message}`);
		}
		for (const tenant of Object.keys(manifest).sort()) {
			for (const item of manifest[tenant] ?? []) {
				const source = await readFile(resolve(dir, item.spec), 'utf8');
				const build = JSON.parse(await readFile(resolve(dir, item.build), 'utf8')) as Build;
				const grant = item.grant ?? validateSpec(source).spec?.manifest.permissions ?? [];
				entries.push({ tenant, source, build, grant });
			}
		}
	}

	for (const tenant of (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
		for (const file of (await readdir(join(dir, tenant))).filter((f) => f.endsWith('.md')).sort()) {
			const source = await readFile(join(dir, tenant, file), 'utf8');
			const build = JSON.parse(await readFile(join(dir, tenant, file.replace(/\.md$/, '.json')), 'utf8')) as Build;
			let grant = validateSpec(source).spec?.manifest.permissions ?? [];
			try {
				grant = (JSON.parse(await readFile(join(dir, tenant, file.replace(/\.md$/, '.grant.json')), 'utf8')) as { scopes: string[] }).scopes;
			} catch (error) {
				// No stored grant: assume the requested permissions were approved. A grant file that is there but broken is not that.
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
					throw new Error(`${join(dir, tenant, file.replace(/\.md$/, '.grant.json'))}: ${(error as Error).message}`);
				}
			}
			entries.push({ tenant, source, build, grant });
		}
	}

	return entries.sort((a, b) => a.tenant.localeCompare(b.tenant));
}
