# SB-1: SEO-Bot — Campaign 11 (wb-c11-sce-gdr-02) commercial reactivation, content authority and surveillance

Campaign wb-c11-sce-gdr-02 (resumed), under Master CTO session_013kCcgM3ztiQcyRSB7YF8YD. Founder directive 2026-12-15 "WEBSITE-BOT + SEO-BOT COMMERCIAL REACTIVATION".
SEO-Bot produces research, content, observations and improvement proposals. Website-Bot (WB-1) owns semantic realization. SEO-Bot never mutates a customer site directly.

## AUTHORITY AND WRITE STATUS (read first)
- Write target: Quantum-L9/SEO-Bot ONLY, on your own agent branches from fetched origin/main (`bce953fb` at commissioning). You own the existing PRs #215 and #216.
- Read-only: Quantum-L9/Website-Bot (owned by WB-1), Quantum-L9/l9-semantic-compiler-engine, Quantum-L9/.github.
- Website-Bot consumption defects: a CTO-QUESTION "WB-DEFECT"; the master routes it to WB-1. A contract or interop version change that Website-Bot must adopt is a CTO-QUESTION before you publish it.
- No paid provider calls (use recorded or fixture providers), no live surveillance against non-approved targets, no production change, no new credentials, no deploy, no altered verification requirement. Founder-approved targets only. Name each target and its approval source, or mark it UNKNOWN and do not run it.

## CURRENT FACTS (master census, observed 2026-12-15 via REST)
- #215 `claude/campaign-10-handoff-site-spec` head 9cd70b8a, open, behind: Campaign 10 D-7 onboard discoverability surveillance from the handoff site spec.
- #216 `claude/c10-contract-1.2.0-sb` head e3e2d0e9, DRAFT, behind: discoverability contract 1.2.0 adoption (transport ids map to the surveillance module, no not-run cliff).
- Other open: #204, #219, #220 (dependabot). Not in your lane unless they block it.

## OBJECTIVE AND PHASES
Phase 0, continuity. Deep-read the Campaign 10 research, content, economics and discoverability specs, the content-authority interfaces, and the client registration and surveillance mechanisms. Reconcile the historical readiness ledger against current source, PRs and execution evidence. Do not restart the architecture.
Phase 4:
1. Verify the content and research contracts against Website-Bot's actual consumption.
2. Reconcile bot-interop version, provenance and package parity.
3. Complete #215's automatic surveillance enrollment.
4. Complete #216's discoverability contract adoption.
5. Verify registration, the changed-spec handoff and repeat-registration behavior.
6. Verify real surveillance execution against approved targets.
7. Keep missing evidence, failed checks and inapplicable obligations distinct.
8. Verify combined build economics and bounded provider spend.
Phase 2 support. Make sure the recorded-provider replay produces the real per-run content package that WB-1's QAP compile consumes, from inputs/quantum_ai_partners/domain_spec.normalized.yaml (in Website-Bot), with 0 paid calls.
Phase 3 support. Fix content defects WB-1 routes to you at the reusable mechanism, never as one-off copy, and propose improvements as observations.
Phase 5 (your share). Contribute your spend lines to the master's single Founder decision packet: fresh research and content authoring, maximum spend and purpose. Run nothing paid before the master relays the answer.
Phase 6 (prepare only): connect the qualified website handoff to automatic surveillance.

## SPEC
Spec file: docs/campaigns/campaign-11-sce-gdr-02/SB-1-REACTIVATION.md

### Acceptance
- #215 and #216 are finished, green and merge-ready, with registration, changed-spec and repeat-registration behavior proven by tests that actually ran.
- Interop version, provenance and package parity with Website-Bot are shown by an executed check, not by reading.
- The recorded-provider content package for QAP is produced with 0 paid calls proven from receipts, and its digest is reported for WB-1.
- Surveillance results keep missing, failed and inapplicable distinct. Every target names its approval source.
- Full local suite run and reported with counts. No skip or weakened test.
- Every claim labeled observed, inferred or UNKNOWN with file:line.

## PUBLISH
Each lane PR: `python3 ops/autonomy/l4_local.py authorize-release`, then as a separate call `PR_REMEDIATE=1 make pr`. Own each PR to green and report `CTO-STATUS: ready-to-merge <repo>#<n> <head>`. The master merges SEO-Bot PRs after verification.

## Recorded decisions (master answer MC-A292, 2026-12-15)

- SEO-Bot #216: merged by the master at 10b1d9f1 (merge cb38bd08), after REST verification (green, mergeable_state clean, 0 unresolved threads).
- #215 CodeQL `js/missing-rate-limiting`: fix the code, never the gate. Changing the org CodeQL workflow or dismissing the alert is refused, because either would weaken a security control. Register a real rate limiter on `/api/clients/register` with `@fastify/rate-limit` (official Fastify plugin), pinned to an exact version compatible with the repository's Fastify major, after checking its current docs. Tests prove 429 when the limit is exceeded, and that normal and repeat registration still pass. The dependency addition is authorized for this purpose only. If `make pr`'s footprint check refuses `package.json` or the lockfile on #215, publish them as the stacked child it names with `PR_STACK=auto PR_REMEDIATE=1 make pr`.
- WB-DEFECT, interop parity drift on Website-Bot main (WB #442 changed `content-rules.ts` and `website-intelligence.ts` without regenerating `contracts/BOT_INTEROP_PARITY.json`): the recommendation is accepted. WB-1 regenerates the manifest (`--write`) in a Website-Bot PR. Once it merges, SB-1 ports the two files and the identical manifest into #215 in one push. #215 keeps its current manifest until the master relays WB-1's merged head.
- Surveillance targets: no target has a named approval source. Surveillance stays NOT RUN and UNKNOWN. SB-1 does not choose targets. This goes into the Founder's Phase 5 decision packet.
- Spend: the cap is $0. No paid call of any kind until the Founder answers the Phase 5 paid-work decision. Recorded replay only.
- Lane spec file: this file, committed on #215, written from the brief verbatim plus these decisions.
- `/revops` "pipeline advancement" failure in the QAP replay: recorded as an observation. WB-1 owns its routing.
- PR monitoring: checked by hand on each wake (PR activity subscription is unavailable on this surface).
