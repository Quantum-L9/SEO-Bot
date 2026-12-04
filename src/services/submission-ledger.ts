/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Change-only search submission with durable receipts (campaign 10, lane 2).
 *
 * A URL is submitted to an engine only when it is new or its content signature
 * (sha256 of the verified page body) differs from the last *successful, live*
 * submission of that URL to that engine for that client. Every engine call,
 * including dry runs, skips and failures, appends one receipt. Receipts are
 * append-only: nothing here updates or deletes one. A dry-run receipt never
 * counts as a past submission, so turning dry-run off submits everything that
 * was only ever planned.
 *
 * Callers must pass pages from a passing verification of the same site state;
 * `submitVerifiedSite` enforces that before it reaches this module.
 */

import type {
  SearchSubmissionAdapter,
  SubmissionMechanism,
  SubmissionRequest,
  SubmissionResult,
} from "./search-submission.js";

export interface SignedUrl {
  url: string;
  signature: string;
}

export type ReceiptOutcome =
  | "submitted"
  | "failed"
  | "dry_run"
  | "not_configured"
  | "skipped_unchanged";

export interface SubmissionReceipt {
  clientId: string;
  engine: SubmissionMechanism;
  outcome: ReceiptOutcome;
  dryRun: boolean;
  urls: SignedUrl[];
  responseStatus: number | null;
  error: string | null;
  verification: { contractVersion: string; checkedAt: string; reportStatus: "pass" };
  createdAt: string;
}

/** Durable, append-only receipt storage. */
export interface SubmissionReceiptStore {
  append(receipt: SubmissionReceipt): Promise<void>;
  /** url → signature of the latest receipt with outcome "submitted" and dryRun false. */
  lastSubmittedSignatures(
    clientId: string,
    engine: SubmissionMechanism,
  ): Promise<Map<string, string>>;
}

/** In-process store: tests, and the reference semantics for a durable adapter. */
export class InMemorySubmissionReceiptStore implements SubmissionReceiptStore {
  readonly receipts: SubmissionReceipt[] = [];

  async append(receipt: SubmissionReceipt): Promise<void> {
    this.receipts.push(structuredClone(receipt));
  }

  async lastSubmittedSignatures(
    clientId: string,
    engine: SubmissionMechanism,
  ): Promise<Map<string, string>> {
    const latest = new Map<string, string>();
    for (const r of this.receipts) {
      if (r.clientId !== clientId || r.engine !== engine) continue;
      if (r.outcome !== "submitted" || r.dryRun) continue;
      for (const { url, signature } of r.urls) latest.set(url, signature);
    }
    return latest;
  }
}

export interface ChangeSubmissionInput {
  clientId: string;
  siteUrl: string;
  sitemapUrl: string | null;
  searchConsoleProperty?: string;
  pages: SignedUrl[];
  verification: SubmissionReceipt["verification"];
  maxUrls: number;
  dryRun: boolean;
}

function receiptFrom(
  input: ChangeSubmissionInput,
  engine: SubmissionMechanism,
  urls: SignedUrl[],
  result: SubmissionResult | null,
  now: Date,
): SubmissionReceipt {
  const base = {
    clientId: input.clientId,
    engine,
    // The adapter decides whether it sent anything; config alone does not.
    dryRun: result ? result.status === "dry_run" : input.dryRun,
    urls,
    verification: input.verification,
    createdAt: now.toISOString(),
  };
  if (!result) {
    return { ...base, outcome: "skipped_unchanged", responseStatus: null, error: null };
  }
  const responses = "responses" in result ? result.responses : [];
  const responseStatus = responses.length > 0 ? (responses[responses.length - 1] ?? null) : null;
  const error =
    result.status === "failed"
      ? result.error
      : result.status === "not_configured"
        ? `missing ${result.missing.join(", ")}`
        : null;
  return { ...base, outcome: result.status, responseStatus, error };
}

/** Submits only new or changed URLs to each engine and writes one receipt per engine call. */
export async function submitChangedPages(
  input: ChangeSubmissionInput,
  adapters: SearchSubmissionAdapter[],
  store: SubmissionReceiptStore,
  now: () => Date = () => new Date(),
): Promise<SubmissionReceipt[]> {
  const receipts: SubmissionReceipt[] = [];
  for (const adapter of adapters) {
    const previous = await store.lastSubmittedSignatures(input.clientId, adapter.mechanism);
    const changed = input.pages
      .filter((p) => previous.get(p.url) !== p.signature)
      .slice(0, input.maxUrls);
    let result: SubmissionResult | null = null;
    if (changed.length > 0) {
      const request: SubmissionRequest = {
        siteUrl: input.siteUrl,
        sitemapUrl: input.sitemapUrl,
        urls: changed.map((p) => p.url),
        searchConsoleProperty: input.searchConsoleProperty,
      };
      result = await adapter.submit(request);
    }
    const receipt = receiptFrom(input, adapter.mechanism, changed, result, now());
    await store.append(receipt);
    receipts.push(receipt);
  }
  return receipts;
}

/**
 * The durable store submission uses in production. None is wired until the
 * receipt table is approved (CTO-QUESTION 6), so `serp:submit-for-indexing`
 * refuses to submit and records why: a submission without a durable receipt
 * is not allowed. Tests and a future Drizzle adapter set it here.
 */
let durableStore: SubmissionReceiptStore | null = null;

export function getSubmissionReceiptStore(): SubmissionReceiptStore | null {
  return durableStore;
}

export function setSubmissionReceiptStore(store: SubmissionReceiptStore | null): void {
  durableStore = store;
}
