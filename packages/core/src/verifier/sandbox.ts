import type { SubscriptionEvent } from '../build/subscriptions.ts';
import type { TriggerRun } from '../build/triggers.ts';
import type { Build } from '../build/types.ts';
import type { Surface } from '../surface/types.ts';

/**
 * A sandboxed host the verifier drives: synthetic fixtures, capability
 * calls as fixture users, host state for assertions. It never touches
 * tenant data. Implemented by each host adapter.
 */
export interface Sandbox {
	/**
	 * Makes the sandbox look like the host the surface describes, for
	 * example by registering its content model (`surface.model`). Called
	 * once before a build's checks run.
	 */
	prepare?(surface: Surface): Promise<void>;
	/** Removes everything a previous check created. */
	reset(): Promise<void>;
	/**
	 * Seeds fixtures (host-specific shape); returns the roles of each user
	 * alias. Rejects with a FixtureError when the host cannot create them.
	 */
	seed(fixtures: Record<string, unknown>): Promise<{ users: Record<string, string[]> }>;
	/** Which of the scopes the user can use with the host's own permissions. */
	scopes(user: string, scopes: string[]): Promise<Record<string, boolean>>;
	/**
	 * `reset`, `seed` and `scopes` for every seeded user in one go, for hosts
	 * where each call is a slow round trip. The verifier prefers it when it is
	 * there; it has to leave the sandbox as the separate calls would.
	 */
	arrange?(fixtures: Record<string, unknown>, scopes: string[]): Promise<ArrangedFixtures>;
	/** Runs a capability as a user. Rejects with a SandboxCallError when the host refuses. */
	call(user: string, capability: string, input: unknown): Promise<unknown>;
	/**
	 * Slot props for every place the slot renders for the user: one entry
	 * for owned slots, one per row for row-level extension slots. `options`
	 * are the build's mount options (for example which post type).
	 */
	slotInstances(user: string, slot: string, options?: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
	/**
	 * Evaluates a host assertion from a check (an expectation key the core
	 * does not know, such as `post`). Returns whether it holds and what was
	 * found.
	 */
	assert(kind: string, expected: unknown): Promise<{ ok: boolean; actual: unknown }>;
	/**
	 * Runs one of the build's triggers now, the way the host's runner does:
	 * as its service identity, with only `grant`, through its gateway. For
	 * an event trigger, the host first makes the event happen to the target
	 * `target` picks (publishes that post, say). What a trigger acted on
	 * (`once`) is remembered until the next reset. Hosts that cannot run
	 * triggers leave it out, and checks that run one fail.
	 */
	fire?(options: FireOptions): Promise<TriggerRun>;
	/**
	 * Optional hook invoked when a check runs a `{ push }` step for a subscribable
	 * read capability (before reloading on `invalidate`, or after validating
	 * `snapshot`/`patch`), allowing the sandbox to update its backing state.
	 * `input` carries the evaluated input of the matched live data source (or the
	 * step's `input` filter when unmounted) so input-keyed sandboxes can target
	 * the matching source cleanly.
	 */
	push?(capability: string, event: SubscriptionEvent, input?: unknown): Promise<void>;
}

export interface ArrangedFixtures {
	/** The roles of each user alias, as `seed` returns them. */
	users: Record<string, string[]>;
	/** Which of the scopes each user alias can use, as `scopes` returns them. */
	scopes: Record<string, Record<string, boolean>>;
}

export interface FireOptions {
	build: Build;
	trigger: string;
	/** The scopes granted to the trigger's service identity. */
	grant: string[];
	/** Most calls the run makes. */
	limit: number;
	/** The run's clock, in ms since the epoch. */
	now: number;
	/** Picks an event trigger's subject among the fixtures (e.g. `{ title }`). */
	target?: Record<string, unknown>;
}

export class SandboxCallError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = 'SandboxCallError';
	}
}

/**
 * A check's fixtures that the host cannot create (an unknown role or
 * collection, say). The check fails with the reason, so the compiler can
 * send it back to the model, instead of aborting verification.
 */
export class FixtureError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'FixtureError';
	}
}
