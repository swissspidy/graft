import {
	auditChecks,
	checkOptimisticConcurrency,
	compileSchema,
	createGuardTracker,
	enforceCeilings,
	evaluateUndoPrecondition,
	extractRefs,
	formatHealthReport,
	GuardError,
	hashSpec,
	projectToSchema,
	resolveUndoCall,
	scrubHealthLocation,
	undoOf,
	validateBuild,
	validateBundleProvenance,
	validateSpec,
	validateUndoCall,
	verificationProblem,
	type Build,
	type BundleProvenance,
	type Capability,
	type CustomizationHealth,
	type Diagnostic,
	type GuardTracker,
	type HealthCheckAuditSummary,
	type HealthDriftEvent,
	type HealthReport,
	type OptimisticConcurrencyCurrent,
	type OptimisticConcurrencyExpected,
	type Spec,
	type SpecManifest,
	type SubscriptionEvent,
	type Surface,
	type UndoCall,
	type Unsubscribe,
	type Verification,
} from '@swissspidy/graft-core';
import { webA2UIFormat } from './a2ui.ts';
import {
	createWebGateway,
	isAiCapability,
	type AiAllowance,
	type CapabilityHandler,
	type WebGatewayCallRecord,
	type WebLiveGateway,
} from './gateway.ts';
import { createMemoryStorage, type WebHostStorage } from './storage.ts';
import { createWebCan, usableWebScopes, WEB_HOST } from './surface.ts';
import { createBroadcastTransport, type WebBroadcastTransport } from './transport.ts';

/**
 * Main embeddable standalone web-app host controller (`createWebHost`).
 * Manages surface capabilities, viewer identity/roles, Safe Mode, zero-spend
 * AI allowances, installed customizations, optimistic concurrency on spec edits,
 * conflict-aware undo, PII-scrubbed activity & drift logs, HealthReport
 * generation, and live cross-tab BroadcastChannel reactivity.
 */

export interface WebViewer {
	id: string;
	roles: string[];
}

export interface InstalledWebCustomization {
	id: string;
	title: string;
	version: number;
	source: string;
	manifest: SpecManifest;
	specHash: string;
	build: Build;
	verification: Verification;
	/** Explicitly approved scopes; `null` until approved. */
	grant: string[] | null;
	status: 'active' | 'staged' | 'inactive';
	/** True when `updateSpec()` updated `source` without supplying a matching recompiled build/verification. */
	staleBuild?: boolean;
	provenance?: BundleProvenance;
	installedAt: string;
	updatedAt: string;
}

export interface WebActivityUndoState {
	call: UndoCall;
	status: 'available' | 'done' | 'applied_drift' | 'conflict' | 'failed';
	at?: string;
	code?: string;
	message?: string;
}

export interface WebActivityEntry {
	id: string;
	at: string;
	customizationId: string;
	capability: string;
	kind: 'read' | 'write' | 'unknown';
	outcome: 'ok' | 'refused' | 'failed';
	code?: string;
	message?: string;
	location?: string;
	undo?: WebActivityUndoState;
}

export interface UndoActivityResult {
	ok: boolean;
	code?: string;
	message?: string;
	output?: unknown;
	expected?: unknown;
	actual?: unknown;
}

export interface UpdateSpecOptions extends OptimisticConcurrencyExpected {
	requireBase?: boolean;
	title?: string;
	build?: Build;
	verification?: Verification;
}

export interface UpdateSpecResult {
	ok: boolean;
	customization?: InstalledWebCustomization;
	diagnostic?: Diagnostic;
	current?: OptimisticConcurrencyCurrent;
	expected?: OptimisticConcurrencyExpected;
}

export interface InstallCustomizationInput {
	id?: string;
	title: string;
	source: string;
	manifest: SpecManifest;
	specHash?: string;
	build: Build;
	verification: Verification;
	grant?: string[] | null;
	status?: 'active' | 'staged' | 'inactive';
	provenance?: BundleProvenance;
	/** Optional host-wide AI allowance applied atomically only after install validation succeeds and before mounts are notified. */
	aiAllowance?: AiAllowance;
}

export interface WebHostOptions {
	surface: Surface;
	handlers: Record<string, CapabilityHandler>;
	viewer?: WebViewer;
	storage?: WebHostStorage;
	transport?: WebBroadcastTransport;
	/** Default `{ enabled: false, maxCalls: 0 }` — zero AI spend until explicitly granted. */
	aiAllowance?: AiAllowance;
	safeMode?: boolean;
	/** Maximum activity entries retained in memory (default 200). */
	activityLimit?: number;
	/** Optional location provider (scrubbed via `scrubHealthLocation` before storage). */
	getLocation?: () => string | undefined;
	now?: () => number;
}

export interface WebHost {
	readonly surface: Surface;
	readonly storage: WebHostStorage;
	readonly transport: WebBroadcastTransport;
	readonly handlers: Record<string, CapabilityHandler>;
	getViewer(): WebViewer;
	/**
	 * Updates the active viewer identity and/or roles.
	 * Role-only changes (same `id`) update gateway policies in place; identity
	 * changes (different `id`) cause mounted slots to tear down viewer-scoped
	 * state/subscriptions and reload for the new account.
	 */
	setViewer(viewer: WebViewer): void;
	isSafeMode(): boolean;
	setSafeMode(enabled: boolean): void;
	getAiAllowance(): AiAllowance;
	setAiAllowance(allowance: AiAllowance): void;
	getAiCallCount(): number;
	resetAiCallCount(): void;
	install(input: InstallCustomizationInput): Promise<InstalledWebCustomization>;
	activate(id: string, approvedScopes?: string[]): Promise<InstalledWebCustomization>;
	deactivate(id: string): boolean;
	remove(id: string): boolean;
	list(): InstalledWebCustomization[];
	get(id: string): InstalledWebCustomization | undefined;
	getActiveForSlot(slotId: string): InstalledWebCustomization[];
	updateSpec(id: string, nextSource: string, options?: UpdateSpecOptions): Promise<UpdateSpecResult>;
	undoActivity(activityId: string): Promise<UndoActivityResult>;
	getActivity(): WebActivityEntry[];
	getDriftEvents(): HealthDriftEvent[];
	getHealthReport(): HealthReport;
	getFormattedHealthReport(): string;
	publish(capability: string, event: SubscriptionEvent, input?: unknown): void;
	createGateway(
		customizationId: string,
		options?: { readOnly?: boolean; userActivated?: boolean; buildOverride?: Build; grantOverride?: string[] | null },
	): WebLiveGateway;
	createCanFor(customizationId: string): ReturnType<typeof createWebCan>;
	usableScopesFor(customizationId: string): Record<string, boolean>;
	subscribeHost(listener: () => void): Unsubscribe;
	dispose(): void;
}

const DEFAULT_ACTIVITY_LIMIT = 200;

function cloneJson<T>(value: T): T {
	return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function normalizeAiAllowance(allowance: AiAllowance | undefined): AiAllowance {
	if (!allowance) {
		return { enabled: false, maxCalls: 0 };
	}
	return {
		enabled: allowance.enabled === true,
		maxCalls: Number.isFinite(allowance.maxCalls) ? Math.max(0, Math.floor(allowance.maxCalls)) : 0,
	};
}

function formatSchemaErrors(errors: Array<{ instancePath: string; message?: string }> | null | undefined): string[] {
	if (!errors || errors.length === 0) {
		return ['Value does not match declared schema.'];
	}
	return errors.map((e) => `${e.instancePath || '/'}: ${e.message ?? 'invalid value'}`);
}

function summarizeCheckAudit(item: InstalledWebCustomization, surface: Surface): HealthCheckAuditSummary {
	const parsed = validateSpec(item.source, { surface });
	const spec: Spec = parsed.spec ?? {
		title: item.title,
		manifest: item.manifest,
		description: '',
		criteria: [],
		outOfScope: [],
		sections: [],
	};
	const diagnostics = auditChecks(spec, item.build.checks, { surface, build: item.build });
	let errors = 0;
	let warnings = 0;
	const codes = new Set<string>();
	for (const d of diagnostics) {
		codes.add(d.code);
		if (d.severity === 'error') {
			errors += 1;
		} else if (d.severity === 'warning') {
			warnings += 1;
		}
	}
	return {
		errors,
		warnings,
		codes: [...codes].sort(),
	};
}

/**
 * Creates an embeddable standalone web-app Graft host controller.
 */
export function createWebHost(options: WebHostOptions): WebHost {
	const surface = options.surface;
	const handlers = { ...options.handlers };
	const storage = options.storage ?? createMemoryStorage();
	const ownsTransport = options.transport === undefined;
	const transport = options.transport ?? createBroadcastTransport(`graft-web-${surface.hash ?? 'default'}`);
	const now = options.now ?? (() => Date.now());
	const activityLimit = Math.max(1, options.activityLimit ?? DEFAULT_ACTIVITY_LIMIT);
	const guards: GuardTracker = createGuardTracker({ now });

	let viewer: WebViewer = options.viewer
		? { id: options.viewer.id, roles: [...options.viewer.roles] }
		: { id: 'viewer', roles: surface.audiences?.[0] ? [surface.audiences[0]] : [] };
	let safeMode = options.safeMode === true;
	let aiAllowance: AiAllowance = normalizeAiAllowance(options.aiAllowance);
	let aiCallCount = 0;
	let nextActivitySeq = 1;
	let viewerAccountGen = 0;
	let disposed = false;

	const customizations = new Map<string, InstalledWebCustomization>();
	const lifecycleRevs = new Map<string, number>();
	const activity: WebActivityEntry[] = [];
	const driftEvents: HealthDriftEvent[] = [];
	const refusalsByCustomization = new Map<string, Record<string, number>>();
	const driftByCustomization = new Map<string, HealthDriftEvent[]>();
	const activeGateways = new Set<{ customizationId: string; gateway: WebLiveGateway; readOnly: boolean; grantOverride?: string[] | null }>();
	const hostListeners = new Set<() => void>();
	const undoingIds = new Set<string>();

	const bumpLifecycleRev = (id: string): number => {
		const next = (lifecycleRevs.get(id) ?? 0) + 1;
		lifecycleRevs.set(id, next);
		return next;
	};

	const disposeGatewaysFor = (customizationId: string): void => {
		for (const tracked of [...activeGateways]) {
			if (tracked.customizationId === customizationId) {
				tracked.gateway.dispose();
				activeGateways.delete(tracked);
			}
		}
	};

	const nowIso = (): string => new Date(now()).toISOString();

	const scrubbedLocation = (): string | undefined => {
		let raw: string | undefined;
		try {
			if (options.getLocation) {
				raw = options.getLocation();
			} else if (typeof globalThis !== 'undefined' && 'location' in globalThis && globalThis.location?.href) {
				raw = globalThis.location.href;
			}
		} catch {
			return undefined;
		}
		if (!raw) {
			return undefined;
		}
		const scrubbed = scrubHealthLocation(raw);
		return scrubbed.length > 0 ? scrubbed : undefined;
	};

	const notify = (): void => {
		if (disposed) {
			return;
		}
		for (const listener of [...hostListeners]) {
			try {
				listener();
			} catch {
				// Isolate UI subscriber errors.
			}
		}
	};

	const recordRefusalCount = (customizationId: string, code: string): void => {
		let map = refusalsByCustomization.get(customizationId);
		if (!map) {
			map = {};
			refusalsByCustomization.set(customizationId, map);
		}
		map[code] = (map[code] ?? 0) + 1;
	};

	const pushActivity = (entry: WebActivityEntry): void => {
		activity.unshift(entry);
		if (activity.length > activityLimit) {
			activity.length = activityLimit;
		}
	};

	const recordDrift = (customizationId: string, symbol: string, details: string[]): void => {
		const loc = scrubbedLocation();
		const event: HealthDriftEvent = {
			at: nowIso(),
			kind: 'capability',
			symbol,
			...(loc !== undefined ? { location: loc } : {}),
			details: [...details],
		};
		driftEvents.unshift(event);
		if (driftEvents.length > activityLimit) {
			driftEvents.length = activityLimit;
		}
		let perCust = driftByCustomization.get(customizationId);
		if (!perCust) {
			perCust = [];
			driftByCustomization.set(customizationId, perCust);
		}
		perCust.unshift(event);
		if (perCust.length > activityLimit) {
			perCust.length = activityLimit;
		}
	};

	const syncAllGateways = (): void => {
		for (const tracked of activeGateways) {
			const installed = customizations.get(tracked.customizationId);
			const effectiveGrant =
				tracked.grantOverride !== undefined
					? tracked.grantOverride
					: installed && installed.status === 'active'
						? installed.grant
						: null;
			tracked.gateway.updatePolicy({
				grant: effectiveGrant,
				viewerRoles: viewer.roles,
				audience: installed?.manifest.audience,
				safeMode,
				readOnly: tracked.readOnly,
				aiAllowance,
			});
		}
	};

	const install = async (input: InstallCustomizationInput): Promise<InstalledWebCustomization> => {
		const id = input.id ?? input.manifest.id;
		if (input.provenance !== undefined) {
			const provenanceDiagnostics = validateBundleProvenance(input.provenance);
			const provenanceErrors = provenanceDiagnostics.filter((d) => d.severity === 'error');
			if (provenanceErrors.length > 0) {
				throw new Error(`Invalid provenance for "${id}": ${provenanceErrors.map((d) => d.message).join('; ')}`);
			}
		}
		const specHash = input.specHash ?? (await hashSpec(input.source));
		const status = input.status ?? (input.grant ? 'active' : 'staged');
		const staleBuild = specHash !== input.build.spec.hash;

		if (status === 'active') {
			if (staleBuild) {
				throw new Error(
					`Cannot activate customization "${id}": build spec hash does not match spec source.`,
				);
			}
			const problem = await verificationProblem(input.verification, input.build);
			if (problem) {
				throw new Error(`Cannot activate unverified customization "${id}": ${problem}`);
			}
			const buildCheck = await validateBuild(input.build, surface, { format: webA2UIFormat });
			const buildErrors = buildCheck.diagnostics.filter((d) => d.severity === 'error');
			if (buildErrors.length > 0) {
				throw new Error(`Cannot activate invalid build for "${id}": ${buildErrors.map((d) => d.message).join('; ')}`);
			}
			const requiredScopes = extractRefs(input.build, surface, webA2UIFormat).scopes;
			const granted = input.grant ?? [];
			const missing = requiredScopes.filter((s) => !granted.includes(s));
			if (missing.length > 0) {
				throw new Error(`Cannot activate "${id}" without approved scope(s): ${missing.join(', ')}.`);
			}
		}

		const existing = customizations.get(id);
		const timestamp = nowIso();
		const record: InstalledWebCustomization = {
			id,
			title: input.title,
			version: existing ? existing.version + 1 : 1,
			source: input.source,
			manifest: cloneJson(input.manifest),
			specHash,
			build: cloneJson(input.build),
			verification: cloneJson(input.verification),
			grant: input.grant ? [...input.grant] : null,
			status,
			...(staleBuild ? { staleBuild: true } : {}),
			...(input.provenance ? { provenance: cloneJson(input.provenance) } : {}),
			installedAt: existing?.installedAt ?? timestamp,
			updatedAt: timestamp,
		};
		if (existing) {
			disposeGatewaysFor(id);
		}
		customizations.set(id, record);
		bumpLifecycleRev(id);
		if (input.aiAllowance !== undefined) {
			aiAllowance = normalizeAiAllowance(input.aiAllowance);
		}
		syncAllGateways();
		notify();
		return cloneJson(record);
	};

	const activate = async (id: string, approvedScopes?: string[]): Promise<InstalledWebCustomization> => {
		const item = customizations.get(id);
		if (!item) {
			throw new Error(`Customization "${id}" is not installed.`);
		}
		if (item.staleBuild || item.specHash !== item.build.spec.hash) {
			throw new Error(
				`Cannot activate customization "${id}": spec source has uncompiled draft edits that do not match the verified build.`,
			);
		}
		const initialVersion = item.version;
		const startRev = lifecycleRevs.get(id) ?? 0;
		const problem = await verificationProblem(item.verification, item.build);
		if (problem) {
			throw new Error(`Cannot activate unverified customization "${id}": ${problem}`);
		}
		const buildCheck = await validateBuild(item.build, surface, { format: webA2UIFormat });
		const buildErrors = buildCheck.diagnostics.filter((d) => d.severity === 'error');
		if (buildErrors.length > 0) {
			throw new Error(`Cannot activate invalid build for "${id}": ${buildErrors.map((d) => d.message).join('; ')}`);
		}
		const requiredScopes = extractRefs(item.build, surface, webA2UIFormat).scopes;
		const grant = approvedScopes ? [...approvedScopes] : item.grant ?? [];
		const missing = requiredScopes.filter((s) => !grant.includes(s));
		if (missing.length > 0) {
			throw new Error(`Cannot activate "${id}" without approved scope(s): ${missing.join(', ')}.`);
		}
		// Re-check installation identity, version, and lifecycle revision synchronously AFTER all awaits.
		if (
			customizations.get(id) !== item ||
			item.version !== initialVersion ||
			(lifecycleRevs.get(id) ?? 0) !== startRev
		) {
			throw new Error(`Customization "${id}" was removed or modified during activation.`);
		}
		item.grant = grant;
		item.status = 'active';
		item.updatedAt = nowIso();
		bumpLifecycleRev(id);
		syncAllGateways();
		notify();
		return cloneJson(item);
	};

	const deactivate = (id: string): boolean => {
		const item = customizations.get(id);
		if (!item) {
			return false;
		}
		item.status = 'inactive';
		item.updatedAt = nowIso();
		bumpLifecycleRev(id);
		syncAllGateways();
		notify();
		return true;
	};

	const remove = (id: string): boolean => {
		const existed = customizations.delete(id);
		if (existed) {
			bumpLifecycleRev(id);
			disposeGatewaysFor(id);
			notify();
		}
		return existed;
	};

	const updateSpec = async (
		id: string,
		nextSource: string,
		updateOptions: UpdateSpecOptions = {},
	): Promise<UpdateSpecResult> => {
		const existing = customizations.get(id);
		if (!existing) {
			return {
				ok: false,
				diagnostic: {
					severity: 'error',
					code: 'spec-not-found',
					message: `Customization "${id}" is not installed.`,
				},
			};
		}

		const initialConcurrency = checkOptimisticConcurrency(
			{ version: existing.version, hash: existing.specHash },
			{ baseVersion: updateOptions.baseVersion, baseHash: updateOptions.baseHash },
			{ requireBase: updateOptions.requireBase, specId: id },
		);
		if (!initialConcurrency.ok) {
			recordRefusalCount(id, initialConcurrency.diagnostic?.code ?? 'spec-version-conflict');
			notify();
			return {
				ok: false,
				diagnostic: initialConcurrency.diagnostic,
				current: initialConcurrency.current,
				expected: initialConcurrency.expected,
			};
		}

		const hasBuild = updateOptions.build !== undefined;
		const hasVerification = updateOptions.verification !== undefined;
		if (hasBuild !== hasVerification) {
			return {
				ok: false,
				diagnostic: {
					severity: 'error',
					code: 'build-unverified',
					message: 'Updating a customization build requires supplying both build and verification together.',
				},
				current: initialConcurrency.current,
				expected: initialConcurrency.expected,
			};
		}

		const validated = validateSpec(nextSource, { surface });
		const errors = validated.diagnostics.filter((d) => d.severity === 'error');
		if (!validated.spec || errors.length > 0) {
			return {
				ok: false,
				diagnostic: errors[0] ?? {
					severity: 'error',
					code: 'spec-invalid',
					message: 'Updated spec did not validate against this surface.',
				},
				current: initialConcurrency.current,
				expected: initialConcurrency.expected,
			};
		}

		const nextHash = await hashSpec(nextSource);

		if (hasBuild && hasVerification) {
			const problem = await verificationProblem(updateOptions.verification!, updateOptions.build!);
			if (problem) {
				return {
					ok: false,
					diagnostic: {
						severity: 'error',
						code: 'build-unverified',
						message: `Updated build failed verification check: ${problem}`,
					},
					current: { version: existing.version, hash: existing.specHash },
					expected: initialConcurrency.expected,
				};
			}
			const buildValidation = await validateBuild(updateOptions.build!, surface, {
				format: webA2UIFormat,
				spec: { spec: validated.spec, hash: nextHash },
			});
			const buildErrors = buildValidation.diagnostics.filter((d) => d.severity === 'error');
			if (buildErrors.length > 0) {
				return {
					ok: false,
					diagnostic: buildErrors[0],
					current: { version: existing.version, hash: existing.specHash },
					expected: initialConcurrency.expected,
				};
			}
		}

		// Re-check installation identity and optimistic concurrency synchronously AFTER all awaits (TOCTOU guard)
		const latest = customizations.get(id);
		if (!latest || latest !== existing) {
			return {
				ok: false,
				diagnostic: {
					severity: 'error',
					code: 'spec-not-found',
					message: `Customization "${id}" was removed or replaced during update.`,
				},
			};
		}

		const finalConcurrency = checkOptimisticConcurrency(
			{ version: latest.version, hash: latest.specHash },
			{ baseVersion: updateOptions.baseVersion, baseHash: updateOptions.baseHash },
			{ requireBase: updateOptions.requireBase, specId: id },
		);
		if (!finalConcurrency.ok) {
			recordRefusalCount(id, finalConcurrency.diagnostic?.code ?? 'spec-version-conflict');
			notify();
			return {
				ok: false,
				diagnostic: finalConcurrency.diagnostic,
				current: finalConcurrency.current,
				expected: finalConcurrency.expected,
			};
		}

		if (hasBuild && latest.status === 'active') {
			const requiredScopes = extractRefs(updateOptions.build!, surface, webA2UIFormat).scopes;
			const granted = latest.grant ?? [];
			const missing = requiredScopes.filter((s) => !granted.includes(s));
			if (missing.length > 0) {
				return {
					ok: false,
					diagnostic: {
						severity: 'error',
						code: 'build-scopes-not-approved',
						message: `Updated build requires unapproved scope(s): ${missing.join(', ')}.`,
					},
					current: { version: latest.version, hash: latest.specHash },
					expected: finalConcurrency.expected,
				};
			}
		}

		// Commit all mutations synchronously in one atomic block
		latest.version += 1;
		latest.source = nextSource;
		latest.manifest = cloneJson(validated.spec.manifest);
		latest.specHash = nextHash;
		if (updateOptions.title !== undefined) {
			latest.title = updateOptions.title;
		} else if (validated.spec.title) {
			latest.title = validated.spec.title;
		}
		if (hasBuild && hasVerification) {
			disposeGatewaysFor(id);
			latest.build = cloneJson(updateOptions.build!);
			latest.verification = cloneJson(updateOptions.verification!);
			latest.staleBuild = undefined;
		} else {
			latest.staleBuild = nextHash !== latest.build.spec.hash ? true : undefined;
		}
		latest.updatedAt = nowIso();
		bumpLifecycleRev(id);
		syncAllGateways();
		notify();
		return {
			ok: true,
			customization: cloneJson(latest),
			current: { version: latest.version, hash: latest.specHash },
			expected: finalConcurrency.expected,
		};
	};

	const authorizeUndoCapability = (
		customizationId: string,
		capabilityName: string,
		cap: Capability,
	): { ok: true } | { ok: false; code: string; message: string } => {
		if (safeMode) {
			recordRefusalCount(customizationId, 'graft_safe_mode');
			notify();
			return {
				ok: false,
				code: 'graft_safe_mode',
				message: 'Safe mode is enabled; undo is refused.',
			};
		}
		const installed = customizations.get(customizationId);
		if (!installed || installed.status !== 'active' || !installed.grant) {
			recordRefusalCount(customizationId, 'graft_not_granted');
			notify();
			return {
				ok: false,
				code: 'graft_not_granted',
				message: `Customization "${customizationId}" is not active or has no approved grant.`,
			};
		}
		const audience = installed.manifest.audience;
		if (audience && audience.length > 0 && !viewer.roles.some((r) => audience.includes(r))) {
			recordRefusalCount(customizationId, 'graft_audience_denied');
			notify();
			return {
				ok: false,
				code: 'graft_audience_denied',
				message: `Viewer role(s) are not permitted for customization "${customizationId}".`,
			};
		}
		const usable = usableWebScopes(surface, viewer.roles, installed.grant, cap.scopes);
		const missing = cap.scopes.filter((s) => usable[s] !== true);
		if (missing.length > 0) {
			recordRefusalCount(customizationId, 'graft_not_granted');
			notify();
			return {
				ok: false,
				code: 'graft_not_granted',
				message: `Undo capability "${capabilityName}" requires scope(s) not granted to current viewer or customization: ${missing.join(', ')}.`,
			};
		}
		return { ok: true };
	};

	const checkUndoAiAllowance = (
		customizationId: string,
		capabilityName: string,
		cap: Capability,
	): { ok: true; isAi: boolean } | { ok: false; code: string; message: string } => {
		if (!isAiCapability(capabilityName, cap)) {
			return { ok: true, isAi: false };
		}
		if (!aiAllowance.enabled) {
			recordRefusalCount(customizationId, 'graft_ai_not_allowed');
			notify();
			return {
				ok: false,
				code: 'graft_ai_not_allowed',
				message: `AI capability "${capabilityName}" is disabled by host AI allowance (zero-spend default).`,
			};
		}
		if (aiCallCount >= aiAllowance.maxCalls) {
			recordRefusalCount(customizationId, 'graft_ai_limit_reached');
			notify();
			return {
				ok: false,
				code: 'graft_ai_limit_reached',
				message: `AI capability "${capabilityName}" exceeded host allowance (${aiAllowance.maxCalls} calls).`,
			};
		}
		return { ok: true, isAi: true };
	};

	const undoActivity = async (activityId: string): Promise<UndoActivityResult> => {
		const entry = activity.find((item) => item.id === activityId);
		if (safeMode) {
			if (entry) {
				recordRefusalCount(entry.customizationId, 'graft_safe_mode');
				notify();
			}
			return {
				ok: false,
				code: 'graft_safe_mode',
				message: 'Safe mode is enabled; undo is refused.',
			};
		}
		if (!entry || !entry.undo) {
			return {
				ok: false,
				code: 'undo-unavailable',
				message: `Activity "${activityId}" has no undo action.`,
			};
		}
		if (undoingIds.has(activityId)) {
			return {
				ok: false,
				code: 'undo-in-progress',
				message: `Undo for activity "${activityId}" is already in progress.`,
			};
		}
		if (entry.undo.status === 'done') {
			return {
				ok: false,
				code: 'undo-already-done',
				message: `Activity "${activityId}" was already undone.`,
			};
		}
		if (entry.undo.status === 'applied_drift') {
			return {
				ok: false,
				code: 'undo-already-applied',
				message: `Activity "${activityId}" reverse write already executed (with output schema drift) and cannot be retried.`,
			};
		}

		undoingIds.add(activityId);
		try {
			const originalCap = Object.hasOwn(surface.capabilities, entry.capability)
				? surface.capabilities[entry.capability]
				: undefined;
			const validatedCall = validateUndoCall(originalCap, entry.undo.call, surface.capabilities);
			if (!validatedCall) {
				entry.undo.status = 'failed';
				entry.undo.code = 'undo-invalid';
				entry.undo.message = 'Recorded undo call failed validation against the current surface.';
				entry.undo.at = nowIso();
				notify();
				return { ok: false, code: 'undo-invalid', message: entry.undo.message };
			}

			const reverseCap = Object.hasOwn(surface.capabilities, validatedCall.capability)
				? surface.capabilities[validatedCall.capability]
				: undefined;
			const reverseHandler = Object.hasOwn(handlers, validatedCall.capability)
				? handlers[validatedCall.capability]
				: undefined;
			if (!reverseCap || reverseCap.kind !== 'write' || !reverseHandler) {
				entry.undo.status = 'failed';
				entry.undo.code = 'host_handler_missing';
				entry.undo.message = `Reverse capability "${validatedCall.capability}" handler is not available.`;
				entry.undo.at = nowIso();
				notify();
				return { ok: false, code: 'host_handler_missing', message: entry.undo.message };
			}

			// Enforce viewer audience, active customization grant, scopes, and AI allowance BEFORE running any handler
			const preReverseAuth = authorizeUndoCapability(entry.customizationId, validatedCall.capability, reverseCap);
			if (!preReverseAuth.ok) {
				return preReverseAuth;
			}
			const preReverseAi = checkUndoAiAllowance(entry.customizationId, validatedCall.capability, reverseCap);
			if (!preReverseAi.ok) {
				return preReverseAi;
			}

			const startAccountGen = viewerAccountGen;
			const invokeWithCeilings = async (
				capability: string,
				declared: Capability,
				handler: CapabilityHandler,
				input: unknown,
			): Promise<unknown> => {
				const invoke = (signal?: AbortSignal) =>
					Promise.resolve(
						handler(input, {
							capability,
							declared,
							viewerRoles: viewer.roles,
							...(signal ? { signal } : {}),
						}),
					);
				const hasCeilings =
					declared.guards?.timeoutMs !== undefined || declared.guards?.maxOutputBytes !== undefined;
				if (!hasCeilings) {
					return invoke();
				}
				return enforceCeilings((signal) => invoke(signal), {
					...(declared.guards?.timeoutMs !== undefined ? { timeoutMs: declared.guards.timeoutMs } : {}),
					...(declared.guards?.maxOutputBytes !== undefined
						? { maxOutputBytes: declared.guards.maxOutputBytes }
						: {}),
				});
			};

			// Evaluate WS1 conflict-aware precondition BEFORE executing the reverse write!
			if (validatedCall.precondition) {
				const pre = validatedCall.precondition;
				const readCap = Object.hasOwn(surface.capabilities, pre.capability)
					? surface.capabilities[pre.capability]
					: undefined;
				const readHandler = Object.hasOwn(handlers, pre.capability) ? handlers[pre.capability] : undefined;
				if (!readCap || readCap.kind !== 'read' || !readHandler) {
					entry.undo.status = 'failed';
					entry.undo.code = 'undo-precondition-failed';
					entry.undo.message = `Precondition read capability "${pre.capability}" is unavailable.`;
					entry.undo.at = nowIso();
					notify();
					return { ok: false, code: 'undo-precondition-failed', message: entry.undo.message };
				}
				const readAuth = authorizeUndoCapability(entry.customizationId, pre.capability, readCap);
				if (!readAuth.ok) {
					return readAuth;
				}
				const readAi = checkUndoAiAllowance(entry.customizationId, pre.capability, readCap);
				if (!readAi.ok) {
					return readAi;
				}
				if (readAi.isAi) {
					aiCallCount += 1;
				}
				let currentOutput: unknown;
				try {
					const rawCurrent = await invokeWithCeilings(pre.capability, readCap, readHandler, pre.input);
					currentOutput = projectToSchema(readCap.output, rawCurrent);
				} catch (error) {
					if (error instanceof GuardError) {
						recordRefusalCount(entry.customizationId, error.code);
						entry.undo.status = 'failed';
						entry.undo.code = error.code;
						entry.undo.message = error.message;
						entry.undo.at = nowIso();
						notify();
						return { ok: false, code: error.code, message: error.message };
					}
					entry.undo.status = 'failed';
					entry.undo.code = 'undo-precondition-failed';
					entry.undo.message = `Failed to read precondition state: ${error instanceof Error ? error.message : String(error)}`;
					entry.undo.at = nowIso();
					notify();
					return { ok: false, code: 'undo-precondition-failed', message: entry.undo.message };
				}

				const validateReadOutput = compileSchema(readCap.output as object | boolean);
				if (!validateReadOutput(currentOutput)) {
					const details = formatSchemaErrors(validateReadOutput.errors);
					recordDrift(entry.customizationId, pre.capability, details);
					recordRefusalCount(entry.customizationId, 'graft_drift');
					entry.undo.status = 'failed';
					entry.undo.code = 'graft_drift';
					entry.undo.message = `Precondition capability "${pre.capability}" output violated declared schema: ${details[0]}`;
					entry.undo.at = nowIso();
					notify();
					return { ok: false, code: 'graft_drift', message: entry.undo.message };
				}

				const evalResult = await evaluateUndoPrecondition(pre, currentOutput);
				if (!evalResult.ok) {
					const code = evalResult.code ?? 'undo-conflict';
					entry.undo.status = 'conflict';
					entry.undo.code = code;
					entry.undo.message = evalResult.message ?? 'Undo refused because the record changed concurrently.';
					entry.undo.at = nowIso();
					recordRefusalCount(entry.customizationId, code);
					notify();
					return {
						ok: false,
						code,
						message: entry.undo.message,
						expected: evalResult.expected,
						actual: evalResult.actual,
					};
				}

				// Cancel pending undo if the viewer switched accounts while the precondition read was in flight
				if (viewerAccountGen !== startAccountGen) {
					recordRefusalCount(entry.customizationId, 'undo-viewer-changed');
					notify();
					return {
						ok: false,
						code: 'undo-viewer-changed',
						message: 'Viewer account changed while undo precondition was in flight; undo cancelled.',
					};
				}

				// Re-check safeMode, viewer roles, grant, and AI allowance AFTER awaiting precondition read
				const postReadAuth = authorizeUndoCapability(entry.customizationId, validatedCall.capability, reverseCap);
				if (!postReadAuth.ok) {
					return postReadAuth;
				}
				const postReadAi = checkUndoAiAllowance(entry.customizationId, validatedCall.capability, reverseCap);
				if (!postReadAi.ok) {
					return postReadAi;
				}
			}

			if (preReverseAi.isAi) {
				aiCallCount += 1;
			}
			let reverseHandlerCompleted = false;
			try {
				const rawReverse = await invokeWithCeilings(
					validatedCall.capability,
					reverseCap,
					async (input, ctx) => {
						const res = await reverseHandler(input, ctx);
						reverseHandlerCompleted = true;
						return res;
					},
					validatedCall.input,
				);
				const projectedReverse = projectToSchema(reverseCap.output, rawReverse);
				const validateReverseOutput = compileSchema(reverseCap.output as object | boolean);
				if (!validateReverseOutput(projectedReverse)) {
					const details = formatSchemaErrors(validateReverseOutput.errors);
					recordDrift(entry.customizationId, validatedCall.capability, details);
					recordRefusalCount(entry.customizationId, 'graft_drift');
					entry.undo.status = 'applied_drift';
					entry.undo.code = 'graft_drift';
					entry.undo.message = `Reverse capability "${validatedCall.capability}" output violated declared schema: ${details[0]}`;
					entry.undo.at = nowIso();
					notify();
					return { ok: false, code: 'graft_drift', message: entry.undo.message };
				}
				entry.undo.status = 'done';
				entry.undo.at = nowIso();
				entry.undo.code = undefined;
				entry.undo.message = 'Undone successfully.';
				notify();
				return { ok: true, output: projectedReverse };
			} catch (error) {
				if (error instanceof GuardError) {
					// Reverse handler was already dispatched and may still settle; prevent duplicate retries.
					recordRefusalCount(entry.customizationId, error.code);
					entry.undo.status = 'applied_drift';
					entry.undo.code = error.code;
					entry.undo.message = error.message;
					entry.undo.at = nowIso();
					notify();
					return { ok: false, code: error.code, message: error.message };
				}
				const message = error instanceof Error ? error.message : String(error);
				if (reverseHandlerCompleted) {
					// Reverse handler completed before a post-return error (e.g., ceiling serialization failure); do not allow retry.
					recordRefusalCount(entry.customizationId, 'undo-failed');
					entry.undo.status = 'applied_drift';
					entry.undo.code = 'undo-failed';
					entry.undo.message = message;
					entry.undo.at = nowIso();
					notify();
					return { ok: false, code: 'undo-failed', message };
				}
				entry.undo.status = 'failed';
				entry.undo.code = 'undo-failed';
				entry.undo.message = message;
				entry.undo.at = nowIso();
				notify();
				return { ok: false, code: 'undo-failed', message: entry.undo.message };
			}
		} finally {
			undoingIds.delete(activityId);
		}
	};

	const createGatewayFor = (
		customizationId: string,
		gwOptions: { readOnly?: boolean; userActivated?: boolean; buildOverride?: Build; grantOverride?: string[] | null } = {},
	): WebLiveGateway => {
		const installed = customizations.get(customizationId);
		const build = gwOptions.buildOverride ?? installed?.build;
		if (!build) {
			throw new Error(`Customization "${customizationId}" is not installed.`);
		}
		const readOnly = gwOptions.readOnly === true;
		const grant =
			gwOptions.grantOverride !== undefined
				? gwOptions.grantOverride
				: installed && installed.status === 'active'
					? installed.grant
					: null;
		const audience = installed?.manifest.audience;

		const handleCall = (record: WebGatewayCallRecord): void => {
			const loc = scrubbedLocation();
			const entry: WebActivityEntry = {
				id: `act-${nextActivitySeq++}`,
				at: nowIso(),
				customizationId: record.customizationId,
				capability: record.capability,
				kind: record.kind,
				outcome: record.outcome,
				...(record.code !== undefined ? { code: record.code } : {}),
				...(record.message !== undefined ? { message: record.message } : {}),
				...(loc !== undefined ? { location: loc } : {}),
			};
			pushActivity(entry);

			// Resolve conflict-aware undo binding on successful writes
			if (record.outcome === 'ok' && record.kind === 'write') {
				const declared = surface.capabilities[record.capability];
				if (undoOf(declared)) {
					void resolveUndoCall(declared, record.input, record.output, surface.capabilities).then((resolved) => {
						if (resolved) {
							entry.undo = { call: resolved, status: 'available' };
							notify();
						}
					});
				}
			}

			notify();
		};

		const gateway = createWebGateway({
			customizationId,
			build,
			surface,
			audience,
			grant,
			viewerRoles: viewer.roles,
			safeMode,
			readOnly,
			userActivated: gwOptions.userActivated,
			aiAllowance,
			aiUsage: {
				getCount: () => aiCallCount,
				increment: () => {
					aiCallCount += 1;
				},
			},
			handlers,
			guards,
			transport,
			now,
			onCall: handleCall,
			onRefusal: ({ code }) => {
				recordRefusalCount(customizationId, code);
				notify();
			},
			onDrift: (cap, details) => {
				recordDrift(customizationId, cap, details);
				notify();
			},
		});

		const tracked = { customizationId, gateway, readOnly, grantOverride: gwOptions.grantOverride };
		activeGateways.add(tracked);

		const originalDispose = gateway.dispose;
		const wrappedGateway: WebLiveGateway = {
			...gateway,
			dispose() {
				activeGateways.delete(tracked);
				originalDispose();
			},
		};
		return wrappedGateway;
	};

	const getHealthReport = (): HealthReport => {
		const aggregateRefusals: Record<string, number> = {};
		const customizationReports: CustomizationHealth[] = [];

		for (const item of customizations.values()) {
			const itemRefusals = { ...(refusalsByCustomization.get(item.id) ?? {}) };
			for (const [code, count] of Object.entries(itemRefusals)) {
				aggregateRefusals[code] = (aggregateRefusals[code] ?? 0) + count;
			}
			const itemDrifts = (driftByCustomization.get(item.id) ?? []).map((d) => ({
				...d,
				...(d.location !== undefined ? { location: scrubHealthLocation(d.location) } : {}),
			}));

			let serving = false;
			let notServedReason: { code: string; message: string } | null = null;
			if (safeMode) {
				notServedReason = { code: 'safe_mode', message: 'Safe mode is enabled.' };
			} else if (item.status === 'staged') {
				notServedReason = { code: 'needs_approval', message: 'Staged customization is awaiting explicit approval.' };
			} else if (item.status !== 'active') {
				notServedReason = { code: 'inactive', message: 'Customization is deactivated.' };
			} else if (!item.grant) {
				notServedReason = { code: 'needs_approval', message: 'Required scopes have not been approved.' };
			} else {
				serving = true;
			}

			customizationReports.push({
				id: item.id,
				title: item.title,
				version: item.version,
				specHash: item.specHash,
				buildHash: item.verification.build,
				status: item.status,
				serving,
				notServedReason,
				refusalsByCode: itemRefusals,
				...(itemDrifts.length > 0 ? { driftEvents: itemDrifts } : {}),
				checkAudit: summarizeCheckAudit(item, surface),
			});
		}

		const scrubbedDriftEvents = driftEvents.map((d) => ({
			...d,
			...(d.location !== undefined ? { location: scrubHealthLocation(d.location) } : {}),
		}));

		return {
			graft: 1,
			host: WEB_HOST,
			hostVersion: surface.hostVersion,
			generatedAt: nowIso(),
			surfaceHash: surface.hash ?? null,
			safeMode,
			refusalsByCode: aggregateRefusals,
			driftEvents: scrubbedDriftEvents,
			customizations: customizationReports,
			notes: [
				`Viewer roles: ${viewer.roles.length > 0 ? viewer.roles.join(', ') : 'none'}`,
				`AI allowance: ${aiAllowance.enabled ? `enabled (${aiCallCount}/${aiAllowance.maxCalls} used)` : 'disabled (zero-spend default)'}`,
			],
		};
	};

	const usableScopesFor = (customizationId: string): Record<string, boolean> => {
		const item = customizations.get(customizationId);
		if (!item || item.status !== 'active' || safeMode) {
			return usableWebScopes(surface, viewer.roles, null);
		}
		return usableWebScopes(surface, viewer.roles, item.grant);
	};

	const createCanFor = (customizationId: string) => {
		const item = customizations.get(customizationId);
		const grant = item && item.status === 'active' && !safeMode ? item.grant : null;
		return createWebCan(surface, viewer.roles, grant);
	};

	return {
		surface,
		storage,
		transport,
		handlers,
		getViewer: () => ({ id: viewer.id, roles: [...viewer.roles] }),
		setViewer(next: WebViewer) {
			if (next.id !== viewer.id) {
				viewerAccountGen += 1;
			}
			viewer = { id: next.id, roles: [...next.roles] };
			syncAllGateways();
			notify();
		},
		isSafeMode: () => safeMode,
		setSafeMode(enabled: boolean) {
			safeMode = enabled === true;
			syncAllGateways();
			notify();
		},
		getAiAllowance: () => ({ ...aiAllowance }),
		setAiAllowance(next: AiAllowance) {
			aiAllowance = normalizeAiAllowance(next);
			syncAllGateways();
			notify();
		},
		getAiCallCount: () => aiCallCount,
		resetAiCallCount() {
			aiCallCount = 0;
			notify();
		},
		install,
		activate,
		deactivate,
		remove,
		list: () => [...customizations.values()].map(cloneJson),
		get: (id: string) => {
			const item = customizations.get(id);
			return item ? cloneJson(item) : undefined;
		},
		getActiveForSlot: (slotId: string) => {
			if (safeMode) {
				return [];
			}
			const matches: InstalledWebCustomization[] = [];
			for (const item of customizations.values()) {
				if (item.status !== 'active' || !item.grant) {
					continue;
				}
				if (item.build.mount.slot !== slotId) {
					continue;
				}
				const audience = item.manifest.audience;
				if (audience && audience.length > 0 && !viewer.roles.some((r) => audience.includes(r))) {
					continue;
				}
				matches.push(cloneJson(item));
			}
			return matches;
		},
		updateSpec,
		undoActivity,
		getActivity: () => cloneJson(activity),
		getDriftEvents: () => cloneJson(driftEvents),
		getHealthReport,
		getFormattedHealthReport: () => formatHealthReport(getHealthReport()),
		publish(capability: string, event: SubscriptionEvent, input?: unknown) {
			transport.publish(capability, event, input);
		},
		createGateway: createGatewayFor,
		createCanFor,
		usableScopesFor,
		subscribeHost(listener: () => void): Unsubscribe {
			hostListeners.add(listener);
			return () => {
				hostListeners.delete(listener);
			};
		},
		dispose() {
			if (disposed) {
				return;
			}
			disposed = true;
			for (const tracked of [...activeGateways]) {
				tracked.gateway.dispose();
			}
			activeGateways.clear();
			hostListeners.clear();
			if (ownsTransport) {
				transport.close();
			}
		},
	};
}
