# Website handoff enrollment and client outcome report

## 1. `POST /api/clients/register` — Website-Bot handoff

Contract: `@quantum-l9/bot-interop` `WebsiteFactoryHandoffV3` (`schema_version: "3.0"`),
emitted by Website-Bot `src/stages/HandoffEmitterStage.ts`. Both repos vendor the same
`packages/bot-interop` 1.10.0 sources.

| Request part | Value | Checked by |
|---|---|---|
| `Authorization` | `Bearer <SEO_BOT_API_KEY>` | constant-time compare; 401 if unset (not configured) or wrong |
| `Idempotency-Key` | `contract_id` | 409 on mismatch |
| body | sealed v3 handoff | `assertWebsiteFactoryHandoffV3` (digest-sealed); 400 on failure |
| body `emitted_at` | ISO timestamp string | 400 if it is not a string, does not parse, or is more than 5 minutes ahead of the server clock (`error:"invalid emitted_at"` with a `detail`); nothing is stored |
| body `release.ready_at` | UTC ISO timestamp, optional | 400 (`error:"invalid release.ready_at"`) if it is more than 5 minutes ahead of the server clock; nothing is stored |

Outcomes:

| Status | Meaning |
|---|---|
| `201` + `SeoBotRegistrationAck` | maintenance readiness verified (repo, branch, commit, editable paths); client `active` |
| `202` `{registered:true, maintenance_ready:false, clientId, error, probes}` | maintenance probe failed; the client is still registered and `active` (surveillance runs), maintenance is not ready. Website-Bot treats the non-ack body as `HANDOFF_ACK_MISMATCH`. `error: "SECRET_UNRESOLVED"` names a credential reference that is not allowed or not set (see Credential references) |
| `409` `{registered:false, superseded:true, error:"handoff superseded by a newer registration", clientId, stored_contract_id?}` | the handoff was emitted before the stored registration (different digest). Nothing is stored or queued; surveillance follows the stored registration. `stored_contract_id` is that registration's `contract_id`, when recorded |
| `409` `{registered:false, error:"domain registered to another client"}` | the domain's row belongs to a different `client.id`. Nothing is probed, stored or queued. To move a domain to another client on purpose, an operator changes `clients.config.canonicalClientId` on that row first; a row without one (added by an operator) is claimed by its first handoff |

Credential references: `site.maintenance.github_credential_ref` and `vercel_deploy_hook_ref`
are `env://NAME` references. `GITHUB_TOKEN` and `VERCEL_DEPLOY_HOOK` are always
allowed (ADR-0009). Every other name resolves only when an operator lists it in
`SITE_CREDENTIAL_ENV_NAMES` and sets the variable. That includes Website-Bot's default,
`env://SEO_BOT_SITE_GITHUB_TOKEN`: until it is listed, a handoff that uses it is registered and
monitored, but every one is answered `202` with `SECRET_UNRESOLVED`.

Discoverability: a handoff that carries `discoverability_site_spec` stores the spec and sets
`discoverability.capabilities.verify` to `true`, whether or not `DISCOVERABILITY_CONTRACT_SOURCE`
is set. Without the source, every verifier run raises the critical
`seo-bot.discoverability.contract_unavailable` finding (ADR-0020). Once the source is set, the next
scheduled run verifies the site; no new handoff is needed. A handoff that drops the spec an earlier
handoff stored switches `verify` off.

Idempotency:

- The client row is upserted on the normalized domain — one row per site.
- A site first released on a `*.vercel.app` address keeps its row when its real domain is attached.
  The first production handoff that names the real domain moves the row there, in one transaction
  with everything a re-handoff stores, if no row has that domain and exactly one active row has the
  same `client.id`, `site.repository.full_name` and Vercel project and a `*.vercel.app` domain. Of
  several such rows the one that records a production release counts. It is a re-handoff of a known
  client, so no paid baseline is queued, and one older than the row's own production release is
  superseded (409).
  `clients.config.former_addresses` records `{host, movedAt, contractId}`. Anything else gets a row
  of its own.
- A handoff that names a `*.vercel.app` address, and is not a preview, is one for the row on the real domain, which keeps
  that domain, when it names a former address of that row, or is a production release of the same
  Vercel project. A preview gets a row of its own.
- `clients.config` is **merged** (`config || excluded.config`): handoff-owned keys are
  replaced, operator-set keys (`ownerEmail`, `aeoQueries`, …) survive a redeploy.
- Re-handoff is ordered by `emitted_at` (stored as `website_factory_handoff.emittedAt`):
  - a repeat of the stored handoff (same contract digest) that was verified is answered
    with the recorded `201` acknowledgement: no probe, and no write and nothing queued unless a
    baseline of that registration is still pending (see enrollment below);
  - a newer handoff replaces the stored site spec, keywords, competitor URLs and release
    whether or not its probe passes (a failed probe stores it unverified, without the
    earlier handoff's `verifiedAt` / probes);
  - a strictly older handoff (different digest, earlier `emitted_at`) is superseded: `409`
    (see the outcomes table), nothing is stored and nothing is queued. It is decided before
    the maintenance probe, so GitHub is not probed, and again by the write itself: the upsert
    replaces a row only while the row still records the handoff the decision was made against.
    When another handoff stored in the meantime, the registration is decided again against that
    one, without a second probe;
  - a different handoff with the same `emitted_at` is not ordered (known limitation): it is
    stored when its probe passes, and changes nothing but `maintenance_readiness` when its
    probe fails;
  - a legacy row without a usable `emittedAt` is treated as older than any handoff. A row
    stored with a far-future one before the 5-minute bound existed is cleared by an operator
    removing `clients.config.website_factory_handoff.emittedAt`.
- Monitoring enrollment runs on every stored registration (`201` and `202`), not on `409`. BullMQ job ids are `baseline~<job>~<clientId>~<key>`:
  - paid baselines (`serp:check-rankings`, `aeo:check-citations`) are queued only when the
    client is first activated (no row, or an inactive one), keyed on the client alone, so
    no later release or retry queues a second;
  - free per-release jobs (`vitals:check-all-sources`, `behavior:pull-engagement`) are
    queued once per handoff, keyed on the contract digest; a retry of the same handoff
    queues nothing;
  - `vitals:verify-discoverability` is queued for each new production release, keyed on the contract
    digest, and when the handoff carries a new or changed site spec, keyed on the site spec digest.
    It is free. Its verdicts are what Advertising-Bot reads ([advertising.md](advertising.md)).

  The planned jobs are stored in `clients.config.monitoring_enrollment.pending` by the same
  upsert that activates the client, and each is removed once queued. Enqueue failure is logged
  and does not fail the handoff: the active client is still picked up by every cron fan-out,
  and a repeat of the handoff queues what is still pending, under the same job ids and without
  probing GitHub. A newer handoff also queues pending paid baselines. A row registered before
  this record existed has nothing pending.

### Release facts and accepted proposals (bot-interop 1.10.0)

`release`, `improvement_refs` and `analytics` are optional. A handoff without them is handled as
before and stores no new key.

`improvement_refs` names the proposals the release contains. Each gets one answer in
`improvements`, in the order they were sent: in the `201` acknowledgement, and in the `202` body
beside `probes`.

```json
{ "proposal_id": "…", "outcome": "stamped", "detail": "no_baseline" }
```

The first check that fails is the answer:

| Outcome | When |
|---|---|
| `unknown` | no such proposal for the site being registered, or not a site change. A proposal of another client, or of another site of this client, answers the same |
| `not_approved` | pending, rejected, or this release was withdrawn by the operator (`detail` says so) |
| `changed_since_import` | the digest rebuilt from the row is not the one sent. The digest names the site, so an import made before the row moved to its real domain answers this too |
| `not_production` | `release.target` is `preview` |
| `accepted_after_release` | recorded or accepted after `ready_at` |
| `already_stamped` / `released_elsewhere` | this contract, or another one, recorded it before |
| `page_unchanged` | its page has the same `content_digest` as in the last production release |
| `stamped` | recorded now. `detail` is absent when the page changed, else one of the labels below |

- A refused proposal never fails the registration. A malformed reference is a `400` and stores nothing.
- The client row and the stamps are one transaction. A `202` stamps too: the site is live either way.
- A repeat of a recorded handoff checks its proposals again and writes a missing stamp. It is
  judged by the comparison made the first time.
- A `409` stamps nothing. Neither does a different handoff with the stored one's `emitted_at`: it
  is answered without `improvements`, and a repeat of it then answers them.
- Labels in the `detail` of `stamped`:
  - `no_baseline`: no earlier production release is known, or the last one was withdrawn;
  - `last_release_not_earlier`: the last recorded production release did not go live before this one;
  - `operator_declared`: the proposal names no page, the page is new or was removed by this release, or
    the action does not show in page content (robots rules, redirects, canonical, sitemap, image alt text, speed);
  - `page_not_in_release`: this release has no such page and the one before is not known to have had it.
- A page the release does not have is not measured by its exit rate. A keyword still is.
- Paths are compared without a trailing slash, query or fragment, and percent-decoded.

`clients.config.last_production_release` holds the release later ones are compared with:
`{contractId, readyAt, routes, comparison, withdrawn?}`. Only a production release that went live
after the stored one replaces it. Withdrawing a release marks it `withdrawn` when it went live at or after
that release.

`analytics.project_id` is stored as the client's PostHog project when it has none. A different
stored project is kept, and `clients.config.analytics_mapping.status` says `conflict`; the client's
dashboard page shows it. `analytics.ingestion_host` is not stored and never queried.

### `GET /api/build-intelligence/improvement-proposals`

Accepted proposals of one client that wait for a release. Machine surface: `SEO_BOT_API_KEY` only.
It changes no row.

| Query | Default | Notes |
|---|---|---|
| `client_id` | required | the canonical client id (`client.id` of the handoff) |
| `limit` | 50 | 1 to 100 |
| `cursor` | none | `next_cursor` of the page before |

`200`: `{contract_digest, client_id, listed_at, proposals, next_cursor?}`, oldest acceptance first.
`proposals` are sealed `l9.improvement-proposal/v1` documents and can be empty. All sites of the client are
listed; `site` is the bare host each one is for, and only a release of that site can ship it. `400`
`{error, code:"invalid_request", detail}`; `404` `{error, code:"unknown_client"}`; `401` without the key.

A page can hold fewer proposals than `limit` while `next_cursor` is present: a proposal the
contract cannot express is left out, logged with its id and reason, and marked on the approvals page.

## 2. Client outcome report

Operator surface (`OPERATOR_API_KEY`, `src/api/security.ts`). Read-only.

### `GET /api/reports/clients/:clientId/outcome`

| Query | Default | Notes |
|---|---|---|
| `from` | `to − 7 days` | ISO-8601 |
| `to` | now | ISO-8601; period ≤ 92 days |
| `format` | `json` | `json` → `{report, markdown}`; `markdown` → `text/markdown` |

### `GET /api/reports/clients/:clientId/outcome/latest`

The most recent stored weekly snapshot (`{report, markdown, storedAt}`), or `404
no weekly outcome report stored yet`.

### Weekly job `reports:outcome-weekly`

Monday 07:00 UTC, client-scoped fan-out, zero tokens. Snapshots the closed ISO week
(Mon 00:00 → Mon 00:00 UTC) into `job_executions` (`job_name = reports:outcome-snapshot`,
report in `metadata`). One snapshot per client and week.

The job also runs at 07:00 on the other days, only to repair that snapshot: a section that
failed to load (the PostHog query failed, or migration 0007 is missing) is filled in once it
loads. These runs create no report, change no section that loaded, write nothing to the snapshot
when nothing failed or recovered, send nothing and call no paid provider.

### Report schema `l9.seo-bot.outcome-report.v1`

Every section is `{source, status: "ok" | "no_data", note?, data}`. Nothing is estimated:
a missing value is `null`, and a section without stored observations is `no_data` with a
reason.

| Section | Source | Content |
|---|---|---|
| `rankings` | `serp_rankings` | per keyword: latest position, start position (last check before the period, else first in it), `delta` (positive = up), status `ranking` / `not_in_results` / `no_data`; tracked keywords with no check are listed as `no_data`. These cover the client's primary search market, named in `location`; `otherMarkets` lists its other declared markets, each compared with itself |
| `coreWebVitals` | `web_vitals` | latest LCP/INP (ms) and CLS per URL × scope (page or whole site) × source × device, with the last pre-period measurement of the same. `percentile` is 75 for real visits and null for a lab run, whose responsiveness is `tbtMs`, never INP. A provider that failed or had no data is not a measurement |
| `aiCitations` | `aeo_citations` | checks, cited count, rate, per-platform split, per-query rows |
| `searchConsole` | `search_console_daily` | clicks, impressions, CTR and impression-weighted position for the latest finalized days, as many as the period has, with their dates; the same number of days before them only when every day of both windows is stored; top 10 pages and queries |
| `referringDomains` | `referring_domain_snapshots` | latest snapshot in the period, change since the last one before it (else the first in it), up to 26 snapshots of history |
| `leads` | PostHog `lead_form_submitted`, read when the report is built | `formSubmitAttempts`, `pageviews`, `host`. Submit attempts seen in the browser, not leads received. `no_data` when no project is mapped, no query key is set, the query failed, or the host sent no event in the period |
| `spend` | `llm_usage` | LLM USD by module; third-party API costs (DataForSEO, PageSpeed) are not metered per client |

Lead form attempts count only the canonical event (the site also sends the legacy alias
`form_submit` for the same submit) and only events whose `$host` is the client's domain, its
`www.` form or an alias its site spec declares, so clients that share a PostHog project are never mixed.

Apply migrations 0007 and 0008 with this version. Without 0007 only the `searchConsole` and
`referringDomains` sections are `no_data`, with a note naming the migration.

Apply migrations 0009 and 0010 before deploying this version. 0010 adds the `local_visibility`
table, which every ranking check writes to. Of 0009, ranking checks write its columns and the
attribution of experiments reads its view. It rebuilds `reporting.mv_weekly_keyword_movements`
and keeps the grants of the reporting roles. Old rows are not changed.

Apply migrations 0012 and 0013 before deploying the version that adds the sections below. The
engagement pull and link discovery write their columns. Old rows are kept as they are.

Before applying 0008, check that no one added its columns by hand with another type, which
`IF NOT EXISTS` would accept silently (read-only):

```bash
DATABASE_URL=... npx tsx scripts/intelligence/verify-invariants.ts --only=SCHEMA-01
```

Exit 0 means go ahead. Exit 1 lists each wrong column with its actual and expected type: fix the
type first (the columns hold only governed-memory bookkeeping), then migrate. The same check runs
with the whole pack after every migration.

Sections added with [ADR-0028](../../adr/ADR-0028-growth-findings-and-their-limits.md). A snapshot
stored before them has none of the four:

| Section | Holds |
|---|---|
| `engagement` | days read out of the period's days, top pages, visits and visits with an action by channel and by device |
| `funnel` | `steps`, each `observed`, `no_data` or `not_connected`. `confirmed_leads`, `qualified_leads` and `revenue` are `not_connected` with a `null` value |
| `links` | links seen on other sites' pages: live, new, lost, to another page than meant, not readable; and drafts prepared |
| `changes` | proposals waiting for approval or release, released, being measured, and the verdicts of the last four weeks |

The job `reports:weekly-summary` (Friday 08:00, New York time) mails the same report's figures to
`OPERATOR_EMAIL`. It uses no model.

## 3. Search measurement jobs

`src/modules/search-measurement/`. Both use no tokens, are not on the on-demand trigger list, and do
nothing for a client whose switch in `clients.config.discoverability.capabilities` is not exactly
`true`. The free Search Console job is scheduled. The paid snapshot ships `enabled: false` in
`src/core/scheduler.ts`.

| Job | Cron (`BOT_TIMEZONE`, New York) | Capability | Cost | Stores |
|---|---|---|---|---|
| `serp:pull-search-console` | daily 11:00 | `search_performance` | free | `search_console_daily`: one row per client, property, day, dimension (`total`, `page`, `query`) and key |
| `links:snapshot-referring-domains` | Sunday 12:00 | `referring_domains` | about $0.024 per client and week | `referring_domain_snapshots`: one row per client, domain and day |

Search Console:

- Access is the consent of one Google user per client, for `webmasters.readonly` only
  ([ADR-0030](../../adr/ADR-0030-search-console-is-read-by-consent.md)). The operation
  `search-console-link` prints the link. Google answers to `GET /google/search-console/consent`,
  which keeps the consent only when its user can see the client's property, and then queues the
  first run. The refresh token is stored sealed, per client, in `search_console_grants`.
- When a consent no longer works, the job fails with `unauthorized` or `forbidden` and an alert is
  sent, again each week until a new link was used. `not_configured` is a fault of the OAuth client or
  of its project, which no new consent repairs.
- A client without a consent is read with `GOOGLE_SERVICE_ACCOUNT_JSON`, if the service account is
  a user of the property.
- The property is `discoverability.search_console_property`, else the site spec's, else
  `https://<origin>/`. For a domain property set `sc-domain:<domain>`.
- The property's host must be the client's domain, its `www.` form or an alias its site spec
  declares, compared whole. Anything else fails the job with `property_refused` before Google is
  called, because one Google user or service account can see several clients' properties. An alias that is another
  registered client's domain is refused too.
- Only finalized data is stored, 2-3 days late. Each run looks back 28 days and fetches only
  the days not stored yet, so a late or failed day is picked up by a later run. A day without
  data has no row; it is never stored as 0.
- A refusal fails the job with a typed `SearchConsoleError` (`unauthorized`, `forbidden`,
  `rate_limited`, …) that names the HTTP status and Google's reason, never the credential.

Referring domains:

- Every call is reserved in the spend ledger against the client's existing weekly and monthly
  ceilings before it is sent. A refused reservation fails the job and sends nothing.
- A snapshot less than 6 days old is not bought again, whatever retries or repeats the job.
- A profile with every value 0 is stored only when the DataForSEO client marks it as observed;
  otherwise it may be a reply without data. A failed task stores nothing. A missing backlink
  count is stored as null.

To activate Search Console for a client: run the operation `search-performance` with the client's
property, then `search-console-link`, and open the link. To activate the paid
snapshot: set `referring_domains` on the client, then set `enabled: true` on the job and deploy.

The stored days also feed three findings of the intelligence plane and the measurement of their
fixes ([ADR-0028](../../adr/ADR-0028-growth-findings-and-their-limits.md)).
