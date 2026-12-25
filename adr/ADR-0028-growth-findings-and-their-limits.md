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

## Consequences
- A client with few pages or little traffic gets few of these findings. That is intended.
- The home page is left out of `search_ctr_gap`, because it is found mostly by the business's name.
- All four remedies are site changes: they need an approval and a Website-Bot release, and are
  measured from that release.
- `INTELLIGENCE_MODE` still ships `off`. Nothing here is proposed until an operator turns it on.
