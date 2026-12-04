/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Last-seen certificates for transport check (c), kept as append-only
 * `job_executions` rows (job name TRANSPORT_STATE_JOB), the same table the
 * outcome-report snapshots use. No migration: the table and its `metadata`
 * jsonb column already exist. This module only INSERTs and SELECTs.
 */

import { and, desc, eq } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import type { CertificateObservation, TransportStateStore } from "./transport-checks.js";

export const TRANSPORT_STATE_JOB = "vitals:verify-discoverability:transport";

interface TransportStateMetadata {
  kind: "transport_certificates";
  checkedAt: string;
  certificates: CertificateObservation[];
}

function isObservation(value: unknown): value is CertificateObservation {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return ["host", "fingerprint256", "issuer", "subject", "validTo"].every(
    (key) => typeof v[key] === "string",
  );
}

/** Certificates from one stored row, or null when the row is not a transport snapshot. */
export function certificatesFromMetadata(metadata: unknown): CertificateObservation[] | null {
  if (typeof metadata !== "object" || metadata === null) return null;
  const m = metadata as Partial<TransportStateMetadata>;
  if (m.kind !== "transport_certificates" || !Array.isArray(m.certificates)) return null;
  return m.certificates.filter(isObservation);
}

export class JobExecutionTransportStateStore implements TransportStateStore {
  async lastCertificates(clientId: string): Promise<CertificateObservation[] | null> {
    const [row] = await getDb()
      .select({ metadata: schema.jobExecutions.metadata })
      .from(schema.jobExecutions)
      .where(
        and(
          eq(schema.jobExecutions.jobName, TRANSPORT_STATE_JOB),
          eq(schema.jobExecutions.clientId, clientId),
        ),
      )
      .orderBy(desc(schema.jobExecutions.startedAt))
      .limit(1);
    return row ? certificatesFromMetadata(row.metadata) : null;
  }

  async recordCertificates(
    clientId: string,
    certificates: CertificateObservation[],
    checkedAt: string,
  ): Promise<void> {
    const at = new Date(checkedAt);
    const metadata: TransportStateMetadata = {
      kind: "transport_certificates",
      checkedAt,
      certificates,
    };
    await getDb().insert(schema.jobExecutions).values({
      jobName: TRANSPORT_STATE_JOB,
      clientId,
      status: "completed",
      startedAt: at,
      completedAt: at,
      durationMs: 0,
      metadata,
    });
  }
}

/** Process-local store for tests and dry runs. */
export class MemoryTransportStateStore implements TransportStateStore {
  readonly rows: Array<{ clientId: string; certificates: CertificateObservation[] }> = [];

  async lastCertificates(clientId: string): Promise<CertificateObservation[] | null> {
    const rows = this.rows.filter((row) => row.clientId === clientId);
    return rows.at(-1)?.certificates ?? null;
  }

  async recordCertificates(clientId: string, certificates: CertificateObservation[]) {
    this.rows.push({ clientId, certificates: [...certificates] });
  }
}
