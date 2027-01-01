import {
	createBroadcastTransport,
	createDemoBoardSurface,
	createLocalStorage,
	createWebHost,
	type WebBroadcastTransport,
	type WebHost,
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
	transport: WebBroadcastTransport;
	getTasks(): DemoTask[];
	addTask(title: string): DemoTask;
	modifyTaskExternally(taskId: string, status: DemoTask['status']): DemoTask | undefined;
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

	const syncFromStorage = () => {
		tasks = readStoredTasks(tasks);
		notifyTaskListeners();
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

	let hostRef: WebHost | undefined;
	let lastPublishAt = 0;
	let trailingPublishTimer: ReturnType<typeof setTimeout> | undefined;

	const publishTasksInvalidate = () => {
		const elapsed = Date.now() - lastPublishAt;
		if (elapsed >= 60) {
			lastPublishAt = Date.now();
			hostRef?.publish('tasks.list', { type: 'invalidate' });
			return;
		}
		if (!trailingPublishTimer) {
			trailingPublishTimer = setTimeout(() => {
				trailingPublishTimer = undefined;
				lastPublishAt = Date.now();
				hostRef?.publish('tasks.list', { type: 'invalidate' });
			}, 60 - elapsed);
		}
	};

	const broadcastTasks = (updated: DemoTask[]) => {
		tasks = updated;
		writeStoredTasks(tasks);
		notifyTaskListeners();
		publishTasksInvalidate();
		transport.broadcastHostEvent({
			type: 'state-changed',
			source: 'tasks',
			at: new Date().toISOString(),
		});
	};

	const host = createWebHost({
		surface,
		storage,
		transport,
		viewer: { id: 'demo-user', roles: ['member'] },
		aiAllowance: { enabled: false, maxCalls: 0 },
		handlers: {
			'tasks.list': (input) => {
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
			'tasks.create': (input) => {
				tasks = readStoredTasks(tasks);
				const data = input as { title: string; priority?: DemoTask['priority']; assignee?: string };
				const created: DemoTask = {
					id: `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
					title: data.title,
					status: 'open',
					priority: data.priority ?? 'medium',
					...(data.assignee ? { assignee: data.assignee } : {}),
				};
				broadcastTasks([...tasks, created]);
				return { ...created };
			},
			'tasks.update_status': (input) => {
				tasks = readStoredTasks(tasks);
				const { id, status } = input as { id: string; status: DemoTask['status'] };
				const idx = tasks.findIndex((t) => t.id === id);
				if (idx === -1) {
					throw new Error(`Task "${id}" not found.`);
				}
				const previousStatus = tasks[idx]!.status;
				const nextTasks = tasks.map((t, i) => (i === idx ? { ...t, status } : t));
				broadcastTasks(nextTasks);
				return {
					id,
					status,
					previous_status: previousStatus,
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

	return {
		surface,
		host,
		transport,
		getTasks: () => tasks.map((t) => ({ ...t })),
		addTask(title: string): DemoTask {
			tasks = readStoredTasks(tasks);
			const created: DemoTask = {
				id: `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
				title,
				status: 'open',
				priority: 'medium',
			};
			broadcastTasks([...tasks, created]);
			return created;
		},
		modifyTaskExternally(taskId: string, status: DemoTask['status']): DemoTask | undefined {
			tasks = readStoredTasks(tasks);
			const idx = tasks.findIndex((t) => t.id === idOf(taskId));
			if (idx === -1) {
				return undefined;
			}
			const updatedTask: DemoTask = { ...tasks[idx]!, status };
			const nextTasks = tasks.map((t, i) => (i === idx ? updatedTask : t));
			broadcastTasks(nextTasks);
			return updatedTask;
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
