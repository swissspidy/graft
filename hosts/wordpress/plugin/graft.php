<?php
/**
 * Plugin Name:       Graft
 * Plugin URI:        https://github.com/swissspidy/graft
 * Description:       Durable, spec-driven customizations. Registers the Graft abilities and publishes the extension surface specs are compiled against.
 * Version:           0.1.0
 * Requires at least: 7.1
 * Requires PHP:      7.4
 * Author:            Pascal Birchler
 * License:           Apache-2.0
 * License URI:       https://www.apache.org/licenses/LICENSE-2.0
 * Text Domain:       graft
 * Update URI:        false
 *
 * @package Graft
 */

namespace Graft;

defined( 'ABSPATH' ) || exit;

const VERSION = '0.1.0';
define( 'GRAFT_UPDATE_URI', '' );
define( 'GRAFT_FILE', __FILE__ );
define( 'GRAFT_DIR', __DIR__ );

require_once __DIR__ . '/includes/content-model.php';
require_once __DIR__ . '/includes/abilities.php';
require_once __DIR__ . '/includes/ai-capabilities.php';
require_once __DIR__ . '/includes/mcp-abilities.php';
require_once __DIR__ . '/includes/surface.php';
require_once __DIR__ . '/includes/current-surface.php';
require_once __DIR__ . '/includes/lifecycle.php';
require_once __DIR__ . '/includes/store.php';
require_once __DIR__ . '/includes/policy.php';
require_once __DIR__ . '/includes/personal.php';
require_once __DIR__ . '/includes/triggers.php';
require_once __DIR__ . '/includes/runtime.php';
require_once __DIR__ . '/includes/changes.php';
require_once __DIR__ . '/includes/slots.php';
require_once __DIR__ . '/includes/context.php';
require_once __DIR__ . '/includes/rest.php';
require_once __DIR__ . '/includes/proposals.php';
require_once __DIR__ . '/includes/discovery.php';
require_once __DIR__ . '/includes/generate.php';
require_once __DIR__ . '/includes/sandbox-package.php';
require_once __DIR__ . '/includes/updater.php';

updater_init();

add_action( 'wp_abilities_api_categories_init', __NAMESPACE__ . '\register_ability_category' );
add_action( 'wp_abilities_api_init', __NAMESPACE__ . '\register_abilities' );
add_action( 'init', __NAMESPACE__ . '\register_post_types' );
add_action( 'init', __NAMESPACE__ . '\register_proposal_post_type' );
add_action( 'rest_api_init', __NAMESPACE__ . '\register_routes' );
add_action( 'rest_api_init', __NAMESPACE__ . '\register_proposal_routes' );
add_action( 'rest_api_init', __NAMESPACE__ . '\register_discovery_route' );
add_filter( 'rest_pre_serve_request', __NAMESPACE__ . '\serve_discovery_plain_text', 10, 4 );
add_action( 'rest_api_init', __NAMESPACE__ . '\register_generate_route' );
add_filter( 'http_response', __NAMESPACE__ . '\filter_google_models_response', 10, 3 );
add_action( 'rest_api_init', __NAMESPACE__ . '\register_sandbox_package_route' );
add_action( 'admin_menu', __NAMESPACE__ . '\mount_admin_pages' );
add_action( 'wp_dashboard_setup', __NAMESPACE__ . '\mount_dashboard_widgets' );
add_filter( 'post_row_actions', __NAMESPACE__ . '\mount_row_actions', 10, 2 );
add_filter( 'page_row_actions', __NAMESPACE__ . '\mount_row_actions', 10, 2 );
add_filter( 'posts_clauses', __NAMESPACE__ . '\order_by_meta', 10, 2 );
add_action( 'enqueue_block_editor_assets', __NAMESPACE__ . '\mount_editor_panels' );
add_action( 'admin_footer', __NAMESPACE__ . '\enqueue_runtime' );
add_action( 'admin_init', __NAMESPACE__ . '\check_surface_change' );
add_action( 'admin_init', __NAMESPACE__ . '\emit_discovery_link_header' );
add_action( 'admin_head', __NAMESPACE__ . '\emit_discovery_link_tag' );
add_action( 'rest_api_init', __NAMESPACE__ . '\check_surface_change' );
add_action( 'admin_init', __NAMESPACE__ . '\maybe_sync_managed', 20 );
add_action( 'rest_api_init', __NAMESPACE__ . '\maybe_sync_managed', 20 );
add_action( 'admin_notices', __NAMESPACE__ . '\surface_change_notice' );
add_action( 'admin_menu', __NAMESPACE__ . '\register_admin_screen' );
add_action( 'admin_bar_menu', __NAMESPACE__ . '\register_admin_bar_customize', 90 );
add_action( 'graft_spec_transition', __NAMESPACE__ . '\clear_servable_cache', 10, 0 );

// Triggers (ADR 0010): the hourly tick, event jobs, and the automation user.
add_action( 'rest_api_init', __NAMESPACE__ . '\register_trigger_routes' );
add_action( 'init', __NAMESPACE__ . '\schedule_trigger_tick' );
add_action( 'graft_triggers_tick', __NAMESPACE__ . '\run_due_triggers', 10, 0 );
add_action( 'graft_trigger_event', __NAMESPACE__ . '\run_event_trigger', 10, 4 );
add_action( 'transition_post_status', __NAMESPACE__ . '\on_post_transition', 10, 3 );
add_filter( 'authenticate', __NAMESPACE__ . '\refuse_service_login', 100 );
add_filter( 'wp_is_application_passwords_available_for_user', __NAMESPACE__ . '\no_service_app_passwords', 10, 2 );
add_filter( 'user_has_cap', __NAMESPACE__ . '\service_user_has_cap', 10, 4 );
register_deactivation_hook(
	__FILE__,
	static function (): void {
		wp_clear_scheduled_hook( 'graft_triggers_tick' );
	}
);
