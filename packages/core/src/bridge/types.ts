import type { Build, BuildUi, Value } from '../build/types.ts';
import type { CapabilityRateLimit, JsonSchema } from '../surface/types.ts';

/** Protocol identifier for declarative non-UI page-bridge builds (ADR 0026). */
export const BRIDGE_PROTOCOL = 'graft-bridge/1.0';

/** Catalog identifier for `graft-bridge/1.0` builds. */
export const BRIDGE_CATALOG_ID = 'graft:bridge';

/** Maximum number of capability call steps allowed in a single bridge method. */
export const MAX_BRIDGE_CALLS_PER_METHOD = 5;

/** Optional method-level guard overrides (may tighten surface capability guards, never loosen). */
export interface BridgeMethodGuards {
	cooldownMs?: number;
	rateLimit?: CapabilityRateLimit;
	userActivation?: boolean;
}

/** One bounded capability call step inside a `graft-bridge/1.0` method. */
export interface BridgeCallStep {
	/** Alias under which this step's output is bound for later `$call` references. */
	as: string;
	/** Surface capability name. */
	call: string;
	/** Capability input expression (evaluated with `$input` and earlier `$call` results). */
	input?: Value;
	/** Optional boolean guard expression; when not strictly `true`, the step is skipped and bound to `null`. */
	when?: Value;
}

/** One callable declarative method exposed by a `graft-bridge/1.0` build. */
export interface BridgeMethod {
	description?: string;
	/** JSON Schema describing valid caller input. */
	input: JsonSchema;
	/** JSON Schema describing the projected output returned to the caller. */
	output: JsonSchema;
	/** Optional method-level rate/cooldown/userActivation guards. */
	guards?: BridgeMethodGuards;
	/** Bounded sequence of 0..5 capability calls executed in order. */
	calls: BridgeCallStep[];
	/** Declarative return expression evaluated against `$input` and `$call`. */
	return: Value;
}

/** The `ui` payload of a `graft-bridge/1.0` build. */
export interface BridgeBuildUi extends BuildUi {
	protocol: typeof BRIDGE_PROTOCOL;
	catalogId: typeof BRIDGE_CATALOG_ID;
	methods: Record<string, BridgeMethod>;
}

/** A `Build` whose `ui` is a `graft-bridge/1.0` program. */
export interface BridgeBuild extends Build {
	ui: BridgeBuildUi;
}

/** Options accepted by `createBridgeFormat()`. */
export interface BridgeFormatOptions {
	/** Host name (defaults to `'*'` so the format is host-agnostic). */
	host?: string;
	/** Display name (defaults to `'Graft Bridge'`). */
	name?: string;
}

/** Structured error thrown when a bridge method invocation is refused or fails validation. */
export class BridgeInvokeError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly retryAfterMs?: number,
	) {
		super(message);
		this.name = 'BridgeInvokeError';
	}
}

/** Type guard matching a build whose `ui` uses `graft-bridge/1.0` / `graft:bridge`. */
export function isBridgeBuild(value: unknown): value is BridgeBuild {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const ui = (value as { ui?: unknown }).ui;
	if (typeof ui !== 'object' || ui === null || Array.isArray(ui)) {
		return false;
	}
	const record = ui as Record<string, unknown>;
	return record.protocol === BRIDGE_PROTOCOL && record.catalogId === BRIDGE_CATALOG_ID;
}
