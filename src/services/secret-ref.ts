/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * `env://NAME` references to a client site's deployment credentials.
 *
 * A reference arrives from a cross-repo handoff, so it is untrusted input that
 * names a variable in THIS process's environment. Without a boundary a handoff
 * could name `env://DATABASE_URL` and have SEO-Bot send its own secret to the
 * client's GitHub API. Only names on the site-credential allow-list resolve:
 *
 *  - built in: `GITHUB_TOKEN`, `VERCEL_DEPLOY_HOOK` (the fleet's shared site
 *    credentials), the whole built-in list ADR-0009 accepts;
 *  - the names an operator lists in `SITE_CREDENTIAL_ENV_NAMES`
 *    (comma-separated), never one of this bot's own core secrets. That includes
 *    `SEO_BOT_SITE_GITHUB_TOKEN`, the name Website-Bot's handoff references by
 *    default: until the operator lists it, such a handoff is registered but its
 *    maintenance is not ready.
 *
 * Anything else is refused with one message that is the same whether or not
 * the variable exists, so a refusal cannot be used to probe the environment.
 */

export const ENV_SECRET_REF = /^env:\/\/([A-Z][A-Z0-9_]*)$/;

export const BUILT_IN_SITE_CREDENTIAL_NAMES = ["GITHUB_TOKEN", "VERCEL_DEPLOY_HOOK"] as const;

/**
 * This bot's own secrets. Never resolvable through a reference, even if an
 * operator lists one in SITE_CREDENTIAL_ENV_NAMES by mistake.
 */
const CORE_SECRET_NAMES: ReadonlySet<string> = new Set([
  "DATABASE_URL",
  "REDIS_URL",
  "POSTHOG_PERSONAL_API_KEY",
  "DATAFORSEO_LOGIN",
  "DATAFORSEO_PASSWORD",
  "PAGESPEED_API_KEY",
  "GOOGLE_SERVICE_ACCOUNT_JSON",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "OPENROUTER_API_KEY",
  "PERPLEXITY_API_KEY",
  "DEEPSEEK_API_KEY",
  "L9_MEMORY_TOKEN",
  "GRAPHITI_MCP_TOKEN",
  "SEO_BOT_API_KEY",
  "OPERATOR_API_KEY",
  "REPORTING_AGENT_API_KEY",
  "ADVERTISING_BOT_API_KEY",
  "SMTP_PASSWORD",
  "HUNTER_API_KEY",
  "BRIGHTLOCAL_API_KEY",
  // Search-engine submission keys (campaign 10, ADR-0020).
  "INDEXNOW_KEY",
  "BING_WEBMASTER_API_KEY",
  "TELEGRAM_BOT_TOKEN",
  // The sibling containers' credentials (docker-compose.yml interpolation).
  "POSTGRES_PASSWORD",
  "CLICKHOUSE_PASSWORD",
  "POSTHOG_SECRET_KEY",
]);

export interface SecretResolution {
  ref: string;
  key: string;
  value: string;
}

export class SecretReferenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretReferenceError";
  }
}

function isCoreSecret(name: string): boolean {
  return CORE_SECRET_NAMES.has(name) || name.startsWith("INFISICAL_");
}

/** The names a reference may resolve, for this environment. */
export function siteCredentialAllowList(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const configured = (env.SITE_CREDENTIAL_ENV_NAMES ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => ENV_SECRET_REF.test(`env://${name}`) && !isCoreSecret(name));
  return new Set<string>([...BUILT_IN_SITE_CREDENTIAL_NAMES, ...configured]);
}

/**
 * Resolve an env://NAME reference. Infisical hydrates process.env at boot, so
 * this supports native environment variables and Infisical without storing a
 * secret value in clients.config JSONB or sending it through the handoff.
 */
export function resolveSecretRef(
  ref: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): SecretResolution | undefined {
  if (!ref) return undefined;
  const match = ENV_SECRET_REF.exec(ref);
  if (!match) throw new SecretReferenceError(`Unsupported secret reference: ${ref}`);
  const key = match[1];
  if (!siteCredentialAllowList(env).has(key)) {
    // Decided before the environment is consulted: same text whether or not
    // the variable is set.
    throw new SecretReferenceError(`Secret reference ${ref} is not an allowed site credential`);
  }
  const value = env[key];
  if (!value?.trim()) throw new SecretReferenceError(`Secret reference ${ref} is unresolved`);
  return { ref, key, value };
}
