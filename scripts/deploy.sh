#!/bin/bash
# ═══════════════════════════════════════════════════════════════════════════════
# L9 SEO Bot - Deployment Script for Hetzner CX32
#
# Prerequisites:
# - Ubuntu 22.04+ VPS with Docker and Docker Compose installed
# - SSH access configured
# - .env file populated with API keys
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

# ─── Secrets file guard ───────────────────────────────────────────────────────

# .env holds secrets (or the Infisical bootstrap): refuse to proceed if git
# tracks it or would not ignore it, and keep it owner-only.
check_env_file() {
  local env_file="$PROJECT_DIR/.env"
  [[ -f "$env_file" ]] || return 0
  if git -C "$PROJECT_DIR" ls-files --error-unmatch .env >/dev/null 2>&1; then
    error ".env is tracked by git. Remove it from the index (git rm --cached .env) and rotate its secrets."
  fi
  if git -C "$PROJECT_DIR" rev-parse --git-dir >/dev/null 2>&1 \
    && ! git -C "$PROJECT_DIR" check-ignore -q .env; then
    error ".env is not git-ignored. Restore the .env rule in .gitignore before deploying."
  fi
  chmod 600 "$env_file"
  # docker-compose.yml hands every line of .env to the container (env_file),
  # and the vault never overwrites a value already set. With the Infisical
  # bootstrap present, any other non-blank line would shadow the vault.
  if grep -Eq '^[[:space:]]*INFISICAL_(CLIENT_ID|CLIENT_SECRET|PROJECT_ID)=[^[:space:]]' "$env_file"; then
    local shadowing
    shadowing="$(grep -E '^[[:space:]]*[A-Z][A-Z0-9_]*=[^[:space:]]' "$env_file" \
      | grep -Ev '^[[:space:]]*INFISICAL_' | sed -E 's/^[[:space:]]*([A-Z0-9_]+)=.*/\1/' | tr '\n' ' ' || true)"
    if [[ -n "$shadowing" ]]; then
      error ".env sets the Infisical bootstrap, so it may hold only INFISICAL_* lines; these would shadow the vault: ${shadowing% }"
    fi
  fi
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

  # Check .env. docker-compose.yml reads it from the project directory
  # (env_file: .env), so it lives in the checkout; it must never be tracked and
  # is readable by its owner only. Production keeps secrets in Infisical: put
  # only the INFISICAL_* machine identity here (see RUNBOOK.md "Infisical").
  # Moving this file out of the checkout needs a docker-compose.yml change that
  # is held for operator approval (Campaign 8, SB-3a item 4).
  if [[ ! -f "$PROJECT_DIR/.env" ]]; then
    warn ".env file not found. Writing the INFISICAL_* lines of .env.example..."
    # Only the bootstrap: any other template line would reach the container
    # through env_file and shadow the vault's value.
    (umask 077 && grep -E '^#?[[:space:]]*INFISICAL_' "$PROJECT_DIR/.env.example" > "$PROJECT_DIR/.env")
    warn "IMPORTANT: set the INFISICAL_* machine identity in .env before starting!"
    exit 0
  fi
  check_env_file

  # Create data directories
  mkdir -p "$PROJECT_DIR/data/postgres"
  mkdir -p "$PROJECT_DIR/data/redis"
  mkdir -p "$PROJECT_DIR/data/clickhouse"
  mkdir -p "$PROJECT_DIR/data/backups"

  # Build and pull images
  log "Building SEO Bot image..."
  docker compose -f "$COMPOSE_FILE" build

  log "Pulling PostHog and dependency images..."
  docker compose -f "$COMPOSE_FILE" pull

  # Run database migrations
  log "Running database migrations..."
  docker compose -f "$COMPOSE_FILE" run --rm "$BOT_SERVICE" npm run migrate

  log "Setup complete! Run './scripts/deploy.sh start' to launch."
}

cmd_start() {
  check_env_file
  log "Starting L9 SEO Bot stack..."
  docker compose -f "$COMPOSE_FILE" up -d
  log "Stack started. Checking health..."
  sleep 10
  cmd_status
}

cmd_stop() {
  log "Stopping L9 SEO Bot stack..."
  docker compose -f "$COMPOSE_FILE" down
  log "Stack stopped."
}

cmd_restart() {
  log "Restarting L9 SEO Bot stack..."
  docker compose -f "$COMPOSE_FILE" restart
  log "Stack restarted."
}

cmd_logs() {
  local service="${2:-$BOT_SERVICE}"
  docker compose -f "$COMPOSE_FILE" logs -f --tail=100 "$service"
}

cmd_status() {
  log "Stack status:"
  docker compose -f "$COMPOSE_FILE" ps
  echo ""
  log "Health check:"
  curl -s http://localhost:3100/health | python3 -m json.tool 2>/dev/null || warn "Bot not responding yet"
  echo ""
  log "PostHog:"
  curl -s http://localhost:8000/_health | head -1 || warn "PostHog not responding yet"
}

cmd_update() {
  check_env_file
  log "Updating L9 SEO Bot..."

  # Back up before anything else. An update that ships a migration is the one
  # case where "restore the previous image" is not a complete rollback.
  cmd_backup

  git pull origin main 2>/dev/null || true

  # Stateful dependencies first: the migration below needs a reachable database,
  # and on a cold host Postgres may not be up yet.
  docker compose -f "$COMPOSE_FILE" up -d postgres redis

  docker compose -f "$COMPOSE_FILE" build "$BOT_SERVICE"

  # Migrate BEFORE starting the new code. Without this the update path booted a
  # new image against an unmigrated schema — only `setup` ever migrated, so every
  # release carrying a migration failed at runtime rather than at deploy time.
  # `run --rm` uses the new image but does not start the long-running bot, so a
  # failed migration aborts here (set -e) with the old container still serving.
  log "Running database migrations..."
  docker compose -f "$COMPOSE_FILE" run --rm "$BOT_SERVICE" npm run migrate

  docker compose -f "$COMPOSE_FILE" up -d "$BOT_SERVICE"
  log "Bot updated, migrated, and restarted."
}

cmd_backup() {
  local backup_dir="$PROJECT_DIR/data/backups"
  local timestamp=$(date +%Y%m%d_%H%M%S)
  local backup_file="$backup_dir/l9_seo_bot_$timestamp.sql.gz"

  log "Backing up database to $backup_file..."
  docker compose -f "$COMPOSE_FILE" exec -T postgres pg_dumpall -U l9bot | gzip > "$backup_file"
  log "Backup complete: $backup_file ($(du -h "$backup_file" | cut -f1))"

  # Keep only last 7 backups
  ls -t "$backup_dir"/l9_seo_bot_*.sql.gz | tail -n +8 | xargs -r rm
  log "Old backups cleaned (keeping last 7)."
}

# ─── Main ─────────────────────────────────────────────────────────────────────

case "${1:-help}" in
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
