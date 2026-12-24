import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeLinkGraph,
  anchorSpans,
  type ContextualLink,
  internalLinkFaults,
  isGenericAnchorText,
  type LinkGraphEdge,
  type LinkGraphNode,
  linkPlacementsErrors,
  type StructuredContentRoute,
} from "../src/index.js";

const SITE = new Map([
  ["home", "/"],
  ["crm", "/crm"],
  ["revops", "/revops"],
  ["contact", "/contact"],
]);

function route(over: Partial<StructuredContentRoute> = {}): StructuredContentRoute {
  return {
    route_id: "home",
    path: "/",
    metadata: { title: "Home", description: "Home page" },
    sections: [
      {
        section_id: "offer",
        blocks: [
          { kind: "paragraph", text: "We start with a CRM Transformation and then plan RevOps." },
          { kind: "bullets", items: ["Map the pipeline", "Plan RevOps before RevOps tooling"] },
          { kind: "quote", text: "CRM Transformation changed us", attribution: "A client" },
        ],
      },
      { section_id: "process", blocks: [{ kind: "paragraph", text: "We listen first." }] },
    ],
    faqs: [],
    internal_links: [{ target_route_id: "crm", anchor_text: "CRM Transformation" }],
    schema_content_inputs: {},
    ...over,
  };
}

const inCopy = (over: Partial<ContextualLink> = {}): ContextualLink => ({
  section_id: "offer",
  block_index: 0,
  target_route_id: "crm",
  anchor_text: "CRM Transformation",
  ...over,
});

const codes = (
  content: StructuredContentRoute,
  requirements: Parameters<typeof internalLinkFaults>[0]["requirements"],
) => internalLinkFaults({ route: content, requirements, site: SITE }).map((fault) => fault.code);

const CONTEXTUAL_CRM = [{ target_route_id: "crm", placement: "contextual" }] as const;

test("link_placements is optional and holds each placement once", () => {
  assert.deepEqual(linkPlacementsErrors(undefined), []);
  assert.deepEqual(linkPlacementsErrors(["contextual", "related"]), []);
  assert.equal(linkPlacementsErrors("related").length, 1);
  assert.deepEqual(linkPlacementsErrors(["footer"]), [
    "link_placements[0] is not a link placement: footer",
    "link_placements must include related",
  ]);
  assert.deepEqual(linkPlacementsErrors(["related", "related"]), [
    "link_placements[1] repeats related",
  ]);
  // A link that does not fit in the copy needs the page's list.
  for (const without of [[], ["contextual"]])
    assert.deepEqual(linkPlacementsErrors(without), ["link_placements must include related"]);
});

test("a generic or blank anchor is recognized whole, never inside a phrase", () => {
  for (const anchor of ["Learn more", "click here!", " ", "", "Here", "Read  more →"])
    assert.equal(isGenericAnchorText(anchor), true, anchor);
  for (const anchor of ["More about RevOps", "CRM services", "here in Charlotte"])
    assert.equal(isGenericAnchorText(anchor), false, anchor);
});

test("an anchor is found as whole words, exactly as written", () => {
  assert.deepEqual(anchorSpans("Plan RevOps now", "RevOps"), [{ start: 5, end: 11 }]);
  assert.deepEqual(anchorSpans("RevOpsify it", "RevOps"), []);
  assert.deepEqual(anchorSpans("plan revops", "RevOps"), []);
  assert.equal(anchorSpans("RevOps, then RevOps", "RevOps").length, 2);
  assert.deepEqual(anchorSpans("anything", " "), []);
  assert.deepEqual(anchorSpans("Café crème", "Café"), [{ start: 0, end: 4 }]);
  // An accent written as its own character, and a part of a hyphenated word.
  assert.deepEqual(anchorSpans("the cafe\u0301 opens", "cafe"), []);
  assert.deepEqual(anchorSpans("a non-CRM-based tool", "CRM"), []);
  assert.equal(anchorSpans("our CRM - and more", "CRM").length, 1);
});

test("a contextual requirement is met only by a link in the copy", () => {
  assert.deepEqual(codes(route({ contextual_links: [inCopy()] }), CONTEXTUAL_CRM), []);
  // Present in the page's list of links, absent from the copy.
  assert.deepEqual(codes(route(), CONTEXTUAL_CRM), ["MISSING_CONTEXTUAL_LINK"]);
});

test("a contextual link names one place that says its words once", () => {
  const faults = (link: ContextualLink) =>
    codes(route({ contextual_links: [link] }), [
      { target_route_id: link.target_route_id, placement: "contextual" },
    ]);
  const revops = { target_route_id: "revops", anchor_text: "RevOps" };
  assert.ok(
    faults(inCopy({ ...revops, block_index: 1, item_index: 1 })).includes("ANCHOR_AMBIGUOUS"),
  );
  for (const link of [
    inCopy({ section_id: "process" }),
    inCopy({ section_id: "gone" }),
    inCopy({ block_index: 9 }),
    inCopy({ block_index: 1 }),
    inCopy({ block_index: 0, item_index: 0 }),
    inCopy({ block_index: 2 }),
    inCopy({ anchor_text: "crm transformation" }),
  ])
    assert.ok(faults(link).includes("ANCHOR_NOT_IN_PLACE"), JSON.stringify(link));
});

test("self, unknown, duplicate, unrequested, generic and overlapping links are faults", () => {
  const requirements = [
    { target_route_id: "crm", placement: "contextual" },
    { target_route_id: "revops", placement: "contextual" },
  ] as const;
  const has = (content: StructuredContentRoute, code: string) =>
    assert.ok(codes(content, requirements).includes(code as never), code);
  has(route({ contextual_links: [inCopy({ target_route_id: "home" })] }), "SELF_LINK");
  has(route({ contextual_links: [inCopy({ target_route_id: "nowhere" })] }), "UNKNOWN_TARGET");
  has(route({ contextual_links: [inCopy(), inCopy()] }), "DUPLICATE_LINK");
  has(route({ contextual_links: [inCopy({ target_route_id: "contact" })] }), "UNREQUESTED_LINK");
  has(
    route({
      contextual_links: [
        inCopy(),
        inCopy({ target_route_id: "revops", anchor_text: "Transformation" }),
      ],
    }),
    "ANCHOR_OVERLAP",
  );
  has(
    route({ internal_links: [{ target_route_id: "crm", anchor_text: "Learn more" }] }),
    "GENERIC_ANCHOR",
  );
  has(
    route({ contextual_links: [inCopy({ anchor_text: "We start with a CRM Transformation" })] }),
    "ANCHOR_TOO_LONG",
  );
});

test("a contract without placements is judged by its required targets only", () => {
  assert.deepEqual(codes(route(), [{ target_route_id: "crm" }]), []);
  assert.deepEqual(codes(route(), []), []);
  assert.deepEqual(codes(route({ internal_links: [] }), [{ target_route_id: "crm" }]), [
    "MISSING_REQUIRED_LINK",
  ]);
  // Anchors that passed before 1.12.0 still pass.
  const generic = route({
    internal_links: [{ target_route_id: "crm", anchor_text: "Learn more" }],
  });
  assert.deepEqual(codes(generic, [{ target_route_id: "crm" }]), []);
});

test("a page's own name is never a generic anchor for it", () => {
  const judge = (anchor_text: string, path: string) =>
    internalLinkFaults({
      route: route({ internal_links: [{ target_route_id: "s", anchor_text }] }),
      requirements: [{ target_route_id: "s", placement: "related" }],
      site: new Map([
        ["home", "/"],
        ["s", path],
      ]),
    }).map((fault) => fault.code);
  assert.deepEqual(judge("Our services", "/services/"), []);
  assert.deepEqual(judge("Our services", "/pricing"), ["GENERIC_ANCHOR"]);
  assert.deepEqual(judge("", "/services"), ["GENERIC_ANCHOR"]);
});

const NODES: LinkGraphNode[] = [
  { route_id: "home", path: "/" },
  { route_id: "crm", path: "/crm" },
  { route_id: "revops", path: "/revops" },
  { route_id: "contact", path: "/contact" },
  { route_id: "privacy", path: "/privacy", indexable: false },
];

test("navigation links never hide an orphan", () => {
  const edges: LinkGraphEdge[] = [
    ...NODES.flatMap((from) =>
      NODES.map(
        (to): LinkGraphEdge => ({
          from: from.route_id,
          to: to.route_id,
          region: "navigation",
        }),
      ),
    ),
    { from: "home", to: "crm", region: "contextual" },
    { from: "home", to: "crm", region: "related" },
    { from: "crm", to: "revops", region: "related" },
    { from: "crm", to: "crm", region: "contextual" },
    { from: "revops", to: "gone", region: "related" },
  ];
  const report = analyzeLinkGraph(NODES, edges);
  assert.deepEqual(report.orphans, ["contact"]);
  assert.deepEqual(report.unreachable, ["contact"]);
  assert.deepEqual(report.self_links, [{ route_id: "crm", region: "contextual" }]);
  assert.deepEqual(report.duplicate_links, [{ from: "home", to: "crm", count: 2 }]);
  assert.deepEqual(report.unknown_targets, [{ from: "revops", to: "gone", region: "related" }]);
  assert.deepEqual(
    report.pages.map((page) => page.content_depth),
    [0, 1, 2, null, null],
  );
  assert.deepEqual(report.pages[1]?.inbound, { navigation: 4, related: 1, contextual: 1 });
});
