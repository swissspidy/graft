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
 * @return string Saved value.
 */
function save_ai_model( string $model ): string {
	$clean = preg_replace( '/[\x00-\x20\x7F]+/', '', trim( $model ) );
	$clean = is_string( $clean ) ? $clean : '';
	if ( '' === $clean ) {
		delete_option( AI_MODEL_OPTION );
		return '';
	}
	update_option( AI_MODEL_OPTION, $clean, false );
	return $clean;
}

/**
 * Whether a discovered model ID or display name belongs to a retired, legacy,
 * deprecated, or non-general-text model family that should be excluded from
 * automatic selection and the model picker.
 *
 * @param string $model_id   Model identifier (e.g. `gemini-4-argon`).
 * @param string $model_name Optional human-readable model name.
 * @return bool
 */
function is_legacy_or_deprecated_model( string $model_id, string $model_name = '' ): bool {
	$id      = strtolower( trim( $model_id ) );
	$name    = strtolower( trim( $model_name ) );
	$legacy  = false;
	$markers = '/\b(?:deprecated|legacy|retired)\b/i';
	if ( 1 === preg_match( $markers, $id ) || ( '' !== $name && 1 === preg_match( $markers, $name ) ) ) {
		$legacy = true;
	}

	if ( ! $legacy ) {
		$patterns = array(
			// Google Gemini retired, legacy, experimental, and specialized models.
			'/^gemini-4-argon(?:-|$)/',
			'/^gemini-(?:1(?:\.\d+)?|2\.0)(?:-|$)/',
			'/^gemini-(?:pro|ultra)(?:-|$)/',
			'/(?:^|-)exp(?:-|$)/',
			'/(?:^|-)(?:tts|audio|robotics|computer-use|image|veo|imagen|lyria)(?:-|$)/',
			'/^(?:gemma-|learnlm-|aqa$|text-bison|chat-bison)/',
			// OpenAI legacy, deprecated, and specialized models.
			'/^(?:gpt-3\.5|text-davinci|davinci|babbage|curie|ada|o1-preview|o1-mini|chatgpt-4o-latest)(?:-|$)/',
			'/^gpt-4-(?:0314|0613|32k|vision|turbo-preview)(?:-|$)/',
			'/(?:^|-)(?:realtime|transcribe|search-preview|search-api)(?:-|$)/',
			// Anthropic legacy and deprecated models.
			'/^claude-(?:2|instant|3-(?:opus|sonnet|haiku)|3-5-sonnet-2024)(?:-|$)/',
		);
		foreach ( $patterns as $pattern ) {
			if ( 1 === preg_match( $pattern, $id ) ) {
				$legacy = true;
				break;
			}
		}
	}

	/**
	 * Filters whether a model is treated as legacy or deprecated by Graft.
	 *
	 * @param bool   $legacy     Whether the model should be excluded.
	 * @param string $model_id   Model identifier.
	 * @param string $model_name Human-readable model name.
	 */
	return (bool) apply_filters( 'graft_is_legacy_model', $legacy, $model_id, $model_name );
}

/**
 * Discovers available text-generation models from configured WordPress AI
 * providers, discarding legacy and deprecated models while preserving each
 * provider's own ordering.
 *
 * @return array<int, array{key: string, id: string, name: string, provider: string, provider_name: string}>
 */
function available_ai_models(): array {
	$models = array();
	if (
		function_exists( 'wp_supports_ai' )
		&& wp_supports_ai()
		&& class_exists( '\WordPress\AiClient\AiClient' )
		&& class_exists( '\WordPress\AiClient\Providers\Models\DTO\ModelRequirements' )
		&& class_exists( '\WordPress\AiClient\Providers\Models\Enums\CapabilityEnum' )
	) {
		try {
			$requirements = new \WordPress\AiClient\Providers\Models\DTO\ModelRequirements(
				array( \WordPress\AiClient\Providers\Models\Enums\CapabilityEnum::textGeneration() ),
				array()
			);
			$by_provider  = \WordPress\AiClient\AiClient::defaultRegistry()->findModelsMetadataForSupport( $requirements );
			foreach ( $by_provider as $provider_models ) {
				$provider      = $provider_models->getProvider();
				$provider_id   = (string) $provider->getId();
				$provider_name = (string) $provider->getName();
				foreach ( $provider_models->getModels() as $model ) {
					$id   = (string) $model->getId();
					$name = (string) $model->getName();
					if ( '' === $id || is_legacy_or_deprecated_model( $id, $name ) ) {
						continue;
					}
					$models[] = array(
						'key'           => $provider_id . '/' . $id,
						'id'            => $id,
						'name'          => '' !== $name ? $name : $id,
						'provider'      => $provider_id,
						'provider_name' => '' !== $provider_name ? $provider_name : $provider_id,
					);
				}
			}
		} catch ( \Throwable $e ) {
			// No configured providers or provider listing failed; return empty list.
			$models = array();
		}
	}

	/**
	 * Filters the list of active (non-legacy) AI models discovered for Graft.
	 *
	 * @param array<int, array{key: string, id: string, name: string, provider: string, provider_name: string}> $models Discovered models.
	 */
	$filtered = apply_filters( 'graft_available_ai_models', $models );
	if ( ! is_array( $filtered ) ) {
		return array();
	}
	$result = array();
	foreach ( $filtered as $entry ) {
		if ( ! is_array( $entry ) || empty( $entry['id'] ) ) {
			continue;
		}
		$id            = (string) $entry['id'];
		$name          = isset( $entry['name'] ) && '' !== (string) $entry['name'] ? (string) $entry['name'] : $id;
		$provider      = isset( $entry['provider'] ) ? (string) $entry['provider'] : '';
		$provider_name = isset( $entry['provider_name'] ) && '' !== (string) $entry['provider_name'] ? (string) $entry['provider_name'] : $provider;
		if ( is_legacy_or_deprecated_model( $id, $name ) ) {
			continue;
		}
		$result[] = array(
			'key'           => '' !== $provider ? $provider . '/' . $id : $id,
			'id'            => $id,
			'name'          => $name,
			'provider'      => $provider,
			'provider_name' => $provider_name,
		);
	}
	return $result;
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
 * Puts the administrator's selected model (if any) first, followed by all
 * discovered non-legacy text-generation models in provider-sorted order so
 * retired models are skipped automatically without hardcoding a specific model.
 *
 * @param array<string, mixed> $context Request context (e.g. purpose).
 * @return array<int, string|array{0: string, 1: string}>
 */
function model_preference( array $context = array() ): array {
	$preferences = array();
	$seen        = array();
	$selected    = configured_ai_model();
	if ( '' !== $selected ) {
		$preferences[]     = parse_model_preference_key( $selected );
		$seen[ $selected ] = true;
	}
	foreach ( available_ai_models() as $entry ) {
		$key = $entry['key'];
		if ( isset( $seen[ $key ] ) || isset( $seen[ $entry['id'] ] ) ) {
			continue;
		}
		$seen[ $key ]  = true;
		$preferences[] = '' !== $entry['provider'] ? array( $entry['provider'], $entry['id'] ) : $entry['id'];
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
 * Returns the current AI model setting and available non-legacy models.
 *
 * @return WP_REST_Response
 */
function rest_get_ai_settings(): WP_REST_Response {
	return new WP_REST_Response(
		array(
			'model'  => configured_ai_model(),
			'models' => available_ai_models(),
		)
	);
}

/**
 * Saves the preferred AI model setting.
 *
 * @param WP_REST_Request $request Request.
 * @return WP_REST_Response
 */
function rest_save_ai_settings( WP_REST_Request $request ): WP_REST_Response {
	$saved = save_ai_model( (string) $request['model'] );
	return new WP_REST_Response(
		array(
			'model'  => $saved,
			'models' => available_ai_models(),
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
	return is_numeric( $timeout ) && (float) $timeout > 0.0 ? (float) $timeout : $default;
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
 * @param WP_Error   $error   Error returned by the AI client.
 * @param float|null $timeout Request timeout in seconds, if known.
 * @return WP_Error
 */
function normalize_ai_error( WP_Error $error, ?float $timeout = null ): WP_Error {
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
		$seconds = null !== $timeout ? (int) round( $timeout ) : null;
		$text    = null !== $seconds
			? sprintf(
				/* translators: %d: timeout in seconds */
				__( 'The AI provider timed out after %d seconds. Try again, or increase the timeout with the graft_ai_request_timeout filter.', 'graft' ),
				$seconds
			)
			: __( 'The AI provider timed out before responding. Try again, or increase the timeout with the graft_ai_request_timeout filter.', 'graft' );
		return new WP_Error( 'graft_ai_timeout', $text, array( 'status' => 504 ) );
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
	$timeout = apply_ai_request_timeout( $prompt, $args );
	$result  = $prompt->generate_text_result();
	if ( is_wp_error( $result ) ) {
		return normalize_ai_error( $result, $timeout );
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
