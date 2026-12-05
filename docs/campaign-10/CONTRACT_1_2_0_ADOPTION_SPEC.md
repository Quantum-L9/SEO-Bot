# Campaign 10 — Discoverability contract 1.2.0 adoption (SEO-Bot)

Lane: `c10-contract-1.2.0-sb`. One PR in Quantum-L9/SEO-Bot, branched from origin/main.

## Scope

- Paths: `src/modules/web-vitals/` (the discoverability verifier, the contract loader, and the
  transport module mapping); `tests/fixtures/discoverability/` (the vendored contract and
  provenance); tests; `docs/campaign-10/`.
- Standing hold: no live or paid calls.

## Objective

Website-Bot PR #407 introduces shared discoverability contract 1.2.0: the seven transport ids from
SEO-Bot #213, two of them surveillance-mode. Today the SEO-Bot verifier reports any contract check it
does not implement as not-run, and not-run fails, so the moment SEO-Bot loads 1.2.0 every client would
fail. Fix that before SEO-Bot's contract source moves to 1.2.0.

## Acceptance criteria (verbatim)

- The verifier maps every 1.2.0 transport id to SEO-Bot's existing transport surveillance module,
  merged in #213. It does not re-implement the checks. Those ids report that module's real results.
- Surveillance-mode ids (`transport.certificate_expiry`, `transport.certificate_changed`) are
  evaluated by the surveillance module with its history. They never produce a not-run failure.
- An absent HSTS header is record-only, per the contract.
- The loader accepts 1.1.0 and 1.2.0 and fails closed on anything else. A 1.2.0 contract with an id
  SEO-Bot cannot map fails closed with a named error, never a silent not-run.
- Re-vendor the fixture from Website-Bot #407's FINAL merged head, not the current one. Until #407
  merges, code against the blob at 4543515 and keep the PR unready. When the merged SHA is relayed,
  re-vendor, record the provenance and blob, and mark the PR ready.
- Tests:
  - a 1.2.0 contract plus a healthy local stub origin passes;
  - each transport failure is reported under its 1.2.0 id;
  - surveillance ids are never not-run;
  - an unknown id fails closed;
  - 1.1.0 still loads.

## Done

`CTO-STATUS: ready-to-merge <pr> <head>` with the vendored blob, then `CTO-STATUS: idle`.
