# WB-SB-CONVERGENCE-01 — Website-Bot / SEO-Bot convergence

Audit baselines: Website-Bot `8151acc`, SEO-Bot `6786637` (both `main`, 2026-12-22).
Scope: repair and qualify the existing interoperability. No new dependency,
service, module, transport or contract version. The Website-Bot copy of this ledger
is `docs/campaigns/wb-sb-convergence-01/README.md` in that repository (#517).

## Operator decisions

| #   | Decision                                                                                                                            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 1   | SEO-Bot's site-source write path is retired in code; handoff and ack contract fields are unchanged.                                 |
| 2   | Surveillance activation no longer depends on the maintenance-write probe.                                                           |
| 3   | A registration failure after a qualified publish ends the run with exit 0 and onboarding recorded as incomplete.                    |
| 4   | A timed-out paid request is not re-sent; 429/502/503/504 keep one retry.                                                            |
| 5   | Website-Bot lanes are stacked on the Campaign 15 stack, because the stage manifest conflicts with #456–#512 when built from `main`. |

## Finding ledger

| ID  | Sev      | Finding                                                                                        | Owner | Result                              |
| --- | -------- | ---------------------------------------------------------------------------------------------- | ----- | ----------------------------------- |
| F1  | High     | A resume with a fully accepted artifact chain still required a live SEO-Bot.                   | WB    | Fixed, #515                         |
| F2  | High     | An unrelated resume refusal cleared the resume flag and re-bought accepted SEO content.        | WB    | Fixed, #515                         |
| F3  | High     | A registration failure or the 202 answer failed a deployed, receipt-finalized run.             | WB    | Fixed, #516                         |
| F4  | Critical | SEO-Bot could write customer site source through the GitHub contents API.                      | SB    | Fixed, SEO-Bot #228                 |
| F5  | High     | A failed re-registration deactivated a verified client and overwrote its config.               | SB    | Fixed, SEO-Bot #229                 |
| F6  | Med      | Surveillance activation was gated on a write probe that assumes hand-editable source.          | SB    | Fixed, SEO-Bot #229                 |
| F7  | High     | Website-Bot's default credential reference was outside SEO-Bot's allow-list.                   | SB    | Operator setting, SEO-Bot #229      |
| F8  | Med      | A timed-out paid POST was re-sent; SEO-Bot returned deterministic failures as 502/503.         | WB+SB | Fixed, #515 and SEO-Bot #232        |
| F9  | Med      | Website-Bot accepted artifacts without checking type, schema, producer, client or build.       | WB    | Fixed, #515                         |
| F10 | High     | No CI path ran the parity validator; SEO-Bot tests caught source drift, not lock drift.        | both  | Fixed, Website-Bot #517 and this PR |
| F11 | Med      | The handoff JSON schema rejected Website-Bot's own handoff; the lock named a nonexistent file. | WB    | Fixed, Website-Bot #517             |
| F12 | Med      | A re-emitted handoff got a new digest and re-queued paid baselines.                            | WB+SB | Fixed, #516 and SEO-Bot #229        |
| F13 | Med      | Discoverability surveillance was not reconciled at registration.                               | SB    | Fixed, SEO-Bot #229                 |
| F14 | Med      | FAQ optimization looked up the content plan under the wrong client id.                         | SB    | Fixed, SEO-Bot #232                 |
| F15 | Low      | Redundant second preflight; missing-API-key status mismatch; unbounded preflight files.        | WB/SB | Fixed, #515, SEO-Bot #229, #232     |
| F16 | Low      | Stale documents: unrelated `website_factory_integration.yaml`, obsolete publish workflow.      | both  | Fixed, Website-Bot #517 and this PR |

## Before and after

| Situation                                                     | Before                            | After                                                                                    |
| ------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------- |
| Resume, SEO-Bot offline, artifacts accepted                   | Preflight failed the run          | No SEO-Bot request; stages rehydrate verified artifacts                                  |
| Resume refused for an unrelated reason                        | Accepted SEO content bought again | Hydration follows the run's original resume intent and lineage checks                    |
| A leg that must be bought, SEO-Bot offline                    | Failed                            | Still fails closed, with the existing typed code                                         |
| Paid request times out                                        | Sent a second time                | Fails promptly, typed, not re-sent                                                       |
| Artifact of the wrong type, schema, producer, client or build | Accepted                          | Refused, `SEO_BOT_CAPABILITY_MISMATCH`                                                   |
| Registration unavailable after publish                        | Run failed                        | Exit 0; `seo-bot-registration-state.json` records the reason; no acknowledgement written |
| SEO-Bot answers 202 not-ready                                 | `HANDOFF_ACK_MISMATCH`            | Recorded as registered, maintenance not ready                                            |
| Re-run with a valid acknowledgement                           | Re-sealed and re-posted           | Stored handoff reused, no request                                                        |
| Acknowledgement contradicts the handoff                       | Hard failure                      | Hard failure (unchanged)                                                                 |
| Vendored `bot-interop` source drift, SEO-Bot                  | `design-blindness.test.ts` failed | The same test and the `ci` job's `make validate` step fail                               |
| Lock, extra-file, identity or set-digest drift, SEO-Bot       | Detected only by hand             | The `ci` job's `make validate` step and `pr-check` fail                                  |

## Qualification evidence

Fixtures, replay server and injected fetch only. No paid call, deployment or
production change. Full suites were not run locally; hosted CI owns them.

| Scenario                          | Evidence                                                                                        | Result                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Healthy SEO-Bot                   | Real Website-Bot emitter bridged to the real SEO-Bot register route                             | 201, acknowledgement stored                                   |
| SEO-Bot offline, valid artifacts  | `seo-build-intelligence-preflight`, `wb-resume-budget`, `redesign-content-authority` unit tests | Pass, zero requests at stage level                            |
| Missing mandatory content         | `wb-1-seo-bot-typed-errors.test.ts` (422)                                                       | Pass                                                          |
| Timeout and transient failure     | `aud2-f9-seo-bot-retry.test.ts`                                                                 | Pass                                                          |
| Authentication failure            | Emitter 401 test; bridge with a wrong key                                                       | Pending recorded, key absent from output                      |
| Contract mismatch                 | `seo-bot-leg-artifact-contract.test.ts`; one-byte parity mutations                              | Refused; validator exits 1                                    |
| Optional research unavailable     | `preflight-first-party-seo.test.ts`                                                             | Pass, unchanged                                               |
| Registration unavailable          | `handoff-emitter-v3.test.ts`, `wb-2-registration-resume-runner.test.ts`                         | Exit 0, pending, no acknowledgement                           |
| Duplicate registration            | SEO-Bot register tests; bridge replay                                                           | Recorded acknowledgement returned; no probe, write or enqueue |
| Changed site specification        | SEO-Bot `register-site-spec.test.ts`                                                            | Verify job queued                                             |
| Failed discoverability validation | Discoverability gate untouched by this campaign                                                 | Unchanged                                                     |
| Improvement proposal              | SEO-Bot `plan-executor.test.ts`; no non-GET GitHub or Vercel path                               | Proposal recorded, no mutation                                |

Not proven locally: the zero-request resume through the full pipeline
(`tests/e2e-replay`) needs Chromium, which this environment lacks.

## Dependency evidence

No `package.json` dependency, lockfile or `packages/bot-interop` change in any
Website-Bot branch. SEO-Bot adds one `package.json` script entry
(`interop:parity`) and no dependency. Parity set digest is unchanged:
`16ab4bd8d153a12cbc703b58436ef5b4c8f4d141a78015b44d386c15a6fba994`.

## Pull requests and order

| Repository  | PR      | Lane                                     | Base      |
| ----------- | ------- | ---------------------------------------- | --------- |
| SEO-Bot     | #228    | Retire site-source mutation              | `main`    |
| SEO-Bot     | #229    | Registration correctness                 | `main`    |
| SEO-Bot     | #232    | Error classification and lookups         | `main`    |
| SEO-Bot     | this PR | Contract hygiene                         | `main`    |
| Website-Bot | #515    | Resume independence, intelligence client | #511 head |
| Website-Bot | #516    | Registration decoupled from publication  | #515      |
| Website-Bot | #517    | Contract hygiene                         | #516      |

SEO-Bot #228 merges before this PR: `contracts/website_factory_integration.yaml`
states that SEO-Bot does not write site source, which is true once #228 has
landed. The other SEO-Bot PRs are independent of each other. #516 accepts both
the old and the new SEO-Bot registration responses. The Website-Bot PRs merge
bottom-up after the Campaign 15 stack.

## Remaining items

- `SEO_BOT_SITE_GITHUB_TOKEN` is not a built-in site credential name: ADR-0009
  fixes that list. Until the operator adds it to `SITE_CREDENTIAL_ENV_NAMES`, a
  handoff that references it registers with maintenance not ready.
- The legacy assembler is still the default end-to-end plan; its retirement is
  owned by C11 M5 (#456, #458).
- No proposal return path from SEO-Bot to Website-Bot exists. Proposals end as
  SEO-Bot records and an operator notification. Building one is new surface and
  was not done.
- The recorded real-versus-real fixtures are stale. Re-recording needs paid
  calls and operator authorization.
- `contracts/WEBSITE_INTELLIGENCE_LOCK.json` still carries stale wording.
  Correcting it changes the shared parity digest and needs a synchronized
  change in both repositories.
- `client.domain` is still derived from the deployment host. Changing it could
  give an already registered client a second SEO-Bot row.
- #512 changes `ReleaseReceiptFinalizerStage.ts` without a stage-manifest
  entry; the manifest check fails on that head.
- `main` fails the stage-manifest check for `compiler-realization` since #514,
  and so does the #456 head, which contains `main`. A repair for `main` exists
  locally (`agent/claude/wbsb-wb0`, one manifest entry) and is unpublished
  because it conflicts with #456 in the same history array.
- Five tests in `wb-1-resume-after-build.test.ts` and the boundary validator
  fail on the unmodified #511 head.
- The pending registration record is outside the evidence index.
- A different handoff with an identical timestamp and a failed probe gets 202
  from SEO-Bot although nothing of it is stored.
- The runner's own `EVIDENCE_RESUME_CONFLICT` still leaves the build row
  marked running.
