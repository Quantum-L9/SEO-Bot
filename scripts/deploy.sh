#!/bin/bash
# ═══════════════════════════════════════════════════════════════════════════════
# L9 SEO Bot - Deployment Script for Hetzner CX32
#
# Prerequisites:
# - Ubuntu 22.04+ VPS with Docker and Docker Compose installed
# - SSH access configured
# - The Infisical CLI on PATH, and the bot's machine identity (INFISICAL_*)
#   in the environment or in $SEO_BOT_BOOTSTRAP_FILE (outside the checkout)
#
# Usage:
#   ./scripts/deploy.sh [setup|start|stop|restart|logs|status|update|backup]
# ═══════════════════════════════════════════════════════════════════════════════

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
COMPOSE_FILE="$PROJECT_DIR/docker-compose.yml"
# The Compose SERVICE KEY, not the container_name. `docker compose build|run|up|logs`
# address services; `l9-seo-bot` is the container_name and is not a valid service
# selector — passing it makes Compose act on NO service and exit 0, so a broken
# update looked exactly like a successful one.
BOT_SERVICE="${BOT_SERVICE:-seo-bot}"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

log() { local message="$1"; echo -e "${GREEN}[L9 SEO Bot]${NC} $message"; }
warn() { local message="$1"; echo -e "${YELLOW}[WARNING]${NC} $message"; }
error() { local message="$1"; echo -e "${RED}[ERROR]${NC} $message" >&2; exit 1; }

# ─── Secrets plane ────────────────────────────────────────────────────────────
#
# No secrets file lives in the checkout. The bot container receives only its
# Infisical machine identity and hydrates the rest in-process (src/core/boot.ts).
# The sibling containers take POSTGRES_PASSWORD, CLICKHOUSE_PASSWORD and
# POSTHOG_SECRET_KEY by Compose interpolation, which the in-process loader cannot
# serve, so `compose_with_secrets` fetches them as the same machine identity
# with the Infisical CLI and hands them to `docker compose` in its process
# environment only: nothing is written to disk and nothing is echoed.

# Where the machine identity lives on the host when it is not already exported.
# Owner-only, outside the repository; read line by line, never sourced.
BOOTSTRAP_FILE="${SEO_BOT_BOOTSTRAP_FILE:-/etc/l9/seo-bot/bootstrap.env}"
BOOTSTRAP_KEYS=(INFISICAL_CLIENT_ID INFISICAL_CLIENT_SECRET INFISICAL_PROJECT_ID
  INFISICAL_ENV INFISICAL_SECRET_PATH INFISICAL_SITE_URL INFISICAL_RECURSIVE)
SIBLING_SECRETS=(POSTGRES_PASSWORD CLICKHOUSE_PASSWORD POSTHOG_SECRET_KEY)

# A .env in the checkout is the retired secrets file. Compose reads it for
# interpolation on every command, so refuse to run beside it.
check_env_file() {
  if [[ -e "$PROJECT_DIR/.env" ]]; then
    error ".env found in $PROJECT_DIR. Secrets now come from Infisical: move the INFISICAL_* machine identity to $BOOTSTRAP_FILE (mode 600), then delete .env."
  fi
}

# Export the machine identity: an already-exported value wins over the file.
load_bootstrap() {
  if [[ -f "$BOOTSTRAP_FILE" ]]; then
    local resolved
    resolved="$(realpath "$BOOTSTRAP_FILE")"
    case "$resolved" in
      "$(realpath "$PROJECT_DIR")"/*) error "$BOOTSTRAP_FILE is inside the repository; keep it outside the checkout." ;;
      *) ;;  # outside the checkout: accepted
    esac
    # Owner bits only: any group or other permission bit refuses the file.
    if ! [[ "$(stat -c %a "$resolved")" =~ ^[0-7]?[0-7]00$ ]]; then
      error "$BOOTSTRAP_FILE must be readable by its owner only (chmod 600)."
    fi
    local line key value allowed k
    while IFS= read -r line || [[ -n "$line" ]]; do
      [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
      key="${line%%=*}"
      value="${line#*=}"
      value="${value%\"}"; value="${value#\"}"
      allowed=0
      for k in "${BOOTSTRAP_KEYS[@]}"; do [[ "$key" == "$k" ]] && allowed=1; done
      [[ "$allowed" == 1 ]] || error "$BOOTSTRAP_FILE may hold only ${BOOTSTRAP_KEYS[*]}; found $key."
      [[ -n "${!key:-}" ]] || export "$key=$value"
    done < "$resolved"
  fi
  local missing=() k
  for k in INFISICAL_CLIENT_ID INFISICAL_CLIENT_SECRET INFISICAL_PROJECT_ID; do
    [[ -n "${!k:-}" ]] || missing+=("$k")
  done
  if (( ${#missing[@]} > 0 )); then
    error "Infisical bootstrap missing: ${missing[*]}. Export them or set them in $BOOTSTRAP_FILE."
  fi
  if [[ -n "${INFISICAL_SITE_URL:-}" && "$INFISICAL_SITE_URL" != https://* ]]; then
    error "INFISICAL_SITE_URL must be an https URL."
  fi
  export INFISICAL_CLIENT_ID INFISICAL_CLIENT_SECRET INFISICAL_PROJECT_ID
  # Compose interpolates these into the bot container, so they must be exported.
  local k2
  for k2 in INFISICAL_ENV INFISICAL_SECRET_PATH INFISICAL_SITE_URL INFISICAL_RECURSIVE; do
    [[ -z "${!k2:-}" ]] || export "${k2?}"
  done
}

# Current Infisical CLI docs name the command `infisical secrets-manager run`;
# older CLIs only have `infisical run`. Use whichever this CLI has.
infisical_run_command() {
  if infisical secrets-manager run --help >/dev/null 2>&1; then
    echo "secrets-manager run"
  elif infisical run --help >/dev/null 2>&1; then
    echo "run"
  else
    error "This Infisical CLI has neither 'secrets-manager run' nor 'run'."
  fi
}

# docker compose, with the sibling secrets injected from Infisical.
compose_with_secrets() {
  check_env_file
  load_bootstrap
  command -v infisical >/dev/null 2>&1 \
    || error "Infisical CLI not found. Install it: https://infisical.com/docs/cli/overview"
  local domain=()
  [[ -n "${INFISICAL_SITE_URL:-}" ]] && domain=(--domain "$INFISICAL_SITE_URL")
  local token run_command
  # Client id and secret go in the CLI's documented environment variables,
  # never on argv where `ps` would show them; --plain prints only the token.
  token="$(INFISICAL_UNIVERSAL_AUTH_CLIENT_ID="$INFISICAL_CLIENT_ID" \
    INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET="$INFISICAL_CLIENT_SECRET" \
    infisical login --method=universal-auth --silent --plain "${domain[@]}" 2>/dev/null)" \
    || error "Infisical machine-identity login failed."
  [[ -n "$token" ]] || error "Infisical machine-identity login returned no access token."
  run_command="$(infisical_run_command)"
  local recursive=()
  [[ "${INFISICAL_RECURSIVE:-false}" =~ ^(true|1|yes)$ ]] && recursive=(--recursive)
  # The sibling secrets are cleared first: the CLI only overlays what it
  # fetched, so an inherited value would otherwise pass for a vault value.
  # shellcheck disable=SC2086 # run_command is one or two fixed words
  env -u POSTGRES_PASSWORD -u CLICKHOUSE_PASSWORD -u POSTHOG_SECRET_KEY \
    INFISICAL_TOKEN="$token" infisical $run_command "${domain[@]}" "${recursive[@]}" \
    --projectId="$INFISICAL_PROJECT_ID" \
    --env="${INFISICAL_ENV:-prod}" \
    --path="${INFISICAL_SECRET_PATH:-/}" \
    -- "$SCRIPT_DIR/deploy.sh" __compose "$@"
}

# Runs inside `infisical … run`: check the injected values, then hand over.
compose_exec() {
  local missing=() v
  for v in "${SIBLING_SECRETS[@]}"; do
    [[ -n "${!v:-}" ]] || missing+=("$v")
  done
  if (( ${#missing[@]} > 0 )); then
    error "Infisical did not supply ${missing[*]}; add them at ${INFISICAL_SECRET_PATH:-/} in ${INFISICAL_ENV:-prod}."
  fi
  unset INFISICAL_TOKEN
  exec docker compose -f "$COMPOSE_FILE" "$@"
}

# docker compose for commands that start no container with new environment.
compose() {
  check_env_file
  docker compose -f "$COMPOSE_FILE" "$@"
}

# ─── Commands ─────────────────────────────────────────────────────────────────

cmd_setup() {
  log "Setting up L9 SEO Bot on Hetzner CX32..."

  # Check Docker
  if ! command -v docker &> /dev/null; then
    log "Installing Docker..."
    curl --proto '=https' --tlsv1.2 -fsSL https://get.docker.com | sh
    sudo usermod -aG docker $USER
    log "Docker installed. Please log out and back in, then re-run setup."
    exit 0
  fi

  # Check Docker Compose
  if ! docker compose version &> /dev/null; then
    error "Docker Compose V2 not found. Install with: sudo apt install docker-compose-plugin"
  fi

  # The machine identity must be reachable before anything is built: the
  # migration below already needs it. See RUNBOOK.md "Infisical".
  check_env_file
  load_bootstrap

  # Create data directories
  mkdir -p "$PROJECT_DIR/data/postgres"
  mkdir -p "$PROJECT_DIR/data/redis"
  mkdir -p "$PROJECT_DIR/data/clickhouse"
  mkdir -p "$PROJECT_DIR/data/backups"

  # Build and pull images
  log "Building SEO Bot image..."
  compose build

  log "Pulling PostHog and dependency images..."
  compose pull

  # Run database migrations
  log "Running database migrations..."
  compose_with_secrets run --rm "$BOT_SERVICE" node scripts/migrate.mjs

  log "Setup complete! Run './scripts/deploy.sh start' to launch."
}

cmd_start() {
  log "Starting L9 SEO Bot stack..."
  compose_with_secrets up -d
  log "Stack started. Checking health..."
  sleep 10
  cmd_status
}

cmd_stop() {
  log "Stopping L9 SEO Bot stack..."
  compose down
  log "Stack stopped."
}

cmd_restart() {
  log "Restarting L9 SEO Bot stack..."
  compose restart
  log "Stack restarted."
}

cmd_logs() {
  local service="${2:-$BOT_SERVICE}"
  compose logs -f --tail=100 "$service"
}

cmd_status() {
  log "Stack status:"
  compose ps
  echo ""
  log "Health check:"
  curl -s http://localhost:3100/health | python3 -m json.tool 2>/dev/null || warn "Bot not responding yet"
  echo ""
  log "PostHog:"
  curl -s http://localhost:8000/_health | head -1 || warn "PostHog not responding yet"
}

cmd_update() {
  check_env_file
  load_bootstrap
  log "Updating L9 SEO Bot..."

  # Back up before anything else. An update that ships a migration is the one
  # case where "restore the previous image" is not a complete rollback.
  cmd_backup

  git pull origin main 2>/dev/null || true

  # Stateful dependencies first: the migration below needs a reachable database,
  # and on a cold host Postgres may not be up yet.
  compose_with_secrets up -d postgres redis

  compose build "$BOT_SERVICE"

  # Migrate BEFORE starting the new code. Without this the update path booted a
  # new image against an unmigrated schema — only `setup` ever migrated, so every
  # release carrying a migration failed at runtime rather than at deploy time.
  # `run --rm` uses the new image but does not start the long-running bot, so a
  # failed migration aborts here (set -e) with the old container still serving.
  log "Running database migrations..."
  compose_with_secrets run --rm "$BOT_SERVICE" node scripts/migrate.mjs

  compose_with_secrets up -d "$BOT_SERVICE"
  log "Bot updated, migrated, and restarted."
}

cmd_backup() {
  local backup_dir="$PROJECT_DIR/data/backups"
  local timestamp=$(date +%Y%m%d_%H%M%S)
  local backup_file="$backup_dir/l9_seo_bot_$timestamp.sql.gz"

  log "Backing up database to $backup_file..."
  compose exec -T postgres pg_dumpall -U l9bot | gzip > "$backup_file"
  log "Backup complete: $backup_file ($(du -h "$backup_file" | cut -f1))"

  # Keep only last 7 backups
  ls -t "$backup_dir"/l9_seo_bot_*.sql.gz | tail -n +8 | xargs -r rm
  log "Old backups cleaned (keeping last 7)."
}

# ─── Main ─────────────────────────────────────────────────────────────────────

# Sourced (tests): define the functions, run nothing.
[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0

case "${1:-help}" in
  __compose) shift; compose_exec "$@" ;;  # internal: re-entry from compose_with_secrets
  setup)   cmd_setup ;;
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_restart ;;
  logs)    cmd_logs "$@" ;;
  status)  cmd_status ;;
  update)  cmd_update ;;
  backup)  cmd_backup ;;
  *)
    echo "L9 SEO Bot - Deployment Manager"
    echo ""
    echo "Usage: $0 {setup|start|stop|restart|logs|status|update|backup}"
    echo ""
    echo "Commands:"
    echo "  setup    - First-time setup (Docker, images, migrations)"
    echo "  start    - Start all services"
    echo "  stop     - Stop all services"
    echo "  restart  - Restart all services"
    echo "  logs     - View logs (default: $BOT_SERVICE, or specify service)"
    echo "  status   - Show service status and health"
    echo "  update   - Back up, pull, build, MIGRATE, then restart the bot"
    echo "  backup   - Backup PostgreSQL database"
    ;;
esac
