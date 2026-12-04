<!-- L9_META: layer=architecture, role=mandatory_discoverability_adr, status=proposed, version=1.0.0 -->
# ADR-0020: Discoverability Is a Mandatory Product Acceptance Obligation

## Status
Proposed (campaign 10, lane 2). It becomes binding when the operator accepts it.

## Date
2026-12-04

## Context
SEO-Bot has to keep every deployed public production website discoverable. The audience is traditional search engines, AI search engines and answer engines.

Campaign 10's QAP launch showed how this fails without any single component noticing. The served origin (`quantum-ai-partners.vercel.app`) declared canonicals and a sitemap on `www.quantumaipartners.com`, and that host still served the previous site (Website-Bot PR #400 evidence). No SEO-Bot job looked at the live origin's crawl surface. `vitals:check-all-sources` measures performance only.

Website-Bot owns the publishing-layer gate and the shared discoverability check contract (campaign 10 lane 1). SEO-Bot owns what happens after deployment.

## Decision
SEO-Bot treats discoverability as a mandatory acceptance obligation for every client site it maintains. The obligation covers three things.

1. **Post-deploy verification** (`vitals:verify-discoverability`, `src/modules/web-vitals/discoverability-*.ts`). For each client it runs every check of Website-Bot's check contract, in `url` mode, against the live production origin the client's site spec declares. At contract 1.0.0 that is 15 checks: `robots.present`, `robots.allows_crawlers`, `robots.names_sitemap`, `sitemap.present`, `sitemap.urls_on_origin`, `sitemap.exact_indexable_set`, `page.public_200`, `page.no_login_wall`, `page.canonical`, `page.indexing_directives`, `page.no_js_content`, `jsonld.valid`, `jsonld.required_types`, `jsonld.facts` and `protected.kept`. Together they cover the seven obligations, and they keep private and non-indexable routes out of the sitemap and protected or noindexed.

   SEO-Bot adds one piece of evidence. It fetches a cross-origin canonical and compares its title and h1 with the page's. A canonical host that serves another site (the QAP case) is therefore reported, with both titles, under `page.canonical`, a check the cross-origin canonical already fails. No rule is invented in SEO-Bot.

   Requests are anonymous: no cookie, no Authorization header, `credentials: "omit"`. Page requests do not follow redirects, as in Website-Bot's `urlSource`. Authenticated content is never requested.
2. **Shared contract, consumed and never copied.** Check ids, the crawler set, JSON-LD types and thresholds come from `Quantum-L9/Website-Bot:contracts/discoverability_check_contract.json` (schema `l9.discoverability-check-contract/v1`). A typed, schema-validated loader reads it from `DISCOVERABILITY_CONTRACT_SOURCE`, which is an https URL pinned to a commit, or an absolute path. The loader fails closed in each of these cases, and the verifier then raises a critical finding instead of passing:
   - the source is unconfigured;
   - the source is unreachable;
   - the document is unparseable;
   - the schema id differs;
   - the major version is not 1;
   - the document is schema-invalid;
   - any check this verifier implements is absent or not declared for `url` mode, so coverage cannot be established.

   A contract check this SEO-Bot version does not implement is reported `not_run`, which never counts as a pass. The vendored copy under `tests/fixtures/discoverability/` is a test fixture only, and its blob SHA is recorded beside it. SEO-Bot owns only the check logic per id (L9-OWNER-001).
3. **Findings are never silent.** Every `fail` or `not_run` finding carries the check id, the URL and the evidence, and goes out as a critical alert through `NotificationService.sendAlert`. An unavailable contract or site spec produces its own critical alert. The ids for those two alerts are SEO-Bot's (`seo-bot.discoverability.*`), not contract checks.
4. **Submission only through documented mechanisms, only after verification.** `serp:submit-for-indexing` submits a site only when the verifier passes. Its adapters live in `src/services/search-submission.ts`:

   | Mechanism | Status | Source |
   |---|---|---|
   | IndexNow `POST /indexnow` `{host,key,keyLocation?,urlList}` to a participating engine (`INDEXNOW_ENDPOINT`) | implemented | https://www.indexnow.org/documentation |
   | Bing Webmaster API JSON `SubmitUrl?apikey=` `{siteUrl,url}` | implemented | https://learn.microsoft.com/en-us/bingwebmaster/api-protocols, https://learn.microsoft.com/en-us/bingwebmaster/oauth2 |
   | Google Search Console API `sitemaps.submit` `PUT …/sites/{siteUrl}/sitemaps/{feedpath}`, scope `webmasters`, service-account JWT bearer | implemented | https://developers.google.com/webmaster-tools/v1/sitemaps/submit, https://developers.google.com/identity/protocols/oauth2/service-account |
   | Google sitemap ping (`google.com/ping?sitemap=`) | **deprecated, not implemented**. Google: "we're deprecating our support for sitemaps ping and the endpoint will stop functioning in 6 months"; the page now reads "The sitemaps ping endpoint deprecation is complete." | https://developers.google.com/search/blog/2023/06/sitemaps-lastmod-ping (2023-06-26) |
   | Bing `SubmitUrlBatch` | exists in the API interface; its JSON body was not confirmed from official docs, so it is not implemented (per-URL `SubmitUrl` is used instead) | https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi |
   | Bing anonymous sitemap ping | removed by Bing (as cited by Google's post above); not implemented | — |

5. **Monitoring extends existing modules.**
   - Rank monitoring (`serp:discoverability-rank-monitor`) uses `DataForSeoClient.getRankings`, keeping its per-query call cap. It flags ranking URLs that are not on the production origin.
   - AI-citation monitoring (`aeo:discoverability-citation-monitor`) uses `AnswerEngineObservationPort` (ADR-0014). It flags citations of another host the client owns: the apex/www twin of the production host, or a host declared in `clientConfig.discoverability.host_aliases`. Ownership is declared, never inferred from domain labels.
   - Both cap keywords and queries at `DISCOVERABILITY_MAX_KEYWORDS`. Neither spends LLM tokens.

6. **Safe defaults.** All four jobs ship `enabled: false` (ADR-0004 registry). Submission is additionally dry-run unless `SEARCH_SUBMISSION_DRY_RUN=false`, and always dry-run under `NODE_ENV=test`. Each adapter is inert until its credential exists. Credentials come only from validated config hydrated by the Infisical secrets plane (ADR-0009). Only the read-only verifier is on the on-demand trigger allow-list, so a post-deploy hook can call it.

## Relationship to earlier ADRs
- **ADR-0001:** consistent. Verification, submission and monitoring are SEO operations. SEO-Bot builds nothing, deploys nothing and edits no site. The gated site-deployment path (AGENTS §9) is untouched.
- **ADR-0004:** the jobs use the existing BullMQ registry and client fan-out.
- **ADR-0009:** no new credential path.
- **ADR-0010:** complementary. ADR-0010 governs build-time intelligence and this ADR governs post-deploy acceptance.
- **ADR-0014:** extended, not changed. The citation monitor is another consumer of the observation port.

## Consequences
- An operator enables each job deliberately. A client that wants verification needs `DISCOVERABILITY_CONTRACT_SOURCE` set. Without it, every enabled run raises a critical "contract unavailable" finding by design.
- A client declares its site spec in `clientConfig.discoverability`, in Website-Bot's format `l9.discoverability-site-spec/v1`: `origin`, `pages[{path, indexable, protected}]`, `organization`, `website` and `blocked_crawlers`. SEO-Bot adds two optional fields that the contract does not read: `search_console_property` and `host_aliases`. A client with no valid spec is not verified; it raises a critical "site spec unavailable" finding. Rank and citation monitoring fall back to `https://<domain>`.
- The verifier does not render JavaScript (AGENTS §7: no browser automation). The no-JavaScript view is the raw response, which is the same view Website-Bot's validator uses.

## Open questions
- The contract has no dedicated check id for "the canonical origin serves the page's own content". SEO-Bot reports that evidence under `page.canonical` until Website-Bot decides whether to add one.
