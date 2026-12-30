<!-- L9_META: layer=documentation, role=campaign_receipt, status=active, version=2.0.0 -->
# WB-SEO-GROWTH-INTELLIGENCE-02: production activation

Continues [WB-SEO-GROWTH-INTELLIGENCE-01](../wb-seo-growth-intelligence-01/README.md), which built the
loop from a finding to a verdict. This campaign puts it to work. State as of 2026-12-30.

This repository is public, so this record holds what concerns the product: versions, checks and results. The
operating evidence (servers, deployments, clients, open actions) is kept privately.

**Grade: SEO-Bot 2.3.0 is released and in production. No client is connected yet, so nothing of the growth loop is
configured or operational, and no outcome is proven.** It only observes. No paid call, outreach or publication
was made.

## Releases
| Version | Result |
|---|---|
| 2.1.2 | Published. The release scan on its tag refused two findings in a live test, so no image was built |
| 2.1.3 | Published, never deployed. Its deployment profile had a defect, repaired in 2.2.0 |
| 2.2.0 | In production from 2026-12-29 until 2.3.0 replaced it. Its jobs ran at UTC hours |
| 2.3.0 | In production since 2026-12-30. Healthy, every deployment step passed at the first attempt, after a tested backup. The first four jobs ran at New York hours; none failed |

**2.3.0** brings the job times in New York (#294), `target-keywords` (#302), the check contract for live pages (#299),
Perplexity on the spending limits (#300) and the whole ledger on the dashboard (#303). It also closes a leak (#306): a
failed database query put every value it carried into the log, the job table and Redis. It was found by reading
every log call of 2.2.0; no scanner had reported it. The logs of 2.2.0 that could be read show no such query.

**Not released yet:** SEO-Bot works whether Website-Bot's repository is public or private (#307).

Merging a version only publishes it. `l9-release.yml` does not start on a tag: it is started once on the tag, and
it then builds the image and requests the deployment.

## Checks of 2.3.0
| Check | Result |
|---|---|
| Release trial in the Python 3.12 container | Pass, two identical builds; the published file is the same |
| Unit tests; live tests on PostgreSQL 16 and Redis 7 | 3490; 243. All pass |
| Release scan (Semgrep, strict and required) | No finding in 500 files |
| Image scan (Grype) | No finding; 2.2.0 had two of medium severity |
| Start with the settings of the deployment profile | Healthy as 2.3.0, user `1000:1000`, clean stop |

## What earlier releases taught
- **The release scan runs only on a tag**, so pull request checks do not show its findings. It is run before every
  release now, with the release's own tools.
- **The limits had two gaps**, closed in 2.2.0. A site that Website-Bot had registered was counted under two ids and could
  use each limit twice. And the bot started without a daily limit when the setting was missing; now it refuses to start.
- **A failed remedy is no longer proposed again.** After it was measured as declined or unchanged, the finding goes to
  a person with the earlier result. The FAQ and ranking-plan jobs write a new text each time, so there the earlier
  failure is put at the start of the rationale (`src/intelligence/earlier-failures.ts`).
- **Perplexity calls count** toward the spending limits since 2.3.0. Hunter sells monthly credits and names no price per
  call, so it has a limit of its own, 25 lookups a day.
- A failed deployment returns to the release before it. That does not undo a migration.

## Rehearsal of the first day
The built service ran with the production settings and a client row. Every paid provider was a stand-in; any other
request was refused. It shows what the service does, not what a provider answers or bills.

| What | Result |
|---|---|
| Client without search terms | Nine jobs completed and did nothing. `client-add` stores no terms; `target-keywords` (#302) does. It shows the cost, and starts paid lookups only when confirmed |
| At the daily limit | The day ended just below it. Three further jobs failed with `DAILY_SPEND_CAP` as the reason and sent nothing. What was bought before stayed stored |
| Dashboard | It showed the AI calls alone. It now shows the whole ledger |
| Alerts without e-mail or Telegram | They reach nobody. The log called them sent; it no longer does |

## Decisions
| Subject | Decision | Why |
|---|---|---|
| Order of the interop change | SEO-Bot 2.3.0 first, on bot-interop 1.12.0. Then, on one day: Website-Bot #555 (1.13.0), Core's binding pull request here with its lock file, and the next SEO-Bot release | From #555 until that release is in production, a client build against it stops at preflight. SEO-Bot needs no code for 1.13.0 |
| Reading `destination` and `region` | Not now | No site sends a CTA event yet. `landing_without_action` is the finding that could use them, once there is data |
| Client operations | In `.l9/deployment.yaml` | Nothing in production could add a client or switch its search data on. They reuse l9-deploy's Release Operation |
| `INTELLIGENCE_MODE` | Stays `observe` | It is a line of `.l9/deployment.yaml`, so `recommend` takes a release |

## Capabilities
| Capability | Implemented | Merged | Released | Deployed | Configured | Operational | Outcome proven |
|---|---|---|---|---|---|---|---|
| Service, schedule, dashboard | yes | yes | 2.3.0 | yes | yes | yes, without a client | no |
| Numeric user, migration by database only | yes | yes | 2.3.0 | yes | not needed | yes | not applicable |
| Search Console ingestion | yes | yes | 2.3.0 | yes | no | no | no |
| Client operations | yes | yes | 2.3.0 | yes | not needed | no | no |
| Engagement from PostHog | yes | yes | 2.3.0 | yes | no | no | no |
| Four growth findings, `recommend` | yes | yes | 2.3.0 | yes | no | no | no |
| Backlink prospects and live-page proof | yes | yes | 2.3.0 | yes | no | no | no |
| Approval, import, release, verdict | yes | yes | SEO-Bot 2.3.0; Website-Bot's import is newer than its release 3.1.0 | SEO-Bot's part | no | no | no |
| Outcome report and weekly e-mail | yes | yes | 2.3.0 | yes | no | no | no |
| CTA destination and position | yes | no, Website-Bot #555 | no | no | not needed | no | no |
| Confirmed leads and revenue | no | no | no | no | no | no | no |

## Before the first improvement cycle
Today only the first part of 1 is met. No finding is made up to start it.

1. SEO-Bot runs, with a Google service account key, access to the site's Search Console property and the client's job on.
2. `INTELLIGENCE_MODE` is `recommend`. In `observe` a finding is recorded and nothing is proposed.
3. The data supports a finding: 21 stored days of the last 28, and for a page at least 200 impressions with three
   comparable pages, or 500 impressions and 50 earlier clicks (`src/intelligence/search-signal.ts`). A small site may
   not reach it.
4. The site is a build of the current Website-Bot, so that a change can be imported, compiled and released.
5. The operator accepts the proposal, and then the release of the site.
6. 14 days before and 28 days after that release are measured. Then there is a verdict, which may be "no effect".

## Confirmed leads and revenue
Not connected. No system that SEO-Bot can read records them, so the report says "Not connected". A click or a form
attempt is never reported as a lead.
