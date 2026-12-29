import { resolveAnchor } from '../host/anchor.ts';
import { BRIDGE_NAMESPACE_RE, containsUndefinedOrCycle, hasForbiddenProtoKey, isSafeRecordKey } from '../host/bridge-keys.ts';
import type { BridgeConnectReply, BridgeNamespaceInfo, ContentMessage, EnvDescriptor, EnvHandleMetadata, EnvRequestOptions, MountInfo, RenderReply, Reply } from './messages.ts';
import { CustomizationView } from './view.ts';

/**
 * The content script: runs in the app's pages, in the extension's isolated world.
 * It handles two isolated responsibilities:
 * 1. DOM mounting for `host: browser` app customizations inside shadow roots.
 * 2. Top-level `MessagePort` relay between the static `bridge-main.js` MAIN-world
 *    shim and the service worker for approved `page-bridge` customizations,
 *    reading Blink's isolated-world `navigator.userActivation.isActive` (fail closed)
 *    and rejecting subframes and prototype-pollution keys before IPC.
 */

const ANCHOR_TIMEOUT = 5_000;

interface GraftContentGlobal {
	__graftContentActive?: boolean;
	__graftContentRefresh?: (resetViews?: boolean) => void;
}

const g = globalThis as unknown as GraftContentGlobal;

if (g.__graftContentActive) {
	g.__graftContentRefresh?.(false);
} else {
	g.__graftContentActive = true;

	const sendRaw = async <T>(message: ContentMessage): Promise<Reply<T>> => {
		try {
			const reply = (await browser.runtime.sendMessage(message)) as Reply<T> | undefined;
			if (!reply) {
				return { ok: false, error: 'The extension did not answer.', code: 'graft_not_allowed', errorName: 'NotAllowedError' };
			}
			return reply;
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
				code: 'graft_not_allowed',
				errorName: 'NotAllowedError',
			};
		}
	};

	const send = async <T>(message: ContentMessage): Promise<T> => {
		const reply = await sendRaw<T>(message);
		if (!reply.ok) {
			throw new Error(reply.error);
		}
		return reply.value;
	};

	// --- ISOLATED-world MessagePort page-bridge relay (top-level frame only, attached synchronously at document_start) ---
	const bridgePorts = new Map<string, Set<MessagePort>>();
	let revocationEpoch = 0;

	interface TrackedEnvPort {
		port: MessagePort;
		envId: string;
		namespace: string;
		sessionId: string;
	}
	interface EnvRevocationFilter {
		envId?: string;
		namespace?: string;
	}
	interface PendingEnvAcquisition {
		epoch: number;
		seq: number;
		released: boolean;
	}
	const envPorts = new Set<TrackedEnvPort>();
	const MAX_PENDING_ENV_REVOCATIONS = 1024;
	let envRevocationEpoch = 0;
	let envRevocationSeq = 0;
	let activeEnvAcquisitions = 0;
	let pendingEnvRevocations: Array<{ seq: number; envId?: string; namespace?: string }> = [];
	const ENV_METHOD_RE = /^[a-z][a-zA-Z0-9_.-]{0,63}$/;

	const postBridgeReady = (): void => {
		if (window !== window.top) {
			return;
		}
		const origin = window.location.origin;
		if (origin && origin !== 'null') {
			try {
				window.postMessage({ __graftBridge: 'ready' }, origin);
			} catch {
				// Ignore non-standard origins.
			}
		}
	};

	const revokeBridgePorts = (namespace?: string): void => {
		revocationEpoch++;
		const targets =
			typeof namespace === 'string' && namespace.length > 0
				? (bridgePorts.has(namespace) ? [[namespace, bridgePorts.get(namespace)!] as const] : [])
				: [...bridgePorts.entries()];
		for (const [ns, ports] of targets) {
			for (const port of [...ports]) {
				try {
					port.postMessage({
						__graftBridge: 'revoked',
						name: 'NotAllowedError',
						code: 'graft_not_allowed',
						message: 'This bridge is no longer approved.',
					});
				} catch {
					// Ignore already-closed ports.
				}
				try {
					port.close();
				} catch {
					// Ignore close errors.
				}
			}
			bridgePorts.delete(ns);
		}
	};

	const beginEnvAcquisition = (): PendingEnvAcquisition => {
		activeEnvAcquisitions += 1;
		return { epoch: envRevocationEpoch, seq: envRevocationSeq, released: false };
	};

	const endEnvAcquisition = (acquisition: PendingEnvAcquisition): void => {
		if (acquisition.released) {
			return;
		}
		acquisition.released = true;
		activeEnvAcquisitions -= 1;
		if (activeEnvAcquisitions <= 0) {
			activeEnvAcquisitions = 0;
			pendingEnvRevocations = [];
		}
	};

	const matchesEnvRevocationFilter = (target: { envId: string; namespace: string }, filter?: EnvRevocationFilter): boolean => {
		if (filter?.envId && target.envId !== filter.envId) {
			return false;
		}
		if (filter?.namespace && target.namespace !== filter.namespace) {
			return false;
		}
		return true;
	};

	const isEnvAcquisitionRevoked = (acquisition: PendingEnvAcquisition, meta: EnvHandleMetadata): boolean => {
		if (acquisition.epoch !== envRevocationEpoch) {
			return true;
		}
		const target = { envId: meta.id, namespace: meta.namespace };
		return pendingEnvRevocations.some((entry) => entry.seq > acquisition.seq && matchesEnvRevocationFilter(target, entry));
	};

	const revokeEnvPorts = (filter?: EnvRevocationFilter): void => {
		const envId = filter?.envId || undefined;
		const namespace = filter?.namespace || undefined;
		const normalizedFilter = envId || namespace ? { ...(envId ? { envId } : {}), ...(namespace ? { namespace } : {}) } : undefined;
		if (!normalizedFilter) {
			envRevocationEpoch += 1;
			pendingEnvRevocations = [];
		} else if (activeEnvAcquisitions > 0) {
			if (pendingEnvRevocations.length >= MAX_PENDING_ENV_REVOCATIONS) {
				envRevocationEpoch += 1;
				pendingEnvRevocations = [];
			} else {
				envRevocationSeq += 1;
				pendingEnvRevocations.push({ seq: envRevocationSeq, ...normalizedFilter });
			}
		}
		for (const entry of [...envPorts]) {
			if (!matchesEnvRevocationFilter(entry, normalizedFilter)) {
				continue;
			}
			try {
				entry.port.postMessage({
					__graftEnv: 'revoked',
					name: 'NotAllowedError',
					code: 'graft_not_allowed',
					message: 'This environment handle has been revoked.',
				});
			} catch {
				// Ignore already-closed ports.
			}
			try {
				entry.port.close();
			} catch {
				// Ignore close errors.
			}
			envPorts.delete(entry);
		}
	};

	const readFailClosedUserActivation = (): boolean => {
		const ua = typeof navigator !== 'undefined' ? (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation : undefined;
		return ua?.isActive === true;
	};

	const closeEnvPortWithError = (port: MessagePort, name: string, code: string, message: string): void => {
		try {
			port.postMessage({ __graftEnv: 'error', name, code, message });
		} catch {
			// Ignore closed port.
		}
		try {
			port.close();
		} catch {
			// Ignore close errors.
		}
	};

	const attachEnvPort = (port: MessagePort, meta: EnvHandleMetadata, acquisition: PendingEnvAcquisition): void => {
		if (isEnvAcquisitionRevoked(acquisition, meta)) {
			void sendRaw<null>({ type: 'env-close', sessionId: meta.sessionId }).catch(() => {});
			closeEnvPortWithError(port, 'NotAllowedError', 'graft_not_allowed', 'This environment handle has been revoked.');
			return;
		}
		const tracked: TrackedEnvPort = {
			port,
			envId: meta.id,
			namespace: meta.namespace,
			sessionId: meta.sessionId,
		};
		envPorts.add(tracked);

		port.onmessage = (portEvent: MessageEvent) => {
			// Read isolated-world transient user activation synchronously before any async work.
			const userActivated = readFailClosedUserActivation();
			const payload = portEvent.data as {
				__graftEnv?: unknown;
				id?: unknown;
				method?: unknown;
				input?: unknown;
			} | null;
			if (!payload || typeof payload !== 'object') {
				return;
			}
			if (payload.__graftEnv === 'close') {
				envPorts.delete(tracked);
				void sendRaw<null>({ type: 'env-close', sessionId: tracked.sessionId }).catch(() => {});
				try {
					port.close();
				} catch {
					// Ignore close errors.
				}
				return;
			}
			if (payload.__graftEnv !== 'call') {
				return;
			}
			const id = typeof payload.id === 'number' ? payload.id : -1;
			const method = payload.method;
			const normalizedInput = payload.input === undefined ? {} : payload.input;
			if (
				typeof method !== 'string' ||
				!ENV_METHOD_RE.test(method) ||
				!isSafeRecordKey(method) ||
				containsUndefinedOrCycle(normalizedInput) ||
				hasForbiddenProtoKey(normalizedInput)
			) {
				try {
					port.postMessage({
						__graftEnv: 'error',
						id,
						name: 'DataError',
						code: 'graft_invalid_input',
						message: 'Invalid environment method or input.',
					});
				} catch {
					// Ignore closed port.
				}
				return;
			}
			void sendRaw<unknown>({
				type: 'env-call',
				sessionId: meta.sessionId,
				envId: meta.id,
				namespace: meta.namespace,
				method,
				input: normalizedInput,
				userActivated,
			}).then((callReply) => {
				try {
					if (callReply.ok) {
						port.postMessage({ __graftEnv: 'result', id, value: callReply.value });
					} else {
						port.postMessage({
							__graftEnv: 'error',
							id,
							name: callReply.errorName ?? 'OperationError',
							code: callReply.code ?? 'graft_bridge_error',
							message: callReply.error,
						});
					}
				} catch {
					// Ignore closed port.
				}
			});
		};

		port.start();
		try {
			port.postMessage({ __graftEnv: 'connected', handle: meta });
		} catch {
			envPorts.delete(tracked);
			void sendRaw<null>({ type: 'env-close', sessionId: tracked.sessionId }).catch(() => {});
		}
	};

	if (window === window.top) {
		window.addEventListener('message', (event: MessageEvent) => {
			const data = event.data as {
				__graftBridge?: unknown;
				__graftEnv?: unknown;
				namespace?: unknown;
				envId?: unknown;
				options?: unknown;
			} | null;
			if (!data || typeof data !== 'object') {
				return;
			}
			const isBridge = typeof data.__graftBridge === 'string';
			const isEnv = typeof data.__graftEnv === 'string';
			if (!isBridge && !isEnv) {
				return;
			}
			const origin = window.location.origin;
			if (!origin || origin === 'null' || event.origin !== origin) {
				return;
			}
			if (event.source !== window) {
				// Never forward subframe postMessage handshakes to the service worker.
				const port = event.ports?.[0];
				if (port) {
					try {
						port.postMessage({
							...(isEnv ? { __graftEnv: 'error' } : { __graftBridge: 'error' }),
							name: 'NotAllowedError',
							code: 'graft_not_allowed',
							message: 'Page bridge is only available in top-level frames.',
						});
					} catch {
						// Ignore closed port.
					}
					try {
						port.close();
					} catch {
						// Ignore close errors.
					}
				}
				return;
			}

			if (isEnv) {
				const port = event.ports?.[0];
				if (!port) {
					return;
				}
				if (data.__graftEnv === 'list') {
					void sendRaw<EnvDescriptor[]>({ type: 'env-list' }).then((reply) => {
						try {
							if (reply.ok) {
								port.postMessage({ __graftEnv: 'result', value: reply.value });
							} else {
								port.postMessage({
									__graftEnv: 'error',
									name: reply.errorName ?? 'NotAllowedError',
									code: reply.code ?? 'graft_not_allowed',
									message: reply.error,
								});
							}
						} catch {
							// Ignore closed port.
						} finally {
							try {
								port.close();
							} catch {
								// Ignore close errors.
							}
						}
					});
					return;
				}
				if (data.__graftEnv === 'get') {
					const envId = data.envId;
					const namespace = data.namespace;
					if (typeof envId !== 'string' || envId.length === 0 || envId.length > 128 || !isSafeRecordKey(envId)) {
						closeEnvPortWithError(port, 'DataError', 'graft_invalid_input', 'Invalid environment id.');
						return;
					}
					if (typeof namespace !== 'string' || !BRIDGE_NAMESPACE_RE.test(namespace) || !isSafeRecordKey(namespace)) {
						closeEnvPortWithError(port, 'NotAllowedError', 'graft_not_allowed', 'Invalid namespace.');
						return;
					}
					const acquisition = beginEnvAcquisition();
					void sendRaw<EnvHandleMetadata>({ type: 'env-get', envId, namespace })
						.then((reply) => {
							if (!reply.ok) {
								closeEnvPortWithError(port, reply.errorName ?? 'NotAllowedError', reply.code ?? 'graft_not_allowed', reply.error);
								return;
							}
							attachEnvPort(port, reply.value, acquisition);
						})
						.finally(() => {
							endEnvAcquisition(acquisition);
						});
					return;
				}
				if (data.__graftEnv === 'request') {
					// Read user activation synchronously before any await.
					const userActivated = readFailClosedUserActivation();
					const options = data.options;
					if (options !== undefined && hasForbiddenProtoKey(options)) {
						closeEnvPortWithError(port, 'DataError', 'graft_invalid_input', 'Invalid environment request options.');
						return;
					}
					const acquisition = beginEnvAcquisition();
					void sendRaw<EnvHandleMetadata>({
						type: 'env-request',
						...(options !== undefined ? { options: options as EnvRequestOptions } : {}),
						userActivated,
					})
						.then((reply) => {
							if (!reply.ok) {
								closeEnvPortWithError(port, reply.errorName ?? 'NotAllowedError', reply.code ?? 'graft_not_allowed', reply.error);
								return;
							}
							attachEnvPort(port, reply.value, acquisition);
						})
						.finally(() => {
							endEnvAcquisition(acquisition);
						});
					return;
				}
				return;
			}

			if (data.__graftBridge === 'ping') {
				try {
					window.postMessage({ __graftBridge: 'pong' }, origin);
				} catch {
					// Ignore errors.
				}
				return;
			}

			if (data.__graftBridge === 'list') {
				const port = event.ports?.[0];
				if (!port) {
					return;
				}
				void sendRaw<BridgeNamespaceInfo[]>({ type: 'bridge-list' }).then((reply) => {
					try {
						if (reply.ok) {
							port.postMessage({ __graftBridge: 'result', value: reply.value });
						} else {
							port.postMessage({
								__graftBridge: 'error',
								name: reply.errorName ?? 'NotAllowedError',
								code: reply.code ?? 'graft_not_allowed',
								message: reply.error,
							});
						}
					} catch {
						// Ignore closed port.
					} finally {
						try {
							port.close();
						} catch {
							// Ignore close errors.
						}
					}
				});
				return;
			}

			if (data.__graftBridge === 'connect') {
				const port = event.ports?.[0];
				if (!port) {
					return;
				}
				const namespace = data.namespace;
				if (typeof namespace !== 'string' || !BRIDGE_NAMESPACE_RE.test(namespace) || !isSafeRecordKey(namespace)) {
					try {
						port.postMessage({
							__graftBridge: 'error',
							name: 'NotAllowedError',
							code: 'graft_not_allowed',
							message: 'Invalid bridge namespace.',
						});
					} catch {
						// Ignore closed port.
					}
					try {
						port.close();
					} catch {
						// Ignore close errors.
					}
					return;
				}
				const epochAtConnect = revocationEpoch;
				void sendRaw<BridgeConnectReply>({ type: 'bridge-connect', namespace }).then((reply) => {
					if (epochAtConnect !== revocationEpoch) {
						try {
							port.postMessage({
								__graftBridge: 'error',
								name: 'NotAllowedError',
								code: 'graft_not_allowed',
								message: 'This bridge is no longer approved.',
							});
						} catch {
							// Ignore closed port.
						}
						try {
							port.close();
						} catch {
							// Ignore close errors.
						}
						return;
					}
					if (!reply.ok) {
						try {
							port.postMessage({
								__graftBridge: 'error',
								name: reply.errorName ?? 'NotAllowedError',
								code: reply.code ?? 'graft_not_allowed',
								message: reply.error,
							});
						} catch {
							// Ignore closed port.
						}
						try {
							port.close();
						} catch {
							// Ignore close errors.
						}
						return;
					}
					const ns = reply.value.namespace;
					let set = bridgePorts.get(ns);
					if (!set) {
						set = new Set();
						bridgePorts.set(ns, set);
					}
					set.add(port);

					port.onmessage = (portEvent: MessageEvent) => {
						// Read Blink's isolated-world transient user activation synchronously before any async work (fail closed).
						const userActivated = readFailClosedUserActivation();
						const payload = portEvent.data as {
							__graftBridge?: unknown;
							id?: unknown;
							method?: unknown;
							input?: unknown;
						} | null;
						if (!payload || typeof payload !== 'object') {
							return;
						}
						if (payload.__graftBridge === 'close') {
							bridgePorts.get(ns)?.delete(port);
							try {
								port.close();
							} catch {
								// Ignore close errors.
							}
							return;
						}
						if (payload.__graftBridge !== 'call') {
							return;
						}
						const id = typeof payload.id === 'number' ? payload.id : -1;
						const method = payload.method;
						const normalizedInput = payload.input === undefined ? {} : payload.input;
						if (
							typeof method !== 'string' ||
							!isSafeRecordKey(method) ||
							containsUndefinedOrCycle(normalizedInput) ||
							hasForbiddenProtoKey(normalizedInput)
						) {
							try {
								port.postMessage({
									__graftBridge: 'error',
									id,
									name: 'DataError',
									code: 'graft_invalid_input',
									message: 'Invalid bridge method or input.',
								});
							} catch {
								// Ignore closed port.
							}
							return;
						}
						void sendRaw<unknown>({
							type: 'bridge-call',
							namespace: ns,
							method,
							input: normalizedInput,
							userActivated,
						}).then((callReply) => {
							try {
								if (callReply.ok) {
									port.postMessage({ __graftBridge: 'result', id, value: callReply.value });
								} else {
									port.postMessage({
										__graftBridge: 'error',
										id,
										name: callReply.errorName ?? 'OperationError',
										code: callReply.code ?? 'graft_bridge_error',
										message: callReply.error,
									});
								}
							} catch {
								// Ignore closed port.
							}
						});
					};

					port.start();
					try {
						port.postMessage({ __graftBridge: 'connected', namespace: ns, methods: reply.value.methods });
					} catch {
						bridgePorts.get(ns)?.delete(port);
					}
				});
			}
		});

		postBridgeReady();
	}

	// --- Shadow DOM mounting for `host: browser` app customizations ---
	const mounted = new Map<string, { info: MountInfo; view: CustomizationView }>();
	let infos: MountInfo[] = [];
	const waitingSince = new Map<string, number>();
	const reported = new Set<string>();
	let lastHref = location.href;
	let syncGeneration = 0;
	let retryTimer: ReturnType<typeof setInterval> | undefined;

	const infoSignature = (info: MountInfo): string =>
		JSON.stringify([info.id, info.title, info.slot, info.buildHash ?? '', info.preview === true, info.anchor]);

	const anchorReportKey = (info: MountInfo): string => JSON.stringify([info.slot, info.anchor]);

	const mountedView = (info: MountInfo): CustomizationView =>
		new CustomizationView(info.id, info.title, {
			render: (state) => send<RenderReply>({ type: 'render', id: info.id, state }),
			act: (key, state) => {
				const ua = typeof navigator !== 'undefined' ? (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation : undefined;
				const userActivated = ua ? ua.isActive === true : true;
				return send<RenderReply>({ type: 'act', id: info.id, key, state, userActivated });
			},
		});

	const clearAllMounted = (): void => {
		infos = [];
		for (const entry of mounted.values()) {
			entry.view.host.remove();
		}
		mounted.clear();
		waitingSince.clear();
		reported.clear();
		if (retryTimer !== undefined) {
			clearInterval(retryTimer);
			retryTimer = undefined;
		}
	};

	const place = (info: MountInfo): void => {
		const existing = mounted.get(info.id);
		if (existing?.view.host.isConnected) {
			return;
		}
		const resolved = resolveAnchor(info.anchor, document);
		const reportKey = anchorReportKey(info);
		const report = (status: 'moved' | 'broken') => {
			if (!reported.has(reportKey)) {
				reported.add(reportKey);
				void send({ type: 'anchor', slot: info.slot, status, reason: resolved.reason ?? 'not found' }).catch(() => {});
			}
		};
		if (!resolved.element) {
			const since = waitingSince.get(info.id) ?? Date.now();
			waitingSince.set(info.id, since);
			if (Date.now() - since > ANCHOR_TIMEOUT) {
				report('broken');
			}
			return;
		}
		waitingSince.delete(info.id);
		if (resolved.status === 'moved') {
			// Found again by a later selector or by its landmark alone: shown, and reported as drift.
			report('moved');
		}
		const view = existing?.view ?? mountedView(info);
		mounted.set(info.id, { info, view });
		const target = resolved.element;
		switch (info.anchor.insert) {
			case 'prepend':
				target.prepend(view.host);
				break;
			case 'before':
				target.before(view.host);
				break;
			case 'after':
				target.after(view.host);
				break;
			default:
				target.append(view.host);
		}
		if (!existing) {
			void view.render();
		}
	};

	const placeAll = (): void => {
		for (const info of infos) {
			place(info);
		}
	};

	const ensureRetryTimer = (): void => {
		if (retryTimer !== undefined) {
			clearInterval(retryTimer);
			retryTimer = undefined;
		}
		if (infos.length === 0) {
			return;
		}
		retryTimer = setInterval(() => {
			if (location.href !== lastHref) {
				onRouteChange();
				return;
			}
			placeAll();
			if (infos.every((info) => mounted.get(info.id)?.view.host.isConnected || reported.has(anchorReportKey(info)))) {
				if (retryTimer !== undefined) {
					clearInterval(retryTimer);
					retryTimer = undefined;
				}
			}
		}, 1_000);
	};

	const syncMounts = async (resetViews: boolean): Promise<void> => {
		const gen = ++syncGeneration;
		if (resetViews) {
			clearAllMounted();
		}
		let nextInfos: MountInfo[];
		try {
			nextInfos = await send<MountInfo[]>({ type: 'mounts' });
		} catch {
			return;
		}
		if (gen !== syncGeneration) {
			return;
		}
		const prevById = new Map(infos.map((info) => [info.id, info]));
		const nextById = new Map(nextInfos.map((info) => [info.id, info]));
		const activeReportKeys = new Set(nextInfos.map(anchorReportKey));
		for (const key of [...reported]) {
			if (!activeReportKeys.has(key)) {
				reported.delete(key);
			}
		}
		for (const [id, entry] of [...mounted.entries()]) {
			const next = nextById.get(id);
			if (!next || infoSignature(entry.info) !== infoSignature(next)) {
				entry.view.host.remove();
				mounted.delete(id);
				waitingSince.delete(id);
			}
		}
		for (const id of [...waitingSince.keys()]) {
			const prev = prevById.get(id);
			const next = nextById.get(id);
			if (!next || !prev || anchorReportKey(prev) !== anchorReportKey(next)) {
				waitingSince.delete(id);
			}
		}
		infos = nextInfos;
		placeAll();
		ensureRetryTimer();
	};

	const onRouteChange = (): void => {
		const href = location.href;
		if (href === lastHref) {
			return;
		}
		lastHref = href;
		void syncMounts(true);
	};

	g.__graftContentRefresh = (resetViews = false) => {
		lastHref = location.href;
		postBridgeReady();
		if (document.documentElement) {
			void syncMounts(resetViews);
		}
	};

	// Always attach lightweight SPA route listeners even if initial `infos.length === 0`,
	// because an SPA may start on `/` and navigate via `pushState` to a slotted page.
	window.addEventListener('popstate', onRouteChange);
	window.addEventListener('hashchange', onRouteChange);
	const navApi = (window as unknown as { navigation?: EventTarget }).navigation;
	navApi?.addEventListener?.('currententrychange', onRouteChange);

	browser.runtime?.onMessage?.addListener((message: unknown) => {
		if (!message || typeof message !== 'object') {
			return;
		}
		const msg = message as { type?: unknown; namespace?: unknown; envId?: unknown };
		if (msg.type === 'graft-route-change') {
			if (location.href !== lastHref) {
				onRouteChange();
			} else {
				void syncMounts(true);
			}
		} else if (msg.type === 'graft-mounts-changed') {
			void syncMounts(false);
		} else if (msg.type === 'graft-bridge-revoked') {
			const ns = typeof msg.namespace === 'string' ? msg.namespace : undefined;
			revokeBridgePorts(ns);
			revokeEnvPorts(ns ? { namespace: ns } : undefined);
		} else if (msg.type === 'graft-env-revoked') {
			const envId = typeof msg.envId === 'string' ? msg.envId : undefined;
			const ns = typeof msg.namespace === 'string' ? msg.namespace : undefined;
			revokeEnvPorts(envId || ns ? { ...(envId ? { envId } : {}), ...(ns ? { namespace: ns } : {}) } : undefined);
		}
	});

	// Apps draw late, redraw, and mutate the DOM on client-side route transitions.
	const observer = new MutationObserver(() => {
		if (location.href !== lastHref) {
			onRouteChange();
			return;
		}
		if (infos.length > 0) {
			placeAll();
		}
	});

	const startDomMounting = () => {
		if (document.documentElement) {
			observer.observe(document.documentElement, { childList: true, subtree: true });
		}
		void syncMounts(false);
	};
	if (document.documentElement) {
		startDomMounting();
	} else {
		document.addEventListener('DOMContentLoaded', startDomMounting, { once: true });
	}
}
