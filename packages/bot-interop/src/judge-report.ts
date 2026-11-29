/**
 * Shared judge report (Campaign 8, section 10a; operator decision D8).
 *
 * Every LLM judge — Website-Bot's pre-deploy blind judge and visual QA, and
 * SEO-Bot's semantic content judge — reports a critique in this one shape, not
 * a bare verdict. The shape serves the organization's signal invariants:
 * producer and lineage, governing meaning, pertinent evidence and uncertainty
 * (L9-SIGNAL-001), and production, delivery and consumption kept distinct
 * (L9-SIGNAL-003, L9-SIGNAL-004).
 *
 * Types plus a strict, dependency-free runtime validator. No judge is wired to
 * it here; each judge's lane adopts it.
 */

export const JUDGE_REPORT_SCHEMA = "l9.judge-report/v1" as const;

export const JUDGE_IDS = [
  "website-bot.blind-judge",
  "website-bot.visual-qa",
  "seo-bot.semantic-judge",
] as const;
export type JudgeId = (typeof JUDGE_IDS)[number];

export const JUDGE_VERDICTS = ["pass", "fail", "inconclusive", "not_run"] as const;
export type JudgeVerdict = (typeof JUDGE_VERDICTS)[number];

/** How the overall verdict was derived from the trial verdicts. */
export const JUDGE_AGGREGATION_RULES = [
  "single_trial",
  "unanimous",
  "majority",
  "any_fail",
  "other",
] as const;
export type JudgeAggregationRule = (typeof JUDGE_AGGREGATION_RULES)[number];

export const JUDGE_FINDING_SEVERITIES = ["critical", "major", "minor", "info"] as const;
export type JudgeFindingSeverity = (typeof JUDGE_FINDING_SEVERITIES)[number];

/** What a finding points at: the site's content, its template or styling, the spec, or the gate's own rule. */
export const JUDGE_SUGGESTED_DIRECTIONS = ["content", "template", "spec", "gate"] as const;
export type JudgeSuggestedDirection = (typeof JUDGE_SUGGESTED_DIRECTIONS)[number];

export type JudgeSettingValue = string | number | boolean | null;

export interface JudgeReportProducer {
  judge_id: JudgeId;
  model: {
    provider: string;
    model: string;
    /** Sampling and request settings as sent (temperature, top_p, max tokens, ...). */
    settings: Record<string, JudgeSettingValue>;
  };
  /** Version of the rubric or prompt the judge ran. */
  rubric_version: string;
}

export interface JudgedArtifactDigest {
  /** What was judged, e.g. "site_build", "structured_content_package", "screenshot:/:desktop". */
  artifact: string;
  /** sha256, as 64 lower-case hex characters, optionally prefixed "sha256:". */
  digest: string;
}

export interface JudgeReportSubject {
  build_id: string;
  route: string | null;
  viewport: string | null;
  section: string | null;
  artifacts: JudgedArtifactDigest[];
}

export interface JudgeTrialVerdict {
  /** 1-based trial number. */
  trial: number;
  verdict: JudgeVerdict;
}

export interface JudgeReportVerdict {
  overall: JudgeVerdict;
  per_trial: JudgeTrialVerdict[];
  aggregation: {
    rule: JudgeAggregationRule;
    /** How the overall verdict was computed, in words. */
    description: string;
  };
  /** True when trials disagreed. */
  trial_disagreement: boolean;
}

export interface JudgeScreenshotRegion {
  screenshot_digest: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where a finding or pass is. At least one field is present. */
export interface JudgeLocation {
  route?: string;
  section?: string;
  selector?: string;
  screenshot_region?: JudgeScreenshotRegion;
  quoted_span?: string;
}

export interface JudgeFinding {
  finding_id: string;
  /** Trial that produced the finding; one of verdict.per_trial. */
  trial: number;
  /** Criterion or dimension of the rubric. */
  criterion: string;
  location: JudgeLocation | null;
  /** What was observed; empty when the judge gave no evidence. */
  observed: string;
  /** Why the observation fails the criterion. */
  reason: string;
  severity: JudgeFindingSeverity;
  /** The judge's stated confidence in this finding, 0 to 1. */
  confidence: number;
  suggested_direction: JudgeSuggestedDirection;
  /**
   * True exactly when the finding has no location or no evidence. Such a
   * finding is kept as an unsupported opinion: never dropped, never counted as
   * a located defect.
   */
  unsupported_opinion: boolean;
}

export interface JudgeNotAssessed {
  what: string;
  reason: string;
}

export interface JudgePass {
  criterion: string;
  detail: string;
  location?: JudgeLocation;
}

export interface JudgeReportDisposition {
  written_to_evidence: boolean;
  evidence_ref?: string;
  returned_to_caller: boolean;
  shown_to_operator: boolean;
  fed_to_repair: boolean;
  /** Whether anything changed as a result of the report. */
  changed_anything: boolean;
  change_note?: string;
}

export interface JudgeReportV1 {
  schema: typeof JUDGE_REPORT_SCHEMA;
  producer: JudgeReportProducer;
  subject: JudgeReportSubject;
  verdict: JudgeReportVerdict;
  findings: JudgeFinding[];
  not_assessed: JudgeNotAssessed[];
  passes: JudgePass[];
  disposition: JudgeReportDisposition;
}

/* ------------------------------------------------------------------ */
/* Runtime validation                                                 */
/* ------------------------------------------------------------------ */

export type JudgeReportValidation =
  | { ok: true; report: JudgeReportV1 }
  | { ok: false; errors: string[] };

export class JudgeReportInvalidError extends Error {
  readonly code = "JUDGE_REPORT_INVALID";
  constructor(readonly errors: string[]) {
    super(`JUDGE_REPORT_INVALID: ${errors.join("; ")}`);
    this.name = "JudgeReportInvalidError";
  }
}

const DIGEST = /^(?:sha256:)?[0-9a-f]{64}$/;

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class Checker {
  readonly errors: string[] = [];

  fail(path: string, message: string): void {
    this.errors.push(`${path}: ${message}`);
  }

  object(value: unknown, path: string, required: string[], optional: string[] = []): Obj | null {
    if (!isObj(value)) {
      this.fail(path, "must be an object");
      return null;
    }
    for (const key of required) if (!(key in value)) this.fail(`${path}.${key}`, "is required");
    for (const key of Object.keys(value))
      if (!required.includes(key) && !optional.includes(key))
        this.fail(`${path}.${key}`, "is not a known field");
    return value;
  }

  text(value: unknown, path: string, allowEmpty = false): value is string {
    if (typeof value !== "string" || (!allowEmpty && value.trim() === "")) {
      this.fail(path, allowEmpty ? "must be a string" : "must be a non-empty string");
      return false;
    }
    return true;
  }

  nullableText(value: unknown, path: string): void {
    if (value !== null) this.text(value, path);
  }

  bool(value: unknown, path: string): void {
    if (typeof value !== "boolean") this.fail(path, "must be a boolean");
  }

  oneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): value is T {
    if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
      this.fail(path, `must be one of ${allowed.join(", ")}`);
      return false;
    }
    return true;
  }

  array(value: unknown, path: string, minLength = 0): unknown[] {
    if (!Array.isArray(value)) {
      this.fail(path, "must be an array");
      return [];
    }
    if (value.length < minLength) this.fail(path, `must have at least ${minLength} item(s)`);
    return value;
  }

  digest(value: unknown, path: string): void {
    if (typeof value !== "string" || !DIGEST.test(value))
      this.fail(path, "must be a sha256 hex digest");
  }

  nonNegative(value: unknown, path: string): void {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      this.fail(path, "must be a finite number >= 0");
  }
}

function checkLocation(c: Checker, value: unknown, path: string): boolean {
  const fields = ["route", "section", "selector", "screenshot_region", "quoted_span"];
  const location = c.object(value, path, [], fields);
  if (!location) return false;
  const present = fields.filter((key) => key in location);
  if (present.length === 0) c.fail(path, `must name at least one of ${fields.join(", ")}`);
  for (const key of ["route", "section", "selector", "quoted_span"])
    if (key in location) c.text(location[key], `${path}.${key}`);
  if ("screenshot_region" in location) {
    const region = c.object(location.screenshot_region, `${path}.screenshot_region`, [
      "screenshot_digest",
      "x",
      "y",
      "width",
      "height",
    ]);
    if (region) {
      c.digest(region.screenshot_digest, `${path}.screenshot_region.screenshot_digest`);
      for (const key of ["x", "y", "width", "height"])
        c.nonNegative(region[key], `${path}.screenshot_region.${key}`);
    }
  }
  return present.length > 0;
}

const DISPOSITION_FLAGS = [
  "written_to_evidence",
  "returned_to_caller",
  "shown_to_operator",
  "fed_to_repair",
  "changed_anything",
];

const FINDING_FIELDS = [
  "finding_id",
  "trial",
  "criterion",
  "location",
  "observed",
  "reason",
  "severity",
  "confidence",
  "suggested_direction",
  "unsupported_opinion",
];

function isScalarSetting(value: unknown): boolean {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function checkProducer(c: Checker, value: unknown): void {
  const producer = c.object(value, "producer", ["judge_id", "model", "rubric_version"]);
  if (!producer) return;
  c.oneOf(producer.judge_id, JUDGE_IDS, "producer.judge_id");
  c.text(producer.rubric_version, "producer.rubric_version");
  const model = c.object(producer.model, "producer.model", ["provider", "model", "settings"]);
  if (!model) return;
  c.text(model.provider, "producer.model.provider");
  c.text(model.model, "producer.model.model");
  // Settings are open-keyed: any name, scalar values only.
  if (!isObj(model.settings)) {
    c.fail("producer.model.settings", "must be an object");
    return;
  }
  for (const [key, setting] of Object.entries(model.settings))
    if (!isScalarSetting(setting))
      c.fail(`producer.model.settings.${key}`, "must be a string, number, boolean or null");
}

function checkSubject(c: Checker, value: unknown): void {
  const subject = c.object(value, "subject", [
    "build_id",
    "route",
    "viewport",
    "section",
    "artifacts",
  ]);
  if (!subject) return;
  c.text(subject.build_id, "subject.build_id");
  c.nullableText(subject.route, "subject.route");
  c.nullableText(subject.viewport, "subject.viewport");
  c.nullableText(subject.section, "subject.section");
  c.array(subject.artifacts, "subject.artifacts", 1).forEach((entry, index) => {
    const artifact = c.object(entry, `subject.artifacts[${index}]`, ["artifact", "digest"]);
    if (!artifact) return;
    c.text(artifact.artifact, `subject.artifacts[${index}].artifact`);
    c.digest(artifact.digest, `subject.artifacts[${index}].digest`);
  });
}

interface CheckedVerdict {
  overall: JudgeVerdict | null;
  trials: Map<number, JudgeVerdict>;
  disagreement: boolean;
}

function checkTrial(
  c: Checker,
  entry: unknown,
  index: number,
  trials: Map<number, JudgeVerdict>,
): void {
  const path = `verdict.per_trial[${index}]`;
  const trial = c.object(entry, path, ["trial", "verdict"]);
  if (!trial) return;
  const number = trial.trial;
  const valid = typeof number === "number" && Number.isInteger(number) && number >= 1;
  if (!valid) c.fail(`${path}.trial`, "must be an integer >= 1");
  else if (trials.has(number)) c.fail(`${path}.trial`, `trial ${number} is listed twice`);
  if (c.oneOf(trial.verdict, JUDGE_VERDICTS, `${path}.verdict`) && valid)
    trials.set(number, trial.verdict);
}

function checkVerdict(c: Checker, value: unknown): CheckedVerdict {
  const result: CheckedVerdict = { overall: null, trials: new Map(), disagreement: false };
  const verdict = c.object(value, "verdict", [
    "overall",
    "per_trial",
    "aggregation",
    "trial_disagreement",
  ]);
  if (!verdict) return result;
  if (c.oneOf(verdict.overall, JUDGE_VERDICTS, "verdict.overall")) result.overall = verdict.overall;
  c.bool(verdict.trial_disagreement, "verdict.trial_disagreement");
  result.disagreement = verdict.trial_disagreement === true;
  const minTrials = result.overall === "not_run" ? 0 : 1;
  c.array(verdict.per_trial, "verdict.per_trial", minTrials).forEach((entry, index) => {
    checkTrial(c, entry, index, result.trials);
  });
  const aggregation = c.object(verdict.aggregation, "verdict.aggregation", ["rule", "description"]);
  if (aggregation) {
    c.oneOf(aggregation.rule, JUDGE_AGGREGATION_RULES, "verdict.aggregation.rule");
    c.text(aggregation.description, "verdict.aggregation.description");
  }
  return result;
}

function isConfidence(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Checks one finding; returns the trial it belongs to when that trial was reported. */
function checkFinding(
  c: Checker,
  entry: unknown,
  path: string,
  trials: Map<number, JudgeVerdict>,
  ids: Set<string>,
): number | null {
  const finding = c.object(entry, path, FINDING_FIELDS);
  if (!finding) return null;
  if (c.text(finding.finding_id, `${path}.finding_id`)) {
    if (ids.has(finding.finding_id))
      c.fail(`${path}.finding_id`, `${finding.finding_id} is listed twice`);
    ids.add(finding.finding_id);
  }
  c.text(finding.criterion, `${path}.criterion`);
  c.text(finding.reason, `${path}.reason`);
  c.oneOf(finding.severity, JUDGE_FINDING_SEVERITIES, `${path}.severity`);
  c.oneOf(finding.suggested_direction, JUDGE_SUGGESTED_DIRECTIONS, `${path}.suggested_direction`);
  if (!isConfidence(finding.confidence))
    c.fail(`${path}.confidence`, "must be a number from 0 to 1");
  checkOpinionFlag(c, finding, path);
  const trial = finding.trial;
  if (typeof trial === "number" && trials.has(trial)) return trial;
  c.fail(`${path}.trial`, "must name a trial in verdict.per_trial");
  return null;
}

/** unsupported_opinion must be true exactly when the finding lacks a location or evidence. */
function checkOpinionFlag(c: Checker, finding: Obj, path: string): void {
  const located =
    finding.location !== null && checkLocation(c, finding.location, `${path}.location`);
  const evidenced =
    c.text(finding.observed, `${path}.observed`, true) && finding.observed.trim() !== "";
  c.bool(finding.unsupported_opinion, `${path}.unsupported_opinion`);
  if (typeof finding.unsupported_opinion !== "boolean") return;
  const unsupported = !located || !evidenced;
  if (finding.unsupported_opinion === unsupported) return;
  c.fail(
    `${path}.unsupported_opinion`,
    unsupported
      ? "must be true: the finding has no location or no evidence"
      : "must be false: the finding is located and evidenced",
  );
}

function checkNotAssessed(c: Checker, value: unknown): unknown[] {
  const items = c.array(value, "not_assessed");
  items.forEach((entry, index) => {
    const item = c.object(entry, `not_assessed[${index}]`, ["what", "reason"]);
    if (!item) return;
    c.text(item.what, `not_assessed[${index}].what`);
    c.text(item.reason, `not_assessed[${index}].reason`);
  });
  return items;
}

function checkPasses(c: Checker, value: unknown): unknown[] {
  const passes = c.array(value, "passes");
  passes.forEach((entry, index) => {
    const item = c.object(entry, `passes[${index}]`, ["criterion", "detail"], ["location"]);
    if (!item) return;
    c.text(item.criterion, `passes[${index}].criterion`);
    c.text(item.detail, `passes[${index}].detail`);
    if ("location" in item) checkLocation(c, item.location, `passes[${index}].location`);
  });
  return passes;
}

function checkDisposition(c: Checker, value: unknown): void {
  const disposition = c.object(value, "disposition", DISPOSITION_FLAGS, [
    "evidence_ref",
    "change_note",
  ]);
  if (!disposition) return;
  for (const key of DISPOSITION_FLAGS) c.bool(disposition[key], `disposition.${key}`);
  for (const key of ["evidence_ref", "change_note"])
    if (key in disposition) c.text(disposition[key], `disposition.${key}`);
}

/** The report's own rules, applied over the parts checked above. */
function checkReportRules(
  c: Checker,
  verdict: CheckedVerdict,
  counts: { findings: number; passes: number; notAssessed: number },
  findingTrials: Set<number>,
): void {
  const { overall } = verdict;
  if (overall === "fail" && counts.findings === 0)
    c.fail("findings", "a failing report must carry at least one finding (no bare verdict)");
  for (const [trial, trialVerdict] of verdict.trials)
    if (trialVerdict === "fail" && !findingTrials.has(trial))
      c.fail("findings", `failing trial ${trial} has no finding`);
  if (overall === "pass" && counts.passes === 0)
    c.fail("passes", "a passing report must name what was checked and found acceptable");
  if (overall === "inconclusive" && counts.notAssessed === 0 && !verdict.disagreement)
    c.fail(
      "not_assessed",
      "an inconclusive report must say what could not be assessed, or that trials disagreed",
    );
  if (overall === "not_run" && counts.findings > 0)
    c.fail("findings", "a report that did not run carries no findings");
}

/**
 * Validate an untrusted value as a JudgeReportV1. Strict: unknown fields are
 * errors. Beyond shape it enforces the report's rules: a failing report, and
 * each failing trial, carries at least one finding (no bare verdict); a pass
 * names what passed; an inconclusive report says what could not be assessed
 * or that trials disagreed; every finding belongs to a reported trial; and a
 * finding is flagged unsupported_opinion exactly when it has no location or no
 * evidence.
 */
export function validateJudgeReport(value: unknown): JudgeReportValidation {
  const c = new Checker();
  const report = c.object(value, "report", [
    "schema",
    "producer",
    "subject",
    "verdict",
    "findings",
    "not_assessed",
    "passes",
    "disposition",
  ]);
  if (!report) return { ok: false, errors: c.errors };
  if (report.schema !== JUDGE_REPORT_SCHEMA)
    c.fail("report.schema", `must be ${JUDGE_REPORT_SCHEMA}`);
  checkProducer(c, report.producer);
  checkSubject(c, report.subject);
  const verdict = checkVerdict(c, report.verdict);
  const findingTrials = new Set<number>();
  const findingIds = new Set<string>();
  const findings = c.array(report.findings, "findings");
  findings.forEach((entry, index) => {
    const trial = checkFinding(c, entry, `findings[${index}]`, verdict.trials, findingIds);
    if (trial !== null) findingTrials.add(trial);
  });
  const notAssessed = checkNotAssessed(c, report.not_assessed);
  const passes = checkPasses(c, report.passes);
  checkDisposition(c, report.disposition);
  checkReportRules(
    c,
    verdict,
    { findings: findings.length, passes: passes.length, notAssessed: notAssessed.length },
    findingTrials,
  );
  return c.errors.length === 0
    ? { ok: true, report: value as JudgeReportV1 }
    : { ok: false, errors: c.errors };
}

/** Throws JudgeReportInvalidError unless the value is a valid JudgeReportV1. */
export function assertJudgeReport(value: unknown): asserts value is JudgeReportV1 {
  const result = validateJudgeReport(value);
  if (!result.ok) throw new JudgeReportInvalidError(result.errors);
}
