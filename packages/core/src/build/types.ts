import type { SubscriptionMode } from '../surface/types.ts';

/** `{ $data: "queue.items" }`: a path into a named data source. */
export interface DataRef {
	$data: string;
}
/** `{ $slot: "post.id" }`: a path into the props the slot provides. */
export interface SlotRef {
	$slot: string;
}
/** `{ $can: "posts.status:write", on }`: whether the viewer may use a scope, optionally on an object. */
export interface CanExpr {
	$can: string;
	on?: Value;
}

/** `{ $eq: [a, b] }`: strict JSON equality. */
export interface EqExpr {
	$eq: [Value, Value];
}
export interface AndExpr {
	$and: Value[];
}
export interface OrExpr {
	$or: Value[];
}
export interface NotExpr {
	$not: Value;
}

/** `{ $gt: [a, b] }` and $gte, $lt, $lte: numeric (or string) comparison. */
export type CompareOp = '$gt' | '$gte' | '$lt' | '$lte';
export type CompareExpr = { [K in CompareOp]: { [P in K]: [Value, Value] } }[CompareOp];
/** `{ $if: [condition, then, else] }`: then when the condition is true, else otherwise. */
export interface IfExpr {
	$if: [Value, Value, Value];
}
/** `{ $daysSince: date }`: whole days from a date (ISO 8601) to now; null when it is not a date. */
export interface DaysSinceExpr {
	$daysSince: Value;
}

/** `{ $target: "id" }`: a path into a trigger's current target. Only in a trigger's `where` and `input`. */
export interface TargetRef {
	$target: string;
}

/** `{ $input: "text" }`: a path into a bridge method's validated input. */
export interface InputRef {
	$input: string;
}
/** `{ $call: "tabs.tabs" }`: a path into an earlier bridge call step's output. */
export interface CallRef {
	$call: string;
}
/** `{ $item: "title" }`: a path into the current element inside `$filter` or `$map`. */
export interface ItemRef {
	$item: string;
}

/** `{ $pick: [value, keys] }`: keep only listed own keys from an object or array of objects. */
export interface PickExpr {
	$pick: [Value, string[]];
}
/** `{ $omit: [value, keys] }`: drop listed keys from an object or array of objects. */
export interface OmitExpr {
	$omit: [Value, string[]];
}
/** `{ $filter: [list, predicate] }`: keep elements (of up to 500 items) where predicate evaluates to `true`. */
export interface FilterExpr {
	$filter: [Value, Value];
}
/** `{ $map: [list, template] }`: map elements (of up to 500 items) through template. */
export interface MapExpr {
	$map: [Value, Value];
}
/** `{ $count: list }`: length of an array (of up to 500 items), or 0 for non-arrays. */
export interface CountExpr {
	$count: Value;
}
/** `{ $bucket: [number, thresholds, labels] }`: map a finite number into half-open ascending buckets. */
export interface BucketExpr {
	$bucket: [Value, number[], string[]];
}
/** `{ $clamp: [number, min, max] }`: clamp a finite number into `[min, max]`. */
export interface ClampExpr {
	$clamp: [Value, number, number];
}
/** `{ $truncate: [string, max] }`: truncate a string to at most `max` Unicode code points. */
export interface TruncateExpr {
	$truncate: [Value, number];
}
/** `{ $coalesce: [a, b, ...] }`: first non-null/non-undefined value in the list, else `null`. */
export interface CoalesceExpr {
	$coalesce: Value[];
}

export type Binding = DataRef | SlotRef | TargetRef | InputRef | CallRef | ItemRef;
export type Logic = EqExpr | AndExpr | OrExpr | NotExpr | CompareExpr;
/** Expressions whose value is computed from other values. */
export type Computed =
	| IfExpr
	| DaysSinceExpr
	| CompareExpr
	| PickExpr
	| OmitExpr
	| FilterExpr
	| MapExpr
	| CountExpr
	| BucketExpr
	| ClampExpr
	| TruncateExpr
	| CoalesceExpr;
/** What a data source or bridge expression may compute from. */
export type Expression = Binding | CanExpr | Logic | Computed;

export type Value = null | string | number | boolean | Value[] | Expression | { [key: string]: Value };

export interface DataSourceSubscription {
	/** Optional preferred update mode; must be listed in the capability's `subscription.modes`. */
	mode?: SubscriptionMode;
}

export interface DataSource {
	call: string;
	input?: Value;
	/** Opt into live updates (`true` or `{ mode }`). Only valid when the capability declares `subscription`. */
	live?: boolean | DataSourceSubscription;
}

export type SubscriptionPatchOp =
	| { op: 'add' | 'replace'; path: string; value: unknown }
	| { op: 'remove'; path: string };

/** Simulates a live update pushed for a subscribable read capability. */
export interface PushCheckStep {
	push: string;
	mode?: SubscriptionMode;
	data?: unknown;
	ops?: SubscriptionPatchOp[];
	input?: Record<string, unknown>;
}

/**
 * What a check does before its expectations: use an action (a button, a
 * row action), or type a value into an input component. `row` picks the
 * row (or slot instance, e.g. the post) the action or input belongs to.
 * A `direct` action is called even when it is hidden or disabled, as a
 * viewer calling its capability through the gateway would: whether it is
 * refused is for a `refused` expectation to say. `drop` drags the record
 * it matches onto the place named `on`, which uses its action for there.
 */
export type CheckStep =
	| { action: string; row?: Record<string, unknown>; direct?: boolean }
	| { fill: string; value: string | boolean; row?: Record<string, unknown> }
	| { drop: Record<string, unknown>; on: string }
	/** Runs a trigger at the check's clock; `target` picks an event trigger's subject. */
	| { trigger: string; target?: Record<string, unknown> }
	/** Invokes a callable method on a non-UI build (such as `graft-bridge/1.0`). */
	| { invoke: string; input?: unknown; userActivation?: boolean }
	/** Simulates a live update pushed for a subscribable read capability. */
	| PushCheckStep;

export interface Check {
	criterion: string;
	fixtures?: Record<string, unknown>;
	/** When the check looks, relative to when its fixtures were seeded. */
	clock?: { advanceDays: number };
	view_as?: string;
	steps?: CheckStep[];
	expect: Array<Record<string, unknown>>;
}

export interface Refs {
	slot: string;
	capabilities: string[];
	scopes: string[];
	/** Component type to the sorted properties the UI uses, in its format's catalog (`ui.catalogId`). */
	catalog: Record<string, string[]>;
	/** What the triggers use, apart from what viewers use. Present only when the build has triggers. */
	triggers?: TriggerRefs;
	/** Sorted unique read capabilities subscribed to by live data sources. Omitted when empty. */
	subscriptions?: string[];
}

export interface TriggerRefs {
	events: string[];
	capabilities: string[];
	scopes: string[];
}

/** When a scheduled trigger runs: every `n` hours or days (`"6h"`, `"1d"`), days optionally `at` a time of day (site time). */
export interface Schedule {
	every: string;
	at?: string;
}

/**
 * An action the build takes without a viewer (ADR 0010): on a schedule
 * (with targets from a read capability) or on a host event (whose subject
 * is the one target), one capability call per target for which `where`
 * holds. It runs as the host's service identity, with only the scopes
 * granted to it.
 */
export interface Trigger {
	schedule?: Schedule;
	event?: string;
	targets?: { call: string; input?: Value; items?: string };
	where?: Value;
	call: string;
	input?: Value;
	/** Act on each target (by id) at most once. */
	once?: boolean;
}

/** One capability call inside a multi-step action event binding. */
export interface EventStep {
	/** Local step alias referenced by later steps via `{"$step": "<as>.<path>"}`. */
	as?: string;
	call: string;
	/** Step input; `{"$context": "<key>"}` reads event context and `{"$step": "<as>.<path>"}` reads an earlier step's output. */
	input?: unknown;
	/** Absolute JSON Pointer in local UI state where this step's output is stored. */
	store?: string;
}

/** What an action event of the UI does: a capability call or a bounded sequence of calls. */
export interface EventBinding {
	call?: string;
	/** The call's input; `{"$context": "<key>"}` stands for a value of the event's context. */
	input?: unknown;
	/** Absolute JSON Pointer in local UI state where the call's output is stored. */
	store?: string;
	/** Bounded sequence of 1..5 capability calls run in order. */
	steps?: EventStep[];
	then?: string[];
	notice?: string;
}

/**
 * A build's UI (an A2UI surface): the protocol, the catalog it draws from,
 * and the format's own content. A registered `UiFormat` reads it.
 */
export interface BuildUi {
	protocol: string;
	catalogId: string;
	[key: string]: unknown;
}

export interface Build {
	graft: 1;
	spec: { id: string; hash: string };
	surface: { host: string; hostVersion?: string; hash: string };
	mount: { slot: string; [option: string]: unknown };
	/** The UI, an A2UI surface, with `events` binding its action events to capabilities. */
	ui: BuildUi;
	events: Record<string, EventBinding>;
	data: Record<string, DataSource>;
	/** Actions taken without a viewer, by trigger id (the spec declares them). */
	triggers?: Record<string, Trigger>;
	checks: Check[];
	refs: Refs;
	provenance: {
		compiler: string;
		model?: string;
		promptHash?: string;
		strategy?: 'handwritten' | 'compiled' | 'migrated' | 'reanchored' | 'regenerated';
		replaces?: string;
		[key: string]: unknown;
	};
}
