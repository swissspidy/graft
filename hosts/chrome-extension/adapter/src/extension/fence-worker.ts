const LOCKED_GLOBALS = [
	'fetch',
	'XMLHttpRequest',
	'WebSocket',
	'EventSource',
	'importScripts',
	'caches',
	'indexedDB',
	'BroadcastChannel',
	'WebTransport',
	'RTCPeerConnection',
	'RTCDataChannel',
] as const;

const lockdownStatus: Array<{ name: string; locked: boolean }> = [];

for (const name of LOCKED_GLOBALS) {
	try {
		Object.defineProperty(globalThis, name, {
			value: undefined,
			writable: false,
			configurable: false,
			enumerable: false,
		});
		lockdownStatus.push({ name, locked: (globalThis as Record<string, unknown>)[name] === undefined });
	} catch {
		lockdownStatus.push({ name, locked: (globalThis as Record<string, unknown>)[name] === undefined });
	}
}

if (typeof navigator !== 'undefined' && navigator !== null && 'sendBeacon' in navigator) {
	try {
		Object.defineProperty(navigator, 'sendBeacon', {
			value: undefined,
			writable: false,
			configurable: false,
			enumerable: false,
		});
		lockdownStatus.push({ name: 'navigator.sendBeacon', locked: (navigator as unknown as Record<string, unknown>).sendBeacon === undefined });
	} catch {
		lockdownStatus.push({ name: 'navigator.sendBeacon', locked: (navigator as unknown as Record<string, unknown>).sendBeacon === undefined });
	}
}

interface WorkerScope {
	onmessage: ((event: MessageEvent) => void) | null;
	postMessage(message: unknown): void;
}

const scope = globalThis as unknown as WorkerScope;

function buildProbeReport() {
	const checks: Array<{ name: string; passed: boolean; detail: string }> = [];
	let allDisabled = true;

	for (const name of LOCKED_GLOBALS) {
		const isUndefined = (globalThis as Record<string, unknown>)[name] === undefined;
		if (!isUndefined) {
			allDisabled = false;
		}
		checks.push({
			name: `global-${name}-disabled`,
			passed: isUndefined,
			detail: isUndefined ? `${name} is undefined` : `${name} remained defined`,
		});
	}

	const sendBeaconUndefined =
		typeof navigator === 'undefined' || navigator === null || (navigator as unknown as Record<string, unknown>).sendBeacon === undefined;
	if (!sendBeaconUndefined) {
		allDisabled = false;
	}
	checks.push({
		name: 'navigator-sendBeacon-disabled',
		passed: sendBeaconUndefined,
		detail: sendBeaconUndefined ? 'navigator.sendBeacon is undefined' : 'navigator.sendBeacon remained defined',
	});

	checks.push({
		name: 'lockdown-applied',
		passed: lockdownStatus.every((entry) => entry.locked),
		detail: `${lockdownStatus.filter((entry) => entry.locked).length}/${lockdownStatus.length} globals locked`,
	});

	return {
		schema: 'sandbox-probe/1' as const,
		level: allDisabled ? ('L1.5' as const) : ('not-earned' as const),
		filesystem: 'none',
		processes: 'isolated',
		network: allDisabled ? 'none' : 'unrestricted',
		syscalls: 'worker-restricted',
		measuredAt: new Date().toISOString(),
		checks,
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function runCall(method: string, input: unknown): unknown {
	switch (method) {
		case 'ping':
			return { ok: true, pong: true, placement: 'fence', boundary: 'L1.5' };
		case 'echo':
			return { ok: true, echo: input === undefined ? null : input };
		case 'count': {
			if (Array.isArray(input)) {
				return { ok: true, count: input.length };
			}
			if (isPlainRecord(input) && Array.isArray(input.items)) {
				return { ok: true, count: input.items.length };
			}
			if (typeof input === 'string') {
				return { ok: true, count: input.length };
			}
			if (isPlainRecord(input) && typeof input.text === 'string') {
				return { ok: true, count: input.text.length };
			}
			return { ok: true, count: 0 };
		}
		case 'stats': {
			if (isPlainRecord(input) && typeof input.text === 'string') {
				const text = input.text;
				const words = text.trim() === '' ? 0 : text.trim().split(/\s+/).length;
				const lines = text === '' ? 0 : text.split(/\r?\n/).length;
				return { ok: true, chars: text.length, words, lines };
			}
			if (isPlainRecord(input)) {
				return { ok: true, keys: Object.keys(input).length };
			}
			return { ok: true, type: typeof input };
		}
		case 'transform': {
			if (!isPlainRecord(input) || typeof input.text !== 'string') {
				throw Object.assign(new Error('Fence transform expects { text: string, mode?: "upper" | "lower" | "trim" }.'), {
					code: 'graft_invalid_input',
					errorName: 'DataError',
				});
			}
			const mode = input.mode ?? 'trim';
			if (mode === 'upper') {
				return { ok: true, text: input.text.toUpperCase() };
			}
			if (mode === 'lower') {
				return { ok: true, text: input.text.toLowerCase() };
			}
			if (mode === 'trim') {
				return { ok: true, text: input.text.trim() };
			}
			throw Object.assign(new Error('Unsupported transform mode.'), {
				code: 'graft_invalid_input',
				errorName: 'DataError',
			});
		}
		default:
			throw Object.assign(new Error(`Unknown fence method "${method}".`), {
				code: 'graft_unknown_method',
				errorName: 'DataError',
			});
	}
}

scope.onmessage = (event: MessageEvent) => {
	const data = event.data as { id?: unknown; op?: unknown; method?: unknown; input?: unknown } | null;
	const id = typeof data?.id === 'string' || typeof data?.id === 'number' ? data.id : 0;
	if (!data || typeof data !== 'object') {
		scope.postMessage({ id, ok: false, code: 'graft_invalid_input', errorName: 'DataError', error: 'Invalid worker message.' });
		return;
	}
	try {
		if (data.op === 'probe') {
			scope.postMessage({ id, ok: true, value: buildProbeReport() });
			return;
		}
		if (data.op === 'call') {
			if (typeof data.method !== 'string' || data.method.length === 0) {
				scope.postMessage({ id, ok: false, code: 'graft_invalid_input', errorName: 'DataError', error: 'Missing fence method.' });
				return;
			}
			scope.postMessage({ id, ok: true, value: runCall(data.method, data.input) });
			return;
		}
		scope.postMessage({ id, ok: false, code: 'graft_invalid_input', errorName: 'DataError', error: 'Unknown fence operation.' });
	} catch (error) {
		const err = error as { message?: string; code?: string; errorName?: string };
		scope.postMessage({
			id,
			ok: false,
			code: typeof err?.code === 'string' ? err.code : 'graft_bridge_error',
			errorName: typeof err?.errorName === 'string' ? err.errorName : 'OperationError',
			error: typeof err?.message === 'string' ? err.message : String(error),
		});
	}
};
