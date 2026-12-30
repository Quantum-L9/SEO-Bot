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
// Website-Bot may be private, and CI holds no credential for it. When it cannot be read, the copy is
// compared with contracts/SHARED_PACKAGES_LOCK.json: the commit of Website-Bot's main the copy was
// last compared with, and the git object each path had there. Any difference fails. The lock proves
// that nothing changed since, not that its commit is right: Core's daily run, which can read
// Website-Bot, blocks and reports a copy its main never held.
//
//   node scripts/validate-shared-packages.mjs [--owner <git url or path>]
//   node scripts/validate-shared-packages.mjs --write   # after a newer copy is committed; needs
//                                                       # an account that can read Website-Bot
//
// Files are compared as git objects of HEAD, so names, bytes and modes all count.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const LOCK = "contracts/SHARED_PACKAGES_LOCK.json";

const { values } = parseArgs({
  options: {
    owner: { type: "string", default: "https://github.com/Quantum-L9/Website-Bot.git" },
    write: { type: "boolean", default: false },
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

/** Website-Bot's main in a scratch clone: all its history, no file contents. Null: not readable. */
function cloneOwner(scratch) {
  const owner = join(scratch, "website-bot");
  const options = [
    "--quiet",
    "--filter=blob:none",
    "--no-checkout",
    "--single-branch",
    "--no-tags",
  ];
  try {
    git(scratch, "clone", ...options, "--branch", "main", values.owner, owner);
    return owner;
  } catch (error) {
    console.log(`NOTICE   Website-Bot's main could not be read: ${error.stderr || error.message}`);
    return null;
  }
}

/** The git object each shared path is in this repository's HEAD. */
const held = () => new Map(SHARED.map((path) => [path, objectAt(process.cwd(), "HEAD", path)]));

/** The lock, or null where there is none that names every shared path. */
function readLock() {
  try {
    const { commit, objects } = JSON.parse(readFileSync(LOCK, "utf8"));
    const complete = SHARED.every((path) => /^[0-9a-f]{40}$/.test(objects[path]));
    return /^[0-9a-f]{40}$/.test(commit) && complete ? { commit, objects } : null;
  } catch {
    return null;
  }
}

const differing = (lock) => [...held()].filter(([path, here]) => here !== lock?.objects[path]);

function compareWithOwner(owner) {
  const behind = [];
  const foreign = [];
  for (const [path, here] of held()) {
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
    return false;
  }
  if (!values.write && differing(readLock()).length > 0)
    console.log(`NOTICE   ${LOCK} does not match this copy: run this script with --write`);
  console.log(`OK: ${SHARED.length} shared paths, ${behind.length} behind`);
  return true;
}

function compareWithLock() {
  const lock = readLock();
  if (lock === null) {
    console.error(`${LOCK} is missing or incomplete: nothing was compared`);
    return false;
  }
  const changed = differing(lock);
  for (const [path] of changed)
    console.error(`CHANGED  ${path} is not what ${LOCK} records for ${lock.commit.slice(0, 12)}`);
  if (changed.length > 0) {
    console.error(
      "\nWebsite-Bot owns these files. If its main holds this copy, run this script with --write " +
        "from an account that can read it, and commit the lock.",
    );
    return false;
  }
  console.log(`OK: ${SHARED.length} shared paths as locked at Website-Bot ${lock.commit}`);
  return true;
}

/** The newest commit of main that held every path as this copy does. */
function lockedCommit(owner) {
  const here = [...held()];
  const states = git(owner, "log", "--first-parent", "--format=%H", "HEAD", "--", ...SHARED);
  const commit = states
    .split("\n")
    .find((state) => here.every(([path, object]) => objectAt(owner, state, path) === object));
  if (!commit) throw new Error("no single commit of Website-Bot's main holds all shared paths so");
  return commit;
}

const scratch = mkdtempSync(join(tmpdir(), "shared-packages-"));
try {
  const owner = cloneOwner(scratch);
  if (values.write) {
    if (owner === null || !compareWithOwner(owner)) throw new Error(`${LOCK} was not written`);
    const lock = { commit: lockedCommit(owner), objects: Object.fromEntries(held()) };
    writeFileSync(
      LOCK,
      `${JSON.stringify({ owner: "Quantum-L9/Website-Bot", ...lock }, null, 2)}\n`,
    );
    console.log(`WROTE: ${LOCK} at Website-Bot ${lock.commit}`);
  } else if (!(owner === null ? compareWithLock() : compareWithOwner(owner))) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
