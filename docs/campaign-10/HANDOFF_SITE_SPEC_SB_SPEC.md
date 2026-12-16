# Campaign 10 — Discoverability site spec from the handoff (SEO-Bot side, D-7)

Status: spec committed first (GMP phase 0). Lane `c10-handoff-site-spec-sb`, builder: coding
agent. Base: `origin/main` @ `51ef2c1`.

## Objective

Onboarding a client from the Website-Bot handoff must give automatic discoverability
surveillance, with no hand-written client config. The Website-Bot fundamentals lane adds an
optional `discoverability_site_spec` field to the handoff contract in bot-interop 1.9.0. Its
shape is exactly SEO-Bot's `l9.discoverability-site-spec/v1`.

## Scope

- `src/api/clients/register.ts` (the client registration from the Website-Bot handoff);
- `src/modules/web-vitals/discoverability-site-spec.ts`;
- `packages/bot-interop` (copy only);
- `contracts/BOT_INTEROP_PARITY.json`;
- tests, `docs/campaign-10/`.

Standing hold: no paid or live calls.

## Acceptance criteria (verbatim from the CTO brief)

- When a handoff carries `discoverability_site_spec`, registration validates it with the
  existing site-spec loader. It must fail closed on an invalid spec: a clear error, and no
  partial registration.
- It stores the spec as `clientConfig.discoverability.site_spec` and sets
  `capabilities.verify: true`. Submission and the rank and citation monitors stay off until
  explicitly enabled.
- When a handoff has no site spec, today's behavior is unchanged: verify stays off, and the
  client is flagged `site_spec_unavailable`.
- Re-registration with a changed site spec updates it deterministically and records the
  change.
- **Bot-interop 1.9.0:** until the Website-Bot fundamentals PR publishes 1.9.0, code against
  a local type with exactly the v1 site-spec shape. When the CTO relays the 1.9.0 digest,
  copy `packages/bot-interop` byte for byte from that Website-Bot head, update
  `BOT_INTEROP_PARITY.json`, and switch to the import. Do not mark the PR ready before parity
  holds.
- **Tests:** registration with a spec sets verify on and stores the spec; an invalid spec is
  refused; a missing spec keeps the legacy behavior; and the verifier job then runs for that
  client with no extra config, using a local stub origin.

## Workflow

GMP phases 0 to 6. The full suite is NOT RUN in chat; CI owns it. The PR records
failing-before and passing-after evidence.
