/** An embedded JSON Schema (draft 2020-12). */
export type JsonSchema = Record<string, unknown> | boolean;

export interface Slot {
	/** owned: its own space. extension: attaches to an existing host screen. */
	kind: 'owned' | 'extension';
	title: string;
	description?: string;
	screen?: string;
	/** Host hook or component the slot attaches to. */
	anchor?: string;
	/** Schema for the spec's `mount` options (everything except `slot`). */
	options?: JsonSchema;
	/** Props the slot passes to the UI. */
	provides?: JsonSchema;
	successor?: string;
	deprecated?: boolean;
}

export interface CapabilityRateLimit {
	maxCalls: number;
	windowMs: number;
}

export interface CapabilityGuards {
	/** Minimum milliseconds between consecutive calls to this capability. */
	cooldownMs?: number;
	/** Sliding-window rate limit. */
	rateLimit?: CapabilityRateLimit;
	/** Requires a browser-verified transient user gesture; forbidden in triggers. */
	userActivation?: boolean;
	/** Whether read-only preview may call this capability (default true for reads, false for writes). */
	previewable?: boolean;
	/** Maximum execution wall-time in milliseconds. */
	timeoutMs?: number;
	/** Maximum output size in bytes (UTF-8 byte length for strings, byteLength for binary buffers, JSON-serialized UTF-8 bytes for structured values). */
	maxOutputBytes?: number;
	/** Maximum concurrent in-flight calls. */
	maxConcurrency?: number;
}

export type SubscriptionMode = 'snapshot' | 'patch' | 'invalidate';

export interface CapabilitySubscription {
	/** Push update modes supported by the host for this read capability. */
	modes: SubscriptionMode[];
	/** Minimum milliseconds between delivered updates (coalescing/cadence floor). */
	minIntervalMs?: number;
	/** Sliding-window rate limit on delivered updates per subscription. */
	rateLimit?: CapabilityRateLimit;
	/** Maximum simultaneous active subscriptions for this capability per customization. */
	maxSubscribers?: number;
}

export interface Capability {
	kind: 'read' | 'write';
	description?: string;
	input: JsonSchema;
	output: JsonSchema;
	/** Scopes a grant must include to call this capability. */
	scopes: string[];
	/** Host-specific binding, opaque to the core. */
	binding?: Record<string, unknown>;
	/** Optional host-enforced runtime guards. */
	guards?: CapabilityGuards;
	/** Optional declarative live-subscription contract (`kind: 'read'` only; omitted when non-subscribable). */
	subscription?: CapabilitySubscription;
}

export interface Scope {
	/** Plain-language description an admin approves. */
	title: string;
	/** Host permissions the scope maps to. */
	host?: string[];
}

export type Migration =
	| { op: 'rename'; kind: 'slot' | 'capability' | 'scope' | 'event'; from: string; to: string }
	| { op: 'remove'; kind: 'slot' | 'capability' | 'scope' | 'event'; symbol: string };

/** A host event triggers may run on. */
export interface TriggerEvent {
	title: string;
	description?: string;
	/** Schema of the event's subject, which is the trigger's one target. */
	provides: JsonSchema;
}

/** What builds may do without a viewer, and the bounds every trigger runs within (ADR 0010). */
export interface SurfaceTriggers {
	/** Plain-language name of the identity triggers run as. */
	identity?: string;
	/** Shortest schedule, in seconds. */
	minInterval: number;
	/** Most calls one run may make; the default per-run cap. */
	maxPerRun: number;
	/** Most runs an event trigger may start in an hour. */
	maxEventRunsPerHour?: number;
	/** Capabilities a trigger may call. */
	capabilities: string[];
	events: Record<string, TriggerEvent>;
}

export type EnvironmentKind = 'browser' | 'fence' | 'client-native' | 'remote';

export interface EnvironmentIsolation {
	network: 'none' | 'same-origin' | 'restricted' | 'unrestricted';
	filesystem: 'none' | 'scoped' | 'unrestricted';
}

export interface EnvironmentCeilings {
	/** Maximum execution wall-time in milliseconds (1..2147483647). */
	timeoutMs: number;
	/** Maximum output size in bytes (>= 1). */
	maxOutputBytes: number;
	/** Maximum concurrent in-flight calls (>= 1). */
	maxConcurrency: number;
}

export interface SurfaceEnvironment {
	kind: EnvironmentKind;
	/** Base64-encoded 44-byte SPKI Ed25519 public key. Optional for all placement kinds. */
	publicKey?: string;
	isolation?: EnvironmentIsolation;
	ceilings: EnvironmentCeilings;
}

export interface Surface {
	graft: 1;
	host: string;
	hostVersion: string;
	/** Content hash, see hashSurface(). Optional in files; verified when present. */
	hash?: string;
	/** Host-computed fingerprint of the host half; provenance, not hashed. */
	fingerprint?: string;
	previous?: string;
	slots: Record<string, Slot>;
	capabilities: Record<string, Capability>;
	scopes: Record<string, Scope>;
	audiences?: string[];
	migrations?: Migration[];
	/**
	 * The host's content model the surface was generated from, in a
	 * host-defined shape (WordPress: exposed post types, their fields and
	 * taxonomies). Sandboxes use it to reproduce the site; it is hashed.
	 */
	model?: Record<string, unknown>;
	/** What builds may do without a viewer; absent when the host runs no triggers. */
	triggers?: SurfaceTriggers;
	/** Execution environment placement, optional identity key, isolation profile, and ceilings; hashed when present. */
	environment?: SurfaceEnvironment;
}
