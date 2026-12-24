/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

import { describe, expect, it } from "vitest";
import { localStanding, readLocalListings } from "../../src/services/local-results.js";

const item = (over: Record<string, unknown>) => ({
  type: "local_pack",
  rank_group: 1,
  rank_absolute: 3,
  title: "Rival Roofing",
  domain: "www.rival.example",
  is_paid: false,
  ...over,
});
const listing = (over: Record<string, unknown> = {}) => {
  const read = readLocalListings([item(over)], "local_pack");
  if (!read?.[0]) throw new Error("the listing was not read");
  return read[0];
};
const CLIENT = { domain: "www.safehaven.example", name: "Safe Haven Roofing LLC" };

describe("readLocalListings", () => {
  it("reads the surface's own order, and keeps no phone number", () => {
    const listings = readLocalListings(
      [
        item({ rank_group: 2, title: "Second", phone: "+17045550100" }),
        { type: "organic", rank_group: 1, title: "Not local" },
        item({ cid: "42", rating: { value: 4.8, votes_count: 120 } }),
      ],
      "local_pack",
    );
    expect(listings).toEqual([
      {
        position: 1,
        title: "Rival Roofing",
        domain: "rival.example",
        cid: "42",
        rating: 4.8,
        reviews: 120,
      },
      expect.objectContaining({ position: 2, title: "Second" }),
    ]);
    expect(JSON.stringify(listings)).not.toContain("7045550100");
  });

  it("does not count a bought placement", () => {
    expect(readLocalListings([item({ is_paid: true })], "local_pack")).toEqual([]);
  });

  it("tells a page without a pack from a pack it could not read", () => {
    expect(readLocalListings([], "local_pack", ["organic"])).toEqual([]);
    expect(readLocalListings([], "local_pack", ["organic", "local_pack"])).toBeNull();
    expect(readLocalListings([item({ rank_group: undefined })], "local_pack")).toBeNull();
  });
});

describe("localStanding", () => {
  it("ranks the client by its website, a subdomain included", () => {
    for (const domain of ["safehaven.example", "charlotte.safehaven.example"])
      expect(localStanding([listing(), listing({ rank_group: 2, domain })], CLIENT)).toMatchObject({
        outcome: "ranked",
        position: 2,
      });
    // A longer name that only ends the same is somebody else.
    expect(localStanding([listing({ domain: "notsafehaven.example" })], CLIENT).outcome).toBe(
      "absent",
    );
  });

  it("neither ranks nor denies a listing that only shares the name", () => {
    for (const domain of [null, "facebook.com"])
      expect(
        localStanding([listing({ title: "Safe Haven Roofing", domain })], CLIENT),
      ).toMatchObject({ outcome: "unconfirmed", position: null });
    // One word in common is not the name.
    expect(localStanding([listing({ title: "Haven", domain: null })], CLIENT).outcome).toBe(
      "absent",
    );
  });

  it("does not call a page without a pack an absence", () => {
    expect(localStanding([], CLIENT)).toEqual({
      outcome: "not_shown",
      position: null,
      listing: null,
    });
  });
});
