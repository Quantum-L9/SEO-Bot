/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

import { describe, expect, it } from "vitest";
import {
  formerHosts,
  isProvisionalHost,
  withFormerAddress,
} from "../../src/services/client-host.js";

describe("isProvisionalHost", () => {
  it.each(["acme.vercel.app", "https://ACME.vercel.app/", "acme-git-main.vercel.app."])(
    "%s is provisional",
    (domain) => {
      expect(isProvisionalHost(domain)).toBe(true);
    },
  );
  it.each(["acme.example", "vercel.app", "acmevercel.app", "acme.vercel.app.example", ""])(
    "%j is not",
    (domain) => {
      expect(isProvisionalHost(domain)).toBe(false);
    },
  );
});

describe("former addresses", () => {
  const entry = (host: string) => ({ host, movedAt: "2026-12-20T12:00:00.000Z", contractId: "c" });

  it("reads bare hosts and leaves out anything malformed", () => {
    const stored = [entry("ACME.vercel.app"), null, "acme", { host: 1 }, { host: "nowhere" }];
    expect(formerHosts(stored)).toEqual(["acme.vercel.app"]);
    for (const other of [undefined, null, {}, "acme.vercel.app"]) {
      expect(formerHosts(other)).toEqual([]);
    }
  });

  it("keeps the newest entries of a bounded list, and starts one over a malformed value", () => {
    let stored: unknown = "malformed";
    for (let i = 0; i < 8; i += 1) stored = withFormerAddress(stored, entry(`a${i}.vercel.app`));
    expect(formerHosts(stored)).toEqual([3, 4, 5, 6, 7].map((i) => `a${i}.vercel.app`));
  });
});
