/* L9_META
 * layer: test
 * role: test_fixture
 * status: active
 */

/**
 * A thin-facts five-route site (campaign 8, SB-2a): a small plumbing business
 * with a name, a phone number, an address, opening hours, a service area, a
 * site URL and a list of services — and nothing else. No licence, no
 * warranty, no tenure, no testimonials, no review count.
 *
 * The route replies are written the way an honest model writes for such a
 * business: the contact line is repeated on every route, services are
 * described in similar terms across routes, the copy says plainly what the
 * business does NOT offer, and the form and CTA sections carry no prose.
 * They were not tuned to the validator: every sentence below is one a
 * reviewer would accept as customer copy for this business.
 */

import type {
  PageContentContractRoute,
  StructuredContentRoute,
  VerifiedBusinessFact,
} from "@quantum-l9/bot-interop";

function fact(fact_id: string, key: string, value: VerifiedBusinessFact["value"]) {
  return { fact_id, key, value, verified: true as const, source_refs: [`crm:${fact_id}`] };
}

export const THIN_FACTS: VerifiedBusinessFact[] = [
  fact("f-name", "business_name", "Harbor Lane Plumbing"),
  fact("f-phone", "phone", "(555) 010-4477"),
  fact("f-address", "address", "418 Harbor Lane, Eastport, ME 04631"),
  fact("f-hours", "hours", "Monday to Friday, 8am to 5pm"),
  fact("f-area", "service_area", ["Eastport", "Perry", "Pembroke"]),
  fact("f-site", "site_url", "https://harborlaneplumbing.com"),
  fact("f-services", "services", [
    "water heater repair",
    "water heater replacement",
    "drain cleaning",
    "leak repair",
  ]),
];

type SectionSpec = { id: string; component: string };

function contractSection(routeId: string, spec: SectionSpec) {
  return {
    section_id: spec.id,
    component_class: spec.component,
    objective: `${spec.id} for ${routeId}`,
    slots: ["service_overview" as const],
    content_requirements: { requirement_ids: [], topics: [], entities: [], questions: [] },
    allowed_fact_ids: THIN_FACTS.map((item) => item.fact_id),
    proof_requirements: [],
    acceptance_tests: [],
  };
}

function contractRoute(
  routeId: string,
  path: string,
  sections: SectionSpec[],
): PageContentContractRoute {
  return {
    route_id: routeId,
    path,
    purpose: `Harbor Lane Plumbing ${routeId}`,
    search_context: {
      primary_intent: "hire a local plumber",
      secondary_intents: [],
      primary_query: `plumber eastport ${routeId}`,
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: THIN_FACTS,
    sections: sections.map((spec) => contractSection(routeId, spec)),
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

export const THIN_FACTS_CONTRACT: PageContentContractRoute[] = [
  contractRoute("home", "/", [
    { id: "hero", component: "hero" },
    { id: "services", component: "services_overview" },
    { id: "cta", component: "cta" },
  ]),
  contractRoute("water-heaters", "/water-heaters", [
    { id: "hero", component: "hero" },
    { id: "details", component: "prose" },
    { id: "cta", component: "cta-banner" },
  ]),
  contractRoute("drain-cleaning", "/drain-cleaning", [
    { id: "hero", component: "hero" },
    { id: "details", component: "prose" },
    { id: "cta", component: "cta-banner" },
  ]),
  contractRoute("about", "/about", [
    { id: "hero", component: "hero" },
    { id: "story", component: "about-story" },
  ]),
  contractRoute("contact", "/contact", [
    { id: "hero", component: "hero" },
    { id: "form", component: "contact_form" },
    { id: "details", component: "contact_details" },
  ]),
];

const CONTACT_LINE = "Call Harbor Lane Plumbing at (555) 010-4477, Monday to Friday, 8am to 5pm.";

type Block = StructuredContentRoute["sections"][number]["blocks"][number];

function paragraph(text: string): Block {
  return { kind: "paragraph", text };
}

function section(
  section_id: string,
  heading: string,
  blocks: Block[],
  cta?: { label: string; action: string },
): StructuredContentRoute["sections"][number] {
  return { section_id, heading, blocks, ...(cta ? { cta } : {}) };
}

function route(
  route_id: string,
  path: string,
  title: string,
  sections: StructuredContentRoute["sections"],
): StructuredContentRoute {
  return {
    route_id,
    path,
    metadata: { title, description: `${title} from Harbor Lane Plumbing in Eastport, Maine.` },
    sections,
    faqs: [],
    internal_links: [],
    schema_content_inputs: {},
  };
}

const BOOK = { label: "Request a visit", action: "/contact" };

export const THIN_FACTS_REPLIES: StructuredContentRoute[] = [
  route("home", "/", "Plumbing repairs in Eastport, Perry and Pembroke", [
    section("hero", "Local plumbing repairs in Eastport", [
      paragraph(
        "Harbor Lane Plumbing repairs water heaters, clears drains and fixes leaks for homes in Eastport, Perry and Pembroke.",
      ),
      paragraph(CONTACT_LINE),
    ]),
    section("services", "What we work on", [
      {
        kind: "bullets",
        items: [
          "Water heater repair and replacement for tank units in older homes",
          "Drain cleaning for kitchen sinks, showers and main lines",
          "Leak repair under sinks, behind walls and at the water meter",
        ],
      },
      paragraph(
        "We will come the same day when the schedule allows. Visit https://harborlaneplumbing.com to book.",
      ),
    ]),
    section("cta", "Book a visit", [], BOOK),
  ]),
  route("water-heaters", "/water-heaters", "Water heater repair and replacement", [
    section("hero", "Water heater repair and replacement", [
      paragraph(
        "When a water heater stops making hot water, the cause is usually a failed element, a worn thermostat or sediment in the tank.",
      ),
      paragraph(CONTACT_LINE),
    ]),
    section("details", "Repair or replace?", [
      paragraph(
        "A tank water heater older than 10 years is near the end of its service life. A repair can still make sense when the tank itself is dry and sound.",
      ),
      paragraph(
        "We do not offer a warranty beyond what the manufacturer provides. We explain the manufacturer's terms before any new unit goes in.",
      ),
    ]),
    section("cta", "Talk to us about your water heater", [], BOOK),
  ]),
  route("drain-cleaning", "/drain-cleaning", "Drain cleaning", [
    section("hero", "Drain cleaning for slow and blocked drains", [
      paragraph(
        "Slow drains usually come from grease, hair or soap build-up a few feet from the fixture; a main line backup is a different problem with a different fix.",
      ),
      paragraph(CONTACT_LINE),
    ]),
    section("details", "How we clear a drain", [
      paragraph(
        "We start at the fixture, work out how far the blockage sits, and clear it with a cable sized for that pipe. We cannot guarantee a time for same-week work.",
      ),
      paragraph(
        "The price depends on where the blockage is and how the pipe can be reached, and we tell you what it is before we start.",
      ),
    ]),
    section("cta", "Book drain cleaning", [], BOOK),
  ]),
  route("about", "/about", "About Harbor Lane Plumbing", [
    section("hero", "A plumbing shop on Harbor Lane", [
      paragraph(
        "Harbor Lane Plumbing works out of 418 Harbor Lane in Eastport and takes calls from Perry and Pembroke as well.",
      ),
      paragraph(CONTACT_LINE),
    ]),
    section("story", "How we work", [
      paragraph(
        "Every visit starts with an explanation of what we found and what the options are, before any work begins.",
      ),
      paragraph(
        "Never hire an unlicensed plumber for gas work. Ask anyone who works on a gas line to show their state licence first.",
      ),
      paragraph(
        "The office is open 5 days a week for service calls. A shared online booking calendar is on our todo list for spring.",
      ),
    ]),
  ]),
  route("contact", "/contact", "Contact Harbor Lane Plumbing", [
    section("hero", "Get in touch", [
      paragraph(
        "Tell us what is happening with your plumbing and where you are, and we will call you back to arrange a visit.",
      ),
      paragraph(CONTACT_LINE),
    ]),
    section("form", "Send a request", []),
    section("details", "Where to find us", [
      paragraph("Harbor Lane Plumbing, 418 Harbor Lane, Eastport, ME 04631."),
    ]),
  ]),
];
