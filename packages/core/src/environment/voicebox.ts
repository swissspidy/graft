import type { Diagnostic } from '../diagnostics.ts';

export const VOICEBOX_SCHEMA = 'voicebox-transport/1' as const;
export const MAX_VOICEBOX_FILES = 100;
export const MAX_VOICEBOX_TOTAL_BYTES = 4 * 1024 * 1024;

export interface VoiceboxFileEntry {
	path: string;
	bytes: number;
	/** 64-character lowercase or uppercase hex SHA-256 digest (no `sha256:` prefix). */
	sha256: string;
	content: string;
}

export interface VoiceboxBundle {
	schema: typeof VOICEBOX_SCHEMA;
	files: VoiceboxFileEntry[];
}

export interface VoiceboxValidation {
	ok: boolean;
	bundle?: VoiceboxBundle;
	totalBytes?: number;
	code?: string;
	diagnostics: Diagnostic[];
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const encoder = new TextEncoder();

function fail(code: string, path: string, message: string): VoiceboxValidation {
	return {
		ok: false,
		code,
		diagnostics: [{ severity: 'error', code, path, message }],
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy;
}

/**
 * Validates a `voicebox-transport/1` transfer bundle: schema shape, file count
 * (<= 100), path hygiene (no control chars, backslashes, absolute/drive paths,
 * `..` traversal, `.` segments, dotfiles, or duplicates), cumulative UTF-8 byte
 * size (<= 4 MiB), SHA-256 digest integrity, and declared byte length.
 */
export async function validateVoiceboxBundle(value: unknown): Promise<VoiceboxValidation> {
	if (!isPlainRecord(value)) {
		return fail('invalid-transport-bundle', '/', 'Transport bundle must be an object.');
	}
	if (value.schema !== VOICEBOX_SCHEMA) {
		return fail('invalid-transport-bundle', '/schema', `Transport bundle schema must be "${VOICEBOX_SCHEMA}".`);
	}
	if (!Array.isArray(value.files)) {
		return fail('invalid-transport-bundle', '/files', 'Transport bundle "files" must be an array.');
	}
	if (value.files.length > MAX_VOICEBOX_FILES) {
		return fail(
			'too-many-files',
			'/files',
			`Transport bundle contains ${value.files.length} files, exceeding the maximum of ${MAX_VOICEBOX_FILES}.`,
		);
	}

	const subtle = globalThis.crypto?.subtle;
	if (!subtle) {
		throw new Error('Web Crypto API (crypto.subtle) is unavailable in this runtime.');
	}

	const seenPaths = new Set<string>();
	const validatedFiles: VoiceboxFileEntry[] = [];
	let totalBytes = 0;

	for (let i = 0; i < value.files.length; i += 1) {
		const entry = value.files[i];
		const entryPath = `/files/${i}`;
		if (!isPlainRecord(entry)) {
			return fail('invalid-transport-bundle', entryPath, 'Each transport file entry must be an object.');
		}
		if (typeof entry.path !== 'string') {
			return fail('invalid-transport-bundle', `${entryPath}/path`, 'Transport file "path" must be a string.');
		}
		if (typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
			return fail(
				'invalid-transport-bundle',
				`${entryPath}/bytes`,
				'Transport file "bytes" must be a non-negative safe integer.',
			);
		}
		if (typeof entry.content !== 'string') {
			return fail('invalid-transport-bundle', `${entryPath}/content`, 'Transport file "content" must be a string.');
		}
		if (typeof entry.sha256 !== 'string') {
			return fail('invalid-transport-bundle', `${entryPath}/sha256`, 'Transport file "sha256" must be a string.');
		}

		const filePath = entry.path;
		if (
			filePath.length === 0 ||
			CONTROL_CHAR_RE.test(filePath) ||
			filePath.includes('\\') ||
			filePath.startsWith('/') ||
			filePath.endsWith('/') ||
			filePath.includes('//') ||
			WINDOWS_DRIVE_RE.test(filePath)
		) {
			return fail('invalid-transport-path', `${entryPath}/path`, `Transport file path "${filePath}" is invalid.`);
		}

		const segments = filePath.split('/');
		if (segments.some((segment) => segment === '..')) {
			return fail(
				'outside-root',
				`${entryPath}/path`,
				`Transport file path "${filePath}" escapes the bundle root.`,
			);
		}
		if (segments.some((segment) => segment === '.')) {
			return fail(
				'invalid-transport-path',
				`${entryPath}/path`,
				`Transport file path "${filePath}" must not contain "." segments.`,
			);
		}
		if (segments.some((segment) => segment.startsWith('.'))) {
			return fail(
				'dotfile-refused',
				`${entryPath}/path`,
				`Transport file path "${filePath}" references a hidden dotfile or directory.`,
			);
		}
		if (seenPaths.has(filePath)) {
			return fail(
				'duplicate-transport-path',
				`${entryPath}/path`,
				`Transport file path "${filePath}" appears more than once.`,
			);
		}
		seenPaths.add(filePath);

		// UTF-8 byte length is always >= UTF-16 code unit length; reject obviously huge strings before encoding.
		if (totalBytes + entry.content.length > MAX_VOICEBOX_TOTAL_BYTES) {
			return fail(
				'bundle-too-large',
				`${entryPath}/content`,
				`Transport bundle exceeds the maximum total size of ${MAX_VOICEBOX_TOTAL_BYTES} bytes.`,
			);
		}

		const encoded = toArrayBufferBytes(encoder.encode(entry.content));
		totalBytes += encoded.byteLength;
		if (totalBytes > MAX_VOICEBOX_TOTAL_BYTES) {
			return fail(
				'bundle-too-large',
				`${entryPath}/content`,
				`Transport bundle exceeds the maximum total size of ${MAX_VOICEBOX_TOTAL_BYTES} bytes.`,
			);
		}

		if (!SHA256_HEX_RE.test(entry.sha256)) {
			return fail(
				'sha256-mismatch',
				`${entryPath}/sha256`,
				`Transport file "${filePath}" SHA-256 digest is not a valid 64-character hex string.`,
			);
		}

		const actualSha256 = bytesToHex(new Uint8Array(await subtle.digest('SHA-256', encoded)));
		if (actualSha256 !== entry.sha256.toLowerCase()) {
			return fail(
				'sha256-mismatch',
				`${entryPath}/sha256`,
				`Transport file "${filePath}" SHA-256 digest does not match its content.`,
			);
		}

		if (entry.bytes !== encoded.byteLength) {
			return fail(
				'byte-length-mismatch',
				`${entryPath}/bytes`,
				`Transport file "${filePath}" declares ${entry.bytes} bytes, but content is ${encoded.byteLength} UTF-8 bytes.`,
			);
		}

		validatedFiles.push({
			path: filePath,
			bytes: entry.bytes,
			sha256: entry.sha256,
			content: entry.content,
		});
	}

	return {
		ok: true,
		bundle: {
			schema: VOICEBOX_SCHEMA,
			files: validatedFiles,
		},
		totalBytes,
		diagnostics: [],
	};
}
