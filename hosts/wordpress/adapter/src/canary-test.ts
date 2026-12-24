import { availableParallelism } from 'node:os';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { formatCanaryReport, type Build, type CanaryReport, type Surface, type Value } from '@swissspidy/graft-core';
import { loadCorpus } from '../../../../packages/cli/src/corpus.ts';
import { runWordPressCanary, scenarios, type Scenario } from './canary.ts';
import { paths } from './playground.ts';
import { startSandbox, type WordPressSandbox } from './sandbox.ts';

/**
 * Runs every synthetic scenario against the canary corpus in WordPress
 * sandboxes and checks each customization reaches the expected outcome.
 *
 * Regeneration normally calls the compiler (Claude). Here a scripted
 * regenerator stands in: it renames "status" to "statuses" in data inputs,
 * which is what a compiler reading the new input schema has to do, and
 * gives up on anything else.
 */

const corpusDir = fileURLToPath(new URL('../../../../fixtures/canary/tenants', import.meta.url));
const corpus = await loadCorpus(corpusDir);
const from = JSON.parse(await readFile(`${paths.surfaces}/7.1.json`, 'utf8')) as Surface;

async function scriptedRegenerate({ previous, surface }: { previous: Build; surface: Surface }): Promise<Build | undefined> {
	const input = surface.capabilities['posts.list']?.input as { properties?: Record<string, unknown> } | undefined;
	if (!input?.properties?.statuses) {
		return undefined;
	}
	const build = structuredClone(previous);
	for (const source of Object.values(build.data)) {
		const value = source.input as Record<string, Value> | undefined;
		if (value && 'status' in value) {
			value.statuses = value.status!;
			delete value.status;
		}
	}
	build.provenance = { compiler: 'scripted-regenerator', strategy: 'regenerated' };
	return build;
}

// --scenario <name> runs one.
const only = process.argv.includes('--scenario') ? process.argv[process.argv.indexOf('--scenario') + 1] : undefined;
const chosen = scenarios.filter((s) => !only || s.name === only);
let mismatches = 0;
if (chosen.length === 0) {
	mismatches++;
	console.log(`✖ No scenario "${only}". Scenarios: ${scenarios.map((s) => s.name).join(', ')}.`);
} else {
	const envConcurrency = Number(process.env.GRAFT_VERIFY_CONCURRENCY);
	const requested = Number.isInteger(envConcurrency) && envConcurrency >= 1 ? envConcurrency : Math.min(4, availableParallelism());
	const workerCount = Math.max(1, Math.min(chosen.length, requested));
	// Warm Playground's download cache with the first sandbox before booting the rest in parallel.
	const first = await startSandbox();
	const sandboxes: WordPressSandbox[] = [first];
	const reports = new Array<{ scenario: Scenario; report: CanaryReport }>(chosen.length);
	let next = 0;
	let closing = false;

	const work = async (sandbox: WordPressSandbox): Promise<void> => {
		while (!closing && next < chosen.length) {
			const i = next++;
			const scenario = chosen[i]!;
			const { report } = await runWordPressCanary({ corpus, from, scenario, sandbox, regenerate: scriptedRegenerate });
			reports[i] = { scenario, report };
		}
	};

	let failure: unknown;
	const runTask = async (task: Promise<void>): Promise<void> => {
		try {
			await task;
		} catch (error) {
			if (failure === undefined) {
				failure = error;
			}
			closing = true;
		}
	};

	const extra = Array.from({ length: workerCount - 1 }, () =>
		runTask(
			(async () => {
				if (closing || next >= chosen.length) {
					return;
				}
				const sandbox = await startSandbox();
				if (closing) {
					await sandbox.close();
					return;
				}
				sandboxes.push(sandbox);
				await work(sandbox);
			})(),
		),
	);

	try {
		await Promise.allSettled([runTask(work(first)), ...extra]);
	} finally {
		closing = true;
		await Promise.allSettled(sandboxes.map((s) => s.close()));
	}
	if (failure !== undefined) {
		throw failure;
	}

	for (const { scenario, report } of reports) {
		console.log(`\n## ${scenario.name}: ${scenario.description}\n`);
		console.log(formatCanaryReport(report));
		// A customization the corpus lost would otherwise pass by not being there.
		for (const spec of Object.keys(scenario.expect)) {
			if (!report.entries.some((entry) => entry.spec === spec)) {
				mismatches++;
				console.log(`✖ ${spec}: expected ${scenario.expect[spec]}, but no tenant in the corpus has it`);
			}
		}
		for (const entry of report.entries) {
			const expected = scenario.expect[entry.spec];
			if (entry.outcome !== expected) {
				mismatches++;
				console.log(`✖ ${entry.tenant} / ${entry.spec}: expected ${expected}, got ${entry.outcome}`);
				console.log(entry.path.map((p) => `    ${p.state}: ${p.note}`).join('\n'));
			}
		}
	}
}
console.log(mismatches ? `\n${mismatches} unexpected outcome(s)` : '\nEvery scenario reached the expected outcomes.');
process.exitCode = mismatches ? 1 : 0;
