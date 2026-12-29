/**
 * The Playground --wp value for a surface's WordPress version: major.minor
 * for releases, "nightly" for alphas and "beta" for betas and release
 * candidates. Canary suffixes ("7.1.2+scenario") are ignored.
 */
export function playgroundVersion(hostVersion: string): string {
	const version = hostVersion.split('+')[0]!;
	if (/-alpha/i.test(version)) {
		return 'nightly';
	}
	if (/-(beta|rc)/i.test(version)) {
		return 'beta';
	}
	return version.split('.').slice(0, 2).join('.');
}

/**
 * Playground CLI version the adapter is tested with. It is run through npx
 * on demand rather than installed, because it is large and only the surface
 * generator and sandbox need it.
 */
export const PLAYGROUND_CLI = '@wp-playground/cli@3.1.60';

/** Playground's PHP version when none is given; matches the CLI's default. */
export const DEFAULT_PHP = '8.3';

/**
 * PHP version GRAFT_PHP=native needs (see native.ts). Newer than Playground,
 * which has no build of it yet.
 */
export const NATIVE_PHP = '8.6';
