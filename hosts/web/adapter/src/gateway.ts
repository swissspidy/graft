import {
	compileSchema,
	containsUnsafeKey,
	createGuardTracker,
	createSubscriptionGateway,
	enforceCeilings,
	extractRefs,
	GuardError,
	isLiveDataSource,
	projectToSchema,
	SubscriptionError,
	type Build,
	type Capability,
	type GuardTracker,
	type LiveGateway,
	type SubscriptionGateway,
	type SubscriptionMode,
	type SubscriptionPolicyState,
	type SubscriptionRefusalCode,
	type SubscriptionUpdate,
	type Surface,
	type Unsubscribe,
} from '@swissspidy/graft-core';
import { webA2UIFormat } from './a2ui.ts';
import { validateAndSanitizeInput } from './input-validation.ts';
import { usableWebScopes } from './surface.ts';
import type { WebBroadcastTransport } from './transport.ts';

/**
 * Full 9-step capability gateway for `host: 'web'` with zero-spend AI
 * allowance preflight, output schema projection & drift detection, and WS2
 * `createSubscriptionGateway()` integration with instant live revocation.
 */

export class GatewayRefusalError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly capability: string,
		readonly details?: string[],
		readonly retryAfterMs?: number,
	) {
		super(message);
		this.name = 'GatewayRefusalError';
	}
}

export interface AiAllowance {
	/** Must be explicitly `true` before any AI capability executes (default `false` — zero spend). */
	enabled: boolean;
	/** Maximum AI capability calls permitted under this allowance (default `0`). */
	maxCalls: number;
}

export interface CapabilityHandlerContext {
	capability: string;
	declared: Capability;
	viewerRoles: readonly string[];
	signal?: AbortSignal;
}

export type CapabilityHandler = (input: unknown, ctx: CapabilityHandlerContext) => Promise<unknown> | unknown;

export interface WebGatewayCallRecord {
	customizationId: string;
	capability: string;
	kind: 'read' | 'write' | 'unknown';
	input: unknown;
	output?: unknown;
	outcome: 'ok' | 'refused' | 'failed';
	code?: string;
	message?: string;
}

export interface WebGatewayPolicyUpdate {
	grant?: readonly string[] | null;
	viewerRoles?: readonly string[];
	audience?: readonly string[] | undefined;
	safeMode?: boolean;
	readOnly?: boolean;
	aiAllowance?: AiAllowance;
}

export interface WebGatewayOptions {
	customizationId: string;
	build: Build;
	surface: Surface;
	audience?: readonly string[];
	grant: readonly string[] | null;
	viewerRoles?: readonly string[];
	safeMode?: boolean;
	readOnly?: boolean;
	/** Default user activation flag when not overridden per call. */
	userActivated?: boolean;
	aiAllowance?: AiAllowance;
	/** Shared AI usage counter across slots on the same host. */
	aiUsage?: {
		getCount(): number;
		increment(): void;
	};
	handlers: Record<string, CapabilityHandler>;
	guards?: GuardTracker;
	transport?: WebBroadcastTransport;
	now?: () => number;
	onCall?(record: WebGatewayCallRecord): void;
	onRefusal?(record: { capability: string; code: string; message: string }): void;
	onDrift?(capability: string, details: string[]): void;
}

export interface WebGatewayCallOptions {
	userActivated?: boolean;
	signal?: AbortSignal;
}

export interface WebLiveGateway extends LiveGateway {
	call(capability: string, input: unknown, callOptions?: WebGatewayCallOptions): Promise<unknown>;
	subscribe(
		capability: string,
		input: unknown,
		onUpdate: (update: SubscriptionUpdate) => void,
		options?: { mode?: SubscriptionMode; initialData?: unknown },
	): Promise<Unsubscribe>;
	updatePolicy(next: WebGatewayPolicyUpdate): void;
	activeSubscriptions(capability?: string): number;
	dispose(): void;
}



function formatSchemaErrors(errors: Array<{ instancePath: string; message?: string }> | null | undefined): string[] {
	if (!errors || errors.length === 0) {
		return ['Value does not match declared schema.'];
	}
	return errors.map((e) => `${e.instancePath || '/'}: ${e.message ?? 'invalid value'}`);
}

/** Returns true when a capability is AI-billed and subject to zero-spend AI allowance gating. */
export function isAiCapability(name: string, declared: Capability | undefined): boolean {
	if (!declared) {
		return false;
	}
	if ((declared.binding as { ai?: unknown } | undefined)?.ai === true) {
		return true;
	}
	return name.startsWith('ai.');
}

/**
 * Creates a security-enforcing capability + live-subscription gateway for one
 * customization mounted on a `host: 'web'` surface.
 */
export function createWebGateway(options: WebGatewayOptions): WebLiveGateway {
	// Step 1 foundation: compute live refs directly from build content (never trust build.refs).
	const liveRefs = extractRefs(options.build, options.surface, webA2UIFormat);
	const allowedCapabilities = new Set(liveRefs.capabilities);
	const subscribedCapabilities = new Set<string>(liveRefs.subscriptions ?? []);
	for (const source of Object.values(options.build.data)) {
		if (isLiveDataSource(source)) {
			subscribedCapabilities.add(source.call);
		}
	}
	const guards = options.guards ?? createGuardTracker({ now: options.now });

	let grant: readonly string[] | null = options.grant;
	let viewerRoles: readonly string[] = options.viewerRoles ? [...options.viewerRoles] : [];
	let audience: readonly string[] | undefined = options.audience ? [...options.audience] : undefined;
	let safeMode = options.safeMode === true;
	let readOnly = options.readOnly === true;
	let aiAllowance: AiAllowance = options.aiAllowance ?? { enabled: false, maxCalls: 0 };
	let localAiCount = 0;

	const getAiCount = (): number => (options.aiUsage ? options.aiUsage.getCount() : localAiCount);
	const incrementAiCount = (): void => {
		if (options.aiUsage) {
			options.aiUsage.increment();
		} else {
			localAiCount += 1;
		}
	};

	const effectiveGrantForViewer = (): string[] | null => {
		if (grant === null) {
			return null;
		}
		const usable = usableWebScopes(options.surface, viewerRoles, grant, [...grant]);
		return grant.filter((scope) => usable[scope] === true);
	};

	const viewerInAudience = (): boolean => {
		if (!audience || audience.length === 0) {
			return true;
		}
		return viewerRoles.some((role) => audience!.includes(role));
	};

	const buildSubscriptionPolicy = (): SubscriptionPolicyState => {
		const inAudience = viewerInAudience();
		return {
			grant: inAudience ? effectiveGrantForViewer() : null,
			viewerRoles: inAudience ? [...viewerRoles] : [],
			safeMode,
			readOnly,
		};
	};

	const refuseSubscription = (
		capability: string,
		code: SubscriptionRefusalCode,
		message: string,
		details?: string[],
	): SubscriptionError => {
		try {
			options.onRefusal?.({ capability, code, message });
		} catch {
			// Isolate observability callbacks.
		}
		return new SubscriptionError(code, message, details);
	};

	const recordRefusal = (
		capability: string,
		kind: 'read' | 'write' | 'unknown',
		input: unknown,
		code: string,
		message: string,
		details?: string[],
		retryAfterMs?: number,
	): GatewayRefusalError => {
		const err = new GatewayRefusalError(code, message, capability, details, retryAfterMs);
		try {
			options.onRefusal?.({ capability, code, message });
		} catch {
			// Isolate observability callbacks.
		}
		try {
			options.onCall?.({
				customizationId: options.customizationId,
				capability,
				kind,
				input,
				outcome: 'refused',
				code,
				message,
			});
		} catch {
			// Isolate observability callbacks.
		}
		return err;
	};

	const subscriptionGateway: SubscriptionGateway | undefined = options.transport
		? createSubscriptionGateway({
				build: options.build,
				surface: options.surface,
				format: webA2UIFormat,
				policy: buildSubscriptionPolicy(),
				transport: options.transport.subscriptionTransport,
				now: options.now,
				onRefusal: (rec) => {
					options.onRefusal?.({ capability: rec.capability, code: rec.code, message: rec.message });
				},
				onDrift: (cap, details) => {
					options.onDrift?.(cap, details);
				},
			})
		: undefined;

	let disposed = false;

	const call = async (capability: string, rawInput: unknown, callOptions?: WebGatewayCallOptions): Promise<unknown> => {
		const declared = Object.hasOwn(options.surface.capabilities, capability)
			? options.surface.capabilities[capability]
			: undefined;
		const kind = declared?.kind ?? 'unknown';

		if (disposed) {
			throw recordRefusal(
				capability,
				kind,
				rawInput,
				'graft_not_granted',
				'This gateway has been disposed; capability calls are refused.',
			);
		}

		// Safe mode hard stop
		if (safeMode) {
			throw recordRefusal(capability, kind, rawInput, 'graft_safe_mode', 'Safe mode is enabled; capability calls are refused.');
		}

		// Step 1: live extractRefs() check
		if (!declared || !allowedCapabilities.has(capability)) {
			throw recordRefusal(
				capability,
				kind,
				rawInput,
				'graft_capability_not_in_build',
				`This customization does not use "${capability}".`,
			);
		}

		// Step 2: previewable guard (before scopes)
		if (readOnly && declared.guards?.previewable === false) {
			throw recordRefusal(
				capability,
				kind,
				rawInput,
				'graft_preview_not_allowed',
				`"${capability}" cannot be called during a preview.`,
			);
		}

		// Step 3: preview read-only guard
		if (readOnly && declared.kind !== 'read') {
			throw recordRefusal(
				capability,
				kind,
				rawInput,
				'graft_preview_read_only',
				'This is a preview: write capabilities cannot execute until approved.',
			);
		}

		// Step 4: viewer audience + granted scopes + role-to-scope check
		if (!viewerInAudience()) {
			throw recordRefusal(
				capability,
				kind,
				rawInput,
				'graft_audience_denied',
				`Viewer role(s) are not permitted for this customization audience.`,
			);
		}
		const effectiveScopes = effectiveGrantForViewer();
		if (effectiveScopes === null || !declared.scopes.every((scope) => effectiveScopes.includes(scope))) {
			throw recordRefusal(
				capability,
				kind,
				rawInput,
				'graft_not_granted',
				`"${capability}" requires permission scope(s) not granted to this customization or viewer role.`,
			);
		}

		// Step 5: strict pre-sanitization validation (+ prototype safety) BEFORE undefined stripping & JSON Schema
		const sanitized = validateAndSanitizeInput(rawInput);
		if (!sanitized.ok) {
			throw recordRefusal(
				capability,
				kind,
				undefined,
				'graft_invalid_input',
				`Invalid input for "${capability}": ${sanitized.message}`,
			);
		}
		const value = sanitized.value;
		if (containsUnsafeKey(value)) {
			throw recordRefusal(
				capability,
				kind,
				value,
				'graft_invalid_input',
				`Input for "${capability}" contains an unsafe property name.`,
			);
		}
		const validateInput = compileSchema(declared.input as object | boolean);
		if (!validateInput(value)) {
			const details = formatSchemaErrors(validateInput.errors);
			throw recordRefusal(
				capability,
				kind,
				value,
				'graft_invalid_input',
				`Invalid input for "${capability}": ${details[0]}`,
				details,
			);
		}

		// Step 6: userActivation guard
		const userActivated = callOptions?.userActivated ?? options.userActivated ?? false;
		if (declared.guards?.userActivation === true && !userActivated) {
			throw recordRefusal(
				capability,
				kind,
				value,
				'graft_user_activation_required',
				`"${capability}" requires a direct user click or gesture.`,
			);
		}

		// Step 7: AI allowance preflight (checked BEFORE mutating cooldown/rateLimit/concurrency!)
		const aiBilled = isAiCapability(capability, declared);
		if (aiBilled) {
			if (!aiAllowance.enabled) {
				throw recordRefusal(
					capability,
					kind,
					value,
					'graft_ai_not_configured',
					`AI capability "${capability}" is disabled (zero-spend default). Explicitly enable AI allowance to run it.`,
				);
			}
			const maxCalls = Number.isFinite(aiAllowance.maxCalls) ? Math.max(0, Math.floor(aiAllowance.maxCalls)) : 0;
			if (getAiCount() >= maxCalls) {
				throw recordRefusal(
					capability,
					kind,
					value,
					'graft_ai_budget_exceeded',
					`AI call allowance exceeded (${maxCalls} call(s) maximum).`,
				);
			}
		}

		// Step 8: Stateful guards (concurrency, cooldown, rate limit) via core GuardTracker
		const guardKey = `${options.customizationId}:${capability}`;
		let acquiredConcurrency = false;
		if (declared.guards) {
			const blocked = guards.checkGuards(guardKey, declared.guards, {
				userActivated,
				readOnly,
			});
			if (blocked) {
				throw recordRefusal(
					capability,
					kind,
					value,
					blocked.code,
					blocked.message,
					undefined,
					blocked.retryAfterMs,
				);
			}
			acquiredConcurrency = declared.guards.maxConcurrency !== undefined;
		}

		let released = false;
		const releaseOnce = () => {
			if (acquiredConcurrency && !released) {
				released = true;
				guards.releaseConcurrency(guardKey);
			}
		};

		const handler = Object.hasOwn(options.handlers, capability) ? options.handlers[capability] : undefined;
		if (!handler) {
			releaseOnce();
			const err = new GatewayRefusalError(
				'host_handler_missing',
				`No handler is registered for capability "${capability}".`,
				capability,
			);
			options.onCall?.({
				customizationId: options.customizationId,
				capability,
				kind,
				input: value,
				outcome: 'failed',
				code: err.code,
				message: err.message,
			});
			throw err;
		}

		// Count AI call once admitted past all guards
		if (aiBilled) {
			incrementAiCount();
		}

		// Step 9: Runtime ceilings (`timeoutMs`, `maxOutputBytes`) + output schema projection/drift
		let opPromise: Promise<unknown> | undefined;
		try {
			const invokeHandler = async (signal?: AbortSignal): Promise<unknown> => {
				return handler(value, {
					capability,
					declared,
					viewerRoles,
					signal,
				});
			};

			const hasCeilings =
				declared.guards?.timeoutMs !== undefined || declared.guards?.maxOutputBytes !== undefined;

			let rawOutput: unknown;
			if (!hasCeilings) {
				rawOutput = await invokeHandler(callOptions?.signal);
			} else {
				try {
					rawOutput = await enforceCeilings(
						(signal) => {
							const p = Promise.resolve(invokeHandler(signal));
							opPromise = p;
							p.then(releaseOnce, releaseOnce);
							return p;
						},
						{
							...(declared.guards?.timeoutMs !== undefined ? { timeoutMs: declared.guards.timeoutMs } : {}),
							...(declared.guards?.maxOutputBytes !== undefined ? { maxOutputBytes: declared.guards.maxOutputBytes } : {}),
							...(callOptions?.signal ? { signal: callOptions.signal } : {}),
						},
					);
				} catch (error) {
					if (error instanceof GuardError) {
						throw recordRefusal(capability, kind, value, error.code, error.message, undefined, error.retryAfterMs);
					}
					throw error;
				}
			}

			// Project output to declared schema and verify against drift
			const projected = projectToSchema(declared.output, rawOutput);
			const validateOutput = compileSchema(declared.output as object | boolean);
			if (!validateOutput(projected)) {
				const details = formatSchemaErrors(validateOutput.errors);
				options.onDrift?.(capability, details);
				throw recordRefusal(
					capability,
					kind,
					value,
					'graft_drift',
					`Capability "${capability}" output violated declared schema: ${details[0]}`,
					details,
				);
			}

			// Keep subscription gateway's patch base in sync with latest projected read
			if (subscriptionGateway && declared.kind === 'read' && declared.subscription) {
				try {
					subscriptionGateway.seedValue(capability, value, projected);
				} catch {
					// Ignore non-seedable shapes.
				}
			}

			try {
				options.onCall?.({
					customizationId: options.customizationId,
					capability,
					kind,
					input: value,
					output: projected,
					outcome: 'ok',
				});
			} catch {
				// Isolate observer failures so a completed capability call is never reported as failed.
			}

			return projected;
		} catch (error) {
			if (!(error instanceof GatewayRefusalError)) {
				const message = error instanceof Error ? error.message : String(error);
				try {
					options.onCall?.({
						customizationId: options.customizationId,
						capability,
						kind,
						input: value,
						outcome: 'failed',
						code: 'host_error',
						message,
					});
				} catch {
					// Isolate observer failures.
				}
			}
			throw error;
		} finally {
			if (!opPromise) {
				releaseOnce();
			}
		}
	};

	const subscribe = async (
		capability: string,
		input: unknown,
		onUpdate: (update: SubscriptionUpdate) => void,
		subOptions?: { mode?: SubscriptionMode; initialData?: unknown },
	): Promise<Unsubscribe> => {
		if (disposed) {
			throw refuseSubscription(capability, 'graft_not_granted', 'This gateway has been disposed; live subscriptions are refused.');
		}
		if (!subscriptionGateway) {
			throw new SubscriptionError(
				'graft_not_subscribable',
				`No live subscription transport is configured for "${capability}".`,
			);
		}

		// Policy preconditions MUST run BEFORE touching `input` (avoiding premature getter invocation).
		if (safeMode) {
			throw refuseSubscription(capability, 'graft_safe_mode', 'Safe mode is enabled; live subscriptions are refused.');
		}
		if (!viewerInAudience()) {
			throw refuseSubscription(capability, 'graft_not_allowed', 'Viewer is not in the customization audience.');
		}
		const declared = Object.hasOwn(options.surface.capabilities, capability)
			? options.surface.capabilities[capability]
			: undefined;
		if (!declared || !allowedCapabilities.has(capability)) {
			throw refuseSubscription(
				capability,
				'graft_capability_not_in_build',
				`Capability "${capability}" is not used by this build.`,
			);
		}
		if (!subscribedCapabilities.has(capability)) {
			throw refuseSubscription(
				capability,
				'graft_subscription_not_in_build',
				`Capability "${capability}" is not subscribed to by any live data source in this build.`,
			);
		}
		if (declared.kind !== 'read' || !declared.subscription) {
			throw refuseSubscription(
				capability,
				'graft_not_subscribable',
				`Capability "${capability}" does not support live subscriptions.`,
			);
		}
		if (declared.guards?.userActivation === true) {
			throw refuseSubscription(
				capability,
				'graft_user_activation_required',
				`Capability "${capability}" requires user activation and cannot be subscribed to.`,
			);
		}
		if (readOnly && declared.guards?.previewable === false) {
			throw refuseSubscription(
				capability,
				'graft_preview_not_allowed',
				`Capability "${capability}" cannot be subscribed to during preview.`,
			);
		}
		if (subOptions?.mode !== undefined && !declared.subscription.modes.includes(subOptions.mode)) {
			throw refuseSubscription(
				capability,
				'graft_subscription_mode_unsupported',
				`Subscription mode "${subOptions.mode}" is not supported by "${capability}".`,
			);
		}
		const effectiveScopes = effectiveGrantForViewer();
		if (effectiveScopes === null || !declared.scopes.every((scope) => effectiveScopes.includes(scope))) {
			throw refuseSubscription(
				capability,
				'graft_not_granted',
				`Missing required permission scope(s) to subscribe to "${capability}".`,
			);
		}

		// Strictly sanitize input & optional initialData BEFORE forwarding to subscriptionGateway.
		const normalizedInput = input === undefined ? {} : input;
		const sanitized = validateAndSanitizeInput(normalizedInput);
		if (!sanitized.ok) {
			throw refuseSubscription(
				capability,
				'graft_invalid_input',
				`Invalid subscription input for "${capability}": ${sanitized.message}`,
			);
		}
		let sanitizedSubOptions = subOptions;
		if (subOptions?.initialData !== undefined) {
			const sanitizedInitial = validateAndSanitizeInput(subOptions.initialData);
			if (!sanitizedInitial.ok) {
				throw refuseSubscription(
					capability,
					'graft_invalid_input',
					`Invalid initial subscription data for "${capability}": ${sanitizedInitial.message}`,
				);
			}
			sanitizedSubOptions = { ...subOptions, initialData: sanitizedInitial.value };
		}

		return subscriptionGateway.subscribe(
			capability,
			sanitized.value,
			{
				onEvent(event) {
					onUpdate(event);
				},
				onRevoke(revocation) {
					if (!safeMode && !viewerInAudience() && revocation.reason === 'grant_revoked') {
						onUpdate({
							type: 'revoked',
							code: 'graft_not_allowed',
							reason: 'audience_changed',
							message: 'Viewer is no longer in the customization audience; live subscription revoked.',
						});
						return;
					}
					onUpdate({
						type: 'revoked',
						code: revocation.code,
						reason: revocation.reason,
						message: revocation.message,
					});
				},
			},
			sanitizedSubOptions,
		);
	};

	const updatePolicy = (next: WebGatewayPolicyUpdate): void => {
		if (disposed) {
			return;
		}
		if (Object.hasOwn(next, 'grant')) {
			grant = next.grant ?? null;
		}
		if (Object.hasOwn(next, 'viewerRoles')) {
			viewerRoles = next.viewerRoles ? [...next.viewerRoles] : [];
		}
		if (Object.hasOwn(next, 'audience')) {
			audience = next.audience ? [...next.audience] : undefined;
		}
		if (Object.hasOwn(next, 'safeMode')) {
			safeMode = next.safeMode === true;
		}
		if (Object.hasOwn(next, 'readOnly')) {
			readOnly = next.readOnly === true;
		}
		if (Object.hasOwn(next, 'aiAllowance') && next.aiAllowance !== undefined) {
			aiAllowance = { ...next.aiAllowance };
		}
		subscriptionGateway?.updatePolicy(buildSubscriptionPolicy());
	};

	return {
		call,
		subscribe,
		updatePolicy,
		activeSubscriptions: (capability?: string) => subscriptionGateway?.activeCount(capability) ?? 0,
		dispose: () => {
			disposed = true;
			grant = null;
			subscriptionGateway?.dispose();
		},
	};
}
