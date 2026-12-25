/* L9_META
 * layer: test
 * role: deployment_contract_test
 * status: active
 */

/**
 * Both defects this file guards were SILENT in exactly the same way, which is
 * why they are worth a test rather than a code review:
 *
 *  - `docker compose build l9-seo-bot` names the container_name, not the Compose
 *    SERVICE KEY. Compose matches no service, does nothing, and exits 0 — so a
 *    broken deploy is indistinguishable from a working one at the shell.
 *  - `cmd_update` never ran migrations. Only `setup` did, so every release
 *    carrying a migration booted new code against an old schema and failed at
 *    runtime, on the server, rather than at deploy time.
 *
 * These are asserted against the script's TEXT because the script's failure mode
 * is that it runs successfully while doing the wrong thing; executing it here
 * would need a Docker daemon and would still exit 0 on the bug.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");
const deployScript = readFileSync(join(ROOT, "scripts", "deploy.sh"), "utf8");
const composeFile = readFileSync(join(ROOT, "docker-compose.yml"), "utf8");

/**
 * Service keys Compose will accept as selectors.
 *
 * Read with a scanner rather than a YAML library on purpose: the repo has no
 * YAML parser in its own dependencies, and reaching for a transitively-hoisted
 * one would make this test fail whenever an unrelated dependency tree changed.
 * The shape being read is two-space-indented keys under `services:`, which is
 * this file's stable form.
 */
function composeServiceKeys(): string[] {
  const keys: string[] = [];
  let inServices = false;
  for (const line of composeFile.split("\n")) {
    if (/^services:\s*$/.test(line)) {
      inServices = true;
      continue;
    }
    // Any other column-0 key ends the services block.
    if (inServices && /^\S/.test(line)) break;
    const match = inServices ? line.match(/^ {2}([A-Za-z0-9._-]+):\s*$/) : null;
    if (match) keys.push(match[1]);
  }
  return keys;
}

/**
 * Every literal service selector passed to a compose subcommand.
 *
 * Only the compose lines are scanned, and only the tokens AFTER the subcommand
 * and its flags — `$`-tokens are resolved at runtime and are checked separately
 * via the BOT_SERVICE assertion below.
 */
function selectorsUsed(): string[] {
  const selectors: string[] = [];
  for (const line of deployScript.split("\n")) {
    // Every compose call goes through one of the two wrappers (or, inside them,
    // the raw `docker compose -f "$COMPOSE_FILE" "$@"`, which has no selector).
    const compose = line.match(/^\s*(?:compose|compose_with_secrets) (.+)$/);
    if (!compose) continue;

    let rest = compose[1].trim();
    // Strip the subcommand, which may be two words (`up -d`, `run --rm`).
    const sub = rest.match(/^(build|pull|run|up|down|restart|logs|ps|exec)\b\s*/);
    if (!sub) continue;
    rest = rest.slice(sub[0].length);

    for (const raw of rest.split(/\s+/)) {
      const token = raw.replace(/"/g, "");
      if (token === "") continue;
      // Flags, runtime-resolved values, and anything past a pipe/redirect.
      if (token.startsWith("-") || token.includes("$")) continue;
      if (["|", ">", "gzip", "pg_dumpall", "npm", "run", "migrate"].includes(token)) break;
      selectors.push(token);
    }
  }
  return selectors;
}

describe("deploy.sh — Compose service selectors", () => {
  it("addresses services by their Compose service key", () => {
    const keys = composeServiceKeys();
    expect(keys).toContain("seo-bot");
    // Guard the scan: postgres and redis are named literally in cmd_update.
    expect(selectorsUsed()).toEqual(expect.arrayContaining(["postgres", "redis"]));
    for (const selector of selectorsUsed()) {
      expect(keys, `"${selector}" is not a Compose service key`).toContain(selector);
    }
  });

  it("never passes the container_name as a selector", () => {
    // `l9-seo-bot` is the container_name. Compose silently matches nothing.
    const containerNames = (composeFile.match(/container_name:\s*(\S+)/g) ?? []).map((line) =>
      line.split(":")[1].trim(),
    );
    expect(containerNames).toContain("l9-seo-bot");
    for (const name of containerNames) {
      expect(
        selectorsUsed(),
        `deploy.sh passes container_name "${name}" where a service key is required`,
      ).not.toContain(name);
    }
  });

  it("resolves the bot service through one overridable variable", () => {
    expect(deployScript).toMatch(/BOT_SERVICE="\$\{BOT_SERVICE:-seo-bot\}"/);
  });
});

describe("deploy.sh — the update path migrates", () => {
  const update = deployScript.slice(
    deployScript.indexOf("cmd_update()"),
    deployScript.indexOf("cmd_backup()") > deployScript.indexOf("cmd_update()")
      ? deployScript.indexOf("cmd_backup()")
      : deployScript.length,
  );

  it("runs migrations during update, not only during setup", () => {
    expect(update).toMatch(/node scripts\/migrate\.mjs/);
  });

  it("migrates BEFORE starting the new bot container", () => {
    // Order is the whole point: starting first would boot new code against an
    // unmigrated schema, which is the defect this guards.
    const migrateAt = update.indexOf("node scripts/migrate.mjs");
    const startAt = update.indexOf('up -d "$BOT_SERVICE"');
    expect(migrateAt).toBeGreaterThan(-1);
    expect(startAt).toBeGreaterThan(-1);
    expect(migrateAt).toBeLessThan(startAt);
  });

  it("brings up the database before migrating against it", () => {
    const dbUpAt = update.indexOf("up -d postgres redis");
    expect(dbUpAt).toBeGreaterThan(-1);
    expect(dbUpAt).toBeLessThan(update.indexOf("node scripts/migrate.mjs"));
  });

  it("backs up before it changes anything", () => {
    expect(update.indexOf("cmd_backup")).toBeLessThan(update.indexOf("git pull"));
  });

  it("uses npm, matching package.json's migrate script", () => {
    // The repo has no pnpm lockfile and no pnpm in the image; `pnpm migrate`
    // would fail inside the container after a successful-looking build.
    expect(deployScript).not.toMatch(/pnpm/);
  });
});

// ─── Network exposure (hardening contract C5) ────────────────────────────────

describe("docker-compose.yml — internal services are not published to the world", () => {
  /** Every published port mapping, as { service, mapping }. */
  function publishedPorts(): { service: string; mapping: string }[] {
    const out: { service: string; mapping: string }[] = [];
    let service: string | null = null;
    let inServices = false;
    let inPorts = false;

    for (const line of composeFile.split("\n")) {
      if (/^services:\s*$/.test(line)) {
        inServices = true;
        continue;
      }
      if (inServices && /^\S/.test(line)) break;
      if (!inServices) continue;

      const svc = line.match(/^ {2}([A-Za-z0-9._-]+):\s*$/);
      if (svc) {
        service = svc[1];
        inPorts = false;
        continue;
      }
      if (/^ {4}ports:\s*$/.test(line)) {
        inPorts = true;
        continue;
      }
      // Any other 4-space key ends the ports block.
      if (/^ {4}\S/.test(line)) {
        inPorts = false;
        continue;
      }
      const entry = inPorts ? line.match(/^ {6}- "([^"]+)"/) : null;
      if (entry && service) out.push({ service, mapping: entry[1] });
    }
    return out;
  }

  // Datastores. Nothing outside this host has business reaching these directly,
  // and two of them (redis, clickhouse) have no authentication configured here.
  const INTERNAL_SERVICES = ["postgres", "redis", "clickhouse"];

  it("binds every datastore port to loopback", () => {
    const internal = publishedPorts().filter((p) => INTERNAL_SERVICES.includes(p.service));
    // Guard the guard: if the services were renamed this must fail loudly rather
    // than vacuously pass over an empty list.
    expect(internal.length).toBeGreaterThan(0);

    for (const { service, mapping } of internal) {
      expect(mapping, `${service} publishes "${mapping}" to all interfaces`).toMatch(
        /^127\.0\.0\.1:/,
      );
    }
  });

  it("still reaches every datastore service the compose file defines", () => {
    // Catches a rename that would make the assertion above skip a service.
    const services = composeServiceKeys();
    for (const name of INTERNAL_SERVICES) {
      expect(services, `compose no longer defines "${name}" — update INTERNAL_SERVICES`).toContain(
        name,
      );
    }
  });

  it("leaves the operator-facing ports published", () => {
    // 3100 (bot API/dashboard) and 8000 (PostHog) sit behind the reverse proxy
    // and are authenticated; narrowing them here would take the product down
    // rather than harden it.
    const published = publishedPorts().map((p) => p.mapping);
    expect(published).toContain("3100:3100");
    expect(published).toContain("8000:8000");
  });
});

// ─── Secrets plane (Campaign 8, SB-3a item 4) ────────────────────────────────

/** Keys of one service's `environment:` mapping, by the same line scanner. */
function serviceEnvironmentKeys(source: string, service: string): string[] | null {
  let inService = false;
  let inEnvironment = false;
  let found = false;
  const keys: string[] = [];
  for (const line of source.split("\n")) {
    const svc = line.match(/^ {2}([A-Za-z0-9._-]+):\s*$/);
    if (svc) {
      inService = svc[1] === service;
      inEnvironment = false;
      continue;
    }
    if (!inService) continue;
    if (/^ {4}environment:\s*$/.test(line)) {
      inEnvironment = true;
      found = true;
      continue;
    }
    if (/^ {0,4}\S/.test(line)) inEnvironment = false;
    const key = inEnvironment ? line.match(/^ {6}([A-Z][A-Z0-9_]*):/) : null;
    if (key) keys.push(key[1]);
  }
  return found ? keys : null;
}

describe("docker-compose.yml — no secrets file in the repository", () => {
  const BOOTSTRAP = [
    "INFISICAL_CLIENT_ID",
    "INFISICAL_CLIENT_SECRET",
    "INFISICAL_PROJECT_ID",
    "INFISICAL_ENV",
    "INFISICAL_SECRET_PATH",
    "INFISICAL_SITE_URL",
    "INFISICAL_RECURSIVE",
    "INFISICAL_REQUIRED",
  ];

  it("reads no env_file", () => {
    // A relative env_file resolves inside the repository (the base file's
    // directory), so the base file names none at all.
    expect(composeFile).not.toMatch(/^\s*env_file\s*:/m);
  });

  it("gives the seo-bot container only its Infisical bootstrap", () => {
    expect(serviceEnvironmentKeys(composeFile, "seo-bot")?.sort()).toEqual([...BOOTSTRAP].sort());
  });

  it("requires the vault in the container unless a launch says otherwise", () => {
    expect(composeFile).toMatch(/INFISICAL_REQUIRED: \$\{INFISICAL_REQUIRED:-true\}/);
  });

  it("keeps the local-development override explicit about its env file", () => {
    const local = readFileSync(join(ROOT, "docker", "compose.local.yml"), "utf8");
    // No default path: the developer names the (git-ignored) file every time.
    expect(local).toMatch(/env_file: \$\{SEO_BOT_LOCAL_ENV_FILE:\?[^}]+\}/);
    expect(local).toContain('INFISICAL_REQUIRED: "false"');
  });
});

describe("deploy.sh — the Infisical launcher", () => {
  const script = join(ROOT, "scripts", "deploy.sh");
  // Built at runtime so no credential-shaped literal is committed.
  const CLIENT_SECRET = ["stub", "client", "secret"].join("-");
  const SIBLING_VALUE = ["stub", "sibling", "value"].join("-");
  const IDENTITY = `INFISICAL_CLIENT_ID=cid\nINFISICAL_CLIENT_SECRET=${CLIENT_SECRET}\nINFISICAL_PROJECT_ID=pid\n`;

  interface Options {
    env?: Record<string, string>;
    /** Bootstrap file contents and mode; omitted means no file. */
    bootstrap?: { contents: string; mode?: number; insideProject?: boolean };
    dotenv?: boolean;
    omitSibling?: boolean;
  }

  /**
   * Source deploy.sh (it defines its functions and runs nothing when sourced),
   * point it at a throwaway project, put stub `infisical` and `docker` on PATH,
   * then run `body`. Returns everything printed plus the stubs' call log.
   */
  function run(body: string, options: Options = {}): { status: number | null; output: string } {
    const dir = mkdtempSync(join(tmpdir(), "deploy-secrets-"));
    try {
      const bin = join(dir, "bin");
      const project = join(dir, "project");
      mkdirSync(bin);
      mkdirSync(project);
      // The CLI stub refuses any bootstrap secret on argv, logs in only
      // through the documented environment variables, and on `run` injects the
      // sibling secrets and executes the command after `--`.
      const inject = options.omitSibling
        ? `export POSTHOG_SECRET_KEY=${SIBLING_VALUE}`
        : `export POSTGRES_PASSWORD=${SIBLING_VALUE} CLICKHOUSE_PASSWORD=${SIBLING_VALUE} POSTHOG_SECRET_KEY=${SIBLING_VALUE}`;
      writeFileSync(
        join(bin, "infisical"),
        [
          "#!/bin/bash",
          `echo "infisical $*" >> "${dir}/calls.log"`,
          `case "$*" in *"${CLIENT_SECRET}"*) echo "secret on argv" >&2; exit 97 ;; esac`,
          'if [[ "$1" == "login" ]]; then',
          '  [[ "$*" == *"--method=universal-auth"* && "$*" == *"--plain"* ]] || exit 98',
          `  [[ "$INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET" == "${CLIENT_SECRET}" ]] || exit 99`,
          "  echo stub-access-token; exit 0",
          "fi",
          'if [[ "$*" == *"--help"* ]]; then [[ "$1" == "secrets-manager" ]]; exit $?; fi',
          '[[ "$INFISICAL_TOKEN" == stub-access-token ]] || exit 96',
          'while [[ "$1" != "--" ]]; do shift; done; shift',
          inject,
          'exec "$@"',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      // The docker stub records argv, and whether values are present (never them).
      writeFileSync(
        join(bin, "docker"),
        [
          "#!/bin/bash",
          `echo "docker $*" >> "${dir}/calls.log"`,
          `echo "token=\${INFISICAL_TOKEN:+set} postgres=\${POSTGRES_PASSWORD:+set}" >> "${dir}/calls.log"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      if (options.dotenv) writeFileSync(join(project, ".env"), "X=1\n");
      const bootstrapPath = join(options.bootstrap?.insideProject ? project : dir, "bootstrap.env");
      if (options.bootstrap) {
        writeFileSync(bootstrapPath, options.bootstrap.contents, {
          mode: options.bootstrap.mode ?? 0o600,
        });
      }
      const result = spawnSync(
        "bash",
        [
          "-c",
          `source "${script}"\nset +e\nPROJECT_DIR="${project}"\nCOMPOSE_FILE="${project}/docker-compose.yml"\n${body}`,
        ],
        {
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            HOME: dir,
            SEO_BOT_BOOTSTRAP_FILE: bootstrapPath,
            ...options.env,
          },
        },
      );
      const calls = existsSync(join(dir, "calls.log"))
        ? readFileSync(join(dir, "calls.log"), "utf8")
        : "";
      return { status: result.status, output: result.stdout + result.stderr + calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("refuses to run beside a .env in the checkout", () => {
    const result = run("compose ps", { dotenv: true });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(".env found in");
    expect(result.output).not.toContain("docker compose");
  });

  it("names every missing bootstrap variable", () => {
    const result = run("load_bootstrap");
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "Infisical bootstrap missing: INFISICAL_CLIENT_ID INFISICAL_CLIENT_SECRET INFISICAL_PROJECT_ID",
    );
  });

  it("refuses a bootstrap file that group or others can read", () => {
    const result = run("load_bootstrap", { bootstrap: { contents: IDENTITY, mode: 0o640 } });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("readable by its owner only");
  });

  it("refuses any key in the bootstrap file but the machine identity", () => {
    const result = run("load_bootstrap", {
      bootstrap: { contents: `${IDENTITY}DATABASE_URL=x\n` },
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("found DATABASE_URL");
  });

  it("refuses a bootstrap file inside the repository", () => {
    const result = run("load_bootstrap", {
      bootstrap: { contents: IDENTITY, insideProject: true },
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("is inside the repository");
  });

  it("lets an exported value win over the file", () => {
    const result = run('load_bootstrap\necho "id=$INFISICAL_CLIENT_ID"', {
      env: { INFISICAL_CLIENT_ID: "from-env" },
      bootstrap: { contents: IDENTITY },
    });
    expect(result.status).toBe(0);
    expect(result.output).toContain("id=from-env");
  });

  it("launches compose with the sibling secrets in its environment only", () => {
    const result = run("compose_with_secrets up -d", { bootstrap: { contents: IDENTITY } });
    expect(result.status).toBe(0);
    // Logged in as the machine identity, then ran the documented command.
    expect(result.output).toContain("infisical login --method=universal-auth --silent --plain");
    expect(result.output).toMatch(
      /infisical secrets-manager run --projectId=pid --env=prod --path=\/ -- \S+deploy\.sh __compose up -d/,
    );
    // Compose received the values; the access token did not follow them.
    expect(result.output).toMatch(/docker compose -f \S+docker-compose\.yml up -d/);
    expect(result.output).toContain("token= postgres=set");
    // No value reached any argv, message or log line.
    expect(result.output).not.toContain(CLIENT_SECRET);
    expect(result.output).not.toContain(SIBLING_VALUE);
  });

  it("fails the launch naming each sibling secret Infisical did not supply", () => {
    const result = run("compose_with_secrets up -d", {
      bootstrap: { contents: IDENTITY },
      omitSibling: true,
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "Infisical did not supply POSTGRES_PASSWORD CLICKHOUSE_PASSWORD",
    );
    expect(result.output).not.toContain("docker compose");
  });

  it("never takes an inherited sibling secret for a vault value", () => {
    // The CLI overlays only what it fetched; an exported, possibly stale
    // credential must not satisfy the check.
    const result = run("compose_with_secrets up -d", {
      env: { POSTGRES_PASSWORD: "ambient", CLICKHOUSE_PASSWORD: "ambient" },
      bootstrap: { contents: IDENTITY },
      omitSibling: true,
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      "Infisical did not supply POSTGRES_PASSWORD CLICKHOUSE_PASSWORD",
    );
    expect(result.output).not.toContain("docker compose");
  });

  it("fetches nested folders when INFISICAL_RECURSIVE is on", () => {
    const result = run("compose_with_secrets up -d", {
      bootstrap: { contents: `${IDENTITY}INFISICAL_RECURSIVE=true\n` },
    });
    expect(result.status).toBe(0);
    expect(result.output).toMatch(/infisical secrets-manager run --recursive --projectId=pid/);
  });

  it("starts containers only through the launcher, and never writes a secrets file", () => {
    for (const command of ["cmd_setup", "cmd_start", "cmd_update"]) {
      const body = deployScript.slice(deployScript.indexOf(`${command}() {`));
      const fn = body.slice(0, body.indexOf("\n}\n"));
      expect(fn, `${command} starts a container without Infisical`).not.toMatch(
        /^\s*compose (up|run)\b/m,
      );
    }
    expect(deployScript).not.toContain(".env.example");
  });
});
