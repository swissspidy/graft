import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
	BRIDGE_CATALOG_ID,
	BRIDGE_PROTOCOL,
	bridgeFormat,
	extractRefs,
	hashSpec,
	validateSpec,
	type BridgeBuild,
	type Surface,
} from '@swissspidy/graft-core';
import { checkBuildFile } from '../src/build.ts';
import { bundleFiles } from '../src/bundle.ts';
import { checkFiles } from '../src/check.ts';
import { formatForBuild, formatForSpec, hostFormats } from '../src/hosts.ts';
import { loadSurface } from '../src/validate.ts';
import { verifyFiles } from '../src/verify.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const chromeSurfacePath = join(repoRoot, 'hosts/chrome-extension/adapter/surfaces/chrome.json');

const bridgeSpecSource = `---
graft: 1
id: cli-bridge-demo
host: chrome
mount:
  slot: page-bridge
  title: CLI bridge demo
  namespace: cliBridge
permissions:
  - tabs:read
---

# CLI bridge demo

Exposes quantized open-tab counts without raw URLs.

## Acceptance criteria

- Presence returns bucketed count and excludes raw URLs {#presence-bucket}
`;

async function makeCliBridgeBuild(surface: Surface): Promise<BridgeBuild> {
	const parsed = validateSpec(bridgeSpecSource, { surface });
	if (!parsed.spec) {
		throw new Error(`Invalid spec: ${parsed.diagnostics.map((d) => d.message).join('; ')}`);
	}
	const specHash = await hashSpec(bridgeSpecSource);
	const build: BridgeBuild = {
		graft: 1,
		spec: { id: parsed.spec.manifest.id, hash: specHash },
		surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surface.hash! },
		mount: { slot: 'page-bridge', title: 'CLI bridge demo', namespace: 'cliBridge' },
		ui: {
			protocol: BRIDGE_PROTOCOL,
			catalogId: BRIDGE_CATALOG_ID,
			methods: {
				presence: {
					description: 'Bucketed tab count without raw URLs.',
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: {
						type: 'object',
						properties: {
							tabBucket: { type: 'string' },
							count: { type: 'integer' },
						},
						required: ['tabBucket', 'count'],
						additionalProperties: false,
					},
					calls: [{ as: 'tabs', call: 'tabs.list', input: {} }],
					return: {
						tabBucket: { $bucket: [{ $count: { $call: 'tabs.tabs' } }, [1, 4, 10], ['none', '1-3', '4-9', '10+']] },
						count: { $clamp: [{ $count: { $call: 'tabs.tabs' } }, 0, 50] },
					},
				},
			},
		},
		events: {},
		data: {},
		checks: [
			{
				criterion: 'presence-bucket',
				fixtures: {
					tabs: [
						{ title: 'Home', url: 'https://demo.example/?token=secret', active: true },
						{ title: 'Docs', url: 'https://demo.example/docs', active: false },
					],
				},
				steps: [{ invoke: 'presence', input: {} }],
				expect: [
					{ returnedMatches: { tabBucket: '1-3', count: 2 } },
					{ returnedExcludesKeys: ['url'] },
				],
			},
		],
		refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} },
		provenance: { compiler: 'test', strategy: 'handwritten' },
	};
	build.refs = extractRefs(build, surface, bridgeFormat);
	return build;
}

describe('CLI multi-format dispatch for graft-bridge/1.0', () => {
	const temps: string[] = [];

	afterEach(async () => {
		for (const dir of temps.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('dispatches chrome formats between A2UI and graft-bridge/1.0', async () => {
		const surface = await loadSurface(chromeSurfacePath);
		const formats = await hostFormats('chrome');
		expect(formats.length).toBe(2);

		const bridgeBuild = await makeCliBridgeBuild(surface);
		expect((await formatForBuild('chrome', bridgeBuild)).handles(bridgeBuild)).toBe(true);
		expect((await formatForBuild('chrome', { ui: { protocol: 'a2ui/v1.0', catalogId: 'graft:browser' } })).name).toBe('A2UI');

		const spec = validateSpec(bridgeSpecSource, { surface }).spec!;
		expect((await formatForSpec('chrome', spec)).handles(bridgeBuild)).toBe(true);
	});

	it('supports graft build --fix-refs, check, verify, and bundle on a graft-bridge/1.0 build', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'graft-cli-bridge-'));
		temps.push(dir);
		const surface = await loadSurface(chromeSurfacePath);
		const specPath = join(dir, 'cli-bridge-demo.md');
		const buildPath = join(dir, 'cli-bridge-demo.json');
		const bundlePath = join(dir, 'cli-bridge-demo.bundle.json');

		const build = await makeCliBridgeBuild(surface);
		const staleBuild = { ...build, refs: { slot: 'page-bridge', capabilities: [], scopes: [], catalog: {} } };
		await writeFile(specPath, bridgeSpecSource, 'utf8');
		await writeFile(buildPath, JSON.stringify(staleBuild, null, '\t'), 'utf8');

		const fixed = await checkBuildFile(buildPath, { surface: chromeSurfacePath, spec: specPath, fixRefs: true });
		expect(fixed.ok).toBe(true);
		expect(fixed.fixed).toBe(true);

		const audited = await checkBuildFile(buildPath, { surface: chromeSurfacePath, spec: specPath, audit: true });
		expect(audited.ok).toBe(true);
		expect(audited.diagnostics).toEqual([]);

		const checked = await checkFiles([dir], { surfaces: [chromeSurfacePath] });
		expect(checked.ok).toBe(true);

		const verified = await verifyFiles([buildPath], { surface: chromeSurfacePath, spec: specPath });
		expect(verified).toHaveLength(1);
		expect(verified[0]!.errors).toEqual([]);
		expect(verified[0]!.verification?.passed).toBe(true);

		const bundled = await bundleFiles({
			spec: specPath,
			builds: [buildPath],
			surfaces: [chromeSurfacePath],
			out: bundlePath,
		});
		expect(bundled.problems).toEqual([]);
		expect(bundled.bundle?.builds).toHaveLength(1);
		expect(bundled.bundle?.builds[0]!.verification.passed).toBe(true);
	});
});
