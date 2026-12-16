<?php
/**
 * A test helper for the end-to-end tests (loaded as a must-use plugin on
 * the e2e site only): makes a customization look as if an earlier Graft
 * had built it, in a UI protocol this one no longer draws (ADR 0019).
 * POST /graft-e2e/v1/outdate {spec} rewrites the protocol of its active
 * version's stored builds and records the earlier protocol as the one the
 * site last drew, as on a site that just updated Graft.
 * POST /graft-e2e/v1/strand {spec} moves its active version back to
 * upgrading and keeps its builds, as a request cut short after saving an
 * upgraded build would leave it.
 */

defined( 'ABSPATH' ) || exit;

add_action(
	'rest_api_init',
	static function (): void {
		register_rest_route(
			'graft-e2e/v1',
			'/outdate',
			array(
				'methods'             => 'POST',
				'permission_callback' => static fn() => current_user_can( 'manage_options' ),
				'callback'            => static function ( WP_REST_Request $request ) {
					$spec_id = (string) $request['spec'];
					$spec    = Graft\get_spec_post( $spec_id );
					$version = $spec ? Graft\get_version_post( $spec_id, (int) get_post_meta( $spec->ID, '_graft_active_version', true ) ) : null;
					if ( ! $version ) {
						return new WP_Error( 'graft_e2e_no_version', 'No active version.', array( 'status' => 404 ) );
					}
					$builds = Graft\stored_builds( $version->ID );
					foreach ( get_object_vars( $builds ) as $entry ) {
						$entry->build->ui->protocol = 'a2ui/v0.9';
					}
					Graft\set_json_meta( $version->ID, '_graft_builds', $builds );
					update_option( 'graft_ui_protocol', 'a2ui/v0.9' );
					return array( 'outdated' => count( get_object_vars( $builds ) ) );
				},
			)
		);
		register_rest_route(
			'graft-e2e/v1',
			'/strand',
			array(
				'methods'             => 'POST',
				'permission_callback' => static fn() => current_user_can( 'manage_options' ),
				'callback'            => static function ( WP_REST_Request $request ) {
					$spec_id = (string) $request['spec'];
					$spec    = Graft\get_spec_post( $spec_id );
					$version = $spec ? Graft\get_version_post( $spec_id, (int) get_post_meta( $spec->ID, '_graft_active_version', true ) ) : null;
					if ( ! $version ) {
						return new WP_Error( 'graft_e2e_no_version', 'No active version.', array( 'status' => 404 ) );
					}
					$record = Graft\transition( $version, 'host_changed' );
					return is_wp_error( $record ) ? $record : array( 'state' => $record['state'] );
				},
			)
		);
	}
);
