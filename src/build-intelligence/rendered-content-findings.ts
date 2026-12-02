/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * Rendered-site content rules, run on the route before it is accepted
 * (Campaign 9 LIVE-F-14, audit finding AUD2-D3).
 *
 * Website-Bot's rendered checker fails copy for run-on title-case text,
 * control labels pasted as body copy, a heading that is only the business
 * name, a page under its word floor, another client's literal and an empty
 * FAQ answer. It ran after this producer had accepted the route, where no
 * repair could act. Each rule now runs here, on the units that render as body
 * copy or controls, with the SAME predicate the rendered checker calls
 * (@quantum-l9/bot-interop rendered-content-rules), so its findings join the
 * route's one bounded repair. The repair bound is unchanged.
 *
 * Producer-side units are a subset of the rendered page (the template adds
 * copy of its own), so every rule here is as strict as the rendered one or
 * stricter, never looser. Findings are repair evidence; nothing here deletes
 * or rewrites content.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import {
  type ContentBlock,
  controlLabelsForMatching,
  controlsAsBodyCopyMatches,
  conversionActionKey,
  countRenderedWords,
  crossClientLiteralsIn,
  type EyebrowPresentation,
  isBusinessNameHeading,
  isTitleCaseRunOn,
  type PageContentContractRoute,
  type PageContentContractV1,
  RENDERED_CONTROL_LIMITS,
  RENDERED_CROSS_CLIENT_LITERALS,
  routeActionPath,
  type StructuredContentRoute,
  UNKNOWN_EYEBROW_PRESENTATION,
  wordFloorVerdict,
} from "@quantum-l9/bot-interop";

/** What the rendered rules need beyond the route and its contract. */
export interface RenderedContentRuleInputs {
  /** The route's rendered main-text floor (quality_rules main_text_word_floor). */
  mainTextWordFloor?: number;
  /** The route class the floor belongs to, for the message. */
  routeClass?: string;
  /** The site's primary navigation labels, when the contract carries them. */
  navLabels?: readonly string[];
  /** How each contract section renders its authored eyebrow. */
  sections?: Readonly<Record<string, EyebrowPresentation>>;
  /** The operator-approved primary CTA the assembler substitutes. */
  primaryCta?: {
    label: string;
    action_keys: readonly string[];
    /** The route the primary action resolves to ("/contact"), when known. */
    destination_route?: string;
  };
}

/**
 * The rule inputs for one route from the contract's `quality_rules`. A
 * contract without them (compiled before the rules existed) gives none, and
 * the floor rule then judges nothing here; the rendered checker still does.
 */
export function renderedRuleInputsFor(
  contract: Pick<PageContentContractV1, "quality_rules">,
  routeId: string,
): RenderedContentRuleInputs {
  const quality = contract.quality_rules;
  const rules = quality?.routes.find((route) => route.route_id === routeId);
  const common: RenderedContentRuleInputs = {
    navLabels: quality?.primary_navigation_labels ?? [],
    ...(quality?.primary_cta ? { primaryCta: quality.primary_cta } : {}),
  };
  if (!rules) return common;
  return {
    ...common,
    mainTextWordFloor: rules.main_text_word_floor,
    routeClass: rules.route_class,
    sections: Object.fromEntries(
      rules.sections.map((section) => [
        section.section_id,
        section.eyebrow_presentation ?? UNKNOWN_EYEBROW_PRESENTATION,
      ]),
    ),
  };
}

/**
 * True when the assembler replaces this CTA with the operator's primary CTA:
 * its action is one of the primary action keys, or it is a route-form action
 * targeting the contract's primary destination ("/contact#quote" -> "/contact").
 */
function resolvesToPrimaryCta(action: string, inputs: RenderedContentRuleInputs): boolean {
  const primary = inputs.primaryCta;
  if (!primary) return false;
  if (primary.action_keys.includes(conversionActionKey(action))) return true;
  const destination = primary.destination_route;
  return destination !== undefined && routeActionPath(action) === destination;
}

/** Findings fail the route; warnings are reported and fail nothing. */
export interface RenderedContentReport {
  findings: string[];
  warnings: string[];
}

/** One piece of copy and where it sits in the route. */
interface CopyUnit {
  location: string;
  kind: string;
  text: string;
}

function snippet(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

function blockTexts(location: string, block: ContentBlock): CopyUnit[] {
  if (block.kind === "paragraph" || block.kind === "quote")
    return [{ location, kind: block.kind, text: block.text }];
  return block.items.map((item, index) => ({
    location: `${location}.items[${index}]`,
    kind: "item",
    text: item,
  }));
}

function eyebrowPresentation(
  sectionId: string,
  inputs: RenderedContentRuleInputs,
): EyebrowPresentation {
  return inputs.sections?.[sectionId] ?? UNKNOWN_EYEBROW_PRESENTATION;
}

/**
 * The heading the rendered page shows for a section: its authored heading, or
 * the eyebrow when the section renderer falls back to it because no heading
 * was authored. An eyebrow the renderer shows as a label is never a heading.
 */
function renderedHeading(
  section: StructuredContentRoute["sections"][number],
  inputs: RenderedContentRuleInputs,
): string | undefined {
  if (typeof section.heading === "string" && section.heading.trim()) return section.heading;
  const eyebrow = section.eyebrow;
  if (typeof eyebrow !== "string" || !eyebrow.trim()) return undefined;
  return eyebrowPresentation(section.section_id, inputs).without_heading === "heading"
    ? eyebrow
    : undefined;
}

/**
 * Units the rendered page shows as body copy: every block, list item and FAQ
 * answer, and each section's subheading. An eyebrow is a label or a heading
 * fallback, never paragraph prose; the contract records which from the
 * renderer that will present it.
 */
function paragraphUnits(route: StructuredContentRoute): CopyUnit[] {
  const units: CopyUnit[] = [];
  for (const section of route.sections) {
    const at = `sections.${section.section_id}`;
    const subheading = section.subheading;
    if (typeof subheading === "string" && subheading.trim())
      units.push({ location: `${at}.subheading`, kind: "subheading", text: subheading });
    section.blocks.forEach((block, index) => {
      units.push(...blockTexts(`${at}.blocks[${index}]`, block));
    });
  }
  route.faqs.forEach((faq, index) => {
    units.push({ location: `faqs[${index}].answer`, kind: "faq_answer", text: faq.answer });
  });
  return units;
}

/**
 * Authored control labels outside the navigation. A producer CTA whose action
 * resolves to the operator's primary CTA is omitted: its label is replaced at
 * assembly, so it is not copy the rendered page will show.
 */
function authoredControlUnits(
  route: StructuredContentRoute,
  inputs: RenderedContentRuleInputs,
): CopyUnit[] {
  const units: CopyUnit[] = [];
  for (const section of route.sections) {
    if (section.cta?.label.trim() && !resolvesToPrimaryCta(section.cta.action, inputs))
      units.push({
        location: `sections.${section.section_id}.cta.label`,
        kind: "cta_label",
        text: section.cta.label,
      });
  }
  route.internal_links.forEach((link, index) => {
    if (link.anchor_text.trim())
      units.push({
        location: `internal_links[${index}].anchor_text`,
        kind: "anchor_text",
        text: link.anchor_text,
      });
  });
  return units;
}

/**
 * Every control label the assembled page will actually show. A producer CTA
 * whose action resolves to the operator's primary CTA is replaced at assembly;
 * the final label is the operator's, so it is not judged as authored copy.
 */
function finalControlUnits(
  route: StructuredContentRoute,
  inputs: RenderedContentRuleInputs,
): CopyUnit[] {
  const units: CopyUnit[] = [];
  for (const section of route.sections) {
    if (!section.cta?.label.trim()) continue;
    if (resolvesToPrimaryCta(section.cta.action, inputs)) {
      units.push({
        location: `sections.${section.section_id}.cta.label`,
        kind: "primary_cta_label",
        text: inputs.primaryCta?.label ?? section.cta.label,
      });
      continue;
    }
    units.push({
      location: `sections.${section.section_id}.cta.label`,
      kind: "cta_label",
      text: section.cta.label,
    });
  }
  for (const [index, link] of route.internal_links.entries()) {
    if (link.anchor_text.trim())
      units.push({
        location: `internal_links[${index}].anchor_text`,
        kind: "anchor_text",
        text: link.anchor_text,
      });
  }
  return units;
}

/** Every piece of copy the route renders, the title included. */
function allUnits(route: StructuredContentRoute, inputs: RenderedContentRuleInputs): CopyUnit[] {
  const headings: CopyUnit[] = [];
  for (const section of route.sections) {
    const heading = renderedHeading(section, inputs);
    if (heading)
      headings.push({
        location: `sections.${section.section_id}.heading`,
        kind:
          typeof section.heading === "string" && section.heading.trim()
            ? "heading"
            : "eyebrow_heading",
        text: heading,
      });
  }
  const questions = route.faqs.map((faq, index) => ({
    location: `faqs[${index}].question`,
    kind: "faq_question",
    text: faq.question,
  }));
  return [
    { location: "metadata.title", kind: "title", text: route.metadata.title },
    ...headings,
    ...paragraphUnits(route),
    ...questions,
    ...finalControlUnits(route, inputs),
  ];
}

/** The verified business name, when the contract route carries it. */
export function businessNameFact(contractRoute: PageContentContractRoute): string | undefined {
  const fact = contractRoute.business_facts.find((candidate) => candidate.key === "business_name");
  return typeof fact?.value === "string" && fact.value.trim() ? fact.value : undefined;
}

function runOnFindings(route: StructuredContentRoute, inputs: RenderedContentRuleInputs): string[] {
  const findings: string[] = [];
  for (const unit of paragraphUnits(route))
    if (isTitleCaseRunOn(unit.text))
      findings.push(
        `RUN_ON_TEXT: ${unit.location} (${unit.kind}) is a run of title-case labels with no sentence punctuation: "${snippet(unit.text)}". Write it as a sentence in sentence case.`,
      );
  for (const unit of authoredControlUnits(route, inputs))
    if (isTitleCaseRunOn(unit.text, RENDERED_CONTROL_LIMITS.control_run_on_min_words))
      findings.push(
        `RUN_ON_TEXT: ${unit.location} (${unit.kind}) is a run of title-case words: "${snippet(unit.text)}". Write a shorter label in sentence case.`,
      );
  return findings;
}

function controlsAsCopyFindings(
  route: StructuredContentRoute,
  navLabels: readonly string[],
  inputs: RenderedContentRuleInputs,
): string[] {
  const labels = controlLabelsForMatching([
    ...navLabels,
    ...finalControlUnits(route, inputs).map((unit) => unit.text),
  ]);
  const findings: string[] = [];
  for (const unit of paragraphUnits(route)) {
    const matched = controlsAsBodyCopyMatches(unit.text, labels);
    if (matched > 0)
      findings.push(
        `CONTROLS_AS_COPY: ${unit.location} (${unit.kind}) is made of ${matched} of the page's link and button labels: "${snippet(unit.text)}". Write copy about the content instead of listing labels.`,
      );
  }
  return findings;
}

function businessNameFindings(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  inputs: RenderedContentRuleInputs,
): string[] {
  const name = businessNameFact(contractRoute);
  if (!name) return [];
  const components = new Map(
    contractRoute.sections.map((section) => [section.section_id, section.component_class]),
  );
  const findings: string[] = [];
  for (const section of route.sections) {
    const headingText = renderedHeading(section, inputs);
    if (!headingText) continue;
    // The hero's heading renders as the page's H1 inside the hero; every other
    // section heading renders as an H2 outside it.
    const inHero = components.get(section.section_id) === "hero";
    const heading = { level: inHero ? 1 : 2, text: headingText, inHero };
    if (isBusinessNameHeading(heading, name))
      findings.push(
        `BUSINESS_NAME_HEADING: sections.${section.section_id}.heading is only the business name "${snippet(headingText)}". Write a heading that says what this section is about.`,
      );
  }
  return findings;
}

function wordFloorReport(
  route: StructuredContentRoute,
  inputs: RenderedContentRuleInputs,
): RenderedContentReport {
  const floor = inputs.mainTextWordFloor;
  if (floor === undefined || floor <= 0) return { findings: [], warnings: [] };
  const count = allUnits(route, inputs)
    .filter((unit) => unit.kind !== "title")
    .reduce((total, unit) => total + countRenderedWords(unit.text), 0);
  const verdict = wordFloorVerdict(count, floor);
  if (!verdict) return { findings: [], warnings: [] };
  const message = `WORD_FLOOR: the route's copy has ${count} rendered words; the rendered checker holds a ${inputs.routeClass ?? "route"} page to ${floor} words and fails it below 80% of that. Add substantive copy to the prose sections; never pad or repeat.`;
  return verdict === "fail"
    ? { findings: [message], warnings: [] }
    : { findings: [], warnings: [message] };
}

function crossClientFindings(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  inputs: RenderedContentRuleInputs,
): string[] {
  const name = businessNameFact(contractRoute) ?? "";
  const findings: string[] = [];
  for (const unit of allUnits(route, inputs))
    for (const literal of crossClientLiteralsIn(unit.text, RENDERED_CROSS_CLIENT_LITERALS, name))
      findings.push(
        `CROSS_CLIENT_LITERAL: ${unit.location} contains "${literal}", which belongs to another client's site. Remove it.`,
      );
  return findings;
}

function emptyFaqFindings(route: StructuredContentRoute): string[] {
  return route.faqs.flatMap((faq, index) =>
    faq.answer.trim()
      ? []
      : [
          `EMPTY_FAQ_ANSWER: faqs[${index}] has an empty answer to "${snippet(faq.question)}". Answer the question or remove it.`,
        ],
  );
}

/** Every rendered-site content finding and warning for one generated route. */
export function renderedContentReport(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  inputs: RenderedContentRuleInputs = {},
): RenderedContentReport {
  const floor = wordFloorReport(route, inputs);
  return {
    findings: [
      ...runOnFindings(route, inputs),
      ...controlsAsCopyFindings(route, inputs.navLabels ?? [], inputs),
      ...businessNameFindings(route, contractRoute, inputs),
      ...floor.findings,
      ...crossClientFindings(route, contractRoute, inputs),
      ...emptyFaqFindings(route),
    ],
    warnings: floor.warnings,
  };
}
