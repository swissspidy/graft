import { canonicalJson } from '../surface/hash.ts';

const CHALLENGE_DOMAIN = 'graft-env-challenge/1';
const ED25519_SPKI_LENGTH = 44;
const ED25519_SIGNATURE_LENGTH = 64;
const ED25519_SPKI_PREFIX = new Uint8Array([
	0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

const STANDARD_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const URL_BASE64_RE = /^[A-Za-z0-9\-_]+={0,2}$/;
const ENCODE_CHUNK_SIZE = 8192;

const encoder = new TextEncoder();

export interface ChallengePayloadInput {
	nonce: string;
	origin: string;
	surfaceHash: string;
}

function getSubtle(): SubtleCrypto {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) {
		throw new Error('Web Crypto API (crypto.subtle) is unavailable in this runtime.');
	}
	return subtle;
}

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy;
}

function encodeBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let offset = 0; offset < bytes.byteLength; offset += ENCODE_CHUNK_SIZE) {
		const chunk = bytes.subarray(offset, offset + ENCODE_CHUNK_SIZE);
		binary += String.fromCharCode(...chunk);
	}
	return btoa(binary);
}

function decodeBase64(input: string): Uint8Array<ArrayBuffer> {
	if (typeof input !== 'string' || input.length === 0) {
		throw new TypeError('Expected a non-empty base64 string.');
	}
	const isStandard = STANDARD_BASE64_RE.test(input);
	const isUrl = !isStandard && URL_BASE64_RE.test(input);
	if (!isStandard && !isUrl) {
		throw new TypeError('Invalid base64 encoding.');
	}
	const hasPadding = input.includes('=');
	if (hasPadding && input.length % 4 !== 0) {
		throw new TypeError('Invalid base64 padding.');
	}
	if (input.length % 4 === 1) {
		throw new TypeError('Invalid base64 length.');
	}
	let normalized = isUrl ? input.replace(/-/g, '+').replace(/_/g, '/') : input;
	if (!hasPadding) {
		const remainder = normalized.length % 4;
		if (remainder !== 0) {
			normalized += '='.repeat(4 - remainder);
		}
	}
	let binary: string;
	try {
		binary = atob(normalized);
	} catch {
		throw new TypeError('Invalid base64 encoding.');
	}
	// Reject non-canonical trailing pad bits.
	if (btoa(binary) !== normalized) {
		throw new TypeError('Non-canonical base64 padding.');
	}
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

function isCryptoKey(value: unknown): value is CryptoKey {
	return typeof CryptoKey !== 'undefined' && value instanceof CryptoKey;
}

function assertEd25519Spki(bytes: Uint8Array): void {
	if (bytes.byteLength !== ED25519_SPKI_LENGTH) {
		throw new TypeError(`Expected a ${ED25519_SPKI_LENGTH}-byte Ed25519 SPKI DER public key.`);
	}
	for (let i = 0; i < ED25519_SPKI_PREFIX.byteLength; i += 1) {
		if (bytes[i] !== ED25519_SPKI_PREFIX[i]) {
			throw new TypeError('Invalid Ed25519 SPKI DER prefix.');
		}
	}
}

function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function payloadToBytes(payload: string | Uint8Array): Uint8Array<ArrayBuffer> {
	if (typeof payload === 'string') {
		return toArrayBufferBytes(encoder.encode(payload));
	}
	if (payload instanceof Uint8Array) {
		return toArrayBufferBytes(payload);
	}
	throw new TypeError('Challenge payload must be a string or Uint8Array.');
}

/**
 * Computes the SHA-256 fingerprint (64 lowercase hex chars, no `sha256:` prefix)
 * of a decoded 44-byte Ed25519 SPKI DER public key. Rejects invalid base64,
 * wrong byte length, non-Ed25519 SPKI prefixes, or non-public/non-Ed25519 keys.
 */
export async function fingerprintPublicKey(publicKey: string | Uint8Array | CryptoKey): Promise<string> {
	let spki: Uint8Array<ArrayBuffer>;
	if (typeof publicKey === 'string') {
		spki = decodeBase64(publicKey);
	} else if (publicKey instanceof Uint8Array) {
		spki = toArrayBufferBytes(publicKey);
	} else if (isCryptoKey(publicKey)) {
		if (publicKey.type !== 'public' || publicKey.algorithm.name !== 'Ed25519') {
			throw new TypeError('CryptoKey must be an Ed25519 public key.');
		}
		spki = new Uint8Array(await getSubtle().exportKey('spki', publicKey));
	} else {
		throw new TypeError('Public key must be a base64 SPKI string, Uint8Array, or Ed25519 CryptoKey.');
	}
	assertEd25519Spki(spki);
	const digest = await getSubtle().digest('SHA-256', spki);
	return bytesToHex(new Uint8Array(digest));
}

/**
 * Produces a deterministic, domain-separated canonical JSON challenge payload
 * for signing. Synchronous; throws `RangeError` if any field is missing or empty.
 */
export function buildChallengePayload(input: ChallengePayloadInput): string {
	if (input === null || typeof input !== 'object') {
		throw new RangeError('Challenge payload input must be an object.');
	}
	const { nonce, origin, surfaceHash } = input;
	if (typeof nonce !== 'string' || nonce.length === 0) {
		throw new RangeError('Challenge "nonce" must be a non-empty string.');
	}
	if (typeof origin !== 'string' || origin.length === 0) {
		throw new RangeError('Challenge "origin" must be a non-empty string.');
	}
	if (typeof surfaceHash !== 'string' || surfaceHash.length === 0) {
		throw new RangeError('Challenge "surfaceHash" must be a non-empty string.');
	}
	return canonicalJson({
		domain: CHALLENGE_DOMAIN,
		nonce,
		origin,
		surfaceHash,
	});
}

/**
 * Signs a challenge payload (UTF-8 string or raw bytes) with an Ed25519 private
 * `CryptoKey` and returns a standard base64-encoded 64-byte signature.
 */
export async function signChallenge(payload: string | Uint8Array, privateKey: CryptoKey): Promise<string> {
	const data = payloadToBytes(payload);
	if (!isCryptoKey(privateKey) || privateKey.type !== 'private' || privateKey.algorithm.name !== 'Ed25519') {
		throw new TypeError('Private key must be an Ed25519 private CryptoKey.');
	}
	const signature = await getSubtle().sign('Ed25519', privateKey, data);
	return encodeBase64(new Uint8Array(signature));
}

/**
 * Verifies an Ed25519 signature over a challenge payload. Accepts standard
 * base64, base64url, or raw `Uint8Array` signatures (64 bytes) and SPKI
 * base64/base64url or `CryptoKey` public keys. Always returns `false` (never
 * throws) on malformed, tampered, wrong-key, or wrong-algorithm inputs.
 */
export async function verifyChallengeSignature(
	payload: string | Uint8Array,
	signature: string | Uint8Array,
	publicKey: string | CryptoKey,
): Promise<boolean> {
	try {
		const data = payloadToBytes(payload);
		let signatureBytes: Uint8Array<ArrayBuffer>;
		if (typeof signature === 'string') {
			signatureBytes = decodeBase64(signature);
		} else if (signature instanceof Uint8Array) {
			signatureBytes = toArrayBufferBytes(signature);
		} else {
			return false;
		}
		if (signatureBytes.byteLength !== ED25519_SIGNATURE_LENGTH) {
			return false;
		}
		let key: CryptoKey;
		if (typeof publicKey === 'string') {
			const spki = decodeBase64(publicKey);
			assertEd25519Spki(spki);
			key = await getSubtle().importKey('spki', spki, { name: 'Ed25519' }, false, ['verify']);
		} else if (isCryptoKey(publicKey)) {
			if (publicKey.type !== 'public' || publicKey.algorithm.name !== 'Ed25519') {
				return false;
			}
			key = publicKey;
		} else {
			return false;
		}
		return Boolean(await getSubtle().verify('Ed25519', key, signatureBytes, data));
	} catch {
		return false;
	}
}
