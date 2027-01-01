import { describe, expect, it } from 'vitest';
import type { SubscriptionEvent } from '@swissspidy/graft-core';
import {
	createBroadcastTransport,
	createIndexedDbStorage,
	createLocalStorage,
	createMemoryStorage,
	type BroadcastChannelLike,
	type WebHostEvent,
} from '../src/index.ts';

function createMockWebStorage(): Storage {
	const map = new Map<string, string>();
	return {
		get length() {
			return map.size;
		},
		clear() {
			map.clear();
		},
		getItem(key: string) {
			return map.has(key) ? map.get(key)! : null;
		},
		key(index: number) {
			return [...map.keys()][index] ?? null;
		},
		removeItem(key: string) {
			map.delete(key);
		},
		setItem(key: string, value: string) {
			map.set(key, value);
		},
	};
}

function createMockIdbFactory(options?: { abortAfterSuccess?: boolean }): IDBFactory {
	const stores = new Map<string, Map<string, unknown>>();

	return {
		open(name: string) {
			const storeKey = `${name}:kv`;
			const req = {
				result: undefined as unknown as IDBDatabase,
				error: null,
				onupgradeneeded: null as ((ev: Event) => void) | null,
				onsuccess: null as ((ev: Event) => void) | null,
				onerror: null as ((ev: Event) => void) | null,
			};
			queueMicrotask(() => {
				const db = {
					objectStoreNames: {
						contains: (storeName: string) => stores.has(`${name}:${storeName}`),
					},
					createObjectStore: (storeName: string) => {
						const bucket = new Map<string, unknown>();
						stores.set(`${name}:${storeName}`, bucket);
						return {};
					},
					transaction: (storeName: string) => {
						const bucket = stores.get(`${name}:${storeName}`) ?? new Map<string, unknown>();
						stores.set(`${name}:${storeName}`, bucket);
						const tx = {
							oncomplete: null as ((ev: Event) => void) | null,
							onerror: null as ((ev: Event) => void) | null,
							onabort: null as ((ev: Event) => void) | null,
							error: null as DOMException | null,
							objectStore: () => ({
								get: (key: string) => makeTxRequest(() => bucket.get(key)),
								put: (value: unknown, key: string) =>
									makeTxRequest(() => {
										bucket.set(key, value);
										return key;
									}),
								delete: (key: string) =>
									makeTxRequest(() => {
										bucket.delete(key);
										return undefined;
									}),
								getAllKeys: () => makeTxRequest(() => [...bucket.keys()]),
								clear: () =>
									makeTxRequest(() => {
										bucket.clear();
										return undefined;
									}),
							}),
						};
						const makeTxRequest = <T>(executor: () => T): IDBRequest<T> => {
							const r = {
								result: undefined as unknown as T,
								error: null as DOMException | null,
								onsuccess: null as ((ev: Event) => void) | null,
								onerror: null as ((ev: Event) => void) | null,
							};
							queueMicrotask(() => {
								try {
									r.result = executor();
									r.onsuccess?.(new Event('success'));
									if (options?.abortAfterSuccess) {
										tx.error = new Error('Simulated transaction abort') as unknown as DOMException;
										tx.onabort?.(new Event('abort'));
									} else {
										tx.oncomplete?.(new Event('complete'));
									}
								} catch (err) {
									r.error = err as DOMException;
									r.onerror?.(new Event('error'));
									tx.error = err as DOMException;
									tx.onerror?.(new Event('error'));
								}
							});
							return r as unknown as IDBRequest<T>;
						};
						return tx;
					},
				} as unknown as IDBDatabase;
				req.result = db;
				if (!stores.has(storeKey)) {
					req.onupgradeneeded?.(new Event('upgradeneeded'));
				}
				req.onsuccess?.(new Event('success'));
			});
			return req as unknown as IDBOpenDBRequest;
		},
	} as unknown as IDBFactory;
}

describe('storage adapters & BroadcastChannel reactive transport', () => {
	it('persists and isolates JSON values across memory, localStorage, and IndexedDB adapters', async () => {
		const adapters = [
			createMemoryStorage(),
			createLocalStorage('test:', createMockWebStorage()),
			createIndexedDbStorage('test-db', 'kv', createMockIdbFactory()),
		];

		for (const store of adapters) {
			const original = { nested: { count: 1 } };
			await store.set('spec:a', original);
			await store.set('spec:b', { ok: true });
			original.nested.count = 999;

			expect(await store.get('spec:a')).toEqual({ nested: { count: 1 } });
			expect(await store.keys('spec:')).toEqual(['spec:a', 'spec:b']);

			await store.delete('spec:a');
			expect(await store.get('spec:a')).toBeUndefined();
			expect(await store.keys('spec:')).toEqual(['spec:b']);

			await store.clear();
			expect(await store.keys()).toEqual([]);
		}
	});

	it('delivers cross-tab subscription and host events without echo loops', () => {
		const bus = new Map<string, Set<MockChannel>>();

		class MockChannel implements BroadcastChannelLike {
			onmessage: ((event: MessageEvent) => void) | null = null;
			constructor(readonly name: string) {
				let peers = bus.get(name);
				if (!peers) {
					peers = new Set();
					bus.set(name, peers);
				}
				peers.add(this);
			}
			postMessage(message: unknown) {
				const cloned = JSON.parse(JSON.stringify(message));
				for (const peer of bus.get(this.name) ?? []) {
					if (peer !== this && peer.onmessage) {
						peer.onmessage({ data: cloned } as MessageEvent);
					}
				}
			}
			close() {
				bus.get(this.name)?.delete(this);
			}
		}

		const tab1 = createBroadcastTransport('board-sync', {
			BroadcastChannelImpl: MockChannel,
			instanceId: 'tab-1',
		});
		const tab2 = createBroadcastTransport('board-sync', {
			BroadcastChannelImpl: MockChannel,
			instanceId: 'tab-2',
		});

		const tab1Events: SubscriptionEvent[] = [];
		const tab2Events: SubscriptionEvent[] = [];
		const tab2HostEvents: WebHostEvent[] = [];

		tab1.open('tasks.list', { boardId: 'main' }, (e) => tab1Events.push(e));
		tab2.open('tasks.list', { boardId: 'main' }, (e) => tab2Events.push(e));
		tab2.onHostEvent((e) => tab2HostEvents.push(e));

		// Publishing from tab1 delivers ONCE locally to tab1 AND once over channel to tab2 (zero echo loop!)
		tab1.publish('tasks.list', { type: 'snapshot', data: { tasks: [{ id: '1', title: 'Synced', status: 'open' }] } });
		expect(tab1Events).toHaveLength(1);
		expect(tab2Events).toHaveLength(1);
		expect(tab2Events[0]).toEqual(tab1Events[0]);

		// Broadcast host event reaches tab2
		tab1.broadcastHostEvent({ type: 'state-changed', source: 'tasks', at: '2026-01-01T00:00:00.000Z' });
		expect(tab2HostEvents).toHaveLength(1);
		expect(tab2HostEvents[0]?.type).toBe('state-changed');

		tab1.close();
		tab2.close();
	});

	it('recovers cleanly in createIndexedDbStorage when factory.open() throws synchronously', async () => {
		const working = createMockIdbFactory();
		let failSync = true;
		let attempts = 0;
		const flakyFactory = {
			open(name: string, version?: number) {
				attempts += 1;
				if (failSync) {
					throw new Error('SecurityError: IndexedDB temporarily blocked');
				}
				return working.open(name, version);
			},
		} as unknown as IDBFactory;

		const store = createIndexedDbStorage('flaky-db', 'kv', flakyFactory);
		await expect(store.get('k')).rejects.toThrow(/SecurityError/);
		expect(attempts).toBe(1);

		// Once transient error clears, dbPromise must NOT be wedged and retry must succeed
		failSync = false;
		await store.set('k', { recovered: true });
		expect(attempts).toBe(2);
		expect(await store.get('k')).toEqual({ recovered: true });
	});
});
