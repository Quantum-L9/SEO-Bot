/* L9_META
 * layer: api
 * role: search_readiness
 * status: active
 */

/**
 * GET /api/clients/:clientId/search-readiness
 *
 * Whether search engines are told about a client's pages, mechanism by
 * mechanism (`src/services/search-readiness.ts`), and what the last live check
 * found in the site's internal links. Read-only. Settings are named, never shown.
 */

import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getConfig } from "../core/config.js";
import { getDb, schema } from "../core/database/index.js";
import { jobDefinitions } from "../core/scheduler.js";
import { SUBMIT_FOR_INDEXING_JOB } from "../modules/serp-intelligence/discoverability-monitor.js";
import { capabilityEnabled } from "../modules/web-vitals/discoverability-site-spec.js";
import {
  JobExecutionLinkGraphStore,
  type LinkGraphStore,
} from "../modules/web-vitals/link-graph-store.js";
import { searchReadiness } from "../services/search-readiness.js";
import type { SubmissionReceiptStore } from "../services/submission-ledger.js";
import { productionSubmissionReceiptStore } from "../services/submission-receipt-store.js";

export interface SearchReadinessDeps {
  receipts?: SubmissionReceiptStore | null;
  links?: Pick<LinkGraphStore, "last">;
}

export async function registerSearchReadinessRoute(
  app: FastifyInstance,
  deps: SearchReadinessDeps = {},
): Promise<void> {
  app.get<{ Params: { clientId: string } }>(
    "/api/clients/:clientId/search-readiness",
    async (request, reply) => {
      const { clientId } = request.params;
      if (!z.string().uuid().safeParse(clientId).success)
        return reply.status(400).send({ error: "clientId must be a UUID" });
      const [client] = await getDb()
        .select({ config: schema.clients.config })
        .from(schema.clients)
        .where(eq(schema.clients.id, clientId))
        .limit(1);
      if (!client) return reply.status(404).send({ error: "Client not found" });

      const mechanisms = await searchReadiness({
        clientId,
        config: { ...getConfig(), NODE_ENV: process.env.NODE_ENV },
        jobEnabled: jobDefinitions.some(
          (job) => job.name === SUBMIT_FOR_INDEXING_JOB && job.enabled,
        ),
        submitCapability: capabilityEnabled(client.config, "submit"),
        receipts: deps.receipts === undefined ? productionSubmissionReceiptStore() : deps.receipts,
      });
      const graph = await (deps.links ?? new JobExecutionLinkGraphStore()).last(clientId);
      return {
        client_id: clientId,
        live_checks_enabled: capabilityEnabled(client.config, "verify"),
        mechanisms,
        // Null until the first live check of this client has run.
        internal_links: graph && {
          complete: graph.complete,
          unread_pages: graph.unread_pages,
          no_content_link: graph.orphans,
          unreachable: graph.unreachable,
          too_deep: graph.too_deep,
          repairs: graph.repairs,
          unplaced: graph.unplaced,
        },
      };
    },
  );
}
