import { containsUnsafeKey, projectToSchema } from '../bridge/invoke.ts';
import { UNSAFE_KEYS } from '../build/expressions.ts';
import type { UiFormat } from '../build/format.ts';
import { extractRefs } from '../build/refs.ts';
import {
	applySubscriptionPatchDetailed,
	isLiveDataSource,
	SUBSCRIPTION_MODES,
	validateAndCloneJson,
	type SubscriptionEvent,
	type SubscriptionInvalidateEvent,
	type SubscriptionPatchEvent,
	type SubscriptionRevocation,
	type Unsubscribe,
} from '../build/subscriptions.ts';
import type { Build } from '../build/types.ts';
import { compileSchema } from '../schema.ts';
import { canonicalJson } from '../surface/hash.ts';
import type { Capability, SubscriptionMode, Surface } from '../surface/types.ts';
import { createGuardTracker } from './guards.ts';

/**
 * Core capability subscription gateway enforcing Graft's security invariants
 * on live read subscriptions: safe mode, viewer audience, recomputed build
 * refs, granted scopes, input validation, subscriber caps, output schema
 * projection & drift detection, byte ceilings, cadence/rate limits, and
 * immediate async-race-safe live revocation.
 */

export const SUBSCRIPTION_REFUSAL_CODES = [
	'graft_safe_mode',
	'graft_not_allowed',
	'graft_capability_not_in_build',
	'graft_subscription_not_in_build',
	'graft_not_subscribable',
	'graft_subscription_mode_unsupported',
	'graft_user_activation_required',
	'graft_preview_not_allowed',
	'graft_not_granted',
	'graft_invalid_input',
	'graft_subscriber_limit',
	'graft_cooldown',
	'graft_rate_limited',
	'graft_output_too_large',
	'graft_drift',
	'graft_subscription_revoked',
] as const;

export type SubscriptionRefusalCode = (typeof SUBSCRIPTION_REFUSAL_CODES)[number];

export class SubscriptionError extends Error {
	constructor(
		readonly code: SubscriptionRefusalCode,
		message: string,
		readonly details?: string[],
	) {
		super(message);
		this.name = 'SubscriptionError';
	}
}

export interface SubscriptionPolicyState {
	grant: readonly string[] | null;
	viewerRoles?: readonly string[];
	safeMode?: boolean;
	readOnly?: boolean;
}

export type SubscriptionTransport = (
	capability: string,
	input: unknown,
	push: (event: SubscriptionEvent) => void,
) => Unsubscribe | Promise<Unsubscribe>;

export interface SubscriptionCallbacks {
	onEvent(event: SubscriptionEvent): void;
	onRevoke?(revocation: SubscriptionRevocation): void;
	onError?(error: SubscriptionError): void;
}

export interface SubscriptionGatewayOptions {
	build: Build;
	surface: Surface;
	format: UiFormat;
	audience?: readonly string[];
	policy: SubscriptionPolicyState;
	transport: SubscriptionTransport;
	now?: () => number;
	onRefusal?(record: { capability: string; code: SubscriptionRefusalCode; message: string }): void;
	onDrift?(capability: string, details: string[]): void;
}

export interface SubscriptionGateway {
	subscribe(
		capability: string,
		input: unknown,
		callbacks: SubscriptionCallbacks,
		options?: { mode?: SubscriptionMode; initialData?: unknown },
	): Promise<Unsubscribe>;
	/** Seed/sync the latest projected read value so subsequent `patch` events have an authoritative base. */
	seedValue(capability: string, input: unknown, value: unknown): void;
	/** Re-evaluates all active subscriptions immediately; revokes and tears down any that fail policy checks. */
	updatePolicy(next: Partial<SubscriptionPolicyState>): void;
	activeCount(capability?: string): number;
	dispose(): void;
}

const encoder = new TextEncoder();

function measureOutputBytes(value: unknown, maxOutputBytes?: number): number {
	if (value === undefined) {
		return 0;
	}
	if (typeof value === 'string') {
		if (maxOutputBytes !== undefined && value.length > maxOutputBytes) {
			return value.length;
		}
		return encoder.encode(value).byteLength;
	}
	const serialized = JSON.stringify(value);
	if (serialized === undefined) {
		return 0;
	}
	if (maxOutputBytes !== undefined && serialized.length > maxOutputBytes) {
		return serialized.length;
	}
	return encoder.encode(serialized).byteLength;
}

function formatSchemaErrors(errors: Array<{ instancePath: string; message?: string }> | null | undefined): string[] {
	if (!errors || errors.length === 0) {
		return ['Output does not match the capability schema.'];
	}
	return errors.map((e) => `${e.instancePath || '/'}: ${e.message ?? 'invalid value'}`);
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		return false;
	}
	if (ArrayBuffer.isView(value)) {
		return false;
	}
	try {
		return Object.prototype.toString.call(value) === '[object Object]';
	} catch {
		return false;
	}
};

function hasUnsafeOwnKey(obj: object): boolean {
	for (const key of Object.getOwnPropertyNames(obj)) {
		if (UNSAFE_KEYS.has(key)) {
			return true;
		}
	}
	return false;
}

/**
 * Validates, projects, and ceiling-checks a single pushed subscription event
 * against a capability's declared output schema and allowed modes.
 * Shared by `createSubscriptionGateway()` and the verifier's `{ push }` step.
 */
export function processSubscriptionEvent(
	declared: Capability,
	currentValue: unknown,
	event: SubscriptionEvent,
	options?: { allowedModes?: readonly SubscriptionMode[]; maxOutputBytes?: number },
): { ok: true; event: SubscriptionEvent; nextValue: unknown } | { ok: false; error: SubscriptionError } {
	if (!isPlainRecord(event) || hasUnsafeOwnKey(event) || typeof event.type !== 'string' || !SUBSCRIPTION_MODES.includes(event.type as SubscriptionMode)) {
		return {
			ok: false,
			error: new SubscriptionError('graft_drift', 'Pushed subscription event has an invalid or unsupported type.', ['Invalid subscription event object.']),
		};
	}

	const eventType = event.type as SubscriptionMode;
	const allowedModes = options?.allowedModes ?? declared.subscription?.modes ?? SUBSCRIPTION_MODES;
	if (!allowedModes.includes(eventType)) {
		return {
			ok: false,
			error: new SubscriptionError(
				'graft_subscription_mode_unsupported',
				`Subscription event mode "${eventType}" is not allowed for this subscription.`,
			),
		};
	}

	if (containsUnsafeKey(event)) {
		return {
			ok: false,
			error: new SubscriptionError('graft_drift', 'Pushed subscription event contains an unsafe key or invalid object graph.', [
				'Subscription event contains an unsafe prototype key or invalid object graph.',
			]),
		};
	}

	let seq: number | undefined;
	if (Object.hasOwn(event, 'seq') && event.seq !== undefined) {
		if (typeof event.seq !== 'number' || !Number.isFinite(event.seq)) {
			return {
				ok: false,
				error: new SubscriptionError('graft_drift', 'Pushed subscription event has an invalid sequence number.', [
					'Subscription event seq must be a finite number.',
				]),
			};
		}
		seq = event.seq;
	}

	const maxOutputBytes = options?.maxOutputBytes ?? declared.guards?.maxOutputBytes;

	if (eventType === 'invalidate') {
		let reason: string | undefined;
		if (Object.hasOwn(event, 'reason') && event.reason !== undefined) {
			if (typeof event.reason !== 'string') {
				return {
					ok: false,
					error: new SubscriptionError('graft_drift', 'Pushed invalidate event has a non-string reason.', [
						'Invalidate event reason must be a string.',
					]),
				};
			}
			reason = event.reason;
		}
		const cleanEvent: SubscriptionInvalidateEvent = {
			type: 'invalidate',
			...(reason !== undefined ? { reason } : {}),
			...(seq !== undefined ? { seq } : {}),
		};
		if (maxOutputBytes !== undefined) {
			const bytes = measureOutputBytes(cleanEvent, maxOutputBytes);
			if (bytes > maxOutputBytes) {
				return {
					ok: false,
					error: new SubscriptionError(
						'graft_output_too_large',
						`Pushed invalidate event (${bytes} bytes) exceeded the ${maxOutputBytes}-byte limit.`,
					),
				};
			}
		}
		return { ok: true, event: cleanEvent, nextValue: currentValue };
	}

	const validateOutput = compileSchema(declared.output as object | boolean);

	if (eventType === 'snapshot') {
		const validatedData = validateAndCloneJson((event as { data?: unknown }).data);
		if (!validatedData.ok) {
			return {
				ok: false,
				error: new SubscriptionError('graft_drift', `Pushed snapshot is not a valid JSON value: ${validatedData.message}`, [
					validatedData.message,
				]),
			};
		}
		const projected = projectToSchema(declared.output, validatedData.value);
		if (!validateOutput(projected)) {
			const details = formatSchemaErrors(validateOutput.errors);
			return {
				ok: false,
				error: new SubscriptionError('graft_drift', `Pushed snapshot violated capability output schema: ${details[0]}`, details),
			};
		}
		if (maxOutputBytes !== undefined) {
			const bytes = measureOutputBytes(projected, maxOutputBytes);
			if (bytes > maxOutputBytes) {
				return {
					ok: false,
					error: new SubscriptionError(
						'graft_output_too_large',
						`Pushed snapshot (${bytes} bytes) exceeded the ${maxOutputBytes}-byte limit.`,
					),
				};
			}
		}
		const deliveredData = validateAndCloneJson(projected);
		if (!deliveredData.ok) {
			return {
				ok: false,
				error: new SubscriptionError('graft_drift', `Projected snapshot is not a valid JSON value: ${deliveredData.message}`, [
					deliveredData.message,
				]),
			};
		}
		return {
			ok: true,
			event: {
				type: 'snapshot',
				data: deliveredData.value,
				...(seq !== undefined ? { seq } : {}),
			},
			nextValue: projected,
		};
	}

	// eventType === 'patch'
	const rawOps = (event as { ops?: unknown }).ops;
	if (currentValue === undefined) {
		const first = Array.isArray(rawOps) ? (rawOps[0] as unknown) : undefined;
		if (!isPlainRecord(first) || (first.op !== 'add' && first.op !== 'replace') || first.path !== '') {
			return {
				ok: false,
				error: new SubscriptionError('graft_drift', 'Cannot apply pushed patch without an initial snapshot or root replacement.', [
					'Patch arrived with no initial value and no root replacement.',
				]),
			};
		}
	}

	let strippedAnyStep = false;
	const patched = applySubscriptionPatchDetailed(currentValue, rawOps as SubscriptionPatchEvent['ops'], (stepDoc) => {
		if (!strippedAnyStep) {
			const stepProjected = projectToSchema(declared.output, stepDoc);
			if (canonicalJson(stepDoc) !== canonicalJson(stepProjected) || !validateOutput(stepProjected)) {
				strippedAnyStep = true;
			}
		}
	});
	if (!patched.ok) {
		return {
			ok: false,
			error: new SubscriptionError('graft_drift', `Pushed patch failed to apply: ${patched.message}`, [patched.message]),
		};
	}

	const projected = projectToSchema(declared.output, patched.value);
	if (!validateOutput(projected)) {
		const details = formatSchemaErrors(validateOutput.errors);
		return {
			ok: false,
			error: new SubscriptionError('graft_drift', `Patched output violated capability output schema: ${details[0]}`, details),
		};
	}

	const cleanPatchEvent: SubscriptionPatchEvent = {
		type: 'patch',
		ops: patched.sanitizedOps,
		...(seq !== undefined ? { seq } : {}),
	};

	if (maxOutputBytes !== undefined) {
		const projectedBytes = measureOutputBytes(projected, maxOutputBytes);
		if (projectedBytes > maxOutputBytes) {
			return {
				ok: false,
				error: new SubscriptionError(
					'graft_output_too_large',
					`Patched output (${projectedBytes} bytes) exceeded the ${maxOutputBytes}-byte limit.`,
				),
			};
		}
		const patchEventBytes = measureOutputBytes(cleanPatchEvent, maxOutputBytes);
		if (patchEventBytes > maxOutputBytes) {
			return {
				ok: false,
				error: new SubscriptionError(
					'graft_output_too_large',
					`Pushed patch event (${patchEventBytes} bytes) exceeded the ${maxOutputBytes}-byte limit.`,
				),
			};
		}
	}

	if (strippedAnyStep || canonicalJson(patched.value) !== canonicalJson(projected)) {
		if (allowedModes.includes('snapshot')) {
			const deliveredData = validateAndCloneJson(projected);
			if (!deliveredData.ok) {
				return {
					ok: false,
					error: new SubscriptionError('graft_drift', `Projected snapshot is not a valid JSON value: ${deliveredData.message}`, [
						deliveredData.message,
					]),
				};
			}
			return {
				ok: true,
				event: {
					type: 'snapshot',
					data: deliveredData.value,
					...(seq !== undefined ? { seq } : {}),
				},
				nextValue: projected,
			};
		}
		return {
			ok: false,
			error: new SubscriptionError(
				'graft_drift',
				'Patched output contained undeclared or schema-invalid intermediate values and snapshot fallback is not allowed.',
				['Patched output contained undeclared or schema-invalid intermediate values that could not be projected without snapshot mode.'],
			),
		};
	}

	return { ok: true, event: cleanPatchEvent, nextValue: projected };
}

interface ActiveEntry {
	id: number;
	capability: string;
	declared: Capability;
	inputKey: string;
	guardKey: string;
	currentValue: unknown;
	patchDesynced: boolean;
	closed: boolean;
	cleanup: Unsubscribe | undefined;
	close(revocation?: SubscriptionRevocation): void;
}

/**
 * Creates a security-enforcing subscription gateway for one build on one surface.
 */
export function createSubscriptionGateway(options: SubscriptionGatewayOptions): SubscriptionGateway {
	const refs = extractRefs(options.build, options.surface, options.format);
	const subscribedCapabilities = new Set<string>(refs.subscriptions ?? []);
	for (const source of Object.values(options.build.data)) {
		if (isLiveDataSource(source)) {
			subscribedCapabilities.add(source.call);
		}
	}

	const policy: SubscriptionPolicyState = {
		grant: options.policy.grant,
		viewerRoles: options.policy.viewerRoles,
		safeMode: options.policy.safeMode,
		readOnly: options.policy.readOnly,
	};

	const guards = createGuardTracker({ now: options.now });
	const active = new Map<number, ActiveEntry>();
	let nextId = 1;

	const viewerAllowed = (roles: readonly string[] | undefined): boolean => {
		const audience = options.audience;
		if (!audience || audience.length === 0) {
			return true;
		}
		if (!roles || roles.length === 0) {
			return false;
		}
		return roles.some((role) => audience.includes(role));
	};

	const isPolicyPermittedFor = (declared: Capability): boolean => {
		if (policy.safeMode === true) {
			return false;
		}
		if (!viewerAllowed(policy.viewerRoles)) {
			return false;
		}
		if (policy.grant === null || !declared.scopes.every((scope) => policy.grant!.includes(scope))) {
			return false;
		}
		if (policy.readOnly === true && declared.guards?.previewable === false) {
			return false;
		}
		return true;
	};

	const refuse = (capability: string, code: SubscriptionRefusalCode, message: string, details?: string[]): SubscriptionError => {
		options.onRefusal?.({ capability, code, message });
		return new SubscriptionError(code, message, details);
	};

	const activeCountFor = (capability?: string): number => {
		if (capability === undefined) {
			return active.size;
		}
		let count = 0;
		for (const entry of active.values()) {
			if (entry.capability === capability) {
				count += 1;
			}
		}
		return count;
	};

	const subscribe = async (
		capability: string,
		input: unknown,
		callbacks: SubscriptionCallbacks,
		subscribeOptions?: { mode?: SubscriptionMode; initialData?: unknown },
	): Promise<Unsubscribe> => {
		if (policy.safeMode === true) {
			throw refuse(capability, 'graft_safe_mode', 'Safe mode is enabled; live subscriptions are refused.');
		}
		if (!viewerAllowed(policy.viewerRoles)) {
			throw refuse(capability, 'graft_not_allowed', 'Viewer is not in the customization audience.');
		}

		const declared = Object.hasOwn(options.surface.capabilities, capability) ? options.surface.capabilities[capability] : undefined;
		if (!declared || !refs.capabilities.includes(capability)) {
			throw refuse(capability, 'graft_capability_not_in_build', `Capability "${capability}" is not used by this build.`);
		}
		if (!subscribedCapabilities.has(capability)) {
			throw refuse(capability, 'graft_subscription_not_in_build', `Capability "${capability}" is not subscribed to by any live data source in this build.`);
		}
		if (declared.kind !== 'read' || !declared.subscription) {
			throw refuse(capability, 'graft_not_subscribable', `Capability "${capability}" does not support live subscriptions.`);
		}
		if (declared.guards?.userActivation === true) {
			throw refuse(capability, 'graft_user_activation_required', `Capability "${capability}" requires user activation and cannot be subscribed to.`);
		}
		if (policy.readOnly === true && declared.guards?.previewable === false) {
			throw refuse(capability, 'graft_preview_not_allowed', `Capability "${capability}" cannot be subscribed to during preview.`);
		}
		if (subscribeOptions?.mode !== undefined && !declared.subscription.modes.includes(subscribeOptions.mode)) {
			throw refuse(
				capability,
				'graft_subscription_mode_unsupported',
				`Subscription mode "${subscribeOptions.mode}" is not supported by "${capability}".`,
			);
		}
		if (policy.grant === null || !declared.scopes.every((scope) => policy.grant!.includes(scope))) {
			throw refuse(capability, 'graft_not_granted', `Missing required permission scope(s) to subscribe to "${capability}".`);
		}

		let safeInput: unknown = undefined;
		if (input !== undefined) {
			const clonedInput = validateAndCloneJson(input);
			if (!clonedInput.ok) {
				throw refuse(capability, 'graft_invalid_input', `Subscription input for "${capability}" contains an unsafe key or invalid JSON value.`);
			}
			safeInput = clonedInput.value;
		}
		const validateInput = compileSchema(declared.input as object | boolean);
		if (!validateInput(safeInput)) {
			const details = formatSchemaErrors(validateInput.errors);
			throw refuse(capability, 'graft_invalid_input', `Invalid subscription input for "${capability}": ${details[0]}`, details);
		}

		let initialValue: unknown = undefined;
		if (subscribeOptions?.initialData !== undefined) {
			const clonedInitial = validateAndCloneJson(subscribeOptions.initialData);
			if (!clonedInitial.ok) {
				throw refuse(
					capability,
					'graft_invalid_input',
					`Initial subscription data for "${capability}" contains an unsafe key or invalid JSON value.`,
				);
			}
			initialValue = clonedInitial.value;
		}

		const maxSubscribers = declared.subscription.maxSubscribers;
		if (
			maxSubscribers !== undefined &&
			(!Number.isSafeInteger(maxSubscribers) || maxSubscribers < 1 || activeCountFor(capability) >= maxSubscribers)
		) {
			throw refuse(
				capability,
				'graft_subscriber_limit',
				`Maximum of ${maxSubscribers} active ${maxSubscribers === 1 ? 'subscriber' : 'subscribers'} reached for "${capability}".`,
			);
		}

		const id = nextId++;
		const guardKey = `sub:${id}:${capability}`;
		const inputKey = canonicalJson(safeInput ?? null);
		const subscriptionConfig = declared.subscription;
		const allowedModes: readonly SubscriptionMode[] = subscribeOptions?.mode
			? [subscribeOptions.mode]
			: subscriptionConfig.modes;

		const entry: ActiveEntry = {
			id,
			capability,
			declared,
			inputKey,
			guardKey,
			currentValue: initialValue,
			patchDesynced: false,
			closed: false,
			cleanup: undefined,
			close(revocation?: SubscriptionRevocation) {
				if (entry.closed) {
					return;
				}
				entry.closed = true;
				active.delete(id);
				guards.reset(guardKey);
				const cleanup = entry.cleanup;
				entry.cleanup = undefined;
				if (cleanup) {
					try {
						cleanup();
					} catch {
						// Isolate subscriber cleanup failures so every remaining subscription still closes cleanly.
					}
				}
				if (revocation && callbacks.onRevoke) {
					try {
						callbacks.onRevoke(revocation);
					} catch {
						// Isolate subscriber onRevoke failures so policy revocation never aborts mid-loop.
					}
				}
			},
		};

		// Register before awaiting transport so concurrent maxSubscribers and updatePolicy() are atomic.
		active.set(id, entry);

		const push = (event: SubscriptionEvent): void => {
			if (entry.closed || !isPolicyPermittedFor(declared)) {
				return;
			}
			const isPatchEvent = isPlainRecord(event) && event.type === 'patch';
			if (isPatchEvent && entry.patchDesynced) {
				const err = refuse(
					capability,
					'graft_drift',
					`Patch stream for "${capability}" is out of sync after an earlier rejected patch; an authoritative snapshot or re-seed is required before applying further patches.`,
				);
				options.onDrift?.(capability, [err.message]);
				callbacks.onError?.(err);
				return;
			}
			if (subscriptionConfig.minIntervalMs !== undefined || subscriptionConfig.rateLimit !== undefined) {
				const guardRefusal = guards.checkGuards(guardKey, {
					...(subscriptionConfig.minIntervalMs !== undefined ? { cooldownMs: subscriptionConfig.minIntervalMs } : {}),
					...(subscriptionConfig.rateLimit !== undefined ? { rateLimit: subscriptionConfig.rateLimit } : {}),
				});
				if (guardRefusal) {
					if (isPatchEvent) {
						entry.patchDesynced = true;
					}
					const code: SubscriptionRefusalCode = guardRefusal.code === 'graft_cooldown' ? 'graft_cooldown' : 'graft_rate_limited';
					const err = refuse(capability, code, guardRefusal.message);
					callbacks.onError?.(err);
					return;
				}
			}

			const processed = processSubscriptionEvent(declared, entry.currentValue, event, {
				allowedModes,
				maxOutputBytes: declared.guards?.maxOutputBytes,
			});
			if (!processed.ok) {
				if (isPatchEvent) {
					entry.patchDesynced = true;
				}
				options.onRefusal?.({ capability, code: processed.error.code, message: processed.error.message });
				if (processed.error.code === 'graft_drift') {
					options.onDrift?.(capability, processed.error.details ?? [processed.error.message]);
				}
				callbacks.onError?.(processed.error);
				return;
			}

			if (processed.event.type === 'snapshot') {
				entry.patchDesynced = false;
			}
			entry.currentValue = processed.nextValue;
			callbacks.onEvent(processed.event);
		};

		let transportCleanup: Unsubscribe;
		try {
			transportCleanup = await options.transport(capability, safeInput, push);
		} catch (error) {
			entry.closed = true;
			active.delete(id);
			guards.reset(guardKey);
			throw error;
		}

		// Async transport-open race safety: if revoked/disposed/unsubscribed while transport opened, clean up immediately.
		if (entry.closed) {
			try {
				transportCleanup();
			} catch {
				// Isolate cleanup errors on already-closed subscription.
			}
			return () => {};
		}

		entry.cleanup = transportCleanup;
		return () => entry.close();
	};

	return {
		subscribe,

		seedValue(capability: string, input: unknown, value: unknown): void {
			let safeInput: unknown = undefined;
			if (input !== undefined) {
				const clonedInput = validateAndCloneJson(input);
				if (!clonedInput.ok) {
					throw refuse(
						capability,
						'graft_invalid_input',
						`Seed input for "${capability}" contains an unsafe key or invalid JSON value.`,
					);
				}
				safeInput = clonedInput.value;
			}
			let validatedSeed: unknown = undefined;
			if (value !== undefined) {
				const clonedValue = validateAndCloneJson(value);
				if (!clonedValue.ok) {
					throw refuse(
						capability,
						'graft_invalid_input',
						`Seed value for "${capability}" contains an unsafe key or invalid JSON value.`,
					);
				}
				validatedSeed = clonedValue.value;
			}
			const key = canonicalJson(safeInput ?? null);
			for (const entry of active.values()) {
				if (entry.capability === capability && entry.inputKey === key) {
					if (validatedSeed === undefined) {
						entry.currentValue = undefined;
					} else {
						const entryCopy = validateAndCloneJson(validatedSeed);
						if (entryCopy.ok) {
							entry.currentValue = entryCopy.value;
							entry.patchDesynced = false;
						}
					}
				}
			}
		},

		updatePolicy(next: Partial<SubscriptionPolicyState>): void {
			if (Object.hasOwn(next, 'grant')) {
				policy.grant = next.grant ?? null;
			}
			if (Object.hasOwn(next, 'viewerRoles')) {
				policy.viewerRoles = next.viewerRoles;
			}
			if (Object.hasOwn(next, 'safeMode')) {
				policy.safeMode = next.safeMode;
			}
			if (Object.hasOwn(next, 'readOnly')) {
				policy.readOnly = next.readOnly;
			}

			for (const entry of [...active.values()]) {
				if (policy.safeMode === true) {
					entry.close({
						code: 'graft_safe_mode',
						reason: 'safe_mode',
						message: 'Safe mode was enabled; live subscription revoked.',
					});
					continue;
				}
				if (!viewerAllowed(policy.viewerRoles)) {
					entry.close({
						code: 'graft_not_allowed',
						reason: 'audience_changed',
						message: 'Viewer is no longer in the customization audience; live subscription revoked.',
					});
					continue;
				}
				if (policy.grant === null || !entry.declared.scopes.every((scope) => policy.grant!.includes(scope))) {
					entry.close({
						code: 'graft_not_granted',
						reason: 'grant_revoked',
						message: `Required permission scope(s) for "${entry.capability}" were revoked.`,
					});
					continue;
				}
				if (policy.readOnly === true && entry.declared.guards?.previewable === false) {
					entry.close({
						code: 'graft_subscription_revoked',
						reason: 'host_closed',
						message: `Live subscription to "${entry.capability}" closed because read-only preview mode was enabled.`,
					});
				}
			}
		},

		activeCount: activeCountFor,

		dispose(): void {
			for (const entry of [...active.values()]) {
				entry.close();
			}
		},
	};
}
