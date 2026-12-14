import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { compileSpec, hashSpec, validateSpec, type Build, type Spec, type Surface } from '../packages/core/src/index.ts';
import { anthropicModel } from '../packages/cli/src/anthropic.ts';
import { geminiModel, type GeminiUsage } from '../packages/cli/src/gemini.ts';
import { hostTools } from '../packages/cli/src/hosts.ts';
import { loadSurface } from '../packages/cli/src/validate.ts';

interface HostTarget {
	name: string;
	surfaceFile: string;
	specsDir: string;
	buildsDir: string;
}

const HOST_TARGETS: Record<string, HostTarget> = {
	wordpress: {
		name: 'wordpress',
		surfaceFile: 'hosts/wordpress/plugin/surfaces/7.1.json',
		specsDir: 'examples/specs',
		buildsDir: 'examples/builds',
	},
	emdash: {
		name: 'emdash',
		surfaceFile: 'hosts/emdash/adapter/surfaces/1.7.json',
		specsDir: 'examples/emdash/specs',
		buildsDir: 'examples/emdash/builds',
	},
};

export interface BenchmarkRecord {
	timestamp: string;
	host: string;
	surfaceVersion: string;
	surfaceHash: string;
	spec: string;
	model: string;
	reportedModels: string[];
	run: number;
	attemptsLimit: number;
	outcome: 'verified' | 'unverifiable' | 'failed' | 'error';
	ok: boolean;
	firstTry: boolean;
	checksAttempts: number;
	uiAttempts: number;
	checksCount: number;
	wallMs: number;
	modelMs: number;
	verifyMs: number;
	inputTokens: number;
	outputTokens: number;
	thoughtsTokens: number;
	unverifiable?: Array<{ criterion: string; reason: string }>;
	referenceCheck?: {
		passed: boolean;
		passedCount: number;
		totalCount: number;
		failures: string[];
	};
	attempts: Array<{
		phase: 'checks' | 'ui';
		problems: string[];
		verified?: boolean;
	}>;
	error?: string;
}

/** Simple FIFO mutex so concurrent model calls share one sandbox safely during verification. */
function createMutex() {
	let tail = Promise.resolve();
	return async function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
		const previous = tail;
		let release!: () => void;
		tail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await fn();
		} finally {
			release();
		}
	};
}

async function loadExistingKeys(file: string): Promise<Set<string>> {
	try {
		const content = await readFile(file, 'utf8');
		const keys = new Set<string>();
		for (const line of content.split('\n')) {
			if (!line.trim()) {
				continue;
			}
			const record = JSON.parse(line) as BenchmarkRecord;
			keys.add(`${record.model}|${record.host}|${record.spec}|${record.run}`);
		}
		return keys;
	} catch {
		return new Set();
	}
}

async function loadSpecs(target: HostTarget, surface: Surface, filter?: Set<string>): Promise<Array<{ id: string; source: string; spec: Spec; specHash: string; reference?: Build }>> {
	const files = (await readdir(target.specsDir)).filter((f) => f.endsWith('.md')).sort();
	const specs: Array<{ id: string; source: string; spec: Spec; specHash: string; reference?: Build }> = [];
	for (const file of files) {
		const id = file.replace(/\.md$/, '');
		if (filter && !filter.has(id)) {
			continue;
		}
		const source = await readFile(join(target.specsDir, file), 'utf8');
		const parsed = validateSpec(source, { surface });
		if (!parsed.spec) {
			throw new Error(`Invalid spec ${target.specsDir}/${file}`);
		}
		let reference: Build | undefined;
		try {
			reference = JSON.parse(await readFile(join(target.buildsDir, `${id}.json`), 'utf8')) as Build;
		} catch {
			// optional
		}
		specs.push({ id, source, spec: parsed.spec, specHash: await hashSpec(source), ...(reference ? { reference } : {}) });
	}
	return specs;
}

async function main() {
	const { values } = parseArgs({
		options: {
			models: { type: 'string', default: 'gemini-3.8-flash' },
			hosts: { type: 'string', default: 'wordpress' },
			specs: { type: 'string' },
			runs: { type: 'string', default: '2' },
			attempts: { type: 'string', default: '3' },
			concurrency: { type: 'string', default: '3' },
			'timeout-ms': { type: 'string', default: '300000' },
			out: { type: 'string', default: 'docs/benchmarks/a2ui-compile.jsonl' },
			'builds-dir': { type: 'string' },
			resume: { type: 'boolean', default: false },
		},
	});

	const models = values.models.split(',').map((s) => s.trim()).filter(Boolean);
	const hostNames = values.hosts.split(',').map((s) => s.trim()).filter(Boolean);
	const specFilter = values.specs ? new Set(values.specs.split(',').map((s) => s.trim()).filter(Boolean)) : undefined;
	const runs = Number(values.runs);
	const attemptsLimit = Number(values.attempts);
	const concurrency = Math.max(1, Number(values.concurrency));
	const timeoutMs = Number(values['timeout-ms']);
	const outFile = values.out;

	await mkdir(dirname(outFile), { recursive: true });
	if (values['builds-dir']) {
		await mkdir(values['builds-dir'], { recursive: true });
	}

	const done = values.resume ? await loadExistingKeys(outFile) : new Set<string>();
	if (!values.resume) {
		await writeFile(outFile, '');
	}
	const writeMutex = createMutex();

	for (const hostName of hostNames) {
		const target = HOST_TARGETS[hostName];
		if (!target) {
			throw new Error(`Unknown host "${hostName}". Expected one of: ${Object.keys(HOST_TARGETS).join(', ')}.`);
		}
		const surface = await loadSurface(target.surfaceFile);
		const specs = await loadSpecs(target, surface, specFilter);
		const host = await hostTools(surface);

		interface Job {
			model: string;
			specEntry: (typeof specs)[number];
			run: number;
		}
		const jobs: Job[] = [];
		for (const model of models) {
			for (let run = 1; run <= runs; run++) {
				for (const specEntry of specs) {
					const key = `${model}|${hostName}|${specEntry.id}|${run}`;
					if (!done.has(key)) {
						jobs.push({ model, specEntry, run });
					}
				}
			}
		}

		if (jobs.length === 0) {
			console.error(`[${hostName}] Nothing to run (all jobs already in ${outFile}).`);
			continue;
		}

		console.error(`[${hostName}] Starting sandbox for ${jobs.length} compile runs (concurrency=${concurrency})...`);
		const sandbox = await host.startSandbox();
		const sandboxMutex = createMutex();
		let nextIndex = 0;
		let completed = 0;

		const runJob = async (job: Job): Promise<void> => {
			const started = Date.now();
			const usages: GeminiUsage[] = [];
			let verifyMs = 0;
			const client = job.model.startsWith('gemini-')
				? geminiModel({ model: job.model, timeoutMs, onUsage: (u) => usages.push(u) })
				: anthropicModel({ model: job.model });

			let record: BenchmarkRecord;
			try {
				const result = await compileSpec({
					spec: job.specEntry.spec,
					specHash: job.specEntry.specHash,
					surface,
					model: client,
					host: host.guide,
					maxAttempts: attemptsLimit,
					verify: async (build) =>
						sandboxMutex(async () => {
							const vStart = Date.now();
							try {
								return (await host.verify([{ build, spec: job.specEntry.spec, surface }], sandbox))[0]!;
							} finally {
								verifyMs += Date.now() - vStart;
							}
						}),
				});

				const checksAttempts = result.attempts.filter((a) => a.phase === 'checks').length;
				const uiAttempts = result.attempts.filter((a) => a.phase === 'ui').length;
				const outcome: BenchmarkRecord['outcome'] = result.ok ? 'verified' : result.unverifiable?.length ? 'unverifiable' : 'failed';

				let referenceCheck: BenchmarkRecord['referenceCheck'];
				if (result.ok && result.build && job.specEntry.reference) {
					const refBuild: Build = { ...result.build, checks: job.specEntry.reference.checks };
					const refVerification = await sandboxMutex(async () => {
						const vStart = Date.now();
						try {
							return (await host.verify([{ build: refBuild, spec: job.specEntry.spec, surface }], sandbox))[0]!;
						} finally {
							verifyMs += Date.now() - vStart;
						}
					});
					referenceCheck = {
						passed: refVerification.passed,
						passedCount: refVerification.results.filter((r) => r.passed).length,
						totalCount: refVerification.results.length,
						failures: refVerification.results.filter((r) => !r.passed).flatMap((r) => r.failures.map((f) => `${r.criterion}: ${f}`)),
					};
				}

				if (result.ok && result.build && values['builds-dir']) {
					const name = `${hostName}-${job.model}-${job.specEntry.id}-run${job.run}.json`;
					await writeFile(join(values['builds-dir'], name), JSON.stringify(result.build, null, '\t') + '\n');
				}

				record = {
					timestamp: new Date().toISOString(),
					host: hostName,
					surfaceVersion: surface.hostVersion,
					surfaceHash: surface.hash ?? '',
					spec: job.specEntry.id,
					model: job.model,
					reportedModels: [...new Set(usages.map((u) => u.model))],
					run: job.run,
					attemptsLimit,
					outcome,
					ok: result.ok,
					firstTry: result.ok && checksAttempts === 1 && uiAttempts === 1,
					checksAttempts,
					uiAttempts,
					checksCount: result.checks?.length ?? 0,
					wallMs: Date.now() - started,
					modelMs: usages.reduce((sum, u) => sum + u.elapsedMs, 0),
					verifyMs,
					inputTokens: usages.reduce((sum, u) => sum + u.inputTokens, 0),
					outputTokens: usages.reduce((sum, u) => sum + u.outputTokens, 0),
					thoughtsTokens: usages.reduce((sum, u) => sum + u.thoughtsTokens, 0),
					...(result.unverifiable?.length ? { unverifiable: result.unverifiable } : {}),
					...(referenceCheck ? { referenceCheck } : {}),
					attempts: result.attempts.map((a) => ({
						phase: a.phase,
						problems: a.problems,
						...(a.verification ? { verified: a.verification.passed } : {}),
					})),
				};
			} catch (error) {
				record = {
					timestamp: new Date().toISOString(),
					host: hostName,
					surfaceVersion: surface.hostVersion,
					surfaceHash: surface.hash ?? '',
					spec: job.specEntry.id,
					model: job.model,
					reportedModels: [...new Set(usages.map((u) => u.model))],
					run: job.run,
					attemptsLimit,
					outcome: 'error',
					ok: false,
					firstTry: false,
					checksAttempts: usages.filter((u) => u.purpose === 'checks').length,
					uiAttempts: usages.filter((u) => u.purpose === 'ui').length,
					checksCount: 0,
					wallMs: Date.now() - started,
					modelMs: usages.reduce((sum, u) => sum + u.elapsedMs, 0),
					verifyMs,
					inputTokens: usages.reduce((sum, u) => sum + u.inputTokens, 0),
					outputTokens: usages.reduce((sum, u) => sum + u.outputTokens, 0),
					thoughtsTokens: usages.reduce((sum, u) => sum + u.thoughtsTokens, 0),
					attempts: [],
					error: error instanceof Error ? error.message : String(error),
				};
			}

			await writeMutex(async () => {
				completed++;
				await appendFile(outFile, JSON.stringify(record) + '\n');
				const ref = record.referenceCheck ? ` ref=${record.referenceCheck.passedCount}/${record.referenceCheck.totalCount}` : '';
				const extra = record.error ? ` err=${record.error.slice(0, 120)}` : '';
				console.error(
					`[${completed}/${jobs.length}] ${record.host}/${record.spec} (${record.model} #${record.run}): ${record.outcome} ` +
						`checks=${record.checksAttempts} ui=${record.uiAttempts} ${(record.wallMs / 1000).toFixed(1)}s ` +
						`tok=${record.inputTokens}/${record.outputTokens}${ref}${extra}`,
				);
			});
		};

		try {
			const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
				while (nextIndex < jobs.length) {
					const job = jobs[nextIndex++]!;
					await runJob(job);
				}
			});
			await Promise.all(workers);
		} finally {
			await sandbox.close();
		}
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
