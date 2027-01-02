import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ComponentType,
	type ReactNode,
} from 'react';
import { GraftRoot, type Notice, type UiRootProps } from '@graft/renderer-react';
import { INPUT_GROUP, walkA2UI, writesLoaded, type A2UIBuild, type DrawnButton, type DrawnTable } from '@swissspidy/graft-a2ui';
import {
	applySubscriptionPatch,
	dataSourceSubscriptionMode,
	evaluate,
	isLiveDataSource,
	UNSAFE_KEYS,
	type Action,
	type EvalContext,
	type HealthReport,
	type LiveGateway,
	type SubscriptionUpdate,
	type Unsubscribe,
} from '@swissspidy/graft-core/runtime';
import { webA2UI } from '../a2ui.ts';
import type { WebLiveGateway } from '../gateway.ts';
import type { InstalledWebCustomization, WebHost } from '../host.ts';

/**
 * Lightweight React embedding API for `@graft/web/react`:
 * - `<GraftWebProvider host={host}>`
 * - `<GraftSlot slot="..." props={...} components={...} onNotice={...} />`
 * - `WebA2UIRoot` implementing `UiRootProps` for `@graft/renderer-react`'s `GraftRoot`
 * - `useGraftWebHost()`, `useGraftHealth()`
 */

export interface WebComponentMap {
	Text?: ComponentType<{ text: string; variant?: string }>;
	Divider?: ComponentType<object>;
	Button?: ComponentType<{ button: DrawnButton; onClick: (trusted: boolean) => void }>;
	Table?: ComponentType<{ table: DrawnTable; onAction: (button: DrawnButton, trusted: boolean) => void }>;
	TextField?: ComponentType<{ id: string; label: string; value: string; onChange: (value: string) => void }>;
	CheckBox?: ComponentType<{ id: string; label: string; checked: boolean; onChange: (checked: boolean) => void }>;
	Row?: ComponentType<{ children: ReactNode }>;
	Column?: ComponentType<{ children: ReactNode }>;
	Card?: ComponentType<{ children: ReactNode }>;
}

const GraftWebContext = createContext<WebHost | null>(null);

export interface GraftWebProviderProps {
	host: WebHost;
	children: ReactNode;
}

/** Provides a `WebHost` instance to `<GraftSlot>` and hooks in the React tree. */
export function GraftWebProvider({ host, children }: GraftWebProviderProps) {
	return <GraftWebContext.Provider value={host}>{children}</GraftWebContext.Provider>;
}

/** Returns the active `WebHost` from `<GraftWebProvider>`. */
export function useGraftWebHost(): WebHost {
	const host = useContext(GraftWebContext);
	if (!host) {
		throw new Error('useGraftWebHost must be called inside a <GraftWebProvider>.');
	}
	return host;
}

/** Subscribes reactively to `host.getHealthReport()` and `host.getFormattedHealthReport()`. */
export function useGraftHealth(explicitHost?: WebHost): { report: HealthReport; formatted: string } {
	const contextHost = useContext(GraftWebContext);
	const host = explicitHost ?? contextHost;
	if (!host) {
		throw new Error('useGraftHealth must be called inside a <GraftWebProvider> or receive a host argument.');
	}
	const [tick, setTick] = useState(0);
	useEffect(() => host.subscribeHost(() => setTick((t) => t + 1)), [host]);
	return useMemo(() => {
		void tick;
		return {
			report: host.getHealthReport(),
			formatted: host.getFormattedHealthReport(),
		};
	}, [host, tick]);
}

function hasUnsafePointerSegment(pointer: string): boolean {
	return pointer
		.split('/')
		.some((seg) => seg !== '' && UNSAFE_KEYS.has(seg.replace(/~1/g, '/').replace(/~0/g, '~')));
}

export interface WebA2UIRootProps extends UiRootProps {
	components?: Partial<WebComponentMap>;
	/** Captures real browser `event.nativeEvent.isTrusted` right before action invocation. */
	onUserActivation?(activated: boolean): void;
	/** Optional fallback card title rendered only when the rendered A2UI tree has no visible matching heading. */
	fallbackTitle?: string;
}

/**
 * Default A2UI React renderer over `walkA2UI` implementing `UiRootProps` for
 * `@graft/renderer-react`'s `GraftRoot`. Zero WordPress dependencies, zero
 * `dangerouslySetInnerHTML`, with optional host component overrides.
 */
export function WebA2UIRoot({
	build,
	data,
	slot,
	can,
	invoke,
	components,
	onUserActivation,
	fallbackTitle,
}: WebA2UIRootProps) {
	const [entered, setEntered] = useState<Record<string, unknown>>({});

	const loaded = useMemo(
		() => new Set(['slot', ...Object.keys(build.data ?? {}), ...Object.keys(data ?? {})]),
		[build, data],
	);

	const applyStore = useCallback(
		(pointer: string, value: unknown) => {
			if (!pointer.startsWith('/') || writesLoaded(pointer, loaded) || hasUnsafePointerSegment(pointer)) {
				return;
			}
			setEntered((prev) => ({ ...prev, [pointer]: value ?? null }));
		},
		[loaded],
	);

	const handleButton = useCallback(
		(drawn: DrawnButton, trusted: boolean) => {
			if (!drawn.available) {
				return;
			}
			if (drawn.set) {
				applyStore(drawn.set.target, drawn.set.value);
				return;
			}
			if (drawn.action) {
				onUserActivation?.(trusted);
				void invoke(drawn.action as Action, applyStore);
			}
		},
		[applyStore, invoke, onUserActivation],
	);

	const nodes: ReactNode[] = [];
	const stack: ReactNode[][] = [nodes];
	let keySeq = 0;
	const nextKey = (prefix: string) => `${prefix}-${keySeq++}`;
	const currentList = () => stack[stack.length - 1]!;

	const CustomText = components?.Text;
	const CustomDivider = components?.Divider;
	const CustomButton = components?.Button;
	const CustomTable = components?.Table;
	const CustomTextField = components?.TextField;
	const CustomCheckBox = components?.CheckBox;
	const CustomRow = components?.Row;
	const CustomColumn = components?.Column;
	const CustomCard = components?.Card;

	const renderButton = (drawn: DrawnButton, key: string): ReactNode => {
		if (!drawn.available) {
			return null;
		}
		if (CustomButton) {
			return <CustomButton key={key} button={drawn} onClick={(trusted) => handleButton(drawn, trusted)} />;
		}
		return (
			<button
				key={key}
				type="button"
				data-graft-action={drawn.id}
				className={drawn.variant === 'primary' ? 'graft-button primary' : 'graft-button'}
				onClick={(e) => handleButton(drawn, e.nativeEvent.isTrusted === true)}
			>
				{drawn.label}
			</button>
		);
	};

	const normalizedFallbackTitle = fallbackTitle?.trim().toLowerCase();
	let renderedMatchingHeading = false;

	const ctx: EvalContext = { data, slot, can };
	walkA2UI(build as unknown as A2UIBuild, ctx, { [INPUT_GROUP]: entered }, webA2UI, {
		text: (text, variant) => {
			const k = nextKey('txt');
			if (variant === 'divider') {
				currentList().push(CustomDivider ? <CustomDivider key={k} /> : <hr key={k} className="graft-divider" />);
				return;
			}
			if (!text) {
				return;
			}
			if (
				normalizedFallbackTitle &&
				(variant === 'h1' ||
					variant === 'h2' ||
					variant === 'h3' ||
					variant === 'h4' ||
					variant === 'h5' ||
					variant === 'h6') &&
				text.trim().toLowerCase() === normalizedFallbackTitle
			) {
				renderedMatchingHeading = true;
			}
			if (CustomText) {
				currentList().push(<CustomText key={k} text={text} variant={variant} />);
				return;
			}
			if (variant === 'h1') {
				currentList().push(<h1 key={k} className="graft-heading">{text}</h1>);
			} else if (variant === 'h2') {
				currentList().push(<h2 key={k} className="graft-heading">{text}</h2>);
			} else if (variant === 'h3') {
				currentList().push(<h3 key={k} className="graft-heading">{text}</h3>);
			} else if (variant === 'h4') {
				currentList().push(<h4 key={k} className="graft-heading">{text}</h4>);
			} else if (variant === 'h5') {
				currentList().push(<h5 key={k} className="graft-heading">{text}</h5>);
			} else if (variant === 'h6') {
				currentList().push(<h6 key={k} className="graft-heading">{text}</h6>);
			} else {
				currentList().push(
					<p key={k} className={variant === 'caption' ? 'graft-caption' : 'graft-text'}>
						{text}
					</p>,
				);
			}
		},
		button: (drawn) => {
			const rendered = renderButton(drawn, nextKey('btn'));
			if (rendered) {
				currentList().push(rendered);
			}
		},
		input: ({ id, component, label, value }) => {
			const k = nextKey('inp');
			if (component === 'CheckBox') {
				const checked = Boolean(value);
				const onChange = (nextVal: boolean) => setEntered((prev) => ({ ...prev, [id]: nextVal }));
				if (CustomCheckBox) {
					currentList().push(<CustomCheckBox key={k} id={id} label={label} checked={checked} onChange={onChange} />);
				} else {
					currentList().push(
						<label key={k} className="graft-checkbox">
							<input
								type="checkbox"
								data-graft-input={id}
								checked={checked}
								onChange={(e) => onChange(e.target.checked)}
							/>
							<span>{label}</span>
						</label>,
					);
				}
				return;
			}
			const strValue = value === null || value === undefined ? '' : String(value);
			const onChange = (nextVal: string) => setEntered((prev) => ({ ...prev, [id]: nextVal }));
			if (CustomTextField) {
				currentList().push(<CustomTextField key={k} id={id} label={label} value={strValue} onChange={onChange} />);
			} else {
				currentList().push(
					<label key={k} className="graft-field">
						<span>{label}</span>
						<input
							type="text"
							data-graft-input={id}
							value={strValue}
							onChange={(e) => onChange(e.target.value)}
						/>
					</label>,
				);
			}
		},
		table: (table) => {
			const k = nextKey('tbl');
			if (CustomTable) {
				currentList().push(<CustomTable key={k} table={table} onAction={handleButton} />);
				return;
			}
			if (table.rows.length === 0) {
				currentList().push(
					<p key={k} className="graft-empty">
						{table.empty || 'No items.'}
					</p>,
				);
				return;
			}
			const cols = table.columns.length > 0 ? table.columns : table.fields.map((f) => f.label);
			const hasActions = table.rows.some((r) => r.actions.some((a) => a.available));
			currentList().push(
				<div key={k} className="graft-table-wrap">
					<table className="graft-table">
						<thead>
							<tr>
								{cols.map((col, idx) => (
									<th key={`${col}-${idx}`} scope="col">
										{col}
									</th>
								))}
								{hasActions ? <th scope="col">Actions</th> : null}
							</tr>
						</thead>
						<tbody>
							{table.rows.map((row, rowIdx) => (
								<tr key={rowIdx}>
									{cols.map((col, colIdx) => {
										const cell = row.cells[col];
										return (
											<td
												key={`${col}-${colIdx}`}
												className={cell?.tone ? `graft-tone-${cell.tone}` : undefined}
												data-label={col}
												data-primary={colIdx === 0 ? 'true' : undefined}
												data-tone={cell?.tone}
											>
												{cell?.text ?? ''}
											</td>
										);
									})}
									{hasActions ? (
										<td className="graft-actions-cell" data-label="Actions">
											<div className="graft-row">
												{row.actions.map((act, actIdx) => renderButton(act, `${k}-r${rowIdx}-a${actIdx}`))}
											</div>
										</td>
									) : null}
								</tr>
							))}
						</tbody>
					</table>
				</div>,
			);
		},
		group: (kind, draw) => {
			const k = nextKey(`grp-${kind}`);
			const children: ReactNode[] = [];
			stack.push(children);
			try {
				draw();
			} finally {
				stack.pop();
			}
			if (kind === 'Row') {
				currentList().push(CustomRow ? <CustomRow key={k}>{children}</CustomRow> : <div key={k} className="graft-row">{children}</div>);
			} else if (kind === 'Card') {
				currentList().push(CustomCard ? <CustomCard key={k}>{children}</CustomCard> : <div key={k} className="graft-card">{children}</div>);
			} else {
				currentList().push(CustomColumn ? <CustomColumn key={k}>{children}</CustomColumn> : <div key={k} className="graft-column">{children}</div>);
			}
		},
		problem: (text) => {
			currentList().push(
				<p key={nextKey('err')} className="graft-notice error" role="alert">
					{text}
				</p>,
			);
		},
	});

	return (
		<div className="graft-column">
			{fallbackTitle && !renderedMatchingHeading ? <p className="graft-title">{fallbackTitle}</p> : null}
			{nodes}
		</div>
	);
}

const LiveOverridesContext = createContext<Record<string, unknown> | null>(null);

interface TrustedBudgetEntry {
	counts: Map<string, number>;
	release: () => void;
}

interface MountedReactCustomizationProps {
	host: WebHost;
	item: InstalledWebCustomization;
	slotProps: Record<string, unknown>;
	components?: Partial<WebComponentMap>;
	onNotice?(notice: Notice): void;
	onReload?(): void;
}

function MountedReactCustomization({
	host,
	item,
	slotProps,
	components,
	onNotice,
	onReload,
}: MountedReactCustomizationProps) {
	const [notice, setNotice] = useState<Notice | null>(null);
	const [liveOverrides, setLiveOverrides] = useState<Record<string, unknown>>({});
	const [gatewayBundle, setGatewayBundle] = useState<{
		host: WebHost;
		key: string;
		liveGateway: WebLiveGateway;
		gateway: LiveGateway;
	} | null>(null);
	const pendingActivationRef = useRef(false);
	const trustedBudgetsRef = useRef<TrustedBudgetEntry[]>([]);
	const trustedTailRef = useRef<Promise<void>>(Promise.resolve());
	const untrustedMultiStepCountRef = useRef(0);
	const untrustedMultiStepTailRef = useRef<Promise<void>>(Promise.resolve());
	const rendererSubscribedRef = useRef(false);
	const latestDataRef = useRef<Record<string, unknown>>({});
	const fallbackUnsubsRef = useRef<Unsubscribe[]>([]);

	// Stabilize `build` reference across `host.getActiveForSlot()` clones so activity
	// notifications do not re-create GraftRoot's activation and cause a reload loop.
	const buildKey = `${item.id}:${item.specHash}:${item.version}`;
	const stableBuild = useMemo(() => item.build, [host, buildKey]);

	const slotPropsKey = JSON.stringify(slotProps ?? {});
	const stableSlotProps = useMemo(() => slotProps, [slotPropsKey]);

	const handleNotice = useCallback(
		(next: Notice) => {
			setNotice(next);
			onNotice?.(next);
		},
		[onNotice],
	);

	// Create and dispose the WebLiveGateway inside useEffect so React <StrictMode>'s
	// mount -> cleanup -> remount cycle always leaves a live, registered gateway attached to `host`.
	useEffect(() => {
		if (!host.get(item.id)) {
			setGatewayBundle(null);
			return;
		}
		const inner = host.createGateway(item.id);
		rendererSubscribedRef.current = false;

		const consumeTrustedActivation = (capability: string): boolean => {
			for (const entry of trustedBudgetsRef.current) {
				const remaining = entry.counts.get(capability) ?? 0;
				if (remaining > 0) {
					if (remaining - 1 <= 0) {
						entry.counts.delete(capability);
					} else {
						entry.counts.set(capability, remaining - 1);
					}
					if (entry.counts.size === 0) {
						entry.release();
					}
					return true;
				}
			}
			return false;
		};

		const wrapped: LiveGateway = {
			call: (capability, input) => {
				const userActivated = consumeTrustedActivation(capability);
				return inner.call(capability, input, { userActivated });
			},
			subscribe: (capability, input, onUpdate, subOptions) => {
				rendererSubscribedRef.current = true;
				// If renderer-react subscribed natively (M3), tear down any fallback subscriptions immediately.
				if (fallbackUnsubsRef.current.length > 0) {
					for (const unsub of fallbackUnsubsRef.current) {
						try {
							unsub();
						} catch {
							// Ignore cleanup errors.
						}
					}
					fallbackUnsubsRef.current = [];
				}
				return inner.subscribe(capability, input, onUpdate, subOptions);
			},
		};

		const entry = { host, key: buildKey, liveGateway: inner, gateway: wrapped };
		setGatewayBundle(entry);

		return () => {
			for (const budgetEntry of [...trustedBudgetsRef.current]) {
				budgetEntry.release();
			}
			for (const unsub of fallbackUnsubsRef.current) {
				try {
					unsub();
				} catch {
					// Ignore cleanup errors.
				}
			}
			fallbackUnsubsRef.current = [];
			inner.dispose();
			setGatewayBundle((prev) => (prev === entry ? null : prev));
		};
	}, [host, item.id, buildKey]);

	const activeGateway =
		gatewayBundle && gatewayBundle.host === host && gatewayBundle.key === buildKey ? gatewayBundle : null;
	const liveGateway = activeGateway?.liveGateway ?? null;

	// Fallback live subscription bridge: stays dormant if renderer-react (M3) subscribed natively,
	// and otherwise subscribes through the exact same security-enforcing `liveGateway.subscribe(...)`
	// so React cross-tab live updates work immediately even before M3 merges.
	useEffect(() => {
		if (!liveGateway) {
			return;
		}
		let cancelled = false;
		const timer = setTimeout(() => {
			if (cancelled || rendererSubscribedRef.current || host.isSafeMode()) {
				return;
			}
			const ctx: EvalContext = { data: {}, slot: stableSlotProps, can: host.createCanFor(item.id) };
			for (const [name, source] of Object.entries(stableBuild.data ?? {})) {
				if (!isLiveDataSource(source)) {
					continue;
				}
				const input = evaluate(source.input, ctx) ?? {};
				const mode = dataSourceSubscriptionMode(source);
				void liveGateway
					.subscribe(
						source.call,
						input,
						(update: SubscriptionUpdate) => {
							if (cancelled || rendererSubscribedRef.current || host.isSafeMode()) {
								return;
							}
							if (update.type === 'snapshot') {
								latestDataRef.current = { ...latestDataRef.current, [name]: update.data };
								setLiveOverrides((prev) => ({ ...prev, [name]: update.data }));
							} else if (update.type === 'patch') {
								const patched = applySubscriptionPatch(latestDataRef.current[name], update.ops);
								if (patched.ok) {
									latestDataRef.current = { ...latestDataRef.current, [name]: patched.value };
									setLiveOverrides((prev) => ({ ...prev, [name]: patched.value }));
								}
							} else if (update.type === 'invalidate') {
								void liveGateway.call(source.call, input).then(
									(refreshed) => {
										if (!cancelled) {
											latestDataRef.current = { ...latestDataRef.current, [name]: refreshed };
											setLiveOverrides((prev) => ({ ...prev, [name]: refreshed }));
										}
									},
									() => undefined,
								);
							} else if (update.type === 'revoked') {
								setLiveOverrides({});
								handleNotice({
									status: 'error',
									message: update.message ?? `Live subscription revoked (${update.reason ?? 'revoked'}).`,
								});
							}
						},
						{
							...(mode !== undefined ? { mode } : {}),
							...(latestDataRef.current[name] !== undefined ? { initialData: latestDataRef.current[name] } : {}),
						},
					)
					.then(
						(unsub) => {
							if (cancelled || rendererSubscribedRef.current) {
								unsub();
							} else {
								fallbackUnsubsRef.current.push(unsub);
							}
						},
						() => undefined,
					);
			}
		}, 0);

		return () => {
			cancelled = true;
			clearTimeout(timer);
			for (const unsub of fallbackUnsubsRef.current) {
				try {
					unsub();
				} catch {
					// Ignore cleanup errors.
				}
			}
			fallbackUnsubsRef.current = [];
		};
	}, [handleNotice, host, item.id, liveGateway, stableBuild, stableSlotProps]);

	// Keep `can` reactive to viewer role changes
	const can = host.createCanFor(item.id);
	const componentsRef = useRef(components);
	componentsRef.current = components;
	const titleRef = useRef(item.title);
	titleRef.current = item.title;

	// Stable component identity so WebA2UIRoot never remounts when liveOverrides or components update.
	const Ui = useCallback((uiProps: UiRootProps) => {
		const overrides = useContext(LiveOverridesContext);
		const { invoke: rawInvoke } = uiProps;
		const wrappedInvoke = useCallback(
			(action: Action, onStore?: (pointer: string, value: unknown) => void): Promise<void> => {
				const activated = pendingActivationRef.current;
				pendingActivationRef.current = false;

				const stepCapabilities =
					action.steps && action.steps.length > 0
						? action.steps.map((step) => step.capability)
						: action.capability
							? [action.capability]
							: [];
				const isMultiStep = stepCapabilities.length > 1;

				const run = (): Promise<void> => {
					if (!activated) {
						if (!isMultiStep) {
							return Promise.resolve(rawInvoke(action, onStore));
						}
						let resolveUntrusted!: () => void;
						const untrustedDone = new Promise<void>((resolve) => {
							resolveUntrusted = resolve;
						});
						untrustedMultiStepTailRef.current =
							untrustedMultiStepCountRef.current === 0
								? untrustedDone
								: untrustedMultiStepTailRef.current.then(() => untrustedDone);
						untrustedMultiStepCountRef.current += 1;

						let releasedUntrusted = false;
						const releaseUntrusted = () => {
							if (releasedUntrusted) {
								return;
							}
							releasedUntrusted = true;
							untrustedMultiStepCountRef.current = Math.max(0, untrustedMultiStepCountRef.current - 1);
							resolveUntrusted();
						};

						try {
							return Promise.resolve(rawInvoke(action, onStore)).finally(releaseUntrusted);
						} catch (error) {
							releaseUntrusted();
							return Promise.reject(error);
						}
					}

					const counts = new Map<string, number>();
					for (const cap of stepCapabilities) {
						counts.set(cap, (counts.get(cap) ?? 0) + 1);
					}
					if (counts.size === 0) {
						return Promise.resolve(rawInvoke(action, onStore));
					}

					let resolveCurrent!: () => void;
					const currentDone = new Promise<void>((resolve) => {
						resolveCurrent = resolve;
					});
					trustedTailRef.current =
						trustedBudgetsRef.current.length === 0
							? currentDone
							: trustedTailRef.current.then(() => currentDone);

					let released = false;
					const entry: TrustedBudgetEntry = {
						counts,
						release: () => {
							if (released) {
								return;
							}
							released = true;
							const idx = trustedBudgetsRef.current.indexOf(entry);
							if (idx !== -1) {
								trustedBudgetsRef.current.splice(idx, 1);
							}
							resolveCurrent();
						},
					};
					trustedBudgetsRef.current.push(entry);

					try {
						return Promise.resolve(rawInvoke(action, onStore)).finally(entry.release);
					} catch (error) {
						entry.release();
						return Promise.reject(error);
					}
				};

				const mustWaitForUntrusted = activated && isMultiStep;
				if (
					trustedBudgetsRef.current.length > 0 ||
					(mustWaitForUntrusted && untrustedMultiStepCountRef.current > 0)
				) {
					return (async () => {
						while (
							trustedBudgetsRef.current.length > 0 ||
							(mustWaitForUntrusted && untrustedMultiStepCountRef.current > 0)
						) {
							if (trustedBudgetsRef.current.length > 0) {
								await trustedTailRef.current;
							} else {
								await untrustedMultiStepTailRef.current;
							}
						}
						return run();
					})();
				}

				return run();
			},
			[rawInvoke],
		);
		const mergedData =
			rendererSubscribedRef.current || !overrides || Object.keys(overrides).length === 0
				? uiProps.data
				: { ...uiProps.data, ...overrides };
		latestDataRef.current = mergedData;
		return (
			<WebA2UIRoot
				{...uiProps}
				invoke={wrappedInvoke}
				data={mergedData}
				components={componentsRef.current}
				fallbackTitle={titleRef.current}
				onUserActivation={(trusted) => {
					pendingActivationRef.current = trusted;
				}}
			/>
		);
	}, []);

	return (
		<section className="graft-card" data-graft-customization={item.id} aria-label={item.title}>
			{!activeGateway ? <p className="graft-title">{item.title}</p> : null}
			{notice ? (
				<p className={`graft-notice ${notice.status}`} role={notice.status === 'error' ? 'alert' : 'status'}>
					{notice.message}
				</p>
			) : null}
			{activeGateway ? (
				<LiveOverridesContext.Provider value={liveOverrides}>
					<GraftRoot
						build={stableBuild}
						gateway={activeGateway.gateway}
						slot={stableSlotProps}
						can={can}
						onNotice={handleNotice}
						onReload={onReload}
						ui={Ui}
					/>
				</LiveOverridesContext.Provider>
			) : null}
		</section>
	);
}

export interface GraftSlotProps {
	slot: string;
	props?: Record<string, unknown>;
	components?: Partial<WebComponentMap>;
	onNotice?(notice: Notice): void;
	onReload?(): void;
	/** Optional explicit host (falls back to `<GraftWebProvider>` context). */
	host?: WebHost;
}

const EMPTY_PROPS: Record<string, unknown> = Object.freeze({});

/**
 * Mounts all active customizations registered for `slot` using `@graft/renderer-react`.
 * Immediately unmounts all rendered customizations and revokes subscriptions when
 * `host.isSafeMode()` is enabled.
 */
export function GraftSlot({ slot, props = EMPTY_PROPS, components, onNotice, onReload, host: explicitHost }: GraftSlotProps) {
	const contextHost = useContext(GraftWebContext);
	const host = explicitHost ?? contextHost;
	if (!host) {
		throw new Error('<GraftSlot> must be rendered inside a <GraftWebProvider> or receive a host prop.');
	}

	const [hostVersion, setHostVersion] = useState(0);
	useEffect(() => host.subscribeHost(() => setHostVersion((v) => v + 1)), [host]);

	void hostVersion;
	if (host.isSafeMode()) {
		return null;
	}

	const active = host.getActiveForSlot(slot);
	if (active.length === 0) {
		return null;
	}
	const viewerId = host.getViewer().id;

	return (
		<div className="graft-slot" data-graft-slot={slot}>
			{active.map((item) => (
				<MountedReactCustomization
					key={`${item.id}:${item.specHash}:${item.version}:${viewerId}`}
					host={host}
					item={item}
					slotProps={props}
					components={components}
					onNotice={onNotice}
					onReload={onReload}
				/>
			))}
		</div>
	);
}
