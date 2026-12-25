<!-- L9_META: layer=documentation, role=campaign_receipt, status=active, version=1.0.0 -->
# WB-SEO-GROWTH-INTELLIGENCE-01 (SEO-Bot)

Search, engagement and backlink observations now become findings, proposals, releases and verdicts
through the loop that already existed. [ADR-0028](../../../adr/ADR-0028-growth-findings-and-their-limits.md)
holds the rules, and [HANDOFF.md](HANDOFF.md) the final account. The Website-Bot half of this record is in that repository, under the same path.

**Grade: implemented and qualified on fixtures. Not configured, not operational, no outcome proven.**
Nothing here was run against a live provider, and no production setting was read or changed.

## Launch gate
Operator approval of the plan: 2026-12-25 (New York time: late on 2026-12-24).

| Lane | State when work started |
|---|---|
| Creative, internal links, local, performance | merged in both repositories |
| AEO/GEO | SEO-Bot side merged; Website-Bot #545 open. The operator let SEO-Bot work start; Website-Bot work waited until it merged on 2026-12-25 |

Baselines: SEO-Bot `6f67d06be3cc8e2c99076a7058c2f08aac9134bc` for the plan, `ba4244c31eec1c2468b56bd7a1bf3d746f5d1d54`
for the first branch. Website-Bot `04298376bcf4090f194fc639cbc83e8bc09dc046` for the plan.

## Slices
| Slice | Content |
|---|---|
| S1 | Engagement by complete UTC day, corrected and never repeated; coverage records; actions, channels and devices; exit-rate experiments by day (migration 0012) |
| S2 | Four findings from Google Search and visitor behaviour, each with its own verdict metric; the free Search Console job scheduled, off per client |
| S3 | Real prospect domains, comparison with the client's own links, a page per prospect, suppression, and links proven by reading the page (migration 0013). Holds what the plan called S3 and S4 |
| S5 | Four report sections, a weekly e-mail without a model, the dashboard |

## Findings
| ID | Disposition | What was found and done |
|---|---|---|
| PH-01 | Fixed in Website-Bot #555 | Canonical events were already counted once. A CTA had only its label; it now says where it leads and stands. Nothing here reads that yet |
| PH-02 | Already satisfied | No new event, property or tracker in SEO-Bot. The README still told sites to add an old snippet that records sessions; it no longer does. The file stays |
| PH-03 | Partly blocked | A second project is refused and shown as a conflict. That a public key belongs to a project number needs a live read |
| PH-04 | Fixed as a reporting limit | Attempts are never leads. The report says that forms in another site's frame are not seen |
| PH-05 | Fixed | The lead reader had a host rule of its own and missed declared aliases |
| PH-06 | Fixed | 1,000 pages instead of 50, and a day that has more says so |
| PH-07 | Fixed | `avg_time_on_page` is described as length of visit; counts are stored beside each rate |
| PH-08 | Fixed | One row per client, page and complete UTC day; missed days are made up for |
| PH-09 | Fixed | A failed query fails the job and stores nothing. No assumed scroll depth |
| PH-10 | Fixed | Channel, device, CTA clicks, form attempts, and exits after an action |
| PH-11 | Fixed | In the outcome report, the weekly e-mail and the dashboard |
| PH-12 | Superseded | `runBehaviorRecommendationCycle` stays uncalled. Its job is done by a finding of the plane, without fixed benchmarks or a model call per page |
| PH-13 | Fixed here: old days | `high_exit_bad_lcp` read any day ever stored. Field vitals themselves are the performance lane's and only consumed |
| SC-01 | Already satisfied, one gap closed | Property, lag and idempotence hold. Days cut at 50,000 rows are now named in the report |
| SC-02 | Fixed | Scheduled; off for a client until its switch is on |
| SC-03, SC-04, SC-05 | Already satisfied | Not changed. No GA4 |
| BL-01 | Fixed | `referring_main_domain` is not a field of the provider's answer. Own links are now compared by name |
| BL-02 | Fixed | An unusable relevance answer used to pass. No assumed guest post |
| BL-03 | Fixed | One lookup per site, 25 a day for all clients, a failure asked again |
| BL-04 | Fixed | Site, page of the client, reason and evidence on each row |
| BL-05 | Fixed | A draft is called a draft. The placeholder follow-up is gone |
| BL-06 | Fixed | The weekly cap counts drafts by the day they were prepared |
| BL-07 | Fixed | Judged by links seen, no longer by a rank; not measured until a contact is recorded |
| BL-08 | Fixed for links of known prospects | Persistence and loss are read from the page. The paid aggregate snapshot stays off |
| BL-09 | Already satisfied | Resource gaps are proposals. SEO-Bot writes no site |

## Not connected
| What | Who has it |
|---|---|
| Confirmed leads, qualified leads, revenue | The form provider and the CRM. Odoo (`cryptoxdog/IB-Odoo_19`, `plasticos_web_leads`) has inbound routes and a health check; no read interface was found, from search excerpts only |
| Sending outreach | Nobody. It needs its own decision (ADR-0028, decision 12) |

## To turn it on
Each step is an operator's. Until then nothing below happens in production.
1. Deploy, with migrations 0012 and 0013 applied.
2. `INTELLIGENCE_MODE=recommend`. The C2 profile sets `observe`: findings are recorded and none is proposed.
3. Per client: `clients.config.discoverability.capabilities.search_performance = true`, with
   `GOOGLE_SERVICE_ACCOUNT_JSON` set and that account a user of the property.
4. Per client, if wanted: `clients.config.outreach.suppressed`.
