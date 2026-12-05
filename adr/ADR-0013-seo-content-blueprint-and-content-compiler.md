<!-- L9_META: layer=architecture, role=seo_content_blueprint_adr, status=accepted, version=1.0.0 -->
# ADR-0013: SEOContentBlueprint and Strategic Content Compiler

## Status
Accepted, naming updated by Website-Bot ADR-0018 (WebsiteBuildBlueprintV2).
SEO-Bot's authority under this ADR is unchanged.

## Date
2026-08-14

## Context
Website content must jointly satisfy search intent, competitive opportunity,
AEO/GEO requirements, verified business facts, UX purpose, and conversion
architecture.

Sequential "write then SEO rewrite" loops create drift and conflicting authority.

## Decision
SEO-Bot owns SEOContentBlueprint.

For every route it defines at minimum:

- primary and secondary search intent;
- query/topic/entity targets;
- competitive content gaps;
- required subjects;
- question/FAQ opportunities;
- internal-link requirements;
- AEO/GEO requirements;
- structured-data content requirements;
- prohibited unsupported claims;
- SEO acceptance tests.

Website-Bot combines SEOContentBlueprint, WebsiteBuildBlueprintV2, and verified
business facts into the canonical PageContentContract (deterministic compilation,
no LLM — WBV2-012). The blueprint is Website-Bot's alone; SEO-Bot contributes the
SEOContentBlueprint and never sees the blueprint side of that merge.

SEO-Bot then performs **exactly one** authoritative page-content generation
operation against that contract and returns StructuredContentPackage.

Content generation uses a strong writing/reasoning task class. Search-oriented
providers are not selected merely because the content is SEO content.

SEO-Bot validates its resulting package against SEOContentBlueprint before
returning it.

Website-Bot validates business facts and assembles the approved package but does
**not** independently rewrite SEO page copy.

### StructuredContentPackage (shape)

```
schema: l9/structured-content-package/v1
route: ""
contract_hash: ""
sections: []
metadata:
  title: ""
  description: ""
faqs: []
internal_links: []
schema_content_inputs: {}
validation:
  seo_blueprint_passed: false
  unsupported_claims: []
```

## Consequences
- There is one prose authority per generation transaction.
- SEO requirements exist before writing instead of being patched into copy
  afterward.
- Schema serialization can remain deterministic in Website-Bot.

## Validation / Evidence
- Package `contract_hash` must match the requesting PageContentContract.
- Unsupported-claim validation must pass before assembly.

## Related
- `@quantum-l9/bot-interop` `SEOContentBlueprintV1`, `StructuredContentPackageV1`
- Website-Bot ADR-0002 (SEO-Bot Build-Time Intelligence Boundary), deterministic
  `PageContentContract` compiler
- ADR-0011 (Search, Reasoning, and Provider Isolation)

## Amendment (2026-12-04, campaign 10: F-008, F-009) — content intelligence gates

SEO-Bot owns content intelligence for every client, so these rules live in the
existing structured-content gate (`content-duplication.ts` `findContentReport`),
with no new judge framework:

- **FAQ coverage (F-008).** A route whose contract has an FAQ section needs at
  least two question-and-answer pairs, each a real question and an answer of
  at least 12 words. A shortfall is reported as that FAQ section having no
  substantive content: it is repaired once and otherwise fails the route
  before the package is sealed. Claim grounding already reads every FAQ.
- **FAQ provenance (F-008).** Each accepted FAQ item is labelled `observed`
  (question id, kind, query, source, capture time) or `inferred` (from the
  blueprint's LLM `questions`, or the writer's own choice) in run evidence
  (`faq_provenance`, `question_evidence_status`), beside the sealed package:
  the shared `StructuredContentRoute` FAQ shape is unchanged. Observed
  questions come from the research lane (F-005) on the SEOContentBlueprint the
  request carries: requirement `observed_questions` and blueprint
  `question_evidence_status` (`@quantum-l9/bot-interop` 1.8.0 types).
  `none_observed` never yields an observed item. Under `provider_unavailable`
  the questions the succeeding queries returned keep their observed
  provenance, the route's evidence is marked partial (`evidence_partial`), and
  nothing is synthesized; generation continues (CTO ruling 2026-12-04, see
  docs/campaign-10). Items under `none_observed` or under no status are
  refused before any spend.
- **Semantic duplication (F-009).** A reworded cross-route repeat and a
  cross-route FAQ answer fail; only a repeat between two functional sections
  warns. Information-term overlap (subject words, stemmed, verified-fact words
  removed) catches paraphrases per unit and per route. A short summary of a
  topic another route owns passes only with an internal link to that route.
- **One primary information need per route.** The global route intent plan
  rejects two routes whose primary queries carry the same subject terms.

Supersedes the campaign 8 tolerance of an exact cross-route FAQ-answer repeat
and of a cross-route near-duplicate as warnings.
