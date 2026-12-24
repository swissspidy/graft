import { availableParallelism } from 'node:os';
import { verifyBuild, type Build, type Spec, type Surface, type Verification } from '@swissspidy/graft-core';
import { createCan } from './can.ts';
import { startSandbox, type SandboxOptions, type WordPressSandbox } from './sandbox.ts';
import { wordpressA2UIFormat } from './a2ui.ts';

export interface VerifyTarget {
	build: Build;
	spec: Spec;
	surface: Surface;
}

export interface VerifyInWordPressOptions extends SandboxOptions {
	sandbox?: WordPressSandbox;
	/** Number of Playground sandboxes to run in parallel when verifying multiple builds. */
	concurrency?: number;
	/** @internal Sandbox factory, for testing the pool without booting Playground. */
	start?: (options: SandboxOptions) => Promise<WordPressSandbox>;
}

function defaultConcurrency(): number {
	const env = Number(process.env.GRAFT_VERIFY_CONCURRENCY);
	if (Number.isInteger(env) && env >= 1) {
		return env;
	}
	return Math.max(1, Math.min(4, availableParallelism()));
}

/**
 * Verifies builds in WordPress sandboxes. Uses `options.sandbox` sequentially
 * when passed in; otherwise starts a pool of sandboxes (up to `concurrency`),
 * warming Playground's download cache with the first sandbox before booting
 * the rest in parallel, and closes every sandbox it started.
 */
export async function verifyInWordPress(
	targets: VerifyTarget[],
	options: VerifyInWordPressOptions = {},
): Promise<Verification[]> {
	if (targets.length === 0) {
		return [];
	}
	if (options.sandbox) {
		const results: Verification[] = [];
		for (const target of targets) {
			results.push(await verifyBuild({ ...target, format: wordpressA2UIFormat, sandbox: options.sandbox, createCan }));
		}
		return results;
	}

	const start = options.start ?? startSandbox;
	const requested = options.concurrency ?? defaultConcurrency();
	const workerCount = Math.max(1, Math.min(targets.length, Math.floor(requested)));
	const first = await start(options);
	const sandboxes: WordPressSandbox[] = [first];
	const results = new Array<Verification>(targets.length);
	let next = 0;
	let closing = false;

	const work = async (sandbox: WordPressSandbox): Promise<void> => {
		while (!closing && next < targets.length) {
			const i = next++;
			results[i] = await verifyBuild({ ...targets[i]!, format: wordpressA2UIFormat, sandbox, createCan });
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
				if (closing || next >= targets.length) {
					return;
				}
				const sandbox = await start(options);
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
	return results;
}
