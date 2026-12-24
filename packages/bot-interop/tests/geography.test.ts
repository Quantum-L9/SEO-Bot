import assert from "node:assert/strict";
import test from "node:test";
import {
  assertClientGeographyV1,
  CLIENT_GEOGRAPHY_SCHEMA,
  type ClientGeographyV1,
  declaredMarkets,
  parseDeclaredCity,
  primaryMarket,
  searchMarketKey,
  searchPlaceName,
  US_STATE_NAMES,
  usStateCode,
} from "../src/index.js";

function geography(changes: Partial<ClientGeographyV1> = {}): ClientGeographyV1 {
  return {
    schema: CLIENT_GEOGRAPHY_SCHEMA,
    countries: ["US"],
    states_served: [],
    service_areas: [],
    physical_locations: [],
    source_refs: ["domain_spec:geography.states"],
    ...changes,
  };
}

function locationOf(value: ClientGeographyV1): string {
  const market = primaryMarket(value);
  return market.status === "resolved" ? market.location_name : `unresolved: ${market.reason}`;
}

test("every state and DC has a name, and both spellings give its code", () => {
  assert.equal(Object.keys(US_STATE_NAMES).length, 51);
  for (const [code, name] of Object.entries(US_STATE_NAMES)) {
    assert.equal(usStateCode(code.toLowerCase()), code);
    assert.equal(usStateCode(` ${name.toUpperCase()} `), code);
  }
  for (const value of ["US", "Ontario", "", "constructor", undefined, 7])
    assert.equal(usStateCode(value), undefined);
});

test("a city counts only with its state", () => {
  assert.deepEqual(parseDeclaredCity("Charlotte, NC"), { city: "Charlotte", state: "NC" });
  assert.deepEqual(parseDeclaredCity("Charlotte,North Carolina"), {
    city: "Charlotte",
    state: "NC",
  });
  for (const value of ["Charlotte", "Charlotte, ZZ", "Charlotte, NC, US", "{{CITY}}, NC", ", NC"])
    assert.equal(parseDeclaredCity(value), undefined, value);
});

test("the primary market follows the declared model", () => {
  const places = {
    primary_state: "NC",
    states_served: ["NC", "SC"],
    primary_city: { city: "Charlotte", state: "NC" },
  };
  assert.equal(
    locationOf(geography({ ...places, service_area_model: "local" })),
    "Charlotte,North Carolina,United States",
  );
  for (const model of ["regional", "state_based"] as const)
    assert.equal(
      locationOf(geography({ ...places, service_area_model: model })),
      "North Carolina,United States",
    );
  for (const model of ["national", "remote_first"] as const)
    assert.equal(locationOf(geography({ ...places, service_area_model: model })), "United States");
  assert.equal(locationOf(geography(places)), "North Carolina,United States");
  assert.equal(locationOf(geography()), "United States");
});

test("a place that cannot be named is unresolved, never the whole country", () => {
  for (const model of ["local", "regional", "state_based"] as const)
    assert.match(locationOf(geography({ service_area_model: model })), /^unresolved: /);
  assert.match(locationOf(geography({ countries: ["DE"] })), /^unresolved: .*DE$/);
  assert.match(
    locationOf(geography({ countries: ["US", "CA"], service_area_model: "national" })),
    /^unresolved: /,
  );
  // An area with no stated state gives a local business no market, and no office.
  const areaOnly = geography({
    service_area_model: "local",
    service_areas: [{ name: "Ballantyne" }],
  });
  assert.match(locationOf(areaOnly), /^unresolved: /);
  assert.deepEqual(declaredMarkets(areaOnly), []);
  assert.deepEqual(areaOnly.physical_locations, []);
});

test("further markets are the declared ones only, the primary first", () => {
  const names = (value: ClientGeographyV1) =>
    declaredMarkets(value).map(({ location_name }) => location_name);
  assert.deepEqual(
    names(
      geography({
        service_area_model: "state_based",
        primary_state: "TN",
        states_served: ["KY", "TN", "VA"],
      }),
    ),
    ["Tennessee,United States", "Kentucky,United States", "Virginia,United States"],
  );
  assert.deepEqual(
    names(
      geography({
        service_area_model: "local",
        primary_city: { city: "Charlotte", state: "NC" },
        service_areas: [
          { name: "Lake Wylie" },
          { name: "Fort Mill", state: "SC" },
          { name: "Charlotte", state: "NC" },
        ],
      }),
    ),
    ["Charlotte,North Carolina,United States", "Fort Mill,South Carolina,United States"],
  );
  const wide = { primary_state: "TN", states_served: ["TN", "KY"] };
  assert.deepEqual(names(geography({ ...wide, service_area_model: "remote_first" })), [
    "United States",
  ]);
  assert.deepEqual(names(geography(wide)), ["Tennessee,United States"]);
});

test("a market key separates place, language and device, and ignores spelling", () => {
  const market = {
    location_name: "Charlotte,North Carolina,United States",
    language_name: "English",
    device: "desktop",
  } as const;
  const key = searchMarketKey(market);
  assert.equal(key, "charlotte,north carolina,united states|english|desktop");
  assert.equal(
    searchMarketKey({ ...market, location_name: "charlotte, North  Carolina ,United States" }),
    key,
  );
  for (const other of [
    { ...market, location_name: "Raleigh,North Carolina,United States" },
    { ...market, language_name: "Spanish" },
    { ...market, device: "mobile" } as const,
  ])
    assert.notEqual(searchMarketKey(other), key);
});

test("a place reads as a person writes it", () => {
  assert.equal(searchPlaceName("Charlotte,North Carolina,United States"), "charlotte nc");
  assert.equal(searchPlaceName("Tennessee,United States"), "tennessee");
  assert.equal(searchPlaceName("United States"), "united states");
  assert.equal(searchPlaceName("US"), "us");
});

test("the shape is closed and refuses invented or placeholder places", () => {
  assert.doesNotThrow(() =>
    assertClientGeographyV1(
      geography({
        service_area_model: "state_based",
        primary_state: "TN",
        states_served: ["TN"],
        physical_locations: [{ city: "Nashville", state: "TN" }],
      }),
    ),
  );
  const refused: Array<[unknown, RegExp]> = [
    [null, /must be an object/],
    [{ ...geography(), office: "x" }, /unknown field office/],
    [{ ...geography(), schema: "v0" }, /schema must be/],
    [{ ...geography(), service_area_model: "nationwide" }, /service_area_model must be one of/],
    [{ ...geography(), countries: ["usa"] }, /country codes/],
    [geography({ states_served: ["Tennessee"] }), /two-letter US state code/],
    [geography({ states_served: ["TN", "TN"] }), /repeats a state/],
    [geography({ states_served: ["KY"], primary_state: "TN" }), /one of states_served/],
    [
      geography({ physical_locations: [{ city: "{{ADDRESS_PLACEHOLDER}}", state: "TN" }] }),
      /plain place name/,
    ],
    [geography({ service_areas: [{ name: "Gastonia, NC" }] }), /plain place name/],
    [geography({ source_refs: [""] }), /source_refs/],
  ];
  for (const [value, message] of refused)
    assert.throws(() => assertClientGeographyV1(value), message);
});
