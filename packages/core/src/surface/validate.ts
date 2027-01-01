import surfaceSchema from '../../../../schemas/surface.schema.json' with { type: 'json' };
import { compileSchema, lazyValidator } from '../schema.ts';
import { hasErrors, type Diagnostic } from '../diagnostics.ts';
import { describeSchemaError, schemaErrorPath } from '../schema-errors.ts';
import { fingerprintPublicKey } from '../environment/identity.ts';
import { MAX_TIMEOUT_MS } from '../gateway/guards.ts';
import { SUBSCRIPTION_MODES } from '../build/subscriptions.ts';
import { hashSurface } from './hash.ts';
import type { JsonSchema, Surface } from './types.ts';

const validateShape = lazyValidator<Surface>(surfaceSchema);

export interface SurfaceValidation {
	ok: boolean;
	/** Present when there are no errors. */
	surface?: Surface;
	/** Computed content hash, present when the shape is valid. */
	hash?: string;
	diagnostics: Diagnostic[];
}

/**
 * Validates a surface document: its shape, that every symbol it references
 * is declared, that embedded schemas compile, and that a stored hash matches
 * the content.
 */
export async function validateSurface(value: unknown): Promise<SurfaceValidation> {
	if (!validateShape(value)) {
		return {
			ok: false,
			diagnostics: (validateShape.errors ?? []).map((error) => ({
				severity: 'error',
				code: 'surface-schema',
				message: describeSchemaError(error, '', 'The surface'),
				path: schemaErrorPath(error) || '/',
			})),
		};
	}

	const surface = value;
	const diagnostics: Diagnostic[] = [];
	const error = (code: string, path: string, message: string) =>
		diagnostics.push({ severity: 'error', code, path, message });

	for (const [name, slot] of Object.entries(surface.slots)) {
		const path = `/slots/${escape(name)}`;
		if (slot.successor && !Object.hasOwn(surface.slots, slot.successor)) {
			error('surface-unknown-slot', `${path}/successor`, `Slot "${name}" names unknown successor "${slot.successor}".`);
		}
		checkEmbedded(slot.options, `${path}/options`, diagnostics);
		checkEmbedded(slot.provides, `${path}/provides`, diagnostics);
	}

	for (const [name, capability] of Object.entries(surface.capabilities)) {
		const path = `/capabilities/${escape(name)}`;
		for (const scope of capability.scopes) {
			if (!Object.hasOwn(surface.scopes, scope)) {
				error('surface-unknown-scope', `${path}/scopes`, `Capability "${name}" requires undeclared scope "${scope}".`);
			}
		}
		if (capability.guards) {
			const g = capability.guards;
			if (g.cooldownMs !== undefined && (!Number.isSafeInteger(g.cooldownMs) || g.cooldownMs < 0)) {
				error('surface-invalid-guard', `${path}/guards/cooldownMs`, `Capability "${name}" guard "cooldownMs" must be a finite non-negative integer.`);
			}
			if (g.rateLimit !== undefined) {
				if (!Number.isSafeInteger(g.rateLimit.maxCalls) || g.rateLimit.maxCalls < 1) {
					error('surface-invalid-guard', `${path}/guards/rateLimit/maxCalls`, `Capability "${name}" guard "rateLimit.maxCalls" must be a finite positive integer.`);
				}
				if (!Number.isSafeInteger(g.rateLimit.windowMs) || g.rateLimit.windowMs < 1) {
					error('surface-invalid-guard', `${path}/guards/rateLimit/windowMs`, `Capability "${name}" guard "rateLimit.windowMs" must be a finite positive integer.`);
				}
			}
			if (g.timeoutMs !== undefined && (!Number.isSafeInteger(g.timeoutMs) || g.timeoutMs < 1 || g.timeoutMs > MAX_TIMEOUT_MS)) {
				error('surface-invalid-guard', `${path}/guards/timeoutMs`, `Capability "${name}" guard "timeoutMs" must be a finite positive integer up to ${MAX_TIMEOUT_MS}.`);
			}
			for (const field of ['maxOutputBytes', 'maxConcurrency'] as const) {
				const v = g[field];
				if (v !== undefined && (!Number.isSafeInteger(v) || v < 1)) {
					error('surface-invalid-guard', `${path}/guards/${field}`, `Capability "${name}" guard "${field}" must be a finite positive integer.`);
				}
			}
		}
		if (capability.subscription !== undefined) {
			const sub = capability.subscription;
			if (capability.kind !== 'read') {
				error(
					'surface-subscription-not-read',
					`${path}/subscription`,
					`Capability "${name}" writes and cannot declare "subscription"; only read capabilities may be subscribable.`,
				);
			}
			if (capability.guards?.userActivation === true) {
				error(
					'surface-subscription-user-activation',
					`${path}/subscription`,
					`Capability "${name}" requires user activation and cannot declare "subscription".`,
				);
			}
			if (!Array.isArray(sub.modes) || sub.modes.length === 0) {
				error(
					'surface-invalid-subscription',
					`${path}/subscription/modes`,
					`Capability "${name}" subscription "modes" must be a non-empty list of subscription modes.`,
				);
			} else {
				const seenModes = new Set<string>();
				sub.modes.forEach((mode, i) => {
					if (typeof mode !== 'string' || !SUBSCRIPTION_MODES.includes(mode as (typeof SUBSCRIPTION_MODES)[number])) {
						error(
							'surface-invalid-subscription',
							`${path}/subscription/modes/${i}`,
							`Capability "${name}" subscription mode "${String(mode)}" is invalid; expected one of ${SUBSCRIPTION_MODES.join(', ')}.`,
						);
					} else if (seenModes.has(mode)) {
						error(
							'surface-invalid-subscription',
							`${path}/subscription/modes/${i}`,
							`Capability "${name}" subscription mode "${mode}" is listed more than once.`,
						);
					} else {
						seenModes.add(mode);
					}
				});
			}
			if (sub.minIntervalMs !== undefined && (!Number.isSafeInteger(sub.minIntervalMs) || sub.minIntervalMs < 0 || sub.minIntervalMs > MAX_TIMEOUT_MS)) {
				error(
					'surface-invalid-subscription',
					`${path}/subscription/minIntervalMs`,
					`Capability "${name}" subscription "minIntervalMs" must be a finite non-negative integer up to ${MAX_TIMEOUT_MS}.`,
				);
			}
			if (sub.rateLimit !== undefined) {
				if (!Number.isSafeInteger(sub.rateLimit.maxCalls) || sub.rateLimit.maxCalls < 1) {
					error(
						'surface-invalid-subscription',
						`${path}/subscription/rateLimit/maxCalls`,
						`Capability "${name}" subscription "rateLimit.maxCalls" must be a finite positive integer.`,
					);
				}
				if (!Number.isSafeInteger(sub.rateLimit.windowMs) || sub.rateLimit.windowMs < 1 || sub.rateLimit.windowMs > MAX_TIMEOUT_MS) {
					error(
						'surface-invalid-subscription',
						`${path}/subscription/rateLimit/windowMs`,
						`Capability "${name}" subscription "rateLimit.windowMs" must be a finite positive integer up to ${MAX_TIMEOUT_MS}.`,
					);
				}
			}
			if (sub.maxSubscribers !== undefined && (!Number.isSafeInteger(sub.maxSubscribers) || sub.maxSubscribers < 1)) {
				error(
					'surface-invalid-subscription',
					`${path}/subscription/maxSubscribers`,
					`Capability "${name}" subscription "maxSubscribers" must be a finite positive integer.`,
				);
			}
		}
		checkEmbedded(capability.input, `${path}/input`, diagnostics);
		checkEmbedded(capability.output, `${path}/output`, diagnostics);
	}

	if (surface.triggers) {
		surface.triggers.capabilities.forEach((name, i) => {
			if (!Object.hasOwn(surface.capabilities, name)) {
				error('surface-unknown-capability', `/triggers/capabilities/${i}`, `Triggers may use "${name}", which the surface does not declare.`);
			} else if (surface.capabilities[name]?.guards?.userActivation === true) {
				error(
					'surface-trigger-user-activation',
					`/triggers/capabilities/${i}`,
					`Triggers may not use "${name}", which requires user activation.`,
				);
			}
		});
		for (const [name, event] of Object.entries(surface.triggers.events)) {
			checkEmbedded(event.provides, `/triggers/events/${escape(name)}/provides`, diagnostics);
		}
	}

	if (surface.environment) {
		if (surface.environment.publicKey !== undefined) {
			try {
				await fingerprintPublicKey(surface.environment.publicKey);
			} catch (err) {
				error(
					'surface-invalid-environment',
					'/environment/publicKey',
					`Environment "publicKey" must be a valid base64-encoded Ed25519 SPKI public key: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		const { ceilings } = surface.environment;
		if (!Number.isSafeInteger(ceilings.timeoutMs) || ceilings.timeoutMs < 1 || ceilings.timeoutMs > MAX_TIMEOUT_MS) {
			error('surface-invalid-environment', '/environment/ceilings/timeoutMs', `Environment ceiling "timeoutMs" must be a finite positive integer up to ${MAX_TIMEOUT_MS}.`);
		}
		for (const field of ['maxOutputBytes', 'maxConcurrency'] as const) {
			const v = ceilings[field];
			if (!Number.isSafeInteger(v) || v < 1) {
				error('surface-invalid-environment', `/environment/ceilings/${field}`, `Environment ceiling "${field}" must be a finite positive integer.`);
			}
		}
	}

	const collections = {
		slot: surface.slots,
		capability: surface.capabilities,
		scope: surface.scopes,
		event: surface.triggers?.events ?? {},
	};
	surface.migrations?.forEach((migration, i) => {
		if (migration.op === 'rename' && !Object.hasOwn(collections[migration.kind], migration.to)) {
			error('surface-migration-target', `/migrations/${i}/to`, `Migration renames ${migration.kind} "${migration.from}" to "${migration.to}", which this surface does not declare.`);
		}
	});

	const hash = await hashSurface(surface);
	if (surface.hash !== undefined && surface.hash !== hash) {
		error('surface-hash-mismatch', '/hash', `The stored hash does not match the content (expected ${hash}). Regenerate the surface instead of editing it by hand.`);
	}

	if (hasErrors(diagnostics)) {
		return { ok: false, hash, diagnostics };
	}
	return { ok: true, surface, hash, diagnostics };
}

function checkEmbedded(schema: JsonSchema | undefined, path: string, diagnostics: Diagnostic[]): void {
	if (schema === undefined) {
		return;
	}
	try {
		compileSchema(schema);
	} catch (e) {
		diagnostics.push({
			severity: 'error',
			code: 'surface-invalid-schema',
			path,
			message: `Invalid embedded schema: ${e instanceof Error ? e.message : String(e)}`,
		});
	}
}

function escape(segment: string): string {
	return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}
