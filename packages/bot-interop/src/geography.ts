import { SERVICE_AREA_MODELS, type ServiceAreaModel } from "./website-intelligence.js";

/**
 * Where a client does business, and the search market a ranking was measured in.
 * Added in 1.11.0.
 *
 * Every value is one the operator declared. Nothing here infers a place: a
 * service area is never read as an office, a city without a state is not
 * resolved to one, and a market that cannot be named is `unresolved`, never the
 * whole country by default.
 */
export const CLIENT_GEOGRAPHY_SCHEMA = "l9.client-geography/v1" as const;

export interface DeclaredCity {
  city: string;
  /** Two-letter US state code. */
  state: string;
}

export interface DeclaredServiceArea {
  /** As the operator wrote it: a city, a county, a neighborhood. */
  name: string;
  /** Present only when the operator stated it. */
  state?: string;
}

export interface ClientGeographyV1 {
  schema: typeof CLIENT_GEOGRAPHY_SCHEMA;
  /** Absent when the operator declared none. */
  service_area_model?: ServiceAreaModel;
  /** ISO 3166-1 alpha-2, upper case. */
  countries: string[];
  primary_state?: string;
  /** Two-letter US state codes, `primary_state` included. */
  states_served: string[];
  /** The city the business names as its own market. It is not an address. */
  primary_city?: DeclaredCity;
  service_areas: DeclaredServiceArea[];
  /** Offices the operator declared. Never derived from a service area. */
  physical_locations: DeclaredCity[];
  /** The specification fields the values came from. */
  source_refs: string[];
}

export const CLIENT_GEOGRAPHY_LIMITS = {
  countries: 20,
  states_served: 51,
  service_areas: 200,
  physical_locations: 100,
  source_refs: 20,
  name: 120,
} as const;

/** The 50 states and the District of Columbia, as search providers name them. */
export const US_STATE_NAMES: Readonly<Record<string, string>> = {
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DC: "District of Columbia",
  DE: "Delaware",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  IA: "Iowa",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  MA: "Massachusetts",
  MD: "Maryland",
  ME: "Maine",
  MI: "Michigan",
  MN: "Minnesota",
  MO: "Missouri",
  MS: "Mississippi",
  MT: "Montana",
  NC: "North Carolina",
  ND: "North Dakota",
  NE: "Nebraska",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NV: "Nevada",
  NY: "New York",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VA: "Virginia",
  VT: "Vermont",
  WA: "Washington",
  WI: "Wisconsin",
  WV: "West Virginia",
  WY: "Wyoming",
};

const UNITED_STATES = "United States";

const STATE_CODE_BY_NAME: ReadonlyMap<string, string> = new Map(
  Object.entries(US_STATE_NAMES).map(([code, name]) => [name.toLowerCase(), code]),
);

function isStateCode(value: unknown): value is string {
  return typeof value === "string" && Object.keys(US_STATE_NAMES).includes(value);
}

/** The code of a US state given as a code or a full name; undefined for anything else. */
export function usStateCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  const code = text.toUpperCase();
  return isStateCode(code) ? code : STATE_CODE_BY_NAME.get(text.toLowerCase());
}

/** A plain name: no template placeholder, no separator the provider reads. */
function isPlaceName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() === value &&
    value.length > 0 &&
    value.length <= CLIENT_GEOGRAPHY_LIMITS.name &&
    !/[{},\p{Cc}]/u.test(value)
  );
}

/** "Charlotte, NC" or "Charlotte, North Carolina"; undefined when no state is stated. */
export function parseDeclaredCity(value: unknown): DeclaredCity | undefined {
  if (typeof value !== "string") return undefined;
  const [city, region, ...rest] = value.split(",").map((part) => part.trim());
  if (rest.length > 0 || !isPlaceName(city)) return undefined;
  const state = usStateCode(region);
  return state ? { city, state } : undefined;
}

/* ------------------------------------------------------------------ */
/* Search markets                                                     */
/* ------------------------------------------------------------------ */

export type SearchDevice = "desktop" | "mobile";

/** What a search provider was asked, and so what an observation is about. */
export interface SearchMarket {
  /** The provider's name of the place, for example "Charlotte,North Carolina,United States". */
  location_name: string;
  language_name: string;
  device: SearchDevice;
}

export const DEFAULT_SEARCH_LANGUAGE = "English" as const;
export const DEFAULT_SEARCH_DEVICE = "desktop" as const;

/**
 * One identity per market. Two observations are comparable only when their keys
 * are equal.
 */
export function searchMarketKey(market: SearchMarket): string {
  const place = market.location_name
    .split(",")
    .map((part) => part.trim().replace(/\s+/g, " ").toLowerCase())
    .join(",");
  return `${place}|${market.language_name.trim().toLowerCase()}|${market.device}`;
}

export type MarketScope = "city" | "state" | "country";

export interface ResolvedMarket {
  status: "resolved";
  scope: MarketScope;
  location_name: string;
  /** Which declaration it came from. */
  basis: string;
}

export type MarketResolution = ResolvedMarket | { status: "unresolved"; reason: string };

function cityMarket(place: DeclaredCity, basis: string): ResolvedMarket {
  return {
    status: "resolved",
    scope: "city",
    location_name: `${place.city},${US_STATE_NAMES[place.state]},${UNITED_STATES}`,
    basis,
  };
}

function stateMarket(state: string, basis: string): ResolvedMarket {
  return {
    status: "resolved",
    scope: "state",
    location_name: `${US_STATE_NAMES[state]},${UNITED_STATES}`,
    basis,
  };
}

function countryMarket(geography: ClientGeographyV1): MarketResolution {
  if (geography.countries.length !== 1)
    return { status: "unresolved", reason: "one country must be declared" };
  if (geography.countries[0] !== "US")
    return {
      status: "unresolved",
      reason: `no provider location name is known for country ${geography.countries[0]}`,
    };
  return {
    status: "resolved",
    scope: "country",
    location_name: UNITED_STATES,
    basis: "countries",
  };
}

/**
 * The one market that represents the client:
 * - local: its declared city, else the city of a declared office, else its primary state;
 * - regional and state_based: its primary state;
 * - national and remote_first: its country;
 * - no declared model: its primary state, else its country.
 */
export function primaryMarket(geography: ClientGeographyV1): MarketResolution {
  const model = geography.service_area_model;
  if (model === "national" || model === "remote_first") return countryMarket(geography);
  if (model === "local") {
    if (geography.primary_city) return cityMarket(geography.primary_city, "primary_city");
    const office = geography.physical_locations[0];
    if (office) return cityMarket(office, "physical_locations");
  }
  if (geography.primary_state) return stateMarket(geography.primary_state, "primary_state");
  if (model !== undefined)
    return { status: "unresolved", reason: `a ${model} business needs a declared place` };
  return countryMarket(geography);
}

/**
 * The primary market first, then the others the client declared it serves:
 * cities for a local business, states for a regional or state-based one. A
 * service area whose state was not stated is left out, not guessed. Without a
 * declared model there is no basis for more than the primary market.
 */
export function declaredMarkets(geography: ClientGeographyV1): ResolvedMarket[] {
  const primary = primaryMarket(geography);
  const markets: ResolvedMarket[] = primary.status === "resolved" ? [primary] : [];
  const model = geography.service_area_model;
  if (model === "local") {
    for (const office of geography.physical_locations)
      markets.push(cityMarket(office, "physical_locations"));
    for (const area of geography.service_areas)
      if (area.state)
        markets.push(cityMarket({ city: area.name, state: area.state }, "service_areas"));
  }
  if (model === "regional" || model === "state_based")
    for (const state of geography.states_served) markets.push(stateMarket(state, "states_served"));
  const seen = new Set<string>();
  return markets.filter(({ location_name }) => {
    const key = location_name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * How a person writes the place in a search: "charlotte nc", "tennessee",
 * "united states". Never the provider's comma-separated form.
 */
export function searchPlaceName(locationName: string): string {
  const parts = locationName
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length > 1 && parts.at(-1)?.toLowerCase() === UNITED_STATES.toLowerCase()) parts.pop();
  const [place = "", region] = parts;
  const words = region === undefined ? place : `${place} ${usStateCode(region) ?? region}`;
  return words.replace(/\s+/g, " ").toLowerCase();
}

/* ------------------------------------------------------------------ */
/* Validation                                                         */
/* ------------------------------------------------------------------ */

function fail(message: string): never {
  throw new Error(`geography${message}`);
}

function requireRecord(value: unknown, field: string, known: readonly string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(`${field} must be an object`);
  for (const key of Object.keys(value as object))
    if (!known.includes(key)) fail(`${field} has an unknown field ${key}`);
}

function requireList(value: unknown, field: string, max: number): void {
  if (!Array.isArray(value) || value.length > max)
    fail(`.${field} must be a list of at most ${max}`);
}

function requireState(value: unknown, field: string): void {
  if (!isStateCode(value)) fail(`.${field} must be a two-letter US state code`);
}

function requireCity(value: unknown, field: string): void {
  requireRecord(value, `.${field}`, ["city", "state"]);
  const { city, state } = value as DeclaredCity;
  if (!isPlaceName(city)) fail(`.${field}.city must be a plain place name`);
  requireState(state, `${field}.state`);
}

function requireStates(geography: ClientGeographyV1): void {
  const { states_served, primary_state } = geography;
  requireList(states_served, "states_served", CLIENT_GEOGRAPHY_LIMITS.states_served);
  for (const state of states_served) requireState(state, "states_served[]");
  if (new Set(states_served).size !== states_served.length) fail(".states_served repeats a state");
  if (primary_state === undefined) return;
  requireState(primary_state, "primary_state");
  if (!states_served.includes(primary_state)) fail(".primary_state must be one of states_served");
}

function requirePlaces(geography: ClientGeographyV1): void {
  const { primary_city, service_areas, physical_locations } = geography;
  if (primary_city !== undefined) requireCity(primary_city, "primary_city");
  requireList(service_areas, "service_areas", CLIENT_GEOGRAPHY_LIMITS.service_areas);
  for (const area of service_areas) {
    requireRecord(area, ".service_areas[]", ["name", "state"]);
    if (!isPlaceName(area.name)) fail(".service_areas[].name must be a plain place name");
    if (area.state !== undefined) requireState(area.state, "service_areas[].state");
  }
  requireList(physical_locations, "physical_locations", CLIENT_GEOGRAPHY_LIMITS.physical_locations);
  for (const office of physical_locations) requireCity(office, "physical_locations[]");
}

/** Throws unless `value` is a client geography. The shape is closed. */
export function assertClientGeographyV1(value: unknown): asserts value is ClientGeographyV1 {
  requireRecord(value, "", [
    "schema",
    "service_area_model",
    "countries",
    "primary_state",
    "states_served",
    "primary_city",
    "service_areas",
    "physical_locations",
    "source_refs",
  ]);
  const geography = value as ClientGeographyV1;
  if (geography.schema !== CLIENT_GEOGRAPHY_SCHEMA)
    fail(`.schema must be ${CLIENT_GEOGRAPHY_SCHEMA}`);
  const model = geography.service_area_model;
  if (model !== undefined && !SERVICE_AREA_MODELS.includes(model))
    fail(`.service_area_model must be one of ${SERVICE_AREA_MODELS.join(", ")}`);
  requireList(geography.countries, "countries", CLIENT_GEOGRAPHY_LIMITS.countries);
  for (const country of geography.countries)
    if (!/^[A-Z]{2}$/.test(String(country)))
      fail(".countries must hold two-letter upper-case country codes");
  requireStates(geography);
  requirePlaces(geography);
  requireList(geography.source_refs, "source_refs", CLIENT_GEOGRAPHY_LIMITS.source_refs);
  for (const ref of geography.source_refs)
    if (typeof ref !== "string" || !ref.trim()) fail(".source_refs must hold non-empty strings");
}
