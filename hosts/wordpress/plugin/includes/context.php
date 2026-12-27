<?php
/**
 * Contextual in-place authoring entry points (ADR 0022): links from
 * wp-admin screens and mounted customizations directly into Tools →
 * Customizations with the current slot or spec pre-selected.
 *
 * @package Graft
 */

namespace Graft;

use WP_Admin_Bar;
use WP_Screen;

defined( 'ABSPATH' ) || exit;

/**
 * Whether the site policy allows a given mount slot.
 *
 * @param string $slot Slot id.
 * @return bool
 */
function policy_allows_slot( string $slot ): bool {
	$allowed = policy()['slots'];
	return null === $allowed || in_array( $slot, $allowed, true );
}

/**
 * Whether the current user may edit a customization's spec on this site:
 * administrators for any non-managed customization, and personal authors
 * for their own (ADR 0014).
 *
 * @param string $spec_id Spec id.
 * @return bool
 */
function can_edit_spec( string $spec_id ): bool {
	if ( safe_mode() || true !== policy_allows_authoring() || null !== managed_by( $spec_id ) ) {
		return false;
	}
	if ( ! current_user_can( 'manage_options' ) && ! ( can_author_personal() && owns_personal( $spec_id ) ) ) {
		return false;
	}
	$spec = get_spec_post( $spec_id );
	if ( ! $spec ) {
		return false;
	}
	$active  = (int) get_post_meta( $spec->ID, '_graft_active_version', true );
	$version = $active ? get_version_post( $spec_id, $active ) : null;
	if ( ! $version ) {
		$versions = get_version_posts( $spec );
		$version  = $versions[0] ?? null;
	}
	if ( ! $version ) {
		return false;
	}
	$manifest = get_json_meta( $version->ID, '_graft_manifest' );
	$slot     = (string) ( $manifest['mount']['slot'] ?? '' );
	if ( '' !== $slot && ! policy_allows_slot( $slot ) ) {
		return false;
	}
	return true;
}

/**
 * Builds a Tools → Customizations URL with optional contextual query args.
 *
 * @param array<string, string> $args Query arguments (action, slot, post_type, parent, spec).
 * @return string
 */
function customize_url( array $args = array() ): string {
	$query = array( 'page' => 'graft-customizations' );
	foreach ( array( 'action', 'slot', 'post_type', 'parent', 'spec' ) as $key ) {
		if ( isset( $args[ $key ] ) && '' !== $args[ $key ] ) {
			$query[ $key ] = $args[ $key ];
		}
	}
	return add_query_arg( $query, admin_url( 'tools.php' ) );
}

/**
 * Whether the current user may fork a customization's spec on this site:
 * requires authoring eligibility, a readable spec record, and a slot
 * permitted by site policy (ADR 0022).
 *
 * @param string $spec_id Spec id.
 * @return bool
 */
function can_fork_spec( string $spec_id ): bool {
	if ( safe_mode() || ! can_author_personal() || true !== policy_allows_authoring() ) {
		return false;
	}
	$record = readable_spec_record( $spec_id );
	if ( is_wp_error( $record ) ) {
		return false;
	}
	$slot = (string) ( $record['manifest']['mount']['slot'] ?? '' );
	if ( '' !== $slot && ! policy_allows_slot( $slot ) ) {
		return false;
	}
	return true;
}

/**
 * URL to edit a mounted customization, or null when the current user may not edit it.
 *
 * @param string $spec_id Spec id.
 * @return string|null
 */
function edit_customization_url( string $spec_id ): ?string {
	if ( ! can_edit_spec( $spec_id ) || ! current_surface() ) {
		return null;
	}
	return customize_url(
		array(
			'action' => 'edit',
			'spec'   => $spec_id,
		)
	);
}

/**
 * URL to fork a mounted customization into a new draft, or null when the
 * current user may not fork it.
 *
 * @param string $spec_id Spec id.
 * @return string|null
 */
function fork_customization_url( string $spec_id ): ?string {
	if ( ! can_fork_spec( $spec_id ) || ! current_surface() ) {
		return null;
	}
	return customize_url(
		array(
			'action' => 'fork',
			'spec'   => $spec_id,
		)
	);
}

/**
 * Resolves the current wp-admin screen to a contextual authoring target, or
 * null when this screen has no matching slot or the user cannot author here.
 *
 * @param WP_Screen|null $screen Screen to inspect (default: get_current_screen()).
 * @return array{action: string, label: string, url: string, slot?: string, post_type?: string, spec?: string}|null
 */
function contextual_target( ?WP_Screen $screen = null ): ?array {
	if ( safe_mode() || ! can_author_personal() || true !== policy_allows_authoring() ) {
		return null;
	}
	$surface = current_surface();
	if ( ! $surface ) {
		return null;
	}
	$screen = $screen ?? ( function_exists( 'get_current_screen' ) ? get_current_screen() : null );
	if ( ! $screen ) {
		return null;
	}

	// Currently viewing a mounted Graft admin.page customization.
	$needle = '_page_graft-';
	$pos    = strpos( (string) $screen->id, $needle );
	if ( false !== $pos ) {
		$spec_id  = substr( (string) $screen->id, $pos + strlen( $needle ) );
		$servable = servable_specs();
		if ( '' !== $spec_id && isset( $servable[ $spec_id ] ) && policy_allows_slot( 'admin.page' ) ) {
			if ( can_edit_spec( $spec_id ) ) {
				return array(
					'action' => 'edit',
					'spec'   => $spec_id,
					'label'  => __( 'Edit customization', 'graft' ),
					'url'    => customize_url(
						array(
							'action' => 'edit',
							'spec'   => $spec_id,
						)
					),
				);
			}
			if ( can_fork_spec( $spec_id ) ) {
				return array(
					'action' => 'fork',
					'spec'   => $spec_id,
					'label'  => __( 'Fork customization', 'graft' ),
					'url'    => customize_url(
						array(
							'action' => 'fork',
							'spec'   => $spec_id,
						)
					),
				);
			}
		}
	}

	$slots = surface_slots();

	if ( 'dashboard' === $screen->id && isset( $slots['dashboard.widget'] ) && policy_allows_slot( 'dashboard.widget' ) ) {
		return array(
			'action' => 'new',
			'slot'   => 'dashboard.widget',
			'label'  => __( 'Customize Dashboard', 'graft' ),
			'url'    => customize_url(
				array(
					'action' => 'new',
					'slot'   => 'dashboard.widget',
				)
			),
		);
	}

	if ( 'edit' === $screen->base && '' !== (string) $screen->post_type && is_exposed_post_type( (string) $screen->post_type ) && isset( $slots['posts.list.row-actions'] ) && policy_allows_slot( 'posts.list.row-actions' ) ) {
		$pt_object = get_post_type_object( (string) $screen->post_type );
		$pt_label  = $pt_object && isset( $pt_object->labels->name ) ? (string) $pt_object->labels->name : (string) $screen->post_type;
		return array(
			'action'    => 'new',
			'slot'      => 'posts.list.row-actions',
			'post_type' => (string) $screen->post_type,
			/* translators: %s: post type plural name (e.g. Posts). */
			'label'     => sprintf( __( 'Customize %s list', 'graft' ), $pt_label ),
			'url'       => customize_url(
				array(
					'action'    => 'new',
					'slot'      => 'posts.list.row-actions',
					'post_type' => (string) $screen->post_type,
				)
			),
		);
	}

	if ( 'post' === $screen->base && method_exists( $screen, 'is_block_editor' ) && $screen->is_block_editor() && '' !== (string) $screen->post_type && is_exposed_post_type( (string) $screen->post_type ) && isset( $slots['post.editor.panel'] ) && policy_allows_slot( 'post.editor.panel' ) ) {
		$pt_object = get_post_type_object( (string) $screen->post_type );
		$pt_label  = $pt_object && isset( $pt_object->labels->singular_name ) ? (string) $pt_object->labels->singular_name : (string) $screen->post_type;
		return array(
			'action'    => 'new',
			'slot'      => 'post.editor.panel',
			'post_type' => (string) $screen->post_type,
			/* translators: %s: post type singular name (e.g. Post). */
			'label'     => sprintf( __( 'Customize %s editor', 'graft' ), $pt_label ),
			'url'       => customize_url(
				array(
					'action'    => 'new',
					'slot'      => 'post.editor.panel',
					'post_type' => (string) $screen->post_type,
				)
			),
		);
	}

	return null;
}

/**
 * Adds a contextual "Customize …" / "Edit customization" item to the
 * wp-admin toolbar on supported screens.
 *
 * @param WP_Admin_Bar $bar Admin bar instance.
 */
function register_admin_bar_customize( WP_Admin_Bar $bar ): void {
	if ( ! is_admin() ) {
		return;
	}
	$target = contextual_target();
	if ( ! $target ) {
		return;
	}
	$bar->add_node(
		array(
			'id'    => 'graft-customize',
			'title' => esc_html( $target['label'] ),
			'href'  => $target['url'],
			'meta'  => array(
				'class' => 'graft-admin-bar-customize',
			),
		)
	);
}
