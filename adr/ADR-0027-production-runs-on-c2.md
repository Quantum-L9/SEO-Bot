<!-- L9_META: layer=architecture, role=production_deployment_adr, status=accepted, version=1.0.0 -->
# ADR-0027: Production Runs on C2, Deployed From a Release Tag

## Status
Accepted by the operator on 2026-12-24. It supersedes the self-hosted PostHog of D005 for production, and B005's open question: Caddy on C2 terminates TLS.

## Date
2026-12-24

## Context
The bot had no release and no server. `docker-compose.yml` starts it together with PostHog and ClickHouse, which need more memory than the bot, its database and its queue together. The operator has fewer than five sites.

## Decision
1. **SEO-Bot runs on C2** at `seo-bot.quantumaipartners.com`, deployed by `Quantum-L9/l9-deploy` from a release tag. `.l9/deployment.yaml` is the only description of that deployment.
2. **PostHog is the hosted service.**
3. **Spending is limited in the contract:** `DAILY_SPEND_CAP` 1 USD per site per day as a hard stop, and `DEFAULT_CLIENT_MONTHLY_BUDGET` 20 USD per site per month as the target. The operator locked both on 2026-12-24.
4. **The model-spend ledger is on a persistent volume.** It lives in `.l9/build-intelligence`, so a release must not empty it.
5. **The intelligence plane starts at `observe`** and memory is `disabled`. Both are changes to the contract when the operator wants more.
6. **Website-Bot stays in GitHub Actions.** It is a build job, not a service.

## Rationale
- The other products on C2 are deployed the same way, so one procedure covers backup, rollback and proof.
- A limit in a reviewed file cannot be loosened by an unreviewed change to a vault.

## Consequences
- Changing a limit or a rollout stage is a pull request and a release.
- Paid Google Maps lookups stay off (ADR-0026) until the operator turns them on for this deployment.

## Alternatives Considered
- **The Compose stack on C2.** Rejected: it brings its own PostHog and publishes ports past Caddy.
