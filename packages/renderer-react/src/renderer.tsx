import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react';
import { evaluate, isAction, removeRow, type Action, type Build, type EvalContext } from '@swissspidy/graft-core/runtime';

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
	/** Props the slot provides, e.g. the current post. */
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
	invoke(action: Action): Promise<void>;
}

const EMPTY_SLOT: Record<string, unknown> = Object.freeze({});
const EMPTY_DATA: Record<string, unknown> = Object.freeze({});

interface DataState {
	build: Build;
	gateway: Gateway;
	data: Record<string, unknown>;
}

/**
 * Loads the build's data sources through the gateway and draws its UI with
 * the format's renderer, which invokes the actions its events resolve to.
 */
export function GraftRoot({ build, gateway, slot = EMPTY_SLOT, can, onNotice, onReload, ui: Ui }: GraftRootProps) {
	const [state, setState] = useState<DataState>(() => ({ build, gateway, data: EMPTY_DATA }));
	const mounted = useRef(true);
	const buildGenRef = useRef(0);
	const sourceGenRef = useRef(new Map<string, number>());

	const buildRef = useRef(build);
	const gatewayRef = useRef(gateway);
	const slotRef = useRef(slot);
	const canRef = useRef(can);
	const onNoticeRef = useRef(onNotice);
	const onReloadRef = useRef(onReload);

	// Sync on commit rather than during render so a suspended or aborted
	// transition does not invalidate actions or callbacks on the committed UI.
	useLayoutEffect(() => {
		buildRef.current = build;
		gatewayRef.current = gateway;
		slotRef.current = slot;
		canRef.current = can;
		onNoticeRef.current = onNotice;
		onReloadRef.current = onReload;
	});

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	const load = useCallback(
		async (names: string[], gen = buildGenRef.current) => {
			const base: EvalContext = { data: {}, slot: slotRef.current, can: canRef.current };
			await Promise.all(
				names.map(async (name) => {
					if (!Object.hasOwn(build.data, name)) {
						return;
					}
					const source = build.data[name];
					if (!source) {
						return;
					}
					const reqId = (sourceGenRef.current.get(name) ?? 0) + 1;
					sourceGenRef.current.set(name, reqId);
					try {
						const result = await gateway.call(source.call, evaluate(source.input, base) ?? null);
						if (mounted.current && gen === buildGenRef.current && sourceGenRef.current.get(name) === reqId) {
							setState((prev) => {
								const baseData = prev.build === build && prev.gateway === gateway ? prev.data : EMPTY_DATA;
								return { build, gateway, data: { ...baseData, [name]: result } };
							});
						}
					} catch (error) {
						if (mounted.current && gen === buildGenRef.current && sourceGenRef.current.get(name) === reqId) {
							onNoticeRef.current?.({ status: 'error', message: errorMessage(error) });
						}
					}
				}),
			);
		},
		[build, gateway],
	);

	useEffect(() => {
		const gen = buildGenRef.current;
		sourceGenRef.current.clear();
		setState((prev) =>
			prev.build === build && prev.gateway === gateway && Object.keys(prev.data).length === 0
				? prev
				: { build, gateway, data: EMPTY_DATA },
		);
		void load(Object.keys(build.data), gen);
		return () => {
			buildGenRef.current += 1;
		};
	}, [build, gateway, load]);

	const invoke = useCallback(
		async (value: unknown) => {
			if (!mounted.current || build !== buildRef.current || gateway !== gatewayRef.current) {
				return;
			}
			if (!isAction(value)) {
				return;
			}
			const action: Action = value;
			const gen = buildGenRef.current;
			const isCurrent = () =>
				mounted.current && gen === buildGenRef.current && build === buildRef.current && gateway === gatewayRef.current;
			try {
				await gateway.call(action.capability, action.input ?? null);
			} catch (error) {
				if (isCurrent()) {
					onNoticeRef.current?.({ status: 'error', message: errorMessage(error) });
				}
				return;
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
				const target = sep === -1 ? '' : op.slice(sep + 1);
				if (kind === 'refresh') {
					if (target) {
						refresh.push(target);
					}
				} else if (kind === 'remove-row' && action.row !== undefined) {
					if (target) {
						setState((prev) => {
							if (prev.build !== build || prev.gateway !== gateway || !Object.hasOwn(prev.data, target)) {
								return prev;
							}
							return { build, gateway, data: { ...prev.data, [target]: removeRow(prev.data[target], action.row) } };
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
				await load(refresh, gen);
			}
		},
		[build, gateway, load],
	);

	const currentData = state.build === build && state.gateway === gateway ? state.data : EMPTY_DATA;

	return <Ui build={build} data={currentData} slot={slot} can={can} invoke={invoke} />;
}

function errorMessage(error: unknown): string {
	if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
		return (error as { message: string }).message;
	}
	return 'Something went wrong.';
}
