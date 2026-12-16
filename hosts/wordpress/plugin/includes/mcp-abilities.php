<?php
/**
 * WordPress Abilities for external authoring agents (exposed to the MCP adapter).
 *
 * These abilities are intentionally NOT listed in `surface_capability_map()`:
 * customizations running inside Graft cannot call them. External agents
 * connected via the WordPress MCP Adapter (which exposes abilities with
 * `meta.mcp.public = true`) can inspect the site's surface, list customizations,
 * save a spec version, and attach a verified build.
 *
 * Approval is intentionally not exposed as an ability: granting permissions
 * stays a human decision in wp-admin.
 *
 * @package Graft
 */

namespace Graft;

use WP_Error;

defined( 'ABSPATH' ) || exit;

/**
 * Registers Graft's authoring and inspection abilities for MCP / Abilities API.
 */
function register_mcp_abilities(): void {
	wp_register_ability(
		'graft/describe-surface',
		array(
			'label'               => __( 'Describe Graft surface', 'graft' ),
			'description'         => __( 'Returns the site Graft surface: slots, capabilities, permission scopes, audiences, and trigger bounds.', 'graft' ),
			'category'            => ABILITY_CATEGORY,
			'input_schema'        => array(
				'type'                 => 'object',
				'properties'           => array(),
				'additionalProperties' => false,
			),
			'output_schema'       => array(
				'type' => 'object',
			),
			'execute_callback'    => __NAMESPACE__ . '\execute_describe_surface',
			'permission_callback' => __NAMESPACE__ . '\can_author_personal',
			'meta'                => array(
				'annotations'  => array(
					'readonly'    => true,
					'destructive' => false,
					'idempotent'  => true,
				),
				'show_in_rest' => true,
				'mcp'          => array( 'public' => true ),
			),
		)
	);

	wp_register_ability(
		'graft/list-customizations',
		array(
			'label'               => __( 'List Graft customizations', 'graft' ),
			'description'         => __( 'Lists Graft customizations visible to the current user, with their versions and lifecycle states.', 'graft' ),
			'category'            => ABILITY_CATEGORY,
			'input_schema'        => array(
				'type'                 => 'object',
				'properties'           => array(),
				'additionalProperties' => false,
			),
			'output_schema'       => array(
				'type'                 => 'object',
				'properties'           => array(
					'items' => array(
						'type'  => 'array',
						'items' => array( 'type' => 'object' ),
					),
				),
				'required'             => array( 'items' ),
				'additionalProperties' => false,
			),
			'execute_callback'    => __NAMESPACE__ . '\execute_list_customizations',
			'permission_callback' => __NAMESPACE__ . '\can_author_personal',
			'meta'                => array(
				'annotations'  => array(
					'readonly'    => true,
					'destructive' => false,
					'idempotent'  => true,
				),
				'show_in_rest' => true,
				'mcp'          => array( 'public' => true ),
			),
		)
	);

	wp_register_ability(
		'graft/save-spec',
		array(
			'label'               => __( 'Save Graft spec version', 'graft' ),
			'description'         => __( 'Saves a new Graft customization spec version as a draft awaiting compilation, verification, and human approval.', 'graft' ),
			'category'            => ABILITY_CATEGORY,
			'input_schema'        => array(
				'type'                 => 'object',
				'properties'           => array(
					'source'   => array(
						'description' => __( 'Full Markdown spec with YAML frontmatter.', 'graft' ),
						'type'        => 'string',
						'minLength'   => 1,
					),
					'title'    => array(
						'description' => __( 'Human-readable title.', 'graft' ),
						'type'        => 'string',
						'minLength'   => 1,
					),
					'manifest' => array(
						'description' => __( 'Parsed spec frontmatter object (id, host, mount, permissions, audience, triggers).', 'graft' ),
						'type'        => 'object',
					),
					'scope'    => array(
						'description' => __( 'Optional audience scope ({ type: "org" | "team" | "user", role?: string }).', 'graft' ),
						'type'        => 'object',
					),
				),
				'required'             => array( 'source', 'title', 'manifest' ),
				'additionalProperties' => false,
			),
			'output_schema'       => array(
				'type' => 'object',
			),
			'execute_callback'    => __NAMESPACE__ . '\execute_save_spec',
			'permission_callback' => __NAMESPACE__ . '\can_author_personal',
			'meta'                => array(
				'annotations'  => array(
					'readonly'    => false,
					'destructive' => false,
					'idempotent'  => false,
				),
				'show_in_rest' => true,
				'mcp'          => array( 'public' => true ),
			),
		)
	);

	wp_register_ability(
		'graft/attach-build',
		array(
			'label'               => __( 'Attach Graft build', 'graft' ),
			'description'         => __( 'Attaches a compiled A2UI build and optional verification record to an existing Graft spec version.', 'graft' ),
			'category'            => ABILITY_CATEGORY,
			'input_schema'        => array(
				'type'                 => 'object',
				'properties'           => array(
					'spec_id'      => array(
						'type'      => 'string',
						'minLength' => 1,
					),
					'version'      => array(
						'type'    => 'integer',
						'minimum' => 1,
					),
					'build'        => array(
						'type' => 'object',
					),
					'verification' => array(
						'type' => 'object',
					),
				),
				'required'             => array( 'spec_id', 'version', 'build' ),
				'additionalProperties' => false,
			),
			'output_schema'       => array(
				'type' => 'object',
			),
			'execute_callback'    => __NAMESPACE__ . '\execute_attach_build',
			'permission_callback' => __NAMESPACE__ . '\can_author_personal',
			'meta'                => array(
				'annotations'  => array(
					'readonly'    => false,
					'destructive' => false,
					'idempotent'  => true,
				),
				'show_in_rest' => true,
				'mcp'          => array( 'public' => true ),
			),
		)
	);
}

/**
 * Executes graft/describe-surface.
 *
 * @return array<string, mixed>|WP_Error
 */
function execute_describe_surface() {
	$surface = current_surface();
	if ( ! is_array( $surface ) ) {
		return new WP_Error( 'graft_surface_missing', __( 'No Graft surface snapshot is available for this site.', 'graft' ), array( 'status' => 500 ) );
	}
	return $surface;
}

/**
 * Executes graft/list-customizations.
 *
 * @return array<string, mixed>
 */
function execute_list_customizations(): array {
	return array(
		'items' => list_specs( true, current_user_can( 'manage_options' ) ? 0 : get_current_user_id() ),
	);
}

/**
 * Executes graft/save-spec.
 *
 * @param array<string, mixed> $input Ability input.
 * @return array<string, mixed>|WP_Error
 */
function execute_save_spec( array $input ) {
	$allowed = policy_allows_authoring();
	if ( is_wp_error( $allowed ) ) {
		return $allowed;
	}
	$manifest = (array) $input['manifest'];
	$spec_id  = isset( $manifest['id'] ) ? (string) $manifest['id'] : '';
	if ( '' !== $spec_id && null !== managed_by( $spec_id ) ) {
		return new WP_Error( 'graft_managed', __( 'Managed customizations cannot be modified here.', 'graft' ), array( 'status' => 403 ) );
	}
	$scope = isset( $input['scope'] ) && is_array( $input['scope'] ) ? $input['scope'] : null;
	if ( ! current_user_can( 'manage_options' ) ) {
		if ( ! personal_authoring() ) {
			return new WP_Error( 'graft_personal_disabled', __( 'Personal customizations are disabled on this site.', 'graft' ), array( 'status' => 403 ) );
		}
		$scope = array( 'type' => 'user' );
	}
	$payload = array(
		'source'   => (string) $input['source'],
		'title'    => (string) $input['title'],
		'manifest' => $manifest,
	);
	if ( null !== $scope ) {
		$payload['scope'] = $scope;
	}
	return create_version( $payload );
}

/**
 * Executes graft/attach-build.
 *
 * @param array<string, mixed> $input Ability input.
 * @return array<string, mixed>|WP_Error
 */
function execute_attach_build( array $input ) {
	$spec_id      = (string) $input['spec_id'];
	$version      = (int) $input['version'];
	$build        = (array) $input['build'];
	$verification = isset( $input['verification'] ) && is_array( $input['verification'] ) ? $input['verification'] : null;

	if ( ! current_user_can( 'manage_options' ) ) {
		if ( ! owns_personal( $spec_id ) ) {
			return new WP_Error( 'graft_forbidden', __( 'You can only attach builds to your own customizations.', 'graft' ), array( 'status' => 403 ) );
		}
		if ( ! is_array( $verification ) || empty( $verification['passed'] ) ) {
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
	$hash         = (string) ( $build['surface']['hash'] ?? '' );
	$version_post = get_version_post( $spec_id, $version );
	$occupant     = $version_post ? ( version_record( $version_post )['builds'][ $hash ] ?? null ) : null;
	if ( null !== $occupant && 'managed' === ( $occupant['verification']['runner'] ?? null ) ) {
		$allowed = policy_allows_changing( $spec_id );
		if ( is_wp_error( $allowed ) ) {
			return $allowed;
		}
	}
	return attach_build( $spec_id, $version, $build, $verification );
}
