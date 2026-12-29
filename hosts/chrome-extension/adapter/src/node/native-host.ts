import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '@swissspidy/graft-core';

/**
 * Minimal reference Chrome/Firefox Native Messaging host for `client-native`
 * environments (ADR 0027). Uses standard 4-byte little-endian length-prefixed
 * JSON framing on stdin/stdout, an ephemeral Ed25519 identity, and reports an
 * honest `level: 'not-earned'` `sandbox-probe/1` boundary report (Tier X).
 */

const MAX_NATIVE_MESSAGE_BYTES = 1_048_576;

function writeMessage(payload: unknown): void {
	const json = Buffer.from(JSON.stringify(payload), 'utf8');
	const header = Buffer.alloc(4);
	header.writeUInt32LE(json.byteLength, 0);
	process.stdout.write(Buffer.concat([header, json]));
}

function hashSurfaceSync(surface: Record<string, unknown>): string {
	const contract: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(surface)) {
		if (key === 'hash' || key === 'hostVersion' || key === 'fingerprint' || key === 'previous' || key === 'migrations') {
			continue;
		}
		contract[key] = value;
	}
	return `sha256:${createHash('sha256').update(canonicalJson(contract), 'utf8').digest('hex')}`;
}

export function createNativeHostHandler(label = 'LocalNativeHost') {
	const { publicKey, privateKey } = generateKeyPairSync('ed25519');
	const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
	const publicKeyBase64 = spki.toString('base64');
	const fingerprint = `sha256:${createHash('sha256').update(spki).digest('hex')}`;

	const rawSurface: Record<string, unknown> = {
		graft: 1,
		host: 'client-native-reference',
		hostVersion: '1.0.0',
		slots: {
			'page-bridge': { kind: 'owned', title: 'Native environment bridge' },
		},
		capabilities: {
			'native.ping': {
				kind: 'read',
				description: 'Checks reachability of the local native messaging host.',
				input: { type: 'object', additionalProperties: false },
				output: {
					type: 'object',
					properties: { ok: { type: 'boolean' }, pong: { type: 'boolean' }, placement: { type: 'string' }, fingerprint: { type: 'string' } },
					required: ['ok'],
					additionalProperties: false,
				},
				scopes: ['native:read'],
			},
		},
		scopes: {
			'native:read': { title: 'Ping local native host' },
		},
		model: {
			label,
			sandboxed: false,
		},
		environment: {
			kind: 'client-native',
			publicKey: publicKeyBase64,
			isolation: {
				network: 'restricted',
				filesystem: 'unrestricted',
			},
			ceilings: {
				timeoutMs: 5_000,
				maxOutputBytes: 65_536,
				maxConcurrency: 2,
			},
		},
	};
	rawSurface.hash = hashSurfaceSync(rawSurface);

	return (message: Record<string, unknown>): Record<string, unknown> => {
		const op = message.op ?? message.type;
		const id = message.id;
		const wrap = (body: Record<string, unknown>) => (id !== undefined ? { id, ...body } : body);

		if (op === 'surface') {
			return wrap({ ok: true, value: rawSurface });
		}
		if (op === 'challenge') {
			const payloadText = typeof message.payload === 'string' ? message.payload : typeof message.nonce === 'string' ? message.nonce : '';
			const signature = sign(null, Buffer.from(payloadText, 'utf8'), privateKey).toString('base64');
			return wrap({
				ok: true,
				value: { label, publicKey: publicKeyBase64, fingerprint, signature },
			});
		}
		if (op === 'probe') {
			return wrap({
				ok: true,
				value: {
					schema: 'sandbox-probe/1',
					level: 'not-earned',
					filesystem: 'writable-root',
					processes: 'host-visible',
					network: 'unrestricted',
					syscalls: 'unfiltered',
					measuredAt: new Date().toISOString(),
					checks: [
						{ name: 'fs-root-write', passed: false, detail: 'Native host runs with the user OS account.' },
						{ name: 'seccomp-mode', passed: false, detail: 'No OS sandbox is enforced by the reference native host.' },
					],
				},
			});
		}
		if (op === 'call') {
			const method = typeof message.method === 'string' ? message.method : '';
			if (method === 'ping' || method === 'native.ping') {
				return wrap({ ok: true, value: { ok: true, pong: true, placement: 'client-native', fingerprint } });
			}
			return wrap({ ok: false, code: 'graft_unknown_method', error: `Unknown native method "${method}".` });
		}
		return wrap({ ok: false, code: 'graft_invalid_input', error: 'Unknown native host operation.' });
	};
}

function runStdio(): void {
	const handle = createNativeHostHandler();
	let buffer = Buffer.alloc(0);

	process.stdin.on('data', (chunk: Buffer) => {
		buffer = Buffer.concat([buffer, chunk]);
		while (buffer.byteLength >= 4) {
			const length = buffer.readUInt32LE(0);
			if (length === 0 || length > MAX_NATIVE_MESSAGE_BYTES) {
				writeMessage({ ok: false, code: 'graft_output_too_large', error: 'Native message length out of bounds.' });
				process.exit(1);
			}
			if (buffer.byteLength < 4 + length) {
				break;
			}
			const frame = buffer.subarray(4, 4 + length);
			buffer = buffer.subarray(4 + length);
			try {
				const parsed = JSON.parse(frame.toString('utf8')) as Record<string, unknown>;
				writeMessage(handle(parsed));
			} catch (error) {
				writeMessage({ ok: false, code: 'graft_invalid_input', error: error instanceof Error ? error.message : String(error) });
			}
		}
	});
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	runStdio();
}
