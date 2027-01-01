import { describe, expect, it } from 'vitest';
import {
	createBundle,
	forkBundle,
	hasUpstreamChanged,
	validateBundleProvenance,
	type BundleProvenance,
	type SpecManifest,
} from '../src/index.ts';
import { hasUpstreamChanged as runtimeHasUpstreamChanged, validateBundleProvenance as runtimeValidateBundleProvenance } from '../src/runtime.ts';

const VALID_HASH = `sha256:${'a'.repeat(64)}`;
const OTHER_HASH = `sha256:${'b'.repeat(64)}`;

const sampleManifest: SpecManifest = {
	graft: 1,
	id: 'task-queue',
	host: 'web',
	mount: { slot: 'board.sidebar' },
	audience: ['member'],
	permissions: ['tasks:read'],
};

const sampleSource = '---\ngraft: 1\nid: task-queue\nhost: web\n---\n\n# Task Queue\n';

describe('bundle provenance', () => {
	it('omits provenance completely when createBundle is called without provenance options (byte-identical backwards compatibility)', async () => {
		const withoutOpts = await createBundle(sampleSource, { title: 'Task Queue', manifest: sampleManifest }, []);
		const withEmptyOpts = await createBundle(sampleSource, { title: 'Task Queue', manifest: sampleManifest }, [], {});
		const withEmptyProvenance = await createBundle(sampleSource, { title: 'Task Queue', manifest: sampleManifest }, [], { provenance: {} });

		expect(Object.hasOwn(withoutOpts, 'provenance')).toBe(false);
		expect(Object.hasOwn(withEmptyOpts, 'provenance')).toBe(false);
		expect(Object.hasOwn(withEmptyProvenance, 'provenance')).toBe(false);
		expect(JSON.stringify(withoutOpts)).toBe(JSON.stringify(withEmptyOpts));
		expect(JSON.stringify(withoutOpts)).toBe(JSON.stringify(withEmptyProvenance));
	});

	it('preserves provenance when passed to createBundle', async () => {
		const provenance: BundleProvenance = {
			forkedFrom: {
				url: 'https://example.com/bundles/task-queue.json',
				specId: 'task-queue',
				hash: VALID_HASH,
				title: 'Task Queue',
			},
			createdAt: '2026-12-30T12:00:00.000Z',
		};
		const bundle = await createBundle(sampleSource, { title: 'My Fork', manifest: sampleManifest }, [], { provenance });
		expect(bundle.provenance).toEqual(provenance);
		expect(validateBundleProvenance(bundle.provenance)).toEqual([]);
	});

	it('forkBundle records upstream hash, specId, title, optional url, and createdAt', async () => {
		const upstream = await createBundle(sampleSource, { title: 'Upstream Queue', manifest: sampleManifest }, []);
		const forked = await forkBundle(
			{ ...upstream, url: 'https://upstream.example/bundles/task-queue.json' },
			{
				source: `${sampleSource}\nExtra criterion.\n`,
				spec: { title: 'Forked Queue', manifest: { ...sampleManifest, id: 'forked-queue' } },
				builds: [],
				createdAt: '2026-12-30T13:00:00.000Z',
			},
		);

		expect(forked.provenance).toEqual({
			forkedFrom: {
				hash: upstream.spec.hash,
				url: 'https://upstream.example/bundles/task-queue.json',
				specId: 'task-queue',
				title: 'Upstream Queue',
			},
			createdAt: '2026-12-30T13:00:00.000Z',
		});
		expect(validateBundleProvenance(forked.provenance)).toEqual([]);
	});

	it('forkBundle supports minimal upstream descriptors and omits absent optional keys', async () => {
		const forked = await forkBundle(
			{ spec: { hash: VALID_HASH } },
			{
				source: sampleSource,
				spec: { title: 'Forked', manifest: sampleManifest },
				builds: [],
				createdAt: '2026-12-30T13:00:00.000Z',
			},
		);

		expect(forked.provenance?.forkedFrom).toEqual({ hash: VALID_HASH });
		expect(Object.hasOwn(forked.provenance!.forkedFrom!, 'url')).toBe(false);
		expect(Object.hasOwn(forked.provenance!.forkedFrom!, 'specId')).toBe(false);
		expect(Object.hasOwn(forked.provenance!.forkedFrom!, 'title')).toBe(false);
	});

	it('hasUpstreamChanged detects non-forked, unchanged, and changed upstream hashes', () => {
		expect(hasUpstreamChanged({}, VALID_HASH)).toEqual({
			forked: false,
			changed: false,
			upstreamHash: VALID_HASH,
		});
		expect(hasUpstreamChanged({ provenance: { forkedFrom: { hash: VALID_HASH } } }, VALID_HASH)).toEqual({
			forked: true,
			changed: false,
			forkedHash: VALID_HASH,
			upstreamHash: VALID_HASH,
		});
		expect(hasUpstreamChanged({ provenance: { forkedFrom: { hash: VALID_HASH } } }, OTHER_HASH)).toEqual({
			forked: true,
			changed: true,
			forkedHash: VALID_HASH,
			upstreamHash: OTHER_HASH,
		});
		expect(runtimeHasUpstreamChanged).toBe(hasUpstreamChanged);
		expect(runtimeValidateBundleProvenance).toBe(validateBundleProvenance);
	});

	it('validateBundleProvenance rejects invalid shapes, hashes, URLs with credentials, unknown keys, timestamps, and prototype keys', () => {
		expect(validateBundleProvenance(undefined)).toEqual([]);
		expect(validateBundleProvenance('bad').map((d) => d.code)).toEqual(['bundle-invalid-provenance']);
		expect(validateBundleProvenance([]).map((d) => d.code)).toEqual(['bundle-invalid-provenance']);

		const badUnknown = validateBundleProvenance({ extra: true });
		expect(badUnknown.every((d) => d.code === 'bundle-invalid-provenance')).toBe(true);
		expect(badUnknown.length).toBeGreaterThan(0);

		const badHash = validateBundleProvenance({ forkedFrom: { hash: 'sha256:not-hex' } });
		expect(badHash.map((d) => d.code)).toEqual(['bundle-invalid-provenance']);

		const badProtocol = validateBundleProvenance({ forkedFrom: { hash: VALID_HASH, url: 'javascript:alert(1)' } });
		expect(badProtocol.map((d) => d.code)).toEqual(['bundle-invalid-provenance']);

		const credsUrl = validateBundleProvenance({ forkedFrom: { hash: VALID_HASH, url: 'https://user:pass@example.com/b.json' } });
		expect(credsUrl.map((d) => d.code)).toEqual(['bundle-invalid-provenance']);

		const emptyCredsUrl = validateBundleProvenance({ forkedFrom: { hash: VALID_HASH, url: 'https://@example.com/b.json' } });
		expect(emptyCredsUrl.map((d) => d.code)).toEqual(['bundle-invalid-provenance']);

		const badMeta = validateBundleProvenance({
			forkedFrom: { hash: VALID_HASH, specId: '   ', title: '', extra: 1 },
			createdAt: 'not-a-date',
		});
		expect(badMeta.length).toBe(4);
		expect(badMeta.every((d) => d.code === 'bundle-invalid-provenance' && d.severity === 'error')).toBe(true);

		const protoObj = JSON.parse(`{"__proto__": {"polluted": true}, "forkedFrom": {"hash": "${VALID_HASH}"}}`);
		expect(validateBundleProvenance(protoObj).some((d) => d.code === 'bundle-invalid-provenance')).toBe(true);

		const nestedProto = JSON.parse(`{"forkedFrom": {"__proto__": {}, "hash": "${VALID_HASH}"}}`);
		expect(validateBundleProvenance(nestedProto).some((d) => d.code === 'bundle-invalid-provenance')).toBe(true);
	});

	it('rejects calendar rollover dates, invalid time offsets, leading/trailing URL whitespace, and uppercase credential URLs', () => {
		for (const badDate of [
			'2026-02-30T00:00:00Z',
			'2026-02-31T00:00:00Z',
			'2026-02-29T00:00:00Z',
			'2026-04-31T00:00:00Z',
			'2026-12-30T24:00:00Z',
			'2026-12-30T12:00:00+25:00',
			'2026-12-30T12:00:00+02:60',
		]) {
			expect(validateBundleProvenance({ createdAt: badDate }).map((d) => d.code)).toEqual(['bundle-invalid-provenance']);
		}
		// Valid leap-year date and explicit timezone offset still pass.
		expect(validateBundleProvenance({ createdAt: '2024-02-29T23:59:59.500+02:30' })).toEqual([]);

		for (const badUrl of [
			'HTTPS://:@host/b.json',
			'HTTP://user:pass@host/b.json',
			'  https://:@host/b.json',
			' https://example.com/b.json',
			'https://example.com/b.json ',
			'https:\t//:@host/b.json',
			'https:/\n/:@host/b.json',
			'https:\\\\:@host/b.json',
			'https:/:@host/b.json',
			'\u0001https://:@host/b.json',
			'https://host/b.json\u0001',
			'https://host/a\nb.json',
			'https://host/a\rb.json',
			'https://host/a\u007fb.json',
		]) {
			expect(validateBundleProvenance({ forkedFrom: { hash: VALID_HASH, url: badUrl } }).map((d) => d.code)).toEqual([
				'bundle-invalid-provenance',
			]);
		}
	});
});
