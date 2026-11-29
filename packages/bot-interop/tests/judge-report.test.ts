import assert from "node:assert/strict";
import test from "node:test";
import {
  assertJudgeReport,
  JUDGE_REPORT_SCHEMA,
  type JudgeFinding,
  JudgeReportInvalidError,
  type JudgeReportV1,
  validateJudgeReport,
} from "../src/index.js";

const digest = "a".repeat(64);

function finding(over: Partial<JudgeFinding> = {}): JudgeFinding {
  return {
    finding_id: "f-1",
    trial: 1,
    criterion: "hierarchy",
    location: { route: "/", section: "hero", quoted_span: "Get started today" },
    observed: "The hero heading repeats the business name and carries no offer.",
    reason: "The criterion requires the hero to state the primary offer.",
    severity: "major",
    confidence: 0.7,
    suggested_direction: "content",
    unsupported_opinion: false,
    ...over,
  };
}

function report(over: Partial<JudgeReportV1> = {}): JudgeReportV1 {
  return {
    schema: JUDGE_REPORT_SCHEMA,
    producer: {
      judge_id: "website-bot.blind-judge",
      model: { provider: "deepseek", model: "deepseek-chat", settings: { temperature: 0 } },
      rubric_version: "1.0.0",
    },
    subject: {
      build_id: "build-1",
      route: "/",
      viewport: "desktop",
      section: null,
      artifacts: [{ artifact: "site_build", digest: `sha256:${digest}` }],
    },
    verdict: {
      overall: "fail",
      per_trial: [{ trial: 1, verdict: "fail" }],
      aggregation: { rule: "single_trial", description: "one trial; its verdict is the overall" },
      trial_disagreement: false,
    },
    findings: [finding()],
    not_assessed: [],
    passes: [],
    disposition: {
      written_to_evidence: true,
      evidence_ref: "evidence/judge/blind-judge.json",
      returned_to_caller: true,
      shown_to_operator: false,
      fed_to_repair: false,
      changed_anything: false,
    },
    ...over,
  };
}

function errorsOf(value: unknown): string[] {
  const result = validateJudgeReport(value);
  return result.ok ? [] : result.errors;
}

test("a located, evidenced failing report validates", () => {
  assert.deepEqual(errorsOf(report()), []);
  assert.doesNotThrow(() => assertJudgeReport(report()));
});

test("a bare failing verdict with no findings is rejected", () => {
  const errors = errorsOf(report({ findings: [] }));
  assert.ok(
    errors.some((error) => /no bare verdict/.test(error)),
    errors.join("\n"),
  );
  assert.throws(
    () => assertJudgeReport(report({ findings: [] })),
    (error: unknown) =>
      error instanceof JudgeReportInvalidError && error.code === "JUDGE_REPORT_INVALID",
  );
});

test("a failing trial with no finding is rejected even when another trial has one", () => {
  const two = report({
    verdict: {
      overall: "fail",
      per_trial: [
        { trial: 1, verdict: "fail" },
        { trial: 2, verdict: "fail" },
      ],
      aggregation: { rule: "unanimous", description: "both trials must agree" },
      trial_disagreement: false,
    },
  });
  assert.ok(errorsOf(two).some((error) => /failing trial 2 has no finding/.test(error)));
});

test("an unsupported-opinion finding validates only with its flag set", () => {
  const unlocated = finding({ location: null, unsupported_opinion: true });
  assert.deepEqual(errorsOf(report({ findings: [unlocated] })), []);
  const unflagged = finding({ location: null, unsupported_opinion: false });
  assert.ok(
    errorsOf(report({ findings: [unflagged] })).some((error) => /must be true/.test(error)),
  );
  const noEvidence = finding({ observed: "", unsupported_opinion: false });
  assert.ok(
    errorsOf(report({ findings: [noEvidence] })).some((error) => /must be true/.test(error)),
  );
  assert.deepEqual(
    errorsOf(report({ findings: [finding({ observed: "", unsupported_opinion: true })] })),
    [],
  );
});

test("a located, evidenced finding is not flagged as an unsupported opinion", () => {
  assert.ok(
    errorsOf(report({ findings: [finding({ unsupported_opinion: true })] })).some((error) =>
      /must be false/.test(error),
    ),
  );
});

test("a pass must name what passed; inconclusive must say what was not assessed", () => {
  const pass = report({
    verdict: {
      overall: "pass",
      per_trial: [{ trial: 1, verdict: "pass" }],
      aggregation: { rule: "single_trial", description: "one trial" },
      trial_disagreement: false,
    },
    findings: [],
  });
  assert.ok(errorsOf(pass).some((error) => /what was checked/.test(error)));
  assert.deepEqual(
    errorsOf({
      ...pass,
      passes: [{ criterion: "hierarchy", detail: "the hero states the offer" }],
    }),
    [],
  );
  const inconclusive = report({
    verdict: {
      overall: "inconclusive",
      per_trial: [{ trial: 1, verdict: "inconclusive" }],
      aggregation: { rule: "single_trial", description: "one trial" },
      trial_disagreement: false,
    },
    findings: [],
  });
  assert.ok(errorsOf(inconclusive).some((error) => /could not be assessed/.test(error)));
  assert.deepEqual(
    errorsOf({
      ...inconclusive,
      not_assessed: [{ what: "verdict", reason: "the reply was not valid JSON" }],
    }),
    [],
  );
});

test("strict shape: unknown fields, bad enums and out-of-range confidence are rejected", () => {
  assert.ok(errorsOf({ ...report(), extra: 1 }).some((error) => /not a known field/.test(error)));
  assert.ok(
    errorsOf(report({ findings: [finding({ confidence: 1.5 })] })).some((error) =>
      /from 0 to 1/.test(error),
    ),
  );
  assert.ok(
    errorsOf(report({ findings: [finding({ suggested_direction: "styling" as never })] })).some(
      (error) => /suggested_direction/.test(error),
    ),
  );
  assert.ok(
    errorsOf(report({ findings: [finding({ trial: 3 })] })).some((error) =>
      /must name a trial/.test(error),
    ),
  );
  assert.ok(
    errorsOf(
      report({ subject: { ...report().subject, artifacts: [{ artifact: "x", digest: "nope" }] } }),
    ).some((error) => /sha256/.test(error)),
  );
  assert.deepEqual(errorsOf(null), ["report: must be an object"]);
});

test("a report that did not run needs no trials and carries no findings", () => {
  const notRun = report({
    verdict: {
      overall: "not_run",
      per_trial: [],
      aggregation: { rule: "other", description: "no baseline site; recorded not applicable" },
      trial_disagreement: false,
    },
    findings: [],
    not_assessed: [{ what: "blind comparison", reason: "the client has no existing site" }],
  });
  assert.deepEqual(errorsOf(notRun), []);
});
