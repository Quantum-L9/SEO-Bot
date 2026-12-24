<!-- L9_META: layer=architecture, role=internal_link_plan_adr, status=proposed, version=1.0.0 -->
# ADR-0024: One Deterministic Plan Decides a Site's Internal Links

## Status
Proposed. It takes effect when the operator merges it. ADR-0023 is left free for the local-SEO campaign.

## Date
2026-12-24

## Context
SEO-Bot's blueprint model proposes each page's internal links while it writes that page's strategy, four pages at a time. No call sees the whole site. The checks refused an unknown target and a self link, and nothing else. In the recorded QAP build no page's content linked to `/contact`, and four pages linked to `/how-it-works`.

Every link rendered as a list under the page ("Related pages"). None could sit in a sentence, because the content package had no way to say which words are the link.

## Decision
1. **SEO-Bot plans the site's links once, after every batch is merged** (`src/build-intelligence/internal-link-plan.ts`). The plan is deterministic and makes no model call. The model's proposals stay as the editorial judgement; the plan removes what no page should carry and adds what the site is missing:
   - every indexable page other than home has a link from another page's content;
   - commercial and transactional pages have two, on a site of four or more indexable pages;
   - every indexable page is within three clicks of home through content links. Four links a page reach at most 85 pages in three clicks, so a site of more than 42 pages is allowed four and one of more than 170 five (`clickLimit`);
   - a page carries at most four content links.
2. **A link has a placement, `contextual` or `related`** (bot-interop 1.12.0). SEO-Bot states placements only for a route whose request says it can present them (`link_placements`, which always includes `related`). At most two of a page's links are contextual.
3. **The writer supplies words, never positions.** For a contextual link it writes a sentence that names the target and gives those words as the anchor. SEO-Bot finds them in the accepted copy (`src/build-intelligence/contextual-links.ts`) and seals section, block and words. The copy is not changed. Copy that names the target in a phrase of its own with two or more words of substance also counts. Ordinary words never do: neither "contact" nor "about us" names a page. A target the copy never names goes to the route's one bounded repair, and fails the route typed after it.
4. **Both bots judge links with the same functions** (`packages/bot-interop/src/internal-links.ts`).
5. **The live site is judged by the same graph** (`src/modules/web-vitals/internal-link-graph.ts`). It is read from the pages the discoverability verifier already fetched, kept in `job_executions`, and compared with the check before it. It is an observation: it adds no contract check id and fails nothing (ADR-0020). A page that did not answer, was cut off or came back nearly empty was not read, and an incomplete read proposes nothing.
6. **A fault becomes one proposal** (signal `internal_link_gap`, opportunity `internal_link_repair`, action `internal_link_add`). Its identity is the fault, so the same missing link is not proposed twice from two pages, and a dead link in a shared footer is one proposal. It names the page that carries the link, because a release counts as having shipped a proposal only when that page changed (ADR-0022). It waits for approval like every proposal and starts no job.
7. **SEO-Bot still writes no site** (ADR-0001, ADR-0021). Website-Bot renders the links.

## Rationale
- A graph property (no page without a link, bounded depth) cannot be asked of a model that sees four pages.
- The blueprint batch's output budget is nearly spent, so asking the model for more would risk truncated replies.
- Positions written by a model go stale after any deterministic edit. Positions found in the final text cannot.
- `link_placements` lets the contract ship before the renderer: until Website-Bot sends it, no contextual link is requested.

## Consequences
- A contract without placements is judged as before: same prompt, same checks. One thing differs in its package: a link to the page itself, to an unknown page, or a repeat of a listed one is left out instead of being passed on.
- A contextual link asked of a page without a section of prose is refused before any model call.
- A site's blueprint can carry links the model did not propose, and can drop proposals. The blueprint evidence records the difference between the proposals and the plan, and the graph before and after (`internal_link_plan`).
- A page can fail its build because its copy never names a page it must link to. The prompt states the rule, and a phrase only the target page owns also counts, so this should be rare. How rare is unmeasured until live builds run.
- Both bots must be deployed with the same bot-interop version, as for every contract change.
- The plan does not know a site's header or footer. Links there are never counted as content links.

## Alternatives Considered
- **Ask the model to repair its own graph.** Rejected: more output in a full budget, and no guarantee.
- **Let Website-Bot add missing links.** Rejected: it does not own which pages relate.
- **Insert links into the text as markup.** Rejected: the package carries text, and markup in it would have to be sanitized and re-parsed.
- **Fall back to the list when no anchor is found.** Rejected: the contract would then say `contextual` and mean nothing.

## Validation / Evidence
- `tests/build-intelligence/internal-link-plan.test.ts`: the recorded QAP graph, and 234 generated sites of up to 90 pages that all keep the guarantees.
- `tests/build-intelligence/contextual-links.test.ts`: binding, the repair path and the typed failure, through the whole producer.
- `packages/bot-interop/tests/internal-links.test.ts`: every fault code.
- `tests/modules/discoverability/internal-link-graph.test.ts`: raw HTML to proposal to the next graph. `tests/live/internal-links.live.test.ts`: the same rows through a real Postgres.
- No ranking or traffic effect is claimed. None has been measured.

## Related Artifacts
- `packages/bot-interop/src/internal-links.ts`, `contracts/WEBSITE_INTELLIGENCE_LOCK.json`
- `docs/campaigns/wb-seo-link-intelligence-01/README.md`
- ADR-0001, ADR-0020, ADR-0021

## Open Questions
- Whether four links and two contextual links a page fit sites much larger than those built so far.
