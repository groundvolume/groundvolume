<?php
/**
 * Plugin Name:       Groundvolume Connect
 * Description:       Lets your Groundvolume account read this site's published content and the SEO fields saved by Yoast, Rank Math, All in One SEO or MSH SEO, and optionally shows volume and your own ranking beside a post's focus keyword. It never changes your posts or pages.
 * Version:           0.3.0
 * Requires at least: 5.6
 * Requires PHP:      7.4
 * Author:            Groundvolume contributors
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       groundvolume-connect
 *
 * SPDX-FileCopyrightText: 2026 Groundvolume contributors
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * How it works: Groundvolume asks you to approve access through WordPress's own "Application Passwords" screen (no password
 * is copied by hand). It then reads /groundvolume/v1/export with that credential. The credential belongs to the user who
 * approved it, so it can never read more than that user may, and it is listed under Users > Profile > Application
 * Passwords, where it can be revoked at any time.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'GROUNDVOLUME_CONNECT_VERSION', '0.3.0' );
define( 'GROUNDVOLUME_CONNECT_OPTION', 'groundvolume_connect_editor' );

/**
 * Meta keys read from each SEO plugin. Only these are ever read, and nothing is written.
 * Order matters: the first plugin that has any value for a post is the one reported.
 */
function groundvolume_connect_seo_sources() {
	return array(
		'msh_seo'   => array(
			'focus_keyword' => '_msh_seo_focus_keyword',
			'title'         => '_msh_seo_title',
			'description'   => '_msh_seo_description',
			'score'         => '_msh_seo_score',
		),
		'rank_math' => array(
			'focus_keyword' => 'rank_math_focus_keyword',
			'title'         => 'rank_math_title',
			'description'   => 'rank_math_description',
			'score'         => 'rank_math_seo_score',
		),
		'yoast'     => array(
			'focus_keyword' => '_yoast_wpseo_focuskw',
			'title'         => '_yoast_wpseo_title',
			'description'   => '_yoast_wpseo_metadesc',
			'score'         => '_yoast_wpseo_linkdex',
		),
		'aioseo'    => array(
			'focus_keyword' => '',
			'title'         => '_aioseo_title',
			'description'   => '_aioseo_description',
			'score'         => '',
		),
	);
}

/** Which of the supported SEO plugins are active on this site. */
function groundvolume_connect_detected_plugins() {
	$found = array();
	if ( defined( 'MSH_SEO_VERSION' ) ) {
		$found[] = 'msh_seo';
	}
	if ( defined( 'RANK_MATH_VERSION' ) || class_exists( 'RankMath' ) ) {
		$found[] = 'rank_math';
	}
	if ( defined( 'WPSEO_VERSION' ) ) {
		$found[] = 'yoast';
	}
	if ( defined( 'AIOSEO_VERSION' ) ) {
		$found[] = 'aioseo';
	}
	return $found;
}

/** A word count that also works for Chinese, Japanese and Korean text, where words are not separated by spaces. */
function groundvolume_connect_word_count( $text ) {
	$text = trim( wp_strip_all_tags( strip_shortcodes( (string) $text ) ) );
	if ( '' === $text ) {
		return 0;
	}
	$cjk   = preg_match_all( '/[\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}]/u', $text );
	$cjk   = false === $cjk ? 0 : $cjk;
	$other = preg_replace( '/[\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}]/u', ' ', $text );
	$words = null === $other ? array() : preg_split( '/\s+/u', trim( $other ), -1, PREG_SPLIT_NO_EMPTY );
	return $cjk + ( is_array( $words ) ? count( $words ) : 0 );
}

/** Reads one post's SEO fields from the first supported plugin that has any. Always returns the same shape. */
function groundvolume_connect_seo_for_post( $post_id ) {
	$empty = array(
		'plugin'        => null,
		'focus_keyword' => null,
		'title'         => null,
		'description'   => null,
		'score'         => null,
	);
	foreach ( groundvolume_connect_seo_sources() as $plugin => $keys ) {
		$read = function ( $field ) use ( $keys, $post_id ) {
			if ( empty( $keys[ $field ] ) ) {
				return null;
			}
			$value = get_post_meta( $post_id, $keys[ $field ], true );
			return is_scalar( $value ) && '' !== trim( (string) $value ) ? trim( (string) $value ) : null;
		};
		$focus = $read( 'focus_keyword' );
		$title = $read( 'title' );
		$desc  = $read( 'description' );
		if ( null === $focus && null === $title && null === $desc ) {
			continue;
		}
		// Rank Math keeps several focus keywords as a comma separated list; the first is the primary one.
		if ( 'rank_math' === $plugin && null !== $focus ) {
			$parts = explode( ',', $focus );
			$focus = trim( $parts[0] );
		}
		$score = $read( 'score' );
		return array(
			'plugin'        => $plugin,
			'focus_keyword' => '' === $focus ? null : $focus,
			'title'         => $title,
			'description'   => $desc,
			'score'         => ( null !== $score && is_numeric( $score ) ) ? (int) $score : null,
		);
	}
	return $empty;
}

/** Only people who can already edit other people's posts may use the export, and the credential is theirs. */
function groundvolume_connect_can_read() {
	return current_user_can( 'edit_others_posts' );
}

function groundvolume_connect_register_routes() {
	register_rest_route(
		'groundvolume/v1',
		'/export',
		array(
			'methods'             => 'GET',
			'callback'            => 'groundvolume_connect_export',
			'permission_callback' => 'groundvolume_connect_can_read',
			'args'                => array(
				'page'     => array(
					'default'           => 1,
					'sanitize_callback' => 'absint',
				),
				'per_page' => array(
					'default'           => 100,
					'sanitize_callback' => 'absint',
				),
			),
		)
	);
	register_rest_route(
		'groundvolume/v1',
		'/info',
		array(
			'methods'             => 'GET',
			'callback'            => 'groundvolume_connect_info',
			'permission_callback' => 'groundvolume_connect_can_read',
		)
	);
}
add_action( 'rest_api_init', 'groundvolume_connect_register_routes' );

function groundvolume_connect_info() {
	return rest_ensure_response(
		array(
			'plugin_version' => GROUNDVOLUME_CONNECT_VERSION,
			'site'           => array(
				'name'     => get_bloginfo( 'name' ),
				'url'      => home_url(),
				'language' => get_bloginfo( 'language' ),
			),
			'seo_plugins'    => groundvolume_connect_detected_plugins(),
		)
	);
}

function groundvolume_connect_export( WP_REST_Request $request ) {
	$per_page = min( 100, max( 1, (int) $request->get_param( 'per_page' ) ) );
	$page     = max( 1, (int) $request->get_param( 'page' ) );

	$post_types = array_values( array_diff( get_post_types( array( 'public' => true ) ), array( 'attachment' ) ) );
	$query      = new WP_Query(
		array(
			'post_type'              => $post_types,
			'post_status'            => 'publish',
			'posts_per_page'         => $per_page,
			'paged'                  => $page,
			'orderby'                => 'ID',
			'order'                  => 'ASC',
			'no_found_rows'          => false,
			'has_password'           => false,
			'ignore_sticky_posts'    => true,
			'update_post_term_cache' => false,
		)
	);

	$items = array();
	foreach ( $query->posts as $post ) {
		// Password-protected posts are not public content; do not export them.
		if ( ! empty( $post->post_password ) ) {
			continue;
		}
		$items[] = array(
			'id'           => (int) $post->ID,
			'url'          => get_permalink( $post ),
			'title'        => html_entity_decode( get_the_title( $post ), ENT_QUOTES, 'UTF-8' ),
			'type'         => $post->post_type,
			'status'       => $post->post_status,
			'modified_gmt' => mysql2date( 'c', $post->post_modified_gmt, false ),
			'word_count'   => groundvolume_connect_word_count( $post->post_content ),
			'seo'          => groundvolume_connect_seo_for_post( $post->ID ),
		);
	}

	return rest_ensure_response(
		array(
			'plugin_version' => GROUNDVOLUME_CONNECT_VERSION,
			'page'           => $page,
			'total'          => (int) $query->found_posts,
			'total_pages'    => (int) $query->max_num_pages,
			'items'          => $items,
		)
	);
}

/** A small page under Tools that says what the plugin does, so site owners can see it before they approve access. */
function groundvolume_connect_menu() {
	add_management_page( 'Groundvolume Connect', 'Groundvolume Connect', 'manage_options', 'groundvolume-connect', 'groundvolume_connect_screen' );
}
add_action( 'admin_menu', 'groundvolume_connect_menu' );

function groundvolume_connect_editor_settings() {
	$saved = get_option( GROUNDVOLUME_CONNECT_OPTION, array() );
	$saved = is_array( $saved ) ? $saved : array();
	return array(
		'endpoint' => ! empty( $saved['endpoint'] ) ? (string) $saved['endpoint'] : '',
		'token'    => ! empty( $saved['token'] ) ? (string) $saved['token'] : '',
	);
}

/** Saves or removes the editor panel token. Only administrators, and only with a valid nonce. */
function groundvolume_connect_save_editor() {
	if ( ! current_user_can( 'manage_options' ) ) {
		wp_die( esc_html__( 'You are not allowed to do this.', 'groundvolume-connect' ), 403 );
	}
	check_admin_referer( 'groundvolume_connect_editor' );
	$back = admin_url( 'tools.php?page=groundvolume-connect' );
	if ( isset( $_POST['gv_remove'] ) ) {
		delete_option( GROUNDVOLUME_CONNECT_OPTION );
		wp_safe_redirect( add_query_arg( 'gv', 'removed', $back ) );
		exit;
	}
	$token    = isset( $_POST['gv_token'] ) ? trim( sanitize_text_field( wp_unslash( $_POST['gv_token'] ) ) ) : '';
	$endpoint = isset( $_POST['gv_endpoint'] ) ? untrailingslashit( esc_url_raw( trim( wp_unslash( $_POST['gv_endpoint'] ) ) ) ) : '';
	if ( 0 !== strpos( $token, 'gve_' ) || 0 !== strpos( $endpoint, 'https://' ) ) {
		wp_safe_redirect( add_query_arg( 'gv', 'invalid', $back ) );
		exit;
	}
	update_option(
		GROUNDVOLUME_CONNECT_OPTION,
		array(
			'endpoint' => $endpoint,
			'token'    => $token,
		),
		false
	);
	wp_safe_redirect( add_query_arg( 'gv', 'saved', $back ) );
	exit;
}
add_action( 'admin_post_groundvolume_connect_save', 'groundvolume_connect_save_editor' );

/**
 * Asks Groundvolume about one keyword. Only the keyword is sent. The answer is cached for six hours so editing a post does
 * not call out on every page load. Returns array( data, error ): exactly one of them is null.
 */
function groundvolume_connect_fetch_insights( $keyword ) {
	$settings = groundvolume_connect_editor_settings();
	if ( '' === $settings['token'] ) {
		return array( null, 'not_configured' );
	}
	$cache_key = 'gvc_' . md5( $settings['endpoint'] . '|' . strtolower( $keyword ) );
	$cached    = get_transient( $cache_key );
	if ( is_array( $cached ) ) {
		return array( $cached, null );
	}
	$response = wp_remote_get(
		$settings['endpoint'] . '/editor/insights?keyword=' . rawurlencode( $keyword ),
		array(
			'timeout'     => 6,
			'redirection' => 0,
			'headers'     => array( 'Authorization' => 'Bearer ' . $settings['token'] ),
		)
	);
	if ( is_wp_error( $response ) ) {
		return array( null, 'unreachable' );
	}
	$code = (int) wp_remote_retrieve_response_code( $response );
	if ( 401 === $code ) {
		return array( null, 'token_rejected' );
	}
	$data = json_decode( wp_remote_retrieve_body( $response ), true );
	if ( 200 !== $code || ! is_array( $data ) ) {
		return array( null, 'unexpected' );
	}
	set_transient( $cache_key, $data, 6 * HOUR_IN_SECONDS );
	return array( $data, null );
}

function groundvolume_connect_register_metabox() {
	$settings = groundvolume_connect_editor_settings();
	// Search data for the whole site is for people who can already edit others' posts, not for every author.
	if ( '' === $settings['token'] || ! groundvolume_connect_can_read() ) {
		return;
	}
	$types = array_values( array_diff( get_post_types( array( 'public' => true ) ), array( 'attachment' ) ) );
	foreach ( $types as $type ) {
		add_meta_box( 'groundvolume-connect-insights', 'Groundvolume', 'groundvolume_connect_render_metabox', $type, 'side', 'default' );
	}
}
add_action( 'add_meta_boxes', 'groundvolume_connect_register_metabox' );

function groundvolume_connect_render_metabox( $post ) {
	if ( ! groundvolume_connect_can_read() ) {
		return;
	}
	$seo     = groundvolume_connect_seo_for_post( $post->ID );
	$keyword = $seo['focus_keyword'];
	if ( null === $keyword || '' === $keyword ) {
		echo '<p>Set a focus keyword in your SEO plugin, save, and the volume and your ranking appear here.</p>';
		return;
	}
	echo '<p><strong>' . esc_html( $keyword ) . '</strong></p>';
	list( $data, $error ) = groundvolume_connect_fetch_insights( $keyword );
	if ( null !== $error ) {
		$messages = array(
			'unreachable'    => 'Groundvolume could not be reached. Try again in a moment.',
			'token_rejected' => 'Groundvolume rejected the token. Create a new one in Groundvolume and save it under Tools > Groundvolume Connect.',
			'unexpected'     => 'Groundvolume gave an unexpected answer.',
		);
		echo '<p>' . esc_html( isset( $messages[ $error ] ) ? $messages[ $error ] : $messages['unexpected'] ) . '</p>';
		return;
	}
	if ( ! empty( $data['volume']['value'] ) || ( isset( $data['volume']['value'] ) && 0 === (int) $data['volume']['value'] ) ) {
		$vol = $data['volume'];
		echo '<p>Searches per month: <strong>' . esc_html( number_format_i18n( (int) $vol['value'] ) ) . '</strong> (measured';
		if ( ! empty( $vol['asOf'] ) ) {
			echo ', ' . esc_html( substr( (string) $vol['asOf'], 0, 10 ) );
		}
		echo ')</p>';
	} else {
		echo '<p>No measured volume yet for this keyword.</p>';
	}
	if ( ! empty( $data['site'] ) && is_array( $data['site'] ) ) {
		$site = $data['site'];
		echo '<p>Your site: <strong>' . esc_html( number_format_i18n( (int) $site['impressions'] ) ) . '</strong> impressions, ' . esc_html( number_format_i18n( (int) $site['clicks'] ) ) . ' clicks';
		if ( isset( $site['position'] ) && is_numeric( $site['position'] ) ) {
			echo ', average position ' . esc_html( (string) round( (float) $site['position'], 1 ) );
		}
		echo '.</p>';
		if ( ! empty( $site['pages'] ) && is_array( $site['pages'] ) ) {
			echo '<p>Ranking page:<br>';
			foreach ( array_slice( $site['pages'], 0, 3 ) as $row ) {
				if ( empty( $row['page'] ) ) {
					continue;
				}
				echo esc_html( wp_parse_url( (string) $row['page'], PHP_URL_PATH ) ) . '<br>';
			}
			echo '</p>';
		}
		if ( ! empty( $data['quickWin'] ) ) {
			echo '<p><strong>Quick win:</strong> you already rank on page one or two for this. Improving the ranking page is the cheapest traffic to win.</p>';
		}
	} else {
		echo '<p>No search data for this keyword on your connected sites yet.</p>';
	}
	echo '<p><small>Impressions are what your site gets in search, not total search volume. Refreshed every few hours.</small></p>';
}

function groundvolume_connect_screen() {
	if ( ! current_user_can( 'manage_options' ) ) {
		return;
	}
	$detected = groundvolume_connect_detected_plugins();
	echo '<div class="wrap"><h1>Groundvolume Connect</h1>';
	echo '<p>This plugin lets a Groundvolume account you approve read your published posts and pages, and the focus keyword, SEO title, meta description and score saved by your SEO plugin. It never changes your posts or pages. The only thing it stores is the optional editor panel token below.</p>';
	echo '<p><strong>SEO plugins detected:</strong> ' . ( $detected ? esc_html( implode( ', ', $detected ) ) : 'none (titles and content are still shared, SEO fields will be empty)' ) . '</p>';
	echo '<p>Approval uses WordPress Application Passwords. You can see and revoke the access under <a href="' . esc_url( admin_url( 'profile.php#application-passwords-section' ) ) . '">Users &gt; Profile &gt; Application Passwords</a>; revoking it stops Groundvolume immediately.</p>';
	$settings = groundvolume_connect_editor_settings();
	$status   = isset( $_GET['gv'] ) ? sanitize_key( wp_unslash( $_GET['gv'] ) ) : '';
	echo '<h2>Editor panel (optional)</h2>';
	echo '<p>Shows measured search volume and your own ranking beside a post\'s focus keyword. Create a token on your own Groundvolume server (AI connect, WordPress editor panel) and paste it here with that server\'s address. Only the focus keyword is sent to Groundvolume, nothing else from your site. The token can only look up one keyword at a time and can be revoked in Groundvolume.</p>';
	if ( 'saved' === $status ) {
		echo '<div class="notice notice-success inline"><p>Saved. Open a post that has a focus keyword to see the panel.</p></div>';
	} elseif ( 'removed' === $status ) {
		echo '<div class="notice notice-success inline"><p>Removed. The panel is off.</p></div>';
	} elseif ( 'invalid' === $status ) {
		echo '<div class="notice notice-error inline"><p>That did not look right. The token starts with gve_ and the address must start with https://.</p></div>';
	}
	echo '<form method="post" action="' . esc_url( admin_url( 'admin-post.php' ) ) . '">';
	echo '<input type="hidden" name="action" value="groundvolume_connect_save">';
	wp_nonce_field( 'groundvolume_connect_editor' );
	echo '<table class="form-table" role="presentation">';
	echo '<tr><th scope="row"><label for="gv_endpoint">Groundvolume address</label></th><td><input type="url" id="gv_endpoint" name="gv_endpoint" class="regular-text" placeholder="https://groundvolume.example.com" value="' . esc_attr( $settings['endpoint'] ) . '"><p class="description">The address of your own Groundvolume server.</p></td></tr>';
	echo '<tr><th scope="row"><label for="gv_token">Editor token</label></th><td><input type="password" id="gv_token" name="gv_token" class="regular-text" autocomplete="off" placeholder="' . ( '' === $settings['token'] ? 'gve_...' : 'saved (paste a new one to replace)' ) . '"></td></tr>';
	echo '</table>';
	submit_button( 'Save', 'primary', 'gv_save', false );
	if ( '' !== $settings['token'] ) {
		echo ' ';
		submit_button( 'Remove token', 'secondary', 'gv_remove', false );
	}
	echo '</form>';
	echo '</div>';
}
