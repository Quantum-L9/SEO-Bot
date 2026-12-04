/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Search-engine submission adapters: inert unless configured, dry-run by
 * default, and exercised in live mode only against recorded fixture responses
 * through a fetch double. No request reaches a search engine.
 */

import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BingWebmasterAdapter,
  createSubmissionAdapters,
  GoogleSearchConsoleSitemapAdapter,
  IndexNowAdapter,
  type SubmissionConfig,
  submitForIndexing,
} from "../../src/services/search-submission.js";
import {
  resolveSecretRef,
  SecretReferenceError,
  siteCredentialAllowList,
} from "../../src/services/secret-ref.js";
import {
  fakeFetch,
  publicLookup,
  type RecordedRequest,
} from "../modules/discoverability/fake-site.js";

const REQUEST = {
  siteUrl: "https://www.site.example",
  sitemapUrl: "https://www.site.example/sitemap.xml",
  urls: [
    "https://www.site.example/",
    "https://www.site.example/about",
    "https://elsewhere.example/x",
  ],
};

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SERVICE_ACCOUNT = JSON.stringify({
  client_email: "seo-bot@project.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
});

const configured: SubmissionConfig = {
  NODE_ENV: "production",
  SEARCH_SUBMISSION_DRY_RUN: false,
  SEARCH_SUBMISSION_MAX_URLS: 100,
  INDEXNOW_ENDPOINT: "https://indexnow.engine.example/indexnow",
  INDEXNOW_KEY: "fixture-indexnow-key",
  INDEXNOW_KEY_LOCATION: "https://www.site.example/fixture-indexnow-key.txt",
  BING_WEBMASTER_API_KEY: "bing-test-key",
  GOOGLE_SERVICE_ACCOUNT_JSON: SERVICE_ACCOUNT,
};

describe("submission adapters — defaults", () => {
  it("reports every unconfigured adapter instead of skipping it silently", async () => {
    const results = await submitForIndexing(
      REQUEST,
      createSubmissionAdapters({
        SEARCH_SUBMISSION_DRY_RUN: true,
        SEARCH_SUBMISSION_MAX_URLS: 100,
      }),
    );
    expect(results).toEqual([
      {
        mechanism: "indexnow",
        status: "not_configured",
        missing: ["INDEXNOW_ENDPOINT", "INDEXNOW_KEY"],
      },
      {
        mechanism: "bing_webmaster",
        status: "not_configured",
        missing: ["BING_WEBMASTER_API_KEY"],
      },
      {
        mechanism: "google_search_console_sitemaps",
        status: "not_configured",
        missing: ["GOOGLE_SERVICE_ACCOUNT_JSON"],
      },
    ]);
  });

  it("rejects an IndexNow key outside the documented 8–128 [A-Za-z0-9-] shape", () => {
    expect(
      new IndexNowAdapter({ ...configured, INDEXNOW_KEY: "short" }).missingConfiguration(),
    ).toEqual(["INDEXNOW_KEY"]);
  });

  it("is dry-run by default: plans the documented calls and sends nothing", async () => {
    const requests: RecordedRequest[] = [];
    const results = await submitForIndexing(
      REQUEST,
      createSubmissionAdapters(
        { ...configured, SEARCH_SUBMISSION_DRY_RUN: true },
        { lookup: publicLookup, fetchImpl: fakeFetch({}, requests) },
      ),
    );
    expect(requests).toHaveLength(0);
    expect(results.map((r) => r.status)).toEqual(["dry_run", "dry_run", "dry_run"]);
    const [indexnow, bing, gsc] = results.map((r) => (r.status === "dry_run" ? r.planned : []));
    expect(indexnow).toEqual([
      {
        method: "POST",
        url: "https://indexnow.engine.example/indexnow",
        body: {
          host: "www.site.example",
          key: "fixture-indexnow-key",
          keyLocation: "https://www.site.example/fixture-indexnow-key.txt",
          urlList: ["https://www.site.example/", "https://www.site.example/about"],
        },
      },
    ]);
    expect(bing?.[0]).toEqual({
      method: "POST",
      url: "https://ssl.bing.com/webmaster/api.svc/json/SubmitUrl?apikey=bing-test-key",
      body: { siteUrl: "https://www.site.example", url: "https://www.site.example/" },
    });
    expect(bing).toHaveLength(2);
    expect(gsc).toEqual([
      {
        method: "PUT",
        url: "https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fwww.site.example%2F/sitemaps/https%3A%2F%2Fwww.site.example%2Fsitemap.xml",
      },
    ]);
  });

  it("NODE_ENV=test forces dry-run even when SEARCH_SUBMISSION_DRY_RUN is false", async () => {
    const requests: RecordedRequest[] = [];
    const [result] = await submitForIndexing(REQUEST, [
      new BingWebmasterAdapter(
        { ...configured, NODE_ENV: "test" },
        { lookup: publicLookup, fetchImpl: fakeFetch({}, requests) },
      ),
    ]);
    expect(result?.status).toBe("dry_run");
    expect(requests).toHaveLength(0);
  });

  it("caps submitted URLs at SEARCH_SUBMISSION_MAX_URLS", async () => {
    const [result] = await submitForIndexing(REQUEST, [
      new BingWebmasterAdapter({
        ...configured,
        SEARCH_SUBMISSION_DRY_RUN: true,
        SEARCH_SUBMISSION_MAX_URLS: 1,
      }),
    ]);
    expect(result?.status === "dry_run" && result.planned).toHaveLength(1);
  });
});

describe("submission adapters — live mode against recorded fixtures", () => {
  it("IndexNow: 202 Accepted (key validation pending) counts as submitted", async () => {
    const requests: RecordedRequest[] = [];
    const site = { "https://indexnow.engine.example/indexnow": { status: 202, body: "" } };
    const [result] = await submitForIndexing(REQUEST, [
      new IndexNowAdapter(configured, {
        lookup: publicLookup,
        fetchImpl: fakeFetch(site, requests),
      }),
    ]);
    expect(result).toEqual({ mechanism: "indexnow", status: "submitted", responses: [202] });
    expect(new Headers(requests[0]?.init?.headers).get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
  });

  it("Bing: a recorded 400 InvalidApiKey fault is reported as failed", async () => {
    const endpoint = "https://ssl.bing.com/webmaster/api.svc/json/SubmitUrl?apikey=bing-test-key";
    const site = { [endpoint]: { status: 400, body: '{"ErrorCode":3,"Message":"InvalidApiKey"}' } };
    const [result] = await submitForIndexing(REQUEST, [
      new BingWebmasterAdapter(configured, { lookup: publicLookup, fetchImpl: fakeFetch(site) }),
    ]);
    expect(result).toEqual({
      mechanism: "bing_webmaster",
      status: "failed",
      responses: [400],
      error: "HTTP 400",
    });
  });

  it("Search Console: exchanges a signed service-account assertion, then PUTs the sitemap", async () => {
    const requests: RecordedRequest[] = [];
    const putUrl =
      "https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fwww.site.example%2F/sitemaps/https%3A%2F%2Fwww.site.example%2Fsitemap.xml";
    const site = {
      "https://oauth2.googleapis.com/token": {
        body: '{"access_token":"fixture-access-token","token_type":"Bearer","expires_in":3600}',
        headers: { "content-type": "application/json" },
      },
      [putUrl]: { status: 200, body: "" },
    };
    const adapter = new GoogleSearchConsoleSitemapAdapter(configured, {
      lookup: publicLookup,
      fetchImpl: fakeFetch(site, requests),
      now: () => new Date("2026-12-04T00:00:00Z"),
    });
    const [result] = await submitForIndexing(REQUEST, [adapter]);
    expect(result).toEqual({
      mechanism: "google_search_console_sitemaps",
      status: "submitted",
      responses: [200],
    });

    const form = new URLSearchParams(String(requests[0]?.init?.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header, claims, signature] = (form.get("assertion") ?? "").split(".");
    expect(JSON.parse(Buffer.from(claims ?? "", "base64url").toString())).toEqual({
      iss: "seo-bot@project.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/webmasters",
      aud: "https://oauth2.googleapis.com/token",
      iat: 1796342400,
      exp: 1796346000,
    });
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${header}.${claims}`);
    expect(verifier.verify(publicKey, Buffer.from(signature ?? "", "base64url"))).toBe(true);

    expect(requests[1]?.init?.method).toBe("PUT");
    expect(requests[1]?.init?.body).toBeUndefined();
    expect(new Headers(requests[1]?.init?.headers).get("authorization")).toBe(
      "Bearer fixture-access-token",
    );
  });

  it("Search Console: reads GOOGLE_SERVICE_ACCOUNT_JSON from a path and never echoes a bad credential", async () => {
    const adapter = new GoogleSearchConsoleSitemapAdapter(
      { ...configured, GOOGLE_SERVICE_ACCOUNT_JSON: "/secrets/sa.json" },
      {
        lookup: publicLookup,
        fetchImpl: fakeFetch({}),
        readFileImpl: async () => "not-json-secret-material",
      },
    );
    const [result] = await submitForIndexing(REQUEST, [adapter]);
    expect(result).toMatchObject({
      status: "failed",
      error: "GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON",
    });
    expect(JSON.stringify(result)).not.toContain("secret-material");
  });
});

describe("submission keys are core secrets (ADR-0009)", () => {
  it.each(["INDEXNOW_KEY", "BING_WEBMASTER_API_KEY"])(
    "%s is never resolvable through a handoff env:// reference, even if allow-listed",
    (name) => {
      const env = { SITE_CREDENTIAL_ENV_NAMES: name, [name]: "fixture-value" } as NodeJS.ProcessEnv;
      expect(siteCredentialAllowList(env).has(name)).toBe(false);
      expect(() => resolveSecretRef(`env://${name}`, env)).toThrow(SecretReferenceError);
    },
  );
});
