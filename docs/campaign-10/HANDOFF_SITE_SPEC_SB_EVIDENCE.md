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

Until the Website-Bot fundamentals PR publishes 1.9.0, the field is typed locally
(`HandoffDiscoverabilitySiteSpec`, the v1 spec without SEO-Bot's `capabilities`) and read
from the validated handoff body. Parity evidence is added when the CTO relays the 1.9.0
digest.

## Evidence

Failing before: `tests/api/register-site-spec.test.ts` on `origin/main` (registration is
unchanged between `60be611` and `51ef2c1`): 5 failed, 1 passed. The test that passes is
"a legacy hand-written spec stays readable", which is true on main as well. On this branch,
6 passed.
