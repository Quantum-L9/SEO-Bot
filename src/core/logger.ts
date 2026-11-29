/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Structured Logger
 * Pino-based structured logging with per-module context.
 * All actions are logged for auditability and feedback loop learning.
 *
 * The logger never reads the validated configuration. Module loggers are
 * created at import time, before Infisical hydration, and validating config
 * then would both exit on vault-held keys and cache a pre-hydration snapshot.
 * The level is read from BOT_LOG_LEVEL directly and re-applied by the boot
 * sequence once the secrets plane is ready (`applyLogLevelFromEnv`).
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import pino from "pino";

export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

function levelFromEnv(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const value = env.BOT_LOG_LEVEL?.trim();
  return (LOG_LEVELS as readonly string[]).includes(value ?? "") ? (value as LogLevel) : "info";
}

let _logger: pino.Logger | null = null;
const _moduleLoggers: pino.Logger[] = [];

export function getLogger(): pino.Logger {
  if (_logger) return _logger;

  _logger = pino({
    level: levelFromEnv(),
    transport: {
      target: "pino-pretty",
      options: {
        colorize: process.stdout.isTTY,
        translateTime: "SYS:standard",
        ignore: "pid,hostname",
      },
    },
    base: {
      service: "l9-seo-bot",
    },
  });

  return _logger;
}

export function createModuleLogger(module: string): pino.Logger {
  const child = getLogger().child({ module });
  _moduleLoggers.push(child);
  return child;
}

/**
 * Re-read BOT_LOG_LEVEL (which Infisical may have supplied) and apply it to
 * the root logger and every module logger created so far. pino children copy
 * their level at creation, so each one is updated explicitly.
 */
export function applyLogLevelFromEnv(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const level = levelFromEnv(env);
  getLogger().level = level;
  for (const child of _moduleLoggers) child.level = level;
  return level;
}
