/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/** The questions a citation check asks: read from an authority, stable between runs. */

import type { PageContentContractV1 } from "@quantum-l9/bot-interop";
import { describe, expect, it } from "vitest";
import {
  CITATION_QUERY_LIMIT,
  citationQuerySet,
} from "../../../src/modules/aeo-geo/citation-queries.js";

const route = (routeId: string, primary: string, ...questions: string[]) => ({
  route_id: routeId,
  search_context: { primary_query: primary },
  sections: [{ content_requirements: { questions } }],
});
const plan = (...routes: unknown[]) => ({ routes }) as unknown as PageContentContractV1;
const asked = (config: unknown, contract?: PageContentContractV1) =>
  citationQuerySet(config, contract)?.queries.map(({ query }) => query);

const PLAN = plan(
  route("home", "payroll services", "Who runs payroll for us?", "What does it cost?"),
  route("tax", "payroll tax filing", "Who files our payroll taxes?"),
);
const KEYWORDS = { targetKeywords: [{ keyword: "payroll advisor" }, { keyword: 7 }, null] };

describe("citationQuerySet", () => {
  it("asks the operator's declared queries before anything inferred", () => {
    const set = citationQuerySet(
      { ...KEYWORDS, aeoQueries: [" Best payroll firm? ", 3, ""] },
      PLAN,
    );
    expect(set).toMatchObject({ basis: "declared", provenance: "declared" });
    expect(set?.queries).toEqual([{ query: "Best payroll firm?", routeId: null }]);
  });

  it("asks each route's question before a second from any, and names the route", () => {
    const set = citationQuerySet(KEYWORDS, PLAN);
    expect(set).toMatchObject({ basis: "content_plan", provenance: "inferred" });
    expect(set?.queries).toEqual([
      { query: "Who runs payroll for us?", routeId: "home" },
      { query: "Who files our payroll taxes?", routeId: "tax" },
      { query: "What does it cost?", routeId: "home" },
      { query: "payroll tax filing", routeId: "tax" },
      { query: "payroll services", routeId: "home" },
    ]);
  });

  it("falls back to the target keywords as they stand", () => {
    expect(citationQuerySet(KEYWORDS, undefined)).toMatchObject({
      basis: "target_keywords",
      provenance: "inferred",
      queries: [{ query: "payroll advisor", routeId: null }],
    });
  });

  it("has nothing to ask when no authority names a query", () => {
    expect(citationQuerySet({}, undefined)).toBeNull();
    expect(citationQuerySet(null, plan())).toBeNull();
    expect(
      citationQuerySet({ aeoQueries: "not a list", targetKeywords: {} }, undefined),
    ).toBeNull();
  });

  it("never asks more than its limit, nor the same question twice", () => {
    const many = Array.from({ length: 30 }, (_, at) => `question ${at}?`);
    expect(asked({ aeoQueries: many })).toHaveLength(CITATION_QUERY_LIMIT);
    expect(asked({ aeoQueries: ["A  b?", "a b?", " A B? "] })).toEqual(["A  b?"]);
  });

  it("identifies the questions, not their order or spacing", () => {
    const digest = (...aeoQueries: string[]) => citationQuerySet({ aeoQueries }, undefined)?.digest;
    expect(digest("a?", "b?")).toBe(digest(" B? ", "A?"));
    expect(digest("a?", "b?")).not.toBe(digest("a?", "c?"));
  });
});
