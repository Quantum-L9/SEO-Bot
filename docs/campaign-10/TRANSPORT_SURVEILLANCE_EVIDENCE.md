# Campaign 10 — Transport surveillance evidence (F-012)

Lane `c10-transport-surveillance-sb`. Spec: [`TRANSPORT_SURVEILLANCE_SPEC.md`](TRANSPORT_SURVEILLANCE_SPEC.md).
Design and check ids: ADR-0020 amendment 1.

## Proposed check ids (for Website-Bot contract 1.2.0)

Named once, in `TRANSPORT_CHECK_IDS` (`src/modules/web-vitals/transport-checks.ts`).

| Criterion                     | Check id                            | Severity                             |
| ----------------------------- | ----------------------------------- | ------------------------------------ |
| (a) certificate               | `transport.certificate_valid`       | critical                             |
| (b) expiry window             | `transport.certificate_expiry`      | warning < 21 days, critical ≤ 7 days |
| (c) certificate change        | `transport.certificate_changed`     | info                                 |
| (d) HTTPS enforcement         | `transport.https_enforced`          | critical                             |
| (e) canonical-domain redirect | `transport.canonical_host_redirect` | critical                             |
| (f) mixed content             | `transport.no_mixed_content`        | critical                             |
| (g) HSTS                      | `transport.hsts`                    | info                                 |

## Decisions (lane-local)

- Last-seen certificates are appended to the existing `job_executions` table; no migration.
- Transport findings alert through the existing path but do not change the discoverability
  report's `status`, so search submission is gated exactly as before.
- `outbound-guard.ts` is unchanged. A `http://` probe is validated as its `https://` twin.
- Thresholds: `DISCOVERABILITY_CERT_WARN_DAYS` (21), `DISCOVERABILITY_CERT_CRITICAL_DAYS` (7).
- HSTS presence is recorded in the report; only its absence is a (info) finding, so a clean
  origin stays silent.

## Test fixtures

Certificates are generated at test time with the openssl CLI into a temporary directory
(`tests/modules/discoverability/test-pki.ts`) and served by a local TLS server on
127.0.0.1, chosen by SNI. HTTP answers come from the recorded-fixture double. Nothing is
committed that is key-shaped, and no real host is contacted.

## Evidence

Failing before: the new tests copied onto `origin/main` @ `60be611`.

| Suite                                                    | `origin/main`                               | this branch |
| -------------------------------------------------------- | ------------------------------------------- | ----------- |
| `tests/modules/discoverability/transport.test.ts`        | fails: `transport-checks.js` does not exist | 25 passed   |
| `tests/core/config-discoverability.test.ts` (thresholds) | 1 failed (`expected undefined to be 21`)    | passed      |

Cases covered: known-good origin; expired, wrong-hostname, self-signed and alias-mismatch
certificates; forbidden resolved address never contacted; 20-day warning, 6-day critical
and configurable window; changed issuer with old and new values, unchanged certificate,
unreadable store; http answering 200, redirect loop, 302, three hops, redirect to an
undeclared host; apex not redirected; mixed content (stylesheet, icon, inline CSS; src,
srcset, inline style); HSTS absent; notification severity, silence on a clean report.

`make test-fast`: 77 files, 1523 tests passed. Full suite NOT RUN in chat; CI owns it.

## Audit repair (auditor findings at `44f9bc5`)

| Finding                                                                          | Repair                                                                                                                                                     | Evidence                                                                                            |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| AUDIT-213-1 (e): an apex/www twin was invented for a sub-domain canonical host   | `apexWwwTwin`: a `www.` host's twin is its apex; otherwise the `www.` twin is checked only for a two-label apex or a declared alias. No twin, no (e) probe | fails on `b679423`, passes now; unit cases for `www.`, apex, sub-domain, `co.uk` and declared alias |
| AUDIT-213-2 (f): `apple-touch-icon` and `mask-icon` links were not mixed content | any `rel` token containing `icon` counts, as does `stylesheet`                                                                                             | fails on `b679423`, passes now; `apple-touch-icon-precomposed` added                                |
