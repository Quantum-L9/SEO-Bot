/**
 * Proves the bot's Infisical machine identity, by hand from the secrets-doctor workflow and
 * after its client secret was changed:
 *
 *   1. it signs in and reads its own project, through the path the bot itself boots with;
 *   2. it can see its own project and no other;
 *   3. the names the production profile needs are there;
 *   4. Google accepts the service account, when one is stored.
 *
 * The log is public: it holds verdicts, names and HTTP statuses, never a value, a project or
 * an address. It writes nothing anywhere.
 */

import { pathToFileURL } from "node:url";
import { hydrateSecretsIfConfigured } from "../src/core/secrets.js";
import {
  googleAuthorizationHeader,
  SEARCH_CONSOLE_READONLY_SCOPE,
} from "../src/services/google-service-account.js";

/** What `.l9/deployment.yaml` says comes from the vault. */
export const REQUIRED_NAMES = [
  "DATABASE_URL",
  "POSTHOG_PERSONAL_API_KEY",
  "DATAFORSEO_LOGIN",
  "DATAFORSEO_PASSWORD",
  "PAGESPEED_API_KEY",
  "DEEPSEEK_API_KEY",
  "SEO_BOT_API_KEY",
  "OPERATOR_API_KEY",
] as const;

const GOOGLE_NAME = "GOOGLE_SERVICE_ACCOUNT_JSON";

type Env = Record<string, string | undefined>;

/** The projects this identity can see: how many, and whether the only one is its own. */
export async function visibleProjects(
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<{ count: number; onlyItsOwn: boolean }> {
  const api = (env.INFISICAL_SITE_URL || "https://app.infisical.com").replace(/\/+$/, "");
  const answer = async (step: string, path: string, init: RequestInit): Promise<unknown> => {
    const response = await fetchImpl(`${api}${path}`, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    // The body of a refusal can repeat what was sent.
    if (!response.ok) throw new Error(`${step}: HTTP ${response.status}`);
    return response.json().catch(() => null);
  };
  const login = (await answer("sign-in", "/api/v1/auth/universal-auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      clientId: env.INFISICAL_CLIENT_ID,
      clientSecret: env.INFISICAL_CLIENT_SECRET,
    }),
  })) as { accessToken?: unknown } | null;
  if (typeof login?.accessToken !== "string") throw new Error("sign-in: no access token");
  const listed = (await answer("project list", "/api/v1/projects", {
    headers: { authorization: `Bearer ${login.accessToken}` },
  })) as { projects?: { id?: unknown }[] } | null;
  if (!Array.isArray(listed?.projects)) throw new Error("project list: unexpected answer");
  const { projects } = listed;
  return {
    count: projects.length,
    onlyItsOwn: projects.length === 1 && projects[0]?.id === env.INFISICAL_PROJECT_ID,
  };
}

/** One line for each check, and whether all of them passed. */
export async function verifyVaultLogin(
  env: Env = process.env,
  deps: { hydrate?: typeof hydrateSecretsIfConfigured; fetchImpl?: typeof fetch } = {},
): Promise<{ passed: boolean; lines: string[] }> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const lines: string[] = [];
  let passed = true;
  const note = (ok: boolean, text: string) => {
    passed &&= ok;
    lines.push(`${ok ? "PASS" : "FAIL"}  ${text}`);
  };

  const { bootstrap_present } = await (deps.hydrate ?? hydrateSecretsIfConfigured)();
  if (!bootstrap_present) {
    note(false, "sign-in: INFISICAL_CLIENT_ID, _CLIENT_SECRET and _PROJECT_ID are not set");
    return { passed, lines };
  }
  note(true, "sign-in: the identity signed in and read its project");

  const seen = await visibleProjects(env, fetchImpl);
  note(
    seen.onlyItsOwn,
    `separation: the identity sees ${seen.count} project(s), ${seen.onlyItsOwn ? "its own" : "expected only its own"}`,
  );

  const missing = REQUIRED_NAMES.filter((name) => !env[name]?.trim());
  note(
    missing.length === 0,
    missing.length === 0
      ? `names: all ${REQUIRED_NAMES.length} that production needs are set`
      : `names: not set: ${missing.join(", ")}`,
  );

  if (!env[GOOGLE_NAME]?.trim()) {
    lines.push(`NOTE  Google: ${GOOGLE_NAME} is not set, so Search Console is not read`);
    return { passed, lines };
  }
  try {
    await googleAuthorizationHeader({
      serviceAccountJson: env[GOOGLE_NAME],
      scope: SEARCH_CONSOLE_READONLY_SCOPE,
      now: new Date(),
      send: (url, init) => fetchImpl(url, { ...init, redirect: "error" }),
    });
    note(true, "Google: the service account signs in for reading Search Console");
  } catch (error) {
    // These messages never hold the key, a path or a token (google-service-account.ts).
    note(false, `Google: ${error instanceof Error ? error.message : "sign-in failed"}`);
  }
  return { passed, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { passed, lines } = await verifyVaultLogin();
    for (const line of lines) console.log(line);
    process.exitCode = passed ? 0 : 1;
  } catch (error) {
    console.error(`FAIL  ${error instanceof Error ? error.message : "check failed"}`);
    process.exitCode = 1;
  }
}
