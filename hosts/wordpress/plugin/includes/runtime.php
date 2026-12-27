<?php
/**
 * Serving: which specs render for the current user on this surface, and the
 * client configuration for them.
 *
 * @package Graft
 */

namespace Graft;

use WP_User;

/**
 * Whether a spec applies to a user: its scope (org, team = role, user =
 * owner) and its audience. Audience only decides visibility; the gateway
 * enforces the grant on every call.
 *
 * @param array<string, mixed> $record Active version record.
 * @param WP_User              $user   User.
 * @return bool
 */
function applies_to_user( array $record, WP_User $user ): bool {
	if ( ! $user->exists() ) {
		return false;
	}
	$scope = $record['scope'] ?? array( 'type' => 'org' );
	switch ( $scope['type'] ?? 'org' ) {
		case 'user':
			// Its owner's alone. The audience below still applies: its checks ran as the roles the spec
			// names, so those are the roles it was verified for (the editor says so before building).
			if ( (int) $record['owner'] !== $user->ID ) {
				return false;
			}
			break;
		case 'team':
			if ( ! in_array( $scope['role'] ?? '', $user->roles, true ) ) {
				return false;
			}
			break;
	}
	$audience = $record['manifest']['audience'] ?? array();
	return array() === $audience || array() !== array_intersect( $audience, $user->roles );
}

/**
 * Clears the per-request cache of servable specs.
 */
function clear_servable_cache(): void {
	servable_specs( false, true );
}

/**
 * Active specs that have a build for the current surface and apply to the
 * current user, keyed by spec id. Each entry has the version record and the
 * build for this surface.
 *
 * @param bool $refresh Recompute for the current user instead of using the cached result.
 * @param bool $clear   Clear the cache for all users and return an empty array.
 * @return array<string, array{record: array<string, mixed>, build: array<string, mixed>}>
 */
function servable_specs( bool $refresh = false, bool $clear = false ): array {
	static $cache = array();
	if ( $clear ) {
		$cache = array();
		return array();
	}
	$user_id = get_current_user_id();
	if ( ! $refresh && isset( $cache[ $user_id ] ) ) {
		return $cache[ $user_id ];
	}
	$servable = array();
	$surface  = current_surface();
	if ( $surface && $user_id ) {
		$user  = wp_get_current_user();
		$specs = get_posts(
			array(
				'post_type'        => SPEC_POST_TYPE,
				'post_status'      => 'private',
				'numberposts'      => -1,
				'meta_key'         => '_graft_active_version', // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key
				'suppress_filters' => true,
			)
		);
		foreach ( $specs as $spec ) {
			$version = get_version_post( $spec->post_name, (int) get_post_meta( $spec->ID, '_graft_active_version', true ) );
			if ( ! $version ) {
				continue;
			}
			$record = version_record( $version );
			$build  = $record['builds'][ $surface['hash'] ]['build'] ?? null;
			// Never serve a build whose scopes the grant does not cover, or one that did not pass its checks
			// (a version can be active through its build for another surface): see not_served_reason().
			if ( null === not_served_reason( $record, $surface ) && applies_to_user( $record, $user ) ) {
				$servable[ $spec->post_name ] = array(
					'record' => $record,
					'build'  => $build,
				);
			}
		}
	}
	$cache[ $user_id ] = $servable;
	return $servable;
}

/**
 * Whether a version's build for a surface passed its checks, or the site
 * allows unverified builds (development only).
 *
 * @param array<string, mixed> $record       Version record.
 * @param string               $surface_hash Surface hash.
 * @return bool
 */
function build_is_verified( array $record, string $surface_hash ): bool {
	if ( defined( 'GRAFT_ALLOW_UNVERIFIED_BUILDS' ) && GRAFT_ALLOW_UNVERIFIED_BUILDS ) {
		return true;
	}
	return ! empty( $record['builds'][ $surface_hash ]['verification']['passed'] );
}

/**
 * Granted scopes the current user can actually use: the grant intersected
 * with the WordPress capabilities each scope maps to, and with the site's
 * policy (see policy.php).
 *
 * @param array<string, mixed> $record Version record.
 * @return array<string, bool>
 */
function usable_scopes( array $record ): array {
	$usable  = array();
	$scopes  = surface_scopes();
	$managed = null !== managed_by( (string) ( $record['spec_id'] ?? '' ) );
	foreach ( $record['grant']['scopes'] ?? array() as $scope ) {
		$caps             = $scopes[ $scope ]['host'] ?? array();
		$usable[ $scope ] = array() !== $caps && count( array_filter( $caps, 'current_user_can' ) ) === count( $caps )
			// The policy as it is now, not as it was when the grant was approved.
			&& ( $managed || true === policy_allows_scopes( array( $scope ) ) );
	}
	return $usable;
}

/**
 * Specs rendered on this request; their builds go into the client config.
 *
 * @param string|null $spec_id Spec id to add.
 * @return array<string, true>
 */
function rendered_specs( ?string $spec_id = null ): array {
	static $rendered = array();
	if ( null !== $spec_id ) {
		$rendered[ $spec_id ] = true;
	}
	return $rendered;
}

/**
 * Markup for a mount point the client renders into.
 *
 * @param string               $spec_id Spec id.
 * @param array<string, mixed> $slot    Props the slot provides.
 * @param string               $tag     Element.
 * @return string
 */
function mount_point( string $spec_id, array $slot = array(), string $tag = 'div' ): string {
	rendered_specs( $spec_id );
	return sprintf(
		'<%1$s data-graft-mount data-graft-spec="%2$s" data-graft-slot="%3$s"></%1$s>',
		tag_escape( $tag ),
		esc_attr( $spec_id ),
		esc_attr( (string) wp_json_encode( (object) $slot ) )
	);
}

/**
 * Enqueues the client runtime with the config for the specs rendered on this
 * request. Runs in the admin footer, after every slot had its chance.
 */
function enqueue_runtime(): void {
	$rendered = rendered_specs();
	if ( ! $rendered ) {
		return;
	}
	$asset_file = dirname( __DIR__ ) . '/build/runtime.asset.php';
	if ( ! is_readable( $asset_file ) ) {
		return;
	}
	$asset = require $asset_file;

	$specs     = array();
	$servable  = servable_specs();
	$surface   = current_surface();
	$hash      = $surface ? (string) $surface['hash'] : '';
	$with_a2ui = false;
	foreach ( array_keys( $rendered ) as $spec_id ) {
		if ( isset( $servable[ $spec_id ] ) ) {
			$record            = $servable[ $spec_id ]['record'];
			$version           = get_version_post( $spec_id, (int) $record['version'] );
			$stored_build      = $version && '' !== $hash ? ( stored_builds( $version->ID )->{ $hash }->build ?? null ) : null;
			$specs[ $spec_id ] = array(
				'build'  => null !== $stored_build ? $stored_build : $servable[ $spec_id ]['build'],
				'scopes' => (object) usable_scopes( $record ),
			);
			$with_a2ui         = $with_a2ui || isset( $servable[ $spec_id ]['build']['ui'] );
		}
	}

	$editor = editor_runtime_config();
	// In the block editor, panels register with the editor's own plugin API.
	$deps = $editor ? array_merge( $asset['dependencies'], array( 'wp-plugins', 'wp-editor', 'wp-data' ) ) : $asset['dependencies'];
	// Builds are A2UI surfaces, drawn by build/a2ui.js, loaded first and only where one is served.
	$a2ui_asset_file = dirname( __DIR__ ) . '/build/a2ui.asset.php';
	if ( $with_a2ui && is_readable( $a2ui_asset_file ) ) {
		$a2ui_asset = require $a2ui_asset_file;
		wp_register_script( 'graft-a2ui', plugins_url( 'build/a2ui.js', __DIR__ ), $a2ui_asset['dependencies'], $a2ui_asset['version'], true );
		$deps[] = 'graft-a2ui';
	}
	wp_enqueue_script( 'graft-runtime', plugins_url( 'build/runtime.js', __DIR__ ), $deps, $asset['version'], true );
	wp_enqueue_style( 'wp-components' );
	$config = array( 'specs' => (object) $specs );
	if ( $editor ) {
		// Reads may run while the editor has unsaved changes; everything
		// else waits for a save (see editorGuard in the client).
		$editor['reads']  = array_keys(
			array_filter(
				$surface['capabilities'] ?? array(),
				static function ( $capability ): bool {
					return 'read' === ( $capability['kind'] ?? '' );
				}
			)
		);
		$config['editor'] = $editor;
	}
	wp_add_inline_script(
		'graft-runtime',
		'window.graftRuntime = ' . wp_json_encode( $config, JSON_UNESCAPED_SLASHES | JSON_HEX_TAG | JSON_HEX_AMP ) . ';',
		'before'
	);
}

/**
 * Tells administrators about customizations that are not shown because the
 * host changed and no build for the new surface is ready.
 */
function surface_change_notice(): void {
	if ( ! current_user_can( 'manage_options' ) ) {
		return;
	}
	// Runs on every admin page: read only titles and states, not versions.
	$waiting = array();
	$specs   = get_posts(
		array(
			'post_type'        => SPEC_POST_TYPE,
			'post_status'      => 'private',
			'numberposts'      => -1,
			'meta_key'         => '_graft_active_version', // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key
			'suppress_filters' => true,
		)
	);
	foreach ( $specs as $spec ) {
		$version = get_version_post( $spec->post_name, (int) get_post_meta( $spec->ID, '_graft_active_version', true ) );
		$state   = $version ? (string) get_post_meta( $version->ID, '_graft_state', true ) : '';
		if ( in_array( $state, array( 'upgrading', 'suspended', 'needs_approval' ), true ) ) {
			$waiting[] = sprintf( '%s (%s)', $spec->post_title, str_replace( '_', ' ', $state ) );
		}
	}
	if ( $waiting ) {
		printf(
			'<div class="notice notice-warning"><p>%s</p></div>',
			esc_html(
				sprintf(
					/* translators: %s: list of customizations. */
					__( 'These customizations are not shown until they are upgraded for this version of WordPress and of Graft: %s', 'graft' ),
					implode( ', ', $waiting )
				)
			)
		);
	}
}

/**
 * The policy as the admin screen shows it: who maintains the site, and
 * what their customizations may do, in plain language.
 *
 * @return array<string, mixed>
 */
function admin_policy(): array {
	$policy = policy();
	$slots  = surface_slots();
	$scopes = surface_scopes();
	return array(
		'managedBy' => $policy['managed_by'],
		'contact'   => $policy['contact'],
		'authoring' => $policy['authoring'],
		'imports'   => $policy['imports'],
		'slots'     => null === $policy['slots'] ? null : array_values(
			array_map(
				static function ( string $slot ) use ( $slots ): string {
					return (string) ( $slots[ $slot ]['title'] ?? $slot );
				},
				$policy['slots']
			)
		),
		'scopes'    => null === $policy['scopes'] ? null : array_values(
			array_map(
				static function ( string $scope ) use ( $scopes ): string {
					return (string) ( $scopes[ $scope ]['title'] ?? $scope );
				},
				$policy['scopes']
			)
		),
		// Whether customizations may act on their own: false, null (as far as the rest allows) or what their automation may do.
		'triggers'  => is_array( $policy['triggers'] )
			? ( null === $policy['triggers']['scopes'] ? null : array_values(
				array_map(
					static function ( string $scope ) use ( $scopes ): string {
						return (string) ( $scopes[ $scope ]['title'] ?? $scope );
					},
					$policy['triggers']['scopes']
				)
			) )
			: ( $policy['triggers'] ? null : false ),
	);
}

/**
 * Tools → Customizations: review and approve specs.
 */
function register_admin_screen(): void {
	$hook = add_management_page(
		__( 'Customizations', 'graft' ),
		__( 'Customizations', 'graft' ),
		// Administrators manage the site's; where the site allows it, people who write posts manage their own.
		personal_authoring() ? 'edit_posts' : 'manage_options',
		'graft-customizations',
		static function (): void {
			printf( '<div class="wrap"><h1>%s</h1><div id="graft-admin"></div></div>', esc_html__( 'Customizations', 'graft' ) );
		}
	);
	add_action(
		'admin_enqueue_scripts',
		static function ( string $current ) use ( $hook ): void {
			if ( $current !== $hook ) {
				return;
			}
			$asset_file = dirname( __DIR__ ) . '/build/admin.asset.php';
			if ( ! is_readable( $asset_file ) ) {
				return;
			}
			$asset = require $asset_file;
			wp_enqueue_script( 'graft-admin', plugins_url( 'build/admin.js', __DIR__ ), $asset['dependencies'], $asset['version'], true );
			wp_enqueue_style( 'wp-components' );
			$surface           = current_surface_object();
			$playground_file   = dirname( __DIR__ ) . '/build/playground-client.asset.php';
			$playground_client = is_readable( $playground_file ) ? require $playground_file : array( 'version' => '' );
			wp_add_inline_script(
				'graft-admin',
				'window.graftAdmin = ' . wp_json_encode(
					array(
						'scopes'  => (object) array_map(
							static function ( array $scope ): string {
								return $scope['title'];
							},
							surface_scopes()
						),
						// The whole snapshot: the editor validates and compiles against it.
						'surface'             => $surface,
						'policy'              => admin_policy(),
						'safeMode'            => safe_mode(),
						// Administrators manage every customization; everyone else, their own.
						'admin'               => current_user_can( 'manage_options' ),
						'userId'              => get_current_user_id(),
						'selfService'         => self_service_scopes(),
						'roles'               => array_values( wp_get_current_user()->roles ),
						// Who triggers run as; null when the site runs none (ADR 0010).
						'triggers'            => null === surface_triggers() ? null : array( 'identity' => __( 'Graft automation', 'graft' ) ),
						'ai'                  => array(
							'available'     => ai_available(),
							'connectorsUrl' => current_user_can( 'manage_options' ) ? admin_url( 'options-connectors.php' ) : null,
						),
						/**
						 * Filters whether wp-admin verifies builds in WordPress Playground
						 * in the admin's browser (needs access to the Playground URL below).
						 * GRAFT_BROWSER_VERIFICATION overrides the default.
						 *
						 * @param bool $enabled Default true.
						 */
						'browserVerification' => (bool) apply_filters( 'graft_browser_verification', defined( 'GRAFT_BROWSER_VERIFICATION' ) ? (bool) GRAFT_BROWSER_VERIFICATION : true ),
						'playground'          => array(
							// Playground's client, loaded only when the screen verifies.
							'client' => add_query_arg( 'ver', $playground_client['version'], plugins_url( 'build/playground-client.js', __DIR__ ) ),
							/**
							 * Filters the WordPress Playground that verifies builds in the
							 * admin's browser: its remote.html runs the throwaway WordPress.
							 * Point it at a self-hosted Playground to keep verification off
							 * playground.wordpress.net.
							 *
							 * @param string $url Default https://playground.wordpress.net.
							 */
							'url'    => esc_url_raw( (string) apply_filters( 'graft_playground_url', 'https://playground.wordpress.net' ) ),
						),
					),
					JSON_HEX_TAG | JSON_HEX_AMP
				) . ';',
				'before'
			);
		}
	);
}
