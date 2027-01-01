import type { Build, BuildFormat, CanaryOptions, CanaryReport, CorpusEntry, HostGuide, Sandbox, Spec, Surface, Verification } from '@swissspidy/graft-core';

/**
 * The host adapters the CLI can drive: a compiler guide, build formats,
 * verification sandbox and the verifier wired to the host's semantics.
 * Loaded lazily so one host's tooling is only loaded when a surface needs it.
 */
export interface HostTools {
	guide: HostGuide;
	guideForSpec?(spec: Spec): HostGuide;
	format: BuildFormat;
	formats?: BuildFormat[];
	formatForSpec?(spec: Spec): BuildFormat;
	startSandbox(): Promise<Sandbox & { close(): Promise<void> }>;
	verify(targets: Array<{ build: Build; spec: Spec; surface: Surface }>, sandbox?: Sandbox & { close(): Promise<void> }): Promise<Verification[]>;
	/** Synthetic host changes the canary can apply. */
	scenarios: string[];
	canary(options: HostCanaryOptions): Promise<CanaryReport>;
}

export interface HostCanaryOptions {
	corpus: CorpusEntry[];
	from: Surface;
	to?: Surface;
	/** A scenario name from `scenarios`. */
	scenario?: string;
	/** Capture incumbent and candidate snapshots to report semantic upgrade drift (ADR 0025). */
	diff?: boolean;
	regenerate?: CanaryOptions['regenerate'];
	onEntry?: CanaryOptions['onEntry'];
}

function findScenario<T extends { name: string }>(scenarios: T[], name: string | undefined): T | undefined {
	if (name === undefined) {
		return undefined;
	}
	const scenario = scenarios.find((s) => s.name === name);
	if (!scenario) {
		throw new Error(`Unknown scenario "${name}". Available: ${scenarios.map((s) => s.name).join(', ')}.`);
	}
	return scenario;
}

/** Options the host canaries share, without the undefined ones. */
function canaryOptions(options: HostCanaryOptions) {
	return {
		corpus: options.corpus,
		from: options.from,
		...(options.to ? { to: options.to } : {}),
		...(options.diff ? { diff: true } : {}),
		...(options.regenerate ? { regenerate: options.regenerate } : {}),
		...(options.onEntry ? { onEntry: options.onEntry } : {}),
	};
}

export interface HostToolOptions {
	verbose?: boolean;
}

/**
 * Loads a host's default UI format (A2UI) so validation, ref computation, and
 * inspection know how to read builds targeting that host.
 */
export async function hostFormat(host: string): Promise<BuildFormat> {
	if (host === 'wordpress') {
		return (await import('@graft/wordpress-adapter')).wordpressA2UIFormat;
	}
	if (host === 'emdash') {
		return (await import('@graft/emdash/host')).emdashA2UIFormat;
	}
	if (host === 'browser') {
		// Only the host entry: the node entry also loads Playwright and esbuild, which validating needs none of.
		return (await import('@graft/chrome-extension/host')).browserA2UIFormat;
	}
	if (host === 'chrome') {
		return (await import('@graft/chrome-extension/host')).chromeA2UIFormat;
	}
	if (host === 'web') {
		return (await import('@graft/web/host')).webA2UIFormat;
	}
	throw new Error(`No UI format for host "${host}".`);
}

/** Loads all build formats supported by a host (default format first). */
export async function hostFormats(host: string): Promise<BuildFormat[]> {
	if (host === 'chrome') {
		const ext = await import('@graft/chrome-extension/host');
		return [ext.chromeA2UIFormat, ext.chromeBridgeFormat];
	}
	return [await hostFormat(host)];
}

/** Picks the format that handles `build` for `host`, falling back to the host's default format. */
export async function formatForBuild(host: string, build: unknown): Promise<BuildFormat> {
	const formats = await hostFormats(host);
	return formats.find((candidate) => candidate.handles(build)) ?? formats[0]!;
}

/** Picks the format to compile `spec` with on `host`. */
export async function formatForSpec(host: string, spec: Spec): Promise<BuildFormat> {
	const formats = await hostFormats(host);
	if (host === 'chrome' && spec.manifest.mount.slot === 'page-bridge') {
		return formats[1]!;
	}
	return formats[0]!;
}

export async function hostTools(surface: Surface, options: HostToolOptions = {}): Promise<HostTools> {
	if (surface.host === 'wordpress') {
		const wordpress = await import('@graft/wordpress-adapter');
		const wp = wordpress.playgroundVersion(surface.hostVersion);
		return {
			guide: wordpress.hostGuide,
			format: wordpress.wordpressA2UIFormat,
			startSandbox: () => wordpress.startSandbox({ wp, verbose: options.verbose ?? false }),
			verify: (targets, sandbox) => wordpress.verifyInWordPress(targets, { wp, verbose: options.verbose ?? false, ...(sandbox ? { sandbox: sandbox as never } : {}) }),
			scenarios: wordpress.scenarios.map((s) => s.name),
			canary: async (canary) => {
				const scenario = findScenario(wordpress.scenarios, canary.scenario);
				return (await wordpress.runWordPressCanary({ ...canaryOptions(canary), ...(scenario ? { scenario } : {}) })).report;
			},
		};
	}
	if (surface.host === 'emdash') {
		const emdash = await import('@graft/emdash/node');
		const log = options.verbose ? (line: string) => process.stderr.write(line) : undefined;
		return {
			guide: emdash.hostGuide,
			format: emdash.emdashA2UIFormat,
			startSandbox: () => emdash.startSandbox(log ? { log } : {}),
			verify: (targets, sandbox) => emdash.verifyInEmDash(targets, { ...(sandbox ? { sandbox: sandbox as never } : {}), ...(log ? { log } : {}) }),
			scenarios: emdash.scenarios.map((s) => s.name),
			canary: async (canary) => {
				const scenario = findScenario(emdash.scenarios, canary.scenario);
				return (await emdash.runEmDashCanary({ ...canaryOptions(canary), ...(scenario ? { scenario } : {}) })).report;
			},
		};
	}
	if (surface.host === 'browser') {
		// A web app customized from a browser extension; the sandbox is a fixture copy of the app (the Tasklet fixture for now).
		const browser = await import('@graft/chrome-extension/node');
		const unsupported = async (): Promise<never> => {
			throw new Error('The browser host has no canary yet: its host changes come from drift checks (pnpm drift:extension).');
		};
		return {
			guide: browser.hostGuide,
			format: browser.browserA2UIFormat,
			startSandbox: () => browser.startTaskletSandbox(),
			verify: (targets, sandbox) => browser.verifyInBrowserHost(targets, sandbox ? { sandbox: sandbox as never } : {}),
			scenarios: [],
			canary: unsupported,
		};
	}
	if (surface.host === 'chrome') {
		// The browser itself, customized from the same extension; the sandbox is an in-memory browser.
		const browser = await import('@graft/chrome-extension/node');
		const unsupported = async (): Promise<never> => {
			throw new Error('The browser surface has no canary: it changes only with the extension, which regenerates it (pnpm surface:extension).');
		};
		return {
			guide: browser.chromeHostGuide,
			guideForSpec: (spec) =>
				spec.manifest.mount.slot === 'page-bridge'
					? { ...browser.chromeHostGuide, notes: browser.chromeBridgeNotes }
					: browser.chromeHostGuide,
			format: browser.chromeA2UIFormat,
			formats: [browser.chromeA2UIFormat, browser.chromeBridgeFormat],
			formatForSpec: (spec) => (spec.manifest.mount.slot === 'page-bridge' ? browser.chromeBridgeFormat : browser.chromeA2UIFormat),
			startSandbox: () => browser.startChromeSandbox(),
			verify: (targets, sandbox) => browser.verifyInChrome(targets, sandbox ? { sandbox: sandbox as never } : {}),
			scenarios: [],
			canary: unsupported,
		};
	}
	if (surface.host === 'web') {
		const web = await import('@graft/web/host');
		const unsupported = async (): Promise<never> => {
			throw new Error('The web host has no canary yet: upgrade builds directly against a new in-app surface in ContractSandbox.');
		};
		return {
			guide: web.webHostGuide(surface),
			format: web.webA2UIFormat,
			startSandbox: async () => {
				const sandbox = web.createWebContractSandbox(surface);
				return Object.assign(sandbox, { close: async () => {} });
			},
			verify: (targets) => web.verifyInWebSandbox(targets),
			scenarios: [],
			canary: unsupported,
		};
	}
	throw new Error(`No host adapter for "${surface.host}".`);
}
