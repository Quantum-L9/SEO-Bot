/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * Same-page duplicates left after the one bounded repair (LIVE-F-7).
 *
 * Live run c9-live-6 (2026-12-01) failed terminally on /crm-transformation:
 * faqs[0].answer repeated sections.spec-component-3.blocks[0] (88% 3-word-
 * shingle similarity, limit 60%), and the one repair returned it unchanged.
 * Converged rule D6 stands: a near-duplicate within one page fails. Only the
 * last step changes. When every finding left on a route after its repair is a
 * same-page DUPLICATE_CONTENT pair, the later, redundant unit is removed —
 * deterministically, never rewritten — where that is safe:
 *
 *   - the unit is an FAQ item, a list item or a standalone paragraph;
 *   - it is not a heading (those findings are HEADING_RESTATED, never here),
 *     not in a hero or CTA section, and not the only unit of its section;
 *   - no FAQ item is ever removed from a route whose FAQ section requires
 *     questions: required questions have no deterministic coverage check, so
 *     an FAQ answering one in other words could be removed unnoticed. There
 *     the earlier unit of the pair is removed instead, when that is safe by
 *     the rules above, and otherwise the route fails as before.
 *
 * One unit of each pair is always kept, so the content stays on the page once. This module only plans and applies the removal; the caller
 * re-validates the result against the whole contract (schema, section floors,
 * entities, topics, proof, judge, duplication) and fails the route exactly as
 * before when any of it no longer passes. A finding of any other kind, or a
 * duplicate of another route's copy, is never resolved here.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { PageContentContractRoute, StructuredContentRoute } from "@quantum-l9/bot-interop";
import { isFaqContractSection, isFunctionalContractSection } from "./claim-grounding.js";

/** A same-page DUPLICATE_CONTENT finding, parsed. */
export interface SamePageDuplicate {
  /** The later unit, which the finding names first and which is removed. */
  location: string;
  kind: string;
  /** The earlier unit it repeats, which is kept. */
  repeats: string;
  similarity: number;
  limit: number;
}

const SAME_PAGE_DUPLICATE =
  /^DUPLICATE_CONTENT: (\S+) \(([a-z_]+)\) repeats ((?:sections\.|faqs\[)\S+) \((\d+)% 3-word-shingle similarity, limit (\d+)%\)/;

/** The finding as a same-page duplicate pair, or undefined for any other finding. */
export function parseSamePageDuplicate(finding: string): SamePageDuplicate | undefined {
  const match = SAME_PAGE_DUPLICATE.exec(finding);
  if (!match) return undefined;
  const [, location, kind, repeats, similarity, limit] = match;
  if (!location || !kind || !repeats || !similarity || !limit) return undefined;
  return {
    location,
    kind,
    repeats,
    similarity: Number(similarity),
    limit: Number(limit),
  };
}

/** Whether a section reads as the page's hero or a call to action. */
function isHeroOrCta(section: PageContentContractRoute["sections"][number]): boolean {
  const component = section.component_class.trim().toLowerCase();
  return /(^|_)(hero|cta)(_|$)/.test(component) || isFunctionalContractSection(section);
}

/** Every question the contract's FAQ sections require. */
function requiredFaqQuestions(contractRoute: PageContentContractRoute): string[] {
  return contractRoute.sections
    .filter(isFaqContractSection)
    .flatMap((section) => section.content_requirements.questions);
}

/** Where a unit lives, as a removable target. */
type Target =
  | { type: "faq"; index: number }
  | { type: "paragraph"; sectionId: string; block: number }
  | { type: "item"; sectionId: string; block: number; item: number };

function targetOf(location: string, kind: string): Target | undefined {
  const faq = /^faqs\[(\d+)\]\.answer$/.exec(location);
  if (faq && kind === "faq_answer") return { type: "faq", index: Number(faq[1]) };
  const item = /^sections\.([^.]+)\.blocks\[(\d+)\]\.items\[(\d+)\]$/.exec(location);
  if (item?.[1] && kind === "item") {
    return { type: "item", sectionId: item[1], block: Number(item[2]), item: Number(item[3]) };
  }
  const paragraph = /^sections\.([^.]+)\.blocks\[(\d+)\]$/.exec(location);
  if (paragraph?.[1] && kind === "paragraph") {
    return { type: "paragraph", sectionId: paragraph[1], block: Number(paragraph[2]) };
  }
  return undefined;
}

/** The kind of a unit, read from its location (the finding gives only the later unit's kind). */
function kindAt(location: string): string {
  if (/^faqs\[\d+\]\.answer$/.test(location)) return "faq_answer";
  if (/\.items\[\d+\]$/.test(location)) return "item";
  return "paragraph";
}

/** One unit to remove, and the unit of its pair that stays. */
interface Removal {
  location: string;
  kind: string;
  kept: string;
  pair: SamePageDuplicate;
}

/**
 * Which unit of a pair to remove: the later one, unless it is an FAQ item on
 * a route whose FAQ section requires questions. Required questions have no
 * deterministic coverage check, so no FAQ item is ever removed from such a
 * route; the earlier unit of the pair is removed instead when that is safe,
 * and otherwise the route fails as before (LIVE-F-7, audit remediation).
 */
function chooseRemoval(pair: SamePageDuplicate, requiresQuestions: boolean): Removal {
  if (pair.kind === "faq_answer" && requiresQuestions) {
    return { location: pair.repeats, kind: kindAt(pair.repeats), kept: pair.location, pair };
  }
  return { location: pair.location, kind: pair.kind, kept: pair.repeats, pair };
}

/** The outcome of planning the removals for one route. */
export type SamePageResolution =
  | { resolved: true; route: StructuredContentRoute; removals: string[] }
  | { resolved: false; reason: string };

const refuse = (reason: string): SamePageResolution => ({ resolved: false, reason });

/** What is to be removed, by container. */
interface RemovalPlan {
  faqs: Set<number>;
  /** section id → block indexes */
  blocks: Map<string, Set<number>>;
  /** section id → block index → item indexes */
  items: Map<string, Map<number, Set<number>>>;
}

const addTo = <K>(map: Map<K, Set<number>>, key: K, value: number): void => {
  const set = map.get(key) ?? new Set<number>();
  set.add(value);
  map.set(key, set);
};

/** The unit as a removal target, or why it cannot be removed. */
function planTarget(
  removal: Removal,
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  requiresQuestions: boolean,
  plan: RemovalPlan,
): string | undefined {
  const target = targetOf(removal.location, removal.kind);
  if (!target) {
    return `${removal.location} (${removal.kind}) is not an FAQ item, list item or paragraph`;
  }
  if (target.type === "faq") {
    if (requiresQuestions) {
      return `${removal.location} is an FAQ item on a route whose FAQ section requires questions; no FAQ item is removed there`;
    }
    if (!route.faqs[target.index]) return `${removal.location} does not exist`;
    plan.faqs.add(target.index);
    return undefined;
  }
  const contractSection = contractRoute.sections.find(
    (section) => section.section_id === target.sectionId,
  );
  if (!contractSection) return `${removal.location} is not in a contract section`;
  if (isHeroOrCta(contractSection)) return `${removal.location} is in a hero or CTA section`;
  const block = route.sections.find((section) => section.section_id === target.sectionId)?.blocks[
    target.block
  ];
  if (!block) return `${removal.location} does not exist`;
  if (target.type === "paragraph") {
    if (block.kind !== "paragraph") return `${removal.location} is not a paragraph`;
    addTo(plan.blocks, target.sectionId, target.block);
    return undefined;
  }
  if (block.kind !== "bullets" && block.kind !== "steps") {
    return `${removal.location} is not a list item`;
  }
  const lists = plan.items.get(target.sectionId) ?? new Map<number, Set<number>>();
  addTo(lists, target.block, target.item);
  plan.items.set(target.sectionId, lists);
  return undefined;
}

/** Drop the planned list items; a list left empty becomes a block to remove. */
function applyItemRemovals(route: StructuredContentRoute, plan: RemovalPlan): void {
  for (const [sectionId, lists] of plan.items) {
    const section = route.sections.find((entry) => entry.section_id === sectionId);
    for (const [blockIndex, items] of lists) {
      const block = section?.blocks[blockIndex];
      if (!block || (block.kind !== "bullets" && block.kind !== "steps")) continue;
      block.items = block.items.filter((_, index) => !items.has(index));
      if (block.items.length === 0) addTo(plan.blocks, sectionId, blockIndex);
    }
  }
}

/** Drop the planned blocks; refuses when a section would be left with none. */
function applyBlockRemovals(route: StructuredContentRoute, plan: RemovalPlan): string | undefined {
  for (const [sectionId, blocks] of plan.blocks) {
    const section = route.sections.find((entry) => entry.section_id === sectionId);
    if (!section) continue;
    const kept = section.blocks.filter((_, index) => !blocks.has(index));
    if (kept.length === 0) {
      return `removing the duplicate would leave section "${sectionId}" with no block`;
    }
    section.blocks = kept;
  }
  return undefined;
}

/** Drop the planned FAQ items (only ever planned on a route that requires no questions). */
function applyFaqRemovals(route: StructuredContentRoute, plan: RemovalPlan): void {
  if (plan.faqs.size > 0) route.faqs = route.faqs.filter((_, index) => !plan.faqs.has(index));
}

function removalRecord(removal: Removal): string {
  const { pair } = removal;
  return (
    `SAME_PAGE_DUPLICATE_REMOVED: ${removal.location} (${removal.kind}) removed after the one ` +
    `bounded repair: ${pair.location} repeated ${pair.repeats} on the same page ` +
    `(${pair.similarity}% 3-word-shingle similarity, limit ${pair.limit}%); ${removal.kept} is ` +
    "kept unchanged, and the route was re-validated against its contract"
  );
}

/**
 * Remove the later unit of every same-page duplicate pair in `findings`, on a
 * copy of `route`. Refuses — and changes nothing — when any finding is not a
 * same-page DUPLICATE_CONTENT pair or any removal is unsafe (see the header).
 * Each removal is described with both locations, the similarity and the reason.
 */
export function resolveSamePageDuplicates(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  findings: readonly string[],
): SamePageResolution {
  if (findings.length === 0) return refuse("no finding to resolve");
  const pairs: SamePageDuplicate[] = [];
  for (const finding of findings) {
    const pair = parseSamePageDuplicate(finding);
    if (!pair) return refuse(`not a same-page duplicate: ${finding}`);
    if (!pairs.some((known) => known.location === pair.location)) pairs.push(pair);
  }

  const resolved = structuredClone(route);
  const requiresQuestions = requiredFaqQuestions(contractRoute).length > 0;
  const plan: RemovalPlan = { faqs: new Set(), blocks: new Map(), items: new Map() };
  const removals: Removal[] = [];
  for (const pair of pairs) {
    const removal = chooseRemoval(pair, requiresQuestions);
    if (removals.some((known) => known.location === removal.location)) continue;
    const refusal = planTarget(removal, resolved, contractRoute, requiresQuestions, plan);
    if (refusal) return refuse(refusal);
    removals.push(removal);
  }
  applyItemRemovals(resolved, plan);
  const refusal = applyBlockRemovals(resolved, plan);
  if (refusal) return refuse(refusal);
  applyFaqRemovals(resolved, plan);
  return { resolved: true, route: resolved, removals: removals.map(removalRecord) };
}

/**
 * Repair guidance for a same-page duplicate (LIVE-F-7): name both locations,
 * say which unit to rewrite, and say what happens to a verified fact both
 * units restate. Prompt guidance only; the deterministic resolution above
 * does not depend on the model following it.
 */
export function samePageDuplicateRepairInstruction(finding: string): string | undefined {
  const pair = parseSamePageDuplicate(finding);
  if (!pair) return undefined;
  const rewrite =
    pair.kind === "faq_answer"
      ? "Rewrite the FAQ answer so it answers its question in different words, or adds something the body does not say."
      : "Rewrite it with different wording, or with something the earlier unit does not say.";
  return (
    `${pair.location} repeats ${pair.repeats} on this same page (${pair.similarity}% similar, ` +
    `limit ${pair.limit}%). Keep ${pair.repeats} as it is and rewrite ${pair.location}. ${rewrite} ` +
    `When both restate one verified business fact, the fact stays verbatim at ${pair.repeats} ` +
    `only, and ${pair.location} must paraphrase it: a verified fact may be quoted verbatim once ` +
    "per page, never twice."
  );
}
