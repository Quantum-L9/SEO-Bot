/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * F-005 (campaign 10), provider side: getOrganicSerp keeps the buyer-question
 * and related-query evidence on the same SERP (people_also_ask element titles;
 * related_searches / people_also_search keywords) instead of dropping every
 * non-organic item. Organic ranking authority is unchanged. axios is replaced
 * by a recorded-shape response (DataForSEO v3 organic/live/advanced): no call.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("axios", () => ({
  default: {
    post,
    isAxiosError: (e: unknown) => typeof e === "object" && e !== null && "isAxiosError" in e,
  },
}));
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    DATAFORSEO_LOGIN: "login",
    DATAFORSEO_PASSWORD: "pass",
    DATAFORSEO_TIMEOUT_MS: 90_000,
  }),
}));

import { DataForSeoClient, extractSerpQuestions } from "../../src/services/dataforseo.js";

function response(items: unknown[]) {
  return {
    data: {
      status_code: 20000,
      tasks: [
        {
          status_code: 20000,
          time: "0.4 sec",
          result: [
            {
              datetime: "2026-12-04 10:00:00 +00:00",
              item_types: ["organic", "people_also_ask", "related_searches"],
              items,
            },
          ],
        },
      ],
    },
  };
}

const ORGANIC = [
  {
    type: "organic",
    rank_group: 1,
    rank_absolute: 1,
    url: "https://alpha-crm.example/",
    title: "A",
  },
  {
    type: "organic",
    rank_group: 2,
    rank_absolute: 3,
    url: "https://beta-revops.example/",
    title: "B",
  },
];
const PAA = {
  type: "people_also_ask",
  rank_group: 1,
  rank_absolute: 2,
  items: [
    { type: "people_also_ask_element", title: "What does a CRM transformation cost?" },
    { type: "people_also_ask_element", title: "  How long does a  CRM migration take? " },
    { type: "people_also_ask_element", title: "What does a CRM transformation cost?" },
    { type: "people_also_ask_element" },
  ],
};
const RELATED = {
  type: "related_searches",
  rank_group: 1,
  rank_absolute: 9,
  items: ["crm transformation roadmap", "revops consulting firms", 42],
};

beforeEach(() => post.mockReset());

describe("F-005 provider: SERP question evidence is kept, not dropped", () => {
  it("keeps PAA titles and related searches beside unchanged organic results", async () => {
    post.mockResolvedValueOnce(response([ORGANIC[0], PAA, ORGANIC[1], RELATED]));
    const result = await new DataForSeoClient().getOrganicSerp({ keyword: "crm transformation" });
    expect(result.items.map((i) => [i.rankGroup, i.domain])).toEqual([
      [1, "alpha-crm.example"],
      [2, "beta-revops.example"],
    ]);
    expect(result.observedAt).toBe("2026-12-04T10:00:00.000Z");
    expect(result.questions).toEqual([
      { kind: "people_also_ask", text: "What does a CRM transformation cost?" },
      { kind: "people_also_ask", text: "How long does a CRM migration take?" },
      { kind: "related_search", text: "crm transformation roadmap" },
      { kind: "related_search", text: "revops consulting firms" },
    ]);
  });

  it("reports an observed SERP without question items as an empty list, not as missing", async () => {
    post.mockResolvedValueOnce(response(ORGANIC));
    const result = await new DataForSeoClient().getOrganicSerp({ keyword: "crm transformation" });
    expect(result.questions).toEqual([]);
  });

  it("caps each kind and never invents text from malformed elements", () => {
    const many = {
      type: "people_also_ask",
      items: Array.from({ length: 30 }, (_, i) => ({ title: `Question ${i}?` })),
    };
    const out = extractSerpQuestions([many, { type: "people_also_ask", items: null }, null, "x"]);
    expect(out).toHaveLength(20);
    expect(out.every((q) => q.kind === "people_also_ask")).toBe(true);
  });
});
