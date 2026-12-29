import {
	canonicalJson,
	hashSpec,
	runCanary,
	validateSpec,
	verifyBuild,
	type CanaryOptions,
	type CanaryReport,
	type CorpusEntry,
	type Migration,
	type Surface,
	type UpgradeOutcome,
	type Verification,
} from '@swissspidy/graft-core';
import { createCan } from './can.ts';
import { playgroundVersion } from './playground.ts';
import { startSandbox, type WordPressSandbox } from './sandbox.ts';
import { wordpressA2UIFormat } from './a2ui.ts';
import { assembleSurface } from './surface.ts';

/**
 * A synthetic host change: a patch the sandbox applies through the plugin's
 * surface filters, the migrations the new surface declares, and the outcome
 * each example spec should reach (used by the canary test).
 */
export interface Scenario {
	name: string;
	description: string;
	patch: Record<string, unknown>;
	migrations: Migration[];
	expect: Record<string, UpgradeOutcome>;
}

export const scenarios: Scenario[] = [
	{
		name: 'noop',
		description: 'Nothing the customizations use changes.',
		patch: {},
		migrations: [],
		expect: { 'review-queue': 'survived', 'quick-approve': 'survived', 'editorial-inbox': 'survived', 'headline-check': 'survived', 'pending-by-author': 'survived', 'publish-checklist': 'survived' },
	},
	{
		name: 'rename-list-capability',
		description: 'posts.list is renamed to posts.query, with a declared migration.',
		patch: { capabilities: { rename: { 'posts.list': 'posts.query' } } },
		migrations: [{ op: 'rename', kind: 'capability', from: 'posts.list', to: 'posts.query' }],
		expect: { 'review-queue': 'migrated', 'quick-approve': 'survived', 'editorial-inbox': 'migrated', 'headline-check': 'migrated', 'pending-by-author': 'migrated', 'publish-checklist': 'survived' },
	},
	{
		name: 'move-row-actions',
		description: 'The row actions slot is deprecated in favor of posts.list.actions.',
		patch: { slots: { alias: { 'posts.list.actions': 'posts.list.row-actions' }, deprecate: { 'posts.list.row-actions': 'posts.list.actions' } } },
		migrations: [],
		expect: { 'review-queue': 'survived', 'quick-approve': 'reanchored', 'editorial-inbox': 'survived', 'headline-check': 'survived', 'pending-by-author': 'survived', 'publish-checklist': 'survived' },
	},
	{
		name: 'change-list-input',
		description: 'posts.list takes "statuses" instead of "status"; no migration describes it.',
		patch: { variants: ['posts-list-statuses'], capabilities: { ability: { 'posts.list': 'graft-canary/posts-list' } } },
		migrations: [],
		expect: { 'review-queue': 'regenerated', 'quick-approve': 'survived', 'editorial-inbox': 'regenerated', 'headline-check': 'regenerated', 'pending-by-author': 'regenerated', 'publish-checklist': 'survived' },
	},
	{
		name: 'widen-publish-scope',
		description: 'Changing post status now also needs a new posts.publish:write scope.',
		patch: {
			scopes: { add: { 'posts.publish:write': { title: 'Publish posts', host: ['publish_posts'] } } },
			capabilities: { scopes: { 'posts.update_status': ['posts.status:write', 'posts.publish:write'] } },
		},
		migrations: [],
		expect: { 'review-queue': 'needs_approval', 'quick-approve': 'needs_approval', 'editorial-inbox': 'needs_approval', 'headline-check': 'survived', 'pending-by-author': 'needs_approval', 'publish-checklist': 'needs_approval' },
	},
	{
		name: 'remove-status-update',
		description: 'posts.update_status is removed without replacement.',
		patch: { capabilities: { remove: ['posts.update_status'] } },
		migrations: [],
		expect: { 'review-queue': 'failed', 'quick-approve': 'failed', 'editorial-inbox': 'failed', 'headline-check': 'survived', 'pending-by-author': 'failed', 'publish-checklist': 'failed' },
	},
];

/** Surface B for a scenario: patch the sandbox, then generate the surface from it. */
export async function scenarioSurface(sandbox: WordPressSandbox, from: Surface, scenario: Scenario): Promise<Surface> {
	await sandbox.patch(scenario.patch);
	const surface = await assembleSurface(await sandbox.dump());
	return { ...surface, hostVersion: `${surface.hostVersion}+${scenario.name}`, previous: from.hash!, migrations: scenario.migrations };
}

export interface WordPressCanaryOptions {
	corpus: CorpusEntry[];
	from: Surface;
	/** A generated surface for another WordPress version... */
	to?: Surface;
	/** ...or a synthetic change applied to the `from` host. */
	scenario?: Scenario;
	/** Capture incumbent and candidate snapshots to report semantic upgrade drift (ADR 0025). */
	diff?: boolean;
	regenerate?: CanaryOptions['regenerate'];
	chooseSlot?: CanaryOptions['chooseSlot'];
	onEntry?: CanaryOptions['onEntry'];
	sandbox?: WordPressSandbox;
}

/**
 * Runs the canary in a WordPress sandbox of the target host: the real next
 * version for `to`, or the current version with a synthetic change.
 */
export async function runWordPressCanary(options: WordPressCanaryOptions): Promise<{ report: CanaryReport; to: Surface }> {
	const { from } = options;
	if (!options.to && !options.scenario) {
		throw new Error('Pass a target surface or a scenario.');
	}
	const toVersion = playgroundVersion((options.to ?? from).hostVersion);
	const fromVersion = playgroundVersion(from.hostVersion);
	const sandbox = options.sandbox ?? (await startSandbox({ wp: toVersion }));
	let baselineSandbox: WordPressSandbox | undefined;
	try {
		const baselines = new Map<string, Verification>();
		if (options.diff) {
			const needsSeparateBaseline = Boolean(!options.scenario && fromVersion !== toVersion);
			if (needsSeparateBaseline) {
				baselineSandbox = await startSandbox({ wp: fromVersion });
			}
			const sourceSandbox = baselineSandbox ?? sandbox;
			for (const item of options.corpus) {
				const specHash = await hashSpec(item.source);
				const key = canonicalJson({ specHash, build: item.build, grant: [...item.grant].sort() });
				if (baselines.has(key)) {
					continue;
				}
				const { spec } = validateSpec(item.source);
				if (!spec) {
					continue;
				}
				baselines.set(
					key,
					await verifyBuild({
						build: item.build,
						spec,
						surface: from,
						format: wordpressA2UIFormat,
						sandbox: sourceSandbox,
						createCan,
						grant: item.grant,
						captureSnapshots: true,
					}),
				);
			}
		}
		const to = options.scenario ? await scenarioSurface(sandbox, from, options.scenario) : options.to!;
		const report = await runCanary({
			corpus: options.corpus,
			from,
			to,
			format: wordpressA2UIFormat,
			verify: (build, spec, grant, triggerGrant) =>
				verifyBuild({
					build,
					spec,
					surface: to,
					format: wordpressA2UIFormat,
					sandbox,
					createCan,
					grant,
					...(triggerGrant ? { triggerGrant } : {}),
					...(options.diff ? { captureSnapshots: true } : {}),
				}),
			...(options.diff
				? {
						baselineVerify: async (build, spec, grant) => {
							const item = options.corpus.find((entry) => entry.build === build);
							const specHash = item ? await hashSpec(item.source) : build.spec.hash;
							const cached = baselines.get(canonicalJson({ specHash, build, grant: [...grant].sort() }));
							if (cached) {
								return cached;
							}
							return verifyBuild({
								build,
								spec,
								surface: from,
								format: wordpressA2UIFormat,
								sandbox: baselineSandbox ?? sandbox,
								createCan,
								grant,
								captureSnapshots: true,
							});
						},
					}
				: {}),
			...(options.regenerate ? { regenerate: options.regenerate } : {}),
			...(options.chooseSlot ? { chooseSlot: options.chooseSlot } : {}),
			...(options.onEntry ? { onEntry: options.onEntry } : {}),
		});
		return { report, to };
	} finally {
		// Closing must happen even when the sandbox died and cannot be patched back.
		try {
			if (options.scenario) {
				await sandbox.patch({});
			}
		} finally {
			try {
				if (baselineSandbox) {
					await baselineSandbox.close();
				}
			} finally {
				if (!options.sandbox) {
					await sandbox.close();
				}
			}
		}
	}
}
