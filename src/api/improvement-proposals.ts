/* L9_META
 * layer: api
 * role: improvement_proposal_listing
 * status: active
 */

/**
 * GET /api/build-intelligence/improvement-proposals?client_id=&limit=&cursor=
 *
 * The accepted proposals of one client that wait for a release, sealed as
 * `l9.improvement-proposal/v1`, for Website-Bot to import (ADR-0022 decision 1).
 *
 * Read-only: listing changes no row, so a proposal can be listed any number of
 * times and is only recorded as released by a registration that names it.
 *
 * Machine surface: the `/api/build-intelligence/` prefix accepts SEO_BOT_API_KEY
 * and nothing else (src/api/security.ts).
 *
 * A row the shared contract cannot express is left out, so that one bad row never
 * hides the others. The log line counts it and names its id, and the approvals
 * page shows the operator the reason beside the proposal.
 */

import {
  BOT_INTEROP_CONTRACT_DIGEST,
  type ImprovementProposalV1,
  isUtcInstant,
} from "@quantum-l9/bot-interop";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { createModuleLogger } from "../core/logger.js";
import {
  buildImprovementProposal,
  clientRowIds,
  type ListPosition,
  listPositionOf,
  listReleaseCandidates,
} from "../intelligence/release-candidates.js";

const logger = createModuleLogger("api:improvement-proposals");

export const IMPROVEMENT_LIST_LIMIT = { default: 50, max: 100 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Postgres refuses some years JavaScript accepts, such as 0000; no cursor holds one. */
const THIS_CENTURY = /^20\d\d-/;

export interface ImprovementProposalList {
  contract_digest: string;
  client_id: string;
  listed_at: string;
  proposals: ImprovementProposalV1[];
  /** Present when more proposals follow: pass it back as `cursor`. */
  next_cursor?: string;
}

const encodeCursor = (position: ListPosition): string =>
  Buffer.from(`${position.approvedAt}|${position.id}`).toString("base64url");

function decodeCursor(cursor: string): ListPosition | null {
  const [approvedAt, id, ...rest] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (rest.length > 0 || !isUtcInstant(approvedAt) || !UUID.test(id ?? "")) return null;
  return THIS_CENTURY.test(approvedAt) ? { approvedAt, id } : null;
}

const querySchema = z
  .object({
    client_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^\P{Cc}*$/u, "client_id holds a control character"),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(IMPROVEMENT_LIST_LIMIT.max)
      .default(IMPROVEMENT_LIST_LIMIT.default),
    cursor: z
      .string()
      .transform((value, ctx) => {
        const position = decodeCursor(value);
        if (position) return position;
        ctx.addIssue({ code: "custom", message: "cursor was not issued by this route" });
        return z.NEVER;
      })
      .optional(),
  })
  .strict();

const refuse = (
  reply: FastifyReply,
  status: number,
  code: string,
  error: string,
  detail?: unknown,
) => reply.status(status).send({ error, code, ...(detail === undefined ? {} : { detail }) });

export async function registerImprovementProposalRoutes(
  app: FastifyInstance,
  deps: { now?: () => Date } = {},
): Promise<void> {
  const now = deps.now ?? (() => new Date());

  app.get("/api/build-intelligence/improvement-proposals", async (request, reply) => {
    const query = querySchema.safeParse(request.query);
    if (!query.success) {
      return refuse(reply, 400, "invalid_request", "invalid request query", query.error.issues);
    }
    const { client_id: clientId, limit, cursor } = query.data;

    const rowIds = await clientRowIds(clientId);
    if (rowIds.length === 0) return refuse(reply, 404, "unknown_client", "unknown client");

    // One more than asked for says whether another page follows.
    const rows = await listReleaseCandidates(rowIds, limit + 1, cursor);
    const page = rows.slice(0, limit);
    const proposals: ImprovementProposalV1[] = [];
    const skipped: Array<{ proposalId: string; reason: string }> = [];
    for (const row of page) {
      try {
        proposals.push(buildImprovementProposal(row, clientId));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        skipped.push({ proposalId: row.id, reason });
      }
    }

    const summary = { clientId, listed: proposals.length, skippedCount: skipped.length };
    if (skipped.length > 0) {
      logger.warn({ ...summary, skipped }, "Accepted proposals listed; some cannot be sent");
    } else {
      logger.info(summary, "Accepted proposals listed");
    }

    const last = page.at(-1);
    const list: ImprovementProposalList = {
      contract_digest: BOT_INTEROP_CONTRACT_DIGEST,
      client_id: clientId,
      listed_at: now().toISOString(),
      proposals,
      // The last row read, skipped or not: the next page starts after it.
      ...(rows.length > limit && last ? { next_cursor: encodeCursor(listPositionOf(last)) } : {}),
    };
    // Returned, not written to the reply: Fastify serializes an object to JSON.
    return list;
  });
}
