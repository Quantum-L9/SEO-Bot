/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

import { describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../../../src/core/logger.js", () => ({ createModuleLogger: () => log }));

import { AxiosError, AxiosHeaders } from "axios";
import { POSTHOG_LEGACY_EVENT_ALIASES } from "../../../src/contracts/posthog_events.js";
import { resolveAnalyticsScope } from "../../../src/modules/behavior-intelligence/analytics-scope.js";
import {
  leadAttemptsQuery,
  readLeadFormAttempts,
} from "../../../src/modules/behavior-intelligence/lead-attempts.js";

const KEY = "fixture query key";
const LEAD_QUERY = leadAttemptsQuery(["site.example", "www.site.example"]);
const input = {
  id: "c-1",
  config: {},
  posthogProjectId: "7",
  posthogApiKey: "fixture project key",
  domain: "https://WWW.Site.example/",
  period: { from: new Date("2026-12-14T00:00:00Z"), to: new Date("2026-12-21T00:00:00Z") },
};

interface StoredEvent {
  event: string;
  host: string;
  at: string;
}

/** A project's events, counted under the filters the query and its values ask for. */
function project(events: StoredEvent[]) {
  return vi.fn(async (_url: string, body: unknown) => {
    const { values: v } = (body as { query: { values: Record<string, string | number> } }).query;
    const mine = events.filter((e) => {
      const at = Date.parse(e.at) / 1000;
      return (
        Object.keys(v).some((k) => k.startsWith("host_") && v[k] === e.host.toLowerCase()) &&
        at >= Number(v.from_unix) &&
        at < Number(v.to_unix)
      );
    });
    const count = (name: unknown) => mine.filter((e) => e.event === name).length;
    return { data: { results: [[count(v.lead_event), count(v.pageview_event)]] } };
  });
}
const read = async (
  post: ReturnType<typeof project>,
  { period, ...client }: typeof input = input,
  personalApiKey = KEY,
) =>
  readLeadFormAttempts(
    { scope: await resolveAnalyticsScope(client, personalApiKey, async () => false), period },
    { baseUrl: "http://posthog.test:8000/", post },
  );
const at = "2026-12-15T10:00:00Z";

describe("readLeadFormAttempts", () => {
  it("counts one submit once although the site also sends the legacy alias", async () => {
    const alias = POSTHOG_LEGACY_EVENT_ALIASES.lead_form_submitted as string;
    expect(alias).toBe("form_submit");
    const post = project([
      { event: "$pageview", host: "site.example", at },
      { event: "lead_form_submitted", host: "site.example", at },
      { event: alias, host: "site.example", at },
    ]);
    expect(await read(post)).toEqual({
      status: "ok",
      attempts: 1,
      pageviews: 1,
      host: "site.example",
    });
    const sent = post.mock.calls[0]?.[1] as { query: { values: object } } | undefined;
    expect(Object.values(sent?.query.values ?? {})).toContain("lead_form_submitted");
    expect(Object.values(sent?.query.values ?? {})).not.toContain(alias);
    expect(LEAD_QUERY).not.toContain(alias);
  });

  it("never counts another client in the same project, a look-alike host or another period", async () => {
    const post = project([
      { event: "lead_form_submitted", host: "www.site.example", at },
      { event: "lead_form_submitted", host: "other.example", at },
      { event: "lead_form_submitted", host: "notsite.example", at },
      { event: "lead_form_submitted", host: "preview.site.example", at },
      { event: "lead_form_submitted", host: "site.example", at: "2026-12-21T00:00:00Z" },
    ]);
    expect(await read(post)).toMatchObject({ status: "ok", attempts: 1 });
  });

  it("binds every value as a parameter and puts none into the query text", async () => {
    const post = project([]);
    const hostile = "site.example' OR 1=1 --";
    await read(post);
    expect(post.mock.calls[0]?.[0]).toBe("http://posthog.test:8000/api/projects/7/query/");
    expect(post.mock.calls[0]?.[1]).toEqual({
      query: {
        kind: "HogQLQuery",
        query: LEAD_QUERY,
        values: {
          lead_event: "lead_form_submitted",
          pageview_event: "$pageview",
          host_0: "site.example",
          host_1: "www.site.example",
          from_unix: 1797206400,
          to_unix: 1797811200,
        },
      },
    });
    expect(LEAD_QUERY).not.toMatch(/'/);
    expect(LEAD_QUERY).toContain("lower(properties.$host) IN ({host_0}, {host_1})");
    expect(await read(post, { ...input, domain: hostile })).toEqual({
      status: "no_data",
      reason: "host_unknown",
    });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("reports a real zero only when the host is sending pageviews", async () => {
    expect(await read(project([{ event: "$pageview", host: "site.example", at }]))).toMatchObject({
      status: "ok",
      attempts: 0,
    });
    expect(await read(project([]))).toEqual({ status: "no_data", reason: "no_events" });
  });

  it("asks nothing without a project mapping or a query key", async () => {
    const post = project([]);
    expect(await read(post, { ...input, posthogProjectId: null as never })).toEqual({
      status: "no_data",
      reason: "project_not_mapped",
    });
    expect(await read(post, input, " ")).toEqual({
      status: "no_data",
      reason: "query_key_missing",
    });
    expect(post).not.toHaveBeenCalled();
  });

  it("reports a failed or unreadable query as no_data and logs no key", async () => {
    const headers = new AxiosHeaders({ Authorization: `Bearer ${KEY}` });
    const refused = vi.fn(async () => {
      throw new AxiosError("refused", "ERR_BAD_REQUEST", { headers }, null, {
        status: 401,
        statusText: "",
        data: KEY,
        headers: {},
        config: { headers },
      });
    });
    expect(await read(refused as never)).toEqual({ status: "no_data", reason: "query_failed" });
    expect(log.error).toHaveBeenCalledWith(
      { host: "site.example", failure: 401 },
      expect.any(String),
    );
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(KEY);
    const unreadable = vi.fn(async () => ({ data: { error: "nope" } }));
    expect(await read(unreadable as never)).toEqual({ status: "no_data", reason: "query_failed" });
  });
});
