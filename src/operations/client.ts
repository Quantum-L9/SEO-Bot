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
 *   node dist/operations/client.js target-keywords <domain> <critical|high|medium|low> <terms|none>
 *   node dist/operations/client.js search-performance <domain> <on|off> <property|current>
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
import { bootstrapEnvironment } from "../core/boot.js";
import { loadConfig } from "../core/config.js";
import { closeDb, getDb, schema } from "../core/database/index.js";
import {
  SEARCH_PERFORMANCE_CAPABILITY,
  searchConsoleProperty,
} from "../modules/search-measurement/client-config.js";
import { verifyPropertyOwnership } from "../modules/search-measurement/property-ownership.js";
import { bareHost } from "../services/client-host.js";

const USAGE =
  "usage: client.js add <domain> <name> <industry> | target-keywords <domain> <critical|high|medium|low> <terms|none> | search-performance <domain> <on|off> <property|current> | advertising <domain> <on|off> <tenant_ref>";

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

const PRIORITIES: readonly string[] = ["critical", "high", "medium", "low"];

/**
 * Replace the search terms a client is looked up for; `none` removes them. The ranking,
 * competitor and citation jobs, and what follows from them, do nothing without a term, so
 * this starts and stops a client's paid lookups. The spend limits hold as for every call.
 */
export async function setTargetKeywords(
  domain: string,
  priority: string,
  terms: string,
): Promise<string> {
  const host = hostOf(domain);
  const words = terms.split(",").map((term) => term.trim().replace(/\s+/g, " ").toLowerCase());
  const keywords = terms === "none" ? [] : [...new Set(words)];
  if (!PRIORITIES.includes(priority) || keywords.includes("")) throw new Error(USAGE);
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
    await tx
      .update(clients)
      .set({
        config: { ...config, targetKeywords: keywords.map((keyword) => ({ keyword, priority })) },
        updatedAt: new Date(),
      })
      .where(eq(clients.id, client.id));
    return keywords.length === 0
      ? `${host} has no search terms; its paid lookups are off`
      : `${host} is looked up for ${keywords.length} terms, priority ${priority}: ${keywords.join(", ")}`;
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
  if (rest.length !== 3) throw new Error(USAGE);
  const [domain, second, third] = rest;
  if (command === "add") return addClient(domain, second, third);
  if (command === "target-keywords") return setTargetKeywords(domain, second, third);
  if (command === "search-performance") return setSearchPerformance(domain, second, third);
  if (command === "advertising") return setAdvertisingTenant(domain, second, third);
  throw new Error(USAGE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await bootstrapEnvironment();
    loadConfig();
    process.stdout.write(`${await run(process.argv.slice(2))}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    await closeDb();
  }
}
