<!-- L9_META: layer=architecture, role=site_write_retirement_adr, status=accepted, version=1.0.0 -->
# ADR-0021: SEO-Bot Has No Site-Source Write Path

## Status
Accepted by the operator on 2026-12-22. It amends ADR-0009 and ADR-0016. Decision 3 is superseded by ADR-0022 (accepted 2026-12-23).

## Date
2026-12-22

## Context
ADR-0001 says SEO-Bot does not take part in site building or deployment and cannot directly modify Astro source. The code had drifted from that: `src/services/site-deployment.ts` could write a client's site through the GitHub Contents API, fire a Vercel deploy hook and dispatch `build-site` to Website-Bot. `serp:execute-surpass-plans` was its caller. The job shipped disabled, and AGENTS §9 called the path "gated, not blessed".

A gated path is still a path. It needed a repo:write token and a deploy hook per client, stored raw in `clients.config`, and one `enabled` flip would have started writes to live sites. Website-Bot owns site source, so two systems could have changed the same files.

Campaign WB-SB-CONVERGENCE-01, lane SB-2, removed the path in code. This ADR records that decision.

## Decision
1. **No site-source write.** SEO-Bot never changes customer website source, repositories or deployments. There is no GitHub Contents write, no deploy hook call and no build dispatch. Website-Bot owns all three.
2. **Surpass plans are proposals.** `serp:execute-surpass-plans` records each autonomous surpass action in `action_log` as `pending_approval`, with `metadata.proposalOnly = true`, its target and its proposed value. A gap and its proposals commit in one transaction.
3. **Acknowledging is a record.** The approvals page shows the target and value of a proposal and offers "Acknowledge (record only)". That sets the row to `approved`. No code acts on it.
4. **No write credentials.** Onboarding asks for a repository and branch only, which name the target of a proposal. When a client names no repository, `WEBSITE_BOT_REPO` and `SITE_SOURCE_BRANCH` name it. Every resolved target is dry-run. `SITE_DEPLOY_DRY_RUN` switches nothing.
5. **The job stays disabled by default** and off `TRIGGERABLE_JOBS`. Enabling it only starts the proposal records.
6. **Bringing a write path back** needs operator sign-off and an ADR that supersedes this one (AGENTS §9).

### Amendments
- **ADR-0009**, amendment of 2026-11-29, "Boot order": `scripts/request-site-build.ts` is no longer an entry point. It is a stub that loads no secret, makes no request and exits non-zero. The rest of ADR-0009 stands.
- **ADR-0016**, decision 6, "Explicitly out of scope" and the out-of-ladder capabilities: the "gated live-site write path" no longer exists. `serp:execute-surpass-plans` stays off the allow-list. `INTELLIGENCE_ALLOW_SITE_MUTATION` remains a lock on any job classed as site-mutating, and no such job exists. The rest of ADR-0016 stands.
- **ADR-0008** (proposed), step 3, asks for compensation before "future live-site mutation steps". There are none to register.

## Rationale
- It restores ADR-0001: one owner per site, and it is not SEO-Bot.
- Removing the capability is stronger than gating it. There is no flag, token or stored config left to get wrong.
- Proposals keep the value of the surpass plan: what to change, where and why.

## Consequences
- Nobody applies a proposal automatically. An operator carries an acknowledged proposal to Website-Bot by hand until a handoff exists.
- Enabling the job adds rows to the approval queue at every risk level, not only CRITICAL.
- Client rows created earlier may still hold a raw write token or deploy hook. They have no use for writing and should be removed and revoked.
- Registration readiness still reads a client repository through its `env://` credential reference. That is a read, and this ADR does not change it.

## Alternatives Considered
- **Keep the path gated.** Rejected: it contradicts ADR-0001 and keeps write credentials in the database for a capability nobody may use.
- **Delete the job as well.** Rejected: the plan's actions would then reach nobody.
- **Send proposals to Website-Bot now.** Deferred: it needs a contract both repositories agree on.

## Validation / Evidence
- `tests/services/plan-executor.test.ts`: no outbound request for any client config, one transaction per gap, no duplicate on a re-run, and a failed insert fails the job.
- `tests/services/site-deployment.test.ts`, `tests/services/site-deployment-config.test.ts`: every target resolves to dry-run.
- `tests/api/dashboard.test.ts`: a proposal shows its target, value and record-only control.
- `tests/scripts/add-client.test.ts`: onboarding neither asks for nor stores a write credential.
- `INTEL-06` in `scripts/intelligence/verify-invariants.ts`: no surpass proposal is logged as executed.

## Related Artifacts
- `src/services/plan-executor.ts`, `src/services/site-deployment.ts`, `src/services/site-deployment-config.ts`
- `src/api/dashboard.ts`, `src/core/scheduler.ts`
- `scripts/add-client.ts`, `scripts/request-site-build.ts`, `scripts/validation/gate-registry.ts`
- `AGENTS.md` §9

## Open Questions
- How does an acknowledged proposal reach Website-Bot? No contract exists yet.
- `.env.example` still describes the retired write path in its comments (TODO.md item 1).
