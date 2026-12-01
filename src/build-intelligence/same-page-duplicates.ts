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
 *   - an FAQ item whose question the contract requires is never removed, and
 *     the route keeps at least as many FAQ items as the contract requires
 *     questions.
 *
 * The earlier unit of the pair is always kept, so the content stays on the
 * page once. This module only plans and applies the removal; the caller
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

const normalizeQuestion = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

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

/** The outcome of planning the removals for one route. */
export type SamePageResolution =
  | { resolved: true; route: StructuredContentRoute; removals: string[] }
  | { resolved: false; reason: string };

const refuse = (reason: string): SamePageResolution => ({ resolved: false, reason });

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
    pairs.push(pair);
  }

  const resolved = structuredClone(route);
  const sections = new Map(contractRoute.sections.map((section) => [section.section_id, section]));
  const required = requiredFaqQuestions(contractRoute).map(normalizeQuestion);
  const faqRemovals = new Set<number>();
  const blockRemovals = new Map<string, Set<number>>();
  const itemRemovals = new Map<string, Set<number>>();
  const removals: string[] = [];
  const seen = new Set<string>();

  for (const pair of pairs) {
    if (seen.has(pair.location)) continue;
    seen.add(pair.location);
    const target = targetOf(pair.location, pair.kind);
    if (!target) {
      return refuse(`${pair.location} (${pair.kind}) is not an FAQ item, list item or paragraph`);
    }
    if (target.type === "faq") {
      const faq = resolved.faqs[target.index];
      if (!faq) return refuse(`${pair.location} does not exist`);
      if (required.includes(normalizeQuestion(faq.question))) {
        return refuse(`faqs[${target.index}] answers a question the contract requires`);
      }
      faqRemovals.add(target.index);
    } else {
      const contractSection = sections.get(target.sectionId);
      if (!contractSection) return refuse(`${pair.location} is not in a contract section`);
      if (isHeroOrCta(contractSection)) {
        return refuse(`${pair.location} is in a hero or CTA section`);
      }
      const block = resolved.sections.find((section) => section.section_id === target.sectionId)
        ?.blocks[target.block];
      if (!block) return refuse(`${pair.location} does not exist`);
      if (target.type === "paragraph") {
        if (block.kind !== "paragraph") return refuse(`${pair.location} is not a paragraph`);
        const key = target.sectionId;
        const set = blockRemovals.get(key) ?? new Set<number>();
        set.add(target.block);
        blockRemovals.set(key, set);
      } else {
        if (block.kind !== "bullets" && block.kind !== "steps") {
          return refuse(`${pair.location} is not a list item`);
        }
        const key = `${target.sectionId}\u0000${target.block}`;
        const set = itemRemovals.get(key) ?? new Set<number>();
        set.add(target.item);
        itemRemovals.set(key, set);
      }
    }
    removals.push(
      `SAME_PAGE_DUPLICATE_REMOVED: ${pair.location} (${pair.kind}) removed after the one bounded ` +
        `repair: it repeated ${pair.repeats} on the same page (${pair.similarity}% 3-word-shingle ` +
        `similarity, limit ${pair.limit}%); ${pair.repeats} is kept unchanged, and the route was ` +
        "re-validated against its contract",
    );
  }

  // List items first: an emptied list becomes a block to remove.
  for (const [key, items] of itemRemovals) {
    const [sectionId, blockIndex] = key.split("\u0000");
    const block = resolved.sections.find((section) => section.section_id === sectionId)?.blocks[
      Number(blockIndex)
    ];
    if (!block || (block.kind !== "bullets" && block.kind !== "steps")) continue;
    block.items = block.items.filter((_, index) => !items.has(index));
    if (block.items.length === 0 && sectionId !== undefined) {
      const set = blockRemovals.get(sectionId) ?? new Set<number>();
      set.add(Number(blockIndex));
      blockRemovals.set(sectionId, set);
    }
  }
  for (const [sectionId, blocks] of blockRemovals) {
    const section = resolved.sections.find((entry) => entry.section_id === sectionId);
    if (!section) continue;
    const kept = section.blocks.filter((_, index) => !blocks.has(index));
    if (kept.length === 0) {
      return refuse(`removing the duplicate would leave section "${sectionId}" with no block`);
    }
    section.blocks = kept;
  }
  if (faqRemovals.size > 0) {
    resolved.faqs = resolved.faqs.filter((_, index) => !faqRemovals.has(index));
    if (resolved.faqs.length < required.length) {
      return refuse(
        `removing the duplicate FAQ item would leave ${resolved.faqs.length} FAQ item(s); the ` +
          `contract requires ${required.length} question(s) answered`,
      );
    }
  }
  return { resolved: true, route: resolved, removals };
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
