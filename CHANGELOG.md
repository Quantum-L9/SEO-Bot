# Changelog

Every release has a section headed with its version and date. The release runner reads it.

## 2.1.0 - 2026-12-25

The first tagged release, and the first that is deployed: on C2, at `seo-bot.quantumaipartners.com` (ADR-0027). It ships on the same bot-interop contract, 1.12.0, as Website-Bot 3.1.0.

### Added

- `.l9/deployment.yaml`: the container, its PostgreSQL and Redis, backups with a restore test, and the address.
- `.github/workflows/l9-release.yml`: a release tag publishes one image and requests its deployment.
- `.l9/release.json`: the organization's release runner can release this repository.

### Changed

- Production uses the hosted PostHog.
- `/health` reports the released version. It always said 1.0.0.

### Database

- Migrations through `0011` are applied before the new container starts.
