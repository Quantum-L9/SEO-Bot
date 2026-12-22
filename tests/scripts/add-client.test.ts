/* L9_META
 * layer: test
 * role: script_contract_test
 * status: active
 */

/**
 * Onboarding asks for a site target, never for a credential that could write to
 * it (AGENTS §9, ADR-0021). The script runs on import, so each case mocks its
 * prompt and database and imports it once.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  prompts: [] as string[],
  answers: {} as Record<string, string>,
  inserted: [] as Array<{ config: Record<string, unknown> }>,
}));

vi.mock("node:readline", () => ({
  default: {
    createInterface: () => ({
      question: (prompt: string, reply: (answer: string) => void) => {
        io.prompts.push(prompt);
        const key = Object.keys(io.answers).find((k) => prompt.includes(k));
        reply(key ? io.answers[key] : "");
      },
      close: () => {},
    }),
  },
}));
vi.mock("../../src/core/boot.js", () => ({ bootstrapEnvironment: async () => {} }));
vi.mock("../../src/core/config.js", () => ({ loadConfig: () => ({}) }));
vi.mock("../../src/core/database/index.js", () => ({
  schema: { clients: {} },
  closeDb: async () => {},
  getDb: () => ({
    insert: () => ({
      values: (row: { config: Record<string, unknown> }) => {
        io.inserted.push(row);
        return { returning: async () => [{ id: "client-1", domain: "acme.com" }] };
      },
    }),
  }),
}));

/** Run the script with these answers and return everything it printed. */
async function onboard(answers: Record<string, string>): Promise<string> {
  io.answers = { "Business name": "Acme", Domain: "acme.com", Industry: "roofing", ...answers };
  const printed: string[] = [];
  const capture = (chunk: unknown) => {
    printed.push(String(chunk));
    return true;
  };
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation(capture),
    vi.spyOn(process.stderr, "write").mockImplementation(capture),
    vi.spyOn(console, "log").mockImplementation(capture),
  ];
  try {
    await import("../../scripts/add-client.js");
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return printed.join("\n");
}

describe("add-client", () => {
  beforeEach(() => {
    vi.resetModules();
    io.prompts = [];
    io.inserted = [];
  });

  it("asks for a repo and branch, and for no site write token or deploy hook", async () => {
    await onboard({ "Website repo": "Quantum-L9/acme-site", "Source branch": "release" });

    const prompts = io.prompts.join("\n");
    expect(prompts).toContain("Website repo");
    expect(prompts).toContain("Source branch");
    expect(prompts).not.toMatch(/github token|repo:write|deploy hook/i);
    expect(io.inserted).toHaveLength(1);
    expect(io.inserted[0].config.site_deployment).toEqual({
      websiteBotRepo: "Quantum-L9/acme-site",
      sourceBranch: "release",
    });
  });

  it.each([
    ["a repo is given", { "Website repo": "Quantum-L9/acme-site" }, "target: Quantum-L9/acme-site"],
    ["no repo is given", {}, "target: none"],
  ])("reports the client as dry-run when %s", async (_label, answers, target) => {
    const output = await onboard(answers);
    expect(output).toContain("Site deployment: DRY-RUN");
    expect(output).toContain(target);
  });
});
