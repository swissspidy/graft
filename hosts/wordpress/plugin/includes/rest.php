<?php
/**
 * REST API: spec management and the capability gateway.
 *
 * @package Graft
 */

namespace Graft;

use WP_Error;
use WP_REST_Request;
use WP_REST_Response;
use WP_REST_Server;

const REST_NAMESPACE = 'graft/v1';

/**
 * Registers the routes.
 */
function register_routes(): void {
	$manage = static function (): bool {
		return current_user_can( 'manage_options' );
	};
	$version_args = array(
		'spec_id' => array(
			'type'    => 'string',
			'pattern' => '^[a-z0-9][a-z0-9-]{1,62}$',
		),
		'version' => array(
			'type'    => 'integer',
			'minimum' => 1,
		),
	);

	register_rest_route(
		REST_NAMESPACE,
		'/specs',
		array(
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => static function (): WP_REST_Response {
					// People who are not administrators see the customizations they wrote for themselves.
					return new WP_REST_Response( list_specs( true, current_user_can( 'manage_options' ) ? 0 : get_current_user_id() ) );
				},
				'permission_callback' => __NAMESPACE__ . '\\can_author_personal',
			),
			array(
				'methods'             => WP_REST_Server::CREATABLE,
				'callback'            => __NAMESPACE__ . '\rest_create_version',
				'permission_callback' => static function ( WP_REST_Request $request ): bool {
					$scope = $request['scope']['type'] ?? 'org';
					return 'user' === $scope ? can_author_personal() : current_user_can( 'manage_options' );
				},
				'args'                => array(
					'source'   => array(
						'type'     => 'string',
						'required' => true,
					),
					'manifest' => array(
						'type'     => 'object',
						'required' => true,
					),
					'title'    => array( 'type' => 'string' ),
					'scope'    => array( 'type' => 'object' ),
					'imported' => array(
						'type'    => 'boolean',
						'default' => false,
					),
				),
			),
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/specs/(?P<spec_id>[a-z0-9-]+)/export',
		array(
			'methods'             => WP_REST_Server::READABLE,
			'callback'            => static function ( WP_REST_Request $request ) {
				$version = $request->has_param( 'version' ) ? (int) $request['version'] : null;
				return rest_ensure_response( export_bundle( (string) $request['spec_id'], $version ) );
			},
			'permission_callback' => static fn( WP_REST_Request $request ): bool => current_user_can( 'manage_options' ) || owns_personal( (string) $request['spec_id'] ),
			'args'                => array(
				'spec_id' => $version_args['spec_id'],
				'version' => array(
					'type'    => 'integer',
					'minimum' => 1,
				),
			),
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/specs/(?P<spec_id>[a-z0-9-]+)/promote',
		array(
			'methods'             => WP_REST_Server::CREATABLE,
			'callback'            => static function ( WP_REST_Request $request ) {
				return rest_ensure_response( promote_spec( (string) $request['spec_id'] ) );
			},
			'permission_callback' => $manage,
			'args'                => array(
				'spec_id' => $version_args['spec_id'],
			),
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/audit',
		array(
			'methods'             => WP_REST_Server::READABLE,
			'callback'            => static fn() => new WP_REST_Response( audit_log() ),
			'permission_callback' => $manage,
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/surface',
		array(
			'methods'             => WP_REST_Server::READABLE,
			'callback'            => static function () {
				$surface = current_surface();
				return new WP_REST_Response(
					array(
						'hash'        => $surface['hash'] ?? null,
						'hostVersion' => $GLOBALS['wp_version'],
						'fingerprint' => host_fingerprint(),
					)
				);
			},
			'permission_callback' => $manage,
		)
	);

	// The host half of this site's surface, for assembling a site surface in
	// the browser (see store_site_surface()).
	register_rest_route(
		REST_NAMESPACE,
		'/host-surface',
		array(
			'methods'             => WP_REST_Server::READABLE,
			'callback'            => static function () {
				$dump                = host_surface();
				$dump['fingerprint'] = host_fingerprint( $dump );
				return new WP_REST_Response( $dump );
			},
			'permission_callback' => $manage,
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/surfaces',
		array(
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => static function () {
					return new WP_REST_Response( site_surfaces() );
				},
				'permission_callback' => $manage,
			),
			array(
				'methods'             => WP_REST_Server::CREATABLE,
				'callback'            => static function ( WP_REST_Request $request ) {
					$body        = json_decode( $request->get_body() );
					$raw_surface = is_object( $body ) && isset( $body->surface ) && is_object( $body->surface ) ? $body->surface : null;
					$stored      = store_site_surface( $request['surface'], $raw_surface );
					if ( is_wp_error( $stored ) ) {
						return $stored;
					}
					check_surface_change();
					return new WP_REST_Response( array( 'hash' => $stored['hash'] ), 201 );
				},
				'permission_callback' => $manage,
				'args'                => array(
					'surface' => array(
						'type'     => 'object',
						'required' => true,
					),
				),
			),
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/surfaces/(?P<hash>sha256:[0-9a-f]{64})',
		array(
			'methods'             => WP_REST_Server::READABLE,
			'callback'            => static function ( WP_REST_Request $request ) {
				$surface = surface_snapshot_object( (string) $request['hash'] );
				return $surface ? new WP_REST_Response( $surface ) : new WP_Error( 'graft_unknown_surface', __( 'No such surface.', 'graft' ), array( 'status' => 404 ) );
			},
			'permission_callback' => $manage,
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/specs/(?P<spec_id>[a-z0-9-]+)/versions/(?P<version>\d+)/builds',
		array(
			'methods'             => WP_REST_Server::CREATABLE,
			'callback'            => static function ( WP_REST_Request $request ) {
				// The build as sent, so empty objects stay objects (see stored_builds()).
				$body  = json_decode( $request->get_body() );
				$build = is_object( $body ) && isset( $body->build ) && is_object( $body->build ) ? $body->build : $request['build'];
				if ( ! is_array( $build ) && ! is_object( $build ) ) {
					return new WP_Error( 'graft_invalid_build', __( 'Missing build.', 'graft' ), array( 'status' => 400 ) );
				}
				$verification = is_array( $request['verification'] ) ? $request['verification'] : null;
				if ( ! current_user_can( 'manage_options' ) ) {
					// Someone's own customization: only with checks that passed, and marked as verified by its author.
					if ( empty( $verification['passed'] ) ) {
						return new WP_Error( 'graft_unverified', __( 'Your customization can only be saved once its checks pass.', 'graft' ), array( 'status' => 400 ) );
					}
					$verification['runner'] = 'author';
				}
				// Only the bundle installer marks a build as its maintainer's.
				if ( is_array( $verification ) && 'managed' === ( $verification['runner'] ?? null ) ) {
					unset( $verification['runner'] );
				}
				// A managed customization can be carried over to a surface it has no build for (an upgrade
				// on this site), and a build made on this site can be replaced. The build its maintainer
				// shipped for a surface is not replaced from here (ADR 0019).
				$hash     = (string) ( is_object( $build ) ? ( $build->surface->hash ?? '' ) : ( $build['surface']['hash'] ?? '' ) );
				$version  = get_version_post( $request['spec_id'], (int) $request['version'] );
				$occupant = $version ? ( version_record( $version )['builds'][ $hash ] ?? null ) : null;
				if ( null !== $occupant && 'managed' === ( $occupant['verification']['runner'] ?? null ) ) {
					$allowed = policy_allows_changing( $request['spec_id'] );
					if ( is_wp_error( $allowed ) ) {
						return $allowed;
					}
				}
				return rest_ensure_response( attach_build( $request['spec_id'], (int) $request['version'], $build, $verification ) );
			},
			'permission_callback' => static fn( WP_REST_Request $request ): bool => current_user_can( 'manage_options' ) || ( can_author_personal() && owns_personal( (string) $request['spec_id'] ) ),
			'args'                => array_merge(
				$version_args,
				array(
					'build'        => array(
						'type'     => 'object',
						'required' => true,
					),
					'verification' => array( 'type' => array( 'object', 'null' ) ),
				)
			),
		)
	);

	foreach ( array( 'approve', 'decline', 'archive', 'upgrade_failed', 'retry' ) as $event ) {
		register_rest_route(
			REST_NAMESPACE,
			'/specs/(?P<spec_id>[a-z0-9-]+)/versions/(?P<version>\d+)/' . $event,
			array(
				'methods'             => WP_REST_Server::CREATABLE,
				'callback'            => static function ( WP_REST_Request $request ) use ( $event ) {
					$allowed = policy_allows_changing( $request['spec_id'] );
					if ( is_wp_error( $allowed ) ) {
						return $allowed;
					}
					if ( 'approve' === $event ) {
						$allowed = policy_allows_version( $request['spec_id'], (int) $request['version'] );
						if ( is_wp_error( $allowed ) ) {
							return $allowed;
						}
					}
					$result = 'approve' === $event
						? approve_version( $request['spec_id'], (int) $request['version'] )
						: apply_event( $request['spec_id'], (int) $request['version'], $event );
					return rest_ensure_response( $result );
				},
				// People may take down what they wrote for themselves; everything else is an administrator's.
				'permission_callback' => 'archive' === $event
					? static fn( WP_REST_Request $request ): bool => current_user_can( 'manage_options' ) || owns_personal( (string) $request['spec_id'] )
					: $manage,
				'args'                => $version_args,
			)
		);
	}

	register_rest_route(
		REST_NAMESPACE,
		'/call',
		array(
			'methods'             => WP_REST_Server::CREATABLE,
			'callback'            => __NAMESPACE__ . '\rest_call',
			'permission_callback' => 'is_user_logged_in',
			'args'                => array(
				// Bounded: a refused call is written to the audit log as sent.
				'spec'       => array(
					'type'      => 'string',
					'required'  => true,
					'maxLength' => 63,
					'pattern'   => '^[a-z0-9][a-z0-9-]*$',
				),
				'capability' => array(
					'type'      => 'string',
					'required'  => true,
					'maxLength' => 100,
					'pattern'   => '^[A-Za-z0-9_.:/-]+$',
				),
				'input'      => array(
					'type' => array( 'object', 'array', 'string', 'number', 'integer', 'boolean', 'null' ),
				),
			),
		)
	);
}

/**
 * POST /specs: stores a new spec version.
 *
 * @param WP_REST_Request $request Request.
 * @return WP_REST_Response|WP_Error
 */
function rest_create_version( WP_REST_Request $request ) {
	$manifest = is_array( $request['manifest'] ) ? $request['manifest'] : array();
	$imported = (bool) $request['imported'];
	$checks   = array(
		$imported ? policy_allows_imports() : policy_allows_authoring(),
		policy_allows_manifest( $manifest ),
		policy_allows_changing( (string) ( $manifest['id'] ?? '' ) ),
	);
	foreach ( $checks as $allowed ) {
		if ( is_wp_error( $allowed ) ) {
			return $allowed;
		}
	}
	$args = array(
		'source'   => $request['source'],
		'manifest' => $request['manifest'],
		'title'    => $request['title'] ?? null,
		'scope'    => $request['scope'] ?? array( 'type' => 'org' ),
		'imported' => $imported,
	);
	$record = create_version( array_filter( $args, static fn( $value ) => null !== $value ) );
	if ( is_wp_error( $record ) ) {
		return $record;
	}
	return new WP_REST_Response( $record, 201 );
}

/**
 * The capability gateway. Every call a rendered build makes comes through
 * here and is checked, in order: the spec serves the current user, the
 * capability is one the build uses, and the approved grant covers the
 * capability's scopes. Only then does the ability run, with its own
 * permission check on top.
 *
 * @param WP_REST_Request $request Request.
 * @return WP_REST_Response|WP_Error
 */
function rest_call( WP_REST_Request $request ) {
	$spec_id    = (string) $request['spec'];
	$capability = (string) $request['capability'];
	$servable   = servable_specs();
	if ( ! isset( $servable[ $spec_id ] ) ) {
		return audit_refusal( $spec_id, $capability, new WP_Error( 'graft_spec_unavailable', __( 'This customization is not available to you.', 'graft' ), array( 'status' => 403 ) ) );
	}
	$record = $servable[ $spec_id ]['record'];
	$build  = $servable[ $spec_id ]['build'];
	if ( ! in_array( $capability, $build['refs']['capabilities'] ?? array(), true ) ) {
		return audit_refusal( $spec_id, $capability, new WP_Error( 'graft_capability_not_in_build', __( 'This customization does not use that capability.', 'graft' ), array( 'status' => 403 ) ) );
	}
	$map = surface_capability_map();
	if ( ! isset( $map[ $capability ] ) || ! grant_covers( $record['grant'], $map[ $capability ]['scopes'] ) ) {
		return audit_refusal( $spec_id, $capability, new WP_Error( 'graft_not_granted', __( 'This customization has not been granted that permission.', 'graft' ), array( 'status' => 403 ) ) );
	}
	// A policy tightened after approval applies at once; the maintainer's own customizations are exempt.
	$allowed = null === managed_by( $spec_id ) ? policy_allows_scopes( $map[ $capability ]['scopes'] ) : true;
	if ( is_wp_error( $allowed ) ) {
		return audit_refusal( $spec_id, $capability, $allowed );
	}
	$ability = wp_get_ability( $map[ $capability ]['ability'] );
	if ( ! $ability ) {
		return new WP_Error( 'graft_capability_unavailable', __( 'That capability is not available on this site.', 'graft' ), array( 'status' => 501 ) );
	}
	$input  = $request->has_param( 'input' ) ? $request['input'] : null;
	$result = $ability->execute( $input );
	if ( is_wp_error( $result ) ) {
		$status = 'ability_invalid_permissions' === $result->get_error_code() ? 403 : 400;
		$result->add_data( array( 'status' => $status ) );
		return $result;
	}
	return new WP_REST_Response( $result );
}

/**
 * Records a call the gateway refused: a customization asked for something
 * it did not declare, or was not granted. Keeps the latest 100 refusals for
 * administrators (GET graft/v1/audit) and fires graft_gateway_refused for
 * site logging.
 *
 * Triggers' refusals are logged here too, with the trigger (ADR 0010).
 *
 * @param string               $spec_id    Spec the call named.
 * @param string               $capability Capability it asked for.
 * @param WP_Error             $error      The refusal.
 * @param array<string, mixed> $context    More about the call, e.g. the trigger that made it.
 * @return WP_Error The same refusal.
 */
function audit_refusal( string $spec_id, string $capability, WP_Error $error, array $context = array() ): WP_Error {
	$entry   = array_merge(
		array(
			'time'       => gmdate( 'c' ),
			'user'       => get_current_user_id(),
			'spec'       => substr( $spec_id, 0, 63 ),
			'capability' => substr( $capability, 0, 100 ),
			'code'       => $error->get_error_code(),
		),
		$context
	);
	$log     = audit_log();
	$log[]   = $entry;
	$trimmed = array_slice( $log, -100 );
	update_option( 'graft_audit_log', $trimmed, false );
	/**
	 * Fires when the capability gateway refuses a call.
	 *
	 * @param array<string, mixed> $entry The refusal: time, user, spec, capability, code, and trigger for a trigger's call.
	 */
	do_action( 'graft_gateway_refused', $entry );
	return $error;
}

/**
 * The gateway's latest refusals, oldest first.
 *
 * @return array<int, array<string, mixed>>
 */
function audit_log(): array {
	$log = get_option( 'graft_audit_log', array() );
	return is_array( $log ) ? array_values( $log ) : array();
}
