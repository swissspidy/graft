import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import { exampleFixtures } from './fixtures.ts';
import { DEFAULT_PHP, paths } from './playground.ts';
import { stampPluginPhp } from './stamp.ts';

/**
 * Builds the public WordPress Playground demo and (with `--nightly`) the
 * nightly WordPress plugin release channel into a directory that can be
 * served as is (GitHub Pages in CI):
 *
 *   graft.zip                 the plugin, with its client bundle
 *   demo.json                 the example customizations, verified in Playground first
 *   seed-demo.php             the script that seeds a small newsroom and installs them
 *   blueprint.json            installs and activates the plugin, seeds, logs in
 *   wordpress/graft.zip       nightly plugin zip with Update URI stamped (with --nightly)
 *   wordpress/graft-<v>.zip   version-bound nightly archive (with --nightly)
 *   wordpress/update.json     WordPress Update URI manifest (with --nightly)
 *   wordpress/archives.json   retained previous nightly archives (with --nightly)
 *
 * Run `pnpm build` first. `--base-url` is where the directory will be
 * served from; the blueprint and update.json fetch files from there.
 */

const USAGE = `Usage: demo:build [--out <dir>] [--base-url <url>] [--verifications <dir>] [--plugin-version <ver>] [--nightly] [--retain-from <url>]

  --out <dir>            Where to write the demo (default: dist/demo)
  --base-url <url>       Where the directory is served from
                         (default: https://swissspidy.github.io/graft/)
  --verifications <dir>  Reuse matching verification records written by graft verify --out
  --plugin-version <ver> Stamp a nightly version into the built plugin archive
  --nightly              Emit wordpress/update.json and version-bound nightly archives
  --retain-from <url>    Carry forward previous nightly archives from a live Pages URL`;

const VERSION_PATTERN = /^[0-9A-Za-z.+-]+$/;
const MAX_PREVIOUS_ARCHIVES = 10;
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const FETCH_ATTEMPTS = 3;

const { values } = parseArgs({
	options: {
		out: { type: 'string', default: fileURLToPath(new URL('../../../../dist/demo', import.meta.url)) },
		'base-url': { type: 'string', default: 'https://swissspidy.github.io/graft/' },
		verifications: { type: 'string' },
		'plugin-version': { type: 'string' },
		nightly: { type: 'boolean', default: false },
		'retain-from': { type: 'string' },
		help: { type: 'boolean', short: 'h' },
	},
});
if (values.help) {
	console.log(USAGE);
	process.exit(0);
}

const pluginVersion = values['plugin-version'];
if (pluginVersion !== undefined && !VERSION_PATTERN.test(pluginVersion)) {
	throw new Error(`Invalid --plugin-version "${pluginVersion}"`);
}

// Absolute: zip runs inside the staging directory.
const out = resolve(values.out!);
const base = values['base-url']!.endsWith('/') ? values['base-url']! : `${values['base-url']!}/`;
const verificationsDir = values.verifications ? resolve(values.verifications) : process.env.GRAFT_VERIFICATIONS_DIR;
const wp = '7.1';

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

// Package the plugin for the Playground demo (without Update URI).
await buildPluginZip(join(out, 'graft.zip'), pluginVersion);

// With --nightly, also publish the WordPress Update URI release channel under wordpress/.
if (values.nightly) {
	const wpOut = join(out, 'wordpress');
	await mkdir(wpOut, { recursive: true });
	const pluginPhp = await readFile(join(paths.plugin, 'graft.php'), 'utf8');
	const version = pluginVersion ?? header(pluginPhp, 'Version');
	const updateUri = `${base}wordpress/update.json`;
	const versionedFile = `graft-${version}.zip`;

	await buildPluginZip(join(wpOut, versionedFile), version, updateUri);
	await copyFile(join(wpOut, versionedFile), join(wpOut, 'graft.zip'));

	const retained = values['retain-from']
		? await retainPreviousArchives(values['retain-from'], wpOut, version, MAX_PREVIOUS_ARCHIVES)
		: [];
	const archives = [{ version, file: versionedFile }, ...retained];
	await writeFile(join(wpOut, 'archives.json'), `${JSON.stringify({ archives }, null, '\t')}\n`);

	const updateJson = {
		id: updateUri,
		slug: 'graft',
		version,
		url: 'https://github.com/swissspidy/graft',
		package: `${base}wordpress/${versionedFile}`,
		tested: wp,
		requires: header(pluginPhp, 'Requires at least'),
		requires_php: header(pluginPhp, 'Requires PHP'),
	};
	await writeFile(join(wpOut, 'update.json'), `${JSON.stringify(updateJson, null, '\t')}\n`);
	console.log(`Nightly plugin written to ${wpOut} (${version}, ${retained.length} retained)`);
}

// The examples, verified: the plugin only serves verified builds.
const surface = JSON.parse(await readFile(join(paths.surfaces, `${wp}.json`), 'utf8'));
await writeFile(
	join(out, 'demo.json'),
	JSON.stringify(await exampleFixtures({ verifyAgainst: surface, ...(verificationsDir ? { verificationsDir } : {}) })),
);
await copyFile(join(paths.playground, 'seed-demo.php'), join(out, 'seed-demo.php'));

const blueprint = {
	$schema: 'https://playground.wordpress.net/blueprint-schema.json',
	meta: {
		title: 'Graft',
		description: 'Durable, spec-driven customizations for wp-admin, with example customizations installed.',
		author: 'swissspidy',
	},
	landingPage: '/wp-admin/',
	preferredVersions: { php: DEFAULT_PHP, wp },
	steps: [
		{ step: 'installPlugin', pluginData: { resource: 'url', url: `${base}graft.zip` }, options: { activate: true } },
		{ step: 'mkdir', path: '/wordpress/graft-demo' },
		{ step: 'writeFile', path: '/wordpress/graft-demo/demo.json', data: { resource: 'url', url: `${base}demo.json` } },
		{ step: 'writeFile', path: '/wordpress/graft-demo/seed-demo.php', data: { resource: 'url', url: `${base}seed-demo.php` } },
		{ step: 'runPHP', code: "<?php require '/wordpress/graft-demo/seed-demo.php';" },
		{ step: 'login', username: 'admin' },
	],
};
await writeFile(join(out, 'blueprint.json'), `${JSON.stringify(blueprint, null, '\t')}\n`);
await writeFile(join(out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Graft demo</title><meta http-equiv="refresh" content="0; url=https://playground.wordpress.net/?blueprint-url=${encodeURIComponent(`${base}blueprint.json`)}">\n`);

console.log(`Demo written to ${out} for ${base}`);
console.log(`Open: https://playground.wordpress.net/?blueprint-url=${encodeURIComponent(`${base}blueprint.json`)}`);

async function buildPluginZip(destZip: string, version?: string, updateUri?: string): Promise<void> {
	if (updateUri !== undefined) {
		const parsed = new URL(updateUri);
		if (parsed.protocol !== 'https:' || /['\\\r\n]|\*\//.test(updateUri)) {
			throw new Error(`Invalid Update URI "${updateUri}"`);
		}
	}
	const staging = join(out, `.staging-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	await mkdir(staging, { recursive: true });
	try {
		await promisify(execFile)('cp', ['-r', paths.plugin, join(staging, 'graft')]);
		if (version || updateUri) {
			const mainPhp = join(staging, 'graft', 'graft.php');
			const original = await readFile(mainPhp, 'utf8');
			await writeFile(mainPhp, stampPluginPhp(original, version, updateUri));
		}
		await promisify(execFile)('zip', ['-qr', destZip, 'graft'], { cwd: staging });
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

function header(text: string, name: string): string {
	const match = new RegExp(`^(?:\\s*\\*\\s*)?${name}:\\s*(.+)$`, 'm').exec(text);
	if (!match?.[1]) {
		throw new Error(`Missing "${name}:" header`);
	}
	return match[1].trim();
}

interface ArchiveEntry {
	version: string;
	file: string;
}

async function retainPreviousArchives(retainFrom: string, outDir: string, currentVersion: string, maxPrevious: number): Promise<ArchiveEntry[]> {
	const retainBase = new URL(retainFrom.endsWith('/') ? retainFrom : `${retainFrom}/`);
	const isLoopback =
		retainBase.protocol === 'http:' &&
		(retainBase.hostname === '127.0.0.1' || retainBase.hostname === 'localhost' || retainBase.hostname === '[::1]');
	if (retainBase.protocol !== 'https:' && !isLoopback) {
		throw new Error(`Refusing non-HTTPS --retain-from URL "${retainFrom}"`);
	}

	const [archivesJson, updateJson] = await Promise.all([
		fetchJson(new URL('archives.json', retainBase), retainBase.origin),
		fetchJson(new URL('update.json', retainBase), retainBase.origin),
	]);

	const rawCandidates: ArchiveEntry[] = [];
	if (
		updateJson &&
		typeof updateJson === 'object' &&
		typeof (updateJson as Record<string, unknown>).version === 'string' &&
		typeof (updateJson as Record<string, unknown>).package === 'string'
	) {
		const liveVersion = ((updateJson as Record<string, unknown>).version as string).trim();
		const livePackage = (updateJson as Record<string, unknown>).package as string;
		try {
			const pkgUrl = new URL(livePackage);
			const file = pkgUrl.pathname.split('/').pop() ?? '';
			if (file === `graft-${liveVersion}.zip`) {
				rawCandidates.push({ version: liveVersion, file });
			}
		} catch {
			// Ignore malformed live package URL.
		}
	}
	if (archivesJson && typeof archivesJson === 'object' && Array.isArray((archivesJson as Record<string, unknown>).archives)) {
		for (const entry of (archivesJson as Record<string, unknown>).archives as unknown[]) {
			if (
				entry &&
				typeof entry === 'object' &&
				typeof (entry as Record<string, unknown>).version === 'string' &&
				typeof (entry as Record<string, unknown>).file === 'string'
			) {
				rawCandidates.push({
					version: ((entry as Record<string, unknown>).version as string).trim(),
					file: (entry as Record<string, unknown>).file as string,
				});
			}
		}
	}

	const seen = new Set<string>([currentVersion]);
	const kept: ArchiveEntry[] = [];
	for (const candidate of rawCandidates) {
		if (kept.length >= maxPrevious) break;
		if (!VERSION_PATTERN.test(candidate.version) || candidate.file !== `graft-${candidate.version}.zip` || seen.has(candidate.version)) {
			continue;
		}
		seen.add(candidate.version);

		const bytes = await fetchBytesWithRetry(new URL(candidate.file, retainBase), retainBase.origin, 15_000);
		if (!bytes) {
			console.error(`warning: skipping retained archive ${candidate.file} (HTTP 404)`);
			continue;
		}
		if (bytes.length === 0 || bytes.length > MAX_ARCHIVE_BYTES) {
			console.error(`warning: skipping retained archive ${candidate.file} (unexpected size ${bytes.length})`);
			continue;
		}
		if (!verifyArchiveVersion(bytes, candidate.version)) {
			console.error(`warning: skipping retained archive ${candidate.file} (version or integrity check failed)`);
			continue;
		}
		await writeFile(join(outDir, candidate.file), bytes);
		kept.push(candidate);
	}
	return kept;
}

async function fetchBytesWithRetry(url: URL, expectedOrigin: string, timeoutMs: number): Promise<Buffer | null> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
		let retryable = true;
		try {
			const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
			if (new URL(res.url).origin !== expectedOrigin) {
				retryable = false;
				throw new Error(`Unexpected cross-origin redirect for ${url.href}`);
			}
			if (res.status === 404) return null;
			if (!res.ok) {
				retryable = res.status === 408 || res.status === 429 || res.status >= 500;
				throw new Error(`HTTP ${res.status} fetching ${url.href}`);
			}
			const contentLength = Number(res.headers.get('content-length') ?? 0);
			if (contentLength > MAX_ARCHIVE_BYTES) {
				retryable = false;
				throw new Error(`Response too large (${contentLength} bytes) for ${url.href}`);
			}
			return Buffer.from(await res.arrayBuffer());
		} catch (err) {
			lastError = err;
			if (!retryable) throw err;
		}
		if (attempt < FETCH_ATTEMPTS) {
			await new Promise((r) => setTimeout(r, attempt * 250));
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function fetchJson(url: URL, expectedOrigin: string): Promise<unknown> {
	const bytes = await fetchBytesWithRetry(url, expectedOrigin, 10_000);
	if (!bytes) return null;
	return JSON.parse(bytes.toString('utf8')) as unknown;
}

function verifyArchiveVersion(zip: Buffer, expectedVersion: string): boolean {
	try {
		const php = readZipEntry(zip, 'graft/graft.php');
		if (php === null) return false;
		return header(php, 'Version') === expectedVersion && php.includes(`const VERSION = '${expectedVersion}';`);
	} catch {
		return false;
	}
}

function readZipEntry(zip: Buffer, target: string): string | null {
	let offset = 0;
	while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
		const flags = zip.readUInt16LE(offset + 6);
		if ((flags & 0x08) !== 0) return null;
		const method = zip.readUInt16LE(offset + 8);
		const expectedCrc = zip.readUInt32LE(offset + 14);
		const compressedSize = zip.readUInt32LE(offset + 18);
		const uncompressedSize = zip.readUInt32LE(offset + 22);
		const nameLength = zip.readUInt16LE(offset + 26);
		const extraLength = zip.readUInt16LE(offset + 28);
		const nameStart = offset + 30;
		const dataStart = nameStart + nameLength + extraLength;
		const dataEnd = dataStart + compressedSize;
		if (dataEnd > zip.length) return null;
		const name = zip.subarray(nameStart, nameStart + nameLength).toString('utf8');
		if (name === target) {
			if (uncompressedSize > MAX_ARCHIVE_BYTES) return null;
			const raw = zip.subarray(dataStart, dataEnd);
			const data =
				method === 0
					? raw
					: method === 8
						? inflateRawSync(raw, { maxOutputLength: MAX_ARCHIVE_BYTES })
						: null;
			if (!data || data.length !== uncompressedSize || crc32(data) !== expectedCrc) return null;
			return data.toString('utf8');
		}
		offset = dataEnd;
	}
	return null;
}
