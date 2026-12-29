/**
 * Static, audited MAIN-world shim exposing `navigator.graft` on approved
 * `page-bridge` origins (ADR 0026).
 *
 * Security invariants:
 * - Zero `eval`, zero `new Function`, zero dynamic code or DOM markup parsing.
 * - Top-level documents only (`window === window.top`).
 * - Captures primordials at `document_start` before page scripts run.
 * - Uses a `ready`/`ping`/`pong` handshake before creating/transferring any
 *   `MessageChannel` port so `navigator.graft.connect(ns)` works immediately on
 *   fresh load (before `list()`) without neutering `port2`.
 * - Rejects prototype keys (`__proto__`, `constructor`, `prototype`) at any
 *   depth before sending over `MessagePort`.
 * - Holds zero extension APIs, credentials, grants, or capabilities.
 */
(() => {
	if (typeof window === 'undefined' || typeof navigator === 'undefined') {
		return;
	}
	if (window !== window.top) {
		return;
	}

	const nativeHasOwn = Object.prototype.hasOwnProperty;
	if (nativeHasOwn.call(navigator, 'graft')) {
		return;
	}

	// Capture primordials before page scripts can tamper with prototypes.
	const NativeMessageChannel = MessageChannel;
	const NativeDOMException = DOMException;
	const NativePromise = Promise;
	const NativeMap = Map;
	const NativeSet = Set;
	const nativeArrayIsArray = Array.isArray;
	const nativeArrayBufferIsView = ArrayBuffer.isView;
	const nativeObjectCreate = Object.create;
	const nativeObjectGetPrototypeOf = Object.getPrototypeOf;
	const nativeObjectPrototype = Object.prototype;
	const nativeFreeze = Object.freeze;
	const nativeDefineProperty = Object.defineProperty;
	const nativeGetOwnPropertyNames = Object.getOwnPropertyNames;
	const nativePostMessage = window.postMessage.bind(window);
	const nativeAddEventListener = window.addEventListener.bind(window);
	const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
	const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
	const nativePortPostMessage = MessagePort.prototype.postMessage;
	const nativePortStart = MessagePort.prototype.start;
	const nativePortClose = MessagePort.prototype.close;
	const nativeMapGet = Map.prototype.get;
	const nativeMapSet = Map.prototype.set;
	const nativeMapDelete = Map.prototype.delete;
	const nativeMapForEach = Map.prototype.forEach;
	const nativeMapClear = Map.prototype.clear;
	const nativeSetHas = Set.prototype.has;
	const nativeSetAdd = Set.prototype.add;
	const nativeRegExpTest = RegExp.prototype.test;
	const nativeArrayPush = Array.prototype.push;
	const nativeArrayPop = Array.prototype.pop;
	const nativeStringIncludes = String.prototype.includes;
	const nativePromiseThen = Promise.prototype.then;
	const nativePromiseResolve = Promise.resolve.bind(Promise);
	const nativePromiseReject = Promise.reject.bind(Promise);

	function promiseThen<T, R>(promise: Promise<T>, onFulfilled: (value: T) => R | PromiseLike<R>): Promise<R> {
		return nativePromiseThen.call(promise, onFulfilled) as Promise<R>;
	}

	const NAMESPACE_RE = /^[a-z][a-zA-Z0-9]{1,31}$/;
	const METHOD_RE = /^[a-z][a-zA-Z0-9_]{0,63}$/;
	const ENV_METHOD_RE = /^[a-z][a-zA-Z0-9_.-]{0,63}$/;
	const FORBIDDEN_PROTO_KEYS = new NativeSet(['__proto__', 'constructor', 'prototype']);
	const FORBIDDEN_IDENTIFIERS = new NativeSet([
		'__proto__',
		'constructor',
		'prototype',
		'toString',
		'valueOf',
		'hasOwnProperty',
		'isPrototypeOf',
		'propertyIsEnumerable',
		'toLocaleString',
	]);

	const READY_TIMEOUT_MS = 4_000;
	const READY_PING_INTERVAL_MS = 50;
	const HANDSHAKE_TIMEOUT_MS = 10_000;
	const ENV_ENDPOINT_HANDSHAKE_TIMEOUT_MS = 35_000;
	const CALL_TIMEOUT_MS = 35_000;
	const ENV_CALL_TIMEOUT_MS = 65_000;

	function currentOrigin(): string {
		try {
			return window.location.origin;
		} catch {
			return '';
		}
	}

	const MAX_PROTO_WALK_NODES = 10_000;

	function isPlainObject(value: object): boolean {
		const proto = nativeObjectGetPrototypeOf(value);
		return (proto === nativeObjectPrototype || proto === null) && !nativeArrayBufferIsView(value);
	}

	function toBridgeError(domName: string, code: string, message: string): DOMException {
		const base = typeof message === 'string' && message.length > 0 ? message : 'Bridge request failed.';
		const safeCode = typeof code === 'string' && code.length > 0 ? code : 'graft_bridge_error';
		const text = nativeStringIncludes.call(base, safeCode) ? base : `${base} (${safeCode})`;
		const err = new NativeDOMException(text, domName || 'OperationError');
		const desc = nativeObjectCreate(null) as PropertyDescriptor;
		desc.value = safeCode;
		desc.enumerable = true;
		desc.configurable = false;
		desc.writable = false;
		nativeDefineProperty(err, 'code', desc);
		return err;
	}

	function hasForbiddenProtoKey(value: unknown, maxDepth = 32, maxNodes = MAX_PROTO_WALK_NODES): boolean {
		const visited = new NativeSet<object>();
		const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
		let visitedNodes = 0;
		while (stack.length > 0) {
			const current = nativeArrayPop.call(stack) as { node: unknown; depth: number };
			const { node, depth } = current;
			if (node === null || node === undefined || typeof node !== 'object') {
				continue;
			}
			if (depth > maxDepth) {
				return true;
			}
			if (nativeSetHas.call(visited, node)) {
				continue;
			}
			if (!nativeArrayIsArray(node) && !isPlainObject(node)) {
				return true;
			}
			visitedNodes++;
			if (visitedNodes > maxNodes) {
				return true;
			}
			nativeSetAdd.call(visited, node);
			const names = nativeGetOwnPropertyNames(node);
			visitedNodes += names.length;
			if (visitedNodes > maxNodes) {
				return true;
			}
			for (let i = 0; i < names.length; i++) {
				const name = names[i]!;
				if (nativeSetHas.call(FORBIDDEN_PROTO_KEYS, name)) {
					return true;
				}
			}
			for (let i = 0; i < names.length; i++) {
				const child = (node as Record<string, unknown>)[names[i]!];
				if (child !== null && child !== undefined && typeof child === 'object') {
					nativeArrayPush.call(stack, { node: child, depth: depth + 1 });
				}
			}
		}
		return false;
	}

	let bridgeReady = false;
	const readyWaiters: Array<(ok: boolean) => void> = [];

	function flushReady(): void {
		if (bridgeReady) {
			return;
		}
		bridgeReady = true;
		for (let i = 0; i < readyWaiters.length; i++) {
			const resolve = readyWaiters[i];
			if (resolve) {
				resolve(true);
			}
		}
		readyWaiters.length = 0;
	}

	nativeAddEventListener('message', (event: MessageEvent) => {
		if (event.source !== window) {
			return;
		}
		const origin = currentOrigin();
		if (!origin || origin === 'null' || event.origin !== origin) {
			return;
		}
		const data = event.data as { __graftBridge?: unknown } | null;
		if (!data || typeof data !== 'object') {
			return;
		}
		if (data.__graftBridge === 'ready' || data.__graftBridge === 'pong') {
			flushReady();
		}
	});

	// Announce presence immediately in case the isolated content script already posted `ready`.
	const initialOrigin = currentOrigin();
	if (initialOrigin && initialOrigin !== 'null') {
		try {
			nativePostMessage({ __graftBridge: 'ping' }, initialOrigin);
		} catch {
			// Ignore on non-standard origins.
		}
	}

	function ensureReady(): Promise<boolean> {
		if (bridgeReady) {
			return nativePromiseResolve(true);
		}
		const origin = currentOrigin();
		if (!origin || origin === 'null') {
			return nativePromiseResolve(false);
		}
		return new NativePromise<boolean>((resolve) => {
			let settled = false;
			let pingTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = (ok: boolean) => {
				if (settled) {
					return;
				}
				settled = true;
				if (pingTimer !== undefined) {
					nativeClearTimeout(pingTimer);
				}
				nativeClearTimeout(deadlineTimer);
				resolve(ok);
			};
			const deadlineTimer = nativeSetTimeout(() => finish(false), READY_TIMEOUT_MS);
			const sendPing = () => {
				if (settled || bridgeReady) {
					return;
				}
				try {
					nativePostMessage({ __graftBridge: 'ping' }, origin);
				} catch {
					finish(false);
					return;
				}
				pingTimer = nativeSetTimeout(sendPing, READY_PING_INTERVAL_MS);
			};
			nativeArrayPush.call(readyWaiters, finish);
			sendPing();
		});
	}

	function list(): Promise<unknown[]> {
		return promiseThen(ensureReady(), (ready) => {
			if (!ready) {
				return nativePromiseReject(
					toBridgeError('NotAllowedError', 'graft_not_allowed', 'No approved Graft bridge is available for this origin.'),
				);
			}
			const origin = currentOrigin();
			if (!origin || origin === 'null') {
				return nativePromiseReject(toBridgeError('NotAllowedError', 'graft_not_allowed', 'Page bridge requires a trustworthy origin.'));
			}
			return new NativePromise<unknown[]>((resolve, reject) => {
				const channel = new NativeMessageChannel();
				const port = channel.port1;
				let settled = false;
				const finish = (fn: () => void) => {
					if (settled) {
						return;
					}
					settled = true;
					nativeClearTimeout(timer);
					try {
						nativePortClose.call(port);
					} catch {
						// Ignore close errors.
					}
					fn();
				};
				const timer = nativeSetTimeout(() => {
					finish(() => reject(toBridgeError('TimeoutError', 'graft_timeout', 'Listing Graft bridges timed out.')));
				}, HANDSHAKE_TIMEOUT_MS);
				port.onmessage = (ev: MessageEvent) => {
					const msg = ev.data as { __graftBridge?: unknown; value?: unknown; name?: unknown; code?: unknown; message?: unknown } | null;
					if (!msg || typeof msg !== 'object') {
						return;
					}
					if (msg.__graftBridge === 'result') {
						const value = nativeArrayIsArray(msg.value) ? msg.value : [];
						finish(() => resolve(value));
					} else if (msg.__graftBridge === 'error') {
						finish(() =>
							reject(
								toBridgeError(
									typeof msg.name === 'string' ? msg.name : 'NotAllowedError',
									typeof msg.code === 'string' ? msg.code : 'graft_not_allowed',
									typeof msg.message === 'string' ? msg.message : 'Unable to list Graft bridges.',
								),
							),
						);
					}
				};
				nativePortStart.call(port);
				nativePostMessage({ __graftBridge: 'list' }, origin, [channel.port2]);
			});
		});
	}

	interface PendingCall {
		resolve: (value: unknown) => void;
		reject: (reason: unknown) => void;
		timer: ReturnType<typeof setTimeout>;
	}

	function connect(namespace: string): Promise<{
		readonly namespace: string;
		readonly methods: readonly string[];
		call(method: string, input?: unknown): Promise<unknown>;
		close(): void;
	}> {
		if (
			typeof namespace !== 'string' ||
			!nativeRegExpTest.call(NAMESPACE_RE, namespace) ||
			nativeSetHas.call(FORBIDDEN_IDENTIFIERS, namespace)
		) {
			return nativePromiseReject(toBridgeError('NotAllowedError', 'graft_not_allowed', 'Invalid or disallowed bridge namespace.'));
		}
		return promiseThen(ensureReady(), (ready) => {
			if (!ready) {
				return nativePromiseReject(
					toBridgeError('NotAllowedError', 'graft_not_allowed', 'No approved Graft bridge is available for this origin.'),
				);
			}
			const origin = currentOrigin();
			if (!origin || origin === 'null') {
				return nativePromiseReject(toBridgeError('NotAllowedError', 'graft_not_allowed', 'Page bridge requires a trustworthy origin.'));
			}
			return new NativePromise((resolve, reject) => {
				const channel = new NativeMessageChannel();
				const port = channel.port1;
				let connected = false;
				let revoked = false;
				let closed = false;
				let nextId = 1;
				const pending = new NativeMap<number, PendingCall>();

				const failAllPending = (err: DOMException) => {
					nativeMapForEach.call(pending, (entry: PendingCall) => {
						nativeClearTimeout(entry.timer);
						entry.reject(err);
					});
					nativeMapClear.call(pending);
				};

				const handshakeTimer = nativeSetTimeout(() => {
					if (connected) {
						return;
					}
					closed = true;
					try {
						nativePortClose.call(port);
					} catch {
						// Ignore close errors.
					}
					reject(toBridgeError('TimeoutError', 'graft_timeout', `Connecting to bridge "${namespace}" timed out.`));
				}, HANDSHAKE_TIMEOUT_MS);

				port.onmessage = (ev: MessageEvent) => {
					const msg = ev.data as {
						__graftBridge?: unknown;
						namespace?: unknown;
						methods?: unknown;
						id?: unknown;
						value?: unknown;
						name?: unknown;
						code?: unknown;
						message?: unknown;
					} | null;
					if (!msg || typeof msg !== 'object') {
						return;
					}

					if (!connected) {
						if (msg.__graftBridge === 'connected') {
							connected = true;
							nativeClearTimeout(handshakeTimer);
							const rawMethods: string[] = [];
							if (nativeArrayIsArray(msg.methods)) {
								for (let i = 0; i < msg.methods.length; i++) {
									const m = msg.methods[i];
									if (typeof m === 'string') {
										nativeArrayPush.call(rawMethods, m);
									}
								}
							}
							const methods = nativeFreeze(rawMethods);
							const resolvedNs = typeof msg.namespace === 'string' ? msg.namespace : namespace;

							const call = (method: string, input?: unknown): Promise<unknown> => {
								if (revoked || closed) {
									return nativePromiseReject(
										toBridgeError('NotAllowedError', 'graft_not_allowed', 'This bridge connection is closed or has been revoked.'),
									);
								}
								if (
									typeof method !== 'string' ||
									!nativeRegExpTest.call(METHOD_RE, method) ||
									nativeSetHas.call(FORBIDDEN_IDENTIFIERS, method)
								) {
									return nativePromiseReject(toBridgeError('DataError', 'graft_invalid_input', 'Invalid bridge method name.'));
								}
								if (hasForbiddenProtoKey(input)) {
									return nativePromiseReject(
										toBridgeError('DataError', 'graft_invalid_input', 'Input contains a forbidden prototype property.'),
									);
								}
								const callId = nextId++;
								return new NativePromise((res, rej) => {
									const timer = nativeSetTimeout(() => {
										nativeMapDelete.call(pending, callId);
										rej(toBridgeError('TimeoutError', 'graft_timeout', `Bridge method "${method}" timed out.`));
									}, CALL_TIMEOUT_MS);
									nativeMapSet.call(pending, callId, { resolve: res, reject: rej, timer });
									try {
										nativePortPostMessage.call(port, {
											__graftBridge: 'call',
											id: callId,
											method,
											input: input === undefined ? {} : input,
										});
									} catch {
										nativeClearTimeout(timer);
										nativeMapDelete.call(pending, callId);
										rej(toBridgeError('DataError', 'graft_invalid_input', 'Bridge input could not be serialized.'));
									}
								});
							};

							const close = (): void => {
								if (closed) {
									return;
								}
								closed = true;
								failAllPending(toBridgeError('NotAllowedError', 'graft_not_allowed', 'This bridge connection was closed.'));
								try {
									nativePortPostMessage.call(port, { __graftBridge: 'close' });
								} catch {
									// Ignore close post errors.
								}
								try {
									nativePortClose.call(port);
								} catch {
									// Ignore close errors.
								}
							};

							resolve(nativeFreeze({ namespace: resolvedNs, methods, call, close }));
							return;
						}
						if (msg.__graftBridge === 'error' || msg.__graftBridge === 'revoked') {
							nativeClearTimeout(handshakeTimer);
							closed = true;
							try {
								nativePortClose.call(port);
							} catch {
								// Ignore close errors.
							}
							reject(
								toBridgeError(
									typeof msg.name === 'string' ? msg.name : 'NotAllowedError',
									typeof msg.code === 'string' ? msg.code : 'graft_not_allowed',
									typeof msg.message === 'string' ? msg.message : `Bridge "${namespace}" is not approved for this origin.`,
								),
							);
						}
						return;
					}

					if (msg.__graftBridge === 'revoked') {
						revoked = true;
						closed = true;
						const err = toBridgeError(
							typeof msg.name === 'string' ? msg.name : 'NotAllowedError',
							typeof msg.code === 'string' ? msg.code : 'graft_not_allowed',
							typeof msg.message === 'string' ? msg.message : 'This bridge has been revoked.',
						);
						failAllPending(err);
						try {
							nativePortClose.call(port);
						} catch {
							// Ignore close errors.
						}
						return;
					}

					const id = typeof msg.id === 'number' ? msg.id : -1;
					const entry = nativeMapGet.call(pending, id) as PendingCall | undefined;
					if (!entry) {
						return;
					}
					nativeMapDelete.call(pending, id);
					nativeClearTimeout(entry.timer);
					if (msg.__graftBridge === 'result') {
						entry.resolve(msg.value);
					} else if (msg.__graftBridge === 'error') {
						entry.reject(
							toBridgeError(
								typeof msg.name === 'string' ? msg.name : 'OperationError',
								typeof msg.code === 'string' ? msg.code : 'graft_bridge_error',
								typeof msg.message === 'string' ? msg.message : 'Bridge call failed.',
							),
						);
					}
				};

				nativePortStart.call(port);
				nativePostMessage({ __graftBridge: 'connect', namespace }, origin, [channel.port2]);
			});
		});
	}

	const api = nativeFreeze({ list, connect });
	const graftDesc = nativeObjectCreate(null) as PropertyDescriptor;
	graftDesc.value = api;
	graftDesc.writable = false;
	graftDesc.enumerable = true;
	graftDesc.configurable = false;
	nativeDefineProperty(navigator, 'graft', graftDesc);

	// --- navigator.environments (ADR 0027) sharing static bridge-main.js ---
	interface EnvHandle {
		readonly id: string;
		readonly kind: string;
		readonly placement: string;
		readonly label: string;
		readonly fingerprint?: string;
		readonly boundary: unknown;
		readonly ceilings: unknown;
		readonly namespace: string;
		call(method: string, input?: unknown): Promise<unknown>;
		close(): void;
	}

	function envList(): Promise<unknown[]> {
		return promiseThen(ensureReady(), (ready) => {
			if (!ready) {
				return nativePromiseResolve([]);
			}
			const origin = currentOrigin();
			if (!origin || origin === 'null') {
				return nativePromiseResolve([]);
			}
			return new NativePromise<unknown[]>((resolve, reject) => {
				const channel = new NativeMessageChannel();
				const port = channel.port1;
				let settled = false;
				const finish = (fn: () => void) => {
					if (settled) {
						return;
					}
					settled = true;
					nativeClearTimeout(timer);
					try {
						nativePortClose.call(port);
					} catch {
						// Ignore close errors.
					}
					fn();
				};
				const timer = nativeSetTimeout(() => {
					finish(() => reject(toBridgeError('TimeoutError', 'graft_timeout', 'Listing environments timed out.')));
				}, HANDSHAKE_TIMEOUT_MS);
				port.onmessage = (ev: MessageEvent) => {
					const msg = ev.data as { __graftEnv?: unknown; value?: unknown; name?: unknown; code?: unknown; message?: unknown } | null;
					if (!msg || typeof msg !== 'object') {
						return;
					}
					if (msg.__graftEnv === 'result') {
						const value = nativeArrayIsArray(msg.value) ? msg.value : [];
						finish(() => resolve(value));
					} else if (msg.__graftEnv === 'error') {
						finish(() =>
							reject(
								toBridgeError(
									typeof msg.name === 'string' ? msg.name : 'NotAllowedError',
									typeof msg.code === 'string' ? msg.code : 'graft_not_allowed',
									typeof msg.message === 'string' ? msg.message : 'Unable to list environments.',
								),
							),
						);
					}
				};
				nativePortStart.call(port);
				nativePostMessage({ __graftEnv: 'list' }, origin, [channel.port2]);
			});
		});
	}

	function openEnvHandle(
		handshakePayload: Record<string, unknown>,
		labelForError: string,
		handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
	): Promise<EnvHandle> {
		return promiseThen(ensureReady(), (ready) => {
			if (!ready) {
				return nativePromiseReject(
					toBridgeError('NotAllowedError', 'graft_not_allowed', 'No approved Graft bridge is available for this origin.'),
				);
			}
			const origin = currentOrigin();
			if (!origin || origin === 'null') {
				return nativePromiseReject(toBridgeError('NotAllowedError', 'graft_not_allowed', 'Environments require a trustworthy origin.'));
			}
			return new NativePromise<EnvHandle>((resolve, reject) => {
				const channel = new NativeMessageChannel();
				const port = channel.port1;
				let connected = false;
				let revoked = false;
				let closed = false;
				let nextId = 1;
				const pending = new NativeMap<number, PendingCall>();

				const failAllPending = (err: DOMException) => {
					nativeMapForEach.call(pending, (entry: PendingCall) => {
						nativeClearTimeout(entry.timer);
						entry.reject(err);
					});
					nativeMapClear.call(pending);
				};

				const handshakeTimer = nativeSetTimeout(() => {
					if (connected) {
						return;
					}
					closed = true;
					try {
						nativePortClose.call(port);
					} catch {
						// Ignore close errors.
					}
					reject(toBridgeError('TimeoutError', 'graft_timeout', `Connecting to environment ${labelForError} timed out.`));
				}, handshakeTimeoutMs);

				port.onmessage = (ev: MessageEvent) => {
					const msg = ev.data as {
						__graftEnv?: unknown;
						handle?: Record<string, unknown>;
						id?: unknown;
						value?: unknown;
						name?: unknown;
						code?: unknown;
						message?: unknown;
					} | null;
					if (!msg || typeof msg !== 'object') {
						return;
					}

					if (!connected) {
						if (msg.__graftEnv === 'connected' && msg.handle && typeof msg.handle === 'object') {
							connected = true;
							nativeClearTimeout(handshakeTimer);
							const h = msg.handle;

							const call = (method: string, input?: unknown): Promise<unknown> => {
								if (revoked || closed) {
									return nativePromiseReject(
										toBridgeError('NotAllowedError', 'graft_not_allowed', 'Handle closed'),
									);
								}
								if (
									typeof method !== 'string' ||
									!nativeRegExpTest.call(ENV_METHOD_RE, method) ||
									nativeSetHas.call(FORBIDDEN_IDENTIFIERS, method)
								) {
									return nativePromiseReject(toBridgeError('DataError', 'graft_invalid_input', 'Invalid environment method name.'));
								}
								if (hasForbiddenProtoKey(input)) {
									return nativePromiseReject(
										toBridgeError('DataError', 'graft_invalid_input', 'Input contains a forbidden prototype property.'),
									);
								}
								const callId = nextId++;
								return new NativePromise((res, rej) => {
									const timer = nativeSetTimeout(() => {
										nativeMapDelete.call(pending, callId);
										rej(toBridgeError('TimeoutError', 'graft_timeout', `Environment method "${method}" timed out.`));
									}, ENV_CALL_TIMEOUT_MS);
									nativeMapSet.call(pending, callId, { resolve: res, reject: rej, timer });
									try {
										nativePortPostMessage.call(port, {
											__graftEnv: 'call',
											id: callId,
											method,
											input: input === undefined ? {} : input,
										});
									} catch {
										nativeClearTimeout(timer);
										nativeMapDelete.call(pending, callId);
										rej(toBridgeError('DataError', 'graft_invalid_input', 'Environment input could not be serialized.'));
									}
								});
							};

							const close = (): void => {
								if (closed) {
									return;
								}
								closed = true;
								failAllPending(toBridgeError('NotAllowedError', 'graft_not_allowed', 'Handle closed'));
								try {
									nativePortPostMessage.call(port, { __graftEnv: 'close' });
								} catch {
									// Ignore close post errors.
								}
								try {
									nativePortClose.call(port);
								} catch {
									// Ignore close errors.
								}
							};

							const handleObj: EnvHandle = {
								id: typeof h.id === 'string' ? h.id : '',
								kind: typeof h.kind === 'string' ? h.kind : '',
								placement: typeof h.placement === 'string' ? h.placement : typeof h.kind === 'string' ? h.kind : '',
								label: typeof h.label === 'string' ? h.label : '',
								...(typeof h.fingerprint === 'string' ? { fingerprint: h.fingerprint } : {}),
								boundary: h.boundary && typeof h.boundary === 'object' ? nativeFreeze({ ...(h.boundary as Record<string, unknown>) }) : h.boundary,
								ceilings: h.ceilings && typeof h.ceilings === 'object' ? nativeFreeze({ ...(h.ceilings as Record<string, unknown>) }) : h.ceilings,
								namespace: typeof h.namespace === 'string' ? h.namespace : '',
								call,
								close,
							};
							resolve(nativeFreeze(handleObj));
							return;
						}
						if (msg.__graftEnv === 'error' || msg.__graftEnv === 'revoked') {
							nativeClearTimeout(handshakeTimer);
							closed = true;
							try {
								nativePortClose.call(port);
							} catch {
								// Ignore close errors.
							}
							reject(
								toBridgeError(
									typeof msg.name === 'string' ? msg.name : 'NotAllowedError',
									typeof msg.code === 'string' ? msg.code : 'graft_not_allowed',
									typeof msg.message === 'string' ? msg.message : `Environment request ${labelForError} failed.`,
								),
							);
						}
						return;
					}

					if (msg.__graftEnv === 'revoked') {
						revoked = true;
						closed = true;
						const err = toBridgeError(
							typeof msg.name === 'string' ? msg.name : 'NotAllowedError',
							typeof msg.code === 'string' ? msg.code : 'graft_not_allowed',
							typeof msg.message === 'string' ? msg.message : 'This environment handle has been revoked.',
						);
						failAllPending(err);
						try {
							nativePortClose.call(port);
						} catch {
							// Ignore close errors.
						}
						return;
					}

					const id = typeof msg.id === 'number' ? msg.id : -1;
					const entry = nativeMapGet.call(pending, id) as PendingCall | undefined;
					if (!entry) {
						return;
					}
					nativeMapDelete.call(pending, id);
					nativeClearTimeout(entry.timer);
					if (msg.__graftEnv === 'result') {
						entry.resolve(msg.value);
					} else if (msg.__graftEnv === 'error') {
						entry.reject(
							toBridgeError(
								typeof msg.name === 'string' ? msg.name : 'OperationError',
								typeof msg.code === 'string' ? msg.code : 'graft_bridge_error',
								typeof msg.message === 'string' ? msg.message : 'Environment call failed.',
							),
						);
					}
				};

				nativePortStart.call(port);
				try {
					nativePostMessage(handshakePayload, origin, [channel.port2]);
				} catch {
					nativeClearTimeout(handshakeTimer);
					closed = true;
					try {
						nativePortClose.call(port);
					} catch {
						// Ignore close errors.
					}
					reject(toBridgeError('DataError', 'graft_invalid_input', 'Environment request options could not be serialized.'));
				}
			});
		});
	}

	function envGet(envId: string, namespace: string): Promise<EnvHandle> {
		if (typeof envId !== 'string' || envId.length === 0 || envId.length > 128 || nativeSetHas.call(FORBIDDEN_IDENTIFIERS, envId)) {
			return nativePromiseReject(toBridgeError('DataError', 'graft_invalid_input', 'Invalid environment id.'));
		}
		if (
			typeof namespace !== 'string' ||
			!nativeRegExpTest.call(NAMESPACE_RE, namespace) ||
			nativeSetHas.call(FORBIDDEN_IDENTIFIERS, namespace)
		) {
			return nativePromiseReject(toBridgeError('NotAllowedError', 'graft_not_allowed', 'Invalid or disallowed namespace.'));
		}
		return openEnvHandle({ __graftEnv: 'get', envId, namespace }, `"${envId}"`);
	}

	function envRequest(options?: unknown): Promise<EnvHandle> {
		if (options !== undefined) {
			if (options === null || typeof options !== 'object' || nativeArrayIsArray(options) || !isPlainObject(options)) {
				return nativePromiseReject(toBridgeError('DataError', 'graft_invalid_input', 'Environment request options must be a plain object.'));
			}
			if (hasForbiddenProtoKey(options)) {
				return nativePromiseReject(
					toBridgeError('DataError', 'graft_invalid_input', 'Environment request options contain a forbidden prototype property.'),
				);
			}
		}
		const hasEndpoint =
			options !== undefined &&
			options !== null &&
			typeof options === 'object' &&
			nativeHasOwn.call(options, 'endpoint') &&
			(options as { endpoint?: unknown }).endpoint !== undefined;
		return openEnvHandle(
			{ __graftEnv: 'request', options: options === undefined ? {} : options },
			'request',
			hasEndpoint ? ENV_ENDPOINT_HANDSHAKE_TIMEOUT_MS : HANDSHAKE_TIMEOUT_MS,
		);
	}

	if (!nativeHasOwn.call(navigator, 'environments')) {
		const envApi = nativeFreeze({ list: envList, get: envGet, request: envRequest });
		const envDesc = nativeObjectCreate(null) as PropertyDescriptor;
		envDesc.value = envApi;
		envDesc.writable = false;
		envDesc.enumerable = true;
		envDesc.configurable = false;
		nativeDefineProperty(navigator, 'environments', envDesc);
	}
})();
