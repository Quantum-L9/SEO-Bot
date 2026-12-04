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

1. **Post-deploy verification** (`vitals:verify-discoverability`, `src/modules/web-vitals/discoverability-*.ts`). For each client it re-verifies the following against the live production origin:
   - a permissive `robots.txt` that names the sitemap;
   - a sitemap listing exactly the indexable canonical pages;
   - self-referencing absolute canonicals on the production origin;
   - substantive no-JavaScript HTML;
   - JSON-LD that parses and is consistent with the page;
   - meta robots and `X-Robots-Tag` that agree, with no accidental noindex;
   - anonymous 200 with no login, SSO or crawler block.

   It also checks two declared conditions. Private and non-indexable routes must stay out of the sitemap and stay protected or noindexed. A cross-origin canonical must serve the page's own content.

   Requests are anonymous: no cookie, no Authorization header, `credentials: "omit"`. Authenticated content is never requested.
2. **Shared contract, consumed and never copied.** Rule ids, severities and parameters come from Website-Bot's discoverability contract, which is loaded through a typed, schema-validated loader from `DISCOVERABILITY_CONTRACT_SOURCE` (an https URL pinned to a commit, or an absolute path). The loader fails closed in each of these cases, and the verifier then raises a critical finding instead of passing:
   - the source is unconfigured;
   - the source is unreachable;
   - the document is unparseable;
   - the document is schema-invalid;
   - the contract leaves any checked obligation without a rule, so coverage cannot be established.

   SEO-Bot owns only the check logic for each obligation (L9-OWNER-001).
3. **Findings are never silent.** Every violation carries the rule id, the URL and the evidence, and goes out through `NotificationService.sendAlert`: critical when a blocking rule fails, warning otherwise.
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
   - AI-citation monitoring (`aeo:discoverability-citation-monitor`) uses `AnswerEngineObservationPort` (ADR-0014). It flags citations of another host the client owns: the apex/www twin of the production host, or a host declared in `clientConfig.discoverability.hostAliases`. Ownership is declared, never inferred from domain labels.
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
- A client declares `clientConfig.discoverability` (`productionOrigin`, `publicPaths`, `privatePaths`, `noindexPaths`, `searchConsoleProperty`, `hostAliases`). Without it the origin defaults to `https://<domain>` and the public paths to `/` plus the sitemap.
- The verifier does not render JavaScript (AGENTS §7: no browser automation). "Substantive no-JS HTML" is measured on the raw response.

## Open questions
- The contract's path and format in Website-Bot are not yet published. SEO-Bot assumes `contracts/discoverability_contract.json` with the shape in `tests/fixtures/discoverability/discoverability_contract.assumed.json`, and switches when lane 1 publishes.
