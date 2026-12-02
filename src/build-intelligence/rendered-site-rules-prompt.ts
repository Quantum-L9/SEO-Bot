/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * The rules Website-Bot's rendered-site checker enforces on a route, stated to
 * the structured-content producer (Campaign 8 WB-2b item B5, root cause RC2).
 *
 * The page-content contract carries those rules as `quality_rules`, compiled
 * by Website-Bot from the shared bot-interop rule set. Until now nothing told
 * the model writing a route's prose what the rendered checker would measure
 * after assembly. This module renders the contract's own fields for one route
 * into plain sentences. It only reads the contract: every number and list
 * comes from `quality_rules`, none is restated here, and it decides nothing.
 * SEO-Bot's own validators are unchanged by it.
 *
 * A contract without `quality_rules`, or without an entry for the route (one
 * compiled before the rules existed), renders nothing, so its prompt is the
 * prompt it always was.
 */

import type {
  PageContentContractV1,
  PageContentRouteQualityRules,
  PageContentSectionQualityRules,
} from "@quantum-l9/bot-interop";

export interface RenderedSiteRulesPrompt {
  /** The rule set version the contract carried. */
  rules_version: string;
  /** What the rendered checker enforces on this route after assembly. */
  route: string[];
  /** How FAQ and functional sections render, keyed by contract section_id. */
  sections: Record<string, string[]>;
}

const quote = (value: string): string => JSON.stringify(value);

/**
 * How the section renders, from the contract's section rules. Only rendering
 * facts: the section's own word requirements stay in the requirement
 * checklist, which SEO-Bot's validator reads, so nothing here can contradict it.
 */
function sectionRules(section: PageContentSectionQualityRules): string[] {
  if (section.faq) {
    return [
      `Rendered by the FAQ component (${quote(section.renderer ?? "")}): the page shows the route's faqs in this section.`,
    ];
  }
  if (section.functional) {
    return [
      `Rendered by the functional ${quote(section.renderer ?? "")} component: the template draws its controls, so its copy introduces that function.`,
    ];
  }
  return [];
}

function routeRules(rules: PageContentRouteQualityRules): string[] {
  const noRepeat = rules.converged_no_repeat;
  const rendered = rules.presentation_limits.rendered;
  const producer = rules.presentation_limits.producer;
  const lines = [
    `This route is a ${rules.route_class} page: its rendered main text (header, navigation and footer excluded) must reach at least ${rules.main_text_word_floor} words.`,
    `Never repeat a passage of ${noRepeat.exact_across_pages.min_words} or more words that already appears word for word on another route: the rendered checker fails the site.`,
    `Within this route, never write two passages of ${noRepeat.near_within_page.min_words} or more words that are near-duplicates (${noRepeat.near_within_page.shingle_words}-word shingle overlap of ${noRepeat.near_within_page.jaccard_at_least} or more): the rendered checker fails the page. The same near-duplicate across routes is flagged.`,
    `Exempt from the no-repeat rule: ${noRepeat.exempt.join(", ")}.`,
    `Internal-link anchor text: at most ${producer.anchor_text} words. Eyebrows: at most ${producer.eyebrow} words. CTA labels: at most ${producer.cta_label} words; a rendered button label fails above ${rendered.button_label_max_words} words.`,
    `Run-on text fails: a paragraph, list item or subheading of ${rendered.prose_run_on_min_words} or more words, or a link or button label of ${rendered.control_run_on_min_words} or more, with no sentence punctuation and at least ${Math.round(rendered.run_on_capitalized_ratio * 100)}% of its words capitalized reads as pasted navigation. Write copy in sentence case.`,
    `An eyebrow is a label, not body prose: it is capped at ${producer.eyebrow} words and must never be an internal component label. When the section has no heading, some renderers use the eyebrow as that section's heading; never make it only the business name.`,
    "A paragraph made mostly of the page's own link and button labels (two or more of them, with at most a quarter of its words left over) fails as pasted navigation. Write about the content instead.",
    "A section heading that is only the business name fails outside the hero. Say what the section is about.",
    `The page fails below 80% of its ${rules.main_text_word_floor}-word floor and is flagged below the floor itself.`,
    "An FAQ answer must never be empty, and no copy may name another client.",
  ];
  if (rules.internal_labels.length > 0) {
    lines.push(
      `Never use any of these internal labels as a heading, eyebrow, label or short copy; the rendered checker fails a page that shows one: ${rules.internal_labels.map(quote).join(", ")}.`,
    );
  }
  return lines;
}

/**
 * The rendered-site rules for `routeId`, from the contract's `quality_rules`;
 * undefined when the contract carries no rules for that route.
 */
export function renderedSiteRulesPrompt(
  contract: Pick<PageContentContractV1, "quality_rules">,
  routeId: string,
): RenderedSiteRulesPrompt | undefined {
  const qualityRules = contract.quality_rules;
  const rules = qualityRules?.routes.find((route) => route.route_id === routeId);
  if (!qualityRules || !rules) return undefined;
  return {
    rules_version: qualityRules.rules_version,
    route: routeRules(rules),
    sections: Object.fromEntries(
      rules.sections
        .map((section) => [section.section_id, sectionRules(section)] as const)
        .filter(([, lines]) => lines.length > 0),
    ),
  };
}
