=== Groundvolume Connect ===
Contributors: groundvolume
Tags: seo, keywords, yoast, rank math, search console
Requires at least: 5.6
Tested up to: 6.8
Requires PHP: 7.4
Stable tag: 0.3.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Lets your Groundvolume account read this site's content and the SEO fields saved by Yoast, Rank Math, All in One SEO or MSH SEO. Read-only.

== Description ==

Groundvolume Connect adds a read-only endpoint (`/wp-json/groundvolume/v1/export`) that returns your published posts and pages with the focus keyword, SEO title, meta description and score from your SEO plugin.

* It never changes your posts or pages. The only thing it stores is the optional editor panel token (one option, removable from Tools > Groundvolume Connect).
* No password copying. You approve access once through WordPress's built-in Application Passwords screen.
* Revocable. Delete the application password in your profile and access stops immediately.
* Only people who can edit other users' posts can use the endpoint.
* Password-protected posts are not exported.

Supported SEO plugins: Yoast SEO, Rank Math, All in One SEO (title and description), MSH SEO.

= Editor panel (optional) =
If you save an editor token from Groundvolume, a small box beside the post editor shows measured search volume and your own ranking for the post's focus keyword. Only the focus keyword is sent to Groundvolume, nothing else from your site. The token cannot buy anything and can be revoked in Groundvolume.

== Installation ==

1. Upload the `groundvolume-connect` folder to `/wp-content/plugins/` and activate it.
2. In Groundvolume, choose Connect a site, enter this site's address and approve access when WordPress asks.

Your site must use HTTPS: WordPress only offers Application Passwords over a secure connection.

== Changelog ==

= 0.3.0 =
* No default server: enter the address of your own Groundvolume.

= 0.2.1 =
* Editor panel only for users who can edit others' posts; editor tokens can be limited to one site.

= 0.2.0 =
* Optional editor panel: volume and your own ranking beside the focus keyword.

= 0.1.0 =
* First release.
