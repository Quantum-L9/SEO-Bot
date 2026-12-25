<!-- L9_META: layer=documentation, role=campaign_receipt, status=active, version=1.0.0 -->
# WB-SEO-LINK-INTELLIGENCE-01 (SEO-Bot)

SEO-Bot decides which pages link to which. Website-Bot compiles those links. SEO-Bot checks the live result and proposes repairs. The Website-Bot half of this record is in that repository, under the same path.

## Operator decisions, 2026-12-24
1. This campaign may merge Website-Bot #524, #525 and #526. #527 is not covered.
2. The Website-Bot template change follows those merges, from `main`.
3. Step branches are allowed. This campaign's own pull requests are not merged by the agent.
4. This campaign takes bot-interop 1.11.0, and the other sessions build on it or take the next version. Superseded by events: the local-SEO session published 1.11.0 first (#249, 16:42 UTC). This campaign takes 1.12.0, on top of that branch, so neither session edits the other's work.

## File claims
| Session | Holds |
|---|---|
| This campaign | link planning and placement in `src/build-intelligence/`, `packages/bot-interop/src/internal-links.ts`, the live link graph in `src/modules/web-vitals/`, one signal and one opportunity in `src/intelligence/` |
| Local SEO | geography, rankings, `dataforseo.ts`, migrations 0009 and 0010, ADR-0023 |
| AEO/GEO | `src/modules/aeo-geo/`, `lifecycle.ts`, `release-candidates.ts` |
| Technical performance | outcome attribution, page experience |

## Slices
| Slice | Repository | Content |
|---|---|---|
| S1 | SEO-Bot | bot-interop 1.12.0, stacked on #249: the link plan, contextual placement (ADR-0024) |
| S2 | SEO-Bot | live link graph, link-gap proposals, search submission readiness |
| W1 | Website-Bot | the same contract, admission and compiled-site link checks |
| W2 | Website-Bot | links rendered inside body copy; turns on `link_placements` |

S1 and W1 must be deployed together: Website-Bot refuses a SEO-Bot built from another contract revision. Until W2 is live no contextual link is requested.

## Link graph of the recorded QAP site
Content links only. Header and footer links are never counted. The input is the proposal set of the recorded build, run through the plan without a model call.

| Page | Inbound before | Inbound after |
|---|---|---|
| `/` | 1 | 1 |
| `/crm-transformation` | 3 | 3 |
| `/revops` | 3 | 3 |
| `/how-it-works` | 4 | 4 |
| `/contact` | **0**, reachable only through the header | **2**, one click from home |

The plan added `/` → `/contact` and `/crm-transformation` → `/contact`, removed nothing and left no gap.

## After a release
1. `vitals:verify-discoverability` reads the live pages and their links twice a day. No new job.
2. A fault is one proposal, on the page to edit. An operator approves it, Website-Bot imports it, and the release that changed that page records it.
3. The next live check records whether the link gap closed. The existing outcome measurement judges the exit rate of the changed page from the release date. Neither is a ranking claim.

`INTELLIGENCE_MODE` ships `off`, so no proposal is made until an operator turns the plane on. The live graph itself is recorded either way, and can be read at `GET /api/clients/:clientId/search-readiness`.

## Search submission readiness, as shipped
| Mechanism | Implemented | Configured | Activated | Submitted | Independently verified |
|---|---|---|---|---|---|
| IndexNow | yes | per environment (`INDEXNOW_ENDPOINT`, `INDEXNOW_KEY`) | no: job disabled, client capability off, dry run | none | unknown |
| Bing Webmaster | yes | per environment (`BING_WEBMASTER_API_KEY`) | no, same reasons | none | unknown |
| Google Search Console sitemaps | yes | per environment (`GOOGLE_SERVICE_ACCOUNT_JSON`) | no, same reasons | none | unknown |

"Submitted: none" is read from the code's shipped state (the job is disabled). Production receipts were not read; the endpoint above reports them. This campaign changes none of these settings.
