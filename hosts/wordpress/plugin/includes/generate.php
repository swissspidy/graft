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

const AI_MODEL_OPTION = 'graft_ai_model';

/**
 * Registers POST /graft/v1/generate and GET/POST /graft/v1/ai-settings.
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
					'enum'     => array( 'checks', 'ui', 'draft', 'extract' ),
					'required' => true,
				),
				'system'  => array(
					'type'      => 'string',
					'required'  => true,
					'maxLength' => 65536,
				),
				'prompt'  => array(
					'type'      => 'string',
					'required'  => true,
					'maxLength' => 131072,
				),
				'schema'  => array(
					'type'     => 'object',
					'required' => true,
				),
			),
		)
	);

	register_rest_route(
		REST_NAMESPACE,
		'/ai-settings',
		array(
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => __NAMESPACE__ . '\rest_get_ai_settings',
				'permission_callback' => static fn(): bool => current_user_can( 'manage_options' ),
			),
			array(
				'methods'             => WP_REST_Server::CREATABLE,
				'callback'            => __NAMESPACE__ . '\rest_save_ai_settings',
				'permission_callback' => static fn(): bool => current_user_can( 'manage_options' ),
				'args'                => array(
					'model' => array(
						'type'     => 'string',
						'required' => true,
					),
				),
			),
		)
	);
}

/**
 * Returns the administrator-configured AI model preference (`provider/model` or `model`),
 * or an empty string for automatic selection.
 *
 * @return string
 */
function configured_ai_model(): string {
	return trim( (string) get_option( AI_MODEL_OPTION, '' ) );
}

/**
 * Saves or clears the configured AI model preference.
 *
 * @param string $model Model key (`provider/model` or `model`), or empty string for automatic.
 * @return string|WP_Error Saved value, or WP_Error if persistence failed.
 */
function save_ai_model( string $model ) {
	$clean = preg_replace( '/[\x00-\x20\x7F]+/', '', trim( $model ) );
	$clean = is_string( $clean ) ? $clean : '';
	if ( configured_ai_model() === $clean ) {
		return $clean;
	}
	if ( '' === $clean ) {
		delete_option( AI_MODEL_OPTION );
	} else {
		update_option( AI_MODEL_OPTION, $clean, false );
	}
	if ( configured_ai_model() !== $clean ) {
		return new WP_Error(
			'graft_ai_settings_save_failed',
			__( 'Could not save the AI model setting.', 'graft' ),
			array( 'status' => 500 )
		);
	}
	return $clean;
}

/**
 * Filters responses from Google's Generative Language models list endpoint to
 * discard models whose `modelStage` is `LEGACY` or `RETIRED` before the
 * WordPress AI client parses and caches them.
 *
 * Workaround for WordPress/ai-provider-for-google#64 without hardcoding model IDs.
 *
 * @param array<string, mixed> $response    HTTP response array.
 * @param array<string, mixed> $parsed_args HTTP request arguments.
 * @param string               $url         Request URL.
 * @return array<string, mixed>
 */
function filter_google_models_response( $response, array $parsed_args, string $url ) {
	if ( ! is_array( $response ) || 200 !== (int) wp_remote_retrieve_response_code( $response ) ) {
		return $response;
	}
	$method = strtoupper( (string) ( $parsed_args['method'] ?? 'GET' ) );
	if ( 'GET' !== $method ) {
		return $response;
	}
	$host = strtolower( (string) wp_parse_url( $url, PHP_URL_HOST ) );
	$path = (string) wp_parse_url( $url, PHP_URL_PATH );
	if ( 'generativelanguage.googleapis.com' !== $host || 1 !== preg_match( '#^/v[^/]+/models$#', $path ) ) {
		return $response;
	}
	$body = wp_remote_retrieve_body( $response );
	if ( '' === $body ) {
		return $response;
	}
	$data = json_decode( $body, true );
	if ( ! is_array( $data ) || ! isset( $data['models'] ) || ! is_array( $data['models'] ) ) {
		return $response;
	}
	$discard_stages = array( 'LEGACY', 'RETIRED' );
	$filtered       = array_values(
		array_filter(
			$data['models'],
			static function ( $model ) use ( $discard_stages ): bool {
				if ( ! is_array( $model ) || empty( $model['modelStage'] ) ) {
					return true;
				}
				return ! in_array( strtoupper( (string) $model['modelStage'] ), $discard_stages, true );
			}
		)
	);
	if ( count( $filtered ) === count( $data['models'] ) ) {
		return $response;
	}
	$data['models'] = $filtered;
	$encoded        = wp_json_encode( $data );
	if ( is_string( $encoded ) ) {
		$response['body'] = $encoded;
	}
	return $response;
}

/**
 * Discovers available structured-output text-generation models per configured
 * WordPress AI provider, retaining working providers when another fails.
 *
 * @return array{
 *     models: array<int, array{key: string, id: string, name: string, provider: string, provider_name: string}>,
 *     errors: array<int, array{provider: string, provider_name: string, message: string}>
 * }
 */
function discover_ai_models(): array {
	$models = array();
	$errors = array();
	if (
		function_exists( 'wp_supports_ai' )
		&& wp_supports_ai()
		&& class_exists( '\WordPress\AiClient\AiClient' )
		&& class_exists( '\WordPress\AiClient\Providers\Models\DTO\ModelRequirements' )
		&& class_exists( '\WordPress\AiClient\Providers\Models\Enums\CapabilityEnum' )
	) {
		$required_options = array();
		if (
			class_exists( '\WordPress\AiClient\Providers\Models\DTO\RequiredOption' )
			&& class_exists( '\WordPress\AiClient\Providers\Models\Enums\OptionEnum' )
		) {
			$required_options[] = new \WordPress\AiClient\Providers\Models\DTO\RequiredOption(
				\WordPress\AiClient\Providers\Models\Enums\OptionEnum::outputMimeType(),
				'application/json'
			);
			$required_options[] = new \WordPress\AiClient\Providers\Models\DTO\RequiredOption(
				\WordPress\AiClient\Providers\Models\Enums\OptionEnum::outputSchema(),
				array( 'type' => 'object' )
			);
		}
		$requirements = new \WordPress\AiClient\Providers\Models\DTO\ModelRequirements(
			array( \WordPress\AiClient\Providers\Models\Enums\CapabilityEnum::textGeneration() ),
			$required_options
		);
		$registry     = \WordPress\AiClient\AiClient::defaultRegistry();
		foreach ( $registry->getRegisteredProviderIds() as $provider_id ) {
			$provider_id   = (string) $provider_id;
			$provider_name = $provider_id;
			try {
				$provider_class = $registry->getProviderClassName( $provider_id );
				if ( method_exists( $provider_class, 'metadata' ) ) {
					$meta          = $provider_class::metadata();
					$provider_name = (string) $meta->getName() ?: $provider_id;
				}
				if ( ! $registry->isProviderConfigured( $provider_id ) ) {
					continue;
				}
				$provider_models = $registry->findProviderModelsMetadataForSupport( $provider_id, $requirements );
				foreach ( $provider_models as $model ) {
					$id   = (string) $model->getId();
					$name = (string) $model->getName();
					if ( '' === $id ) {
						continue;
					}
					$models[] = array(
						'key'           => $provider_id . '/' . $id,
						'id'            => $id,
						'name'          => '' !== $name ? $name : $id,
						'provider'      => $provider_id,
						'provider_name' => $provider_name,
					);
				}
			} catch ( \Throwable $e ) {
				$errors[] = array(
					'provider'      => $provider_id,
					'provider_name' => $provider_name,
					'message'       => $e->getMessage() ?: __( 'Could not list models from this provider.', 'graft' ),
				);
			}
		}
	}

	/**
	 * Filters the list of AI models discovered for Graft's model picker.
	 *
	 * @param array<int, array{key: string, id: string, name: string, provider: string, provider_name: string}> $models Discovered models.
	 */
	$filtered = apply_filters( 'graft_available_ai_models', $models );
	$result   = array();
	if ( is_array( $filtered ) ) {
		foreach ( $filtered as $entry ) {
			if ( ! is_array( $entry ) || empty( $entry['id'] ) ) {
				continue;
			}
			$id            = (string) $entry['id'];
			$name          = isset( $entry['name'] ) && '' !== (string) $entry['name'] ? (string) $entry['name'] : $id;
			$provider      = isset( $entry['provider'] ) ? (string) $entry['provider'] : '';
			$provider_name = isset( $entry['provider_name'] ) && '' !== (string) $entry['provider_name'] ? (string) $entry['provider_name'] : $provider;
			$result[]      = array(
				'key'           => '' !== $provider ? $provider . '/' . $id : $id,
				'id'            => $id,
				'name'          => $name,
				'provider'      => $provider,
				'provider_name' => $provider_name,
			);
		}
	}
	return array(
		'models' => $result,
		'errors' => $errors,
	);
}

/**
 * Discovers available structured-output text-generation models from configured
 * WordPress AI providers in each provider's own ordering.
 *
 * @return array<int, array{key: string, id: string, name: string, provider: string, provider_name: string}>
 */
function available_ai_models(): array {
	return discover_ai_models()['models'];
}

/**
 * Converts a model key (`provider/model` or `model`) to a wp_ai_client_prompt()
 * model preference entry (`[provider, model]` or `model`).
 *
 * @param string $key Model key.
 * @return string|array{0: string, 1: string}
 */
function parse_model_preference_key( string $key ) {
	if ( false !== strpos( $key, '/' ) ) {
		list( $provider, $model ) = explode( '/', $key, 2 );
		if ( '' !== $provider && '' !== $model ) {
			return array( $provider, $model );
		}
	}
	return $key;
}

/**
 * Preferred AI models passed to wp_ai_client_prompt()->using_model_preference().
 *
 * Returns the administrator's selected model (if any) and leaves automatic
 * selection to the WordPress AI client's provider ordering.
 *
 * @param array<string, mixed> $context Request context (e.g. purpose).
 * @return array<int, string|array{0: string, 1: string}>
 */
function model_preference( array $context = array() ): array {
	$preferences = array();
	$selected    = configured_ai_model();
	if ( '' !== $selected ) {
		$preferences[] = parse_model_preference_key( $selected );
	}

	/**
	 * Filters the preferred AI models passed to wp_ai_client_prompt()->using_model_preference().
	 * Return an empty array to rely solely on the AI client's default discovery.
	 *
	 * @param array<int, string|array{0: string, 1: string}> $models  Preferred model identifiers.
	 * @param array<string, mixed>                           $context Request context.
	 */
	$models = apply_filters( 'graft_model_preference', $preferences, $context );
	return is_array( $models ) ? array_values( $models ) : array();
}

/**
 * Returns the current AI model setting, available models, and any per-provider discovery errors.
 *
 * @return WP_REST_Response
 */
function rest_get_ai_settings(): WP_REST_Response {
	$discovered = discover_ai_models();
	return new WP_REST_Response(
		array(
			'model'            => configured_ai_model(),
			'models'           => $discovered['models'],
			'discovery_errors' => $discovered['errors'],
		)
	);
}

/**
 * Saves the preferred AI model setting.
 *
 * @param WP_REST_Request $request Request.
 * @return WP_REST_Response|WP_Error
 */
function rest_save_ai_settings( WP_REST_Request $request ) {
	$saved = save_ai_model( (string) $request['model'] );
	if ( is_wp_error( $saved ) ) {
		return $saved;
	}
	$discovered = discover_ai_models();
	return new WP_REST_Response(
		array(
			'model'            => $saved,
			'models'           => $discovered['models'],
			'discovery_errors' => $discovered['errors'],
		)
	);
}

/**
 * Request timeout in seconds for AI generation calls.
 *
 * WordPress's AI client defaults to 30 seconds, which is too short for
 * structured-output compilation prompts (especially with reasoning models).
 *
 * @param array<string, mixed> $context Request context (e.g. purpose).
 * @return float Timeout in seconds.
 */
function ai_request_timeout( array $context = array() ): float {
	$default = 300.0;
	/**
	 * Filters the HTTP request timeout in seconds for Graft's AI client calls.
	 *
	 * @param float                $timeout Timeout in seconds. Default 300.0.
	 * @param array<string, mixed> $context Request context (e.g. purpose).
	 */
	$timeout = apply_filters( 'graft_ai_request_timeout', $default, $context );
	if ( ! is_numeric( $timeout ) ) {
		return $default;
	}
	$value = (float) $timeout;
	if ( ! is_finite( $value ) || $value <= 0.0 || $value > 86400.0 ) {
		return $default;
	}
	return $value;
}

/**
 * Applies the configured request timeout to a WP_AI_Client_Prompt_Builder and
 * raises PHP's execution time limit if it is lower than the request timeout.
 *
 * @param object               $prompt  Prompt builder returned by wp_ai_client_prompt().
 * @param array<string, mixed> $context Request context (e.g. purpose).
 * @return float Applied timeout in seconds.
 */
function apply_ai_request_timeout( object $prompt, array $context = array() ): float {
	$timeout = ai_request_timeout( $context );
	if ( class_exists( '\WordPress\AiClient\Providers\Http\DTO\RequestOptions' ) ) {
		$prompt->using_request_options(
			\WordPress\AiClient\Providers\Http\DTO\RequestOptions::fromArray(
				array(
					\WordPress\AiClient\Providers\Http\DTO\RequestOptions::KEY_TIMEOUT => $timeout,
				)
			)
		);
	}
	$needed        = (int) ceil( $timeout ) + 10;
	$max_execution = (int) ini_get( 'max_execution_time' );
	if ( $max_execution > 0 && $max_execution < $needed && function_exists( 'set_time_limit' ) ) {
		// phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged, Squiz.PHP.DiscouragedFunctions.Discouraged
		@set_time_limit( $needed );
	}
	return $timeout;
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
	$code    = (string) $error->get_error_code();
	$message = (string) $error->get_error_message();
	if (
		'prompt_invalid_argument' === $code
		&& false !== stripos( $message, 'no models found' )
	) {
		return new WP_Error(
			'graft_ai_not_configured',
			__( 'No AI connector is configured for text generation. Configure one under Settings → Connectors.', 'graft' ),
			array( 'status' => 501 )
		);
	}
	if ( 1 === preg_match( '/\b(?:timed?\s*out|cURL error 28|operation timed out)\b/i', $message ) ) {
		return new WP_Error(
			'graft_ai_timeout',
			__( 'The AI provider timed out before responding. Try again, or pick a different model in Advanced settings.', 'graft' ),
			array( 'status' => 504 )
		);
	}
	if ( 'prompt_network_error' === $code ) {
		return new WP_Error(
			'graft_ai_network_error',
			__( 'Could not reach the AI provider. Check the site\'s network connection and AI connector settings, then try again.', 'graft' ),
			array( 'status' => 503 )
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

	// Reserve before graft_pre_generate so an over-limit user cannot trigger a
	// paid external call inside the filter; refund only if no AI client can run.
	$budget_day      = gmdate( 'Y-m-d' );
	$reserved_option = current_user_can( 'manage_options' ) ? null : generate_budget_option( get_current_user_id(), $budget_day );
	$spent           = spend_generate_call( $budget_day );
	if ( is_wp_error( $spent ) ) {
		return $spent;
	}

	/**
	 * Short-circuits model generation, e.g. to script responses in tests or
	 * route requests elsewhere. Return an array `{ output, model }` or a
	 * WP_Error to skip the AI client.
	 *
	 * @param array|WP_Error|null  $response Null to use the AI client.
	 * @param array<string, mixed> $args     purpose, system, prompt, schema.
	 */
	$pre = apply_filters( 'graft_pre_generate', null, $args );
	if ( null !== $pre ) {
		return is_wp_error( $pre ) ? $pre : new WP_REST_Response( $pre );
	}

	if ( ! function_exists( 'wp_ai_client_prompt' ) || ! wp_supports_ai() ) {
		refund_generate_call( $reserved_option );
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
		refund_generate_call( $reserved_option );
		return new WP_Error(
			'graft_ai_not_configured',
			__( 'No AI connector is configured for text generation. Configure one under Settings → Connectors.', 'graft' ),
			array( 'status' => 501 )
		);
	}
	apply_ai_request_timeout( $prompt, $args );
	$result = $prompt->generate_text_result();
	if ( is_wp_error( $result ) ) {
		return normalize_ai_error( $result );
	}
	$output = json_decode( $result->toText() );
	if ( JSON_ERROR_NONE !== json_last_error() || null === $output ) {
		return new WP_Error( 'graft_invalid_model_output', __( 'The model did not return valid JSON.', 'graft' ), array( 'status' => 502 ) );
	}
	return new WP_REST_Response(
		array(
			'output' => $output,
			'model'  => $result->getModelMetadata()->getId(),
		)
	);
}
