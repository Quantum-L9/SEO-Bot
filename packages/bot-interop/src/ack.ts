import type { ImprovementRef, WebsiteFactoryHandoffV3 } from "./handoff.js";

export interface SeoBotProbe {
  name: string;
  ok: true;
  detail?: string;
}

/** 1.10.0: what SEO-Bot did with one proposal a handoff names. */
export const IMPROVEMENT_OUTCOMES = [
  /** Recorded as released by this handoff. */
  "stamped",
  /** This same release had recorded it before. */
  "already_stamped",
  /** Another release had recorded it. */
  "released_elsewhere",
  /** Pending, rejected or withdrawn. */
  "not_approved",
  /** Its content is not what was imported. */
  "changed_since_import",
  /** The host reported a preview. */
  "not_production",
  /** Its page is identical to the last production release. */
  "page_unchanged",
  /** It was accepted after this release went live. */
  "accepted_after_release",
  /** No such proposal for this client; another client's proposal answers the same. */
  "unknown",
] as const;
export type ImprovementOutcome = (typeof IMPROVEMENT_OUTCOMES)[number];

export interface ImprovementResult {
  proposal_id: string;
  outcome: ImprovementOutcome;
  detail?: string;
}

export interface SeoBotRegistrationAck {
  schema: "seo-bot.website-factory-registration-ack/v1";
  registered: true;
  maintenance_ready: true;
  client_id: string;
  contract_id: string;
  contract_digest: string;
  release_receipt_id: string;
  verified_repository: string;
  verified_branch: string;
  verified_commit_sha: string;
  probes: SeoBotProbe[];
  acknowledged_at: string;
  /** 1.10.0, additive: one result per proposal the handoff names. */
  improvements?: ImprovementResult[];
}

const SHA40 = /^[a-f0-9]{40}$/;
const SHA64 = /^[a-f0-9]{64}$/;

export function buildSeoBotRegistrationAck(
  contract: WebsiteFactoryHandoffV3,
  probes: SeoBotProbe[],
  acknowledgedAt = new Date().toISOString(),
  improvements?: ImprovementResult[],
): SeoBotRegistrationAck {
  const ack: SeoBotRegistrationAck = {
    schema: "seo-bot.website-factory-registration-ack/v1",
    registered: true,
    maintenance_ready: true,
    client_id: contract.client.id,
    contract_id: contract.contract_id,
    contract_digest: contract.integrity.payload_digest,
    release_receipt_id: contract.proof.receipt_id,
    verified_repository: contract.site.repository.full_name,
    verified_branch: contract.site.repository.branch,
    verified_commit_sha: contract.site.repository.commit_sha,
    probes,
    acknowledged_at: acknowledgedAt,
    ...(improvements ? { improvements } : {}),
  };
  validateSeoBotRegistrationAck(ack);
  if (improvements) assertImprovementResults(improvements, contract.improvement_refs ?? []);
  return ack;
}

function assertImprovementResultShape(value: unknown): asserts value is ImprovementResult[] {
  if (!Array.isArray(value)) throw new Error("improvement results must be a list");
  const ids = new Set<string>();
  for (const result of value as Array<Partial<ImprovementResult> | null>) {
    if (!result?.proposal_id || typeof result.proposal_id !== "string")
      throw new Error("an improvement result names no proposal");
    if (!IMPROVEMENT_OUTCOMES.includes(result.outcome as ImprovementOutcome))
      throw new Error(`improvement ${result.proposal_id} has no known outcome`);
    if (result.detail !== undefined && typeof result.detail !== "string")
      throw new Error(`improvement ${result.proposal_id} detail must be a string`);
    if (ids.has(result.proposal_id))
      throw new Error(`improvement ${result.proposal_id} is answered twice`);
    ids.add(result.proposal_id);
  }
}

/** Every proposal that was sent is answered exactly once, and no other is. */
export function assertImprovementResults(
  value: unknown,
  refs: readonly ImprovementRef[],
): asserts value is ImprovementResult[] {
  assertImprovementResultShape(value);
  const answered = new Set(value.map((result) => result.proposal_id));
  const missing = refs.filter((ref) => !answered.has(ref.proposal_id));
  if (missing.length > 0 || answered.size !== refs.length)
    throw new Error(
      `improvement results do not match the ${refs.length} proposal(s) sent` +
        (missing.length > 0
          ? `; no answer for ${missing.map((r) => r.proposal_id).join(", ")}`
          : ""),
    );
}

export function validateSeoBotRegistrationAck(
  value: unknown,
): asserts value is SeoBotRegistrationAck {
  if (!value || typeof value !== "object")
    throw new Error("registration acknowledgement must be an object");
  const ack = value as Partial<SeoBotRegistrationAck>;
  if (
    ack.schema !== "seo-bot.website-factory-registration-ack/v1" ||
    ack.registered !== true ||
    ack.maintenance_ready !== true ||
    !ack.client_id ||
    !ack.contract_id ||
    !ack.release_receipt_id ||
    !ack.verified_repository ||
    !ack.verified_branch
  ) {
    throw new Error("registration acknowledgement identity is invalid");
  }
  if (!SHA64.test(String(ack.contract_digest)) || !SHA40.test(String(ack.verified_commit_sha))) {
    throw new Error("registration acknowledgement proof is invalid");
  }
  if (Number.isNaN(Date.parse(String(ack.acknowledged_at))))
    throw new Error("registration acknowledgement timestamp is invalid");
  if (
    !Array.isArray(ack.probes) ||
    ack.probes.length < 4 ||
    ack.probes.some((probe) => probe.ok !== true || !probe.name?.trim())
  ) {
    throw new Error("registration acknowledgement probes are incomplete");
  }
  const probeNames = new Set(ack.probes.map((probe) => probe.name));
  if (probeNames.size !== ack.probes.length)
    throw new Error("registration acknowledgement probes must be unique");
  if (ack.improvements !== undefined) assertImprovementResultShape(ack.improvements);
}
