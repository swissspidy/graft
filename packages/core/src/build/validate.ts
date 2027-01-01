import type { SchemaError as ErrorObject, Validator } from '../schema.ts';
import buildSchema from '../../../../schemas/build.schema.json' with { type: 'json' };
import { compileSchema, lazyValidator } from '../schema.ts';
import { hasErrors, type Diagnostic, type SpecLocation } from '../diagnostics.ts';
import { specKey } from '../spec/location.ts';
import { describeSchemaError, schemaErrorPath } from '../schema-errors.ts';
import type { Spec } from '../spec/types.ts';
import { hashSurface } from '../surface/hash.ts';
import type { JsonSchema, Surface } from '../surface/types.ts';
import { isCallRef, isCan, isDataRef, isDynamic, isInputRef, isItemRef, isSlotRef, isTargetRef, walkValue } from './expressions.ts';
import { canonicalJson } from '../surface/hash.ts';
import { intervalSeconds, triggerScopes } from './triggers.ts';
import { dataSourceSubscriptionMode, isLiveDataSource } from './subscriptions.ts';
import { extractRefs } from './refs.ts';
import type { BuildFormat } from './format.ts';
import type { Build, Refs, Value } from './types.ts';

const validateShape = lazyValidator<Build>(buildSchema);
const MAX_BUILD_DEPTH = 128;

function exceedsMaxDepth(root: unknown, maxDepth: number): boolean {
	if (root === null || typeof root !== 'object') {
		return false;
	}
	const ancestors = new Set<object>();
	const seenDepth = new Map<object, number>();
	const stack: Array<{ node: object; depth: number; exiting?: boolean }> = [{ node: root, depth: 0 }];
	while (stack.length > 0) {
		const frame = stack.pop()!;
		if (frame.exiting) {
			ancestors.delete(frame.node);
			continue;
		}
		const { node, depth } = frame;
		if (depth > maxDepth || ancestors.has(node)) {
			return true;
		}
		const prev = seenDepth.get(node);
		if (prev !== undefined && depth <= prev) {
			continue;
		}
		seenDepth.set(node, depth);
		ancestors.add(node);
		stack.push({ node, depth, exiting: true });
		if (Array.isArray(node)) {
			for (let i = node.length - 1; i >= 0; i--) {
				const child = node[i];
				if (child !== null && typeof child === 'object') {
					stack.push({ node: child, depth: depth + 1 });
				}
			}
		} else {
			const keys = Object.keys(node);
			for (let i = keys.length - 1; i >= 0; i--) {
				const child = (node as Record<string, unknown>)[keys[i]!];
				if (child !== null && typeof child === 'object') {
					stack.push({ node: child, depth: depth + 1 });
				}
			}
		}
	}
	return false;
}

export interface BuildValidation {
	ok: boolean;
	/** Present when there are no errors. */
	build?: Build;
	/** Refs computed from the build's content, present when the shape is valid. */
	refs?: Refs;
	diagnostics: Diagnostic[];
}

export interface ValidateBuildOptions {
	/** The format expected for this build (e.g. a host's A2UI format or `bridgeFormat`). */
	format: BuildFormat;
	/**
	 * The spec version the build claims to implement. When given, the spec
	 * id, criteria coverage and requested scopes are checked too.
	 */
	spec?: { spec: Spec; hash: string };
	/**
	 * Validating an upgrade candidate: the mount may differ from the spec's
	 * (re-anchored), and scopes the spec does not request are warnings (the
	 * candidate needs approval) instead of errors.
	 */
	upgrade?: boolean;
}

/**
 * Validates a build against the surface it targets: shape, its UI (by its
 * format), data sources and their inputs (with bindings exempted), check
 * coverage, and that its stored refs match the refs computed from its
 * content.
 */
export async function validateBuild(value: unknown, surface: Surface, options: ValidateBuildOptions): Promise<BuildValidation> {
	if (exceedsMaxDepth(value, MAX_BUILD_DEPTH)) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: 'error',
					code: 'build-too-deep',
					message: `The build exceeds the maximum nesting depth of ${MAX_BUILD_DEPTH}.`,
					path: '/',
				},
			],
		};
	}
	if (!validateShape(value)) {
		return {
			ok: false,
			diagnostics: (validateShape.errors ?? []).map((error) => ({
				severity: 'error',
				code: 'build-schema',
				message: describeSchemaError(error, '', 'The build'),
				path: schemaErrorPath(error) || '/',
			})),
		};
	}
	const build = value;
	const diagnostics: Diagnostic[] = [];
	const error = (code: string, path: string, message: string) => diagnostics.push({ severity: 'error', code, path, message });

	// Target surface.
	const surfaceHash = surface.hash ?? (await hashSurface(surface));
	if (build.surface.host !== surface.host || build.surface.hash !== surfaceHash) {
		error('build-surface-mismatch', '/surface', `The build targets ${build.surface.host} surface ${build.surface.hash}, not ${surface.host} ${surfaceHash}.`);
	}

	// Mount.
	const { slot: slotId, ...mountOptions } = build.mount;
	const slot = Object.hasOwn(surface.slots, slotId) ? surface.slots[slotId] : undefined;
	if (!slot) {
		error('build-unknown-slot', '/mount/slot', `Unknown slot "${slotId}".`);
	} else if (slot.options !== undefined) {
		const validateMountOptions = compileSchema(slot.options);
		if (!validateMountOptions(mountOptions)) {
			for (const mountError of validateMountOptions.errors ?? []) {
				error('build-mount-invalid-options', `/mount${schemaErrorPath(mountError)}`, describeSchemaError(mountError, '/mount', '"mount"'));
			}
		}
	}
	const slotProps = slot && typeof slot.provides === 'object' ? Object.keys((slot.provides.properties as object | undefined) ?? {}) : [];

	// The UI, in a format that validates it.
	const { format } = options;
	if (!format.handles(build)) {
		error('build-unknown-format', '/ui', `The UI is in a format this tool does not support (${build.ui.protocol}, catalog ${build.ui.catalogId}).`);
		return { ok: false, diagnostics };
	}
	diagnostics.push(...format.validate(build, surface, options.spec?.spec));

	// Expressions in data source inputs.
	const checkExpressions = (root: Value | undefined, base: string) =>
		walkValue(root, base, (item, path, { inLoop }) => {
			if (isDataRef(item) && !Object.hasOwn(build.data, item.$data.split('.')[0] ?? '')) {
				error('build-unknown-data', path, `"${item.$data}" does not start with a declared data source (${Object.keys(build.data).join(', ') || 'none'}).`);
			}
			if (isSlotRef(item) && !slotProps.includes(item.$slot.split('.')[0] ?? '')) {
				error('build-unknown-slot-prop', path, `Slot "${build.mount.slot}" does not provide "${item.$slot}".`);
			}
			if (isCan(item) && !Object.hasOwn(surface.scopes, item.$can)) {
				error('build-unknown-scope', path, `Unknown scope "${item.$can}".`);
			}
			if (isTargetRef(item)) {
				error('build-target-outside-trigger', path, `"$target" only reads a trigger's target, in its "where" and "input".`);
			}
			if (isInputRef(item) || isCallRef(item) || (isItemRef(item) && !inLoop)) {
				error('build-bridge-expr-outside-bridge', path, '"$input", "$call", and "$item" are only valid inside bridge methods or loop expressions.');
			}
		});

	// Data sources.
	for (const [name, source] of Object.entries(build.data)) {
		const path = `/data/${name}`;
		const capability = Object.hasOwn(surface.capabilities, source.call) ? surface.capabilities[source.call] : undefined;
		if (!capability) {
			error('build-unknown-capability', `${path}/call`, `Unknown capability "${source.call}".`);
			continue;
		}
		if (capability.kind !== 'read') {
			error('build-data-not-read', `${path}/call`, `Data source "${name}" uses "${source.call}", which writes. Data sources must only read.`);
		} else if (isLiveDataSource(source)) {
			if (!capability.subscription) {
				error(
					'data-source-not-subscribable',
					`${path}/live`,
					`Data source "${name}" opts into live updates, but "${source.call}" does not declare "subscription".`,
				);
			} else {
				if (capability.guards?.userActivation === true) {
					error(
						'data-source-subscription-user-activation',
						`${path}/live`,
						`Data source "${name}" cannot subscribe to "${source.call}", which requires user activation.`,
					);
				}
				const mode = dataSourceSubscriptionMode(source);
				if (mode !== undefined && !capability.subscription.modes.includes(mode)) {
					error(
						'data-source-subscription-mode',
						`${path}/live/mode`,
						`Data source "${name}" requests subscription mode "${mode}", which "${source.call}" does not support (supported: ${capability.subscription.modes.join(', ')}).`,
					);
				}
			}
		}
		checkAgainstSchema(capability.input, source.input ?? null, `${path}/input`, `Input for "${source.call}"`, diagnostics, source.input === undefined);
		checkExpressions(source.input, `${path}/input`);
	}

	// Triggers.
	diagnostics.push(...validateTriggers(build, surface, options));

	// Refs are computed, never trusted.
	const refs = extractRefs(build, surface, format);
	if (canonicalJson(refs) !== canonicalJson(build.refs)) {
		error('build-refs-mismatch', '/refs', 'The stored refs do not match the build content. Recompute them (graft build --fix-refs).');
	}

	// Against the spec.
	if (options.spec) {
		const { spec, hash } = options.spec;
		const against = (diagnostic: Diagnostic, location: SpecLocation | undefined) => diagnostics.push(location ? { ...diagnostic, spec: location } : diagnostic);
		if (build.spec.id !== spec.manifest.id) {
			against(
				{ severity: 'error', code: 'build-spec-mismatch', path: '/spec/id', message: `The build is for ${build.spec.id}, not ${spec.manifest.id}.` },
				specKey(spec, '/id'),
			);
		} else if (build.spec.hash !== hash) {
			error('build-spec-mismatch', '/spec/hash', `The build is for ${build.spec.id} ${build.spec.hash}, not ${spec.manifest.id} ${hash}.`);
		}
		if (build.mount.slot !== spec.manifest.mount.slot && !options.upgrade) {
			against(
				{ severity: 'error', code: 'build-spec-mismatch', path: '/mount/slot', message: `The spec mounts at "${spec.manifest.mount.slot}", the build at "${build.mount.slot}".` },
				specKey(spec, '/mount/slot'),
			);
		}
		for (const scope of refs.scopes) {
			if (!spec.manifest.permissions.includes(scope)) {
				against(
					{
						severity: options.upgrade ? 'warning' : 'error',
						code: 'build-scope-not-requested',
						path: '/refs/scopes',
						message: `The build needs "${scope}", which the spec does not request.`,
					},
					specKey(spec, '/permissions'),
				);
			}
		}
		const criteria = new Set(spec.criteria.map((c) => c.id));
		build.checks.forEach((check, i) => {
			if (!criteria.has(check.criterion)) {
				error('build-unknown-criterion', `/checks/${i}/criterion`, `No acceptance criterion "${check.criterion}" in the spec.`);
			}
		});
		for (const criterion of spec.criteria) {
			if (!build.checks.some((check) => check.criterion === criterion.id)) {
				against(
					{
						severity: 'warning',
						code: 'build-criterion-unchecked',
						path: '/checks',
						message: `Criterion "${criterion.id}" has no check, so nothing verifies it.`,
					},
					{ line: criterion.line },
				);
			}
		}
	}

	if (hasErrors(diagnostics)) {
		return { ok: false, refs, diagnostics };
	}
	return { ok: true, build, refs, diagnostics };
}

/**
 * Validates a value that may contain binding expressions. Bindings are
 * swapped for null, and errors located at a binding (or inside one) are
 * dropped: their values are only known at runtime.
 */
export function checkAgainstSchema(
	schema: JsonSchema,
	value: unknown,
	base: string,
	what: string,
	diagnostics: Diagnostic[],
	absent = false,
): void {
	if (absent) {
		value = undefined;
	}
	const bindingPaths: string[] = [];
	const replaced = replaceBindings(value, '', bindingPaths);
	const validate = compile(schema);
	if (replaced === undefined || validate(replaced)) {
		return;
	}
	for (const e of validate.errors ?? []) {
		const at = schemaErrorPath(e);
		if (bindingPaths.some((p) => at === p || at.startsWith(`${p}/`)) || underBindingAlternative(e, bindingPaths)) {
			continue;
		}
		diagnostics.push({
			severity: 'error',
			code: 'build-invalid-value',
			path: base + at,
			message: `${what}: ${describeSchemaError(e, '', 'value')}`,
		});
	}
}

/** anyOf/oneOf errors are reported on the parent; drop them when a binding sits directly there. */
function underBindingAlternative(error: ErrorObject, bindingPaths: string[]): boolean {
	return (error.keyword === 'anyOf' || error.keyword === 'oneOf') && bindingPaths.includes(error.instancePath);
}

function replaceBindings(value: unknown, path: string, found: string[]): unknown {
	if (isDynamic(value)) {
		found.push(path);
		return null;
	}
	if (Array.isArray(value)) {
		return value.map((item, i) => replaceBindings(item, `${path}/${i}`, found));
	}
	if (typeof value === 'object' && value !== null) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, replaceBindings(item, `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, found)]),
		);
	}
	return value;
}

function compile(schema: JsonSchema): Validator {
	return compileSchema(schema);
}

/**
 * Validates a build's triggers (ADR 0010) against the surface and the
 * spec: the host runs triggers, each trigger is one the spec declares, runs
 * when the spec says, within the host's bounds, calls only capabilities the
 * host lets triggers use, reads only its target, and needs no scope beyond
 * the permissions the spec lists for it.
 */
function validateTriggers(build: Build, surface: Surface, options: ValidateBuildOptions): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const error = (code: string, path: string, message: string) => diagnostics.push({ severity: 'error', code, path, message });
	const triggers = build.triggers ?? {};
	const declared = options.spec?.spec.manifest.triggers ?? {};
	const inSpec = (pointer: string) => (options.spec ? { spec: specKey(options.spec.spec, pointer) } : {});
	if (options.spec) {
		for (const id of Object.keys(declared)) {
			if (!Object.hasOwn(triggers, id)) {
				diagnostics.push({
					severity: 'error',
					code: 'build-trigger-missing',
					path: '/triggers',
					message: `The spec declares trigger "${id}", which the build does not implement.`,
					...inSpec(`/triggers/${pointerKey(id)}`),
				});
			}
		}
	}
	const ids = Object.keys(triggers);
	if (ids.length === 0) {
		return diagnostics;
	}
	const host = surface.triggers;
	if (!host) {
		error('build-triggers-unsupported', '/triggers', `${surface.host} ${surface.hostVersion} does not run triggers.`);
		return diagnostics;
	}

	for (const [id, trigger] of Object.entries(triggers)) {
		const path = `/triggers/${id}`;
		const spec = Object.hasOwn(declared, id) ? declared[id] : undefined;
		if (options.spec && !spec) {
			diagnostics.push({ severity: 'error', code: 'build-trigger-undeclared', path, message: `The spec declares no trigger "${id}".`, ...inSpec('/triggers') });
		}

		// When.
		if (trigger.schedule) {
			const seconds = intervalSeconds(trigger.schedule);
			if (!(seconds >= host.minInterval)) {
				error('build-trigger-too-often', `${path}/schedule/every`, `Triggers run at most every ${host.minInterval / 60} minutes; "${trigger.schedule.every}" is more often.`);
			}
			if (trigger.schedule.at && !trigger.schedule.every.endsWith('d')) {
				error('build-trigger-at', `${path}/schedule/at`, 'A time of day ("at") only goes with a schedule in days.');
			}
		}
		if (trigger.event && !Object.hasOwn(host.events, trigger.event)) {
			error('build-trigger-unknown-event', `${path}/event`, `Unknown event "${trigger.event}". Available: ${Object.keys(host.events).join(', ') || 'none'}.`);
		}
		if (spec && canonicalJson({ schedule: trigger.schedule ?? null, event: trigger.event ?? null }) !== canonicalJson({ schedule: spec.schedule ?? null, event: spec.event ?? null })) {
			// An upgrade may follow the host renaming the spec's event (a declared migration); the spec keeps
			// the old name until it is edited. Running on any other event than the spec's needs a new spec.
			const renamed =
				options.upgrade === true &&
				trigger.event !== undefined &&
				spec.event !== undefined &&
				(surface.migrations ?? []).some((m) => m.op === 'rename' && m.kind === 'event' && m.from === spec.event && m.to === trigger.event);
			diagnostics.push({
				severity: renamed ? 'warning' : 'error',
				code: 'build-trigger-when-mismatch',
				path,
				message: `Trigger "${id}" must run when the spec says (${canonicalJson(spec.schedule ?? spec.event)}).`,
				...inSpec(`/triggers/${pointerKey(id)}/${spec.schedule ? 'schedule' : 'event'}`),
			});
		}

		// What it reads and calls.
		let itemSchema: JsonSchema | undefined;
		if (trigger.targets) {
			const capability = Object.hasOwn(surface.capabilities, trigger.targets.call) ? surface.capabilities[trigger.targets.call] : undefined;
			if (!capability) {
				error('build-unknown-capability', `${path}/targets/call`, `Unknown capability "${trigger.targets.call}".`);
			} else {
				if (capability.kind !== 'read') {
					error('build-data-not-read', `${path}/targets/call`, `Targets come from "${trigger.targets.call}", which writes. Targets must only read.`);
				}
				if (!host.capabilities.includes(trigger.targets.call)) {
					error('build-trigger-capability', `${path}/targets/call`, `Triggers may not use "${trigger.targets.call}". They may use: ${host.capabilities.join(', ')}.`);
				}
				if (capability.guards?.userActivation === true) {
					error('build-trigger-user-activation', `${path}/targets/call`, `Trigger "${id}" may not read targets from "${trigger.targets.call}", which requires user activation.`);
				}
				checkAgainstSchema(capability.input, trigger.targets.input ?? null, `${path}/targets/input`, `Input for "${trigger.targets.call}"`, diagnostics, trigger.targets.input === undefined);
				itemSchema = listItemSchema(capability.output, trigger.targets.items ?? 'items');
			}
			walkValue(trigger.targets.input, `${path}/targets/input`, (item, at) => {
				if (isDynamic(item) || isCan(item)) {
					error('build-trigger-expression', at, 'Targets are read with a fixed input: no bindings, permission checks or computed values.');
				}
			});
		} else if (trigger.event) {
			itemSchema = Object.hasOwn(host.events, trigger.event) ? host.events[trigger.event]?.provides : undefined;
		}
		const capability = Object.hasOwn(surface.capabilities, trigger.call) ? surface.capabilities[trigger.call] : undefined;
		if (!capability) {
			error('build-unknown-capability', `${path}/call`, `Unknown capability "${trigger.call}".`);
		} else {
			if (!host.capabilities.includes(trigger.call)) {
				error('build-trigger-capability', `${path}/call`, `Triggers may not use "${trigger.call}". They may use: ${host.capabilities.join(', ')}.`);
			}
			if (capability.guards?.userActivation === true) {
				error('build-trigger-user-activation', `${path}/call`, `Trigger "${id}" may not call "${trigger.call}", which requires user activation.`);
			}
			checkAgainstSchema(capability.input, trigger.input ?? null, `${path}/input`, `Input for "${trigger.call}"`, diagnostics, trigger.input === undefined);
		}

		// Expressions read the target and nothing else: there is no viewer, slot or page data.
		const targetProps = schemaProperties(itemSchema);
		for (const key of ['where', 'input'] as const) {
			walkValue(trigger[key], `${path}/${key}`, (item, at, { inLoop }) => {
				if (isDataRef(item) || isSlotRef(item) || isCan(item) || isInputRef(item) || isCallRef(item) || (isItemRef(item) && !inLoop)) {
					error('build-trigger-expression', at, 'A trigger has no viewer, slot, bridge input or data sources: read its target with "$target".');
				}
				if (isTargetRef(item) && targetProps && !targetProps.includes(item.$target.split('.')[0] ?? '')) {
					error('build-trigger-unknown-target-prop', at, `The target has no "${item.$target.split('.')[0]}". It has: ${targetProps.join(', ')}.`);
				}
			});
		}

		// Scopes: only what the spec lists for the trigger.
		if (spec) {
			for (const scope of triggerScopes(trigger, surface)) {
				if (!spec.permissions.includes(scope)) {
					diagnostics.push({
						severity: options.upgrade ? 'warning' : 'error',
						code: 'build-trigger-scope-not-requested',
						path,
						message: `Trigger "${id}" needs "${scope}", which the spec does not list for it.`,
						...inSpec(`/triggers/${pointerKey(id)}/permissions`),
					});
				}
			}
		}
	}
	return diagnostics;
}

/** A key as one segment of a JSON pointer (RFC 6901). */
function pointerKey(key: string): string {
	return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** The schema of a list's items in a capability's output, at a dotted path. */
function listItemSchema(output: JsonSchema, path: string): JsonSchema | undefined {
	let schema: unknown = output;
	for (const segment of path.split('.').filter(Boolean)) {
		const properties = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
		schema = properties && Object.hasOwn(properties, segment) ? properties[segment] : undefined;
	}
	return (schema as { items?: JsonSchema } | undefined)?.items;
}

/** The property names an object schema declares, or undefined when it does not say. */
function schemaProperties(schema: JsonSchema | undefined): string[] | undefined {
	const properties = typeof schema === 'object' ? (schema.properties as Record<string, unknown> | undefined) : undefined;
	return properties ? Object.keys(properties) : undefined;
}
