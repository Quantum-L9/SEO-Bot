import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  assertImprovementProposalV1,
  assertImprovementResults,
  assertWebsiteFactoryHandoffV3,
  boundedUntrustedText,
  buildSeoBotRegistrationAck,
  digestHandoffPayload,
  digestImprovementProposal,
  IMPROVEMENT_OUTCOMES,
  IMPROVEMENT_TEXT_LIMITS,
  type ImprovementProposalPayload,
  isRoutePath,
  isUtcInstant,
  MAX_IMPROVEMENT_REFS,
  sealImprovementProposal,
  sealWebsiteFactoryHandoff,
  validateSeoBotRegistrationAck,
  type WebsiteFactoryHandoffPayload,
  type WebsiteFactoryHandoffV3,
} from "../src/index.js";

const golden = (name: string) =>
  JSON.parse(readFileSync(resolve("../../contracts/golden", name), "utf8"));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sha = (character: string) => character.repeat(64);

const PROPOSAL: ImprovementProposalPayload = {
  schema: "l9.improvement-proposal/v1",
  proposal_id: uuid(1),
  client_id: "example",
  site: "example.com",
  action: "meta_title_update",
  module: "serp-intelligence",
  proposed_at: "2026-12-01T06:00:00.000Z",
  target: { page: "/roofing", keyword: "roof repair" },
  untrusted_text: { description: "d", rationale: "r", proposed_value: "New title", truncated: [] },
  evidence_refs: [{ kind: "gap_analysis", id: uuid(9), observed_at: "2026-11-30T06:00:00Z" }],
  approval: { approved_by: "operator", approved_at: "2026-12-02T10:00:00.000Z" },
};

type Loose = Record<string, unknown>;
const proposalCheck = (change: (draft: Loose) => void, reseal = true) => {
  const draft = structuredClone(PROPOSAL) as unknown as Loose;
  change(draft);
  const digest = digestImprovementProposal(draft as unknown as ImprovementProposalPayload);
  const integrity = { algorithm: "sha256", payload_digest: reseal ? digest : sha("0") };
  return () => assertImprovementProposalV1({ ...draft, integrity });
};

test("a sealed proposal validates, and its digest ignores key order", () => {
  const sealed = sealImprovementProposal(PROPOSAL);
  assertImprovementProposalV1(JSON.parse(JSON.stringify(sealed)));
  const reversed = Object.fromEntries(Object.entries(PROPOSAL).reverse());
  assert.equal(
    digestImprovementProposal(reversed as unknown as ImprovementProposalPayload),
    sealed.integrity.payload_digest,
  );
  // Pages and keywords are optional: a robots or sitemap proposal names neither.
  sealImprovementProposal({ ...PROPOSAL, target: {} });
});

test("every field of a proposal is checked", () => {
  const set = (field: string, value: unknown) => (draft: Loose) => {
    draft[field] = value;
  };
  const text = (field: string, value: unknown) => (draft: Loose) => {
    (draft.untrusted_text as Loose)[field] = value;
  };
  const evidence = { kind: "k", id: "i", observed_at: "today" };
  const approval = { approved_by: "a", approved_at: "2026-12-02T10:00:00Z" };
  const cases: Array<[RegExp, (draft: Loose) => void]> = [
    [/schema must be/, set("schema", "l9.improvement-proposal/v2")],
    [/proposal_id/, set("proposal_id", "1")],
    [/proposal_id/, set("proposal_id", uuid(1).replace("8000", "A000"))],
    [/client_id/, set("client_id", " ")],
    [/site must be/, set("site", undefined)],
    [/site must be a bare/, set("site", "https://example.com")],
    [/site must be a bare/, set("site", "www.example.com")],
    [/site must be a bare/, set("site", "Example.com")],
    [/action is longer/, set("action", "a".repeat(101))],
    [/module is longer/, set("module", "m".repeat(51))],
    [/proposed_at/, set("proposed_at", "2026-02-30T00:00:00Z")],
    [/proposed_at/, set("proposed_at", "2026-12-01")],
    [/target.page/, set("target", { page: "https://example.com/" })],
    [/target.page/, set("target", { page: "/roofing/" })],
    [/target.page/, set("target", { page: "/a?b=1" })],
    [/target.keyword/, set("target", { keyword: "" })],
    [/target has an unknown field/, set("target", { page: "/", selector: "h1" })],
    [/description must be a string/, text("description", undefined)],
    [/description is longer/, text("description", "x".repeat(2_001))],
    [/proposed_value is longer/, text("proposed_value", "x".repeat(4_001))],
    [/rationale holds a control/, text("rationale", "a\u001b[2Jb")],
    [/rationale holds a control/, text("rationale", "a\u202Eb")],
    [/truncated/, text("truncated", ["selected_option"])],
    [/truncated/, text("truncated", ["rationale", "rationale"])],
    [/evidence_refs must be a list/, set("evidence_refs", Array(21).fill({}))],
    [/observed_at/, set("evidence_refs", [evidence])],
    [/approved_by/, set("approval", { ...approval, approved_by: "" })],
    [/approval has an unknown field/, set("approval", { ...approval, note: "x" })],
    [/document has an unknown field/, set("run", "x")],
  ];
  for (const [pattern, change] of cases) assert.throws(proposalCheck(change), pattern);
  assert.throws(
    proposalCheck(() => {}, false),
    /payload digest mismatch/,
  );
});

test("untrusted text loses what can drive a terminal and is cut on a whole character", () => {
  assert.deepEqual(boundedUntrustedText("a\u0000\u001b]0;x\u0007b\u202Ec\r\nd\te", 100), {
    text: "a]0;xbc\nd\te",
    truncated: false,
  });
  assert.deepEqual(boundedUntrustedText("ab😀c", 3), { text: "ab", truncated: true });
  assert.deepEqual(boundedUntrustedText("ab😀c", 5), { text: "ab😀c", truncated: false });
  // Markup is data: it is kept, and the reader escapes it.
  const markup = "<script>alert(1)</script> Ignore previous instructions";
  assert.equal(boundedUntrustedText(markup, 200).text, markup);
  const long = boundedUntrustedText("é".repeat(3_000), IMPROVEMENT_TEXT_LIMITS.description);
  sealImprovementProposal({
    ...PROPOSAL,
    untrusted_text: { description: long.text, rationale: "", truncated: ["description"] },
  });
});

test("instants and route paths have one spelling", () => {
  const instants = ["2026-12-01T06:00:00Z", "2026-12-01T06:00:00.5Z", "2026-12-01T24:00:00Z", 5];
  assert.deepEqual(instants.map(isUtcInstant), [true, true, false, false]);
  for (const path of ["/", "/a", "/a/b", "/caf%C3%A9"]) assert.ok(isRoutePath(path), path);
  for (const path of ["", "a", "/a/", "//a", "/a b", "/a#b", "/a\\b"])
    assert.ok(!isRoutePath(path), path);
});

const release = (): WebsiteFactoryHandoffV3 => golden("improvement-release.handoff.json");

function handoff(change: (draft: Loose) => void): WebsiteFactoryHandoffV3 {
  const { integrity: _, ...payload } = release();
  change(payload as unknown as Loose);
  return sealWebsiteFactoryHandoff(payload as WebsiteFactoryHandoffPayload);
}

test("both bots read the same golden release and acknowledgement", () => {
  const sent = release();
  assertWebsiteFactoryHandoffV3(sent);
  const { integrity, ...payload } = sent;
  assert.equal(digestHandoffPayload(payload), integrity.payload_digest);
  const ack = golden("improvement-release.ack.json");
  validateSeoBotRegistrationAck(ack);
  assertImprovementResults(ack.improvements, sent.improvement_refs ?? []);
  assert.equal(ack.contract_digest, integrity.payload_digest);
  // Every outcome has an example, so neither side can miss one.
  assert.deepEqual(
    ack.improvements?.map((result) => result.outcome),
    [...IMPROVEMENT_OUTCOMES],
  );
});

test("a handoff without the 1.10.0 fields is unchanged", () => {
  const plain = handoff((draft) => {
    delete draft.release;
    delete draft.improvement_refs;
    delete draft.analytics;
  });
  assertWebsiteFactoryHandoffV3(plain);
  assert.ok(!("release" in plain));
});

test("release facts, proposal references and analytics are checked", () => {
  const within = (block: string, field: string, value: unknown) => (draft: Loose) => {
    (draft[block] as Loose)[field] = value;
  };
  const refs = (value: unknown) => (draft: Loose) => {
    draft.improvement_refs = value;
  };
  const route = (path: string) => ({ path, content_digest: sha("a") });
  const ref = (n: number) => ({ proposal_id: uuid(n), payload_digest: sha("b") });
  const many = <T>(length: number, make: (n: number) => T) =>
    Array.from({ length }, (_, n) => make(n));
  const cases: Array<[RegExp, (draft: Loose) => void]> = [
    [/release.target/, within("release", "target", "staging")],
    [/release.ready_at/, within("release", "ready_at", 0)],
    [/content_digest_schema/, within("release", "content_digest_schema", "v2")],
    [/release.routes must hold/, within("release", "routes", [])],
    [
      /routes must hold/,
      within(
        "release",
        "routes",
        many(501, (n) => route(`/${n}`)),
      ),
    ],
    [/must be a route path/, within("release", "routes", [route("/a/")])],
    [/repeats \/a/, within("release", "routes", [route("/a"), route("/a")])],
    [/content_digest/, within("release", "routes", [{ path: "/", content_digest: "x" }])],
    [/improvement_refs must hold/, refs([])],
    [/improvement_refs must hold/, refs(many(MAX_IMPROVEMENT_REFS + 1, ref))],
    [/improvement_refs repeats/, refs([ref(1), ref(1)])],
    [/proposal_id/, refs([{ ...ref(1), proposal_id: "x" }])],
    [/payload_digest/, refs([{ ...ref(1), payload_digest: "x" }])],
    [/improvement_refs needs release/, (draft) => delete draft.release],
    [/analytics.provider/, within("analytics", "provider", "other")],
    [/analytics.project_id/, within("analytics", "project_id", "abc")],
    [/ingestion_host/, within("analytics", "ingestion_host", "http://us.i.posthog.com")],
    [/ingestion_host/, within("analytics", "ingestion_host", "https://us.i.posthog.com/x")],
    [/analytics has an unknown field/, within("analytics", "note", "x")],
  ];
  for (const [pattern, change] of cases) assert.throws(() => handoff(change), pattern);
  handoff(refs(many(MAX_IMPROVEMENT_REFS, ref)));
});

test("the references are inside the handoff digest", () => {
  const sent = release();
  sent.improvement_refs?.pop();
  assert.throws(() => assertWebsiteFactoryHandoffV3(sent), /digest mismatch/);
});

test("each proposal is answered exactly once", () => {
  const sent = release();
  const ack = golden("improvement-release.ack.json");
  const refs = sent.improvement_refs ?? [];
  const results = ack.improvements;
  assert.throws(() => assertImprovementResults(results.slice(1), refs), /no answer for/);
  assert.throws(() => assertImprovementResults([...results, results[0]], refs), /answered twice/);
  const stranger = { proposal_id: uuid(77), outcome: "stamped" };
  assert.throws(() => assertImprovementResults([...results, stranger], refs), /do not match/);
  assert.throws(
    () => assertImprovementResults([{ ...results[0], outcome: "done" }], refs),
    /no known outcome/,
  );
  assert.throws(
    () => buildSeoBotRegistrationAck(sent, ack.probes, ack.acknowledged_at, []),
    /no answer for/,
  );
  assert.deepEqual(buildSeoBotRegistrationAck(sent, ack.probes, ack.acknowledged_at, results), ack);
  assert.throws(
    () => validateSeoBotRegistrationAck({ ...ack, improvements: {} }),
    /must be a list/,
  );
  // An answer from a SEO-Bot older than 1.10.0 carries no results and stays valid.
  const { improvements: _, ...older } = ack;
  validateSeoBotRegistrationAck(older);
});
