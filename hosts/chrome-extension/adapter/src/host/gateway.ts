import {
	compileSchema,
	enforceCeilings,
	evaluate,
	extractRefs,
	GuardError,
	hashSpec,
	resolveStepInput,
	validateBuild,
	validateSpec,
	verificationProblem,
	type Build,
	type Capability,
	type CapabilityGuards,
	type CustomizationBundle,
	type GuardTracker,
	type SpecManifest,
	type Surface,
	type Verification,
} from '@swissspidy/graft-core';
import { chromeBridgeFormat, extensionFormatForBuild, nextState, renderA2UI, type Rendered, type ViewNode } from './a2ui.ts';
import { mergeLockedAreas } from './anchor.ts';
import { createCan, usableScopes } from './can.ts';
import { CallError, perform, viewerRole, type Fetch } from './http.ts';
import { appOriginOf, BRIDGE_NAMESPACE_RE, isAppFrom, isSafeRecordKey, isSiteFrom, isTrustworthyOrigin, isUntrustedFrom, siteOriginOf } from './offers.ts';
import { exactOriginMatches, originMatches, pathWithinBasePath, slotProps } from './pages.ts';
import { appModel, HOST, type Anchor } from './surface.ts';
import type { UndoCall } from './undo.ts';

/**
 * The capability gateway of the browser host. It runs in the extension's
 * service worker, never in the page: content scripts ask it what to draw
 * where, and send back the key of a button that was clicked. Everything
 * else (which customizations apply, their data, what a button does) is
 * decided here, from the stored customization and a fresh render.
 *
 * A call goes out only if:
 * - the page is on one of the app's origins, and the customization's slot
 *   is on this page;
 * - the customization is approved, its build verified for this spec
 *   version and this surface, and its grant covers the build's scopes;
 * - the build uses the capability (computed from its content, not its
 *   stored refs) and the grant covers the capability's scopes;
 * - the input matches the capability's schema.
 * On an app's page, the request goes to the page's own origin, at the
 * binding's path, with the viewer's session; its answer is cut down to the
 * declared output. On the browser's own surface (../browser) the call is
 * one of the extension's tab functions instead. Either way the gateway
 * reports every call it refuses or makes (`onCall`), which is what the
 * extension's activity log and undo are built from.
 */

export interface SiteOfferRef {
	kind: 'spec' | 'bundle';
	url: string;
	integrity: string;
	/** Same-origin HTML page URL (without fragment) where the offer link was found. */
	pageUrl?: string;
}

export type StagedUpdateReason = 'offer-update' | 'local-rebuild' | 'format-upgrade' | 'surface-upgrade';

/** Approval recorded on a staged widening surface-upgrade build while sibling customizations still pin the narrower active surface. */
export interface StagedPromotionApproval {
	surfaceHash: string;
	specHash: string;
	buildHash: string;
	/** Approved scopes when persistent (or incognito); empty on disk when `grantScope === 'session'` in normal storage (live grant stays in storage.session). */
	grant: string[];
	triggerGrants?: Record<string, string[]>;
	grantScope: 'persistent' | 'session';
	approvedAt: string;
}

/** A pending replacement staged alongside an approved customization until the user approves or discards it. */
export interface StagedUpdate {
	title: string;
	source: string;
	manifest: SpecManifest;
	specHash: string;
	build: Build;
	verification: Verification;
	buildSource: 'compiled' | 'bundle';
	offer?: SiteOfferRef;
	stagedAt: string;
	reason: StagedUpdateReason;
	/** Surface this staged build was verified against, for future upgrades. */
	surfaceSnapshot?: Surface;
	/** Recorded approval waiting for sibling customizations on a narrower surface to finish updating before atomic promotion. */
	readyToPromote?: StagedPromotionApproval;
}

/** The last approved version archived when a staged update or upgrade replaced it, for one-step rollback. */
export interface PreviousApproved {
	title: string;
	source: string;
	manifest: SpecManifest;
	specHash: string;
	build: Build;
	verification: Verification;
	/** Approved scopes when persistent; empty on disk when `grantScope === 'session'` (live grant stays in storage.session). */
	grant: string[];
	triggerGrants?: Record<string, string[]>;
	approvedAt?: string;
	buildSource?: 'compiled' | 'bundle';
	offer?: SiteOfferRef;
	surfaceSnapshot?: Surface;
	grantScope?: 'persistent' | 'session';
}

/** A customization as the extension stores it. */
export interface Installed {
	id: string;
	title: string;
	source: string;
	manifest: SpecManifest;
	specHash: string;
	build: Build;
	verification: Verification;
	/** Approved scopes; null until someone approves them. */
	grant: string[] | null;
	/** The scopes approved for each trigger, apart from the viewer's (ADR 0010); set with `grant`. */
	triggerGrants?: Record<string, string[]>;
	approvedAt?: string;
	/** Where it came from: `packaged`, `user`, or `site:<origin>` (ADR 0021). */
	from: string;
	/** For a site-offered customization: the origin that offered it, which its browser calls are scoped to. */
	origin?: string;
	/** For a site-offered customization: compiled locally from the spec, or a site-supplied bundle re-verified locally. */
	buildSource?: 'compiled' | 'bundle';
	/** For a site-offered customization: the offer link it was added from. */
	offer?: SiteOfferRef;
	/** Pending update waiting for review while the currently approved version keeps running (ADR 0021 Q10). */
	staged?: StagedUpdate;
	/** Previous approved version archived for one-step rollback (ADR 0021 Q10). */
	previous?: PreviousApproved;
	/** Surface snapshot this build was verified against, enabling staticCheck/upgradeBuild across surface updates. */
	surfaceSnapshot?: Surface;
	/** Whether the grant persists in storage.local (`persistent`) or lives in storage.session (`session`, default for loopback/incognito). */
	grantScope?: 'persistent' | 'session';
	/** True for ephemeral customizations added from a private/incognito window (kept only in storage.session). */
	incognito?: boolean;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A customization from a bundle, for this surface: the bundle's build for
 * the surface's hash, validated against the surface and the spec, with a
 * passing verification for both. Returns the problems instead when there
 * is none.
 */
export async function fromBundle(bundle: CustomizationBundle, surface: Surface, from: string): Promise<{ installed?: Installed; problems: string[] }> {
	const problems: string[] = [];
	if (bundle.graft !== 1 || bundle.kind !== 'customization') {
		return { problems: ['Not a customization bundle.'] };
	}
	const specHash = await hashSpec(bundle.spec.source);
	const { spec } = validateSpec(bundle.spec.source, { surface });
	if (!spec || specHash !== bundle.spec.hash) {
		return { problems: [spec ? 'The bundle’s spec hash does not match its source.' : 'The bundle’s spec does not validate against this app.'] };
	}
	for (const { build, verification } of bundle.builds) {
		if (!build || typeof build !== 'object' || Array.isArray(build) || build.surface?.hash !== surface.hash) {
			continue;
		}
		const format = extensionFormatForBuild(surface.host, build);
		const mountSlot =
			build.mount && typeof build.mount === 'object' && !Array.isArray(build.mount)
				? (build.mount as { slot?: unknown }).slot
				: undefined;
		if (mountSlot !== undefined && (mountSlot === 'page-bridge') !== chromeBridgeFormat.handles(build)) {
			problems.push('A page-bridge build must use graft-bridge/1.0, and graft-bridge/1.0 builds may only mount in page-bridge.');
			continue;
		}
		const validation = await validateBuild(build, surface, { format, spec: { spec, hash: specHash } });
		const errors = validation.diagnostics.filter((d) => d.severity === 'error');
		if (errors.length > 0) {
			problems.push(...errors.map((d) => `${d.path ?? ''} ${d.message}`.trim()));
			continue;
		}
		// The record must name this build: a build edited after it was verified is not verified.
		if (build.spec.hash !== specHash || build.surface.hash !== surface.hash || (await verificationProblem(verification, build))) {
			problems.push('Its build was not verified for this spec and this version of the app.');
			continue;
		}
		return {
			installed: { id: spec.manifest.id, title: bundle.title, source: bundle.spec.source, manifest: spec.manifest, specHash, build, verification, grant: null, from },
			problems: [],
		};
	}
	return { problems: problems.length > 0 ? problems : ['The bundle has no build for this version of the app.'] };
}

/** Why a stored customization may not be served on this surface, or undefined when it may. */
export async function unservable(installed: Installed, surface: Surface): Promise<string | undefined> {
	if (!installed.grant) {
		return 'It is waiting for approval.';
	}
	const unchecked = await unverified(installed, surface);
	if (unchecked) {
		return unchecked;
	}
	const missing = extractRefs(installed.build, surface, extensionFormatForBuild(surface.host, installed.build)).scopes.filter((scope) => !installed.grant!.includes(scope));
	if (missing.length > 0) {
		return `It needs permissions that were not approved: ${missing.join(', ')}.`;
	}
	return undefined;
}

/**
 * Why a stored customization's build is not the verified build for this
 * surface and spec, or undefined when it is. What serving needs apart from
 * the grant; all a preview needs.
 */
export async function unverified(installed: Installed, surface: Surface): Promise<string | undefined> {
	const { build, verification } = installed;
	if (isAppFrom(installed.from)) {
		const origin = appOriginOf(installed);
		if (!origin || !isTrustworthyOrigin(origin)) {
			return 'It was offered by an origin that is not trustworthy.';
		}
		if (surface.host !== HOST) {
			return 'Site-declared app customizations may only run on a browser app surface.';
		}
		const model = appModel(surface);
		if (!model.app.origins.includes(`${origin}/*`)) {
			return 'This customization does not match the declaring origin of the app surface.';
		}
		const slot = Object.hasOwn(surface.slots, build.mount.slot) ? surface.slots[build.mount.slot] : undefined;
		if (!slot || slot.kind !== 'extension' || !Object.hasOwn(model.anchors, build.mount.slot)) {
			return 'Site-declared app customizations may only mount in a declared extension slot.';
		}
		if (
			(installed.manifest.triggers && Object.keys(installed.manifest.triggers).length > 0) ||
			(build.triggers && Object.keys(build.triggers).length > 0)
		) {
			return 'Site-declared app customizations cannot run triggers.';
		}
	} else if (isSiteFrom(installed.from) || installed.origin !== undefined) {
		const origin = siteOriginOf(installed);
		if (!origin || !isTrustworthyOrigin(origin)) {
			return 'It was offered by an origin that is not trustworthy.';
		}
		if (surface.host !== 'chrome' || (build.mount.slot !== 'side-panel' && build.mount.slot !== 'page-bridge')) {
			return 'Site-offered customizations may only run in the browser side panel or as a page bridge.';
		}
		const isBridgeSlot = build.mount.slot === 'page-bridge';
		if (isBridgeSlot !== chromeBridgeFormat.handles(build)) {
			return 'Page-bridge customizations must use the graft-bridge/1.0 format.';
		}
		if (isBridgeSlot) {
			const ns = (build.mount as { namespace?: unknown }).namespace;
			const specNs = (installed.manifest.mount as { namespace?: unknown }).namespace;
			if (typeof ns !== 'string' || ns !== specNs || !BRIDGE_NAMESPACE_RE.test(ns) || !isSafeRecordKey(ns)) {
				return 'Page-bridge customization has an invalid or mismatched namespace.';
			}
		}
		if (
			(installed.manifest.triggers && Object.keys(installed.manifest.triggers).length > 0) ||
			(build.triggers && Object.keys(build.triggers).length > 0)
		) {
			return 'Site-offered customizations cannot run triggers.';
		}
	}
	if (build.surface.hash !== surface.hash) {
		return 'Its build is for another version of the app.';
	}
	// A UI in a format this version of Graft no longer draws (ADR 0019): the next bundle replaces it.
	const format = extensionFormatForBuild(surface.host, build);
	if (format.handles(build) && format.outdated?.(build)) {
		return 'Its build was made for an earlier version of Graft, which drew customizations differently.';
	}
	if (build.spec.hash !== installed.specHash || (await hashSpec(installed.source)) !== installed.specHash) {
		return 'Its build is for another version of its spec.';
	}
	if (verification.surface?.hash !== surface.hash || (await verificationProblem(verification, build))) {
		return 'Its build has not passed its checks for this version of the app.';
	}
	return undefined;
}

/**
 * What a preview may use: the scopes of the read capabilities the build
 * uses, of those its spec asks for. A preview reads with the person's
 * account after they asked for it, and never writes.
 */
export function previewGrant(installed: Installed, surface: Surface): string[] {
	const reads = extractRefs(installed.build, surface, extensionFormatForBuild(surface.host, installed.build)).capabilities.filter(
		(name) => surface.capabilities[name]?.kind === 'read' && surface.capabilities[name]?.guards?.previewable !== false,
	);
	const scopes = new Set(reads.flatMap((name) => surface.capabilities[name]!.scopes));
	return installed.manifest.permissions.filter((scope) => scopes.has(scope));
}

/** The customization as a preview draws it: unapproved, with only the preview's grant. */
export function asPreview(installed: Installed, surface: Surface): Installed {
	const { triggerGrants: _triggerGrants, ...rest } = installed;
	return { ...rest, grant: previewGrant(installed, surface) };
}

/** A customization mounted on a page: where, and the slot props from the URL. */
export interface Mount {
	installed: Installed;
	slot: string;
	/** Where it goes in an app's page; none for a place the extension owns (the side panel). */
	anchor?: Anchor;
	props: Record<string, unknown>;
	/** A preview the person asked for before approving it: read-only, and drawn without its buttons that act. */
	preview?: boolean;
}

/**
 * The servable customizations whose slots are on this page, and the
 * previews asked for (by id) of those that are not approved but verified.
 */
export async function mountsFor(
	list: Installed[],
	surface: Surface,
	url: string,
	previews: ReadonlySet<string> = new Set(),
	options: { exactOrigin?: string } = {},
): Promise<Mount[]> {
	const model = appModel(surface);
	const basePath = model.app.basePath;
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(url);
	} catch {
		return [];
	}
	if (options.exactOrigin !== undefined) {
		if (!exactOriginMatches(options.exactOrigin, url, basePath)) {
			return [];
		}
	} else {
		if (!model.app.origins.some((origin) => originMatches(origin, url))) {
			return [];
		}
		if (basePath !== undefined && !pathWithinBasePath(parsedUrl.pathname, basePath)) {
			return [];
		}
	}
	const mounts: Mount[] = [];
	for (const installed of list) {
		if (isAppFrom(installed.from)) {
			const installedOrigin = appOriginOf(installed);
			if (
				!installedOrigin ||
				options.exactOrigin === undefined ||
				installedOrigin !== options.exactOrigin ||
				installedOrigin !== parsedUrl.origin
			) {
				continue;
			}
		} else if (isSiteFrom(installed.from) || isUntrustedFrom(installed.id) || installed.origin !== undefined) {
			continue;
		}
		const slot = installed.build.mount.slot;
		const rawAnchor = Object.hasOwn(model.anchors, slot) ? model.anchors[slot] : undefined;
		const props = rawAnchor ? slotProps(rawAnchor, url, basePath) : undefined;
		if (!rawAnchor || !props) {
			continue;
		}
		// Defense in depth: always attach mandatory locked areas to runtime MountInfo without mutating the hashed surface.
		const anchor: Anchor = { ...rawAnchor, locked: mergeLockedAreas(rawAnchor.locked) };
		if ((await unservable(installed, surface)) === undefined) {
			mounts.push({ installed, slot, anchor, props });
		} else if (!installed.grant && previews.has(installed.id) && (await unverified(installed, surface)) === undefined) {
			mounts.push({ installed: asPreview(installed, surface), slot, anchor, props, preview: true });
		}
	}
	return mounts;
}

export type Call = (capability: string, input: unknown) => Promise<unknown>;

/** Pure semantic input validator run at gateway Step 5 before userActivation, preflight, and stateful guards. */
export type InputValidator = (name: string, declared: Capability, input: unknown) => void;

export interface PerformMeta {
	/** Overrides static `binding.undo` for this call (`null` suppresses undo completely). */
	setUndo?: (undo: UndoCall | null) => void;
}

/** Runs a capability the gateway let through: a request to the app, or a tab function. Rejects with a CallError. */
export type Perform = ((
	name: string,
	capability: Capability,
	input: unknown,
	signal?: AbortSignal,
	meta?: PerformMeta,
) => Promise<unknown>) & {
	validateInput?: InputValidator;
};

/** Capability calls as requests to the app on `origin`, with the session `fetch` carries (or `'omit'` in private windows). */
export function httpPerform(origin: string, fetch: Fetch, basePath?: string, credentials: RequestCredentials = 'include'): Perform {
	return (_name, capability, input, signal) => perform(capability, input, origin, fetch, basePath, signal, credentials);
}

/** A call the gateway refused or made, as it reports it. */
export interface CallRecord {
	capability: string;
	kind: 'read' | 'write';
	input: unknown;
	/** ok: it went through; refused: the gateway stopped it; failed: the host refused or broke. */
	outcome: 'ok' | 'refused' | 'failed';
	code?: string;
	error?: string;
	/** The projected answer, when it went through. */
	output?: unknown;
	/** Runtime-supplied undo override (`null` suppresses static `binding.undo`). */
	undo?: UndoCall | null;
}

export interface GatewayHooks {
	onDrift?: (capability: string, details: string[]) => void;
	onCall?: (record: CallRecord) => void;
}

const REFUSALS = new Set([
	'graft_capability_not_in_build',
	'graft_not_granted',
	'graft_invalid_input',
	'graft_invalid_binding',
	'graft_capability_not_in_trigger',
	'graft_capability_not_unattended',
	'graft_trigger_stopped',
	'graft_preview_read_only',
	'graft_preview_not_allowed',
	'graft_user_activation_required',
	'graft_cooldown',
	'graft_rate_limited',
	'graft_concurrency_limit',
	'graft_timeout',
	'graft_output_too_large',
	'graft_ai_not_configured',
	'graft_ai_budget_exceeded',
	'graft_invalid_model_output',
	'graft_origin_mismatch',
	'graft_url_not_allowed',
	'graft_not_allowed',
	'graft_safe_mode',
	'graft_policy_disabled',
	'graft_unknown_method',
	'graft_invalid_output',
	'host_permission_missing',
	'host_unsupported',
]);

/**
 * Runs `perform` behind checks and reports the outcome: what refusal or
 * host error it ended in, or its answer. `refusal` is the gateway's own
 * check, before anything reaches the host.
 */
export async function guarded(
	name: string,
	declared: Capability | undefined,
	input: unknown,
	refusal: CallError | undefined,
	run: Perform,
	hooks: GatewayHooks = {},
): Promise<unknown> {
	const kind = declared?.kind ?? 'read';
	// The hooks only observe: one that throws never turns a call that went through into a failure, or changes why one failed.
	const observe = (fn: () => void) => {
		try {
			fn();
		} catch (error) {
			console.error(`Graft: reporting "${name}" failed:`, error);
		}
	};
	if (refusal || !declared) {
		const error = refusal ?? new CallError('graft_capability_not_in_build', `This customization does not use "${name}".`);
		observe(() => hooks.onCall?.({ capability: name, kind, input, outcome: 'refused', code: error.code, error: error.message }));
		throw error;
	}
	let dynamicUndo: UndoCall | null | undefined;
	const meta: PerformMeta = {
		setUndo: (undo) => {
			dynamicUndo = undo;
		},
	};
	let output: unknown;
	try {
		output = await run(name, declared, input, undefined, meta);
	} catch (error) {
		const code = error instanceof CallError ? error.code : 'host_error';
		if (error instanceof CallError && error.code === 'graft_drift') {
			observe(() => hooks.onDrift?.(name, error.details ?? [error.message]));
		}
		observe(() => hooks.onCall?.({ capability: name, kind, input, outcome: REFUSALS.has(code) ? 'refused' : 'failed', code, error: errorMessage(error) }));
		throw error;
	}
	observe(() =>
		hooks.onCall?.({
			capability: name,
			kind,
			input,
			outcome: 'ok',
			output,
			...(dynamicUndo !== undefined ? { undo: dynamicUndo } : {}),
		}),
	);
	return output;
}

export interface GatewayOptions {
	readOnly?: boolean;
	userActivated?: boolean;
	guards?: GuardTracker;
	guardKeyPrefix?: string;
	beforeGuardCheck?: (key: string, guards: CapabilityGuards) => Promise<void> | void;
	onGuardAdmitted?: (key: string, guards: CapabilityGuards) => Promise<void> | void;
	preflight?: (name: string, declared: Capability) => Promise<void>;
	validateInput?: InputValidator;
	signal?: AbortSignal;
}

/**
 * The gateway for one customization on one page; read-only for a preview.
 * Enforces exact 9-step precedence:
 * 1. build refs (`graft_capability_not_in_build`)
 * 2. previewable guard (`graft_preview_not_allowed`, before scopes)
 * 3. preview write guard (`graft_preview_read_only`)
 * 4. granted scopes (`graft_not_granted`)
 * 5. input schema + semantic validation (`graft_invalid_input`, before userActivation/preflight/cooldown/budget)
 * 6. userActivation guard (`graft_user_activation_required`, before preflight/cooldown/budget)
 * 7. host preflight (`host_unsupported` / `host_permission_missing` / `graft_ai_not_configured` / `graft_ai_budget_exceeded`)
 * 8. stateful guards (`graft_concurrency_limit` / `graft_cooldown` / `graft_rate_limited`)
 * 9. runtime ceilings (`graft_timeout` / `graft_output_too_large`) with guaranteed concurrency release
 */
/** Recursively omits `undefined`-valued own object properties so JSON Schema validation matches JSON semantics. */
export function stripUndefined(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => (item === undefined ? null : stripUndefined(item)));
	}
	if (typeof value === 'object' && value !== null) {
		return Object.fromEntries(
			Object.entries(value)
				.filter(([, inner]) => inner !== undefined)
				.map(([key, inner]) => [key, stripUndefined(inner)]),
		);
	}
	return value;
}

export function gatewayCall(installed: Installed, surface: Surface, run: Perform, hooks: GatewayHooks = {}, options: GatewayOptions = {}): Call {
	const used = new Set(extractRefs(installed.build, surface, extensionFormatForBuild(surface.host, installed.build)).capabilities);
	const grant = installed.grant ?? [];
	return async (capability, input) => {
		const declared = surface.capabilities[capability];
		const value = stripUndefined(input ?? {});
		let refusal: CallError | undefined;
		if (!declared || !used.has(capability)) {
			refusal = new CallError('graft_capability_not_in_build', `This customization does not use "${capability}".`);
		} else if (options.readOnly && declared.guards?.previewable === false) {
			refusal = new CallError('graft_preview_not_allowed', `"${capability}" cannot be called during a preview.`);
		} else if (options.readOnly && declared.kind !== 'read') {
			refusal = new CallError('graft_preview_read_only', 'This is a preview: nothing changes until you approve it.');
		} else if (!declared.scopes.every((scope) => grant.includes(scope))) {
			refusal = new CallError('graft_not_granted', `"${capability}" needs a permission that was not approved.`);
		} else if (!compileSchema(declared.input as object)(value)) {
			refusal = new CallError('graft_invalid_input', `Invalid input for "${capability}".`);
		}
		if (!refusal && declared) {
			const validator = options.validateInput ?? run.validateInput;
			if (validator) {
				try {
					validator(capability, declared, value);
				} catch (error) {
					refusal = error instanceof CallError ? error : new CallError('graft_invalid_input', errorMessage(error));
				}
			}
		}
		if (!refusal && declared?.guards?.userActivation === true && !options.userActivated) {
			refusal = new CallError('graft_user_activation_required', `"${capability}" requires a direct user click or gesture.`);
		}
		const wrappedRun: Perform = async (name, cap, val, _signal, meta) => {
			const throwIfAborted = () => {
				if (options.signal?.aborted) {
					throw options.signal.reason instanceof Error
						? options.signal.reason
						: new DOMException('The operation was aborted.', 'AbortError');
				}
			};
			throwIfAborted();
			if (options.preflight) {
				await options.preflight(name, cap);
				throwIfAborted();
			}
			const guardKey = `${options.guardKeyPrefix ?? installed.id}:${name}`;
			let acquiredConcurrency = false;
			if (options.guards && cap.guards) {
				if (options.beforeGuardCheck) {
					await options.beforeGuardCheck(guardKey, cap.guards);
					throwIfAborted();
				}
				const blocked = options.guards.checkGuards(guardKey, cap.guards, {
					userActivated: options.userActivated === true,
					readOnly: options.readOnly === true,
				});
				if (blocked) {
					throw new CallError(blocked.code, blocked.message);
				}
				acquiredConcurrency = cap.guards.maxConcurrency !== undefined;
			}
			let released = false;
			const releaseOnce = () => {
				if (acquiredConcurrency && !released && options.guards) {
					released = true;
					options.guards.releaseConcurrency(guardKey);
				}
			};
			let opPromise: Promise<unknown> | undefined;
			try {
				if (
					options.guards &&
					cap.guards &&
					options.onGuardAdmitted &&
					(cap.guards.cooldownMs !== undefined || cap.guards.rateLimit !== undefined)
				) {
					await options.onGuardAdmitted(guardKey, cap.guards);
					throwIfAborted();
				}
				const hasCeilings = cap.guards?.timeoutMs !== undefined || cap.guards?.maxOutputBytes !== undefined;
				if (!hasCeilings) {
					return await run(name, cap, val, options.signal, meta);
				}
				try {
					return await enforceCeilings(
						(signal) => {
							const promise = Promise.resolve(run(name, cap, val, signal, meta));
							opPromise = promise;
							// Use .then(releaseOnce, releaseOnce) — NOT .finally() — so a post-timeout
							// rejection on `promise` never creates an unhandled rejection, while running
							// before enforceCeilings settles on normal completion/rejection.
							promise.then(releaseOnce, releaseOnce);
							return promise;
						},
						{
							...(cap.guards?.timeoutMs !== undefined ? { timeoutMs: cap.guards.timeoutMs } : {}),
							...(cap.guards?.maxOutputBytes !== undefined ? { maxOutputBytes: cap.guards.maxOutputBytes } : {}),
							...(options.signal ? { signal: options.signal } : {}),
						},
					);
				} catch (error) {
					if (error instanceof GuardError) {
						throw new CallError(error.code, error.message);
					}
					throw error;
				}
			} finally {
				// Release immediately when no underlying promise took ownership (no ceilings,
				// synchronous throw inside `run`, or failure in `onGuardAdmitted`).
				if (!opPromise) {
					releaseOnce();
				}
			}
		};
		return guarded(capability, declared, value, refusal, wrappedRun, hooks);
	};
}

/** Where a customization is drawn: the surface, how its calls run, and who is looking. */
export interface Context extends GatewayHooks {
	surface: Surface;
	perform: Perform;
	/** The viewer's audience (an app role), if the surface has audiences. */
	role(): Promise<string | undefined>;
	/** The render's clock, in ms since the epoch. Default: now. */
	now?: number;
	/** Guard tracker enforcing cooldown, rateLimit, and maxConcurrency across calls. */
	guards?: GuardTracker;
	/** Optional prefix scoping guardTracker keys (e.g. `incognito:<id>` vs `normal:<id>`). */
	guardKeyPrefix?: string;
	/** Optional hook run before `guards.checkGuards` (e.g. hydrating persisted guard timestamps). */
	beforeGuardCheck?: (key: string, guards: CapabilityGuards) => Promise<void> | void;
	/** Optional hook run after `guards.checkGuards` admits a call (e.g. persisting updated timestamps). */
	onGuardAdmitted?: (key: string, guards: CapabilityGuards) => Promise<void> | void;
	/** Host preflight run after schema/userActivation checks and before cooldown/rateLimit mutation. */
	preflight?: (name: string, declared: Capability) => Promise<void>;
	/** Optional Step-5 semantic input validator run before userActivation, preflight, and stateful guards. */
	validateInput?: InputValidator;
	/** Whether an action invocation has browser-verified user activation. */
	userActivated?: boolean;
}

/** An app's page. */
export interface PageContext extends GatewayHooks {
	surface: Surface;
	/** The page's URL, as the browser reports the sender's (never as the page claims). */
	url: string;
	fetch: Fetch;
	/** Credentials mode for app HTTP requests (`'include'` for normal tabs, `'omit'` for private windows). */
	credentials?: RequestCredentials;
	/** Guard tracker enforcing cooldown, rateLimit, and maxConcurrency across calls. */
	guards?: GuardTracker;
	guardKeyPrefix?: string;
	/** Optional hook run before `guards.checkGuards` (e.g. hydrating persisted guard timestamps). */
	beforeGuardCheck?: (key: string, guards: CapabilityGuards) => Promise<void> | void;
	/** Optional hook run after `guards.checkGuards` admits a call (e.g. persisting updated timestamps). */
	onGuardAdmitted?: (key: string, guards: CapabilityGuards) => Promise<void> | void;
	userActivated?: boolean;
}

/** The context of an app's page: calls to the page's origin, and the viewer's role from the app. */
export function pageContext(page: PageContext | Context): Context {
	if ('perform' in page) {
		return page;
	}
	const basePath = appModel(page.surface).app.basePath;
	return {
		surface: page.surface,
		perform: httpPerform(new URL(page.url).origin, page.fetch, basePath, page.credentials),
		role: () => pageRole(page),
		...(page.onDrift ? { onDrift: page.onDrift } : {}),
		...(page.onCall ? { onCall: page.onCall } : {}),
		...(page.guards ? { guards: page.guards } : {}),
		...(page.guardKeyPrefix ? { guardKeyPrefix: page.guardKeyPrefix } : {}),
		...(page.beforeGuardCheck ? { beforeGuardCheck: page.beforeGuardCheck } : {}),
		...(page.onGuardAdmitted ? { onGuardAdmitted: page.onGuardAdmitted } : {}),
		...(page.userActivated !== undefined ? { userActivated: page.userActivated } : {}),
	};
}

export interface MountRender extends Rendered {
	call: Call;
	state: Record<string, unknown>;
}

/** The viewer's app role on a page (read once per render). */
export async function pageRole(page: PageContext): Promise<string | undefined> {
	try {
		const model = appModel(page.surface);
		return await viewerRole(model.viewer, new URL(page.url).origin, page.fetch, model.app.basePath, page.credentials);
	} catch {
		return undefined;
	}
}

/** Renders one mounted customization for the viewer, loading its data through the gateway. */
export async function renderMount(where: PageContext | Context, mount: Mount, state: Record<string, unknown> = {}, role?: string): Promise<MountRender> {
	const ctx = pageContext(where);
	const { installed } = mount;
	const viewer = role ?? (await ctx.role());
	const audience = installed.manifest.audience ?? [];
	const call = gatewayCall(installed, ctx.surface, ctx.perform, ctx, {
		readOnly: mount.preview === true,
		userActivated: false,
		...(ctx.guards ? { guards: ctx.guards } : {}),
		...(ctx.guardKeyPrefix ? { guardKeyPrefix: ctx.guardKeyPrefix } : {}),
		...(ctx.beforeGuardCheck ? { beforeGuardCheck: ctx.beforeGuardCheck } : {}),
		...(ctx.onGuardAdmitted ? { onGuardAdmitted: ctx.onGuardAdmitted } : {}),
		...(ctx.preflight ? { preflight: ctx.preflight } : {}),
		...(ctx.validateInput ? { validateInput: ctx.validateInput } : {}),
	});
	if (audience.length > 0 && (viewer === undefined || !audience.includes(viewer))) {
		return { view: [], actions: [], problems: [], call, state };
	}
	const can = createCan(usableScopes(ctx.surface, viewer, installed.grant ?? []));
	const now = ctx.now ?? Date.now();
	const data: Record<string, unknown> = {};
	const errors: string[] = [];
	for (const [name, source] of Object.entries(installed.build.data)) {
		try {
			data[name] = await call(source.call, evaluate(source.input, { data: {}, slot: mount.props, can, now }) ?? null);
		} catch (error) {
			errors.push(errorMessage(error));
		}
	}
	const drawn = renderA2UI(installed.build, { data, slot: mount.props, can, now }, installed.id, state);
	const rendered = mount.preview ? withoutWrites(drawn) : drawn;
	const notices: ViewNode[] = [];
	if (mount.preview) {
		notices.push({ type: 'notice', tone: 'info', text: 'Preview with your data: it reads, and changes nothing until you approve it on the options page.' });
	}
	if (errors.length > 0) {
		notices.push({ type: 'notice', tone: 'error', text: `Some data could not be loaded. ${errors.join(' ')}` });
	}
	if (rendered.problems.length > 0) {
		notices.push({ type: 'notice', tone: 'error', text: `Some of this could not be drawn. ${rendered.problems.join(' ')}` });
	}
	return { ...rendered, view: [...notices, ...rendered.view], call, state };
}

/** A render with every button that would call a capability taken out; local ones (filters, tabs) stay. */
export function withoutWrites(rendered: Rendered): Rendered {
	const gone = new Set(rendered.actions.filter((a) => a.action).map((a) => a.key));
	const strip = (nodes: ViewNode[]): ViewNode[] =>
		nodes.flatMap((node): ViewNode[] => {
			if (node.type === 'button') {
				return gone.has(node.button.key) ? [] : [node];
			}
			if (node.type === 'group') {
				return [{ ...node, children: strip(node.children) }];
			}
			if (node.type === 'table') {
				return [{ ...node, rows: node.rows.map((row) => ({ ...row, buttons: row.buttons.filter((b) => !gone.has(b.key)) })) }];
			}
			return [node];
		});
	return { ...rendered, view: strip(rendered.view), actions: rendered.actions.map((a) => (a.action ? { ...a, available: false } : a)) };
}

export interface ActResult {
	view: ViewNode[];
	state: Record<string, unknown>;
	notice?: { tone: 'success' | 'error'; text: string };
}

function formatReadActionOutput(capability: string, output: unknown): ViewNode | undefined {
	if (typeof output !== 'object' || output === null || Array.isArray(output)) {
		return undefined;
	}
	const rec = output as Record<string, unknown>;
	const children: ViewNode[] = [];
	if (capability === 'ai.summarize' && typeof rec.summary === 'string') {
		children.push({ type: 'text', variant: 'body', text: rec.summary });
		if (Array.isArray(rec.bullets)) {
			for (const bullet of rec.bullets) {
				if (typeof bullet === 'string' && bullet.trim()) {
					children.push({ type: 'text', variant: 'caption', text: `• ${bullet}` });
				}
			}
		}
	} else if (capability === 'ai.classify' && typeof rec.label === 'string') {
		children.push({ type: 'text', variant: 'body', text: rec.label });
		if (typeof rec.reason === 'string' && rec.reason.trim()) {
			children.push({ type: 'text', variant: 'caption', text: rec.reason });
		}
	} else if (capability === 'ai.extract' && typeof rec.values === 'object' && rec.values !== null && !Array.isArray(rec.values)) {
		for (const [k, v] of Object.entries(rec.values as Record<string, unknown>)) {
			if (typeof v === 'string' && v.trim()) {
				children.push({ type: 'text', variant: 'body', text: `${k}: ${v}` });
			}
		}
	} else if (capability === 'page.context' && typeof rec.title === 'string') {
		children.push({ type: 'text', variant: 'body', text: rec.title });
		if (typeof rec.description === 'string' && rec.description.trim()) {
			children.push({ type: 'text', variant: 'caption', text: rec.description });
		}
	}
	return children.length > 0 ? { type: 'group', kind: 'Card', children } : undefined;
}

/**
 * A click on a button: finds its key in a fresh render (with the state the
 * content script sent back) and runs what it does through the gateway, or
 * computes the next state for a local action. Then renders again.
 */
export async function act(where: PageContext | Context, mount: Mount, key: string, state: Record<string, unknown> = {}): Promise<ActResult> {
	const page = pageContext(where);
	const role = await page.role();
	const before = await renderMount(page, mount, state, role);
	const found = before.actions.find((a) => a.available && a.key === key);
	if (!found) {
		return { view: before.view, state, notice: { tone: 'error', text: 'That action is not available.' } };
	}
	if (found.set) {
		const next = nextState(state, found.set);
		return { view: (await renderMount(page, mount, next, role)).view, state: next };
	}
	const action = found.action!;
	const actionCall = gatewayCall(mount.installed, page.surface, page.perform, page, {
		readOnly: mount.preview === true,
		userActivated: page.userActivated === true,
		...(page.guards ? { guards: page.guards } : {}),
		...(page.guardKeyPrefix ? { guardKeyPrefix: page.guardKeyPrefix } : {}),
		...(page.beforeGuardCheck ? { beforeGuardCheck: page.beforeGuardCheck } : {}),
		...(page.onGuardAdmitted ? { onGuardAdmitted: page.onGuardAdmitted } : {}),
		...(page.preflight ? { preflight: page.preflight } : {}),
		...(page.validateInput ? { validateInput: page.validateInput } : {}),
	});
	let next = state;
	let usedStore = false;
	let lastOutput: unknown;
	let lastCapability = action.capability;
	try {
		if (action.steps && action.steps.length > 0) {
			const stepOutputs: Record<string, unknown> = Object.create(null);
			for (const step of action.steps) {
				const stepInput = resolveStepInput(step.input ?? null, stepOutputs, action.context ?? {});
				const output = await actionCall(step.capability, stepInput);
				lastOutput = output;
				lastCapability = step.capability;
				if (step.as) {
					stepOutputs[step.as] = output;
				}
				if (step.store) {
					next = nextState(next, { target: step.store, value: output ?? null });
					usedStore = true;
				}
			}
		} else {
			lastOutput = await actionCall(action.capability, action.input ?? null);
			if (action.store) {
				next = nextState(next, { target: action.store, value: lastOutput ?? null });
				usedStore = true;
			}
		}
	} catch (error) {
		return { view: before.view, state, notice: { tone: 'error', text: errorMessage(error) } };
	}
	// The data is loaded again whatever `then` says: nothing here keeps a view to update in place.
	const after = await renderMount(page, mount, next, role);
	let view = after.view;
	if (!usedStore && !action.steps && page.surface.capabilities[lastCapability]?.kind === 'read' && lastOutput !== undefined) {
		const card = formatReadActionOutput(lastCapability, lastOutput);
		if (card) {
			view = [...view, card];
		}
	}
	return { view, state: next, notice: { tone: 'success', text: action.notice ?? 'Done.' } };
}
