// @vitest-environment jsdom
import { StrictMode, Suspense, act, startTransition, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Action, Build } from '@swissspidy/graft-core';
import { GraftRoot, removeRow, type Gateway, type GraftRootProps, type UiRootProps } from '../src/index.ts';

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
});

describe('removeRow', () => {
	it('removes by identity or id without touching rows that stay', () => {
		const keep = { id: 2, tags: [{ id: 1 }] };
		expect(removeRow({ items: [{ id: 1 }, keep], total: 2 }, { id: 1 })).toEqual({ items: [keep], total: 2 });
	});
});
