import { useCallback, useEffect, useInsertionEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import {
	applySubscriptionPatch,
	canonicalJson,
	dataSourceSubscriptionMode,
	evaluate,
	isAction,
	isLiveDataSource,
	removeRow,
	resolveStepInput,
	type Action,
	type Build,
	type EvalContext,
	type SubscriptionEvent,
	type SubscriptionMode,
	type SubscriptionPatchOp,
	type SubscriptionRevocationReason,
	type SubscriptionUpdate,
	type Unsubscribe,
} from '@swissspidy/graft-core/runtime';

export { removeRow };
export type {
	SubscriptionEvent,
	SubscriptionMode,
	SubscriptionPatchOp,
	SubscriptionRevocationReason,
	SubscriptionUpdate,
	Unsubscribe,
};

/** Runs capability calls (and optional live read subscriptions) for a rendered build; the host enforces the grant. */
export interface Gateway {
	call(capability: string, input: unknown): Promise<unknown>;
	subscribe?(
		capability: string,
		input: unknown,
		onUpdate: (update: SubscriptionUpdate) => void,
		options?: { mode?: SubscriptionMode },
	): Unsubscribe | Promise<Unsubscribe>;
}

export interface Notice {
	status: 'success' | 'error';
	message: string;
}

export interface GraftRootProps {
	build: Build;
	gateway: Gateway;
	/**
	 * Props the slot provides, e.g. the current post. Updates are read by
	 * subsequent loads and actions without resetting state; pass a new React
	 * `key` when switching to a different subject.
	 */
	slot?: Record<string, unknown>;
	/** Host permission check behind `$can`. */
	can: EvalContext['can'];
	onNotice?(notice: Notice): void;
	/** Called for `reload:page`. */
	onReload?(): void;
	/** Draws the build's UI (its format's renderer). */
	ui: ComponentType<UiRootProps>;
}

/**
 * What a UI format's renderer gets: the loaded data sources, and `invoke`
 * for the actions its events resolve to, so `then`, notices and reloads
 * work the same in every format.
 */
export interface UiRootProps {
	build: Build;
	/** Data sources by name, as they load and change. */
	data: Record<string, unknown>;
	slot: Record<string, unknown>;
	can: EvalContext['can'];
	invoke(action: Action, onStore?: (pointer: string, value: unknown) => void): Promise<void>;
}

const EMPTY_SLOT: Record<string, unknown> = Object.freeze({});
const EMPTY_DATA: Record<string, unknown> = Object.freeze({});

interface Activation {
	build: Build;
	gateway: Gateway;
	sourceGen: Map<string, number>;
	loaded: Set<string>;
	latestData: Record<string, unknown>;
	authoritativeData: Record<string, unknown>;
}

interface DataState {
	activation: Activation;
	data: Record<string, unknown>;
}

interface LiveSpec {
	name: string;
	capability: string;
	input: unknown;
	inputKey: string;
	mode: SubscriptionMode | undefined;
}

interface LiveSubHandle {
	activation: Activation;
	name: string;
	inputKey: string;
	disposed: boolean;
	cleanup: Unsubscribe | undefined;
	dispose(): void;
}

/**
 * Loads the build's data sources through the gateway and draws its UI with
 * the format's renderer, which invokes the actions its events resolve to.
 */
export function GraftRoot({ build, gateway, slot = EMPTY_SLOT, can, onNotice, onReload, ui: Ui }: GraftRootProps) {
	// A fresh token per (build, gateway) activation, so switching A -> B -> A
	// keeps callbacks and in-flight work from the first A permanently retired.
	const activation = useMemo<Activation>(
		() => ({ build, gateway, sourceGen: new Map(), loaded: new Set(), latestData: {}, authoritativeData: {} }),
		[build, gateway],
	);
	const [state, setState] = useState<DataState>(() => ({ activation, data: EMPTY_DATA }));
	const activeRef = useRef<Activation | null>(null);
	const subsRef = useRef<Map<string, LiveSubHandle>>(new Map());

	const slotRef = useRef(slot);
	const canRef = useRef(can);
	const onNoticeRef = useRef(onNotice);
	const onReloadRef = useRef(onReload);

	const hasSubscribe = typeof activation.gateway.subscribe === 'function';
	const liveSources = useMemo(() => {
		if (!hasSubscribe) {
			return [] as Array<[string, NonNullable<Build['data'][string]>]>;
		}
		return Object.entries(activation.build.data).filter(([, source]) => isLiveDataSource(source));
	}, [activation, hasSubscribe]);

	const liveSpecs = useMemo<LiveSpec[] | null>(() => {
		if (liveSources.length === 0) {
			return null;
		}
		const base: EvalContext = { data: {}, slot, can };
		return liveSources.map(([name, source]) => {
			const input = evaluate(source.input, base) ?? null;
			return {
				name,
				capability: source.call,
				input,
				inputKey: canonicalJson(input),
				mode: dataSourceSubscriptionMode(source),
			};
		});
	}, [liveSources, slot, can]);

	const liveSignature = useMemo(() => {
		if (!liveSpecs) {
			return '';
		}
		return liveSpecs.map((spec) => `${spec.name}:${spec.inputKey}`).join('\0');
	}, [liveSpecs]);

	const liveSpecsRef = useRef<LiveSpec[] | null>(liveSpecs);

	// Publish committed refs and the active token in the insertion phase:
	// suspended or aborted transitions never run it, yet it completes before
	// descendant or sibling layout effects and clears synchronously on unmount.
	useInsertionEffect(() => {
		slotRef.current = slot;
		canRef.current = can;
		onNoticeRef.current = onNotice;
		onReloadRef.current = onReload;
		liveSpecsRef.current = liveSpecs;
	});

	useInsertionEffect(() => {
		activeRef.current = activation;
		return () => {
			if (activeRef.current === activation) {
				activeRef.current = null;
			}
		};
	}, [activation]);

	const load = useCallback(
		async (names: string[]) => {
			if (activeRef.current !== activation) {
				return;
			}
			const base: EvalContext = { data: {}, slot: slotRef.current, can: canRef.current };
			await Promise.all(
				names.map(async (name) => {
					if (activeRef.current !== activation || !Object.hasOwn(activation.build.data, name)) {
						return;
					}
					const source = activation.build.data[name];
					if (!source) {
						return;
					}
					const reqId = (activation.sourceGen.get(name) ?? 0) + 1;
					activation.sourceGen.set(name, reqId);
					const isCurrent = () => activeRef.current === activation && activation.sourceGen.get(name) === reqId;
					try {
						const result = await activation.gateway.call(source.call, evaluate(source.input, base) ?? null);
						if (isCurrent()) {
							activation.loaded.add(name);
							activation.authoritativeData = { ...activation.authoritativeData, [name]: result };
							activation.latestData = { ...activation.latestData, [name]: result };
							const nextData = activation.latestData;
							setState({ activation, data: nextData });
						}
					} catch (error) {
						if (isCurrent()) {
							onNoticeRef.current?.({ status: 'error', message: errorMessage(error) });
						}
					}
				}),
			);
		},
		[activation],
	);

	useEffect(() => {
		setState((prev) => (prev.activation === activation ? prev : { activation, data: EMPTY_DATA }));
		void load(Object.keys(activation.build.data));
	}, [activation, load]);

	const openSubscription = useCallback(
		(spec: LiveSpec) => {
			if (typeof activation.gateway.subscribe !== 'function') {
				return;
			}
			const handle: LiveSubHandle = {
				activation,
				name: spec.name,
				inputKey: spec.inputKey,
				disposed: false,
				cleanup: undefined,
				dispose() {
					if (handle.disposed) {
						return;
					}
					handle.disposed = true;
					const fn = handle.cleanup;
					handle.cleanup = undefined;
					if (fn) {
						safeUnsubscribe(fn);
					}
				},
			};
			subsRef.current.set(spec.name, handle);

			const onUpdate = (update: SubscriptionUpdate) => {
				if (handle.disposed || activeRef.current !== activation) {
					return;
				}
				if (update.type === 'revoked') {
					handle.dispose();
					if (update.message) {
						onNoticeRef.current?.({ status: 'error', message: update.message });
					}
					return;
				}
				if (update.type === 'invalidate') {
					void load([spec.name]);
					return;
				}
				if (update.type === 'snapshot') {
					activation.sourceGen.set(spec.name, (activation.sourceGen.get(spec.name) ?? 0) + 1);
					activation.loaded.add(spec.name);
					activation.authoritativeData = { ...activation.authoritativeData, [spec.name]: update.data };
					activation.latestData = { ...activation.latestData, [spec.name]: update.data };
					const nextData = activation.latestData;
					setState({ activation, data: nextData });
					return;
				}
				if (update.type === 'patch') {
					const currentValue = Object.hasOwn(activation.authoritativeData, spec.name)
						? activation.authoritativeData[spec.name]
						: Object.hasOwn(activation.latestData, spec.name)
							? activation.latestData[spec.name]
							: undefined;
					const patched = applySubscriptionPatch(currentValue, update.ops);
					if (!patched.ok) {
						onNoticeRef.current?.({ status: 'error', message: patched.message });
						return;
					}
					activation.sourceGen.set(spec.name, (activation.sourceGen.get(spec.name) ?? 0) + 1);
					activation.loaded.add(spec.name);
					activation.authoritativeData = { ...activation.authoritativeData, [spec.name]: patched.value };
					activation.latestData = { ...activation.latestData, [spec.name]: patched.value };
					const nextData = activation.latestData;
					setState({ activation, data: nextData });
				}
			};

			try {
				const maybeUnsub = activation.gateway.subscribe(
					spec.capability,
					spec.input,
					onUpdate,
					spec.mode ? { mode: spec.mode } : undefined,
				);
				if (isPromiseLike<Unsubscribe>(maybeUnsub)) {
					void maybeUnsub.then(
						(unsub) => {
							if (handle.disposed || activeRef.current !== activation) {
								safeUnsubscribe(unsub);
								return;
							}
							handle.cleanup = typeof unsub === 'function' ? unsub : undefined;
						},
						(error) => {
							const wasDisposed = handle.disposed;
							handle.dispose();
							if (!wasDisposed && activeRef.current === activation) {
								onNoticeRef.current?.({ status: 'error', message: errorMessage(error) });
							}
						},
					);
				} else if (handle.disposed || activeRef.current !== activation) {
					safeUnsubscribe(maybeUnsub);
				} else {
					handle.cleanup = typeof maybeUnsub === 'function' ? maybeUnsub : undefined;
				}
			} catch (error) {
				const wasDisposed = handle.disposed;
				handle.dispose();
				if (!wasDisposed && activeRef.current === activation) {
					onNoticeRef.current?.({ status: 'error', message: errorMessage(error) });
				}
			}
		},
		[activation, load],
	);

	useEffect(() => {
		const specs = liveSpecsRef.current;
		if (!specs || specs.length === 0 || typeof activation.gateway.subscribe !== 'function') {
			return;
		}
		const subs = subsRef.current;
		const desiredNames = new Set(specs.map((spec) => spec.name));
		for (const [name, existing] of subs) {
			if (existing.activation !== activation || !desiredNames.has(name)) {
				existing.dispose();
				subs.delete(name);
			}
		}
		const toOpen: LiveSpec[] = [];
		const reloadNames: string[] = [];
		for (const spec of specs) {
			const existing = subs.get(spec.name);
			if (existing && existing.activation === activation && existing.inputKey === spec.inputKey) {
				continue;
			}
			if (existing) {
				existing.dispose();
				subs.delete(spec.name);
				if (existing.activation === activation) {
					reloadNames.push(spec.name);
				}
			}
			toOpen.push(spec);
		}
		if (reloadNames.length > 0) {
			const nextData = { ...activation.latestData };
			const nextAuth = { ...activation.authoritativeData };
			for (const name of reloadNames) {
				delete nextData[name];
				delete nextAuth[name];
				activation.loaded.delete(name);
			}
			activation.authoritativeData = nextAuth;
			activation.latestData = nextData;
			setState({ activation, data: nextData });
			void load(reloadNames);
		}
		for (const spec of toOpen) {
			openSubscription(spec);
		}
	}, [activation, liveSignature, load, openSubscription]);

	useEffect(() => {
		const subs = subsRef.current;
		return () => {
			for (const [name, handle] of subs) {
				if (handle.activation === activation) {
					handle.dispose();
					subs.delete(name);
				}
			}
		};
	}, [activation]);

	const invoke = useCallback(
		async (value: unknown, onStore?: (pointer: string, value: unknown) => void) => {
			const isCurrent = () => activeRef.current === activation;
			if (!isCurrent() || !isAction(value)) {
				return;
			}
			const action: Action = value;
			const stored: Array<[string, unknown]> = [];
			try {
				if (action.steps && action.steps.length > 0) {
					const stepOutputs: Record<string, unknown> = Object.create(null);
					for (const step of action.steps) {
						const stepInput = resolveStepInput(step.input ?? null, stepOutputs, action.context ?? {});
						const output = await activation.gateway.call(step.capability, stepInput);
						if (!isCurrent()) {
							return;
						}
						if (step.as) {
							stepOutputs[step.as] = output;
						}
						if (step.store) {
							stored.push([step.store, output ?? null]);
						}
					}
				} else {
					const output = await activation.gateway.call(action.capability, action.input ?? null);
					if (action.store) {
						stored.push([action.store, output ?? null]);
					}
				}
			} catch (error) {
				if (isCurrent()) {
					onNoticeRef.current?.({ status: 'error', message: errorMessage(error) });
				}
				return;
			}
			for (const [pointer, storedValue] of stored) {
				if (!isCurrent()) {
					return;
				}
				onStore?.(pointer, storedValue);
			}
			if (!isCurrent()) {
				return;
			}
			if (action.notice) {
				onNoticeRef.current?.({ status: 'success', message: action.notice });
			}
			if (!isCurrent()) {
				return;
			}
			const refresh: string[] = [];
			for (const op of action.then) {
				if (!isCurrent()) {
					return;
				}
				const sep = op.indexOf(':');
				const kind = sep === -1 ? op : op.slice(0, sep);
				const target = sep === -1 ? undefined : op.slice(sep + 1);
				if (kind === 'refresh') {
					if (target !== undefined) {
						refresh.push(target);
					}
				} else if (kind === 'remove-row' && action.row !== undefined) {
					if (target !== undefined && Object.hasOwn(activation.build.data, target)) {
						// Discard earlier in-flight reads only once loaded so an unloaded
						// source is not left without its initial response.
						if (activation.loaded.has(target)) {
							activation.sourceGen.set(target, (activation.sourceGen.get(target) ?? 0) + 1);
						}
						if (Object.hasOwn(activation.latestData, target)) {
							activation.latestData = {
								...activation.latestData,
								[target]: removeRow(activation.latestData[target], action.row),
							};
							const nextData = activation.latestData;
							setState((prev) => (prev.activation === activation ? { activation, data: nextData } : prev));
						}
					}
				} else if (kind === 'reload' && target === 'page') {
					onReloadRef.current?.();
					if (!isCurrent()) {
						return;
					}
				}
			}
			if (refresh.length > 0 && isCurrent()) {
				await load(refresh);
			}
		},
		[activation, load],
	);

	const currentData = state.activation === activation ? state.data : EMPTY_DATA;

	return <Ui build={build} data={currentData} slot={slot} can={can} invoke={invoke} />;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
	return (typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

function safeUnsubscribe(fn: unknown): void {
	if (typeof fn !== 'function') {
		return;
	}
	try {
		fn();
	} catch {
		// Isolate host unsubscribe errors so cleanup never aborts unmount or re-subscribe.
	}
}

function errorMessage(error: unknown): string {
	if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
		return (error as { message: string }).message;
	}
	return 'Something went wrong.';
}
