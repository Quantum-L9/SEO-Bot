# Campaign 10 — Handoff site spec evidence (SEO-Bot side, D-7)

Lane `c10-handoff-site-spec-sb`. Spec: [`HANDOFF_SITE_SPEC_SB_SPEC.md`](HANDOFF_SITE_SPEC_SB_SPEC.md).

## Behaviour

| Handoff                                     | Stored in `clients.config`                                                                                                                                                                                                                          | Verifier                                                                       |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| carries a valid `discoverability_site_spec` | `discoverability.site_spec` (the v1 spec), `discoverability.site_spec_digest` (sha256 of its canonical JSON), `discoverability.site_spec_contract_id`, `discoverability.capabilities.verify = true`; `discoverability_site_spec_status: "provided"` | runs on the next `vitals:verify-discoverability` fan-out, with no other config |
| carries an invalid spec                     | nothing: HTTP 400 `invalid discoverability_site_spec` with the loader's issues, before any read or write                                                                                                                                            | —                                                                              |
| carries no spec                             | today's config plus `discoverability_site_spec_status: "site_spec_unavailable"`; the `discoverability` block is not touched                                                                                                                         | off (unchanged)                                                                |
| re-handoff with a changed spec              | the spec and digest are replaced; `discoverability.site_spec_change = {previous_digest, digest, contract_id, changed_at}` with `changed_at` = the handoff's `emitted_at`                                                                            | keeps running                                                                  |

- The spec is validated with the existing loader's schema (`siteSpecSchema`). A spec that
  carries `capabilities` is refused: a handoff cannot switch on submission or the monitors.
- Capabilities an operator already enabled (`submit`, `rank_monitor`, `citation_monitor`)
  survive a re-handoff; only `verify` is set.
- The loader reads `discoverability.site_spec` when present, otherwise the legacy
  hand-written block, so existing clients are unaffected.

## Bot-interop 1.9.0

`packages/bot-interop` and `contracts/BOT_INTEROP_PARITY.json` are copied byte for byte from
Website-Bot PR #407 at head `4543515d520c24924504802a0bceadd4a3e9e406` (package version
1.9.0). The copy was checked as follows:

- `diff -r` against `git archive` of that head shows no difference outside the untracked
  `dist/` and `node_modules/`.
- `node scripts/validate-interop-parity.mjs` prints
  `{"ok":true,"set_digest":"5dde96283df44bdff9227ee0f5ef2a6c7bc93606c6eafe8653a5044d753e6a25","files":10,"shared_contracts":1}`.
- `contracts/WEBSITE_INTELLIGENCE_LOCK.json` is unchanged and matches the head (sha256
  `6e6e1d89…535ef8`).
- The package's own suite (`npm test` in `packages/bot-interop`) passes 62 of 62.

Registration now reads `discoverability_site_spec` from bot-interop's
`WebsiteFactoryHandoffV3` (`DiscoverabilitySiteSpecV1`), and the local type is gone.

Bot-interop 1.9.0's `assertWebsiteFactoryHandoffV3` validates the spec's shape. A refusal of
the spec is answered as `invalid discoverability_site_spec`, the same as a refusal by the
site-spec loader, which still runs afterwards. The loader alone refuses `capabilities`.

## Registration rate limit (CTO ANSWER, CodeQL `js/missing-rate-limiting`)

`/api/clients/register` is in the strict set of the app's own limiter: `src/api/security.ts`,
`isStrictRateLimited`, 10 requests per IP per minute. That limiter runs `onRequest`, before
auth.

`tests/api/register-rate-limit.test.ts` wires the limiter and the real registration route the
way `src/api/index.ts` does. It proves four things:

- 10 registrations succeed;
- the 11th gets 429 with `Retry-After`;
- the 11th never reaches the handler, so no further insert is made;
- another IP keeps its own budget, and unauthenticated floods are limited too.

CodeQL does not model that hook, so the alert is a false positive.

## Evidence

Failing before: `tests/api/register-site-spec.test.ts` on `origin/main` (registration is
unchanged between `60be611` and `51ef2c1`): 5 failed, 1 passed. The test that passes is
"a legacy hand-written spec stays readable", which is true on main as well. On this branch,
7 passed, plus 2 in `tests/api/register-rate-limit.test.ts`.
