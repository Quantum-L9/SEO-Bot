import { createHash } from "node:crypto";
import { canonicalJson, isRoutePath, isUtcInstant } from "./handoff.js";

/**
 * An improvement SEO-Bot proposed and an operator accepted, as Website-Bot
 * imports it. Added in 1.10.0.
 *
 * It is a record to read, never an instruction to run: the operator changes the
 * site specification, and the compiler realizes that. `untrusted_text` was
 * written by a model or taken from the web. It is shown as text, never rendered
 * as markup, executed, or passed to a model as an instruction.
 *
 * Every field comes from SEO-Bot's stored row, so SEO-Bot can rebuild the digest
 * when a release names the proposal and see whether it changed since the import.
 */
export const IMPROVEMENT_PROPOSAL_SCHEMA = "l9.improvement-proposal/v1" as const;

export interface ImprovementProposalV1 {
  schema: typeof IMPROVEMENT_PROPOSAL_SCHEMA;
  /** SEO-Bot's id of the proposal (UUID). */
  proposal_id: string;
  /** The client id both bots use, not SEO-Bot's database id. */
  client_id: string;
  /**
   * Bare host of the site it is for, without `www.`. One client can have several
   * sites; a release ships only the proposals of its own.
   */
  site: string;
  action: string;
  module: string;
  proposed_at: string;
  target: {
    /** Route path as in `release.routes[].path`. */
    page?: string;
    keyword?: string;
  };
  untrusted_text: {
    description: string;
    rationale: string;
    proposed_value?: string;
    selected_option?: string;
    /** Names of the fields above that were cut to their limit. */
    truncated: string[];
  };
  evidence_refs: Array<{ kind: string; id: string; observed_at: string }>;
  approval: { approved_by: string; approved_at: string };
  integrity: { algorithm: "sha256"; payload_digest: string };
}

export type ImprovementProposalPayload = Omit<ImprovementProposalV1, "integrity">;

/** The most characters each text may hold. */
export const IMPROVEMENT_TEXT_LIMITS = {
  description: 2_000,
  rationale: 2_000,
  proposed_value: 4_000,
  selected_option: 200,
} as const;

const LIMITS = {
  client_id: 200,
  site: 253,
  action: 100,
  module: 50,
  page: 2_048,
  keyword: 500,
  approved_by: 200,
  evidence_refs: 20,
  evidence_kind: 50,
  evidence_id: 200,
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;
/** Lower case, punycode, at least two labels, no `www.` twin. */
const SITE_HOST = /^(?!www\.)[a-z0-9_-]+(\.[a-z0-9_-]+)+$/;
/**
 * What untrusted text may not hold: control characters except tab and newline
 * (they can drive a terminal), lone surrogates, and the bidirectional controls
 * that make text read differently from what it says.
 */
const UNSAFE_TEXT = /(?![\t\n])[\p{Cc}\p{Cs}\u202A-\u202E\u2066-\u2069]/gu;

/** `text` without unsafe characters, cut to `max` UTF-16 units on a whole character. */
export function boundedUntrustedText(
  text: string,
  max: number,
): { text: string; truncated: boolean } {
  const safe = text.replace(/\r\n?/g, "\n").replace(UNSAFE_TEXT, "");
  if (safe.length <= max) return { text: safe, truncated: false };
  let cut = "";
  for (const character of safe) {
    if (cut.length + character.length > max) break;
    cut += character;
  }
  return { text: cut, truncated: true };
}

export function digestImprovementProposal(payload: ImprovementProposalPayload): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

export function sealImprovementProposal(
  payload: ImprovementProposalPayload,
): ImprovementProposalV1 {
  const proposal: ImprovementProposalV1 = {
    ...payload,
    integrity: { algorithm: "sha256", payload_digest: digestImprovementProposal(payload) },
  };
  assertImprovementProposalV1(proposal);
  return proposal;
}

function fail(message: string): never {
  throw new Error(`improvement proposal: ${message}`);
}

function requireText(value: unknown, field: string, max: number): asserts value is string {
  if (typeof value !== "string" || !value.trim()) fail(`${field} must be a non-empty string`);
  requireSafe(value, field, max);
}

function requireSafe(value: string, field: string, max: number): void {
  if (value.length > max) fail(`${field} is longer than ${max} characters`);
  if (value.search(UNSAFE_TEXT) !== -1) fail(`${field} holds a control character`);
}

function requireInstant(value: unknown, field: string): void {
  if (!isUtcInstant(value)) fail(`${field} must be a UTC ISO timestamp`);
}

/** Unknown fields are refused: the shape is closed, so nothing unread is ever sealed. */
function requireFields(value: unknown, field: string, known: readonly string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(`${field} must be an object`);
  for (const key of Object.keys(value as object))
    if (!known.includes(key)) fail(`${field} has an unknown field ${key}`);
}

function assertUntrustedText(value: ImprovementProposalV1["untrusted_text"]): void {
  const names = Object.keys(IMPROVEMENT_TEXT_LIMITS) as Array<keyof typeof IMPROVEMENT_TEXT_LIMITS>;
  requireFields(value, "untrusted_text", [...names, "truncated"]);
  for (const name of names) {
    const text = value[name];
    if (text === undefined && name !== "description" && name !== "rationale") continue;
    if (typeof text !== "string") fail(`untrusted_text.${name} must be a string`);
    requireSafe(text, `untrusted_text.${name}`, IMPROVEMENT_TEXT_LIMITS[name]);
  }
  const { truncated } = value;
  if (
    !Array.isArray(truncated) ||
    new Set(truncated).size !== truncated.length ||
    truncated.some((name) => value[name as keyof typeof IMPROVEMENT_TEXT_LIMITS] === undefined) ||
    truncated.some((name) => !(names as string[]).includes(name))
  )
    fail("untrusted_text.truncated must name each shortened field once");
}

export function assertImprovementProposalV1(
  value: unknown,
): asserts value is ImprovementProposalV1 {
  requireFields(value, "document", [
    "schema",
    "proposal_id",
    "client_id",
    "site",
    "action",
    "module",
    "proposed_at",
    "target",
    "untrusted_text",
    "evidence_refs",
    "approval",
    "integrity",
  ]);
  const proposal = value as ImprovementProposalV1;
  if (proposal.schema !== IMPROVEMENT_PROPOSAL_SCHEMA)
    fail(`schema must be ${IMPROVEMENT_PROPOSAL_SCHEMA}`);
  if (!UUID.test(String(proposal.proposal_id))) fail("proposal_id must be a lowercase UUID");
  requireText(proposal.client_id, "client_id", LIMITS.client_id);
  requireText(proposal.site, "site", LIMITS.site);
  if (!SITE_HOST.test(proposal.site)) fail("site must be a bare lowercase host without www.");
  requireText(proposal.action, "action", LIMITS.action);
  requireText(proposal.module, "module", LIMITS.module);
  requireInstant(proposal.proposed_at, "proposed_at");

  requireFields(proposal.target, "target", ["page", "keyword"]);
  const { page, keyword } = proposal.target;
  if (page !== undefined && (!isRoutePath(page) || page.length > LIMITS.page))
    fail("target.page must be a route path");
  if (keyword !== undefined) requireText(keyword, "target.keyword", LIMITS.keyword);

  assertUntrustedText(proposal.untrusted_text);

  if (
    !Array.isArray(proposal.evidence_refs) ||
    proposal.evidence_refs.length > LIMITS.evidence_refs
  )
    fail(`evidence_refs must be a list of at most ${LIMITS.evidence_refs}`);
  for (const ref of proposal.evidence_refs) {
    requireFields(ref, "evidence_refs[]", ["kind", "id", "observed_at"]);
    requireText(ref.kind, "evidence_refs[].kind", LIMITS.evidence_kind);
    requireText(ref.id, "evidence_refs[].id", LIMITS.evidence_id);
    requireInstant(ref.observed_at, "evidence_refs[].observed_at");
  }

  requireFields(proposal.approval, "approval", ["approved_by", "approved_at"]);
  requireText(proposal.approval.approved_by, "approval.approved_by", LIMITS.approved_by);
  requireInstant(proposal.approval.approved_at, "approval.approved_at");

  requireFields(proposal.integrity, "integrity", ["algorithm", "payload_digest"]);
  const { integrity, ...payload } = proposal;
  if (integrity.algorithm !== "sha256" || !SHA256.test(String(integrity.payload_digest)))
    fail("integrity envelope is invalid");
  if (digestImprovementProposal(payload) !== integrity.payload_digest)
    fail("payload digest mismatch");
}
