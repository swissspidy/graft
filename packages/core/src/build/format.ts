import type { Diagnostic } from '../diagnostics.ts';
import type { GuardTracker } from '../gateway/guards.ts';
import type { Spec } from '../spec/types.ts';
import type { Migration, Surface } from '../surface/types.ts';
import type { EvalContext } from './evaluate.ts';
import type { Snapshot } from '../verifier/snapshot.ts';
import type { Build, Check, Refs } from './types.ts';

/**
 * Runtime passed to `BuildFormat.invoke()` when executing a callable non-UI
 * build (such as `graft-bridge/1.0`). All capability execution remains behind
 * the caller's gateway `call` callback.
 */
export interface BridgeRuntime {
	/** Executes one declared surface capability through the host gateway or verifier sandbox. */
	call(capability: string, input: unknown, meta?: { userActivated?: boolean }): Promise<unknown>;
	/** Optional surface used for defense-in-depth capability guard checks. */
	surface?: Surface;
	/** Optional stateful guard tracker for enforcing method-level cooldowns and rate limits. */
	guards?: GuardTracker;
	/** Optional key prefix used when checking `guards` (for example per-install or per-check isolation). */
	guardKeyPrefix?: string;
	/** Browser- or verifier-attested transient user activation (fails closed when omitted). */
	userActivated?: boolean;
	/** Alias for `userActivated`. */
	userActivation?: boolean;
	/** Optional clock override in ms since epoch. */
	now?: number;
	/** Optional permission check for `$can` expressions. */
	can?: EvalContext['can'];
	/** Optional slot props for `$slot` expressions. */
	slot?: Record<string, unknown>;
	/** Optional data map (empty for bridge builds). */
	data?: Record<string, unknown>;
	/** Whether the invocation is running in a preview context. */
	preview?: boolean;
}

/**
 * The format of a build's program: either a UI (such as A2UI in a host
 * catalog) or a non-UI declarative program (such as `graft-bridge/1.0`).
 * The format owns `ui` and `events`. The envelope (spec, mount, data
 * sources, checks, refs, provenance) and everything around it are Graft's:
 * the gateway, grants, verification against frozen checks, and the upgrade
 * ladder.
 *
 * Core does not depend on any UI format. Callers pass a `BuildFormat`
 * explicitly wherever core validates, verifies, compiles, or upgrades a build.
 */
export interface BuildFormat {
	/** Name for messages, e.g. "A2UI" or "Graft Bridge". */
	name: string;
	/** The host it draws or runs for (a surface's `host`), or `"*"` when host-agnostic. */
	host: string;
	/** Whether the build's `ui` is in this format. */
	handles(build: unknown): boolean;
	/**
	 * Problems with the format-owned fields against the surface: everything it
	 * references and the inputs of the calls it makes. Paths point into the build.
	 */
	validate(build: Build, surface: Surface, spec?: Spec): Diagnostic[];
	/**
	 * What the format-owned fields use: capabilities called, scopes checked,
	 * and component usage (the `catalog` refs field). Data sources are added
	 * by core.
	 */
	refs(build: Build, surface: Surface): Pick<Refs, 'capabilities' | 'scopes' | 'catalog'>;
	/** Reads the build into a semantic snapshot for one viewer, with what they entered so far. */
	snapshot(build: Build, ctx: EvalContext, entered: Record<string, Record<string, unknown>>): Snapshot;
	/**
	 * Invokes one named method on a callable non-UI build (such as
	 * `graft-bridge/1.0`), validating inputs, enforcing method guards,
	 * executing declared capability calls, and projecting the output.
	 */
	invoke?(build: Build, method: string, input: unknown, runtime: BridgeRuntime): Promise<unknown>;
	/**
	 * Applies one host migration (a rename) to the format-owned fields; core
	 * handles the mount and data sources. Undefined when it cannot.
	 */
	migrate(build: Build, migration: Migration): Build | undefined;
	/** The slot props the format-owned fields read, for re-anchoring. */
	slotPropsUsed(build: Build): string[];
	/**
	 * Why the build is in an earlier version of the format than the host runs
	 * now (for example an earlier protocol), or undefined when it is current.
	 * An outdated build cannot be served as it is: the upgrade ladder rewrites
	 * it with `upgrade` or regenerates it.
	 */
	outdated?(build: Build): string | undefined;
	/**
	 * Rewrites an outdated build into the current version of the format,
	 * mechanically (no model). Undefined when it cannot; the ladder then
	 * regenerates. The result is validated and verified with the build's
	 * frozen checks like any other candidate.
	 */
	upgrade?(build: Build): Build | undefined;
	/** The compiler's implementation phase for this format; without it, builds in the format are not compiled. */
	compiler?: UiCompiler;
}

/** Backwards-compatible alias for `BuildFormat`. */
export type UiFormat = BuildFormat;

/** The compiler's implementation phase for a format: prompt, output schema and assembly. */
export interface UiCompiler {
	system(spec: Spec, surface: Surface, notes?: string): string;
	prompt(spec: Spec, checks: Check[], previous: Build | undefined, feedback: string[]): string;
	/** JSON Schema of the model's output (closed, non-recursive). */
	schema(spec: Spec, surface: Surface): Record<string, unknown>;
	/** The UI/program fields and data sources from the model's output, or the problems to send back. */
	assemble(output: unknown, surface: Surface): { value?: Partial<Build>; problems: string[] };
	/** Fields of a previous build that make up its implementation, as the dedupe key and regeneration reference. */
	content(build: Build): unknown;
	/**
	 * The checks phase's system prompt for a build in this format: checks
	 * name actions, inputs, columns, or bridge methods, so the writer should
	 * know what the build is made of. Given core's version; without it, that is used.
	 */
	checksSystem?(base: string, spec: Spec, surface: Surface): string;
	/**
	 * A build in the format as the model's output for its implementation phase
	 * (the inverse of `assemble`), for scripted models in tests. `dataInput`
	 * replaces data source inputs by name; `context` supplies the surface/spec
	 * when schema-dependent fields (such as `live`) depend on usable capabilities.
	 */
	answer?(build: Build, dataInput?: Record<string, unknown>, context?: { surface?: Surface; spec?: Spec }): unknown;
}

/** Alias for `UiCompiler`. */
export type BuildCompiler = UiCompiler;
