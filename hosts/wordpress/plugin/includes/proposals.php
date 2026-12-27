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

const PROPOSAL_POST_TYPE           = 'graft_proposal';
const MAX_OPEN_PROPOSALS_PER_USER  = 10;
const MAX_PROPOSAL_NOTE_LENGTH     = 2000;
const MAX_OPEN_PROPOSALS_QUERY     = 200;
const MAX_RESOLVED_PROPOSALS_QUERY = 50;
const PROPOSAL_LOCK_WAIT_SECONDS   = 10;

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
		'/specs/readable',
		array(
			'methods'             => WP_REST_Server::READABLE,
			'callback'            => static function (): WP_REST_Response {
				return new WP_REST_Response( list_readable_specs() );
			},
			'permission_callback' => __NAMESPACE__ . '\can_author_personal',
		)
	);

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
 * Lists active shared customizations the current user can read for forking
 * or proposing changes. Never exposes builds, grants, or personal specs.
 *
 * @return array<int, array<string, mixed>>
 */
function list_readable_specs(): array {
	$specs    = get_posts(
		array(
			'post_type'        => SPEC_POST_TYPE,
			'post_status'      => 'private',
			'numberposts'      => 200,
			'orderby'          => 'title',
			'order'            => 'ASC',
			'suppress_filters' => true,
		)
	);
	$is_admin = current_user_can( 'manage_options' );
	$user     = wp_get_current_user();
	$out      = array();

	foreach ( $specs as $spec ) {
		$scope = get_json_meta( $spec->ID, '_graft_scope' ) ?? array( 'type' => 'org' );
		if ( 'user' === ( $scope['type'] ?? '' ) ) {
			continue;
		}
		$active = (int) get_post_meta( $spec->ID, '_graft_active_version', true );
		if ( ! $active ) {
			continue;
		}
		$post = get_version_post( $spec->post_name, $active );
		if ( ! $post ) {
			continue;
		}
		$record = version_record( $post );
		if ( 'active' !== $record['state'] ) {
			continue;
		}
		if ( ! $is_admin && ! applies_to_user( $record, $user ) ) {
			continue;
		}
		$out[] = array(
			'spec_id'    => $spec->post_name,
			'version'    => $record['version'],
			'title'      => $record['title'],
			'scope'      => $scope,
			'managed_by' => managed_by( $spec->post_name ),
		);
	}
	return $out;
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
	$scope    = get_json_meta( $spec->ID, '_graft_scope' ) ?? array( 'type' => 'org' );
	$is_admin = current_user_can( 'manage_options' );
	$active   = (int) get_post_meta( $spec->ID, '_graft_active_version', true );
	$post     = $active ? get_version_post( $spec_id, $active ) : null;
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
 * Highest version number stored on a spec, or 0 if none exist.
 *
 * @param WP_Post $spec Spec post.
 * @return int
 */
function latest_version_number( WP_Post $spec ): int {
	$versions = get_version_posts( $spec );
	if ( empty( $versions ) ) {
		return 0;
	}
	return (int) get_post_meta( $versions[0]->ID, '_graft_version', true );
}

/**
 * The version post that promote_spec() would select for a personal spec.
 *
 * @param WP_Post $spec Spec post.
 * @return WP_Post|null
 */
function promotable_version_post( WP_Post $spec ): ?WP_Post {
	$active = (int) get_post_meta( $spec->ID, '_graft_active_version', true );
	$post   = $active ? get_version_post( $spec->post_name, $active ) : null;
	if ( $post ) {
		return $post;
	}
	foreach ( get_version_posts( $spec ) as $candidate ) {
		$state = (string) get_post_meta( $candidate->ID, '_graft_state', true );
		if ( ! in_array( $state, array( 'archived', 'rejected', 'superseded' ), true ) ) {
			return $candidate;
		}
	}
	return null;
}

/**
 * Captures mutable spec and version metadata so a failed promotion-plus-draft
 * acceptance can restore the owner's personal customization intact.
 *
 * @param WP_Post $spec Spec post.
 * @return array<string, mixed>
 */
function snapshot_spec_state( WP_Post $spec ): array {
	$versions = array();
	foreach ( get_version_posts( $spec ) as $version ) {
		$versions[ $version->ID ] = array(
			'state' => (string) get_post_meta( $version->ID, '_graft_state', true ),
			'grant' => get_json_meta( $version->ID, '_graft_grant' ),
		);
	}
	return array(
		'scope'          => get_json_meta( $spec->ID, '_graft_scope' ),
		'active_version' => (int) get_post_meta( $spec->ID, '_graft_active_version', true ),
		'versions'       => $versions,
	);
}

/**
 * Restores a previously captured spec state snapshot.
 *
 * @param WP_Post              $spec     Spec post.
 * @param array<string, mixed> $snapshot Snapshot from snapshot_spec_state().
 */
function restore_spec_state( WP_Post $spec, array $snapshot ): void {
	if ( null !== $snapshot['scope'] ) {
		set_json_meta( $spec->ID, '_graft_scope', $snapshot['scope'] );
	}
	if ( ! empty( $snapshot['active_version'] ) ) {
		update_post_meta( $spec->ID, '_graft_active_version', (int) $snapshot['active_version'] );
	} else {
		delete_post_meta( $spec->ID, '_graft_active_version' );
	}
	foreach ( (array) $snapshot['versions'] as $version_id => $meta ) {
		update_post_meta( (int) $version_id, '_graft_state', (string) $meta['state'] );
		if ( null !== $meta['grant'] ) {
			set_json_meta( (int) $version_id, '_graft_grant', $meta['grant'] );
		} else {
			delete_post_meta( (int) $version_id, '_graft_grant' );
		}
	}
	clear_servable_cache();
}

/**
 * Counts open proposals for a user without loading proposal bodies.
 *
 * @param int $owner Author user id.
 * @return int
 */
function count_open_proposals( int $owner ): int {
	$ids = get_posts(
		array(
			'post_type'        => PROPOSAL_POST_TYPE,
			'post_status'      => 'private',
			'author'           => $owner,
			'fields'           => 'ids',
			'numberposts'      => MAX_OPEN_PROPOSALS_PER_USER + 1,
			'meta_key'         => '_graft_proposal_status',
			'meta_value'       => 'open',
			'suppress_filters' => true,
		)
	);
	return count( $ids );
}

/**
 * Returns the MySQL advisory lock name for an author's proposal quota,
 * scoped to the current database and table prefix (<= 64 chars).
 *
 * @param int $owner Author user id.
 * @return string
 */
function proposal_submit_lock_name( int $owner ): string {
	global $wpdb;
	return 'graft_prop_' . substr( hash( 'sha256', (string) $wpdb->dbname . ':' . (string) $wpdb->prefix . ':' . $owner ), 0, 48 );
}

/**
 * Acquires a connection-scoped MySQL advisory lock for an author's proposal
 * submission so count-and-open cannot race across concurrent requests and
 * the lock can never expire while the request holds its DB connection.
 * On SQLite, single-writer database locking already serializes writes.
 *
 * @param int $owner Author user id.
 * @return bool
 */
function acquire_proposal_submit_lock( int $owner ): bool {
	global $wpdb;
	if ( ! ( $wpdb->dbh instanceof \mysqli ) ) {
		return true;
	}
	$acquired = $wpdb->get_var(
		$wpdb->prepare(
			'SELECT GET_LOCK(%s, %d)',
			proposal_submit_lock_name( $owner ),
			PROPOSAL_LOCK_WAIT_SECONDS
		)
	);
	return '1' === (string) $acquired;
}

/**
 * Releases the connection-scoped MySQL advisory lock for an author.
 *
 * @param int $owner Author user id.
 */
function release_proposal_submit_lock( int $owner ): void {
	global $wpdb;
	if ( ! ( $wpdb->dbh instanceof \mysqli ) ) {
		return;
	}
	$wpdb->get_var(
		$wpdb->prepare(
			'SELECT RELEASE_LOCK(%s)',
			proposal_submit_lock_name( $owner )
		)
	);
}

/**
 * Atomically transitions a pending proposal to 'open' in a single SQL UPDATE
 * only if the author currently has fewer than $limit open proposals.
 * On MySQL, also requires IS_USED_LOCK() = CONNECTION_ID() inside the UPDATE
 * so a silent wpdb reconnect (which drops GET_LOCK) cannot open a proposal.
 *
 * @param int $post_id Proposal post id.
 * @param int $owner   Author user id.
 * @param int $limit   Maximum open proposals allowed.
 * @return bool
 */
function open_proposal_within_limit( int $post_id, int $owner, int $limit ): bool {
	global $wpdb;
	$lock_clause = '';
	$args        = array( $post_id );
	if ( $wpdb->dbh instanceof \mysqli ) {
		$lock_clause = 'AND IS_USED_LOCK(%s) = CONNECTION_ID()';
		$args[]      = proposal_submit_lock_name( $owner );
	}
	$args[]  = PROPOSAL_POST_TYPE;
	$args[]  = $owner;
	$args[]  = $limit;
	$updated = $wpdb->query(
		$wpdb->prepare(
			"UPDATE {$wpdb->postmeta}
			SET meta_value = 'open'
			WHERE post_id = %d
				AND meta_key = '_graft_proposal_status'
				AND meta_value = 'pending'
				{$lock_clause}
				AND (
					SELECT cnt FROM (
						SELECT COUNT(*) AS cnt
						FROM {$wpdb->posts} p
						INNER JOIN {$wpdb->postmeta} pm
							ON pm.post_id = p.ID AND pm.meta_key = '_graft_proposal_status'
						WHERE p.post_type = %s
							AND p.post_status = 'private'
							AND p.post_author = %d
							AND pm.meta_value = 'open'
					) AS graft_open_count
				) < %d",
			...$args
		)
	);
	wp_cache_delete( $post_id, 'post_meta' );
	clean_post_cache( $post_id );
	return 1 === (int) $updated;
}

/**
 * Atomically transitions a proposal's status from 'open' to $target_status.
 * Returns false if another request already claimed or closed the proposal.
 *
 * @param int    $post_id       Proposal post id.
 * @param string $target_status Next status (e.g. 'accepting', 'declined', 'withdrawn').
 * @return bool
 */
function claim_open_proposal( int $post_id, string $target_status ): bool {
	global $wpdb;
	$updated = $wpdb->query(
		$wpdb->prepare(
			"UPDATE {$wpdb->postmeta} SET meta_value = %s WHERE post_id = %d AND meta_key = '_graft_proposal_status' AND meta_value = 'open'",
			$target_status,
			$post_id
		)
	);
	wp_cache_delete( $post_id, 'post_meta' );
	clean_post_cache( $post_id );
	return 1 === (int) $updated;
}

/**
 * Restores a claimed proposal back to 'open' when an acceptance aborts before commit.
 *
 * @param int    $post_id        Proposal post id.
 * @param string $claimed_status Claim status to release.
 */
function release_claimed_proposal( int $post_id, string $claimed_status ): void {
	global $wpdb;
	$wpdb->query(
		$wpdb->prepare(
			"UPDATE {$wpdb->postmeta} SET meta_value = 'open' WHERE post_id = %d AND meta_key = '_graft_proposal_status' AND meta_value = %s",
			$post_id,
			$claimed_status
		)
	);
	wp_cache_delete( $post_id, 'post_meta' );
	clean_post_cache( $post_id );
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
 * Lists proposals with bounded reads: open proposals first (never crowded out
 * by resolved history), followed by the most recent resolved proposals.
 *
 * @param int $owner Only proposals submitted by this user (0 for all).
 * @return array<int, array<string, mixed>>
 */
function list_proposals( int $owner = 0 ): array {
	$base = array(
		'post_type'        => PROPOSAL_POST_TYPE,
		'post_status'      => 'private',
		'orderby'          => 'ID',
		'order'            => 'DESC',
		'suppress_filters' => true,
	);
	if ( $owner > 0 ) {
		$base['author'] = $owner;
	}
	$open = get_posts(
		array_merge(
			$base,
			array(
				'numberposts' => MAX_OPEN_PROPOSALS_QUERY,
				'meta_key'    => '_graft_proposal_status',
				'meta_value'  => 'open',
			)
		)
	);
	$resolved = get_posts(
		array_merge(
			$base,
			array(
				'numberposts' => MAX_RESOLVED_PROPOSALS_QUERY,
				'meta_query'  => array(
					array(
						'key'     => '_graft_proposal_status',
						'value'   => array( 'accepted', 'declined', 'withdrawn' ),
						'compare' => 'IN',
					),
				),
			)
		)
	);
	return array_values( array_map( __NAMESPACE__ . '\proposal_record', array_merge( $open, $resolved ) ) );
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
	if ( '' !== $target_id && '' !== $from_id ) {
		return new WP_Error( 'graft_proposal_invalid_target', __( 'Specify either target_spec_id or from_spec_id, not both.', 'graft' ), array( 'status' => 400 ) );
	}

	$base_version            = 0;
	$base_source             = '';
	$base_permissions        = array();
	$from_version            = 0;
	$from_candidate_version  = 0;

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
	} elseif ( '' !== $from_id ) {
		$changing = policy_allows_changing( $spec_id );
		if ( is_wp_error( $changing ) ) {
			return $changing;
		}
		if ( ! current_user_can( 'manage_options' ) && ! owns_personal( $from_id ) ) {
			return new WP_Error( 'graft_forbidden', __( 'You can only propose your own personal customization for the site.', 'graft' ), array( 'status' => 403 ) );
		}
		$from_spec = get_spec_post( $from_id );
		if ( ! $from_spec ) {
			return new WP_Error( 'graft_not_found', __( 'Source customization not found.', 'graft' ), array( 'status' => 404 ) );
		}
		$from_scope = get_json_meta( $from_spec->ID, '_graft_scope' ) ?? array( 'type' => 'org' );
		if ( 'user' !== ( $from_scope['type'] ?? '' ) ) {
			return new WP_Error( 'graft_not_personal', __( 'This customization is already shared.', 'graft' ), array( 'status' => 400 ) );
		}
		$candidate = promotable_version_post( $from_spec );
		if ( ! $candidate ) {
			return new WP_Error( 'graft_not_found', __( 'No active or pending version to propose.', 'graft' ), array( 'status' => 400 ) );
		}
		$from_version           = latest_version_number( $from_spec );
		$from_candidate_version = (int) get_post_meta( $candidate->ID, '_graft_version', true );
		if ( $from_id !== $spec_id && get_spec_post( $spec_id ) ) {
			return new WP_Error( 'graft_id_in_use', __( 'A customization with this id already exists. Choose a different id or propose an edit to it.', 'graft' ), array( 'status' => 409 ) );
		}
	} else {
		$changing = policy_allows_changing( $spec_id );
		if ( is_wp_error( $changing ) ) {
			return $changing;
		}
		if ( get_spec_post( $spec_id ) ) {
			return new WP_Error( 'graft_id_in_use', __( 'A customization with this id already exists. Propose an edit to it or choose a different id.', 'graft' ), array( 'status' => 409 ) );
		}
	}

	$owner    = get_current_user_id();
	$is_admin = current_user_can( 'manage_options' );
	$locked   = false;
	if ( ! $is_admin ) {
		if ( ! acquire_proposal_submit_lock( $owner ) ) {
			return new WP_Error( 'graft_proposal_busy', __( 'Another proposal submission is already in progress. Try again.', 'graft' ), array( 'status' => 429 ) );
		}
		$locked = true;
	}

	try {
		if ( ! $is_admin && count_open_proposals( $owner ) >= MAX_OPEN_PROPOSALS_PER_USER ) {
			return new WP_Error( 'graft_proposal_limit', __( 'You have too many open proposals waiting for review.', 'graft' ), array( 'status' => 429 ) );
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
		update_post_meta( $post_id, '_graft_proposal_status', $is_admin ? 'open' : 'pending' );
		update_post_meta( $post_id, '_graft_proposal_source', wp_slash( $source ) );
		set_json_meta( $post_id, '_graft_proposal_manifest', $manifest );
		update_post_meta( $post_id, '_graft_proposal_hash', $hash );
		update_post_meta( $post_id, '_graft_proposal_note', wp_slash( $note ) );
		update_post_meta( $post_id, '_graft_proposal_target', $target_id );
		update_post_meta( $post_id, '_graft_proposal_from', $from_id );
		update_post_meta( $post_id, '_graft_proposal_from_version', $from_version );
		update_post_meta( $post_id, '_graft_proposal_from_candidate', $from_candidate_version );
		update_post_meta( $post_id, '_graft_proposal_base_version', $base_version );
		update_post_meta( $post_id, '_graft_proposal_base_source', wp_slash( $base_source ) );
		set_json_meta( $post_id, '_graft_proposal_base_permissions', $base_permissions );
		update_post_meta( $post_id, '_graft_proposal_created_at', gmdate( 'c' ) );

		if ( ! $is_admin && ! open_proposal_within_limit( $post_id, $owner, MAX_OPEN_PROPOSALS_PER_USER ) ) {
			wp_delete_post( $post_id, true );
			return new WP_Error( 'graft_proposal_limit', __( 'You have too many open proposals waiting for review.', 'graft' ), array( 'status' => 429 ) );
		}
	} finally {
		if ( $locked ) {
			release_proposal_submit_lock( $owner );
		}
	}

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
 * Accepts an open proposal as an administrator: creates a fresh ungranted
 * draft version (or promotes the author's reviewed personal customization
 * when proposing it under its own id). The resulting version always requires
 * compile, verification, and separate human approval before going live.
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

	if ( ! claim_open_proposal( $post->ID, 'accepting' ) ) {
		return new WP_Error( 'graft_proposal_closed', __( 'This proposal has already been decided.', 'graft' ), array( 'status' => 409 ) );
	}

	$committed = false;
	try {
		$target_id = (string) ( $record['target_spec_id'] ?? '' );
		$from_id   = (string) ( $record['from_spec_id'] ?? '' );
		$existing  = get_spec_post( $spec_id );
		$scope     = $existing ? ( get_json_meta( $existing->ID, '_graft_scope' ) ?? array( 'type' => 'org' ) ) : array( 'type' => 'org' );

		if ( '' !== $target_id ) {
			if ( ! $existing || $target_id !== $spec_id ) {
				return new WP_Error( 'graft_not_found', __( 'Target customization no longer exists.', 'graft' ), array( 'status' => 404 ) );
			}
			if ( 'user' === ( $scope['type'] ?? '' ) ) {
				return new WP_Error( 'graft_proposal_target_personal', __( 'Cannot accept a shared edit against a personal customization.', 'graft' ), array( 'status' => 409 ) );
			}
			$latest_version = latest_version_number( $existing );
			if ( $latest_version !== (int) $record['base_version'] ) {
				return new WP_Error(
					'graft_proposal_stale',
					__( 'The target customization has newer versions since this proposal was submitted. Review it against the latest version first.', 'graft' ),
					array( 'status' => 409 )
				);
			}
			$version = create_version(
				array(
					'source'        => $record['source'],
					'manifest'      => $manifest,
					'title'         => $record['title'],
					'scope'         => $scope,
					'fresh'         => true,
					'inherit_grant' => false,
				)
			);
		} elseif ( '' !== $from_id && $from_id === $spec_id ) {
			if ( ! $existing || 'user' !== ( $scope['type'] ?? '' ) ) {
				return new WP_Error( 'graft_proposal_stale', __( 'The source personal customization is no longer available to promote.', 'graft' ), array( 'status' => 409 ) );
			}
			$from_version           = (int) get_post_meta( $post->ID, '_graft_proposal_from_version', true );
			$from_candidate_version = (int) get_post_meta( $post->ID, '_graft_proposal_from_candidate', true );
			$candidate              = promotable_version_post( $existing );
			if (
				! $candidate
				|| ( $from_version > 0 && latest_version_number( $existing ) !== $from_version )
				|| ( $from_candidate_version > 0 && (int) get_post_meta( $candidate->ID, '_graft_version', true ) !== $from_candidate_version )
			) {
				return new WP_Error(
					'graft_proposal_stale',
					__( 'The personal customization changed since this proposal was submitted. Ask the author to resubmit.', 'graft' ),
					array( 'status' => 409 )
				);
			}

			$snapshot = snapshot_spec_state( $existing );
			$promoted = promote_spec( $spec_id );
			if ( is_wp_error( $promoted ) ) {
				return $promoted;
			}
			if ( $promoted['hash'] === $record['hash'] ) {
				$version = $promoted;
			} else {
				$version = create_version(
					array(
						'source'        => $record['source'],
						'manifest'      => $manifest,
						'title'         => $record['title'],
						'scope'         => array( 'type' => 'org' ),
						'fresh'         => true,
						'inherit_grant' => false,
					)
				);
				if ( is_wp_error( $version ) ) {
					restore_spec_state( $existing, $snapshot );
					return $version;
				}
				// Archive the unreviewed promoted version so only the proposed version enters approval.
				$promoted_post = get_version_post( $spec_id, (int) $promoted['version'] );
				if ( $promoted_post ) {
					update_post_meta( $promoted_post->ID, '_graft_state', 'archived' );
					clear_servable_cache();
				}
			}
		} else {
			if ( $existing ) {
				return new WP_Error(
					'graft_id_in_use',
					__( 'A customization with this id already exists. Accept an edit proposal against it instead.', 'graft' ),
					array( 'status' => 409 )
				);
			}
			$version = create_version(
				array(
					'source'        => $record['source'],
					'manifest'      => $manifest,
					'title'         => $record['title'],
					'scope'         => array( 'type' => 'org' ),
					'fresh'         => true,
					'inherit_grant' => false,
				)
			);
		}

		if ( is_wp_error( $version ) ) {
			return $version;
		}
		if ( in_array( (string) ( $version['state'] ?? '' ), array( 'rejected', 'archived', 'superseded' ), true ) ) {
			return new WP_Error( 'graft_proposal_unusable_version', __( 'Could not create an actionable draft version for this proposal.', 'graft' ), array( 'status' => 409 ) );
		}

		update_post_meta( $post->ID, '_graft_proposal_status', 'accepted' );
		update_post_meta( $post->ID, '_graft_proposal_decided_by', get_current_user_id() );
		update_post_meta( $post->ID, '_graft_proposal_decided_at', gmdate( 'c' ) );
		update_post_meta( $post->ID, '_graft_proposal_decision_note', wp_slash( substr( $note, 0, MAX_PROPOSAL_NOTE_LENGTH ) ) );
		update_post_meta( $post->ID, '_graft_proposal_created_version', (int) $version['version'] );
		$committed = true;
	} finally {
		if ( ! $committed ) {
			release_claimed_proposal( $post->ID, 'accepting' );
		}
	}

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
	if ( ! claim_open_proposal( $post->ID, 'declined' ) ) {
		return new WP_Error( 'graft_proposal_closed', __( 'This proposal has already been decided.', 'graft' ), array( 'status' => 409 ) );
	}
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
	if ( ! claim_open_proposal( $post->ID, 'withdrawn' ) ) {
		return new WP_Error( 'graft_proposal_closed', __( 'This proposal has already been decided.', 'graft' ), array( 'status' => 409 ) );
	}
	update_post_meta( $post->ID, '_graft_proposal_decided_by', get_current_user_id() );
	update_post_meta( $post->ID, '_graft_proposal_decided_at', gmdate( 'c' ) );

	return proposal_record( get_post( $post->ID ) );
}
