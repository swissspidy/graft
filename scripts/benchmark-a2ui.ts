import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { compileSpec, hashSpec, validateSpec, type Build, type ModelRequest, type Spec, type Surface } from '../packages/core/src/index.ts';
import { anthropicModel } from '../packages/cli/src/anthropic.ts';
import { geminiModel } from '../packages/cli/src/gemini.ts';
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

interface UsageEvent {
	purpose: ModelRequest['purpose'];
	model: string;
	elapsedMs: number;
	inputTokens: number | null;
	outputTokens: number | null;
	thoughtsTokens: number | null;
}

export interface BenchmarkRecord {
	timestamp: string;
	host: string;
	surfaceVersion: string;
	surfaceHash: string;
	spec: string;
	specHash?: string;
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
	inputTokens: number | null;
	outputTokens: number | null;
	thoughtsTokens: number | null;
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

const MAX_TIMEOUT_MS = 2_147_483_647;

function parsePositiveInt(name: string, raw: string, max = Number.MAX_SAFE_INTEGER): number {
	if (!/^\d+$/.test(raw.trim())) {
		throw new Error(`Invalid --${name} "${raw}": expected a positive integer.`);
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1 || value > max) {
		throw new Error(`Invalid --${name} "${raw}": must be an integer between 1 and ${max}.`);
	}
	return value;
}

function sumTokens(values: Array<number | null>): number | null {
	if (values.length === 0) {
		return null;
	}
	if (values.some((v) => v === null)) {
		return null;
	}
	return values.reduce<number>((sum, v) => sum + (v ?? 0), 0);
}

function resumeKey(record: Pick<BenchmarkRecord, 'model' | 'host' | 'spec' | 'run' | 'surfaceHash' | 'specHash' | 'attemptsLimit'>): string {
	return `${record.model}|${record.host}|${record.spec}|${record.run}|${record.surfaceHash}|${record.specHash ?? ''}|${record.attemptsLimit}`;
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

/**
 * Loads completed resume keys from an existing JSONL log. Missing files return
 * an empty set; a truncated final line from an interrupted append is trimmed
 * after warning so subsequent appends remain valid JSONL; malformed earlier
 * lines or unreadable files fail fast.
 */
async function loadExistingKeys(file: string): Promise<Set<string>> {
	let content: string;
	try {
		content = await readFile(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return new Set();
		}
		throw error;
	}

	const rawLines = content.split('\n');
	// Drop trailing empty line(s) from normal newline termination.
	while (rawLines.length > 0 && rawLines.at(-1) === '') {
		rawLines.pop();
	}

	const keys = new Set<string>();
	const validLines: string[] = [];
	let trimmedTail = false;

	for (let i = 0; i < rawLines.length; i++) {
		const line = rawLines[i]!;
		if (!line.trim()) {
			continue;
		}
		try {
			const record = JSON.parse(line) as BenchmarkRecord;
			keys.add(resumeKey(record));
			validLines.push(line);
		} catch (error) {
			const isLast = i === rawLines.length - 1;
			if (!isLast) {
				throw new Error(`Malformed JSONL in ${file} at line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
			}
			trimmedTail = true;
			console.error(`Warning: trimming incomplete final record in ${file} (line ${i + 1}) before resuming.`);
		}
	}

	if (trimmedTail || (content.length > 0 && !content.endsWith('\n'))) {
		const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
		try {
			await writeFile(tmp, validLines.length > 0 ? validLines.join('\n') + '\n' : '');
			await rename(tmp, file);
		} catch (error) {
			await unlink(tmp).catch(() => {});
			throw error;
		}
	}
	return keys;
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
	if (models.length === 0) {
		throw new Error('Pass at least one model in --models.');
	}
	const hostNames = values.hosts.split(',').map((s) => s.trim()).filter(Boolean);
	if (hostNames.length === 0) {
		throw new Error('Pass at least one host in --hosts.');
	}
	for (const hostName of hostNames) {
		if (!HOST_TARGETS[hostName]) {
			throw new Error(`Unknown host "${hostName}". Expected one of: ${Object.keys(HOST_TARGETS).join(', ')}.`);
		}
	}

	const specFilter = values.specs ? new Set(values.specs.split(',').map((s) => s.trim()).filter(Boolean)) : undefined;
	const runs = parsePositiveInt('runs', values.runs);
	const attemptsLimit = parsePositiveInt('attempts', values.attempts);
	const concurrency = parsePositiveInt('concurrency', values.concurrency);
	const timeoutMs = parsePositiveInt('timeout-ms', values['timeout-ms'], MAX_TIMEOUT_MS);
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
	let writeError: { reason: unknown } | undefined;

	for (const hostName of hostNames) {
		const target = HOST_TARGETS[hostName]!;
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
					const key = resumeKey({
						model,
						host: hostName,
						spec: specEntry.id,
						run,
						surfaceHash: surface.hash ?? '',
						specHash: specEntry.specHash,
						attemptsLimit,
					});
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
			const usages: UsageEvent[] = [];
			let verifyMs = 0;

			let record: BenchmarkRecord;
			try {
				const client = job.model.startsWith('gemini-')
					? geminiModel({ model: job.model, timeoutMs, onUsage: (u) => usages.push(u) })
					: anthropicModel({ model: job.model, timeoutMs, onUsage: (u) => usages.push(u) });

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
					specHash: job.specEntry.specHash,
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
					inputTokens: sumTokens(usages.map((u) => u.inputTokens)),
					outputTokens: sumTokens(usages.map((u) => u.outputTokens)),
					thoughtsTokens: sumTokens(usages.map((u) => u.thoughtsTokens)),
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
					specHash: job.specEntry.specHash,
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
					inputTokens: sumTokens(usages.map((u) => u.inputTokens)),
					outputTokens: sumTokens(usages.map((u) => u.outputTokens)),
					thoughtsTokens: sumTokens(usages.map((u) => u.thoughtsTokens)),
					attempts: [],
					error: error instanceof Error ? error.message : String(error),
				};
			}

			await writeMutex(async () => {
				if (writeError) {
					throw writeError.reason;
				}
				try {
					await appendFile(outFile, JSON.stringify(record) + '\n');
				} catch (error) {
					writeError = { reason: error };
					throw error;
				}
				completed++;
				const ref = record.referenceCheck ? ` ref=${record.referenceCheck.passedCount}/${record.referenceCheck.totalCount}` : '';
				const extra = record.error ? ` err=${record.error.slice(0, 120)}` : '';
				console.error(
					`[${completed}/${jobs.length}] ${record.host}/${record.spec} (${record.model} #${record.run}): ${record.outcome} ` +
						`checks=${record.checksAttempts} ui=${record.uiAttempts} ${(record.wallMs / 1000).toFixed(1)}s ` +
						`tok=${record.inputTokens ?? 'n/a'}/${record.outputTokens ?? 'n/a'}${ref}${extra}`,
				);
			});
		};

		try {
			const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
				while (nextIndex < jobs.length && !writeError) {
					const job = jobs[nextIndex++]!;
					await runJob(job);
				}
			});
			const settled = await Promise.allSettled(workers);
			const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
			if (rejected) {
				throw rejected.reason;
			}
		} finally {
			await sandbox.close();
		}
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
