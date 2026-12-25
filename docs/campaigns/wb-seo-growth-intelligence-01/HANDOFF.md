<!-- L9_META: layer=documentation, role=campaign_receipt, status=active, version=1.0.0 -->
# WB-SEO-GROWTH-INTELLIGENCE-01: final handoff

A report for people, in the campaign's own format. It decides nothing: [README.md](README.md) and
[ADR-0028](../../../adr/ADR-0028-growth-findings-and-their-limits.md) hold the rules.

**Conclusion: bounded acceptance partially met.** The loop from a finding to a verdict is implemented
and qualified on fixtures in both repositories. It is not configured and not operational, and no
outcome is proven. Confirmed leads and revenue are blocked: no source for them was found.

## Launch gate
| Field | Value |
|---|---|
| Authority | Operator approval of the plan, 2026-12-25; operator's instruction to merge Website-Bot #545, 2026-12-25 |
| SEO-Bot baseline | `6f67d06be3cc8e2c99076a7058c2f08aac9134bc` for the plan, `ba4244c31eec1c2468b56bd7a1bf3d746f5d1d54` for the first branch |
| Website-Bot baseline | `04298376bcf4090f194fc639cbc83e8bc09dc046` for the plan, `cc5876186cc905cf4ae6415a7362007bbf9af70e` for the branches |
| Branches | `claude-code-web/jolly-hamilton-f8kszt-s1`, `-s2`, `-s3`, `-s5` here; `-w1`, `-w2` in Website-Bot |

| Predecessor | Pull requests, all merged | Note |
|---|---|---|
| 1 Creative | Website-Bot #529, #533, #536, #537, #543 | One of three sites met that campaign's own goal |
| 2 Internal links | Website-Bot #531, #538; SEO-Bot #253, #258 | |
| 3 AEO/GEO | SEO-Bot #251, #254, #261; Website-Bot #545 | #545 merged last, as `cc587618` |
| 4 Local | Website-Bot #528, #530; SEO-Bot #249, #250, #252, #255 | |
| 5 Performance | Website-Bot #527, #532, #534, #535; SEO-Bot #256, #257 | |

Decision: GO in SEO-Bot from the approval on; HOLD in Website-Bot until #545 merged, then GO.

## Delivery
| Pull request | Content |
|---|---|
| SEO-Bot #265, then #266, #267, #268 | Engagement by day; findings and verdicts; links; reports. Merge in this order |
| Website-Bot #554 | Cross-bot cases up to the verdict; a warning when a production site's visits may be read by nobody |
| Website-Bot #555 | bot-interop 1.13.0: where a call to action leads and stands, and which form was sent |

- **Reused:** the intelligence plane, its approval, import, release stamp and attribution; the
  scheduler; the spend ledger; `guardedFetch`; the outcome report. No new dependency, scheduler,
  tracker or event.
- **Contract change:** bot-interop 1.12.0 to 1.13.0, three descriptions of properties. The digest both
  bots compare changes, so they must deploy together. Core's daily binding run proposes this
  repository's copy after Website-Bot #555 merges; `scripts/validate-shared-packages.mjs` refuses a
  copy made here first.
- **Paid call added:** one backlink lookup per client in the weekly prospect run, in the existing ledger.

## Findings
Paths are in SEO-Bot unless `WB` precedes them.
| ID | Disposition | Evidence |
|---|---|---|
| PH-01 | FIXED | WB `src/stages/analytics-client.ts`, `INTERACTIONS`; WB `tests/unit/posthog-snippet-browser.test.ts`. Read by nobody here yet |
| PH-02 | ALREADY SATISFIED | No new event. The same browser test reads every request for numbers and addresses |
| PH-03 | BLOCKED in part | WB `src/preflight/checks.ts`, `checkAnalytics`, warns. That a key belongs to a project number needs a live PostHog read. Owner: operator |
| PH-04 | FIXED as a reporting limit | `src/reporting/growth-report.ts` lists what is not connected; a form in another site's frame stays unseen |
| PH-05 | FIXED | `src/modules/behavior-intelligence/lead-attempts.ts` uses `resolveAnalyticsScope` |
| PH-06 | FIXED | `engagement-queries.ts`, `MAX_ROWS`; a day with more pages is marked in its coverage record |
| PH-07 | FIXED | Length of visit is named as that; counts are stored beside rates (migration 0012) |
| PH-08 | FIXED | `engagement-store.ts`, `saveEngagementDay`: one row per client, page and complete UTC day |
| PH-09 | FIXED | A failed query fails the job and stores nothing; no assumed scroll depth |
| PH-10 | FIXED | `engagement-queries.ts`, `landingSegmentsQuery`; exits after an action are counted apart |
| PH-11 | FIXED | `growth-report.ts`, `outcome-email.ts`, the dashboard |
| PH-12 | FIXED another way | `behavior-signal.ts`. `runBehaviorRecommendationCycle` stays, without a caller |
| PH-13 | FIXED here, rest owned by the performance lane | `signal-extractor.ts`, `high_exit_bad_lcp` reads the last 7 days |
| SC-01 | ALREADY SATISFIED | `search-console.ts`. Days cut at 50,000 rows are now named in the report |
| SC-02 | FIXED | `src/core/scheduler.ts`, `serp:pull-search-console`: scheduled, off per client |
| SC-03, SC-04, SC-05 | ALREADY SATISFIED | Not changed. No GA4 |
| BL-01 | FIXED | `src/modules/link-building/prospect-qualification.ts`; own links read by name in `index.ts` |
| BL-02 | FIXED | `relevanceFrom`, `tacticOf`: an unusable answer is reviewed by a person, never assumed |
| BL-03 | FIXED | `index.ts`, `MAX_CONTACT_LOOKUPS_PER_DAY`; a failure is kept apart from "no address" |
| BL-04 | FIXED | Migration 0013: site, target page, reason, evidence |
| BL-05 | FIXED | A draft is called a draft; nothing sends |
| BL-06 | FIXED | `velocity.ts`: the cap counts drafts by the day they were prepared |
| BL-07 | FIXED | `src/intelligence/action-planner.ts`: judged by `verified_backlinks`, not by a rank |
| BL-08 | FIXED for known prospects | `link-verification.ts`: lost after two misses. The paid snapshot stays off |
| BL-09 | ALREADY SATISFIED | `link-signal.ts` proposes the page; SEO-Bot writes no site |

## Measurement and integration receipts
No line below is a live observation.
| Flow | Seen as | Limit |
|---|---|---|
| Registration to PostHog project and host | Fixture, loop case 16 | Key and project number not compared at PostHog |
| PostHog to finding | Fixture rows on a real Postgres | The queries were never sent to PostHog |
| Search Console to finding | Fixture rows on a real Postgres | No Google property was asked |
| Prospect to draft | Local page and provider fixtures | No DataForSEO, Hunter or model call |
| Page to live or lost link | Local page fixture | |
| Confirmed lead | None | BLOCKED. Owner: `cryptoxdog/IB-Odoo_19` |
| Proposal, import, compile, release, verdict | Both real bots, real Postgres, pinned compiler; providers and clock simulated | |

## Validation
The loop is `npm run e2e:improvement-loop` in Website-Bot. CI does not run it.
| Gate | State | What was run |
|---|---|---|
| Q00 | Passed | Launch gate above |
| Q01 | Passed | Loop cases 18, 20 and 22 compile; Website-Bot CI: M2 witness, site quality |
| Q02 | Passed on fixtures | Loop cases 9 and 16; wrong host and alias in `tests/modules/behavior-intelligence`. PH-03's live part is Unknown |
| Q03 | Passed | Browser test of the shipped files under the shipped policy; aliases keep their shape |
| Q04 | Passed on fixtures | Engagement unit and live suites: retry, late day, empty, failure, cut day |
| Q05 | Passed on fixtures | Loop case 22; growth-signals live suite |
| Q06 | Passed on fixtures | Loop case 21: no verdict while Google's last days are missing |
| Q07 | Passed on fixtures | Link-building unit and live suites |
| Q08 | Passed on fixtures | Same: suppressed, repeated and concurrent drafts; no send path exists |
| Q09 | Passed on fixtures | Same: wrong target, unverifiable, lost, link attributes |
| Q10 | Failed in part | Attempts are separate and leads read "not connected". No authorised source of confirmed leads |
| Q11 | Passed | Loop cases 7, 8, 21, 22 and 23 |
| Q12 | Passed on fixtures | Loop cases 21 and 22; verdicts say they do not prove the cause |
| Q13 | See the pull requests' checks | Loop cases of the predecessors pass; wider suites are read from CI, not rerun |
| Q14 | Passed on fixtures | The loop was run twice on the W1 cases; repeated triage makes one proposal |
| Q15 | Passed | This document and the pull requests |

Loop results: 25 of 25 with Website-Bot #554 and SEO-Bot #268; 25 of 25 with #554 and #555
merged together and SEO-Bot #268 carrying bot-interop 1.13.0. An independent review of the SEO-Bot half found
13 defects; all were fixed.

## Status by capability
| Capability | Implemented | Qualified | Configured | Operational | Outcome proven |
|---|---|---|---|---|---|
| Engagement by day | yes | on fixtures | Unknown | no | no |
| Search findings | yes | on fixtures | no | no | no |
| Link prospects and proof | yes | on fixtures | Unknown | no | no |
| Proposal to verdict | yes | on fixtures | no, mode is `observe` | no | no |
| Confirmed leads | no | no | no | no | no |

The thresholds of the findings are chosen, not calibrated on a client's data.

## Not done
No release, deployment, outreach, paid call, production setting, Odoo change or GA4. The only merge was
Website-Bot #545, on the operator's instruction.

## Left for the operator
1. Merge the pull requests: SEO-Bot in order; Website-Bot #554 at any time; Website-Bot #555 when both bots can be deployed together.
2. The steps under "To turn it on" in [README.md](README.md).
3. Whether Odoo should offer a read of confirmed leads. Without it, visits can be followed to an attempt and no further.
