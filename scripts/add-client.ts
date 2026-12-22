/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Add Client Script
 *
 * Usage: pnpm add-client
 * Onboards a new domain into the multi-tenant SEO system.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import readline from "node:readline";
import { bootstrapEnvironment } from "../src/core/boot.js";
import { loadConfig } from "../src/core/config.js";
import { closeDb, getDb, schema } from "../src/core/database/index.js";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q: string): Promise<string> => new Promise((r) => rl.question(q, r));

async function main() {
  // Infisical hydration before configuration is validated.
  await bootstrapEnvironment();
  loadConfig();
  const db = getDb();

  console.log("\n═══════════════════════════════════════════════════════════");
  console.log("  L9 SEO Bot - Add New Client");
  console.log("═══════════════════════════════════════════════════════════\n");

  const name = await ask("Business name: ");
  const domain = await ask("Domain (e.g., safehavenrr.com): ");
  const industry = await ask("Industry (e.g., roofing, insurance, recycling): ");
  const city = await ask("City: ");
  const state = await ask("State (2-letter): ");
  const posthogProjectId = await ask("PostHog Project ID (or press Enter to skip): ");
  const posthogApiKey = await ask("PostHog Project API Key (or press Enter to skip): ");

  console.log("\nTarget Keywords (enter one per line, empty line to finish):");
  const keywords: Array<{ keyword: string; priority: string }> = [];
  while (true) {
    const kw = await ask("  Keyword: ");
    if (!kw) break;
    const priority = (await ask("  Priority (critical/high/medium/low): ")) || "medium";
    keywords.push({ keyword: kw, priority });
  }

  console.log("\nServices offered (enter one per line, empty line to finish):");
  const services: string[] = [];
  while (true) {
    const svc = await ask("  Service: ");
    if (!svc) break;
    services.push(svc);
  }

  // Per-client site target (multi-tenant). Every client is dry-run whatever is
  // entered here: the executor records improvement proposals and writes nothing,
  // because site source is owned and mutated only by Website-Bot (AGENTS §9).
  // The repo and branch only name the target on those proposal records.
  // Per AGENTS.md ("do not use console.log"), new output in this script writes
  // directly to the TTY rather than adding to the existing console.log footprint.
  process.stdout.write(
    "\nSite deployment target (press Enter on any field to keep this client dry-run):\n",
  );
  const sdGithubToken = await ask("  GitHub token (repo:write on the site repo): ");
  const sdWebsiteBotRepo = await ask("  Website repo (e.g. Quantum-L9/Website-Bot): ");
  const sdVercelDeployHook = await ask("  Vercel deploy hook URL: ");
  const sdSourceBranch = (await ask("  Source branch [main]: ")) || "main";

  const siteDeployment = {
    githubToken: sdGithubToken,
    websiteBotRepo: sdWebsiteBotRepo,
    vercelDeployHook: sdVercelDeployHook,
    sourceBranch: sdSourceBranch,
  };
  const siteDeployDryRun = !sdGithubToken || !sdWebsiteBotRepo;
  if (siteDeployDryRun) {
    process.stderr.write(
      "  ⚠️  site_deployment incomplete — this client operates in DRY-RUN (no live writes).\n",
    );
  }

  // Insert client
  const [client] = await db
    .insert(schema.clients)
    .values({
      name,
      domain: domain
        .replace(/^https?:\/\//, "")
        .replace(/^www\./, "")
        .replace(/\/$/, ""),
      industry,
      city: city || null,
      state: state || null,
      posthogProjectId: posthogProjectId || null,
      posthogApiKey: posthogApiKey || null,
      config: {
        targetKeywords: keywords,
        services,
        industry,
        city,
        state,
        site_deployment: siteDeployment,
      },
    })
    .returning();

  console.log(`\n✅ Client added successfully!`);
  console.log(`   ID: ${client.id}`);
  console.log(`   Domain: ${client.domain}`);
  console.log(`   Keywords: ${keywords.length}`);
  console.log(`   Services: ${services.length}`);
  process.stdout.write(
    `   Site deployment: ${siteDeployDryRun ? "DRY-RUN (incomplete)" : sdWebsiteBotRepo}\n`,
  );
  console.log(`\nThe Bot will begin monitoring on the next scheduled cycle.`);

  rl.close();
  await closeDb();
}

try {
  await main();
} catch (error) {
  // Release the prompt so a failed boot (e.g. InfisicalBootError) exits non-zero
  // instead of waiting on stdin.
  rl.close();
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
