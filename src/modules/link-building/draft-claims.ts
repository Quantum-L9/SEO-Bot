/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Which prospects one run drafts for.
 *
 * They are taken all at once, under a lock of the client's. Two runs at a time, a
 * scheduled and a manual one, would otherwise draft for the same prospects and together
 * pass the weekly cap. A prospect taken without a draft in the end is given back.
 */

import { and, asc, desc, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import { suppressionList } from "./prospect-qualification.js";
import { LINK_VELOCITY, velocityRunLimit } from "./velocity.js";

export type Prospect = typeof schema.linkProspects.$inferSelect;

const WEEK_MS = 7 * 86_400_000;
/** Longer than any run: a prospect taken before that belongs to a run that stopped. */
const ABANDONED_MS = 3_600_000;

/** Taken, and no draft was stored. */
const withoutDraft = () =>
  sql`coalesce(${schema.linkProspects.outreachSequence}, '[]'::jsonb) = '[]'::jsonb`;

/** Give prospects back that were taken for a draft nobody wrote, and their place in the week. */
export async function releaseProspects(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const { linkProspects } = schema;
  await getDb()
    .update(linkProspects)
    .set({ status: "ready", draftedAt: null, updatedAt: new Date() })
    .where(and(inArray(linkProspects.id, [...ids]), withoutDraft()));
}

export async function claimProspects(clientId: string, clientConfig: unknown): Promise<Prospect[]> {
  const { linkProspects } = schema;
  const mine = eq(linkProspects.clientId, clientId);
  return getDb().transaction(async (tx) => {
    const lock = `outreach-drafts:${clientId}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
    const now = new Date();
    await tx
      .update(linkProspects)
      .set({ status: "ready", draftedAt: null })
      .where(
        and(
          mine,
          eq(linkProspects.status, "outreach_queued"),
          isNotNull(linkProspects.referringDomain),
          withoutDraft(),
          lt(linkProspects.draftedAt, new Date(now.getTime() - ABANDONED_MS)),
        ),
      );

    // A person can act on a few good drafts a week. Counted by when a draft was prepared,
    // so a prospect that moves on does not make room for another one.
    const [drafted] = await tx
      .select({ count: sql<number>`COUNT(*)` })
      .from(linkProspects)
      .where(and(mine, gte(linkProspects.draftedAt, new Date(now.getTime() - WEEK_MS))));
    const runLimit = velocityRunLimit(
      Number(drafted?.count ?? 0),
      LINK_VELOCITY.maxLinksPerWeek,
      LINK_VELOCITY.maxEmailsPerDay,
    );
    if (runLimit === 0) return [];

    // Qualified prospects only: a site that was compared with the client's own links, a
    // page of the client it fits, a contact, and no link to the client already.
    const ready = await tx
      .select()
      .from(linkProspects)
      .where(
        and(
          mine,
          eq(linkProspects.status, "ready"),
          isNotNull(linkProspects.referringDomain),
          isNotNull(linkProspects.targetPage),
          isNotNull(linkProspects.contactEmail),
          sql`coalesce(${linkProspects.linkState}, '') NOT IN ('live', 'wrong_target')`,
        ),
      )
      .orderBy(desc(linkProspects.relevanceScore), asc(linkProspects.id))
      // More than will be drafted: some may turn out to be suppressed or already written to.
      .limit(runLimit * 5);

    // The list is read here again: an address can be added after a prospect was found.
    const suppressed = suppressionList(clientConfig);
    const earlier = await tx
      .select({ email: linkProspects.contactEmail })
      .from(linkProspects)
      .where(and(mine, isNotNull(linkProspects.draftedAt)));
    const contacted = new Set(earlier.flatMap(({ email }) => email?.trim().toLowerCase() ?? []));

    const claimed: Prospect[] = [];
    for (const prospect of ready) {
      if (claimed.length >= runLimit) break;
      const address = prospect.contactEmail?.trim().toLowerCase();
      if (!address) continue;
      let reason: string | null = null;
      if (suppressed.covers(prospect.referringDomain, address)) reason = "suppression_list";
      else if (contacted.has(address)) reason = "contact_already_drafted";
      if (reason) {
        await tx
          .update(linkProspects)
          .set({
            status: "suppressed",
            contactEmail: null,
            contactName: null,
            qualification: sql`${linkProspects.qualification} || ${JSON.stringify({ reason })}::jsonb`,
            updatedAt: now,
          })
          .where(eq(linkProspects.id, prospect.id));
        continue;
      }
      contacted.add(address);
      claimed.push(prospect);
    }
    if (claimed.length > 0) {
      const ids = claimed.map(({ id }) => id);
      await tx
        .update(linkProspects)
        .set({ status: "outreach_queued", draftedAt: now, outreachSequence: [], updatedAt: now })
        .where(inArray(linkProspects.id, ids));
    }
    return claimed;
  });
}
