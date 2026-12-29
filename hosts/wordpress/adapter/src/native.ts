import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { NATIVE_PHP } from './playground-version.ts';

/**
 * WordPress on the machine's own PHP instead of Playground's WebAssembly
 * PHP, for tests: the same WordPress release and the SQLite driver bundled
 * with the pinned Playground CLI, but with opcache, so a request boots
 * WordPress in about 10 ms rather than 900.
 *
 * A site is a directory standing in for Playground's root: /wordpress,
 * /graft-playground and the other mounts live under it, and PHP run in it
 * finds that directory in GRAFT_ROOT (unset in Playground, where paths
 * start at /).
 */

const run = promisify(execFile);

export type SiteStep =
	| { step: 'defineWpConfigConsts'; consts: Record<string, string | number | boolean> }
	| { step: 'activatePlugin'; pluginPath: string }
	| { step: 'runPHP'; code: string }
	| { step: 'writeFile'; path: string; data: string };

export interface NativeSiteOptions {
	/** WordPress release, e.g. 7.1 (its latest patch release) or latest. */
	wp: string;
	/** @wp-playground/cli package to take the SQLite driver from. */
	cli: string;
	/** Address of the site; a site only run from the command line needs none. */
	url?: string;
	/** Host path → path in the site, as for Playground. */
	mounts: Record<string, string>;
	steps: SiteStep[];
}

export interface NativeSite {
	/** Stands in for Playground's /. */
	root: string;
	/** Environment for PHP processes of this site. */
	env: NodeJS.ProcessEnv;
	remove(): Promise<void>;
}

const PHP_ARGS = ['-d', 'opcache.enable=1', '-d', 'opcache.revalidate_freq=0', '-d', 'memory_limit=512M', '-d', 'display_errors=stderr', '-d', 'sendmail_path=/bin/true'];

/** The installed PHP's version as major.minor and any missing SQLite extensions, or undefined without PHP. */
async function installedPhp(): Promise<{ version: string; missing: string[] } | undefined> {
	try {
		const { stdout } = await run('php', [
			'-r',
			'echo json_encode([PHP_MAJOR_VERSION . "." . PHP_MINOR_VERSION, array_values(array_filter(["pdo_sqlite", "sqlite3"], fn($e) => !extension_loaded($e)))]);',
		]);
		const [version, missing] = JSON.parse(stdout) as [string, string[]];
		return { version, missing };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
}

/**
 * Whether to run WordPress on the installed PHP (GRAFT_PHP=native) rather
 * than in Playground, when no PHP version is given or it is NATIVE_PHP. The
 * machine has to have that very version, so that results do not depend on the
 * machine. Other versions (PHP 7.4) and unreleased WordPress run in Playground.
 */
export async function useNativePhp(wp: string, php: string = NATIVE_PHP): Promise<boolean> {
	const mode = process.env.GRAFT_PHP;
	if (mode && mode !== 'native' && mode !== 'playground') {
		throw new Error(`Unknown GRAFT_PHP="${mode}". Use "native", "playground", or leave it unset.`);
	}
	if (mode !== 'native' || php !== NATIVE_PHP || !/^(latest|\d+\.\d+(\.\d+)?)$/.test(wp)) {
		return false;
	}
	const installed = await installedPhp();
	if (!installed || installed.version !== php) {
		throw new Error(`GRAFT_PHP=native needs PHP ${php}, and ${installed ? `PHP ${installed.version}` : 'no PHP'} is installed. Unset it to use Playground.`);
	}
	if (installed.missing.length > 0) {
		throw new Error(`GRAFT_PHP=native needs PHP extensions: ${installed.missing.join(', ')}.`);
	}
	return true;
}

/** Creates a site from the installed template, mounts directories into it and applies the steps. */
export async function createNativeSite({ wp, cli, url = 'http://127.0.0.1', mounts, steps }: NativeSiteOptions): Promise<NativeSite> {
	const template = await templateFor(wp, cli);
	const root = await mkdtemp(join(tmpdir(), 'graft-native-'));
	const env = { ...process.env, GRAFT_ROOT: root };
	const remove = () => rm(root, { recursive: true, force: true });
	try {
		// Not fs.cp, which takes 20 times as long for WordPress's 3,800 files.
		await run('cp', ['-a', join(template, 'wordpress'), join(root, 'wordpress')]);
		for (const [from, to] of Object.entries(mounts)) {
			await mkdir(dirname(join(root, to)), { recursive: true });
			await symlink(from, join(root, to));
		}
		// The address first: the steps run WordPress, and may store links.
		let consts: Record<string, string | number | boolean> = { WP_HOME: url, WP_SITEURL: url };
		for (const step of steps) {
			if (step.step === 'defineWpConfigConsts') {
				consts = { ...consts, ...step.consts };
			}
		}
		await writeFile(join(root, 'wordpress/graft-config.json'), JSON.stringify(consts));
		for (const step of steps) {
			if (step.step === 'writeFile') {
				await mkdir(dirname(join(root, step.path)), { recursive: true });
				await writeFile(join(root, step.path), step.data);
			} else if (step.step === 'activatePlugin') {
				await runNativePhp(
					env,
					`<?php require getenv( 'GRAFT_ROOT' ) . '/wordpress/wp-load.php';
					require_once ABSPATH . 'wp-admin/includes/plugin.php';
					$result = activate_plugin( ${phpString(step.pluginPath)} );
					if ( is_wp_error( $result ) ) { fwrite( STDERR, $result->get_error_message() ); exit( 1 ); }`,
				);
			} else if (step.step === 'runPHP') {
				await runNativePhp(env, step.code);
			}
		}
	} catch (error) {
		await remove();
		throw error;
	}
	return { root, env, remove };
}

/** Serves a site with PHP's built-in server. */
export function serveNativeSite(site: NativeSite, { port, workers, stdio, detached }: { port: number; workers: number; stdio: 'inherit' | 'ignore'; detached: boolean }): ChildProcess {
	return spawn('php', [...PHP_ARGS, '-S', `127.0.0.1:${port}`, '-t', join(site.root, 'wordpress')], {
		env: { ...site.env, ...(workers > 1 ? { PHP_CLI_SERVER_WORKERS: String(workers) } : {}) },
		stdio: ['ignore', stdio, stdio],
		detached,
	});
}

/** Runs a script of the site and returns its standard output. */
export async function runNativeScript(site: NativeSite, script: string): Promise<string> {
	return (await run('php', [...PHP_ARGS, join(site.root, script)], { env: site.env, maxBuffer: 256 * 1024 * 1024 })).stdout;
}

async function runNativePhp(env: NodeJS.ProcessEnv, code: string): Promise<void> {
	const file = join(env.GRAFT_ROOT!, 'step.php');
	await writeFile(file, code);
	try {
		await run('php', [...PHP_ARGS, file], { env, maxBuffer: 64 * 1024 * 1024 });
	} finally {
		await rm(file, { force: true });
	}
}

/** Where templates are kept between runs. */
const nativeCache = () => process.env.GRAFT_NATIVE_CACHE ?? join(homedir(), '.cache/graft-native');

const templates = new Map<string, Promise<string>>();

/** The template, looked up once per process: sandboxes start several at a time. */
function templateFor(wp: string, cli: string): Promise<string> {
	const key = `${wp} ${cli}`;
	let template = templates.get(key);
	if (!template) {
		template = nativeTemplate(wp, cli).catch((error) => {
			templates.delete(key);
			throw error;
		});
		templates.set(key, template);
	}
	return template;
}

/** An installed WordPress to copy sites from, made once per WordPress release and SQLite driver. */
async function nativeTemplate(wp: string, cli: string): Promise<string> {
	const version = /^\d+\.\d+\.\d+$/.test(wp) ? wp : await resolveRelease(wp);
	const cache = nativeCache();
	const template = join(cache, `wordpress-${version}-${cli.replace(/^.*@/, 'cli-')}`);
	if (await exists(template)) {
		return template;
	}
	await mkdir(cache, { recursive: true });
	const build = await mkdtemp(join(cache, 'tmp-'));
	try {
		const root = join(build, 'wordpress');
		const plugin = join(root, 'wp-content/plugins/sqlite-database-integration');
		await Promise.all([
			(async () => {
				await download(`https://downloads.wordpress.org/release/wordpress-${version}.zip`, join(build, 'wordpress.zip'));
				await run('unzip', ['-q', join(build, 'wordpress.zip'), '-d', build]);
			})(),
			(async () => {
				const tarball = (await run('npm', ['pack', cli, '--silent', '--pack-destination', build])).stdout.trim().split('\n').pop();
				if (!tarball) {
					throw new Error(`npm pack ${cli} did not output a tarball name.`);
				}
				await run('tar', ['-xzf', join(build, tarball), '-C', build, 'package/sqlite-database-integration.zip']);
				await run('unzip', ['-q', join(build, 'package/sqlite-database-integration.zip'), '-d', join(build, 'sqlite')]);
			})(),
		]);
		const [sqliteDir] = await readdir(join(build, 'sqlite'));
		if (!sqliteDir) {
			throw new Error(`sqlite-database-integration.zip in ${cli} was empty.`);
		}
		await rename(join(build, 'sqlite', sqliteDir), plugin);
		// The driver finds its files relative to the site, so that copies of the template use their own.
		const dropIn = await readFile(join(plugin, 'db.copy'), 'utf8');
		await writeFile(
			join(root, 'wp-content/db.php'),
			dropIn
				.replaceAll("'{SQLITE_IMPLEMENTATION_FOLDER_PATH}'", "__DIR__ . '/plugins/sqlite-database-integration'")
				.replaceAll('{SQLITE_PLUGIN}', 'sqlite-database-integration/load.php'),
		);
		await writeFile(join(root, 'wp-config.php'), WP_CONFIG);
		await writeFile(join(root, 'graft-config.json'), '{}');
		await runNativePhp({ ...process.env, GRAFT_ROOT: build }, INSTALL);
		const done = join(build, 'template');
		await mkdir(done);
		await rename(root, join(done, 'wordpress'));
		try {
			await rename(done, template);
		} catch (error) {
			// Another process made it first.
			if (!(await exists(template))) {
				throw error;
			}
		}
	} finally {
		await rm(build, { recursive: true, force: true });
	}
	return template;
}

/** The latest patch release of `wp`, as Playground resolves it. Offline, the newest one in the cache. */
async function resolveRelease(wp: string): Promise<string> {
	const matches = (version: string) => wp === 'latest' || version === wp || version.startsWith(`${wp}.`);
	try {
		const response = await fetch('https://api.wordpress.org/core/version-check/1.7/', { signal: AbortSignal.timeout(20_000) });
		if (!response.ok) {
			throw new Error(`version-check API answered ${response.status}`);
		}
		const { offers } = (await response.json()) as { offers: Array<{ version: string }> };
		const offer = offers.find((o) => matches(o.version));
		if (offer) {
			return offer.version;
		}
	} catch (error) {
		const cached = (await readdir(nativeCache()).catch(() => []))
			.map((name) => /^wordpress-([\d.]+)-cli-/.exec(name)?.[1])
			.filter((version): version is string => version !== undefined && matches(version))
			.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
		if (cached[0]) {
			return cached[0];
		}
		throw error;
	}
	if (/^\d+\.\d+(\.\d+)?$/.test(wp)) {
		return wp;
	}
	throw new Error(`No WordPress release "${wp}" to run on native PHP.`);
}

async function download(url: string, file: string): Promise<void> {
	const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
	if (!response.ok) {
		throw new Error(`${url} answered ${response.status}`);
	}
	await writeFile(file, Buffer.from(await response.arrayBuffer()));
}

const exists = (path: string) =>
	access(path).then(
		() => true,
		() => false,
	);

const phpString = (value: string) => `'${value.replace(/[\\']/g, '\\$&')}'`;

/** Constants come from graft-config.json, which each copy of the template has its own of. */
const WP_CONFIG = `<?php
$graft_config = json_decode( (string) file_get_contents( __DIR__ . '/graft-config.json' ), true );
if ( is_array( $graft_config ) ) {
	foreach ( $graft_config as $name => $value ) {
		define( $name, $value );
	}
}
$graft_defaults = array(
	'DB_NAME'              => 'wordpress',
	'DB_USER'              => '',
	'DB_PASSWORD'          => '',
	'DB_HOST'              => '',
	'DB_CHARSET'           => 'utf8mb4',
	'DB_COLLATE'           => '',
	'WP_SQLITE_AST_DRIVER' => true,
);
foreach ( $graft_defaults as $name => $value ) {
	if ( ! defined( $name ) ) {
		define( $name, $value );
	}
}
foreach ( array( 'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT' ) as $name ) {
	if ( ! defined( $name ) ) {
		define( $name, 'test-only-' . $name );
	}
}
$table_prefix = 'wp_';
if ( ! defined( 'ABSPATH' ) ) {
	define( 'ABSPATH', __DIR__ . '/' );
}
require_once ABSPATH . 'wp-settings.php';
`;

/** The same user and permalinks as Playground's installation. */
const INSTALL = `<?php
define( 'WP_INSTALLING', true );
$_SERVER['HTTP_HOST'] = '127.0.0.1';
require getenv( 'GRAFT_ROOT' ) . '/wordpress/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
wp_install( 'My WordPress Website', 'admin', 'admin@localhost.com', true, '', 'password' );
update_option( 'permalink_structure', '/%year%/%monthnum%/%day%/%postname%/' );
`;
