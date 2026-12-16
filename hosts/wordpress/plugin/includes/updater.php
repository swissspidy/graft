<?php
/**
 * WordPress Update URI updater for nightly Graft plugin builds.
 *
 * Mirrors the updater design from swissspidy/hunch: fetches `update.json` from
 * the plugin's Update URI, pins package downloads to HTTPS on the same host,
 * cross-checks the unpacked plugin Version header against the offered version,
 * and restores active state if a package fails verification.
 *
 * @package Graft
 */

namespace Graft;

use WP_Automatic_Updater;
use WP_Error;

defined( 'ABSPATH' ) || exit;

/**
 * In-flight upgrade context, captured at the start of `WP_Upgrader::run()`.
 *
 * @var array<string,mixed>|null
 */
$graft_pending_upgrade = null;

/**
 * Hooks the Update URI updater when `GRAFT_UPDATE_URI` is set to an HTTPS URL.
 */
function updater_init(): void {
	$host = updater_host( defined( 'GRAFT_UPDATE_URI' ) ? (string) GRAFT_UPDATE_URI : '' );
	if ( '' === $host ) {
		return;
	}
	add_filter( "update_plugins_{$host}", __NAMESPACE__ . '\updater_filter_update', 10, 3 );
	add_filter( 'upgrader_package_options', __NAMESPACE__ . '\updater_capture_upgrade_options' );
	add_filter( 'upgrader_pre_install', __NAMESPACE__ . '\updater_record_active_state', 5, 2 );
	add_filter( 'upgrader_source_selection', __NAMESPACE__ . '\updater_verify_source_selection', 10, 4 );
	add_filter( 'upgrader_post_install', __NAMESPACE__ . '\updater_clear_upgrade_state', 10, 2 );
}

/**
 * Extracts the lowercase hostname from an HTTPS Update URI, or empty string if invalid.
 *
 * @param string $uri Update URI.
 * @return string
 */
function updater_host( string $uri ): string {
	if ( '' === $uri || 'false' === strtolower( $uri ) ) {
		return '';
	}
	$parsed = function_exists( 'wp_parse_url' ) ? wp_parse_url( $uri ) : parse_url( $uri );
	if ( ! is_array( $parsed ) || empty( $parsed['scheme'] ) || 'https' !== strtolower( (string) $parsed['scheme'] ) ) {
		return '';
	}
	return ! empty( $parsed['host'] ) ? strtolower( (string) $parsed['host'] ) : '';
}

/**
 * Filters the update response for Graft via WordPress's Update URI hook.
 *
 * @param array|false $update      Update data.
 * @param array       $plugin_data Plugin headers.
 * @param string      $plugin_file Plugin basename.
 * @return array|false
 */
function updater_filter_update( $update, array $plugin_data, string $plugin_file ) {
	if ( ! defined( 'GRAFT_FILE' ) || plugin_basename( GRAFT_FILE ) !== $plugin_file ) {
		return $update;
	}

	$uri = isset( $plugin_data['UpdateURI'] ) && is_string( $plugin_data['UpdateURI'] )
		? $plugin_data['UpdateURI']
		: '';
	if ( '' === updater_host( $uri ) ) {
		return $update;
	}

	if ( ! class_exists( 'WP_Automatic_Updater' ) ) {
		require_once ABSPATH . 'wp-admin/includes/class-wp-upgrader.php';
	}
	$auto_updater = new WP_Automatic_Updater();
	if ( defined( 'GRAFT_DIR' ) && $auto_updater->is_vcs_checkout( GRAFT_DIR ) ) {
		return $update;
	}

	$response = wp_remote_get(
		$uri,
		array(
			'timeout' => 10,
		)
	);
	if ( is_wp_error( $response ) || 200 !== (int) wp_remote_retrieve_response_code( $response ) ) {
		return $update;
	}

	$parsed = updater_parse_response( (string) wp_remote_retrieve_body( $response ), $uri );
	return null !== $parsed ? $parsed : $update;
}

/**
 * Captures the selected package URL and expected version at the start of `WP_Upgrader::run()`.
 *
 * @param array $options Upgrader package options.
 * @return array
 */
function updater_capture_upgrade_options( array $options ): array {
	global $graft_pending_upgrade;
	$graft_pending_upgrade = null;

	if ( ! defined( 'GRAFT_FILE' ) || ! defined( 'GRAFT_UPDATE_URI' ) ) {
		return $options;
	}
	if ( empty( $options['package'] ) || ! is_string( $options['package'] ) ) {
		return $options;
	}
	$hook_extra  = isset( $options['hook_extra'] ) && is_array( $options['hook_extra'] ) ? $options['hook_extra'] : array();
	$plugin_file = plugin_basename( GRAFT_FILE );
	if ( empty( $hook_extra['plugin'] ) || $plugin_file !== $hook_extra['plugin'] ) {
		return $options;
	}
	if ( ! updater_is_allowed_package_url( $options['package'], (string) GRAFT_UPDATE_URI ) ) {
		return $options;
	}

	$transient = get_site_transient( 'update_plugins' );
	$offer     = ( is_object( $transient ) && isset( $transient->response[ $plugin_file ] ) )
		? $transient->response[ $plugin_file ]
		: null;

	$graft_pending_upgrade = array(
		'plugin'             => $plugin_file,
		'package'            => $options['package'],
		'expected_version'   => updater_resolve_expected_version( $options['package'], $offer ),
		'was_site_active'    => false,
		'was_network_active' => false,
	);

	return $options;
}

/**
 * Records Graft's activation state before core deactivates it for an upgrade.
 *
 * @param bool|WP_Error $response   Pre-install response.
 * @param array         $hook_extra Extra hook arguments.
 * @return bool|WP_Error
 */
function updater_record_active_state( $response, array $hook_extra ) {
	global $graft_pending_upgrade;
	if ( is_wp_error( $response ) || ! is_array( $graft_pending_upgrade ) ) {
		return $response;
	}
	$plugin_file = $graft_pending_upgrade['plugin'];
	if ( empty( $hook_extra['plugin'] ) || $plugin_file !== $hook_extra['plugin'] ) {
		return $response;
	}

	if ( ! function_exists( 'is_plugin_active_for_network' ) && defined( 'ABSPATH' ) ) {
		require_once ABSPATH . 'wp-admin/includes/plugin.php';
	}

	$active_list                                  = get_option( 'active_plugins', array() );
	$graft_pending_upgrade['was_site_active']     = is_array( $active_list ) && in_array( $plugin_file, $active_list, true );
	$graft_pending_upgrade['was_network_active']  = is_multisite()
		&& function_exists( 'is_plugin_active_for_network' )
		&& is_plugin_active_for_network( $plugin_file );

	return $response;
}

/**
 * Verifies that an unpacked package matches the expected version captured for this upgrade.
 *
 * @param string|WP_Error $source        File source location.
 * @param string          $remote_source Remote file source location.
 * @param object          $upgrader      Upgrader instance.
 * @param array           $hook_extra    Extra hook arguments.
 * @return string|WP_Error
 */
function updater_verify_source_selection( $source, $remote_source, $upgrader, array $hook_extra ) {
	global $graft_pending_upgrade;
	unset( $remote_source, $upgrader );
	if ( is_wp_error( $source ) || ! is_string( $source ) ) {
		return $source;
	}
	$state = $graft_pending_upgrade;
	if ( ! is_array( $state ) ) {
		return $source;
	}
	$plugin_file = $state['plugin'];
	if ( empty( $hook_extra['plugin'] ) || $plugin_file !== $hook_extra['plugin'] ) {
		return $source;
	}

	$local_source = updater_resolve_local_source( $source );
	$plugin_path  = trailingslashit( $local_source ) . 'graft.php';
	if ( ! is_readable( $plugin_path ) ) {
		updater_restore_active_state( $state );
		$graft_pending_upgrade = null;
		return new WP_Error(
			'graft_invalid_package',
			__( 'The downloaded Graft package is missing graft.php.', 'graft' )
		);
	}

	$headers = get_file_data( $plugin_path, array( 'Version' => 'Version' ), 'plugin' );
	$check   = updater_check_package_version( (string) ( $headers['Version'] ?? '' ), (string) $state['expected_version'], VERSION );
	if ( true !== $check ) {
		updater_restore_active_state( $state );
		$graft_pending_upgrade = null;
		return new WP_Error( 'graft_version_mismatch', $check );
	}

	$graft_pending_upgrade = null;
	return $source;
}

/**
 * Clears leftover upgrade context after installation completes.
 *
 * @param array|WP_Error $result     Install result.
 * @param array          $hook_extra Extra hook arguments.
 * @return array|WP_Error
 */
function updater_clear_upgrade_state( $result, array $hook_extra ) {
	global $graft_pending_upgrade;
	unset( $hook_extra );
	$graft_pending_upgrade = null;
	return $result;
}

/**
 * Translates a WP_Filesystem source path into a native server path for PHP reads.
 *
 * @param string $source         Source path.
 * @param string $fs_content_dir Optional override for tests.
 * @param string $local_dir      Optional override for tests.
 * @return string
 */
function updater_resolve_local_source( string $source, string $fs_content_dir = '', string $local_dir = '' ): string {
	if ( '' === $fs_content_dir ) {
		global $wp_filesystem;
		if ( is_object( $wp_filesystem ) && method_exists( $wp_filesystem, 'wp_content_dir' ) ) {
			$dir            = $wp_filesystem->wp_content_dir();
			$fs_content_dir = is_string( $dir ) ? $dir : '';
		}
	}
	if ( '' === $local_dir && defined( 'WP_CONTENT_DIR' ) ) {
		$local_dir = WP_CONTENT_DIR;
	}
	if ( '' === $fs_content_dir || '' === $local_dir ) {
		return $source;
	}

	$norm_source  = str_replace( '\\', '/', $source );
	$fs_prefix    = rtrim( str_replace( '\\', '/', $fs_content_dir ), '/' ) . '/';
	$local_prefix = rtrim( str_replace( '\\', '/', $local_dir ), '/' ) . '/';

	if ( 0 === strpos( $norm_source, $fs_prefix ) ) {
		return $local_prefix . substr( $norm_source, strlen( $fs_prefix ) );
	}
	return $source;
}

/**
 * Extracts the version embedded in a version-bound archive URL (`.../graft-<version>.zip`).
 *
 * @param string $package Package URL.
 * @return string
 */
function updater_version_from_package_url( string $package ): string {
	if ( '' === $package ) {
		return '';
	}
	$path = function_exists( 'wp_parse_url' )
		? wp_parse_url( $package, PHP_URL_PATH )
		: parse_url( $package, PHP_URL_PATH );
	if ( ! is_string( $path ) || '' === $path ) {
		return '';
	}
	if ( preg_match( '#/graft-([0-9A-Za-z.+-]+)\.zip$#', $path, $matches ) ) {
		return $matches[1];
	}
	return '';
}

/**
 * Resolves the expected plugin version for a specific upgrade operation's package URL.
 *
 * @param string      $package_url Package URL selected for this upgrade.
 * @param object|null $offer       Transient entry for this plugin, if any.
 * @return string
 */
function updater_resolve_expected_version( string $package_url, $offer ): string {
	$url_version   = updater_version_from_package_url( $package_url );
	$offer_version = ( is_object( $offer ) && ! empty( $offer->package ) && (string) $offer->package === $package_url && ! empty( $offer->new_version ) )
		? trim( (string) $offer->new_version )
		: '';

	if ( '' !== $url_version && '' !== $offer_version ) {
		return $url_version === $offer_version ? $offer_version : '';
	}
	return '' !== $offer_version ? $offer_version : $url_version;
}

/**
 * Checks that an unpacked archive's Version header matches the offered version and is newer.
 *
 * @param string $actual   Version header from the unpacked package.
 * @param string $expected Version WordPress approved from update.json.
 * @param string $current  Currently installed plugin version.
 * @return true|string
 */
function updater_check_package_version( string $actual, string $expected, string $current ) {
	$actual   = trim( $actual );
	$expected = trim( $expected );
	$current  = trim( $current );

	if ( '' === $actual || '' === $expected || $actual !== $expected ) {
		return sprintf(
			'Downloaded Graft package version (%s) does not match offered version (%s). Check for updates and try again.',
			'' !== $actual ? $actual : 'unknown',
			'' !== $expected ? $expected : 'unknown'
		);
	}
	if ( '' !== $current && ! version_compare( $actual, $current, '>' ) ) {
		return sprintf(
			'Downloaded Graft package version (%s) is not newer than the installed version (%s).',
			$actual,
			$current
		);
	}
	return true;
}

/**
 * Parses and validates an `update.json` response body for WordPress's plugin updater.
 *
 * @param string $body       Raw HTTP response body.
 * @param string $update_uri The plugin's Update URI (pins the package host).
 * @return array|null
 */
function updater_parse_response( string $body, string $update_uri ): ?array {
	if ( '' === $body ) {
		return null;
	}

	$data = json_decode( $body, true );
	if ( ! is_array( $data ) ) {
		return null;
	}

	$version = isset( $data['version'] ) && is_string( $data['version'] ) ? trim( $data['version'] ) : '';
	$package = isset( $data['package'] ) && is_string( $data['package'] ) ? trim( $data['package'] ) : '';
	if ( '' === $version || '' === $package ) {
		return null;
	}

	if ( ! updater_is_allowed_package_url( $package, $update_uri ) ) {
		return null;
	}

	$url_version = updater_version_from_package_url( $package );
	if ( '' !== $url_version && $url_version !== $version ) {
		return null;
	}

	$slug = isset( $data['slug'] ) && is_string( $data['slug'] ) && '' !== $data['slug']
		? $data['slug']
		: 'graft';
	if ( 'graft' !== $slug ) {
		return null;
	}

	$out = array(
		'id'      => isset( $data['id'] ) && is_string( $data['id'] ) && '' !== $data['id'] ? $data['id'] : $update_uri,
		'slug'    => $slug,
		'version' => $version,
		'package' => $package,
	);

	if ( isset( $data['url'] ) && is_string( $data['url'] ) && 0 === strpos( $data['url'], 'https://' ) ) {
		$out['url'] = $data['url'];
	}

	foreach ( array( 'tested', 'requires', 'requires_php' ) as $field ) {
		if ( isset( $data[ $field ] ) && is_string( $data[ $field ] ) && '' !== $data[ $field ] ) {
			$out[ $field ] = $data[ $field ];
		}
	}

	return $out;
}

/**
 * Restores Graft's prior active / network-active state after a rejected package.
 *
 * @param array<string,mixed> $state Captured upgrade state.
 */
function updater_restore_active_state( array $state ): void {
	if ( empty( $state['was_site_active'] ) && empty( $state['was_network_active'] ) ) {
		return;
	}
	$plugin_file = $state['plugin'];
	if ( ! function_exists( 'activate_plugin' ) && defined( 'ABSPATH' ) ) {
		require_once ABSPATH . 'wp-admin/includes/plugin.php';
	}
	if ( ! function_exists( 'activate_plugin' ) ) {
		return;
	}
	if ( ! empty( $state['was_network_active'] ) && is_multisite() && ! is_plugin_active_for_network( $plugin_file ) ) {
		activate_plugin( $plugin_file, '', true, true );
	}
	if ( ! empty( $state['was_site_active'] ) ) {
		$active_list = get_option( 'active_plugins', array() );
		if ( ! is_array( $active_list ) || ! in_array( $plugin_file, $active_list, true ) ) {
			activate_plugin( $plugin_file, '', false, true );
		}
	}
}

/**
 * Ensures the package ZIP comes over HTTPS from the same host as the Update URI.
 *
 * @param string $package    Package URL from update.json.
 * @param string $update_uri Update URI that was queried.
 * @return bool
 */
function updater_is_allowed_package_url( string $package, string $update_uri ): bool {
	$parse = function_exists( 'wp_parse_url' ) ? 'wp_parse_url' : 'parse_url';
	$pkg   = $parse( $package );
	$uri   = $parse( $update_uri );
	if ( ! is_array( $pkg ) || ! is_array( $uri ) ) {
		return false;
	}
	if ( empty( $pkg['scheme'] ) || 'https' !== strtolower( (string) $pkg['scheme'] ) ) {
		return false;
	}
	if ( empty( $pkg['host'] ) || empty( $uri['host'] ) ) {
		return false;
	}
	return strtolower( (string) $pkg['host'] ) === strtolower( (string) $uri['host'] );
}
