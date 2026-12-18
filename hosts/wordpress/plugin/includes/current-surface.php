<?php
/**
 * Which of the shipped surface snapshots this install matches.
 *
 * @package Graft
 */

namespace Graft;

/** How many surfaces recorded on the site are kept (newest first). */
const MAX_SITE_SURFACES = 3;

/**
 * Surface snapshots shipped with the plugin, keyed by file name.
 *
 * @return array<string, array<string, mixed>>
 */
function shipped_snapshots(): array {
	static $snapshots = null;
	if ( null === $snapshots ) {
		$snapshots = array();
		foreach ( glob( dirname( __DIR__ ) . '/surfaces/*.json' ) ?: array() as $file ) {
			$surface = json_decode( (string) file_get_contents( $file ), true ); // phpcs:ignore WordPress.WP.AlternativeFunctions.file_get_contents_file_get_contents
			if ( is_array( $surface ) && isset( $surface['hash'], $surface['fingerprint'] ) ) {
				$snapshots[ basename( $file, '.json' ) ] = $surface;
			}
		}
	}
	return $snapshots;
}

/**
 * Shipped surface snapshots decoded as objects (preserving empty JSON objects
 * `{}`), keyed by surface hash.
 *
 * @return array<string, object>
 */
function shipped_snapshot_objects(): array {
	static $objects = null;
	if ( null === $objects ) {
		$objects = array();
		foreach ( glob( dirname( __DIR__ ) . '/surfaces/*.json' ) ?: array() as $file ) {
			$surface = json_decode( (string) file_get_contents( $file ) ); // phpcs:ignore WordPress.WP.AlternativeFunctions.file_get_contents_file_get_contents
			if ( is_object( $surface ) && isset( $surface->hash, $surface->fingerprint ) && is_string( $surface->hash ) ) {
				$objects[ $surface->hash ] = $surface;
			}
		}
	}
	return $objects;
}

/**
 * Surfaces recorded on this site, newest first: its own content model (or
 * a WordPress version) that no shipped snapshot describes. See
 * store_site_surface().
 *
 * @return array<int, array<string, mixed>>
 */
function site_surfaces(): array {
	$surfaces = get_option( 'graft_site_surfaces', array() );
	return is_array( $surfaces ) ? array_values( array_filter( $surfaces, 'is_array' ) ) : array();
}

/**
 * Surface snapshots the plugin knows, keyed by name: the shipped ones, then
 * those recorded on the site (named site-<hash prefix>).
 *
 * @return array<string, array<string, mixed>>
 */
function surface_snapshots(): array {
	$snapshots = shipped_snapshots();
	foreach ( site_surfaces() as $surface ) {
		$snapshots[ 'site-' . substr( (string) $surface['hash'], 7, 12 ) ] = $surface;
	}
	/**
	 * Filters the surface snapshots the plugin knows, keyed by name.
	 *
	 * @param array<string, array<string, mixed>> $snapshots Snapshots.
	 */
	return apply_filters( 'graft_surface_snapshots', $snapshots );
}

/**
 * Records the site's own surface. The surface is assembled in an
 * administrator's browser from this host's dump (the same code that
 * generates the shipped snapshots), because only the TypeScript core
 * normalizes and hashes surfaces. It is accepted when it describes this
 * host (its fingerprint is the host's), so a site surface can only differ
 * from a shipped one in what the host itself exposes.
 *
 * @param mixed       $surface     Surface (decoded array).
 * @param object|null $raw_surface Optional object-preserving surface (json_decode() without $assoc).
 * @return array<string, mixed>|\WP_Error The stored surface.
 */
function store_site_surface( $surface, ?object $raw_surface = null ) {
	$invalid = static function ( string $message ): \WP_Error {
		return new \WP_Error( 'graft_invalid_surface', $message, array( 'status' => 400 ) );
	};
	if ( ! is_array( $surface ) || 1 !== ( $surface['graft'] ?? null ) || 'wordpress' !== ( $surface['host'] ?? null ) ) {
		return $invalid( __( 'Not a WordPress surface.', 'graft' ) );
	}
	if ( ! is_string( $surface['hash'] ?? null ) || ! preg_match( '/^sha256:[0-9a-f]{64}$/', $surface['hash'] ) ) {
		return $invalid( __( 'The surface has no hash.', 'graft' ) );
	}
	if ( ( $surface['fingerprint'] ?? null ) !== host_fingerprint() ) {
		return $invalid( __( 'The surface does not describe this site as it is now.', 'graft' ) );
	}
	if ( surface_snapshot( $surface['hash'] ) ) {
		// Backfill or repair a missing raw shape entry for a retained site surface
		// (for example, a pre-upgrade snapshot or an interrupted earlier write).
		if ( null !== $raw_surface && ! isset( shipped_snapshot_objects()[ $surface['hash'] ] ) ) {
			$kept = array_flip( array_column( site_surfaces(), 'hash' ) );
			if ( isset( $kept[ $surface['hash'] ] ) ) {
				$raw_map  = get_option( 'graft_site_surfaces_raw', array() );
				$raw_map  = is_array( $raw_map ) ? array_intersect_key( $raw_map, $kept ) : array();
				$existing = isset( $raw_map[ $surface['hash'] ] ) && is_string( $raw_map[ $surface['hash'] ] )
					? json_decode( $raw_map[ $surface['hash'] ] )
					: null;
				if ( ! is_object( $existing ) ) {
					$encoded = wp_json_encode( $raw_surface, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE );
					if ( is_string( $encoded ) ) {
						$raw_map[ $surface['hash'] ] = $encoded;
						update_option( 'graft_site_surfaces_raw', $raw_map, false );
					}
				}
			}
		}
		return $surface;
	}
	$surfaces = array_slice( array_merge( array( $surface ), site_surfaces() ), 0, MAX_SITE_SURFACES );
	$kept     = array_flip( array_column( $surfaces, 'hash' ) );
	$raw_map  = get_option( 'graft_site_surfaces_raw', array() );
	$raw_map  = is_array( $raw_map ) ? array_intersect_key( $raw_map, $kept ) : array();
	if ( null !== $raw_surface ) {
		$encoded = wp_json_encode( $raw_surface, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE );
		if ( is_string( $encoded ) ) {
			$raw_map[ $surface['hash'] ] = $encoded;
		}
	}
	// Write the raw map before the authoritative list so an interrupted request
	// cannot expose the new surface without its object-shape template; readers
	// always check surface_snapshot() first, so an orphan entry is ignored.
	update_option( 'graft_site_surfaces_raw', $raw_map, false );
	update_option( 'graft_site_surfaces', $surfaces, false );
	current_surface( true );
	if ( function_exists( __NAMESPACE__ . '\clear_servable_cache' ) ) {
		clear_servable_cache();
	}
	return $surface;
}

/**
 * The snapshot with a given surface hash.
 *
 * @param string $hash Surface hash.
 * @return array<string, mixed>|null
 */
function surface_snapshot( string $hash ): ?array {
	foreach ( surface_snapshots() as $surface ) {
		if ( $surface['hash'] === $hash ) {
			return $surface;
		}
	}
	return null;
}

/**
 * Converts a decoded associative snapshot value back into JSON-ready objects
 * and lists, using an object-decoded raw template to keep empty JSON objects
 * (`{}`) distinct from empty arrays (`[]`) while preserving filtered values.
 *
 * @param mixed $value    Value from the filtered associative snapshot.
 * @param mixed $template Corresponding value from the object-decoded snapshot, or null.
 * @return mixed
 */
function restore_json_objects( $value, $template ) {
	if ( is_object( $value ) ) {
		if ( ! ( $value instanceof \stdClass ) ) {
			return $value;
		}
		$object = new \stdClass();
		foreach ( get_object_vars( $value ) as $key => $item ) {
			$prop              = (string) $key;
			$child             = is_object( $template ) && property_exists( $template, $prop ) ? $template->{ $prop } : null;
			$object->{ $prop } = restore_json_objects( $item, $child );
		}
		return $object;
	}
	if ( ! is_array( $value ) ) {
		return $value;
	}
	if ( array() === $value ) {
		return is_object( $template ) ? new \stdClass() : array();
	}
	$is_list = array_keys( $value ) === range( 0, count( $value ) - 1 );
	if ( $is_list && ( ! is_object( $template ) || ! property_exists( $template, '0' ) ) ) {
		$list = array();
		foreach ( $value as $index => $item ) {
			$child  = is_array( $template ) && array_key_exists( $index, $template ) ? $template[ $index ] : null;
			$list[] = restore_json_objects( $item, $child );
		}
		return $list;
	}
	$object = new \stdClass();
	foreach ( $value as $key => $item ) {
		$prop              = (string) $key;
		$child             = is_object( $template ) && property_exists( $template, $prop ) ? $template->{ $prop } : null;
		$object->{ $prop } = restore_json_objects( $item, $child );
	}
	return $object;
}

/**
 * The snapshot with a given surface hash, decoded as an object so empty JSON
 * objects (`{}`) stay objects when serialized back to JSON while preserving
 * changes applied by the `graft_surface_snapshots` filter.
 *
 * @param string $hash Surface hash.
 * @return object|null
 */
function surface_snapshot_object( string $hash ): ?object {
	$snapshot = surface_snapshot( $hash );
	if ( null === $snapshot ) {
		return null;
	}
	$template = null;
	$shipped  = shipped_snapshot_objects();
	if ( isset( $shipped[ $hash ] ) ) {
		$template = $shipped[ $hash ];
	} else {
		$raw_map = get_option( 'graft_site_surfaces_raw', array() );
		if ( is_array( $raw_map ) && isset( $raw_map[ $hash ] ) && is_string( $raw_map[ $hash ] ) ) {
			$decoded = json_decode( $raw_map[ $hash ] );
			if ( is_object( $decoded ) ) {
				$template = $decoded;
			}
		}
	}
	$restored = restore_json_objects( $snapshot, $template );
	return is_object( $restored ) ? $restored : null;
}

/**
 * The snapshot matching this install's host fingerprint, or null when the
 * install exposes a surface no shipped snapshot describes (a WordPress
 * version or a filter the plugin has not been prepared for). Builds are only
 * served for a known surface.
 *
 * @param bool $refresh Recompute instead of using this request's answer.
 * @return array<string, mixed>|null
 */
function current_surface( bool $refresh = false ): ?array {
	static $current = false;
	if ( false === $current || $refresh ) {
		$current     = null;
		$fingerprint = host_fingerprint();
		foreach ( surface_snapshots() as $surface ) {
			if ( $surface['fingerprint'] === $fingerprint ) {
				$current = $surface;
				break;
			}
		}
	}
	return $current;
}

/**
 * The current surface snapshot as an object (preserving empty JSON objects `{}`),
 * for JSON serialization to the browser or REST responses.
 *
 * @param bool $refresh Recompute instead of using this request's answer.
 * @return object|null
 */
function current_surface_object( bool $refresh = false ): ?object {
	$current = current_surface( $refresh );
	if ( null === $current || empty( $current['hash'] ) ) {
		return null;
	}
	return surface_snapshot_object( (string) $current['hash'] );
}
