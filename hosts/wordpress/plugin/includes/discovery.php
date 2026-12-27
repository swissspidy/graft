<?php
/**
 * Agent-readable plain-text and JSON discovery (ADR 0022).
 *
 * Authenticated GET /graft/v1/discover orients an external agent or operator
 * on this site's surface, policy, endpoints, MCP abilities, and the current
 * user's role/budget. Never exposed to unauthenticated visitors.
 *
 * @package Graft
 */

namespace Graft;

use WP_REST_Request;
use WP_REST_Response;
use WP_REST_Server;

defined( 'ABSPATH' ) || exit;

/**
 * Registers the authenticated /graft/v1/discover route and plain-text response
 * serving for Accept: text/plain (or ?format=text).
 */
function register_discovery_route(): void {
	register_rest_route(
		REST_NAMESPACE,
		'/discover',
		array(
			'methods'             => WP_REST_Server::READABLE,
			'callback'            => __NAMESPACE__ . '\rest_discover',
			'permission_callback' => __NAMESPACE__ . '\can_author_personal',
			'args'                => array(
				'format' => array(
					'type' => 'string',
					'enum' => array( 'json', 'text' ),
				),
			),
		)
	);
}

/**
 * Serves raw text/plain for /graft/v1/discover when requested, instead of
 * JSON-encoding the string body.
 *
 * @param bool             $served  Whether the request has already been served.
 * @param WP_REST_Response $result  Response object.
 * @param WP_REST_Request  $request Request object.
 * @param WP_REST_Server   $server  REST server instance.
 * @return bool
 */
function serve_discovery_plain_text( bool $served, $result, WP_REST_Request $request, WP_REST_Server $server ): bool {
	if ( $served || ! $result instanceof WP_REST_Response ) {
		return $served;
	}
	if ( '/' . REST_NAMESPACE . '/discover' === $request->get_route() && 200 === $result->get_status() && discovery_wants_text( $request ) && is_string( $result->get_data() ) ) {
		$server->send_header( 'Content-Type', 'text/plain; charset=utf-8' );
		echo $result->get_data(); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- plain-text REST body.
		return true;
	}
	return $served;
}

/**
 * Remaining personal generate calls for the current user today, or null for
 * administrators (who have no per-user cap).
 *
 * @return int|null
 */
function remaining_personal_generate_calls(): ?int {
	if ( current_user_can( 'manage_options' ) ) {
		return null;
	}
	$user_id = get_current_user_id();
	/** This filter is documented in includes/personal.php */
	$limit = (int) apply_filters( 'graft_personal_generate_limit', PERSONAL_GENERATE_LIMIT, $user_id );
	if ( $limit <= 0 ) {
		return 0;
	}
	$today  = gmdate( 'Y-m-d' );
	$option = generate_budget_option( $user_id, $today );
	$stored = get_option( $option, false );
	if ( false === $stored ) {
		$legacy = get_user_meta( $user_id, '_graft_generate_calls', true );
		$used   = is_array( $legacy ) && ( $legacy['day'] ?? '' ) === $today ? max( 0, (int) ( $legacy['count'] ?? 0 ) ) : 0;
	} else {
		$used = max( 0, (int) $stored );
	}
	return max( 0, $limit - $used );
}

/**
 * Builds the structured discovery document for the current signed-in user.
 *
 * @return array<string, mixed>
 */
function discovery_document(): array {
	global $wp_version;

	$is_admin = current_user_can( 'manage_options' );
	$policy   = policy();
	$surface  = current_surface();
	$slots    = array();
	$scopes   = array();

	if ( is_array( $surface ) ) {
		foreach ( (array) ( $surface['slots'] ?? array() ) as $slot_id => $slot ) {
			if ( null !== $policy['slots'] && ! in_array( (string) $slot_id, $policy['slots'], true ) ) {
				continue;
			}
			$slots[] = array(
				'id'    => (string) $slot_id,
				'title' => (string) ( $slot['title'] ?? $slot_id ),
				'kind'  => (string) ( $slot['kind'] ?? '' ),
			);
		}
		foreach ( (array) ( $surface['scopes'] ?? array() ) as $scope_id => $scope ) {
			if ( null !== $policy['scopes'] && ! in_array( (string) $scope_id, $policy['scopes'], true ) ) {
				continue;
			}
			$scopes[] = array(
				'id'    => (string) $scope_id,
				'title' => (string) ( $scope['title'] ?? $scope_id ),
			);
		}
	}

	$endpoints = array(
		array(
			'method'      => 'GET',
			'path'        => '/graft/v1/discover',
			'description' => __( 'This discovery guide (Accept: text/plain or application/json).', 'graft' ),
		),
		array(
			'method'      => 'GET',
			'path'        => '/graft/v1/specs',
			'description' => $is_admin
				? __( 'List all customizations and their versions.', 'graft' )
				: __( 'List customizations you wrote for yourself.', 'graft' ),
		),
		array(
			'method'      => 'POST',
			'path'        => '/graft/v1/specs',
			'description' => __( 'Save a new customization spec version.', 'graft' ),
		),
		array(
			'method'      => 'POST',
			'path'        => '/graft/v1/specs/{spec_id}/versions/{version}/builds',
			'description' => __( 'Attach a compiled A2UI build and verification record.', 'graft' ),
		),
		array(
			'method'      => 'POST',
			'path'        => '/graft/v1/generate',
			'description' => __( 'Run a draft, check, or UI generation step through the site AI client.', 'graft' ),
		),
		array(
			'method'      => 'GET',
			'path'        => '/graft/v1/specs/readable',
			'description' => __( 'List active shared customizations whose spec source you can read for forking or proposing changes.', 'graft' ),
		),
		array(
			'method'      => 'GET',
			'path'        => '/graft/v1/specs/{spec_id}/spec',
			'description' => __( 'Read the Markdown spec source of a customization you can view (no builds or grants).', 'graft' ),
		),
		array(
			'method'      => 'GET',
			'path'        => '/graft/v1/proposals',
			'description' => $is_admin
				? __( 'List all spec proposals.', 'graft' )
				: __( 'List spec proposals you submitted.', 'graft' ),
		),
		array(
			'method'      => 'POST',
			'path'        => '/graft/v1/proposals',
			'description' => __( 'Submit a spec proposal for administrator review.', 'graft' ),
		),
		array(
			'method'      => 'POST',
			'path'        => '/graft/v1/proposals/{id}/withdraw',
			'description' => __( 'Withdraw an open spec proposal you submitted.', 'graft' ),
		),
	);

	if ( $is_admin ) {
		$endpoints[] = array(
			'method'      => 'POST',
			'path'        => '/graft/v1/proposals/{id}/accept',
			'description' => __( 'Accept a spec proposal and create a draft version for normal compilation and approval.', 'graft' ),
		);
		$endpoints[] = array(
			'method'      => 'POST',
			'path'        => '/graft/v1/proposals/{id}/decline',
			'description' => __( 'Decline a spec proposal with an optional reason.', 'graft' ),
		);
		$endpoints[] = array(
			'method'      => 'GET',
			'path'        => '/graft/v1/surface',
			'description' => __( 'Current site surface hash and fingerprint.', 'graft' ),
		);
		$endpoints[] = array(
			'method'      => 'GET',
			'path'        => '/graft/v1/surfaces/{hash}',
			'description' => __( 'Full surface snapshot JSON by content hash.', 'graft' ),
		);
		$endpoints[] = array(
			'method'      => 'GET',
			'path'        => '/graft/v1/changes',
			'description' => __( 'Customization change log.', 'graft' ),
		);
		$endpoints[] = array(
			'method'      => 'GET',
			'path'        => '/graft/v1/audit',
			'description' => __( 'Capability gateway refusal log.', 'graft' ),
		);
	}

	$mcp_abilities = array(
		array(
			'name'        => 'graft/describe-surface',
			'description' => __( 'Return the site Graft surface: slots, capabilities, scopes, audiences, and trigger bounds.', 'graft' ),
		),
		array(
			'name'        => 'graft/list-customizations',
			'description' => __( 'List Graft customizations visible to the signed-in user.', 'graft' ),
		),
		array(
			'name'        => 'graft/save-spec',
			'description' => __( 'Save a new Graft spec version as a draft.', 'graft' ),
		),
		array(
			'name'        => 'graft/attach-build',
			'description' => __( 'Attach a compiled A2UI build and verification record.', 'graft' ),
		),
	);

	$doc = array(
		'graft'        => 1,
		'host'         => 'wordpress',
		'hostVersion'  => (string) $wp_version,
		'siteUrl'      => home_url( '/' ),
		'surface'      => is_array( $surface )
			? array(
				'hash'   => (string) ( $surface['hash'] ?? '' ),
				'slots'  => $slots,
				'scopes' => $scopes,
			)
			: null,
		'policy'       => array(
			'managedBy' => $policy['managed_by'],
			'authoring' => $policy['authoring'],
			'imports'   => $policy['imports'],
			'safeMode'  => safe_mode(),
			'slots'     => $policy['slots'],
			'scopes'    => $policy['scopes'],
			'triggers'  => is_array( $policy['triggers'] ) ? $policy['triggers']['scopes'] : $policy['triggers'],
		),
		'user'         => array(
			'role'                   => $is_admin ? 'admin' : 'personal',
			'roles'                  => array_values( wp_get_current_user()->roles ),
			'selfServiceScopes'      => self_service_scopes(),
			'dailyGenerateRemaining' => remaining_personal_generate_calls(),
		),
		'endpoints'    => $endpoints,
		'mcpAbilities' => $mcp_abilities,
	);

	$doc['help'] = format_discovery_text( $doc );
	return $doc;
}

/**
 * Formats a discovery document as concise plain English, matching
 * formatDiscoveryGuide() in @swissspidy/graft-core.
 *
 * @param array<string, mixed> $doc Discovery document.
 * @return string
 */
function format_discovery_text( array $doc ): string {
	$lines   = array();
	$host    = (string) ( $doc['host'] ?? 'wordpress' );
	$version = (string) ( $doc['hostVersion'] ?? '' );
	$site    = (string) ( $doc['siteUrl'] ?? '' );
	$lines[] = sprintf(
		'Graft on %s%s',
		'' !== $version ? $host . ' ' . $version : $host,
		'' !== $site ? ' (' . $site . ')' : ''
	);

	$surface = $doc['surface'] ?? null;
	if ( is_array( $surface ) && '' !== (string) ( $surface['hash'] ?? '' ) ) {
		$lines[] = 'Surface: ' . (string) $surface['hash'];
	} else {
		$lines[] = 'Surface: none recorded yet';
	}

	$policy = (array) ( $doc['policy'] ?? array() );
	$flags  = array();
	if ( ! empty( $policy['safeMode'] ) ) {
		$flags[] = 'safe mode is ON (no customization is served or run)';
	}
	$flags[] = ! empty( $policy['authoring'] ) ? 'authoring allowed' : 'authoring disabled by site policy';
	if ( ! empty( $policy['managedBy'] ) ) {
		$flags[] = 'managed by ' . (string) $policy['managedBy'];
	}
	$lines[] = 'Policy: ' . implode( '; ', $flags ) . '.';

	$user = (array) ( $doc['user'] ?? array() );
	if ( ! empty( $user['role'] ) ) {
		$is_admin = 'admin' === $user['role'];
		$lines[]  = 'Signed in as: ' . ( $is_admin ? 'administrator (site-wide and personal customizations)' : 'personal author (customizations served only to you; site administrators can still inspect stored specs and builds)' ) . '.';
		if ( ! $is_admin ) {
			$self    = (array) ( $user['selfServiceScopes'] ?? array() );
			$lines[] = count( $self ) > 0
				? 'Self-service scopes (live once checks pass): ' . implode( ', ', $self ) . '.'
				: 'Self-service scopes: none (all personal customizations need administrator approval).';
			if ( isset( $user['dailyGenerateRemaining'] ) && is_int( $user['dailyGenerateRemaining'] ) ) {
				$lines[] = 'Remaining AI draft/build requests today: ' . $user['dailyGenerateRemaining'] . '.';
			}
		}
	}

	if ( is_array( $surface ) && ! empty( $surface['slots'] ) ) {
		$lines[] = '';
		$lines[] = 'Slots:';
		foreach ( $surface['slots'] as $slot ) {
			$kind    = ! empty( $slot['kind'] ) ? ' (' . (string) $slot['kind'] . ')' : '';
			$lines[] = '- ' . (string) $slot['id'] . ': ' . (string) $slot['title'] . $kind;
		}
	}

	if ( is_array( $surface ) && ! empty( $surface['scopes'] ) ) {
		$lines[] = '';
		$lines[] = 'Permission scopes:';
		foreach ( $surface['scopes'] as $scope ) {
			$lines[] = '- ' . (string) $scope['id'] . ': ' . (string) $scope['title'];
		}
	}

	if ( ! empty( $doc['endpoints'] ) ) {
		$lines[] = '';
		$lines[] = 'REST endpoints:';
		foreach ( $doc['endpoints'] as $ep ) {
			$lines[] = '- ' . (string) $ep['method'] . ' ' . (string) $ep['path'] . ' — ' . (string) $ep['description'];
		}
	}

	if ( ! empty( $doc['mcpAbilities'] ) ) {
		$lines[] = '';
		$lines[] = 'MCP abilities:';
		foreach ( $doc['mcpAbilities'] as $ability ) {
			$lines[] = '- ' . (string) $ability['name'] . ' — ' . (string) $ability['description'];
		}
	}

	$lines[] = '';
	$lines[] = 'Site-wide activation and non-self-service permission grants require human approval in the host admin. Eligible personal customizations using only self-service scopes with no triggers activate automatically when a verified build is attached.';
	return implode( "\n", $lines ) . "\n";
}

/**
 * Whether the caller asked for plain text instead of JSON, honoring
 * explicit ?format=text|json overrides and RFC 9110 Accept quality values.
 *
 * @param WP_REST_Request $request Request.
 * @return bool
 */
function discovery_wants_text( WP_REST_Request $request ): bool {
	$format = (string) ( $request->get_param( 'format' ) ?? '' );
	if ( 'text' === $format ) {
		return true;
	}
	if ( 'json' === $format ) {
		return false;
	}
	$accept = trim( (string) $request->get_header( 'accept' ) );
	if ( '' === $accept ) {
		return false;
	}

	$best_plain    = array(
		'q'     => -1.0,
		'spec'  => -1,
		'order' => PHP_INT_MAX,
	);
	$best_markdown = array(
		'q'     => -1.0,
		'spec'  => -1,
		'order' => PHP_INT_MAX,
	);
	$best_json     = array(
		'q'     => -1.0,
		'spec'  => -1,
		'order' => PHP_INT_MAX,
	);

	foreach ( explode( ',', $accept ) as $index => $part ) {
		$segments = array_map( 'trim', explode( ';', $part ) );
		$range    = strtolower( (string) ( $segments[0] ?? '' ) );
		if ( '' === $range ) {
			continue;
		}
		$q     = 1.0;
		$valid = true;
		$count = count( $segments );
		for ( $i = 1; $i < $count; $i++ ) {
			$param = $segments[ $i ];
			if ( '' === $param ) {
				continue;
			}
			$eq = strpos( $param, '=' );
			if ( false === $eq ) {
				continue;
			}
			$key = strtolower( trim( substr( $param, 0, $eq ) ) );
			if ( 'q' !== $key ) {
				continue;
			}
			$val = trim( substr( $param, $eq + 1 ) );
			if ( 1 !== preg_match( '/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/', $val ) ) {
				$valid = false;
				break;
			}
			$q = (float) $val;
			break;
		}
		if ( ! $valid ) {
			continue;
		}

		$plain_spec = -1;
		if ( 'text/plain' === $range ) {
			$plain_spec = 2;
		} elseif ( 'text/*' === $range ) {
			$plain_spec = 1;
		} elseif ( '*/*' === $range ) {
			$plain_spec = 0;
		}
		if ( $plain_spec >= 0 && ( $plain_spec > $best_plain['spec'] || ( $plain_spec === $best_plain['spec'] && $q > $best_plain['q'] ) ) ) {
			$best_plain = array(
				'q'     => $q,
				'spec'  => $plain_spec,
				'order' => $index,
			);
		}

		if ( 'text/markdown' === $range && ( 2 > $best_markdown['spec'] || $q > $best_markdown['q'] ) ) {
			$best_markdown = array(
				'q'     => $q,
				'spec'  => 2,
				'order' => $index,
			);
		}

		$json_spec = -1;
		if ( 'application/json' === $range ) {
			$json_spec = 2;
		} elseif ( 'application/*' === $range ) {
			$json_spec = 1;
		} elseif ( '*/*' === $range ) {
			$json_spec = 0;
		}
		if ( $json_spec >= 0 && ( $json_spec > $best_json['spec'] || ( $json_spec === $best_json['spec'] && $q > $best_json['q'] ) ) ) {
			$best_json = array(
				'q'     => $q,
				'spec'  => $json_spec,
				'order' => $index,
			);
		}
	}

	// Never serve a text/plain response when text/plain itself was explicitly excluded.
	if ( $best_plain['spec'] >= 0 && $best_plain['q'] <= 0.0 ) {
		return false;
	}

	$best_text = $best_plain;
	if ( $best_markdown['q'] > 0.0 ) {
		if (
			$best_text['q'] <= 0.0
			|| $best_markdown['q'] > $best_text['q']
			|| ( $best_markdown['q'] === $best_text['q'] && $best_markdown['spec'] > $best_text['spec'] )
			|| ( $best_markdown['q'] === $best_text['q'] && $best_markdown['spec'] === $best_text['spec'] && $best_markdown['order'] < $best_text['order'] )
		) {
			$best_text = $best_markdown;
		}
	}

	if ( $best_text['q'] <= 0.0 ) {
		return false;
	}
	if ( 0 === $best_text['spec'] && 0 === $best_json['spec'] ) {
		return false;
	}
	if ( $best_json['q'] <= 0.0 ) {
		return true;
	}
	if ( $best_text['q'] !== $best_json['q'] ) {
		return $best_text['q'] > $best_json['q'];
	}
	if ( $best_text['spec'] !== $best_json['spec'] ) {
		return $best_text['spec'] > $best_json['spec'];
	}
	return $best_text['order'] < $best_json['order'];
}

/**
 * REST callback for GET /graft/v1/discover.
 *
 * @param WP_REST_Request $request Request.
 * @return WP_REST_Response
 */
function rest_discover( WP_REST_Request $request ): WP_REST_Response {
	$doc = discovery_document();
	if ( discovery_wants_text( $request ) ) {
		$response = new WP_REST_Response( $doc['help'], 200 );
		$response->header( 'Content-Type', 'text/plain; charset=utf-8' );
		return $response;
	}
	return new WP_REST_Response( $doc, 200 );
}

/**
 * Returns the discovery REST URL for signed-in authors, or null when the
 * current user cannot author customizations.
 *
 * @return string|null
 */
function discovery_link_url(): ?string {
	if ( ! can_author_personal() ) {
		return null;
	}
	return rest_url( REST_NAMESPACE . '/discover' );
}

/**
 * Emits an HTTP Link header for /graft/v1/discover on wp-admin requests for
 * signed-in authors only. Never emitted to public visitors.
 */
function emit_discovery_link_header(): void {
	if ( ! is_admin() || headers_sent() ) {
		return;
	}
	$url = discovery_link_url();
	if ( null !== $url ) {
		header( 'Link: <' . esc_url_raw( $url ) . '>; rel="graft-discovery"', false );
	}
}

/**
 * Emits a <link rel="graft-discovery"> tag in wp-admin <head> for signed-in
 * authors only.
 */
function emit_discovery_link_tag(): void {
	if ( ! is_admin() ) {
		return;
	}
	$url = discovery_link_url();
	if ( null !== $url ) {
		printf( '<link rel="graft-discovery" href="%s" />' . "\n", esc_url( $url ) );
	}
}
