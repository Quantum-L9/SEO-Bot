/* L9_META
 * layer: api
 * role: advertising_tenant_binding
 * status: active
 */

/**
 * Which client an Advertising-Bot tenant is (ADR-0029). The binding is
 * `clients.config.advertising.tenant_ref`, written by an operator only
 * (`src/operations/client.ts`). A handoff merges its own keys and never this one.
 */

import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";

export const ADVERTISING_CONFIG_KEY = "advertising";

export const boundToTenant = (tenantRef: string) =>
  sql`${schema.clients.config} #>> '{advertising,tenant_ref}' = ${tenantRef}`;

/** The one active client bound to this tenant. Null for none, and for more than one. */
export async function clientOfTenant(tenantRef: string): Promise<string | null> {
  const rows = await getDb()
    .select({ id: schema.clients.id })
    .from(schema.clients)
    .where(and(eq(schema.clients.active, true), boundToTenant(tenantRef)))
    .limit(2);
  return rows.length === 1 && rows[0] ? rows[0].id : null;
}
