/* L9_META
 * layer: api
 * role: paid_signal_intake
 * status: active
 */

/** Keeps a paid signal once (ADR-0029). It writes one row and starts nothing. */

import { createHash } from "node:crypto";
import { canonicalJson } from "@quantum-l9/bot-interop";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import type { PaidSignal } from "./contracts.js";

export type Intake = "accepted" | "known" | "conflicting_payload" | "expired";

const at = (seconds: number) => new Date(seconds * 1000);

export async function keepPaidSignal(
  clientId: string,
  signal: PaidSignal,
  now: Date,
): Promise<Intake> {
  const table = schema.paidPerformanceSignals;
  const payloadDigest = createHash("sha256").update(canonicalJson(signal)).digest("hex");

  // By id alone: the id is a digest over the tenant, which the caller has just been
  // checked for, and an operator may have bound that tenant to another client since.
  const kept = async (): Promise<Intake | null> => {
    const [row] = await getDb()
      .select({ payloadDigest: table.payloadDigest })
      .from(table)
      .where(eq(table.signalId, signal.signal_id))
      .limit(1);
    if (!row) return null;
    return row.payloadDigest === payloadDigest ? "known" : "conflicting_payload";
  };

  if (at(signal.expires_at) <= now) return (await kept()) ?? "expired";
  const [added] = await getDb()
    .insert(table)
    .values({
      signalId: signal.signal_id,
      clientId,
      tenantRef: signal.tenant_ref,
      observationRef: signal.observation_ref,
      operationId: signal.operation_id,
      topicRef: signal.topic_ref,
      clicks: signal.clicks,
      conversions: signal.conversions,
      conversionEvidence: signal.conversion_evidence,
      windowStart: at(signal.window_start),
      windowEnd: at(signal.window_end),
      emittedAt: at(signal.emitted_at),
      expiresAt: at(signal.expires_at),
      payloadDigest,
      receivedAt: now,
    })
    .onConflictDoNothing({ target: table.signalId })
    .returning({ signalId: table.signalId });
  if (added) return "accepted";
  const earlier = await kept();
  // Rows are never deleted; if one is, the caller must ask again and not hear a guess.
  if (!earlier) throw new Error(`paid signal ${signal.signal_id} was neither stored nor found`);
  return earlier;
}
