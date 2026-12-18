<?php
/**
 * Customizations people write for themselves (ADR 0014): who may, what
 * goes live without an administrator, and how many model calls a person
 * may spend of the site's.
 *
 * @package Graft
 */

namespace Graft;

use WP_Error;

defined( 'ABSPATH' ) || exit;

/** Model calls a person who is not an administrator may make a day. A compile makes two to six. */
const PERSONAL_GENERATE_LIMIT = 30;

/**
 * Whether people who can edit posts may write customizations for
 * themselves on this site.
 *
 * @return bool
 */
function personal_authoring(): bool {
	/**
	 * Filters whether people who are not administrators may write
	 * customizations for themselves. The site's policy must also allow
	 * new customizations.
	 *
	 * @param bool $allowed Default true.
	 */
	return true === policy_allows_authoring() && (bool) apply_filters( 'graft_personal_authoring', true );
}

/**
 * Whether the current user may write customizations for themselves.
 *
 * @return bool
 */
function can_author_personal(): bool {
	return current_user_can( 'manage_options' ) || ( current_user_can( 'edit_posts' ) && personal_authoring() );
}

/**
 * Whether a spec is the current user's own personal one.
 *
 * @param string $spec_id Spec id.
 * @return bool
 */
function owns_personal( string $spec_id ): bool {
	$spec  = get_spec_post( $spec_id );
	$scope = $spec ? get_json_meta( $spec->ID, '_graft_scope' ) : null;
	return $spec && 'user' === ( $scope['type'] ?? '' ) && (int) $spec->post_author === get_current_user_id() && get_current_user_id() > 0;
}

/**
 * The scopes a person may grant a customization of their own: the ones
 * that only read, as far as the site's policy allows them at all. The
 * gateway still runs every call as that person, so such a customization
 * shows them nothing they could not already see.
 *
 * @return string[]
 */
function self_service_scopes(): array {
	$scopes = array_values(
		array_filter(
			array_map( 'strval', array_keys( surface_scopes() ) ),
			static fn( string $scope ): bool => ':read' === substr( $scope, -5 ) && 'ai:read' !== $scope && true === policy_allows_scopes( array( $scope ) )
		)
	);
	/**
	 * Filters the scopes people may grant customizations of their own
	 * without an administrator. Return an empty list to have every
	 * personal customization approved by an administrator.
	 *
	 * @param string[] $scopes Default: the scopes that only read.
	 */
	return array_values( array_intersect( (array) apply_filters( 'graft_self_service_scopes', $scopes ), array_map( 'strval', array_keys( surface_scopes() ) ) ) );
}

/**
 * Whether a version goes live without an administrator: it is its owner's
 * alone, it does not act on its own, and all it asks for (in its spec and
 * in this build) is what people may grant themselves.
 *
 * @param array<string, mixed> $record Version record.
 * @param array<string, mixed> $build  The build about to be served.
 * @return bool
 */
function self_approvable( array $record, array $build ): bool {
	if ( 'user' !== ( $record['scope']['type'] ?? '' ) || ! empty( $record['manifest']['triggers'] ) || ! empty( $build['triggers'] ) ) {
		return false;
	}
	if ( null !== managed_by( (string) $record['spec_id'] ) || ! personal_authoring() || true !== policy_allows_manifest( (array) $record['manifest'] ) ) {
		return false;
	}
	$wanted = array_unique( array_merge( (array) ( $record['manifest']['permissions'] ?? array() ), build_scopes( $build ) ) );
	return array() === array_diff( $wanted, self_service_scopes() );
}

/**
 * Option name storing one user's daily model-call count.
 *
 * @param int         $user_id User id.
 * @param string|null $day     UTC day (YYYY-MM-DD), default today.
 * @return string
 */
function generate_budget_option( int $user_id, ?string $day = null ): string {
	return 'graft_generate_calls_' . $user_id . '_' . ( $day ?? gmdate( 'Y-m-d' ) );
}

/**
 * Counts a model call against the current user's day, or refuses it.
 * Administrators are not counted: they spend the site's calls on the
 * site's customizations.
 *
 * @param string|null $day UTC day (YYYY-MM-DD), default today.
 * @return true|WP_Error
 */
function spend_generate_call( ?string $day = null ) {
	global $wpdb;

	if ( current_user_can( 'manage_options' ) ) {
		return true;
	}
	$user_id = get_current_user_id();
	/**
	 * Filters how many model calls a person who is not an administrator
	 * may make a day when writing customizations for themselves.
	 *
	 * @param int $limit   Default PERSONAL_GENERATE_LIMIT.
	 * @param int $user_id User.
	 */
	$limit = (int) apply_filters( 'graft_personal_generate_limit', PERSONAL_GENERATE_LIMIT, $user_id );
	if ( $limit <= 0 ) {
		return new WP_Error(
			'graft_generate_limit',
			__( 'You have built as much as one person may in a day on this site. Try again tomorrow, or ask an administrator.', 'graft' ),
			array( 'status' => 429 )
		);
	}
	$today   = $day ?? gmdate( 'Y-m-d' );
	$option  = generate_budget_option( $user_id, $today );
	// Carry forward same-day usage from the pre-option user meta counter on upgrade.
	$legacy   = get_user_meta( $user_id, '_graft_generate_calls', true );
	$initial  = is_array( $legacy ) && ( $legacy['day'] ?? '' ) === $today
		? max( 0, (int) ( $legacy['count'] ?? 0 ) )
		: 0;
	$inserted = $wpdb->query(
		$wpdb->prepare(
			"INSERT IGNORE INTO {$wpdb->options} (option_name, option_value, autoload) VALUES (%s, %s, 'off')",
			$option,
			(string) $initial
		)
	);
	if ( 1 === (int) $inserted ) {
		$old_options = $wpdb->get_col(
			$wpdb->prepare(
				"SELECT option_name FROM {$wpdb->options} WHERE option_name LIKE %s AND option_name < %s",
				$wpdb->esc_like( 'graft_generate_calls_' . $user_id . '_' ) . '%',
				$option
			)
		);
		foreach ( $old_options as $old_option ) {
			delete_option( (string) $old_option );
		}
	}
	$reserved = $wpdb->query(
		$wpdb->prepare(
			"UPDATE {$wpdb->options} SET option_value = CAST(option_value AS UNSIGNED) + 1 WHERE option_name = %s AND CAST(option_value AS UNSIGNED) < %d",
			$option,
			$limit
		)
	);
	clear_option_cache( $option );
	if ( 1 !== (int) $reserved ) {
		return new WP_Error(
			'graft_generate_limit',
			__( 'You have built as much as one person may in a day on this site. Try again tomorrow, or ask an administrator.', 'graft' ),
			array( 'status' => 429 )
		);
	}
	return true;
}

/**
 * Refunds one reserved model call from a user's daily counter, e.g. when no AI
 * connector is available to run the request.
 *
 * @param string|null $option Option name from generate_budget_option(), or null for uncounted callers.
 */
function refund_generate_call( ?string $option ): void {
	global $wpdb;

	if ( null === $option ) {
		return;
	}
	$wpdb->query(
		$wpdb->prepare(
			"UPDATE {$wpdb->options} SET option_value = CAST(option_value AS UNSIGNED) - 1 WHERE option_name = %s AND CAST(option_value AS UNSIGNED) > 0",
			$option
		)
	);
	clear_option_cache( $option );
}
