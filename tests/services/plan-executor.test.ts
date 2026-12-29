/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * GAP-07 enforcement: executeSurpassPlans unit tests.
 *
 * The executor records each autonomous surpass action as a PROPOSAL through the
 * execution policy and applies nothing. These tests pin both halves: the record
 * is created (and is not reported as auto-executed), and no write, deploy
 * trigger or dispatch leaves the process — for a configured tenant too.
 */

import type { Job } from "bullmq";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockGap {
  id: string;
  clientId: string;
  keyword: string;
  clientUrl: string;
  competitorUrl: string;
  surpassPlan: Array<{
    priority: number;
    action: string;
    effort: string;
    impact: string;
    autonomous: boolean;
    status: string;
  }>;
  status: string;
  generatedAt: Date;
}

// Mutable gap fixture — each test sets what the "planned" query returns.
let mockGaps: MockGap[] = [];

const metaTitleGap = () => ({
  id: "gap-1",
  clientId: "client-1",
  keyword: "roofing austin tx",
  clientUrl: "https://test.com/services/",
  competitorUrl: "https://comp.com/services/",
  surpassPlan: [
    {
      priority: 1,
      action: 'Update meta title: "Best Roofer Austin TX"',
      effort: "low",
      impact: "high",
      autonomous: true,
      status: "pending",
    },
  ],
  status: "planned",
  generatedAt: new Date("2026-12-01T09:00:00.000Z"),
});

const twoActionGap = () => {
  const gap = metaTitleGap();
  gap.surpassPlan.push({
    priority: 2,
    action: 'Update meta description: "Licensed roofers in Austin"',
    effort: "low",
    impact: "medium",
    autonomous: true,
    status: "pending",
  });
  return gap;
};

const faqGap = () => ({
  id: "gap-faq",
  clientId: "client-1",
  keyword: "what does supplemental insurance cover",
  clientUrl: "https://test.com/faq/",
  competitorUrl: "https://comp.com/faq/",
  surpassPlan: [
    {
      priority: 1,
      action: "Add FAQ content answering common questions",
      effort: "low",
      impact: "high",
      autonomous: true,
      status: "pending",
    },
  ],
  status: "planned",
  generatedAt: new Date("2026-12-01T09:00:00.000Z"),
});

/** The committed action_log: one row per proposal that survived its transaction. */
let actionLog: Array<{ action: string; triggeredBy: string }> = [];
/** Fail this many transactions at commit time, as a worker lost before it would. */
let failCommits = 0;

/**
 * A transaction handle that stages its writes. `transaction` applies them only
 * when the callback resolves, so a throw rolls everything back like Postgres.
 */
interface FakeTx {
  rows: typeof actionLog;
  claimed: MockGap[];
  update: () => unknown;
}
const transaction = async (run: (tx: FakeTx) => Promise<unknown>) => {
  // Each gap is claimed by its own transaction, in the order the job reads them.
  const gap = mockGaps[txCount++ % mockGaps.length];
  const tx: FakeTx = {
    rows: [],
    claimed: [],
    update: () => ({
      set: (values: { status: string }) => ({
        where: () => ({
          returning: async () => {
            if (gap.status !== "planned") return [];
            tx.claimed.push({ ...gap, status: values.status });
            return [{ id: gap.id }];
          },
        }),
      }),
    }),
  };
  const result = await run(tx);
  if (failCommits > 0) {
    failCommits -= 1;
    throw new Error("connection lost before commit");
  }
  actionLog.push(...tx.rows);
  for (const claimed of tx.claimed) gap.status = claimed.status;
  return result;
};
let txCount = 0;

const stageRecord = async (
  proposal: { action: string; triggeredBy: string },
  _decision: { execute: boolean },
  tx: FakeTx,
) => {
  tx.rows.push(proposal);
  return "action-id-123";
};
const mockLogAction = vi.fn(stageRecord);
const mockEvaluate = vi
  .fn()
  .mockReturnValue({ execute: true, reason: "auto", requiresApproval: false });
const mockCreateProposal = vi.fn().mockImplementation((p) => p);

// Every outbound transport the retired write path could have used. The real
// site-deployment module is loaded (not mocked), so a write reintroduced there
// would reach one of these spies.
const { axiosSpies, axiosRequest } = vi.hoisted(() => {
  const axiosRequest = vi.fn();
  return {
    axiosRequest,
    axiosSpies: {
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
      request: axiosRequest,
    },
  };
});
vi.mock("axios", async () => {
  const { withProps } = await import("../support/with-props.js");
  return { default: withProps(axiosRequest, axiosSpies) };
});
const fetchSpy = vi.fn().mockRejectedValue(new Error("no network in the plan-executor"));

vi.mock("../../src/core/database/index.js", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            // Plain fn (not a mock) so vi.clearAllMocks() can't drop the impl.
            limit: async () => {
              txCount = 0;
              return mockGaps.filter((gap) => gap.status === "planned");
            },
          }),
        }),
      }),
    }),
    transaction,
  }),
  schema: { gapAnalyses: {} },
}));

vi.mock("../../src/intelligence/earlier-failures.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/intelligence/earlier-failures.js")>()),
  loadEarlierFailures: async () => [],
}));

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));

vi.mock("../../src/core/execution-policy.js", () => ({
  evaluateExecution: mockEvaluate,
  createProposal: mockCreateProposal,
  logAction: mockLogAction,
}));

const job = (extra: Record<string, unknown> = {}) =>
  ({ data: { clientId: "client-1", clientDomain: "test.com", ...extra } }) as unknown as Job;

/** A tenant that the retired path would have written to live. */
const liveClientConfig = {
  site_deployment: {
    githubToken: "ghp_client1",
    websiteBotRepo: "Quantum-L9/client1-site",
    vercelDeployHook: "https://hook.vercel/client1",
    sourceBranch: "release",
  },
};

const canonicalV2ClientConfig = {
  site_deployment: {
    schemaVersion: "2.0",
    status: "ready",
    githubCredentialRef: "env://GITHUB_TOKEN",
    vercelDeployHookRef: "env://VERCEL_DEPLOY_HOOK",
    websiteBotRepo: "Quantum-L9/client1-site",
    sourceBranch: "main",
    verifiedCommitSha: "a".repeat(40),
    sourceDigest: "b".repeat(64),
    contractId: `client:build:${"a".repeat(40)}`,
    contractDigest: "c".repeat(64),
    verifiedAt: "2026-07-20T12:01:00.000Z",
    managedManifestPath: ".l9/generated-manifest.json",
    editableRoot: "src/pages",
    pagePathStrategy: "directory-index-astro",
  },
};

function expectNoOutboundRequest() {
  expect(fetchSpy).not.toHaveBeenCalled();
  for (const [method, spy] of Object.entries(axiosSpies)) {
    expect(spy, `axios.${method}`).not.toHaveBeenCalled();
  }
}

describe("executeSurpassPlans — GAP-07 (proposal records only)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLogAction.mockReset().mockImplementation(stageRecord);
    actionLog = [];
    failCommits = 0;
    mockGaps = [metaTitleGap()];
    vi.stubGlobal("fetch", fetchSpy);
    // Remove the test-env kill switches so nothing but the code itself stands
    // between a configured tenant and a write.
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SITE_DEPLOY_DRY_RUN", "false");
    vi.stubEnv("GITHUB_TOKEN", "ghp_env");
    vi.stubEnv("VERCEL_DEPLOY_HOOK", "https://hook.vercel/env");
    vi.stubEnv("WEBSITE_BOT_REPO", "Quantum-L9/Website-Bot");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("records a meta_title_update proposal carrying its target and proposed value", async () => {
    const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

    await executeSurpassPlans(job({ clientConfig: liveClientConfig }));

    expect(mockCreateProposal).toHaveBeenCalledTimes(1);
    expect(mockCreateProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: "client-1",
        module: "serp-intelligence",
        action: "meta_title_update",
        description: 'Update meta title: "Best Roofer Austin TX"',
        triggeredBy: "gap-analysis:roofing austin tx",
        metadata: {
          proposalOnly: true,
          keyword: "roofing austin tx",
          clientUrl: "https://test.com/services/",
          targetRepo: "Quantum-L9/client1-site",
          sourceBranch: "release",
          targetPath: "src/pages/services/index.astro",
          proposedValue: "Best Roofer Austin TX",
          gapAnalysisId: "gap-1",
          gapAnalysedAt: "2026-12-01T09:00:00.000Z",
        },
      }),
    );
  });

  it("logs the proposal as awaiting the operator, never as auto-executed", async () => {
    const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

    await executeSurpassPlans(job());

    expect(mockLogAction).toHaveBeenCalledTimes(1);
    const [proposal, decision] = mockLogAction.mock.calls[0];
    expect(proposal).toMatchObject({ action: "meta_title_update" });
    // logAction stores `execute: false` as status 'pending_approval'.
    expect(decision).toMatchObject({ execute: false, requiresApproval: true });
    // The auto-execute policy is not consulted: nothing here can execute.
    expect(mockEvaluate).not.toHaveBeenCalled();
  });

  it("marks the gap 'proposed' once its proposals are recorded", async () => {
    const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

    await executeSurpassPlans(job());

    expect(mockGaps[0].status).toBe("proposed");
    expect(actionLog.map((row) => row.action)).toEqual(["meta_title_update"]);
  });

  describe("a gap and its proposals commit together (F-228-1, F-228-2)", () => {
    const actions = () => actionLog.map((row) => row.action);

    it("keeps the gap 'planned' and fails the job when one of two inserts fails", async () => {
      mockGaps = [twoActionGap()];
      mockLogAction.mockImplementationOnce(stageRecord).mockRejectedValueOnce(new Error("db down"));
      const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

      await expect(executeSurpassPlans(job())).rejects.toThrow(/1 of 1 gap.*db down/);
      expect(mockGaps[0].status).toBe("planned");
      expect(actions()).toEqual([]);

      // The next run records the whole gap, once.
      await executeSurpassPlans(job());
      expect(mockGaps[0].status).toBe("proposed");
      expect(actions()).toEqual(["meta_title_update", "meta_description_update"]);
    });

    it("leaves one row per action after a run that was lost before its commit", async () => {
      mockGaps = [twoActionGap()];
      failCommits = 1;
      const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

      await expect(executeSurpassPlans(job())).rejects.toThrow(/connection lost before commit/);
      await executeSurpassPlans(job());

      expect(actions()).toEqual(["meta_title_update", "meta_description_update"]);
    });

    it("records nothing for a gap another run claimed after this one read it", async () => {
      const gap = metaTitleGap();
      mockGaps = [gap];
      const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");
      const run = executeSurpassPlans(job());
      gap.status = "proposed";
      // The read happens on the first tick, before the claim is attempted.
      await run;

      expect(actions()).toEqual([]);
    });

    it("still records the other gaps, then fails the job", async () => {
      mockGaps = [metaTitleGap(), faqGap()];
      mockLogAction.mockRejectedValueOnce(new Error("db down"));
      const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

      await expect(executeSurpassPlans(job())).rejects.toThrow(/1 of 2 gap/);
      expect(mockGaps.map((gap) => gap.status)).toEqual(["planned", "proposed"]);
      expect(actions()).toEqual(["faq_content_update"]);
    });
  });

  // action_log.estimated_impact is varchar(20) and the plan is unvalidated LLM JSON.
  it.each([
    ["high", "high"],
    ["High - closes the content gap against the top result", "high"],
    ["Medium", "medium"],
    ["Substantial improvement in rankings expected", undefined],
    [undefined, undefined],
  ])("stores impact %j as %j", async (impact, stored) => {
    const gap = metaTitleGap();
    gap.surpassPlan[0].impact = impact as string;
    mockGaps = [gap];
    const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

    await executeSurpassPlans(job());

    const [proposal] = mockCreateProposal.mock.calls[0];
    expect(proposal.estimatedImpact).toBe(stored);
    expect(proposal.rationale).toContain(`Impact: ${impact}`);
  });

  it.each([
    ["no client config", undefined],
    ["a client config that names no repository", { site_deployment: { sourceBranch: "release" } }],
  ])("names the env target on the proposal with %s", async (_label, clientConfig) => {
    vi.stubEnv("WEBSITE_BOT_REPO", "Quantum-L9/env-repo");
    vi.stubEnv("SITE_SOURCE_BRANCH", "env-branch");
    const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

    await executeSurpassPlans(job({ clientConfig }));

    expect(mockCreateProposal.mock.calls[0][0].metadata).toMatchObject({
      targetRepo: "Quantum-L9/env-repo",
      sourceBranch: "env-branch",
    });
  });

  // The retired behavior: a configured tenant used to get a live GitHub Contents
  // PUT and a Vercel deploy. It now gets a record and nothing else.
  it.each([
    ["raw-token tenant config", liveClientConfig],
    ["canonical v2 'ready' tenant config", canonicalV2ClientConfig],
    ["no tenant config (env target)", undefined],
  ])(
    "creates a proposal and makes NO write, deploy or dispatch — %s",
    async (_label, clientConfig) => {
      mockGaps = [metaTitleGap(), faqGap()];
      const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

      await executeSurpassPlans(job({ clientConfig }));

      expect(mockLogAction).toHaveBeenCalledTimes(2);
      for (const [, decision] of mockLogAction.mock.calls) {
        expect(decision.execute).toBe(false);
      }
      expectNoOutboundRequest();
    },
  );

  it("records a faq_content_update proposal without inventing a value", async () => {
    mockGaps = [faqGap()];
    const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

    await executeSurpassPlans(job());

    expect(mockCreateProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "faq_content_update",
        metadata: expect.objectContaining({ proposalOnly: true, proposedValue: null }),
      }),
    );
    expectNoOutboundRequest();
  });

  it("exposes no apply/deploy/dispatch entry point from the site-deployment module", async () => {
    const siteDeployment = await import("../../src/services/site-deployment.js");
    expect(Object.keys(siteDeployment).sort()).toEqual([
      "siteConfigFromClient",
      "siteConfigFromEnv",
    ]);
  });
});

describe("inferActionType", () => {
  it("files an instruction by what it asks for, not by the page it names", async () => {
    const { inferActionType } = await import("../../src/services/plan-executor.js");
    for (const text of [
      "Add an internal link to the content page",
      "Build 3 contextual internal links from the FAQ to /pricing",
      "- Include internal links to the schema guide",
    ])
      expect(inferActionType(text), text).toBe("internal_link_add");
    expect(inferActionType("Rewrite the content and add internal links")).toBe(
      "page_content_rewrite",
    );
    expect(inferActionType("Add internal links and rewrite the page content")).toBe(
      "page_content_rewrite",
    );
    expect(inferActionType("Add a meta title that mentions internal links")).toBe(
      "meta_title_update",
    );
    expect(inferActionType("Add FAQ content and internal links")).toBe("faq_content_update");
    expect(inferActionType("Review internal link depth")).toBe("internal_link_add");
  });
});
