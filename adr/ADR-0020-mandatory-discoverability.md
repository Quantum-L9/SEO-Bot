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

1. **Post-deploy verification** (`vitals:verify-discoverability`, `src/modules/web-vitals/discoverability-*.ts`). For each client it runs every check of Website-Bot's check contract, in `url` mode, against the live production origin the client's site spec declares. At contract 1.1.0 that is 17 checks: `robots.present`, `robots.allows_crawlers`, `robots.names_sitemap`, `sitemap.present`, `sitemap.urls_on_origin`, `sitemap.exact_indexable_set`, `page.public_200`, `page.no_login_wall`, `page.canonical`, `page.indexing_directives`, `page.no_js_content`, `jsonld.valid`, `jsonld.required_types`, `jsonld.facts`, `noindex.respected`, `protected.access_denied` and `protected.not_listed`. Together they cover the seven obligations, and they keep private and non-indexable routes out of the sitemap and protected or noindexed.

   SEO-Bot adds one piece of evidence. It fetches a cross-origin canonical and compares its title and h1 with the page's. A canonical host that serves another site (the QAP case) is therefore reported, with both titles, under `page.canonical`, a check the cross-origin canonical already fails. No rule is invented in SEO-Bot.

   Requests are anonymous: no cookie, no Authorization header, `credentials: "omit"`. Page requests do not follow redirects, as in Website-Bot's `urlSource`. Authenticated content is never requested.
2. **Shared contract, consumed and never copied.** Check ids, the crawler set, JSON-LD types and thresholds come from `Quantum-L9/Website-Bot:contracts/discoverability_check_contract.json` (schema `l9.discoverability-check-contract/v1`). A typed, schema-validated loader reads it from `DISCOVERABILITY_CONTRACT_SOURCE`, which is an https URL pinned to a commit, or an absolute path. The loader fails closed in each of these cases, and the verifier then raises a critical finding instead of passing:
   - the source is unconfigured;
   - the source is unreachable;
   - the document is unparseable;
   - the schema id differs;
   - the version is not 1.x with x ≥ 1. Version 1.0.0 is refused because its `protected.kept` counted noindex as access protection;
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
   - AI-citation monitoring (`aeo:discoverability-citation-monitor`) uses `AnswerEngineObservationPort` (ADR-0014). It flags citations of another host the client owns: the apex/www twin of the production host, or a host declared in `clientConfig.discoverability.aliases`. Ownership is declared, never inferred from domain labels.
   - Both cap keywords and queries at `DISCOVERABILITY_MAX_KEYWORDS`. Neither spends LLM tokens.

6. **Safe defaults and per-client activation.** The read-only verifier `vitals:verify-discoverability` is enabled in the ADR-0004 registry, an operator acceptance decision that supersedes "ships disabled" for the verifier only. The submission, rank-monitor and citation-monitor jobs ship `enabled: false`. Every handler, the verifier included, runs only for clients that turn on its capability, so the per-client flag is the switch that matters. The flags live in `clientConfig.discoverability.capabilities` (`verify`, `submit`, `rank_monitor`, `citation_monitor`). Each flag is off unless it is exactly `true`, and a skipped client is logged with `reason: "capability_disabled"`.

   Submission is dry-run unless `SEARCH_SUBMISSION_DRY_RUN=false`, and always dry-run under `NODE_ENV=test`. Each adapter stays inert until its credential exists. Credentials come only from validated config hydrated by the Infisical secrets plane (ADR-0009). Only the read-only verifier is on the on-demand trigger allow-list, so that a post-deploy hook can call it.
7. **Private means not served** (contract 1.1.0: `protected.access_denied`, `protected.not_listed`, `noindex.respected`). A declared protected page passes only when an anonymous request gets one of the contract's `protected_statuses` or a redirect to a different URL. A 200 always fails, even with noindex, because noindex is not access protection. The page must also be absent from the sitemap.

   A declared public non-indexable page must answer 200, carry noindex, and stay absent from the sitemap. If lane 1 bumps the contract (for example to 1.1.0 with split check ids), SEO-Bot re-vendors the fixture and implements those ids exactly. It never invents an id locally.
8. **Outbound guard against server-side request forgery** (`src/services/outbound-guard.ts`). Every verifier, contract-loader and submission request goes through `guardedFetch`. Its address rules port Website-Bot `src/ingestion/UrlPolicy.ts`:
   - Only https is allowed (plus loopback, and only when a test opts in).
   - The destination host must be on the caller's allow-list:
     - verifier: the client's origin and its declared `aliases`;
     - contract loader: the source URL's host;
     - submission: the engine's documented endpoints.
   - The host's DNS is resolved, and the request is refused if any resolved address is forbidden: loopback, RFC 1918, link-local including 169.254.169.254, CGNAT, multicast or reserved, and IPv6 loopback, unspecified, unique-local, link-local or IPv4-mapped forbidden addresses.
   - fetch is never allowed to follow a redirect. Followed hops are re-validated, up to 5.

   A cross-origin canonical is compared only when its host is declared. An undeclared one fails `page.canonical` and is never requested.

   Residual risk: the address check and the connection each resolve DNS separately. Pinning the connection to the checked address would need a custom dispatcher. Rank and citation monitoring call only fixed provider hosts through the existing clients, with no destination taken from user input.
9. **Change-only submission with receipts** (`src/services/submission-ledger.ts`). A URL is submitted to an engine only when it is new, or when its content signature has changed since the last successful live submission of that URL to that engine for that client. The signature is the sha256 of the verified page body. Every engine call appends one receipt: client, engine, URLs with signatures, outcome, response status, dry-run flag, verification reference and timestamp. Dry runs and skips also get receipts, but a dry-run receipt never counts as a past submission.

   The durable store is the append-only `search_submission_receipts` table (migration `0006`, approved by the operator), written by `DrizzleSubmissionReceiptStore` (`src/services/submission-receipt-store.ts`), which only inserts and selects. A static test fails on any update or delete path. Submission refuses to run when the store is unavailable. Live submission still also requires the per-client `submit` capability and `SEARCH_SUBMISSION_DRY_RUN=false`.

## Relationship to earlier ADRs
- **ADR-0001:** consistent. Verification, submission and monitoring are SEO operations. SEO-Bot builds nothing, deploys nothing and edits no site. The gated site-deployment path (AGENTS §9) is untouched.
- **ADR-0004:** the jobs use the existing BullMQ registry and client fan-out.
- **ADR-0009:** no new credential path.
- **ADR-0010:** complementary. ADR-0010 governs build-time intelligence and this ADR governs post-deploy acceptance.
- **ADR-0014:** extended, not changed. The citation monitor is another consumer of the observation port.

## Consequences
- An operator enables each job deliberately. A client that wants verification needs `DISCOVERABILITY_CONTRACT_SOURCE` set. Without it, every enabled run raises a critical "contract unavailable" finding by design.
- A client declares its site spec in `clientConfig.discoverability`, in Website-Bot's format `l9.discoverability-site-spec/v1`: `origin`, `pages[{path, indexable, protected}]`, `organization`, `website`, `blocked_crawlers` and `aliases`. SEO-Bot adds two optional fields that the contract does not read: `search_console_property` and `capabilities`. A client with no valid spec is not verified; it raises a critical "site spec unavailable" finding. Rank and citation monitoring fall back to `https://<domain>`.
- The verifier does not render JavaScript (AGENTS §7: no browser automation). The no-JavaScript view is the raw response, which is the same view Website-Bot's validator uses.

## Open questions
- The contract has no dedicated check id for "the canonical origin serves the page's own content". SEO-Bot reports that evidence under `page.canonical` until Website-Bot decides whether to add one.
- The transport check ids are proposed for Website-Bot contract 1.2.0 (see the amendment below). Until the contract carries them, SEO-Bot names them in one local table.

## Amendment 1 (2026-12-04): transport surveillance (campaign 10, F-012)

The post-deploy verifier job `vitals:verify-discoverability` also checks the transport security of the live production origin. It uses the same per-client `capabilities.verify` switch and the same notification path; it is not a new framework. Spec: `docs/campaign-10/TRANSPORT_SURVEILLANCE_SPEC.md`.

| Check id (proposed for contract 1.2.0) | What fails or is recorded | Severity |
|---|---|---|
| `transport.certificate_valid` | the certificate does not chain to the system trust store, does not match the canonical host or a declared alias, or has expired | critical |
| `transport.certificate_expiry` | the certificate expires within `DISCOVERABILITY_CERT_WARN_DAYS` (21) | warning; critical within `DISCOVERABILITY_CERT_CRITICAL_DAYS` (7) |
| `transport.certificate_changed` | the issuer or SHA-256 fingerprint differs from the last recorded run | info, with old and new values |
| `transport.https_enforced` | `http://` on the canonical host or an alias does not reach `https://` canonical by 301 or 308, in at most 2 hops, without a loop | critical |
| `transport.canonical_host_redirect` | the apex or www counterpart does not redirect 301 or 308 to the canonical host | critical |
| `transport.no_mixed_content` | a public page loads an `http:` subresource (src, stylesheet or icon href, srcset, inline-style url()) | critical |
| `transport.hsts` | Strict-Transport-Security is absent (presence is recorded either way) | info until the contract sets one |

- **Verdict and evidence are separate.** The certificate verdict is a Node TLS socket with SNI and verification on (the system trust store in production). Only when the verdict fails does a second socket, with verification off, read the presented certificate as evidence; it never changes the result.
- **Every request is guarded.** HTTP probes use `outbound-guard.ts` with manual redirects; each hop is re-validated. A plain `http://` probe is validated as its `https://` twin on the same host, so the allow-list, DNS and address checks are unchanged. The TLS socket resolves through the same allow-list and refuses forbidden addresses. The www or apex counterpart of the canonical host is the only host added to the transport allow-list.
- **State without a migration.** The last verified certificate per host is appended to the existing `job_executions` table (job name `vitals:verify-discoverability:transport`, `metadata.kind = "transport_certificates"`), as the outcome-report snapshots already are. Rows are only inserted.
- **Transport does not gate submission.** The discoverability report's `status`, which gates search submission, is still computed from the contract checks. A transport failure alerts as critical but does not block submission.

## Amendment 2 (2026-12-23): contract 1.3.0, HSTS required

Website-Bot's shared contract carries the transport ids since 1.2.0 and sets the HSTS severity in 1.3.0. The loader accepts 1.1.0, 1.2.0 and 1.3.0 exactly, and refuses every other version.

- **1.3.0 changes one check.** `transport.hsts` fails when the origin root's https response has no `Strict-Transport-Security` header, has one without a valid `max-age`, or has a `max-age` below 31536000 seconds. Under 1.2.0 an absent header stays an info advisory and a short `max-age` is not reported. The standalone transport run (contract 1.1.0, or none loaded) also stays record-only.
- **Transport failures gate submission from 1.2.0 on.** This supersedes the last bullet of amendment 1 for a contract that declares transport ids: they are contract checks, so a failure sets the report's `status` to `fail`, and `status` gates search submission. Under 1.3.0 that includes missing or short HSTS.
- **Earlier text this supersedes.** Decision 2 says any 1.x version from 1.1 loads, and that an unimplemented check is reported `not_run`. The loader accepts only the three versions above, and refuses a contract with a check it cannot map. The transport ids that the open questions call proposed are part of the contract since 1.2.0.

## Amendment 3 (2026-12-30): the contract ships with SEO-Bot

SEO-Bot must keep working when Website-Bot's repository is private. The live service read the contract from `raw.githubusercontent.com`, which answers only for a public repository.

- **`DISCOVERABILITY_CONTRACT_SOURCE=bundled`** reads the copy in this build. Production uses it. It is Website-Bot's file byte for byte, `src/modules/web-vitals/discoverability_check_contract.json`, and `BUNDLED_CONTRACT` names its commit and SHA-256. The loader compares the digest at every read and fails closed on a difference.
- **What it supersedes.** Decision 2 says the contract is "consumed and never copied" and calls the vendored copy a test fixture only. Website-Bot still owns every rule; SEO-Bot never edits the copy. An https URL or an absolute path still works, and an unset source still fails closed.
- **What does not change.** The same version (1.3.0) from the same commit, the same validation and the same checks. A newer contract took a change of the pinned URL before; it takes the new file and its digest now, in one pull request.
