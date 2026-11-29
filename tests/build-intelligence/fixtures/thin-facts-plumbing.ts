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
 * The route replies (thin-facts-plumbing.replies.json, recorded in the
 * StructuredContentRoute shape a model returns) are written the way an honest
 * model writes for such a business: the contact line is repeated on every
 * route, services are described in similar terms across routes, the copy says
 * plainly what the business does NOT offer, and the form and CTA sections
 * carry no prose. They were not tuned to the validator: every sentence is one
 * a reviewer would accept as customer copy for this business.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

interface RecordedSite {
  routes: Array<{
    route_id: string;
    path: string;
    sections: Array<{ id: string; component: string }>;
  }>;
  replies: StructuredContentRoute[];
}

const RECORDED = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "thin-facts-plumbing.replies.json"),
    "utf8",
  ),
) as RecordedSite;

function contractRoute(spec: RecordedSite["routes"][number]): PageContentContractRoute {
  return {
    route_id: spec.route_id,
    path: spec.path,
    purpose: `Harbor Lane Plumbing ${spec.route_id}`,
    search_context: {
      primary_intent: "hire a local plumber",
      secondary_intents: [],
      primary_query: `plumber eastport ${spec.route_id}`,
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: THIN_FACTS,
    sections: spec.sections.map((section) => ({
      section_id: section.id,
      component_class: section.component,
      objective: `${section.id} for ${spec.route_id}`,
      slots: ["service_overview" as const],
      content_requirements: { requirement_ids: [], topics: [], entities: [], questions: [] },
      allowed_fact_ids: THIN_FACTS.map((item) => item.fact_id),
      proof_requirements: [],
      acceptance_tests: [],
    })),
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

/** The page-content contract routes, in site order. */
export const THIN_FACTS_CONTRACT: PageContentContractRoute[] = RECORDED.routes.map(contractRoute);

/** The recorded route replies, in the same order. */
export const THIN_FACTS_REPLIES: StructuredContentRoute[] = RECORDED.replies;
