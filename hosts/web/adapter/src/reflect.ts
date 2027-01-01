import type { HealthReport, Surface } from '@swissspidy/graft-core';
import type { WebHost } from './host.ts';

/**
 * Read-only runtime reflection & WebMCP introspection for `@graft/web` hosts.
 *
 * Exposes a safe, immutable snapshot of the host's content-hashed surface,
 * PII-scrubbed `HealthReport`, installed customizations, recent capability
 * activity, and a plain-English agent guide—never exposing raw storage handles,
 * secret tokens, or mutation capabilities.
 */

export interface WebReflectCustomizationSummary {
	id: string;
	title: string;
	slot: string;
	version: number;
	status: string;
	specHash: string;
	grant: string[];
	forkedFromHash?: string;
}

export interface WebReflectActivitySummary {
	id: string;
	capability: string;
	outcome: string;
	code?: string;
	undoStatus?: string;
}

export interface WebReflectApi {
	surface(): Surface;
	health(): { report: HealthReport; formatted: string };
	customizations(): WebReflectCustomizationSummary[];
	activity(limit?: number): WebReflectActivitySummary[];
	guide(): string;
}

function cloneJson<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

/** Creates a read-only reflection facade over a `WebHost` instance. */
export function createWebReflect(host: WebHost): WebReflectApi {
	const readSurface = (): Surface => cloneJson(host.surface);

	const readHealth = (): { report: HealthReport; formatted: string } => ({
		report: cloneJson(host.getHealthReport()),
		formatted: host.getFormattedHealthReport(),
	});

	const readCustomizations = (): WebReflectCustomizationSummary[] =>
		host.list().map((item) => ({
			id: item.id,
			title: item.title,
			slot: item.manifest.mount.slot,
			version: item.version,
			status: item.status,
			specHash: item.specHash,
			grant: [...(item.grant ?? [])],
			...(item.provenance?.forkedFrom?.hash ? { forkedFromHash: item.provenance.forkedFrom.hash } : {}),
		}));

	const readActivity = (limit = 20): WebReflectActivitySummary[] => {
		const bounded = Math.max(0, Math.min(100, Math.floor(limit)));
		return host.getActivity().slice(0, bounded).map((entry) => ({
			id: entry.id,
			capability: entry.capability,
			outcome: entry.outcome,
			...(entry.code ? { code: entry.code } : {}),
			...(entry.undo ? { undoStatus: entry.undo.status } : {}),
		}));
	};

	const readGuide = (): string => {
		const surface = host.surface;
		const viewer = host.getViewer();
		const slots = Object.keys(surface.slots);
		const capabilities = Object.keys(surface.capabilities);
		const scopes = Object.keys(surface.scopes);
		const items = readCustomizations();
		const lines = [
			`Graft Web Host (${surface.host} ${surface.hostVersion})`,
			`Surface hash: ${surface.hash}`,
			`Safe mode: ${host.isSafeMode() ? 'ON' : 'off'}`,
			`Viewer roles: ${viewer.roles.join(', ') || 'none'}`,
			`Slots (${slots.length}): ${slots.join(', ') || 'none'}`,
			`Capabilities (${capabilities.length}): ${capabilities.join(', ') || 'none'}`,
			`Scopes (${scopes.length}): ${scopes.join(', ') || 'none'}`,
			`Installed customizations (${items.length}):`,
			...items.map(
				(c) =>
					`  - ${c.id} v${c.version} [${c.slot}] (${c.status}) grant=[${c.grant.join(', ')}]${c.forkedFromHash ? ` forkedFrom=${c.forkedFromHash}` : ''}`,
			),
			'',
			'Contract: zero generated code; bundles verify offline in ContractSandbox and activate only after explicit human scope approval.',
		];
		return lines.join('\n');
	};

	return Object.freeze({
		surface: readSurface,
		health: readHealth,
		customizations: readCustomizations,
		activity: readActivity,
		guide: readGuide,
	});
}

interface WebMcpToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	annotations?: { readOnlyHint?: boolean };
	execute(input?: Record<string, unknown>): Promise<unknown> | unknown;
}

interface WebMcpModelContext {
	registerTool(tool: WebMcpToolDefinition, options?: { signal?: AbortSignal }): unknown;
	unregisterTool?(name: string): void;
}

interface WebMcpHostTarget {
	modelContext?: WebMcpModelContext;
}

function resolveModelContext(explicit?: WebMcpHostTarget | WebMcpModelContext | null): WebMcpModelContext | undefined {
	if (explicit !== undefined) {
		if (!explicit) {
			return undefined;
		}
		if ('registerTool' in explicit && typeof explicit.registerTool === 'function') {
			return explicit;
		}
		return (explicit as WebMcpHostTarget).modelContext;
	}
	if (typeof document !== 'undefined') {
		const docCtx = (document as unknown as WebMcpHostTarget).modelContext;
		if (docCtx) {
			return docCtx;
		}
	}
	if (typeof navigator !== 'undefined') {
		return (navigator as unknown as WebMcpHostTarget).modelContext;
	}
	return undefined;
}

function extractDisposer(handle: unknown): (() => void) | undefined {
	if (typeof handle === 'function') {
		return handle as () => void;
	}
	if (handle && typeof (handle as { unregister?: unknown }).unregister === 'function') {
		return () => (handle as { unregister(): void }).unregister();
	}
	return undefined;
}

/**
 * Registers read-only WebMCP introspection tools (`graft_read_health`,
 * `graft_describe_surface`) when `document.modelContext` (preferred) or
 * `navigator.modelContext` is available.
 * Returns a cleanup function that aborts the registration signal and invokes
 * any returned disposers or `unregisterTool`.
 */
export function registerWebMcpTools(
	host: WebHost,
	target?: WebMcpHostTarget | WebMcpModelContext | null,
): () => void {
	const modelContext = resolveModelContext(target);
	if (!modelContext || typeof modelContext.registerTool !== 'function') {
		return () => {};
	}

	const reflect = createWebReflect(host);
	const controller = new AbortController();
	const registeredNames = new Set<string>();
	const disposers: Array<() => void> = [];
	let disposed = false;

	const cleanupSingle = (name: string, handle: unknown) => {
		const dispose = extractDisposer(handle);
		if (dispose) {
			try {
				dispose();
			} catch {
				// Ignore cleanup errors.
			}
		}
		if (typeof modelContext.unregisterTool === 'function') {
			try {
				modelContext.unregisterTool(name);
			} catch {
				// Ignore cleanup errors.
			}
		}
	};

	const register = (tool: WebMcpToolDefinition) => {
		try {
			const result = modelContext.registerTool(tool, { signal: controller.signal });
			if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
				Promise.resolve(result).then(
					(resolved) => {
						if (disposed) {
							cleanupSingle(tool.name, resolved);
							return;
						}
						registeredNames.add(tool.name);
						const dispose = extractDisposer(resolved);
						if (dispose) {
							disposers.push(dispose);
						}
					},
					() => {
						// Ignore rejected async registrations so they never become unhandled rejections.
					},
				);
				return;
			}
			registeredNames.add(tool.name);
			const dispose = extractDisposer(result);
			if (dispose) {
				disposers.push(dispose);
			}
		} catch {
			// Ignore duplicate or unsupported synchronous WebMCP registrations in host environments.
		}
	};

	register({
		name: 'graft_read_health',
		description: 'Read the PII-scrubbed Graft HealthReport (JSON and plain-English summary) for this web host.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		annotations: { readOnlyHint: true },
		execute: () => reflect.health(),
	});

	register({
		name: 'graft_describe_surface',
		description: 'Describe the active Graft web surface (slots, capabilities, scopes, active customizations, and plain-English guide).',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		annotations: { readOnlyHint: true },
		execute: () => ({
			surface: reflect.surface(),
			customizations: reflect.customizations(),
			guide: reflect.guide(),
		}),
	});

	return () => {
		if (disposed) {
			return;
		}
		disposed = true;
		controller.abort();
		for (const dispose of disposers) {
			try {
				dispose();
			} catch {
				// Ignore cleanup errors.
			}
		}
		if (typeof modelContext.unregisterTool === 'function') {
			for (const name of registeredNames) {
				try {
					modelContext.unregisterTool(name);
				} catch {
					// Ignore cleanup errors.
				}
			}
		}
		registeredNames.clear();
		disposers.length = 0;
	};
}
