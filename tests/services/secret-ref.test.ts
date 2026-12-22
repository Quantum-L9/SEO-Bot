/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

import { describe, expect, it } from "vitest";
import {
  resolveSecretRef,
  SecretReferenceError,
  siteCredentialAllowList,
} from "../../src/services/secret-ref.js";

describe("env:// references resolve only allowed site credentials", () => {
  it("resolves the built-in site credentials", () => {
    expect(resolveSecretRef("env://GITHUB_TOKEN", { GITHUB_TOKEN: "gh" })?.value).toBe("gh");
    expect(resolveSecretRef("env://VERCEL_DEPLOY_HOOK", { VERCEL_DEPLOY_HOOK: "h" })?.key).toBe(
      "VERCEL_DEPLOY_HOOK",
    );
  });

  it("resolves a per-client name only when SITE_CREDENTIAL_ENV_NAMES lists it", () => {
    const env = {
      SITE_CREDENTIAL_ENV_NAMES: " CLIENT_A_TOKEN , CLIENT_A_HOOK",
      CLIENT_A_TOKEN: "t",
    };
    expect(resolveSecretRef("env://CLIENT_A_TOKEN", env)?.value).toBe("t");
    expect(() => resolveSecretRef("env://CLIENT_B_TOKEN", { ...env, CLIENT_B_TOKEN: "b" })).toThrow(
      /not an allowed site credential/,
    );
  });

  it("refuses the bot's own secrets with the same message whether or not they are set", () => {
    for (const name of [
      "DATABASE_URL",
      "DEEPSEEK_API_KEY",
      "INFISICAL_CLIENT_SECRET",
      // The sibling containers' credentials share this process's environment.
      "POSTGRES_PASSWORD",
      "CLICKHOUSE_PASSWORD",
      "POSTHOG_SECRET_KEY",
    ]) {
      const message = (env: NodeJS.ProcessEnv) => {
        try {
          resolveSecretRef(`env://${name}`, env);
        } catch (error) {
          expect(error).toBeInstanceOf(SecretReferenceError);
          return (error as Error).message;
        }
        throw new Error("expected a refusal");
      };
      const listed = { SITE_CREDENTIAL_ENV_NAMES: name };
      expect(message({ ...listed, [name]: "secret-value" })).toBe(message(listed));
      expect(message({ [name]: "secret-value" })).not.toContain("secret-value");
    }
  });

  it("never lists a core secret, even when an operator names one", () => {
    const allowed = siteCredentialAllowList({
      SITE_CREDENTIAL_ENV_NAMES: "DATABASE_URL,INFISICAL_PROJECT_ID,client-lowercase,OK_NAME",
    });
    expect([...allowed].sort()).toEqual(["GITHUB_TOKEN", "OK_NAME", "VERCEL_DEPLOY_HOOK"]);
  });

  it("resolves Website-Bot's default credential reference only when the operator lists it", () => {
    // ADR-0009 names the whole built-in list; this name is not on it.
    expect(() =>
      resolveSecretRef("env://SEO_BOT_SITE_GITHUB_TOKEN", {
        SEO_BOT_SITE_GITHUB_TOKEN: "site-token",
      }),
    ).toThrow(/not an allowed site credential/);
    const resolved = resolveSecretRef("env://SEO_BOT_SITE_GITHUB_TOKEN", {
      SITE_CREDENTIAL_ENV_NAMES: "SEO_BOT_SITE_GITHUB_TOKEN",
      SEO_BOT_SITE_GITHUB_TOKEN: "site-token",
    });
    expect(resolved).toEqual({
      ref: "env://SEO_BOT_SITE_GITHUB_TOKEN",
      key: "SEO_BOT_SITE_GITHUB_TOKEN",
      value: "site-token",
    });
    // Its neighbour by name, this bot's own machine key, stays a core secret.
    expect(() => resolveSecretRef("env://SEO_BOT_API_KEY", { SEO_BOT_API_KEY: "k" })).toThrow(
      /not an allowed site credential/,
    );
  });

  it("still reports an allowed but unset name as unresolved", () => {
    expect(() => resolveSecretRef("env://GITHUB_TOKEN", {})).toThrow(/is unresolved/);
  });
});
