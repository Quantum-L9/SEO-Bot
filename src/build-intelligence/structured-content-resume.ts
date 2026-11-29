/* L9_META
 * layer: module
 * role: build_intelligence_resume
 * status: active
 *
 * Structured-content resume. Each route the producer ACCEPTS is persisted,
 * keyed by the PageContentContract's payload digest plus the route id, so a
 * repeated request for the same contract after a mid-package failure resumes
 * at the first route not yet accepted instead of regenerating (and re-paying
 * for) the routes that already passed. Sealing still requires every route of
 * the package to pass; a resumed route is one that already did.
 *
 * Where it persists: `<cwd>/.l9/build-intelligence/structured-content-resume/
 * <contract payload digest>/<sha256(route id)>.json`, one file per accepted
 * route, written atomically (temp file + rename).
 *
 * When a record is NOT reused (the route is regenerated instead):
 *   - the contract differs (a different payload digest is a different key);
 *   - the record's own digest does not verify, or the file is unreadable;
 *   - the routes accepted before it in this request are not the ones it was
 *     accepted after (its `prior_digest` chain differs), so cross-route
 *     duplicate checks would not have seen the same copy;
 *   - the route's requirement checklist or output contract changed since it
 *     was accepted (`requirements_digest`), or the resume format changed;
 *   - it is older than `RESUME_TTL_MS`.
 * A record that is not reused is deleted at lookup. The whole contract's
 * records are deleted once its package seals. Every package run first sweeps
 * the store for records older than the TTL, so a failed request that is never
 * repeated cannot leave records behind indefinitely.
 */

import { createHash } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { StructuredContentRoute } from "@quantum-l9/bot-interop";
import { z } from "zod";
import type { RouteValidationVerdict } from "./content-validator.js";
import { byCodeUnit } from "./ordering.js";
import { structuredContentRouteSchema } from "./schema-guards.js";

export const STRUCTURED_CONTENT_RESUME_SCHEMA = "l9.seo-bot-structured-content-resume/v1" as const;

/** Accepted routes older than this are regenerated rather than resumed. */
export const RESUME_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const verdictSchema = z
  .object({
    route_id: z.string().min(1),
    contract_passed: z.boolean(),
    seo_blueprint_passed: z.boolean(),
    unsupported_claims: z.array(z.string()),
    failed_requirements: z.array(z.string()),
  })
  .strict();

const acceptedRouteRecordSchema = z
  .object({
    schema: z.literal(STRUCTURED_CONTENT_RESUME_SCHEMA),
    contract_artifact_id: z.string().min(1),
    contract_payload_digest: z.string().min(1),
    route_id: z.string().min(1),
    path: z.string().min(1),
    position: z.number().int().min(0),
    prior_digest: z.string().min(1),
    requirements_digest: z.string().min(1),
    accepted_at: z.string().min(1),
    route: structuredContentRouteSchema,
    verdict: verdictSchema,
    repaired: z.boolean(),
    generation_calls: z.number().int().min(1),
    semantic_validation_calls: z.number().int().min(0),
    schema_failure_count: z.number().int().min(0),
    record_digest: z.string().min(1),
  })
  .strict();

export type AcceptedRouteRecord = z.infer<typeof acceptedRouteRecordSchema>;

/** Everything about an accepted route except the fields the store derives. */
export interface AcceptedRouteInput {
  contract_artifact_id: string;
  contract_payload_digest: string;
  route_id: string;
  path: string;
  position: number;
  prior_digest: string;
  requirements_digest: string;
  route: StructuredContentRoute;
  verdict: RouteValidationVerdict;
  repaired: boolean;
  generation_calls: number;
  semantic_validation_calls: number;
  schema_failure_count: number;
}

/** What a lookup needs to prove a record still describes this request. */
export interface ResumeLookup {
  contract_payload_digest: string;
  route_id: string;
  path: string;
  position: number;
  prior_digest: string;
  requirements_digest: string;
}

/** Why a stored record was not reused; `null` when it was. */
export type ResumeMiss =
  | "absent"
  | "unreadable"
  | "digest_mismatch"
  | "identity_mismatch"
  | "prior_routes_changed"
  | "requirements_changed"
  | "expired";

export interface ResumeLoad {
  record: AcceptedRouteRecord | null;
  miss: ResumeMiss | null;
}

export interface StructuredContentResumeStore {
  /** Look a route up. A record that is not reused is deleted. */
  load(lookup: ResumeLookup, now: Date): ResumeLoad;
  save(input: AcceptedRouteInput, now: Date): AcceptedRouteRecord;
  /** Delete every record of one contract (after its package sealed). */
  clear(contractPayloadDigest: string): void;
  /**
   * Delete every record older than `RESUME_TTL_MS` store-wide, and any
   * contract directory left empty; returns the number deleted. Bounds disk use
   * for contracts whose failed request is never repeated.
   */
  sweepExpired(now: Date): number;
}

/** Digest of the chain of routes accepted before position `n`. */
export function priorDigest(previousRecordDigests: readonly string[]): string {
  return sha256(JSON.stringify(["resume-chain", ...previousRecordDigests]));
}

/** Digest of the rule surface a route was generated and judged against. */
export function requirementsDigest(parts: readonly string[]): string {
  return sha256(JSON.stringify([STRUCTURED_CONTENT_RESUME_SCHEMA, ...parts]));
}

/** JSON with object keys sorted at every depth, so a digest survives re-parsing. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const members = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => byCodeUnit(a, b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value);
}

function recordDigestOf(record: Omit<AcceptedRouteRecord, "record_digest">): string {
  return sha256(canonicalJson(record));
}

let rootOverride: string | undefined;

function defaultRoot(): string {
  return (
    rootOverride ??
    path.join(process.cwd(), ".l9", "build-intelligence", "structured-content-resume")
  );
}

/** Test-only seam: root the default store at `dir` (`undefined` restores it). */
export function _setStructuredContentResumeRootForTests(dir: string | undefined): void {
  rootOverride = dir;
}

/** A digest is used as a directory name only when it is plain hex-like text. */
function safeSegment(value: string): string {
  return /^[A-Za-z0-9:_-]+$/.test(value) ? value.replaceAll(":", "_") : sha256(value);
}

/** The file-backed store. `root` defaults to the production location. */
export function fileStructuredContentResumeStore(root?: string): StructuredContentResumeStore {
  const base = () => root ?? defaultRoot();
  const contractDir = (digest: string) => path.join(base(), safeSegment(digest));
  const routeFile = (digest: string, routeId: string) =>
    path.join(contractDir(digest), `${sha256(routeId)}.json`);

  const inspect = (lookup: ResumeLookup, now: Date): ResumeLoad => {
    let raw: string;
    try {
      raw = readFileSync(routeFile(lookup.contract_payload_digest, lookup.route_id), "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { record: null, miss: code === "ENOENT" ? "absent" : "unreadable" };
    }
    let parsed: AcceptedRouteRecord;
    try {
      const result = acceptedRouteRecordSchema.safeParse(JSON.parse(raw));
      if (!result.success) return { record: null, miss: "unreadable" };
      parsed = result.data;
    } catch {
      return { record: null, miss: "unreadable" };
    }
    const { record_digest, ...body } = parsed;
    if (recordDigestOf(body) !== record_digest) return { record: null, miss: "digest_mismatch" };
    if (
      parsed.contract_payload_digest !== lookup.contract_payload_digest ||
      parsed.route_id !== lookup.route_id ||
      parsed.path !== lookup.path ||
      parsed.position !== lookup.position ||
      parsed.route.route_id !== lookup.route_id ||
      parsed.route.path !== lookup.path
    ) {
      return { record: null, miss: "identity_mismatch" };
    }
    if (parsed.prior_digest !== lookup.prior_digest) {
      return { record: null, miss: "prior_routes_changed" };
    }
    if (parsed.requirements_digest !== lookup.requirements_digest) {
      return { record: null, miss: "requirements_changed" };
    }
    const acceptedAt = Date.parse(parsed.accepted_at);
    if (Number.isNaN(acceptedAt) || now.getTime() - acceptedAt > RESUME_TTL_MS) {
      return { record: null, miss: "expired" };
    }
    return { record: parsed, miss: null };
  };

  return {
    load(lookup, now) {
      const result = inspect(lookup, now);
      // A record that will not be reused is deleted now: a regenerated route
      // writes a fresh one, and nothing else would ever remove it.
      if (result.miss !== null && result.miss !== "absent") {
        rmSync(routeFile(lookup.contract_payload_digest, lookup.route_id), { force: true });
      }
      return result;
    },
    save(input, now) {
      const body: Omit<AcceptedRouteRecord, "record_digest"> = {
        schema: STRUCTURED_CONTENT_RESUME_SCHEMA,
        ...input,
        accepted_at: now.toISOString(),
      };
      const record = acceptedRouteRecordSchema.parse({
        ...body,
        record_digest: recordDigestOf(body),
      });
      const dir = contractDir(input.contract_payload_digest);
      mkdirSync(dir, { recursive: true });
      const file = routeFile(input.contract_payload_digest, input.route_id);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(record));
      renameSync(tmp, file);
      return record;
    },
    clear(contractPayloadDigest) {
      rmSync(contractDir(contractPayloadDigest), { recursive: true, force: true });
    },
    sweepExpired(now) {
      let deleted = 0;
      for (const contract of entriesOf(base())) {
        const dir = path.join(base(), contract);
        for (const name of entriesOf(dir)) {
          const file = path.join(dir, name);
          try {
            if (now.getTime() - statSync(file).mtimeMs > RESUME_TTL_MS) {
              rmSync(file, { force: true });
              deleted += 1;
            }
          } catch {
            // Already gone (another writer cleared it): nothing to delete.
          }
        }
        try {
          rmdirSync(dir);
        } catch {
          // Not empty, or already gone: keep it.
        }
      }
      return deleted;
    },
  };
}

/** Directory entries, or none when the directory does not exist. */
function entriesOf(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
