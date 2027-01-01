/**
 * Pluggable async key-value storage adapters for the standalone web host:
 * - `createMemoryStorage()` for tests, SSR, and ephemeral embeds
 * - `createLocalStorage()` for lightweight synchronous-backed browser persistence
 * - `createIndexedDbStorage()` for async, cross-tab safe browser persistence
 */

export interface WebHostStorage {
	get<T = unknown>(key: string): Promise<T | undefined>;
	set<T = unknown>(key: string, value: T): Promise<void>;
	delete(key: string): Promise<void>;
	keys(prefix?: string): Promise<string[]>;
	clear(): Promise<void>;
}

function cloneStored<T>(value: T): T {
	if (value === undefined) {
		return value;
	}
	return JSON.parse(JSON.stringify(value)) as T;
}

/** Pure in-memory async storage with JSON isolation so stored values cannot be mutated by reference. */
export function createMemoryStorage(): WebHostStorage {
	const map = new Map<string, string>();
	return {
		async get<T = unknown>(key: string): Promise<T | undefined> {
			const raw = map.get(key);
			if (raw === undefined) {
				return undefined;
			}
			return JSON.parse(raw) as T;
		},
		async set<T = unknown>(key: string, value: T): Promise<void> {
			map.set(key, JSON.stringify(cloneStored(value)));
		},
		async delete(key: string): Promise<void> {
			map.delete(key);
		},
		async keys(prefix = ''): Promise<string[]> {
			return [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
		},
		async clear(): Promise<void> {
			map.clear();
		},
	};
}

/**
 * Browser `localStorage`-backed async adapter with key prefixing.
 * Falls back gracefully to an in-memory map if `localStorage` is absent or unavailable.
 */
export function createLocalStorage(prefix = 'graft:web:', storage?: Storage): WebHostStorage {
	const resolveBacking = (): Storage | undefined => {
		if (storage) {
			return storage;
		}
		try {
			if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
				return globalThis.localStorage;
			}
		} catch {
			// Storage access denied (e.g. sandboxed iframe or privacy mode).
		}
		return undefined;
	};

	const fallback = createMemoryStorage();

	return {
		async get<T = unknown>(key: string): Promise<T | undefined> {
			const backing = resolveBacking();
			if (!backing) {
				return fallback.get<T>(key);
			}
			try {
				const raw = backing.getItem(`${prefix}${key}`);
				if (raw === null) {
					return undefined;
				}
				return JSON.parse(raw) as T;
			} catch {
				return undefined;
			}
		},
		async set<T = unknown>(key: string, value: T): Promise<void> {
			const backing = resolveBacking();
			if (!backing) {
				return fallback.set(key, value);
			}
			try {
				backing.setItem(`${prefix}${key}`, JSON.stringify(cloneStored(value)));
			} catch (error) {
				throw new Error(`Failed to persist "${key}" to localStorage: ${error instanceof Error ? error.message : String(error)}`);
			}
		},
		async delete(key: string): Promise<void> {
			const backing = resolveBacking();
			if (!backing) {
				return fallback.delete(key);
			}
			try {
				backing.removeItem(`${prefix}${key}`);
			} catch {
				// Ignore storage cleanup errors.
			}
		},
		async keys(keyPrefix = ''): Promise<string[]> {
			const backing = resolveBacking();
			if (!backing) {
				return fallback.keys(keyPrefix);
			}
			const fullPrefix = `${prefix}${keyPrefix}`;
			const found: string[] = [];
			try {
				for (let i = 0; i < backing.length; i += 1) {
					const k = backing.key(i);
					if (k !== null && k.startsWith(fullPrefix)) {
						found.push(k.slice(prefix.length));
					}
				}
			} catch {
				return [];
			}
			return found.sort();
		},
		async clear(): Promise<void> {
			const backing = resolveBacking();
			if (!backing) {
				return fallback.clear();
			}
			const owned = await this.keys('');
			for (const k of owned) {
				try {
					backing.removeItem(`${prefix}${k}`);
				} catch {
					// Ignore individual cleanup errors.
				}
			}
		},
	};
}

/**
 * IndexedDB-backed async key-value store supporting an injectable `IDBFactory`
 * for deterministic unit testing and graceful fallback when IndexedDB is unavailable.
 */
export function createIndexedDbStorage(
	dbName = 'graft-web-host',
	storeName = 'kv',
	idbFactory?: IDBFactory,
): WebHostStorage {
	const resolveFactory = (): IDBFactory | undefined => {
		if (idbFactory) {
			return idbFactory;
		}
		try {
			if (typeof globalThis !== 'undefined' && 'indexedDB' in globalThis && globalThis.indexedDB) {
				return globalThis.indexedDB;
			}
		} catch {
			// IndexedDB unavailable in restricted environments.
		}
		return undefined;
	};

	const fallback = createMemoryStorage();
	let dbPromise: Promise<IDBDatabase> | undefined;

	const openDb = (): Promise<IDBDatabase> => {
		const factory = resolveFactory();
		if (!factory) {
			return Promise.reject(new Error('IndexedDB is not available in this environment.'));
		}
		if (!dbPromise) {
			let request: IDBOpenDBRequest;
			try {
				request = factory.open(dbName, 1);
			} catch (error) {
				return Promise.reject(error);
			}
			dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
				request.onupgradeneeded = () => {
					const db = request.result;
					if (!db.objectStoreNames.contains(storeName)) {
						db.createObjectStore(storeName);
					}
				};
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => {
					dbPromise = undefined;
					reject(request.error ?? new Error('Failed to open IndexedDB database.'));
				};
			});
		}
		return dbPromise;
	};

	const withStore = async <T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
		const db = await openDb();
		return new Promise<T>((resolve, reject) => {
			let settled = false;
			let result: T | undefined;
			const fail = (error: unknown) => {
				if (!settled) {
					settled = true;
					reject(error);
				}
			};
			const tx = db.transaction(storeName, mode);
			const store = tx.objectStore(storeName);
			const request = run(store);
			request.onsuccess = () => {
				result = request.result;
			};
			request.onerror = () => fail(request.error ?? new Error('IndexedDB request failed.'));
			tx.onerror = () => fail(tx.error ?? new Error('IndexedDB transaction failed.'));
			tx.onabort = () => fail(tx.error ?? new Error('IndexedDB transaction aborted.'));
			tx.oncomplete = () => {
				if (!settled) {
					settled = true;
					resolve(result as T);
				}
			};
		});
	};

	return {
		async get<T = unknown>(key: string): Promise<T | undefined> {
			if (!resolveFactory()) {
				return fallback.get<T>(key);
			}
			const raw = await withStore<unknown>('readonly', (store) => store.get(key));
			if (raw === undefined) {
				return undefined;
			}
			return typeof raw === 'string' ? (JSON.parse(raw) as T) : cloneStored(raw as T);
		},
		async set<T = unknown>(key: string, value: T): Promise<void> {
			if (!resolveFactory()) {
				return fallback.set(key, value);
			}
			const serialized = JSON.stringify(cloneStored(value));
			await withStore('readwrite', (store) => store.put(serialized, key));
		},
		async delete(key: string): Promise<void> {
			if (!resolveFactory()) {
				return fallback.delete(key);
			}
			await withStore('readwrite', (store) => store.delete(key));
		},
		async keys(prefix = ''): Promise<string[]> {
			if (!resolveFactory()) {
				return fallback.keys(prefix);
			}
			const all = await withStore<IDBValidKey[]>('readonly', (store) => store.getAllKeys());
			return all
				.filter((k): k is string => typeof k === 'string' && k.startsWith(prefix))
				.sort();
		},
		async clear(): Promise<void> {
			if (!resolveFactory()) {
				return fallback.clear();
			}
			await withStore('readwrite', (store) => store.clear());
		},
	};
}
