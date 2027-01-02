/* L9_META
 * layer: api
 * role: search_console_consent
 * status: active
 */

/**
 * GET /google/search-console/consent
 *
 * Google sends the operator's browser here after the consent of one client's link
 * (`src/modules/search-measurement/google-grant.ts`, ADR-0030). The link's signature says
 * which client it is; nothing else in the request is believed. The page repeats nothing of
 * the request, and an error is logged without it, because the address holds Google's code.
 */

import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { getConfig } from "../core/config.js";
import { getDb, schema } from "../core/database/index.js";
import { createModuleLogger } from "../core/logger.js";
import { safeErrorMessage } from "../core/redact.js";
import { getScheduler } from "../core/scheduler.js";
import { searchConsoleProperty } from "../modules/search-measurement/client-config.js";
import {
  acceptConsent,
  type ConsentRefusal,
  linkOfState,
  oauthClientOf,
} from "../modules/search-measurement/google-grant.js";
import { PULL_SEARCH_CONSOLE_JOB } from "../modules/search-measurement/index.js";
import { verifyPropertyOwnership } from "../modules/search-measurement/property-ownership.js";
import { sendToGoogle } from "../modules/search-measurement/search-console.js";
import { DrizzleGrantStore } from "../modules/search-measurement/store.js";
import { SEARCH_CONSOLE_CONSENT_PATH } from "./security.js";

const logger = createModuleLogger("api:search-console-consent");

const querySchema = z.object({
  state: z.string().min(1).max(512),
  code: z.string().min(1).max(2048).optional(),
  error: z.string().max(200).optional(),
});

const REFUSED: Record<ConsentRefusal, string> = {
  other_scope: "Reading Search Console was not allowed. Open the link again and allow it.",
  no_lasting_access: "Google gave no lasting access. Open the link again.",
  property_not_visible:
    "This Google user cannot see the site in Search Console. Open the link again and choose the user who can.",
  link_used: "This link was already used. Ask for a new one. Nothing was changed.",
};

function page(reply: FastifyReply, status: number, title: string, text: string): FastifyReply {
  return reply
    .status(status)
    .header("Cache-Control", "no-store")
    .type("text/html; charset=utf-8")
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>${title}</title></head><body><h1>${title}</h1><p>${text}</p></body></html>`,
    );
}

export async function registerSearchConsoleConsent(
  app: FastifyInstance,
  deps: {
    fetchImpl?: typeof fetch;
    now?: () => Date;
    firstRun?: (data: Record<string, unknown>) => Promise<void>;
  } = {},
): Promise<void> {
  app.get(SEARCH_CONSOLE_CONSENT_PATH, async (request, reply) => {
    const oauth = oauthClientOf(getConfig());
    if (!oauth) return page(reply, 404, "Not available", "Search Console consent is not set up.");
    const query = querySchema.safeParse(request.query);
    const now = (deps.now ?? (() => new Date()))();
    const link = query.success ? linkOfState(oauth, query.data.state, now) : null;
    if (!query.success || link === null)
      return page(
        reply,
        400,
        "Link not valid",
        "This link is not valid any more. Ask for a new one.",
      );
    const { clientId } = link;
    const { code } = query.data;
    if (query.data.error !== undefined || code === undefined)
      return page(reply, 400, "Not connected", "Access was not allowed. Nothing was changed.");

    try {
      const [client] = await getDb()
        .select()
        .from(schema.clients)
        .where(eq(schema.clients.id, clientId))
        .limit(1);
      if (client?.active !== true)
        return page(reply, 400, "Not connected", "The client of this link is not active.");
      const property = searchConsoleProperty(client.domain, client.config);
      const ownership = await verifyPropertyOwnership(property, client);
      if (!ownership.owned)
        return page(reply, 400, "Not connected", "The stored property is not this client's.");
      const result = await acceptConsent({
        client: oauth,
        link,
        property,
        code,
        store: new DrizzleGrantStore(getDb()),
        send: (url, init) => sendToGoogle(url, init, { fetchImpl: deps.fetchImpl }),
        now,
      });
      if (!result.connected) {
        logger.warn({ clientId, reason: result.reason }, "Search Console consent refused");
        return page(reply, 400, "Not connected", REFUSED[result.reason]);
      }
      logger.info({ clientId, property }, "Search Console consent stored");
      // The daily run would do it too; this shows at once whether the data arrives.
      const firstRun =
        deps.firstRun ?? ((data) => getScheduler().addJob(PULL_SEARCH_CONSOLE_JOB, data));
      await firstRun({
        clientId,
        clientDomain: client.domain,
        clientConfig: client.config,
      }).catch((error: unknown) =>
        logger.warn({ clientId, error: safeErrorMessage(error) }, "First run was not queued"),
      );
      return page(
        reply,
        200,
        "Connected",
        "SEO-Bot can now read this site's Search Console. You can close this page.",
      );
    } catch (error) {
      logger.error({ clientId, error: safeErrorMessage(error) }, "Search Console consent failed");
      return page(reply, 502, "Not connected", "Google did not complete it. Open the link again.");
    }
  });
}
