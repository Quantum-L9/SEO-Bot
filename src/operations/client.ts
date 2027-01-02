/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * What an operator sets for one client inside the running release. The contract
 * declares both commands (`operations` in `.l9/deployment.yaml`), and l9-deploy's
 * Release Operation workflow runs them by name and keeps a receipt.
 *
 *   node dist/operations/client.js add <domain> <name> <industry>
 *   node dist/operations/client.js target-keywords <domain> <critical|high|medium|low> <terms|none> <no|yes>
 *   node dist/operations/client.js search-performance <domain> <on|off> <property|current>
 *   node dist/operations/client.js search-console-link <domain>
 *   node dist/operations/client.js advertising <domain> <on|off> <tenant_ref>
 *
 * `add` is for a site that Website-Bot has not released; a later handoff for the
 * same domain finds the row and keeps the switch set here. It stores no search
 * terms, so no paid job has anything to look up: `target-keywords` is what
 * starts those, and a handoff's own terms replace what it stored.
 */

import { pathToFileURL } from "node:url";
import { and, eq, ne } from "drizzle-orm";
import { tenantRefSchema } from "../api/advertising/contracts.js";
import { ADVERTISING_CONFIG_KEY, boundToTenant } from "../api/advertising/tenant.js";
import { configuredSpendCeilings } from "../build-intelligence/provider-spend.js";
import { bootstrapEnvironment } from "../core/boot.js";
import { loadConfig } from "../core/config.js";
import { closeDb, getDb, schema } from "../core/database/index.js";
import { safeErrorMessage } from "../core/redact.js";
import {
  measurementEnabled,
  SEARCH_PERFORMANCE_CAPABILITY,
  searchConsoleProperty,
} from "../modules/search-measurement/client-config.js";
import {
  consentUrl,
  LINK_DAYS,
  oauthClientOf,
} from "../modules/search-measurement/google-grant.js";
import { verifyPropertyOwnership } from "../modules/search-measurement/property-ownership.js";
import { bareHost } from "../services/client-host.js";
import { lookupCost } from "../services/lookup-cost.js";

const USAGE =
  "usage: client.js add <domain> <name> <industry> | target-keywords <domain> <critical|high|medium|low> <terms|none> <no|yes> | search-performance <domain> <on|off> <property|current> | search-console-link <domain> | advertising <domain> <on|off> <tenant_ref>";

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function hostOf(domain: string): string {
  const host = bareHost(domain);
  if (!host) throw new Error(`${JSON.stringify(domain)} is not a domain`);
  return host;
}

/** Add an active client, or report the one already on this domain and change nothing. */
export async function addClient(domain: string, name: string, industry: string): Promise<string> {
  const host = hostOf(domain);
  if (!name.trim() || !industry.trim()) throw new Error(USAGE);
  const [added] = await getDb()
    .insert(schema.clients)
    .values({
      name: name.trim(),
      domain: host,
      industry: industry.trim(),
      config: { targetKeywords: [], services: [], industry: industry.trim() },
    })
    .onConflictDoNothing({ target: schema.clients.domain })
    .returning({ id: schema.clients.id });
  return added
    ? `added ${host} as ${added.id}; it has no search terms, so no paid lookup runs`
    : `${host} is already a client; nothing changed`;
}

const usd = (amount: number) => `${amount.toFixed(2)} USD`;

/** What the terms cost at most, and the limits that hold whatever they cost. */
function costSentence(terms: number, priority: string): string {
  const { dailyUsd, dearestDayUsd, monthlyUsd } = lookupCost(terms, priority);
  const { dailyUsd: cap, monthlyUsd: budget } = configuredSpendCeilings();
  const limits = `${cap === undefined ? "no daily limit" : `${usd(cap)} a day`}, ${usd(budget)} a month`;
  return (
    `Cost at most: ${usd(dailyUsd)} a day, ${usd(dearestDayUsd)} on the dearest day, about ${usd(monthlyUsd)} a month. ` +
    `Limits in force for this site: ${limits}; a call above them is not made.`
  );
}

const PRIORITIES: readonly string[] = ["critical", "high", "medium", "low"];

/**
 * Replace the search terms a client is looked up for; `none` removes them. The ranking,
 * competitor and citation jobs, and what follows from them, do nothing without a term, so
 * this starts and stops a client's paid lookups. Until `confirm` is `yes` it writes nothing
 * and says what the terms would cost at most; stopping needs no confirmation.
 */
export async function setTargetKeywords(
  domain: string,
  priority: string,
  terms: string,
  confirm: string,
): Promise<string> {
  const host = hostOf(domain);
  const words = terms.split(",").map((term) => term.trim().replace(/\s+/g, " ").toLowerCase());
  const keywords = terms === "none" ? [] : [...new Set(words)];
  if (!PRIORITIES.includes(priority) || keywords.includes("") || !["no", "yes"].includes(confirm))
    throw new Error(USAGE);
  return getDb().transaction(async (tx) => {
    const { clients } = schema;
    const [client] = await tx
      .select()
      .from(clients)
      .where(eq(clients.domain, host))
      .limit(1)
      .for("update");
    if (!client) throw new Error(`${host} is not a client`);
    const config = asRecord(client.config);
    if (config.website_factory_handoff !== undefined)
      throw new Error(`${host} gets its search terms from Website-Bot's handoff`);
    if (keywords.length > 0 && client.active !== true)
      throw new Error(`${host} is not an active client`);
    const plan = `${keywords.length} terms, priority ${priority}: ${keywords.join(", ")}. ${costSentence(keywords.length, priority)}`;
    if (keywords.length > 0 && confirm !== "yes")
      return `PREVIEW, nothing changed. ${host} would be looked up for ${plan} Run it again with confirm "yes" to start.`;
    await tx
      .update(clients)
      .set({
        config: { ...config, targetKeywords: keywords.map((keyword) => ({ keyword, priority })) },
        updatedAt: new Date(),
      })
      .where(eq(clients.id, client.id));
    return keywords.length === 0
      ? `${host} has no search terms; its paid lookups are off`
      : `${host} is looked up from the next scheduled run for ${plan}`;
  });
}

/** Turn a client's Search Console job on or off. Nothing else in its config changes. */
export async function setSearchPerformance(
  domain: string,
  state: string,
  property: string,
): Promise<string> {
  const host = hostOf(domain);
  if ((state !== "on" && state !== "off") || !property) throw new Error(USAGE);
  return getDb().transaction(async (tx) => {
    const [client] = await tx
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.domain, host))
      .limit(1)
      .for("update");
    if (!client) throw new Error(`${host} is not a client`);
    if (state === "on" && client.active !== true)
      throw new Error(`${host} is not an active client`);

    const stored = asRecord(client.config);
    const block = asRecord(stored.discoverability);
    const config = {
      ...stored,
      discoverability: {
        ...block,
        ...(property === "current" ? {} : { search_console_property: property }),
        capabilities: {
          ...asRecord(block.capabilities),
          [SEARCH_PERFORMANCE_CAPABILITY]: state === "on",
        },
      },
    };
    const used = searchConsoleProperty(client.domain, config);
    // The job refuses a property that is not the client's; say so now, not at 11:00.
    // Turning the job off is never refused.
    if (state === "on" || property !== "current") {
      const ownership = await verifyPropertyOwnership(used, { ...client, config });
      if (!ownership.owned) throw new Error(`Search Console property refused: ${ownership.reason}`);
    }

    await tx
      .update(schema.clients)
      .set({ config, updatedAt: new Date() })
      .where(eq(schema.clients.id, client.id));
    return `search performance is ${state} for ${host}, property ${used}`;
  });
}

/**
 * The link at which the operator lets SEO-Bot read one client's Search Console. Changes
 * nothing. It is no secret: it connects this client only, and only with a Google user who
 * can see the client's property (google-grant.ts).
 */
export async function searchConsoleLink(domain: string, now = new Date()): Promise<string> {
  const host = hostOf(domain);
  const oauth = oauthClientOf(loadConfig());
  if (!oauth)
    throw new Error(
      "GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and GOOGLE_OAUTH_REDIRECT_URL are not all set and usable",
    );
  const [client] = await getDb()
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.domain, host))
    .limit(1);
  if (client?.active !== true) throw new Error(`${host} is not an active client`);
  if (!measurementEnabled(client.config, SEARCH_PERFORMANCE_CAPABILITY))
    throw new Error(`search performance is off for ${host}; turn it on first`);
  const property = searchConsoleProperty(client.domain, client.config);
  const ownership = await verifyPropertyOwnership(property, client);
  if (!ownership.owned) throw new Error(`Search Console property refused: ${ownership.reason}`);
  return `Open once within ${LINK_DAYS} days, as a Google user who can see ${property}: ${consentUrl(oauth, client.id, now)}`;
}

/**
 * Open one client to Advertising-Bot under the tenant name that service uses, or close it.
 * `off` names the tenant too, so that a mistyped domain closes nothing.
 */
export async function setAdvertisingTenant(
  domain: string,
  state: string,
  tenantRef: string,
): Promise<string> {
  const host = hostOf(domain);
  if ((state !== "on" && state !== "off") || !tenantRefSchema.safeParse(tenantRef).success)
    throw new Error(USAGE);
  return getDb().transaction(async (tx) => {
    const { clients } = schema;
    const [client] = await tx
      .select()
      .from(clients)
      .where(eq(clients.domain, host))
      .limit(1)
      .for("update");
    if (!client) throw new Error(`${host} is not a client`);
    const { [ADVERTISING_CONFIG_KEY]: stored, ...config } = asRecord(client.config);
    const bound = asRecord(stored).tenant_ref;
    if (bound !== undefined && bound !== tenantRef)
      throw new Error(`${host} is bound to another tenant; turn that one off first`);

    if (state === "on") {
      if (client.active !== true) throw new Error(`${host} is not an active client`);
      const [other] = await tx
        .select({ domain: clients.domain })
        .from(clients)
        .where(and(ne(clients.id, client.id), boundToTenant(tenantRef)))
        .limit(1);
      if (other) throw new Error(`the tenant is already bound to ${other.domain}`);
      config[ADVERTISING_CONFIG_KEY] = { tenant_ref: tenantRef };
    }
    await tx
      .update(clients)
      .set({ config, updatedAt: new Date() })
      .where(eq(clients.id, client.id));
    return `advertising is ${state} for ${host}, tenant ${tenantRef}`;
  });
}

export async function run(args: readonly string[]): Promise<string> {
  const [command, ...rest] = args;
  const expected = command === "target-keywords" ? 4 : command === "search-console-link" ? 1 : 3;
  if (rest.length !== expected) throw new Error(USAGE);
  const [domain, second, third, fourth] = rest;
  if (command === "add") return addClient(domain, second, third);
  if (command === "target-keywords") return setTargetKeywords(domain, second, third, fourth);
  if (command === "search-performance") return setSearchPerformance(domain, second, third);
  if (command === "search-console-link") return searchConsoleLink(domain);
  if (command === "advertising") return setAdvertisingTenant(domain, second, third);
  throw new Error(USAGE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await bootstrapEnvironment();
    loadConfig();
    process.stdout.write(`${await run(process.argv.slice(2))}\n`);
  } catch (error) {
    process.stderr.write(`${safeErrorMessage(error)}\n`);
    process.exitCode = 1;
  } finally {
    await closeDb();
  }
}
