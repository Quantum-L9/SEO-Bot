// L9_META: layer=source, role=tracked_file, status=active, version=1.0.0
//
// Website-Bot owns the files both bots commit; SEO-Bot carries the same bytes. The parity check
// (validate-interop-parity.mjs) compares this copy with this repository's own manifest, so a change
// made only here passes it. This check compares the copy with Website-Bot's main:
//
//   same     equals Website-Bot's main now;
//   behind   equals what its main held after an earlier merge. That passes: Core's daily binding run
//            (l9-ci-core .l9/binding-defaults.yaml, `vendored`) opens the pull request that updates it;
//   foreign  equals no state of its main: edited here, or merged here first. That fails.
//
//   node scripts/validate-shared-packages.mjs [--owner <git url or path>]
//
// Files are compared as git objects of HEAD, so names, bytes and modes all count. Website-Bot is
// public; no credential is used. A Website-Bot that cannot be read fails: nothing was compared.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

/** The same list as Core's `shared-packages` entry. */
const SHARED = [
  "packages/bot-interop",
  "packages/llm-router",
  "packages/graphiti-memory-client",
  "packages/infisical-config",
  "contracts/BOT_INTEROP_PARITY.json",
  "contracts/WEBSITE_INTELLIGENCE_LOCK.json",
  "contracts/golden",
  "scripts/validate-interop-parity.mjs",
];

const { values } = parseArgs({
  options: {
    owner: { type: "string", default: "https://github.com/Quantum-L9/Website-Bot.git" },
  },
});

const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();

/** The git object `path` is at `commit`, or null where there is none. */
function objectAt(cwd, commit, path) {
  try {
    return git(cwd, "rev-parse", "--verify", "--quiet", `${commit}:${path}`);
  } catch {
    return null;
  }
}

const scratch = mkdtempSync(join(tmpdir(), "shared-packages-"));
try {
  const owner = join(scratch, "website-bot");
  // All of main's history, no file contents: only object ids are compared.
  git(
    scratch,
    "clone",
    "--quiet",
    "--filter=blob:none",
    "--no-checkout",
    "--single-branch",
    "--no-tags",
    "--branch",
    "main",
    values.owner,
    owner,
  );
  const behind = [];
  const foreign = [];
  for (const path of SHARED) {
    const here = objectAt(process.cwd(), "HEAD", path);
    if (here !== null && here === objectAt(owner, "HEAD", path)) continue;
    // --first-parent: what main held after each merge, never a commit that was only on a branch.
    const states = git(owner, "log", "--first-parent", "--format=%H", "HEAD", "--", path);
    const known =
      here !== null && states.split("\n").some((commit) => objectAt(owner, commit, path) === here);
    (known ? behind : foreign).push(path);
  }
  for (const path of behind)
    console.log(`NOTICE   ${path} is behind Website-Bot's main; Core's daily run updates it`);
  for (const path of foreign)
    console.error(`FOREIGN  ${path} is in no state of Website-Bot's main`);
  if (foreign.length > 0) {
    console.error(
      "\nWebsite-Bot owns these files. Merge the change there first, then bring the same bytes here.",
    );
    process.exitCode = 1;
  } else console.log(`OK: ${SHARED.length} shared paths, ${behind.length} behind`);
} catch (error) {
  console.error(`Website-Bot's main could not be read: ${error.stderr || error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
