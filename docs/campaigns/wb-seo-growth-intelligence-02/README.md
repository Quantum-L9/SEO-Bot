<!-- L9_META: layer=documentation, role=campaign_receipt, status=active, version=1.0.0 -->
# WB-SEO-GROWTH-INTELLIGENCE-02: production activation

Continues [WB-SEO-GROWTH-INTELLIGENCE-01](../wb-seo-growth-intelligence-01/README.md), which built the
loop from a finding to a verdict. This campaign puts it to work. State as of 2026-12-29, 1:00 PM New York time.

**Grade: SEO-Bot 2.1.3 is merged and published, but not deployed, and must not be: another product now has
its port on C2. 2.2.0 repairs that, is ready on `main`, and waits for the operator's approval. Nothing of the growth loop is deployed, configured or
operational, and no outcome is proven.** No production setting was read or changed. No paid call, outreach
or publication was made.

## What runs today
| What | State | Evidence |
|---|---|---|
| SEO-Bot | Not running. Its PostgreSQL and Redis run on C2 | l9-deploy runs 51856658662 and 52040356090 list both and no `seo-bot-app` |
| `https://seo-bot.quantumaipartners.com` | Answers as **L9-Ops-MCP 0.7.1**, not as SEO-Bot | `/health` names its service. The 2.1.1 deploy pointed the address at port 18100 and then stopped; L9-Ops-MCP was deployed on 18100 on 2026-12-26 (l9-deploy run 52070806548 for 0.7.1) |
| Last deployment | 2.1.1 refused before its container started | l9-deploy run 51731254162, issue l9-deploy #230: the image names its user `node` |
| Website-Bot | A compiler run on demand, not a service. Released as 3.1.0; `main` is newer | `.l9/release.json`; sites are published on Vercel |
| `www.quantumaipartners.com` | Live, but not a build of the current pipeline | Its home page and three scripts have the digests of campaign 10's Concept D, published 2026-12-04 |
| bot-interop | 1.12.0 in both repositories | Website-Bot #555 (1.13.0) is open |

The live site has no analytics script and no form. Its content policy is `connect-src 'none'`, and its only
contact is an e-mail link. **PostHog can therefore receive nothing from it.** Google Search Console,
rankings and page speed do not depend on the build and can start first.

## Release of 2.1.2, and what 2.1.3 repairs
The operator approved merging #264 and #276, releasing 2.1.2 and deploying it to C2.

| Step | Result |
|---|---|
| Release trial in the Python 3.12 container | Pass: setup, validate, check, test and two identical builds. Its Node was 20, so Node 22 was mounted in |
| Merge of #276, which contained #264 | `23519b46` |
| Tag and GitHub Release `v2.1.2` | Published and verified; l9-repo-template run 51883077307 |
| Release scan on the tag | **Refused**: SEO-Bot run 51883557913. Two findings, both in `tests/live/engagement.live.test.ts`, which built `CREATE DATABASE` and `DROP DATABASE` from a template |
| Image, deployment | Not reached. C2 is unchanged |

The scan runs only on a tag, so pull request checks did not show this. The qualification below listed the image
scan as not run and did not name this scan. For 2.1.3 both ran first, with the release's own tools:

| Check of 2.1.3 | Result |
|---|---|
| Release scan: l9-ci-sdk `8d866bc0`, Semgrep 1.188.0, 479 files | No finding. The same scan of 2.1.2 gives the same two findings as the release did |
| Image scan: Grype 0.122.1, on the local image of 2.1.2, whose dependencies are the same | No critical or high finding; two medium |
| Live suite and invariants | 208 of 208; all hold |

The operator approved merging #277 and publishing 2.1.3, "then halt". It is merged as `9b2bd1a3`, and
`v2.1.3` is published and verified (l9-repo-template run 51885490217). `l9-release.yml` was not run on it, so
the release scan on the tag, the image and the deployment were not done.

**2.1.3 cannot be deployed.** It declares port 18100, which L9-Ops-MCP has. Its container would not start,
after its migrations had already changed the database. l9-deploy does not compare the ports of two products:
only its onboarding guide asks for a free one. The next release declares 18110 and makes l9-deploy compare
the version that `/health` answers with the released one.

## The release after 2.1.3
2.2.0, because #283 adds features. First checked on `303cc73d`:

| Check | Result |
|---|---|
| Release scan as the release runs it (l9-ci-sdk `8d866bc0`, Semgrep 1.188.0, strict and required) | It refused one test double from #283. Repaired: no finding in 489 files. The control, 2.1.2, shows its two |
| Image scan: Grype on the image | No critical or high finding; two medium |
| Live suite and invariants | 217 of 217; all hold |
| 2.1.2 schema with a row, then migration 0014 | The row stays, one table is added, a second run changes nothing |
| Start with every setting of the contract | Healthy, both service probes pass, user `1000:1000` |
| Spending limits, asked of the running image | 1 USD a day, 20 USD a month. After 0.60 USD a call of 0.50 USD is refused until the next day; at 0.90 USD a day the month ends at 19.80 USD |

Two gaps in the limits were found after that and closed for 2.2.0. A site that Website-Bot had registered was
counted under two ids and could use each limit twice; every call now counts both, spend already recorded
included. In production the bot now does not start when the daily or the monthly limit is missing or invalid;
before, it ran without a daily limit and with 200 USD a month. Live suite after it: 220 of 220. The 14 new tests
that name these gaps fail on `669d45ca`.

Checked again on 2026-12-27 as a local 2.2.0 from `e2f0da45`: the release trial passes with two identical
builds, the release scan has no finding in 494 files, the image has no critical or high finding, and it starts
healthy as 2.2.0 on an empty database. Since then `main` got two new pins of Core's release workflow (#288,
#290), which use the same scanner, and the change described next.

**A failed remedy is no longer proposed again.** A finding has one remedy. After that remedy was measured
as declined or unchanged, the finding reopened and the next run proposed the same change. The verdict was
stored and shown in the report, but the planner did not read it. Now the finding goes to a person with the
earlier result. Two live tests of a past failure show it: they fail on `e8330348`. The Memory profile stays off.
The FAQ and ranking-plan jobs write a new text each time, so there an earlier failure stops nothing. It is
put at the start of the proposal's rationale for the person who decides, and the model that writes a ranking
plan is told what already failed for the keyword (`src/intelligence/earlier-failures.ts`).

Not run: the scan and image build on the tag, and a real deployment. Perplexity and Hunter calls are not
counted by these limits; neither has a key in the vault, so neither can be called.

C2 has no earlier release of SEO-Bot, so a failed first deployment follows l9-deploy's
`docs/runbooks/first-deploy-recovery.md`. From the second release on, a failed one returns to the one before by itself.

## Qualification of 2.1.2
Pull request #264 (`12e1723e`) merged locally onto main `f0bad21e`; nothing was pushed. This replaces the
release skill's container trial, which could not run because the image has no npm.

| Check | Result |
|---|---|
| Types, lint, unit tests | Pass; 3,375 tests |
| Live suite on PostgreSQL 16 and Redis 7 | 202 of 202 |
| Migrations with only `DATABASE_URL` | 14 on an empty database; a second run changes nothing |
| 2.1.1 schema with rows, then 0012 and 0013 | Same rows, same content digest. Both migrations only add |
| Contract's backup and restore | Dump complete; restored into a container without network |
| Start with the contract's settings | Healthy as 2.1.2, both service probes pass, schedule registered, clean stop |
| l9-deploy's own code (`5b8f8f0`) | Contract valid; user `1000:1000` accepted, `node` refused |
| 2.1.1 on the new schema | Healthy, so the schema does not block going back |

Not run at that time: GitHub CI on the combined tree, the image vulnerability scan and a real deployment. The trial image differs from the product's by the sandbox's proxy certificate only.
There is no earlier release on C2, so a failed first deployment follows l9-deploy's
`docs/runbooks/first-deploy-recovery.md`, not a rollback.

## Decisions
| Subject | Decision | Why |
|---|---|---|
| Order of the interop change | SEO-Bot 2.1.x first, on 1.12.0. Then Website-Bot #555, Core's binding pull request here, parity, and both releases together | Website-Bot 3.1.0 is on 1.12.0, and no published site sends the new properties. Waiting would only delay the first deployment |
| Sites to rebuild | One: `www.quantumaipartners.com` | It is the only site the operator approved for SEO-Bot. It must be built by the current pipeline anyway to be measured |
| Reading `destination` and `region` | Not now | No site sends a CTA event yet. `landing_without_action` is the finding that could use them, once there is data |
| Client switch | Two operations in `.l9/deployment.yaml` | Nothing in production could add a client or set `search_performance`: the API has no route, the handoff excludes it and `add-client` is not in the image. They reuse l9-deploy's Release Operation |
| `INTELLIGENCE_MODE` | Stays `observe` in this change | It is a line of `.l9/deployment.yaml`, so `recommend` takes a release. It fits the interop release |

## Capabilities
| Capability | Implemented | Merged | Released | Deployed | Configured | Operational | Outcome proven |
|---|---|---|---|---|---|---|---|
| Service, schedule, dashboard | yes | yes | 2.1.3, not deployable; next 2.2.0 | no | no | no | no |
| Numeric user, migration by database only | yes | yes | 2.1.3, not deployable; next 2.2.0 | no | not needed | no | no |
| Search Console ingestion | yes | yes | 2.1.3, not deployable; next 2.2.0 | no | no | no | no |
| Client operations | yes | yes | 2.1.3, not deployable; next 2.2.0 | no | not needed | no | no |
| Engagement from PostHog | yes | yes | 2.1.3, not deployable; next 2.2.0 | no | no | no: the live site sends nothing | no |
| Four growth findings, `recommend` | yes | yes | 2.1.3, not deployable; next 2.2.0 | no | no | no | no |
| Backlink prospects and live-page proof | yes | yes | 2.1.3, not deployable; next 2.2.0 | no | no | no | no |
| Approval, import, release, verdict | yes | yes | SEO-Bot 2.1.3, not deployable; Website-Bot's import is newer than its release 3.1.0 | no | no | no | no |
| Outcome report and weekly e-mail | yes | yes | 2.1.3, not deployable; next 2.2.0 | no | no | no | no |
| CTA destination and position | yes | no, Website-Bot #555 | no | no | not needed | no | no |
| Confirmed leads and revenue | no | no | no | no | no | no | no |

## First observation of Quantum AI Partners
No test data goes into this client. Synthetic qualification used clients named `Trial` or `T` in throwaway databases.

| What | Value | Known from |
|---|---|---|
| Client row | `quantumaipartners.com`, name `Quantum AI Partners` | `www.` and the bare domain are one row, so a later Website-Bot release joins it |
| Website-Bot's id | `quantumaipartners_com` | its `domain_spec.normalized.yaml`; stored when Website-Bot registers the site |
| Site | `https://www.quantumaipartners.com` | the bare domain redirects to it |
| Search Console property | Expected: `sc-domain:quantumaipartners.com` | the domain has a Google verification record in DNS. The operator confirms the name |
| PostHog project | **Unknown** | the operator reads the number under Project settings. Not needed for search data |
| Release mapping | none until the first release by the current Website-Bot | a handoff brings the release, the project number and the pages |

Search data does not wait for the new site. The first run reads the last 28 days. In order:
obligations 3, 4 and 5, then 1, then 6 and 7 below. PostHog follows with obligation 8.

## Before the first improvement cycle
None of these is met on 2026-12-29. No finding is made up to start it.

1. SEO-Bot runs on C2 (1), with the Google key (4) and the client's job on (6).
2. `INTELLIGENCE_MODE` is `recommend` (9). In `observe` a finding is recorded and nothing is proposed.
3. The data supports a finding: 21 stored days of the last 28, and for a page at least 200 impressions with three
   comparable pages, or 500 impressions and 50 earlier clicks (`src/intelligence/search-signal.ts`). A small site may not reach it.
4. The site is a build of the current Website-Bot (8), so that a change can be imported, compiled and released.
5. The operator accepts the proposal, and then the release of the site.
6. 14 days before and 28 days after that release are measured. Then there is a verdict, which may be "no effect".

## Confirmed leads and revenue
Read in `cryptoxdog/IB-Odoo_19` at `a1b84b70`; nothing was changed there.

- `plasticos_web_leads` takes in Cognito form entries and grades them HOT, REVIEW or COLD. A HOT lead becomes
  a `crm.lead`; acceptance of an offer moves it to Won. That is a sound source of confirmed, qualified and won.
- It belongs to the plastics business. **It holds no leads of Quantum AI Partners**, the first client, whose
  only contact is an e-mail address. No system records that client's leads, so none can be reported.
- It stores the form's id in the raw entry, but no landing page, site or campaign. It has no route to read leads.
- Smallest path for a plastics site: a read-only Odoo user and a daily count by form, day and status, without
  personal data, joined on the form's id. It needs the Odoo owner's approval of scope.
- Checked again on 2026-12-29: no source was named, so the report keeps "Not connected". A click or a form attempt is never a lead.

## Open obligations
| # | Owner | Exact action |
|---|---|---|
| 1 | Operator | Approve publishing 2.2.0 and deploying it to C2. Not 2.1.3 |
| 2 | Agent, after 1 | Merge the version's pull request, run `l9-release.yml` on its tag, follow Deploy Dispatch to its receipt, and check that `/health` answers that version and `components` |
| 3 | Operator | In Google Cloud, enable the [Search Console API](https://console.cloud.google.com/apis/library/searchconsole.googleapis.com) and create a service account key |
| 4 | Operator | In Infisical, project `seo-bot`, environment `prod`: add `GOOGLE_SERVICE_ACCOUNT_JSON` with the key file's content. Do it before 2, or deploy again: the vault is read at deployment |
| 5 | Operator | In [Search Console](https://search.google.com/search-console/users), property `sc-domain:quantumaipartners.com`: add the service account's e-mail as a user, permission Restricted. If the property has another name, say which |
| 6 | Agent, after 2 and 5 | Release Operation in l9-deploy: `client-add` with `{"domain": "quantumaipartners.com", "name": "Quantum AI Partners", "industry": "consulting"}`, then `search-performance` with `{"domain": "quantumaipartners.com", "state": "on", "property": "sc-domain:quantumaipartners.com"}` |
| 7 | Agent, after 6 | Check the first Search Console rows, their days and lag, and the next scheduled run |
| 8 | Operator | Choose the design that replaces Concept D, and approve building and publishing it with Website-Bot, with `PUBLIC_POSTHOG_PROJECT_ID`, the PostHog key, `SEO_BOT_URL` and `SEO_BOT_API_KEY` set in its vault |
| 9 | Operator | Approve Website-Bot #555 and a release of both bots with bot-interop 1.13.0. Website-Bot's also ships its part of the growth loop (#554); SEO-Bot's sets `INTELLIGENCE_MODE: recommend` |
| 10 | Operator | Confirm or drop `SERP_MAPS_KEYWORDS_PER_RUN=5`. The approval was relayed, so the contract keeps `0` |
| 11 | Operator | Name where the leads of Quantum AI Partners should be recorded |
| 12 | Owner of l9-deploy | Refuse a contract whose `host_port` another product on the same server has. `l9-cognitive-runtime` and `l9-feedback-gateway` both declare 18080 |
