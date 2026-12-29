import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compileSpec, type Build, type CanaryReport, type ModelClient, type Spec, type Surface } from '@swissspidy/graft-core';
import { loadCorpus } from './corpus.ts';
import { hostTools } from './hosts.ts';
import { loadSurface } from './validate.ts';

export interface CanaryCommandOptions {
	corpus: string;
	from: string;
	to?: string;
	scenario?: string;
	/** Capture incumbent and candidate snapshots to report semantic upgrade drift (ADR 0025). */
	diff?: boolean;
	/** Model for the regenerate rung; without one, regeneration does not apply. */
	model?: ModelClient;
	/** Write the upgraded builds here, per tenant. */
	out?: string;
	log?(line: string): void;
}

/**
 * Runs the upgrade ladder for every customization in a corpus against the
 * next host (a surface file) or a synthetic scenario, in a sandbox of the
 * host the surface names, and reports the outcome per tenant and spec.
 */
export async function canaryCommand(options: CanaryCommandOptions): Promise<CanaryReport> {
	if (options.to && options.scenario) {
		throw new Error('Pass either --to or --scenario, not both.');
	}
	const from = await loadSurface(options.from);
	const to = options.to ? await loadSurface(options.to) : undefined;
	if (to && from.host !== to.host) {
		throw new Error(`Surface host mismatch: --from is "${from.host}" but --to is "${to.host}".`);
	}
	const host = await hostTools(from);
	const corpus = await loadCorpus(options.corpus);
	const model = options.model;

	const report = await host.canary({
		corpus,
		from,
		...(to ? { to } : {}),
		...(options.scenario ? { scenario: options.scenario } : {}),
		...(options.diff ? { diff: true } : {}),
		...(model
			? {
					regenerate: async ({ spec, specHash, previous, checks, surface }: { spec: Spec; specHash: string; previous: Build; checks: Build['checks']; surface: Surface }) => {
						const result = await compileSpec({ spec, specHash, surface, model, host: host.guideForSpec?.(spec) ?? host.guide, format: host.formatForSpec?.(spec) ?? host.format, previous, checks });
						return result.ok ? result.build : undefined;
					},
				}
			: {}),
		onEntry: (entry) => options.log?.(`${entry.tenant} / ${entry.spec}: ${entry.outcome}`),
	});

	if (options.out) {
		await mkdir(options.out, { recursive: true });
		for (const entry of report.entries) {
			if (entry.build && entry.outcome !== 'failed') {
				await mkdir(join(options.out, entry.tenant), { recursive: true });
				await writeFile(join(options.out, entry.tenant, `${entry.spec}.json`), JSON.stringify(entry.build, null, '\t') + '\n');
			}
		}
		await writeFile(join(options.out, 'report.json'), JSON.stringify({ ...report, entries: report.entries.map(({ build: _b, ...e }) => e) }, null, '\t') + '\n');
	}
	return report;
}
