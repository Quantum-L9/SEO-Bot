/* L9_META
 * layer: test
 * role: internal_link_plan_tests
 * status: active
 */

import {
  analyzeLinkGraph,
  type SEOContentBlueprintRequestRoute,
  type SEOContentBlueprintRoute,
} from "@quantum-l9/bot-interop";
import { describe, expect, it } from "vitest";
import {
  clickLimit,
  MAX_CONTENT_DEPTH,
  MAX_CONTEXTUAL_LINKS_PER_PAGE,
  MAX_LINKS_PER_PAGE,
  planInternalLinks,
} from "../../src/build-intelligence/internal-link-plan.js";

type Stage = SEOContentBlueprintRoute["search_intent"]["journey_stage"];

function page(
  path: string,
  query: string,
  links: string[] = [],
  over: { stage?: Stage; topics?: string[] } = {},
): SEOContentBlueprintRoute {
  return {
    route_id: path,
    path,
    search_intent: {
      primary: `Reader wants ${query}`,
      secondary: [],
      journey_stage: over.stage ?? "informational",
    },
    targets: {
      primary_query: query,
      supporting_queries: [],
      topics: over.topics ?? [],
      entities: [],
    },
    requirements: [],
    competitive_gaps: [],
    internal_links: links.map((target) => ({
      target_route_id: target,
      purpose: `Send readers to ${target}`,
    })),
    aeo_geo: { answer_targets: [], schema_requirements: [] },
    metadata: { title_requirements: [], description_requirements: [] },
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

const requested = (
  routes: SEOContentBlueprintRoute[],
  over: Partial<SEOContentBlueprintRequestRoute> = {},
): SEOContentBlueprintRequestRoute[] =>
  routes.map((route) => ({ route_id: route.route_id, path: route.path, purpose: "p", ...over }));

/** The links the recorded QAP build carried: nothing linked to /contact. */
const recordedSite = () => [
  page("/", "ai growth infrastructure", ["/crm-transformation", "/revops", "/how-it-works"], {
    stage: "commercial",
  }),
  page("/crm-transformation", "crm transformation", ["/revops", "/how-it-works"], {
    stage: "commercial",
    topics: ["pipeline", "crm consultation"],
  }),
  page("/revops", "ai revops consulting", ["/crm-transformation", "/how-it-works"], {
    stage: "commercial",
    topics: ["pipeline", "consultation"],
  }),
  page("/how-it-works", "how ai implementation works", ["/", "/crm-transformation", "/revops"]),
  page("/contact", "book ai consultation", ["/how-it-works"], { stage: "transactional" }),
];

describe("planInternalLinks", () => {
  it("gives the page nobody linked to the links it wants, from the closest pages", () => {
    const site = recordedSite();
    const { routes, evidence } = planInternalLinks(site, requested(site));
    expect(evidence.before.orphans).toEqual(["/contact"]);
    expect(evidence.after.orphans).toEqual([]);
    expect(evidence.after.unreachable).toEqual([]);
    expect(evidence.gaps).toEqual([]);
    const linking = routes
      .filter((route) => route.internal_links.some((link) => link.target_route_id === "/contact"))
      .map((route) => route.route_id);
    expect(linking).toHaveLength(2);
    expect(linking).toContain("/revops");
    // Everything the model proposed is still there.
    for (const [index, route] of site.entries())
      expect(routes[index]?.internal_links).toEqual(expect.arrayContaining(route.internal_links));
  });

  it("is deterministic and leaves its input alone", () => {
    const site = recordedSite();
    const copy = structuredClone(site);
    expect(planInternalLinks(site, requested(site))).toEqual(
      planInternalLinks(site, requested(site)),
    );
    expect(site).toEqual(copy);
  });

  it("removes self links, repeats, pages kept out of search and proposals over the limit", () => {
    const site = [
      page("/", "home", ["/", "/a", "/a", "/thanks", "/b", "/c", "/d", "/e"]),
      ...["/a", "/b", "/c", "/d", "/e"].map((path) => page(path, `subject ${path.slice(1)}`)),
      page("/thanks", "thanks"),
    ];
    const request = requested(site).map((route) =>
      route.route_id === "/thanks" ? { ...route, indexable: false } : route,
    );
    const { routes, evidence } = planInternalLinks(site, request);
    expect(evidence.removed.map((change) => [change.to, change.reason])).toEqual(
      expect.arrayContaining([
        ["/", "a page does not link to itself"],
        ["/thanks", "the target is kept out of search"],
        ["/e", `more than ${MAX_LINKS_PER_PAGE} links on one page`],
      ]),
    );
    for (const route of routes)
      expect(route.internal_links.length).toBeLessThanOrEqual(MAX_LINKS_PER_PAGE);
    // A page kept out of search is neither linked for nor reported as an orphan.
    expect(evidence.after.orphans).toEqual([]);
    expect(
      routes.flatMap((route) => route.internal_links).map((link) => link.target_route_id),
    ).not.toContain("/thanks");
  });

  it("makes every page of a larger site reachable from home within the click limit", () => {
    const names = Array.from({ length: 40 }, (_, index) => `/page-${index}`);
    // A chain: each page links only to the next one, so depth would be 40.
    const site = [
      page("/", "home", [names[0] ?? ""]),
      ...names.map((path, index) =>
        page(path, `subject ${index}`, names[index + 1] ? [names[index + 1] ?? ""] : [], {
          stage: index % 3 === 0 ? "commercial" : "informational",
        }),
      ),
    ];
    const { evidence } = planInternalLinks(site, requested(site));
    expect(evidence.gaps).toEqual([]);
    expect(evidence.after.orphans).toEqual([]);
    expect(clickLimit(site.length)).toBe(MAX_CONTENT_DEPTH);
    for (const entry of evidence.after.pages) {
      expect(entry.content_depth).not.toBeNull();
      expect(entry.content_depth ?? 99).toBeLessThanOrEqual(MAX_CONTENT_DEPTH);
      expect(entry.outbound_content).toBeLessThanOrEqual(MAX_LINKS_PER_PAGE);
    }
  });

  it("makes room on a full site without orphaning the page it stops linking to", () => {
    const paths = ["/", "/a", "/b", "/c", "/d", "/e"];
    const site = paths.map((path) =>
      page(
        path,
        `subject ${path}`,
        paths.filter((other) => other !== path && other !== "/e").slice(0, MAX_LINKS_PER_PAGE),
        { stage: path === "/e" ? "transactional" : "informational" },
      ),
    );
    const { evidence } = planInternalLinks(site, requested(site));
    expect(evidence.before.orphans).toEqual(["/e"]);
    expect(evidence.after.orphans).toEqual([]);
    expect(evidence.after.unreachable).toEqual([]);
    expect(evidence.gaps).toEqual([]);
  });

  it("states a placement only where the requester says the page can present one", () => {
    const site = recordedSite();
    const silent = planInternalLinks(site, requested(site));
    expect(
      silent.routes.flatMap((route) => route.internal_links).some((link) => "placement" in link),
    ).toBe(false);

    const both = planInternalLinks(
      site,
      requested(site, { link_placements: ["contextual", "related"] }),
    );
    for (const route of both.routes) {
      const inCopy = route.internal_links.filter((link) => link.placement === "contextual");
      expect(inCopy).toHaveLength(
        Math.min(
          MAX_CONTEXTUAL_LINKS_PER_PAGE,
          route.internal_links.filter((link) => link.target_route_id !== "/").length,
        ),
      );
      // Home has no subject a sentence could name, so it is only ever listed.
      expect(inCopy.some((link) => link.target_route_id === "/")).toBe(false);
      expect(route.internal_links.every((link) => link.placement !== undefined)).toBe(true);
    }

    const listOnly = planInternalLinks(site, requested(site, { link_placements: ["related"] }));
    expect(
      listOnly.routes
        .flatMap((route) => route.internal_links)
        .every((link) => link.placement === "related"),
    ).toBe(true);
  });

  it("holds its guarantees on sites of every size and shape", () => {
    // A small linear congruential generator: the sites vary, the test does not.
    let seed = 20261224;
    const random = (limit: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % limit;
    };
    const stages: Stage[] = ["informational", "commercial", "transactional"];
    for (let run = 0; run < 120; run += 1) {
      const paths = ["/", ...Array.from({ length: 1 + random(30) }, (_, index) => `/p${index}`)];
      const site = paths.map((path) =>
        page(
          path,
          `topic ${random(8)} need ${random(8)}`,
          Array.from({ length: random(7) }, () => paths[random(paths.length)] ?? "/"),
          { stage: stages[random(3)] ?? "informational" },
        ),
      );
      const request = requested(site, { link_placements: ["contextual", "related"] }).map(
        (route) => (route.path !== "/" && random(8) === 0 ? { ...route, indexable: false } : route),
      );
      const hidden = new Set(request.filter((r) => r.indexable === false).map((r) => r.route_id));
      const { routes, evidence } = planInternalLinks(site, request);
      const label = `run ${run}: ${paths.length} pages`;
      expect(evidence.gaps, label).toEqual([]);
      expect(evidence.after.orphans, label).toEqual([]);
      expect(evidence.after.unreachable, label).toEqual([]);
      expect(evidence.after.self_links, label).toEqual([]);
      expect(evidence.after.duplicate_links, label).toEqual([]);
      for (const route of routes) {
        expect(route.internal_links.length, label).toBeLessThanOrEqual(MAX_LINKS_PER_PAGE);
        expect(
          route.internal_links.some((link) => hidden.has(link.target_route_id)),
          label,
        ).toBe(false);
      }
      for (const entry of evidence.after.pages.filter((candidate) => candidate.indexable))
        expect(entry.content_depth ?? 99, label).toBeLessThanOrEqual(MAX_CONTENT_DEPTH);
    }
  });

  it("keeps the click limit on full sites, where one repair must not undo another", () => {
    // Low bits of this generator repeat quickly, so only the high ones are used.
    let seed = 0;
    const random = (limit: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor(seed / 65536) % limit;
    };
    const stages: Stage[] = ["informational", "commercial", "transactional"];
    for (const [size, runs] of [
      [14, 80],
      [40, 30],
      [90, 4],
    ] as const) {
      const limit = clickLimit(size);
      for (let run = 0; run < runs; run += 1) {
        // Run 3010 of 14 pages is the smallest site on which a repair once undid another.
        seed = (3010 + run) * 7919 + size;
        const paths = ["/", ...Array.from({ length: size - 1 }, (_, index) => `/p${index}`)];
        const site = paths.map((path, index) =>
          page(
            path,
            `topic${random(5)} w${index}`,
            Array.from({ length: 6 }, () => paths[random(size)] ?? "/"),
            { stage: stages[random(3)] ?? "informational" },
          ),
        );
        const { routes, evidence } = planInternalLinks(site, requested(site));
        const label = `${size} pages, run ${run}`;
        expect(evidence.gaps, label).toEqual([]);
        for (const entry of evidence.after.pages)
          expect(entry.content_depth ?? 99, label).toBeLessThanOrEqual(limit);
        // The record of changes is the difference between the proposals and the plan.
        const planned = new Set(
          routes.flatMap((route) =>
            route.internal_links.map((link) => `${route.route_id} ${link.target_route_id}`),
          ),
        );
        for (const change of evidence.added)
          expect(planned.has(`${change.from} ${change.to}`), label).toBe(true);
        for (const change of evidence.removed)
          expect(planned.has(`${change.from} ${change.to}`), label).toBe(false);
        for (const change of [...evidence.added, ...evidence.removed])
          expect(change.reason, label).not.toBe("not recorded");
      }
    }
  });

  it("gives a proposal it dropped and took back its own words, and records neither", () => {
    const paths = ["/", "/b", "/c", "/d", "/e", "/f"];
    const site = paths.map((path) =>
      page(path, `subject ${path.slice(1)}`, paths, { stage: "transactional" }),
    );
    const { routes, evidence } = planInternalLinks(site, requested(site));
    const proposed = new Map(
      site.flatMap((route) =>
        route.internal_links.map((link) => [
          `${route.route_id} ${link.target_route_id}`,
          link.purpose,
        ]),
      ),
    );
    // Every page was proposed from every page, so the plan adds nothing of its own.
    expect(evidence.added).toEqual([]);
    for (const route of routes)
      for (const link of route.internal_links) {
        const key = `${route.route_id} ${link.target_route_id}`;
        expect(link.purpose, key).toBe(proposed.get(key));
        expect(evidence.removed.map((change) => `${change.from} ${change.to}`)).not.toContain(key);
      }
  });

  it("allows more clicks only where four links a page leave too little room in three", () => {
    expect([1, 42, 43, 170, 171].map(clickLimit)).toEqual([3, 3, 4, 4, 5]);
  });

  it("never takes away a page's only link, or its only path from home", () => {
    // Every page is full. /only is linked from /a alone, and /a is the one page close to /new.
    const site = [
      page("/", "start here", ["/a", "/b", "/c", "/d"]),
      page("/a", "garden pond care", ["/only", "/b", "/c", "/d"]),
      page("/b", "roof tiles", ["/a", "/c", "/d", "/"]),
      page("/c", "window glass", ["/a", "/b", "/d", "/"]),
      page("/d", "door frames", ["/a", "/b", "/c", "/"]),
      page("/only", "fish food", ["/a", "/b", "/c", "/d"]),
      page("/new", "garden pond care winter", ["/a", "/b", "/c", "/d"]),
    ];
    const { routes, evidence } = planInternalLinks(site, requested(site));
    const linking = (target: string) =>
      routes
        .filter((route) => route.internal_links.some((link) => link.target_route_id === target))
        .map((route) => route.route_id);
    // The closest page gives up a link another page also carries.
    expect(linking("/new")).toEqual(["/a"]);
    expect(linking("/only")).toEqual(["/a"]);
    expect(evidence.gaps).toEqual([]);
  });

  it("starts from a home page that is kept out of search", () => {
    const site = [page("/", "home"), page("/a", "one"), page("/b", "two"), page("/c", "three")];
    const request = requested(site).map((route) =>
      route.path === "/" ? { ...route, indexable: false } : route,
    );
    const { routes, evidence } = planInternalLinks(site, request);
    expect(evidence.gaps).toEqual([]);
    expect(evidence.after.unreachable).toEqual([]);
    expect(routes[0]?.internal_links.length).toBeGreaterThan(0);
  });

  it("neither counts nor uses a page kept out of search as a linking page", () => {
    // /hidden has the closest subject to both: it could link to /b, and is all that links to /c.
    const site = [
      page("/", "home", ["/a"]),
      page("/a", "roof tiles"),
      page("/hidden", "garden pond", ["/c"]),
      page("/b", "garden pond"),
      page("/c", "garden pond fish"),
    ];
    const request = requested(site).map((route) =>
      route.path === "/hidden" ? { ...route, indexable: false } : route,
    );
    const { evidence } = planInternalLinks(site, request);
    expect(new Set(evidence.added.map((change) => change.to))).toEqual(new Set(["/b", "/c"]));
    expect(evidence.added.map((change) => change.from)).not.toContain("/hidden");
  });

  it("links from the page whose subject is closest", () => {
    const site = [
      page("/", "home", ["/tiles", "/pond"]),
      page("/tiles", "roof tile repair"),
      page("/pond", "garden pond care"),
      page("/fish", "garden pond fish care"),
    ];
    const { evidence } = planInternalLinks(site, requested(site));
    expect(evidence.added.find((change) => change.to === "/fish")?.from).toBe("/pond");
  });

  it("handles a one-page site and a two-page site", () => {
    const one = [page("/", "home")];
    expect(planInternalLinks(one, requested(one)).evidence.gaps).toEqual([]);
    const two = [page("/", "home"), page("/contact", "contact us", [], { stage: "transactional" })];
    const plan = planInternalLinks(two, requested(two));
    expect(plan.evidence.after.orphans).toEqual([]);
    expect(plan.evidence.gaps).toEqual([]);
  });

  it("reports what it cannot do on a site without a home page", () => {
    const site = [page("/a", "one"), page("/b", "two")];
    const { evidence } = planInternalLinks(site, requested(site));
    expect(evidence.gaps.map((gap) => gap.route_id)).toEqual(["/"]);
    expect(evidence.after.orphans).toEqual([]);
    expect(analyzeLinkGraph([], []).orphans).toEqual([]);
  });
});
