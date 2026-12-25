/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Campaign 10 independent audit of SEO-Bot PR #213 (head b679423), transport
 * surveillance F-012, against docs/campaign-10/TRANSPORT_SURVEILLANCE_SPEC.md.
 * Local TLS server on 127.0.0.1 and the recorded-fixture double only; no real
 * host is contacted. The auditor adds tests only; the builder repairs the cause.
 */

import type { Server } from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withProps } from "../../support/with-props.js";

vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  insecureSubresources,
  TRANSPORT_CHECK_IDS,
  verifyTransport,
} from "../../../src/modules/web-vitals/transport-checks.js";
import { fakeFetch, page, siteSpec } from "./fake-site.js";
import { days, sniServer, type TestCa, TestPki } from "./test-pki.js";

let pki: TestPki;
let ca: TestCa;
const servers: Server[] = [];

beforeAll(() => {
  pki = new TestPki();
  ca = pki.createCa("Audit Issuer");
});
afterAll(() => pki.dispose());
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe("AUDIT-213-1: the apex/www redirect check applies only where an apex/www twin exists", () => {
  // Spec (e): "the non-canonical host (apex or www) redirects 301 or 308 to the
  // canonical one". The twin is derived by adding or removing "www.", so a
  // canonical sub-domain host (shop.site.example) gets the invented twin
  // www.shop.site.example, which does not exist. The probe of that host fails
  // and is reported as a CRITICAL canonical_host_redirect failure, so a
  // correctly configured site on a sub-domain fails the verifier on every run.
  it("a transport-correct site on shop.site.example has no critical canonical-host finding", async () => {
    const host = "shop.site.example";
    const origin = `https://${host}`;
    const leaf = pki.issue(ca, [host], days(-1), days(90));
    const { port, server } = await sniServer({ [host]: leaf });
    servers.push(server);
    const report = await verifyTransport(
      siteSpec({
        origin,
        pages: [{ path: "/", indexable: true }],
        organization: { name: "Shop", url: `${origin}/` },
        website: { name: "Shop", url: `${origin}/` },
      }),
      {
        fetchImpl: fakeFetch({
          [`http://${host}/`]: { status: 301, body: "", headers: { location: `${origin}/` } },
          [`${origin}/`]: {
            body: page("/"),
            headers: { "strict-transport-security": "max-age=31536000" },
          },
        }),
        lookup: async (hostname) => {
          if (hostname === host) return [{ address: "127.0.0.1" }];
          throw withProps(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
            code: "ENOTFOUND",
          });
        },
        allowLoopback: true,
        tlsPort: port,
        trustedCa: [ca.cert],
      },
    );
    const critical = report.findings.filter(
      (f) => f.checkId === TRANSPORT_CHECK_IDS.canonicalHostRedirect && f.severity === "critical",
    );
    expect(critical).toEqual([]);
  });
});

describe("AUDIT-213-2: mixed content covers every icon link", () => {
  // Spec (f): "href for stylesheets and icons". The rel test accepts only the
  // `icon` token, so http: apple-touch-icon and mask-icon links (icons the
  // browser fetches) are not reported.
  it.each(["apple-touch-icon", "mask-icon"])(
    "<link rel=%s href=http:...> is mixed content",
    (rel) => {
      const html = `<!doctype html><html><head><link rel="${rel}" href="http://cdn.site.example/i.png"></head><body></body></html>`;
      expect(insecureSubresources(html)).toEqual(["http://cdn.site.example/i.png"]);
    },
  );
});
