/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * SEOContentBlueprint output contracts — the prompt shape is RENDERED from the
 * same zod schema that parses the reply, so the two cannot drift.
 *
 * Two live defects motivated this module: the batch prompt showed
 * `requirements` as an object while the schema required an array, and the
 * global-intent prompt asked for a bare top-level array (which
 * `response_format: json_object` cannot return) while nothing else in the run
 * used that shape. Each cost a bounded repair call on every run. Hand-written
 * shapes are gone: `renderOutputShape` walks the zod schema, and the only
 * hand-written text left is per-field guidance (`hints`), which must name a
 * field that exists — an unknown hint path throws, so a renamed or removed
 * field cannot leave stale guidance behind.
 *
 * The rendered shape is an example document a model can copy verbatim (see
 * output-shape-renderer.ts for the grammar). Allowed enum values and hints on
 * non-string fields travel in each contract's `rules`.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { ContentSlot } from "@quantum-l9/bot-interop";
import { z } from "zod";
import { BUILD_MECHANICS_TERMS } from "./content-duplication.js";
import {
  type OutputShapeHints,
  renderOutputRules,
  renderOutputShape,
} from "./output-shape-renderer.js";
import { globalRouteIntentRouteSchema, seoContentBlueprintRoutesSchema } from "./schema-guards.js";

export {
  OUTPUT_SHAPE_HINT_SEPARATOR,
  OutputContractDriftError,
  type OutputShapeHints,
  renderOutputRules,
  renderOutputShape,
  STRING_PLACEHOLDER,
} from "./output-shape-renderer.js";

/* ── Global route intent plan (Phase A) ──────────────────────────────────────── */

/**
 * The Phase A reply is an OBJECT envelope `{ "routes": [...] }`. The provider
 * runs in `response_format: json_object` mode, which returns a JSON object —
 * the old bare-array prompt contradicted it and cost a repair every run.
 */
export const globalRouteIntentPlanSchema = z
  .object({ routes: z.array(globalRouteIntentRouteSchema) })
  .strict();

const GLOBAL_INTENT_HINTS: OutputShapeHints = {
  routes: {
    route_id: "exact route_id from routes above",
    primary_query: "the single primary target query",
    primary_intent: "top-level search intent",
  },
};

export function globalIntentOutputContract(): {
  shape: unknown;
  rules: string[];
  note: string;
} {
  return {
    shape: renderOutputShape(globalRouteIntentPlanSchema, GLOBAL_INTENT_HINTS),
    rules: renderOutputRules(globalRouteIntentPlanSchema, GLOBAL_INTENT_HINTS),
    note:
      'Return a single JSON object whose only top-level key is "routes": exactly one entry per ' +
      "route_id above, in the requested order. No other fields. Every primary_query must be " +
      "unique after normalization.",
  };
}

/* ── Route batch (Phase B) ───────────────────────────────────────────────────── */

const seoContentBlueprintRouteSchema = seoContentBlueprintRoutesSchema.shape.routes.element;

/** Content-slot vocabulary, read from the schema that enforces it. */
export const SEO_BLUEPRINT_CONTENT_SLOTS: readonly string[] =
  seoContentBlueprintRouteSchema.shape.requirements.element.shape.target_slots.element.options;

const BATCH_CONTAINER_HINTS: OutputShapeHints = {
  routes:
    "the ONLY top-level key of the response; exactly one route object (route_shape) per route_id in the current_batch, in current_batch order",
};

/**
 * A route's `purpose` is the spec's instruction to the builder, not content.
 * Live run c8-live-2 turned "Until a verified HTTPS lead endpoint … exist" on
 * /contact into the required entity "lead endpoint", which the copy gate
 * forbids (BUILD_MECHANICS_IN_COPY), so no copy could pass. The hint keeps the
 * meaning (say plainly what is not available yet) and keeps the builder's
 * vocabulary out of the requirements; requirement-satisfiability.ts enforces
 * it deterministically at acceptance.
 */
export const REQUIREMENT_PHRASE_HINT =
  "business terms a visitor reads (the business's name, offers, services, subjects). A route's purpose is guidance for the writer, not a source of phrases: turn a build instruction in it (e.g. 'until a verified HTTPS lead endpoint exists, do not render a booking form') into its plain business meaning, never into a required phrase. " +
  `Never require build-mechanics words (${BUILD_MECHANICS_TERMS.join(", ")}) unless a verified business fact uses them, and never a phrase this route lists in forbidden_claims: the copy is rejected if it contains them, so such a requirement can never be met`;

/**
 * A requirement states what the copy must say, never what it must not. Live
 * run c8-live-3 wrote prohibitions as requirements ("description of the
 * transformation steps without claiming a live demo", "no live demo claim");
 * the copy is held only to a topic's or proof's words, so the prohibition
 * never reached the writer as one. requirement-satisfiability.ts does not rely
 * on this hint: it decides contradictions from how each field is enforced.
 */
export const PROHIBITION_HINT =
  "state what the copy must say, never what it must not: a prohibition ('without claiming X', 'no X claim') belongs in this route's forbidden_claims, not here";

const BATCH_ROUTE_HINTS: OutputShapeHints = {
  route_id: "reassert the route_id from the current_batch entry exactly",
  path: "reassert the path from the current_batch entry exactly",
  search_intent: {
    primary: "reassert the primary_intent from the global intent plan",
    journey_stage: "reassert the journey_stage from the global intent plan",
  },
  targets: {
    primary_query: "reassert the primary_query from the global intent plan",
    entities: REQUIREMENT_PHRASE_HINT,
  },
  requirements: {
    requirement_id: "unique within this route",
    target_slots: "at least one content slot",
    required_entities: `phrases the copy must contain literally: ${REQUIREMENT_PHRASE_HINT}`,
    required_topics: `subjects the copy must cover; ${PROHIBITION_HINT}: ${REQUIREMENT_PHRASE_HINT}`,
    proof_needed: `only proof the verified business facts or honest methodology can support; never demand quantifiable achievements, third-party validation, client names, or credentials the facts cannot back; ${PROHIBITION_HINT}`,
  },
  internal_links: {
    target_route_id:
      "must be one of the all_route_index ids other than this route; other batches are valid targets",
  },
};

/**
 * First-party builds carry no market research, so `competitive_gaps` must be
 * empty. The hint renders the array as `[]` (renderer grammar: a string hint
 * on an array of objects) and moves this sentence into the rules, so the
 * shape the model copies matches the check in `reconcileBatch`.
 */
export const FIRST_PARTY_COMPETITIVE_GAPS_HINT =
  "must be exactly [] on this first-party build: market research was not requested, so never invent competitor gaps or donor domains";

/**
 * The rule a batch prompt states when the requester named the slots each route
 * can present (bot-interop `available_slots`). The path names the real schema
 * field, so it renames with it.
 */
export const AVAILABLE_SLOTS_RULE =
  "route_shape.requirements[].target_slots: for a route_id listed in available_slots_by_route, choose every slot from that route's list; a slot that route cannot present is rejected. A route_id not listed there is unconstrained";

export interface BatchOutputContractOptions {
  /** No competitive landscape: render `competitive_gaps` as the empty array. */
  firstParty?: boolean;
  /**
   * The requester's `available_slots`, keyed by route_id, for the batch routes
   * that carry it. Absent (or naming no route), the contract is exactly the
   * unconstrained one an older requester always received.
   */
  availableSlotsByRoute?: ReadonlyMap<string, readonly ContentSlot[]>;
}

export function batchOutputContract(options: BatchOutputContractOptions = {}): {
  container: unknown;
  route_shape: unknown;
  rules: string[];
  content_slots: readonly string[];
  available_slots_by_route?: Readonly<Record<string, readonly ContentSlot[]>>;
} {
  const { availableSlotsByRoute } = options;
  const constrained = availableSlotsByRoute !== undefined && availableSlotsByRoute.size > 0;
  const routeHints: OutputShapeHints = options.firstParty
    ? { ...BATCH_ROUTE_HINTS, competitive_gaps: FIRST_PARTY_COMPETITIVE_GAPS_HINT }
    : BATCH_ROUTE_HINTS;
  return {
    container: renderOutputShape(seoContentBlueprintRoutesSchema, BATCH_CONTAINER_HINTS),
    route_shape: renderOutputShape(seoContentBlueprintRouteSchema, routeHints),
    rules: [
      ...renderOutputRules(seoContentBlueprintRoutesSchema, BATCH_CONTAINER_HINTS),
      ...renderOutputRules(seoContentBlueprintRouteSchema, routeHints).map(
        (rule) => `route_shape.${rule}`,
      ),
      ...(constrained ? [AVAILABLE_SLOTS_RULE] : []),
    ],
    content_slots: SEO_BLUEPRINT_CONTENT_SLOTS,
    // Object.fromEntries defines own properties, so any route_id (even
    // "__proto__") survives into the serialized prompt.
    ...(constrained ? { available_slots_by_route: Object.fromEntries(availableSlotsByRoute) } : {}),
  };
}
