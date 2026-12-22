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
});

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
});

const mockUpdateSet = vi.fn().mockReturnValue({
  where: vi.fn().mockResolvedValue([]),
});
const mockUpdate = vi.fn().mockReturnValue({ set: mockUpdateSet });

const mockLogAction = vi.fn().mockResolvedValue("action-id-123");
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
vi.mock("axios", () => ({ default: Object.assign(axiosRequest, axiosSpies) }));
const fetchSpy = vi.fn().mockRejectedValue(new Error("no network in the plan-executor"));

vi.mock("../../src/core/database/index.js", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            // Plain fn (not a mock) so vi.clearAllMocks() can't drop the impl.
            limit: () => Promise.resolve(mockGaps),
          }),
        }),
      }),
    }),
    update: mockUpdate,
  }),
  schema: { gapAnalyses: {} },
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
    mockLogAction.mockResolvedValue("action-id-123");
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

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: "proposed" });
    expect(mockUpdateSet).not.toHaveBeenCalledWith({ status: "executing" });
  });

  it("leaves the gap 'planned' when no proposal could be recorded", async () => {
    mockLogAction.mockRejectedValue(new Error("db down"));
    const { executeSurpassPlans } = await import("../../src/services/plan-executor.js");

    await executeSurpassPlans(job());

    expect(mockUpdate).not.toHaveBeenCalled();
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
