// @vitest-environment jsdom
import { StrictMode, Suspense, act, startTransition, useEffect, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Action, Build } from '@swissspidy/graft-core';
import { GraftRoot, removeRow, type Gateway, type GraftRootProps, type SubscriptionUpdate, type UiRootProps, type Unsubscribe } from '../src/index.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A minimal format renderer: the queue's rows, each with a Close button where the viewer may close it. */
function Ui({ data, can, invoke }: UiRootProps) {
	const rows = (data.queue as { items: Array<{ id: number; title: string }> } | undefined)?.items;
	if (!rows) {
		return <p>Loading</p>;
	}
	if (rows.length === 0) {
		return <p>Nothing left</p>;
	}
	return (
		<ul>
			{rows.map((row) => (
				<li key={row.id}>
					{row.title}
					{can('items:write', row) ? (
						<button onClick={() => void invoke({ $action: true, capability: 'items.close', input: { id: row.id }, then: ['remove-row:queue'], notice: 'Closed.', row })}>Close</button>
					) : null}
				</li>
			))}
		</ul>
	);
}

function makeBuild(overrides: Partial<Build> = {}): Build {
	return {
		graft: 1,
		spec: { id: 'queue', hash: 'sha256:x' },
		surface: { host: 'acme', hash: 'sha256:y' },
		mount: { slot: 'page' },
		data: { queue: { call: 'items.list', input: { status: ['open'], owner: { $slot: 'user' } } } },
		ui: { protocol: 'test/1', catalogId: 'test' },
		events: {},
		checks: [],
		refs: { slot: 'page', capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'test' },
		...overrides,
	} as unknown as Build;
}

const build = makeBuild();

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const roots: Root[] = [];
const containers: HTMLElement[] = [];
let container: HTMLElement;

afterEach(() => {
	for (const root of roots.splice(0)) {
		act(() => root.unmount());
	}
	for (const el of containers.splice(0)) {
		el.remove();
	}
});

function mountRoot() {
	container = document.createElement('div');
	document.body.append(container);
	containers.push(container);
	const root = createRoot(container);
	roots.push(root);
	return { root, container };
}

async function render(
	gateway: Gateway,
	can = (_: string, on: unknown) => (on as { id?: number } | undefined)?.id !== 2,
	extra: Partial<GraftRootProps> = {},
) {
	const { root } = mountRoot();
	const onNotice = vi.fn();
	const onReload = vi.fn();
	await act(async () => {
		root.render(<GraftRoot build={build} ui={Ui} gateway={gateway} slot={{ user: 5 }} can={can} onNotice={onNotice} onReload={onReload} {...extra} />);
	});
	return { root, onNotice, onReload };
}

describe('GraftRoot', () => {
	it('loads data with evaluated input and hands it to the format renderer', async () => {
		const call = vi.fn(async () => ({ items: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] }));
		await render({ call });
		expect(call).toHaveBeenCalledWith('items.list', { status: ['open'], owner: 5 });
		expect(container.textContent).toBe('OneCloseTwo');
	});

	it('invokes actions, shows the notice and removes the row', async () => {
		const call = vi.fn(async (capability: string) => (capability === 'items.list' ? { items: [{ id: 1, title: 'One' }] } : {}));
		const { onNotice } = await render({ call });
		await act(async () => container.querySelector('button')!.click());
		expect(call).toHaveBeenLastCalledWith('items.close', { id: 1 });
		expect(onNotice).toHaveBeenCalledWith({ status: 'success', message: 'Closed.' });
		expect(container.textContent).toBe('Nothing left');
	});

	it('reports gateway errors and keeps the row', async () => {
		const call = vi.fn(async (capability: string) => {
			if (capability === 'items.close') {
				throw { code: 'graft_not_granted', message: 'Not allowed.' };
			}
			return { items: [{ id: 1, title: 'One' }] };
		});
		const { onNotice } = await render({ call });
		await act(async () => container.querySelector('button')!.click());
		expect(onNotice).toHaveBeenCalledWith({ status: 'error', message: 'Not allowed.' });
		expect(container.textContent).toBe('OneClose');
	});

	it('loads data and handles actions under React StrictMode', async () => {
		const call = vi.fn(async (capability: string) => (capability === 'items.list' ? { items: [{ id: 1, title: 'Strict' }] } : {}));
		const onNotice = vi.fn();
		const { root } = mountRoot();
		await act(async () => {
			root.render(
				<StrictMode>
					<GraftRoot build={build} ui={Ui} gateway={{ call }} slot={{ user: 5 }} can={() => true} onNotice={onNotice} />
				</StrictMode>,
			);
		});
		expect(container.textContent).toBe('StrictClose');
		await act(async () => container.querySelector('button')!.click());
		expect(onNotice).toHaveBeenCalledWith({ status: 'success', message: 'Closed.' });
		expect(container.textContent).toBe('Nothing left');
	});

	it('ignores stale responses when build switches and resolves out of order', async () => {
		const buildA = makeBuild({
			spec: { id: 'queue-a', hash: 'sha256:a' },
			data: { queue: { call: 'items.a', input: null } },
		});
		const buildB = makeBuild({
			spec: { id: 'queue-b', hash: 'sha256:b' },
			data: { queue: { call: 'items.b', input: null } },
		});
		const pendingA = deferred<{ items: Array<{ id: number; title: string }> }>();
		const pendingB = deferred<{ items: Array<{ id: number; title: string }> }>();
		const gateway: Gateway = {
			call: vi.fn((capability: string) => (capability === 'items.a' ? pendingA.promise : pendingB.promise)),
		};
		const onNotice = vi.fn();
		const { root } = mountRoot();

		await act(async () => {
			root.render(<GraftRoot build={buildA} ui={Ui} gateway={gateway} can={() => true} onNotice={onNotice} />);
		});
		expect(container.textContent).toBe('Loading');

		await act(async () => {
			root.render(<GraftRoot build={buildB} ui={Ui} gateway={gateway} can={() => true} onNotice={onNotice} />);
		});

		await act(async () => {
			pendingB.resolve({ items: [{ id: 2, title: 'From B' }] });
			await pendingB.promise;
		});
		expect(container.textContent).toBe('From BClose');

		await act(async () => {
			pendingA.resolve({ items: [{ id: 1, title: 'Stale A' }] });
			await pendingA.promise;
		});
		expect(container.textContent).toBe('From BClose');
		expect(onNotice).not.toHaveBeenCalled();
	});

	it('clears previous build data immediately when build switches and ignores stale errors', async () => {
		const buildA = makeBuild({
			spec: { id: 'queue-a', hash: 'sha256:a' },
			data: {
				queue: { call: 'items.a', input: null },
				meta: { call: 'items.a.meta', input: null },
			},
		});
		const buildB = makeBuild({
			spec: { id: 'queue-b', hash: 'sha256:b' },
			data: { queue: { call: 'items.b', input: null } },
		});
		const pendingMetaA = deferred<unknown>();
		const pendingB = deferred<{ items: Array<{ id: number; title: string }> }>();
		const gateway: Gateway = {
			call: vi.fn((capability: string) => {
				if (capability === 'items.a') {
					return Promise.resolve({ items: [{ id: 1, title: 'From A' }] });
				}
				if (capability === 'items.a.meta') {
					return pendingMetaA.promise;
				}
				return pendingB.promise;
			}),
		};
		const onNotice = vi.fn();
		const { root } = mountRoot();

		await act(async () => {
			root.render(<GraftRoot build={buildA} ui={Ui} gateway={gateway} can={() => true} onNotice={onNotice} />);
		});
		expect(container.textContent).toBe('From AClose');

		await act(async () => {
			root.render(<GraftRoot build={buildB} ui={Ui} gateway={gateway} can={() => true} onNotice={onNotice} />);
		});
		expect(container.textContent).toBe('Loading');

		await act(async () => {
			pendingMetaA.reject(new Error('Stale buildA error'));
			await pendingMetaA.promise.catch(() => {});
		});
		expect(onNotice).not.toHaveBeenCalled();

		await act(async () => {
			pendingB.resolve({ items: [{ id: 2, title: 'From B' }] });
			await pendingB.promise;
		});
		expect(container.textContent).toBe('From BClose');
		expect(onNotice).not.toHaveBeenCalled();
	});

	it('never renders a frame with stale data when build or gateway switches', async () => {
		const buildA = makeBuild({
			spec: { id: 'queue-a', hash: 'sha256:a' },
			data: { queue: { call: 'items.a', input: null } },
		});
		const buildB = makeBuild({
			spec: { id: 'queue-b', hash: 'sha256:b' },
			data: { queue: { call: 'items.b', input: null } },
		});
		const frames: Array<{ buildId: string; data: Record<string, unknown> }> = [];
		function FrameUi({ build: b, data }: UiRootProps) {
			frames.push({ buildId: b.spec.id, data });
			return <p>{b.spec.id}</p>;
		}
		const pendingB = deferred<{ items: Array<{ id: number; title: string }> }>();
		const gateway1: Gateway = {
			call: vi.fn((capability: string) =>
				capability === 'items.a' ? Promise.resolve({ items: [{ id: 1, title: 'From A' }] }) : pendingB.promise,
			),
		};
		const pendingGateway2 = deferred<{ items: Array<{ id: number; title: string }> }>();
		const gateway2: Gateway = {
			call: vi.fn(() => pendingGateway2.promise),
		};

		const { root } = mountRoot();
		await act(async () => {
			root.render(<GraftRoot build={buildA} ui={FrameUi} gateway={gateway1} can={() => true} />);
		});
		expect(frames.at(-1)?.data).toEqual({ queue: { items: [{ id: 1, title: 'From A' }] } });

		frames.length = 0;
		await act(async () => {
			root.render(<GraftRoot build={buildB} ui={FrameUi} gateway={gateway1} can={() => true} />);
		});
		expect(frames.length).toBeGreaterThanOrEqual(1);
		for (const frame of frames) {
			expect(frame.buildId).toBe('queue-b');
			expect(frame.data).toEqual({});
		}

		await act(async () => {
			pendingB.resolve({ items: [{ id: 2, title: 'From B' }] });
			await pendingB.promise;
		});
		expect(frames.at(-1)?.data).toEqual({ queue: { items: [{ id: 2, title: 'From B' }] } });

		frames.length = 0;
		await act(async () => {
			root.render(<GraftRoot build={buildB} ui={FrameUi} gateway={gateway2} can={() => true} />);
		});
		expect(frames.length).toBeGreaterThanOrEqual(1);
		for (const frame of frames) {
			expect(frame.buildId).toBe('queue-b');
			expect(frame.data).toEqual({});
		}
	});

	it('ignores a retained stale invoke closure after build or gateway switches', async () => {
		const buildA = makeBuild({
			spec: { id: 'queue-a', hash: 'sha256:a' },
			data: { queue: { call: 'items.a', input: null } },
		});
		const buildB = makeBuild({
			spec: { id: 'queue-b', hash: 'sha256:b' },
			data: { queue: { call: 'items.b', input: null } },
		});
		let latestInvoke!: UiRootProps['invoke'];
		let latestData: Record<string, unknown> = {};
		function CaptureUi({ data, invoke }: UiRootProps) {
			latestData = data;
			latestInvoke = invoke;
			return <p>ok</p>;
		}
		const call1 = vi.fn(async (capability: string) => {
			if (capability === 'items.a') {
				return { items: [{ id: 1, title: 'From A' }] };
			}
			if (capability === 'items.b') {
				return { items: [{ id: 2, title: 'From B' }] };
			}
			return {};
		});
		const gateway1: Gateway = { call: call1 };
		const call2 = vi.fn(async () => ({ items: [{ id: 3, title: 'From GW2' }] }));
		const gateway2: Gateway = { call: call2 };
		const onNotice = vi.fn();
		const onReload = vi.fn();

		const { root } = mountRoot();
		await act(async () => {
			root.render(<GraftRoot build={buildA} ui={CaptureUi} gateway={gateway1} can={() => true} onNotice={onNotice} onReload={onReload} />);
		});
		const invokeFromA = latestInvoke;

		await act(async () => {
			root.render(<GraftRoot build={buildB} ui={CaptureUi} gateway={gateway1} can={() => true} onNotice={onNotice} onReload={onReload} />);
		});
		expect(latestData.queue).toEqual({ items: [{ id: 2, title: 'From B' }] });
		const invokeFromB = latestInvoke;

		await act(async () => {
			await invokeFromA({
				$action: true,
				capability: 'items.actA',
				input: {},
				then: ['refresh:queue', 'reload:page'],
				notice: 'Stale A',
			});
		});
		expect(call1).not.toHaveBeenCalledWith('items.actA', expect.anything());
		expect(latestData.queue).toEqual({ items: [{ id: 2, title: 'From B' }] });
		expect(onNotice).not.toHaveBeenCalled();
		expect(onReload).not.toHaveBeenCalled();

		await act(async () => {
			root.render(<GraftRoot build={buildB} ui={CaptureUi} gateway={gateway2} can={() => true} onNotice={onNotice} onReload={onReload} />);
		});
		expect(latestData.queue).toEqual({ items: [{ id: 3, title: 'From GW2' }] });

		await act(async () => {
			await invokeFromB({
				$action: true,
				capability: 'items.actB',
				input: {},
				then: ['refresh:queue', 'reload:page'],
				notice: 'Stale GW1',
			});
		});
		expect(call1).not.toHaveBeenCalledWith('items.actB', expect.anything());
		expect(latestData.queue).toEqual({ items: [{ id: 3, title: 'From GW2' }] });
		expect(onNotice).not.toHaveBeenCalled();
		expect(onReload).not.toHaveBeenCalled();

		// Switching back to the original (buildA, gateway1) must not revive the retired invokeFromA.
		await act(async () => {
			root.render(<GraftRoot build={buildA} ui={CaptureUi} gateway={gateway1} can={() => true} onNotice={onNotice} onReload={onReload} />);
		});
		expect(latestData.queue).toEqual({ items: [{ id: 1, title: 'From A' }] });
		const invokeFromA2 = latestInvoke;

		await act(async () => {
			await invokeFromA({
				$action: true,
				capability: 'items.actARetired',
				input: {},
				then: ['refresh:queue', 'reload:page'],
				notice: 'Retired A',
			});
		});
		expect(call1).not.toHaveBeenCalledWith('items.actARetired', expect.anything());
		expect(onNotice).not.toHaveBeenCalled();
		expect(onReload).not.toHaveBeenCalled();

		await act(async () => {
			await invokeFromA2({
				$action: true,
				capability: 'items.actAFresh',
				input: {},
				then: [],
				notice: 'Fresh A',
			});
		});
		expect(call1).toHaveBeenCalledWith('items.actAFresh', {});
		expect(onNotice).toHaveBeenCalledWith({ status: 'success', message: 'Fresh A' });
	});

	it('does not fire callbacks or update state when unmounted during in-flight initial load', async () => {
		const pendingOk = deferred<{ items: Array<{ id: number; title: string }> }>();
		const onNoticeOk = vi.fn();
		const { root: rootOk } = mountRoot();
		await act(async () => {
			rootOk.render(<GraftRoot build={build} ui={Ui} gateway={{ call: () => pendingOk.promise }} can={() => true} onNotice={onNoticeOk} />);
		});
		act(() => rootOk.unmount());
		await act(async () => {
			pendingOk.resolve({ items: [{ id: 1, title: 'Late' }] });
			await pendingOk.promise;
		});
		expect(onNoticeOk).not.toHaveBeenCalled();

		const pendingErr = deferred<unknown>();
		const onNoticeErr = vi.fn();
		const { root: rootErr } = mountRoot();
		await act(async () => {
			rootErr.render(<GraftRoot build={build} ui={Ui} gateway={{ call: () => pendingErr.promise }} can={() => true} onNotice={onNoticeErr} />);
		});
		act(() => rootErr.unmount());
		await act(async () => {
			pendingErr.reject(new Error('Network down'));
			await pendingErr.promise.catch(() => {});
		});
		expect(onNoticeErr).not.toHaveBeenCalled();
	});

	it('does not fire callbacks or refresh when unmounted during in-flight action invoke', async () => {
		const pendingAction = deferred<unknown>();
		let capturedInvoke!: UiRootProps['invoke'];
		function CaptureUi({ invoke }: UiRootProps) {
			capturedInvoke = invoke;
			return <p>Ready</p>;
		}
		const call = vi.fn((capability: string) => (capability === 'items.list' ? Promise.resolve({ items: [{ id: 1, title: 'One' }] }) : pendingAction.promise));
		const { root, onNotice, onReload } = await render({ call }, () => true, { ui: CaptureUi });

		const actionPromise = capturedInvoke({
			$action: true,
			capability: 'items.close',
			input: { id: 1 },
			then: ['remove-row:queue', 'refresh:queue', 'reload:page'],
			notice: 'Closed.',
			row: { id: 1 },
		});
		act(() => root.unmount());

		await act(async () => {
			pendingAction.resolve({});
			await actionPromise;
		});
		expect(onNotice).not.toHaveBeenCalled();
		expect(onReload).not.toHaveBeenCalled();
		expect(call).toHaveBeenCalledTimes(2); // initial items.list + items.close, no refresh
	});

	it('does not fire error notice when unmounted during a rejecting action invoke', async () => {
		const pendingAction = deferred<unknown>();
		let capturedInvoke!: UiRootProps['invoke'];
		function CaptureUi({ invoke }: UiRootProps) {
			capturedInvoke = invoke;
			return <p>Ready</p>;
		}
		const call = vi.fn((capability: string) => (capability === 'items.list' ? Promise.resolve({ items: [] }) : pendingAction.promise));
		const { root, onNotice } = await render({ call }, () => true, { ui: CaptureUi });

		const actionPromise = capturedInvoke({
			$action: true,
			capability: 'items.close',
			input: { id: 1 },
			then: [],
		});
		act(() => root.unmount());

		await act(async () => {
			pendingAction.reject(new Error('Failed after unmount'));
			await actionPromise;
		});
		expect(onNotice).not.toHaveBeenCalled();
	});

	it('uses latest slot, can, onNotice, and onReload props without triggering reload loops', async () => {
		let latestProps!: UiRootProps;
		function CaptureUi(props: UiRootProps) {
			latestProps = props;
			return <p>{String(props.slot.user)}</p>;
		}
		const call = vi.fn(async (capability: string) => (capability === 'items.list' ? { items: [] } : {}));
		const gateway: Gateway = { call };
		const can1 = vi.fn(() => false);
		const can2 = vi.fn(() => true);
		const onNotice1 = vi.fn();
		const onNotice2 = vi.fn();
		const onReload1 = vi.fn();
		const onReload2 = vi.fn();

		const { root } = mountRoot();
		await act(async () => {
			root.render(<GraftRoot build={build} ui={CaptureUi} gateway={gateway} slot={{ user: 5 }} can={can1} onNotice={onNotice1} onReload={onReload1} />);
		});
		expect(call).toHaveBeenCalledTimes(1);
		expect(call).toHaveBeenLastCalledWith('items.list', { status: ['open'], owner: 5 });

		await act(async () => {
			root.render(<GraftRoot build={build} ui={CaptureUi} gateway={gateway} slot={{ user: 9 }} can={can2} onNotice={onNotice2} onReload={onReload2} />);
		});
		// Updating slot/can/callbacks should not cause a reload loop.
		expect(call).toHaveBeenCalledTimes(1);
		expect(latestProps.can).toBe(can2);
		expect(latestProps.slot).toEqual({ user: 9 });

		await act(async () => {
			await latestProps.invoke({
				$action: true,
				capability: 'items.close',
				input: { id: 1 },
				then: ['refresh:queue', 'reload:page'],
				notice: 'Updated.',
			});
		});

		expect(onNotice1).not.toHaveBeenCalled();
		expect(onNotice2).toHaveBeenCalledWith({ status: 'success', message: 'Updated.' });
		expect(onReload1).not.toHaveBeenCalled();
		expect(onReload2).toHaveBeenCalledTimes(1);
		expect(call).toHaveBeenLastCalledWith('items.list', { status: ['open'], owner: 9 });
	});

	it('reuses a stable empty slot object when slot prop is omitted', async () => {
		const seenSlots: Array<Record<string, unknown>> = [];
		function CaptureUi({ slot }: UiRootProps) {
			seenSlots.push(slot);
			return <p>ok</p>;
		}
		const gateway: Gateway = { call: vi.fn(async () => ({ items: [] })) };
		const { root } = mountRoot();

		await act(async () => {
			root.render(<GraftRoot build={build} ui={CaptureUi} gateway={gateway} can={() => true} onNotice={vi.fn()} />);
		});
		await act(async () => {
			root.render(<GraftRoot build={build} ui={CaptureUi} gateway={gateway} can={() => true} onNotice={vi.fn()} />);
		});
		expect(seenSlots.length).toBeGreaterThanOrEqual(2);
		expect(Object.is(seenSlots[0], seenSlots[seenSlots.length - 1])).toBe(true);
	});

	it('handles refresh:<source> and ignores older out-of-order refresh responses', async () => {
		let capturedInvoke!: UiRootProps['invoke'];
		function RefreshUi(props: UiRootProps) {
			capturedInvoke = props.invoke;
			return <Ui {...props} />;
		}
		let listCalls = 0;
		const slowRefresh = deferred<{ items: Array<{ id: number; title: string }> }>();
		const fastRefresh = deferred<{ items: Array<{ id: number; title: string }> }>();
		const call = vi.fn((capability: string) => {
			if (capability !== 'items.list') {
				return Promise.resolve({});
			}
			listCalls += 1;
			if (listCalls === 1) {
				return Promise.resolve({ items: [{ id: 1, title: 'Initial' }] });
			}
			return listCalls === 2 ? slowRefresh.promise : fastRefresh.promise;
		});

		await render({ call }, () => true, { ui: RefreshUi });
		expect(container.textContent).toBe('InitialClose');

		let firstInvoke!: Promise<void>;
		let secondInvoke!: Promise<void>;
		await act(async () => {
			firstInvoke = capturedInvoke({ $action: true, capability: 'items.touch', input: { n: 1 }, then: ['refresh:queue'] });
			secondInvoke = capturedInvoke({ $action: true, capability: 'items.touch', input: { n: 2 }, then: ['refresh:queue'] });
			await Promise.resolve();
		});

		await act(async () => {
			fastRefresh.resolve({ items: [{ id: 3, title: 'Newest' }] });
			await secondInvoke;
		});
		expect(container.textContent).toBe('NewestClose');

		await act(async () => {
			slowRefresh.resolve({ items: [{ id: 2, title: 'Stale refresh' }] });
			await firstInvoke;
		});
		expect(container.textContent).toBe('NewestClose');
	});

	it('handles reload:page actions and ignores invalid reload targets', async () => {
		let capturedInvoke!: UiRootProps['invoke'];
		function CaptureUi({ invoke }: UiRootProps) {
			capturedInvoke = invoke;
			return <p>ok</p>;
		}
		const call = vi.fn(async () => ({ items: [] }));
		const { onReload } = await render({ call }, () => true, { ui: CaptureUi });

		await act(async () => {
			await capturedInvoke({ $action: true, capability: 'items.publish', input: { id: 1 }, then: ['reload:', 'reload', 'reload:other'] });
		});
		expect(onReload).not.toHaveBeenCalled();

		await act(async () => {
			await capturedInvoke({ $action: true, capability: 'items.publish', input: { id: 1 }, then: ['reload:page'] });
		});
		expect(onReload).toHaveBeenCalledTimes(1);
	});

	it('stops running action.then ops if onReload unmounts the root synchronously', async () => {
		let capturedInvoke!: UiRootProps['invoke'];
		function CaptureUi({ invoke }: UiRootProps) {
			capturedInvoke = invoke;
			return <p>ok</p>;
		}
		const call = vi.fn(async (capability: string) => (capability === 'items.list' ? { items: [{ id: 1, title: 'One' }] } : {}));
		const { root } = mountRoot();
		const onReload = vi.fn(() => {
			root.unmount();
		});
		await act(async () => {
			root.render(<GraftRoot build={build} ui={CaptureUi} gateway={{ call }} can={() => true} onReload={onReload} />);
		});
		expect(call).toHaveBeenCalledTimes(1);

		await act(async () => {
			await capturedInvoke({
				$action: true,
				capability: 'items.act',
				input: null,
				then: ['reload:page', 'remove-row:queue', 'reload:page', 'refresh:queue'],
				row: { id: 1 },
			});
		});
		expect(onReload).toHaveBeenCalledTimes(1);
		expect(call).toHaveBeenCalledTimes(2); // initial items.list + items.act only, no refresh
	});

	it('stops remaining onStore calls, notice, and then ops if onStore unmounts the root synchronously', async () => {
		let capturedInvoke!: UiRootProps['invoke'];
		function CaptureUi({ invoke }: UiRootProps) {
			capturedInvoke = invoke;
			return <p>ok</p>;
		}
		const call = vi.fn(async (capability: string) => {
			if (capability === 'items.list') {
				return { items: [{ id: 1, title: 'One' }] };
			}
			return { from: capability };
		});
		const onNotice = vi.fn();
		const { root } = mountRoot();
		await act(async () => {
			root.render(<GraftRoot build={build} ui={CaptureUi} gateway={{ call }} can={() => true} onNotice={onNotice} />);
		});
		expect(call).toHaveBeenCalledTimes(1);

		const onStore = vi.fn(() => {
			root.unmount();
		});
		await act(async () => {
			await capturedInvoke(
				{
					$action: true,
					capability: 'items.a',
					input: {},
					steps: [
						{ capability: 'items.a', input: {}, store: '/first' },
						{ capability: 'items.b', input: {}, store: '/second' },
					],
					notice: 'Done.',
					then: ['refresh:queue'],
				},
				onStore,
			);
		});
		expect(onStore).toHaveBeenCalledTimes(1);
		expect(onStore).toHaveBeenCalledWith('/first', { from: 'items.a' });
		expect(onNotice).not.toHaveBeenCalled();
		expect(call).toHaveBeenCalledTimes(3); // initial items.list + items.a + items.b only, no refresh

		// Single-call action.store unmounting synchronously also suppresses action.notice and refresh.
		call.mockClear();
		onNotice.mockClear();
		const { root: root2 } = mountRoot();
		await act(async () => {
			root2.render(<GraftRoot build={build} ui={CaptureUi} gateway={{ call }} can={() => true} onNotice={onNotice} />);
		});
		const onStore2 = vi.fn(() => {
			root2.unmount();
		});
		await act(async () => {
			await capturedInvoke(
				{
					$action: true,
					capability: 'items.single',
					input: {},
					store: '/only',
					notice: 'Single done.',
					then: ['refresh:queue'],
				},
				onStore2,
			);
		});
		expect(onStore2).toHaveBeenCalledTimes(1);
		expect(onStore2).toHaveBeenCalledWith('/only', { from: 'items.single' });
		expect(onNotice).not.toHaveBeenCalled();
		expect(call).toHaveBeenCalledTimes(2); // initial items.list + items.single only, no refresh
	});

	it('reports initial load errors with error message or fallback', async () => {
		const call = vi.fn(async () => {
			throw { message: 'Gateway unavailable.' };
		});
		const { onNotice } = await render({ call });
		expect(onNotice).toHaveBeenCalledWith({ status: 'error', message: 'Gateway unavailable.' });

		const callPrimitive = vi.fn(async () => {
			throw 'unexpected';
		});
		const { onNotice: onNoticeFallback } = await render({ call: callPrimitive });
		expect(onNoticeFallback).toHaveBeenCalledWith({ status: 'error', message: 'Something went wrong.' });
	});

	it('ignores non-action values passed to invoke', async () => {
		let capturedInvoke!: UiRootProps['invoke'];
		function CaptureUi({ invoke }: UiRootProps) {
			capturedInvoke = invoke;
			return <p>ok</p>;
		}
		const call = vi.fn(async () => ({ items: [] }));
		const { onNotice, onReload } = await render({ call }, () => true, { ui: CaptureUi });
		expect(call).toHaveBeenCalledTimes(1);

		await act(async () => {
			await capturedInvoke(null as unknown as Action);
			await capturedInvoke({ capability: 'items.close', input: {}, then: ['reload:page'] } as unknown as Action);
		});
		expect(call).toHaveBeenCalledTimes(1);
		expect(onNotice).not.toHaveBeenCalled();
		expect(onReload).not.toHaveBeenCalled();
	});

	it('preserves colons in then targets and guards empty or prototype targets', async () => {
		const namespacedBuild = makeBuild({
			data: { 'ns:queue': { call: 'items.list', input: null } },
		});
		let latestData: Record<string, unknown> = {};
		let capturedInvoke!: UiRootProps['invoke'];
		function CaptureUi({ data, invoke }: UiRootProps) {
			latestData = data;
			capturedInvoke = invoke;
			return <p>ok</p>;
		}
		let listCount = 0;
		const call = vi.fn(async (capability: string) => {
			if (capability === 'items.list') {
				listCount += 1;
				return {
					items:
						listCount === 1
							? [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }]
							: [{ id: 2, title: 'Two refreshed' }],
				};
			}
			return {};
		});

		const { root } = mountRoot();
		await act(async () => {
			root.render(<GraftRoot build={namespacedBuild} ui={CaptureUi} gateway={{ call }} can={() => true} />);
		});
		expect(latestData['ns:queue']).toEqual({ items: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] });

		// Empty targets and prototype keys must not mutate data or trigger gateway calls.
		await act(async () => {
			await capturedInvoke({
				$action: true,
				capability: 'items.noop',
				input: null,
				then: ['remove-row:', 'remove-row:constructor', 'refresh:', 'refresh:toString'],
				row: { id: 1 },
			});
		});
		expect(Object.keys(latestData)).toEqual(['ns:queue']);
		expect(Object.hasOwn(latestData, '')).toBe(false);
		expect(Object.hasOwn(latestData, 'constructor')).toBe(false);
		expect(call).toHaveBeenCalledTimes(2); // initial items.list + items.noop only

		// Colon-containing target in remove-row:<target>
		await act(async () => {
			await capturedInvoke({
				$action: true,
				capability: 'items.close',
				input: { id: 1 },
				then: ['remove-row:ns:queue'],
				row: { id: 1 },
			});
		});
		expect(latestData['ns:queue']).toEqual({ items: [{ id: 2, title: 'Two' }] });

		// Colon-containing target in refresh:<target>
		await act(async () => {
			await capturedInvoke({
				$action: true,
				capability: 'items.touch',
				input: null,
				then: ['refresh:ns:queue'],
			});
		});
		expect(latestData['ns:queue']).toEqual({ items: [{ id: 2, title: 'Two refreshed' }] });
	});

	it('keeps clicks and in-flight actions working on the committed UI while a transition is suspended', async () => {
		const buildA = makeBuild({
			spec: { id: 'a', hash: 'sha256:a' },
			data: { queue: { call: 'items.list', input: { owner: { $slot: 'user' } } } },
		});
		const buildB = makeBuild({
			spec: { id: 'b', hash: 'sha256:b' },
			data: { queue: { call: 'items.listB', input: { owner: { $slot: 'user' } } } },
		});
		const sibling = deferred<void>();
		let siblingReady = false;
		function PendingSibling({ show }: { show: boolean }) {
			if (show && !siblingReady) {
				throw sibling.promise;
			}
			return <span>{show ? 'ready-b' : 'ready-a'}</span>;
		}
		let invokeA!: UiRootProps['invoke'];
		function ActionUi({ build: current, data, invoke }: UiRootProps) {
			if (current === buildA) {
				invokeA = invoke;
			}
			const rows = (data.queue as { items: Array<{ id: number; title: string }> } | undefined)?.items ?? [];
			return (
				<div>
					<span data-testid="id">{current.spec.id}</span>
					<span data-testid="rows">{rows.map((r) => r.title).join(',')}</span>
					<button
						onClick={() =>
							void invoke({
								$action: true,
								capability: 'items.save',
								input: {},
								then: ['refresh:queue'],
								notice: 'Saved.',
							})
						}
					>
						Save
					</button>
				</div>
			);
		}

		const inFlightClose = deferred<unknown>();
		const callA = vi.fn((capability: string) => {
			if (capability === 'items.list') {
				return Promise.resolve({ items: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] });
			}
			if (capability === 'items.close') {
				return inFlightClose.promise;
			}
			return Promise.resolve({});
		});
		const callB = vi.fn(async () => ({ items: [{ id: 9, title: 'Nine' }] }));
		const gatewayA: Gateway = { call: callA };
		const gatewayB: Gateway = { call: callB };
		const onNoticeA = vi.fn();
		const onNoticeB = vi.fn();
		const onReloadA = vi.fn();
		const onReloadB = vi.fn();
		let switchToB!: () => void;

		function Host() {
			const [useB, setUseB] = useState(false);
			switchToB = () => startTransition(() => setUseB(true));
			return (
				<Suspense fallback={<p>fallback</p>}>
					<GraftRoot
						build={useB ? buildB : buildA}
						gateway={useB ? gatewayB : gatewayA}
						slot={useB ? { user: 'b' } : { user: 'a' }}
						can={() => true}
						onNotice={useB ? onNoticeB : onNoticeA}
						onReload={useB ? onReloadB : onReloadA}
						ui={ActionUi}
					/>
					<PendingSibling show={useB} />
				</Suspense>
			);
		}

		const { root } = mountRoot();
		await act(async () => {
			root.render(<Host />);
		});
		expect(container.querySelector('[data-testid="id"]')?.textContent).toBe('a');
		expect(container.querySelector('[data-testid="rows"]')?.textContent).toBe('One,Two');

		// Start an action on A before starting the transition to B.
		let closeDone!: Promise<void>;
		await act(async () => {
			closeDone = invokeA({
				$action: true,
				capability: 'items.close',
				input: { id: 1 },
				then: ['remove-row:queue', 'reload:page'],
				notice: 'Closed.',
				row: { id: 1 },
			});
		});

		// Begin a transition to B that renders GraftRoot with B and then suspends on the sibling.
		await act(async () => {
			switchToB();
		});
		expect(container.querySelector('[data-testid="id"]')?.textContent).toBe('a');

		// The in-flight A action still completes against A's committed UI and callbacks.
		await act(async () => {
			inFlightClose.resolve({});
			await closeDone;
		});
		expect(onNoticeA).toHaveBeenCalledWith({ status: 'success', message: 'Closed.' });
		expect(onNoticeB).not.toHaveBeenCalled();
		expect(onReloadA).toHaveBeenCalledTimes(1);
		expect(onReloadB).not.toHaveBeenCalled();
		expect(container.querySelector('[data-testid="rows"]')?.textContent).toBe('Two');

		// Clicking a button on the still-committed A UI goes through with A's gateway, slot, and notice callback.
		callA.mockClear();
		await act(async () => {
			container.querySelector('button')!.click();
		});
		expect(callA).toHaveBeenCalledWith('items.save', {});
		expect(callA).toHaveBeenCalledWith('items.list', { owner: 'a' });
		expect(callB).not.toHaveBeenCalled();
		expect(onNoticeA).toHaveBeenCalledWith({ status: 'success', message: 'Saved.' });
		expect(onNoticeB).not.toHaveBeenCalled();

		// Once the transition commits B, stale invokeA is ignored.
		await act(async () => {
			siblingReady = true;
			sibling.resolve();
			await sibling.promise;
		});
		expect(container.querySelector('[data-testid="id"]')?.textContent).toBe('b');
		callA.mockClear();
		await act(async () => {
			await invokeA({ $action: true, capability: 'items.save', input: {}, then: [] });
		});
		expect(callA).not.toHaveBeenCalled();
	});

	it('dispatches and completes actions invoked from layout effects when switching builds', async () => {
		const buildA = makeBuild({
			spec: { id: 'a', hash: 'sha256:a' },
			data: { queue: { call: 'items.a', input: null } },
		});
		const buildB = makeBuild({
			spec: { id: 'b', hash: 'sha256:b' },
			data: { queue: { call: 'items.b', input: null } },
		});
		const pendingChildAction = deferred<unknown>();
		const pendingSiblingAction = deferred<unknown>();
		let invokeB: UiRootProps['invoke'] | undefined;
		let childDone: Promise<void> | undefined;
		let siblingDone: Promise<void> | undefined;
		let latestData: Record<string, unknown> = {};

		function LayoutUi({ build: current, data, invoke }: UiRootProps) {
			latestData = data;
			if (current === buildB) {
				invokeB = invoke;
			}
			useLayoutEffect(() => {
				if (current === buildB) {
					childDone = invoke({
						$action: true,
						capability: 'items.fromChild',
						input: {},
						then: ['refresh:queue', 'reload:page'],
						notice: 'Child B done.',
					});
				}
			}, [current, invoke]);
			return <p>{current.spec.id}</p>;
		}

		function AfterSibling({ active }: { active: boolean }) {
			useLayoutEffect(() => {
				if (active && invokeB) {
					siblingDone = invokeB({
						$action: true,
						capability: 'items.fromSibling',
						input: {},
						then: [],
						notice: 'Sibling B done.',
					});
				}
			}, [active]);
			return null;
		}

		let bLists = 0;
		const callA = vi.fn(async () => ({ items: [{ id: 1, title: 'A' }] }));
		const callB = vi.fn((capability: string) => {
			if (capability === 'items.fromChild') {
				return pendingChildAction.promise;
			}
			if (capability === 'items.fromSibling') {
				return pendingSiblingAction.promise;
			}
			bLists += 1;
			return Promise.resolve({ items: [{ id: bLists, title: `B-${bLists}` }] });
		});
		const gatewayA: Gateway = { call: callA };
		const gatewayB: Gateway = { call: callB };
		const onNoticeA = vi.fn();
		const onNoticeB = vi.fn();
		const onReloadB = vi.fn();

		const { root } = mountRoot();
		await act(async () => {
			root.render(
				<>
					<GraftRoot build={buildA} ui={LayoutUi} gateway={gatewayA} can={() => true} onNotice={onNoticeA} />
					<AfterSibling active={false} />
				</>,
			);
		});

		await act(async () => {
			root.render(
				<>
					<GraftRoot build={buildB} ui={LayoutUi} gateway={gatewayB} can={() => true} onNotice={onNoticeB} onReload={onReloadB} />
					<AfterSibling active={true} />
				</>,
			);
		});

		expect(callB).toHaveBeenCalledWith('items.fromChild', {});
		expect(callB).toHaveBeenCalledWith('items.fromSibling', {});
		expect(callA).not.toHaveBeenCalledWith('items.fromChild', expect.anything());

		// Resolve after passive effects have settled; both layout-effect actions stay current.
		await act(async () => {
			pendingChildAction.resolve({});
			pendingSiblingAction.resolve({});
			await Promise.all([childDone, siblingDone]);
		});
		expect(onNoticeA).not.toHaveBeenCalled();
		expect(onNoticeB).toHaveBeenCalledWith({ status: 'success', message: 'Child B done.' });
		expect(onNoticeB).toHaveBeenCalledWith({ status: 'success', message: 'Sibling B done.' });
		expect(onReloadB).toHaveBeenCalledTimes(1);
		expect(latestData.queue).toEqual({ items: [{ id: 2, title: 'B-2' }] });
	});

	it('invalidates retained invoke before surviving sibling layout effects on removal', async () => {
		let retained!: UiRootProps['invoke'];
		const siblingCalls: string[] = [];
		function CaptureUi({ invoke }: UiRootProps) {
			retained = invoke;
			return <p>mounted</p>;
		}
		function Sibling({ name, removed }: { name: string; removed: boolean }) {
			useLayoutEffect(() => {
				if (removed) {
					siblingCalls.push(name);
					void retained({ $action: true, capability: `items.${name}`, input: {}, then: [] });
				}
			}, [name, removed]);
			return null;
		}
		const call = vi.fn(async () => ({ items: [] }));
		const gateway: Gateway = { call };
		const { root } = mountRoot();

		await act(async () => {
			root.render(
				<StrictMode>
					<Sibling name="before" removed={false} />
					<GraftRoot build={build} ui={CaptureUi} gateway={gateway} can={() => true} />
					<Sibling name="after" removed={false} />
				</StrictMode>,
			);
		});
		// StrictMode replay keeps the active callback working.
		await act(async () => {
			await retained({ $action: true, capability: 'items.live', input: {}, then: [] });
		});
		expect(call).toHaveBeenCalledWith('items.live', {});

		call.mockClear();
		await act(async () => {
			root.render(
				<StrictMode>
					<Sibling name="before" removed={true} />
					{null}
					<Sibling name="after" removed={true} />
				</StrictMode>,
			);
		});
		expect(siblingCalls).toEqual(['before', 'after']);
		expect(call).not.toHaveBeenCalled();
	});

	it('ignores stale load success and failure settling between commit and passive effects', async () => {
		const buildA = makeBuild({
			spec: { id: 'a', hash: 'sha256:a' },
			data: {
				ok: { call: 'items.a.ok', input: null },
				err: { call: 'items.a.err', input: null },
			},
		});
		const buildB = makeBuild({
			spec: { id: 'b', hash: 'sha256:b' },
			data: { ok: { call: 'items.b.ok', input: null } },
		});
		const pendingOkA = deferred<{ items: string[] }>();
		const pendingErrA = deferred<unknown>();
		const pendingErrB = deferred<unknown>();
		const settled = deferred<void>();
		let passiveBRan = false;
		let settledBeforePassive = false;
		let latestData: Record<string, unknown> = {};

		function ObserveUi({ build: current, data }: UiRootProps) {
			latestData = data;
			useLayoutEffect(() => {
				if (current === buildB) {
					pendingOkA.resolve({ items: ['stale-a'] });
					pendingErrA.reject(new Error('stale-a-error'));
					void Promise.all([pendingOkA.promise, pendingErrA.promise.catch(() => {})]).then(() => {
						settledBeforePassive = !passiveBRan;
						settled.resolve();
					});
				}
			}, [current]);
			useEffect(() => {
				if (current === buildB) {
					passiveBRan = true;
				}
			}, [current]);
			return <p>{current.spec.id}</p>;
		}

		const gateway: Gateway = {
			call: vi.fn((capability: string) => {
				if (capability === 'items.a.ok') {
					return pendingOkA.promise;
				}
				if (capability === 'items.a.err') {
					return pendingErrA.promise;
				}
				return pendingErrB.promise;
			}),
		};
		const onNoticeA = vi.fn();
		const onNoticeB1 = vi.fn();
		const onNoticeB2 = vi.fn();
		const { root } = mountRoot();

		await act(async () => {
			root.render(<GraftRoot build={buildA} ui={ObserveUi} gateway={gateway} can={() => true} onNotice={onNoticeA} />);
		});

		// Commit B via startTransition outside act so passive effects run in a later task, after A's microtasks settle.
		const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
		try {
			startTransition(() => {
				root.render(<GraftRoot build={buildB} ui={ObserveUi} gateway={gateway} can={() => true} onNotice={onNoticeB1} />);
			});
			await settled.promise;
		} finally {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevAct;
		}

		expect(container.textContent).toBe('b');
		expect(settledBeforePassive).toBe(true);
		expect(onNoticeA).not.toHaveBeenCalled();
		expect(onNoticeB1).not.toHaveBeenCalled();
		expect(latestData).toEqual({});

		// Flush passive effects, update B's onNotice, and ensure B's own load error hits the latest callback.
		await act(async () => {
			root.render(<GraftRoot build={buildB} ui={ObserveUi} gateway={gateway} can={() => true} onNotice={onNoticeB2} />);
		});
		expect(passiveBRan).toBe(true);
		await act(async () => {
			pendingErrB.reject(new Error('b-error'));
			await pendingErrB.promise.catch(() => {});
		});
		expect(onNoticeB1).not.toHaveBeenCalled();
		expect(onNoticeB2).toHaveBeenCalledWith({ status: 'error', message: 'b-error' });
	});

	it('supports a declared empty data source name while ignoring ops without a colon', async () => {
		const emptyKeyBuild = makeBuild({
			data: { '': { call: 'items.list', input: null } },
		});
		let latestData: Record<string, unknown> = {};
		let capturedInvoke!: UiRootProps['invoke'];
		function CaptureUi({ data, invoke }: UiRootProps) {
			latestData = data;
			capturedInvoke = invoke;
			return <p>ok</p>;
		}
		let listCount = 0;
		const call = vi.fn(async (capability: string) => {
			if (capability === 'items.list') {
				listCount += 1;
				return {
					items:
						listCount === 1
							? [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }]
							: [{ id: 2, title: 'Two refreshed' }],
				};
			}
			return {};
		});

		const { root } = mountRoot();
		await act(async () => {
			root.render(<GraftRoot build={emptyKeyBuild} ui={CaptureUi} gateway={{ call }} can={() => true} />);
		});
		expect(latestData['']).toEqual({ items: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] });

		// Missing separator must not target the declared "" source.
		await act(async () => {
			await capturedInvoke({ $action: true, capability: 'items.noop', input: null, then: ['remove-row', 'refresh'], row: { id: 1 } });
		});
		expect(latestData['']).toEqual({ items: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] });
		expect(listCount).toBe(1);

		// Present separator with empty target hits the declared "" source.
		await act(async () => {
			await capturedInvoke({ $action: true, capability: 'items.close', input: { id: 1 }, then: ['remove-row:'], row: { id: 1 } });
		});
		expect(latestData['']).toEqual({ items: [{ id: 2, title: 'Two' }] });

		await act(async () => {
			await capturedInvoke({ $action: true, capability: 'items.touch', input: null, then: ['refresh:'] });
		});
		expect(latestData['']).toEqual({ items: [{ id: 2, title: 'Two refreshed' }] });
	});

	it('invalidates earlier in-flight reads on remove-row without stranding an unloaded source', async () => {
		const twoSourceBuild = makeBuild({
			data: {
				queue: { call: 'items.list', input: null },
				other: { call: 'items.other', input: null },
			},
		});
		let capturedInvoke!: UiRootProps['invoke'];
		let latestData: Record<string, unknown> = {};
		function CaptureUi(props: UiRootProps) {
			capturedInvoke = props.invoke;
			latestData = props.data;
			return <Ui {...props} />;
		}
		const slowRefresh = deferred<{ items: Array<{ id: number; title: string }> }>();
		const pendingOther = deferred<{ items: Array<{ id: number; title: string }> }>();
		let listCalls = 0;
		const call = vi.fn((capability: string) => {
			if (capability === 'items.other') {
				return pendingOther.promise;
			}
			if (capability === 'items.list') {
				listCalls += 1;
				if (listCalls === 1) {
					return Promise.resolve({ items: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] });
				}
				if (listCalls === 2) {
					return slowRefresh.promise;
				}
				return Promise.resolve({ items: [{ id: 3, title: 'Fresh' }] });
			}
			return Promise.resolve({});
		});

		const { root } = mountRoot();
		await act(async () => {
			root.render(<GraftRoot build={twoSourceBuild} ui={CaptureUi} gateway={{ call }} can={() => true} />);
		});
		expect(container.textContent).toBe('OneCloseTwoClose');

		// Start a refresh before removing row 1.
		let refreshDone!: Promise<void>;
		await act(async () => {
			refreshDone = capturedInvoke({ $action: true, capability: 'items.touch', input: null, then: ['refresh:queue'] });
			await Promise.resolve();
		});
		expect(listCalls).toBe(2);

		// Remove row 1 from loaded `queue` and also mention still-loading `other`.
		await act(async () => {
			await capturedInvoke({
				$action: true,
				capability: 'items.close',
				input: { id: 1 },
				then: ['remove-row:queue', 'remove-row:other'],
				row: { id: 1 },
			});
		});
		expect(container.textContent).toBe('TwoClose');

		// The earlier refresh must not restore row 1.
		await act(async () => {
			slowRefresh.resolve({ items: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] });
			await refreshDone;
		});
		expect(container.textContent).toBe('TwoClose');

		// A later refresh in the same `then` as remove-row still applies.
		await act(async () => {
			await capturedInvoke({
				$action: true,
				capability: 'items.close',
				input: { id: 2 },
				then: ['remove-row:queue', 'refresh:queue'],
				row: { id: 2 },
			});
		});
		expect(container.textContent).toBe('FreshClose');

		// The unloaded `other` source still receives its initial response.
		await act(async () => {
			pendingOther.resolve({ items: [{ id: 10, title: 'Other' }] });
			await pendingOther.promise;
		});
		expect(latestData.other).toEqual({ items: [{ id: 10, title: 'Other' }] });
	});

	describe('reactive read subscriptions', () => {
		const liveBuild = makeBuild({
			data: {
				queue: { call: 'items.list', input: { status: ['open'], owner: { $slot: 'user' } }, live: true },
			},
		});

		it('applies snapshot, patch, invalidate, and revoked updates and drops post-revocation events', async () => {
			let listCount = 0;
			const call = vi.fn(async () => {
				listCount += 1;
				return listCount === 1
					? { items: [{ id: 1, title: 'Initial' }] }
					: { items: [{ id: 1, title: 'Initial' }, { id: 3, title: 'Reloaded' }] };
			});
			let push!: (update: SubscriptionUpdate) => void;
			const unsub = vi.fn();
			const subscribe = vi.fn((_cap: string, _input: unknown, onUpdate: (u: SubscriptionUpdate) => void) => {
				push = onUpdate;
				return unsub;
			});

			const { onNotice } = await render({ call, subscribe }, () => false, { build: liveBuild });
			expect(subscribe).toHaveBeenCalledTimes(1);
			expect(subscribe).toHaveBeenCalledWith('items.list', { status: ['open'], owner: 5 }, expect.any(Function), undefined);
			expect(container.textContent).toBe('Initial');

			// Snapshot updates UI immediately.
			await act(async () => {
				push({ type: 'snapshot', data: { items: [{ id: 1, title: 'Snapshot' }] } });
			});
			expect(container.textContent).toBe('Snapshot');

			// Patch mutates immutably and updates UI.
			await act(async () => {
				push({ type: 'patch', ops: [{ op: 'add', path: '/items/-', value: { id: 2, title: 'Patched' } }] });
			});
			expect(container.textContent).toBe('SnapshotPatched');

			// Invalidate triggers reload via gateway.call.
			await act(async () => {
				push({ type: 'invalidate' });
			});
			expect(call).toHaveBeenCalledTimes(2);
			expect(container.textContent).toBe('InitialReloaded');

			// Revoked disposes idempotently, reports notice, and drops subsequent updates.
			await act(async () => {
				push({ type: 'revoked', code: 'graft_safe_mode', reason: 'safe_mode', message: 'Safe mode enabled.' });
			});
			expect(unsub).toHaveBeenCalledTimes(1);
			expect(onNotice).toHaveBeenCalledWith({ status: 'error', message: 'Safe mode enabled.' });

			await act(async () => {
				push({ type: 'snapshot', data: { items: [{ id: 9, title: 'Should Be Ignored' }] } });
			});
			expect(container.textContent).toBe('InitialReloaded');
		});

		it('keeps previous state and fires error notice exactly once on patch failure even under StrictMode', async () => {
			const modeBuild = makeBuild({
				data: {
					queue: { call: 'items.list', input: { status: ['open'] }, live: { mode: 'patch' } },
				},
			});
			const call = vi.fn(async () => ({ items: [{ id: 1, title: 'Stable' }] }));
			const pushers: Array<(u: SubscriptionUpdate) => void> = [];
			const unsubs: Array<ReturnType<typeof vi.fn>> = [];
			const subscribe = vi.fn((_cap: string, _input: unknown, onUpdate: (u: SubscriptionUpdate) => void) => {
				pushers.push(onUpdate);
				const fn = vi.fn();
				unsubs.push(fn);
				return fn;
			});
			const onNotice = vi.fn();

			const { root } = mountRoot();
			await act(async () => {
				root.render(
					<StrictMode>
						<GraftRoot build={modeBuild} ui={Ui} gateway={{ call, subscribe }} can={() => false} onNotice={onNotice} />
					</StrictMode>,
				);
			});

			// StrictMode cleaned up the first mount's subscription and kept the second active.
			expect(subscribe).toHaveBeenCalledTimes(2);
			expect(subscribe).toHaveBeenLastCalledWith('items.list', { status: ['open'] }, expect.any(Function), { mode: 'patch' });
			expect(unsubs[0]).toHaveBeenCalledTimes(1);
			expect(unsubs[1]).not.toHaveBeenCalled();
			expect(container.textContent).toBe('Stable');

			// Pushing an invalid patch keeps previous valid state and fires onNotice exactly once.
			await act(async () => {
				pushers[1]!({ type: 'patch', ops: [{ op: 'replace', path: '/items/99/title', value: 'Boom' }] });
			});
			expect(container.textContent).toBe('Stable');
			expect(onNotice).toHaveBeenCalledTimes(1);
			expect(onNotice.mock.calls[0]![0]).toMatchObject({ status: 'error' });

			// Stale first-mount pusher is completely ignored.
			await act(async () => {
				pushers[0]!({ type: 'snapshot', data: { items: [{ id: 2, title: 'Stale' }] } });
			});
			expect(container.textContent).toBe('Stable');

			act(() => root.unmount());
			expect(unsubs[1]).toHaveBeenCalledTimes(1);
		});

		it('unsubscribes, reloads, and re-subscribes when a live source input changes, without churning on unrelated slot changes', async () => {
			const call = vi.fn(async (_cap: string, input: unknown) => {
				const owner = (input as { owner: number }).owner;
				return { items: [{ id: owner, title: `Owner ${owner}` }] };
			});
			const unsubs: Array<ReturnType<typeof vi.fn>> = [];
			const pushers: Array<(u: SubscriptionUpdate) => void> = [];
			const subscribe = vi.fn((_cap: string, _input: unknown, onUpdate: (u: SubscriptionUpdate) => void) => {
				pushers.push(onUpdate);
				const fn = vi.fn();
				unsubs.push(fn);
				return fn;
			});
			const gateway: Gateway = { call, subscribe };
			const can = () => false;

			const { root } = mountRoot();
			await act(async () => {
				root.render(<GraftRoot build={liveBuild} ui={Ui} gateway={gateway} slot={{ user: 5, other: 'a' }} can={can} />);
			});
			expect(call).toHaveBeenCalledTimes(1);
			expect(subscribe).toHaveBeenCalledTimes(1);
			expect(container.textContent).toBe('Owner 5');

			// Unrelated slot prop change keeps same evaluated input -> no unsubscribe or reload.
			await act(async () => {
				root.render(<GraftRoot build={liveBuild} ui={Ui} gateway={gateway} slot={{ user: 5, other: 'b' }} can={can} />);
			});
			expect(call).toHaveBeenCalledTimes(1);
			expect(subscribe).toHaveBeenCalledTimes(1);
			expect(unsubs[0]).not.toHaveBeenCalled();

			// Relevant slot prop change -> unsubscribes old, reloads new input, subscribes new input.
			await act(async () => {
				root.render(<GraftRoot build={liveBuild} ui={Ui} gateway={gateway} slot={{ user: 9, other: 'b' }} can={can} />);
			});
			expect(unsubs[0]).toHaveBeenCalledTimes(1);
			expect(call).toHaveBeenCalledTimes(2);
			expect(call).toHaveBeenLastCalledWith('items.list', { status: ['open'], owner: 9 });
			expect(subscribe).toHaveBeenCalledTimes(2);
			expect(subscribe).toHaveBeenLastCalledWith('items.list', { status: ['open'], owner: 9 }, expect.any(Function), undefined);
			expect(container.textContent).toBe('Owner 9');

			// Events from old subscription are ignored; events from new subscription apply.
			await act(async () => {
				pushers[0]!({ type: 'snapshot', data: { items: [{ id: 5, title: 'Old Owner' }] } });
				pushers[1]!({ type: 'snapshot', data: { items: [{ id: 9, title: 'Owner 9 Live' }] } });
			});
			expect(container.textContent).toBe('Owner 9 Live');
		});

		it('handles async-open-resolve-after-unmount race, sync push inside subscribe, and throwing/rejecting subscribe', async () => {
			// 1. Async subscribe resolving after unmount immediately invokes cleanup and drops events.
			const pendingSub = deferred<Unsubscribe>();
			let capturedPush!: (u: SubscriptionUpdate) => void;
			const lateUnsub = vi.fn();
			const onNotice = vi.fn();
			const { root } = mountRoot();
			await act(async () => {
				root.render(
					<GraftRoot
						build={liveBuild}
						ui={Ui}
						gateway={{
							call: async () => ({ items: [{ id: 1, title: 'Init' }] }),
							subscribe: (_cap, _input, onUpdate) => {
								capturedPush = onUpdate;
								return pendingSub.promise;
							},
						}}
						slot={{ user: 5 }}
						can={() => false}
						onNotice={onNotice}
					/>,
				);
			});
			act(() => root.unmount());
			await act(async () => {
				pendingSub.resolve(lateUnsub);
				await pendingSub.promise;
			});
			expect(lateUnsub).toHaveBeenCalledTimes(1);
			capturedPush({ type: 'snapshot', data: { items: [{ id: 2, title: 'Late' }] } });
			expect(onNotice).not.toHaveBeenCalled();

			// 2. Synchronous snapshot inside subscribe beats slower initial load; throwing/rejecting subscribe reports notice.
			const slowInitial = deferred<{ items: Array<{ id: number; title: string }> }>();
			const syncUnsub = vi.fn(() => {
				throw new Error('cleanup boom');
			});
			const { root: root2 } = mountRoot();
			await act(async () => {
				root2.render(
					<GraftRoot
						build={liveBuild}
						ui={Ui}
						gateway={{
							call: () => slowInitial.promise,
							subscribe: (_cap, _input, onUpdate) => {
								onUpdate({ type: 'snapshot', data: { items: [{ id: 7, title: 'Sync Live' }] } });
								return syncUnsub;
							},
						}}
						slot={{ user: 5 }}
						can={() => false}
					/>,
				);
			});
			expect(container.textContent).toBe('Sync Live');
			await act(async () => {
				slowInitial.resolve({ items: [{ id: 1, title: 'Stale Init' }] });
				await slowInitial.promise;
			});
			expect(container.textContent).toBe('Sync Live');
			expect(() => act(() => root2.unmount())).not.toThrow();
			expect(syncUnsub).toHaveBeenCalledTimes(1);

			// 3. Throwing and rejecting subscribe report error notice cleanly.
			const throwNotice = vi.fn();
			const { root: root3 } = mountRoot();
			await act(async () => {
				root3.render(
					<GraftRoot
						build={liveBuild}
						ui={Ui}
						gateway={{
							call: async () => ({ items: [] }),
							subscribe: () => {
								throw new Error('Sync subscribe failed');
							},
						}}
						slot={{ user: 5 }}
						can={() => false}
						onNotice={throwNotice}
					/>,
				);
			});
			expect(throwNotice).toHaveBeenCalledWith({ status: 'error', message: 'Sync subscribe failed' });

			const rejectNotice = vi.fn();
			const { root: root4 } = mountRoot();
			await act(async () => {
				root4.render(
					<GraftRoot
						build={liveBuild}
						ui={Ui}
						gateway={{
							call: async () => ({ items: [] }),
							subscribe: () => Promise.reject(new Error('Async subscribe refused')),
						}}
						slot={{ user: 5 }}
						can={() => false}
						onNotice={rejectNotice}
					/>,
				);
			});
			expect(rejectNotice).toHaveBeenCalledWith({ status: 'error', message: 'Async subscribe refused' });
		});

		it('never subscribes or reload-loops on non-live builds even when gateway.subscribe is present', async () => {
			const call = vi.fn(async () => ({ items: [{ id: 1, title: 'Static' }] }));
			const subscribe = vi.fn(() => () => {});
			const gateway: Gateway = { call, subscribe };
			const { root } = mountRoot();

			await act(async () => {
				root.render(<GraftRoot build={build} ui={Ui} gateway={gateway} slot={{ user: 1 }} can={() => false} />);
			});
			await act(async () => {
				root.render(<GraftRoot build={build} ui={Ui} gateway={gateway} slot={{ user: 2 }} can={() => true} />);
			});
			expect(call).toHaveBeenCalledTimes(1);
			expect(subscribe).not.toHaveBeenCalled();
		});

		it('clears stale subject data on live input change so in-flight non-root patches fail closed while snapshots still supersede and unrelated live sources stay intact', async () => {
			const twoLiveBuild = makeBuild({
				data: {
					queue: { call: 'items.list', input: { itemId: { $slot: 'itemId' } }, live: true },
					other: { call: 'items.other', input: { fixed: true }, live: true },
				},
			});
			function DualUi({ data }: UiRootProps) {
				const queueRows = (data.queue as { items: Array<{ id: number; title: string }> } | undefined)?.items ?? [];
				const otherRows = (data.other as { items: Array<{ id: number; title: string }> } | undefined)?.items ?? [];
				return (
					<div>
						<span data-testid="queue">{queueRows.map((r) => r.title).join(',')}</span>
						<span data-testid="other">{otherRows.map((r) => r.title).join(',')}</span>
					</div>
				);
			}

			const load2 = deferred<{ items: Array<{ id: number; title: string }> }>();
			const load3 = deferred<{ items: Array<{ id: number; title: string }> }>();
			const pushQueueById = new Map<number, (u: SubscriptionUpdate) => void>();
			const unsubOther = vi.fn();
			const call = vi.fn((capability: string, input: unknown) => {
				if (capability === 'items.other') {
					return Promise.resolve({ items: [{ id: 100, title: 'Other-Stable' }] });
				}
				const id = (input as { itemId: number }).itemId;
				if (id === 1) {
					return Promise.resolve({ items: [{ id: 1, title: 'Subject-1-Secret' }] });
				}
				return id === 2 ? load2.promise : load3.promise;
			});
			const subscribe = vi.fn((capability: string, input: unknown, onUpdate: (u: SubscriptionUpdate) => void) => {
				if (capability === 'items.other') {
					return unsubOther;
				}
				pushQueueById.set((input as { itemId: number }).itemId, onUpdate);
				return () => {};
			});
			const gateway: Gateway = { call, subscribe };
			const onNotice = vi.fn();
			const can = () => false;

			const { root } = mountRoot();
			await act(async () => {
				root.render(<GraftRoot build={twoLiveBuild} ui={DualUi} gateway={gateway} slot={{ itemId: 1 }} can={can} onNotice={onNotice} />);
			});
			expect(container.querySelector('[data-testid="queue"]')?.textContent).toBe('Subject-1-Secret');
			expect(container.querySelector('[data-testid="other"]')?.textContent).toBe('Other-Stable');

			// Switch to Subject 2 on the SAME build & gateway while load2 is in-flight.
			await act(async () => {
				root.render(<GraftRoot build={twoLiveBuild} ui={DualUi} gateway={gateway} slot={{ itemId: 2 }} can={can} onNotice={onNotice} />);
			});
			// Subject 1 data was cleared immediately, while unrelated `other` stayed intact and un-churned.
			expect(container.querySelector('[data-testid="queue"]')?.textContent).toBe('');
			expect(container.querySelector('[data-testid="other"]')?.textContent).toBe('Other-Stable');
			expect(unsubOther).not.toHaveBeenCalled();

			// Non-root patch arrives for Subject 2 BEFORE load2 resolves -> must fail closed, never patch Subject 1.
			await act(async () => {
				pushQueueById.get(2)!({
					type: 'patch',
					ops: [{ op: 'add', path: '/items/-', value: { id: 22, title: 'Subject-2-Live' } }],
				});
			});
			expect(container.querySelector('[data-testid="queue"]')?.textContent).toBe('');
			expect(container.textContent).not.toContain('Subject-1-Secret');
			expect(onNotice).toHaveBeenCalledTimes(1);
			expect(onNotice.mock.calls[0]![0]).toMatchObject({ status: 'error' });

			// Authoritative load2 resolves cleanly and is NOT discarded.
			await act(async () => {
				load2.resolve({ items: [{ id: 2, title: 'Subject-2-Loaded' }] });
				await load2.promise;
			});
			expect(container.querySelector('[data-testid="queue"]')?.textContent).toBe('Subject-2-Loaded');
			expect(container.querySelector('[data-testid="other"]')?.textContent).toBe('Other-Stable');

			// Switch to Subject 3: a full snapshot arriving while load3 is in-flight supersedes slower load3.
			await act(async () => {
				root.render(<GraftRoot build={twoLiveBuild} ui={DualUi} gateway={gateway} slot={{ itemId: 3 }} can={can} onNotice={onNotice} />);
			});
			expect(container.querySelector('[data-testid="queue"]')?.textContent).toBe('');
			await act(async () => {
				pushQueueById.get(3)!({ type: 'snapshot', data: { items: [{ id: 33, title: 'Subject-3-Snapshot' }] } });
			});
			expect(container.querySelector('[data-testid="queue"]')?.textContent).toBe('Subject-3-Snapshot');
			await act(async () => {
				load3.resolve({ items: [{ id: 3, title: 'Subject-3-Stale-Load' }] });
				await load3.promise;
			});
			expect(container.querySelector('[data-testid="queue"]')?.textContent).toBe('Subject-3-Snapshot');
			expect(container.querySelector('[data-testid="other"]')?.textContent).toBe('Other-Stable');
			expect(unsubOther).not.toHaveBeenCalled();
		});

		it('applies back-to-back synchronous patch events inside a single act block cumulatively', async () => {
			let push!: (u: SubscriptionUpdate) => void;
			const call = vi.fn(async () => ({ items: [{ id: 1, title: 'One' }] }));
			const subscribe = vi.fn((_cap: string, _input: unknown, onUpdate: (u: SubscriptionUpdate) => void) => {
				push = onUpdate;
				return () => {};
			});
			const { onNotice } = await render({ call, subscribe }, () => false, { build: liveBuild });
			expect(container.textContent).toBe('One');

			await act(async () => {
				push({ type: 'patch', ops: [{ op: 'add', path: '/items/-', value: { id: 2, title: 'Two' } }] });
				push({ type: 'patch', ops: [{ op: 'add', path: '/items/-', value: { id: 3, title: 'Three' } }] });
				push({ type: 'patch', ops: [{ op: 'replace', path: '/items/0/title', value: 'First' }] });
			});
			expect(container.textContent).toBe('FirstTwoThree');
			expect(onNotice).not.toHaveBeenCalled();
		});

		it('preserves the gateway receiver when invoking gateway.subscribe', async () => {
			class ClassGateway implements Gateway {
				readonly listeners = new Set<(u: SubscriptionUpdate) => void>();
				async call(): Promise<unknown> {
					return { items: [{ id: 1, title: 'Bound' }] };
				}
				subscribe(_cap: string, _input: unknown, onUpdate: (u: SubscriptionUpdate) => void) {
					this.listeners.add(onUpdate);
					return () => {
						this.listeners.delete(onUpdate);
					};
				}
			}
			const gw = new ClassGateway();
			const { onNotice } = await render(gw, () => false, { build: liveBuild });
			expect(onNotice).not.toHaveBeenCalled();
			expect(gw.listeners.size).toBe(1);

			await act(async () => {
				for (const listener of gw.listeners) {
					listener({ type: 'snapshot', data: { items: [{ id: 2, title: 'Updated' }] } });
				}
			});
			expect(container.textContent).toBe('Updated');
		});

		it('keeps authoritative patch baseline separate from local remove-row mutations', async () => {
			let push!: (u: SubscriptionUpdate) => void;
			let capturedInvoke!: UiRootProps['invoke'];
			function CaptureUi({ data, invoke }: UiRootProps) {
				capturedInvoke = invoke;
				const items = ((data.queue as { items?: Array<{ id: number; title: string }> } | undefined)?.items ?? []);
				return <ul>{items.map((item) => <li key={item.id}>{item.title}</li>)}</ul>;
			}
			const call = vi.fn(async (capability: string) =>
				capability === 'items.list'
					? { items: [{ id: 1, title: 'ItemA' }, { id: 2, title: 'ItemB' }] }
					: { ok: true },
			);
			const subscribe = vi.fn((_cap: string, _input: unknown, onUpdate: (u: SubscriptionUpdate) => void) => {
				push = onUpdate;
				return () => {};
			});
			const { onNotice } = await render({ call, subscribe }, () => true, { build: liveBuild, ui: CaptureUi });
			expect(container.textContent).toBe('ItemAItemB');

			// Local remove-row removes ItemA from presentation data immediately.
			await act(async () => {
				await capturedInvoke({
					$action: true,
					capability: 'items.close',
					input: { id: 1 },
					then: ['remove-row:queue'],
					row: { id: 1, title: 'ItemA' },
				});
			});
			expect(container.textContent).toBe('ItemB');

			// Authoritative server stream delivers remove /items/0 for ItemA: ItemB must remain visible.
			await act(async () => {
				push({ type: 'patch', ops: [{ op: 'remove', path: '/items/0' }] });
			});
			expect(container.textContent).toBe('ItemB');
			expect(onNotice).not.toHaveBeenCalled();
		});
	});
});

describe('removeRow', () => {
	it('removes by identity or id without touching rows that stay', () => {
		const keep = { id: 2, tags: [{ id: 1 }] };
		expect(removeRow({ items: [{ id: 1 }, keep], total: 2 }, { id: 1 })).toEqual({ items: [keep], total: 2 });
	});
});
