import assert from "node:assert/strict";
import test from "node:test";
import {
  assertWebsiteFactoryHandoffV3,
  buildSeoBotRegistrationAck,
  DISCOVERABILITY_SITE_SPEC_SCHEMA,
  sealWebsiteFactoryHandoff,
  validateSeoBotRegistrationAck,
} from "../src/index.js";

const sha1 = "a".repeat(40);
const sha256 = "b".repeat(64);

function contract() {
  return sealWebsiteFactoryHandoff({
    protocol: "l9.website-factory.handoff",
    schema_version: "3.0",
    contract_id: "client:build:commit",
    emitted_at: new Date().toISOString(),
    client: { id: "client", domain: "example.com", name: "Example", industry: "services" },
    seo: { target_keywords: [{ keyword: "example", priority: "high" }], competitor_urls: [] },
    site: {
      repository: {
        provider: "github",
        full_name: "Quantum-L9/example",
        branch: "main",
        commit_sha: sha1,
        source_digest: sha256,
        managed_manifest_path: ".l9/generated-manifest.json",
        editable_root: "src/pages",
        page_path_strategy: "directory-index-astro",
      },
      deployment: {
        provider: "vercel",
        project_id: "p",
        deployment_id: "d",
        deployment_url: "https://example.com",
        state: "READY",
        requested_commit_sha: sha1,
        observed_commit_sha: sha1,
      },
      maintenance: {
        enabled: true,
        transport: "github-contents-api",
        github_credential_ref: "env://TOKEN",
        required_paths: [".l9/generated-manifest.json", "src/pages/index.astro"],
      },
    },
    proof: {
      receipt_id: "receipt",
      receipt_status: "succeeded",
      source_digest: sha256,
      dist_digest: "c".repeat(64),
      local_build_status: "passed",
      publication_status: "passed",
      deployment_status: "passed",
    },
  });
}

test("seals and validates the canonical handoff", () => {
  const value = contract();
  assert.doesNotThrow(() => assertWebsiteFactoryHandoffV3(value));
  assert.equal(value.integrity.payload_digest.length, 64);
});

test("builds the exact acknowledgement Website-Bot verifies", () => {
  const value = contract();
  const probes = ["credential", "repository", "branch_head", "managed_manifest"].map((name) => ({
    name,
    ok: true as const,
  }));
  const ack = buildSeoBotRegistrationAck(value, probes);
  assert.doesNotThrow(() => validateSeoBotRegistrationAck(ack));
  assert.equal(ack.contract_digest, value.integrity.payload_digest);
});

test("rejects duplicate required paths and incomplete proof", () => {
  const value = contract();
  const duplicate = structuredClone(value);
  duplicate.site.maintenance.required_paths.push(".l9/generated-manifest.json");
  assert.throws(() => assertWebsiteFactoryHandoffV3(duplicate), /uniquely include/);
  const incomplete = structuredClone(value);
  incomplete.proof.deployment_status = "failed" as "passed";
  assert.throws(() => assertWebsiteFactoryHandoffV3(incomplete), /proof is incomplete/);
});

test("rejects duplicate acknowledgement probes", () => {
  const value = contract();
  const probes = ["credential", "repository", "branch_head", "managed_manifest"].map((name) => ({
    name,
    ok: true as const,
  }));
  const ack = buildSeoBotRegistrationAck(value, probes);
  ack.probes[3] = { name: "credential", ok: true };
  assert.throws(() => validateSeoBotRegistrationAck(ack), /must be unique/);
});

// Campaign 10 P-3 (bot-interop 1.9.0, additive): the handoff can carry the
// discoverability site spec, exactly l9.discoverability-site-spec/v1, so
// SEO-Bot's verifier judges the spec Website-Bot's gate judged.
function siteSpec() {
  return {
    schema: "l9.discoverability-site-spec/v1" as const,
    origin: "https://www.example.com",
    pages: [
      { path: "/", indexable: true },
      { path: "/thank-you/", indexable: false },
      { path: "/account/", indexable: false, protected: true, access: "vercel-password" },
    ],
    organization: { name: "Example", url: "https://www.example.com" },
    website: { name: "Example", url: "https://www.example.com" },
    blocked_crawlers: [],
    aliases: ["example.com"],
  };
}

function withSiteSpec(spec: unknown) {
  const { integrity: _integrity, ...payload } = contract();
  return { ...payload, discoverability_site_spec: spec };
}

test("seals a handoff carrying the discoverability site spec, inside the payload digest", () => {
  const plain = contract();
  const carrying = sealWebsiteFactoryHandoff(
    withSiteSpec(siteSpec()) as Parameters<typeof sealWebsiteFactoryHandoff>[0],
  );
  assert.doesNotThrow(() => assertWebsiteFactoryHandoffV3(carrying));
  assert.deepEqual(carrying.discoverability_site_spec, siteSpec());
  assert.notEqual(carrying.integrity.payload_digest, plain.integrity.payload_digest);
  assert.equal(DISCOVERABILITY_SITE_SPEC_SCHEMA, "l9.discoverability-site-spec/v1");
  // Additive: a handoff without the field is unchanged and still valid.
  assert.equal("discoverability_site_spec" in plain, false);
});

test("rejects a malformed discoverability site spec", () => {
  for (const [mutate, pattern] of [
    [(spec: ReturnType<typeof siteSpec>) => ({ ...spec, schema: "other/v1" }), /schema/],
    [
      (spec: ReturnType<typeof siteSpec>) => ({ ...spec, origin: "https://www.example.com/x" }),
      /origin/,
    ],
    [
      (spec: ReturnType<typeof siteSpec>) => ({ ...spec, origin: "http://www.example.com" }),
      /origin/,
    ],
    [(spec: ReturnType<typeof siteSpec>) => ({ ...spec, pages: [] }), /pages/],
    [
      (spec: ReturnType<typeof siteSpec>) => ({
        ...spec,
        pages: [
          { path: "/", indexable: true },
          { path: "/", indexable: true },
        ],
      }),
      /duplicate/,
    ],
    [
      (spec: ReturnType<typeof siteSpec>) => ({
        ...spec,
        pages: [{ path: "/a/", indexable: true, protected: true }],
      }),
      /protected/,
    ],
    [(spec: ReturnType<typeof siteSpec>) => ({ ...spec, aliases: [""] }), /aliases/],
  ] as Array<[(spec: ReturnType<typeof siteSpec>) => unknown, RegExp]>) {
    assert.throws(
      () =>
        sealWebsiteFactoryHandoff(
          withSiteSpec(mutate(siteSpec())) as Parameters<typeof sealWebsiteFactoryHandoff>[0],
        ),
      pattern,
    );
  }
});

// 1.11.0, additive: where the client does business, and the page a keyword is for.
test("seals a handoff carrying the client's geography and its keywords' pages", () => {
  const { integrity: _integrity, ...payload } = contract();
  const geography = {
    schema: "l9.client-geography/v1" as const,
    service_area_model: "state_based" as const,
    countries: ["US"],
    primary_state: "TN",
    states_served: ["TN", "KY", "VA", "NC", "GA", "AL", "MS", "AR", "MO"],
    service_areas: [],
    physical_locations: [],
    source_refs: ["domain_spec:geography.states"],
  };
  const carrying = sealWebsiteFactoryHandoff({
    ...payload,
    seo: {
      ...payload.seo,
      target_keywords: [{ keyword: "example", priority: "high", target_page: "/service-area" }],
    },
    geography,
  });
  assert.doesNotThrow(() => assertWebsiteFactoryHandoffV3(JSON.parse(JSON.stringify(carrying))));
  assert.deepEqual(carrying.geography, geography);
  assert.equal("geography" in contract(), false);

  assert.throws(
    () =>
      sealWebsiteFactoryHandoff({
        ...payload,
        geography: { ...geography, primary_state: "TX" },
      }),
    /primary_state must be one of states_served/,
  );
  assert.throws(
    () =>
      sealWebsiteFactoryHandoff({
        ...payload,
        seo: {
          ...payload.seo,
          target_keywords: [
            { keyword: "example", priority: "high", target_page: "https://example.com/" },
          ],
        },
      }),
    /target_page must be a route path/,
  );
});
