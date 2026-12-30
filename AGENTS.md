# AGENTS.md — L9 SEO Bot operating contract

Binding control plane for AI agents in this repo. Compact by design; load it every session.
Every rule here changes behavior. When this file disagrees with the code, **the code wins** (see
Authority order) — fix the stale rule.

## 1. Identity

- **What:** `l9-seo-bot` v2.0.0 — a multi-tenant SEO **maintenance daemon**. One long-running
  Node/TS process: Fastify REST API + BullMQ workers, managing SEO for many client sites, every
  row/query/job scoped by `clientId`. Deterministic-first (≈95% zero-token code; LLM only for judgment).
- **Archetype:** deployable service, **not** a library or published package. No consumer API stability
  contract beyond the webhook schema in §4.
- **Stack (locked):** Node `>=22`, TypeScript strict, **ESM** (`"type":"module"`), **npm**,
  **no lockfile**. BullMQ + Redis, Drizzle + Postgres, self-hosted PostHog, Pino logs.
  LLM via `@quantum-l9/llm-router` (private GitHub Packages, `@quantum-l9` scope).

## 2. Operating mode — default to action

- Reversible, evidence-supported next step → **do it, then report.** No permission theater, no menus.
- State a low-risk assumption once and proceed; validate by tsc/vitest/git-diff.
- **Stop and ask only when** an action is destructive/irreversible, force-pushes over others, touches
  secrets/production, enables the gated site-deploy path (§9), or needs authority/credentials you lack.
- **`l4` (optional session token):** if the operator says `l4`, stop asking low-risk clarifying
  questions this session — choose sane reversible defaults, execute through validation, report what you
  did. `l4` never authorizes destructive, irreversible, credential, production, publication, or
  force-overwrite actions; §9 still binds.
- Never claim a remote action (push/PR/merge) or a credential-bound check passed without observed evidence.

## 3. Authority order (higher wins; record conflicts)

1. Explicit operator instruction.
2. **Executable truth** — CI (`.github/workflows/ci.yml`), tests, `src/core/config.ts`, `package.json`.
3. Contracts & ADRs — `contracts/website_factory_integration.yaml`, `src/contracts/*`, `adr/`.
4. This file.
5. Other docs (README, CONTRIBUTING, MANIFEST, RUNBOOK).

Executable truth beats prose. Some docs are known-stale: **CONTRIBUTING/README say `pnpm` — wrong,
this repo is npm**; **MANIFEST.md is incomplete** (missing several `src/` files). There is no
`npm run seed` (its target `seed.ts` never existed; the script entry was removed). Follow the code;
don't propagate the stale prose.

## 4. Navigation — canonical sources of truth

- **Start:** `src/index.ts` (entry) → `src/core/` (config, scheduler, logger, secrets, database) →
  `src/modules/*` (the 5 job-handler pillars) → `src/services/*` → `src/api/*`.
- **Env/config:** `src/core/config.ts` (Zod `envSchema`, `getConfig()`) is the only config gateway;
  `.env.example` is the template. Secrets plane: Infisical via
  `hydrateSecretsIfConfigured()` in `src/core/secrets.ts` (`@quantum-l9/infisical-config`,
  ADR-0009). Bootstrap: `INFISICAL_CLIENT_ID` / `_SECRET` / `_PROJECT_ID`. Agents resolve
  AWS `openclaw-igorbot/infisical-seo-bot` — do not ask humans for vault values when resolve works.
- **DB schema:** `src/core/database/schema.ts` + `schema-extensions.ts` (Drizzle). `drizzle.config.ts`
  lists both.
- **Webhook contract:** live handoff is `@quantum-l9/bot-interop` `WebsiteFactoryHandoffV3`
  (`schema_version: '3.0'`), validated by `assertWebsiteFactoryHandoffV3` on
  `POST /api/clients/register`. `contracts/website_factory_integration.yaml` is a convenience
  copy (PostHog alignment block only; site source is owned by Website-Bot). Do not recreate `src/contracts/website_factory_v2.ts`. PostHog
  event names: `src/contracts/posthog_events.ts`.
- **Shared packages:** everything under `packages/`, the three contract paths both bots commit
  (`contracts/BOT_INTEROP_PARITY.json`, `contracts/WEBSITE_INTELLIGENCE_LOCK.json`, `contracts/golden/`)
  and `scripts/validate-interop-parity.mjs` are **owned by Website-Bot** and byte-identical here. Never
  edit them here: merge the change in Website-Bot first. CI refuses a copy that is on no commit of its
  `main` (`scripts/validate-shared-packages.mjs`), and Core's daily binding run opens the pull request
  that brings a newer one. Where Website-Bot cannot be read, CI compares with
  `contracts/SHARED_PACKAGES_LOCK.json`; run the script with `--write` in every pull request that
  brings a newer copy.
- **Decisions:** `adr/` (ADR-0001..0006, all accepted) + `adr/README.md`; `DECISION_LOG.md`.
- **Do-not-edit / generated:** `drizzle/` migrations + `drizzle/meta/` (regenerate, never hand-edit),
  `dist/` (build output, gitignored), `validation/*.jsonl` (machine evidence).

## 5. Execution — verified commands

| Purpose | Command | Notes |
|---|---|---|
| Install | `npm ci --no-audit --no-fund` | Lockfile is committed. `@quantum-l9/*` is `file:` / public git — no `NODE_AUTH_TOKEN`. |
| Build | `npm run build` | `tsc` → `dist/` |
| Typecheck | `npx tsc --noEmit` | **Blocking CI gate.** `strict:true`. |
| Test | `npx vitest run` (`make test`) | Whole suite; Vitest, `NODE_ENV=test`. CI runs it nightly and on `workflow_dispatch` (`ci-full.yml`), with Gate 5. |
| Test (PR) | `make test-fast` | **Blocking CI gate** on pushes and PRs (`ci.yml`) and the make-v2 phase the required `Analyze (central Core)` check runs: the bounded `REPO_TEST_FAST` selection in `Repo.mk`. |
| Preflight | `npm run verify:all` | preflight+source+build only — **not** typecheck/tests. A smoke check, not the gate. |
| DB migrate | `npm run migrate` / `verify:db` (`--check`) | Mutates the DB — treat as stateful (§9). |
| Dev | `npm run dev` | `tsx watch` |
| Lint | `npm run lint` | `biome check .` — JS/TS/JSON owner. `lint:fix` writes. |
| Lint (CI) | `.github/workflows/l9-lint-test.yml` job `biome` | Advisory until `enforce-biome: true`. |

- **Private-dep auth:** `@quantum-l9/*` is `file:` / public git. Do not paste
  `NODE_AUTH_TOKEN`. `scripts/ensure-npm-auth.sh` is leftover Packages tooling.
- **Lint/format:** Biome owns JS/TS/JSON (`biome.json`, `@biomejs/biome@2.5.8`).
  `npm run lint` is `biome check .`. Do not add ESLint or Prettier as a second
  owner. Finish plugin + blocking CI + ESLint removal via
  `docs/runbooks/BIOME_INSTANTIATION.md`. Do not claim the CI Biome job is
  blocking while `enforce-biome` is `false`.

## 6. Validation

- **The gate = `npx tsc --noEmit` && `npx vitest run`** (the whole suite; CI blocks PRs on `make test-fast` and runs the whole suite nightly). tsc must stay at 0.
- Run the narrowest command that proves the change, then the full gate before handoff.
- Establish baseline vs. new failures — don't fix or hide pre-existing failures under an unrelated task.
- Evidence required: paste actual command output. Credential-bound checks that can't run (no
  `NODE_AUTH_TOKEN`) are reported as blocked/UNKNOWN, never as passed.

## 7. Change discipline

- Smallest coherent change. Reuse the canonical owners: `getConfig()`, `createModuleLogger`, the BullMQ
  `scheduler`, `@quantum-l9/llm-router` (via `src/services/llm.ts`) — no parallel frameworks.
- **Multi-tenant:** every operational query/API call/job MUST be `clientId`-scoped. No hardcoded client logic.
- **Async only via BullMQ** in `src/core/scheduler.ts` — no `setTimeout`/`setInterval` for business logic.
  Job handlers MUST be idempotent (a crashed worker may re-run a job).
- **Token discipline:** deterministic code by default; LLM only for judgment. New scheduled jobs define a
  per-job `tokenBudget` (`maxFastTokensPerRun`, `maxStrategicTokensPerRun`, `cooldownMinutes`) in the
  `JOB_DEFINITIONS` registry.
- **New integration:** add its env vars to the Zod schema in `src/core/config.ts`; never hardcode secrets.
- **Schema change:** edit `schema.ts`/`schema-extensions.ts`, generate a migration
  (`npx drizzle-kit generate`), keep `migrate.ts` applying it. **Never edit an existing migration file.**
- Keep `schema_version '3.0'` as the live handoff: `@quantum-l9/bot-interop`
  `WebsiteFactoryHandoffV3` on `POST /api/clients/register`. Do not recreate
  `src/contracts/website_factory_v2.ts`. Field renames are breaking. Update schema +
  migration + tests + contract together.
- **No browser automation** (Puppeteer/Playwright/OpenClaw) — the bot is headless/API-only.

## 8. Git & PR

- Branch `claude/<topic>` off `main`; conventional commits (`fix(api): …`); create/commit/push without asking.
- Open a PR → `main` when delivery is requested; include generated migrations and a new ADR when the change
  is architectural (per CONTRIBUTING).
- Never modify existing migrations. Never force-push over someone else's work. Never report a push/PR/merge
  you did not observe succeed. No auto-merge without operator authorization.

## 9. Safety boundaries (stop → get operator/ADR sign-off)

- **Live-site mutation (retired in code):** SEO-Bot never directly mutates customer website source,
  repositories or deployments. `src/services/site-deployment.ts` no longer writes (no GitHub Contents API
  write, no Vercel deploy hook, no `build-site` dispatch); it only names a site target, and its config
  builders always resolve `dryRun: true`. `src/services/plan-executor.ts` records each surpass action as a
  **proposal** through `execution-policy` (`createProposal` / `logAction`, logged `pending_approval`) and
  applies nothing. Its job `serp:execute-surpass-plans` still ships **`enabled: false`**. This supersedes
  the earlier "**gated, not blessed**" statement: the capability that conflicted with ADR-0001
  (single-purpose) no longer exists. **Do not reintroduce a site-source write, deploy trigger or build
  dispatch without operator sign-off** and a superseding ADR (§ADR rule below). Site builds and source
  edits are owned by Website-Bot.
- **Execution policy:** `src/core/execution-policy.ts` auto-executes LOW/MED/HIGH and queues only CRITICAL
  for human approval. Don't widen auto-execute or reclassify CRITICAL without sign-off.
  **Amended 2026-12-23 (operator-approved tightening):** it also queues every action in
  `APPROVAL_REQUIRED_ACTIONS` (outreach and submissions to third parties; publishing or rewriting public
  content; deleting or merging pages; disavowing links) and anything above `AUTO_EXECUTE_THRESHOLD`. Removing an action from that set widens
  auto-execute and needs sign-off.
- **Secrets/credentials:** never read/commit real `.env`/`.env.local`, never print secret values, never
  commit `NODE_AUTH_TOKEN`. `.env.example` (names only) is fine.
- **DB migrations, publish/registry writes, prod config:** treat as stateful/irreversible — confirm first.
- **ADR rule:** a change conflicting with an accepted ADR must either comply, or ship a superseding ADR
  **with explicit operator approval before coding.**

## 10. Completion checklist

Done = code + tests + contracts/migrations updated together · `npx tsc --noEmit` and `npx vitest run` green
with output shown (or the exact blocker/UNKNOWN stated) · diff reviewed for scope creep · no known
unreported regression · Unknowns recorded, never invented.
