import type { SubscriptionEvent, SubscriptionTransport, Unsubscribe } from '@swissspidy/graft-core';
import { canonicalJson } from '@swissspidy/graft-core/runtime';

/**
 * Cross-tab reactive transport using `BroadcastChannel` (with graceful in-tab
 * fallback when `BroadcastChannel` is unavailable). Wires directly into core's
 * WS2 `SubscriptionTransport` so capability mutations in Tab 1 push live
 * `snapshot`, `patch`, or `invalidate` updates to mounted Graft slots in Tab 2.
 */

export type WebHostEvent =
	| { type: 'state-changed'; source?: string; at: string }
	| { type: 'safe-mode'; enabled: boolean; at: string }
	| { type: 'customizations-changed'; id?: string; at: string }
	| { type: 'custom'; name: string; payload?: unknown; at: string };

interface BroadcastEnvelope {
	graft: 1;
	senderId: string;
	kind: 'subscription' | 'host-event';
	capability?: string;
	inputKey?: string;
	event?: SubscriptionEvent;
	hostEvent?: WebHostEvent;
}

export interface BroadcastChannelLike {
	postMessage(message: unknown): void;
	close(): void;
	onmessage: ((event: MessageEvent) => void) | null;
}

export interface BroadcastTransportOptions {
	/** Custom BroadcastChannel constructor (useful for deterministic multi-tab tests). */
	BroadcastChannelImpl?: new (name: string) => BroadcastChannelLike;
	/** Unique sender id override; defaults to a random UUID/hex token. */
	instanceId?: string;
}

export interface WebBroadcastTransport {
	readonly channelName: string;
	readonly instanceId: string;
	/** Adapter compatible with `@swissspidy/graft-core`'s `createSubscriptionGateway({ transport })`. */
	readonly subscriptionTransport: SubscriptionTransport;
	/** Subscribes to live events for `capability` (filtered by canonical `input` when published with an input). */
	open(capability: string, input: unknown, listener: (event: SubscriptionEvent) => void): Unsubscribe;
	/** Publishes a subscription event to local subscribers AND other tabs on the same origin. */
	publish(capability: string, event: SubscriptionEvent, input?: unknown): void;
	/** Broadcasts a host-level coordination event to other tabs (and optionally local listeners). */
	broadcastHostEvent(event: WebHostEvent, options?: { includeSelf?: boolean }): void;
	/** Registers a listener for cross-tab host events. */
	onHostEvent(listener: (event: WebHostEvent) => void): Unsubscribe;
	/** Closes the underlying `BroadcastChannel` and detaches all listeners. */
	close(): void;
}

interface SubscriberEntry {
	capability: string;
	inputKey: string;
	listener: (event: SubscriptionEvent) => void;
}

function createInstanceId(): string {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Creates a same-origin `BroadcastChannel` reactive transport for a web host.
 * Avoids echo loops using a unique per-instance `senderId`.
 */
export function createBroadcastTransport(
	channelName = 'graft-web-host',
	options: BroadcastTransportOptions = {},
): WebBroadcastTransport {
	const instanceId = options.instanceId ?? createInstanceId();
	const subscribers = new Set<SubscriberEntry>();
	const hostListeners = new Set<(event: WebHostEvent) => void>();
	let closed = false;

	const deliverLocalSubscription = (capability: string, event: SubscriptionEvent, inputKey?: string): void => {
		if (closed) {
			return;
		}
		for (const sub of [...subscribers]) {
			if (sub.capability !== capability) {
				continue;
			}
			if (inputKey !== undefined && sub.inputKey !== inputKey) {
				continue;
			}
			try {
				sub.listener(event);
			} catch {
				// Isolate subscriber callback errors so every other subscriber receives updates.
			}
		}
	};

	const deliverLocalHostEvent = (event: WebHostEvent): void => {
		if (closed) {
			return;
		}
		for (const listener of [...hostListeners]) {
			try {
				listener(event);
			} catch {
				// Isolate host event listener errors.
			}
		}
	};

	let channel: BroadcastChannelLike | undefined;
	const Ctor =
		options.BroadcastChannelImpl ??
		(typeof globalThis !== 'undefined' && typeof globalThis.BroadcastChannel === 'function'
			? (globalThis.BroadcastChannel as unknown as new (name: string) => BroadcastChannelLike)
			: undefined);

	if (Ctor) {
		try {
			channel = new Ctor(channelName);
			channel.onmessage = (messageEvent: MessageEvent) => {
				if (closed) {
					return;
				}
				const data = messageEvent.data;
				if (!isPlainRecord(data) || data.graft !== 1 || data.senderId === instanceId) {
					return;
				}
				const envelope = data as unknown as BroadcastEnvelope;
				if (envelope.kind === 'subscription' && typeof envelope.capability === 'string' && isPlainRecord(envelope.event)) {
					deliverLocalSubscription(envelope.capability, envelope.event as SubscriptionEvent, envelope.inputKey);
				} else if (envelope.kind === 'host-event' && isPlainRecord(envelope.hostEvent)) {
					deliverLocalHostEvent(envelope.hostEvent as WebHostEvent);
				}
			};
		} catch {
			// Fall back cleanly to in-tab event delivery when BroadcastChannel construction fails.
			channel = undefined;
		}
	}

	const open = (capability: string, input: unknown, listener: (event: SubscriptionEvent) => void): Unsubscribe => {
		if (closed) {
			return () => {};
		}
		const entry: SubscriberEntry = {
			capability,
			inputKey: canonicalJson(input ?? null),
			listener,
		};
		subscribers.add(entry);
		return () => {
			subscribers.delete(entry);
		};
	};

	const publish = (capability: string, event: SubscriptionEvent, input?: unknown): void => {
		if (closed) {
			return;
		}
		const inputKey = input !== undefined ? canonicalJson(input ?? null) : undefined;
		deliverLocalSubscription(capability, event, inputKey);
		if (channel) {
			const envelope: BroadcastEnvelope = {
				graft: 1,
				senderId: instanceId,
				kind: 'subscription',
				capability,
				event,
				...(inputKey !== undefined ? { inputKey } : {}),
			};
			try {
				channel.postMessage(envelope);
			} catch {
				// Ignore channel postMessage errors (e.g. closing tab).
			}
		}
	};

	const broadcastHostEvent = (hostEvent: WebHostEvent, broadcastOptions?: { includeSelf?: boolean }): void => {
		if (closed) {
			return;
		}
		if (broadcastOptions?.includeSelf) {
			deliverLocalHostEvent(hostEvent);
		}
		if (channel) {
			const envelope: BroadcastEnvelope = {
				graft: 1,
				senderId: instanceId,
				kind: 'host-event',
				hostEvent,
			};
			try {
				channel.postMessage(envelope);
			} catch {
				// Ignore channel postMessage errors.
			}
		}
	};

	const onHostEvent = (listener: (event: WebHostEvent) => void): Unsubscribe => {
		if (closed) {
			return () => {};
		}
		hostListeners.add(listener);
		return () => {
			hostListeners.delete(listener);
		};
	};

	const close = (): void => {
		if (closed) {
			return;
		}
		closed = true;
		subscribers.clear();
		hostListeners.clear();
		if (channel) {
			channel.onmessage = null;
			try {
				channel.close();
			} catch {
				// Ignore channel close errors.
			}
			channel = undefined;
		}
	};

	const subscriptionTransport: SubscriptionTransport = (capability, input, push) => open(capability, input, push);

	return {
		channelName,
		instanceId,
		subscriptionTransport,
		open,
		publish,
		broadcastHostEvent,
		onHostEvent,
		close,
	};
}
