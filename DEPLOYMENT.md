# L9 SEO Bot — Deployment Guide

This guide covers deploying the L9 SEO Bot v2.0.0, which now includes the embedded `@quantum-l9/llm-router` package.

## Production: C2, through l9-deploy

Production runs on C2 at `https://seo-bot.quantumaipartners.com` (ADR-0027). Nobody runs a command on the
server.

1. A release tag `vX.Y.Z` is cut from `main` by the organization's release runner (`.l9/release.json`).
2. `.github/workflows/l9-release.yml` runs on that tag, publishes one image and asks `Quantum-L9/l9-deploy`
   to deploy it.
3. l9-deploy reads `.l9/deployment.yaml` from the tag, creates PostgreSQL and Redis when they are missing,
   takes a backup, applies the migrations and replaces the container.

- **Secrets** are in the Infisical project `seo-bot`, environment `prod`. l9-deploy renders them at deploy
  time, so the bot gets no `INFISICAL_*` bootstrap there. A changed secret takes effect with the next deploy.
- **Settings that are not secret**, the spending limits included, are in `.l9/deployment.yaml`.
- **PostHog** is the hosted service. No copy of it runs on the server.
- **The dashboard** asks for a login: any user name, and `OPERATOR_API_KEY` as the password.

Everything below describes running the bot yourself with `docker-compose.yml`. It is not how production runs.

## Architecture

The project is structured as a simple monorepo:
- `packages/llm-router/` — The standalone LLM routing engine
- `src/` — The SEO Bot core and modules

## Prerequisites

- A Linux VPS (Ubuntu 22.04+ recommended)
- Minimum 2 vCPU, 4 GB RAM (Hetzner CX32 recommended)
- Docker and Docker Compose installed
- Node.js 22+ (if running locally for development)

## Deployment Steps

### 1. Clone and Setup

```bash
git clone <your-repo>
cd l9-seo-bot
# The machine identity lives OUTSIDE the checkout, readable by its owner only.
sudo install -d -m 700 -o "$USER" /etc/l9/seo-bot
install -m 600 /dev/null /etc/l9/seo-bot/bootstrap.env
nano /etc/l9/seo-bot/bootstrap.env  # INFISICAL_CLIENT_ID, INFISICAL_CLIENT_SECRET, INFISICAL_PROJECT_ID (+ INFISICAL_ENV, INFISICAL_SECRET_PATH, INFISICAL_SITE_URL, INFISICAL_RECURSIVE)
```

No secrets file lives in the repository, and `docker-compose.yml` reads none. The bot
container receives only its Infisical bootstrap and hydrates everything else in-process;
it fails closed (`InfisicalBootError`) if the vault cannot be read. The keys required at
boot, and the ones that are optional (`OPENROUTER_API_KEY`, `PERPLEXITY_API_KEY`,
`DEEPSEEK_API_KEY`), are listed in `RUNBOOK.md` under "Infisical".

`scripts/deploy.sh` is the launcher. It needs the
[Infisical CLI](https://infisical.com/docs/cli/overview) on `PATH`, logs in as the same
machine identity, and passes `POSTGRES_PASSWORD`, `CLICKHOUSE_PASSWORD` and
`POSTHOG_SECRET_KEY` (which must be in the SEO-Bot Infisical project) to `docker compose` in
its process environment only. Nothing is written to disk; a missing value stops the launch
naming it. The bootstrap file may hold only the `INFISICAL_*` names above; an exported
variable of the same name wins, and `SEO_BOT_BOOTSTRAP_FILE` moves the file.

**Upgrading a host that has a `.env` in the checkout:** `deploy.sh` refuses to run beside
it. Move its `INFISICAL_*` lines to `/etc/l9/seo-bot/bootstrap.env`, make sure every other
value is in Infisical (including the three sibling secrets above), then delete `.env`.

### Local development without Infisical

Keep every value in an explicit, git-ignored file (`.env.*` is ignored; `.env.example`
lists the names) and pass it on the command line:

```bash
cp .env.example .env.local   # fill in; leave INFISICAL_* blank
SEO_BOT_LOCAL_ENV_FILE=./.env.local \
  docker compose -f docker-compose.yml -f docker/compose.local.yml --env-file ./.env.local up
```

`docker/compose.local.yml` feeds that file to the bot container and turns
`INFISICAL_REQUIRED` off; `--env-file` serves the sibling containers' passwords. Never use
the override in production.

### 2. Automated Deployment

The provided deployment script handles building the router, building the bot, and starting the Docker stack.

```bash
chmod +x scripts/deploy.sh
./scripts/deploy.sh setup
./scripts/deploy.sh start
```

### 3. Adding a Client

Once the bot is running, use the CLI tool to onboard a new domain:

```bash
npm run add-client --domain blueheron.example --owner "client@email.com"
```

## Manual Build Process (If not using deploy.sh)

Because of the monorepo structure, the router must be built *before* the bot:

```bash
# 1. Install dependencies
npm install

# 2. Build the router package
npm run build:router

# 3. Build the SEO Bot
npm run build

# 4. Start the stack through the Infisical launcher
./scripts/deploy.sh start
```

Do not start production with a bare `docker compose up -d`. No bootstrap or sibling
secrets would reach Compose, and the bot container (`INFISICAL_REQUIRED=true`) stops by
design with `InfisicalBootError`. `deploy.sh start` is the supported production start. For
a vault-less local stack, use the override in "Local development without Infisical" above.

## Accessing the Dashboard

The operator dashboard is available at:
`http://<your-vps-ip>:3100/dashboard`

## Troubleshooting

**Error: Cannot find module '@quantum-l9/llm-router'**
This means the router hasn't been built yet. Run `npm run build:router` from the root directory.

**Error: BudgetExhaustedError**
Check your `.env` limits. If a client hits their cap, the bot will pause their tasks until the next budget cycle (weekly). Critical tasks will still execute).
