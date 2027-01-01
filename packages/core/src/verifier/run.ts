import { BridgeInvokeError, isBridgeBuild } from '../bridge/types.ts';
import { evaluate, isAction, resolveStepInput, type EvalContext } from '../build/evaluate.ts';
import type { BuildFormat } from '../build/format.ts';
import { buildHash } from '../build/hash.ts';
import { removeRow } from '../build/rows.ts';
import { dataSourceSubscriptionMode, isLiveDataSource, type SubscriptionEvent } from '../build/subscriptions.ts';
import { triggerLimit, type TriggerRun } from '../build/triggers.ts';
import type { Build, Check, CheckStep } from '../build/types.ts';
import { createGuardTracker, enforceCeilings, GuardError } from '../gateway/guards.ts';
import { processSubscriptionEvent } from '../gateway/subscriptions.ts';
import type { Spec } from '../spec/types.ts';
import { canonicalJson, hashSurface } from '../surface/hash.ts';
import type { SubscriptionMode, Surface } from '../surface/types.ts';
import { FixtureError, SandboxCallError, type Sandbox } from './sandbox.ts';
import { allActions, type Snapshot, type SnapshotAction, type SnapshotInput } from './snapshot.ts';

type VerifySnapshot = (build: Build, ctx: EvalContext, entered: Record<string, Record<string, unknown>>) => Snapshot;

interface VerifyOptionsBase {
	build: Build;
	spec: Spec;
	surface: Surface;
	sandbox: Sandbox;
	/**
	 * Host permission check from the scopes the user can use, the same
	 * function the host's renderer uses (with per-object refinement).
	 */
	createCan(usable: Record<string, boolean>): EvalContext['can'];
	/** The grant to simulate. Default: the permissions the spec requests. */
	grant?: string[];
	/** The grant of each trigger's service identity to simulate. Default: the permissions the spec lists for it. */
	triggerGrant?: Record<string, string[]>;
	/**
	 * When true, attach the final rendered snapshots of each check to its
	 * `CheckResult` so callers can diff an upgraded build against a baseline
	 * verification (ADR 0025). Default false.
	 */
	captureSnapshots?: boolean;
}

export type VerifyOptions = VerifyOptionsBase &
	(
		| {
				/** The format used to snapshot or invoke the build. */
				format: BuildFormat;
				/**
				 * Reads the build's UI into a snapshot instead of asking `format`.
				 * `entered` is what the viewer typed so far: input group, then
				 * input id, as the snapshot's `inputs` name them.
				 */
				snapshot?: VerifySnapshot;
		  }
		| {
				format?: BuildFormat;
				snapshot: VerifySnapshot;
		  }
	);

export interface InvokeRecord {
	step: number;
	method: string;
	returned?: unknown;
	refused?: { code?: string; message: string };
}

export interface CheckResult {
	criterion: string;
	/** Index of the check in the build. */
	check: number;
	passed: boolean;
	/** Plain-language reasons, empty when passed. */
	failures: string[];
	/** Rendered snapshots captured when `captureSnapshots: true` was passed to `verifyBuild`. */
	snapshots?: Snapshot[];
	/** Bridge method invocation outcomes captured when `captureSnapshots: true` was passed to `verifyBuild`. */
	invocations?: InvokeRecord[];
}

export interface Verification {
	passed: boolean;
	/**
	 * Content hash of the build that was verified (`buildHash`). It binds
	 * the record to that build: a build changed afterwards, even in a way
	 * that keeps it valid, no longer has a passing verification. Records
	 * made before builds were named have none, and count as unverified.
	 */
	build?: string;
	spec: { id: string; hash: string };
	surface: { host: string; hostVersion: string; hash: string };
	results: CheckResult[];
	/** Criteria without any check; they are not verified. */
	unchecked: string[];
	verifiedAt: string;
}

/** One place the build renders: a slot instance with its data and snapshot. */
interface Instance {
	slot: Record<string, unknown>;
	data: Record<string, unknown>;
	/** What the viewer entered (and what local events set): input group, then id. */
	entered: Record<string, Record<string, unknown>>;
	snapshot: Snapshot;
}

const PENDING_CALL_SETTLE_MS = 500;

async function waitForPendingCalls(pending: Set<Promise<unknown>>, timeoutMs: number): Promise<boolean> {
	if (pending.size === 0) {
		return true;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const deadline = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, timeoutMs);
		});
		await Promise.race([Promise.allSettled([...pending]).then(() => undefined), deadline]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
	return pending.size === 0;
}

/**
 * Runs every check of a build against a sandbox. Each check starts from a
 * clean sandbox with its own fixtures, renders the build headlessly for the
 * `view_as` user through real capability calls, performs its steps and
 * evaluates its expectations over the resulting snapshot.
 *
 * The grant is simulated as the spec's requested permissions: verification
 * answers "does this build meet the criteria once approved".
 */
export async function verifyBuild(options: VerifyOptions): Promise<Verification> {
	const { build, spec } = options;
	const results: CheckResult[] = [];
	const pendingCalls = new Set<Promise<unknown>>();
	let sandboxTainted = false;
	await options.sandbox.prepare?.(options.surface);
	for (const [index, check] of build.checks.entries()) {
		if (sandboxTainted || (index > 0 && pendingCalls.size > 0 && !(await waitForPendingCalls(pendingCalls, PENDING_CALL_SETTLE_MS)))) {
			sandboxTainted = true;
			results.push({
				criterion: check.criterion,
				check: index,
				passed: false,
				failures: ['Sandbox call from a previous check did not settle after timeout; refusing to reuse tainted sandbox.'],
			});
			continue;
		}
		results.push(await runCheck(options, check, index, pendingCalls));
	}
	const checked = new Set(build.checks.map((c) => c.criterion));
	const unchecked = spec.criteria.map((c) => c.id).filter((id) => !checked.has(id));
	const surfaceHash = await hashSurface(options.surface);
	return {
		passed: results.every((r) => r.passed) && unchecked.length === 0,
		build: await buildHash(build),
		spec: { id: spec.manifest.id, hash: build.spec.hash },
		surface: { host: options.surface.host, hostVersion: options.surface.hostVersion, hash: surfaceHash },
		results,
		unchecked,
		verifiedAt: new Date().toISOString(),
	};
}

async function runCheck(
	options: VerifyOptions,
	check: Check,
	index: number,
	pendingCalls: Set<Promise<unknown>>,
): Promise<CheckResult> {
	const { build, spec, sandbox } = options;
	const failures: string[] = [];
	const result = (snapshots?: Snapshot[], capturedInvocations?: InvokeRecord[]): CheckResult => ({
		criterion: check.criterion,
		check: index,
		passed: failures.length === 0,
		failures,
		...(snapshots ? { snapshots } : {}),
		...(capturedInvocations && capturedInvocations.length > 0 ? { invocations: capturedInvocations } : {}),
	});

	const permissions = options.grant ?? spec.manifest.permissions;
	const fixtures = check.fixtures ?? {};
	let users: Record<string, string[]>;
	let scopes: Record<string, Record<string, boolean>> | undefined;
	if (!sandbox.arrange) {
		await sandbox.reset();
	}
	try {
		if (sandbox.arrange) {
			({ users, scopes } = await sandbox.arrange(fixtures, permissions));
		} else {
			({ users } = await sandbox.seed(fixtures));
		}
	} catch (error) {
		if (!(error instanceof FixtureError)) {
			throw error;
		}
		failures.push(`The check's fixtures cannot be created: ${error.message}`);
		return result();
	}
	const viewer = check.view_as ?? Object.keys(users)[0];
	if (!viewer || !Object.hasOwn(users, viewer)) {
		failures.push(`The check views as "${viewer ?? '(nobody)'}", who is not in its fixtures.`);
		return result();
	}

	const audience = spec.manifest.audience ?? [];
	const applies = audience.length === 0 || users[viewer]!.some((role) => audience.includes(role));
	const viewerScopes = scopes ? (scopes[viewer] ?? {}) : await sandbox.scopes(viewer, permissions);
	const can = options.createCan(viewerScopes);
	// The check's clock: now, or later than the fixtures by `clock.advanceDays`.
	const now = Date.now() + (check.clock?.advanceDays ?? 0) * 24 * 60 * 60 * 1000;
	const guards = createGuardTracker({ now: () => now });
	const call = async (capability: string, input: unknown, userActivated = false): Promise<unknown> => {
		// The gateway's checks, as the host runtime applies them.
		const declared = Object.hasOwn(options.surface.capabilities, capability) ? options.surface.capabilities[capability] : undefined;
		if (!build.refs.capabilities.includes(capability) || !declared) {
			throw new SandboxCallError('graft_capability_not_in_build', `The build does not use "${capability}".`);
		}
		if (!declared.scopes.every((scope) => permissions.includes(scope))) {
			throw new SandboxCallError('graft_not_granted', `"${capability}" needs scopes the spec does not request.`);
		}
		const guardKey = `cap:${capability}`;
		const refusal = guards.checkGuards(guardKey, declared.guards, { now, userActivated });
		if (refusal) {
			throw new GuardError(refusal.code, refusal.message, refusal.retryAfterMs);
		}
		const tracked = declared.guards?.maxConcurrency !== undefined;
		let started = false;
		let released = false;
		const releaseOnce = () => {
			if (tracked && !released) {
				released = true;
				guards.releaseConcurrency(guardKey);
			}
		};
		try {
			return await enforceCeilings(
				() => {
					const promise = Promise.resolve(sandbox.call(viewer, capability, input));
					started = true;
					pendingCalls.add(promise);
					// Release concurrency and untrack only when the underlying sandbox call settles
					// (not on timeout), using .then(onSettle, onSettle) so post-timeout rejections
					// never create unhandled rejections.
					const onSettle = () => {
						pendingCalls.delete(promise);
						releaseOnce();
					};
					promise.then(onSettle, onSettle);
					return promise;
				},
				{
					timeoutMs: declared.guards?.timeoutMs,
					maxOutputBytes: declared.guards?.maxOutputBytes,
				},
			);
		} finally {
			if (!started) {
				releaseOnce();
			}
		}
	};

	const loadData = async (slot: Record<string, unknown>, names = Object.keys(build.data), data: Record<string, unknown> = {}) => {
		const next = { ...data };
		for (const name of names) {
			const source = Object.hasOwn(build.data, name) ? build.data[name] : undefined;
			if (!source) {
				continue;
			}
			try {
				next[name] = await call(source.call, evaluate(source.input, { data: {}, slot, can, now }) ?? null, false);
			} catch (error) {
				delete next[name];
				failures.push(`Loading "${name}" failed: ${describeError(error)}.`);
			}
		}
		return next;
	};

	const snap = (instance: Omit<Instance, 'snapshot'>): Instance => {
		const ctx = { data: instance.data, slot: instance.slot, can, now };
		const snapshot = options.snapshot ? options.snapshot(build, ctx, instance.entered) : options.format!.snapshot(build, ctx, instance.entered);
		for (const problem of snapshot.problems ?? []) {
			if (!failures.includes(problem)) {
				failures.push(problem);
			}
		}
		// Actions outside tables apply to the slot instance (e.g. the row's post).
		const subject = slotRecord(instance.slot);
		snapshot.actions = (snapshot.actions ?? []).map((action) => (action.row === undefined ? { ...action, row: subject } : action));
		if (snapshot.inputs) {
			snapshot.inputs = snapshot.inputs.map((input) => ({ ...input, row: subject }));
		}
		return { ...instance, snapshot };
	};

	const render = async (): Promise<Instance[]> => {
		if (!applies) {
			return [];
		}
		const instances: Instance[] = [];
		const { slot: slotId, ...mountOptions } = build.mount;
		for (const slot of await sandbox.slotInstances(viewer, slotId, mountOptions)) {
			instances.push(snap({ slot, data: await loadData(slot), entered: {} }));
		}
		return instances;
	};

	let view = await render();
	// Retained subscription baselines for live sources when slotInstances() returns [].
	const unmountedData = new Map<string, unknown>();
	// Direct calls: whether each was refused, by action id and row.
	const direct: Array<{ id: string; row: unknown; refused?: string }> = [];
	// What each trigger run did, latest last, for "run" expectations.
	const runs: TriggerRun[] = [];
	// What each bridge method invocation returned or was refused with.
	const invocations: InvokeRecord[] = [];

	for (const [i, written] of (check.steps ?? []).entries()) {
		let step: CheckStep = written;
		if ('invoke' in step) {
			if (!options.format?.invoke) {
				failures.push(`Step ${i + 1}: this build format does not support invoking "${step.invoke}".`);
				return result();
			}
			const userActivated = step.userActivation === true;
			if (!applies) {
				invocations.push({
					step: i + 1,
					method: step.invoke,
					refused: { code: 'graft_not_allowed', message: `Viewer "${viewer}" is not in the spec's audience.` },
				});
				continue;
			}
			try {
				const returned = await options.format.invoke(build, step.invoke, step.input, {
					call: (cap, inp, meta) => call(cap, inp, meta?.userActivated === true),
					surface: options.surface,
					guards,
					guardKeyPrefix: 'check',
					userActivated,
					now,
					can,
					slot: view[0]?.slot ?? {},
					data: view[0]?.data ?? {},
				});
				invocations.push({ step: i + 1, method: step.invoke, returned });
			} catch (error) {
				invocations.push({
					step: i + 1,
					method: step.invoke,
					refused: { code: errorCode(error), message: describeError(error) },
				});
			}
			continue;
		}
		if ('push' in step) {
			if (!applies) {
				continue;
			}
			const capability = resolvePushCapability(step.push, options.surface);
			const declared = Object.hasOwn(options.surface.capabilities, capability) ? options.surface.capabilities[capability] : undefined;
			if (!declared) {
				failures.push(`Step ${i + 1}: unknown capability "${capability}" (graft_capability_not_in_build).`);
				return result();
			}
			if (declared.kind !== 'read' || !declared.subscription) {
				failures.push(`Step ${i + 1}: capability "${capability}" does not support live subscriptions (graft_not_subscribable).`);
				return result();
			}
			if (declared.guards?.userActivation === true) {
				failures.push(`Step ${i + 1}: capability "${capability}" requires user activation and cannot be subscribed to (graft_user_activation_required).`);
				return result();
			}
			if (declared.scopes.some((scope) => !permissions.includes(scope) || !Object.hasOwn(viewerScopes, scope) || viewerScopes[scope] !== true)) {
				failures.push(`Step ${i + 1}: "${capability}" needs scopes that are not granted (graft_not_granted).`);
				return result();
			}
			const liveSources = Object.entries(build.data).filter(
				([, source]) => source.call === capability && isLiveDataSource(source),
			);
			if (liveSources.length === 0) {
				failures.push(`Step ${i + 1}: the build has no live data source subscribed to "${capability}" (graft_subscription_not_in_build).`);
				return result();
			}
			if (declared.subscription.maxSubscribers !== undefined) {
				const subscriberCount = Math.max(1, view.length) * liveSources.length;
				if (subscriberCount > declared.subscription.maxSubscribers) {
					failures.push(
						`Step ${i + 1}: "${capability}" exceeds its subscriber limit (${subscriberCount} > ${declared.subscription.maxSubscribers}) (graft_subscriber_limit).`,
					);
					return result();
				}
			}
			if (step.data !== undefined && step.ops !== undefined) {
				failures.push(`Step ${i + 1}: push step for "${capability}" cannot specify both "data" and "ops".`);
				return result();
			}
			const inferredMode: SubscriptionMode =
				step.mode ?? (step.ops !== undefined ? 'patch' : step.data !== undefined ? 'snapshot' : 'invalidate');
			if (inferredMode === 'invalidate' && (step.data !== undefined || step.ops !== undefined)) {
				failures.push(`Step ${i + 1}: push step for "${capability}" in "invalidate" mode cannot specify "data" or "ops".`);
				return result();
			}
			if (inferredMode === 'snapshot' && step.ops !== undefined) {
				failures.push(`Step ${i + 1}: push step for "${capability}" in "snapshot" mode cannot specify "ops".`);
				return result();
			}
			if (inferredMode === 'patch' && step.data !== undefined) {
				failures.push(`Step ${i + 1}: push step for "${capability}" in "patch" mode cannot specify "data".`);
				return result();
			}
			if (!declared.subscription.modes.includes(inferredMode)) {
				failures.push(
					`Step ${i + 1}: subscription mode "${inferredMode}" is not supported by "${capability}" (graft_subscription_mode_unsupported).`,
				);
				return result();
			}
			if (inferredMode === 'snapshot' && step.data === undefined) {
				failures.push(`Step ${i + 1}: push step for "${capability}" in "snapshot" mode requires "data".`);
				return result();
			}
			if (inferredMode === 'patch' && !Array.isArray(step.ops)) {
				failures.push(`Step ${i + 1}: push step for "${capability}" in "patch" mode requires an "ops" array.`);
				return result();
			}
			const event: SubscriptionEvent =
				inferredMode === 'snapshot'
					? { type: 'snapshot', data: step.data }
					: inferredMode === 'patch'
						? { type: 'patch', ops: step.ops! }
						: { type: 'invalidate' };

			const matchedTargets: Array<{
				instIdx: number;
				name: string;
				source: (typeof liveSources)[number][1];
				evaluatedInput: unknown;
			}> = [];
			for (let instIdx = 0; instIdx < view.length; instIdx += 1) {
				const instance = view[instIdx]!;
				for (const [name, source] of liveSources) {
					const evaluatedInput = evaluate(source.input, { data: {}, slot: instance.slot, can, now }) ?? null;
					if (step.input !== undefined && !matchesRecord(step.input, evaluatedInput)) {
						continue;
					}
					matchedTargets.push({ instIdx, name, source, evaluatedInput });
				}
			}
			if (step.input !== undefined && matchedTargets.length === 0) {
				failures.push(`Step ${i + 1}: no live data source subscribed to "${capability}" matched input ${describeMatcher(step.input)}.`);
				return result();
			}
			const modeCheckSources = matchedTargets.length > 0 ? matchedTargets.map((t) => [t.name, t.source] as const) : liveSources;
			for (const [name, source] of modeCheckSources) {
				const requestedMode = dataSourceSubscriptionMode(source);
				if (requestedMode !== undefined && requestedMode !== inferredMode) {
					failures.push(
						`Step ${i + 1}: live data source "${name}" requested mode "${requestedMode}", which does not match pushed mode "${inferredMode}" (graft_subscription_mode_unsupported).`,
					);
					return result();
				}
			}
			if (declared.subscription.minIntervalMs !== undefined || declared.subscription.rateLimit !== undefined) {
				const guardKeys =
					matchedTargets.length > 0
						? matchedTargets.map((target) => `sub:${target.instIdx}:${target.name}:${capability}`)
						: liveSources.map(([name]) => `sub:unmounted:${name}:${capability}`);
				for (const subGuardKey of guardKeys) {
					const refusal = guards.checkGuards(
						subGuardKey,
						{
							...(declared.subscription.minIntervalMs !== undefined ? { cooldownMs: declared.subscription.minIntervalMs } : {}),
							...(declared.subscription.rateLimit !== undefined ? { rateLimit: declared.subscription.rateLimit } : {}),
						},
						{ now },
					);
					if (refusal) {
						failures.push(`Step ${i + 1}: push for "${capability}" was refused: ${refusal.message} (${refusal.code}).`);
						return result();
					}
				}
			}
			const pushTargets = collectPushInputs(matchedTargets, step.input);
			if (inferredMode === 'invalidate') {
				const processed = processSubscriptionEvent(declared, undefined, event, {
					allowedModes: declared.subscription.modes,
					maxOutputBytes: declared.guards?.maxOutputBytes,
				});
				if (!processed.ok) {
					failures.push(`Step ${i + 1}: push for "${capability}" failed: ${processed.error.code}: ${processed.error.message}`);
					return result();
				}
				try {
					if (sandbox.push) {
						for (const targetInput of pushTargets) {
							await sandbox.push(capability, processed.event, targetInput);
						}
					}
				} catch (error) {
					failures.push(`Step ${i + 1}: push for "${capability}" failed: ${describeError(error)}.`);
					return result();
				}
				if (matchedTargets.length === 0) {
					for (const [name] of liveSources) {
						unmountedData.delete(name);
					}
				}
				const namesByInst = new Map<number, string[]>();
				for (const target of matchedTargets) {
					const list = namesByInst.get(target.instIdx) ?? [];
					list.push(target.name);
					namesByInst.set(target.instIdx, list);
				}
				const nextView: Instance[] = [];
				for (let instIdx = 0; instIdx < view.length; instIdx += 1) {
					const instance = view[instIdx]!;
					const names = namesByInst.get(instIdx);
					if (!names || names.length === 0) {
						nextView.push(instance);
						continue;
					}
					const nextData = await loadData(instance.slot, names, instance.data);
					nextView.push(snap({ slot: instance.slot, data: nextData, entered: instance.entered }));
				}
				view = nextView;
				continue;
			}

			const nextDataByInst = new Map<number, Record<string, unknown>>();
			let deliveredEvent: SubscriptionEvent | undefined;
			if (matchedTargets.length === 0) {
				for (const [name, source] of liveSources) {
					const requestedMode = dataSourceSubscriptionMode(source);
					const allowedModes = requestedMode !== undefined ? [requestedMode] : declared.subscription.modes;
					const processed = processSubscriptionEvent(declared, unmountedData.get(name), event, {
						allowedModes,
						maxOutputBytes: declared.guards?.maxOutputBytes,
					});
					if (!processed.ok) {
						failures.push(`Step ${i + 1}: push for "${capability}" failed: ${processed.error.code}: ${processed.error.message}`);
						return result();
					}
					unmountedData.set(name, processed.nextValue);
					deliveredEvent = processed.event;
				}
			} else {
				for (const target of matchedTargets) {
					const currentData = nextDataByInst.get(target.instIdx) ?? { ...view[target.instIdx]!.data };
					const requestedMode = dataSourceSubscriptionMode(target.source);
					const allowedModes = requestedMode !== undefined ? [requestedMode] : declared.subscription.modes;
					const processed = processSubscriptionEvent(declared, currentData[target.name], event, {
						allowedModes,
						maxOutputBytes: declared.guards?.maxOutputBytes,
					});
					if (!processed.ok) {
						failures.push(`Step ${i + 1}: push for "${capability}" failed: ${processed.error.code}: ${processed.error.message}`);
						return result();
					}
					currentData[target.name] = processed.nextValue;
					nextDataByInst.set(target.instIdx, currentData);
					deliveredEvent = processed.event;
				}
			}
			if (deliveredEvent !== undefined && sandbox.push) {
				try {
					for (const targetInput of pushTargets) {
						await sandbox.push(capability, deliveredEvent, targetInput);
					}
				} catch (error) {
					failures.push(`Step ${i + 1}: push for "${capability}" failed: ${describeError(error)}.`);
					return result();
				}
			}
			view = view.map((instance, instIdx) => {
				const nextData = nextDataByInst.get(instIdx);
				return nextData ? snap({ slot: instance.slot, data: nextData, entered: instance.entered }) : instance;
			});
			continue;
		}
		if ('trigger' in step) {
			const trigger = build.triggers && Object.hasOwn(build.triggers, step.trigger) ? build.triggers[step.trigger] : undefined;
			if (!trigger) {
				failures.push(`Step ${i + 1}: the build has no trigger "${step.trigger}".`);
				return result();
			}
			if (!sandbox.fire) {
				failures.push(`Step ${i + 1}: this host's sandbox cannot run triggers.`);
				return result();
			}
			const declared = spec.manifest.triggers && Object.hasOwn(spec.manifest.triggers, step.trigger) ? spec.manifest.triggers[step.trigger] : undefined;
			const grant = (options.triggerGrant && Object.hasOwn(options.triggerGrant, step.trigger) ? options.triggerGrant[step.trigger] : undefined) ?? declared?.permissions ?? [];
			const fire = { build, trigger: step.trigger, grant, limit: triggerLimit(declared, options.surface), now };
			runs.push(await sandbox.fire(step.target ? { ...fire, target: step.target } : fire));
			// What the viewer sees afterwards.
			view = await render();
			continue;
		}
		if ('fill' in step) {
			// Typing into an input: it now shows the value.
			const target = findInput(view, step.fill, step.row);
			if (!target) {
				failures.push(`Step ${i + 1}: no "${step.fill}" input${step.row ? ` for ${describeMatcher(step.row)}` : ''}.`);
				return result();
			}
			const { instance, input } = target;
			const entered = { ...instance.entered, [input.group]: putEntered(instance.entered[input.group], input.id, step.value) };
			view = view.map((item) => (item === instance ? snap({ slot: item.slot, data: item.data, entered }) : item));
			continue;
		}
		let dropped: ReturnType<typeof findDrop>;
		if ('drop' in step) {
			// Dragging is pressing the action the record has for where it lands.
			dropped = findDrop(view, step.drop, step.on);
			if (!dropped) {
				failures.push(`Step ${i + 1}: ${describeMatcher(step.drop)} cannot be dropped on "${step.on}".`);
				return result();
			}
			step = { action: dropped.action.id, row: step.drop };
		}
		// A drop presses the very button found for that target: another of the card's buttons may share its id.
		const found = dropped ?? findAction(view, step.action, step.row, step.direct === true);
		if (!found) {
			failures.push(`Step ${i + 1}: no ${step.direct ? '' : 'available '}"${step.action}" action${step.row ? ` for ${describeMatcher(step.row)}` : ''}.`);
			return result();
		}
		const { instance, action } = found;
		if (step.direct && !isAction(action.action)) {
			failures.push(`Step ${i + 1}: "${step.action}" calls no capability, so it cannot be called directly.`);
			return result();
		}
		if (action.event) {
			// A local action: what it sets is kept with what the viewer entered (latest last), and the snapshot draws it.
			const { group, name, payload } = action.event;
			const entered = { ...instance.entered, [group]: putEntered(instance.entered[group], name, payload) };
			view = view.map((item) => (item === instance ? snap({ slot: item.slot, data: item.data, entered }) : item));
			continue;
		}
		if (!isAction(action.action)) {
			failures.push(`Step ${i + 1}: "${step.action}" does nothing.`);
			return result();
		}
		const stored: Array<[string, unknown]> = [];
		try {
			if (action.action.steps && action.action.steps.length > 0) {
				const stepOutputs: Record<string, unknown> = Object.create(null);
				for (const actionStep of action.action.steps) {
					const stepInput = resolveStepInput(actionStep.input ?? null, stepOutputs, action.action.context ?? {});
					const output = await call(actionStep.capability, stepInput, true);
					if (actionStep.as) {
						stepOutputs[actionStep.as] = output;
					}
					if (actionStep.store) {
						stored.push([actionStep.store, output ?? null]);
					}
				}
			} else {
				const output = await call(action.action.capability, action.action.input ?? null, true);
				if (action.action.store) {
					stored.push([action.action.store, output ?? null]);
				}
			}
			if (step.direct) {
				direct.push({ id: step.action, row: action.row });
			}
		} catch (error) {
			if (!step.direct) {
				failures.push(`Step ${i + 1}: "${step.action}" was refused: ${describeError(error)}.`);
				return result();
			}
			// Refused: nothing changed, so nothing to refresh.
			direct.push({ id: step.action, row: action.row, refused: describeError(error) });
			continue;
		}
		let nextEntered = instance.entered;
		if (stored.length > 0) {
			let nextSurface: Record<string, unknown> = { ...(instance.entered.surface ?? {}) };
			for (const [pointer, value] of stored) {
				nextSurface = putEntered(nextSurface, pointer, value);
			}
			nextEntered = { ...instance.entered, surface: nextSurface };
		}
		let reload = false;
		let data = instance.data;
		const refresh: string[] = [];
		for (const op of action.action.then) {
			const sep = op.indexOf(':');
			if (sep === -1) {
				continue;
			}
			const kind = op.slice(0, sep);
			const target = op.slice(sep + 1);
			if (kind === 'refresh') {
				refresh.push(target);
			} else if (kind === 'remove-row') {
				if (Object.hasOwn(data, target)) {
					data = { ...data, [target]: removeRow(data[target], action.action.row) };
				}
			} else if (kind === 'reload') {
				if (target === 'page') {
					reload = true;
				}
			}
		}
		if (!reload && refresh.length > 0) {
			data = await loadData(instance.slot, refresh, data);
		}
		view = reload ? await render() : view.map((item) => (item === instance ? snap({ slot: item.slot, data, entered: nextEntered }) : item));
	}

	const refusalExpectations = check.expect.filter((e) => Object.hasOwn(e, 'invokeRefused') && typeof e.invokeRefused === 'string');
	const isAssertedRefusal = (inv: InvokeRecord): boolean =>
		refusalExpectations.some(
			(e) => e.invokeRefused === inv.method && (typeof e.code !== 'string' || e.code === inv.refused?.code),
		);
	const expectsInvokeReturn = check.expect.some(
		(e) => Object.hasOwn(e, 'returned') || Object.hasOwn(e, 'returnedMatches') || Object.hasOwn(e, 'returnedExcludesKeys'),
	);
	const latestInvocation = invocations.at(-1);
	for (const inv of invocations) {
		if (!inv.refused || isAssertedRefusal(inv)) {
			continue;
		}
		if (expectsInvokeReturn && inv === latestInvocation) {
			continue;
		}
		failures.push(`Step ${inv.step}: invoking "${inv.method}" was refused: ${inv.refused.message}.`);
	}

	const merged: Snapshot = {
		texts: view.flatMap((i) => i.snapshot.texts),
		tables: view.flatMap((i) => i.snapshot.tables),
		actions: view.flatMap((i) => i.snapshot.actions),
		inputs: view.flatMap((i) => i.snapshot.inputs ?? []),
	};
	for (const expectation of check.expect) {
		const failure =
			expectationProblem(expectation) ??
			(Object.hasOwn(expectation, 'run')
				? expectRun(expectation.run, runs)
				: Object.hasOwn(expectation, 'refused')
					? refusedFailure(expectation, direct)
					: Object.hasOwn(expectation, 'invokeRefused')
						? invokeRefusedFailure(expectation, invocations)
						: Object.hasOwn(expectation, 'returned') ||
							  Object.hasOwn(expectation, 'returnedMatches') ||
							  Object.hasOwn(expectation, 'returnedExcludesKeys')
							? invokeReturnFailure(expectation, invocations)
							: await evaluateExpectation(expectation, merged, sandbox));
		if (failure) {
			failures.push(failure);
		}
	}
	return result(
		options.captureSnapshots ? (isBridgeBuild(build) ? [] : view.map((item) => item.snapshot)) : undefined,
		options.captureSnapshots && invocations.length > 0 ? invocations : undefined,
	);
}

function invokeRefusedFailure(expectation: Record<string, unknown>, invocations: InvokeRecord[]): string | undefined {
	const method = String(expectation.invokeRefused);
	const expectedCode = typeof expectation.code === 'string' ? expectation.code : undefined;
	const calls = invocations.filter((inv) => inv.method === method);
	if (calls.length === 0) {
		return `Expected invoking "${method}" to be refused, but the check makes no {"invoke": "${method}"} step.`;
	}
	const refused = calls.filter((inv) => inv.refused !== undefined);
	if (refused.length === 0) {
		return `Expected invoking "${method}" to be refused, but it succeeded.`;
	}
	if (expectedCode !== undefined && !refused.some((inv) => inv.refused?.code === expectedCode)) {
		const codes = refused.map((inv) => inv.refused?.code ?? '(no code)');
		return `Expected invoking "${method}" to be refused with code "${expectedCode}", found ${list(codes)}.`;
	}
	return undefined;
}

function invokeReturnFailure(expectation: Record<string, unknown>, invocations: InvokeRecord[]): string | undefined {
	const latest = invocations.at(-1);
	if (!latest) {
		return 'Expected an invoked bridge method return value, but the check has no "invoke" step.';
	}
	if (latest.refused) {
		return `Expected invoking "${latest.method}" to return a value, but it was refused: ${latest.refused.message}.`;
	}
	if (Object.hasOwn(expectation, 'returned')) {
		if (canonicalJson(latest.returned ?? null) !== canonicalJson(expectation.returned ?? null)) {
			return `Expected "${latest.method}" to return ${canonicalJson(expectation.returned ?? null)}, found ${canonicalJson(latest.returned ?? null)}.`;
		}
		return undefined;
	}
	if (Object.hasOwn(expectation, 'returnedMatches')) {
		const matcher = expectation.returnedMatches as Record<string, unknown>;
		if (!matchesRecord(matcher, latest.returned)) {
			return `Expected "${latest.method}" to return matching ${canonicalJson(matcher)}, found ${canonicalJson(latest.returned ?? null)}.`;
		}
		return undefined;
	}
	if (Object.hasOwn(expectation, 'returnedExcludesKeys')) {
		const forbidden = new Set(expectation.returnedExcludesKeys as string[]);
		const hits = findForbiddenKeys(latest.returned, forbidden);
		if (hits.length > 0) {
			return `Expected "${latest.method}" return value to exclude keys ${list([...forbidden])}, but found ${list(hits)}.`;
		}
		return undefined;
	}
	return undefined;
}

function findForbiddenKeys(value: unknown, forbidden: ReadonlySet<string>): string[] {
	const hits: string[] = [];
	const visited = new Set<object>();
	const walk = (node: unknown, path: string): void => {
		if (node === null || node === undefined || typeof node !== 'object') {
			return;
		}
		if (visited.has(node)) {
			return;
		}
		visited.add(node);
		if (Array.isArray(node)) {
			node.forEach((item, index) => walk(item, `${path}[${index}]`));
			return;
		}
		for (const key of Object.getOwnPropertyNames(node)) {
			const nextPath = path ? `${path}.${key}` : key;
			if (forbidden.has(key)) {
				hits.push(nextPath);
			}
			walk((node as Record<string, unknown>)[key], nextPath);
		}
	};
	walk(value, '');
	return hits;
}

/**
 * A "run" expectation: what the latest run (of a trigger, when named) did.
 * `calls` counts the calls that went through, `failed` those refused or
 * failing, `skipped` matched targets over the cap.
 */
function expectRun(expected: unknown, runs: TriggerRun[]): string | undefined {
	const want = (expected ?? {}) as { trigger?: string; calls?: number; failed?: number; skipped?: number; matched?: number; status?: string };
	const run = runs.filter((r) => want.trigger === undefined || r.trigger === want.trigger).at(-1);
	const which = want.trigger !== undefined ? `"${want.trigger}"` : 'a trigger';
	if (!run) {
		return `Expected ${which} to have run, but it did not.`;
	}
	const actual = {
		calls: run.calls.filter((c) => c.ok).length,
		failed: run.calls.filter((c) => !c.ok).length,
		skipped: run.skipped,
		matched: run.matched,
		status: run.status,
	};
	const wrong = (['calls', 'failed', 'skipped', 'matched', 'status'] as const).filter((key) => want[key] !== undefined && want[key] !== actual[key]);
	if (wrong.length === 0) {
		return undefined;
	}
	const errors = [...new Set(run.calls.flatMap((c) => (c.error ? [c.error] : [])).concat(run.error ? [run.error] : []))];
	return `Expected the run of ${which} to have ${wrong.map((key) => `${key} ${JSON.stringify(want[key])}`).join(', ')}, found ${wrong.map((key) => `${key} ${JSON.stringify(actual[key])}`).join(', ')}${errors.length ? ` (${errors.join('; ')})` : ''}.`;
}

function findInput(view: Instance[], id: string, matcher?: Record<string, unknown>): { instance: Instance; input: SnapshotInput } | undefined {
	for (const instance of view) {
		for (const input of instance.snapshot.inputs ?? []) {
			if (input.id === id && (!matcher || matchesRecord(matcher, input.row))) {
				return { instance, input };
			}
		}
	}
	return undefined;
}

/** {"refused": "<action id>", "row": {...}}: a direct call of that action (for that row) was refused. */
function refusedFailure(expectation: Record<string, unknown>, direct: Array<{ id: string; row: unknown; refused?: string }>): string | undefined {
	const id = String(expectation.refused);
	const matcher = expectation.row as Record<string, unknown> | undefined;
	const calls = direct.filter((call) => call.id === id && (!matcher || matchesRecord(matcher, call.row)));
	const where = `"${id}"${matcher ? ` for ${describeMatcher(matcher)}` : ''}`;
	if (calls.length === 0) {
		return `Expected a direct call of ${where} to be refused, but the check makes none (a step {"action": "${id}", "direct": true}).`;
	}
	return calls.every((call) => call.refused !== undefined) ? undefined : `Expected a direct call of ${where} to be refused, but it went through.`;
}

/** The action a record uses when it is dropped on `zone`, if the viewer can use it. */
function findDrop(view: Instance[], matcher: Record<string, unknown>, zone: string): { instance: Instance; action: SnapshotAction } | undefined {
	for (const instance of view) {
		for (const action of allActions(instance.snapshot)) {
			if (action.dropTarget === zone && action.available && matchesRecord(matcher, action.row)) {
				return { instance, action };
			}
		}
	}
	return undefined;
}

/** An action by id (and row): one the viewer can use, or with `direct`, any that calls a capability. */
function findAction(view: Instance[], id: string, matcher?: Record<string, unknown>, direct = false): { instance: Instance; action: SnapshotAction } | undefined {
	for (const instance of view) {
		for (const action of allActions(instance.snapshot)) {
			if (action.id === id && (action.available || direct) && (!matcher || matchesRecord(matcher, action.row))) {
				return { instance, action };
			}
		}
	}
	return undefined;
}

/**
 * Evaluates one expectation. Known kinds: rows, columns, text, action.
 * Anything else is a host assertion handed to the sandbox.
 */
async function evaluateExpectation(expectation: Record<string, unknown>, snapshot: Snapshot, sandbox: Sandbox): Promise<string | undefined> {
	if (Object.hasOwn(expectation, 'rows')) {
		// The first list, or with "in", the lists drawn in the place of that name (e.g. a column's drop target).
		const expected = expectation.rows as string[];
		const zone = typeof expectation.in === 'string' ? expectation.in : undefined;
		const tables = zone === undefined ? snapshot.tables.slice(0, 1) : snapshot.tables.filter((t) => t.zone === zone);
		const actual = tables.flatMap((table) => table.rows.map((row) => row.label));
		const where = zone === undefined ? '' : ` in "${zone}"`;
		if (tables.length === 0 && expected.length > 0) {
			return `Expected rows ${list(expected)}${where}, but nothing${where} lists rows.`;
		}
		return sameSet(expected, actual) ? undefined : `Expected rows ${list(expected)}${where}, found ${list(actual)}.`;
	}
	if (Object.hasOwn(expectation, 'columns')) {
		const expected = expectation.columns as string[];
		const actual = snapshot.tables[0]?.columns ?? [];
		return canonicalJson(expected) === canonicalJson(actual) ? undefined : `Expected columns ${list(expected)}, found ${list(actual)}.`;
	}
	if (Object.hasOwn(expectation, 'text')) {
		const expected = String(expectation.text);
		return snapshot.texts.some((text) => text.includes(expected)) ? undefined : `Expected the text "${expected}" to be shown.`;
	}
	if (Object.hasOwn(expectation, 'cell')) {
		const cell = (expectation.cell ?? {}) as { row?: Record<string, unknown>; column?: string; text?: string; tone?: string };
		const row = snapshot.tables.flatMap((t) => t.rows).find((r) => !cell.row || matchesRecord(cell.row, r.record));
		const where = `the "${cell.column}" cell${cell.row ? ` for ${describeMatcher(cell.row)}` : ''}`;
		if (!row) {
			return `Expected ${where}, but no such row is listed.`;
		}
		const col = String(cell.column);
		const actual = row.cells && Object.hasOwn(row.cells, col) ? row.cells[col] : undefined;
		if (!actual) {
			return `Expected ${where}, but the row has no such column.`;
		}
		if (cell.text !== undefined && !actual.text.includes(String(cell.text))) {
			return `Expected ${where} to show "${cell.text}", found "${actual.text}".`;
		}
		if (cell.tone !== undefined && actual.tone !== cell.tone) {
			return `Expected ${where} to be marked "${cell.tone}", found ${actual.tone ? `"${actual.tone}"` : 'no mark'}.`;
		}
		return undefined;
	}
	if (Object.hasOwn(expectation, 'input')) {
		// What an input shows: {"input": "title", "value": "...", "row": {...}}.
		const id = String(expectation.input);
		const matcher = expectation.row as Record<string, unknown> | undefined;
		const input = (snapshot.inputs ?? []).find((i) => i.id === id && (!matcher || matchesRecord(matcher, i.row)));
		const where = matcher ? ` for ${describeMatcher(matcher)}` : '';
		if (!input) {
			return `Expected a "${id}" input${where}, but there is none.`;
		}
		if (canonicalJson(input.value ?? null) !== canonicalJson(expectation.value ?? null)) {
			return `Expected the "${id}" input${where} to show ${canonicalJson(expectation.value ?? null)}, found ${canonicalJson(input.value ?? null)}.`;
		}
		return undefined;
	}
	if (Object.hasOwn(expectation, 'action')) {
		const id = String(expectation.action);
		const matcher = expectation.row as Record<string, unknown> | undefined;
		const wanted = expectation.available !== false;
		const available = allActions(snapshot).some((a) => a.id === id && a.available && (!matcher || matchesRecord(matcher, a.row)));
		if (available === wanted) {
			return undefined;
		}
		const where = matcher ? ` for ${describeMatcher(matcher)}` : '';
		return wanted ? `Expected "${id}" to be available${where}, but it is not.` : `Expected "${id}" not to be available${where}, but it is.`;
	}
	const kinds = Object.keys(expectation);
	if (kinds.length !== 1) {
		return `Unknown expectation ${canonicalJson(expectation)}.`;
	}
	const [kind] = kinds as [string];
	const { ok, actual } = await sandbox.assert(kind, expectation[kind]);
	return ok ? undefined : `Expected ${kind} ${canonicalJson(expectation[kind])}, found ${canonicalJson(actual ?? null)}.`;
}

const VIEW_KINDS = [
	'rows',
	'columns',
	'text',
	'cell',
	'input',
	'action',
	'run',
	'refused',
	'returned',
	'returnedMatches',
	'returnedExcludesKeys',
	'invokeRefused',
];
const VIEW_KEYS: Record<string, readonly string[]> = {
	rows: ['rows', 'in'],
	columns: ['columns'],
	text: ['text'],
	cell: ['cell'],
	input: ['input', 'value', 'row'],
	action: ['action', 'available', 'row'],
	refused: ['refused', 'row'],
	run: ['run'],
	returned: ['returned'],
	returnedMatches: ['returnedMatches'],
	returnedExcludesKeys: ['returnedExcludesKeys'],
	invokeRefused: ['invokeRefused', 'code'],
};
const CELL_KEYS = ['row', 'column', 'text', 'tone'];
const RUN_KEYS = ['trigger', 'calls', 'failed', 'skipped', 'matched', 'status'];
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/**
 * Why an expectation cannot be evaluated as written, if it cannot: a check
 * with a malformed expectation fails with that reason, it neither passes
 * by having part of it ignored nor stops the whole run.
 */
export function expectationProblem(expectation: Record<string, unknown>): string | undefined {
	const kinds = VIEW_KINDS.filter((kind) => Object.hasOwn(expectation, kind));
	if (kinds.length > 1) {
		return `The expectation ${canonicalJson(expectation)} names ${list(kinds)}: an expectation checks one thing, so only the first would count. Write one expectation for each.`;
	}
	if (kinds.length === 1) {
		const kind = kinds[0]!;
		const allowed = VIEW_KEYS[kind]!;
		const extra = Object.keys(expectation).filter((key) => !allowed.includes(key));
		if (extra.length > 0) {
			return `The "${kind}" expectation has unexpected ${extra.length === 1 ? 'key' : 'keys'} ${list(extra)} (allowed: ${list([...allowed])}).`;
		}
	} else {
		const keys = Object.keys(expectation);
		if (keys.length === 0) {
			return `The expectation ${canonicalJson(expectation)} is empty: write one expectation.`;
		}
		if (keys.length > 1) {
			return `The expectation ${canonicalJson(expectation)} names ${list(keys)}: an expectation checks one thing. Write one expectation for each.`;
		}
	}
	if (Object.hasOwn(expectation, 'rows')) {
		if (!strings(expectation.rows)) {
			return `"rows" must be a list of row labels, not ${canonicalJson(expectation.rows ?? null)}.`;
		}
		if (expectation.in !== undefined && typeof expectation.in !== 'string') {
			return `"in" on a "rows" expectation must be a string, not ${canonicalJson(expectation.in)}.`;
		}
	}
	if (Object.hasOwn(expectation, 'columns') && !strings(expectation.columns)) {
		return `"columns" must be a list of column labels, not ${canonicalJson(expectation.columns ?? null)}.`;
	}
	if (Object.hasOwn(expectation, 'text') && typeof expectation.text !== 'string') {
		return `"text" must be a string, not ${canonicalJson(expectation.text ?? null)}.`;
	}
	if (Object.hasOwn(expectation, 'cell')) {
		if (!isPlainObject(expectation.cell)) {
			return `"cell" must be an object with "column" and "text" or "tone", not ${canonicalJson(expectation.cell ?? null)}.`;
		}
		const cell = expectation.cell;
		const extra = Object.keys(cell).filter((key) => !CELL_KEYS.includes(key));
		if (extra.length > 0) {
			return `"cell" has unexpected ${extra.length === 1 ? 'key' : 'keys'} ${list(extra)} (allowed: ${list(CELL_KEYS)}).`;
		}
		if (!isNonEmptyString(cell.column)) {
			return `"cell" must name a non-empty string "column", not ${canonicalJson(cell.column ?? null)}.`;
		}
		if (cell.text !== undefined && typeof cell.text !== 'string') {
			return `"cell.text" must be a string, not ${canonicalJson(cell.text)}.`;
		}
		if (cell.tone !== undefined && typeof cell.tone !== 'string') {
			return `"cell.tone" must be a string, not ${canonicalJson(cell.tone)}.`;
		}
		if (cell.text === undefined && cell.tone === undefined) {
			return `"cell" for column "${cell.column}" must specify at least one of "text" or "tone".`;
		}
		if (cell.row !== undefined && !isPlainObject(cell.row)) {
			return `"cell.row" must be an object, not ${canonicalJson(cell.row)}.`;
		}
	}
	if (Object.hasOwn(expectation, 'action')) {
		if (!isNonEmptyString(expectation.action)) {
			return `"action" must be a non-empty string, not ${canonicalJson(expectation.action ?? null)}.`;
		}
		if (expectation.available !== undefined && typeof expectation.available !== 'boolean') {
			return `"available" on an "action" expectation must be a boolean, not ${canonicalJson(expectation.available)}.`;
		}
		if (expectation.row !== undefined && !isPlainObject(expectation.row)) {
			return `"row" on an "action" expectation must be an object, not ${canonicalJson(expectation.row)}.`;
		}
	}
	if (Object.hasOwn(expectation, 'input')) {
		if (!isNonEmptyString(expectation.input)) {
			return `"input" must be a non-empty string, not ${canonicalJson(expectation.input ?? null)}.`;
		}
		if (!Object.hasOwn(expectation, 'value')) {
			return `"input" expectation for "${expectation.input}" must include "value".`;
		}
		if (expectation.row !== undefined && !isPlainObject(expectation.row)) {
			return `"row" on an "input" expectation must be an object, not ${canonicalJson(expectation.row)}.`;
		}
	}
	if (Object.hasOwn(expectation, 'refused')) {
		if (!isNonEmptyString(expectation.refused)) {
			return `"refused" must be a non-empty string, not ${canonicalJson(expectation.refused ?? null)}.`;
		}
		if (expectation.row !== undefined && !isPlainObject(expectation.row)) {
			return `"row" on a "refused" expectation must be an object, not ${canonicalJson(expectation.row)}.`;
		}
	}
	if (Object.hasOwn(expectation, 'run')) {
		if (!isPlainObject(expectation.run)) {
			return `"run" must be an object, not ${canonicalJson(expectation.run ?? null)}.`;
		}
		const run = expectation.run;
		const extra = Object.keys(run).filter((key) => !RUN_KEYS.includes(key));
		if (extra.length > 0) {
			return `"run" has unexpected ${extra.length === 1 ? 'key' : 'keys'} ${list(extra)} (allowed: ${list(RUN_KEYS)}).`;
		}
		if (run.trigger !== undefined && !isNonEmptyString(run.trigger)) {
			return `"run.trigger" must be a non-empty string, not ${canonicalJson(run.trigger)}.`;
		}
		for (const key of ['calls', 'failed', 'skipped', 'matched'] as const) {
			if (run[key] !== undefined && (typeof run[key] !== 'number' || !Number.isFinite(run[key]))) {
				return `"run.${key}" must be a number, not ${canonicalJson(run[key])}.`;
			}
		}
		if (run.status !== undefined && typeof run.status !== 'string') {
			return `"run.status" must be a string, not ${canonicalJson(run.status)}.`;
		}
		if (
			run.calls === undefined &&
			run.failed === undefined &&
			run.skipped === undefined &&
			run.matched === undefined &&
			run.status === undefined
		) {
			return '"run" must specify at least one of "calls", "failed", "skipped", "matched" or "status".';
		}
	}
	if (Object.hasOwn(expectation, 'returnedMatches') && !isPlainObject(expectation.returnedMatches)) {
		return `"returnedMatches" must be an object, not ${canonicalJson(expectation.returnedMatches ?? null)}.`;
	}
	if (Object.hasOwn(expectation, 'returnedExcludesKeys')) {
		if (!strings(expectation.returnedExcludesKeys) || expectation.returnedExcludesKeys.length === 0) {
			return `"returnedExcludesKeys" must be a non-empty list of key names, not ${canonicalJson(expectation.returnedExcludesKeys ?? null)}.`;
		}
	}
	if (Object.hasOwn(expectation, 'invokeRefused')) {
		if (!isNonEmptyString(expectation.invokeRefused)) {
			return `"invokeRefused" must be a non-empty string, not ${canonicalJson(expectation.invokeRefused ?? null)}.`;
		}
		if (expectation.code !== undefined && !isNonEmptyString(expectation.code)) {
			return `"code" on an "invokeRefused" expectation must be a non-empty string, not ${canonicalJson(expectation.code)}.`;
		}
	}
	return undefined;
}

/**
 * Unwraps a single-subject slot instance (e.g. `{ post: { title } }` → `{ title }`)
 * so row matchers target the slot's subject directly without falling back to
 * arbitrary nested objects like `author`.
 */
function slotRecord(slot: Record<string, unknown>): Record<string, unknown> {
	const values = Object.values(slot);
	if (values.length === 1 && typeof values[0] === 'object' && values[0] !== null && !Array.isArray(values[0])) {
		return values[0] as Record<string, unknown>;
	}
	return slot;
}

/**
 * Whether a record matches a matcher: every matcher key equals the
 * record's own property of that name.
 */
export function matchesRecord(matcher: Record<string, unknown>, record: unknown): boolean {
	if (typeof record !== 'object' || record === null || Array.isArray(record)) {
		return false;
	}
	const obj = record as Record<string, unknown>;
	return Object.entries(matcher).every(([key, value]) => canonicalJson(Object.hasOwn(obj, key) ? (obj[key] ?? null) : null) === canonicalJson(value));
}

function sameSet(a: string[], b: string[]): boolean {
	return canonicalJson([...a].sort()) === canonicalJson([...b].sort());
}

function putEntered(group: Record<string, unknown> | undefined, key: string, value: unknown): Record<string, unknown> {
	const { [key]: _previous, ...rest } = group ?? {};
	return { ...rest, [key]: value };
}

function list(items: string[]): string {
	return items.length ? items.map((i) => `"${i}"`).join(', ') : '(none)';
}

function describeMatcher(matcher: Record<string, unknown>): string {
	return Object.entries(matcher)
		.map(([key, value]) => `${key} ${JSON.stringify(value)}`)
		.join(', ');
}

function errorCode(error: unknown): string | undefined {
	if (error instanceof SandboxCallError || error instanceof GuardError || error instanceof BridgeInvokeError) {
		return error.code;
	}
	if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
		return (error as { code: string }).code;
	}
	return undefined;
}

function describeError(error: unknown): string {
	if (error instanceof SandboxCallError || error instanceof GuardError || error instanceof BridgeInvokeError) {
		return `${error.message} (${error.code})`;
	}
	return error instanceof Error ? error.message : String(error);
}

/**
 * Why a verification record does not show that this build passed its
 * checks, or undefined when it does: it must name this exact build, its
 * spec version and its surface, and have one passing result for each of
 * the build's checks, in order, with no criterion left unchecked. Both
 * may come from a file or a request, so neither is trusted to be well
 * formed.
 */
export async function verificationProblem(verification: Verification | undefined, build: Build): Promise<string | undefined> {
	if (!verification) {
		return 'The build has no verification.';
	}
	if (verification.build === undefined) {
		return 'The verification does not name the build it verified; it was made before verifications did.';
	}
	if (verification.build !== (await buildHash(build))) {
		return 'The verification is for another build: the build changed after it was verified.';
	}
	if (verification.spec?.id !== build.spec?.id || verification.spec?.hash !== build.spec?.hash) {
		return 'The verification is for another version of the spec.';
	}
	if (verification.surface?.hash !== build.surface?.hash) {
		return 'The verification is for another surface.';
	}
	const results = Array.isArray(verification.results) ? verification.results : [];
	const checks = Array.isArray(build.checks) ? build.checks : [];
	// A build with no checks verifies nothing, so a record with no results never passes.
	const covered =
		results.length > 0 &&
		results.length === checks.length &&
		results.every((r, i) => r?.passed === true && Array.isArray(r.failures) && r.failures.length === 0 && r.check === i && r.criterion === checks[i]?.criterion) &&
		Array.isArray(verification.unchecked) &&
		verification.unchecked.length === 0;
	if (verification.passed !== true || !covered) {
		return 'The build did not pass all of its checks.';
	}
	return undefined;
}

/**
 * Resolves a frozen check's `push` capability name through declared capability
 * rename migrations on `surface` so migrated builds pass frozen checks without
 * rewriting them.
 */
function resolvePushCapability(name: string, surface: Surface): string {
	if (Object.hasOwn(surface.capabilities, name)) {
		return name;
	}
	const migrations = surface.migrations;
	if (!Array.isArray(migrations) || migrations.length === 0) {
		return name;
	}
	let current = name;
	const seen = new Set<string>([current]);
	for (const migration of migrations) {
		if (migration.op === 'rename' && migration.kind === 'capability' && migration.from === current) {
			if (seen.has(migration.to)) {
				break;
			}
			current = migration.to;
			seen.add(current);
			if (Object.hasOwn(surface.capabilities, current)) {
				return current;
			}
		}
	}
	return current;
}

/**
 * Collects unique target inputs to pass to `sandbox.push(capability, event, input)`
 * for matched live sources (or falls back to `[stepInput]` when unmounted).
 */
function collectPushInputs(
	matchedTargets: ReadonlyArray<{ evaluatedInput: unknown }>,
	stepInput: unknown,
): unknown[] {
	if (matchedTargets.length === 0) {
		return [stepInput];
	}
	const unique: unknown[] = [];
	const seen = new Set<string>();
	for (const target of matchedTargets) {
		const key = canonicalJson(target.evaluatedInput ?? null);
		if (!seen.has(key)) {
			seen.add(key);
			unique.push(target.evaluatedInput);
		}
	}
	return unique;
}
