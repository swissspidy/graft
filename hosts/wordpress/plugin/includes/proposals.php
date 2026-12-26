<?php
/**
 * Forking visible specs and proposing spec changes (ADR 0022).
 *
 * Anyone who may author personal customizations can read the Markdown spec
 * of a customization they can see (never another person's personal spec,
 * builds, or grants) and submit a proposal for an administrator to review.
 * Nothing is compiled, served, or granted when a proposal is submitted.
 *
 * @package Graft
 */

namespace Graft;

use WP_Error;
use WP_Post;
use WP_REST_Request;
use WP_REST_Response;
use WP_REST_Server;

defined( 'ABSPATH' ) || exit;

const PROPOSAL_POST_TYPE         = 'graft_proposal';
const MAX_OPEN_PROPOSALS_PER_USER = 10;
const MAX_PROPOSAL_NOTE_LENGTH   = 2000;

/**
 * Registers the private post type for spec proposals.
 */
function register_proposal_post_type(): void {
	register_post_type(
		PROPOSAL_POST_TYPE,
		array(
			'public'       => false,
			'show_ui'      => false,
			'show_in_rest' => false,
			'rewrite'      => false,
			'query_var'    => false,
			'supports'     => array( 'title' ),
			'label'        => __( 'Graft proposals', 'graft' ),
		)
	);
}

/**
 * Registers REST routes for reading visible specs and managing proposals.
 */
function register_proposal_routes(): void {
	$manage = static function (): bool {
		return current_user_can( 'manage_options' );
	};

	register_rest_route(
		REST_NAMESPACE,
		'/specs/(?P<spec_id>[a-z0-9-]+)/spec',
		array(
			'methods'             => WP_REST_Server::READABLE,
			'callback'            => __NAMESPACE__ . '\rest_get_readable_spec',
			'permission_callback' => __NAMESPACE__ . '\can_author_personal',
			'args'                => array(
				'spec_id' => array(
					'type'    => 'string',
					'pattern' => '^[a-z0-9][a-z0-9-]{1,62}$',
				),
			),
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/proposals',
		array(
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => static function (): WP_REST_Response {
					$owner = current_user_can( 'manage_options' ) ? 0 : get_current_user_id();
					return new WP_REST_Response( list_proposals( $owner ) );
				},
				'permission_callback' => __NAMESPACE__ . '\can_author_personal',
			),
			array(
				'methods'             => WP_REST_Server::CREATABLE,
				'callback'            => __NAMESPACE__ . '\rest_create_proposal',
				'permission_callback' => __NAMESPACE__ . '\can_author_personal',
				'args'                => array(
					'source'         => array(
						'type'     => 'string',
						'required' => true,
					),
					'manifest'       => array(
						'type'     => 'object',
						'required' => true,
					),
					'note'           => array(
						'type'     => 'string',
						'required' => true,
					),
					'title'          => array( 'type' => 'string' ),
					'target_spec_id' => array(
						'type'    => 'string',
						'pattern' => '^[a-z0-9][a-z0-9-]{1,62}$',
					),
					'from_spec_id'   => array(
						'type'    => 'string',
						'pattern' => '^[a-z0-9][a-z0-9-]{1,62}$',
					),
				),
			),
		)
	);

	$id_arg = array(
		'id' => array(
			'type'    => 'integer',
			'minimum' => 1,
		),
	);

	register_rest_route(
		REST_NAMESPACE,
		'/proposals/(?P<id>\d+)/accept',
		array(
			'methods'             => WP_REST_Server::CREATABLE,
			'callback'            => static function ( WP_REST_Request $request ) {
				$note = is_string( $request['note'] ) ? trim( $request['note'] ) : '';
				return rest_ensure_response( accept_proposal( (int) $request['id'], $note ) );
			},
			'permission_callback' => $manage,
			'args'                => array_merge(
				$id_arg,
				array(
					'note' => array( 'type' => 'string' ),
				)
			),
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/proposals/(?P<id>\d+)/decline',
		array(
			'methods'             => WP_REST_Server::CREATABLE,
			'callback'            => static function ( WP_REST_Request $request ) {
				$reason = is_string( $request['reason'] ) ? trim( $request['reason'] ) : '';
				return rest_ensure_response( decline_proposal( (int) $request['id'], $reason ) );
			},
			'permission_callback' => $manage,
			'args'                => array_merge(
				$id_arg,
				array(
					'reason' => array( 'type' => 'string' ),
				)
			),
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/proposals/(?P<id>\d+)/withdraw',
		array(
			'methods'             => WP_REST_Server::CREATABLE,
			'callback'            => static function ( WP_REST_Request $request ) {
				return rest_ensure_response( withdraw_proposal( (int) $request['id'] ) );
			},
			'permission_callback' => static function ( WP_REST_Request $request ): bool {
				$post = get_post( (int) $request['id'] );
				if ( ! $post || PROPOSAL_POST_TYPE !== $post->post_type ) {
					return current_user_can( 'manage_options' ) || can_author_personal();
				}
				return current_user_can( 'manage_options' ) || ( (int) $post->post_author === get_current_user_id() && get_current_user_id() > 0 );
			},
			'args'                => $id_arg,
		)
	);
}

/**
 * Returns the readable spec source for a customization the current user is
 * allowed to view (for forking or proposing changes). Never returns builds,
 * grants, or another person's personal customization.
 *
 * @param string $spec_id Spec id.
 * @return array<string, mixed>|WP_Error
 */
function readable_spec_record( string $spec_id ) {
	$spec = get_spec_post( $spec_id );
	if ( ! $spec ) {
		return new WP_Error( 'graft_not_found', __( 'Customization not found.', 'graft' ), array( 'status' => 404 ) );
	}
	$scope   = get_json_meta( $spec->ID, '_graft_scope' ) ?? array( 'type' => 'org' );
	$is_admin = current_user_can( 'manage_options' );
	$active  = (int) get_post_meta( $spec->ID, '_graft_active_version', true );
	$post    = $active ? get_version_post( $spec_id, $active ) : null;
	if ( ! $post && ( $is_admin || owns_personal( $spec_id ) ) ) {
		$versions = get_version_posts( $spec );
		$post     = $versions[0] ?? null;
	}
	if ( ! $post ) {
		return new WP_Error( 'graft_not_found', __( 'Customization not found.', 'graft' ), array( 'status' => 404 ) );
	}
	$record = version_record( $post );
	if ( ! $is_admin ) {
		if ( 'user' === ( $scope['type'] ?? '' ) ) {
			if ( ! owns_personal( $spec_id ) ) {
				return new WP_Error( 'graft_forbidden', __( 'You cannot view this customization.', 'graft' ), array( 'status' => 403 ) );
			}
		} elseif ( 'active' !== $record['state'] || ! applies_to_user( $record, wp_get_current_user() ) ) {
			return new WP_Error( 'graft_forbidden', __( 'You cannot view this customization.', 'graft' ), array( 'status' => 403 ) );
		}
	}

	return array(
		'spec_id'    => $spec_id,
		'version'    => $record['version'],
		'title'      => $record['title'],
		'source'     => $record['source'],
		'manifest'   => $record['manifest'],
		'hash'       => $record['hash'],
		'scope'      => $scope,
		'managed_by' => managed_by( $spec_id ),
	);
}

/**
 * REST callback for GET /graft/v1/specs/<spec_id>/spec.
 *
 * @param WP_REST_Request $request Request.
 * @return WP_REST_Response|WP_Error
 */
function rest_get_readable_spec( WP_REST_Request $request ) {
	return rest_ensure_response( readable_spec_record( (string) $request['spec_id'] ) );
}

/**
 * Formats a proposal post as a REST array.
 *
 * @param WP_Post $post Proposal post.
 * @return array<string, mixed>
 */
function proposal_record( WP_Post $post ): array {
	$manifest    = get_json_meta( $post->ID, '_graft_proposal_manifest' ) ?? array();
	$base_scopes = get_json_meta( $post->ID, '_graft_proposal_base_permissions' );
	$base_scopes = is_array( $base_scopes ) ? array_values( array_map( 'strval', $base_scopes ) ) : array();
	$next_scopes = array_values( array_map( 'strval', (array) ( $manifest['permissions'] ?? array() ) ) );
	$new_scopes  = array_values( array_diff( $next_scopes, $base_scopes ) );
	$author_id   = (int) $post->post_author;
	$author_user = $author_id ? get_userdata( $author_id ) : false;
	$decided_by  = (int) get_post_meta( $post->ID, '_graft_proposal_decided_by', true );
	$decider     = $decided_by ? get_userdata( $decided_by ) : false;
	$created_ver = (int) get_post_meta( $post->ID, '_graft_proposal_created_version', true );
	$target_id   = (string) get_post_meta( $post->ID, '_graft_proposal_target', true );
	$from_id     = (string) get_post_meta( $post->ID, '_graft_proposal_from', true );

	return array(
		'id'               => $post->ID,
		'status'           => (string) ( get_post_meta( $post->ID, '_graft_proposal_status', true ) ?: 'open' ),
		'title'            => (string) $post->post_title,
		'spec_id'          => (string) ( $manifest['id'] ?? '' ),
		'target_spec_id'   => '' !== $target_id ? $target_id : null,
		'from_spec_id'     => '' !== $from_id ? $from_id : null,
		'note'             => (string) get_post_meta( $post->ID, '_graft_proposal_note', true ),
		'source'           => (string) get_post_meta( $post->ID, '_graft_proposal_source', true ),
		'manifest'         => $manifest,
		'hash'             => (string) get_post_meta( $post->ID, '_graft_proposal_hash', true ),
		'base_version'     => (int) get_post_meta( $post->ID, '_graft_proposal_base_version', true ),
		'base_source'      => (string) get_post_meta( $post->ID, '_graft_proposal_base_source', true ),
		'base_permissions' => $base_scopes,
		'new_scopes'       => $new_scopes,
		'author'           => $author_id,
		'author_name'      => $author_user ? $author_user->display_name : '',
		'created_at'       => (string) get_post_meta( $post->ID, '_graft_proposal_created_at', true ),
		'decided_at'       => ( (string) get_post_meta( $post->ID, '_graft_proposal_decided_at', true ) ) ?: null,
		'decided_by'       => $decided_by ?: null,
		'decided_by_name'  => $decider ? $decider->display_name : '',
		'decision_note'    => ( (string) get_post_meta( $post->ID, '_graft_proposal_decision_note', true ) ) ?: null,
		'created_version'  => $created_ver ?: null,
	);
}

/**
 * Lists proposals, newest first.
 *
 * @param int $owner Only proposals submitted by this user (0 for all).
 * @return array<int, array<string, mixed>>
 */
function list_proposals( int $owner = 0 ): array {
	$args = array(
		'post_type'        => PROPOSAL_POST_TYPE,
		'post_status'      => 'private',
		'numberposts'      => -1,
		'orderby'          => 'ID',
		'order'            => 'DESC',
		'suppress_filters' => true,
	);
	if ( $owner > 0 ) {
		$args['author'] = $owner;
	}
	$posts = get_posts( $args );
	return array_values( array_map( __NAMESPACE__ . '\proposal_record', $posts ) );
}

/**
 * Creates a new open spec proposal after validating the spec manifest and
 * site policy. Nothing is compiled, served, or granted.
 *
 * @param array<string, mixed> $args Proposal fields.
 * @return array<string, mixed>|WP_Error
 */
function create_proposal( array $args ) {
	$allowed = policy_allows_authoring();
	if ( is_wp_error( $allowed ) ) {
		return $allowed;
	}

	$source   = (string) ( $args['source'] ?? '' );
	$manifest = $args['manifest'] ?? null;
	$note     = trim( (string) ( $args['note'] ?? '' ) );
	if ( '' === $note ) {
		return new WP_Error( 'graft_proposal_note_required', __( 'Explain what this proposal changes and why.', 'graft' ), array( 'status' => 400 ) );
	}
	if ( strlen( $note ) > MAX_PROPOSAL_NOTE_LENGTH ) {
		return new WP_Error( 'graft_proposal_note_too_long', __( 'The proposal note is too long.', 'graft' ), array( 'status' => 400 ) );
	}
	if ( strlen( $source ) > MAX_SOURCE_LENGTH ) {
		return new WP_Error( 'graft_too_long', __( 'The spec is too long.', 'graft' ), array( 'status' => 400 ) );
	}

	$valid = validate_manifest( $manifest );
	if ( is_wp_error( $valid ) ) {
		return $valid;
	}
	$policy_ok = policy_allows_manifest( $manifest );
	if ( is_wp_error( $policy_ok ) ) {
		return $policy_ok;
	}

	$spec_id   = (string) $manifest['id'];
	$target_id = isset( $args['target_spec_id'] ) && is_string( $args['target_spec_id'] ) ? trim( $args['target_spec_id'] ) : '';
	$from_id   = isset( $args['from_spec_id'] ) && is_string( $args['from_spec_id'] ) ? trim( $args['from_spec_id'] ) : '';

	$base_version     = 0;
	$base_source      = '';
	$base_permissions = array();

	if ( '' !== $target_id ) {
		if ( $target_id !== $spec_id ) {
			return new WP_Error( 'graft_proposal_id_mismatch', __( 'A change proposal must keep the target customization id.', 'graft' ), array( 'status' => 400 ) );
		}
		$changing = policy_allows_changing( $target_id );
		if ( is_wp_error( $changing ) ) {
			return $changing;
		}
		$readable = readable_spec_record( $target_id );
		if ( is_wp_error( $readable ) ) {
			return $readable;
		}
		if ( 'user' === ( $readable['scope']['type'] ?? '' ) ) {
			return new WP_Error( 'graft_proposal_target_personal', __( 'Propose edits against a site-wide customization, or edit your own directly.', 'graft' ), array( 'status' => 400 ) );
		}
		$base_version     = (int) $readable['version'];
		$base_source      = (string) $readable['source'];
		$base_permissions = array_values( array_map( 'strval', (array) ( $readable['manifest']['permissions'] ?? array() ) ) );
	} else {
		$changing = policy_allows_changing( $spec_id );
		if ( is_wp_error( $changing ) ) {
			return $changing;
		}
	}

	if ( '' !== $from_id ) {
		if ( ! current_user_can( 'manage_options' ) && ! owns_personal( $from_id ) ) {
			return new WP_Error( 'graft_forbidden', __( 'You can only propose your own personal customization for the site.', 'graft' ), array( 'status' => 403 ) );
		}
		$from_spec = get_spec_post( $from_id );
		if ( ! $from_spec ) {
			return new WP_Error( 'graft_not_found', __( 'Source customization not found.', 'graft' ), array( 'status' => 404 ) );
		}
	}

	$owner = get_current_user_id();
	if ( ! current_user_can( 'manage_options' ) ) {
		$open = array_filter(
			list_proposals( $owner ),
			static function ( array $item ): bool {
				return 'open' === $item['status'];
			}
		);
		if ( count( $open ) >= MAX_OPEN_PROPOSALS_PER_USER ) {
			return new WP_Error( 'graft_proposal_limit', __( 'You have too many open proposals waiting for review.', 'graft' ), array( 'status' => 429 ) );
		}
	}

	$title   = is_string( $args['title'] ?? null ) && '' !== trim( (string) $args['title'] ) ? trim( (string) $args['title'] ) : $spec_id;
	$post_id = wp_insert_post(
		array(
			'post_type'   => PROPOSAL_POST_TYPE,
			'post_status' => 'private',
			'post_title'  => $title,
			'post_author' => $owner,
		),
		true
	);
	if ( is_wp_error( $post_id ) ) {
		return $post_id;
	}

	$hash = hash_spec( $source );
	update_post_meta( $post_id, '_graft_proposal_status', 'open' );
	update_post_meta( $post_id, '_graft_proposal_source', wp_slash( $source ) );
	set_json_meta( $post_id, '_graft_proposal_manifest', $manifest );
	update_post_meta( $post_id, '_graft_proposal_hash', $hash );
	update_post_meta( $post_id, '_graft_proposal_note', wp_slash( $note ) );
	update_post_meta( $post_id, '_graft_proposal_target', $target_id );
	update_post_meta( $post_id, '_graft_proposal_from', $from_id );
	update_post_meta( $post_id, '_graft_proposal_base_version', $base_version );
	update_post_meta( $post_id, '_graft_proposal_base_source', wp_slash( $base_source ) );
	set_json_meta( $post_id, '_graft_proposal_base_permissions', $base_permissions );
	update_post_meta( $post_id, '_graft_proposal_created_at', gmdate( 'c' ) );

	record_change(
		'proposal_submitted',
		$spec_id,
		$base_version,
		array( 'proposal_id' => $post_id )
	);

	return proposal_record( get_post( $post_id ) );
}

/**
 * REST callback for POST /graft/v1/proposals.
 *
 * @param WP_REST_Request $request Request.
 * @return WP_REST_Response|WP_Error
 */
function rest_create_proposal( WP_REST_Request $request ) {
	$result = create_proposal(
		array(
			'source'         => $request['source'],
			'manifest'       => $request['manifest'],
			'note'           => $request['note'],
			'title'          => $request['title'] ?? null,
			'target_spec_id' => $request['target_spec_id'] ?? null,
			'from_spec_id'   => $request['from_spec_id'] ?? null,
		)
	);
	if ( is_wp_error( $result ) ) {
		return $result;
	}
	return new WP_REST_Response( $result, 201 );
}

/**
 * Accepts an open proposal as an administrator: creates a new site-wide
 * draft version (or promotes the author's personal customization if the
 * proposal targets its own id). The resulting version still goes through
 * Graft's normal compile, verify, and human approval flow.
 *
 * @param int    $proposal_id Proposal post id.
 * @param string $note        Optional decision note.
 * @return array{proposal: array<string, mixed>, version: array<string, mixed>}|WP_Error
 */
function accept_proposal( int $proposal_id, string $note = '' ) {
	$post = get_post( $proposal_id );
	if ( ! $post || PROPOSAL_POST_TYPE !== $post->post_type ) {
		return new WP_Error( 'graft_not_found', __( 'Proposal not found.', 'graft' ), array( 'status' => 404 ) );
	}
	$record = proposal_record( $post );
	if ( 'open' !== $record['status'] ) {
		return new WP_Error( 'graft_proposal_closed', __( 'This proposal has already been decided.', 'graft' ), array( 'status' => 409 ) );
	}
	$manifest = is_array( $record['manifest'] ) ? $record['manifest'] : array();
	$spec_id  = (string) ( $manifest['id'] ?? '' );
	foreach ( array( policy_allows_authoring(), policy_allows_manifest( $manifest ), policy_allows_changing( $spec_id ) ) as $check ) {
		if ( is_wp_error( $check ) ) {
			return $check;
		}
	}

	$existing = get_spec_post( $spec_id );
	$scope    = $existing ? ( get_json_meta( $existing->ID, '_graft_scope' ) ?? array( 'type' => 'org' ) ) : array( 'type' => 'org' );

	// Promoting the proposer's personal customization with the same id: promote first so grants are cleared.
	if ( $existing && 'user' === ( $scope['type'] ?? '' ) && $record['from_spec_id'] === $spec_id ) {
		$promoted = promote_spec( $spec_id );
		if ( is_wp_error( $promoted ) ) {
			return $promoted;
		}
		if ( $promoted['hash'] === $record['hash'] ) {
			$version = $promoted;
		} else {
			$version = create_version(
				array(
					'source'   => $record['source'],
					'manifest' => $manifest,
					'title'    => $record['title'],
					'scope'    => array( 'type' => 'org' ),
				)
			);
		}
	} else {
		$version = create_version(
			array(
				'source'   => $record['source'],
				'manifest' => $manifest,
				'title'    => $record['title'],
				'scope'    => array( 'type' => 'org' ),
			)
		);
	}
	if ( is_wp_error( $version ) ) {
		return $version;
	}

	update_post_meta( $post->ID, '_graft_proposal_status', 'accepted' );
	update_post_meta( $post->ID, '_graft_proposal_decided_by', get_current_user_id() );
	update_post_meta( $post->ID, '_graft_proposal_decided_at', gmdate( 'c' ) );
	update_post_meta( $post->ID, '_graft_proposal_decision_note', wp_slash( substr( $note, 0, MAX_PROPOSAL_NOTE_LENGTH ) ) );
	update_post_meta( $post->ID, '_graft_proposal_created_version', (int) $version['version'] );

	record_change(
		'proposal_accepted',
		$spec_id,
		(int) $version['version'],
		array( 'proposal_id' => $post->ID )
	);

	return array(
		'proposal' => proposal_record( get_post( $post->ID ) ),
		'version'  => $version,
	);
}

/**
 * Declines an open proposal as an administrator.
 *
 * @param int    $proposal_id Proposal post id.
 * @param string $reason      Optional decline reason.
 * @return array<string, mixed>|WP_Error
 */
function decline_proposal( int $proposal_id, string $reason = '' ) {
	$post = get_post( $proposal_id );
	if ( ! $post || PROPOSAL_POST_TYPE !== $post->post_type ) {
		return new WP_Error( 'graft_not_found', __( 'Proposal not found.', 'graft' ), array( 'status' => 404 ) );
	}
	$record = proposal_record( $post );
	if ( 'open' !== $record['status'] ) {
		return new WP_Error( 'graft_proposal_closed', __( 'This proposal has already been decided.', 'graft' ), array( 'status' => 409 ) );
	}
	update_post_meta( $post->ID, '_graft_proposal_status', 'declined' );
	update_post_meta( $post->ID, '_graft_proposal_decided_by', get_current_user_id() );
	update_post_meta( $post->ID, '_graft_proposal_decided_at', gmdate( 'c' ) );
	update_post_meta( $post->ID, '_graft_proposal_decision_note', wp_slash( substr( $reason, 0, MAX_PROPOSAL_NOTE_LENGTH ) ) );

	record_change(
		'proposal_declined',
		(string) $record['spec_id'],
		(int) $record['base_version'],
		array( 'proposal_id' => $post->ID )
	);

	return proposal_record( get_post( $post->ID ) );
}

/**
 * Withdraws an open proposal by its author (or an administrator).
 *
 * @param int $proposal_id Proposal post id.
 * @return array<string, mixed>|WP_Error
 */
function withdraw_proposal( int $proposal_id ) {
	$post = get_post( $proposal_id );
	if ( ! $post || PROPOSAL_POST_TYPE !== $post->post_type ) {
		return new WP_Error( 'graft_not_found', __( 'Proposal not found.', 'graft' ), array( 'status' => 404 ) );
	}
	if ( ! current_user_can( 'manage_options' ) && (int) $post->post_author !== get_current_user_id() ) {
		return new WP_Error( 'graft_forbidden', __( 'You cannot withdraw this proposal.', 'graft' ), array( 'status' => 403 ) );
	}
	$record = proposal_record( $post );
	if ( 'open' !== $record['status'] ) {
		return new WP_Error( 'graft_proposal_closed', __( 'This proposal has already been decided.', 'graft' ), array( 'status' => 409 ) );
	}
	update_post_meta( $post->ID, '_graft_proposal_status', 'withdrawn' );
	update_post_meta( $post->ID, '_graft_proposal_decided_by', get_current_user_id() );
	update_post_meta( $post->ID, '_graft_proposal_decided_at', gmdate( 'c' ) );

	return proposal_record( get_post( $post->ID ) );
}
