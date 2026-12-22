<!-- L9_META: layer=architecture, role=secrets_adr, status=accepted, version=1.0.0 -->
# ADR-0009: Infisical is the SEO-Bot secrets plane

## Status
Accepted.

> **Note (2026-12-22):** `scripts/request-site-build.ts` is a retired stub, not an
> entry point that runs `bootstrapEnvironment()`.
> See ADR-0021 (proposed, operator acceptance pending).

## Context
SEO-Bot already consumed `@quantum-l9/infisical-config` at process boot, but GitHub
Actions runtime jobs did not inject Universal Auth bootstrap, so CI/ops stayed on
per-secret Actions `env:` blocks. Website-Bot ADR-0009 is the fleet pattern.

## Decision
1. **Infisical** (org `infiscal-l9`, **SEO-Bot project** — separate from Website-Bot)
   is the secrets plane for runtime hydration.
2. Bootstrap uses Universal Auth:
   `INFISICAL_CLIENT_ID`, `INFISICAL_CLIENT_SECRET`, `INFISICAL_PROJECT_ID`
   (optional `INFISICAL_ENV=prod`).
3. Entrypoints call `hydrateSecretsIfConfigured()` / `loadSecrets()` from
   `src/core/secrets.ts` → `@quantum-l9/infisical-config` before config use.
   Secret **names in Infisical must match app env var names**.
4. Loaders use **`overwrite: false`** — Actions env / local `.env` win over vault.
5. **AWS Secrets Manager** `openclaw-igorbot/infisical-seo-bot` is the agent
   bootstrap mirror (Cursor-Governance registry) — not a second app secrets plane.
6. CI supplies Infisical bootstrap; remaining non-migrated secrets may still arrive
   via GitHub Actions until upserted into Infisical. Do not wrap jobs with
   `infisical run` curl|bash installs.
7. **Do not share** the Website-Bot Infisical project — separate blast radius.

## Consequences
- After creating/rotating the Infisical project in UI, update:
  - GitHub Actions secrets `INFISICAL_PROJECT_ID` (and UA if new identity)
  - AWS `openclaw-igorbot/infisical-seo-bot#project_id` (and keys as needed)
- Agents resolve bootstrap via `l9-aws-secrets` then export `INFISICAL_*`.
- Install-time `NODE_AUTH_TOKEN` stays packages auth (not Infisical).

## Related
- Website-Bot `docs/architecture/ADR-0009-infisical-secrets-plane.md` (fleet SSOT narrative)
- `@quantum-l9/infisical-config`

## Amendment (2026-11-29): fail closed, vault before config, `.env` no longer wins

Campaign 8, lane SB-3a (root causes RC6, RC7). Supersedes decisions 3 and 4 above where they
differ; the rest stands.

- **Boot order (refines 3).** Every entry point runs `bootstrapEnvironment()`
  (`src/core/boot.ts`) before any configuration is validated: server, migrations,
  `scripts/request-site-build.ts`, `scripts/add-client.ts`,
  `scripts/build-intelligence/producer-seam-proof.ts`. The logger no longer reads the
  validated config, and `loadConfig()` refuses with `ConfigBeforeHydrationError` while a
  bootstrap is set and hydration has not completed, so no configuration snapshot exists
  before hydration.
- **Fail closed (new).** With any bootstrap variable set, a partial bootstrap, a failed login
  or fetch, a not-loaded result, or a plain-http `INFISICAL_SITE_URL` stops the process with
  `InfisicalBootError`. The previous warn-and-continue on `process.env` is gone. With no
  bootstrap set (local development) nothing is fetched and behaviour is unchanged.
- **`.env` never shadows the vault (supersedes 4).** In vault mode only the `INFISICAL_*`
  bootstrap is read from a local `.env`; every other value comes from Infisical or the real
  process environment. `overwrite: false` still holds: a value the process environment (for
  example a GitHub Actions `env:` block) sets explicitly is not overwritten.
- **Keys needed at boot match the build path.** `OPENROUTER_API_KEY` and
  `PERPLEXITY_API_KEY` are optional at boot; the module that uses one fails when called with
  `MissingConfigKeyError` naming the key.
- **Secret references.** `env://NAME` references in a handoff resolve only allowed
  site-credential names (`GITHUB_TOKEN`, `VERCEL_DEPLOY_HOOK`, and `SITE_CREDENTIAL_ENV_NAMES`);
  this bot's own secrets are never resolvable.
- **No secrets file in the checkout (operator-approved compose change).** `docker-compose.yml`
  no longer reads `env_file: .env`: the bot container receives only the Infisical bootstrap
  plus `INFISICAL_REQUIRED=true`, which makes an absent bootstrap fail closed too. The
  sibling containers' interpolated `POSTGRES_PASSWORD`, `CLICKHOUSE_PASSWORD` and
  `POSTHOG_SECRET_KEY` come from Infisical through the CLI in `scripts/deploy.sh`, in the
  `docker compose` process environment only. The host keeps the machine identity outside the
  checkout (`/etc/l9/seo-bot/bootstrap.env`, mode 600). Local development passes an explicit
  git-ignored env file through `docker/compose.local.yml`.
