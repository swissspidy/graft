<?php
/**
 * Model proxy for compiling specs in wp-admin. The compiler runs in the
 * browser (packages/core) and sends each model request here; the request is
 * answered through the WordPress AI client, so provider keys stay in the
 * site's settings and never reach the browser.
 *
 * @package Graft
 */

namespace Graft;

use WP_Error;
use WP_REST_Request;
use WP_REST_Response;
use WP_REST_Server;

/**
 * Registers POST /graft/v1/generate.
 */
function register_generate_route(): void {
	register_rest_route(
		REST_NAMESPACE,
		'/generate',
		array(
			'methods'             => WP_REST_Server::CREATABLE,
			'callback'            => __NAMESPACE__ . '\rest_generate',
			// Model calls cost the site money: administrators, and people writing for themselves within a daily limit.
			'permission_callback' => __NAMESPACE__ . '\\can_author_personal',
			'args'                => array(
				'purpose' => array(
					'type'     => 'string',
					'enum'     => array( 'checks', 'ui', 'draft' ),
					'required' => true,
				),
				'system'  => array(
					'type'     => 'string',
					'required' => true,
				),
				'prompt'  => array(
					'type'     => 'string',
					'required' => true,
				),
				'schema'  => array(
					'type'     => 'object',
					'required' => true,
				),
			),
		)
	);
}

/**
 * Preferred AI models passed to wp_ai_client_prompt()->using_model_preference().
 *
 * Prefers gemini-4-neon (with gemini-4-carbon as fallback) while
 * WordPress/ai-provider-for-google#64 is open, because the Google provider
 * otherwise sorts the retired gemini-4-argon first and fails with 404.
 * Non-Google providers fall back to standard model discovery automatically.
 *
 * @param array<string, mixed> $context Request context (e.g. purpose).
 * @return array<int, string|array{0: string, 1: string}>
 */
function model_preference( array $context = array() ): array {
	/**
	 * Filters the preferred AI models passed to wp_ai_client_prompt()->using_model_preference().
	 * Return an empty array to rely solely on the AI client's default discovery.
	 *
	 * @param array<int, string|array{0: string, 1: string}> $models  Preferred model identifiers.
	 * @param array<string, mixed>                           $context Request context.
	 */
	$models = apply_filters( 'graft_model_preference', array( 'gemini-4-neon', 'gemini-4-carbon' ), $context );
	return is_array( $models ) ? array_values( $models ) : array();
}

/**
 * Whether this site can answer AI generation requests (either via the
 * graft_pre_generate filter or a configured WordPress AI text-generation connector).
 *
 * @return bool
 */
function ai_available(): bool {
	if ( has_filter( 'graft_pre_generate' ) ) {
		return true;
	}
	if ( ! function_exists( 'wp_ai_client_prompt' ) || ! wp_supports_ai() ) {
		return false;
	}
	return (bool) wp_ai_client_prompt( 'ok' )->is_supported_for_text_generation();
}

/**
 * Normalizes a WP_Error from wp_ai_client_prompt() into a REST-friendly error.
 *
 * @param WP_Error $error Error returned by the AI client.
 * @return WP_Error
 */
function normalize_ai_error( WP_Error $error ): WP_Error {
	if (
		'prompt_invalid_argument' === $error->get_error_code()
		&& false !== stripos( $error->get_error_message(), 'no models found' )
	) {
		return new WP_Error(
			'graft_ai_not_configured',
			__( 'No AI connector is configured for text generation. Configure one under Settings → Connectors.', 'graft' ),
			array( 'status' => 501 )
		);
	}
	$data = $error->get_error_data();
	if ( ! is_array( $data ) || empty( $data['status'] ) ) {
		$error->add_data( array( 'status' => 502 ) );
	}
	return $error;
}

/**
 * Answers one structured-output request from the compiler.
 *
 * @param WP_REST_Request $request Request.
 * @return WP_REST_Response|WP_Error `{ output, model }`.
 */
function rest_generate( WP_REST_Request $request ) {
	$allowed = policy_allows_authoring();
	if ( is_wp_error( $allowed ) ) {
		return $allowed;
	}
	$args = array(
		'purpose' => (string) $request['purpose'],
		'system'  => (string) $request['system'],
		'prompt'  => (string) $request['prompt'],
		'schema'  => $request['schema'],
	);

	/**
	 * Short-circuits model generation, e.g. to script responses in tests or
	 * route requests elsewhere. Return an array `{ output, model }` or a
	 * WP_Error to skip the AI client.
	 *
	 * @param array|WP_Error|null  $response Null to use the AI client.
	 * @param array<string, mixed> $args     purpose, system, prompt, schema.
	 */
	$spent = spend_generate_call();
	if ( is_wp_error( $spent ) ) {
		return $spent;
	}
	$pre = apply_filters( 'graft_pre_generate', null, $args );
	if ( null !== $pre ) {
		return is_wp_error( $pre ) ? $pre : new WP_REST_Response( $pre );
	}

	if ( ! function_exists( 'wp_ai_client_prompt' ) || ! wp_supports_ai() ) {
		return new WP_Error( 'graft_ai_unavailable', __( 'AI is not available on this site.', 'graft' ), array( 'status' => 501 ) );
	}
	$prompt = wp_ai_client_prompt( $args['prompt'] )
		->using_system_instruction( $args['system'] )
		->as_json_response( $args['schema'] );
	$preferred = model_preference( $args );
	if ( array() !== $preferred ) {
		$prompt->using_model_preference( ...$preferred );
	}
	if ( ! $prompt->is_supported_for_text_generation() ) {
		return new WP_Error(
			'graft_ai_not_configured',
			__( 'No AI connector is configured for text generation. Configure one under Settings → Connectors.', 'graft' ),
			array( 'status' => 501 )
		);
	}
	$result = $prompt->generate_text_result();
	if ( is_wp_error( $result ) ) {
		return normalize_ai_error( $result );
	}
	$output = json_decode( $result->toText(), true );
	if ( null === $output ) {
		return new WP_Error( 'graft_invalid_model_output', __( 'The model did not return valid JSON.', 'graft' ), array( 'status' => 502 ) );
	}
	return new WP_REST_Response(
		array(
			'output' => $output,
			'model'  => $result->getModelMetadata()->getId(),
		)
	);
}
