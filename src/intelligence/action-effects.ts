/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Who Makes an Action Take Effect (ADR-0016, ADR-0021)
 *
 * THE one place that answers "is this action done when SEO-Bot says so?".
 *
 * SEO-Bot changes no site: Website-Bot alone compiles and releases one. A title
 * rewrite, an FAQ block or a schema injection is therefore a PROPOSAL here, and
 * its effect starts when Website-Bot ships a release that contains it — not when
 * the execution policy allowed it and not when an operator approved it. Measuring
 * from either of those instants compares noise with noise and then promotes the
 * verdict into governed memory.
 *
 * The other class is what SEO-Bot carries out itself, off the client's site:
 * mail, submissions, syndication, disavow files. Those are done when they run.
 *
 * The names are keys of the execution policy's taxonomy
 * (`src/core/execution-policy.ts`). Only the self-performed ones are listed:
 * everything else — including an action nobody has classified yet — counts as a
 * site change. That is the safe default, because the cost of a wrong guess is a
 * missing measurement rather than a false one.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

/** Actions whose effect does not pass through a release of the client's site. */
export const SELF_PERFORMED_ACTIONS: ReadonlySet<string> = new Set([
  "outreach_email_send",
  "guest_post_pitch",
  "haro_response",
  "citation_submission",
  "directory_submission",
  "content_syndication",
  "social_post_publish",
  "backlink_disavow",
  "disavow_link",
]);

/**
 * Whether a record was logged as proposal-only (`metadata.proposalOnly`): surpass
 * plans, and this plane's own site changes. Such a record is a site change by
 * declaration, whatever its action is called.
 */
export function isProposalOnly(metadata: unknown): boolean {
  return (metadata as { proposalOnly?: unknown } | null | undefined)?.proposalOnly === true;
}

/** Whether an action has no effect until Website-Bot releases the site. */
export function requiresSiteRelease(action: string, metadata?: unknown): boolean {
  return isProposalOnly(metadata) || !SELF_PERFORMED_ACTIONS.has(action);
}
