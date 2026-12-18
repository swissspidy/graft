import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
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

const EMPTY_SLOT: Record<string, unknown> = {};

/**
 * Loads the build's data sources through the gateway and draws its UI with
 * the format's renderer, which invokes the actions its events resolve to.
 */
export function GraftRoot({ build, gateway, slot = EMPTY_SLOT, can, onNotice, onReload, ui: Ui }: GraftRootProps) {
	const [data, setData] = useState<Record<string, unknown>>({});
	const mounted = useRef(true);
	const buildGenRef = useRef(0);
	const sourceGenRef = useRef(new Map<string, number>());

	const slotRef = useRef(slot);
	slotRef.current = slot;
	const canRef = useRef(can);
	canRef.current = can;
	const onNoticeRef = useRef(onNotice);
	onNoticeRef.current = onNotice;
	const onReloadRef = useRef(onReload);
	onReloadRef.current = onReload;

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
							setData((current) => ({ ...current, [name]: result }));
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
		setData((current) => (Object.keys(current).length === 0 ? current : {}));
		void load(Object.keys(build.data), gen);
		return () => {
			buildGenRef.current += 1;
		};
	}, [build, load]);

	const invoke = useCallback(
		async (value: unknown) => {
			if (!isAction(value)) {
				return;
			}
			const action: Action = value;
			const gen = buildGenRef.current;
			try {
				await gateway.call(action.capability, action.input ?? null);
			} catch (error) {
				if (mounted.current && gen === buildGenRef.current) {
					onNoticeRef.current?.({ status: 'error', message: errorMessage(error) });
				}
				return;
			}
			if (!mounted.current || gen !== buildGenRef.current) {
				return;
			}
			if (action.notice) {
				onNoticeRef.current?.({ status: 'success', message: action.notice });
			}
			if (!mounted.current || gen !== buildGenRef.current) {
				return;
			}
			const refresh: string[] = [];
			for (const op of action.then) {
				const sep = op.indexOf(':');
				const kind = sep === -1 ? op : op.slice(0, sep);
				const target = sep === -1 ? '' : op.slice(sep + 1);
				if (kind === 'refresh') {
					if (target) {
						refresh.push(target);
					}
				} else if (kind === 'remove-row' && action.row !== undefined) {
					if (target) {
						setData((current) => {
							if (!Object.hasOwn(current, target)) {
								return current;
							}
							return { ...current, [target]: removeRow(current[target], action.row) };
						});
					}
				} else if (kind === 'reload') {
					onReloadRef.current?.();
				}
			}
			if (refresh.length > 0 && mounted.current && gen === buildGenRef.current) {
				await load(refresh, gen);
			}
		},
		[gateway, load],
	);

	return <Ui build={build} data={data} slot={slot} can={can} invoke={invoke} />;
}

function errorMessage(error: unknown): string {
	if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
		return (error as { message: string }).message;
	}
	return 'Something went wrong.';
}
