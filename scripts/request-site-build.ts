/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: retired
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot — Request Site Build (RETIRED operator CLI)
 *
 * This script used to fire a `build-site` repository_dispatch at the
 * Website-Bot repository. That dispatch is removed: SEO-Bot never mutates
 * customer website source, repositories or deployments (AGENTS §9). Site builds
 * are owned by Website-Bot; start one from the Website-Bot repository.
 *
 * The file is kept as an explanatory stub because `npm run request-site-build`
 * still names it. It loads no secret, makes no request, and exits non-zero.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

console.error(
  "request-site-build is retired: SEO-Bot does not build, dispatch or deploy sites. " +
    "Site builds are owned by Website-Bot — start the build from the Website-Bot repository. " +
    "Nothing was dispatched.",
);
process.exit(1);
