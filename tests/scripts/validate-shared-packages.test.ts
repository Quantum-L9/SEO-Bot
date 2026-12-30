/* L9_META
 * layer: test
 * role: script_contract_test
 * status: active
 */

/**
 * The shared packages follow Website-Bot's main (scripts/validate-shared-packages.mjs).
 *
 * Two real repositories stand in for the bots. The case that matters most is "ahead": on 2026-12-24
 * this repository merged a contract Website-Bot did not have yet, and every check here was green.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve("scripts/validate-shared-packages.mjs");
const FILES = [
  "packages/bot-interop/src/index.ts",
  "packages/llm-router/index.js",
  "packages/graphiti-memory-client/index.js",
  "packages/infisical-config/index.js",
  "contracts/BOT_INTEROP_PARITY.json",
  "contracts/WEBSITE_INTELLIGENCE_LOCK.json",
  "contracts/golden/release.json",
  "scripts/validate-interop-parity.mjs",
];

let root: string;
let owner: string;
let copy: string;

// A git hook exports GIT_DIR; these repositories must not inherit it.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@l9.invalid", ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
const write = (repo: string, file: string, text: string) => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
};
const commit = (repo: string, message: string) => {
  git(repo, "add", "--all");
  git(repo, "commit", "-q", "-m", message);
};
const check = (from = owner, ...options: string[]) => {
  const run = spawnSync(process.execPath, [SCRIPT, "--owner", from, ...options], {
    cwd: copy,
    env,
    encoding: "utf8",
  });
  return { code: run.status, text: run.stdout + run.stderr };
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "shared-packages-test-"));
  owner = join(root, "owner");
  copy = join(root, "copy");
  mkdirSync(owner);
  git(owner, "init", "-q", "-b", "main");
  for (const file of FILES) write(owner, file, "1");
  commit(owner, "first");
  cpSync(owner, copy, { recursive: true });
  write(copy, "src/own.ts", "this bot's own");
  commit(copy, "own work");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the shared packages follow Website-Bot's main", () => {
  it("passes when they are the same, whatever else either repository changes", () => {
    check(owner, "--write");
    commit(copy, "lock");
    write(owner, "src/own.ts", "the other bot's own");
    commit(owner, "unrelated");
    expect(check()).toMatchObject({ code: 0, text: "OK: 8 shared paths, 0 behind\n" });
  });

  it("passes with a notice when Website-Bot has moved on", () => {
    write(owner, "packages/bot-interop/src/index.ts", "2");
    commit(owner, "second");
    const { code, text } = check();
    expect(code).toBe(0);
    expect(text).toContain("NOTICE   packages/bot-interop is behind");
  });

  it.each([
    ["ahead", () => write(copy, "packages/bot-interop/src/index.ts", "2")],
    ["edited", () => write(copy, "packages/bot-interop/src/index.ts", "1 // patched")],
    ["a file of its own", () => write(copy, "packages/bot-interop/src/mine.ts", "mine")],
    ["a mode change", () => chmodSync(join(copy, "packages/bot-interop/src/index.ts"), 0o755)],
    ["a missing package", () => rmSync(join(copy, "packages/bot-interop"), { recursive: true })],
  ])("fails and names the package: %s", (_name, change) => {
    change();
    commit(copy, "changed here first");
    const { code, text } = check();
    expect(code).toBe(1);
    expect(text).toContain("FOREIGN  packages/bot-interop ");
    expect(text).not.toContain("FOREIGN  packages/llm-router");
  });

  it("fails for a state that was only ever on a Website-Bot branch", () => {
    git(owner, "switch", "-q", "-c", "feature");
    write(owner, "packages/bot-interop/src/index.ts", "draft");
    commit(owner, "draft");
    write(owner, "packages/bot-interop/src/index.ts", "2");
    commit(owner, "final");
    git(owner, "switch", "-q", "main");
    git(owner, "merge", "-q", "--no-ff", "-m", "merge", "feature");
    write(copy, "packages/bot-interop/src/index.ts", "draft");
    commit(copy, "took the draft");
    expect(check().code).toBe(1);
  });

  it("fails when neither Website-Bot nor a lock can be read: nothing was compared", () => {
    const { code, text } = check(join(root, "nowhere"));
    expect(code).toBe(1);
    expect(text).toContain("could not be read");
    expect(text).toContain("nothing was compared");
  });
});

describe("where Website-Bot cannot be read, as when it is private", () => {
  const LOCK = "contracts/SHARED_PACKAGES_LOCK.json";
  const nowhere = () => join(root, "nowhere");
  const lock = () => {
    const written = check(owner, "--write");
    if (written.code === 0) commit(copy, "lock");
    return written;
  };

  it("passes with the copy the lock names, and says what it compared with", () => {
    const first = git(owner, "rev-parse", "HEAD").trim();
    write(owner, "src/own.ts", "a later commit that changes no shared path");
    commit(owner, "unrelated");
    expect(lock().code).toBe(0);
    const { code, text } = check(nowhere());
    expect(code).toBe(0);
    expect(text).toContain(`OK: 8 shared paths as locked at Website-Bot ${first}`);
  });

  it.each([
    ["edited", () => write(copy, "packages/bot-interop/src/index.ts", "1 // patched")],
    ["a file of its own", () => write(copy, "packages/bot-interop/src/mine.ts", "mine")],
    ["a mode change", () => chmodSync(join(copy, "packages/bot-interop/src/index.ts"), 0o755)],
    ["a missing package", () => rmSync(join(copy, "packages/bot-interop"), { recursive: true })],
  ])("fails and names the package: %s", (_name, change) => {
    lock();
    change();
    commit(copy, "changed here");
    const { code, text } = check(nowhere());
    expect(code).toBe(1);
    expect(text).toContain("CHANGED  packages/bot-interop ");
    expect(text).not.toContain("CHANGED  packages/llm-router");
  });

  it("fails for a lock that leaves a path out", () => {
    lock();
    write(copy, LOCK, JSON.stringify({ commit: "a".repeat(40), objects: {} }));
    expect(check(nowhere())).toMatchObject({ code: 1 });
  });

  it("takes a newer copy after --write, and only a copy Website-Bot's main holds", () => {
    lock();
    write(copy, "packages/bot-interop/src/index.ts", "2");
    commit(copy, "newer");
    const early = lock();
    expect(early.code).toBe(1);
    expect(early.text).toContain("was not written");

    write(owner, "packages/bot-interop/src/index.ts", "2");
    commit(owner, "second");
    // Readable: Core's pull request passes before anyone wrote the lock, and is told to.
    expect(check()).toMatchObject({ code: 0, text: expect.stringContaining("with --write") });
    expect(check(nowhere()).code).toBe(1);
    expect(lock().code).toBe(0);
    expect(check(nowhere()).code).toBe(0);
  });
});
