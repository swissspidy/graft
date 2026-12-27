<?php
/**
 * Spec store: specs and their versions as private post types.
 *
 * A `graft_spec` post (post_name = spec id) holds who the spec applies to
 * and which version is active. Each `graft_spec_version` child post is one
 * immutable version: its source, manifest, grant, lifecycle state and the
 * builds for it keyed by surface hash. One site is one tenant.
 *
 * The manifest is parsed from the source by the TypeScript core before it
 * reaches the server (PHP has no YAML parser). It is authoritative for
 * enforcement: grants are approved from the manifest's permissions and the
 * build's computed scopes, never from the prose.
 *
 * @package Graft
 */

namespace Graft;

use WP_Error;
use WP_Post;

const SPEC_POST_TYPE    = 'graft_spec';
const VERSION_POST_TYPE = 'graft_spec_version';

/** The UI protocol the renderer (`build/a2ui.js`) draws. A build in any other is refused, however it was verified. */
const UI_PROTOCOL = 'a2ui/v1.0';

/**
 * Registers the post types.
 */
function register_post_types(): void {
	$args = array(
		'public'       => false,
		'show_ui'      => false,
		'show_in_rest' => false,
		'rewrite'      => false,
		'query_var'    => false,
		'supports'     => array( 'title' ),
	);
	register_post_type( SPEC_POST_TYPE, array_merge( $args, array( 'label' => __( 'Graft specs', 'graft' ) ) ) );
	register_post_type( VERSION_POST_TYPE, array_merge( $args, array( 'label' => __( 'Graft spec versions', 'graft' ) ) ) );
}

/**
 * Normalizes a spec file the same way the TypeScript core does before
 * hashing: no BOM, LF line endings, no trailing whitespace, one final
 * newline.
 *
 * @param string $source Spec file.
 * @return string
 */
function normalize_spec_source( string $source ): string {
	$bom    = preg_replace( '/^\x{FEFF}/u', '', $source );
	$source = str_replace( array( "\r\n", "\r" ), "\n", null === $bom ? $source : $bom );
	// What JavaScript's trimEnd() strips, so both sides hash a spec alike (rtrim() knows no Unicode spaces).
	$trim  = static function ( string $text ): string {
		$trimmed = preg_replace( '/[\s\x{00A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]+$/u', '', $text );
		// Not UTF-8: nothing the core could have hashed either; fall back to plain whitespace.
		return null === $trimmed ? rtrim( $text, " \t\n\r\v\f" ) : $trimmed;
	};
	$lines = array_map( $trim, explode( "\n", $source ) );
	return $trim( implode( "\n", $lines ) ) . "\n";
}

/**
 * Content hash of a spec file, matching hashSpec() in the core.
 *
 * @param string $source Spec file.
 * @return string
 */
function hash_spec( string $source ): string {
	return 'sha256:' . hash( 'sha256', normalize_spec_source( $source ) );
}

/**
 * Reads a JSON meta value.
 *
 * @param int    $post_id Post id.
 * @param string $key     Meta key.
 * @return mixed
 */
function get_json_meta( int $post_id, string $key ) {
	$value = get_post_meta( $post_id, $key, true );
	return is_string( $value ) && '' !== $value ? json_decode( $value, true ) : null;
}

/**
 * The builds of a version as stored, with JSON objects kept as objects
 * (empty ones included), for output: decoding into PHP arrays would turn
 * an empty object such as `"data": {}` into `[]`, and the build would no
 * longer validate.
 *
 * @param int $post_id Version post id.
 * @return object Surface hash => { build, verification, attached }.
 */
function stored_builds( int $post_id ): object {
	$value  = get_post_meta( $post_id, '_graft_builds', true );
	$builds = is_string( $value ) && '' !== $value ? json_decode( $value ) : null;
	return is_object( $builds ) ? $builds : new \stdClass();
}

/**
 * Writes a JSON meta value.
 *
 * @param int    $post_id Post id.
 * @param string $key     Meta key.
 * @param mixed  $value   Value.
 */
function set_json_meta( int $post_id, string $key, $value ): void {
	update_post_meta( $post_id, $key, wp_slash( (string) wp_json_encode( $value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE ) ) );
}

/**
 * The spec post for an id.
 *
 * @param string $spec_id Spec id.
 * @return WP_Post|null
 */
function get_spec_post( string $spec_id ): ?WP_Post {
	$posts = get_posts(
		array(
			'post_type'        => SPEC_POST_TYPE,
			'name'             => $spec_id,
			'post_status'      => 'private',
			'numberposts'      => 1,
			'suppress_filters' => true,
		)
	);
	return $posts[0] ?? null;
}

/**
 * The version post for a spec id and version number.
 *
 * @param string $spec_id Spec id.
 * @param int    $version Version number.
 * @return WP_Post|null
 */
function get_version_post( string $spec_id, int $version ): ?WP_Post {
	$spec = get_spec_post( $spec_id );
	if ( ! $spec ) {
		return null;
	}
	$posts = get_posts(
		array(
			'post_type'        => VERSION_POST_TYPE,
			'post_parent'      => $spec->ID,
			'post_status'      => 'private',
			'numberposts'      => 1,
			'meta_key'         => '_graft_version', // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key
			'meta_value'       => (string) $version, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_value
			'suppress_filters' => true,
		)
	);
	return $posts[0] ?? null;
}

/**
 * All versions of a spec, newest first.
 *
 * @param WP_Post $spec Spec post.
 * @return WP_Post[]
 */
function get_version_posts( WP_Post $spec ): array {
	return get_posts(
		array(
			'post_type'        => VERSION_POST_TYPE,
			'post_parent'      => $spec->ID,
			'post_status'      => 'private',
			'numberposts'      => -1,
			'orderby'          => 'meta_value_num',
			'meta_key'         => '_graft_version', // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key
			'order'            => 'DESC',
			'suppress_filters' => true,
		)
	);
}

/** Longest spec source accepted, in bytes. */
const MAX_SOURCE_LENGTH = 20000;

/** Per-user limits for people who are not administrators. */
const MAX_SPECS_PER_USER    = 10;
const MAX_VERSIONS_PER_SPEC = 25;

/**
 * Validates a mount (a spec manifest's or a build's) against its slot's
 * option schema, server side.
 *
 * @param mixed $mount Mount: { slot, ...options }.
 * @return true|WP_Error
 */
function validate_mount( $mount ) {
	$slots = surface_slots();
	$slot  = is_array( $mount ) ? (string) ( $mount['slot'] ?? '' ) : '';
	if ( ! isset( $slots[ $slot ] ) ) {
		return new WP_Error( 'graft_invalid_mount', __( 'Unknown slot.', 'graft' ), array( 'status' => 400 ) );
	}
	$options = $mount;
	unset( $options['slot'] );
	if ( isset( $slots[ $slot ]['options'] ) ) {
		$valid = rest_validate_value_from_schema( $options, $slots[ $slot ]['options'], 'mount' );
		if ( is_wp_error( $valid ) ) {
			return new WP_Error( 'graft_invalid_mount', $valid->get_error_message(), array( 'status' => 400 ) );
		}
	}
	return true;
}

/**
 * Every scope a build needs: the scopes it declares plus those the host's
 * capability map requires for each capability it calls. Computed on the
 * server so a build cannot understate what it needs.
 *
 * @param array<string, mixed> $build Build.
 * @return string[]
 */
function build_scopes( array $build ): array {
	$scopes = is_array( $build['refs']['scopes'] ?? null ) ? $build['refs']['scopes'] : array();
	$map    = surface_capability_map();
	foreach ( (array) ( $build['refs']['capabilities'] ?? array() ) as $capability ) {
		$scopes = array_merge( $scopes, $map[ $capability ]['scopes'] ?? array() );
	}
	return array_values( array_unique( $scopes ) );
}

/**
 * Validates a manifest against the current surface (phase two of spec
 * validation, done again server side because the manifest comes from the
 * client).
 *
 * @param mixed $manifest Manifest.
 * @return true|WP_Error
 */
function validate_manifest( $manifest ) {
	$error = static function ( string $message ) {
		return new WP_Error( 'graft_invalid_manifest', $message, array( 'status' => 400 ) );
	};
	if ( ! is_array( $manifest ) ) {
		return $error( __( 'The manifest must be an object.', 'graft' ) );
	}
	if ( 1 !== ( $manifest['graft'] ?? null ) ) {
		return $error( __( 'Unsupported spec format.', 'graft' ) );
	}
	if ( ! is_string( $manifest['id'] ?? null ) || ! preg_match( '/^[a-z0-9][a-z0-9-]{1,62}$/D', $manifest['id'] ) ) {
		return $error( __( 'Invalid spec id.', 'graft' ) );
	}
	if ( 'wordpress' !== ( $manifest['host'] ?? null ) ) {
		return $error( __( 'The spec is not for WordPress.', 'graft' ) );
	}
	$mount = validate_mount( $manifest['mount'] ?? null );
	if ( is_wp_error( $mount ) ) {
		return $mount;
	}
	$scopes = surface_scopes();
	if ( ! isset( $manifest['permissions'] ) || ! is_array( $manifest['permissions'] ) ) {
		return $error( __( 'Missing permissions.', 'graft' ) );
	}
	foreach ( $manifest['permissions'] as $scope ) {
		if ( ! is_string( $scope ) || ! isset( $scopes[ $scope ] ) ) {
			return $error( __( 'Unknown permission scope.', 'graft' ) );
		}
	}
	$roles = array_keys( wp_roles()->roles );
	foreach ( $manifest['audience'] ?? array() as $audience ) {
		if ( ! in_array( $audience, $roles, true ) ) {
			return $error( __( 'Unknown audience.', 'graft' ) );
		}
	}
	return validate_manifest_triggers( $manifest['triggers'] ?? array(), $error );
}

/**
 * Validates a manifest's triggers against what the site runs (ADR 0010).
 *
 * @param mixed    $triggers Triggers by id.
 * @param callable $error    Makes the error.
 * @return true|WP_Error
 */
function validate_manifest_triggers( $triggers, callable $error ) {
	if ( array() === $triggers ) {
		return true;
	}
	$host = surface_triggers();
	if ( ! is_array( $triggers ) || null === $host ) {
		return $error( __( 'This site runs no triggers.', 'graft' ) );
	}
	$scopes = surface_scopes();
	foreach ( $triggers as $id => $trigger ) {
		if ( ! preg_match( '/^[a-z][a-z0-9-]{0,40}$/D', (string) $id ) || ! is_array( $trigger ) || isset( $trigger['schedule'] ) === isset( $trigger['event'] ) ) {
			return $error( __( 'Invalid trigger.', 'graft' ) );
		}
		if ( isset( $trigger['event'] ) && ! isset( $host['events'][ $trigger['event'] ] ) ) {
			return $error( __( 'Unknown trigger event.', 'graft' ) );
		}
		if ( isset( $trigger['schedule'] ) && schedule_seconds( (array) $trigger['schedule'] ) < $host['minInterval'] ) {
			return $error( __( 'The trigger runs too often.', 'graft' ) );
		}
		if ( ! is_array( $trigger['permissions'] ?? null ) || array() === $trigger['permissions'] ) {
			return $error( __( 'Missing trigger permissions.', 'graft' ) );
		}
		foreach ( $trigger['permissions'] as $scope ) {
			if ( ! is_string( $scope ) || ! isset( $scopes[ $scope ] ) ) {
				return $error( __( 'Unknown permission scope.', 'graft' ) );
			}
		}
		if ( isset( $trigger['limit'] ) && ( ! is_int( $trigger['limit'] ) || $trigger['limit'] < 1 || $trigger['limit'] > $host['maxPerRun'] ) ) {
			return $error( __( 'Invalid trigger limit.', 'graft' ) );
		}
	}
	return true;
}

/**
 * Stores a new version of a spec. Saving the same content as the latest
 * version returns that version instead of creating a new one.
 *
 * @param array<string, mixed> $args {
 *     @type string               $source   Spec file.
 *     @type array<string, mixed> $manifest Frontmatter as parsed by the core.
 *     @type string               $title    Spec title.
 *     @type array<string, mixed> $scope    { type: org|team|user, role?: string }. Default org.
 *     @type int                  $owner    Owner user id. Default current user.
 *     @type bool                 $system        Created by the plugin itself (managed customizations):
 *                                               no user limits apply. Never set from a request.
 *     @type bool                 $fresh         Always create a new draft version even if the latest
 *                                               version has the same hash. Never set from a request.
 *     @type bool                 $inherit_grant Whether the new version inherits the active version's
 *                                               grant. Default true. Never set from a request.
 * }
 * @return array<string, mixed>|WP_Error Version record.
 */
function create_version( array $args ) {
	$source   = (string) ( $args['source'] ?? '' );
	$manifest = $args['manifest'] ?? null;
	$valid    = validate_manifest( $manifest );
	if ( is_wp_error( $valid ) ) {
		return $valid;
	}
	$scope = $args['scope'] ?? array( 'type' => 'org' );
	if ( ! in_array( $scope['type'] ?? '', array( 'org', 'team', 'user' ), true ) || ( 'team' === $scope['type'] && ! isset( wp_roles()->roles[ $scope['role'] ?? '' ] ) ) ) {
		return new WP_Error( 'graft_invalid_scope', __( 'Invalid scope.', 'graft' ), array( 'status' => 400 ) );
	}
	if ( strlen( $source ) > MAX_SOURCE_LENGTH ) {
		return new WP_Error( 'graft_too_long', __( 'The spec is too long.', 'graft' ), array( 'status' => 400 ) );
	}
	$owner   = (int) ( $args['owner'] ?? get_current_user_id() );
	$spec_id = $manifest['id'];
	$hash    = hash_spec( $source );
	$admin   = ! empty( $args['system'] ) || current_user_can( 'manage_options' );

	$spec = get_spec_post( $spec_id );
	if ( $spec ) {
		// Only administrators may add versions to shared specs; people may
		// only add versions to their own personal ones. The stored scope
		// decides, never the scope in the request.
		$stored = get_json_meta( $spec->ID, '_graft_scope' );
		$mine   = 'user' === ( $stored['type'] ?? '' ) && (int) $spec->post_author === get_current_user_id();
		if ( ! $admin && ! $mine ) {
			return new WP_Error( 'graft_forbidden', __( 'This customization id is unavailable or cannot be changed by your account. Choose a different id in the spec frontmatter and try again.', 'graft' ), array( 'status' => 403 ) );
		}
		if ( ( $stored['type'] ?? 'org' ) !== $scope['type'] ) {
			return new WP_Error( 'graft_id_in_use', __( 'This id is already used by a customization with another scope.', 'graft' ), array( 'status' => 409 ) );
		}
		if ( ! $admin && count( get_version_posts( $spec ) ) >= MAX_VERSIONS_PER_SPEC ) {
			return new WP_Error( 'graft_limit', __( 'This customization has too many versions.', 'graft' ), array( 'status' => 429 ) );
		}
	} elseif ( ! $admin ) {
		$owned = get_posts(
			array(
				'post_type'        => SPEC_POST_TYPE,
				'post_status'      => 'private',
				'author'           => get_current_user_id(),
				'numberposts'      => MAX_SPECS_PER_USER,
				'fields'           => 'ids',
				'suppress_filters' => true,
			)
		);
		if ( count( $owned ) >= MAX_SPECS_PER_USER ) {
			return new WP_Error( 'graft_limit', __( 'You have too many customizations.', 'graft' ), array( 'status' => 429 ) );
		}
	}
	if ( ! $spec ) {
		$spec_post_id = wp_insert_post(
			array(
				'post_type'   => SPEC_POST_TYPE,
				'post_status' => 'private',
				'post_name'   => $spec_id,
				'post_title'  => (string) ( $args['title'] ?? $spec_id ),
				'post_author' => $owner,
			),
			true
		);
		if ( is_wp_error( $spec_post_id ) ) {
			return $spec_post_id;
		}
		$spec = get_post( $spec_post_id );
		set_json_meta( $spec->ID, '_graft_scope', $scope );
	}

	$versions = get_version_posts( $spec );
	$latest   = $versions[0] ?? null;
	if ( empty( $args['fresh'] ) && $latest && get_post_meta( $latest->ID, '_graft_hash', true ) === $hash ) {
		return version_record( $latest );
	}

	// A new version inherits the grant of the active one: grants never widen
	// silently, and unchanged permissions need no new approval. Proposal-derived
	// drafts opt out so explicit human approval is always required.
	$inherit_grant  = ! array_key_exists( 'inherit_grant', $args ) || (bool) $args['inherit_grant'];
	$active_version = (int) get_post_meta( $spec->ID, '_graft_active_version', true );
	$active         = $active_version ? get_version_post( $spec_id, $active_version ) : null;
	$grant          = $inherit_grant && $active ? get_json_meta( $active->ID, '_graft_grant' ) : null;

	$number     = $latest ? (int) get_post_meta( $latest->ID, '_graft_version', true ) + 1 : 1;
	$version_id = wp_insert_post(
		array(
			'post_type'    => VERSION_POST_TYPE,
			'post_status'  => 'private',
			'post_parent'  => $spec->ID,
			'post_title'   => (string) ( $args['title'] ?? $spec_id ),
			'post_content' => wp_slash( $source ),
			'post_author'  => $owner,
		),
		true
	);
	if ( is_wp_error( $version_id ) ) {
		return $version_id;
	}
	update_post_meta( $version_id, '_graft_version', $number );
	update_post_meta( $version_id, '_graft_hash', $hash );
	update_post_meta( $version_id, '_graft_state', lifecycle()['initial'] );
	set_json_meta( $version_id, '_graft_manifest', $manifest );
	// The source as written. post_content goes through kses for users without unfiltered_html
	// ("<" in a criterion becomes "&lt;"), and would no longer be what the hash is of.
	set_json_meta( $version_id, '_graft_source', $source );
	set_json_meta( $version_id, '_graft_builds', (object) array() );
	if ( $grant ) {
		set_json_meta( $version_id, '_graft_grant', $grant );
	}
	$event = ! empty( $args['imported'] ) ? 'imported' : 'created';
	record_change( $event, $spec_id, $number, array( 'hash' => $hash ) );
	return version_record( get_post( $version_id ) );
}

/**
 * Plain data for a version post.
 *
 * @param WP_Post $post Version post.
 * @return array<string, mixed>
 */
function version_record( WP_Post $post ): array {
	$spec   = get_post( $post->post_parent );
	$builds = get_json_meta( $post->ID, '_graft_builds' );
	// Versions stored before the source had its own meta only have the post content.
	$source = get_json_meta( $post->ID, '_graft_source' );
	return array(
		'spec_id'    => $spec ? $spec->post_name : '',
		'version'    => (int) get_post_meta( $post->ID, '_graft_version', true ),
		'title'      => $post->post_title,
		'hash'       => (string) get_post_meta( $post->ID, '_graft_hash', true ),
		'state'      => (string) get_post_meta( $post->ID, '_graft_state', true ),
		'unverified' => (bool) get_post_meta( $post->ID, '_graft_unverified', true ),
		'source'     => is_string( $source ) ? $source : $post->post_content,
		'manifest'   => get_json_meta( $post->ID, '_graft_manifest' ),
		'grant'      => get_json_meta( $post->ID, '_graft_grant' ),
		'builds'     => is_array( $builds ) ? $builds : array(),
		// A personal customization belongs to whoever wrote the spec, whoever stored this version of it.
		'owner'      => (int) ( $spec ? $spec->post_author : $post->post_author ),
		'scope'      => $spec ? get_json_meta( $spec->ID, '_graft_scope' ) : null,
		'created'    => mysql_to_rfc3339( $post->post_date_gmt ),
	);
}

/**
 * Applies a lifecycle event to a version, with the side effects that belong
 * to it: activating a version supersedes the previously active one.
 *
 * @param WP_Post $version Version post.
 * @param string  $event   Event.
 * @return array<string, mixed>|WP_Error Updated record.
 */
function transition( WP_Post $version, string $event ) {
	$state = (string) get_post_meta( $version->ID, '_graft_state', true );
	$next  = next_state( $state, $event );
	if ( is_wp_error( $next ) ) {
		return $next;
	}
	update_post_meta( $version->ID, '_graft_state', $next );

	if ( 'active' === $next ) {
		$spec     = get_post( $version->post_parent );
		$previous = (int) get_post_meta( $spec->ID, '_graft_active_version', true );
		$number   = (int) get_post_meta( $version->ID, '_graft_version', true );
		if ( $previous && $previous !== $number ) {
			$old = get_version_post( $spec->post_name, $previous );
			if ( $old && 'active' === get_post_meta( $old->ID, '_graft_state', true ) ) {
				transition( $old, 'supersede' );
			}
		}
		update_post_meta( $spec->ID, '_graft_active_version', $number );
	} elseif ( 'archived' === $next ) {
		$spec   = get_post( $version->post_parent );
		$number = (int) get_post_meta( $version->ID, '_graft_version', true );
		if ( (int) get_post_meta( $spec->ID, '_graft_active_version', true ) === $number ) {
			delete_post_meta( $spec->ID, '_graft_active_version' );
		}
	}

	/**
	 * Fires after a spec version changes lifecycle state.
	 *
	 * @param string  $next    New state.
	 * @param string  $state   Previous state.
	 * @param string  $event   Event.
	 * @param WP_Post $version Version post.
	 */
	do_action( 'graft_spec_transition', $next, $state, $event, $version );

	return version_record( get_post( $version->ID ) );
}

/**
 * Whether a grant covers a build: what its viewers need, and what each of
 * its triggers needs, in that trigger's own grant.
 *
 * @param array<string, mixed>|null $grant Grant.
 * @param array<string, mixed>      $build Build.
 * @return bool
 */
function grant_covers_build( ?array $grant, array $build ): bool {
	if ( ! grant_covers( $grant, build_scopes( $build ) ) ) {
		return false;
	}
	foreach ( (array) ( $build['triggers'] ?? array() ) as $id => $trigger ) {
		$granted = (array) ( $grant['triggers'][ $id ] ?? array() );
		if ( array() !== array_diff( trigger_scopes( (array) $trigger ), $granted ) ) {
			return false;
		}
	}
	return true;
}

/**
 * Whether a grant covers every scope in a list.
 *
 * @param array<string, mixed>|null $grant  Grant.
 * @param string[]                  $scopes Scopes.
 * @return bool
 */
function grant_covers( ?array $grant, array $scopes ): bool {
	if ( null === $grant ) {
		return false;
	}
	$granted = is_array( $grant['scopes'] ?? null ) ? $grant['scopes'] : array();
	return array() === array_diff( $scopes, $granted );
}

/**
 * Attaches a build for one surface to a version and moves the version on:
 * verified builds activate when the grant covers them and otherwise wait for
 * approval.
 *
 * A build without a passing verification is stored but does not change the
 * state, unless GRAFT_ALLOW_UNVERIFIED_BUILDS is true (development only), in
 * which case the version is flagged as unverified.
 *
 * @param string               $spec_id      Spec id.
 * @param int                  $version      Version number.
 * @param array<string, mixed>|object $build Build. Pass the decoded JSON object (json_decode() without
 *                                            $assoc) to store it exactly as sent, empty objects included.
 * @param array<string, mixed>        $verification { passed: bool, results?: array, runner?: string }.
 * @return array<string, mixed>|WP_Error Updated record.
 */
function attach_build( string $spec_id, int $version, $build, ?array $verification ) {
	$stored = $build;
	$build  = is_array( $build ) ? $build : json_decode( (string) wp_json_encode( $build ), true );
	if ( ! is_array( $build ) ) {
		return new WP_Error( 'graft_invalid_build', __( 'Missing build.', 'graft' ), array( 'status' => 400 ) );
	}
	$post = get_version_post( $spec_id, $version );
	if ( ! $post ) {
		return new WP_Error( 'graft_not_found', __( 'Spec version not found.', 'graft' ), array( 'status' => 404 ) );
	}
	$record = version_record( $post );
	if ( ( $build['spec']['id'] ?? null ) !== $spec_id || ( $build['spec']['hash'] ?? null ) !== $record['hash'] ) {
		return new WP_Error( 'graft_build_mismatch', __( 'The build is for a different spec or version.', 'graft' ), array( 'status' => 400 ) );
	}
	if ( ( $build['ui']['protocol'] ?? null ) !== UI_PROTOCOL ) {
		return new WP_Error(
			'graft_ui_protocol',
			/* translators: 1: the build's UI protocol, 2: the supported one. */
			sprintf( __( 'The build is a %1$s surface; this plugin only draws %2$s. Compile it again.', 'graft' ), (string) ( $build['ui']['protocol'] ?? '?' ), UI_PROTOCOL ),
			array( 'status' => 400 )
		);
	}
	$surface_hash = (string) ( $build['surface']['hash'] ?? '' );
	$snapshot     = surface_snapshot( $surface_hash );
	if ( ! $snapshot ) {
		return new WP_Error( 'graft_unknown_surface', __( 'The build targets a surface this plugin does not know.', 'graft' ), array( 'status' => 400 ) );
	}
	$slot       = (string) ( $build['mount']['slot'] ?? '' );
	// A version that was live and waits for a wider grant after an upgrade still owns the active slot and keeps
	// its grant (a promotion clears it): it takes upgraded builds too, so its next one need not be its first.
	$owner      = (int) get_post_meta( (int) $post->post_parent, '_graft_active_version', true );
	$regranting = 'needs_approval' === $record['state'] && null !== $record['grant'] && $owner === $version;
	$upgrading  = 'active' === $record['state'] || 'upgrading' === $record['state'] || $regranting;
	// Only an upgrade moves a customization to another slot: a new build mounts where its spec says.
	$reanchored = $upgrading && 'reanchored' === ( $build['provenance']['strategy'] ?? null ) && isset( $snapshot['slots'][ $slot ] );
	// Validate the mount against the slot on this host. A build re-anchored
	// to a slot of a future surface is validated when that surface is live.
	if ( isset( surface_slots()[ $slot ] ) ) {
		$mount = validate_mount( $build['mount'] ?? null );
		if ( is_wp_error( $mount ) ) {
			return $mount;
		}
	}
	if ( $slot !== ( $record['manifest']['mount']['slot'] ?? null ) && ! $reanchored ) {
		return new WP_Error( 'graft_build_mismatch', __( 'The build mounts somewhere else than the spec.', 'graft' ), array( 'status' => 400 ) );
	}
	// The policy's places apply to where the build mounts, not only to where the spec asked to.
	if ( $reanchored && null === managed_by( $spec_id ) ) {
		$allowed_slot = policy_allows_manifest( array( 'mount' => array( 'slot' => $slot ) ) );
		if ( is_wp_error( $allowed_slot ) ) {
			return $allowed_slot;
		}
	}
	// An upgraded build may need scopes the spec never asked for (the host
	// moved a capability behind a new permission). It is stored, but only
	// served once an admin widens the grant.
	$scopes = build_scopes( $build );
	if ( array_diff( $scopes, $record['manifest']['permissions'] ) && ! $upgrading ) {
		return new WP_Error( 'graft_build_scope', __( 'The build needs permissions the spec does not request.', 'graft' ), array( 'status' => 400 ) );
	}
	// Triggers: exactly the ones the spec declares, each within what the spec lists for it.
	$declared = (array) ( $record['manifest']['triggers'] ?? array() );
	$triggers = (array) ( $build['triggers'] ?? array() );
	$declared_ids = array_map( 'strval', array_keys( $declared ) );
	$trigger_ids  = array_map( 'strval', array_keys( $triggers ) );
	sort( $declared_ids );
	sort( $trigger_ids );
	if ( $declared_ids !== $trigger_ids ) {
		return new WP_Error( 'graft_build_mismatch', __( "The build's triggers are not the ones the spec declares.", 'graft' ), array( 'status' => 400 ) );
	}
	foreach ( $triggers as $id => $trigger ) {
		if ( array_diff( trigger_scopes( (array) $trigger ), (array) ( $declared[ $id ]['permissions'] ?? array() ) ) && ! $upgrading ) {
			return new WP_Error( 'graft_build_scope', __( 'A trigger needs permissions the spec does not list for it.', 'graft' ), array( 'status' => 400 ) );
		}
		// It runs when the spec says: the host's limits were checked on the spec's schedule and event, not the build's.
		// (An upgrade may follow the host renaming the event; its schedule still has to be the spec's.)
		$when     = static fn( $from ) => array( (string) ( $from['schedule']['every'] ?? '' ), (string) ( $from['schedule']['at'] ?? '' ) );
		$same     = $when( (array) $trigger ) === $when( (array) $declared[ $id ] );
		$on_event = (string) ( ( (array) $trigger )['event'] ?? '' ) === (string) ( $declared[ $id ]['event'] ?? '' );
		if ( ! $same || ( ! $on_event && ! $upgrading ) ) {
			return new WP_Error( 'graft_build_mismatch', __( 'A trigger of the build does not run when the spec says.', 'graft' ), array( 'status' => 400 ) );
		}
	}

	$verified = ! empty( $verification['passed'] );
	$allowed  = defined( 'GRAFT_ALLOW_UNVERIFIED_BUILDS' ) && GRAFT_ALLOW_UNVERIFIED_BUILDS;
	if ( 'active' === $record['state'] && ! $verified && ! $allowed ) {
		// Never replace what an active version serves (or will serve after an
		// upgrade) with something unverified.
		return new WP_Error( 'graft_unverified', __( 'Only verified builds can be attached to an active customization.', 'graft' ), array( 'status' => 400 ) );
	}

	if ( ! $verified && ! $allowed && ! empty( $record['builds'][ $surface_hash ]['verification']['passed'] ) ) {
		// Nor a verified build with an unverified one, in any state: approval would then put it live.
		return new WP_Error( 'graft_unverified', __( 'A verified build can only be replaced by a verified one.', 'graft' ), array( 'status' => 400 ) );
	}

	// Defense in depth: a tightened policy cannot be bypassed via an inherited grant when auto-activating.
	$within_grant = grant_covers_build( $record['grant'], $build );
	if (
		$within_grant
		&& ( $verified || $allowed )
		&& in_array( $record['state'], array( 'draft', 'building', 'upgrading' ), true )
		&& null === managed_by( $spec_id )
	) {
		$policy_ok = policy_allows_manifest( (array) $record['manifest'] );
		if ( is_wp_error( $policy_ok ) ) {
			return $policy_ok;
		}
		$scopes_ok = policy_allows_scopes( $scopes );
		if ( is_wp_error( $scopes_ok ) ) {
			return $scopes_ok;
		}
		foreach ( $triggers as $trigger ) {
			$trigger_ok = policy_allows_trigger( (array) $trigger, trigger_scopes( (array) $trigger ) );
			if ( is_wp_error( $trigger_ok ) ) {
				return $trigger_ok;
			}
		}
	}

	// Stored as sent: the builds already there are read back as objects too.
	$builds                    = stored_builds( $post->ID );
	$builds->{ $surface_hash } = array(
		'build'        => $stored,
		'verification' => $verification,
		'attached'     => gmdate( 'c' ),
	);
	set_json_meta( $post->ID, '_graft_builds', $builds );
	clear_servable_cache();
	record_change(
		'build_attached',
		$spec_id,
		$version,
		array(
			'surface'  => $surface_hash,
			'verified' => $verified,
			'runner'   => is_array( $verification ) ? (string) ( $verification['runner'] ?? '' ) : '',
		)
	);

	if ( ! $verified ) {
		if ( ! $allowed ) {
			return version_record( get_post( $post->ID ) );
		}
		update_post_meta( $post->ID, '_graft_unverified', 1 );
	} else {
		delete_post_meta( $post->ID, '_graft_unverified' );
	}

	if ( 'upgrading' === $record['state'] ) {
		$current = current_surface();
		// Only the version that still owns the active slot comes back: one activated meanwhile is not superseded by it.
		if ( $current && $current['hash'] === $surface_hash && $owner === $version ) {
			return transition( $post, grant_covers_build( $record['grant'], $build ) ? 'upgraded' : 'upgrade_needs_grant' );
		}
		return version_record( get_post( $post->ID ) );
	}
	if ( 'draft' === $record['state'] ) {
		$result = transition( $post, 'submit' );
		if ( is_wp_error( $result ) ) {
			return $result;
		}
	}
	if ( 'building' !== get_post_meta( $post->ID, '_graft_state', true ) ) {
		return version_record( get_post( $post->ID ) );
	}
	$result = transition( $post, $within_grant ? 'verified_within_grant' : 'verified_needs_grant' );
	// A customization its author alone sees, that only reads, needs no administrator (ADR 0014).
	if ( ! is_wp_error( $result ) && 'needs_approval' === $result['state'] && $verified && self_approvable( $result, $build ) ) {
		return approve_version( $spec_id, $version, (int) $result['owner'] );
	}
	return $result;
}

/**
 * Approves a version waiting for approval: the grant becomes a snapshot of
 * the permissions the spec requests.
 *
 * @param string          $spec_id  Spec id.
 * @param int             $version  Version number.
 * @param string|int|null $approver Who approves: a user id (default the current user), or `policy` for
 *                                  managed customizations.
 * @return array<string, mixed>|WP_Error Updated record.
 */
function approve_version( string $spec_id, int $version, $approver = null ) {
	$post = get_version_post( $spec_id, $version );
	if ( ! $post ) {
		return new WP_Error( 'graft_not_found', __( 'Spec version not found.', 'graft' ), array( 'status' => 404 ) );
	}
	$record = version_record( $post );
	if ( 'needs_approval' !== $record['state'] ) {
		return next_state( $record['state'], 'approve' );
	}
	// Grant what the spec requests, plus what the build for the current
	// surface needs (an upgrade may need a new scope).
	$current = current_surface();
	$build   = $current ? ( $record['builds'][ $current['hash'] ]['build'] ?? null ) : null;
	$needed  = is_array( $build ) ? build_scopes( $build ) : array();
	$grant   = array(
		'scopes'      => array_values( array_unique( array_merge( $record['manifest']['permissions'], $needed ) ) ),
		'approved_by' => $approver ?? get_current_user_id(),
		'approved_at' => gmdate( 'c' ),
	);
	// Each trigger's automation gets what the spec lists for it (and what its build needs), nothing shared.
	foreach ( (array) ( $record['manifest']['triggers'] ?? array() ) as $id => $trigger ) {
		$uses                              = isset( $build['triggers'][ $id ] ) ? trigger_scopes( (array) $build['triggers'][ $id ] ) : array();
		$grant['triggers'][ (string) $id ] = array_values( array_unique( array_merge( (array) $trigger['permissions'], $uses ) ) );
	}
	set_json_meta( $post->ID, '_graft_grant', $grant );
	$approved = transition( $post, 'approve' );
	// A build in a UI protocol this Graft no longer draws is not served: the version waits for an upgrade (ADR 0019).
	if ( ! is_wp_error( $approved ) && is_array( $build ) && UI_PROTOCOL !== ( $build['ui']['protocol'] ?? null ) ) {
		return transition( $post, 'host_changed' );
	}
	return $approved;
}

/**
 * Applies a plain lifecycle event (decline, archive, ...) to a version.
 *
 * @param string $spec_id Spec id.
 * @param int    $version Version number.
 * @param string $event   Event.
 * @return array<string, mixed>|WP_Error Updated record.
 */
function apply_event( string $spec_id, int $version, string $event ) {
	$post = get_version_post( $spec_id, $version );
	if ( ! $post ) {
		return new WP_Error( 'graft_not_found', __( 'Spec version not found.', 'graft' ), array( 'status' => 404 ) );
	}
	return transition( $post, $event );
}

/**
 * Exports one customization version as a portable CustomizationBundle:
 * its spec source, parsed manifest, hash and verified builds (empty JSON
 * objects preserved). Site-specific state (grants, approval history,
 * owner, experiments) is never included.
 *
 * @param string   $spec_id Spec id.
 * @param int|null $version Version number; default active version, else latest.
 * @return array<string, mixed>|WP_Error
 */
function export_bundle( string $spec_id, ?int $version = null ) {
	$spec = get_spec_post( $spec_id );
	if ( ! $spec ) {
		return new WP_Error( 'graft_not_found', __( 'Customization not found.', 'graft' ), array( 'status' => 404 ) );
	}
	if ( null !== $version ) {
		$post = get_version_post( $spec_id, $version );
	} else {
		$active = (int) get_post_meta( $spec->ID, '_graft_active_version', true );
		$post   = $active ? get_version_post( $spec_id, $active ) : ( get_version_posts( $spec )[0] ?? null );
	}
	if ( ! $post ) {
		return new WP_Error( 'graft_not_found', __( 'Spec version not found.', 'graft' ), array( 'status' => 404 ) );
	}
	$record       = version_record( $post );
	$raw_manifest = get_post_meta( $post->ID, '_graft_manifest', true );
	$manifest     = is_string( $raw_manifest ) && '' !== $raw_manifest ? json_decode( $raw_manifest ) : $record['manifest'];
	$builds       = array();
	foreach ( get_object_vars( stored_builds( $post->ID ) ) as $entry ) {
		if ( ! is_object( $entry ) || ! isset( $entry->build ) || ! is_object( $entry->verification ?? null ) || empty( $entry->verification->passed ) ) {
			continue;
		}
		$builds[] = array(
			'build'        => $entry->build,
			'verification' => $entry->verification,
		);
	}
	return array(
		'graft'  => 1,
		'kind'   => 'customization',
		'title'  => $record['title'],
		'spec'   => array(
			'source'   => $record['source'],
			'manifest' => $manifest,
			'hash'     => $record['hash'],
		),
		'builds' => $builds,
	);
}

/**
 * Promotes a personal customization (scope: user) to a site-wide one
 * (scope: org). Clears any personal grant and moves the promoted version
 * to needs_approval (or building if unverified) so an administrator must
 * review and approve it before it is served to the full audience.
 *
 * @param string $spec_id Spec id.
 * @return array<string, mixed>|WP_Error Updated version record.
 */
function promote_spec( string $spec_id ) {
	$spec = get_spec_post( $spec_id );
	if ( ! $spec ) {
		return new WP_Error( 'graft_not_found', __( 'Customization not found.', 'graft' ), array( 'status' => 404 ) );
	}
	$allowed = policy_allows_changing( $spec_id );
	if ( is_wp_error( $allowed ) ) {
		return $allowed;
	}
	$scope = get_json_meta( $spec->ID, '_graft_scope' );
	if ( 'user' !== ( $scope['type'] ?? '' ) ) {
		return new WP_Error( 'graft_not_personal', __( 'This customization is already for the whole site.', 'graft' ), array( 'status' => 400 ) );
	}
	$active = (int) get_post_meta( $spec->ID, '_graft_active_version', true );
	$post   = $active ? get_version_post( $spec_id, $active ) : null;
	if ( ! $post ) {
		foreach ( get_version_posts( $spec ) as $candidate ) {
			$state = (string) get_post_meta( $candidate->ID, '_graft_state', true );
			if ( ! in_array( $state, array( 'archived', 'rejected', 'superseded' ), true ) ) {
				$post = $candidate;
				break;
			}
		}
	}
	if ( ! $post ) {
		return new WP_Error( 'graft_not_found', __( 'No active or pending version to promote.', 'graft' ), array( 'status' => 400 ) );
	}
	$record = version_record( $post );
	$allowed = policy_allows_version( $spec_id, (int) $record['version'] );
	if ( is_wp_error( $allowed ) ) {
		return $allowed;
	}

	$from_owner = (int) $spec->post_author;
	set_json_meta( $spec->ID, '_graft_scope', array( 'type' => 'org' ) );
	delete_post_meta( $spec->ID, '_graft_active_version' );
	// Clear inherited personal grants from every version so no pending sibling can activate without site-wide approval.
	foreach ( get_version_posts( $spec ) as $sibling ) {
		delete_post_meta( $sibling->ID, '_graft_grant' );
	}

	// Verified builds for the current surface in the supported UI protocol wait for an
	// administrator's site-wide approval; anything else waits for a build.
	$current       = current_surface();
	$current_entry = $current ? ( $record['builds'][ $current['hash'] ] ?? null ) : null;
	$has_verified  = is_array( $current_entry )
		&& ! empty( $current_entry['verification']['passed'] )
		&& UI_PROTOCOL === ( $current_entry['build']['ui']['protocol'] ?? null );
	$previous      = (string) get_post_meta( $post->ID, '_graft_state', true );
	$next          = $has_verified ? 'needs_approval' : 'building';
	update_post_meta( $post->ID, '_graft_state', $next );
	if ( $next !== $previous ) {
		/** This action is documented in includes/store.php */
		do_action( 'graft_spec_transition', $next, $previous, 'promote', $post );
	} else {
		clear_servable_cache();
	}
	record_change(
		'promoted',
		$spec_id,
		(int) $record['version'],
		array( 'from_owner' => $from_owner )
	);
	return version_record( get_post( $post->ID ) );
}

/**
 * All specs with their versions.
 *
 * @param bool $output For a response: builds exactly as stored (see stored_builds()).
 * @param int  $owner  Only the personal specs of this user (0 for every spec).
 * @return array<int, array<string, mixed>>
 */
function list_specs( bool $output = false, int $owner = 0 ): array {
	$specs = get_posts(
		array_merge(
			array(
				'post_type'        => SPEC_POST_TYPE,
				'post_status'      => 'private',
				'numberposts'      => -1,
				'orderby'          => 'title',
				'order'            => 'ASC',
				'suppress_filters' => true,
			),
			$owner ? array( 'author' => $owner ) : array()
		)
	);
	if ( $owner ) {
		// Before any version is read: a shared spec its author happens to own is not a personal one.
		$specs = array_values( array_filter( $specs, static fn( WP_Post $spec ): bool => 'user' === ( get_json_meta( $spec->ID, '_graft_scope' )['type'] ?? '' ) ) );
	}
	return array_map(
		static function ( WP_Post $spec ) use ( $output ): array {
			return array(
				'spec_id'        => $spec->post_name,
				'title'          => $spec->post_title,
				'scope'          => get_json_meta( $spec->ID, '_graft_scope' ),
				'owner'          => (int) $spec->post_author,
				'owner_name'     => (string) ( get_userdata( (int) $spec->post_author )->display_name ?? '' ),
				'active_version' => (int) get_post_meta( $spec->ID, '_graft_active_version', true ) ?: null,
				'managed_by'     => managed_by( $spec->post_name ),
				'versions'       => array_map(
					static function ( WP_Post $version ) use ( $output ): array {
						$record = version_record( $version );
						// Why it shows nowhere, when it does not: null when it is served.
						$record['not_served'] = not_served_reason( $record );
						if ( $output ) {
							$record['builds'] = stored_builds( $version->ID );
						}
						return $record;
					},
					get_version_posts( $spec )
				),
			);
		},
		$specs
	);
}

/**
 * Reacts to the host changing surface (a WordPress update, a plugin that
 * filters the surface) or the plugin drawing another UI protocol (an update
 * of Graft). Active versions with a build prepared for the new surface, in
 * the protocol drawn now, keep serving; those whose build needs a wider
 * grant wait for approval; the rest go to upgrading and are not served
 * until such a build is attached (ADR 0019). Runs once per change.
 */
function check_surface_change(): void {
	$current       = current_surface();
	$hash          = $current['hash'] ?? 'unknown';
	$last          = get_option( 'graft_surface_hash' );
	$last_protocol = get_option( 'graft_ui_protocol' );
	if ( $last === $hash && UI_PROTOCOL === $last_protocol ) {
		return;
	}
	// A new site has nothing to upgrade. (A site from before the protocol was recorded is checked once.)
	if ( false === $last ) {
		update_option( 'graft_surface_hash', $hash );
		update_option( 'graft_ui_protocol', UI_PROTOCOL );
		return;
	}
	foreach ( list_specs() as $spec ) {
		if ( ! $spec['active_version'] ) {
			continue;
		}
		$post   = get_version_post( $spec['spec_id'], (int) $spec['active_version'] );
		$record = $post ? version_record( $post ) : null;
		if ( ! $record || ! in_array( $record['state'], array( 'active', 'upgrading', 'suspended' ), true ) ) {
			continue;
		}
		$ready = $record['builds'][ $hash ] ?? null;
		$ready = $ready && ! empty( $ready['verification']['passed'] ) && UI_PROTOCOL === ( $ready['build']['ui']['protocol'] ?? null ) ? $ready['build'] : null;
		if ( 'active' === $record['state'] ) {
			if ( $ready && grant_covers_build( $record['grant'], $ready ) ) {
				continue;
			}
			transition( $post, 'host_changed' );
		} elseif ( 'suspended' === $record['state'] ) {
			transition( $post, 'host_changed' );
		}
		if ( $ready ) {
			transition( $post, grant_covers_build( $record['grant'], $ready ) ? 'upgraded' : 'upgrade_needs_grant' );
		}
	}
	// Remembered once every version was handled, so a request cut short leaves the rest to the next one.
	update_option( 'graft_surface_hash', $hash );
	update_option( 'graft_ui_protocol', UI_PROTOCOL );
}
