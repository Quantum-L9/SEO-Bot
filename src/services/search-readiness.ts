/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * How far each search-engine submission mechanism is from doing its job, for
 * one client. Read-only: it reads the config, the job registry, the client's
 * capability and the receipts, and calls no search engine.
 *
 * The five states are separate because each can be true without the next. An
 * adapter in the code is not a key, a key is not an enabled job, an enabled job
 * is not a submission, and a submission an engine accepted is not a page it
 * indexed. Nothing here reads an engine's index, so the last state is always
 * `unknown`; it is stated, never inferred from the ones before it.
 */

import {
  createSubmissionAdapters,
  type SearchSubmissionAdapter,
  type SubmissionConfig,
  type SubmissionMechanism,
} from "./search-submission.js";
import type { SubmissionReceiptStore } from "./submission-ledger.js";

export interface MechanismReadiness {
  mechanism: SubmissionMechanism;
  implemented: true;
  configured: { state: boolean; missing: string[] };
  /** Whether the scheduled job would send anything live, and everything that stops it. */
  activated: { state: boolean; blocked_by: ActivationBlock[] };
  /** Live submissions with a receipt. `unknown` when the receipts cannot be read. */
  submitted: { state: boolean | "unknown"; urls: number };
  independently_verified: { state: "unknown"; reason: string };
}

export type ActivationBlock =
  | "not_configured"
  | "job_disabled"
  | "client_capability_off"
  | "dry_run";

export interface SearchReadinessInput {
  clientId: string;
  config: SubmissionConfig;
  jobEnabled: boolean;
  submitCapability: boolean;
  receipts: Pick<SubmissionReceiptStore, "lastSubmittedSignatures"> | null;
}

const NOT_READ_BACK =
  "no engine's index is read back; confirm in Search Console or Bing Webmaster Tools";

async function submittedState(
  { clientId, receipts }: SearchReadinessInput,
  adapter: SearchSubmissionAdapter,
): Promise<MechanismReadiness["submitted"]> {
  if (receipts === null) return { state: "unknown", urls: 0 };
  const sent = await receipts.lastSubmittedSignatures(clientId, adapter.mechanism);
  return { state: sent.size > 0, urls: sent.size };
}

export async function searchReadiness(input: SearchReadinessInput): Promise<MechanismReadiness[]> {
  return Promise.all(
    createSubmissionAdapters(input.config).map(async (adapter): Promise<MechanismReadiness> => {
      const missing = adapter.missingConfiguration();
      const blocks: Array<[ActivationBlock, boolean]> = [
        ["not_configured", missing.length > 0],
        ["job_disabled", !input.jobEnabled],
        ["client_capability_off", !input.submitCapability],
        ["dry_run", input.config.NODE_ENV === "test" || input.config.SEARCH_SUBMISSION_DRY_RUN],
      ];
      const blocked_by = blocks.filter(([, blocked]) => blocked).map(([block]) => block);
      return {
        mechanism: adapter.mechanism,
        implemented: true,
        configured: { state: missing.length === 0, missing },
        activated: { state: blocked_by.length === 0, blocked_by },
        submitted: await submittedState(input, adapter),
        independently_verified: { state: "unknown", reason: NOT_READ_BACK },
      };
    }),
  );
}
