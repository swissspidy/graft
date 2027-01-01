import {
	createBroadcastTransport,
	createDemoBoardSurface,
	createLocalStorage,
	createWebHost,
	createWebReflect,
	registerWebMcpTools,
	type WebBroadcastTransport,
	type WebHost,
	type WebReflectApi,
} from '../../adapter/src/index.ts';
import { createDemoCustomizations } from '../../adapter/src/demo-fixtures.ts';

export {
	AI_TRIAGE_BRIEF_SPEC,
	createDemoCustomizations,
	LIVE_TASK_QUEUE_SPEC,
	runDemoConcurrencyCheck,
	type DemoCustomizationArtifact,
} from '../../adapter/src/demo-fixtures.ts';

export interface DemoTask {
	id: string;
	title: string;
	status: 'open' | 'in_progress' | 'done';
	priority: 'low' | 'medium' | 'high';
	assignee?: string;
}

export const DEMO_TASKS_STORAGE_KEY = 'graft-demo-tasks-v1';
export const DEMO_CHANNEL_NAME = 'graft-demo-board-v1';

export const DEFAULT_DEMO_TASKS: DemoTask[] = [
	{
		id: 'task-1',
		title: 'Audit capability gateway',
		status: 'open',
		priority: 'high',
		assignee: 'alice',
	},
	{
		id: 'task-2',
		title: 'Verify BroadcastChannel sync',
		status: 'in_progress',
		priority: 'medium',
		assignee: 'bob',
	},
];

export interface DemoRuntime {
	surface: WebHost['surface'];
	host: WebHost;
	reflect: WebReflectApi;
	transport: WebBroadcastTransport;
	getTasks(): DemoTask[];
	addTask(title: string): Promise<DemoTask>;
	modifyTaskExternally(taskId: string, status: DemoTask['status']): Promise<DemoTask | undefined>;
	onTasksChange(listener: () => void): () => void;
	dispose(): void;
}

function readStoredTasks(fallback: DemoTask[] = DEFAULT_DEMO_TASKS): DemoTask[] {
	try {
		if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
			const raw = globalThis.localStorage.getItem(DEMO_TASKS_STORAGE_KEY);
			if (raw) {
				const parsed = JSON.parse(raw) as unknown;
				if (Array.isArray(parsed)) {
					return parsed as DemoTask[];
				}
			}
			globalThis.localStorage.setItem(DEMO_TASKS_STORAGE_KEY, JSON.stringify(fallback));
		}
	} catch {
		// Fall back to current in-memory tasks when localStorage is unavailable.
	}
	return fallback.map((t) => ({ ...t }));
}

function writeStoredTasks(tasks: DemoTask[]): void {
	try {
		if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
			globalThis.localStorage.setItem(DEMO_TASKS_STORAGE_KEY, JSON.stringify(tasks));
		}
	} catch {
		// Ignore localStorage quota/privacy errors in restricted contexts.
	}
}

/**
 * Initializes the shared browser demo runtime:
 * - Creates the canonical Team Board `Surface`
 * - Connects shared `localStorage` + `BroadcastChannel` cross-tab reactivity
 * - Verifies and installs `live-task-queue` and `ai-triage-brief` in `ContractSandbox`
 * - Leaves AI allowance OFF by default (zero-spend!)
 */
export async function createDemoRuntime(): Promise<DemoRuntime> {
	const surface = await createDemoBoardSurface();
	const transport = createBroadcastTransport(DEMO_CHANNEL_NAME);
	const storage = createLocalStorage('graft:demo:');
	let tasks: DemoTask[] = readStoredTasks();
	const taskListeners = new Set<() => void>();

	const notifyTaskListeners = () => {
		for (const listener of [...taskListeners]) {
			try {
				listener();
			} catch {
				// Isolate UI listeners.
			}
		}
	};

	let hostRef: WebHost | undefined;
	let lastPublishAt = 0;
	let trailingPublishTimer: ReturnType<typeof setTimeout> | undefined;
	let writeChain: Promise<unknown> = Promise.resolve();

	const runSerializedWrite = <T>(fn: () => T): Promise<T> => {
		const execute = async (): Promise<T> => {
			const locks =
				typeof navigator !== 'undefined' &&
				navigator.locks &&
				typeof navigator.locks.request === 'function'
					? navigator.locks
					: undefined;
			if (locks) {
				return locks.request('graft-demo-tasks-v1', async () => fn());
			}
			return fn();
		};
		const next = writeChain.then(execute, execute);
		writeChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	};

	const seenTaskListInputs = new Map<string, { boardId?: string; status?: DemoTask['status'] }>();
	const recordTaskListInput = (raw: unknown): void => {
		const filter = (raw && typeof raw === 'object' ? raw : {}) as {
			boardId?: unknown;
			status?: unknown;
		};
		const normalized: { boardId?: string; status?: DemoTask['status'] } = {};
		if (typeof filter.boardId === 'string') {
			normalized.boardId = filter.boardId;
		}
		if (filter.status === 'open' || filter.status === 'in_progress' || filter.status === 'done') {
			normalized.status = filter.status;
		}
		const key = JSON.stringify(normalized);
		seenTaskListInputs.set(key, normalized);
	};
	recordTaskListInput({});
	recordTaskListInput({ boardId: 'main' });
	for (const status of ['open', 'in_progress', 'done'] as const) {
		recordTaskListInput({ status });
		recordTaskListInput({ boardId: 'main', status });
	}

	const emitTasksUpdateNow = () => {
		if (!hostRef) {
			return;
		}
		lastPublishAt = Date.now();
		const all = tasks.map((t) => ({ ...t }));
		// Publish input-scoped snapshots for every seen/default (boardId, status) subscription input.
		for (const input of seenTaskListInputs.values()) {
			const filtered = input.status ? all.filter((t) => t.status === input.status) : all;
			hostRef.publish('tasks.list', { type: 'snapshot', data: { tasks: filtered } }, { ...input });
		}
	};

	const scheduleTasksUpdate = (delayForCrossTab = false) => {
		const elapsed = Date.now() - lastPublishAt;
		if (!delayForCrossTab && elapsed >= 60) {
			emitTasksUpdateNow();
			return;
		}
		if (!trailingPublishTimer) {
			const waitMs = delayForCrossTab ? 60 : Math.max(0, 60 - elapsed);
			trailingPublishTimer = setTimeout(() => {
				trailingPublishTimer = undefined;
				tasks = readStoredTasks(tasks);
				emitTasksUpdateNow();
			}, waitMs);
		}
	};

	const syncFromStorage = () => {
		tasks = readStoredTasks(tasks);
		notifyTaskListeners();
		// Ensure a receiving tab converges even if two tabs wrote within tasks.list's 50ms minIntervalMs window.
		scheduleTasksUpdate(true);
	};

	const onStorageEvent = (event: StorageEvent) => {
		if (event.key === DEMO_TASKS_STORAGE_KEY) {
			syncFromStorage();
		}
	};
	if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
		window.addEventListener('storage', onStorageEvent);
	}

	const unsubHostEvent = transport.onHostEvent((event) => {
		if (event.type === 'state-changed' && event.source === 'tasks') {
			syncFromStorage();
		}
	});

	const broadcastTasks = (updated: DemoTask[]) => {
		tasks = updated;
		writeStoredTasks(tasks);
		notifyTaskListeners();
		scheduleTasksUpdate(false);
		transport.broadcastHostEvent({
			type: 'state-changed',
			source: 'tasks',
			at: new Date().toISOString(),
		});
	};

	const commitTaskCreate = (created: DemoTask): DemoTask => {
		const latest = readStoredTasks(tasks);
		const next = latest.some((t) => t.id === created.id) ? latest : [...latest, created];
		broadcastTasks(next);
		return { ...created };
	};

	const commitTaskStatus = (
		id: string,
		status: DemoTask['status'],
	): { id: string; status: DemoTask['status']; previous_status: DemoTask['status']; task: DemoTask } | undefined => {
		const latest = readStoredTasks(tasks);
		const idx = latest.findIndex((t) => t.id === id);
		if (idx === -1) {
			return undefined;
		}
		const previousStatus = latest[idx]!.status;
		const updatedTask: DemoTask = { ...latest[idx]!, status };
		const nextTasks = latest.map((t, i) => (i === idx ? updatedTask : t));
		broadcastTasks(nextTasks);
		return { id, status, previous_status: previousStatus, task: updatedTask };
	};

	const host = createWebHost({
		surface,
		storage,
		transport,
		viewer: { id: 'demo-user', roles: ['member'] },
		aiAllowance: { enabled: false, maxCalls: 0 },
		handlers: {
			'tasks.list': (input) => {
				recordTaskListInput(input);
				tasks = readStoredTasks(tasks);
				const filter = (input ?? {}) as { status?: string };
				const filtered = filter.status ? tasks.filter((t) => t.status === filter.status) : tasks;
				return { tasks: filtered.map((t) => ({ ...t })) };
			},
			'tasks.get': (input) => {
				tasks = readStoredTasks(tasks);
				const { id } = input as { id: string };
				const found = tasks.find((t) => t.id === id);
				if (!found) {
					throw new Error(`Task "${id}" not found.`);
				}
				return { ...found };
			},
			'tasks.create': async (input) => {
				const data = input as { title: string; priority?: DemoTask['priority']; assignee?: string };
				const created: DemoTask = {
					id: `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
					title: data.title,
					status: 'open',
					priority: data.priority ?? 'medium',
					...(data.assignee ? { assignee: data.assignee } : {}),
				};
				return runSerializedWrite(() => commitTaskCreate(created));
			},
			'tasks.update_status': async (input) => {
				const { id, status } = input as { id: string; status: DemoTask['status'] };
				const result = await runSerializedWrite(() => commitTaskStatus(id, status));
				if (!result) {
					throw new Error(`Task "${id}" not found.`);
				}
				return {
					id: result.id,
					status: result.status,
					previous_status: result.previous_status,
				};
			},
			'ai.summarize_tasks': () => {
				tasks = readStoredTasks(tasks);
				const openTasks = tasks.filter((t) => t.status !== 'done');
				const titles = openTasks.map((t) => t.title).join(', ');
				return {
					summary:
						openTasks.length === 0
							? 'All board tasks are complete.'
							: `${openTasks.length} active task(s): ${titles}.`,
					count: openTasks.length,
					generatedAt: new Date().toISOString(),
				};
			},
		},
	});
	hostRef = host;

	const { liveTaskQueue, aiTriageBrief } = await createDemoCustomizations(surface);
	await host.install({
		id: liveTaskQueue.id,
		title: liveTaskQueue.title,
		source: liveTaskQueue.source,
		manifest: liveTaskQueue.bundle.spec.manifest,
		specHash: liveTaskQueue.bundle.spec.hash,
		build: liveTaskQueue.build,
		verification: liveTaskQueue.verification,
		grant: ['tasks:read', 'tasks:write'],
		status: 'active',
	});
	await host.install({
		id: aiTriageBrief.id,
		title: aiTriageBrief.title,
		source: aiTriageBrief.source,
		manifest: aiTriageBrief.bundle.spec.manifest,
		specHash: aiTriageBrief.bundle.spec.hash,
		build: aiTriageBrief.build,
		verification: aiTriageBrief.verification,
		grant: ['tasks:read', 'ai.triage:read'],
		status: 'active',
	});

	const reflect = createWebReflect(host);
	const unregisterWebMcp = registerWebMcpTools(host);
	if (typeof globalThis !== 'undefined') {
		(globalThis as Record<string, unknown>).__graftReflect = reflect;
	}

	return {
		surface,
		host,
		reflect,
		transport,
		getTasks: () => tasks.map((t) => ({ ...t })),
		addTask(title: string): Promise<DemoTask> {
			const created: DemoTask = {
				id: `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
				title,
				status: 'open',
				priority: 'medium',
			};
			return runSerializedWrite(() => commitTaskCreate(created));
		},
		modifyTaskExternally(taskId: string, status: DemoTask['status']): Promise<DemoTask | undefined> {
			return runSerializedWrite(() => commitTaskStatus(idOf(taskId), status)?.task);
		},
		onTasksChange(listener: () => void) {
			taskListeners.add(listener);
			return () => {
				taskListeners.delete(listener);
			};
		},
		dispose() {
			if (trailingPublishTimer) {
				clearTimeout(trailingPublishTimer);
				trailingPublishTimer = undefined;
			}
			unregisterWebMcp();
			if (
				typeof globalThis !== 'undefined' &&
				(globalThis as Record<string, unknown>).__graftReflect === reflect
			) {
				delete (globalThis as Record<string, unknown>).__graftReflect;
			}
			unsubHostEvent();
			if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
				window.removeEventListener('storage', onStorageEvent);
			}
			host.dispose();
			transport.close();
		},
	};
}

function idOf(id: string): string {
	return id;
}
