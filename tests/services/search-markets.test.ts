/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

import { CLIENT_GEOGRAPHY_SCHEMA, type ClientGeographyV1 } from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/core/database/index.js", () => ({ getDb: vi.fn(), schema: {} }));

import {
  clientSearchMarkets,
  placeLabel,
  primaryMarketRows,
  type StoredMarket,
  storedMarketKey,
} from "../../src/services/search-markets.js";

const geography = (over: Partial<ClientGeographyV1>): ClientGeographyV1 => ({
  schema: CLIENT_GEOGRAPHY_SCHEMA,
  countries: ["US"],
  states_served: [],
  service_areas: [],
  physical_locations: [],
  source_refs: [],
  ...over,
});
const places = (config: unknown) => {
  const markets = clientSearchMarkets(config);
  if (markets.status === "unresolved") return markets.reason;
  return [markets.primary, ...markets.others].map((m) => m.location_name);
};

describe("clientSearchMarkets", () => {
  it.each([
    [
      "a local business: its city, then the service areas whose state is stated",
      geography({
        service_area_model: "local",
        primary_state: "NC",
        states_served: ["NC"],
        primary_city: { city: "Charlotte", state: "NC" },
        service_areas: [{ name: "Ballantyne" }, { name: "Concord", state: "NC" }],
      }),
      ["Charlotte,North Carolina,United States", "Concord,North Carolina,United States"],
    ],
    [
      "a state-based business: every state it serves, the primary one first",
      geography({
        service_area_model: "state_based",
        primary_state: "TN",
        states_served: ["KY", "TN", "MS"],
      }),
      ["Tennessee,United States", "Kentucky,United States", "Mississippi,United States"],
    ],
    [
      "a remote-first business: its country, whatever state it sits in",
      geography({ service_area_model: "remote_first", primary_state: "TX", states_served: ["TX"] }),
      ["United States"],
    ],
  ])("%s", (_label, declared, expected) => {
    expect(places({ geography: declared })).toEqual(expected);
  });

  it("uses the registered state of a client whose handoff carried no geography", () => {
    expect(places({ state: "TN" })).toEqual(["Tennessee,United States"]);
    // Registered with a country in the state field: not a state, so the country.
    expect(places({ state: "US" })).toEqual(["United States"]);
    expect(places({})).toEqual(["United States"]);
  });

  it("never falls back to the United States for a place it cannot name", () => {
    expect(
      places({ geography: geography({ service_area_model: "national", countries: ["CA"] }) }),
    ).toMatch(/no provider location name is known for country CA/);
    expect(places({ geography: geography({ service_area_model: "state_based" }) })).toMatch(
      /needs a declared place/,
    );
    expect(places({ geography: { schema: "other" } })).toMatch(/schema/);
  });
});

describe("primaryMarketRows", () => {
  const row = (over: StoredMarket, day: number): StoredMarket & { checkedAt: Date } => ({
    checkedAt: new Date(Date.UTC(2026, 11, day)),
    ...over,
  });
  const legacy = row({}, 1);
  const kentucky = row({ marketKey: "kentucky", primaryMarket: false }, 9);
  const tennessee = row({ marketKey: "tennessee", primaryMarket: true }, 5);

  it("keeps the earlier series until the new market has been measured", () => {
    expect(primaryMarketRows([kentucky, legacy])).toEqual([legacy]);
    expect(primaryMarketRows([kentucky, tennessee, legacy])).toEqual([tennessee]);
  });

  it("knows a row from before migration 0009 as United States, English, desktop", () => {
    const national = row({ marketKey: "united states|english|desktop", primaryMarket: true }, 8);
    expect(storedMarketKey(legacy)).toBe(storedMarketKey(national));
    expect(primaryMarketRows([national, legacy])).toEqual([national, legacy]);
  });

  it("names a place as a reader writes it", () => {
    expect(placeLabel("Charlotte,North Carolina,United States")).toBe("Charlotte, North Carolina");
    expect(placeLabel("United States")).toBe("United States");
  });
});
