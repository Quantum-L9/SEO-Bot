# Campaign 10 lane 2 — Mandatory Universal Discoverability (SEO-Bot)

Status: spec committed first (GMP phase 0). Builder: coding agent, lane 2.
Sibling: lane 1 in `Quantum-L9/Website-Bot` owns the publishing-layer gate and the shared
discoverability check contract (`docs/campaigns/campaign-10/DISCOVERABILITY_SPEC.md` there).

## Objective

SEO-Bot keeps every deployed public production website discoverable by traditional search
engines, AI search engines and answer engines:

1. it re-verifies the discoverability obligations against the live origin after deployment;
2. it submits to search engines through supported mechanisms;
3. it monitors search rankings and AI citations.

Reuse existing capabilities and build no parallel SEO architecture. This is a product obligation,
not QAP-specific; QAP is only a fixture. Private routes, protected resources and declared
non-indexable pages keep their protections.

## Acceptance criteria (verbatim from the CTO brief)

- A scheduled post-deploy discoverability verifier runs, per client site, against the live production origin. It checks the seven obligations:
  - permissive `robots.txt` naming the sitemap;
  - a sitemap listing exactly the indexable canonical pages;
  - self-referencing absolute canonicals on the production origin;
  - substantive no-JavaScript HTML;
  - JSON-LD that parses and is consistent with the page;
  - meta robots and `X-Robots-Tag` that agree, with no accidental noindex;
  - anonymous 200 with no login, SSO or crawler block.
- The verifier consumes the shared check contract from Website-Bot, never a private copy of the rules, through a typed loader with schema validation.
  - Until lane 1 publishes the contract, code against a typed interface plus a local fixture that has the documented shape, and raise a CTO-QUESTION giving the exact contract path and format you assumed.
  - When lane 1's contract appears on its PR branch, switch the fixture to its real shape.
- The verifier detects a canonical origin that does not serve the page's own content. This is the QAP case: canonicals point at www.quantumaipartners.com while that host still serves a different site.
- The verifier verifies that declared private and non-indexable routes stay out of the sitemap and stay protected or noindexed. It never requests authenticated content.
- A violation produces a finding through SEO-Bot's existing notification and reporting path, with the rule id, URL and evidence. It is never silent.
- A search-engine submission adapter interface exists. It has one implementation per mechanism that current official documentation confirms is supported. Check IndexNow, the Bing Webmaster Tools API, and the Google Search Console API sitemaps endpoint.
  - Each adapter runs only when configured and credentialed. Credentials come only through the existing secrets plane (ADR-0009). Each adapter is tested against recorded fixtures and makes no live call.
  - A deprecated mechanism (for example Google's sitemap ping endpoint) is documented as deprecated, with its source, and not implemented.
- Rank monitoring extends `src/modules/serp-intelligence` and `src/services/dataforseo.ts`. AI-citation monitoring extends `src/modules/aeo-geo` (`answer-engine-port.ts`, ADR-0014). Both respect the existing spend bounds, and both are tested against recorded fixtures with no paid call.
- Every new job is registered in SEO-Bot's existing job system (BullMQ, ADR-0004). Each ships disabled or dry-run by default where it reaches an external service, and each has a test proving that default.
- An ADR records discoverability as a mandatory product acceptance obligation on SEO-Bot's side. Extend ADR-0010 or ADR-0014 if either fits, otherwise add a new ADR. It must not conflict with ADR-0001; if it does, raise a CTO-QUESTION before coding.
- Regression tests make the verifier reject each of the following:
  - a missing `robots.txt` or sitemap;
  - a wrong domain in a canonical or the sitemap;
  - a blocked crawler (`Disallow: /` or a blocked AI bot);
  - an accidental noindex in meta or header;
  - an invalid canonical: relative, cross-origin, not self-referencing, or more than one;
  - an incomplete sitemap;
  - JavaScript-only content;
  - invalid JSON-LD;
  - a login wall on a public page;
  - a canonical origin that serves different content.

## Non-goals

No live submission to any search-engine property. No paid provider call. No production deploy,
and no DNS, Vercel or Cloudflare change. No enabling of the site-deployment path. No edits to
Website-Bot.

## Safety boundaries (SEO-Bot AGENTS.md §9)

Untouched: `src/services/site-deployment.ts`, `src/services/plan-executor.ts`,
`src/core/execution-policy.ts`, DB migrations, Docker/compose/infra/deploy files.

## Contract built against

Website-Bot `contracts/discoverability_check_contract.json`, schema `l9.discoverability-check-contract/v1`,
version 1.1.0, blob `c6a087eaa1a15b12f49a61907fc79c8171bedf05` (Website-Bot PR #401 head `1149be4`).

The loader accepts 1.x with x ≥ 1. It refuses 1.0.0, because that version's `protected.kept` counted noindex
as access protection.

## Known residual risk

**DNS rebinding.** The outbound guard (`src/services/outbound-guard.ts`) resolves the destination host and
refuses the request if any resolved address is forbidden. The connection that fetch then opens resolves the
host again, so a rebinding resolver could return a different address between the two lookups. Pinning the
connection to the checked address would need a custom dispatcher, which SEO-Bot does not have.

The CTO accepted this risk for PR #210, and it is not closed there. Mitigations already in place:
- every hop is re-checked;
- hosts must be on an explicit allow-list: the client origin and its declared `aliases`, or the engine's
  endpoints;
- every job ships disabled and is enabled per client.
