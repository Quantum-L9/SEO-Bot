# ADR-0028: Findings From Search and Behavior Compare a Client With Itself

## Status
**Accepted** (2026-12-25, operator: approval of the WB-SEO-GROWTH-INTELLIGENCE-01 plan).
Extends [ADR-0016](ADR-0016-intelligence-plane.md) and
[ADR-0005](ADR-0005-posthog-behavior-intelligence.md). Neither is changed.

## Context
Search Console days were stored and only reported. PostHog days were stored, and the code that
turned them into recommendations had no caller. No finding, proposal or verdict used either.

That uncalled code compared every client with fixed "local service" benchmarks and made one model
call per page and metric. It also held length of visit and leaving against a page, although a visitor
who reads the answer or calls the number has not failed.

## Decision
1. Findings from both sources are signals of the existing plane. There is no second proposal source,
   schedule or approval path. `runBehaviorRecommendationCycle` stays in the tree and stays uncalled.
2. A page is compared with the same client's other pages or its own earlier days. No figure from
   outside the client is used as a target.

   | Signal | Says | Remedy | Judged by |
   |---|---|---|---|
   | `search_ctr_gap` | clicked less than half as often as the client's other pages in its position band | `meta_title_update` | `page_search_ctr` |
   | `search_near_page_one` | shown often, at an average position from 10.5 to 20 | `content_rewrite` | `page_search_clicks` |
   | `search_click_decline` | lost 30% or more of its clicks while the rest of the site did not | `content_rewrite` | `page_search_clicks` |
   | `landing_without_action` | visits from Google act less than half as often as on the other landing pages | `cta_copy_rewrite` | `landing_action_rate` |

3. Each rule has a floor in impressions, clicks or visits, and says nothing below it. None runs on
   Search Console data older than a week. A missing day is never a zero.
4. Search Console gives clicks by page and clicks by query apart. They are never joined, and no query
   is attributed to a visitor. Its days are Pacific Time and PostHog's are read in UTC, so the two are
   never joined by day either.
5. A verdict is withheld, with the reason, when the page's position moved, when the rest of the site
   moved the same way, or when the difference is within chance. It waits for Google's final days.
6. A verdict is an association in time. No text says that a release caused a change.
7. A CTA click or form attempt is what a browser saw. It is never called a lead.
8. `serp:pull-search-console` is scheduled. It still does nothing for a client whose
   `search_performance` switch is not `true`. The paid referring-domain job stays disabled.

## Decision, links from other sites
9. A backlink exists when the other site's page was read and had a link to the client. A draft, a
   prospect's status, a provider's index and a rank do not say so. `link_state` is `live`,
   `wrong_target`, `missing`, `lost` (seen once, then missed twice in a row) or `unverifiable`. A page
   that could not be read changes nothing that was seen before.
10. A prospect is one site per client. It is compared with the client's existing links before it is
    stored. When that comparison fails, nothing is stored.
11. A draft needs a page of the client that fits, a contact, and no entry on the client's suppression
    list (`clients.config.outreach.suppressed`: domains and addresses). No address gets two drafts.
    With no page that fits, several such sites raise `link_resource_gap`: a proposal to draft a page
    (`blog_post_draft`) that lists what the owner has to confirm and states no fact itself.
12. SEO-Bot prepares drafts and sends none. No code records that somebody was written to, so no
    outreach is ever measured. Sending needs its own decision, and must first read the suppression
    list and keep a record of the send.
13. No link is bought, traded or placed.

## Decision, what is reported
14. The outcome report shows visits, visits with an action, CTA clicks and form attempts, each counted
    on its own. Confirmed leads, qualified leads and revenue are listed as not connected and never as 0,
    until an authorized read of the form provider or CRM exists.
15. A day nobody read is not a day without visitors, and a failed Search Console pull is not Google
    being late. The report says which it is.
16. The weekly e-mail is the outcome report's figures. No model writes any of it. The older generator
    in `src/services/weekly-report.ts` stays in the tree, uncalled.

## Consequences
- A client with few pages or little traffic gets few of these findings. That is intended.
- The home page is left out of `search_ctr_gap`, because it is found mostly by the business's name.
- All four remedies are site changes: they need an approval and a Website-Bot release, and are
  measured from that release.
- `outreach_queued` keeps its name and means "a draft was prepared". The weekly cap counts drafts by
  the day they were prepared.
- Rows of `link_prospects` from before migration 0013 were read from a provider field that does not
  exist and were never compared with the client's links. They are kept and never drafted for.
- A link that only a script adds to a page is not seen. `missing` is what the HTML says.
- `INTELLIGENCE_MODE` still ships `off`. Nothing here is proposed until an operator turns it on.
