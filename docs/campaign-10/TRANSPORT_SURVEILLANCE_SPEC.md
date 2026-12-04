# Campaign 10 — Transport surveillance (SEO-Bot side, F-012)

Status: spec committed first (GMP phase 0). Lane `c10-transport-surveillance-sb`, builder:
coding agent. Base: `origin/main` @ `60be611`.

## Scope

Paths:

- `src/modules/web-vitals/` (the verifier and job from #210);
- `src/services/outbound-guard.ts`, for reuse only;
- `src/core/config.ts`, the scheduler registration;
- tests, `docs/campaign-10/`, and an ADR-0020 amendment.

Out of scope: the research-lane and content-lane files.

Standing hold: no live network calls in tests. Local TLS servers and fixtures only.

## Acceptance criteria (verbatim from the CTO brief)

- The existing post-deploy discoverability verifier, the same job with the per-client
  `capabilities.verify` switch and no new framework, also checks the live production
  origin's transport security:
  - **(a) Certificate:** it validates against the system trust store; its hostname matches
    the canonical host and declared aliases; it is not expired.
  - **(b) Expiry window:** an alert when expiry is less than 21 days away (configurable),
    escalated to critical at 7 days.
  - **(c) Certificate change:** a recorded change of issuer or certificate between runs
    produces an informational finding with the old and new values. Store the last-seen
    fingerprint with the existing verifier evidence or state mechanism. If that needs a
    migration, raise a CTO-QUESTION first.
  - **(d) HTTPS enforcement:** `http://` to the canonical host and to each alias answers 301
    or 308 to the `https://` canonical URL, with at most 2 hops and no loops.
  - **(e) Canonical-domain redirect:** the non-canonical host (apex or www) redirects 301 or
    308 to the canonical one.
  - **(f) Mixed content:** no `http:` subresources on https pages (src, href for stylesheets
    and icons, srcset, and CSS url() in inline styles).
  - **(g) HSTS:** recorded as present or absent. Finding severity follows the shared
    contract; until the contract has it, report it as informational.
- Every request goes through `outbound-guard.ts`, with manual redirects and destination
  checks. Certificate inspection uses Node's TLS socket with SNI, and never disables
  verification for the verdict; capture details with a separate inspection that never
  affects the pass or fail result.
- Findings reuse the existing notification path, with the check id, URL and evidence.
- Check ids align with the Website-Bot shared contract. Website-Bot will add transport
  checks in contract 1.2.0 (its production-fundamentals lane). Propose exact check ids in a
  CTO-QUESTION early, so both repositories use the same names. Until then, keep the ids in a
  local constant table, mapped in one place.
- Tests use local HTTPS servers with generated test certificates, for an expired
  certificate, a wrong hostname, a self-signed certificate, near-expiry at 20 and 6 days,
  and a changed issuer. They also cover the http-not-redirected, redirect-loop,
  apex-not-redirected and mixed-content cases, and a known-good origin that passes. No real
  host is ever contacted.

## Workflow

GMP phases 0 to 6. The full suite is NOT RUN in chat; CI owns it. The PR records
failing-before and passing-after evidence.
