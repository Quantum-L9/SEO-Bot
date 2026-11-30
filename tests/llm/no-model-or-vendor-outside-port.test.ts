/* L9_META
 * layer: test
 * role: static_guard
 * status: active
 */

/**
 * ADR-0018 static guard: module logic names a task profile, never a model id
 * or a vendor host. Model ids and hosts live in `src/llm/` configuration and
 * adapters. Each exemption below is a named adapter with its own ADR.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const SRC = path.join(ROOT, "src");

/** Files and trees that may name a provider's models or hosts, and why. */
const EXEMPT: ReadonlyArray<{ path: string; reason: string }> = [
  { path: "src/llm/", reason: "ADR-0018: the port's configuration and adapters" },
  {
    path: "src/build-intelligence/",
    reason: "ADR-0017: the build path's direct DeepSeek adapter",
  },
  {
    path: "src/core/config.ts",
    reason: "environment schema defaults for the build path's DeepSeek settings",
  },
  {
    path: "src/modules/aeo-geo/answer-engine-port.ts",
    reason: "ADR-0014: the engine being measured is named on purpose",
  },
];

const VENDOR_HOST =
  /\b(?:api\.deepseek\.com|openrouter\.ai|api\.perplexity\.ai|api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com)\b/;
const MODEL_ID =
  /\b(?:deepseek-[a-z0-9][a-z0-9.-]*|gpt-(?:\d|4o)[a-z0-9.-]*|claude-[0-9a-z][a-z0-9.-]*|llama-\d[a-z0-9.-]*|sonar(?:-[a-z0-9]+)*|gemini-[0-9a-z][a-z0-9.-]*|mistral-[a-z0-9.-]+)\b/g;

/** A module specifier such as `deepseek-llm.js` names a file, not a model. */
function modelIdIn(line: string): string | undefined {
  return line.match(MODEL_ID)?.find((hit) => !/\.(?:js|ts|mjs|cjs)$/.test(hit));
}

/** Files migrated onto the port: they must not reach the router or the legacy service. */
const MIGRATED = [
  "src/modules/serp-intelligence/",
  "src/modules/link-building/",
  "src/modules/behavior-intelligence/",
  "src/modules/aeo-geo/index.ts",
  "src/intelligence/plan-synthesizer.ts",
  "src/api/clients/register.ts",
];
const LEGACY_LLM = /@quantum-l9\/llm-router|services\/llm\.js|getLlmService\s*\(/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return walk(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}

function relative(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

const files = walk(SRC).map((file) => ({ rel: relative(file), text: readFileSync(file, "utf8") }));

describe("ADR-0018 static guard", () => {
  it("finds the source tree", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("no file outside the port and the named adapters names a model id or vendor host", () => {
    const offenders: string[] = [];
    for (const { rel, text } of files) {
      if (EXEMPT.some((entry) => rel === entry.path || rel.startsWith(entry.path))) continue;
      text.split("\n").forEach((line, index) => {
        const hit = VENDOR_HOST.exec(line)?.[0] ?? modelIdIn(line);
        if (hit) offenders.push(`${rel}:${index + 1}: ${hit}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it("migrated modules neither import the router nor call the legacy LLM service", () => {
    const offenders = files
      .filter(({ rel }) => MIGRATED.some((entry) => rel === entry || rel.startsWith(entry)))
      .filter(({ text }) => LEGACY_LLM.test(text))
      .map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  it("the guard itself recognizes what it forbids", () => {
    expect(modelIdIn('model: "deepseek-v4-pro"')).toBe("deepseek-v4-pro");
    expect(modelIdIn('"llama-3.1-sonar-small-128k-online"')).toBe(
      "llama-3.1-sonar-small-128k-online",
    );
    expect(modelIdIn('"gpt-4o-mini"')).toBe("gpt-4o-mini");
    expect(modelIdIn('from "../build-intelligence/deepseek-llm.js"')).toBeUndefined();
    expect(modelIdIn('from "./build-intelligence/deepseek-provider-config.js"')).toBeUndefined();
    expect(VENDOR_HOST.test("https://api.deepseek.com/chat/completions")).toBe(true);
    expect(LEGACY_LLM.test('import { getLlmService } from "../../services/llm.js";')).toBe(true);
  });
});
