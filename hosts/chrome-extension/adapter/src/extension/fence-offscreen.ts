/**
 * Chrome MV3 offscreen document hosting the zero-network `fence-worker.js`
 * Dedicated Worker (since Chrome MV3 service workers do not expose `Worker`).
 *
 * Uses a single-URL Trusted Types policy (`graft-fence`) that accepts only the
 * exact `fence-worker.js` runtime URL, with no `createHTML` or `createScript`.
 */

const WORKER_URL = browser.runtime.getURL('fence-worker.js');
const MAX_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 1_048_576;
const encoder = new TextEncoder();

interface TrustedTypesPolicyFactory {
	createPolicy(name: string, rules: { createScriptURL: (input: string) => string }): { createScriptURL(input: string): string | URL };
}

const ttFactory = (globalThis as unknown as { trustedTypes?: TrustedTypesPolicyFactory }).trustedTypes;
const fencePolicy = ttFactory?.createPolicy('graft-fence', {
	createScriptURL: (url: string) => {
		if (url !== WORKER_URL) {
			throw new TypeError('Refused untrusted worker script URL.');
		}
		return url;
	},
});

function createFenceWorker(): Worker {
	const scriptUrl = fencePolicy ? fencePolicy.createScriptURL(WORKER_URL) : WORKER_URL;
	return new Worker(scriptUrl as string);
}

interface FenceOffscreenRequest {
	target: 'fence-offscreen';
	id: string | number;
	op: 'probe' | 'call';
	method?: string;
	input?: unknown;
	timeoutMs?: number;
	maxOutputBytes?: number;
}

interface FenceOffscreenReply {
	ok: boolean;
	value?: unknown;
	code?: string;
	errorName?: string;
	error?: string;
}

function clampInt(value: unknown, fallback: number, max: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
		return fallback;
	}
	return Math.min(Math.floor(value), max);
}

function runInWorker(req: FenceOffscreenRequest): Promise<FenceOffscreenReply> {
	const timeoutMs = clampInt(req.timeoutMs, 5_000, MAX_TIMEOUT_MS);
	const maxOutputBytes = clampInt(req.maxOutputBytes, 65_536, MAX_OUTPUT_BYTES);

	return new Promise<FenceOffscreenReply>((resolve) => {
		let worker: Worker;
		try {
			worker = createFenceWorker();
		} catch (error) {
			resolve({
				ok: false,
				code: 'graft_bridge_error',
				errorName: 'OperationError',
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}

		let settled = false;
		const finish = (reply: FenceOffscreenReply) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			try {
				worker.terminate();
			} catch {
				// Ignore terminate errors.
			}
			resolve(reply);
		};

		const timer = setTimeout(() => {
			finish({
				ok: false,
				code: 'graft_timeout',
				errorName: 'TimeoutError',
				error: `Fence execution timed out after ${timeoutMs}ms (graft_timeout).`,
			});
		}, timeoutMs);

		worker.onmessage = (event: MessageEvent) => {
			const data = event.data as { id?: unknown; ok?: unknown; value?: unknown; code?: unknown; errorName?: unknown; error?: unknown } | null;
			if (!data || typeof data !== 'object' || data.id !== req.id) {
				return;
			}
			if (data.ok === true) {
				let byteLength = 0;
				try {
					const serialized = JSON.stringify(data.value ?? null);
					byteLength = encoder.encode(serialized).byteLength;
				} catch {
					finish({
						ok: false,
						code: 'graft_bridge_error',
						errorName: 'DataError',
						error: 'Fence output could not be serialized.',
					});
					return;
				}
				if (byteLength > maxOutputBytes) {
					finish({
						ok: false,
						code: 'graft_output_too_large',
						errorName: 'QuotaExceededError',
						error: `Fence output (${byteLength} bytes) exceeded the ${maxOutputBytes}-byte ceiling (graft_output_too_large).`,
					});
					return;
				}
				finish({ ok: true, value: data.value });
				return;
			}
			finish({
				ok: false,
				code: typeof data.code === 'string' ? data.code : 'graft_bridge_error',
				errorName: typeof data.errorName === 'string' ? data.errorName : 'OperationError',
				error: typeof data.error === 'string' ? data.error : 'Fence worker returned an error.',
			});
		};

		worker.onerror = (event: ErrorEvent) => {
			finish({
				ok: false,
				code: 'graft_bridge_error',
				errorName: 'OperationError',
				error: event.message || 'Fence worker encountered an error.',
			});
		};

		worker.onmessageerror = () => {
			finish({
				ok: false,
				code: 'graft_bridge_error',
				errorName: 'DataError',
				error: 'Fence worker message could not be deserialized.',
			});
		};

		try {
			worker.postMessage({
				id: req.id,
				op: req.op,
				...(req.method !== undefined ? { method: req.method } : {}),
				...(req.input !== undefined ? { input: req.input } : {}),
			});
		} catch (error) {
			finish({
				ok: false,
				code: 'graft_invalid_input',
				errorName: 'DataError',
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});
}

browser.runtime.onMessage.addListener((message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (reply: FenceOffscreenReply) => void) => {
	if (sender.id !== browser.runtime.id || sender.tab !== undefined) {
		return;
	}
	const msg = message as Partial<FenceOffscreenRequest> | null;
	if (!msg || typeof msg !== 'object' || msg.target !== 'fence-offscreen') {
		return;
	}
	void runInWorker(msg as FenceOffscreenRequest).then(sendResponse);
	return true;
});
