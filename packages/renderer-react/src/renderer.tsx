import { useCallback, useEffect, useInsertionEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { evaluate, isAction, removeRow, resolveStepInput, type Action, type Build, type EvalContext } from '@swissspidy/graft-core/runtime';

export { removeRow };

/** Runs capability calls for a rendered build; the host enforces the grant. */
export interface Gateway {
	call(capability: string, input: unknown): Promise<unknown>;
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
}

interface DataState {
	activation: Activation;
	data: Record<string, unknown>;
}

/**
 * Loads the build's data sources through the gateway and draws its UI with
 * the format's renderer, which invokes the actions its events resolve to.
 */
export function GraftRoot({ build, gateway, slot = EMPTY_SLOT, can, onNotice, onReload, ui: Ui }: GraftRootProps) {
	// A fresh token per (build, gateway) activation, so switching A -> B -> A
	// keeps callbacks and in-flight work from the first A permanently retired.
	const activation = useMemo<Activation>(() => ({ build, gateway, sourceGen: new Map(), loaded: new Set() }), [build, gateway]);
	const [state, setState] = useState<DataState>(() => ({ activation, data: EMPTY_DATA }));
	const activeRef = useRef<Activation | null>(null);

	const slotRef = useRef(slot);
	const canRef = useRef(can);
	const onNoticeRef = useRef(onNotice);
	const onReloadRef = useRef(onReload);

	// Publish committed refs and the active token in the insertion phase:
	// suspended or aborted transitions never run it, yet it completes before
	// descendant or sibling layout effects and clears synchronously on unmount.
	useInsertionEffect(() => {
		slotRef.current = slot;
		canRef.current = can;
		onNoticeRef.current = onNotice;
		onReloadRef.current = onReload;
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
							setState((prev) => {
								const baseData = prev.activation === activation ? prev.data : EMPTY_DATA;
								return { activation, data: { ...baseData, [name]: result } };
							});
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
						setState((prev) => {
							if (prev.activation !== activation || !Object.hasOwn(prev.data, target)) {
								return prev;
							}
							return { activation, data: { ...prev.data, [target]: removeRow(prev.data[target], action.row) } };
						});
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

function errorMessage(error: unknown): string {
	if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
		return (error as { message: string }).message;
	}
	return 'Something went wrong.';
}
