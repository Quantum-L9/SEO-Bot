# Operator Runbook

This document explains how to operate, maintain, and troubleshoot the L9 SEO Bot in production.

Developer / agent tooling (Biome CI + Cursor plugin) is not an ops procedure.
See `docs/runbooks/BIOME_INSTANTIATION.md`.

## Daily Operations

The Bot is designed to be fully autonomous. Daily operations primarily consist of reviewing the weekly Friday report and approving/rejecting queued actions.

### 1. Adding a New Client

When a new Astro site is deployed, onboard it to the SEO Bot:

```bash
# SSH into the Hetzner VPS
ssh root@your-vps-ip
cd l9-seo-bot

# Run the interactive onboarding script
docker compose exec l9-seo-bot pnpm add-client
```

You will be prompted for the domain, PostHog project ID, target keywords, and industry. The Bot will automatically begin monitoring the site on its next scheduled cron cycle.

#### On C2: add a client, or turn on its Search Console job

The script above is not in the released image. On C2, dispatch [Release Operation](https://github.com/Quantum-L9/l9-deploy/actions/workflows/release-operation.yml) in l9-deploy with environment `production`, the Deploy Dispatch run that deployed the running release, and the plan digest from that run's summary.

| `operation` | `parameters` |
| --- | --- |
| `client-add` | `{"domain": "example.com", "name": "Example", "industry": "consulting"}` |
| `target-keywords` | `{"domain": "example.com", "priority": "high", "terms": "roof repair, metal roofing", "confirm": "no"}` |
| `search-performance` | `{"domain": "example.com", "state": "on", "property": "sc-domain:example.com"}` |
| `advertising` | `{"domain": "example.com", "state": "on", "tenant_ref": "example"}` |

- `client-add` is for a site that Website-Bot has not released. A handoff adds its own client. An added client costs nothing: it has no search terms, so only the free jobs run for it.
- `target-keywords` starts the paid lookups, from the next scheduled run and inside the spend limits. Without `"confirm": "yes"` it changes nothing and prints the terms, what they cost at most by day and month, and the limits. `none` needs no confirmation. The list replaces the one before it, and `none` stops them. `critical` and `high` terms also get the weekly competitor analysis. A site that Website-Bot has released is refused, because its terms come with the handoff.
- `property` is the name Search Console shows: `sc-domain:example.com` for a domain property, `https://www.example.com/` for a URL prefix. `current` keeps the stored one.
- The daily job runs at 11:00 New York time. It needs `GOOGLE_SERVICE_ACCOUNT_JSON`, and that account must be a user of the property.
- `advertising` lets Advertising-Bot ask about this client under the name `tenant_ref`, and deliver paid results for it. One name is one client. See [docs/api/advertising.md](docs/api/advertising.md).

#### When a site gets its real domain

A site released by Website-Bot on a `*.vercel.app` address has one client row under that address. The first **production** release that names the real domain moves that row to it. Id, history, proposals, PostHog mapping and your own settings stay, and no paid first check is bought again. The log line is `Site moved from its provisional address to its real one`; `former_addresses` in the client's config records the old address and the time.

- Import accepted proposals again after the move. An import made before it answers `changed_since_import`, and the proposal stays on the waiting list.
- A production release that names a `*.vercel.app` address of the same Vercel project counts for the row on the real domain, which keeps it. This covers late retries and a release sent before the domain served it.
- A release of the real domain that is older than the last production release registered is answered as superseded.
- A preview never changes the row of the live site.

The row does **not** move, and the real domain gets a row of its own with its own paid first checks, when any of these holds:

- the release is a preview;
- the repository, the Vercel project or the client is not the one stored;
- the `*.vercel.app` row is inactive, or the client has two of them with a production release for that repository;
- the site moves from one real domain to another.

If the real domain already has a row, nothing moves and both rows stay. Two active rows for one site are both monitored by paid schedules. No route or dashboard button deactivates a client: set `active` to false on the leftover row in the database.

### 2. Client Site Integration

For the Bot to collect Behavior Intelligence and Web Vitals, you MUST add the tracking snippet to the client's Astro site.

1. Open `client-snippets/posthog-tracking.html`.
2. Replace `__POSTHOG_HOST__` with your VPS IP or domain (e.g., `https://analytics.youragency.com`).
3. Replace `__POSTHOG_PROJECT_KEY__` with the specific client's PostHog API key.
4. Paste the snippet into the `<head>` of the Astro site's `BaseLayout.astro`.

### 3. Viewing the Dashboard

Open `/dashboard`, on C2 `https://seo-bot.quantumaipartners.com/dashboard`. The browser asks for a login: any user name, and `OPERATOR_API_KEY` as the password. It shows each client's rankings, what waits for approval, what the bot concluded, and what paid calls cost today.

The same data comes from the API, with the same key:

```bash
# Check system health
curl http://localhost:3100/health

# List all active clients
curl -H "Authorization: Bearer $OPERATOR_API_KEY" http://localhost:3100/api/clients

# Get detailed weekly report for a specific client
curl -H "Authorization: Bearer $OPERATOR_API_KEY" http://localhost:3100/api/clients/<client-id>/report
```

## Manual Overrides

If you need to force the Bot to run a specific module out-of-schedule (e.g., you just launched a major site update and want to check vitals immediately):

```bash
curl -X POST http://localhost:3100/api/clients/<client-id>/trigger \
  -H "Authorization: Bearer $OPERATOR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"module": "vitals:check-all-sources"}'
```

Valid modules (the `TRIGGERABLE_JOBS` allow-list in `src/core/scheduler.ts`, shared with the intelligence plane's action planner): `serp:check-rankings`, `serp:competitor-analysis`, `serp:generate-surpass-plan`, `vitals:check-all-sources`, `aeo:check-citations`, `aeo:optimize-faqs`, `links:discover-prospects`, `links:process-outreach`, `behavior:pull-engagement`, `behavior:generate-insights`.

`serp:execute-surpass-plans` is deliberately absent and ships disabled. It only records each surpass action as a proposal on `/dashboard/approvals`; it writes to no site, repository or deployment. Website-Bot owns site changes (AGENTS §9, ADR-0021).

### Improvement proposals: from accepted to measured

`/dashboard/approvals` shows three lists:

1. **Pending Approvals.** *Accept for the next release* puts a proposal on the list Website-Bot can import. Nothing changes on the site.
2. **Accepted, waiting for release.** Website-Bot imports these with `import-improvements.ts`; the change itself is an edit of the site specification. *Withdraw acceptance* returns one to the pending list, and an import made before that no longer counts. A red line says why a proposal cannot be imported; reject it or have it proposed again.
3. **Released, being measured.** A production release that named the proposal was registered. `no_baseline` means there was no earlier production release to compare the page with. `operator_declared` means the page content cannot show the change (a new or removed page, a redirect, robots rules, loading speed), so your word is the only evidence. `page_not_in_release` means the release has no page at the address the proposal names, and the release before had none either: check the address. `last_release_not_earlier` means a release that went live no earlier is already recorded, so the page was not compared.

**After a rollback, press *Release withdrawn*.** SEO-Bot cannot see a rollback. The button stops the measurement of every proposal in that release and returns them to the waiting list. It is refused once the release has a verdict. The same release cannot claim those proposals again; the next one can. If the rollback also undid later releases that named proposals, press the button for each of them.

What registration answered for each proposal is in the log line `Named proposals checked`; the answers are listed in `docs/api/handoff-and-outcome-report.md`.

### Page rates before and after this version

Exit rate, bounce rate and time on page are read from PostHog's session data since the release that added bot-interop 1.10.0. Before it, every page got an exit rate of 0 that nobody had measured. Those rows stay in `page_engagement`. Page experiments ignore every row older than the client's first exit rate above 0, so a page change released in the first two weeks after the upgrade can end `inconclusive`. Averages over older rows, such as the exit-rate columns of `reporting.portfolio_benchmarks`, are too low for those months.

Since migration `0012_engagement_days`, a row is one page on one complete UTC day (`measured_on`), and reading a day again corrects it. The job reads yesterday, plus any of the six days before it that no run has read. A PostHog query that fails now fails the job and stores nothing of that day, so repeated failures show up as a `job_failure_cluster` finding. Each day read leaves a `job_executions` row named `behavior:pull-engagement:coverage` with the number of pages and whether the day was cut at 1,000 rows; a day without one was not read, which is not the same as a day without visitors. `avg_time_on_page` is the mean length of the whole visits that included the page. PostHog has no time spent on one page.

**Link prospects.** `links:discover-prospects` (weekly) reads prospects' pages for links to the client, then looks for new sites. Per client and run it makes at most three competitor lookups and one lookup of the client's own links on the spend ledger, at most 20 fast model calls, and Hunter lookups under a cap of 25 a day for all clients together. `links:process-outreach` prepares at most five drafts a week per client and sends none. To keep a site or an address from ever being drafted for, add it to `clients.config.outreach.suppressed`, for example `["no-thanks.example", "editor@mag.example"]`. A re-registration keeps that key.

## Reporting SQL Plane

Cross-client and cross-module questions go through the named-query gateway, not a database connection.

```bash
# What can I ask?
curl -s http://localhost:3100/api/reporting/views \
  -H "Authorization: Bearer $OPERATOR_API_KEY" | jq '.views[].name'

# Which keywords lost ground this week, worst first?
curl -s -X POST http://localhost:3100/api/reporting/query \
  -H "Authorization: Bearer $OPERATOR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"view":"keyword_drops_7d","filters":{"min_delta":10},"limit":25}' | jq

# Which pages are both slow and losing visitors?
curl -s -X POST http://localhost:3100/api/reporting/query \
  -H "Authorization: Bearer $OPERATOR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"view":"page_experience_risks","filters":{"risk_level":["critical","high"]}}' | jq

# What is waiting on my approval?
curl -s -X POST http://localhost:3100/api/reporting/query \
  -H "Authorization: Bearer $OPERATOR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"view":"pending_approvals"}' | jq
```

`truncated: true` in the response means the page was exactly full — raise `limit` (up to the view's `maxLimit`) rather than assuming you saw everything.

### First-time setup (once, after migration 0002 applies)

Direct `psql` access for an operator is provisioned separately from the application role. The migration creates no roles and embeds no passwords.

```bash
psql "$SUPERUSER_DATABASE_URL" \
  -v ON_ERROR_STOP=1 \
  -v db_name="$(psql "$DATABASE_URL" -Atc 'select current_database()')" \
  -v human_password="$(openssl rand -base64 24)" \
  -v agent_password="$(openssl rand -base64 24)" \
  -v benchmark_password="$(openssl rand -base64 24)" \
  -f scripts/reporting/provision-roles.sql
```

Store the generated passwords in the secrets plane. The script prints a grant summary at the end: **`public_grants` must be 0 for every role** — a non-zero value means a reporting role can reach `public.clients`, which holds `posthog_api_key`.

### Stale reporting numbers

The portfolio views (monthly spend, monthly citation rate, weekly keyword movements) are materialized and refreshed every 6 hours.

```bash
curl -s http://localhost:3100/api/reporting/refresh-status \
  -H "Authorization: Bearer $OPERATOR_API_KEY" | jq
```

A high `ageSeconds` or `status: "error"` means that snapshot is stale. The refresh job throws on failure, so it also appears in `job_executions` and the bot's own `job_failure_cluster` signal.

## Intelligence Plane

The bot runs its own daily triage per client at 07:30 — after the overnight collection jobs — and records what it concluded. Nothing here writes to a client site; proposals go through the same execution policy and approval queue as everything else.

```sql
-- What did the bot conclude, and why?
SELECT d.created_at, d.decision_type, d.decision, d.rationale, d.requires_approval
FROM intelligence_decisions d
WHERE d.client_id = '<client-id>'
ORDER BY d.created_at DESC
LIMIT 20;

> Most of what follows is now on **`/dashboard/intelligence`** (contract C4) —
> open work by score, the last seven days of decisions with their rationale,
> windows still counting down, and measured outcomes with snapshot age inline.
> Reach for psql when you need a shape the page does not have.

-- What is it currently prioritizing?
-- `status` transitions now (contract C3): open → actioned when a proposal is
-- logged, → resolved when a linked experiment measures `improved`, → expired
-- when it ages out without recurring. A refuted or flat remedy sends an
-- opportunity back to `open`, so this really is live work rather than history.
SELECT opportunity_type, title, score, status, target_url, target_keyword, created_at
FROM intelligence_opportunities
WHERE client_id = '<client-id>'
  AND status IN ('open', 'actioned')
ORDER BY score DESC;

-- What did the bot conclude actually worked, and what did it have to reopen?
SELECT status, count(*)
FROM intelligence_opportunities
WHERE client_id = '<client-id>'
GROUP BY status;

-- Approved actions that have not taken effect. Waiting is normal here: a site
-- change stays until Website-Bot releases it, which can take weeks, and outreach
-- stays for good, because nothing in SEO-Bot sends it.
-- Two things are NOT normal for longer than an hour, and either means
-- intel:lifecycle-sweep is not running or is failing on the row (see its log):
--   * a `release` that is filled in, dated between created_at and now;
--   * no `follow_up`, when INTELLIGENCE_MODE routes the job and nothing holds it.
--     A paid job waits while DAILY_SPEND_CAP=0, and outreach waits while its
--     routing flag is off; both are normal. `covered` is normal too:
--     another action of this client already queued the same job that day.
SELECT id, action, risk_level, created_at, approved_at,
       metadata -> 'release'                    AS release,
       metadata -> 'follow_up'                  AS follow_up,
       metadata ->> 'measurement_deferred_at'   AS last_failed_at
FROM action_log
WHERE client_id = '<client-id>'
  AND status = 'approved'
  AND executed_at IS NULL
ORDER BY approved_at;

-- Did the changes actually work?
SELECT target_metric, entity_id, status, result
FROM intelligence_experiments
WHERE client_id = '<client-id>' AND status IN ('measured', 'inconclusive')
ORDER BY created_at DESC;
```

### Pausing a client's autonomous actions

The pause switch is operator-owned and survives every policy refresh:

```sql
INSERT INTO intelligence_policy_state (client_id, autonomous_actions_paused, pause_reason)
VALUES ('<client-id>', true, 'site migration in progress')
ON CONFLICT (client_id) DO UPDATE
  SET autonomous_actions_paused = true,
      pause_reason = EXCLUDED.pause_reason,
      updated_at = now();
```

While paused, the bot keeps observing and measuring, and keeps surfacing repeated job failures and budget pressure — those are never silenced, because they are the conditions under which the rest of its data stops being trustworthy. Set `autonomous_actions_paused = false` to resume.

To stop the plane spending tokens entirely, unset `INTELLIGENCE_LLM_PLANNING_ENABLED`. Every other job is deterministic, so the bot keeps observing, deciding, and measuring; proposals simply keep the action their static template chose.

To slow the plane globally instead, lower `INTELLIGENCE_MAX_ACTIONS_PER_RUN` (0 stops proposals entirely, leaving observation and measurement running) or raise `INTELLIGENCE_MIN_OPPORTUNITY_SCORE`.

### Turn every paid provider call off

```bash
# In the SEO-Bot Infisical project (or your local env file), then restart
DAILY_SPEND_CAP=0
./scripts/deploy.sh restart
```

**Before 2026-12-23 a literal `0` meant "no cap". It now means "off".** Blank or
unset is still "no cap". If a deployment holds `0` to mean unlimited, make it blank
before upgrading.

At `0`, no request goes to DataForSEO, DeepSeek, the LLM router, Perplexity or
Hunter:

- **Scheduled jobs** that can reach one are skipped whole and recorded as
  completed. Each logs one line per client: `Job skipped: paid provider calls are
  off (DAILY_SPEND_CAP=0)`. The list is `PAID_JOBS` in `src/core/paid-calls.ts`.
  Manual triggers are skipped too.
- **Website builds are refused.** Website-Bot's landscape, blueprint and content
  requests get an error that names the setting. No site can be built while it is 0.

At startup the bot logs `DAILY_SPEND_CAP=0: paid provider calls are off`. Look for
that line to confirm the switch took effect.

Still running at `0`, because they are free or self-hosted: PageSpeed and CrUX,
PostHog, the discoverability checks, and email and Telegram notifications.

Hunter is not on the spend ledger. It sells credits by the month and names no price per call, so
a cap **above** 0 does not cover it. The bot asks it at most 25 times a day, for all clients
together; `0` or removing `HUNTER_API_KEY` stops it.

A Perplexity call is reserved at 0.05 USD and then counted at the cost its reply names, which
Perplexity calls an estimate. When a limit is reached, the citation check sends no further
question; those left are recorded as unobserved, never as "not cited".

### A scheduled job stopped on a spend limit

`serp:check-rankings`, `serp:competitor-analysis`, `links:discover-prospects` and
`serp:discoverability-rank-monitor` reserve every DataForSEO call on the spend
ledger. When a limit refuses a call, the job stops, is not retried, and is
recorded as failed with the limit's name:

```sql
SELECT job_name, client_id, completed_at, error
FROM job_executions
WHERE status = 'failed' AND error LIKE '%Job stopped:%'
ORDER BY completed_at DESC;
```

The limits are `DEFAULT_CLIENT_WEEKLY_CEILING`, `DEFAULT_CLIENT_MONTHLY_BUDGET`,
`GLOBAL_MONTHLY_HARD_CEILING` and `DAILY_SPEND_CAP`. The per-client ones hold for the site as a
whole: its AI calls are recorded under its database id, its builds and DataForSEO jobs under its
`canonicalClientId`, and every call counts both. When the database cannot say which ids a site has,
the call is refused (`SPEND_LEDGER_IO_ERROR`). Work done before the refusal is kept, and the job runs again at its next scheduled time.

One job's spend for a week reads from
`GET /api/build-intelligence/build-spend?client_id=<id>&build_id=scheduled:<job>:<year>-W<week>`.
`<id>` is the client's `config.canonicalClientId`, or its database id when it has none.

### Which pages lack links, and are search engines told

```bash
curl -H "Authorization: Bearer $OPERATOR_API_KEY" \
  https://<seo-bot-host>/api/clients/<client-id>/search-readiness
```

`internal_links` is the last live check of the site (`vitals:verify-discoverability`, twice a day
for a client whose `verify` capability is on). `repairs` names the page to edit, the links it should
gain and its dead links; each edit becomes one proposal. A page that did not answer, was cut off or
came back nearly empty makes `complete` false, and nothing is proposed. A graph older than the
client's last release proposes nothing either. `unchecked_links` are paths outside the site spec
of which the check cannot say whether they answer: robots.txt closes them, the server failed, or the
limit of 20 requests was reached. Every check is kept, with what closed and what opened since the
last one that read every page:

```sql
SELECT started_at, metadata->'change' FROM job_executions
WHERE job_name = 'vitals:verify-discoverability:links' AND client_id = '<client-id>'
ORDER BY started_at DESC LIMIT 10;
```

`mechanisms` lists IndexNow, Bing and Google. `activated.blocked_by` names each setting that stops a
live submission. The job also refuses a site that fails its checks, and a Search Console property
that is not the client's; those are judged when it runs. `independently_verified` is always `unknown`: an accepted submission does not show
that a page was indexed.

### The approval queue is filling up

Fingerprint suppression (`INTELLIGENCE_SIGNAL_COOLDOWN_DAYS`, default 7) should stop an unchanged problem regenerating every cycle. If the queue is still growing:

1. `SELECT signal_type, count(*) FROM intelligence_signals WHERE client_id = '<id>' AND observed_at > now() - interval '7 days' GROUP BY 1 ORDER BY 2 DESC;` — one extractor firing constantly usually means a genuine unfixed problem, not a bug.
2. Raise `INTELLIGENCE_MIN_OPPORTUNITY_SCORE` to be more selective.
3. Lower `INTELLIGENCE_MAX_ACTIONS_PER_RUN` to bound the per-run volume.

## Intelligence Plane — Staged Cutover

Installing the plane and enabling it are two decisions. `INTELLIGENCE_MODE` is
the second one: a ladder where each rung is a superset of the one before, raised
one step at a time and lowered in one step.

**Rollback at any point is one environment variable plus a restart.** No code
change, no migration, no data loss:

```bash
# In the SEO-Bot Infisical project (or your local env file); the bot re-hydrates on restart
INTELLIGENCE_MODE=off
./scripts/deploy.sh restart
```

### The ladder

| Mode | The plane may | It may not |
|---|---|---|
| `off` | nothing — installed and inert | anything |
| `observe` | record signals and opportunities | propose, queue, or spend |
| `recommend` | write proposals and decisions | queue any job |
| `route_safe` | queue non-outreach follow-up jobs | reach a model; send outreach |
| `route_llm` | rank remedies a pack already permits | author an action; send outreach |
| `full` | everything on the ladder | **still not** outreach or site mutation |

Two capabilities are **outside** the ladder, each behind its own flag, because
both are irreversible and neither should follow from a mode name:

| Flag | Grants | Also requires |
|---|---|---|
| `INTELLIGENCE_ALLOW_OUTREACH_ROUTING` | queueing `links:process-outreach` | `route_safe` or above |
| `INTELLIGENCE_ALLOW_SITE_MUTATION` | queueing jobs classed as site-mutating; none exists today | `route_safe` or above, plus the job being on `TRIGGERABLE_JOBS` — `serp:execute-surpass-plans` is not |

`INTELLIGENCE_LLM_PLANNING_ENABLED` remains decisive at every mode: unset or
`false` stops all token spend, and raising the mode never re-enables it.

### Network exposure

Postgres, Redis and ClickHouse bind to `127.0.0.1` and are **not** reachable
from outside the host. Containers talk to each other over the `l9-network`
bridge and do not use the published ports, so nothing internal depends on this.

Two consequences worth knowing before you need them:

- **Remote `psql` needs a tunnel.** `ssh -L 5432:127.0.0.1:5432 <host>`, then
  connect to `localhost:5432` as usual. The same pattern works for Redis (6379)
  and ClickHouse (8123).
- **Restoring a backup from your laptop** goes through that tunnel too, or run
  the restore on the host.

Ports `3100` (bot API and dashboard) and `8000` (PostHog) stay published: they
are the operator-facing surfaces, they authenticate, and they belong behind your
reverse proxy. `OPERATOR_API_KEY` and `DASHBOARD_ALLOWED_ORIGINS` are what guard
them — loopback-binding them instead would take the product down rather than
harden it.

### Deploying the substrate (mode stays off)

The update path backs up, migrates, and only then starts the new bot, so a
failed migration aborts with the old container still serving:

```bash
./scripts/deploy.sh update
curl -s http://localhost:3100/health
```

Verify the plane is installed and inert before raising the mode:

```sql
-- The tables exist and are empty. Nothing has run.
SELECT count(*) FROM intelligence_runs;
```

### Phase 1 — observe

```bash
# Infisical (or your local env file)
INTELLIGENCE_MODE=observe
INTELLIGENCE_LLM_PLANNING_ENABLED=false
INTELLIGENCE_ALLOW_OUTREACH_ROUTING=false
INTELLIGENCE_ALLOW_SITE_MUTATION=false
SITE_DEPLOY_DRY_RUN=true
```

Restart, then let the 07:30 triage run once per client. The plane's jobs are
scheduled, not manually triggerable — `intel:*` is deliberately absent from
`TRIGGERABLE_JOBS`, because that list is shared with the action planner and a
triage job on it could target itself.

What you should see after the first pass:

```sql
-- Runs completed, zero tokens spent.
SELECT run_type, status, llm_used, started_at, completed_at
FROM intelligence_runs ORDER BY started_at DESC LIMIT 10;

-- Signals and opportunities recorded.
SELECT signal_type, severity, count(*) FROM intelligence_signals
WHERE client_id = '<client-id>' GROUP BY 1, 2;

SELECT opportunity_type, status, score, title FROM intelligence_opportunities
WHERE client_id = '<client-id>' ORDER BY score DESC LIMIT 10;
```

And what must be **empty** — this is the check that proves the gate holds:

```sql
-- No proposals, no decisions, no measurement windows, nothing executed.
SELECT count(*) FROM intelligence_decisions WHERE client_id = '<client-id>';
SELECT count(*) FROM action_log
WHERE client_id = '<client-id>' AND triggered_by LIKE 'intelligence:%';
```

Both must be `0`. If either is non-zero in `observe`, stop and investigate
before raising the mode — the gate is the thing being tested at this stage, not
the bot's judgment.

Read what the bot concluded at `/dashboard/intelligence`. Stay here until the
opportunities it surfaces look like problems you agree are problems.

### Phase 2 — recommend

```bash
INTELLIGENCE_MODE=recommend
```

Proposals and decisions now appear; nothing is queued. Every withheld action is
recorded as awaiting approval, never as executed, so `action_log` distinguishes
"the bot chose not to" from "the rollout gate withheld it":

```sql
SELECT module, action, status, risk_level, created_at FROM action_log
WHERE client_id = '<client-id>' AND triggered_by LIKE 'intelligence:%'
ORDER BY created_at DESC LIMIT 10;
```

No row should read `auto_executed`. `action_log` records the decision's outcome
but not its reasoning, so the "why" is on the decision row, prefixed
`Withheld by rollout gate:`:

```sql
SELECT d.created_at,
       d.decision_type,
       d.policy_basis -> 'execution_policy' ->> 'reason' AS execution_reason
FROM intelligence_decisions d
WHERE d.client_id = '<client-id>'
ORDER BY d.created_at DESC
LIMIT 10;
```

A finding whose remedy was already released, measured and did not work gets `escalate_to_operator`
with the blocker `remedy_failed_before`, and no proposal. The rationale holds the earlier result. What
to try instead is a person's decision; the finding stays open.

```sql
SELECT created_at, decision_type, rationale FROM intelligence_decisions
WHERE client_id = '<client-id>' AND policy_basis -> 'blockers' ? 'remedy_failed_before'
ORDER BY created_at DESC LIMIT 10;
```

### Phase 3 — route safe jobs

```bash
INTELLIGENCE_MODE=route_safe
```

Proposals now queue the follow-up jobs that prepare them. Every proposal is still
recorded as awaiting approval: SEO-Bot changes no site, so nothing here executes
one. `links:process-outreach` is still blocked, and blocked visibly — a log
line naming the job and the flag, not a silent skip.

A measurement window opens when Website-Bot releases an approved proposal, dated
from that release. Wait for at least one full window
(`INTELLIGENCE_MEASUREMENT_DAYS`, default 28) before going further. The point of this phase is to find out whether
the bot's remedies actually work, and that answer does not exist sooner:

```sql
-- The verdict lives in `result`, not in a column of its own; `status` moves off
-- 'measuring' once a window has been judged.
SELECT e.target_metric,
       e.status,
       e.result ->> 'verdict'   AS verdict,
       e.result ->> 'learnings' AS learnings,
       e.measurement_end
FROM intelligence_experiments e
WHERE e.client_id = '<client-id>'
  AND e.status <> 'measuring'
ORDER BY e.measurement_end DESC;
```

### Phase 4 — LLM planning

```bash
INTELLIGENCE_MODE=route_llm
INTELLIGENCE_LLM_PLANNING_ENABLED=true
```

The model ranks remedies the evidence pack already permits; it cannot author an
action. Watch spend against the job's budget for a week before proceeding.

### Phase 5 — limited autonomy

Only after Phase 3 has produced measured outcomes you trust:

```bash
INTELLIGENCE_ALLOW_OUTREACH_ROUTING=true
```

An outreach proposal still waits on `/dashboard/approvals`. The flag lets the
lifecycle sweep queue `links:process-outreach` once an operator approves it. The
job drafts pitches and sends no email.

Leave these as they are. SEO-Bot has no site-source write path to enable
(AGENTS §9, ADR-0021): neither value switches a write on, and
`SITE_DEPLOY_DRY_RUN` no longer switches anything:

```bash
INTELLIGENCE_ALLOW_SITE_MUTATION=false
SITE_DEPLOY_DRY_RUN=true
```

### After every phase — run the invariant pack

Each phase above ends by verifying what the database actually holds, not what
the logs said. The pack asks the questions a phase gate depends on: did every
run finish, did anything auto-execute outside the plane's vocabulary, was any
surpass proposal logged as executed, did any statistic get published below the
anonymity floor.

```bash
DATABASE_URL=postgres://... npx tsx scripts/intelligence/verify-invariants.ts
# or, from a checkout with the env already loaded:
npm run verify:intelligence
```

Every invariant is phrased so that **rows mean a violation** — there is no
expected count to interpret. Exit codes: `0` clean, `1` at least one violation,
`2` the pack itself could not run. A query that ERRORS is reported as a finding,
never as a pass: a check against a relation that does not exist must never read
as "nothing wrong".

The session is read-only twice over — every query is keyword-checked before it
is sent, and the connection sets `default_transaction_read_only`. It is safe to
run against production.

Add `--json` for machine-readable output, or `--only=INTEL-04` to re-run one
check after a fix. Each finding prints its id; `INTEL-04` and `INTEL-05` are the
approval-boundary checks, `INTEL-06` checks that surpass plans stayed proposals, and `REPORT-01`
and `REPORT-02` are the two levels of the k-anonymity floor.

**Do not advance a phase with an open finding.** A violation at any rung means
the rung below it was not doing what its gate claimed.

### Rolling back

In order, and safe to stop after any step.

1. **Lower the mode.** `INTELLIGENCE_MODE=off` plus a restart stops all plane
   activity. This is the fast path and needs no deploy.
2. **Revert the code.** The jobs and views disappear with the code that
   registers them. Rows already written stay and are simply not read.
3. **Do not drop the tables to roll back.** They are additive and harmless, and
   dropping them destroys the forensic record of what the bot concluded — which
   is exactly what you need to understand why you rolled back. Drop them only
   after exporting the rows, and only if the schema itself is the problem.

## Disaster Recovery & Troubleshooting

### Scenario A: Bot is burning too many tokens
1. Check current usage: `curl http://localhost:3100/api/token-budget`
2. The circuit breaker will automatically pause LLM calls at $5/day.
3. To lower the limit, set `DAILY_BUDGET_LIMIT=2.00` in Infisical and restart:
   `./scripts/deploy.sh restart`

### Scenario B: PostHog is using too much memory
ClickHouse can be memory-hungry. If the VPS crashes due to OOM (Out of Memory):
1. SSH into the VPS.
2. Run `docker stats` to confirm ClickHouse is the culprit.
3. Edit `docker-compose.yml` to add memory limits to the `clickhouse` service.
4. Restart the stack.
5. Consider upgrading to a Hetzner CX42 (8 vCPU / 16 GB RAM).

### Scenario C: Database Corruption
If PostgreSQL becomes corrupted:
1. Stop the stack: `./scripts/deploy.sh stop`
2. Restore from the latest automated backup:
   ```bash
   gunzip -c data/backups/l9_seo_bot_YYYYMMDD_HHMMSS.sql.gz | docker run -i --rm postgres:16-alpine psql -U l9admin -h your-vps-ip l9_seo_bot
   ```
3. Restart the stack.

## Maintenance

### Updating the Bot Code
When a new version of the L9 SEO Bot is pushed to GitHub:

```bash
cd l9-seo-bot
./scripts/deploy.sh update
```
This backs up the database, pulls the latest code, brings up Postgres and Redis, rebuilds the Node.js image, **runs migrations**, and only then restarts the Bot. PostHog and the database stay up throughout.

The migration step runs in a throwaway container built from the new image, so a failed migration aborts the update with the previous bot container still serving — rather than starting new code against a schema it does not match.

### Backing Up the Database
Backups are critical. Run a manual backup before any major update:

```bash
./scripts/deploy.sh backup
```
Backups are saved to `data/backups/` and the script automatically prunes backups older than 7 days.

## Environment Variable Reference

Runtime config is loaded from the environment / Infisical (see `src/core/secrets.ts`),
not from committed files. Names below match `src/core/config.ts` and `.env.example`.

| Variable | Required | Purpose |
|----------|----------|---------|
| `NODE_ENV` | Yes | `development` or `production` |
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `REDIS_URL` | Yes | Redis connection string for BullMQ |
| `OPENAI_API_KEY` | Yes | LLM strategic reasoning |
| `DATAFORSEO_LOGIN` | Yes | SERP tracking and competitor analysis |
| `DATAFORSEO_PASSWORD` | Yes | SERP tracking and competitor analysis |
| `SERP_MAX_KEYWORDS_PER_RUN` | No | Default `100` (1-1000). Keywords per client in one run of `serp:check-rankings` and of `serp:competitor-analysis`; over it, runs rotate from the least recently attempted, critical and high first; dropped keywords are named in a warning. A client with several declared markets makes no more checks: a quarter of each `serp:check-rankings` run rotates through the markets other than its primary one (ADR-0023). `SEARCH_MARKET_UNRESOLVED` means the client's declared geography names no place that can be searched from; the job then checks and pays nothing |
| `SERP_UNRANKED_COMPETITOR_KEYWORDS` | No | Default `0`, off (0-3). Opt-in paid work: how many keywords the weekly competitor analysis covers for a client with no critical or high keyword. About $0.052 per keyword per week in DataForSEO calls, plus LLM calls for its score and plan. Backlink scores need the DataForSEO Backlinks subscription; without it they are left out and an alert says so |
| `SERP_MAPS_KEYWORDS_PER_RUN` | No | Default `0`, off (0-100). Opt-in paid work: how many keywords per client each `serp:check-rankings` run also looks up on Google Maps, in rotation, at $0.002 each on the client's ledger. Skipped for a client whose market is a whole country. Results go to `local_visibility`, never to `serp_rankings` |
| `DAILY_SPEND_CAP` | In production | Blank = no daily cap; with `NODE_ENV=production` the bot then does not start. Above 0 = daily USD limit per client (LLM and DataForSEO). `0` = every paid provider call off; before 2026-12-23 it meant no cap. See "Turn every paid provider call off" |
| `AUTO_EXECUTE_THRESHOLD` | No | Default `high`. Highest risk level that runs without approval (`low`, `medium`, `high`). Only tightens: critical actions, outreach, publishing or rewriting content, deleting or merging pages, and disavowing links always need approval |
| `HUNTER_API_KEY` | No | Email extraction for link building |
| `POSTHOG_API_URL` | Yes | Self-hosted PostHog base URL (Query API) |
| `POSTHOG_PERSONAL_API_KEY` | Yes | Shared PostHog **personal** key (`phx_*`) for HogQL / Query API |
| `BEHAVIOR_INSIGHTS_SHARED_KEY_ENABLED` | No | Default off (`true`/`1` to enable). **Paid when on:** one LLM call per client and week for the behavior report of clients without a PostHog key of their own. Their free data pull runs either way, and a client with its own key gets the report either way, unless a release and not an operator filled in its PostHog project id. A skipped report logs one line naming this setting. `DAILY_SPEND_CAP=0` stops all of them |
| `NODE_AUTH_TOKEN` | Dev/agent | GitHub Packages token for `@quantum-l9/*` (see below) |
| `SMTP_HOST` | No | Notification delivery |
| `SMTP_USER` | No | Notification delivery |
| `SMTP_PASSWORD` | No | Notification delivery. Without it no e-mail is sent |
| `OPERATOR_EMAIL` | No | Who gets alerts and the weekly outcome report. Without it, and without Telegram, nobody does; the dashboard says so |
| `OPERATOR_CC_EMAIL` | No | Copied on each client's weekly report; gets it alone when the client has no `ownerEmail` |
| `TELEGRAM_BOT_TOKEN` | No | Emergency alerts |
| `TELEGRAM_CHAT_ID` | No | Emergency alerts |
| `OPERATOR_API_KEY` | Yes | Operator API/dashboard auth; also the operator audience on `/api/reporting/*` |
| `REPORTING_AGENT_API_KEY` | No | Opt-in agent audience for `/api/reporting/*` (masked projections only). Must differ from `OPERATOR_API_KEY` — startup fails if they match |
| `ADVERTISING_BOT_API_KEY` | No | Advertising-Bot's own key for `/api/advertising/*` and nothing else (ADR-0029). At least 32 characters and different from every other key, or startup fails. Unset, those routes answer 401 |
| `INTELLIGENCE_MODE` | No | Default `off`. Rollout ladder: `off` / `observe` / `recommend` / `route_safe` / `route_llm` / `full`. See **Intelligence Plane — Staged Cutover** |
| `INTELLIGENCE_ALLOW_OUTREACH_ROUTING` | No | Default off. Permits queueing `links:process-outreach`. Needs `route_safe`+ as well; no mode grants it alone. Only `true`/`1` enable |
| `INTELLIGENCE_ALLOW_SITE_MUTATION` | No | Default off. Permits queueing jobs classed as site-mutating; none exists today, because SEO-Bot writes to no site. Needs `route_safe`+ as well; `serp:execute-surpass-plans` is separately excluded from `TRIGGERABLE_JOBS`. Only `true`/`1` enable |
| `INTELLIGENCE_MIN_OPPORTUNITY_SCORE` | No | Default `20`. Minimum score eligible to become a proposal |
| `INTELLIGENCE_MAX_ACTIONS_PER_RUN` | No | Default `3`. Per-client proposal ceiling per run; `0` stops proposals, keeps observation |
| `INTELLIGENCE_SIGNAL_COOLDOWN_DAYS` | No | Default `7`. Fingerprint suppression window (CRITICAL findings are never suppressed) |
| `INTELLIGENCE_BASELINE_DAYS` | No | Default `14`. Attribution baseline window |
| `INTELLIGENCE_MEASUREMENT_DAYS` | No | Default `28`. Attribution measurement window |
| `INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS` | No | Default `30`. Age at which a non-recurring opportunity is marked `expired`. MUST exceed `INTELLIGENCE_SIGNAL_COOLDOWN_DAYS` — registration fails if it does not |
| `INTELLIGENCE_LLM_PLANNING_ENABLED` | No | Default off (`true`/`1` to enable). The plane's only token-spending step: ranks remedies for proposals awaiting approval. Off, every proposal keeps its deterministic template action |
| `INTELLIGENCE_SYNTHESIS_BATCH_SIZE` | No | Default `10`. Proposals per synthesis sweep sent for model ranking |

### Secrets model (PostHog + packages)

Keep credential planes separate (SEO-Bot#18 / #17):

| Credential | Home | Notes |
|---|---|---|
| Per-client PostHog **project** key (`phc_*`) | DB `clients.posthog_api_key` | Tracking snippet; never returned by operator API. Not needed to read a client: the shared key below is used |
| Per-client PostHog **personal** key (`phx_*`) | Same column when tenant has its own PostHog org | Query API override via `resolvePostHogQueryApiKey` |
| Shared `POSTHOG_PERSONAL_API_KEY` | Infisical + GitHub org/Actions secrets | Default Query API key for the shared self-hosted instance |
| `NODE_AUTH_TOKEN` (GitHub Packages) | Agent: AWS `openclaw-igorbot/github#token` → env; CI: `GITHUB_TOKEN` with `packages: read` | Not committed; see `scripts/ensure-npm-auth.sh` |

### Private npm packages (`@quantum-l9/*`)

```bash
# Preferred in governed agent environments (loads from AWS, never echoes the value):
source scripts/ensure-npm-auth.sh
npm ci --no-audit --no-fund --ignore-scripts
```

CI already sets `NODE_AUTH_TOKEN` from `secrets.GITHUB_TOKEN` (`permissions.packages: read`).
Do **not** ask humans for a second PAT when AWS `openclaw-igorbot/github#token` resolves.

## Infisical

Secrets hydrate via `bootstrapEnvironment()` (`src/core/boot.ts`) →
`src/core/secrets.ts` → `@quantum-l9/infisical-config`, before any configuration is
validated, on every entry point. See `adr/ADR-0009-infisical-secrets-plane.md` and its
2026-11-29 amendment.

**Bootstrap:** `INFISICAL_CLIENT_ID`, `INFISICAL_CLIENT_SECRET`, `INFISICAL_PROJECT_ID`
(+ optional `INFISICAL_ENV=prod`, `INFISICAL_SECRET_PATH`, and `INFISICAL_SITE_URL`, which
must be https).

**Boot requirements:**

- With the bootstrap set the secrets plane is **fail-closed**: a partial bootstrap, a
  failed login or fetch, or an http `INFISICAL_SITE_URL` stops the process with
  `InfisicalBootError (INFISICAL_BOOT_FAILED <failure>)`. The bot does not fall back to a
  local `.env`; in this mode only the `INFISICAL_*` lines of `.env` are read. With
  `INFISICAL_REQUIRED=true` (what `docker-compose.yml` sets) an absent bootstrap fails
  the same way, as `bootstrap_incomplete`.
- **Compose launch.** No secrets file lives in the checkout. The bot container receives
  only the bootstrap; `scripts/deploy.sh` reads it from the environment or the owner-only
  `/etc/l9/seo-bot/bootstrap.env` (`SEO_BOT_BOOTSTRAP_FILE`), and passes
  `POSTGRES_PASSWORD`, `CLICKHOUSE_PASSWORD` and `POSTHOG_SECRET_KEY` from Infisical to
  `docker compose` through the Infisical CLI, in memory only. See `DEPLOYMENT.md`.
- Configuration then validates the hydrated environment and exits naming every missing
  or invalid key. Required at boot: `DATABASE_URL`, `REDIS_URL`, `POSTHOG_API_URL`,
  `POSTHOG_PERSONAL_API_KEY`, `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD`,
  `PAGESPEED_API_KEY`, and with `L9_MEMORY_MODE=required` (the default) `L9_MEMORY_URL`
  and `L9_MEMORY_TOKEN`. `L9_MEMORY_URL` and `DEEPSEEK_BASE_URL` must be https (memory may
  use plain http on loopback only).
- Optional at boot: `OPENROUTER_API_KEY`, `PERPLEXITY_API_KEY` (the router modules and the
  AEO Perplexity observation fail when called, naming the key) and `DEEPSEEK_API_KEY`
  (build-intelligence preflight and producers refuse without it).
- A handoff's `env://NAME` credential reference resolves only `GITHUB_TOKEN`,
  `VERCEL_DEPLOY_HOOK` or a name listed in `SITE_CREDENTIAL_ENV_NAMES`.

| Surface | Source |
|---|---|
| GitHub Actions | Repo secrets `INFISICAL_*`. Only [`secrets-doctor.yml`](.github/workflows/secrets-doctor.yml) holds them: dispatch it after the client secret was changed. It proves the sign-in, that the identity sees this project only, and that Google accepts the service account |
| C2 (production) | None. l9-deploy reads the project with GitHub's own sign-in (OIDC) at each deployment and hands the container its settings, so a changed client secret does not affect it |
| Agents / local | AWS `openclaw-igorbot/infisical-seo-bot#client_id|client_secret|project_id` via `l9-aws-secrets` → export `INFISICAL_*` |
| Vault contents | SEO-Bot Infisical project only — **not** the Website-Bot project |

After creating or rotating the Infisical project in the UI, update Actions
`INFISICAL_PROJECT_ID` and the AWS secret `project_id` to match. Upsert secret
**names** that match app env vars (`POSTHOG_PERSONAL_API_KEY`, `DATABASE_URL`, …).
Caller-set Actions env still wins until you remove those keys from the workflow.
Bootstrap for vault hydration: `INFISICAL_CLIENT_ID`, `INFISICAL_CLIENT_SECRET`, `INFISICAL_PROJECT_ID`
(AWS `openclaw-igorbot/infisical-seo-bot#…`). Put shared `POSTHOG_PERSONAL_API_KEY` in the
SEO-Bot Infisical project (`prod`); agents resolve bootstrap via `l9-aws-secrets` — do not paste PostHog values by hand when resolve works.
