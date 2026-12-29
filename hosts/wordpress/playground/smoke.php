<?php
/**
 * Smoke test for the Graft plugin: seeds users and posts, then runs the
 * abilities as each user and checks results and permission decisions.
 * Prints one JSON line: { "wp", "php", "checks": [{ "name", "ok", "detail" }] }.
 */

require getenv( 'GRAFT_ROOT' ) . '/wordpress/wp-load.php';

// Smoke test users never log in with passwords; keep bcrypt cost minimal in PHP-WASM.
add_filter(
	'wp_hash_password_options',
	static function (): array {
		return array( 'cost' => 4 );
	}
);

$checks = array();
function check( string $name, bool $ok, $detail = null ): void {
	global $checks;
	$checks[] = array(
		'name'   => $name,
		'ok'     => $ok,
		'detail' => $detail,
	);
}

function user( string $role ): int {
	$login = 'graft-' . $role;
	$user  = get_user_by( 'login', $login );
	return $user ? $user->ID : wp_insert_user(
		array(
			'user_login'   => $login,
			'user_pass'    => wp_generate_password(),
			'role'         => $role,
			'display_name' => ucfirst( $role ),
		)
	);
}

function user_named( string $role, string $login ): int {
	return wp_insert_user(
		array(
			'user_login' => 'graft-' . $login,
			'user_pass'  => wp_generate_password(),
			'role'       => $role,
		)
	);
}

function run( string $ability, $input = null ) {
	$result = wp_get_ability( $ability )->execute( $input );
	return is_wp_error( $result ) ? array( 'error' => $result->get_error_code() ) : $result;
}

function ids( array $result ): array {
	return array_map(
		static function ( $item ) {
			return $item['id'];
		},
		$result['items'] ?? array()
	);
}

$editor      = user( 'editor' );
$contributor = user( 'contributor' );
$subscriber  = user( 'subscriber' );

$pending = wp_insert_post(
	array(
		'post_title'  => 'Draft A',
		'post_status' => 'pending',
		'post_author' => $contributor,
	)
);
$draft   = wp_insert_post(
	array(
		'post_title'  => 'Draft B',
		'post_status' => 'draft',
		'post_author' => $editor,
	)
);

// The abilities are registered with the expected annotations.
foreach ( array( 'graft/posts-list' => true, 'graft/post-update-status' => false, 'graft/post-update-review-status' => false ) as $name => $readonly ) {
	$ability = wp_get_ability( $name );
	check( "$name is registered", (bool) $ability );
	check( "$name readonly annotation", $ability && $readonly === $ability->get_meta_item( 'annotations' )['readonly'] );
}

// Editor.
wp_set_current_user( $editor );
$list = run( 'graft/posts-list', array( 'status' => array( 'pending' ) ) );
check( 'editor lists only pending posts', ids( $list ) === array( $pending ), $list );
check( 'editor may publish the pending post', ( $list['items'][0]['can']['publish'] ?? null ) === true, $list );
check( 'dates are RFC 3339 UTC', (bool) preg_match( '/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/', $list['items'][0]['date'] ?? '' ), $list['items'][0]['date'] ?? null );
check( 'author is resolved', ( $list['items'][0]['author']['name'] ?? '' ) === 'Contributor', $list['items'][0]['author'] ?? null );
check( 'default input lists all editable statuses', count( ids( run( 'graft/posts-list' ) ) ) >= 2 );

// Contributor.
wp_set_current_user( $contributor );
$list = run( 'graft/posts-list', array( 'status' => array( 'pending', 'draft' ) ) );
check( 'contributor sees only own posts', ids( $list ) === array( $pending ), $list );
check( 'contributor may not publish', ( $list['items'][0]['can']['publish'] ?? null ) === false, $list );
$denied = run( 'graft/post-update-status', array( 'id' => $pending, 'status' => 'publish' ) );
check( 'contributor cannot publish via ability', isset( $denied['error'] ), $denied );
check( 'post is still pending', 'pending' === get_post_status( $pending ) );

// Contributor moves their own post between draft and pending review, and no further.
$own = wp_insert_post(
	array(
		'post_title'  => 'Draft F',
		'post_status' => 'draft',
		'post_author' => $contributor,
	)
);
$moved = run( 'graft/post-update-review-status', array( 'id' => $own, 'status' => 'pending' ) );
check( 'contributor sends own draft for review', ( $moved['status'] ?? null ) === 'pending', $moved );
$moved = run( 'graft/post-update-review-status', array( 'id' => $own, 'status' => 'draft' ) );
check( 'contributor takes it back to draft', ( $moved['status'] ?? null ) === 'draft', $moved );
$denied = run( 'graft/post-update-review-status', array( 'id' => $own, 'status' => 'publish' ) );
check( 'the review ability never publishes', isset( $denied['error'] ) && 'draft' === get_post_status( $own ), $denied );
$denied = run( 'graft/post-update-review-status', array( 'id' => $draft, 'status' => 'pending' ) );
check( "contributor cannot move someone else's draft", isset( $denied['error'] ) && 'draft' === get_post_status( $draft ), $denied );
wp_delete_post( $own, true );

// Subscriber.
wp_set_current_user( $subscriber );
$denied = run( 'graft/posts-list' );
check( 'subscriber cannot list posts', isset( $denied['error'] ), $denied );

// Editor approves.
wp_set_current_user( $editor );
$updated = run( 'graft/post-update-status', array( 'id' => $pending, 'status' => 'publish' ) );
check( 'editor publishes the pending post', ( $updated['status'] ?? null ) === 'publish', $updated );
check( 'post is published', 'publish' === get_post_status( $pending ) );
check( 'pending queue is empty', ids( run( 'graft/posts-list', array( 'status' => array( 'pending' ) ) ) ) === array() );

$invalid = run( 'graft/post-update-status', array( 'id' => $draft, 'status' => 'trash' ) );
check( 'invalid status is rejected by the input schema', isset( $invalid['error'] ), $invalid );

$live = wp_insert_post(
	array(
		'post_title'  => 'Post G',
		'post_status' => 'publish',
		'post_author' => $editor,
	)
);
$denied = run( 'graft/post-update-review-status', array( 'id' => $live, 'status' => 'pending' ) );
check( 'the review ability does not unpublish, even for an editor', isset( $denied['error'] ) && 'publish' === get_post_status( $live ), $denied );
wp_delete_post( $live, true );

// The surface only lists capabilities whose ability exists.
$surface = Graft\host_surface();
check( 'surface lists the graft capabilities', isset( $surface['capabilities']['posts.list'], $surface['capabilities']['posts.update_status'] ) );

// ---------------------------------------------------------------------------
// Store, lifecycle and gateway (milestone 3).
// ---------------------------------------------------------------------------

$examples = json_decode( (string) file_get_contents( getenv( 'GRAFT_ROOT' ) . '/graft-fixtures/examples.json' ), true );
$queue    = $examples['review-queue'];
$admin    = user( 'administrator' );

function call( string $spec, string $capability, $input = null ) {
	$request = new WP_REST_Request( 'POST', '/graft/v1/call' );
	$request->set_body_params( array( 'spec' => $spec, 'capability' => $capability, 'input' => $input ) );
	$response = rest_do_request( $request );
	$data     = $response->get_data();
	return array(
		'status' => $response->get_status(),
		'code'   => $data['code'] ?? null,
		'data'   => $data,
	);
}

check( 'PHP and TypeScript hash specs the same', Graft\hash_spec( $queue['source'] ) === $queue['hash'] && $queue['build']['spec']['hash'] === $queue['hash'] );
check( 'and trailing spaces JavaScript trims but rtrim() does not', Graft\hash_spec( str_replace( "\n", "\u{00A0}\u{2028}\n", $queue['source'] ) ) === $queue['hash'] );
check( 'PHP hash ignores CRLF and trailing spaces', Graft\hash_spec( str_replace( "\n", "  \r\n", $queue['source'] ) ) === $queue['hash'] );
check( 'the plugin recognizes this surface', null !== Graft\current_surface() && Graft\current_surface()['hash'] === $queue['build']['surface']['hash'], Graft\current_surface()['hash'] ?? null );
check( 'the lifecycle table is loaded', 'draft' === Graft\lifecycle()['initial'] && count( Graft\lifecycle()['transitions'] ) > 10 );

wp_set_current_user( $admin );
$bad = Graft\create_version( array( 'source' => 'x', 'manifest' => array_merge( $queue['manifest'], array( 'permissions' => array( 'comments:write' ) ) ) ) );
check( 'unknown permission scopes are rejected', is_wp_error( $bad ) );

$v1 = Graft\create_version( array( 'source' => $queue['source'], 'manifest' => $queue['manifest'], 'title' => $queue['title'] ) );
check( 'a new spec starts as version 1 in draft', 1 === ( $v1['version'] ?? null ) && 'draft' === $v1['state'], $v1 );
$again = Graft\create_version( array( 'source' => $queue['source'] . "\n", 'manifest' => $queue['manifest'] ) );
check( 'saving the same content again is a no-op', 1 === ( $again['version'] ?? null ) );

$unverified = Graft\attach_build( 'review-queue', 1, $queue['build'], null );
check( 'an unverified build does not change the state', 'draft' === ( $unverified['state'] ?? null ), $unverified['state'] ?? $unverified );

$wrong       = $queue['build'];
$wrong['spec']['hash'] = 'sha256:' . str_repeat( '0', 64 );
check( 'a build for other content is rejected', is_wp_error( Graft\attach_build( 'review-queue', 1, $wrong, array( 'passed' => true ) ) ) );

$old_ui                   = $queue['build'];
$old_ui['ui']['protocol'] = 'a2ui/v0.9';
$refused                  = Graft\attach_build( 'review-queue', 1, $old_ui, array( 'passed' => true ) );
check( 'a build in a UI protocol the renderer does not draw is refused, however it was verified', is_wp_error( $refused ) && 'graft_ui_protocol' === $refused->get_error_code(), $refused );

$verified = Graft\attach_build( 'review-queue', 1, $queue['build'], array( 'passed' => true, 'runner' => 'smoke' ) );
check( 'a verified build without a grant needs approval', 'needs_approval' === ( $verified['state'] ?? null ), $verified['state'] ?? $verified );
$swapped = Graft\attach_build( 'review-queue', 1, $queue['build'], null );
check( 'an unverified build cannot take the place of the verified one waiting for approval', is_wp_error( $swapped ) && 'graft_unverified' === $swapped->get_error_code(), $swapped );
$elsewhere                           = $queue['build'];
$elsewhere['mount']                  = array(
	'slot'  => 'dashboard.widget',
	'title' => 'Moved',
);
$elsewhere['provenance']['strategy'] = 'reanchored';
check( 'a new build cannot claim it was re-anchored to mount somewhere else than its spec', is_wp_error( Graft\attach_build( 'review-queue', 1, $elsewhere, array( 'passed' => true ) ) ) );

wp_set_current_user( $editor );
$call = call( 'review-queue', 'posts.list', array( 'status' => array( 'pending' ) ) );
check( 'a spec that is not active is not served', 403 === $call['status'] && 'graft_spec_unavailable' === $call['code'], $call );

wp_set_current_user( $admin );
$approved = Graft\approve_version( 'review-queue', 1 );
check( 'approval activates it with the requested scopes', 'active' === ( $approved['state'] ?? null ) && array( 'posts:read', 'posts.status:write' ) === ( $approved['grant']['scopes'] ?? null ), $approved );

// servable_specs() caches per user id for the request, so use users that
// have not been looked at yet for each state.
$editor2 = user_named( 'editor', 'editor2' );
wp_set_current_user( $editor2 );
$pending2 = wp_insert_post( array( 'post_title' => 'Draft D', 'post_status' => 'pending', 'post_author' => $contributor ) );
$call     = call( 'review-queue', 'posts.list', array( 'status' => array( 'pending' ) ) );
check( 'the gateway runs a granted capability the build uses', 200 === $call['status'] && ids( $call['data'] ) === array( $pending2 ), $call );
$call = call( 'review-queue', 'site.info' );
check( 'the gateway refuses capabilities the build does not use', 403 === $call['status'] && 'graft_capability_not_in_build' === $call['code'], $call );
$scopes = Graft\usable_scopes( Graft\servable_specs()['review-queue']['record'] );
check( 'editors can use both granted scopes', array( 'posts:read' => true, 'posts.status:write' => true ) === $scopes, $scopes );

$contributor2 = user_named( 'contributor', 'contributor2' );
wp_set_current_user( $contributor2 );
$call = call( 'review-queue', 'posts.update_status', array( 'id' => $pending2, 'status' => 'publish' ) );
check( 'the ability still checks WordPress permissions behind the grant', 403 === $call['status'] && 'pending' === get_post_status( $pending2 ), $call );
check( 'contributors cannot use the write scope', false === Graft\usable_scopes( Graft\servable_specs()['review-queue']['record'] )['posts.status:write'] );

$subscriber2 = user_named( 'subscriber', 'subscriber2' );
wp_set_current_user( $subscriber2 );
$call = call( 'review-queue', 'posts.list' );
check( 'users outside the audience are not served', 403 === $call['status'] && 'graft_spec_unavailable' === $call['code'], $call );

// The host moves a capability behind a new scope while the stored build is
// unchanged: the gateway must refuse the call.
$widen = static function ( array $map ): array {
	$map['posts.update_status']['scopes'][] = 'posts.publish:write';
	return $map;
};
add_filter( 'graft_surface_capability_map', $widen );
$editor3 = user_named( 'editor', 'editor3' );
wp_set_current_user( $editor3 );
$call = call( 'review-queue', 'posts.update_status', array( 'id' => $pending2, 'status' => 'publish' ) );
// Scopes are derived from the capability map, so the spec stops being
// served at all; the gateway's per-capability check stays as a second line.
check( 'a capability moved behind a new scope is refused', 403 === $call['status'] && in_array( $call['code'], array( 'graft_spec_unavailable', 'graft_not_granted' ), true ) && 'pending' === get_post_status( $pending2 ), $call );
remove_filter( 'graft_surface_capability_map', $widen );

// Narrow the grant behind the spec's back: it is no longer served at all.
$version_post = Graft\get_version_post( 'review-queue', 1 );
Graft\set_json_meta( $version_post->ID, '_graft_grant', array( 'scopes' => array( 'posts:read' ) ) );
wp_set_current_user( user_named( 'editor', 'editor3b' ) );
$call = call( 'review-queue', 'posts.list' );
check( 'a build the grant does not cover is not served', 403 === $call['status'] && 'graft_spec_unavailable' === $call['code'], $call );
Graft\set_json_meta( $version_post->ID, '_graft_grant', $approved['grant'] );

wp_set_current_user( $admin );
$v2 = Graft\create_version( array( 'source' => $queue['source'] . "\n## Notes\n\nKeep it short.\n", 'manifest' => $queue['manifest'] ) );
check( 'an edit creates version 2 with the inherited grant', 2 === ( $v2['version'] ?? null ) && $approved['grant'] === $v2['grant'], $v2 );
$build2                 = $queue['build'];
$build2['spec']['hash'] = $v2['hash'];
$v2                     = Graft\attach_build( 'review-queue', 2, $build2, array( 'passed' => true ) );
check( 'within the inherited grant it activates without approval', 'active' === ( $v2['state'] ?? null ), $v2['state'] ?? $v2 );
check( 'and supersedes version 1', 'superseded' === Graft\version_record( Graft\get_version_post( 'review-queue', 1 ) )['state'] );
$archived = Graft\apply_event( 'review-queue', 2, 'archive' );
check( 'archiving stops serving it', 'archived' === ( $archived['state'] ?? null ) && '' === get_post_meta( Graft\get_spec_post( 'review-queue' )->ID, '_graft_active_version', true ) );
check( 'invalid events are refused', is_wp_error( Graft\apply_event( 'review-queue', 2, 'approve' ) ) );

// ---------------------------------------------------------------------------
// Host changes and upgrades prepared ahead of them (milestone 6).
// ---------------------------------------------------------------------------

$qa = $examples['quick-approve'];
wp_set_current_user( $admin );
Graft\create_version( array( 'source' => $qa['source'], 'manifest' => $qa['manifest'], 'title' => $qa['title'] ) );
Graft\attach_build( 'quick-approve', 1, $qa['build'], array( 'passed' => true ) );
Graft\approve_version( 'quick-approve', 1 );
Graft\check_surface_change();
$state = static function (): string {
	return Graft\version_record( Graft\get_version_post( 'quick-approve', 1 ) )['state'];
};
check( 'quick-approve is active on surface A', 'active' === $state() );

$surface_a = Graft\current_surface();
$snapshot  = static function ( string $hash, string $fingerprint ) use ( $surface_a ) {
	return static function ( array $snapshots ) use ( $surface_a, $hash, $fingerprint ): array {
		$snapshots[ $hash ] = array_merge( $surface_a, array( 'hash' => $hash, 'fingerprint' => $fingerprint ) );
		return $snapshots;
	};
};
$with_scope = static function ( string $scope ) {
	return static function ( array $scopes ) use ( $scope ): array {
		$scopes[ $scope ] = array(
			'title' => $scope,
			'host'  => array( 'read' ),
		);
		return $scopes;
	};
};

// Host B: nothing prepared.
$hash_b  = 'sha256:' . str_repeat( 'b', 64 );
$scope_b = $with_scope( 'canary-b:read' );
add_filter( 'graft_surface_scopes', $scope_b );
add_filter( 'graft_surface_snapshots', $snapshot( $hash_b, Graft\host_fingerprint() ) );
check( 'the plugin finds the snapshot for the changed host', $hash_b === ( Graft\current_surface( true )['hash'] ?? null ) );
Graft\check_surface_change();
check( 'without a prepared build the version goes to upgrading', 'upgrading' === $state(), $state() );
wp_set_current_user( user_named( 'editor', 'editor4' ) );
check( 'an upgrading version is not served', ! isset( Graft\servable_specs()['quick-approve'] ) );

wp_set_current_user( $admin );
$build_b                    = $qa['build'];
$build_b['surface']['hash'] = $hash_b;
$attached                   = Graft\attach_build( 'quick-approve', 1, $build_b, array( 'passed' => true ) );
check( 'a verified build for the new surface makes it active again', 'active' === ( $attached['state'] ?? null ), $attached['state'] ?? $attached );
wp_set_current_user( user_named( 'editor', 'editor5' ) );
check( 'and serves that build', $hash_b === ( Graft\servable_specs()['quick-approve']['build']['surface']['hash'] ?? null ) );

// Host C: prepared in advance, but needing a wider grant.
wp_set_current_user( $admin );
$hash_c  = 'sha256:' . str_repeat( 'c', 64 );
$scope_c = $with_scope( 'canary-c:read' );
add_filter( 'graft_surface_scopes', $scope_c );
$fingerprint_c = Graft\host_fingerprint();
remove_filter( 'graft_surface_scopes', $scope_c );
add_filter( 'graft_surface_snapshots', $snapshot( $hash_c, $fingerprint_c ) );

$build_c                    = $qa['build'];
$build_c['surface']['hash'] = $hash_c;
$build_c['refs']['scopes'][] = 'posts.publish:write';
$prepared                   = Graft\attach_build( 'quick-approve', 1, $build_c, array( 'passed' => true ) );
check( 'a build needing a new scope can be prepared for an active version', 'active' === ( $prepared['state'] ?? null ), $prepared );

$moved                           = $qa['build'];
$moved['surface']['hash']        = $hash_c;
$moved['mount']                  = array(
	'slot'  => 'dashboard.widget',
	'title' => 'Moved',
);
check( 'a build mounted elsewhere is refused', is_wp_error( Graft\attach_build( 'quick-approve', 1, $moved, array( 'passed' => true ) ) ) );
$moved['provenance']['strategy'] = 'reanchored';
$moved['refs']['scopes'][]       = 'posts.publish:write';
check( 'unless it was re-anchored to a slot the surface has', ! is_wp_error( Graft\attach_build( 'quick-approve', 1, $moved, array( 'passed' => true ) ) ) );

add_filter( 'graft_surface_scopes', $scope_c );
Graft\current_surface( true );
Graft\check_surface_change();
check( 'on the change the wider build waits for approval', 'needs_approval' === $state(), $state() );
wp_set_current_user( user_named( 'editor', 'editor6' ) );
check( 'and is not served meanwhile', ! isset( Graft\servable_specs()['quick-approve'] ) );
wp_set_current_user( $admin );
$approved_c = Graft\approve_version( 'quick-approve', 1 );
check( 'approval widens the grant to what the build needs', 'active' === ( $approved_c['state'] ?? null ) && in_array( 'posts.publish:write', $approved_c['grant']['scopes'] ?? array(), true ), $approved_c );

// An update of Graft that draws another UI protocol (ADR 0019): the build stored by the earlier Graft is not served,
// the version waits as upgrading, and a build in the current protocol puts it back.
$outdate = static function ( string $spec_id, int $version ): void {
	$post   = Graft\get_version_post( $spec_id, $version );
	$builds = Graft\stored_builds( $post->ID );
	foreach ( get_object_vars( $builds ) as $entry ) {
		$entry->build->ui->protocol = 'a2ui/v0.9';
	}
	Graft\set_json_meta( $post->ID, '_graft_builds', $builds );
};
$outdate( 'quick-approve', 1 );
update_option( 'graft_ui_protocol', 'a2ui/v0.9' );
wp_set_current_user( user_named( 'editor', 'editor7' ) );
check( 'a stored build in a UI protocol the site no longer draws is not served', ! isset( Graft\servable_specs()['quick-approve'] ) );
$outdated_reason = Graft\not_served_reason( Graft\version_record( Graft\get_version_post( 'quick-approve', 1 ) ) );
check( 'and says why', 'outdated_ui' === ( $outdated_reason['code'] ?? null ), $outdated_reason );
wp_set_current_user( $admin );
Graft\check_surface_change();
check( 'on the protocol change the version goes to upgrading', 'upgrading' === $state(), $state() );
check( 'and the protocol drawn now is remembered', Graft\UI_PROTOCOL === get_option( 'graft_ui_protocol' ) );
$upgraded_c = Graft\attach_build( 'quick-approve', 1, $build_c, array( 'passed' => true ) );
check( 'a verified build in the current protocol makes it active again', 'active' === ( $upgraded_c['state'] ?? null ), $upgraded_c['state'] ?? $upgraded_c );
wp_set_current_user( user_named( 'editor', 'editor8' ) );
check( 'and serves that build', Graft\UI_PROTOCOL === ( Graft\servable_specs()['quick-approve']['build']['ui']['protocol'] ?? null ) );
wp_set_current_user( $admin );

// The same, on a copy of the spec whose versions wait for approval.
$qp_manifest = array_merge( $qa['manifest'], array( 'id' => 'qa-protocol' ) );
$qp_build    = static function ( string $source ) use ( $qa, $hash_c ): array {
	$build                    = $qa['build'];
	$build['surface']['hash'] = $hash_c;
	$build['spec']['id']   = 'qa-protocol';
	$build['spec']['hash'] = Graft\hash_spec( $source );
	return $build;
};
$qp_state = static function ( int $version ): string {
	return Graft\version_record( Graft\get_version_post( 'qa-protocol', $version ) )['state'];
};
Graft\create_version( array( 'source' => $qa['source'], 'manifest' => $qp_manifest, 'title' => 'QA protocol' ) );
Graft\attach_build( 'qa-protocol', 1, $qp_build( $qa['source'] ), array( 'passed' => true ) );
check( 'a version waits for approval', 'needs_approval' === $qp_state( 1 ), $qp_state( 1 ) );
$outdate( 'qa-protocol', 1 );
Graft\approve_version( 'qa-protocol', 1 );
check( 'approving a version whose build is in a protocol the site no longer draws leaves it upgrading', 'upgrading' === $qp_state( 1 ), $qp_state( 1 ) );

$qp_source_2 = $qa['source'] . "\nA second version.\n";
Graft\create_version( array( 'source' => $qp_source_2, 'manifest' => $qp_manifest, 'title' => 'QA protocol' ) );
Graft\attach_build( 'qa-protocol', 2, $qp_build( $qp_source_2 ), array( 'passed' => true ) );
Graft\approve_version( 'qa-protocol', 2 );
check( 'a newer version activated meanwhile is active', 'active' === $qp_state( 2 ), $qp_state( 2 ) );
Graft\attach_build( 'qa-protocol', 1, $qp_build( $qa['source'] ), array( 'passed' => true ) );
$qp_active = (int) get_post_meta( Graft\get_spec_post( 'qa-protocol' )->ID, '_graft_active_version', true );
check( 'and the older one upgraded later does not take its place', 2 === $qp_active && 'active' === $qp_state( 2 ) && 'upgrading' === $qp_state( 1 ), array( $qp_active, $qp_state( 1 ), $qp_state( 2 ) ) );

// ---------------------------------------------------------------------------
// Security regressions (review findings).
// ---------------------------------------------------------------------------

function rest( string $method, string $route, array $body = array() ): array {
	$request = new WP_REST_Request( $method, $route );
	$request->set_body_params( $body );
	$response = rest_do_request( $request );
	$data     = $response->get_data();
	return array(
		'status' => $response->get_status(),
		'code'   => is_array( $data ) ? ( $data['code'] ?? null ) : null,
		'data'   => $data,
	);
}

$contributor3 = user_named( 'contributor', 'contributor3' );
wp_set_current_user( $contributor3 );
$hijack = rest(
	'POST',
	'/graft/v1/specs',
	array(
		'source'   => $queue['source'] . "\nHijacked.\n",
		'manifest' => $queue['manifest'],
		'scope'    => array( 'type' => 'user' ),
	)
);
check( 'contributors cannot add versions to shared specs', 403 === $hijack['status'] && 'graft_forbidden' === $hijack['code'], $hijack );

$personal_manifest       = $queue['manifest'];
$personal_manifest['id'] = 'my-queue';
$personal_source         = str_replace( 'id: review-queue', 'id: my-queue', $queue['source'] ) . "\nOnly when views < 10, <em>never</em> otherwise.\n";
$personal                = rest(
	'POST',
	'/graft/v1/specs',
	array(
		'source'   => $personal_source,
		'manifest' => $personal_manifest,
		'scope'    => array( 'type' => 'user' ),
	)
);
check( 'contributors can create personal specs', 201 === $personal['status'], $personal );
check( 'their spec is stored as written, whatever HTML filtering applies to them', $personal_source === ( $personal['data']['source'] ?? null ) && Graft\hash_spec( $personal_source ) === ( $personal['data']['hash'] ?? null ), $personal['data']['source'] ?? null );

wp_set_current_user( $admin );
$squat = rest(
	'POST',
	'/graft/v1/specs',
	array(
		'source'   => str_replace( 'id: review-queue', 'id: my-queue', $queue['source'] ) . "\nOrg.\n",
		'manifest' => $personal_manifest,
		'scope'    => array( 'type' => 'org' ),
	)
);
check( 'an id taken by a personal spec is not silently reused org-wide', 409 === $squat['status'] && 'graft_id_in_use' === $squat['code'], $squat );

wp_set_current_user( $contributor3 );
$last = null;
for ( $i = 0; $i < 12; $i++ ) {
	$manifest       = $queue['manifest'];
	$manifest['id'] = 'mine-' . $i;
	$last           = rest(
		'POST',
		'/graft/v1/specs',
		array(
			'source'   => "spec $i",
			'manifest' => $manifest,
			'scope'    => array( 'type' => 'user' ),
		)
	);
}
check( 'people who are not admins have a spec limit', 429 === $last['status'] && 'graft_limit' === $last['code'], $last );
$long = rest(
	'POST',
	'/graft/v1/specs',
	array(
		'source'   => str_repeat( 'x', 20001 ),
		'manifest' => $personal_manifest,
		'scope'    => array( 'type' => 'user' ),
	)
);
check( 'overlong specs are refused', 400 === $long['status'], $long );

wp_set_current_user( $admin );
$bad_mount                            = $queue['manifest'];
$bad_mount['mount']['menu']['title']  = str_repeat( 'x', 41 );
check( 'mount options are validated on the server', is_wp_error( Graft\create_version( array( 'source' => 'x', 'manifest' => $bad_mount ) ) ) );

$unverified_live = Graft\attach_build( 'quick-approve', 1, $build_c, null );
check( 'an unverified build cannot replace what an active version serves', is_wp_error( $unverified_live ) && 'graft_unverified' === $unverified_live->get_error_code(), $unverified_live );

$understated                   = $qa['build'];
$understated['refs']['scopes'] = array();
check( 'scopes are derived on the server, not taken from the build', in_array( 'posts.status:write', Graft\build_scopes( $understated ), true ) );

// The plugin package for the in-browser sandbox.
wp_set_current_user( $admin );
$package = rest( 'GET', '/graft/v1/sandbox-package' );
$names   = array();
if ( 200 === $package['status'] ) {
	$zip_file = tempnam( get_temp_dir(), 'graft' );
	file_put_contents( $zip_file, base64_decode( $package['data']['zip'] ) );
	$zip = new ZipArchive();
	$zip->open( $zip_file );
	for ( $i = 0; $i < $zip->numFiles; $i++ ) {
		$names[] = $zip->getNameIndex( $i );
	}
}
check(
	'the sandbox package has the plugin but not its browser bundles',
	in_array( 'graft/graft.php', $names, true ) && in_array( 'graft/includes/store.php', $names, true ) && ! preg_grep( '#^graft/build/.*\.js$#', $names ),
	array_slice( $names, 0, 20 )
);
// Whoever may build a customization verifies it in their browser (ADR 0014): the package is the plugin's own code.
wp_set_current_user( user_named( 'subscriber', 'no-package' ) );
check( 'people who cannot write customizations do not get the sandbox package', 403 === rest( 'GET', '/graft/v1/sandbox-package' )['status'] );
wp_set_current_user( $contributor3 );
check( 'people who can, do', 200 === rest( 'GET', '/graft/v1/sandbox-package' )['status'] );
add_filter( 'graft_personal_authoring', '__return_false' );
check( 'and only administrators where a site turns writing for oneself off', 403 === rest( 'GET', '/graft/v1/sandbox-package' )['status'] );
remove_filter( 'graft_personal_authoring', '__return_false' );

// Builds are stored exactly as sent: an empty object stays an object.
wp_set_current_user( $admin );
$faithful                 = json_decode( (string) wp_json_encode( $qa['build'] ) );
$faithful->data           = new stdClass();
$faithful->provenance->id = 'faithful';
$request                  = new WP_REST_Request( 'POST', '/graft/v1/specs/quick-approve/versions/1/builds' );
$request->set_header( 'Content-Type', 'application/json' );
$request->set_body(
	(string) wp_json_encode(
		array(
			'build'        => $faithful,
			'verification' => array( 'passed' => true ),
		)
	)
);
$sent   = rest_do_request( $request );
$listed = rest_do_request( new WP_REST_Request( 'GET', '/graft/v1/specs' ) )->get_data();
$qa_out = null;
foreach ( $listed as $spec ) {
	if ( 'quick-approve' === $spec['spec_id'] ) {
		$qa_out = $spec['versions'][ count( $spec['versions'] ) - 1 ]['builds']->{ $faithful->surface->hash }->build ?? null;
	}
}
check( 'builds are returned exactly as sent, empty objects included', 200 === $sent->get_status() && is_object( $qa_out ) && is_object( $qa_out->data ) && 'faithful' === ( $qa_out->provenance->id ?? null ), array( $sent->get_status(), $qa_out->data ?? null ) );

// ---------------------------------------------------------------------------
// Content model, site surfaces and policy (ADR 0008).
// ---------------------------------------------------------------------------

wp_set_current_user( $admin );
$model = Graft\content_model();
check( 'posts and pages are exposed by default, with categories and tags', array( 'page', 'post' ) === array_keys( $model['postTypes'] ) && array( 'category', 'post_tag' ) === $model['postTypes']['post']['taxonomies'], $model );
check( 'no custom fields by default, so no posts.update_meta', ! isset( Graft\host_surface()['capabilities']['posts.update_meta'] ) && isset( Graft\host_surface()['capabilities']['posts.set_terms'] ) );

$block = wp_insert_post(
	array(
		'post_type'   => 'wp_block',
		'post_title'  => 'A pattern',
		'post_status' => 'publish',
	)
);
$refused = run( 'graft/post-update-status', array( 'id' => $block, 'status' => 'draft' ) );
check( 'abilities refuse posts of types that are not exposed', isset( $refused['error'] ) && 'publish' === get_post_status( $block ), $refused );
check( 'posts.list refuses a type that is not exposed', isset( run( 'graft/posts-list', array( 'post_type' => 'wp_block' ) )['error'] ) );

$news   = wp_insert_term( 'News', 'category' )['term_id'];
$sports = wp_insert_term( 'Sports', 'category' )['term_id'];
$story  = wp_insert_post(
	array(
		'post_title'    => 'Story',
		'post_status'   => 'draft',
		'post_author'   => $editor,
		'post_category' => array( $news ),
	)
);
wp_set_current_user( $editor );
$added = run( 'graft/post-set-terms', array( 'id' => $story, 'taxonomy' => 'category', 'terms' => array( 'sports' ), 'mode' => 'add' ) );
check( 'set_terms adds a term and keeps the others', array( 'news', 'sports' ) === wp_list_pluck( ( (array) ( $added['terms'] ?? array() ) )['category'] ?? array(), 'slug' ), $added );
$removed = run( 'graft/post-set-terms', array( 'id' => $story, 'taxonomy' => 'category', 'terms' => array( 'news' ), 'mode' => 'remove' ) );
check( 'set_terms removes a term', array( 'sports' ) === wp_list_pluck( ( (array) ( $removed['terms'] ?? array() ) )['category'] ?? array(), 'slug' ), $removed );
$unknown = run( 'graft/post-set-terms', array( 'id' => $story, 'taxonomy' => 'category', 'terms' => array( 'nope' ) ) );
check( 'set_terms never creates terms', 'graft_term_not_found' === ( $unknown['error'] ?? null ), $unknown );
$filtered = run( 'graft/posts-list', array( 'status' => array( 'draft' ), 'term' => array( 'taxonomy' => 'category', 'slug' => 'sports' ) ) );
check( 'posts.list filters by term', ids( $filtered ) === array( $story ), $filtered );
$terms = run( 'graft/terms-list', array( 'taxonomy' => 'category' ) );
check( 'terms.list lists a taxonomy with counts', in_array( 'sports', wp_list_pluck( $terms['items'] ?? array(), 'slug' ), true ), $terms );
wp_set_current_user( $contributor );
$theirs = run( 'graft/post-set-terms', array( 'id' => $story, 'taxonomy' => 'category', 'terms' => array( 'news' ) ) );
check( "contributors cannot change others' terms", isset( $theirs['error'] ) && array( 'sports' ) === wp_get_post_terms( $story, 'category', array( 'fields' => 'slugs' ) ), $theirs );

// Site surfaces.
wp_set_current_user( $admin );
$shipped = Graft\shipped_snapshots();
$known   = end( $shipped );
$forged  = $known;
$forged['hash']        = 'sha256:' . str_repeat( 'a', 64 );
$forged['fingerprint'] = 'sha256:' . str_repeat( 'b', 64 );
$stored                = Graft\store_site_surface( $forged );
check( 'a site surface must describe this site', is_wp_error( $stored ) && 'graft_invalid_surface' === $stored->get_error_code() );
// Earlier checks filter the host's surface, so give the shipped snapshot this host's fingerprint.
$same                = $known;
$same['fingerprint'] = Graft\host_fingerprint();
$again               = Graft\store_site_surface( $same );
check( 'a surface the plugin ships is not stored again', ! is_wp_error( $again ) && array() === Graft\site_surfaces(), is_wp_error( $again ) ? $again->get_error_message() : Graft\site_surfaces() );
wp_set_current_user( $contributor );
check( 'only administrators record site surfaces', 403 === rest( 'POST', '/graft/v1/surfaces', array( 'surface' => $known ) )['status'] );

// Policy.
wp_set_current_user( $admin );
$policy = array(
	'managed_by' => 'Acme Agency',
	'slots'      => array( 'dashboard.widget', 'admin.page' ),
	'scopes'     => array( 'posts:read' ),
);
add_filter(
	'graft_policy',
	static function () use ( &$policy ): array {
		return $policy;
	}
);
$row_manifest = $examples['quick-approve']['manifest'];
$slot_refused = rest( 'POST', '/graft/v1/specs', array( 'source' => 'x', 'manifest' => array_merge( $row_manifest, array( 'id' => 'row-thing' ) ) ) );
check( 'the policy refuses slots it does not allow', 403 === $slot_refused['status'] && 'graft_policy_slot' === $slot_refused['code'], $slot_refused );
$scope_refused = rest( 'POST', '/graft/v1/specs', array( 'source' => 'y', 'manifest' => array_merge( $queue['manifest'], array( 'id' => 'queue-thing' ) ) ) );
check( 'the policy refuses permissions it does not allow', 403 === $scope_refused['status'] && 'graft_policy_scope' === $scope_refused['code'], $scope_refused );
$policy_editor = user_named( 'editor', 'policy-editor' );
wp_set_current_user( $policy_editor );
$call = call( 'quick-approve', 'posts.update_status', array( 'id' => $story, 'status' => 'pending' ) );
check( 'a policy tightened after approval applies in the gateway', 403 === $call['status'] && 'graft_policy_scope' === $call['code'] && 'draft' === get_post_status( $story ), $call );
$served = Graft\servable_specs()['quick-approve']['record'] ?? null;
check( 'and in the scopes the page may use', is_array( $served ) && false === ( Graft\usable_scopes( $served )['posts.status:write'] ?? null ), $served ? Graft\usable_scopes( $served ) : null );
wp_set_current_user( $admin );
$policy['authoring'] = false;
$off                 = rest( 'POST', '/graft/v1/specs', array( 'source' => 'z', 'manifest' => array_merge( $queue['manifest'], array( 'id' => 'any-thing', 'permissions' => array( 'posts:read' ) ) ) ) );
check( 'the policy can turn authoring off', 403 === $off['status'] && 'graft_policy_authoring' === $off['code'], $off );

// Managed customizations ship as bundles.
$dir = get_temp_dir() . 'graft-managed-' . wp_generate_password( 6, false );
wp_mkdir_p( $dir );
$stale                   = $examples['stale-drafts'];
$old_ui                  = $stale['build'];
$old_ui['ui']['protocol'] = 'a2ui/v0.9';
$bundle                  = array(
	'graft'  => 1,
	'kind'   => 'customization',
	'title'  => $stale['title'],
	'spec'   => array(
		'source'   => $stale['source'],
		'manifest' => $stale['manifest'],
		'hash'     => $stale['hash'],
	),
	'builds' => array(
		// A build in a UI protocol this site does not draw is skipped, not fatal to the rest of the bundle.
		array(
			'build'        => $old_ui,
			'verification' => array( 'passed' => true ),
		),
		// A bundle exported after an import on another site carries that site's runner.
		array(
			'build'        => $stale['build'],
			'verification' => array(
				'passed' => true,
				'runner' => 'browser-import',
			),
		),
	),
);
file_put_contents( "$dir/stale-drafts.json", wp_json_encode( $bundle ) );
$policy['managed'] = $dir;
$report            = Graft\sync_managed( true );
$installed         = Graft\version_record( Graft\get_version_post( 'stale-drafts', 1 ) );
check( 'a managed bundle is installed and active without an administrator', 'active' === $installed['state'] && 'policy' === ( $installed['grant']['approved_by'] ?? null ), $report );
check( 'with its build in the UI protocol the site draws', Graft\UI_PROTOCOL === ( $installed['builds'][ $stale['build']['surface']['hash'] ]['build']['ui']['protocol'] ?? null ), $installed['builds'] ?? null );
check( 'it is marked as managed', 'Acme Agency' === Graft\managed_by( 'stale-drafts' ) );
$shipped_hash = $stale['build']['surface']['hash'];
check( 'and its build as the maintainer\'s, whatever runner the bundle carried', 'managed' === ( $installed['builds'][ $shipped_hash ]['verification']['runner'] ?? null ), $installed['builds'][ $shipped_hash ]['verification'] ?? null );
// After an update of Graft, the maintainer's next bundle replaces the build in the earlier protocol.
$here                       = Graft\current_surface( true )['hash'];
$rebuilt                    = $stale['build'];
$rebuilt['surface']['hash'] = $here;
Graft\attach_build( 'stale-drafts', 1, $rebuilt, array( 'passed' => true ) );
$outdate( 'stale-drafts', 1 );
update_option( 'graft_ui_protocol', 'a2ui/v0.9' );
Graft\check_surface_change();
$waiting_managed = Graft\version_record( Graft\get_version_post( 'stale-drafts', 1 ) )['state'];
check( 'a managed customization with a build in an earlier protocol waits as upgrading', 'upgrading' === $waiting_managed, $waiting_managed );
$shipped                         = $bundle;
$shipped['builds']               = array(
	array(
		'build'        => $rebuilt,
		'verification' => array( 'passed' => true ),
	),
);
file_put_contents( "$dir/stale-drafts.json", wp_json_encode( $shipped ) );
Graft\sync_managed( true );
$resynced = Graft\version_record( Graft\get_version_post( 'stale-drafts', 1 ) );
check( 'and its next bundle replaces that build and puts it back', 'active' === $resynced['state'] && Graft\UI_PROTOCOL === ( $resynced['builds'][ $here ]['build']['ui']['protocol'] ?? null ), array( $resynced['state'], $resynced['builds'][ $here ]['build']['ui'] ?? null ) );
// A sync cut short after saving the build left the version upgrading, and an older Graft recorded the digest
// without the protocol: the first unforced sync after the update takes the build again and puts the version back.
Graft\transition( Graft\get_version_post( 'stale-drafts', 1 ), 'host_changed' );
update_option( 'graft_managed_digest', md5( (string) wp_json_encode( array( Graft\managed_files(), Graft\policy()['managed_by'], $here ) ) ) );
Graft\sync_managed();
$finished = Graft\version_record( Graft\get_version_post( 'stale-drafts', 1 ) )['state'];
check( 'a sync after an update of Graft alone finishes an install that was cut short', 'active' === $finished, $finished );
file_put_contents( "$dir/stale-drafts.json", wp_json_encode( $bundle ) );
Graft\sync_managed( true );
$archive = rest( 'POST', '/graft/v1/specs/stale-drafts/versions/1/archive' );
check( 'administrators cannot change a managed customization', 403 === $archive['status'] && 'graft_managed' === $archive['code'], $archive );
$swap = rest(
	'POST',
	'/graft/v1/specs/stale-drafts/versions/1/builds',
	array(
		'build'        => $stale['build'],
		'verification' => array( 'passed' => true ),
	)
);
check( 'nor replace the build its maintainer shipped', 403 === $swap['status'] && 'graft_managed' === $swap['code'], $swap );
// A build made on this site for a managed customization is the site's to replace, and only the bundle installer
// marks a build as the maintainer's.
Graft\attach_build( 'stale-drafts', 1, $rebuilt, array( 'passed' => true, 'runner' => 'browser-upgrade' ) );
$site_made = rest(
	'POST',
	'/graft/v1/specs/stale-drafts/versions/1/builds',
	array(
		'build'        => $rebuilt,
		'verification' => array( 'passed' => true, 'runner' => 'managed' ),
	)
);
$runner    = Graft\version_record( Graft\get_version_post( 'stale-drafts', 1 ) )['builds'][ $here ]['verification']['runner'] ?? null;
check( 'but a build made on this site can be replaced, and not passed off as the maintainer\'s', 200 === $site_made['status'] && 'managed' !== $runner, array( $site_made['status'], $site_made['code'] ?? null, $runner ) );
// A build an earlier install kept the bundle's runner for is marked as the maintainer's on the next sync.
$managed_post                                  = Graft\get_version_post( 'stale-drafts', 1 );
$managed_builds                                = Graft\stored_builds( $managed_post->ID );
$managed_builds->{ $shipped_hash }->verification->runner = 'browser-import';
Graft\set_json_meta( $managed_post->ID, '_graft_builds', $managed_builds );
Graft\sync_managed( true );
$reconciled = Graft\version_record( Graft\get_version_post( 'stale-drafts', 1 ) )['builds'][ $shipped_hash ]['verification']['runner'] ?? null;
check( 'a sync marks the build it ships as the maintainer\'s again', 'managed' === $reconciled, $reconciled );
// One stored unverified is not marked as it is: the bundle's verified build is attached again.
$managed_builds                                            = Graft\stored_builds( $managed_post->ID );
$managed_builds->{ $shipped_hash }->verification->passed = false;
$managed_builds->{ $shipped_hash }->verification->runner = 'browser-import';
Graft\set_json_meta( $managed_post->ID, '_graft_builds', $managed_builds );
Graft\sync_managed( true );
$reverified = Graft\version_record( Graft\get_version_post( 'stale-drafts', 1 ) )['builds'][ $shipped_hash ]['verification'] ?? null;
check( 'nor kept unverified when the bundle ships it verified', 'managed' === ( $reverified['runner'] ?? null ) && true === ( $reverified['passed'] ?? null ), $reverified );
// A build made on this site that needs more than the grant waits: the policy approves only what the maintainer shipped.
Graft\transition( Graft\get_version_post( 'stale-drafts', 1 ), 'host_changed' );
$wider                       = $rebuilt;
$wider['refs']['scopes'][]   = 'posts.publish:write';
$site_wider = rest(
	'POST',
	'/graft/v1/specs/stale-drafts/versions/1/builds',
	array(
		'build'        => $wider,
		'verification' => array( 'passed' => true, 'runner' => 'browser-upgrade' ),
	)
);
Graft\sync_managed( true );
$site_waits = Graft\version_record( Graft\get_version_post( 'stale-drafts', 1 ) );
check(
	'a wider build made on this site is not approved by the next sync',
	'needs_approval' === ( $site_wider['data']['state'] ?? null ) && 'needs_approval' === $site_waits['state'] && ! in_array( 'posts.publish:write', (array) ( $site_waits['grant']['scopes'] ?? array() ), true ),
	array( $site_wider['status'], $site_wider['data']['state'] ?? $site_wider['code'] ?? null, $site_waits['state'], $site_waits['grant'] )
);
// The maintainer's next bundle replaces it, with a build of their own that may need the wider grant too.
$maintainer_wider                     = $wider;
$maintainer_wider['refs']['scopes'][] = 'posts:read';
$shipped_wider                        = $shipped;
$shipped_wider['builds'][0]['build']  = $maintainer_wider;
file_put_contents( "$dir/stale-drafts.json", wp_json_encode( $shipped_wider ) );
$replace_report = Graft\sync_managed( true );
$replaced       = Graft\version_record( Graft\get_version_post( 'stale-drafts', 1 ) );
check(
	'until the maintainer\'s next bundle replaces it and puts the customization back',
	'active' === $replaced['state'] && 'managed' === ( $replaced['builds'][ $here ]['verification']['runner'] ?? null ) && $maintainer_wider['refs']['scopes'] === ( $replaced['builds'][ $here ]['build']['refs']['scopes'] ?? null ) && in_array( 'posts.publish:write', (array) ( $replaced['grant']['scopes'] ?? array() ), true ),
	array( $replace_report, $replaced['state'], $replaced['builds'][ $here ]['verification'] ?? null, $replaced['grant'] )
);
unlink( "$dir/stale-drafts.json" );
Graft\sync_managed( true );
check( 'a managed customization whose bundle is gone is archived', 'archived' === Graft\version_record( Graft\get_version_post( 'stale-drafts', 1 ) )['state'] && null === Graft\managed_by( 'stale-drafts' ) );
rmdir( $dir );

// ---------------------------------------------------------------------------
// Triggers (ADR 0010).
// ---------------------------------------------------------------------------

$policy = array();
wp_set_current_user( $admin );

// The runner evaluates like the TypeScript core.
$conformance = json_decode( (string) file_get_contents( getenv( 'GRAFT_ROOT' ) . '/graft-fixtures/trigger-expressions.json' ), true );
$disagree    = array();
foreach ( $conformance['cases'] as $case ) {
	$value = Graft\evaluate_trigger_value( $case['value'], $conformance['target'], (float) strtotime( $conformance['now'] ) );
	if ( Graft\canonical_json( $value ) !== Graft\canonical_json( $case['expected'] ) ) {
		$disagree[] = array( $case['value'], $value );
	}
}
check( 'trigger expressions evaluate as in the core', array() === $disagree && count( $conformance['cases'] ) > 10, $disagree );

$host_triggers = Graft\host_surface()['triggers'] ?? null;
check( 'the surface declares events and the capabilities triggers may use', isset( $host_triggers['events']['post.published'] ) && in_array( 'posts.set_terms', $host_triggers['capabilities'] ?? array(), true ) && ! in_array( 'site.info', $host_triggers['capabilities'] ?? array(), true ), $host_triggers['capabilities'] ?? null );

// The automation user.
$service = Graft\service_user_id();
check( 'the automation user exists and has no role', $service > 0 && array() === get_userdata( $service )->roles );
check( 'nobody can sign in as the automation user', is_wp_error( wp_authenticate( Graft\SERVICE_LOGIN, 'anything' ) ) && is_wp_error( apply_filters( 'authenticate', get_userdata( $service ), Graft\SERVICE_LOGIN, '' ) ) );
check( 'the automation user has no application passwords', false === wp_is_application_passwords_available_for_user( get_userdata( $service ) ) );
check( 'outside a run it can do nothing', ! user_can( $service, 'read' ) && ! user_can( $service, 'edit_posts' ) );
$inside = Graft\as_service_user(
	array( 'posts:read' ),
	static function () use ( $service ): array {
		return array( get_current_user_id() === $service, current_user_can( 'edit_others_posts' ), current_user_can( 'manage_options' ), current_user_can( 'publish_posts' ) );
	}
);
check( 'in a run it has what its grant maps to, and nothing that manages the site', array( true, true, false, false ) === $inside, $inside );
check( 'after a run the previous user is back', get_current_user_id() === $admin && ! user_can( $service, 'edit_posts' ) );

// A customization with triggers: attached, verified, approved. Earlier
// checks changed the host's surface, so the build targets the current one.
$wtl                            = $examples['waiting-too-long'];
$wtl['build']['surface']['hash'] = Graft\current_surface( true )['hash'];
$created = Graft\create_version(
	array(
		'source'   => $wtl['source'],
		'manifest' => $wtl['manifest'],
		'title'    => $wtl['title'],
	)
);
$bad     = $wtl['build'];
unset( $bad['triggers']['clear-on-publish'] );
check( "a build without the spec's triggers is refused", is_wp_error( Graft\attach_build( 'waiting-too-long', $created['version'], $bad, array( 'passed' => true ) ) ) );
$often                                              = $wtl['build'];
$often['triggers']['flag-stale']['schedule']['every'] = '1h';
$hourly = Graft\attach_build( 'waiting-too-long', $created['version'], $often, array( 'passed' => true ) );
check( 'a build whose trigger runs more often than the spec says is refused', is_wp_error( $hourly ) && 'graft_build_mismatch' === $hourly->get_error_code(), $hourly );
$attached = Graft\attach_build( 'waiting-too-long', $created['version'], $wtl['build'], array( 'passed' => true ) );
check( 'a build with triggers needs approval', 'needs_approval' === ( $attached['state'] ?? null ), $attached['state'] ?? $attached );
$approved_t = Graft\approve_version( 'waiting-too-long', $created['version'] );
check(
	'approval grants each trigger only what the spec lists for it',
	array(
		'flag-stale'       => array( 'posts:read', 'posts.terms:write' ),
		'clear-on-publish' => array( 'posts.terms:write' ),
	) === ( $approved_t['grant']['triggers'] ?? null ) && array( 'posts:read' ) === $approved_t['grant']['scopes'],
	$approved_t['grant'] ?? $approved_t
);
$bad_manifest                                   = $wtl['manifest'];
$bad_manifest['triggers']['flag-stale']['schedule'] = array( 'every' => '1h' );
$bad_manifest['triggers']['clear-on-publish']['event'] = 'post.deleted';
check( 'manifests with unknown events are refused', is_wp_error( Graft\validate_manifest( $bad_manifest ) ) );
$newline_id       = $wtl['manifest'];
$newline_id['id'] = $newline_id['id'] . "\n";
$newline_trigger  = $wtl['manifest'];
$newline_trigger['triggers'] = array( "flag-stale\n" => $newline_trigger['triggers']['flag-stale'] );
check(
	'ids with a trailing newline are refused, so ids stay whitespace-free',
	is_wp_error( Graft\validate_manifest( $newline_id ) ) && is_wp_error( Graft\validate_manifest( $newline_trigger ) ) && ! is_wp_error( Graft\validate_manifest( $wtl['manifest'] ) )
);

wp_insert_term( 'Waiting too long', 'post_tag', array( 'slug' => 'waiting-too-long' ) );
$old_date = static function ( int $days ): string {
	return gmdate( 'Y-m-d H:i:s', time() - $days * DAY_IN_SECONDS );
};
$stale_post = wp_insert_post( array( 'post_title' => 'Stale story', 'post_status' => 'pending', 'post_author' => $contributor, 'post_date' => $old_date( 10 ) ) );
$fresh_post = wp_insert_post( array( 'post_title' => 'Fresh story', 'post_status' => 'pending', 'post_author' => $contributor, 'post_date' => $old_date( 2 ) ) );
$tags_of    = static function ( int $id ): array {
	clean_post_cache( $id );
	return wp_list_pluck( wp_get_post_terms( $id, 'post_tag' ), 'slug' );
};

// The schedule: the first tick only starts it; the next 09:00 runs it.
$now  = time();
$runs = Graft\run_due_triggers( $now );
check( 'a new trigger waits for its first slot', array() === $runs && isset( Graft\trigger_states()['waiting-too-long/flag-stale']['since'] ) );
$tick = Graft\latest_slot( '09:00', $now + DAY_IN_SECONDS ) + 5 * MINUTE_IN_SECONDS;
$runs = Graft\run_due_triggers( $tick );
check( 'the tick after 09:00 runs it as the automation user', 1 === count( $runs ) && 'ok' === $runs[0]['status'] && $service === $runs[0]['user'], $runs );
check( 'it tags the post waiting too long, and not the fresh one', array( 'waiting-too-long' ) === $tags_of( $stale_post ) && array() === $tags_of( $fresh_post ) );
check( 'tagging does not count as touching the post', strtotime( get_post( $stale_post )->post_modified_gmt . ' UTC' ) < $now - 9 * DAY_IN_SECONDS );
check( 'it does not run twice for one slot', array() === Graft\run_due_triggers( $tick + HOUR_IN_SECONDS ) );
$next = Graft\run_due_triggers( $tick + DAY_IN_SECONDS );
check( 'the next morning it runs again and acts on nothing new (once)', 1 === count( $next ) && array() === $next[0]['calls'] && 0 === $next[0]['matched'], $next );
$log_t = Graft\trigger_log();
check( 'the run is in the log administrators see', 'flag-stale' === ( end( $log_t )['trigger'] ?? null ) );

// Dry runs, pausing, the kill switch.
$another = wp_insert_post( array( 'post_title' => 'Another stale story', 'post_status' => 'pending', 'post_date' => $old_date( 12 ) ) );
$dry     = rest( 'POST', '/graft/v1/triggers/waiting-too-long/flag-stale/run', array( 'dry_run' => true ) );
check( 'a dry run plans the calls and changes nothing', 200 === $dry['status'] && 'dry-run' === $dry['data']['status'] && 1 === count( $dry['data']['calls'] ) && array() === $tags_of( $another ), $dry );
rest( 'POST', '/graft/v1/triggers/waiting-too-long/flag-stale/pause' );
$paused = Graft\run_stored_trigger( 'waiting-too-long', 'flag-stale', 'manual' );
check( 'a paused trigger does not run', 'refused' === $paused['status'] && array() === $tags_of( $another ), $paused );
check( 'nor on its schedule', array() === Graft\run_due_triggers( $tick + 2 * DAY_IN_SECONDS ) );
rest( 'POST', '/graft/v1/triggers/waiting-too-long/flag-stale/resume' );
rest( 'POST', '/graft/v1/triggers/pause-all' );
$killed = Graft\run_stored_trigger( 'waiting-too-long', 'flag-stale', 'manual' );
check( 'pausing all triggers stops every one', 'refused' === $killed['status'] && null !== Graft\triggers_disabled() && array() === $tags_of( $another ), $killed );
rest( 'POST', '/graft/v1/triggers/resume-all' );
$manual = rest( 'POST', '/graft/v1/triggers/waiting-too-long/flag-stale/run' );
check( 'an administrator can run it now', 'ok' === ( $manual['data']['status'] ?? null ) && array( 'waiting-too-long' ) === $tags_of( $another ), $manual );
$listed_t = rest( 'GET', '/graft/v1/triggers' );
$entry_t  = $listed_t['data']['triggers'][0] ?? array();
check( 'administrators see each trigger with its grant, cap and next run', 200 === $listed_t['status'] && 2 === count( $listed_t['data']['triggers'] ) && 20 === ( $entry_t['limit'] ?? null ) && null !== ( $entry_t['nextRun'] ?? null ), $listed_t['data'] );
wp_set_current_user( $editor );
check( 'other people do not', 403 === rest( 'GET', '/graft/v1/triggers' )['status'] );
wp_set_current_user( $admin );

// The policy.
$policy['triggers'] = false;
$forbidden          = Graft\run_stored_trigger( 'waiting-too-long', 'flag-stale', 'manual' );
check( 'a policy that forbids triggers stops them', 'refused' === $forbidden['status'] && null !== Graft\triggers_disabled(), $forbidden );
$saved = rest( 'POST', '/graft/v1/specs', array( 'source' => $wtl['source'] . "\n", 'manifest' => $wtl['manifest'] ) );
check( 'and refuses new specs with triggers', 403 === $saved['status'] && 'graft_policy_trigger' === $saved['code'], $saved );
$policy['triggers'] = array( 'scopes' => array( 'posts:read' ) );
$narrow             = Graft\run_stored_trigger( 'waiting-too-long', 'flag-stale', 'manual' );
check( 'a policy can narrow what triggers may be granted', 'refused' === $narrow['status'] && false !== strpos( $narrow['error'], 'categories, tags' ), $narrow );
$policy['triggers'] = array( 'events' => array( 'post.submitted' ) );
check( 'and which events they may run on', is_wp_error( Graft\policy_allows_version( 'waiting-too-long', $created['version'] ) ) );
$policy = array();

// The gateway, for a trigger's calls.
$refusals = count( Graft\audit_log() );
$outside  = Graft\as_service_user(
	array( 'posts:read', 'posts.status:write' ),
	static function () use ( $wtl, $stale_post ) {
		return Graft\trigger_call( 'waiting-too-long', 'flag-stale', $wtl['build']['triggers']['flag-stale'], 'posts.update_status', array( 'id' => $stale_post, 'status' => 'publish' ), array( 'posts:read', 'posts.status:write' ), false );
	}
);
$audit_t  = Graft\audit_log();
$logged   = end( $audit_t );
check( "a trigger cannot call what it does not declare, and the refusal is logged with the trigger", is_wp_error( $outside ) && 'pending' === get_post_status( $stale_post ) && count( Graft\audit_log() ) > $refusals && 'flag-stale' === ( $logged['trigger'] ?? null ) && $service === $logged['user'], $logged );
$ungranted = Graft\as_service_user(
	array( 'posts:read' ),
	static function () use ( $wtl, $stale_post ) {
		return Graft\trigger_call( 'waiting-too-long', 'flag-stale', $wtl['build']['triggers']['flag-stale'], 'posts.set_terms', array( 'id' => $stale_post, 'taxonomy' => 'post_tag', 'terms' => array( 'waiting-too-long' ), 'mode' => 'remove' ), array( 'posts:read' ), false );
	}
);
check( 'nor what its grant does not cover', is_wp_error( $ungranted ) && 'graft_not_granted' === $ungranted->get_error_code() && array( 'waiting-too-long' ) === $tags_of( $stale_post ) );

// Events.
wp_set_current_user( $editor );
wp_update_post( array( 'ID' => $stale_post, 'post_status' => 'publish' ) );
$job = wp_next_scheduled( 'graft_trigger_event', array( 'waiting-too-long', 'clear-on-publish', $stale_post, 'post.published' ) );
check( 'publishing queues the event trigger instead of running it in the request', false !== $job && array( 'waiting-too-long' ) === $tags_of( $stale_post ) );
wp_set_current_user( 0 );
$event_run = Graft\run_event_trigger( 'waiting-too-long', 'clear-on-publish', $stale_post, 'post.published' );
check( 'the event job takes the tag off as the automation user', 'ok' === ( $event_run['status'] ?? null ) && array() === $tags_of( $stale_post ), $event_run );
Graft\as_service_user(
	array( 'posts:read', 'posts.status:write' ),
	static function () use ( $another ): void {
		wp_update_post( array( 'ID' => $another, 'post_status' => 'publish' ) );
	}
);
check( 'events a trigger run causes start no other trigger', false === wp_next_scheduled( 'graft_trigger_event', array( 'waiting-too-long', 'clear-on-publish', $another, 'post.published' ) ) );
Graft\update_trigger_state( 'waiting-too-long/clear-on-publish', array( 'event_runs' => array_fill( 0, 60, time() ) ) );
$limited = Graft\run_event_trigger( 'waiting-too-long', 'clear-on-publish', $another, 'post.published' );
check( 'event triggers are rate-limited', 'rate-limited' === ( $limited['status'] ?? null ) && array( 'waiting-too-long' ) === $tags_of( $another ), $limited );

// A trigger that keeps failing pauses itself.
wp_delete_term( (int) get_term_by( 'slug', 'waiting-too-long', 'post_tag' )->term_id, 'post_tag' );
foreach ( array( 1, 2, 3 ) as $day ) {
	$failing = wp_insert_post( array( 'post_title' => "Failing $day", 'post_status' => 'pending', 'post_date' => $old_date( 20 ) ) );
	$failed  = Graft\run_stored_trigger( 'waiting-too-long', 'flag-stale', 'manual' );
}
$state_t = Graft\trigger_states()['waiting-too-long/flag-stale'];
check( 'three failed runs in a row pause the trigger', 'failed' === $failed['status'] && ! empty( $state_t['paused'] ) && 3 === $state_t['failures'], array( $failed, $state_t ) );

// Customizations people write for themselves (ADR 0014).
$self = user_named( 'contributor', 'self-service' );
wp_set_current_user( $self );
$waiting                   = $examples['waiting-posts'];
$mine_source               = str_replace( array( 'id: waiting-posts', 'audience: [editor, administrator]' ), array( 'id: my-waiting', 'audience: [editor, administrator, contributor]' ), $waiting['source'] );
$mine_manifest             = $waiting['manifest'];
$mine_manifest['id']       = 'my-waiting';
$mine_manifest['audience'] = array( 'editor', 'administrator', 'contributor' );
$mine_build                = $waiting['build'];
$mine_build['spec']        = array(
	'id'   => 'my-waiting',
	'hash' => Graft\hash_spec( $mine_source ),
);
$mine_build['surface']['hash'] = Graft\current_surface( true )['hash'];
$mine = rest(
	'POST',
	'/graft/v1/specs',
	array(
		'source'   => $mine_source,
		'manifest' => $mine_manifest,
		'scope'    => array( 'type' => 'user' ),
	)
);
$unchecked = rest( 'POST', '/graft/v1/specs/my-waiting/versions/1/builds', array( 'build' => $mine_build ) );
check( 'people cannot save a build of their own that has not passed its checks', 201 === $mine['status'] && 400 === $unchecked['status'] && 'graft_unverified' === $unchecked['code'], array( $mine, $unchecked ) );
$live = rest(
	'POST',
	'/graft/v1/specs/my-waiting/versions/1/builds',
	array(
		'build'        => $mine_build,
		'verification' => array(
			'passed' => true,
			'runner' => 'browser',
		),
	)
);
check(
	'a customization that only reads, for its author alone, goes live without an administrator',
	'active' === ( $live['data']['state'] ?? null ) && $self === ( $live['data']['grant']['approved_by'] ?? null ) && isset( Graft\servable_specs()['my-waiting'] ),
	$live
);
$live_record = Graft\version_record( Graft\get_version_post( 'my-waiting', 1 ) );
$not_for_me                         = $live_record;
$not_for_me['manifest']['audience'] = array( 'editor' );
check( 'it is shown to its author as one of the roles its spec names, the ones its checks ran as', Graft\applies_to_user( $live_record, wp_get_current_user() ) && ! Graft\applies_to_user( $not_for_me, wp_get_current_user() ) );
check( 'its verification is marked as its author\'s', 'author' === ( $live_record['builds'][ $mine_build['surface']['hash'] ]['verification']['runner'] ?? null ) );
$own = rest( 'GET', '/graft/v1/specs' );
check( 'people see the customizations they wrote, and no others', 200 === $own['status'] && array( 'my-waiting' ) === array_column( $own['data'], 'spec_id' ), array_column( (array) $own['data'], 'spec_id' ) );
check( 'they cannot take down the site\'s', 403 === rest( 'POST', '/graft/v1/specs/review-queue/versions/2/archive' )['status'] );

$writes_manifest       = $queue['manifest'];
$writes_manifest['id'] = 'my-approvals';
$writes_source         = str_replace( 'id: review-queue', 'id: my-approvals', $queue['source'] );
$writes_build          = $queue['build'];
$writes_build['spec']  = array(
	'id'   => 'my-approvals',
	'hash' => Graft\hash_spec( $writes_source ),
);
$writes_build['surface']['hash'] = Graft\current_surface()['hash'];
rest(
	'POST',
	'/graft/v1/specs',
	array(
		'source'   => $writes_source,
		'manifest' => $writes_manifest,
		'scope'    => array( 'type' => 'user' ),
	)
);
$waits = rest(
	'POST',
	'/graft/v1/specs/my-approvals/versions/1/builds',
	array(
		'build'        => $writes_build,
		'verification' => array( 'passed' => true ),
	)
);
check( 'one that changes anything waits for an administrator', 'needs_approval' === ( $waits['data']['state'] ?? null ) && ! isset( Graft\servable_specs()['my-approvals'] ), $waits );
check( 'and its author cannot approve it', 403 === rest( 'POST', '/graft/v1/specs/my-approvals/versions/1/approve' )['status'] );

$scripted = static fn() => array(
	'output' => array(),
	'model'  => 'scripted',
);
$two      = static fn() => 2;
add_filter( 'graft_pre_generate', $scripted );
add_filter( 'graft_personal_generate_limit', $two );
$ask   = array(
	'purpose' => 'checks',
	'system'  => 's',
	'prompt'  => 'p',
	'schema'  => array( 'type' => 'object' ),
);
$calls = array( rest( 'POST', '/graft/v1/generate', $ask )['status'], rest( 'POST', '/graft/v1/generate', $ask )['status'], rest( 'POST', '/graft/v1/generate', $ask ) );
check( 'model calls go through the site, up to a daily limit a person', array( 200, 200 ) === array_slice( $calls, 0, 2 ) && 429 === $calls[2]['status'] && 'graft_generate_limit' === $calls[2]['code'], $calls );
wp_set_current_user( $admin );
check( 'administrators are not counted', 200 === rest( 'POST', '/graft/v1/generate', $ask )['status'] && 200 === rest( 'POST', '/graft/v1/generate', $ask )['status'] && 200 === rest( 'POST', '/graft/v1/generate', $ask )['status'] );
remove_filter( 'graft_pre_generate', $scripted );
remove_filter( 'graft_personal_generate_limit', $two );
check( 'the administrator sees it waiting, marked as its author\'s', in_array( 'my-approvals', array_column( rest( 'GET', '/graft/v1/specs' )['data'], 'spec_id' ), true ) );

wp_set_current_user( $self );
$down = rest( 'POST', '/graft/v1/specs/my-waiting/versions/1/archive' );
check( 'people can take down their own', 'archived' === ( $down['data']['state'] ?? null ), $down );
add_filter( 'graft_personal_authoring', '__return_false' );
check( 'a site can turn writing for oneself off', 403 === rest( 'GET', '/graft/v1/specs' )['status'] && 403 === rest( 'POST', '/graft/v1/generate', $ask )['status'] );
remove_filter( 'graft_personal_authoring', '__return_false' );

// Why a customization is not showing, safe mode, and the change log.
wp_set_current_user( $admin );
$wtl_record = Graft\version_record( Graft\get_version_post( 'waiting-too-long', $created['version'] ) );
check( 'a served customization has no reason not to show', null === Graft\not_served_reason( $wtl_record ) );
$queue_draft = Graft\version_record( Graft\get_version_post( 'my-queue', 1 ) );
check( 'one that is not live says why', 'not_active' === ( Graft\not_served_reason( $queue_draft )['code'] ?? null ) );
$listed = rest( 'GET', '/graft/v1/specs' );
check( 'and the list of customizations carries the reason', array_key_exists( 'not_served', $listed['data'][0]['versions'][0] ?? array() ), array_keys( $listed['data'][0]['versions'][0] ?? array() ) );
add_filter( 'graft_safe_mode', '__return_true' );
check(
	'safe mode serves nothing and runs nothing, and says so',
	'safe_mode' === ( Graft\not_served_reason( $wtl_record )['code'] ?? null ) && array() === Graft\trigger_specs() && null !== Graft\triggers_disabled()
);
remove_filter( 'graft_safe_mode', '__return_true' );
$changes  = rest( 'GET', '/graft/v1/changes' );
$approval = current( array_filter( $changes['data'], static fn( $entry ) => 'approve' === $entry['what'] && 'waiting-too-long' === $entry['spec'] ) );
check(
	'the change log says who approved what, newest first',
	200 === $changes['status'] && $approval && $admin === $approval['user'] && in_array( 'posts:read', $approval['granted'], true ) && isset( $approval['granted_triggers']['flag-stale'] ) && '' !== $approval['user_name'],
	$approval
);
check( 'and what was created and attached', array( 'build_attached', 'created' ) === array_values( array_unique( array_map( static fn( $entry ) => $entry['what'], array_filter( $changes['data'], static fn( $entry ) => in_array( $entry['what'], array( 'created', 'build_attached' ), true ) && 'waiting-too-long' === $entry['spec'] ) ) ) ) );
wp_set_current_user( user_named( 'editor', 'editor-changes' ) );
check( 'only administrators read it', 403 === rest( 'GET', '/graft/v1/changes' )['status'] );

// Sharing: export bundle, imports policy, and promoting a personal customization.
wp_set_current_user( $admin );
$exported = rest( 'GET', '/graft/v1/specs/review-queue/export' );
check(
	'export returns a portable CustomizationBundle with verified builds and no site-specific grant',
	200 === $exported['status']
		&& 1 === ( $exported['data']['graft'] ?? null )
		&& 'customization' === ( $exported['data']['kind'] ?? null )
		&& ! empty( $exported['data']['spec']['source'] )
		&& ! empty( $exported['data']['builds'] )
		&& ! isset( $exported['data']['grant'] ),
	$exported
);
wp_set_current_user( $self );
check( 'non-administrators cannot export a site-wide customization', 403 === rest( 'GET', '/graft/v1/specs/review-queue/export' )['status'] );
check( 'people can export their own personal customization', 200 === rest( 'GET', '/graft/v1/specs/my-approvals/export' )['status'] );
check( 'non-administrators cannot promote a personal customization', 403 === rest( 'POST', '/graft/v1/specs/my-approvals/promote' )['status'] );

wp_set_current_user( $admin );
$block_imports = static fn( array $p ): array => array_merge( $p, array( 'imports' => false ) );
add_filter( 'graft_policy', $block_imports );
$blocked_import = rest(
	'POST',
	'/graft/v1/specs',
	array(
		'source'   => str_replace( 'id: waiting-posts', 'id: imported-waiting', $waiting['source'] ),
		'manifest' => array_merge( $waiting['manifest'], array( 'id' => 'imported-waiting' ) ),
		'imported' => true,
	)
);
remove_filter( 'graft_policy', $block_imports );
check( 'policy imports: false refuses imported customizations', 403 === $blocked_import['status'] && 'graft_policy_imports' === $blocked_import['code'], $blocked_import );

$ok_import = rest(
	'POST',
	'/graft/v1/specs',
	array(
		'source'   => str_replace( 'id: waiting-posts', 'id: imported-waiting', $waiting['source'] ),
		'manifest' => array_merge( $waiting['manifest'], array( 'id' => 'imported-waiting' ) ),
		'imported' => true,
	)
);
$import_log = Graft\change_log();
check( 'importing records an imported change-log entry', 201 === $ok_import['status'] && 'imported' === ( end( $import_log )['what'] ?? null ), array( $ok_import, end( $import_log ) ) );

$promoted        = rest( 'POST', '/graft/v1/specs/my-approvals/promote' );
$promoted_record = Graft\version_record( Graft\get_version_post( 'my-approvals', 1 ) );
$promote_log     = Graft\change_log();
check(
	'promoting a personal customization moves it to site-wide needs_approval with its grant cleared',
	200 === $promoted['status']
		&& 'org' === ( $promoted_record['scope']['type'] ?? null )
		&& 'needs_approval' === $promoted_record['state']
		&& null === $promoted_record['grant']
		&& 'promoted' === ( end( $promote_log )['what'] ?? null ),
	array( $promoted, $promoted_record, end( $promote_log ) )
);
$promote_again = rest( 'POST', '/graft/v1/specs/my-approvals/promote' );
check( 'promoting a site-wide customization is refused', 400 === $promote_again['status'] && 'graft_not_personal' === $promote_again['code'], $promote_again );

// Regression: promoting a personal spec clears inherited personal grants from pending sibling versions too.
wp_set_current_user( $self );
$sib_source_v1               = str_replace( array( 'id: waiting-posts', 'audience: [editor, administrator]' ), array( 'id: my-sibling', 'audience: [editor, administrator, contributor]' ), $waiting['source'] );
$sib_manifest                = $waiting['manifest'];
$sib_manifest['id']          = 'my-sibling';
$sib_manifest['audience']    = array( 'editor', 'administrator', 'contributor' );
$sib_build_v1                = $waiting['build'];
$sib_build_v1['spec']        = array( 'id' => 'my-sibling', 'hash' => Graft\hash_spec( $sib_source_v1 ) );
$sib_build_v1['surface']['hash'] = Graft\current_surface()['hash'];
rest( 'POST', '/graft/v1/specs', array( 'source' => $sib_source_v1, 'manifest' => $sib_manifest, 'scope' => array( 'type' => 'user' ) ) );
rest( 'POST', '/graft/v1/specs/my-sibling/versions/1/builds', array( 'build' => $sib_build_v1, 'verification' => array( 'passed' => true ) ) );
$sib_source_v2               = $sib_source_v1 . "\n<!-- v2 -->\n";
$sib_build_v2                = $waiting['build'];
$sib_build_v2['spec']        = array( 'id' => 'my-sibling', 'hash' => Graft\hash_spec( $sib_source_v2 ) );
$sib_build_v2['surface']['hash'] = Graft\current_surface()['hash'];
rest( 'POST', '/graft/v1/specs', array( 'source' => $sib_source_v2, 'manifest' => $sib_manifest, 'scope' => array( 'type' => 'user' ) ) );
wp_set_current_user( $admin );
$sib_promoted = rest( 'POST', '/graft/v1/specs/my-sibling/promote' );
$sib_v2_after = Graft\version_record( Graft\get_version_post( 'my-sibling', 2 ) );
$sib_v2_built = rest( 'POST', '/graft/v1/specs/my-sibling/versions/2/builds', array( 'build' => $sib_build_v2, 'verification' => array( 'passed' => true ) ) );
check(
	'promoting clears inherited personal grants from pending sibling versions so they cannot auto-activate site-wide',
	200 === $sib_promoted['status'] && null === $sib_v2_after['grant'] && 'needs_approval' === ( $sib_v2_built['data']['state'] ?? null ),
	array( $sib_promoted, $sib_v2_after, $sib_v2_built )
);

// Regression: a zero-scope build with no grant (such as a pending sibling after promotion) still requires site-wide approval.
wp_set_current_user( $self );
$zero_source_v1                   = str_replace( array( 'id: waiting-posts', 'audience: [editor, administrator]' ), array( 'id: my-zero-scope', 'audience: [editor, administrator, contributor]' ), $waiting['source'] );
$zero_manifest                    = $waiting['manifest'];
$zero_manifest['id']              = 'my-zero-scope';
$zero_manifest['audience']        = array( 'editor', 'administrator', 'contributor' );
$zero_manifest['permissions']     = array();
$zero_build_base                  = $waiting['build'];
$zero_build_base['data']          = array();
$zero_build_base['refs']['capabilities'] = array();
$zero_build_base['refs']['scopes']       = array();
$zero_build_v1                    = $zero_build_base;
$zero_build_v1['spec']            = array( 'id' => 'my-zero-scope', 'hash' => Graft\hash_spec( $zero_source_v1 ) );
$zero_build_v1['surface']['hash'] = Graft\current_surface()['hash'];
rest( 'POST', '/graft/v1/specs', array( 'source' => $zero_source_v1, 'manifest' => $zero_manifest, 'scope' => array( 'type' => 'user' ) ) );
rest( 'POST', '/graft/v1/specs/my-zero-scope/versions/1/builds', array( 'build' => $zero_build_v1, 'verification' => array( 'passed' => true ) ) );
$zero_source_v2                   = $zero_source_v1 . "\n<!-- v2 -->\n";
$zero_build_v2                    = $zero_build_base;
$zero_build_v2['spec']            = array( 'id' => 'my-zero-scope', 'hash' => Graft\hash_spec( $zero_source_v2 ) );
$zero_build_v2['surface']['hash'] = Graft\current_surface()['hash'];
rest( 'POST', '/graft/v1/specs', array( 'source' => $zero_source_v2, 'manifest' => $zero_manifest, 'scope' => array( 'type' => 'user' ) ) );
wp_set_current_user( $admin );
$zero_promoted = rest( 'POST', '/graft/v1/specs/my-zero-scope/promote' );
$zero_v2_built = rest( 'POST', '/graft/v1/specs/my-zero-scope/versions/2/builds', array( 'build' => $zero_build_v2, 'verification' => array( 'passed' => true ) ) );
check(
	'zero-scope pending sibling after promotion still waits for site-wide approval',
	200 === $zero_promoted['status'] && 'needs_approval' === ( $zero_v2_built['data']['state'] ?? null ),
	array( $zero_promoted, $zero_v2_built )
);

// ---------------------------------------------------------------------------
// Nightly updater, MCP abilities, and bounded AI capabilities.
// ---------------------------------------------------------------------------

$update_uri = 'https://swissspidy.github.io/graft/wordpress/update.json';
check(
	'updater_host accepts HTTPS Update URIs and rejects false or HTTP',
	'swissspidy.github.io' === Graft\updater_host( $update_uri )
		&& '' === Graft\updater_host( 'false' )
		&& '' === Graft\updater_host( 'http://swissspidy.github.io/graft/wordpress/update.json' )
);
$parsed_update = Graft\updater_parse_response(
	wp_json_encode(
		array(
			'slug'    => 'graft',
			'version' => '0.1.0.20261216.120000-abc1234',
			'package' => 'https://swissspidy.github.io/graft/wordpress/graft-0.1.0.20261216.120000-abc1234.zip',
			'tested'  => '7.1',
		)
	),
	$update_uri
);
check(
	'updater_parse_response validates same-host HTTPS packages and rejects mismatched hosts, HTTP packages, or versions',
	is_array( $parsed_update )
		&& '0.1.0.20261216.120000-abc1234' === $parsed_update['version']
		&& null === Graft\updater_parse_response(
			wp_json_encode( array( 'slug' => 'graft', 'version' => '0.2.0', 'package' => 'https://evil.example/graft-0.2.0.zip' ) ),
			$update_uri
		)
		&& null === Graft\updater_parse_response(
			wp_json_encode( array( 'slug' => 'graft', 'version' => '0.1.0.20261216.120000-abc1234', 'package' => 'http://swissspidy.github.io/graft/wordpress/graft-0.1.0.20261216.120000-abc1234.zip' ) ),
			$update_uri
		)
		&& null === Graft\updater_parse_response(
			wp_json_encode( array( 'slug' => 'graft', 'version' => '0.2.0', 'package' => 'https://swissspidy.github.io/graft/wordpress/graft-0.1.0.zip' ) ),
			$update_uri
		)
		&& true === Graft\updater_check_package_version( '0.2.0', '0.2.0', '0.1.0' )
		&& is_string( Graft\updater_check_package_version( '0.3.0', '0.2.0', '0.1.0' ) )
		&& is_string( Graft\updater_check_package_version( '0.1.0', '0.1.0', '0.1.0' ) ),
	$parsed_update
);

// MCP abilities: registered with meta.mcp.public = true, and approval is never exposed as an ability.
wp_set_current_user( $admin );
$mcp_surface      = wp_get_ability( 'graft/describe-surface' );
$mcp_list         = wp_get_ability( 'graft/list-customizations' );
$mcp_save         = wp_get_ability( 'graft/save-spec' );
$mcp_attach       = wp_get_ability( 'graft/attach-build' );
$mapped_abilities = array_column( Graft\surface_capability_map(), 'ability' );
check(
	'MCP authoring abilities are registered with meta.mcp.public = true and approval is not exposed',
	$mcp_surface && $mcp_list && $mcp_save && $mcp_attach
		&& true === ( $mcp_surface->get_meta()['mcp']['public'] ?? false )
		&& true === ( $mcp_list->get_meta()['mcp']['public'] ?? false )
		&& true === ( $mcp_save->get_meta()['mcp']['public'] ?? false )
		&& true === ( $mcp_attach->get_meta()['mcp']['public'] ?? false )
		&& ! wp_has_ability( 'graft/approve-version' )
		&& ! in_array( 'graft/describe-surface', $mapped_abilities, true )
		&& ! in_array( 'graft/save-spec', $mapped_abilities, true )
		&& ! in_array( 'graft/attach-build', $mapped_abilities, true ),
	$mcp_surface ? $mcp_surface->get_meta() : null
);
// Original author cannot attach builds via MCP after a personal customization is promoted to site-wide.
wp_set_current_user( $self );
$mcp_promoted_attach = $mcp_attach->execute(
	array(
		'spec_id'      => 'my-zero-scope',
		'version'      => 1,
		'build'        => $zero_build_v1,
		'verification' => array( 'passed' => true ),
	)
);
wp_set_current_user( $admin );
check(
	'non-admin cannot attach builds via MCP to a customization promoted to site-wide',
	is_wp_error( $mcp_promoted_attach ) && 'graft_forbidden' === $mcp_promoted_attach->get_error_code(),
	$mcp_promoted_attach
);
$described_via_mcp = $mcp_surface->execute( array() );
$listed_via_mcp    = $mcp_list->execute( array() );
$live_host_surface = Graft\host_surface();
check(
	'graft/describe-surface and graft/list-customizations return live site data',
	is_array( $described_via_mcp ) && isset( $described_via_mcp['hash'], $described_via_mcp['capabilities'] )
		&& isset( $live_host_surface['capabilities']['ai.classify'], $live_host_surface['capabilities']['ai.extract'] )
		&& is_array( $listed_via_mcp ) && is_array( $listed_via_mcp['items'] ?? null ),
	$described_via_mcp
);

// Bounded AI capabilities: registered, not self-service, short-circuitable, and daily-budgeted.
check(
	'ai:read is excluded from default self-service scopes',
	! in_array( 'ai:read', Graft\self_service_scopes(), true )
		&& isset( Graft\surface_scopes()['ai:read'] )
);
$ai_classify_ability = wp_get_ability( 'graft/ai-classify' );
$ai_extract_ability  = wp_get_ability( 'graft/ai-extract' );
$ai_classify_stub    = static fn() => array( 'label' => 'urgent', 'reason' => 'Mentions deadline.' );
$ai_extract_stub     = static fn() => array( 'values' => array( 'topic' => 'budget' ) );
add_filter( 'graft_pre_ai_classify', $ai_classify_stub );
add_filter( 'graft_pre_ai_extract', $ai_extract_stub );
$classified = $ai_classify_ability ? $ai_classify_ability->execute( array( 'text' => 'Deadline tonight', 'instruction' => 'Urgency', 'labels' => array( 'urgent', 'normal' ) ) ) : null;
$extracted  = $ai_extract_ability ? $ai_extract_ability->execute( array( 'text' => 'Budget review', 'instruction' => 'Topic', 'fields' => array( 'topic' ) ) ) : null;
remove_filter( 'graft_pre_ai_classify', $ai_classify_stub );
remove_filter( 'graft_pre_ai_extract', $ai_extract_stub );
$budget_opt = Graft\ai_capability_budget_option();
delete_option( $budget_opt );
$no_connector_classify = $ai_classify_ability ? $ai_classify_ability->execute( array( 'text' => 'Deadline tonight', 'instruction' => 'Urgency', 'labels' => array( 'urgent', 'normal' ) ) ) : null;
$no_connector_extract  = $ai_extract_ability ? $ai_extract_ability->execute( array( 'text' => 'Budget review', 'instruction' => 'Topic', 'fields' => array( 'topic' ) ) ) : null;
$budget_after_501      = get_option( $budget_opt, '0' );
update_option( $budget_opt, '2', false );
$positive_limit = static fn() => 2;
add_filter( 'graft_ai_capability_daily_limit', $positive_limit );
$over_budget = Graft\spend_ai_capability_call();
remove_filter( 'graft_ai_capability_daily_limit', $positive_limit );
delete_option( $budget_opt );
check(
	'ai.classify and ai.extract execute with strict schemas, do not burn budget on 501, and enforce positive daily budget',
	is_array( $classified ) && 'urgent' === ( $classified['label'] ?? null )
		&& is_array( $extracted ) && 'budget' === ( $extracted['values']['topic'] ?? null )
		&& is_wp_error( $no_connector_classify ) && 'graft_ai_not_configured' === $no_connector_classify->get_error_code()
		&& is_wp_error( $no_connector_extract ) && 'graft_ai_not_configured' === $no_connector_extract->get_error_code()
		&& '0' === (string) $budget_after_501
		&& is_wp_error( $over_budget ) && 'graft_ai_budget_exceeded' === $over_budget->get_error_code(),
	array( $classified, $extracted, $budget_after_501, is_wp_error( $over_budget ) ? $over_budget->get_error_code() : $over_budget )
);

// AI request timeout and timeout/network error normalization.
$custom_timeout = static fn() => 180.0;
add_filter( 'graft_ai_request_timeout', $custom_timeout );
$filtered_timeout = Graft\ai_request_timeout( array( 'purpose' => 'ui' ) );
remove_filter( 'graft_ai_request_timeout', $custom_timeout );
$inf_timeout = static fn() => '1e309';
add_filter( 'graft_ai_request_timeout', $inf_timeout );
$clamped_timeout = Graft\ai_request_timeout();
remove_filter( 'graft_ai_request_timeout', $inf_timeout );
$timeout_err = Graft\normalize_ai_error(
	new WP_Error(
		'prompt_network_error',
		'Network error occurred while sending POST request: cURL error 28: Operation timed out after 30001 milliseconds with 0 bytes received',
		array( 'status' => 503 )
	)
);
$network_err = Graft\normalize_ai_error(
	new WP_Error(
		'prompt_network_error',
		'Network error occurred: Could not resolve host',
		array( 'status' => 503 )
	)
);
check(
	'ai_request_timeout defaults to 300s, rejects non-finite values, and normalize_ai_error maps timeout and network errors cleanly',
	300.0 === Graft\ai_request_timeout()
		&& 180.0 === $filtered_timeout
		&& 300.0 === $clamped_timeout
		&& 'graft_ai_timeout' === $timeout_err->get_error_code()
		&& 504 === ( $timeout_err->get_error_data()['status'] ?? null )
		&& false !== strpos( $timeout_err->get_error_message(), 'timed out' )
		&& 'graft_ai_network_error' === $network_err->get_error_code()
		&& 503 === ( $network_err->get_error_data()['status'] ?? null ),
	array( $filtered_timeout, $clamped_timeout, $timeout_err->get_error_code(), $timeout_err->get_error_data(), $network_err->get_error_code() )
);

// Google models API response filtering by modelStage and admin AI model preference setting.
$google_models_response = Graft\filter_google_models_response(
	array(
		'response' => array( 'code' => 200 ),
		'body'     => wp_json_encode(
			array(
				'models' => array(
					array( 'name' => 'models/gemini-4-argon', 'modelStage' => 'RETIRED' ),
					array( 'name' => 'models/gemini-old', 'modelStage' => 'LEGACY' ),
					array( 'name' => 'models/gemini-4-carbon', 'modelStage' => 'STABLE' ),
					array( 'name' => 'models/gemini-4-neon', 'modelStage' => 'PREVIEW' ),
					array( 'name' => 'models/gemini-no-stage' ),
				),
			)
		),
	),
	array( 'method' => 'GET' ),
	'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000'
);
$google_models_decoded  = json_decode( (string) ( $google_models_response['body'] ?? '' ), true );
$google_models_names    = array_column( $google_models_decoded['models'] ?? array(), 'name' );
$other_host_response    = Graft\filter_google_models_response(
	array(
		'response' => array( 'code' => 200 ),
		'body'     => wp_json_encode( array( 'models' => array( array( 'name' => 'models/x', 'modelStage' => 'RETIRED' ) ) ) ),
	),
	array( 'method' => 'GET' ),
	'https://example.com/v1beta/models'
);
check(
	'filter_google_models_response discards LEGACY and RETIRED stages from Google models API and leaves other hosts untouched',
	array( 'models/gemini-4-carbon', 'models/gemini-4-neon', 'models/gemini-no-stage' ) === $google_models_names
		&& 1 === count( json_decode( (string) $other_host_response['body'], true )['models'] ?? array() ),
	array( $google_models_names, $other_host_response['body'] )
);

$fake_models = static fn(): array => array(
	array( 'id' => 'gemini-4-carbon', 'name' => 'Gemini 4 Carbon', 'provider' => 'google', 'provider_name' => 'Google' ),
	array( 'id' => 'claude-sonnet-4-6', 'name' => 'Claude Sonnet 4.6', 'provider' => 'anthropic', 'provider_name' => 'Anthropic' ),
);
add_filter( 'graft_available_ai_models', $fake_models );
$auto_prefs = Graft\model_preference();
wp_set_current_user( $self );
$ai_settings_denied = rest( 'GET', '/graft/v1/ai-settings' )['status'];
wp_set_current_user( $admin );
$ai_settings_before = rest( 'GET', '/graft/v1/ai-settings' );
$ai_settings_saved  = rest( 'POST', '/graft/v1/ai-settings', array( 'model' => 'anthropic/claude-sonnet-4-6' ) );
$pinned_prefs       = Graft\model_preference();
$ai_settings_reset  = rest( 'POST', '/graft/v1/ai-settings', array( 'model' => '' ) );
remove_filter( 'graft_available_ai_models', $fake_models );
check(
	'/graft/v1/ai-settings lets admins pin or reset the preferred model while automatic selection delegates to the AI client',
	array() === $auto_prefs
		&& 403 === $ai_settings_denied
		&& 200 === $ai_settings_before['status']
		&& '' === ( $ai_settings_before['data']['model'] ?? null )
		&& 2 === count( $ai_settings_before['data']['models'] ?? array() )
		&& 200 === $ai_settings_saved['status']
		&& 'anthropic/claude-sonnet-4-6' === ( $ai_settings_saved['data']['model'] ?? null )
		&& array( array( 'anthropic', 'claude-sonnet-4-6' ) ) === $pinned_prefs
		&& '' === ( $ai_settings_reset['data']['model'] ?? null ),
	array( $auto_prefs, $ai_settings_denied, $ai_settings_saved, $pinned_prefs )
);

// ---------------------------------------------------------------------------
// Regressions: H1 (MCP & inherited-grant policy), H2 ({} preservation),
// H3 (AI delimiter, per-user cap, option pruning), M1 (servable_specs cache),
// M2 (generate bounds & no 501 quota burn), M4 (promote_spec surface & hook).
// ---------------------------------------------------------------------------

// H1: MCP graft/save-spec enforces policy_allows_manifest() & policy_allows_changing(),
// and attach_build() enforces policy_allows_manifest() before auto-activating via inherited grant.
wp_set_current_user( $admin );
$h1_policy = static fn( array $p ): array => array_merge(
	$p,
	array(
		'authoring' => true,
		'slots'     => array( 'dashboard.widget' ),
		'scopes'    => array( 'posts:read' ),
		'triggers'  => false,
	)
);
add_filter( 'graft_policy', $h1_policy, 20 );
$h1_slot_res = $mcp_save->execute(
	array(
		'source'   => $waiting['source'],
		'title'    => 'Disallowed slot',
		'manifest' => array_merge(
			$waiting['manifest'],
			array(
				'id'    => 'mcp-bad-slot',
				'mount' => array( 'slot' => 'post.editor.panel', 'title' => 'Nope' ),
			)
		),
	)
);
$h1_scope_res = $mcp_save->execute(
	array(
		'source'   => $waiting['source'],
		'title'    => 'Disallowed scope',
		'manifest' => array_merge(
			$waiting['manifest'],
			array(
				'id'          => 'mcp-bad-scope',
				'mount'       => array( 'slot' => 'dashboard.widget', 'title' => 'Ok' ),
				'permissions' => array( 'posts:read', 'posts.status:write' ),
			)
		),
	)
);
remove_filter( 'graft_policy', $h1_policy, 20 );
check(
	'MCP graft/save-spec enforces policy_allows_manifest for slots and scopes',
	is_wp_error( $h1_slot_res ) && 'graft_policy_slot' === $h1_slot_res->get_error_code()
		&& is_wp_error( $h1_scope_res ) && 'graft_policy_scope' === $h1_scope_res->get_error_code(),
	array(
		is_wp_error( $h1_slot_res ) ? $h1_slot_res->get_error_code() : $h1_slot_res,
		is_wp_error( $h1_scope_res ) ? $h1_scope_res->get_error_code() : $h1_scope_res,
	)
);

// Defense in depth: an active v1 spec whose v2 inherits its grant cannot auto-activate
// when policy is tightened to disallow v2's slot.
$h1_open_policy = static fn( array $p ): array => array_merge(
	$p,
	array(
		'authoring' => true,
		'slots'     => null,
		'scopes'    => null,
	)
);
add_filter( 'graft_policy', $h1_open_policy, 20 );
$h1_src_v1                  = str_replace( 'id: waiting-posts', 'id: h1-tightened', $waiting['source'] );
$h1_man_v1                  = $waiting['manifest'];
$h1_man_v1['id']            = 'h1-tightened';
$h1_man_v1['mount']         = array( 'slot' => 'dashboard.widget', 'title' => 'H1 V1' );
$h1_man_v1['permissions']   = array( 'posts:read' );
$h1_bld_v1                  = $waiting['build'];
$h1_bld_v1['spec']          = array( 'id' => 'h1-tightened', 'hash' => Graft\hash_spec( $h1_src_v1 ) );
$h1_bld_v1['surface']['hash'] = Graft\current_surface()['hash'];
$h1_bld_v1['mount']         = array( 'slot' => 'dashboard.widget', 'title' => 'H1 V1' );
Graft\create_version( array( 'source' => $h1_src_v1, 'title' => 'H1 V1', 'manifest' => $h1_man_v1 ) );
Graft\attach_build( 'h1-tightened', 1, $h1_bld_v1, array( 'passed' => true ) );
Graft\approve_version( 'h1-tightened', 1 );
$h1_src_v2                  = $h1_src_v1 . "\n<!-- v2 -->\n";
$h1_man_v2                  = $h1_man_v1;
$h1_man_v2['mount']         = array( 'slot' => 'admin.page', 'menu' => array( 'parent' => 'posts', 'title' => 'H1 V2' ) );
$h1_bld_v2                  = $h1_bld_v1;
$h1_bld_v2['spec']          = array( 'id' => 'h1-tightened', 'hash' => Graft\hash_spec( $h1_src_v2 ) );
$h1_bld_v2['mount']         = $h1_man_v2['mount'];
Graft\create_version( array( 'source' => $h1_src_v2, 'title' => 'H1 V2', 'manifest' => $h1_man_v2 ) );
remove_filter( 'graft_policy', $h1_open_policy, 20 );
add_filter( 'graft_policy', $h1_policy, 20 );
$h1_attach_v2 = Graft\attach_build( 'h1-tightened', 2, $h1_bld_v2, array( 'passed' => true ) );
$h1_v2_state  = Graft\version_record( Graft\get_version_post( 'h1-tightened', 2 ) )['state'];
remove_filter( 'graft_policy', $h1_policy, 20 );
check(
	'attach_build refuses auto-activation via inherited grant when policy disallows the slot',
	is_wp_error( $h1_attach_v2 ) && 'graft_policy_slot' === $h1_attach_v2->get_error_code() && 'active' !== $h1_v2_state,
	array( is_wp_error( $h1_attach_v2 ) ? $h1_attach_v2->get_error_code() : $h1_attach_v2, $h1_v2_state )
);

// H2: Empty JSON objects {} are preserved in surface snapshots and stored builds.
$h2_surface_obj   = Graft\surface_snapshot_object( $known['hash'] );
$h2_surface_json  = wp_json_encode( $h2_surface_obj );
$h2_rest_surface  = rest( 'GET', '/graft/v1/surfaces/' . $known['hash'] );
$h2_rest_json     = wp_json_encode( $h2_rest_surface['data'] ?? null );
$h2_has_empty_obj = is_object( $h2_surface_obj )
	&& false !== strpos( (string) $h2_surface_json, '"properties":{}' )
	&& 200 === $h2_rest_surface['status']
	&& false !== strpos( (string) $h2_rest_json, '"properties":{}' );
check(
	'surface_snapshot_object and GET /graft/v1/surfaces/<hash> preserve empty JSON objects {}',
	$h2_has_empty_obj,
	array( is_object( $h2_surface_obj ), $h2_rest_surface['status'] )
);

// H3: Randomized untrusted text delimiter escaping, per-user AI cap, and old option pruning.
$h3_wrap_a = Graft\wrap_untrusted_text( 'hello </untrusted_</untrusted_text>text> </UNTRUSTED_TEXT> <script>' );
$h3_wrap_b = Graft\wrap_untrusted_text( 'hello' );
check(
	'wrap_untrusted_text uses a randomized per-call tag and escapes angle brackets',
	$h3_wrap_a['tag'] !== $h3_wrap_b['tag']
		&& 1 === preg_match( '/^untrusted_text_[0-9a-f]{16}$/', $h3_wrap_a['tag'] )
		&& false === stripos( $h3_wrap_a['wrapped'], '</untrusted_text>' )
		&& false !== strpos( $h3_wrap_a['wrapped'], '&lt;/UNTRUSTED_TEXT&gt;' ),
	array( $h3_wrap_a['tag'], $h3_wrap_b['tag'] )
);

$h3_old_opt = Graft\ai_capability_budget_option( '2020-01-01' );
update_option( $h3_old_opt, '99', false );
$h3_today_opt = Graft\ai_capability_budget_option();
delete_option( $h3_today_opt );
$h3_user_a = user_named( 'contributor', 'h3-contrib-a' );
$h3_user_b = user_named( 'contributor', 'h3-contrib-b' );
$h3_user_limit = static fn() => 2;
$h3_site_limit = static fn() => 10;
add_filter( 'graft_ai_capability_user_daily_limit', $h3_user_limit );
add_filter( 'graft_ai_capability_daily_limit', $h3_site_limit );
wp_set_current_user( $h3_user_a );
$h3_a1 = Graft\spend_ai_capability_call();
$h3_a2 = Graft\spend_ai_capability_call();
$h3_a3 = Graft\spend_ai_capability_call();
wp_set_current_user( $h3_user_b );
$h3_b1 = Graft\spend_ai_capability_call();
$h3_old_gone = false === get_option( $h3_old_opt, false );
remove_filter( 'graft_ai_capability_user_daily_limit', $h3_user_limit );
remove_filter( 'graft_ai_capability_daily_limit', $h3_site_limit );
delete_option( $h3_today_opt );
delete_option( Graft\ai_capability_user_budget_option( $h3_user_a ) );
delete_option( Graft\ai_capability_user_budget_option( $h3_user_b ) );
wp_set_current_user( $admin );
check(
	'AI capability per-user cap isolates contributors from site-wide budget and prunes prior-day options',
	true === $h3_a1 && true === $h3_a2
		&& is_wp_error( $h3_a3 ) && 'graft_ai_user_budget_exceeded' === $h3_a3->get_error_code()
		&& true === $h3_b1
		&& $h3_old_gone,
	array( $h3_a1, $h3_a2, is_wp_error( $h3_a3 ) ? $h3_a3->get_error_code() : $h3_a3, $h3_b1, $h3_old_gone )
);

// M1: servable_specs() cache invalidates immediately on graft_spec_transition.
add_filter( 'graft_policy', $h1_open_policy, 20 );
wp_set_current_user( $admin );
$m1_before = Graft\servable_specs();
$m1_had    = isset( $m1_before['h1-tightened'] );
Graft\apply_event( 'h1-tightened', 1, 'archive' );
$m1_after  = Graft\servable_specs();
$m1_gone   = ! isset( $m1_after['h1-tightened'] );
remove_filter( 'graft_policy', $h1_open_policy, 20 );
check(
	'servable_specs cache invalidates on graft_spec_transition in the same request',
	$m1_had && $m1_gone,
	array( $m1_had, $m1_gone )
);

// M2: /graft/v1/generate rejects oversized prompt/system and does not burn user quota on 501.
add_filter( 'graft_policy', $h1_open_policy, 20 );
$m2_user = user_named( 'contributor', 'm2-contrib' );
wp_set_current_user( $m2_user );
$m2_big_prompt = rest(
	'POST',
	'/graft/v1/generate',
	array(
		'purpose' => 'draft',
		'system'  => 'sys',
		'prompt'  => str_repeat( 'a', 131073 ),
		'schema'  => array( 'type' => 'object' ),
	)
);
$m2_big_system = rest(
	'POST',
	'/graft/v1/generate',
	array(
		'purpose' => 'draft',
		'system'  => str_repeat( 's', 65537 ),
		'prompt'  => 'ok',
		'schema'  => array( 'type' => 'object' ),
	)
);
$m2_gen_opt = Graft\generate_budget_option( $m2_user );
delete_option( $m2_gen_opt );
$m2_501 = rest(
	'POST',
	'/graft/v1/generate',
	array(
		'purpose' => 'draft',
		'system'  => 'sys',
		'prompt'  => 'ok',
		'schema'  => array( 'type' => 'object' ),
	)
);
$m2_quota_after_501 = get_option( $m2_gen_opt, false );
delete_option( $m2_gen_opt );
remove_filter( 'graft_policy', $h1_open_policy, 20 );
wp_set_current_user( $admin );
check(
	'/graft/v1/generate rejects oversized system/prompt and does not burn user quota on 501',
	400 === $m2_big_prompt['status']
		&& 400 === $m2_big_system['status']
		&& 501 === $m2_501['status']
		&& '0' === (string) $m2_quota_after_501,
	array( $m2_big_prompt['status'], $m2_big_system['status'], $m2_501['status'], $m2_quota_after_501 )
);

// M4: promote_spec() checks current-surface build (not outdated surface) and fires graft_spec_transition.
add_filter( 'graft_policy', $h1_open_policy, 20 );
wp_set_current_user( $self );
$m4_src                  = str_replace( array( 'id: waiting-posts', 'audience: [editor, administrator]' ), array( 'id: m4-outdated-personal', 'audience: [editor, administrator, contributor]' ), $waiting['source'] );
$m4_man                  = $waiting['manifest'];
$m4_man['id']            = 'm4-outdated-personal';
$m4_man['audience']      = array( 'editor', 'administrator', 'contributor' );
$m4_bld                  = $waiting['build'];
$m4_bld['spec']          = array( 'id' => 'm4-outdated-personal', 'hash' => Graft\hash_spec( $m4_src ) );
$m4_bld['surface']['hash'] = Graft\current_surface()['hash'];
Graft\create_version( array( 'source' => $m4_src, 'title' => 'M4 Personal', 'manifest' => $m4_man, 'scope' => array( 'type' => 'user' ) ) );
Graft\attach_build( 'm4-outdated-personal', 1, $m4_bld, array( 'passed' => true ) );
// Replace stored build key with an outdated surface hash so current_surface() has no verified build.
$m4_post   = Graft\get_version_post( 'm4-outdated-personal', 1 );
$m4_old    = new stdClass();
$m4_old->{'sha256:' . str_repeat( '0', 64 )} = (object) array(
	'build'        => $m4_bld,
	'verification' => array( 'passed' => true ),
	'attached'     => gmdate( 'c' ),
);
Graft\set_json_meta( $m4_post->ID, '_graft_builds', $m4_old );
wp_set_current_user( $admin );
$m4_transitions = array();
$m4_listener    = static function ( string $next, string $prev, string $event ) use ( &$m4_transitions ): void {
	$m4_transitions[] = array( $prev, $next, $event );
};
add_action( 'graft_spec_transition', $m4_listener, 10, 3 );
$m4_promoted = Graft\promote_spec( 'm4-outdated-personal' );
remove_action( 'graft_spec_transition', $m4_listener, 10 );
remove_filter( 'graft_policy', $h1_open_policy, 20 );
check(
	'promote_spec moves a spec without a current-surface verified build to building and fires graft_spec_transition',
	is_array( $m4_promoted )
		&& 'building' === ( $m4_promoted['state'] ?? null )
		&& array( array( 'active', 'building', 'promote' ) ) === $m4_transitions,
	array( $m4_promoted, $m4_transitions )
);

// M5 Iter 2 regression 1: automated triggers / service user are exempt from per-user AI cap and governed by site-wide cap.
$r2_today_opt = Graft\ai_capability_budget_option();
delete_option( $r2_today_opt );
$r2_svc_id = Graft\service_user_id();
delete_option( Graft\ai_capability_user_budget_option( $r2_svc_id ) );
$r2_user_limit = static fn() => 2;
$r2_site_limit = static fn() => 4;
add_filter( 'graft_ai_capability_user_daily_limit', $r2_user_limit );
add_filter( 'graft_ai_capability_daily_limit', $r2_site_limit );
$r2_svc_results = Graft\as_service_user(
	array( 'ai:read' ),
	static function (): array {
		return array(
			Graft\spend_ai_capability_call(),
			Graft\spend_ai_capability_call(),
			Graft\spend_ai_capability_call(),
			Graft\spend_ai_capability_call(),
			Graft\spend_ai_capability_call(),
		);
	}
);
remove_filter( 'graft_ai_capability_user_daily_limit', $r2_user_limit );
remove_filter( 'graft_ai_capability_daily_limit', $r2_site_limit );
delete_option( $r2_today_opt );
delete_option( Graft\ai_capability_user_budget_option( $r2_svc_id ) );
check(
	'as_service_user is exempt from per-user AI capability cap and governed by site-wide cap',
	true === $r2_svc_results[0]
		&& true === $r2_svc_results[1]
		&& true === $r2_svc_results[2]
		&& true === $r2_svc_results[3]
		&& is_wp_error( $r2_svc_results[4] )
		&& 'graft_ai_budget_exceeded' === $r2_svc_results[4]->get_error_code(),
	array_map( static fn( $r ) => is_wp_error( $r ) ? $r->get_error_code() : $r, $r2_svc_results )
);

// M5 Iter 2 regression 2: raw SQL option writes clear notoptions and alloptions caches so get_option() stays coherent.
$r2_cache_user    = user_named( 'contributor', 'r2-cache-contrib' );
$r2_gen_opt       = Graft\generate_budget_option( $r2_cache_user );
$r2_ai_user_opt   = Graft\ai_capability_user_budget_option( $r2_cache_user );
$r2_ai_site_opt   = Graft\ai_capability_budget_option();
delete_option( $r2_gen_opt );
delete_option( $r2_ai_user_opt );
delete_option( $r2_ai_site_opt );
// Prime notoptions cache with misses.
$r2_gen_miss     = get_option( $r2_gen_opt, false );
$r2_ai_user_miss = get_option( $r2_ai_user_opt, false );
$r2_ai_site_miss = get_option( $r2_ai_site_opt, false );
wp_set_current_user( $r2_cache_user );
Graft\spend_generate_call();
Graft\spend_ai_capability_call();
$r2_gen_after_notopt     = get_option( $r2_gen_opt, false );
$r2_ai_user_after_notopt = get_option( $r2_ai_user_opt, false );
$r2_ai_site_after_notopt = get_option( $r2_ai_site_opt, false );
// Prime alloptions cache with an autoloaded option.
delete_option( $r2_gen_opt );
add_option( $r2_gen_opt, '0', '', true );
wp_load_alloptions( true );
$r2_gen_before_allopt = get_option( $r2_gen_opt, false );
Graft\spend_generate_call();
$r2_gen_after_allopt = get_option( $r2_gen_opt, false );
delete_option( $r2_gen_opt );
delete_option( $r2_ai_user_opt );
delete_option( $r2_ai_site_opt );
wp_set_current_user( $admin );
check(
	'raw SQL budget updates evict notoptions and alloptions caches for coherent get_option reads',
	false === $r2_gen_miss
		&& false === $r2_ai_user_miss
		&& false === $r2_ai_site_miss
		&& '1' === (string) $r2_gen_after_notopt
		&& '1' === (string) $r2_ai_user_after_notopt
		&& '1' === (string) $r2_ai_site_after_notopt
		&& '0' === (string) $r2_gen_before_allopt
		&& '1' === (string) $r2_gen_after_allopt,
	array(
		$r2_gen_after_notopt,
		$r2_ai_user_after_notopt,
		$r2_ai_site_after_notopt,
		$r2_gen_before_allopt,
		$r2_gen_after_allopt,
	)
);

// M5 Iter 2 regression 3: pass-through graft_pre_generate returning null does not burn quota on 501,
// while a short-circuiting graft_pre_generate still charges quota.
add_filter( 'graft_policy', $h1_open_policy, 20 );
$r2_pre_user = user_named( 'contributor', 'r2-pre-gen-contrib' );
$r2_pre_opt  = Graft\generate_budget_option( $r2_pre_user );
delete_option( $r2_pre_opt );
wp_set_current_user( $r2_pre_user );
$r2_passthrough = static fn( $pre ) => $pre;
add_filter( 'graft_pre_generate', $r2_passthrough );
$r2_pass_res = rest(
	'POST',
	'/graft/v1/generate',
	array(
		'purpose' => 'draft',
		'system'  => 'sys',
		'prompt'  => 'ok',
		'schema'  => array( 'type' => 'object' ),
	)
);
$r2_quota_after_pass = get_option( $r2_pre_opt, false );
remove_filter( 'graft_pre_generate', $r2_passthrough );
$r2_short_calls  = 0;
$r2_shortcircuit = static function () use ( &$r2_short_calls ) {
	++$r2_short_calls;
	return array(
		'output' => (object) array( 'ok' => true ),
		'model'  => 'stub',
	);
};
$r2_limit_one    = static fn() => 1;
add_filter( 'graft_pre_generate', $r2_shortcircuit );
add_filter( 'graft_personal_generate_limit', $r2_limit_one );
$r2_short_res = rest(
	'POST',
	'/graft/v1/generate',
	array(
		'purpose' => 'draft',
		'system'  => 'sys',
		'prompt'  => 'ok',
		'schema'  => array( 'type' => 'object' ),
	)
);
$r2_quota_after_short = get_option( $r2_pre_opt, false );
$r2_over_res          = rest(
	'POST',
	'/graft/v1/generate',
	array(
		'purpose' => 'draft',
		'system'  => 'sys',
		'prompt'  => 'ok',
		'schema'  => array( 'type' => 'object' ),
	)
);
$r2_quota_after_over  = get_option( $r2_pre_opt, false );
remove_filter( 'graft_pre_generate', $r2_shortcircuit );
remove_filter( 'graft_personal_generate_limit', $r2_limit_one );
// With 1 call already spent and room left, a 501 refunds back to 1 (not 0 or 2).
$r2_pass_after_one   = rest(
	'POST',
	'/graft/v1/generate',
	array(
		'purpose' => 'draft',
		'system'  => 'sys',
		'prompt'  => 'ok',
		'schema'  => array( 'type' => 'object' ),
	)
);
$r2_quota_after_pass2 = get_option( $r2_pre_opt, false );
remove_filter( 'graft_policy', $h1_open_policy, 20 );
delete_option( $r2_pre_opt );
wp_set_current_user( $admin );
check(
	'graft_pre_generate pass-through returning null does not burn quota on 501 while short-circuit charges quota',
	501 === $r2_pass_res['status']
		&& '0' === (string) $r2_quota_after_pass
		&& 200 === $r2_short_res['status']
		&& '1' === (string) $r2_quota_after_short
		&& 501 === $r2_pass_after_one['status']
		&& '1' === (string) $r2_quota_after_pass2,
	array( $r2_pass_res['status'], $r2_quota_after_pass, $r2_short_res['status'], $r2_quota_after_short, $r2_pass_after_one['status'], $r2_quota_after_pass2 )
);
check(
	'graft_pre_generate is skipped once the user has reached their daily generate limit',
	429 === $r2_over_res['status']
		&& 'graft_generate_limit' === $r2_over_res['code']
		&& 1 === $r2_short_calls
		&& '1' === (string) $r2_quota_after_over,
	array( $r2_over_res['status'], $r2_over_res['code'] ?? null, $r2_short_calls, $r2_quota_after_over )
);

// M5 Iter 2 regression 4: attach_build in upgrading state enforces tightened graft_policy.
add_filter( 'graft_policy', $h1_open_policy, 20 );
$r2_upg_src                  = str_replace( 'id: waiting-posts', 'id: r2-upgrading-policy', $waiting['source'] );
$r2_upg_man                  = $waiting['manifest'];
$r2_upg_man['id']            = 'r2-upgrading-policy';
$r2_upg_man['mount']         = array( 'slot' => 'dashboard.widget', 'title' => 'Upgrading V1' );
$r2_upg_man['permissions']   = array( 'posts:read' );
$r2_upg_bld                  = $waiting['build'];
$r2_upg_bld['spec']          = array( 'id' => 'r2-upgrading-policy', 'hash' => Graft\hash_spec( $r2_upg_src ) );
$r2_upg_bld['surface']['hash'] = Graft\current_surface()['hash'];
$r2_upg_bld['mount']         = $r2_upg_man['mount'];
Graft\create_version( array( 'source' => $r2_upg_src, 'title' => 'Upgrading V1', 'manifest' => $r2_upg_man ) );
Graft\attach_build( 'r2-upgrading-policy', 1, $r2_upg_bld, array( 'passed' => true ) );
Graft\approve_version( 'r2-upgrading-policy', 1 );
Graft\transition( Graft\get_version_post( 'r2-upgrading-policy', 1 ), 'host_changed' );
remove_filter( 'graft_policy', $h1_open_policy, 20 );
$r2_tight_slot_policy = static fn( array $p ): array => array_merge(
	$p,
	array(
		'authoring' => true,
		'slots'     => array( 'post.editor.panel' ),
		'scopes'    => array( 'posts:read' ),
	)
);
add_filter( 'graft_policy', $r2_tight_slot_policy, 20 );
$r2_upg_attach = Graft\attach_build( 'r2-upgrading-policy', 1, $r2_upg_bld, array( 'passed' => true ) );
$r2_upg_state  = Graft\version_record( Graft\get_version_post( 'r2-upgrading-policy', 1 ) )['state'];
remove_filter( 'graft_policy', $r2_tight_slot_policy, 20 );
check(
	'attach_build refuses auto-activation in upgrading state when policy disallows the slot',
	is_wp_error( $r2_upg_attach )
		&& 'graft_policy_slot' === $r2_upg_attach->get_error_code()
		&& 'upgrading' === $r2_upg_state,
	array( is_wp_error( $r2_upg_attach ) ? $r2_upg_attach->get_error_code() : $r2_upg_attach, $r2_upg_state )
);

// M5 Iter 2 regression 5: evicted site surface is pruned from graft_site_surfaces_raw and returns null / 404.
$r2_orig_surfaces     = get_option( 'graft_site_surfaces', array() );
$r2_orig_surfaces_raw = get_option( 'graft_site_surfaces_raw', array() );
$r2_fp                = Graft\host_fingerprint();
$r2_evicted_hash      = 'sha256:' . hash( 'sha256', 'r2-evict-0' );
$r2_s1                = array(
	'graft'       => 1,
	'host'        => 'wordpress',
	'hash'        => $r2_evicted_hash,
	'fingerprint' => $r2_fp,
	'slots'       => array(),
);
$r2_s1_raw            = (object) array(
	'graft'       => 1,
	'host'        => 'wordpress',
	'hash'        => $r2_evicted_hash,
	'fingerprint' => $r2_fp,
	'slots'       => new stdClass(),
);
Graft\store_site_surface( $r2_s1, $r2_s1_raw );
foreach ( array( 1, 2, 3 ) as $r2_idx ) {
	Graft\store_site_surface(
		array(
			'graft'       => 1,
			'host'        => 'wordpress',
			'hash'        => 'sha256:' . hash( 'sha256', 'r2-evict-' . $r2_idx ),
			'fingerprint' => $r2_fp,
			'slots'       => array(),
		),
		null
	);
}
$r2_evicted_arr  = Graft\surface_snapshot( $r2_evicted_hash );
$r2_evicted_obj  = Graft\surface_snapshot_object( $r2_evicted_hash );
$r2_evicted_rest = rest( 'GET', '/graft/v1/surfaces/' . $r2_evicted_hash );
$r2_raw_map_now  = get_option( 'graft_site_surfaces_raw', array() );
update_option( 'graft_site_surfaces', $r2_orig_surfaces, false );
update_option( 'graft_site_surfaces_raw', $r2_orig_surfaces_raw, false );
Graft\current_surface( true );
Graft\clear_servable_cache();
check(
	'evicted site surfaces are pruned from graft_site_surfaces_raw and return null / 404',
	null === $r2_evicted_arr
		&& null === $r2_evicted_obj
		&& 404 === $r2_evicted_rest['status']
		&& ( ! is_array( $r2_raw_map_now ) || ! isset( $r2_raw_map_now[ $r2_evicted_hash ] ) ),
	array( $r2_evicted_arr, $r2_evicted_obj, $r2_evicted_rest['status'], is_array( $r2_raw_map_now ) ? array_keys( $r2_raw_map_now ) : $r2_raw_map_now )
);

// M5 Iter 2 regression 6: attach_build replacing a build on an active version invalidates servable_specs() cache.
add_filter( 'graft_policy', $h1_open_policy, 20 );
$r2_rep_src                  = str_replace( 'id: waiting-posts', 'id: r2-active-replace', $waiting['source'] );
$r2_rep_man                  = $waiting['manifest'];
$r2_rep_man['id']            = 'r2-active-replace';
$r2_rep_man['mount']         = array( 'slot' => 'dashboard.widget', 'title' => 'Replace V1' );
$r2_rep_man['permissions']   = array( 'posts:read' );
$r2_rep_bld1                 = $waiting['build'];
$r2_rep_bld1['spec']         = array( 'id' => 'r2-active-replace', 'hash' => Graft\hash_spec( $r2_rep_src ) );
$r2_rep_bld1['surface']['hash'] = Graft\current_surface()['hash'];
$r2_rep_bld1['mount']        = array( 'slot' => 'dashboard.widget', 'title' => 'Replace V1' );
Graft\create_version( array( 'source' => $r2_rep_src, 'title' => 'Replace V1', 'manifest' => $r2_rep_man ) );
Graft\attach_build( 'r2-active-replace', 1, $r2_rep_bld1, array( 'passed' => true ) );
Graft\approve_version( 'r2-active-replace', 1 );
$r2_servable_before = Graft\servable_specs();
$r2_title_before    = $r2_servable_before['r2-active-replace']['build']['mount']['title'] ?? null;
$r2_rep_bld2        = $r2_rep_bld1;
$r2_rep_bld2['mount']['title'] = 'Replace V2';
Graft\attach_build( 'r2-active-replace', 1, $r2_rep_bld2, array( 'passed' => true ) );
$r2_servable_after  = Graft\servable_specs();
$r2_title_after     = $r2_servable_after['r2-active-replace']['build']['mount']['title'] ?? null;
remove_filter( 'graft_policy', $h1_open_policy, 20 );
check(
	'attach_build invalidates servable_specs cache when replacing a build on an active version',
	'Replace V1' === $r2_title_before && 'Replace V2' === $r2_title_after,
	array( $r2_title_before, $r2_title_after )
);

// Review round regressions:
// 1. Daily counter cleanup deletes only earlier UTC days and preserves newer-day counters.
$r3_user        = user_named( 'contributor', 'r3-rollover-contrib' );
$r3_ai_user_old = Graft\ai_capability_user_budget_option( $r3_user, '2020-01-01' );
$r3_ai_user_new = Graft\ai_capability_user_budget_option( $r3_user, '2099-12-31' );
$r3_ai_user_now = Graft\ai_capability_user_budget_option( $r3_user );
$r3_ai_site_old = Graft\ai_capability_budget_option( '2020-01-01' );
$r3_ai_site_new = Graft\ai_capability_budget_option( '2099-12-31' );
$r3_ai_site_now = Graft\ai_capability_budget_option();
$r3_gen_old     = Graft\generate_budget_option( $r3_user, '2026-06-14' );
$r3_gen_now     = Graft\generate_budget_option( $r3_user, '2026-06-15' );
$r3_gen_new     = Graft\generate_budget_option( $r3_user, '2026-06-16' );
foreach ( array( $r3_ai_user_now, $r3_ai_site_now, $r3_gen_now ) as $r3_opt ) {
	delete_option( $r3_opt );
}
foreach ( array( $r3_ai_user_old, $r3_ai_site_old, $r3_gen_old ) as $r3_opt ) {
	update_option( $r3_opt, '5', false );
}
foreach ( array( $r3_ai_user_new, $r3_ai_site_new, $r3_gen_new ) as $r3_opt ) {
	update_option( $r3_opt, '7', false );
}
wp_set_current_user( $r3_user );
$r3_ai_spent  = Graft\spend_ai_capability_call();
$r3_gen_spent = Graft\spend_generate_call( '2026-06-15' );
$r3_state     = array(
	'ai_user_old' => get_option( $r3_ai_user_old, false ),
	'ai_user_now' => get_option( $r3_ai_user_now, false ),
	'ai_user_new' => get_option( $r3_ai_user_new, false ),
	'ai_site_old' => get_option( $r3_ai_site_old, false ),
	'ai_site_now' => get_option( $r3_ai_site_now, false ),
	'ai_site_new' => get_option( $r3_ai_site_new, false ),
	'gen_old'     => get_option( $r3_gen_old, false ),
	'gen_now'     => get_option( $r3_gen_now, false ),
	'gen_new'     => get_option( $r3_gen_new, false ),
);
foreach ( array( $r3_ai_user_old, $r3_ai_user_now, $r3_ai_user_new, $r3_ai_site_old, $r3_ai_site_now, $r3_ai_site_new, $r3_gen_old, $r3_gen_now, $r3_gen_new ) as $r3_opt ) {
	delete_option( $r3_opt );
}
check(
	'daily counter cleanup deletes earlier UTC days and preserves newer-day counters',
	true === $r3_ai_spent
		&& true === $r3_gen_spent
		&& false === $r3_state['ai_user_old'] && '1' === (string) $r3_state['ai_user_now'] && '7' === (string) $r3_state['ai_user_new']
		&& false === $r3_state['ai_site_old'] && '1' === (string) $r3_state['ai_site_now'] && '7' === (string) $r3_state['ai_site_new']
		&& false === $r3_state['gen_old'] && '1' === (string) $r3_state['gen_now'] && '7' === (string) $r3_state['gen_new'],
	$r3_state
);

// 2. Personal generation quota carries forward same-day legacy _graft_generate_calls user meta on upgrade.
$r3_leg_day1 = Graft\generate_budget_option( $r3_user, '2026-06-20' );
$r3_leg_day2 = Graft\generate_budget_option( $r3_user, '2026-06-21' );
delete_option( $r3_leg_day1 );
delete_option( $r3_leg_day2 );
update_user_meta(
	$r3_user,
	'_graft_generate_calls',
	array(
		'day'   => '2026-06-20',
		'count' => 2,
	)
);
$r3_limit_three = static fn() => 3;
add_filter( 'graft_personal_generate_limit', $r3_limit_three );
$r3_leg_first  = Graft\spend_generate_call( '2026-06-20' );
$r3_leg_second = Graft\spend_generate_call( '2026-06-20' );
$r3_leg_count1 = get_option( $r3_leg_day1, false );
$r3_leg_next   = Graft\spend_generate_call( '2026-06-21' );
$r3_leg_count2 = get_option( $r3_leg_day2, false );
remove_filter( 'graft_personal_generate_limit', $r3_limit_three );
delete_option( $r3_leg_day1 );
delete_option( $r3_leg_day2 );
delete_user_meta( $r3_user, '_graft_generate_calls' );
wp_set_current_user( $admin );
check(
	'spend_generate_call carries forward same-day legacy _graft_generate_calls user meta only for that day',
	true === $r3_leg_first
		&& is_wp_error( $r3_leg_second ) && 'graft_generate_limit' === $r3_leg_second->get_error_code()
		&& '3' === (string) $r3_leg_count1
		&& true === $r3_leg_next
		&& '1' === (string) $r3_leg_count2,
	array( $r3_leg_first, is_wp_error( $r3_leg_second ) ? $r3_leg_second->get_error_code() : $r3_leg_second, $r3_leg_count1, $r3_leg_next, $r3_leg_count2 )
);

// 3. Re-registering a site surface backfills/repairs graft_site_surfaces_raw, and surface_snapshot_object()
// preserves graft_surface_snapshots filter edits alongside empty JSON objects for shipped and site surfaces.
$r3_orig_surfaces     = get_option( 'graft_site_surfaces', array() );
$r3_orig_surfaces_raw = get_option( 'graft_site_surfaces_raw', array() );
$r3_unfiltered_json   = wp_json_encode( Graft\surface_snapshot_object( $known['hash'] ) );
$r3_shipped_raw_json  = wp_json_encode( Graft\shipped_snapshot_objects()[ $known['hash'] ] ?? null );
$r3_site_hash         = 'sha256:' . hash( 'sha256', 'r3-backfill' );
$r3_site              = array(
	'graft'       => 1,
	'host'        => 'wordpress',
	'hash'        => $r3_site_hash,
	'fingerprint' => Graft\host_fingerprint(),
	'label'       => 'orig',
	'extra'       => 'remove-me',
	'slots'       => array(),
	'numbered'    => array( '0' => 'zero' ),
);
$r3_site_raw          = (object) array(
	'graft'       => 1,
	'host'        => 'wordpress',
	'hash'        => $r3_site_hash,
	'fingerprint' => Graft\host_fingerprint(),
	'label'       => 'orig',
	'extra'       => 'remove-me',
	'slots'       => new stdClass(),
	'numbered'    => json_decode( '{"0":"zero"}' ),
);
Graft\store_site_surface( $r3_site, null );
$r3_before_backfill = (string) wp_json_encode( Graft\surface_snapshot_object( $r3_site_hash ) );
$r3_count_before    = count( Graft\site_surfaces() );
Graft\store_site_surface( $r3_site, $r3_site_raw );
$r3_after_backfill  = (string) wp_json_encode( Graft\surface_snapshot_object( $r3_site_hash ) );
$r3_count_after     = count( Graft\site_surfaces() );
$r3_corrupt_map     = get_option( 'graft_site_surfaces_raw', array() );
$r3_corrupt_map[ $r3_site_hash ] = '[]';
update_option( 'graft_site_surfaces_raw', $r3_corrupt_map, false );
Graft\store_site_surface( $r3_site, $r3_site_raw );
$r3_after_repair    = (string) wp_json_encode( Graft\surface_snapshot_object( $r3_site_hash ) );

$r3_filter = static function ( array $snapshots ) use ( $known, $r3_site_hash ): array {
	foreach ( $snapshots as $key => $surface ) {
		if ( ( $surface['hash'] ?? null ) === $known['hash'] ) {
			$snapshots[ $key ]['migrations']  = array(
				array(
					'op'   => 'rename',
					'from' => 'old.cap',
					'to'   => 'new.cap',
				),
			);
			$snapshots[ $key ]['hostVersion'] = '7.1.99';
			$snapshots[ $key ]['customEmpty'] = new stdClass();
		}
		if ( ( $surface['hash'] ?? null ) === $r3_site_hash ) {
			$snapshots[ $key ]['migrations'] = array(
				array(
					'op'   => 'rename',
					'from' => 'a',
					'to'   => 'b',
				),
			);
			$snapshots[ $key ]['label']      = 'filtered';
			unset( $snapshots[ $key ]['extra'] );
		}
	}
	return $snapshots;
};
add_filter( 'graft_surface_snapshots', $r3_filter, 20 );
$r3_filtered_shipped      = Graft\surface_snapshot_object( $known['hash'] );
$r3_filtered_shipped_json = (string) wp_json_encode( $r3_filtered_shipped );
$r3_filtered_rest         = rest( 'GET', '/graft/v1/surfaces/' . $known['hash'] );
$r3_filtered_rest_json    = (string) wp_json_encode( $r3_filtered_rest['data'] ?? null );
$r3_filtered_site         = Graft\surface_snapshot_object( $r3_site_hash );
$r3_filtered_site_json    = (string) wp_json_encode( $r3_filtered_site );
remove_filter( 'graft_surface_snapshots', $r3_filter, 20 );
$r3_shipped_after_json = wp_json_encode( Graft\shipped_snapshot_objects()[ $known['hash'] ] ?? null );

update_option( 'graft_site_surfaces', $r3_orig_surfaces, false );
update_option( 'graft_site_surfaces_raw', $r3_orig_surfaces_raw, false );
Graft\current_surface( true );
Graft\clear_servable_cache();

check(
	'store_site_surface backfills and repairs missing or invalid graft_site_surfaces_raw on re-registration',
	false !== strpos( $r3_before_backfill, '"slots":[]' )
		&& false !== strpos( $r3_after_backfill, '"slots":{}' )
		&& false !== strpos( $r3_after_backfill, '"numbered":{"0":"zero"}' )
		&& $r3_count_before === $r3_count_after
		&& false !== strpos( $r3_after_repair, '"slots":{}' ),
	array( $r3_before_backfill, $r3_after_backfill, $r3_after_repair, $r3_count_before, $r3_count_after )
);
check(
	'surface_snapshot_object preserves graft_surface_snapshots edits and empty JSON objects for shipped and site surfaces',
	$r3_unfiltered_json === $r3_shipped_raw_json
		&& $r3_shipped_after_json === $r3_shipped_raw_json
		&& is_object( $r3_filtered_shipped )
		&& '7.1.99' === ( $r3_filtered_shipped->hostVersion ?? null )
		&& 'old.cap' === ( $r3_filtered_shipped->migrations[0]->from ?? null )
		&& false !== strpos( $r3_filtered_shipped_json, '"properties":{}' )
		&& false !== strpos( $r3_filtered_shipped_json, '"customEmpty":{}' )
		&& 200 === $r3_filtered_rest['status']
		&& false !== strpos( $r3_filtered_rest_json, '"old.cap"' )
		&& false !== strpos( $r3_filtered_rest_json, '"properties":{}' )
		&& is_object( $r3_filtered_site )
		&& 'filtered' === ( $r3_filtered_site->label ?? null )
		&& 'b' === ( $r3_filtered_site->migrations[0]->to ?? null )
		&& ! property_exists( $r3_filtered_site, 'extra' )
		&& false !== strpos( $r3_filtered_site_json, '"slots":{}' )
		&& false !== strpos( $r3_filtered_site_json, '"numbered":{"0":"zero"}' ),
	array(
		$r3_unfiltered_json === $r3_shipped_raw_json,
		$r3_filtered_shipped->hostVersion ?? null,
		$r3_filtered_shipped->migrations ?? null,
		$r3_filtered_rest['status'],
		$r3_filtered_site_json,
	)
);

// Agent-readable plain-text and JSON discovery (ADR 0022).
wp_set_current_user( 0 );
$disc_anon = rest( 'GET', '/graft/v1/discover' );
check( 'unauthenticated visitor cannot reach /graft/v1/discover', 401 === $disc_anon['status'] || 403 === $disc_anon['status'], $disc_anon );

wp_set_current_user( $subscriber );
$disc_sub = rest( 'GET', '/graft/v1/discover' );
check( 'subscriber cannot reach /graft/v1/discover and gets no discovery link', 403 === $disc_sub['status'] && null === Graft\discovery_link_url(), $disc_sub );

wp_set_current_user( $admin );
$disc_admin = rest( 'GET', '/graft/v1/discover' );
$disc_admin_paths = array_map(
	static function ( array $ep ): string {
		return (string) ( $ep['path'] ?? '' );
	},
	(array) ( $disc_admin['data']['endpoints'] ?? array() )
);
$disc_current_hash = (string) ( Graft\current_surface()['hash'] ?? '' );
check(
	'admin receives structured discovery JSON with surface, admin endpoints, MCP abilities, and plain-English help',
	200 === $disc_admin['status']
		&& 1 === ( $disc_admin['data']['graft'] ?? null )
		&& 'wordpress' === ( $disc_admin['data']['host'] ?? '' )
		&& '' !== $disc_current_hash
		&& $disc_current_hash === ( $disc_admin['data']['surface']['hash'] ?? '' )
		&& 'admin' === ( $disc_admin['data']['user']['role'] ?? '' )
		&& in_array( '/graft/v1/audit', $disc_admin_paths, true )
		&& in_array( '/graft/v1/specs/readable', $disc_admin_paths, true )
		&& in_array( '/graft/v1/specs/{spec_id}/spec', $disc_admin_paths, true )
		&& in_array( '/graft/v1/proposals', $disc_admin_paths, true )
		&& in_array( '/graft/v1/proposals/{id}/withdraw', $disc_admin_paths, true )
		&& in_array( '/graft/v1/proposals/{id}/accept', $disc_admin_paths, true )
		&& in_array( '/graft/v1/proposals/{id}/decline', $disc_admin_paths, true )
		&& false !== strpos( (string) ( $disc_admin['data']['help'] ?? '' ), 'Site-wide activation and non-self-service permission grants require human approval' )
		&& false !== strpos( (string) ( $disc_admin['data']['help'] ?? '' ), 'activate automatically when a verified build is attached' )
		&& null !== Graft\discovery_link_url(),
	$disc_admin
);

wp_set_current_user( $editor );
$disc_editor = rest( 'GET', '/graft/v1/discover' );
$disc_editor_paths = array_map(
	static function ( array $ep ): string {
		return (string) ( $ep['path'] ?? '' );
	},
	(array) ( $disc_editor['data']['endpoints'] ?? array() )
);
check(
	'editor receives personal discovery JSON with selfServiceScopes, dailyGenerateRemaining, and no admin-only endpoints',
	200 === $disc_editor['status']
		&& 'personal' === ( $disc_editor['data']['user']['role'] ?? '' )
		&& is_array( $disc_editor['data']['user']['selfServiceScopes'] ?? null )
		&& is_int( $disc_editor['data']['user']['dailyGenerateRemaining'] ?? null )
		&& in_array( '/graft/v1/specs/readable', $disc_editor_paths, true )
		&& in_array( '/graft/v1/specs/{spec_id}/spec', $disc_editor_paths, true )
		&& in_array( '/graft/v1/proposals', $disc_editor_paths, true )
		&& in_array( '/graft/v1/proposals/{id}/withdraw', $disc_editor_paths, true )
		&& ! in_array( '/graft/v1/proposals/{id}/accept', $disc_editor_paths, true )
		&& ! in_array( '/graft/v1/proposals/{id}/decline', $disc_editor_paths, true )
		&& ! in_array( '/graft/v1/audit', $disc_editor_paths, true )
		&& false !== strpos( (string) ( $disc_editor['data']['help'] ?? '' ), 'site administrators can still inspect stored specs and builds' )
		&& null !== Graft\discovery_link_url(),
	$disc_editor
);

$disc_text_req = new WP_REST_Request( 'GET', '/graft/v1/discover' );
$disc_text_req->set_header( 'Accept', 'text/plain' );
$disc_text_res = rest_do_request( $disc_text_req );
check(
	'Accept: text/plain returns plain-English discovery guide with text/plain header',
	200 === $disc_text_res->get_status()
		&& is_string( $disc_text_res->get_data() )
		&& false !== strpos( (string) $disc_text_res->get_data(), 'Graft on wordpress' )
		&& false !== strpos( (string) ( $disc_text_res->get_headers()['Content-Type'] ?? '' ), 'text/plain' ),
	array( $disc_text_res->get_status(), $disc_text_res->get_headers(), $disc_text_res->get_data() )
);

$disc_param_req = new WP_REST_Request( 'GET', '/graft/v1/discover' );
$disc_param_req->set_header( 'Accept', 'application/json' );
$disc_param_req->set_param( 'format', 'text' );
$disc_param_res = rest_do_request( $disc_param_req );
$disc_json_override_req = new WP_REST_Request( 'GET', '/graft/v1/discover' );
$disc_json_override_req->set_header( 'Accept', 'text/plain' );
$disc_json_override_req->set_param( 'format', 'json' );
$disc_json_override_res = rest_do_request( $disc_json_override_req );
check(
	'?format=text and ?format=json override Accept headers',
	200 === $disc_param_res->get_status()
		&& is_string( $disc_param_res->get_data() )
		&& false !== strpos( (string) $disc_param_res->get_data(), 'Signed in as: personal author' )
		&& 200 === $disc_json_override_res->get_status()
		&& is_array( $disc_json_override_res->get_data() ),
	array( $disc_param_res->get_status(), $disc_json_override_res->get_status() )
);

$disc_q0_req = new WP_REST_Request( 'GET', '/graft/v1/discover' );
$disc_q0_req->set_header( 'Accept', 'text/plain;q=0, application/json;q=1' );
$disc_q0_res = rest_do_request( $disc_q0_req );

$disc_q0_wild_req = new WP_REST_Request( 'GET', '/graft/v1/discover' );
$disc_q0_wild_req->set_header( 'Accept', 'text/plain;q=0, */*;q=0.5' );
$disc_q0_wild_res = rest_do_request( $disc_q0_wild_req );

$disc_q0_md_req = new WP_REST_Request( 'GET', '/graft/v1/discover' );
$disc_q0_md_req->set_header( 'Accept', 'text/plain;q=0, text/markdown;q=1' );
$disc_q0_md_res = rest_do_request( $disc_q0_md_req );

$disc_md_only_req = new WP_REST_Request( 'GET', '/graft/v1/discover' );
$disc_md_only_req->set_header( 'Accept', 'text/markdown' );
$disc_md_only_res = rest_do_request( $disc_md_only_req );

$disc_md_excl_wild_req = new WP_REST_Request( 'GET', '/graft/v1/discover' );
$disc_md_excl_wild_req->set_header( 'Accept', 'text/markdown;q=0, text/*;q=0.8' );
$disc_md_excl_wild_res = rest_do_request( $disc_md_excl_wild_req );

$disc_q_text_hi_req = new WP_REST_Request( 'GET', '/graft/v1/discover' );
$disc_q_text_hi_req->set_header( 'Accept', 'application/json;q=0.5, text/plain;q=0.9' );
$disc_q_text_hi_res = rest_do_request( $disc_q_text_hi_req );

$disc_q_json_hi_req = new WP_REST_Request( 'GET', '/graft/v1/discover' );
$disc_q_json_hi_req->set_header( 'Accept', 'text/plain;q=0.5, application/json;q=0.9' );
$disc_q_json_hi_res = rest_do_request( $disc_q_json_hi_req );

check(
	'Accept negotiation honors RFC 9110 quality values and excludes q=0',
	200 === $disc_q0_res->get_status() && is_array( $disc_q0_res->get_data() )
		&& 200 === $disc_q0_wild_res->get_status() && is_array( $disc_q0_wild_res->get_data() )
		&& 200 === $disc_q0_md_res->get_status() && is_array( $disc_q0_md_res->get_data() )
		&& 200 === $disc_md_only_res->get_status() && is_string( $disc_md_only_res->get_data() )
		&& 200 === $disc_md_excl_wild_res->get_status() && is_string( $disc_md_excl_wild_res->get_data() )
		&& 200 === $disc_q_text_hi_res->get_status() && is_string( $disc_q_text_hi_res->get_data() )
		&& 200 === $disc_q_json_hi_res->get_status() && is_array( $disc_q_json_hi_res->get_data() ),
	array(
		gettype( $disc_q0_res->get_data() ),
		gettype( $disc_q0_wild_res->get_data() ),
		gettype( $disc_q0_md_res->get_data() ),
		gettype( $disc_md_only_res->get_data() ),
		gettype( $disc_md_excl_wild_res->get_data() ),
		gettype( $disc_q_text_hi_res->get_data() ),
		gettype( $disc_q_json_hi_res->get_data() ),
	)
);

// Contextual authoring (ADR 0022).
require_once ABSPATH . 'wp-admin/includes/class-wp-screen.php';
require_once ABSPATH . 'wp-admin/includes/screen.php';
require_once ABSPATH . 'wp-admin/includes/plugin.php';
wp_set_current_user( $admin );
$ctx_dash = Graft\contextual_target( WP_Screen::get( 'dashboard' ) );
check(
	'contextual_target maps Dashboard to dashboard.widget for admin',
	is_array( $ctx_dash ) && 'new' === $ctx_dash['action'] && 'dashboard.widget' === ( $ctx_dash['slot'] ?? '' ) && false !== strpos( $ctx_dash['url'], 'slot=dashboard.widget' ),
	$ctx_dash
);
$ctx_posts = Graft\contextual_target( WP_Screen::get( 'edit-post' ) );
check(
	'contextual_target maps Posts list to posts.list.row-actions',
	is_array( $ctx_posts ) && 'posts.list.row-actions' === ( $ctx_posts['slot'] ?? '' ) && 'post' === ( $ctx_posts['post_type'] ?? '' ),
	$ctx_posts
);
$ctx_editor_screen = WP_Screen::get( 'post' );
$ctx_editor_screen->is_block_editor( true );
$ctx_editor = Graft\contextual_target( $ctx_editor_screen );
check(
	'contextual_target maps block editor to post.editor.panel',
	is_array( $ctx_editor ) && 'post.editor.panel' === ( $ctx_editor['slot'] ?? '' ) && 'post' === ( $ctx_editor['post_type'] ?? '' ),
	$ctx_editor
);
$ctx_policy_block = static function ( array $p ): array {
	$p['slots'] = array( 'admin.page' );
	return $p;
};
add_filter( 'graft_policy', $ctx_policy_block, 99 );
$ctx_blocked = Graft\contextual_target( WP_Screen::get( 'dashboard' ) );
remove_filter( 'graft_policy', $ctx_policy_block, 99 );
check( 'contextual_target respects policy slot restrictions', null === $ctx_blocked, $ctx_blocked );

add_filter( 'graft_safe_mode', '__return_true', 99 );
$ctx_safe = Graft\contextual_target( WP_Screen::get( 'dashboard' ) );
remove_filter( 'graft_safe_mode', '__return_true', 99 );
check( 'contextual_target returns null in safe mode', null === $ctx_safe, $ctx_safe );

wp_set_current_user( $subscriber );
$ctx_sub = Graft\contextual_target( WP_Screen::get( 'dashboard' ) );
check( 'contextual_target returns null for subscriber', null === $ctx_sub, $ctx_sub );

wp_set_current_user( $editor );
$ctx_ed_dash = Graft\contextual_target( WP_Screen::get( 'dashboard' ) );
check( 'contextual_target allows personal authoring for editor on Dashboard', is_array( $ctx_ed_dash ) && 'dashboard.widget' === ( $ctx_ed_dash['slot'] ?? '' ), $ctx_ed_dash );

// edit_customization_url() must respect personal authoring capability and policy slot restrictions.
wp_set_current_user( $self );
$ctx_own_src                  = str_replace( array( 'id: waiting-posts', 'audience: [editor, administrator]' ), array( 'id: ctx-own-widget', 'audience: [editor, administrator, contributor]' ), $waiting['source'] );
$ctx_own_man                  = $waiting['manifest'];
$ctx_own_man['id']            = 'ctx-own-widget';
$ctx_own_man['audience']      = array( 'editor', 'administrator', 'contributor' );
$ctx_own_man['mount']         = array( 'slot' => 'dashboard.widget', 'title' => 'Own Widget' );
$ctx_own_bld                  = $waiting['build'];
$ctx_own_bld['spec']          = array( 'id' => 'ctx-own-widget', 'hash' => Graft\hash_spec( $ctx_own_src ) );
$ctx_own_bld['surface']['hash'] = Graft\current_surface()['hash'];
$ctx_own_bld['mount']         = $ctx_own_man['mount'];
Graft\create_version( array( 'source' => $ctx_own_src, 'title' => 'Own Widget', 'manifest' => $ctx_own_man, 'scope' => array( 'type' => 'user' ) ) );
Graft\attach_build( 'ctx-own-widget', 1, $ctx_own_bld, array( 'passed' => true ) );
$ctx_own_edit_allowed = Graft\edit_customization_url( 'ctx-own-widget' );
add_filter( 'graft_personal_authoring', '__return_false', 99 );
$ctx_own_edit_disabled = Graft\edit_customization_url( 'ctx-own-widget' );
remove_filter( 'graft_personal_authoring', '__return_false', 99 );
add_filter( 'graft_policy', $ctx_policy_block, 99 );
$ctx_own_edit_slot_blocked = Graft\edit_customization_url( 'ctx-own-widget' );
wp_set_current_user( $admin );
$ctx_admin_edit_slot_blocked = Graft\edit_customization_url( 'ctx-own-widget' );
remove_filter( 'graft_policy', $ctx_policy_block, 99 );
check(
	'edit_customization_url respects personal authoring filter and policy slot restrictions',
	is_string( $ctx_own_edit_allowed ) && false !== strpos( $ctx_own_edit_allowed, 'spec=ctx-own-widget' )
		&& null === $ctx_own_edit_disabled
		&& null === $ctx_own_edit_slot_blocked
		&& null === $ctx_admin_edit_slot_blocked,
	array( $ctx_own_edit_allowed, $ctx_own_edit_disabled, $ctx_own_edit_slot_blocked, $ctx_admin_edit_slot_blocked )
);

// Forking visible specs and spec proposals (ADR 0022).
wp_set_current_user( $admin );
$prop_target_source = "---\ngraft: 1\nid: prop-target\nhost: wordpress\nmount:\n  slot: dashboard.widget\n  title: Prop target\naudience: [editor, administrator]\npermissions:\n  - posts:read\n---\n\n# Prop target\n\nLists pending posts.\n\n## Acceptance criteria\n\n- Pending posts are shown {#pending}\n";
$prop_target_manifest = array(
	'graft'       => 1,
	'id'          => 'prop-target',
	'host'        => 'wordpress',
	'mount'       => array(
		'slot'  => 'dashboard.widget',
		'title' => 'Prop target',
	),
	'audience'    => array( 'editor', 'administrator' ),
	'permissions' => array( 'posts:read' ),
);
$prop_target_v1 = Graft\create_version(
	array(
		'source'   => $prop_target_source,
		'manifest' => $prop_target_manifest,
		'title'    => 'Prop target',
	)
);
$prop_target_build = array(
	'graft'      => 1,
	'spec'       => array(
		'id'   => 'prop-target',
		'hash' => $prop_target_v1['hash'],
	),
	'surface'    => array(
		'host'        => 'wordpress',
		'hostVersion' => $known['hostVersion'],
		'hash'        => $known['hash'],
	),
	'mount'      => $prop_target_manifest['mount'],
	'data'       => (object) array(),
	'ui'         => array(
		'protocol'   => Graft\UI_PROTOCOL,
		'catalogId'  => 'graft:wordpress',
		'components' => array(),
	),
	'events'     => (object) array(),
	'checks'     => array(),
	'refs'       => array(
		'slot'         => 'dashboard.widget',
		'capabilities' => array(),
		'scopes'       => array( 'posts:read' ),
		'catalog'      => (object) array(),
	),
	'provenance' => array( 'compiler' => 'smoke' ),
);
Graft\attach_build( 'prop-target', 1, $prop_target_build, array( 'passed' => true ) );
Graft\approve_version( 'prop-target', 1 );

// Editor in audience can read active site-wide spec for forking; contributor outside audience cannot.
wp_set_current_user( $editor );
$prop_read_ed = rest( 'GET', '/graft/v1/specs/prop-target/spec' );
check(
	'editor in audience can read active site-wide spec source without builds or grants',
	200 === $prop_read_ed['status'] && $prop_target_source === ( $prop_read_ed['data']['source'] ?? '' ) && ! isset( $prop_read_ed['data']['builds'] ) && ! isset( $prop_read_ed['data']['grant'] ),
	$prop_read_ed
);

$ctx_ed_edit_shared = Graft\edit_customization_url( 'prop-target' );
$ctx_ed_fork_shared = Graft\fork_customization_url( 'prop-target' );
$ctx_ed_fork_other  = Graft\fork_customization_url( 'ctx-own-widget' );
add_filter( 'graft_personal_authoring', '__return_false', 99 );
$ctx_ed_fork_disabled = Graft\fork_customization_url( 'prop-target' );
remove_filter( 'graft_personal_authoring', '__return_false', 99 );
add_filter( 'graft_policy', $ctx_policy_block, 99 );
$ctx_ed_fork_slot_blocked = Graft\fork_customization_url( 'prop-target' );
remove_filter( 'graft_policy', $ctx_policy_block, 99 );
wp_set_current_user( $subscriber );
$ctx_sub_fork_shared = Graft\fork_customization_url( 'prop-target' );
wp_set_current_user( $editor );
check(
	'fork_customization_url links editors to fork readable shared specs while respecting privacy, filter, and policy',
	null === $ctx_ed_edit_shared
		&& is_string( $ctx_ed_fork_shared )
		&& false !== strpos( $ctx_ed_fork_shared, 'action=fork' )
		&& false !== strpos( $ctx_ed_fork_shared, 'spec=prop-target' )
		&& null === $ctx_ed_fork_other
		&& null === $ctx_ed_fork_disabled
		&& null === $ctx_ed_fork_slot_blocked
		&& null === $ctx_sub_fork_shared,
	array( $ctx_ed_edit_shared, $ctx_ed_fork_shared, $ctx_ed_fork_other, $ctx_ed_fork_disabled, $ctx_ed_fork_slot_blocked, $ctx_sub_fork_shared )
);

wp_set_current_user( $contributor );
$prop_read_contrib = rest( 'GET', '/graft/v1/specs/prop-target/spec' );
check( 'contributor outside audience cannot read site-wide spec', 403 === $prop_read_contrib['status'], $prop_read_contrib );

wp_set_current_user( $subscriber );
$prop_read_sub = rest( 'GET', '/graft/v1/specs/prop-target/spec' );
check( 'subscriber cannot read specs or submit proposals', 403 === $prop_read_sub['status'], $prop_read_sub );

// Editor submits an edit proposal requesting a new scope (posts.status:write).
wp_set_current_user( $editor );
$prop_edited_source = str_replace( "  - posts:read\n", "  - posts:read\n  - posts.status:write\n", $prop_target_source );
$prop_edited_manifest = $prop_target_manifest;
$prop_edited_manifest['permissions'] = array( 'posts:read', 'posts.status:write' );
$prop_created = rest(
	'POST',
	'/graft/v1/proposals',
	array(
		'source'         => $prop_edited_source,
		'manifest'       => $prop_edited_manifest,
		'title'          => 'Prop target',
		'note'           => 'Add one-click approval for editors.',
		'target_spec_id' => 'prop-target',
	)
);
$prop_id = (int) ( $prop_created['data']['id'] ?? 0 );
check(
	'editor submits edit proposal with new_scopes computed and nothing activated',
	201 === $prop_created['status']
		&& $prop_id > 0
		&& 'open' === ( $prop_created['data']['status'] ?? '' )
		&& array( 'posts.status:write' ) === ( $prop_created['data']['new_scopes'] ?? array() )
		&& 1 === (int) ( $prop_created['data']['base_version'] ?? 0 ),
	$prop_created
);

// Contributor sees none of editor's proposals; editor cannot accept own proposal.
wp_set_current_user( $contributor );
$prop_list_contrib = rest( 'GET', '/graft/v1/proposals' );
check( 'other non-admins do not see another user proposals', 200 === $prop_list_contrib['status'] && array() === $prop_list_contrib['data'], $prop_list_contrib );

wp_set_current_user( $editor );
$prop_ed_accept = rest( 'POST', '/graft/v1/proposals/' . $prop_id . '/accept' );
check( 'non-admin cannot accept a proposal', 403 === $prop_ed_accept['status'], $prop_ed_accept );

// Admin sees and accepts the proposal: creates draft v2 on prop-target, keeping v1 active until compiled/verified/approved.
wp_set_current_user( $admin );
$prop_list_admin = rest( 'GET', '/graft/v1/proposals' );
check( 'admin lists submitted proposals', 200 === $prop_list_admin['status'] && count( $prop_list_admin['data'] ) >= 1, $prop_list_admin );

$prop_accepted = rest( 'POST', '/graft/v1/proposals/' . $prop_id . '/accept' );
check(
	'admin accepting proposal creates site-wide draft version without granting newly requested scopes',
	200 === $prop_accepted['status']
		&& 'accepted' === ( $prop_accepted['data']['proposal']['status'] ?? '' )
		&& 'draft' === ( $prop_accepted['data']['version']['state'] ?? '' )
		&& 2 === (int) ( $prop_accepted['data']['version']['version'] ?? 0 )
		&& ! in_array( 'posts.status:write', (array) ( $prop_accepted['data']['version']['grant']['scopes'] ?? array() ), true ),
	$prop_accepted
);

$prop_accept_twice = rest( 'POST', '/graft/v1/proposals/' . $prop_id . '/accept' );
check( 'decided proposal cannot be accepted again', 409 === $prop_accept_twice['status'], $prop_accept_twice );

// Editor submits a second proposal and withdraws it; submits a third and admin declines it.
wp_set_current_user( $editor );
$prop_w = rest(
	'POST',
	'/graft/v1/proposals',
	array(
		'source'         => $prop_edited_source,
		'manifest'       => $prop_edited_manifest,
		'title'          => 'Prop target',
		'note'           => 'Withdraw test.',
		'target_spec_id' => 'prop-target',
	)
);
$prop_w_id = (int) ( $prop_w['data']['id'] ?? 0 );
$prop_withdrawn = rest( 'POST', '/graft/v1/proposals/' . $prop_w_id . '/withdraw' );
check( 'author can withdraw own open proposal', 200 === $prop_withdrawn['status'] && 'withdrawn' === ( $prop_withdrawn['data']['status'] ?? '' ), $prop_withdrawn );

$prop_d = rest(
	'POST',
	'/graft/v1/proposals',
	array(
		'source'         => $prop_edited_source,
		'manifest'       => $prop_edited_manifest,
		'title'          => 'Prop target',
		'note'           => 'Decline test.',
		'target_spec_id' => 'prop-target',
	)
);
$prop_d_id = (int) ( $prop_d['data']['id'] ?? 0 );
wp_set_current_user( $admin );
$prop_declined = rest( 'POST', '/graft/v1/proposals/' . $prop_d_id . '/decline', array( 'reason' => 'Not needed yet.' ) );
check(
	'admin can decline a proposal with a reason',
	200 === $prop_declined['status'] && 'declined' === ( $prop_declined['data']['status'] ?? '' ) && 'Not needed yet.' === ( $prop_declined['data']['decision_note'] ?? '' ),
	$prop_declined
);

// GET /graft/v1/specs/readable exposes active shared specs to eligible non-admins without builds, grants, or personal specs.
wp_set_current_user( $editor );
$prop_readable_ed      = rest( 'GET', '/graft/v1/specs/readable' );
$prop_readable_ed_ids  = array_column( is_array( $prop_readable_ed['data'] ?? null ) ? $prop_readable_ed['data'] : array(), 'spec_id' );
wp_set_current_user( $contributor );
$prop_readable_con     = rest( 'GET', '/graft/v1/specs/readable' );
$prop_readable_con_ids = array_column( is_array( $prop_readable_con['data'] ?? null ) ? $prop_readable_con['data'] : array(), 'spec_id' );
check(
	'GET /graft/v1/specs/readable lists active shared specs for eligible roles and hides out-of-audience specs',
	200 === $prop_readable_ed['status']
		&& in_array( 'prop-target', $prop_readable_ed_ids, true )
		&& 200 === $prop_readable_con['status']
		&& ! in_array( 'prop-target', $prop_readable_con_ids, true ),
	array( $prop_readable_ed_ids, $prop_readable_con_ids )
);

// New-spec proposal (without target_spec_id) cannot target an existing unmanaged org customization id.
wp_set_current_user( $editor );
$prop_collision = rest(
	'POST',
	'/graft/v1/proposals',
	array(
		'source'   => $prop_edited_source,
		'manifest' => $prop_edited_manifest,
		'title'    => 'Collision',
		'note'     => 'Trying to overwrite existing org spec without target_spec_id.',
	)
);
check(
	'new-spec proposal without target_spec_id is rejected with 409 when spec id already exists',
	409 === $prop_collision['status'] && 'graft_id_in_use' === ( $prop_collision['code'] ?? '' ),
	$prop_collision
);

// Proposal-derived draft has no inherited grant, so attaching a verified build within old scopes still waits for approval;
// and a second proposal based on the same v1 is rejected with 409 graft_proposal_stale.
wp_set_current_user( $admin );
$prop_same_scope_source = str_replace( 'Lists pending posts.', 'Lists pending posts cleanly.', $prop_target_source );
$prop_fresh_src         = str_replace( 'id: prop-target', 'id: prop-fresh-check', $prop_target_source );
$prop_fresh_man         = $prop_target_manifest;
$prop_fresh_man['id']   = 'prop-fresh-check';
$prop_fresh_v1          = Graft\create_version( array( 'source' => $prop_fresh_src, 'manifest' => $prop_fresh_man, 'title' => 'Fresh check' ) );
$prop_fresh_b1          = $prop_target_build;
$prop_fresh_b1['spec']  = array( 'id' => 'prop-fresh-check', 'hash' => $prop_fresh_v1['hash'] );
Graft\attach_build( 'prop-fresh-check', 1, $prop_fresh_b1, array( 'passed' => true ) );
Graft\approve_version( 'prop-fresh-check', 1 );

wp_set_current_user( $editor );
$prop_f_edit1 = str_replace( 'Lists pending posts.', 'Lists pending posts v2.', $prop_fresh_src );
$prop_f_edit2 = str_replace( 'Lists pending posts.', 'Lists pending posts v3.', $prop_fresh_src );
$prop_f1 = rest( 'POST', '/graft/v1/proposals', array( 'source' => $prop_f_edit1, 'manifest' => $prop_fresh_man, 'title' => 'Fresh check', 'note' => 'First edit.', 'target_spec_id' => 'prop-fresh-check' ) );
$prop_f2 = rest( 'POST', '/graft/v1/proposals', array( 'source' => $prop_f_edit2, 'manifest' => $prop_fresh_man, 'title' => 'Fresh check', 'note' => 'Competing edit.', 'target_spec_id' => 'prop-fresh-check' ) );

wp_set_current_user( $admin );
$prop_f1_acc = rest( 'POST', '/graft/v1/proposals/' . (int) $prop_f1['data']['id'] . '/accept' );
$prop_f2_acc = rest( 'POST', '/graft/v1/proposals/' . (int) $prop_f2['data']['id'] . '/accept' );
$prop_f_b2   = $prop_fresh_b1;
$prop_f_b2['spec']['hash'] = (string) ( $prop_f1_acc['data']['version']['hash'] ?? '' );
$prop_f2_attached = Graft\attach_build( 'prop-fresh-check', 2, $prop_f_b2, array( 'passed' => true ) );
check(
	'accepted proposal draft does not inherit grants (requires approval) and competing stale proposals return 409',
	200 === $prop_f1_acc['status']
		&& array_key_exists( 'grant', (array) ( $prop_f1_acc['data']['version'] ?? array() ) )
		&& null === $prop_f1_acc['data']['version']['grant']
		&& 'needs_approval' === ( $prop_f2_attached['state'] ?? '' )
		&& 409 === $prop_f2_acc['status']
		&& 'graft_proposal_stale' === ( $prop_f2_acc['code'] ?? '' ),
	array( $prop_f1_acc['status'], $prop_f1_acc['data']['version']['grant'] ?? null, $prop_f2_attached['state'] ?? null, $prop_f2_acc )
);

// Accepting an edit proposal against a team-scoped customization preserves its team scope.
wp_set_current_user( $admin );
$prop_team_src        = str_replace( 'id: prop-target', 'id: prop-team-spec', $prop_target_source );
$prop_team_man        = $prop_target_manifest;
$prop_team_man['id']  = 'prop-team-spec';
$prop_team_v1         = Graft\create_version( array( 'source' => $prop_team_src, 'manifest' => $prop_team_man, 'title' => 'Team spec', 'scope' => array( 'type' => 'team', 'role' => 'editor' ) ) );
$prop_team_b1         = $prop_target_build;
$prop_team_b1['spec'] = array( 'id' => 'prop-team-spec', 'hash' => $prop_team_v1['hash'] );
Graft\attach_build( 'prop-team-spec', 1, $prop_team_b1, array( 'passed' => true ) );
Graft\approve_version( 'prop-team-spec', 1 );

wp_set_current_user( $editor );
$prop_team_edit = str_replace( 'Lists pending posts.', 'Lists team pending posts.', $prop_team_src );
$prop_team_p    = rest( 'POST', '/graft/v1/proposals', array( 'source' => $prop_team_edit, 'manifest' => $prop_team_man, 'title' => 'Team spec', 'note' => 'Team update.', 'target_spec_id' => 'prop-team-spec' ) );
wp_set_current_user( $admin );
$prop_team_acc  = rest( 'POST', '/graft/v1/proposals/' . (int) $prop_team_p['data']['id'] . '/accept' );
check(
	'accepting an edit proposal against a team-scoped customization preserves team scope',
	200 === $prop_team_acc['status']
		&& 'team' === ( $prop_team_acc['data']['version']['scope']['type'] ?? '' )
		&& 'editor' === ( $prop_team_acc['data']['version']['scope']['role'] ?? '' ),
	$prop_team_acc
);

// Accepting a proposal whose hash matches a previously rejected latest version creates a fresh draft.
wp_set_current_user( $admin );
$prop_rej_src        = str_replace( 'id: prop-target', 'id: prop-rej-target', $prop_target_source );
$prop_rej_man        = $prop_target_manifest;
$prop_rej_man['id']  = 'prop-rej-target';
$prop_rej_v1         = Graft\create_version( array( 'source' => $prop_rej_src, 'manifest' => $prop_rej_man, 'title' => 'Rej target' ) );
$prop_rej_b1         = $prop_target_build;
$prop_rej_b1['spec'] = array( 'id' => 'prop-rej-target', 'hash' => $prop_rej_v1['hash'] );
Graft\attach_build( 'prop-rej-target', 1, $prop_rej_b1, array( 'passed' => true ) );
Graft\approve_version( 'prop-rej-target', 1 );
wp_set_current_user( $editor );
$prop_rej_p = rest( 'POST', '/graft/v1/proposals', array( 'source' => $prop_rej_src, 'manifest' => $prop_rej_man, 'title' => 'Rej target', 'note' => 'Same-hash proposal.', 'target_spec_id' => 'prop-rej-target' ) );
wp_set_current_user( $admin );
$prop_rej_acc = rest( 'POST', '/graft/v1/proposals/' . (int) $prop_rej_p['data']['id'] . '/accept' );
check(
	'accepting a same-hash proposal creates a fresh draft version instead of reusing an existing version',
	200 === $prop_rej_acc['status']
		&& 2 === (int) ( $prop_rej_acc['data']['version']['version'] ?? 0 )
		&& 'draft' === ( $prop_rej_acc['data']['version']['state'] ?? '' ),
	$prop_rej_acc
);

// Personal promotion proposal rejects stale changes without mutating the owner's live personal customization.
wp_set_current_user( $editor );
$prop_pers_src        = str_replace( 'id: prop-target', 'id: prop-personal-promo', $prop_target_source );
$prop_pers_man        = $prop_target_manifest;
$prop_pers_man['id']  = 'prop-personal-promo';
$prop_pers_v1         = Graft\create_version( array( 'source' => $prop_pers_src, 'manifest' => $prop_pers_man, 'title' => 'Personal promo', 'scope' => array( 'type' => 'user' ) ) );
$prop_pers_b1         = $prop_target_build;
$prop_pers_b1['spec'] = array( 'id' => 'prop-personal-promo', 'hash' => $prop_pers_v1['hash'] );
Graft\attach_build( 'prop-personal-promo', 1, $prop_pers_b1, array( 'passed' => true ) );
$prop_pers_p = rest( 'POST', '/graft/v1/proposals', array( 'source' => $prop_pers_src, 'manifest' => $prop_pers_man, 'title' => 'Personal promo', 'note' => 'Share my widget.', 'from_spec_id' => 'prop-personal-promo' ) );
// Author edits their personal spec while the proposal is open.
$prop_pers_src_v2 = str_replace( 'Lists pending posts.', 'Lists pending posts updated.', $prop_pers_src );
Graft\create_version( array( 'source' => $prop_pers_src_v2, 'manifest' => $prop_pers_man, 'title' => 'Personal promo', 'scope' => array( 'type' => 'user' ) ) );
wp_set_current_user( $admin );
$prop_pers_stale = rest( 'POST', '/graft/v1/proposals/' . (int) $prop_pers_p['data']['id'] . '/accept' );
$prop_pers_post  = Graft\get_spec_post( 'prop-personal-promo' );
$prop_pers_scope = $prop_pers_post ? Graft\get_json_meta( $prop_pers_post->ID, '_graft_scope' ) : null;
check(
	'accepting a stale personal promotion proposal returns 409 without mutating the owner personal spec',
	409 === $prop_pers_stale['status']
		&& 'graft_proposal_stale' === ( $prop_pers_stale['code'] ?? '' )
		&& 'user' === ( $prop_pers_scope['type'] ?? '' ),
	array( $prop_pers_stale, $prop_pers_scope )
);

// Atomic open_proposal_within_limit() enforces the per-author open-proposal cap in a single SQL UPDATE.
$quota_user = user_named( 'contributor', 'prop-quota-user' );
wp_set_current_user( $quota_user );
$quota_ok_count = 0;
for ( $q_i = 1; $q_i <= Graft\MAX_OPEN_PROPOSALS_PER_USER; $q_i++ ) {
	$q_id  = 'prop-quota-' . $q_i;
	$q_src = str_replace( 'id: prop-target', 'id: ' . $q_id, $prop_target_source );
	$q_man = $prop_target_manifest;
	$q_man['id'] = $q_id;
	$q_res = rest( 'POST', '/graft/v1/proposals', array( 'source' => $q_src, 'manifest' => $q_man, 'title' => 'Quota ' . $q_i, 'note' => 'Proposal ' . $q_i ) );
	if ( 201 === $q_res['status'] ) {
		++$quota_ok_count;
	}
}
$q_over_src = str_replace( 'id: prop-target', 'id: prop-quota-over', $prop_target_source );
$q_over_man = $prop_target_manifest;
$q_over_man['id'] = 'prop-quota-over';
$q_over_res = rest( 'POST', '/graft/v1/proposals', array( 'source' => $q_over_src, 'manifest' => $q_over_man, 'title' => 'Quota over', 'note' => 'Too many.' ) );
// Directly verify open_proposal_within_limit() refuses opening a pending proposal when already at the cap.
$q_pending_id = wp_insert_post(
	array(
		'post_type'   => Graft\PROPOSAL_POST_TYPE,
		'post_status' => 'private',
		'post_title'  => 'Pending over cap',
		'post_author' => $quota_user,
	)
);
update_post_meta( $q_pending_id, '_graft_proposal_status', 'pending' );
$q_atomic_refused = Graft\open_proposal_within_limit( (int) $q_pending_id, $quota_user, Graft\MAX_OPEN_PROPOSALS_PER_USER );
$q_pending_status = get_post_meta( (int) $q_pending_id, '_graft_proposal_status', true );
wp_delete_post( (int) $q_pending_id, true );
check(
	'open_proposal_within_limit atomically enforces the per-author open-proposal quota',
	Graft\MAX_OPEN_PROPOSALS_PER_USER === $quota_ok_count
		&& 429 === $q_over_res['status']
		&& 'graft_proposal_limit' === ( $q_over_res['code'] ?? '' )
		&& false === $q_atomic_refused
		&& 'pending' === $q_pending_status
		&& Graft\MAX_OPEN_PROPOSALS_PER_USER === Graft\count_open_proposals( $quota_user ),
	array( $quota_ok_count, $q_over_res, $q_atomic_refused, $q_pending_status, Graft\count_open_proposals( $quota_user ) )
);

wp_set_current_user( $admin );

global $wp_version;
echo wp_json_encode(
	array(
		'wp'     => $wp_version,
		'php'    => PHP_VERSION,
		'checks' => $checks,
	),
	JSON_UNESCAPED_SLASHES
), "\n";
