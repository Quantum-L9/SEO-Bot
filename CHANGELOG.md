# Changelog

Every release has a section headed with its version and date. The release runner reads it.

## 2.1.2 - 2026-12-25

The first release prepared to run on C2. The deploy of 2.1.1 stopped before its container started.

### Fixed

- The image names its user by number, `1000`. The deploy refuses a name, because it cannot prove that a name is not root.
- A migration needs `DATABASE_URL` and no other setting. The deploy starts it with the vault's values only, so it would have refused to run.

## 2.1.1 - 2026-12-25

The release scan refused 2.1.0. This release passed it.

### Fixed

- The 18 findings of the release scan. Seventeen were tests that used `Object.assign`; they now define the properties, which cannot replace a prototype. The other was the improvement-proposals route: it returns its list, and the response stays the same JSON.
- The version in `/health` and in build-intelligence artifacts is read from `package.json`.
- The image no longer carries npm and the other build tools, one of which had a critical vulnerability, and takes the system's security updates.

## 2.1.0 - 2026-12-25

The first tagged release, prepared for C2 at `seo-bot.quantumaipartners.com` (ADR-0027). It ships on the same bot-interop contract, 1.12.0, as Website-Bot 3.1.0.

### Added

- `.l9/deployment.yaml`: the container, its PostgreSQL and Redis, backups with a restore test, and the address.
- `.github/workflows/l9-release.yml`: a release tag publishes one image and requests its deployment.
- `.l9/release.json`: the organization's release runner can release this repository.

### Changed

- Production uses the hosted PostHog.
- `/health` reports the released version. It always said 1.0.0.

### Database

- Migrations through `0011` are applied before the new container starts.
