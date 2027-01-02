import {
	createBundle,
	extractRefs,
	hashSpec,
	validateSpec,
	type Build,
	type CustomizationBundle,
	type Surface,
	type Verification,
} from '@swissspidy/graft-core';
import { PROTOCOL } from '@swissspidy/graft-a2ui';
import { webA2UIFormat } from './a2ui.ts';
import type { WebHost } from './host.ts';
import { verifyInWebSandbox } from './sandbox.ts';

export const LIVE_TASK_QUEUE_SPEC = `---
graft: 1
id: live-task-queue
host: web
mount:
  slot: board.sidebar
audience:
  - viewer
  - member
  - admin
permissions:
  - tasks:read
  - tasks:write
---

# Live Task Queue

Display board tasks reactively in the board sidebar and let members mark open tasks done.

## Acceptance Criteria

- Lists tasks from the board with their title, status, and priority. {#lists-tasks}
- Members can mark an open task done using the Mark Done row action. {#mark-done}
- Viewers see the tasks but do not see the Mark Done action. {#viewer-read-only}
`;

export const AI_TRIAGE_BRIEF_SPEC = `---
graft: 1
id: ai-triage-brief
host: web
mount:
  slot: workspace.panel
audience:
  - viewer
  - member
  - admin
permissions:
  - tasks:read
  - ai.triage:read
---

# AI Triage Brief

Show a workspace panel summarizing open board tasks on explicit user request.

## Acceptance Criteria

- Displays the workspace triage heading and a Summarize Tasks button for members. {#triage-heading}
- Clicking Summarize Tasks runs the AI summary capability and displays the returned summary. {#summarize-tasks}
- Viewers without AI triage scope do not see the Summarize Tasks button. {#viewer-no-ai}
`;

export interface DemoCustomizationArtifact {
	id: string;
	title: string;
	source: string;
	build: Build;
	verification: Verification;
	bundle: CustomizationBundle;
}

/**
 * Builds and genuinely verifies both demo customizations (`live-task-queue` and
 * `ai-triage-brief`) against `surface` in zero-network `ContractSandbox`.
 */
export async function createDemoCustomizations(surface: Surface): Promise<{
	liveTaskQueue: DemoCustomizationArtifact;
	aiTriageBrief: DemoCustomizationArtifact;
}> {
	const queueSpecVal = validateSpec(LIVE_TASK_QUEUE_SPEC, { surface });
	if (!queueSpecVal.spec) {
		throw new Error(`Invalid live-task-queue spec: ${queueSpecVal.diagnostics.map((d) => d.message).join('; ')}`);
	}
	const queueSpecHash = await hashSpec(LIVE_TASK_QUEUE_SPEC);
	const queueCriteria = queueSpecVal.spec.criteria;

	const queueBuild: Build = {
		graft: 1,
		spec: { id: queueSpecVal.spec.manifest.id, hash: queueSpecHash },
		surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
		mount: { slot: 'board.sidebar' },
		data: {
			queue: {
				call: 'tasks.list',
				input: { boardId: { $slot: 'board.id' } },
				live: true,
			},
		},
		events: {
			mark_done: {
				call: 'tasks.update_status',
				input: {
					id: { $context: 'id' },
					status: 'done',
				},
				then: ['refresh:queue'],
				notice: 'Task marked done.',
			},
		},
		ui: {
			protocol: PROTOCOL,
			catalogId: 'graft:web',
			components: [
				{
					id: 'root',
					component: 'Column',
					children: ['heading', 'tasks_table'],
				},
				{
					id: 'heading',
					component: 'Text',
					text: '## Live Task Queue',
				},
				{
					id: 'tasks_table',
					component: 'Table',
					rows: { '@path': '/queue/tasks' },
					empty: 'No tasks on this board.',
					fields: [
						{ id: 'title', label: 'Title', primary: true, value: { '@path': 'title' } },
						{
							id: 'status',
							label: 'Status',
							value: { '@path': 'status' },
							tone: {
								'@call': 'if',
								args: {
									condition: { '@call': 'equals', args: { a: { '@path': 'status' }, b: 'done' } },
									then: 'success',
									else: 'info',
								},
							},
						},
						{ id: 'priority', label: 'Priority', value: { '@path': 'priority' } },
					],
					rowActions: [
						{
							id: 'mark-done',
							label: 'Mark Done',
							variant: 'primary',
							visible: {
								'@call': 'and',
								args: {
									values: [
										{ '@call': 'can', args: { scope: 'tasks:write' } },
										{ '@call': 'notEquals', args: { a: { '@path': 'status' }, b: 'done' } },
									],
								},
							},
							action: {
								event: {
									name: 'mark_done',
									context: {
										id: { '@path': 'id' },
									},
								},
							},
						},
					],
				},
			],
		},
		checks: [
			{
				criterion: queueCriteria[0]!.id,
				fixtures: {
					users: { alice: 'member' },
					slots: { 'board.sidebar': [{ board: { id: 'main' } }] },
					tasks: [{ id: 't1', title: 'Ship web host', status: 'open', priority: 'high' }],
				},
				view_as: 'alice',
				expect: [
					{ rows: ['Ship web host'] },
					{ columns: ['Title', 'Status', 'Priority'] },
					{ cell: { row: { title: 'Ship web host' }, column: 'Status', text: 'open' } },
				],
			},
			{
				criterion: queueCriteria[1]!.id,
				fixtures: {
					users: { alice: 'member' },
					slots: { 'board.sidebar': [{ board: { id: 'main' } }] },
					tasks: [{ id: 't1', title: 'Ship web host', status: 'open', priority: 'high' }],
				},
				view_as: 'alice',
				steps: [{ action: 'mark-done', row: { title: 'Ship web host' } }],
				expect: [
					{ called: { capability: 'tasks.update_status', input: { id: 't1', status: 'done' } } },
					{ tasks: [{ id: 't1', status: 'done' }] },
				],
			},
			{
				criterion: queueCriteria[2]!.id,
				fixtures: {
					users: { bob: 'viewer' },
					slots: { 'board.sidebar': [{ board: { id: 'main' } }] },
					tasks: [{ id: 't1', title: 'Ship web host', status: 'open', priority: 'high' }],
				},
				view_as: 'bob',
				expect: [
					{ rows: ['Ship web host'] },
					{ action: 'mark-done', available: false },
				],
			},
		],
		refs: {
			slot: 'board.sidebar',
			capabilities: [],
			scopes: [],
			catalog: {},
		},
		provenance: {
			compiler: 'web-demo/1.0',
			strategy: 'handwritten',
		},
	};
	queueBuild.refs = extractRefs(queueBuild, surface, webA2UIFormat);

	const aiSpecVal = validateSpec(AI_TRIAGE_BRIEF_SPEC, { surface });
	if (!aiSpecVal.spec) {
		throw new Error(`Invalid ai-triage-brief spec: ${aiSpecVal.diagnostics.map((d) => d.message).join('; ')}`);
	}
	const aiSpecHash = await hashSpec(AI_TRIAGE_BRIEF_SPEC);
	const aiCriteria = aiSpecVal.spec.criteria;

	const aiBuild: Build = {
		graft: 1,
		spec: { id: aiSpecVal.spec.manifest.id, hash: aiSpecHash },
		surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
		mount: { slot: 'workspace.panel' },
		data: {
			boardTasks: {
				call: 'tasks.list',
				input: {},
				live: true,
			},
		},
		events: {
			run_summary: {
				call: 'ai.summarize_tasks',
				input: { focus: 'open' },
				store: '/brief',
				notice: 'AI triage summary generated.',
			},
		},
		ui: {
			protocol: PROTOCOL,
			catalogId: 'graft:web',
			initial: {
				brief: { summary: 'No AI summary generated yet.', count: 0 },
			},
			components: [
				{
					id: 'root',
					component: 'Column',
					children: ['title', 'summary_text', 'summarize_btn'],
				},
				{
					id: 'title',
					component: 'Text',
					text: '## AI Triage Brief',
				},
				{
					id: 'summary_text',
					component: 'Text',
					text: { '@path': '/brief/summary' },
				},
				{
					id: 'summarize_btn_label',
					component: 'Text',
					text: 'Summarize Tasks (AI)',
				},
				{
					id: 'summarize_btn',
					component: 'Button',
					actionId: 'summarize-tasks',
					variant: 'primary',
					child: 'summarize_btn_label',
					visible: { '@call': 'can', args: { scope: 'ai.triage:read' } },
					action: {
						event: {
							name: 'run_summary',
						},
					},
				},
			],
		},
		checks: [
			{
				criterion: aiCriteria[0]!.id,
				fixtures: {
					users: { alice: 'member' },
					tasks: [{ id: 't1', title: 'Audit gateway', status: 'open', priority: 'high' }],
				},
				view_as: 'alice',
				expect: [{ text: 'AI Triage Brief' }, { action: 'summarize-tasks' }],
			},
			{
				criterion: aiCriteria[1]!.id,
				fixtures: {
					users: { alice: 'member' },
					tasks: [{ id: 't1', title: 'Audit gateway', status: 'open', priority: 'high' }],
					responses: {
						'ai.summarize_tasks': {
							summary: '1 open task needs attention: Audit gateway.',
							count: 1,
						},
					},
				},
				view_as: 'alice',
				steps: [{ action: 'summarize-tasks' }],
				expect: [
					{ called: { capability: 'ai.summarize_tasks' } },
					{ text: '1 open task needs attention: Audit gateway.' },
				],
			},
			{
				criterion: aiCriteria[2]!.id,
				fixtures: {
					users: { bob: 'viewer' },
					tasks: [{ id: 't1', title: 'Audit gateway', status: 'open', priority: 'high' }],
				},
				view_as: 'bob',
				expect: [
					{ text: 'AI Triage Brief' },
					{ action: 'summarize-tasks', available: false },
				],
			},
		],
		refs: {
			slot: 'workspace.panel',
			capabilities: [],
			scopes: [],
			catalog: {},
		},
		provenance: {
			compiler: 'web-demo/1.0',
			strategy: 'handwritten',
		},
	};
	aiBuild.refs = extractRefs(aiBuild, surface, webA2UIFormat);

	const [queueVerification, aiVerification] = await verifyInWebSandbox([
		{ build: queueBuild, spec: queueSpecVal.spec, surface },
		{ build: aiBuild, spec: aiSpecVal.spec, surface },
	]);
	if (!queueVerification?.passed) {
		throw new Error(`live-task-queue verification failed: ${JSON.stringify(queueVerification?.results)}`);
	}
	if (!aiVerification?.passed) {
		throw new Error(`ai-triage-brief verification failed: ${JSON.stringify(aiVerification?.results)}`);
	}

	const queueBundle = await createBundle(
		LIVE_TASK_QUEUE_SPEC,
		{ title: queueSpecVal.spec.title, manifest: queueSpecVal.spec.manifest },
		[{ build: queueBuild, verification: queueVerification }],
	);
	const aiBundle = await createBundle(
		AI_TRIAGE_BRIEF_SPEC,
		{ title: aiSpecVal.spec.title, manifest: aiSpecVal.spec.manifest },
		[{ build: aiBuild, verification: aiVerification }],
	);

	return {
		liveTaskQueue: {
			id: queueSpecVal.spec.manifest.id,
			title: queueSpecVal.spec.title,
			source: LIVE_TASK_QUEUE_SPEC,
			build: queueBuild,
			verification: queueVerification,
			bundle: queueBundle,
		},
		aiTriageBrief: {
			id: aiSpecVal.spec.manifest.id,
			title: aiSpecVal.spec.title,
			source: AI_TRIAGE_BRIEF_SPEC,
			build: aiBuild,
			verification: aiVerification,
			bundle: aiBundle,
		},
	};
}

/**
 * Runs the demo optimistic-concurrency check against `live-task-queue` while
 * keeping its build `spec.hash` and `verification` coherent so subsequent
 * bundle export & sandbox verification continues to succeed in any click order.
 */
export async function runDemoConcurrencyCheck(host: WebHost): Promise<string> {
	const current = host.get('live-task-queue');
	if (!current) {
		return 'live-task-queue is not installed.';
	}
	const staleVersion = current.version;
	const staleHash = current.specHash;
	const nextSource = `${current.source.trimEnd()}\n\n<!-- edit v${staleVersion + 1} -->\n`;
	const validated = validateSpec(nextSource, { surface: host.surface });
	if (!validated.spec) {
		return 'Unexpected spec validation failure during concurrency check.';
	}
	const nextHash = await hashSpec(nextSource);
	const nextBuild = JSON.parse(JSON.stringify(current.build)) as typeof current.build;
	nextBuild.spec = { ...nextBuild.spec, hash: nextHash };
	const [freshVerification] = await verifyInWebSandbox([
		{ build: nextBuild, spec: validated.spec, surface: host.surface },
	]);
	if (!freshVerification || !freshVerification.passed) {
		return 'Unexpected build verification failure during concurrency check.';
	}
	const firstSave = await host.updateSpec('live-task-queue', nextSource, {
		baseVersion: staleVersion,
		baseHash: staleHash,
		requireBase: true,
		build: nextBuild,
		verification: freshVerification,
	});
	if (!firstSave.ok) {
		return `Unexpected first save failure: ${firstSave.diagnostic?.code}`;
	}
	const staleAttempt = await host.updateSpec(
		'live-task-queue',
		`${current.source.trimEnd()}\n\n<!-- stale overwrite -->\n`,
		{ baseVersion: staleVersion, baseHash: staleHash, requireBase: true },
	);
	if (!staleAttempt.ok && staleAttempt.diagnostic) {
		return `[${staleAttempt.diagnostic.code}] ${staleAttempt.diagnostic.message}`;
	}
	return 'Expected optimistic concurrency conflict but write succeeded.';
}
