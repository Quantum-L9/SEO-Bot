# Architecture Decision Records (ADRs)

This directory contains the canonical Architecture Decision Records for the L9 SEO Bot. These documents capture the major architectural, operational, and strategic decisions that define the system's behavior and constraints.

## Index

| ADR | Topic | Status | Date |
|-----|-------|--------|------|
| [ADR-0001](ADR-0001-single-purpose-dedicated-bot.md) | Single-Purpose Dedicated SEO Bot | accepted | 2026-06-14 |
| [ADR-0002](ADR-0002-multi-tenant-architecture.md) | Multi-Tenant Architecture | accepted | 2026-06-14 |
| [ADR-0003](ADR-0003-tiered-llm-token-efficiency.md) | Tiered LLM Token Efficiency | accepted | 2026-06-14 |
| [ADR-0004](ADR-0004-bullmq-job-queue-architecture.md) | BullMQ Job Queue Architecture | accepted | 2026-06-14 |
| [ADR-0005](ADR-0005-posthog-behavior-intelligence.md) | PostHog Behavior Intelligence | accepted | 2026-06-14 |
| [ADR-0006](ADR-0006-competitor-kill-chain.md) | Competitor Kill-Chain Pattern | accepted | 2026-06-14 |
| [ADR-0007](ADR-0007-reproducible-assurance.md) | Reproducible Assurance | accepted | 2026-07-19 |
| [ADR-0008](ADR-0008-autonomy-runtime-controls.md) | Autonomy Runtime Controls | proposed | 2026-07-15 |
| [ADR-0009](ADR-0009-infisical-secrets-plane.md) | Infisical Secrets Plane | accepted | 2026-08-11 |
| [ADR-0010](ADR-0010-build-time-website-intelligence-interface.md) | Build-Time Website Intelligence Interface | accepted | 2026-08-14 |
| [ADR-0011](ADR-0011-search-reasoning-and-provider-isolation.md) | Search, Reasoning, and Provider Isolation | accepted | 2026-08-14 |
| [ADR-0012](ADR-0012-competitive-landscape-authority.md) | CompetitiveLandscape Ranking Authority | accepted | 2026-08-14 |
| [ADR-0013](ADR-0013-seo-content-blueprint-and-content-compiler.md) | SEOContentBlueprint and Strategic Content Compiler | accepted | 2026-08-14 |
| [ADR-0014](ADR-0014-answer-engine-observation.md) | Answer Engine Observation Measurement Adapter | accepted | 2026-08-14 |
| [ADR-0015](ADR-0015-reporting-sql-plane.md) | Reporting SQL Plane (governed read contract) | accepted | 2026-08-31 |
| [ADR-0016](ADR-0016-intelligence-plane.md) | Intelligence Plane (the bot consumes its own SQL) | accepted | 2026-08-31 |
| [ADR-0017](ADR-0017-deepseek-transport-retry.md) | Bounded Transport Retry in the Direct DeepSeek Adapter | proposed | 2026-11-29 |
| [ADR-0018](ADR-0018-llm-port-task-profiles.md) | LLM Port with Named Task Profiles (DeepSeek default, router optional) | proposed | 2026-11-29 |
| [ADR-0019](ADR-0019-semantic-judge-enforcement.md) | Semantic-Judge Enforcement and the Evidence-Bound Judge Report | proposed | 2026-11-29 |
| [ADR-0020](ADR-0020-mandatory-discoverability.md) | Discoverability Is a Mandatory Product Acceptance Obligation | proposed | 2026-12-04 |
| [ADR-0021](ADR-0021-site-source-write-retirement.md) | SEO-Bot Has No Site-Source Write Path | accepted | 2026-12-22 |
| [ADR-0022](ADR-0022-acknowledged-proposals-feed-the-release-loop.md) | Acknowledged Proposals Feed the Release Loop | accepted | 2026-12-23 |
| [ADR-0024](ADR-0024-site-wide-internal-link-plan.md) | One Deterministic Plan Decides a Site's Internal Links | proposed | 2026-12-24 |

> ADR-0010–ADR-0014 form the `redesign-improve/v1` architecture pack
> (accepted 2026-08-14). They amend ADR-0001 and ADR-0003; ADR-0001 through
> ADR-0009 remain in force except where explicitly amended.

> ADR-0015 and ADR-0016 form the `sql-planes/v1` pack (accepted 2026-08-31).
> ADR-0015 defines the governed read contract; ADR-0016 makes the bot its
> primary consumer. Neither amends an earlier ADR: the intelligence plane
> proposes into the existing execution policy and approval flow rather than
> widening it, and the gated site-deployment path (AGENTS §9) is untouched.

> ADR-0021 (accepted 2026-12-22) records that the site-deployment
> path no longer exists. It amends ADR-0009 and ADR-0016.

> ADR-0022 (accepted 2026-12-23) supersedes decision 3 of ADR-0021: an
> acknowledged proposal may be read by Website-Bot and measured after its
> release. SEO-Bot still writes no site.

> ADR-0023 (accepted 2026-12-24): every ranking names the search market it was
> read in, and nothing compares two markets.

> ADR-0026 (accepted 2026-12-24): the local pack and Google Maps are stored apart
> from organic rankings. Maps is a paid search and is off by default.

> ADR-0027 (accepted 2026-12-24): production runs on C2, deployed by l9-deploy from a release tag. PostHog is
> the hosted service. The spending limits are in `.l9/deployment.yaml`.

> ADR-0028 (accepted 2026-12-25): [findings from search and behavior](ADR-0028-growth-findings-and-their-limits.md)
> ADR-0029 (accepted 2026-12-27): [Advertising-Bot asks and reports through two contracts](ADR-0029-advertising-bot-asks-and-reports-through-two-contracts.md)
> ADR-0030 (accepted 2027-01-02): [Search Console is read by a user's consent](ADR-0030-search-console-is-read-by-consent.md)
> compare a client with itself, and a verdict is withheld while another explanation stands.

> ADR-0025 (accepted 2026-12-24): findings about a declared place propose better
> existing pages, never a page per place, and are judged in that place.

## Format

All ADRs must follow the standard format defined in `CONTRIBUTING.md`, including Title, Status, Date, Context, Decision, Rationale, Consequences, Alternatives Considered, Validation/Evidence, Related Artifacts, and Open Questions.
